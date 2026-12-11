"""A temporary model API error resumes the same session with backoff instead of failing the task."""

import asyncio
from typing import Any
from unittest.mock import patch

import pytest

import model_retry
from models import AgentResult, TaskConfig

BEDROCK_5XX = (
    "API Error: The system encountered an unexpected error during processing. "
    "Try your request again."
)


def _config(**kw):
    base: dict[str, Any] = {
        "repo_url": "o/r",
        "task_id": "01TASKTASKTASKTASKTASKTASK",
        "github_token": "x",
        "aws_region": "us-east-1",
        "max_turns": 100,
        "max_budget_usd": 5.0,
    }
    base.update(kw)
    return TaskConfig(**base)


def _res(status="success", error=None, turns=10, cost=0.5, session="sess-1"):
    return AgentResult(
        status=status, error=error, num_turns=turns, turns=turns, cost_usd=cost, session_id=session
    )


class _Run:
    """Stands in for runner.run_agent: hands out results in order, records each call.

    A result's ``cost_usd`` is what that call spent. Like the CLI, the fake reports
    a resumed session's cost as the running total: the session's earlier spend
    plus this call's.
    """

    def __init__(self, results):
        self.results, self.calls = list(results), []
        self.session_cost: dict[str, float] = {}

    async def __call__(self, prompt, system_prompt, config, **kwargs):
        self.calls.append(
            {
                "prompt": prompt,
                "max_turns": config.max_turns,
                "max_budget_usd": config.max_budget_usd,
                **kwargs,
            }
        )
        result = self.results.pop(0).model_copy()
        resumed = kwargs.get("resume_session_id")
        if result.cost_usd is not None:
            result.cost_usd += self.session_cost.get(resumed, 0.0) if resumed else 0.0
            if result.session_id:
                self.session_cost[result.session_id] = result.cost_usd
        return result


def _go(run, delays=(1, 2, 3), config=None):
    slept = []

    async def sleep(s):
        slept.append(s)

    with patch.object(model_retry, "_ProgressWriter") as pw:
        out = asyncio.run(
            model_retry.run_agent_resilient(
                "do it", "sys", config or _config(), delays=delays, sleep=sleep, run=run
            )
        )
    return out, slept, pw


def test_only_temporary_model_errors_are_retried():
    assert model_retry.is_transient_model_error(BEDROCK_5XX)
    for text in (
        "Throttling: rate exceeded",
        "ModelStreamErrorException",
        "overloaded_error",
        "API Error: 503 Service Unavailable",
    ):
        assert model_retry.is_transient_model_error(text), text
    for text in (
        "",
        None,
        "Bedrock model access denied",
        "Agent session error (subtype='error_max_turns')",
        "Temporary model API error after 3 retries: unexpected error during processing",
    ):
        assert not model_retry.is_transient_model_error(text), text


def test_the_cli_wording_of_connection_errors_is_temporary():
    for text in (
        "API Error: Request timed out.",
        "API Error: Connection dropped (ECONNRESET)",
        "API Error: Connection error.",
        "API Error: Connection lost",
        "API Error: No response from API",
        "API Error: The API is temporarily unavailable",
        "API Error: Server is temporarily limiting requests (not your usage limit)",
    ):
        assert model_retry.is_transient_model_error(text), text


def test_the_http_status_of_the_failed_call_decides_when_the_cli_sent_one():
    assert model_retry.is_transient_model_error("API Error: something new", status=529)
    assert model_retry.is_transient_model_error("API Error: something new", status=429)
    assert model_retry.is_transient_model_error("API Error: something new", status=500)
    assert not model_retry.is_transient_model_error(
        "API Error: 400 orphaned tool_result in conversation history. Try your request again.",
        status=400,
    )
    assert not model_retry.is_transient_model_error(
        "Temporary model API error after 3 retries: x", status=503
    )


def test_a_failed_call_with_a_temporary_status_is_resumed():
    first = _res("error", "API Error: something new")
    first.api_error_status = 529
    run = _Run([first, _res()])
    out, slept, _ = _go(run)
    assert out.status == "success" and slept == [1]


def test_a_temporary_error_resumes_the_same_session_within_the_remaining_caps():
    run = _Run([_res("error", BEDROCK_5XX, turns=12, cost=0.4), _res(turns=5, cost=0.2)])
    out, slept, pw = _go(run)
    assert out.status == "success" and out.error is None
    assert slept == [1]
    assert run.calls[1]["resume_session_id"] == "sess-1"
    assert run.calls[1]["prompt"] == model_retry.MODEL_RETRY_RESUME_PROMPT
    assert run.calls[1]["max_turns"] == 88
    assert abs(run.calls[1]["max_budget_usd"] - 4.6) < 1e-9
    assert out.num_turns == 17 and abs(out.cost_usd - 0.6) < 1e-9
    pw.return_value.write_agent_milestone.assert_called_once_with(
        "model_retry", "attempt=1/3 delay=1s"
    )


