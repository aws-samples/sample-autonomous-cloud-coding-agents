"""Unit tests for pipeline task outcome resolution and error chaining."""

from unittest.mock import MagicMock, patch

import pytest

from config import NEEDS_INPUT_MARKER
from hooks import _record_blocker_reason
from models import AgentResult, RepoSetup, TaskConfig
from pipeline import (
    _apply_delivery_gate,
    _chain_prior_agent_error,
    _compute_turns_completed,
    _deliver_plan_artifact,
    _resolve_overall_task_status,
    _starts_with_needs_input_marker,
    _strip_needs_input_marker,
)
from workflow import Step, load_workflow


class TestNeedsInputMarker:
    """Clarify-before-spend (UX #4): detect + strip the hold-and-ask marker."""

    def test_detects_marker_on_first_line(self):
        text = f"{NEEDS_INPUT_MARKER}\nWhich page feels slow — the dashboard or the list?"
        assert _starts_with_needs_input_marker(text) is True

    def test_detects_marker_after_leading_blank_lines(self):
        text = f"\n\n{NEEDS_INPUT_MARKER} What target latency are you aiming for?"
        assert _starts_with_needs_input_marker(text) is True

    def test_ignores_marker_buried_mid_message(self):
        # A stray mention deep in prose is NOT a hold signal — only the first line.
        text = f"I made the change.\nBy the way {NEEDS_INPUT_MARKER} is our sentinel."
        assert _starts_with_needs_input_marker(text) is False

    def test_none_or_empty_is_not_a_hold(self):
        assert _starts_with_needs_input_marker(None) is False
        assert _starts_with_needs_input_marker("") is False
        assert _starts_with_needs_input_marker("Just a normal answer.") is False

    def test_strip_removes_leading_marker_only(self):
        text = f"{NEEDS_INPUT_MARKER}\nWhich part is slow?"
        assert _strip_needs_input_marker(text) == "Which part is slow?"
        # Idempotent-ish: no marker → unchanged (trimmed).
        assert _strip_needs_input_marker("  plain question?  ") == "plain question?"


