"""Resume an agent session after a temporary model API error.

A Bedrock 5xx or throttle that surfaces mid-run ("API Error: The system
encountered an unexpected error during processing. Try your request again.")
used to fail the whole task, and an orchestration waiting on it stalled.
``run_agent_resilient`` resumes the SAME SDK session after a backoff instead,
within what is left of the task's turn and budget caps, and writes a
``model_retry`` milestone for each attempt. If the retries run out, the error is
reported as a "Temporary model API error" so the platform classifies it as
transient and retryable rather than as a generic agent failure.
"""

from __future__ import annotations

import asyncio
import os
from typing import TYPE_CHECKING, Any

from config import AGENT_WORKSPACE
from progress_writer import _ProgressWriter
from shell import log, truncate

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from models import AgentResult, TaskConfig

#: Lower-cased substrings of SDK/Bedrock errors that are temporary, for a failure
#: the CLI reports without an HTTP status (a timeout or a dropped connection).
_TRANSIENT_MODEL_ERROR_SIGNATURES: tuple[str, ...] = (
    "unexpected error during processing",
    "try your request again",
    "internal server error",
    "internalserverexception",
    "service unavailable",
    "serviceunavailable",
    "overloaded",
    "throttl",
    "too many requests",
    "rate exceeded",
    "modelstreamerrorexception",
    "connection reset",
    "connection aborted",
    "read timed out",
    # The CLI's own wording ("API Error: Request timed out.").
    "request timed out",
    "connection error",
    "connection dropped",
    "connection lost",
    "econnreset",
    "no response from api",
    "temporarily unavailable",
    "temporarily limiting requests",
    "api error: 500",
    "api error: 502",
    "api error: 503",
    "api error: 504",
    "api error: 529",
)
_DEFAULT_DELAYS_S = "15,60,120"
#: Below these a resumed call cannot do useful work, so the error stands.
_MIN_RETRY_TURNS = 3
_MIN_RETRY_BUDGET_USD = 0.05
_ERROR_SHOWN = 300
TRANSIENT_MODEL_ERROR_PREFIX = "Temporary model API error"
MODEL_RETRY_RESUME_PROMPT = (
    "The model API returned a temporary error, so your last turn did not complete. "
    "Nothing you did before it is lost. Continue the task from where you left off."
)


def retry_delays_s() -> tuple[int, ...]:
    """Seconds to wait before each retry (``MODEL_RETRY_DELAYS_S``, default 15,60,120)."""
    raw = os.environ.get("MODEL_RETRY_DELAYS_S") or _DEFAULT_DELAYS_S
    return tuple(int(x) for x in raw.split(",") if x.strip())


_TRANSIENT_HTTP_STATUSES = frozenset({408, 429})
_FIRST_SERVER_ERROR = 500


def is_transient_model_error(text: str | None, status: int | None = None) -> bool:
    """True when an agent-run error is a temporary model/API failure worth retrying.

    ``status`` is the HTTP status of the failed call (``ResultMessage.api_error_status``).
    When the CLI sent one it decides: a timeout, a throttle and any 5xx are temporary.
    Otherwise the error text is matched.
    """
    low = (text or "").lower()
    if low.startswith(TRANSIENT_MODEL_ERROR_PREFIX.lower()):
        return False  # already retried and reported as such
    if status is not None:
        return status in _TRANSIENT_HTTP_STATUSES or status >= _FIRST_SERVER_ERROR
    return any(sig in low for sig in _TRANSIENT_MODEL_ERROR_SIGNATURES)


def merge_agent_results(first: AgentResult, then: AgentResult, *, resumed: bool) -> AgentResult:
    """One result for a resumed run.

    Turns add up; status, error and text are the last call's. The CLI reports a
    resumed session's cost as the running total, which already holds the earlier
    calls, so the two are not added. The larger of the two is kept, not the
    resumed call's: the CLI says a result of a crash or a failed start "may carry
    zeroed values", and it reports the transcript's total only "when it has one",
    so a resumed call can report less than the session had already spent. A
    running total does not go down, so the larger report is the true one. A call
    that started a new session reports only its own spend, which is added.
    """
    merged = then.model_copy(deep=True)
    if resumed and then.cost_usd is not None:
        merged.cost_usd = max(first.cost_usd or 0.0, then.cost_usd)
    else:
        merged.cost_usd = (first.cost_usd or 0.0) + (then.cost_usd or 0.0)
    merged.turns = first.turns + then.turns
    merged.num_turns = (first.num_turns or 0) + (then.num_turns or 0)
    merged.session_id = then.session_id or first.session_id
    merged.denied_approvals = [*first.denied_approvals, *then.denied_approvals]
    merged.platform_blocks = [*first.platform_blocks, *then.platform_blocks]
    if not merged.clarification_question:
        merged.clarification_question = first.clarification_question
    return merged