def test_a_resumed_session_reports_its_running_total_which_is_kept_not_added():
    # The first attempt spends 2.60 and fails; the resumed one spends 0.40 and
    # reports 3.00, the session's running total.
    run = _Run(
        [
            _res("error", BEDROCK_5XX, cost=2.6),
            _res("error", BEDROCK_5XX, cost=0.4),
            _res(cost=0.5),
        ]
    )
    out, _, _ = _go(run)
    assert abs(run.calls[1]["max_budget_usd"] - 2.4) < 1e-9
    assert abs(run.calls[2]["max_budget_usd"] - 2.0) < 1e-9
    assert abs(out.cost_usd - 3.5) < 1e-9


def test_a_restart_without_a_session_adds_the_spend():
    run = _Run([_res("error", BEDROCK_5XX, session="", cost=0.3), _res(cost=0.5)])
    out, _, _ = _go(run)
    assert abs(out.cost_usd - 0.8) < 1e-9


def test_the_turns_left_are_counted_by_the_answers_of_the_model():
    # The CLI's num_turns grows with every tool result; max_turns limits answers.
    first = _res("error", BEDROCK_5XX)
    first.turns, first.num_turns = 40, 97
    run = _Run([first, _res()])
    _go(run)
    assert run.calls[1]["max_turns"] == 60


def test_the_first_call_is_a_plain_run_agent_call():
    run = _Run([_res()])
    _go(run)
    assert set(run.calls[0]) == {"prompt", "max_turns", "max_budget_usd", "cwd", "trajectory"}
    assert run.calls[0]["max_turns"] == 100


def test_when_the_retries_run_out_the_error_says_temporary():
    run = _Run([_res("error", BEDROCK_5XX)] * 4)
    out, slept, _ = _go(run)
    assert slept == [1, 2, 3] and len(run.calls) == 4
    assert out.status == "error"
    assert out.error.startswith("Temporary model API error after 3 retries")


def test_a_permanent_error_is_not_retried():
    run = _Run([_res("error", "Bedrock model access denied")])
    out, slept, _ = _go(run)
    assert slept == [] and len(run.calls) == 1
    assert out.error == "Bedrock model access denied"


def test_no_retry_when_turns_or_budget_are_spent():
    out, slept, _ = _go(_Run([_res("error", BEDROCK_5XX, turns=99)]))
    assert slept == [] and out.error == BEDROCK_5XX
    out, slept, _ = _go(_Run([_res("error", BEDROCK_5XX, cost=4.99)]))
    assert slept == [] and out.error == BEDROCK_5XX


def test_an_error_before_any_session_restarts_with_the_original_prompt():
    run = _Run([_res("error", BEDROCK_5XX, session="", turns=0, cost=0.0), _res()])
    out, _, _ = _go(run)
    assert out.status == "success"
    assert run.calls[1]["prompt"] == "do it" and run.calls[1]["resume_session_id"] is None


def test_the_delays_come_from_the_environment(monkeypatch):
    monkeypatch.setenv("MODEL_RETRY_DELAYS_S", "5, 10")
    assert model_retry.retry_delays_s() == (5, 10)
    monkeypatch.delenv("MODEL_RETRY_DELAYS_S")
    assert model_retry.retry_delays_s() == (15, 60, 120)


@pytest.mark.parametrize(
    ("first", "then", "expected"),
    [
        # The resumed call crashed at start-up and reported a zeroed cost: the
        # spend the session already had is not lost.
        (2.6, 0.0, 2.6),
        # The earlier call's result was the zeroed one; the resumed call's
        # running total is the larger and is kept.
        (0.0, 3.0, 3.0),
        (2.6, 3.0, 3.0),
    ],
)
def test_a_resumed_cost_is_the_larger_of_the_two_reports(first, then, expected):
    merged = model_retry.merge_agent_results(
        _res("error", BEDROCK_5XX, cost=first), _res(cost=then), resumed=True
    )
    assert merged.cost_usd == expected


def test_a_resumed_run_keeps_the_approval_gates_already_opened():
    first = _res(status="error", error=BEDROCK_5XX)
    first.approval_gate_count = 7
    run = _Run([first, _res()])
    seeded = []

    async def recording(prompt, system_prompt, config, **kwargs):
        seeded.append(config.initial_approval_gate_count)
        return await run(prompt, system_prompt, config, **kwargs)

    _go(recording, config=_config(initial_approval_gate_count=2))
    assert seeded == [2, 7]


def test_a_resumed_run_keeps_the_scopes_approved_during_the_task():
    first = _res(status="error", error=BEDROCK_5XX)
    first.approval_scopes = ["tool_type:Read", "rule:write_env_files"]
    run = _Run([first, _res()])
    seeded = []

    async def recording(prompt, system_prompt, config, **kwargs):
        seeded.append(list(config.initial_approvals))
        return await run(prompt, system_prompt, config, **kwargs)

    _go(recording, config=_config(initial_approvals=["tool_type:Read"]))
    assert seeded == [["tool_type:Read"], ["tool_type:Read", "rule:write_env_files"]]