class TestResolveOverallTaskStatus:
    def test_success_with_build_ok(self):
        ar = AgentResult(status="success")
        status, err = _resolve_overall_task_status(ar, build_ok=True, pr_url="https://pr")
        assert status == "success"
        assert err is None

    def test_end_turn_with_build_ok(self):
        ar = AgentResult(status="end_turn")
        status, err = _resolve_overall_task_status(ar, build_ok=True, pr_url=None)
        assert status == "success"
        assert err is None

    def test_success_preserves_existing_error(self):
        """If agent reports success with a non-fatal error, it's preserved on success."""
        ar = AgentResult(status="success", error="non-fatal warning")
        status, err = _resolve_overall_task_status(ar, build_ok=True, pr_url=None)
        assert status == "success"
        assert err == "non-fatal warning"

    def test_success_with_build_failed(self):
        ar = AgentResult(status="success")
        status, err = _resolve_overall_task_status(ar, build_ok=False, pr_url="https://pr")
        assert status == "error"
        assert err is not None
        assert "agent_status='success'" in err
        assert "build_ok=False" in err

    def test_success_with_build_TIMED_OUT_marks_timeout_distinctly(self):
        # A build that exceeded the time limit must read as a
        # TIMEOUT, not a generic build failure. The error_message carries
        # ``build_ok=timeout`` so the platform's failure copy says "timed out".
        ar = AgentResult(status="success")
        status, err = _resolve_overall_task_status(
            ar, build_ok=False, pr_url="https://pr", build_timed_out=True
        )
        assert status == "error"
        assert err is not None
        assert "build_ok=timeout" in err
        assert "build_ok=False" not in err  # not the generic-failure marker

    def test_build_failed_but_not_timeout_keeps_false_marker(self):
        ar = AgentResult(status="success")
        _, err = _resolve_overall_task_status(
            ar, build_ok=False, pr_url="https://pr", build_timed_out=False
        )
        assert err is not None
        assert "build_ok=False" in err
        assert "timeout" not in err

    def test_infra_failed_build_forces_error_even_when_gate_would_pass(self):
        # The build was killed by ENOSPC/OOM (build_infra_failed).
        # Even if the regression-only gate would pass (build_ok=True — e.g. the
        # pre-agent baseline was ALSO infra-killed, so "already red → not a
        # regression"), we must NOT report a false ✅ on unverified code. Forces
        # an error with a build_ok=infra marker for the platform's honest copy.
        ar = AgentResult(status="success", error=None)
        overall, err = _resolve_overall_task_status(
            ar,
            build_ok=True,
            pr_url="https://pr",
            build_infra_failed=True,
        )
        assert overall == "error"
        assert "build_ok=infra" in (err or "")

    def test_infra_failed_marker_present_when_gate_also_fails(self):
        ar = AgentResult(status="end_turn", error=None)
        overall, err = _resolve_overall_task_status(
            ar,
            build_ok=False,
            pr_url=None,
            build_infra_failed=True,
        )
        assert overall == "error"
        assert "build_ok=infra" in (err or "")

    def test_unknown_is_always_error_even_with_pr(self):
        ar = AgentResult(status="unknown", error=None)
        overall, err = _resolve_overall_task_status(
            ar,
            build_ok=True,
            pr_url="https://github.com/o/r/pull/1",
        )
        assert overall == "error"
        assert err is not None
        assert "ResultMessage" in (err or "")
        assert "unknown" in (err or "").lower()

    @pytest.mark.parametrize("build_ok", [True, False])
    def test_unknown_merges_existing_agent_error(self, build_ok):
        ar = AgentResult(status="unknown", error="receive_response() failed: boom")
        overall, err = _resolve_overall_task_status(ar, build_ok=build_ok, pr_url=None)
        assert overall == "error"
        assert err is not None
        assert "receive_response() failed: boom" in err
        assert "ResultMessage" in err

    @pytest.mark.parametrize("build_ok", [True, False])
    def test_error_status_without_message_gets_default(self, build_ok):
        ar = AgentResult(status="error", error=None)
        overall, err = _resolve_overall_task_status(ar, build_ok=build_ok, pr_url=None)
        assert overall == "error"
        assert err is not None
        assert "agent_status='error'" in err

    def test_error_status_preserves_agent_error(self):
        ar = AgentResult(status="error", error="OOM killed")
        status, err = _resolve_overall_task_status(ar, build_ok=False, pr_url=None)
        assert status == "error"
        assert err == "OOM killed"

    def test_error_promotes_latched_blocker_reason(self):
        # #251 carry-path: a hook-detected blocker with no SDK error message is
        # promoted into the terminal reason so the CDK classifier gives a remedy.
        _record_blocker_reason("egress_denied", "blocked host", resource="pypi.org")
        ar = AgentResult(status="error", error=None)
        overall, err = _resolve_overall_task_status(ar, build_ok=True, pr_url=None)
        assert overall == "error"
        assert err == "BLOCKED[egress_denied]: blocked host (resource: pypi.org)"

    def test_specific_agent_error_wins_over_latched_blocker(self):
        # A concrete SDK error must NOT be overwritten by the latch.
        _record_blocker_reason("egress_denied", "blocked host", resource="pypi.org")
        ar = AgentResult(status="error", error="receive_response() failed: boom")
        overall, err = _resolve_overall_task_status(ar, build_ok=True, pr_url=None)
        assert overall == "error"
        assert err == "receive_response() failed: boom"

    def test_unknown_status_promotes_latched_blocker(self):
        # An egress denial that kills outbound calls is a likely cause of a
        # missing ResultMessage (agent_status=unknown). The precise blocker
        # reason must win over the generic SDK-no-result message.
        _record_blocker_reason("egress_denied", "blocked host", resource="pypi.org")
        ar = AgentResult(status="unknown", error=None)
        overall, err = _resolve_overall_task_status(ar, build_ok=False, pr_url=None)
        assert overall == "error"
        assert err == "BLOCKED[egress_denied]: blocked host (resource: pypi.org)"

    def test_unknown_status_without_blocker_uses_sdk_message(self):
        ar = AgentResult(status="unknown", error=None)
        overall, err = _resolve_overall_task_status(ar, build_ok=False, pr_url=None)
        assert overall == "error"
        assert "ResultMessage" in (err or "")

    def test_error_status_preserves_bedrock_entitlement_message(self):
        """Runner maps ResultMessage.is_error to agent_status=error; pipeline must fail."""
        ar = AgentResult(
            status="error",
            error=(
                "The model us.anthropic.claude-sonnet-4-6 is not available "
                "on your bedrock deployment."
            ),
        )
        overall, err = _resolve_overall_task_status(ar, build_ok=True, pr_url=None)
        assert overall == "error"
        assert err is not None
        assert "not available" in err