def _remaining_caps(config: TaskConfig, result: AgentResult) -> tuple[int, float | None] | None:
    """Turns and budget left after ``result``, or None when too little is left to resume."""
    # ``turns`` counts the answers of the model, which ``max_turns`` limits; the
    # CLI's ``num_turns`` also grows with every tool result.
    left_turns = config.max_turns - (result.turns or result.num_turns)
    left_budget = (
        config.max_budget_usd - (result.cost_usd or 0.0)
        if config.max_budget_usd is not None
        else None
    )
    if left_turns < _MIN_RETRY_TURNS or (
        left_budget is not None and left_budget < _MIN_RETRY_BUDGET_USD
    ):
        return None
    return left_turns, left_budget


def _write_retry_milestone(config: TaskConfig, attempt: int, total: int, delay: int) -> None:
    try:
        _ProgressWriter(
            config.task_id or "unknown",
            trace=config.trace,
            user_id=config.user_id,
            repo=config.repo_url or None,
        ).write_agent_milestone("model_retry", f"attempt={attempt}/{total} delay={delay}s")
    except Exception as e:  # a progress event must never stop the retry
        log("WARN", f"model_retry milestone not written: {type(e).__name__}")


async def run_agent_resilient(
    prompt: str,
    system_prompt: str,
    config: TaskConfig,
    cwd: str = AGENT_WORKSPACE,
    trajectory: Any = None,
    *,
    delays: tuple[int, ...] | None = None,
    sleep: Callable[[float], Awaitable[Any]] | None = None,
    run: Callable[..., Awaitable[AgentResult]] | None = None,
) -> AgentResult:
    """``run_agent``, but a temporary model API error resumes the same session after a backoff.

    Each resumed call gets only the turns and budget the task has left, so retries
    never let a task spend past its caps.
    """
    if run is None:
        from runner import run_agent

        run = run_agent
    delays = retry_delays_s() if delays is None else delays
    sleep = sleep or asyncio.sleep
    result = await run(prompt, system_prompt, config, cwd=cwd, trajectory=trajectory)
    attempt = 0
    while (
        result.status == "error"
        and is_transient_model_error(result.error, result.api_error_status)
        and attempt < len(delays)
    ):
        caps = _remaining_caps(config, result)
        if caps is None:
            log("WARN", "Temporary model API error, but too few turns or budget left to resume")
            break
        left_turns, left_budget = caps
        delay = delays[attempt]
        attempt += 1
        log(
            "WARN",
            f"Temporary model API error; retry {attempt}/{len(delays)} in {delay}s: "
            f"{truncate(result.error or '', 200)}",
        )
        _write_retry_milestone(config, attempt, len(delays), delay)
        await sleep(delay)
        capped = config.model_copy(
            update={
                "max_turns": left_turns,
                "max_budget_usd": left_budget,
                "initial_approval_gate_count": result.approval_gate_count,
                # Scopes granted during the run would be lost with the old engine.
                "initial_approvals": result.approval_scopes or list(config.initial_approvals),
            }
        )
        resume = result.session_id or None
        nxt = await run(
            MODEL_RETRY_RESUME_PROMPT if resume else prompt,
            system_prompt,
            capped,
            cwd=cwd,
            trajectory=trajectory,
            resume_session_id=resume,
        )
        result = merge_agent_results(result, nxt, resumed=resume is not None)
    if (
        result.status == "error"
        and attempt
        and is_transient_model_error(result.error, result.api_error_status)
    ):
        retries = "retry" if attempt == 1 else "retries"
        result.error = (
            f"{TRANSIENT_MODEL_ERROR_PREFIX} after {attempt} {retries}: "
            f"{truncate(result.error or '', _ERROR_SHOWN)}"
        )
    return result
