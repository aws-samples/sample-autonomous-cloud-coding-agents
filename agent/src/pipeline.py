"""Task pipeline: the main orchestrator that wires all modules together."""

from __future__ import annotations

import hashlib
import inspect
import os
import re
import subprocess
import sys
import time
from contextlib import contextmanager
from typing import TYPE_CHECKING

from pydantic import ValidationError

import memory as agent_memory
import task_state
from channel_mcp import configure_channel_mcp, strip_linear_mcp_servers
from config import (
    AGENT_WORKSPACE,
    DEFAULT_WORKFLOW_ID,
    NEEDS_INPUT_MARKER,
    REPO_LESS_DEFAULT_WORKFLOW_ID,
    build_config,
    clear_jira_task_credentials,
    get_config,
    resolve_jira_oauth_token,
    resolve_linear_api_token,
)
from context import assemble_prompt, fetch_github_issue
from jira_reactions import (
    comment_task_started,
    transition_pr_opened,
    transition_task_started,
)
from linear_reactions import react_task_finished, react_task_started
from models import AgentResult, HydratedContext, RepoSetup, TaskConfig, TaskResult
from observability import current_otel_trace_id, task_span
from post_hooks import (
    _extract_agent_notes,
    ensure_committed,
    ensure_pr,
    reconcile_agent_branch,
    verify_build,
    verify_lint,
)
from progress_writer import _ProgressWriter
from prompt_builder import build_system_prompt, discover_project_config
from shell import log, log_error_cw
from telemetry import (
    _TrajectoryWriter,
    format_bytes,
    get_disk_usage,
    print_metrics,
    upload_trace_to_s3,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Generator

    from workflow import Workflow

_SDK_NO_RESULT_MESSAGE = (
    "Agent SDK stream ended without a ResultMessage (agent_status=unknown). "
    "Treat as failure: possible SDK bug, network interruption, or protocol mismatch."
)


def _chain_prior_agent_error(agent_result: AgentResult | None, exc: BaseException) -> str:
    """Preserve agent-layer failures when a later pipeline stage raises."""
    tail = f"{type(exc).__name__}: {exc}"
    if agent_result is None:
        return tail
    if agent_result.error:
        return f"{agent_result.error}; subsequent failure: {tail}"
    if agent_result.status == "error":
        return f"Agent reported status=error; subsequent failure: {tail}"
    return tail


def _inject_attachment_context(prompt: str, prepared_attachments: list) -> str:
    """Append attachment file references to the user prompt.

    Images are referenced by absolute path so the agent can view them
    with the Read tool (which supports multimodal image reading).
    File attachments are similarly referenced by path.
    """
    lines = ["\n\n---\n\n**Attachments provided with this task:**\n"]
    for att in prepared_attachments:
        size_kb = att.size_bytes / 1024
        if att.type == "image":
            lines.append(
                f"- **Image:** `{att.filename}` ({size_kb:.1f} KB, {att.content_type}) "
                f"— View with: `Read {att.local_path}`"
            )
        else:
            lines.append(
                f"- **File:** `{att.filename}` ({size_kb:.1f} KB, {att.content_type}) "
                f"— Read with: `Read {att.local_path}`"
            )
    lines.append(
        "\nUse the Read tool to view these files. Image files will be displayed visually when read."
    )
    return prompt + "\n".join(lines)


def _download_task_attachments(config: TaskConfig, workspace: str, progress) -> list:
    """Download the task's attachments from S3 (version-pinned, integrity-verified).

    The files land in ``<workspace>/.attachments/``, where ``workspace`` is the
    task's own directory ``<AGENT_WORKSPACE>/<task_id>``: the clone of a task
    with a repository, a directory below the one the agent runs in for a task
    without. Returns them for
    :func:`_inject_attachment_context`; an empty list when the task has none.
    Raises when a file cannot be fetched or fails its check: the user attached
    it, so the task does not run without it.
    """
    if not config.attachments:
        return []
    from attachments import download_attachments

    try:
        with task_span("task.attachment_download"):
            prepared = download_attachments(config.attachments, workspace)
        progress.write_agent_milestone("attachments_downloaded", f"count={len(prepared)}")
    except RuntimeError as e:
        log("ERROR", f"Attachment integrity check failed: {e}")
        raise RuntimeError(
            f"Attachment download/verification failed: {e}. "
            "The task cannot proceed without valid attachments."
        ) from e
    except Exception as e:
        err_type = type(e).__name__
        log("ERROR", f"Attachment download failed: {err_type}: {e}")
        raise RuntimeError(f"Failed to download task attachments from S3: {err_type}: {e}") from e
    return prepared


def _maybe_upload_trace(
    config: TaskConfig,
    trajectory,
    progress,
) -> str | None:
    """Run the --trace S3 upload if the task opted in and user_id is set.

    Returns the resulting ``s3://`` URI (or ``None`` on any skip/fail).
    Fully fail-open: an exception here does NOT propagate. Called from
    both the happy path (post-hooks complete) and the crash path
    (top-level ``except``) so a crashing task still produces a
    debuggable artifact — which is exactly when ``--trace`` is most
    useful.

    Gates:
      - ``config.trace`` must be true.
      - ``config.user_id`` must be non-empty, else we would write to
        ``traces//<task_id>.jsonl.gz`` — an unreachable key that no
        Cognito caller can download through ``bgagent trace download``.
    """
    if not config.trace:
        return None
    if not config.user_id:
        log(
            "WARN",
            "Trace was enabled but user_id is empty — skipping S3 "
            "upload to avoid writing an unreachable artifact key. "
            f"task_id={config.task_id}",
        )
        return None
    try:
        artifact = trajectory.dump_gzipped_jsonl()
    except Exception as e:
        log("WARN", f"Trace dump_gzipped_jsonl failed: {type(e).__name__}: {e}")
        # nosemgrep: py-silent-success-masking -- trace upload best-effort; missing artifact ok
        return None
    if not artifact:
        log(
            "INFO",
            "Trace accumulator is empty (no trajectory events captured). Skipping S3 upload.",
        )
        return None
    trace_s3_uri = upload_trace_to_s3(
        task_id=config.task_id,
        user_id=config.user_id,
        body=artifact,
    )
    if trace_s3_uri:
        try:
            progress.write_agent_milestone("trajectory_uploaded", trace_s3_uri)
        except Exception as e:
            # Milestone write is best-effort; don't mask the upload.
            log("WARN", f"trajectory_uploaded milestone emit failed: {type(e).__name__}: {e}")
        log("TASK", f"Trace artifact uploaded: {trace_s3_uri}")
    else:
        log(
            "WARN",
            "Trace upload returned no URI — see [trace/upload] logs "
            "above for the reason (skipped or failed). Task proceeds "
            "to terminal without trace_s3_uri.",
        )
    return trace_s3_uri


def _task_is_cancelled(task_id: str) -> bool:
    """True when the task record says CANCELLED: the user cancelled during the run.

    Read once the agent has returned. The Stop hook signals a cancel by stopping
    the SDK early, but that only stops the agent loop: what the pipeline does
    next (commit, push and pull request on the repo lane, the delivery on the
    repo-less lane) would still happen on a cancelled task. Fail-open: a record
    that cannot be read counts as not cancelled, and the normal path proceeds.
    """
    try:
        record = task_state.get_task(task_id)
    except task_state.TaskFetchError:
        return False
    return bool(record and record.get("status") == "CANCELLED")


def _acknowledge_cancel(
    config: TaskConfig,
    agent_result: AgentResult,
    trajectory,
    progress,
    skipped: str,
) -> dict:
    """Close a cancelled task without its ``skipped`` steps; return its result.

    The terminal state is already CANCELLED (written by cancel-task.ts), so
    there is no write_terminal here: its ConditionExpression does not allow a
    CANCELLED record, so the write would fail silently, and leaving the cancel
    record intact makes the intent explicit.
    """
    log("TASK", f"Task {config.task_id} cancelled; skipping {skipped.lower()}")
    progress.write_agent_milestone(
        "task_cancelled_acknowledged",
        f"{skipped} skipped; terminal state already CANCELLED.",
    )
    # L4 item 1c: best-effort trace upload + conditional self-heal on the
    # cancel path. ``write_terminal``'s ConditionExpression rejects CANCELLED,
    # so we cannot persist ``trace_s3_uri`` atomically with the terminal write —
    # use ``write_trace_uri_conditional`` instead, which is scoped to
    # ``attribute_not_exists(trace_s3_uri)`` AND a terminal status. Fully
    # fail-open: any exception (upload, DDB, serialization) must not prevent the
    # cancel fast-path from returning.
    if config.trace:
        log(
            "TASK",
            "Task cancelled mid-run; attempting best-effort "
            "--trace upload + conditional persist so the "
            "trajectory captured before cancel is still "
            "recoverable.",
        )
        try:
            trace_s3_uri = _maybe_upload_trace(config, trajectory, progress)
            if trace_s3_uri:
                task_state.write_trace_uri_conditional(config.task_id, trace_s3_uri)
        except Exception as e:
            log(
                "WARN",
                f"Cancel-path trace upload/persist failed (fail-open): {type(e).__name__}: {e}",
            )
    return {
        "status": "cancelled",
        "task_id": config.task_id,
        "turns": agent_result.turns,
        "turns_attempted": agent_result.num_turns or agent_result.turns,
    }


def _deliver_plan_artifact(
    workflow,
    config,
    hydrated,
    progress,
    trajectory,
    setup,
    prompt: str,
    agent_result,
) -> str | None:
    """Deliver a repo-ful artifact workflow's result as the task artifact.

    Such a workflow is one whose primary terminal outcome is an ARTIFACT — a
    document — rather than a PR. It clones the repo for context but produces no code
    change, so the build/PR post-hooks do not apply. This uploads the agent's final
    result text via the SAME ``deliver_artifact`` uploader web-research uses
    (``artifacts/{task_id}/``), returning the ``s3://`` URI. Raises on delivery
    failure — delivery is the terminal side effect, so a failure must surface as a
    FAILED task (caught by the pipeline's outer handler), not a silent success.
    """
    from workflow import StepContext
    from workflow.deliverers import deliver as deliver_artifact

    deliver_ctx = StepContext(
        workflow=workflow,
        config=config,
        hydrated=hydrated,
        progress=progress,
        trajectory=trajectory,
        setup=setup,
        system_prompt="",
        user_prompt=prompt,
    )
    deliver_ctx.agent_result = agent_result
    result = deliver_artifact("s3", deliver_ctx)
    artifact_uri = result.artifact_uri
    log("POST", f"artifact delivered: {artifact_uri}")
    if artifact_uri:
        progress.write_agent_milestone("artifact_delivered", artifact_uri)
    return artifact_uri


def _execute_agent_step(
    prompt: str,
    system_prompt: str,
    config,
    setup,
    hydrated,
    trajectory,
    progress,
):
    """Run the agentic step through the workflow step runner.

    Post-cutover (#248 task 8), the workflow runner is the sole path: the single
    ``run_agent`` step is dispatched through ``workflow.run_workflow`` —
    exercising the real handler registry, step milestones, and result threading —
    while clone, context assembly, and post-hooks stay inline (moving the full
    step list onto the runner is a follow-up). The workflow is loaded from the
    resolved ``{id, version}`` pinned at the create-task boundary.

    Returns the ``AgentResult`` so the surrounding pipeline (cancel short-circuit,
    post-hooks, result assembly) is unchanged.
    """
    from workflow import StepContext, load_workflow, run_workflow

    workflow_id = (config.resolved_workflow or {}).get("id", DEFAULT_WORKFLOW_ID)
    wf = load_workflow(workflow_id)
    ctx = StepContext(
        workflow=wf,
        config=config,
        hydrated=hydrated,
        progress=progress,
        trajectory=trajectory,
        # Pre-populate the products the pipeline already built so the
        # clone_repo/hydrate_context handlers reuse them idempotently rather
        # than redo setup or rebuild the prompt the pipeline already injected
        # attachment context into.
        setup=setup,
        system_prompt=system_prompt,
        user_prompt=prompt,
    )
    # Drive only the agentic step through the runner; clone, context assembly,
    # and post-hooks stay on the inline path. only_kinds keeps the runner from
    # re-running the deterministic steps the pipeline already owns (double clone
    # / double PR).
    result = run_workflow(wf, ctx, only_kinds={"run_agent"})

    if ctx.agent_result is None:
        # The run_agent step did not produce a result — i.e. its handler raised
        # (run_workflow's _run_handler captures the exception into a failed
        # StepOutcome instead of propagating it). Re-raise here so run_task's
        # `except Exception` handles it with full fidelity: the log_error_cw
        # APPLICATION_LOGS mirror, the span error, and the real error text.
        detail = (
            result.failed_step.error
            if result.failed_step and result.failed_step.error
            else "run_agent step produced no result"
        )
        raise RuntimeError(f"Workflow run_agent step failed: {detail}")
    return ctx.agent_result


def _should_post_start_comment(channel_source: str | None, workflow_id: str) -> bool:
    """Avoid duplicating the platform-owned Jira iteration acknowledgement."""
    return channel_source != "jira" or workflow_id != "coding/pr-iteration-v1"


def _advisory[**P, T](call: Callable[P, T], /, *args: P.args, **kwargs: P.kwargs) -> T | None:
    """Run a channel status call; one that raises is logged and yields ``None``.

    The reaction, the start comment and the state moves show the task's state
    on the issue. They never decide the task.
    """
    try:
        return call(*args, **kwargs)
    except Exception as e:
        name = getattr(call, "__name__", call)
        log("WARN", f"{name} failed; it does not decide the task: {type(e).__name__}: {e}")
        # nosemgrep: py-silent-success-masking -- an advisory status call must not fail the task
        return None


def _react_linear_task_finished(
    config: TaskConfig,
    *,
    success: bool,
    started_reaction_id: str | None,
    transition_state: bool = False,
) -> None:
    """Replace the eyes on the Linear issue with the final mark; no-op for other channels.

    The token is resolved again first. The one cached when the task started can
    be near the end of its 24 hours: after a long run Linear refuses it, the
    eyes stay and the issue never moves to In Review. The vault mints a current
    token, the Secrets Manager path reads what a Lambda has stored in the
    meantime; when neither yields one, the cached token is tried as before.
    Advisory like the reaction itself: a lookup that raises must not fail a
    task that has finished.
    """
    if config.channel_source == "linear":
        try:
            resolve_linear_api_token(config.channel_metadata, force=True)
        except Exception as e:
            log("WARN", f"Linear token was not resolved again: {type(e).__name__}: {e}")
    _advisory(
        react_task_finished,
        config.channel_source,
        config.channel_metadata,
        success=success,
        started_reaction_id=started_reaction_id,
        transition_state=transition_state,
    )


def _run_repoless_task(
    *,
    config,
    prompt: str,
    hc,
    progress,
    trajectory,
    root_span,
    start_time: float,
    memory_id: str,
    system_prompt_overrides: str,
) -> dict:
    """Run a repo-less workflow (#248 Phase 3) and return the result dict.

    No clone / build / PR: the workflow runner drives the full repo-less step
    list (``hydrate_context`` → ``run_agent`` → ``deliver_artifact``) inside the
    container, then a terminal ``TaskResult`` is assembled and persisted. The
    deliver_artifact step uploads the agent's result text to ``artifacts/{task_id}/``
    (and/or records a comment milestone), so the workflow's declared terminal
    outcome is actually produced; a delivery failure surfaces as a terminal
    FAILED rather than a silent "succeeded with nothing delivered".
    """
    from prompt_builder import build_repoless_system_prompt
    from workflow import StepContext, load_workflow, run_workflow

    workflow_id = (config.resolved_workflow or {}).get("id", REPO_LESS_DEFAULT_WORKFLOW_ID)
    wf = load_workflow(workflow_id)
    system_prompt = build_repoless_system_prompt(config, hc, system_prompt_overrides)

    # Attachments, as on the repo lane: downloaded into the task's own directory
    # under the agent workspace and named in its prompt. Not into the workspace
    # itself: that is one directory for every task without a repository a server
    # runs, and a failed download removes its whole attachments directory. For a
    # task without a repository the orchestrator leaves the attachments to the
    # agent (its prompt is the description only).
    prepared_attachments = _download_task_attachments(
        config, f"{AGENT_WORKSPACE}/{config.task_id}", progress
    )
    if prepared_attachments:
        prompt = _inject_attachment_context(prompt, prepared_attachments)

    ctx = StepContext(
        workflow=wf,
        config=config,
        hydrated=hc,
        progress=progress,
        trajectory=trajectory,
        setup=None,  # repo-less: no RepoSetup
        system_prompt=system_prompt,
        user_prompt=prompt,
    )
    # Drive the full repo-less step list: hydrate_context → run_agent →
    # deliver_artifact. The deliverer uploads the agent's result text to
    # artifacts/{task_id}/ (and/or surfaces it as a comment), so the declared
    # terminal outcome is actually produced (#248 Phase 3).
    #
    # In two runs, with the cancel check of the repo lane between them: the
    # delivery is this lane's side effect, and like a post-hook it must not
    # happen for a task the user cancelled while the agent ran. Every step but
    # the delivery runs first; a step that fails there stops the workflow as it
    # would in one run, whether its on_failure is fail (the run fails) or
    # skip_remaining (the run ends without failing, and skips the delivery).
    delivery = {"deliver_artifact"}
    before_delivery = [s for s in wf.steps if s.kind not in delivery]
    with task_span("task.agent_execution"):
        wf_result = run_workflow(wf, ctx, only_kinds={s.kind for s in before_delivery})
        cancelled = _task_is_cancelled(config.task_id)
        skipped = any(
            outcome.failed and step.on_failure == "skip_remaining"
            for step, outcome in zip(before_delivery, wf_result.outcomes, strict=False)
        )
        if wf_result.succeeded and not skipped and not cancelled:
            wf_result = run_workflow(wf, ctx, only_kinds=delivery)

    agent_result = ctx.agent_result
    if agent_result is None:
        # The run_agent step never produced a result — surface the underlying
        # failed-step error (e.g. the SDK loop raised) rather than a generic
        # message, so the terminal error is diagnosable.
        failed = wf_result.failed_step
        underlying = failed.error if failed and failed.error else None
        agent_result = AgentResult(
            status="error",
            error=(
                f"repo-less run_agent produced no result: {underlying}"
                if underlying
                else "repo-less run_agent produced no result"
            ),
        )
    progress.write_agent_milestone(
        "agent_execution_complete",
        f"status={agent_result.status} turns={agent_result.turns}",
    )

    if cancelled:
        # Nothing was delivered, and nothing is remembered: no episode either.
        return _acknowledge_cancel(config, agent_result, trajectory, progress, "Delivery")

    duration = time.time() - start_time
    # No build/PR for a repo-less task; build_ok is vacuously true.
    overall_status, result_error = _resolve_overall_task_status(
        agent_result, build_ok=True, pr_url=None
    )

    # Delivery gate: deliver_artifact is the workflow's side-effecting terminal
    # step. WORKFLOWS.md defines primary:artifact success as "agent-success AND
    # an S3 artifact key is present" — so the gate has two arms:
    #   1. the runner reported a failed step (deliver_artifact raised), or
    #   2. the workflow's primary outcome is `artifact` but no artifact_uri was
    #      produced — i.e. delivery "succeeded" without writing the retrievable
    #      key the contract requires.
    # Either way the task produced nothing the user can retrieve, so it is a loud
    # FAILED rather than a silent "succeeded with no deliverable". Arm 2 closes
    # the gap where a deliverer that returns without raising (but also without an
    # S3 key) would otherwise pass the gate (code-review MEDIUM #1).
    artifact_uri = ctx.artifacts.get("artifact_uri")
    primary_outcome = wf.terminal_outcomes.primary
    if overall_status == "success" and not wf_result.succeeded:
        overall_status = "error"
        failed = wf_result.failed_step
        result_error = (
            f"Agent completed but delivery failed at step "
            f"{(failed.name if failed else 'deliver_artifact')!r}: "
            f"{(failed.error if failed and failed.error else 'unknown delivery error')}"
        )
        log("WARN", result_error)
    elif overall_status == "success" and primary_outcome == "artifact" and not artifact_uri:
        overall_status = "error"
        result_error = (
            "Agent completed and delivery reported success, but no artifact_uri "
            "was produced — the workflow's primary outcome is 'artifact', which "
            "requires a retrievable S3 key (WORKFLOWS.md success contract)."
        )
        log("WARN", result_error)

    trace_s3_uri = _maybe_upload_trace(config, trajectory, progress)

    # Episodic memory for a repo-less task is keyed on user:{user_id} (ADR-014
    # addendum) — the same namespace the orchestrator fallback + hydration read.
    # Fail-open: a memory write failure must not fail the task.
    memory_written = False
    effective_memory_id = memory_id or os.environ.get("MEMORY_ID", "")
    if effective_memory_id and config.user_id:
        memory_written = agent_memory.write_task_episode(
            memory_id=effective_memory_id,
            actor=f"user:{config.user_id}",
            task_id=config.task_id,
            status="COMPLETED" if overall_status == "success" else "FAILED",
            cost_usd=agent_result.cost_usd,
            duration_s=round(duration, 1),
        )

    result = TaskResult(
        status=overall_status,
        **_agent_result_fields(agent_result, config.max_turns),
        pr_url=None,
        artifact_uri=artifact_uri,
        duration_s=round(duration, 1),
        task_id=config.task_id,
        memory_written=memory_written,
        error=result_error,
        trace_s3_uri=trace_s3_uri,
        otel_trace_id=current_otel_trace_id(),
    )
    result_dict = result.model_dump()

    root_span.set_attribute("task.status", result.status)
    root_span.set_attribute("task.repo_less", True)
    if result.cost_usd is not None:
        root_span.set_attribute("agent.cost_usd", float(result.cost_usd))

    print_metrics(result_dict)
    terminal_status = "COMPLETED" if overall_status == "success" else "FAILED"
    task_state.write_terminal(config.task_id, terminal_status, result_dict)
    return result_dict


def _apply_post_hook_gates(
    workflow: Workflow | None,
    *,
    read_only: bool,
    build_passed: bool,
    lint_passed: bool,
    build_before: bool,
    lint_before: bool,
) -> bool:
    """Resolve the coding lane's post-hook verify gates against the workflow (#301).

    Decision (issue #301 acceptance criteria): the inline post-hook path
    CONSULTS each declared ``verify_build`` / ``verify_lint`` step's ``gate``
    through the runner's ``gate_status`` — the single place gate semantics live —
    rather than routing the post-hooks through the runner's step handlers.
    Routing through the runner would also change failure-path side effects (a
    gating ``verify_build`` with ``on_failure: fail`` stops the runner *before*
    ``ensure_pr``, stranding committed work with no PR), which is the broader
    half-migrated-runner unification the issue defers. Here the inline ordering
    (verify → ensure_pr always runs) is preserved; only the task verdict honors
    the declared gate.

    Per-step semantics:

    - A declared step gates per its ``gate`` (``strict`` | ``regression_only`` |
      ``informational``; unset = ``regression_only``), but only when its
      ``on_failure`` is ``fail`` — ``continue``/``skip_remaining`` steps are
      advisory for the task verdict, matching the runner.
    - An undeclared ``verify_build`` keeps the legacy regression-only gating
      (identical to ``gate_status`` with ``gate=None``).
    - An undeclared ``verify_lint`` never gates (legacy: lint is not used for
      terminal status unless a workflow opts in by declaring the step).
    - ``workflow is None`` (post-hook reload failed) falls back to the legacy
      gating for both, so a corrupt file cannot strand the agent's work.
    """
    from workflow import gate_status

    steps = list(workflow.steps) if workflow is not None else []
    gates_ok = True
    for kind, passed, was_passing_before in (
        ("verify_build", build_passed, build_before),
        ("verify_lint", lint_passed, lint_before),
    ):
        step = next((s for s in steps if s.kind == kind), None)
        if step is None:
            if kind == "verify_lint":
                continue
            gate, gating, on_failure = None, True, "fail"
        else:
            gate, gating, on_failure = step.gate, step.on_failure == "fail", step.on_failure
        status = gate_status(
            passed=passed,
            gate=gate,
            read_only=read_only,
            was_passing_before=was_passing_before,
        )
        if passed:
            continue
        label = gate or "regression_only"
        if status == "succeeded":
            if read_only:
                log("INFO", f"read-only workflow: {kind} failed — informational only, not gating")
            elif gate == "informational":
                log("INFO", f"{kind} failed — gate=informational, not gating")
            else:
                log(
                    "WARN",
                    f"Post-agent {kind} failed, but it was already failing before "
                    "agent changes — not counting as regression",
                )
        elif gating:
            log("WARN", f"{kind} failed — gate={label} gates the task")
            gates_ok = False
        else:
            log("INFO", f"{kind} failed — gate={label} but on_failure={on_failure}, not gating")
    return gates_ok


def _step_milestone(workflow: Workflow | None, kind: str, phase: str, progress) -> None:
    """Emit ``step:<name>:<phase>`` for the step of ``kind`` that ``workflow`` declares.

    The workflow runner emits these around every step it runs, but on the repo
    lane it runs the agent step only: the build and the pull request are inline
    post-hooks. Without their milestones the events of a coding task go from the
    agent straight to ``pr_created``, and a watcher cannot tell that the build is
    running (the console's "Checking" stage). The name is the runner's: the
    step's ``name``, else its ``kind``. Nothing is emitted for a step the
    workflow does not declare, or when the workflow could not be reloaded.
    """
    step = next((s for s in workflow.steps if s.kind == kind), None) if workflow else None
    if step is not None:
        progress.write_agent_milestone(f"step:{step.name or step.kind}:{phase}")


def _starts_with_needs_input_marker(result_text: str | None) -> bool:
    """True when the agent's final message opens with the clarify-and-hold marker.

    Clarify-before-spend (UX #4): the new_task workflow tells the agent to put
    :data:`NEEDS_INPUT_MARKER` on the FIRST line of its final message when it
    needs to ask instead of guess. We match the FIRST non-empty line only (a
    marker buried mid-answer is not a hold signal — it prevents a stray mention
    of the token in prose from tripping the hold).
    """
    return bool(result_text) and result_text.lstrip().startswith(NEEDS_INPUT_MARKER)


def _strip_needs_input_marker(result_text: str) -> str:
    """Remove the leading NEEDS_INPUT_MARKER line/token so the reviewer sees only
    the clarifying question, never our internal sentinel."""
    text = result_text.strip()
    text = text.removeprefix(NEEDS_INPUT_MARKER)
    return text.strip()


def _resolve_overall_task_status(
    agent_result: AgentResult,
    *,
    build_ok: bool,
    pr_url: str | None,
    build_timed_out: bool = False,
    build_infra_failed: bool = False,
) -> tuple[str, str | None]:
    """Map agent outcome + build gate to (overall_status, error_for_task_result).

    ``build_timed_out`` distinguishes a build-gate failure that was actually a
    TIMEOUT (the verify command exceeded its wall-clock ceiling and was killed)
    from a genuine red build. When the agent itself finished cleanly but the
    build gate failed ONLY because it timed out, the error_message carries a
    ``build_ok=timeout`` marker so the platform surfaces "build timed out"
    rather than the misleading "build/tests failed".

    ``build_infra_failed`` marks a build KILLED by an environment fault (out of
    disk / OOM) — we could not VERIFY the code on this host. This forces an error
    verdict EVEN IF the regression-only gate would otherwise pass (a build that
    was also infra-killed BEFORE the agent looks "already red → not a regression",
    which would wrongly report ✅ success on unverified code — an observed false
    ✅). The ``build_ok=infra`` marker makes the platform surface a retryable
    infrastructure fault, not "build/tests failed" or a bogus success.
    """
    agent_status = agent_result.status
    err = agent_result.error

    # A max_turns cap is a CORRECT classification, but on its own it doesn't say
    # WHETHER the task genuinely needed the turns or SPUN on a failing operation
    # until it ran out (one observed run thrashed on a failing `git push` →
    # invalid credentials, retried every which way, and capped). When the stuck-guard's
    # trailing window was failure-dominated, append its one-line summary so the
    # reason distinguishes "ran long" from "looped on an error" — the classifier
    # still buckets it as max_turns, but a human sees the real cause. Only enriches
    # the max_turns reason; a task that used its turns productively adds nothing.
    if err and "error_max_turns" in err:
        from hooks import last_stuck_summary

        stuck = last_stuck_summary()
        if stuck and stuck not in err:
            err = f"{err} — {stuck}"

    # Infra-killed build (ENOSPC/OOM) → we have NO valid build verdict. Surface a
    # retryable infra fault regardless of the regression gate, so it neither reads
    # as a false ✅ (regression-only saw red-before+red-after) nor as "your build
    # failed". Checked before the success short-circuit for exactly that reason.
    if build_infra_failed and agent_status in ("success", "end_turn"):
        return "error", (f"Task did not succeed (agent_status={agent_status!r}, build_ok=infra)")

    if agent_status in ("success", "end_turn") and build_ok:
        return "success", err

    # #251 carry-path: a hook may have detected an environmental blocker mid-run
    # (egress denial, policy fail-closed) that the SDK surfaced only as a generic
    # failure or as a missing ResultMessage. Promote the canonical
    # ``BLOCKED[<kind>]: …`` reason so the CDK classifier attaches a precise
    # remedy. Import locally to avoid a module-load cycle (hooks imports
    # pipeline-adjacent modules).
    from hooks import last_blocker_reason

    blocker = last_blocker_reason()

    if agent_status == "unknown":
        if pr_url:
            log(
                "INFO",
                f"No ResultMessage from SDK (agent_status=unknown); pr_url present: {pr_url}",
            )
        if build_ok:
            log(
                "INFO",
                "No ResultMessage from SDK; build_ok=True (informational; task still failed)",
            )
        # An egress denial that kills the agent's outbound calls is a likely
        # cause of a missing ResultMessage — prefer the specific blocker reason
        # over the generic SDK-no-result message when both are present.
        if blocker and not err:
            return "error", blocker
        merged = f"{err}; {_SDK_NO_RESULT_MESSAGE}" if err else _SDK_NO_RESULT_MESSAGE
        return "error", merged

    if not err:
        # #251: a latched blocker (e.g. egress_denied naming a host) is the more
        # specific, authoritative terminal reason — prefer it over the generic
        # build-gate copy so the classifier attaches the precise remedy.
        if blocker:
            return "error", blocker
        # The agent finished cleanly but the build gate failed. If that failure
        # was a TIMEOUT, mark it distinctly (``build_ok=timeout``) so the
        # platform's failure copy reads "timed out", not "build/tests failed".
        build_marker = "timeout" if build_timed_out else build_ok
        err = f"Task did not succeed (agent_status={agent_status!r}, build_ok={build_marker})"
    return "error", err


def _branch_has_new_commits(repo_dir: str, default_branch: str, branch: str) -> bool:
    """True if the pushed ``branch`` carries commits beyond ``origin/<default_branch>``.

    Used by the delivery gate to tell "a commit landed but the PR failed to
    open" (recoverable) from "no commit ever reached the branch — the work was
    lost". It reads the remote-tracking ref ``origin/<branch>``, which a
    successful ``git push`` updates, and not the local ``HEAD``: after a failed
    push the commits exist only in this container, and reporting them as landed
    would tell the user that the work is safe on a branch GitHub has never seen.
    For a stacked child of an orchestrated issue graph (#247) ``default_branch``
    IS its predecessor branch (``config.base_branch``), so this asks the right
    question: did this child add anything on top of its base? Best-effort — a
    git failure returns ``False`` (assume nothing landed, the conservative read
    for a gate whose job is to catch a lost deliverable); a branch that was
    never pushed is such a failure, an unknown ref. The output stays bytes: it
    is only tested for being empty, and decoding it would raise on a commit
    subject that is not UTF-8."""
    try:
        res = subprocess.run(
            ["git", "log", f"origin/{default_branch}..origin/{branch}", "--oneline"],
            cwd=repo_dir,
            check=False,
            capture_output=True,
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return res.returncode == 0 and bool(res.stdout.strip())


def _head_sha(repo_dir: str) -> str:
    """The commit ``HEAD`` of ``repo_dir`` points at, ``""`` when git cannot say.

    Read after an iteration on a pull request, to tell "the branch moved" from
    "answered, nothing committed". Best-effort: the answer only words the reply,
    so a git that fails, times out or cannot be started leaves it unknown and
    does not fail a task whose pull request is already updated."""
    sha = ""
    try:
        res = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=repo_dir,
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
        )
        if res.returncode == 0:
            sha = res.stdout.strip()
    except (OSError, subprocess.SubprocessError) as exc:
        log("WARN", f"Could not read HEAD after the run ({type(exc).__name__}: {exc})")
    return sha


_NO_CHANGE_SENTENCE_MAX = 300


def _first_sentence(text: str) -> str:
    """The agent's first sentence, screened like a tool's output, then cut."""
    from hooks import _screened

    first = re.split(r"(?<=[.!?])\s+", _screened((text or "").strip()), maxsplit=1)[0].strip()
    if len(first) > _NO_CHANGE_SENTENCE_MAX:
        first = first[: _NO_CHANGE_SENTENCE_MAX - 1].rstrip() + "…"
    return first


def declined_no_change_reason(denials: list[dict], result_text: str) -> str:
    """ "No change made: …" for a task that changed nothing because a person denied
    what it needed ("" when nothing was denied).

    ``what`` is the denied action ("Bash `git push --force`", "Write `x`") and
    ``reason`` the person's reason. The agent's own first sentence says what it
    did instead.
    """
    if not denials:
        return ""
    last = denials[-1]
    what = str(last.get("what") or "").strip()
    why = str(last.get("reason") or "").strip().lstrip("\u2014\u2013-:, ").strip()
    asked = what or "what it asked for"
    head = f"No change made: {asked} was denied" + (f" ({why})" if why else "")
    first = _first_sentence(result_text)
    return f"{head}. {first}" if first else f"{head}."


def blocked_no_change_reason(blocks: list[dict], result_text: str) -> str:
    """ "No change made: …" for a task that changed nothing because a platform
    control (not a person) blocked what it tried ("" when nothing was blocked).

    ``blocks`` are ``PolicyEngine.platform_blocks``; the last is the one the agent
    stopped at, and the agent's own first sentence says what it did instead.
    """
    if not blocks:
        return ""
    last = blocks[-1]
    control = str(last.get("control") or "a platform control")
    what = str(last.get("what") or "what it tried")
    rule = str(last.get("rule") or "").strip()
    head = f"No change made: the {control} blocked {what}" + (f" ({rule})" if rule else "")
    first = _first_sentence(result_text)
    return f"{head}. {first}" if first else f"{head}."


def _git_out(repo_dir: str, *args: str) -> str | None:
    """stdout of ``git <args>`` in ``repo_dir``, or None when git exited non-zero.
    Raises when git could not be run."""
    proc = subprocess.run(["git", *args], cwd=repo_dir, capture_output=True, text=True, timeout=60)
    return proc.stdout if proc.returncode == 0 else None


def _tree_changed(tree_dir: str) -> bool:
    """True when this working tree has a tracked or untracked change, or a commit
    on its HEAD that no origin branch has. A git failure counts as a change."""
    ahead = _git_out(tree_dir, "rev-list", "--count", "HEAD", "--not", "--remotes=origin")
    status = _git_out(tree_dir, "status", "--porcelain")
    return ahead is None or ahead.strip() != "0" or status is None or bool(status.strip())


def _workspace_changed(repo_dir: str) -> bool:
    """True when the clone holds work that is not on origin, in any of its working
    trees: a commit that no origin branch has, a stash, or a tracked or untracked
    change. A git failure counts as a change.

    The commits counted are those of HEAD, of every local branch and of every
    reflog entry (``--reflog`` reads the reflogs of all worktrees): a commit made
    on a detached HEAD and left behind by switching back is on no branch, and only
    the reflog still has it. Each linked worktree (``git worktree add``) is checked
    for a change and an unpushed HEAD of its own as well.
    """
    try:
        ahead = _git_out(
            repo_dir,
            *("rev-list", "--count", "--reflog", "--branches", "HEAD"),
            *("--not", "--remotes=origin"),
        )
        stash = _git_out(repo_dir, "stash", "list")
        worktrees = _git_out(repo_dir, "worktree", "list", "--porcelain")
        if ahead is None or ahead.strip() != "0" or stash is None or stash.strip():
            return True
        if worktrees is None:
            return True
        # The first entry is the main worktree, which is repo_dir itself.
        prefix = "worktree "
        trees = [line[len(prefix) :] for line in worktrees.splitlines() if line.startswith(prefix)]
        return _tree_changed(repo_dir) or any(_tree_changed(tree) for tree in trees[1:])
    except (OSError, subprocess.SubprocessError):
        return True


def controlled_no_change_reason(
    agent_result: AgentResult,
    *,
    overall_status: str,
    pr_url: str | None,
    changed: bool,
    needs_input: bool = False,
    orchestrated: bool = False,
) -> str:
    """Why a successful run that shipped nothing changed nothing on purpose, or "".

    A person denied what the agent needed, or a platform control blocked it, and the
    agent then (correctly) stopped instead of working around it. That run ended as
    asked: the delivery gate must not report it as lost work. Only a refusal the
    agent stopped at counts: one it went on from is not why it stopped. It stopped
    at a refused call when that call was its last, or when every call after it only
    looked at the repository (``git status`` to confirm the tree is clean). A run
    that held to ask a question has its own reply (the question), so it gets none.
    ``changed`` is True when a commit landed or the clone holds work that did not:
    that work was lost, whatever stopped the agent.

    A child of an orchestration gets none either and fails as before: the
    reconciler releases the tasks that depend on a child once it is COMPLETED,
    and they would start from a branch without the change.
    """
    if needs_input or orchestrated or overall_status != "success" or pr_url or changed:
        return ""
    stopped_at = {agent_result.last_tool_use_id, agent_result.last_acting_tool_use_id} - {""}
    if not stopped_at:
        return ""
    text = agent_result.result_text or ""
    denials = [d for d in agent_result.denied_approvals if d.get("tool_use_id") in stopped_at]
    blocks = [b for b in agent_result.platform_blocks if b.get("tool_use_id") in stopped_at]
    return declined_no_change_reason(denials, text) or blocked_no_change_reason(blocks, text)


def _apply_delivery_gate(
    overall_status: str,
    result_error: str | None,
    *,
    workflow_read_only: bool,
    artifact_workflow: bool,
    needs_input: bool,
    ensure_pr_strategy: str,
    pr_url: str | None,
    commit_landed: bool,
    no_change_reason: str = "",
) -> tuple[str, str | None]:
    """Fail a new-work coding task that reported success but shipped nothing
    (no PR AND no commit on its branch) — the deliverable was lost.

    The invariant: a task that reports success but ships nothing must FAIL, or
    the platform reports success for work that no longer exists anywhere.

    Observed cause: a stacked child of an orchestrated issue graph (#247) edited
    its files in a NESTED working tree
    (persistent-storage residue left the clone one level deep inside repo_dir),
    so every pipeline git op ran against the outer clean tree —
    ``ensure_committed`` saw nothing, ``ensure_pr`` found no commits and skipped —
    yet the task reported COMPLETED/build_passed. That silent success poisoned the
    integration: the child's feature never reached the branch its successor
    stacked on. This gate turns that into a loud, retryable FAILED.

    Mirrors the repo-LESS artifact gate (``run_task`` arm 2): a sanctioned no-op
    is EXPECTED to ship nothing, so this fires ONLY for create-strategy new work —
      * read-only (pr_review) / artifact workflows ship no PR by design;
      * push_resolve / resolve (pr_iteration) legitimately add no NEW PR, and a
        question-only iteration is handled via the ``code_changed=False``
        "answered" path — none MUST open a PR;
      * clarify-and-hold (needs_input) is the one intentional new_task no-op, and
        the caller forces it to success right after this gate.

    ``commit_landed`` (from :func:`_branch_has_new_commits`) distinguishes
    "a commit reached the branch but the PR failed to open" (``deliverable=no_pr``
    — recoverable, the work is safe on the branch) from "no commit ever landed"
    (``deliverable=lost``) so the failure copy is honest.

    ``deliverable=lost`` covers two runs this gate cannot tell apart (#751), because
    both end with agent-success, no commit and no PR: the work is gone, or the
    agent correctly changed nothing (the repository already met the request). The
    agent has no way to report the second, so the reason names both.
    Returns the (possibly unchanged) ``(overall_status, result_error)``.
    """
    delivery_expected = (
        not workflow_read_only
        and not artifact_workflow
        and not needs_input
        and ensure_pr_strategy == "create"
    )
    if not (overall_status == "success" and delivery_expected and not pr_url):
        return overall_status, result_error
    if no_change_reason and not commit_landed:
        # Changed nothing on purpose (``controlled_no_change_reason``): not lost work.
        log("INFO", f"Delivery gate: {no_change_reason}")
        return overall_status, result_error
    if commit_landed:
        reason = (
            "Task did not succeed (agent_status=success, deliverable=no_pr): a "
            "commit reached the branch but no PR was opened — the change is on the "
            "branch but was not delivered."
        )
    else:
        reason = (
            "Task did not succeed (agent_status=success, deliverable=lost): the "
            "coding task reported success but no commit reached the branch and no "
            "PR was opened — either the agent made no change, or its changes did "
            "not land in the task's repository."
        )
    log("WARN", f"Delivery gate: {reason}")
    return "error", reason


def _compute_turns_completed(
    turns: int | None,
    max_turns: int,
) -> int | None:
    """Clamp ``turns_completed`` to ``max_turns``.

    ``turns`` is the runner's count of the model's answers, which is what
    ``max_turns`` limits ("how many turns actually executed"), or the CLI's
    ``num_turns`` where the runner saw no answer. Either can pass the cap. The
    runner's does when the CLI asks the model again without counting a turn
    (in CLI 2.1.319, for example, after an answer that was refused, cut off or
    empty) or sends a message without an id, which the runner takes for an
    answer of its own. ``num_turns`` is not the count the cap applies to (see
    ``models.TaskResult``); ``turns_attempted`` keeps it raw for debugging.

    The agent status is not consulted: the CLI marks a max-turns result
    ``is_error``, so the runner reports it as ``error``, not ``error_max_turns``,
    and no status can complete more turns than the cap.

    A ``max_turns`` of 0 is no cap (the SDK hands the CLI a turn limit only for a
    truthy value) and a negative one is not a count to clamp to, so for both the
    count is returned as it is.

    Returns ``turns`` as it is when it is ``None`` or 0, so that a missing
    count is not turned into a number.
    """
    if not turns or max_turns <= 0:
        return turns
    return min(turns, max_turns)


def _agent_result_fields(agent_result: AgentResult | None, max_turns: int) -> dict:
    """The ``TaskResult`` fields that are taken from the agent's result.

    One mapping for every terminal write (repo-less, repo-bound and crash), so
    that a task which crashes after its agent ran records what the agent spent
    like any other task. Empty when the agent never returned a result (a crash
    during setup): the ``TaskResult`` defaults then apply.
    """
    if agent_result is None:
        return {}
    usage = agent_result.usage
    # ``num_turns`` is the CLI's count, not the one ``max_turns`` limits (see ``TaskResult``).
    turns_attempted = agent_result.num_turns or agent_result.turns
    return {
        "agent_status": agent_result.status,
        "cost_usd": agent_result.cost_usd,
        # Legacy field (= turns_attempted) kept for back-compat.
        "turns": turns_attempted,
        "turns_attempted": turns_attempted,
        "turns_completed": _compute_turns_completed(
            agent_result.turns or turns_attempted, max_turns
        ),
        "session_id": agent_result.session_id or None,
        "input_tokens": usage.input_tokens if usage else None,
        "output_tokens": usage.output_tokens if usage else None,
        "cache_read_input_tokens": usage.cache_read_input_tokens if usage else None,
        "cache_creation_input_tokens": usage.cache_creation_input_tokens if usage else None,
    }


def _write_memory(
    config: TaskConfig,
    setup: RepoSetup,
    agent_result: AgentResult,
    start_time: float,
    succeeded: bool,
    pr_url: str | None,
    memory_id: str,
) -> bool:
    """Write task episode and repo learnings to AgentCore Memory.

    ``succeeded`` is the task's verdict (the one its record is written with), so
    the episode says COMPLETED or FAILED like the record does.

    Returns True if any memory was successfully written.
    """
    # Parse self-feedback from PR body — separate try-catch so extraction
    # failures don't mask memory write errors (and vice versa).
    self_feedback = None
    try:
        self_feedback = _extract_agent_notes(setup.repo_dir, setup.branch, config)
    except Exception as e:
        log(
            "WARN",
            f"Agent notes extraction failed (non-fatal): {type(e).__name__}: {e}",
        )

    episode_cost = agent_result.cost_usd

    # Memory writes are individually fail-open (return False on error)
    episode_ok = agent_memory.write_task_episode(
        memory_id=memory_id,
        actor=config.repo_url,
        task_id=config.task_id,
        status="COMPLETED" if succeeded else "FAILED",
        pr_url=pr_url,
        cost_usd=episode_cost,
        duration_s=round(time.time() - start_time, 1),
        self_feedback=self_feedback,
    )

    learnings_ok = False
    if self_feedback:
        learnings_ok = agent_memory.write_repo_learnings(
            memory_id=memory_id,
            repo=config.repo_url,
            task_id=config.task_id,
            learnings=self_feedback,
        )

    log("MEMORY", f"Memory write: episode={episode_ok}, learnings={learnings_ok}")
    return episode_ok or learnings_ok


@contextmanager
def _task_environ_restored() -> Generator[None]:
    """Leave ``os.environ`` as it was found, on return and on exception (#635).

    ``os.environ`` belongs to the process, so what a task writes there outlives
    the task: a process that carries on after ``run_task`` would commit as
    ``bgagent``, keep the task's GitHub token and the credentials of its issue
    tracker, and hand a later task this task's ``PROMPT_VERSION``.

    For one task at a time per process, like ``os.environ`` itself: of two that
    overlap, the one that ends first undoes what the other has changed while
    both ran.
    """
    before = dict(os.environ)
    try:
        yield
    finally:
        for name in os.environ.keys() - before.keys():
            os.environ.pop(name, None)
        os.environ.update(before)


# Around the whole call, not only the lines that set the variables. build_config and the runner
# write the environment too, and the failure handler masks the token by the value it finds there.
@_task_environ_restored()
def run_task(  # noqa: C901 -- 45, down from 53 when the ceiling of 15 was set; must not grow
    repo_url: str = "",
    task_description: str = "",
    issue_number: str = "",
    github_token: str = "",
    anthropic_model: str = "",
    max_turns: int = 100,
    max_budget_usd: float | None = None,
    aws_region: str = "",
    task_id: str = "",
    hydrated_context: dict | None = None,
    system_prompt_overrides: str = "",
    build_command: str = "",
    lint_command: str = "",
    prompt_version: str = "",
    memory_id: str = "",
    resolved_workflow: dict | None = None,
    branch_name: str = "",
    pr_number: str = "",
    base_branch: str | None = None,
    merge_branches: list[str] | None = None,
    cedar_policies: list[str] | None = None,
    approval_timeout_s: int | None = None,
    initial_approvals: list[str] | None = None,
    initial_approval_gate_count: int = 0,
    approval_gate_cap: int | None = None,
    channel_source: str = "",
    channel_metadata: dict[str, str] | None = None,
    trace: bool = False,
    user_id: str = "",
    attachments: list[dict] | None = None,
    resolved_assets: list[dict] | None = None,
) -> dict:
    """Run the full agent pipeline and return a serialized result dict.

    This is the main entry point for both:
      - AgentCore server mode (called by server.py /invocations)
      - Local batch mode (called by main())

    Builds a ``TaskResult`` Pydantic model internally, then returns
    ``TaskResult.model_dump()`` for downstream consumers (DynamoDB,
    metrics, server response).
    """
    from opentelemetry.trace import StatusCode

    from aws_session import configure_session, is_scoped
    from repo import setup_repo

    # AgentCore can reuse this process for another task. Scrub every Jira
    # credential before config or repository code runs, including for non-Jira
    # tasks, so a prior tenant's long-lived Forge secret cannot cross tasks.
    clear_jira_task_credentials()

    # Session tags first, from the arguments as they came. When the config below
    # cannot be built, run_task raises before its own FAILED write, and the only
    # record of the reason is the caller's backup write
    # (server._run_task_background). That write assumes the per-task SessionRole,
    # which reaches a task's row only under that task's task_id tag: without the
    # tags it is denied, and the task ends minutes later as a lost session.
    configure_session(user_id=user_id, repo=repo_url, task_id=task_id)

    # Build config
    config = build_config(
        repo_url=repo_url,
        task_description=task_description,
        issue_number=issue_number,
        github_token=github_token,
        anthropic_model=anthropic_model,
        max_turns=max_turns,
        max_budget_usd=max_budget_usd,
        aws_region=aws_region,
        task_id=task_id,
        system_prompt_overrides=system_prompt_overrides,
        build_command=build_command,
        lint_command=lint_command,
        resolved_workflow=resolved_workflow,
        branch_name=branch_name,
        pr_number=pr_number,
        base_branch=base_branch,
        merge_branches=merge_branches,
        channel_source=channel_source,
        channel_metadata=channel_metadata,
        trace=trace,
        user_id=user_id,
        approval_timeout_s=approval_timeout_s,
        initial_approvals=initial_approvals,
        initial_approval_gate_count=initial_approval_gate_count,
        approval_gate_cap=approval_gate_cap,
        attachments=attachments,
    )

    # Inject Cedar policies into config for the PolicyEngine in runner.py
    if cedar_policies:
        config.cedar_policies = cedar_policies

    # Registry assets (#246) resolved by the orchestrator — applied by the
    # per-kind loaders below (mcp_server → .mcp.json in PR 2).
    if resolved_assets:
        config.resolved_assets = resolved_assets

    # Export session-tag values so tenant-data boto3 clients (DDB/S3) assume
    # the per-task SessionRole with {user_id, repo, task_id} tags. No-op when
    # AGENT_SESSION_ROLE_ARN is unset (local/dev/tests). The call above, repeated
    # with the resolved values: for a deployed task they are the same, a local
    # run gets its generated task id and the repository named in the environment.
    configure_session(
        user_id=config.user_id,
        repo=config.repo_url,
        task_id=config.task_id,
    )
    # Surface the credential-scoping posture once per task so every task's logs
    # state plainly whether tenant-data isolation was active. is_scoped()
    # resolves the session; if scoping was requested but unbuildable it raises
    # SessionScopingError here (fail closed) rather than running unscoped.
    log("TASK", f"Tenant-data credential scoping: {'SCOPED' if is_scoped() else 'UNSCOPED'}")

    log("TASK", f"Task ID: {config.task_id}")
    log("TASK", f"Repository: {config.repo_url}")
    log("TASK", f"Issue: {config.issue_number or '(none)'}")
    log("TASK", f"Model: {config.anthropic_model}")

    with task_span(
        "task.pipeline",
        attributes={
            "task.id": config.task_id,
            "repo.url": config.repo_url,
            "issue.number": config.issue_number,
            "agent.model": config.anthropic_model,
            # Correlation envelope (#245): user.id joins agent spans to
            # orchestrator logs by the platform identity, not just task/repo.
            **({"user.id": config.user_id} if config.user_id else {}),
        },
    ) as root_span:
        task_state.write_running(config.task_id)
        task_state.write_heartbeat(config.task_id)

        agent_result: AgentResult | None = None
        progress = _ProgressWriter(
            config.task_id, trace=trace, user_id=config.user_id, repo=config.repo_url
        )
        # #251: clear any blocker latched by a prior task. The agent container
        # is one-task-per-process today, but the FastAPI server thread-pool can
        # in principle dispatch a second run_task in the same process — reset
        # here so a stale BLOCKED[...] reason can never leak into this task's
        # terminal error_message (the latch is a scalar, not task_id-keyed).
        from hooks import reset_blocker_reason, reset_stuck_summary

        reset_blocker_reason()
        # Same per-task reset for the stuck-guard recent-failure latch, so a
        # prior task's observation can't leak into this task's max_turns copy.
        reset_stuck_summary()
        # --trace accumulator (design §10.1): when the task opted into
        # trace, ``_TrajectoryWriter`` keeps an in-memory copy of each
        # event so the pipeline can gzip+upload the full trajectory to
        # S3 on terminal. Owned by the pipeline rather than the runner
        # so the accumulator outlives ``run_agent``'s scope.
        trajectory = _TrajectoryWriter(config.task_id, accumulate=trace)
        # Surface accumulator truncation to the
        # user via a ``trace_truncated`` milestone on TaskEventsTable
        # (visible in ``bgagent watch``). Fire-once by design: the
        # downloaded artifact's header reports the final drop count.
        if trace:

            def _on_trace_truncated(max_bytes: int, first_dropped: int) -> None:
                progress.write_agent_milestone(
                    "trace_truncated",
                    f"Trace accumulator hit its {max_bytes}-byte cap after "
                    f"{first_dropped} event drop(s); the downloaded "
                    f"artifact will be truncated. See the "
                    f"TRAJECTORY_ARTIFACT_HEADER row for the final "
                    f"drop count.",
                )

            trajectory.set_truncation_callback(_on_trace_truncated)
        # Declared up-front so the crash handler at the bottom of this `try`
        # can reference it via a normal name rather than ``locals().get(...)``
        # — survives refactors and reads cleanly. Stays None until the Linear
        # `react_task_started` call assigns the actual reaction id.
        linear_eyes_reaction_id: str | None = None
        # Declared up-front as well, for the duration the crash handler records:
        # the time since the pipeline started, until the agent starts and this
        # clock is reset (a finished run reports the time since the agent
        # started). A task that fails during setup then shows how long it ran.
        start_time = time.time()
        try:
            # Context hydration
            with task_span("task.context_hydration"):
                if hydrated_context:
                    log("TASK", "Using hydrated context from orchestrator")
                    try:
                        hc = HydratedContext.model_validate(hydrated_context)
                    except ValidationError as err:
                        parts = [
                            f"{'.'.join(str(x) for x in e['loc'])}: {e['msg']}"
                            for e in err.errors()
                        ]
                        log(
                            "ERROR",
                            "HydratedContext validation failed (orchestrator vs agent contract): "
                            + "; ".join(parts),
                        )
                        raise
                    prompt = hc.user_prompt
                    if hc.issue:
                        config.issue = hc.issue
                    if hc.resolved_branch_name:
                        config.branch_name = hc.resolved_branch_name
                    if hc.resolved_base_branch:
                        config.base_branch = hc.resolved_base_branch
                    if hc.truncated:
                        log("WARN", "Context was truncated by orchestrator token budget")
                    if hc.fallback_error:
                        log("WARN", f"Orchestrator context fallback: {hc.fallback_error}")
                    if hc.guardrail_blocked:
                        log(
                            "WARN",
                            f"Orchestrator guardrail blocked content: {hc.guardrail_blocked}",
                        )
                else:
                    hc = None
                    # Local batch mode — fetch issue and assemble prompt in-container
                    if config.issue_number:
                        log("TASK", f"Fetching issue #{config.issue_number}...")
                        config.issue = fetch_github_issue(
                            config.repo_url, config.issue_number, config.github_token
                        )
                        log("TASK", f"  Title: {config.issue.title}")

                    prompt = assemble_prompt(config)

            # Repo-less path (#248 Phase 3): a knowledge workflow has no repo to
            # clone, build, or PR. Drive its steps (hydrate_context → run_agent →
            # deliver_artifact) through the workflow runner and assemble the
            # terminal result, skipping the repo-coupled segment below entirely.
            #
            # ``requires_repo: false`` means repo-OPTIONAL, not repo-forbidden:
            # create-task-core admits and persists a repo for such a workflow,
            # and the orchestrator then assembles a repo-bound prompt (issue/PR
            # fetch). Keying the repo-less branch on ``requires_repo`` ALONE made
            # the agent skip the clone while the prompt promised a repo — the two
            # halves disagreed (PR review #296 finding #3). So take the repo-less
            # path only when no repo was actually supplied; when a repo IS present
            # it is hydrated as context exactly like a coding task (clone → build →
            # PR), honoring the repo-bound prompt the orchestrator built.
            if not config.requires_repo and not config.repo_url:
                return _run_repoless_task(
                    config=config,
                    prompt=prompt,
                    hc=hc,
                    progress=progress,
                    trajectory=trajectory,
                    root_span=root_span,
                    start_time=time.time(),
                    memory_id=memory_id,
                    system_prompt_overrides=system_prompt_overrides,
                )

            # Configure git identity and gh auth before setup_repo() uses them.
            # Use GIT_AUTHOR_*/GIT_COMMITTER_* env vars rather than
            # `git config --global`: git honors these for every commit (inherited
            # by Claude Code and the safety-net commit in post_hooks) WITHOUT
            # writing to any on-disk config. `--global` would clobber the real
            # ~/.gitconfig — harmless in the ephemeral container, but destructive
            # when this pipeline runs on a developer workstation (#622).
            os.environ["GIT_AUTHOR_NAME"] = "bgagent"
            os.environ["GIT_AUTHOR_EMAIL"] = "bgagent@noreply.github.com"
            os.environ["GIT_COMMITTER_NAME"] = "bgagent"
            os.environ["GIT_COMMITTER_EMAIL"] = "bgagent@noreply.github.com"
            os.environ["GITHUB_TOKEN"] = config.github_token
            os.environ["GH_TOKEN"] = config.github_token

            # Set env vars for the prepare-commit-msg hook BEFORE setup_repo()
            # so the hook has access to TASK_ID/PROMPT_VERSION from the start.
            os.environ["TASK_ID"] = config.task_id
            if prompt_version:
                os.environ["PROMPT_VERSION"] = prompt_version

            # ── Early ACK ────────────────────────────────────────────────────
            # Acknowledge the task is picked up BEFORE the (potentially long)
            # pre-agent baseline build in setup_repo(). On a large repo that
            # baseline is minutes (up to the build-verify ceiling); posting the
            # 👀 only *after* it left the issue looking dead for the whole phase
            # (observed in practice as no reaction, comment, or state change for
            # 30+ min). None of these calls needs the cloned repo — they act on
            # the channel issue via its API token + issue id from channel
            # metadata — so they belong before the clone/build.
            #
            # Resolve the per-channel access token from Secrets Manager first
            # (react_task_started/comment_task_started read the env var it sets).
            # configure_channel_mcp DOES need setup.repo_dir, so it stays below.
            if config.channel_source == "linear":
                resolve_linear_api_token(config.channel_metadata)
            elif config.channel_source == "jira":
                resolve_jira_oauth_token(config.channel_metadata)

            # 👀 on the Linear issue — acknowledges the task is picked up.
            # No-op for non-Linear tasks. Best-effort; failures are logged
            # but do not block the pipeline. Capture the reaction id so we
            # can delete it at terminal status (👀 → ✅/❌).
            # Workflow-state transition: a writeable coding task (new-task /
            # pr-iteration) also moves
            # the Linear issue Backlog → In Progress so it doesn't sit in Backlog
            # for the whole run. read_only tasks (planning,
            # pr-review) never transition — the orchestration panel owns the
            # parent's state, and a planning run shouldn't advance the issue.
            linear_transition_state = not config.read_only
            linear_eyes_reaction_id = _advisory(
                react_task_started,
                config.channel_source,
                config.channel_metadata,
                transition_state=linear_transition_state,
            )

            # "Starting" comment on the Jira issue through the Forge app actor
            # (or legacy OAuth fallback). No-op for non-Jira tasks.
            # Best-effort; failures are logged, never block.
            workflow_id = (config.resolved_workflow or {}).get("id", DEFAULT_WORKFLOW_ID)
            if _should_post_start_comment(config.channel_source, workflow_id):
                _advisory(
                    comment_task_started,
                    config.channel_source,
                    config.channel_metadata,
                )

            # Move the Jira card To Do → In Progress so the board reflects that
            # work has started (issue #572). No-op for non-Jira tasks.
            # Best-effort; failures are logged and never block the pipeline.
            # Part of the Early-ACK block (moved before setup_repo with the 👀
            # and start comment) so board state updates immediately, not after
            # the multi-minute baseline build.
            _advisory(
                transition_task_started,
                config.channel_source,
                config.channel_metadata,
            )

            # Setup repo (deterministic pre-hooks). A failure/timeout/OOM in the
            # pre-agent baseline build raises here; it needs no local handler —
            # the outer ``except Exception`` at the bottom of this ``try`` writes
            # the task FAILED, swaps the 👀 (posted above) to ❌, and posts the
            # failure comment. Before the Early-ACK move the 👀 didn't exist yet
            # at this point, so a setup failure left the issue silently stuck
            # with no visible signal; posting the 👀 earlier is what makes the
            # outer handler's ❌-swap actually visible for setup failures.
            with task_span("task.repo_setup") as setup_span:
                setup = setup_repo(config, progress=progress)
                setup_span.set_attribute("build.before", setup.build_before)
            progress.write_agent_milestone(
                "repo_setup_complete",
                f"branch={setup.branch} build_before={setup.build_before}",
            )

            system_prompt = build_system_prompt(config, setup, hc, system_prompt_overrides)

            # Channel-specific MCP wiring. Must happen before
            # discover_project_config so the scan picks up the file we just
            # wrote — and after the clone, since it writes .mcp.json into the
            # repo dir. (Token resolution + the 👀/start ACK moved earlier so
            # the user gets immediate feedback; see the Early ACK block above.)
            configure_channel_mcp(setup.repo_dir, config.channel_source)
            # ADR-016 ENFORCEMENT: strip any Linear MCP server a repo may have
            # COMMITTED to its own .mcp.json before the SDK reads it — the prompt
            # prohibition ("you have no Linear tools") is not a security boundary,
            # and we export LINEAR_API_TOKEN + load project settings under
            # bypassPermissions. Runs for every channel (defense-in-depth); never
            # matches Jira's own entry.
            strip_linear_mcp_servers(setup.repo_dir)

            # Registry assets (#246): merge resolved mcp_server configs into
            # .mcp.json alongside the channel MCP entry, before the project scan.
            # Fail-closed (#246 Option C): apply_resolved_assets raises
            # RegistryAssetLoadError for any condition that would leave a pinned
            # asset unloaded (missing repo_dir, empty/invalid runtime, structurally
            # invalid config, or a write error) — we let it propagate so the task
            # fails rather than running with a pinned-but-absent asset while the
            # audit record claims it was loaded. It raises as well where the merged
            # config, which may hold secrets, could reach a commit (#758, #759).
            if config.resolved_assets:
                from registry.loader import RegistryAssetLoadError, apply_resolved_assets

                loaded_mcp_keys = apply_resolved_assets(setup.repo_dir, config.resolved_assets)
                log("TASK", f"Registry: applied {len(loaded_mcp_keys)} mcp_server asset(s)")
                # ADR-016 ENFORCEMENT (re-apply after the merge): the registry
                # merge writes servers into .mcp.json AFTER the strip above, so a
                # registry-published Linear server would otherwise slip back in and
                # run under bypassPermissions. Re-strip so the enforcement covers
                # registry-sourced entries too, not just repo-committed ones. What
                # it removes here is a pinned asset (the scrub matches the word, so
                # acme/linear-regression as well as Linear's own server): fail the
                # task, as for every other pinned asset that could not be loaded.
                removed = strip_linear_mcp_servers(setup.repo_dir)
                if removed:
                    raise RegistryAssetLoadError(
                        f"the Linear MCP scrub removed {removed} of the pinned mcp_server "
                        "assets: it drops every server whose key or config contains 'linear' "
                        "(ADR-016: the agent must have no Linear tools). Remove the pin, or "
                        "publish the server without that word in its name and config. "
                        f"Pinned: {', '.join(loaded_mcp_keys)}"
                    )

            # Download attachments from S3 (version-pinned, integrity-verified)
            prepared_attachments = _download_task_attachments(config, setup.repo_dir, progress)

            # Log discovered repo-level project configuration
            # (all files loaded by setting_sources=["project"])
            repo_dir = setup.repo_dir
            project_config = discover_project_config(repo_dir)
            if project_config:
                log("TASK", f"Repo project configuration: {project_config}")
            else:
                log("TASK", "No repo-level project configuration found")

            # Inject attachment references into the prompt so the agent knows
            # about available files. Images are read natively by the agent's
            # Read tool (multimodal support). File attachments are referenced
            # by path for the agent to read as needed.
            if prepared_attachments:
                prompt = _inject_attachment_context(prompt, prepared_attachments)

            # Run agent
            disk_before = get_disk_usage(AGENT_WORKSPACE)
            start_time = time.time()

            log("TASK", "Starting agent...")
            if config.max_budget_usd:
                log("TASK", f"Budget limit: ${config.max_budget_usd:.2f}")
            with task_span("task.agent_execution") as agent_span:
                try:
                    agent_result = _execute_agent_step(
                        prompt,
                        system_prompt,
                        config,
                        setup,
                        hc,
                        trajectory,
                        progress,
                    )
                except Exception as e:
                    # Fatal agent error: mirror to APPLICATION_LOGS so
                    # TaskDashboard widgets + ``bgagent status`` can see
                    # the real failure text instead of stopping at
                    # ``error_classification.UNKNOWN``. Local stdout
                    # path is preserved for docker-compose / unit-test
                    # capture.
                    log_error_cw(f"Agent failed: {e}", task_id=config.task_id or None)
                    agent_span.set_status(StatusCode.ERROR, str(e))
                    agent_span.record_exception(e)
                    agent_result = AgentResult(status="error", error=str(e))
            progress.write_agent_milestone(
                "agent_execution_complete",
                f"status={agent_result.status} turns={agent_result.turns}",
            )

            # Cancel short-circuit: re-check the task status here and exit the
            # pipeline before any side-effect-producing post-hook
            # (ensure_committed, ensure_pr) runs.
            if _task_is_cancelled(config.task_id):
                cancelled = _acknowledge_cancel(
                    config, agent_result, trajectory, progress, "Post-hooks"
                )
                # ❌ on the Linear issue so the stale 👀 doesn't linger: nothing
                # else removes that reaction before another task starts on the
                # issue, and the platform's own comment for this run is
                # "❌ Task cancelled". The same best-effort call as on the crash
                # path below; no-op for non-Linear tasks.
                _react_linear_task_finished(
                    config, success=False, started_reaction_id=linear_eyes_reaction_id
                )
                return cancelled

            # Resolve the post-hook gating inputs: read_only, the ensure_pr
            # strategy (create / push_resolve / resolve), and the verify steps'
            # declared gates (#301) the workflow declares.
            #
            # ``read_only`` comes from ``config`` — build_config already computed
            # it (with its own fail-soft fallback) and it drove Cedar during the
            # run, so reusing it keeps the post-hook on the SAME verdict rather
            # than re-deriving a possibly-divergent one. The workflow file is
            # reloaded for the ensure_pr STRATEGY and the verify-step GATES, and
            # that reload is wrapped in the same WorkflowValidationError fallback
            # build_config uses (config.py): this code path runs AFTER run_agent
            # has already mutated / committed the tree, so a load failure here
            # must NOT strand the work as FAILED with no PR — it falls back to
            # the default "create" strategy + legacy regression-only gating and
            # still opens the PR (PR review #296 finding #5).
            from workflow import WorkflowValidationError, load_workflow

            workflow_read_only = config.read_only
            _workflow = None
            try:
                _workflow = load_workflow(
                    (config.resolved_workflow or {}).get("id", DEFAULT_WORKFLOW_ID)
                )
                # The rule the push preflight in repo.setup_repo applies too.
                ensure_pr_strategy = _workflow.ensure_pr_strategy
            except WorkflowValidationError as exc:
                log(
                    "WARN",
                    f"post-hook workflow reload failed ({exc}); defaulting ensure_pr "
                    "strategy to 'create' so the agent's work is not stranded",
                )
                ensure_pr_strategy = "create"

            # A REPO-FUL workflow whose primary terminal outcome is an ARTIFACT
            # clones the repo for context but produces a document, not a PR. Skip
            # the build/PR post-hooks and deliver the agent's result text as the
            # artifact.
            #
            # No workflow currently shipped takes this branch — the repo-ful
            # artifact workflows live downstream — but the generic capability stays
            # because it is declared by the workflow contract
            # (terminal_outcomes.primary + requires_repo), not by a workflow id, and
            # the alternative is silently opening a PR for a document task.
            #
            # BOTH conditions matter: a repo-LESS artifact workflow
            # (default/agent-v1, web-research) never reaches this repo-bound
            # branch, but default/agent-v1 is repo-OPTIONAL — run WITH a repo it
            # takes THIS path yet still expects a PR (primary: artifact but
            # requires_repo: false). So gate on requires_repo too, or a
            # repo-optional default-agent run would wrongly skip its PR. The rule is
            # Workflow.delivers_repo_artifact (the resolved requires_repo, as in
            # build_config: a coding workflow may leave the line out), which the push
            # preflight in repo.setup_repo applies too, so a task it skips never pushes.
            artifact_workflow = bool(_workflow and _workflow.delivers_repo_artifact)
            artifact_uri: str | None = None  # set by the artifact branch below

            # Clarify-before-spend (UX #4): a writeable, PR-producing task
            # (new_task) whose agent judged the request too ambiguous to
            # implement emits NEEDS_INPUT_MARKER on the first line of its final
            # message. Treat that as a HOLD: no build, no commit, no PR — the
            # deliverable is the clarifying question, surfaced by the platform as
            # "needs input" rather than a finished task, so we don't charge for a
            # guess. Scoped OFF for artifact workflows (they emit a document, not a
            # question) and PR workflows (pr_iteration already has its own
            # answer-only path). Fail-safe: if the marker is somehow present on a
            # read-only task we still just hold (nothing to lose).
            # Primary signal: the agent CALLED the request_clarification tool
            # (deterministic — a tool call, captured by the runner). Fallback:
            # the legacy first-line text sentinel (kept so a model that types the
            # marker instead of calling the tool still holds). Either → hold.
            # Not stripped here: for a call whose question was empty the runner
            # records " ", and that call holds the task like any other.
            clarification_q = agent_result.clarification_question or ""
            needs_input = bool(
                not artifact_workflow
                and not config.is_pr_workflow
                and (clarification_q or _starts_with_needs_input_marker(agent_result.result_text))
            )

            # Post-hooks (agent_result is guaranteed set by the try/except above)
            with task_span("task.post_hooks") as post_span:
                if needs_input:
                    # Hold-and-ask: skip build/lint/PR entirely. The agent asked a
                    # question and made no changes; there is nothing to verify or ship.
                    build_passed = True
                    lint_passed = True
                    build_timed_out = False
                    build_inert = False
                    build_infra_failed = False
                    safety_committed = False
                    pr_url = None
                    log("POST", "Clarify-before-spend: agent asked for input — holding (no PR)")
                elif artifact_workflow:
                    # Plan-only task: no build/lint/PR gate — the plan IS the deliverable.
                    build_passed = True
                    lint_passed = True
                    build_timed_out = False
                    build_inert = False
                    build_infra_failed = False
                    safety_committed = False
                    pr_url = None
                    artifact_uri = _deliver_plan_artifact(
                        _workflow, config, hc, progress, trajectory, setup, prompt, agent_result
                    )
                    post_span.set_attribute("artifact.uri", artifact_uri or "")
                else:
                    # A leading cause of lost deliverables: if the agent switched
                    # off the platform branch (it sometimes runs
                    # `git checkout -b <own-branch>` and commits/opens its PR
                    # there — observed in practice),
                    # re-point the platform branch at the agent's HEAD so the
                    # safety-net commit, build verify, PR, and push below all run on
                    # the branch the platform tracks. No-op on the healthy case
                    # (agent stayed on the platform branch). Skip for read-only
                    # (no commit/PR to deliver). The delivery gate stays as the
                    # backstop if reconcile can't recover the work.
                    if not workflow_read_only:
                        reconcile_agent_branch(setup.repo_dir, setup.branch)
                    # Safety net: commit any uncommitted tracked changes (skip read-only tasks)
                    safety_committed = (
                        False if workflow_read_only else ensure_committed(setup.repo_dir)
                    )
                    post_span.set_attribute("safety_net.committed", safety_committed)

                    _step_milestone(_workflow, "verify_build", "start", progress)
                    build_outcome = verify_build(setup.repo_dir, config.build_command)
                    build_passed = build_outcome.passed
                    # Distinct diagnosis: a build that exceeded BUILD_VERIFY_TIMEOUT_S
                    # was KILLED, not failed — surface "timed out" rather than the
                    # misleading "build/tests failed" (a build that never finished is
                    # a different problem than a broken build). Threaded into the task
                    # error_message below so the platform's failure copy reflects it.
                    build_timed_out = build_outcome.timed_out
                    # The build was KILLED by an environment fault (out
                    # of disk / OOM) — we could NOT verify the code. Unlike inert, do
                    # NOT treat this as passing: an infra-killed build gives no
                    # verdict, and if the pre-agent baseline was ALSO infra-killed the
                    # regression-only gate would wrongly conclude "already red → not a
                    # regression → success" (the false ✅). Threaded into the verdict
                    # + error_message (build_ok=infra) so the platform reports a
                    # retryable infra fault, not "build failed" and not a bogus ✅.
                    build_infra_failed = build_outcome.infra_failed
                    # An INERT build gate (exit 127 / no-such-task — the command
                    # couldn't run, e.g. yarn missing) verified NOTHING. Treat it like
                    # the lint-inert path: do NOT gate on it (it's a config problem,
                    # not the agent's code), and treat build as passing for the gate
                    # so we don't emit a false "build failed". It is not REPORTED
                    # as passed: the pull request body and the task record get None
                    # ("did not run") in place of this True, see ensure_pr and
                    # TaskResult below.
                    build_inert = build_outcome.inert
                    if build_inert:
                        log(
                            "POST",
                            "Post-agent build gate is INERT (command couldn't run) "
                            "— not gating on it; surfacing as inert, not a failure",
                        )
                        build_passed = True
                    else:
                        # The result of a build that ran, whether or not it gates
                        # the task. An inert build gets no verdict here either.
                        _step_milestone(
                            _workflow,
                            "verify_build",
                            "succeeded" if build_passed else "failed",
                            progress,
                        )
                    # #72: when lint is INERT for this repo (no runnable lint task and
                    # no configured lint_command — see repo.py setup), running the
                    # default `mise run lint` would just fail "no such task" and
                    # record a misleading lint_passed=False. Skip the post-agent lint
                    # run entirely in that case and treat lint as passing (it never
                    # gates the verdict regardless; this keeps the persisted signal
                    # honest rather than a false red).
                    if getattr(setup, "lint_gate_inert", False):
                        log(
                            "POST",
                            "Skipping post-agent lint verification "
                            "(lint gating is INERT for this repo)",
                        )
                        lint_passed = True
                    else:
                        lint_passed = verify_lint(setup.repo_dir, config.lint_command).passed
                    _step_milestone(_workflow, "ensure_pr", "start", progress)
                    pr_url = ensure_pr(
                        config,
                        setup,
                        None if build_inert else build_passed,
                        lint_passed,
                        agent_result=agent_result,
                        strategy=ensure_pr_strategy,
                    )
                    post_span.set_attribute("build.passed", build_passed)
                    post_span.set_attribute("lint.passed", lint_passed)
                    post_span.set_attribute("pr.url", pr_url or "")
            if pr_url:
                progress.write_agent_milestone("pr_created", pr_url)
                # Move the Jira card In Progress → In Review now that a PR is
                # open (issue #572) — but ONLY when the build passed. ensure_pr
                # deliberately opens a PR even on a FAILED build (so the human
                # sees the broken diff), so gating on pr_url alone moved the card
                # to In Review on a red build, telling the board the work is ready
                # for review when it isn't (review blocker #9a). Gate on build_ok
                # to mirror the Linear twin, which only transitions on success
                # (react_task_finished: `if transition_state and success`). A
                # build-failed PR leaves the card In Progress with the failure
                # comment. No-op for non-Jira tasks; best-effort.
                if build_passed:
                    _advisory(
                        transition_pr_opened,
                        config.channel_source,
                        config.channel_metadata,
                    )
                else:
                    log(
                        "TASK",
                        "Jira card NOT moved to In Review — PR opened with a FAILED build "
                        "(build_ok=False); leaving it In Progress with the failure comment (#9a).",
                    )

            # Overall status: do not infer success from PR/build when the SDK never
            # emitted ResultMessage (agent_status=unknown) — that masks protocol gaps.
            # Gating honors each verify step's declared ``gate`` via the runner's
            # gate_status (#301); an undeclared verify_lint never gates (legacy).
            build_ok = _apply_post_hook_gates(
                _workflow,
                read_only=workflow_read_only,
                build_passed=build_passed,
                lint_passed=lint_passed,
                # setup defaults assume green-before, so a post-agent failure IS
                # counted as a regression (conservative).
                build_before=setup.build_before,
                lint_before=setup.lint_before,
            )
            overall_status, result_error = _resolve_overall_task_status(
                agent_result,
                build_ok=build_ok,
                pr_url=pr_url,
                build_timed_out=build_timed_out,
                # A read-only workflow never gates (WORKFLOWS.md) and changes no
                # code, so a build killed by the host leaves nothing unverified:
                # a review that is already posted must not be reported FAILED.
                build_infra_failed=build_infra_failed and not workflow_read_only,
            )
            # Delivery gate: a create-strategy new-work task that
            # reported success but opened no PR AND landed no commit shipped
            # nothing — fail it loudly (retryable) instead of a false COMPLETED
            # that would poison a stacked orchestration DAG (#247). Which runs the
            # gate applies to is decided in :func:`_apply_delivery_gate` alone; the
            # branch-diff it may read is skipped only when there is a PR, so a
            # normal PR-producing run pays nothing.
            commit_landed = not pr_url and _branch_has_new_commits(
                setup.repo_dir, setup.default_branch, setup.branch
            )
            no_change_reason = controlled_no_change_reason(
                agent_result,
                overall_status=overall_status,
                pr_url=pr_url,
                changed=commit_landed or (not pr_url and _workspace_changed(setup.repo_dir)),
                needs_input=needs_input,
                orchestrated=bool(config.channel_metadata.get("orchestration_id")),
            )
            overall_status, result_error = _apply_delivery_gate(
                overall_status,
                result_error,
                workflow_read_only=workflow_read_only,
                artifact_workflow=artifact_workflow,
                needs_input=needs_input,
                ensure_pr_strategy=ensure_pr_strategy,
                pr_url=pr_url,
                commit_landed=commit_landed,
                no_change_reason=no_change_reason,
            )
            # Clarify-before-spend: a hold-for-input run is a SUCCESSFUL outcome
            # (the agent did the right thing by asking), not a failure — the
            # deliverable is the question. Force success + clear any error so the
            # platform surfaces "needs input", not ❌. (The agent emitted a normal
            # ResultMessage, so overall_status is already 'success' in the common
            # case; this guards the edge where a gate/marker interaction differs.)
            if needs_input:
                overall_status = "success"
                result_error = None

            # Memory write — capture task episode and repo learnings. After the
            # verdict, because the episode records it: later tasks on this
            # repository are given the episode as what happened here before.
            memory_written = False
            effective_memory_id = memory_id or os.environ.get("MEMORY_ID", "")
            if effective_memory_id:
                memory_written = _write_memory(
                    config,
                    setup,
                    agent_result,
                    start_time,
                    overall_status == "success",
                    pr_url,
                    effective_memory_id,
                )

            # Metrics
            duration = time.time() - start_time
            disk_after = get_disk_usage(AGENT_WORKSPACE)

            # ✅/❌ on the Linear issue (removes the 👀 first so the final
            # status stands alone). No-op for non-Linear tasks. The issue moves
            # to In Review only when there is a pull request to review, like the
            # Jira card above: a clarify-and-hold run succeeds without one.
            _react_linear_task_finished(
                config,
                success=(overall_status == "success"),
                started_reaction_id=linear_eyes_reaction_id,
                transition_state=linear_transition_state and bool(pr_url),
            )

            # NOTE: the terminal status comment on the Jira issue is NOT posted
            # here. Since issue #573 the deterministic fan-out plane
            # (``cdk/src/handlers/fanout-task-events.ts`` ``dispatchToJira``)
            # owns the Jira final-status comment — it carries cost/turns/
            # duration and, crucially, fires even if this agent crashes before
            # reaching this point (max-turns, OOM). Posting here too would
            # double-comment. The agent still posts the *start* comment
            # (``comment_task_started`` above) for in-flight progress.

            # --trace trajectory S3 upload (design §10.1). Runs AFTER
            # post-hooks but BEFORE ``write_terminal`` so the resulting
            # ``trace_s3_uri`` can be persisted atomically with the
            # terminal-status transition. Fail-open: an S3 error does
            # NOT flip the task to FAILED — the trajectory is a debug
            # artifact, not a correctness gate. The same helper is also
            # invoked from the crash path below so a pipeline exception
            # still produces a usable debug artifact.
            trace_s3_uri = _maybe_upload_trace(config, trajectory, progress)

            # Did this PR-iteration actually advance the branch HEAD?
            # Compare the final HEAD to the sha captured at checkout. Unchanged
            # ⇒ a question-only iteration (no commit) ⇒ the settle reply reports
            # "answered / no change" instead of a false "✅ Updated". Only
            # meaningful for a PR workflow with a baseline sha; otherwise None
            # (the change-made / back-compat side). Best-effort — a rev-parse
            # failure leaves it None, never flips the verdict.
            code_changed: bool | None = None
            head_sha_after = ""
            if config.is_pr_workflow and setup.head_sha_before:
                head_sha_after = _head_sha(setup.repo_dir)
                if head_sha_after:
                    code_changed = head_sha_after != setup.head_sha_before
            # The agent's final text — surfaced as the answer on a no-change
            # iteration so a question gets an actual reply.
            answer_text = (agent_result.result_text or "").strip()
            # Clarify-before-spend: reuse the SAME "no change → 💬 answered" surface
            # the pr-iteration answer path uses (code_changed=False + answer_text).
            # A new_task hold makes no commit, so code_changed is naturally False;
            # set it explicitly and strip the marker line so the reviewer sees only
            # the question, not our internal sentinel.
            if needs_input:
                code_changed = False
                # Prefer the tool's ``question`` arg (clean, no marker); fall back
                # to the final message with the legacy sentinel stripped.
                answer_text = clarification_q.strip() or _strip_needs_input_marker(answer_text)

            # Build TaskResult
            result = TaskResult(
                status=overall_status,
                **_agent_result_fields(agent_result, config.max_turns),
                pr_url=pr_url,
                # None, not True, for a build whose command could not run: the
                # gate did not run, and write_terminal then stores no verdict.
                build_passed=None if build_inert else build_passed,
                lint_passed=lint_passed,
                duration_s=round(duration, 1),
                task_id=config.task_id,
                disk_before=format_bytes(disk_before),
                disk_after=format_bytes(disk_after),
                disk_delta=format_bytes(disk_after - disk_before),
                prompt_version=prompt_version or None,
                memory_written=memory_written,
                error=result_error,
                trace_s3_uri=trace_s3_uri,
                # An artifact workflow carries its artifact
                # URI here so the platform can read the plan and seed sub-issues;
                # None for a normal PR workflow.
                artifact_uri=artifact_uri,
                code_changed=code_changed,
                # Only carry the answer text on a no-change iteration (where it
                # becomes the reply); a normal edit's reply is the PR link.
                answer_text=answer_text if code_changed is False else "",
                no_change_reason=no_change_reason,
                head_sha=head_sha_after,
                otel_trace_id=current_otel_trace_id(),
            )

            result_dict = result.model_dump()

            # Record terminal attributes on the root span for CloudWatch querying
            root_span.set_attribute("task.status", result.status)
            if result.cost_usd is not None:
                root_span.set_attribute("agent.cost_usd", float(result.cost_usd))
            if result.turns:
                root_span.set_attribute("agent.turns", int(result.turns))
            # On the repo path these are real bools (computed by the post hooks
            # above), except build_passed after a build that could not run;
            # coalesce for the span attribute since the field type is tri-state
            # (bool | None) for that and the repo-less/crash case.
            root_span.set_attribute("build.passed", bool(result.build_passed))
            root_span.set_attribute("lint.passed", bool(result.lint_passed))
            root_span.set_attribute("pr.url", result.pr_url or "")
            root_span.set_attribute("task.duration_s", result.duration_s)
            usage = agent_result.usage
            if usage:
                root_span.set_attribute("agent.input_tokens", usage.input_tokens)
                root_span.set_attribute("agent.output_tokens", usage.output_tokens)
                root_span.set_attribute(
                    "agent.cache_read_input_tokens",
                    usage.cache_read_input_tokens,
                )
                root_span.set_attribute(
                    "agent.cache_creation_input_tokens",
                    usage.cache_creation_input_tokens,
                )
            if result.status != "success":
                root_span.set_status(StatusCode.ERROR, str(result.error or "task did not succeed"))

            # Emit metrics to CloudWatch Logs and print summary to stdout
            print_metrics(result_dict)

            # Persist terminal state to DynamoDB
            terminal_status = "COMPLETED" if overall_status == "success" else "FAILED"
            task_state.write_terminal(config.task_id, terminal_status, result_dict)

            return result_dict

        except Exception as e:
            # Ensure the task is marked FAILED in DynamoDB even if the pipeline
            # crashes before reaching the normal terminal-state write.
            #
            # Crash-path trace upload. The
            # trajectory accumulator is exactly the artifact the user
            # enabled ``--trace`` to capture the failure with; dropping
            # it on the crash path is a silent regression against the
            # design intent. Fully wrapped in its own try/except so a
            # trace upload failure cannot mask or replace the real
            # exception (we re-raise ``e`` at the end).
            crash_trace_s3_uri: str | None = None
            try:
                crash_trace_s3_uri = _maybe_upload_trace(config, trajectory, progress)
            except Exception as upload_exc:
                log(
                    "WARN",
                    f"Crash-path trace upload failed: {type(upload_exc).__name__}: {upload_exc}",
                )

            agent_for_chain = agent_result
            combined = _chain_prior_agent_error(agent_for_chain, e)
            crash_result = TaskResult(
                status="error",
                error=combined,
                task_id=config.task_id,
                **_agent_result_fields(agent_for_chain, config.max_turns),
                duration_s=round(time.time() - start_time, 1),
                trace_s3_uri=crash_trace_s3_uri,
                # Still inside `with task_span()`, so the id is live — capture it
                # here too or FAILED tasks (the primary post-mortem case for the
                # replay bundle, #515) persist otel_trace_id: null.
                otel_trace_id=current_otel_trace_id(),
            )
            crash_dict = crash_result.model_dump()
            task_state.write_terminal(config.task_id, "FAILED", crash_dict)
            # Best-effort ❌ on the Linear issue so the stale 👀 doesn't linger.
            # No-op for non-Linear tasks; network/GraphQL failures are swallowed.
            # `linear_eyes_reaction_id` is initialized to None at the top of
            # this try block, so it's always bound here even if we crashed
            # before the start-reaction call assigned a real id.
            _react_linear_task_finished(
                config, success=False, started_reaction_id=linear_eyes_reaction_id
            )
            # NOTE: no Jira failure comment here — the fan-out plane's
            # ``dispatchToJira`` (issue #573) owns the Jira terminal comment
            # and fires on the platform side even when this crash path runs,
            # so posting here would double-comment. (Contrast the Linear ❌
            # reaction above, which the fan-out plane does not replicate.)
            #
            # METRICS_REPORT, as on every other terminal path: the dashboard
            # counts tasks and failures from this event alone. Last, so that
            # neither the FAILED write nor the reaction above waits for it.
            print_metrics(crash_dict)
            raise


#: Orchestrator payload keys that map to a differently-named ``run_task`` kwarg.
#: The orchestrator emits ``prompt``/``model_id``; ``run_task`` calls them
#: ``task_description``/``anthropic_model``. Everything else is a 1:1 name match.
_PAYLOAD_KEY_ALIASES = {
    "prompt": "task_description",
    "model_id": "anthropic_model",
}

#: ``run_task`` kwargs that must be coerced to ``str`` — the orchestrator may
#: emit them as numbers (issue_number, pr_number) and ``run_task`` types them as
#: strings. ``max_turns`` is coerced to int. Absent keys are left to the
#: ``run_task`` defaults.
_PAYLOAD_STR_KEYS = frozenset({"issue_number", "pr_number"})

#: Parameter names ``run_task`` accepts — computed once at import from the REAL
#: signature (not inside the function, so patching ``run_task`` in tests can't
#: shadow it). Any payload key not in this set is ignored, never passed through.
_RUN_TASK_PARAMS = frozenset(inspect.signature(run_task).parameters)

#: Orchestrator payload keys we KNOW about that ``run_task`` does not (yet)
#: accept as a parameter. Dropping one of these is expected today, but a key that
#: shows up here AND is silently dropped is exactly the "wired one side of an
#: orchestrator→agent field, forgot the other" no-op we have already hit once —
#: so we WARN when we drop one, making a future contract gap visible instead of
#: silent.
#: Keys not in this set (genuinely foreign) are dropped quietly as before.
#:
#: NB (merge note): on this branch ``run_task`` DOES accept ``build_command``,
#: ``lint_command``, ``base_branch`` and ``merge_branches`` (see its signature),
#: so those are forwarded — NOT dropped — and must NOT be listed here (they would
#: never hit the drop path). ``github_token_secret_arn`` is deliberately omitted
#: too: it is ALWAYS present and ALWAYS resolved via the
#: ``GITHUB_TOKEN_SECRET_ARN`` env in build_config, so listing it would fire the
#: WARN on 100% of ECS boots — pure noise. It falls through as a quiet
#: foreign-key drop instead.
_KNOWN_ORCHESTRATOR_KEYS = frozenset(
    {
        # AgentCore's server.py exports task_started_at as TASK_STARTED_AT, which
        # hooks._remaining_maxlifetime_s() uses to clip the Cedar HITL approval-gate
        # maxLifetime. The ECS boot path bypasses server.py and does not (yet) set
        # that env, so this key is dropped here — a silent AgentCore↔ECS HITL
        # divergence (fail-open: the clip returns None, gate uses the task default).
        # Listing it makes the drop WARN so the parity gap is visible until the ECS
        # strategy sets TASK_STARTED_AT in containerEnv (tracked as a follow-up).
        "task_started_at",
    }
)


def run_task_from_payload(payload: dict) -> dict:
    """Invoke :func:`run_task` from a full orchestrator payload dict.

    The ECS compute path (``ecs-strategy.ts``) hands the agent the *entire*
    orchestrator payload (via the #502 S3 pointer). Previously the ECS boot
    command hand-listed a subset of ``run_task`` kwargs and silently dropped the
    rest — most visibly ``channel_source``/``channel_metadata``, whose absence
    meant no Linear/Jira reactions and no channel MCP on ECS, plus ``build_command``,
    ``cedar_policies``, ``base_branch``/``merge_branches``, ``attachments``, etc.

    This maps the payload to ``run_task``'s real signature so no field can be
    silently dropped again: rename the aliased keys, filter to parameters
    ``run_task`` actually accepts (unknown keys are ignored, not passed as
    ``**kwargs`` which ``run_task`` doesn't accept), and coerce the str/int
    fields the orchestrator may emit as numbers. ``aws_region`` falls back to the
    ``AWS_REGION`` env var when the payload omits it (the boot command used to
    supply this explicitly).

    Single source of truth + unit-testable, replacing the untestable inline
    Python string that already drifted once.
    """
    kwargs: dict = {}
    for key, value in (payload or {}).items():
        target = _PAYLOAD_KEY_ALIASES.get(key, key)
        if target not in _RUN_TASK_PARAMS:
            # Not a run_task parameter — ignore. A KNOWN orchestrator key being
            # dropped is expected today but worth a breadcrumb: if run_task ever
            # grows a matching param, this WARN is where a "forgot to wire it
            # through" no-op surfaces. Foreign keys are dropped quietly.
            if key in _KNOWN_ORCHESTRATOR_KEYS and value is not None:
                log(
                    "WARN",
                    f"run_task_from_payload: dropping known orchestrator key '{key}' "
                    f"(not a run_task parameter) — consumed elsewhere or not yet wired",
                )
            continue
        if value is None:
            continue  # let run_task's default apply
        if target in _PAYLOAD_STR_KEYS:
            value = str(value)
        elif target == "max_turns":
            # Defensive: a malformed max_turns must not crash the whole boot —
            # drop it and let run_task's default apply (with a breadcrumb) rather
            # than raise. Unlike the str keys above, this is the one field with a
            # non-str coercion, so it also guards the surprising int() cases the
            # orchestrator never emits but a hand-edited payload might: a bool
            # (``int(True) == 1``) and a non-integral float (``int(3.9) == 3``)
            # would both silently become a bogus turn count.
            if isinstance(value, bool) or not isinstance(value, (int, float, str)):
                log("WARN", f"run_task_from_payload: ignoring non-integer max_turns {value!r}")
                continue
            try:
                coerced = int(value)
            except (TypeError, ValueError):
                log("WARN", f"run_task_from_payload: ignoring non-integer max_turns {value!r}")
                continue
            if isinstance(value, float) and coerced != value:
                log("WARN", f"run_task_from_payload: ignoring non-integral max_turns {value!r}")
                continue
            value = coerced
        kwargs[target] = value

    kwargs.setdefault("aws_region", os.environ.get("AWS_REGION", ""))
    return run_task(**kwargs)


def main():
    config = get_config()

    print("Task configuration loaded.", flush=True)
    print()

    if config.dry_run:
        print("Dry run mode detected.", flush=True)
        # Context hydration for dry run
        if config.issue_number:
            config.issue = fetch_github_issue(
                config.repo_url, config.issue_number, config.github_token
            )
        prompt = assemble_prompt(config)
        dry_setup = RepoSetup(
            repo_dir=f"{AGENT_WORKSPACE}/{config.task_id}",
            branch=f"bgagent/{config.task_id}/dry-run",
            default_branch="main",
            notes=["(dry run — setup not executed)"],
        )
        system_prompt = build_system_prompt(config, dry_setup, None, config.system_prompt_overrides)
        system_prompt_hash = hashlib.sha256(system_prompt.encode("utf-8")).hexdigest()[:12]
        prompt_hash = hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:12]
        print("\n--- SYSTEM PROMPT (REDACTED) ---")
        print(f"length={len(system_prompt)} chars sha256={system_prompt_hash}", flush=True)
        print("\n--- USER PROMPT (REDACTED) ---")
        print(f"length={len(prompt)} chars sha256={prompt_hash}", flush=True)
        print("\n--- DRY RUN COMPLETE ---")
        return

    # Run the full pipeline.  run_task() is sync and calls asyncio.run()
    # internally, so main() must NOT be async (nested asyncio.run() is illegal).
    result = run_task(
        repo_url=config.repo_url,
        task_description=config.task_description,
        issue_number=config.issue_number,
        github_token=config.github_token,
        anthropic_model=config.anthropic_model,
        max_turns=config.max_turns,
        max_budget_usd=config.max_budget_usd,
        aws_region=config.aws_region,
        system_prompt_overrides=config.system_prompt_overrides,
        trace=config.trace,
        user_id=config.user_id,
    )

    # Exit with error if agent failed
    if result["status"] != "success":
        sys.exit(1)


if __name__ == "__main__":
    main()