class TestDeliveryGate:
    """A create-strategy new-work task that reported success but shipped
    NOTHING (no PR AND no commit) must be failed loudly, not COMPLETED —
    otherwise the platform reports success for work that was lost.

    Common args factory keeps each case to just the axis under test."""

    @staticmethod
    def _gate(
        overall_status: str = "success",
        result_error: str | None = None,
        *,
        workflow_read_only: bool = False,
        artifact_workflow: bool = False,
        needs_input: bool = False,
        ensure_pr_strategy: str = "create",
        pr_url: str | None = None,
        commit_landed: bool = False,
    ) -> tuple[str, str | None]:
        # Explicit typed kwargs (not **overrides) so `ty` can check each arg
        # against _apply_delivery_gate's signature.
        return _apply_delivery_gate(
            overall_status,
            result_error,
            workflow_read_only=workflow_read_only,
            artifact_workflow=artifact_workflow,
            needs_input=needs_input,
            ensure_pr_strategy=ensure_pr_strategy,
            pr_url=pr_url,
            commit_landed=commit_landed,
        )

    def test_success_no_pr_no_commit_becomes_lost(self):
        # The lost-deliverable case: agent-success, create strategy, nothing shipped.
        overall, err = self._gate()
        assert overall == "error"
        assert err is not None
        assert "deliverable=lost" in err

    def test_success_no_pr_but_commit_landed_is_no_pr(self):
        # A commit reached the branch but the PR failed to open — recoverable,
        # and the copy must say the work is NOT gone.
        overall, err = self._gate(commit_landed=True)
        assert overall == "error"
        assert err is not None
        assert "deliverable=no_pr" in err

    def test_success_with_pr_is_untouched(self):
        overall, err = self._gate(pr_url="https://github.com/o/r/pull/1")
        assert overall == "success"
        assert err is None

    def test_read_only_success_no_pr_stays_success(self):
        # pr_review ships no PR by design — never gate it.
        overall, err = self._gate(workflow_read_only=True)
        assert overall == "success"
        assert err is None

    def test_artifact_workflow_success_no_pr_stays_success(self):
        # An artifact workflow delivers an artifact_uri, not a PR.
        overall, err = self._gate(artifact_workflow=True)
        assert overall == "success"
        assert err is None

    def test_needs_input_success_no_pr_stays_success(self):
        # Clarify-and-hold is the one sanctioned new_task no-op.
        overall, err = self._gate(needs_input=True)
        assert overall == "success"
        assert err is None

    def test_non_create_strategy_success_no_pr_stays_success(self):
        # pr_iteration (push_resolve/resolve) legitimately opens no NEW PR.
        overall, err = self._gate(ensure_pr_strategy="push_resolve")
        assert overall == "success"
        assert err is None

    def test_already_error_is_left_error(self):
        # A task that already failed for another reason keeps that reason —
        # the gate only promotes a FALSE success, never rewrites a real error.
        overall, err = self._gate(overall_status="error", result_error="build failed")
        assert overall == "error"
        assert err == "build failed"

    def test_lost_reason_matches_classifier_pattern(self):
        # Contract with the CDK error-classifier: the reason must carry the
        # ``deliverable=lost`` token the classifier keys on.
        _, err = self._gate()
        assert err is not None
        assert "agent_status=success" in err
        assert "deliverable=lost" in err

    def test_lost_reason_names_both_lost_work_and_a_run_that_changed_nothing(self):
        # The gate cannot tell the two apart (#751). Slack and the CLI print this reason as it is.
        _, err = self._gate()
        assert err is not None
        assert "the agent made no change" in err
        assert "its changes did not land" in err


class TestArtifactOfATaskWithARepository:
    """``_deliver_plan_artifact``: what a task with a repository delivers when the
    primary outcome of its workflow is an artifact. The agent's last message goes
    through each ``deliver_artifact`` step of the workflow, to the target the step
    names, and each step is announced like a step the workflow runner runs."""

    _ANSWER = "The parser is in src/parse.py."
    _URI = "s3://artifacts-bkt/artifacts/t-1/result.md"

    @staticmethod
    def _deliver(workflow, agent_result: AgentResult, monkeypatch):
        """Deliver for task ``t-1``. Returns what the function returned, the S3
        client it was given and the milestones it wrote, in order."""
        monkeypatch.setenv("ARTIFACTS_BUCKET_NAME", "artifacts-bkt")
        s3, progress = MagicMock(), MagicMock()
        config = TaskConfig(repo_url="o/r", aws_region="us-east-1", task_id="t-1")
        setup = RepoSetup(repo_dir="/workspace/t-1", branch="bgagent/t-1/x")
        with patch("aws_session.tenant_client", return_value=s3):
            uri = _deliver_plan_artifact(
                workflow, config, None, progress, None, setup, "Where is the parser?", agent_result
            )
        milestones = [call.args for call in progress.write_agent_milestone.call_args_list]
        return uri, s3, milestones

    @pytest.mark.parametrize("workflow_id", ["default/agent-v1", "knowledge/web-research-v1"])
    @pytest.mark.parametrize("status", ["success", "end_turn"])
    def test_answer_goes_to_the_bucket_and_into_the_events(self, monkeypatch, workflow_id, status):
        # Both workflows name the target s3_and_comment, in a step they call
        # "deliver". The verdict counts both statuses as a success of the agent.
        answered = AgentResult(status=status, result_text=self._ANSWER)

        uri, s3, milestones = self._deliver(load_workflow(workflow_id), answered, monkeypatch)

        assert uri == self._URI
        s3.put_object.assert_called_once_with(
            Bucket="artifacts-bkt",
            Key="artifacts/t-1/result.md",
            Body=self._ANSWER.encode(),
            ContentType="text/markdown",
        )
        assert milestones == [
            ("step:deliver:start",),
            ("delivered_comment", self._ANSWER),
            ("step:deliver:succeeded",),
            ("artifact_delivered", uri),
        ]

    @pytest.mark.parametrize(
        ("delivery_steps", "announced"),
        [
            (
                [{"name": "note", "target": "comment"}, {"name": "upload", "target": "s3"}],
                [
                    "step:note:start",
                    "delivered_comment",
                    "step:note:succeeded",
                    "step:upload:start",
                    "step:upload:succeeded",
                    "artifact_delivered",
                ],
            ),
            (
                [{"name": "upload", "target": "s3"}, {"name": "note", "target": "comment"}],
                [
                    "step:upload:start",
                    "step:upload:succeeded",
                    "step:note:start",
                    "delivered_comment",
                    "step:note:succeeded",
                    "artifact_delivered",
                ],
            ),
            # Neither a name nor a target: the step goes by its kind and delivers to s3.
            (
                [{}],
                [
                    "step:deliver_artifact:start",
                    "step:deliver_artifact:succeeded",
                    "artifact_delivered",
                ],
            ),
        ],
        ids=["comment, then bucket", "bucket, then comment", "step without name and target"],
    )
    def test_each_delivery_step_delivers_to_its_own_target_in_the_order_of_the_workflow(
        self, monkeypatch, delivery_steps, announced
    ):
        # A workflow may declare more than one delivery step: the validator asks
        # that one of them produce the artifact, not that the first one does.
        default = load_workflow("default/agent-v1")
        steps = [step for step in default.steps if step.kind != "deliver_artifact"]
        steps += [Step(kind="deliver_artifact", **fields) for fields in delivery_steps]
        workflow = default.model_copy(update={"id": "synthetic/deliveries-v1", "steps": steps})
        answered = AgentResult(status="success", result_text=self._ANSWER)

        uri, s3, milestones = self._deliver(workflow, answered, monkeypatch)

        assert uri == self._URI
        s3.put_object.assert_called_once()
        assert [name for name, *_details in milestones] == announced

    def test_workflow_without_a_delivery_step_delivers_to_the_bucket_only(self, monkeypatch):
        # The coding workflow with an artifact as its outcome: it declares no
        # deliver_artifact step, so the target is s3.
        coding = load_workflow("coding/new-task-v1")
        planning = coding.model_copy(
            update={
                "id": "synthetic/artifact-repoful-v1",
                "terminal_outcomes": coding.terminal_outcomes.model_copy(
                    update={"primary": "artifact"}
                ),
            }
        )
        answered = AgentResult(status="success", result_text=self._ANSWER)

        uri, s3, milestones = self._deliver(planning, answered, monkeypatch)

        assert uri == self._URI
        s3.put_object.assert_called_once()
        assert milestones == [("artifact_delivered", uri)]

    @pytest.mark.parametrize(
        "ended",
        [
            AgentResult(status="error", error="Agent session error (subtype='error_max_turns')"),
            # A stream that ended without a result message.
            AgentResult(status="unknown"),
            # Stopped by an error with a partial answer: not delivered either.
            AgentResult(status="error", error="budget exceeded", result_text="So far: ..."),
        ],
        ids=["turn limit", "no result message", "partial answer"],
    )
    def test_nothing_is_delivered_for_an_agent_that_did_not_succeed(self, monkeypatch, ended):
        uri, s3, milestones = self._deliver(load_workflow("default/agent-v1"), ended, monkeypatch)

        assert uri is None
        s3.put_object.assert_not_called()
        assert milestones == []


class TestChainPriorAgentError:
    def test_none_agent_result_returns_exception_only(self):
        exc = RuntimeError("post-hook crash")
        assert _chain_prior_agent_error(None, exc) == "RuntimeError: post-hook crash"

    def test_agent_with_error_chains_both(self):
        ar = AgentResult(status="error", error="SDK timeout")
        exc = ValueError("PR creation failed")
        result = _chain_prior_agent_error(ar, exc)
        assert result == "SDK timeout; subsequent failure: ValueError: PR creation failed"

    def test_agent_error_status_without_error_message(self):
        ar = AgentResult(status="error")
        exc = OSError("disk full")
        result = _chain_prior_agent_error(ar, exc)
        assert result == "Agent reported status=error; subsequent failure: OSError: disk full"

    def test_agent_success_returns_exception_only(self):
        ar = AgentResult(status="success")
        exc = RuntimeError("unexpected")
        assert _chain_prior_agent_error(ar, exc) == "RuntimeError: unexpected"

    def test_agent_unknown_no_error_returns_exception_only(self):
        ar = AgentResult(status="unknown")
        exc = TypeError("bad arg")
        assert _chain_prior_agent_error(ar, exc) == "TypeError: bad arg"


class TestComputeTurnsCompleted:
    """Rev-5 DATA-1: ``turns_completed`` never exceeds ``max_turns``; a count at or
    below the cap passes through. The agent status plays no part: the runner
    reports a max-turns stop as ``error``, so a clamp that waited for
    ``error_max_turns`` never fired."""

    @pytest.mark.parametrize("turns", [3, 5, 6, 7])
    def test_turns_below_the_cap_pass_through_unchanged(self, turns):
        # The agent stopped before the cap, cleanly or on an error. No clamp,
        # and no invented turns.
        assert _compute_turns_completed(turns, max_turns=10) == turns

    def test_count_above_the_cap_is_clamped(self):
        assert _compute_turns_completed(11, max_turns=10) == 10

    def test_exact_max_passes_through(self):
        assert _compute_turns_completed(10, max_turns=10) == 10

    def test_limit_of_zero_is_no_cap(self):
        # The SDK hands --max-turns to the CLI only for a truthy value, so a run
        # with max_turns 0 (MAX_TURNS=0 in batch mode) has no turn limit. Its
        # turns are not zero.
        assert _compute_turns_completed(37, max_turns=0) == 37

    def test_missing_count_round_trips(self):
        # A missing count must round-trip as None so writers can detect
        # "no turn counter available" vs "zero turns".
        assert _compute_turns_completed(None, max_turns=10) is None

    def test_zero_count_round_trips(self):
        # Zero is treated the same as None (falsy) so we don't clamp it to a
        # negative / nonsensical value.
        assert _compute_turns_completed(0, max_turns=10) == 0


class TestMaxTurnsStuckEnrichment:
    """Wiring seam (#600): _resolve_overall_task_status enriches a max_turns
    reason with the stuck-guard summary (hooks.last_stuck_summary). Previously
    tested only at its two pure endpoints; this drives the append itself."""

    @staticmethod
    def _turn_limit_stop(suffix: str = "") -> AgentResult:
        """What the runner reports for a stop at the turn limit: status ``error``
        and the error text it builds from the CLI's result message."""
        from types import SimpleNamespace

        from runner import _result_error_text

        message = SimpleNamespace(
            result=None, subtype="error_max_turns", errors=["Reached maximum number of turns (30)"]
        )
        return AgentResult(status="error", error=_result_error_text(message) + suffix)

    def test_max_turns_appends_stuck_summary(self, monkeypatch):
        import hooks

        summary = "last tool calls repeated: git push — invalid credentials"
        monkeypatch.setattr(hooks, "last_stuck_summary", lambda: summary)
        ar = self._turn_limit_stop()
        _, err = _resolve_overall_task_status(ar, build_ok=False, pr_url=None)
        assert err is not None
        assert "error_max_turns" in err
        assert summary in err

    def test_non_max_turns_error_is_not_enriched(self, monkeypatch):
        # A generic failure must NOT pull in the stuck summary — only max_turns.
        import hooks

        monkeypatch.setattr(hooks, "last_stuck_summary", lambda: "last tool calls repeated: X")
        ar = AgentResult(status="error", error="receive_response() failed: boom")
        _, err = _resolve_overall_task_status(ar, build_ok=False, pr_url=None)
        assert err is not None
        assert "last tool calls repeated" not in err

    def test_max_turns_with_no_stuck_summary_left_unchanged(self, monkeypatch):
        # A task that used its turns productively (window not failure-dominated →
        # summary None) leaves the max_turns reason unchanged.
        import hooks

        monkeypatch.setattr(hooks, "last_stuck_summary", lambda: None)
        ar = self._turn_limit_stop()
        _, err = _resolve_overall_task_status(ar, build_ok=False, pr_url=None)
        assert err == ar.error

    def test_stuck_summary_not_double_appended(self, monkeypatch):
        # Idempotent: if the summary is already in the reason (e.g. a durable
        # re-resolution of the same result), it must not be appended twice.
        import hooks

        summary = "last tool calls repeated: git push — invalid credentials"
        monkeypatch.setattr(hooks, "last_stuck_summary", lambda: summary)
        ar = self._turn_limit_stop(suffix=f" — {summary}")
        _, err = _resolve_overall_task_status(ar, build_ok=False, pr_url=None)
        assert err is not None
        assert err.count(summary) == 1
