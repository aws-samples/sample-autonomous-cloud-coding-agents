"""Unit tests for runner.py helpers.

Pipeline tests mock ``pipeline.run_agent``; they do not exercise its SDK loop.
This module covers client/broker ownership and the narrower
``_initialize_policy_engine_and_hooks`` helper extracted in Chunk 7 so
the policy-engine bootstrap + ``pre_approvals_loaded`` emission can be
verified without spinning up the Claude Agent SDK client.
"""

from __future__ import annotations

import asyncio
import gzip
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import claude_agent_sdk as sdk
import pytest

import runner
from clarification_tool import CLARIFICATION_SERVER_NAME, CLARIFICATION_TOOL_NAME
from config import build_config
from gateway_tools import GATEWAY_SERVER_NAME, GATEWAY_URL_ENV
from models import AgentResult, TaskConfig, TokenUsage
from runner import (
    _CLAUDE_VERSION_PROBE_TIMEOUT_S,
    _DISALLOWED_TOOLS,
    _FULL_TOOL_SURFACE,
    _initialize_policy_engine_and_hooks,
    _log_claude_cli_version,
    _register_gateway_server,
    _resolve_allowed_tools,
    _resolve_disallowed_tools,
    _resolve_setting_sources,
    _resolve_tools,
    _setup_agent_env,
    _setup_bedrock_cost_attribution,
)
from telemetry import _TrajectoryWriter
from workflow import load_workflow


def _config(**overrides: Any) -> TaskConfig:
    # Use an explicitly typed dict so ty can see the heterogenous field
    # types across the TaskConfig signature (``bool`` for ``dry_run``,
    # ``int`` for ``max_turns``, etc.) rather than inferring ``dict[str, str]``
    # from the homogeneous base literal.
    base: dict[str, Any] = {
        "repo_url": "owner/repo",
        "github_token": "ghp_test",
        "aws_region": "us-east-1",
        "task_id": "t-runner-1",
    }
    base.update(overrides)
    return TaskConfig(**base)


class TestBlueprintCedarPolicyBootstrap:
    @pytest.mark.parametrize(
        "annotation",
        [
            '@tier ( "soft" )',
            '// Previously used @tier("hard").\n@tier("soft")',
        ],
    )
    @patch("hooks.build_hook_matchers")
    def test_cedar_recognizes_the_tier_despite_formatting_or_comments(
        self, _mock_build_hooks, annotation
    ):
        policy = (
            f'{annotation}\n@rule_id("review_report")\n'
            'forbid (principal, action == Agent::Action::"execute_bash", resource)\n'
            '  when { context.command == "echo report" };'
        )
        engine, _ = _initialize_policy_engine_and_hooks(
            config=_config(cedar_policies=[policy]), trajectory=None, progress=MagicMock()
        )
        decision = engine.evaluate_tool_use("Bash", {"command": "echo report"})
        assert decision.outcome == "require_approval"
        assert decision.matching_rule_ids == ("review_report",)


class TestClaudeSessionOwnership:
    @pytest.mark.parametrize("microvm", [False, True])
    @pytest.mark.parametrize(
        "failure", [None, "connect", "query", "receive", "cancel", "hook-denied"]
    )
    def test_broker_selection_and_cleanup_on_every_session_exit(
        self, monkeypatch, microvm, failure
    ):
        import claude_agent_sdk

        import microvm_credentials
        import microvm_lifecycle

        config = _config()
        context = microvm_lifecycle.register_task(config.task_id, "vm") if microvm else None
        client = MagicMock()
        client.connect = AsyncMock()
        client.query = AsyncMock()
        client.disconnect = AsyncMock()
        if failure in {"connect", "query"}:
            getattr(client, failure).side_effect = RuntimeError("synthetic failure")

        async def messages():
            if failure == "receive":
                raise RuntimeError("synthetic receive failure")
            if failure == "cancel":
                raise asyncio.CancelledError
            if failure == "hook-denied":
                if context is not None:
                    await context.tool_started("denied-call")
                    await context.tool_started("other-active-call")
                yield claude_agent_sdk.UserMessage(
                    content=[
                        claude_agent_sdk.ToolResultBlock(
                            tool_use_id="denied-call",
                            content="Project hook denied",
                            is_error=True,
                        ),
                    ]
                )
                if context is not None:
                    assert context.diagnostic_snapshot()["active_tools"] == 1
                    assert "other-active-call" in context._tools
            yield claude_agent_sdk.ResultMessage(
                subtype="success",
                duration_ms=1,
                duration_api_ms=1,
                is_error=False,
                num_turns=0,
                session_id="synthetic",
                total_cost_usd=0,
                usage={},
            )

        client.receive_response = messages
        make_client = MagicMock(return_value=client)
        monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", make_client)
        broker = MagicMock()
        broker.environment = {"ABCA_MICROVM_CREDENTIAL_BROKER": "1"}
        make_broker = MagicMock(return_value=broker)
        monkeypatch.setattr(microvm_credentials, "ScopedCredentialBroker", make_broker)
        monkeypatch.setattr(runner, "_setup_agent_env", lambda _config: None)
        monkeypatch.setattr(runner, "_log_claude_cli_version", lambda: None)
        monkeypatch.setattr(runner, "_initialize_policy_engine_and_hooks", lambda **_kw: (None, {}))
        monkeypatch.setattr(runner, "_register_gateway_server", lambda _servers, _repo: None)
        monkeypatch.setattr(runner, "build_clarification_server", lambda: None)
        monkeypatch.setattr(runner, "_ProgressWriter", MagicMock())
        monkeypatch.setattr(runner, "log_error_cw", MagicMock())
        try:
            if failure == "cancel":
                with pytest.raises(asyncio.CancelledError):
                    asyncio.run(runner.run_agent("probe", "probe", config, trajectory=MagicMock()))
            else:
                result = asyncio.run(
                    runner.run_agent("probe", "probe", config, trajectory=MagicMock())
                )
                expected = "error" if failure not in {None, "hook-denied"} else "success"
                assert result.status == expected
            options = make_client.call_args.kwargs["options"]
            if microvm:
                make_broker.assert_called_once_with(context)
                assert options.env == broker.environment
                broker.close.assert_called_once()
            else:
                make_broker.assert_not_called()
                assert options.env == {}
            client.disconnect.assert_awaited_once()
        finally:
            if context is not None:
                microvm_lifecycle.unregister_task(context)


class TestInitializePolicyEngineAndHooks:
    """Bootstrap the per-task PolicyEngine + hooks without the SDK loop.

    Chunk 7 verifies two new behaviors:
      1. ``initial_approval_gate_count`` from ``TaskConfig`` reaches
         ``PolicyEngine.__init__`` so a container restart resumes the
         cumulative gate budget (§13.6).
      2. ``pre_approvals_loaded`` is emitted to the progress writer
         right after PolicyEngine init so the live SSE stream reports
         the starting posture (§4 step 7, §11.1).
    """

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_initial_approval_gate_count_threaded_to_engine(
        self, mock_policy_engine, _mock_build_hooks
    ):
        config = _config(initial_approval_gate_count=17)
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        assert mock_policy_engine.called
        kwargs = mock_policy_engine.call_args.kwargs
        assert kwargs["initial_approval_gate_count"] == 17

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_zero_initial_approval_gate_count_omits_kwarg(
        self, mock_policy_engine, _mock_build_hooks
    ):
        # Default path (fresh task, no restart). Helper omits the kwarg
        # so PolicyEngine falls back to its own default of 0 — avoids
        # threading 0 explicitly and keeps legacy construction surface.
        config = _config(initial_approval_gate_count=0)
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        kwargs = mock_policy_engine.call_args.kwargs
        assert "initial_approval_gate_count" not in kwargs

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_initial_approvals_and_timeout_threaded(self, mock_policy_engine, _mock_build_hooks):
        config = _config(
            initial_approvals=["tool_type:Read", "rule:force_push_any"],
            approval_timeout_s=600,
        )
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        kwargs = mock_policy_engine.call_args.kwargs
        assert kwargs["initial_approvals"] == ["tool_type:Read", "rule:force_push_any"]
        assert kwargs["task_default_timeout_s"] == 600

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_read_only_threaded_to_engine(self, mock_policy_engine, _mock_build_hooks):
        # SECURITY (#248 Phase 2a): config.read_only MUST reach
        # PolicyEngine(read_only=...) — that is the seam between "config computes
        # read_only" and "Cedar enforces context.read_only". Without this
        # assertion, dropping the kwarg passes every other test while silently
        # disabling the Write/Edit hard-deny for read-only workflows.
        config = _config(read_only=True)
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        assert mock_policy_engine.call_args.kwargs["read_only"] is True

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_writeable_read_only_false_threaded_to_engine(
        self, mock_policy_engine, _mock_build_hooks
    ):
        config = _config(read_only=False)
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        assert mock_policy_engine.call_args.kwargs["read_only"] is False

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_pre_approvals_loaded_emitted_with_initial_scopes(
        self, _mock_policy_engine, _mock_build_hooks
    ):
        config = _config(initial_approvals=["tool_type:Read", "all_session"])
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        progress.write_approval_pre_approvals_loaded.assert_called_once_with(
            count=2, scopes=["tool_type:Read", "all_session"]
        )

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_pre_approvals_loaded_emitted_with_zero_count_when_empty(
        self, _mock_policy_engine, _mock_build_hooks
    ):
        # §4 step 7: emit even when no pre-approvals — "no seeded scopes"
        # must be explicit in the live stream, not inferred from silence.
        config = _config()
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        progress.write_approval_pre_approvals_loaded.assert_called_once_with(count=0, scopes=[])

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_user_id_threaded_to_hook_matchers(self, _mock_policy_engine, mock_build_hooks):
        # E2E regression: a missing user_id on the approval row lands an
        # empty string on the TaskApprovalsTable ``user_id-status-index``
        # GSI key, which DynamoDB rejects with ValidationException, and
        # every approval-gate request fails silently. The hook writer
        # needs ``user_id`` from the task payload — runner must thread
        # ``config.user_id`` into ``build_hook_matchers``.
        config = _config(user_id="cog-sub-0123")
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        kwargs = mock_build_hooks.call_args.kwargs
        assert kwargs["user_id"] == "cog-sub-0123"

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_helper_returns_engine_and_hooks(self, mock_policy_engine, mock_build_hooks):
        engine_instance = MagicMock()
        hooks_instance = [MagicMock()]
        mock_policy_engine.return_value = engine_instance
        mock_build_hooks.return_value = hooks_instance

        engine, hooks = _initialize_policy_engine_and_hooks(
            config=_config(), trajectory=None, progress=MagicMock()
        )

        assert engine is engine_instance
        assert hooks is hooks_instance

    # --- Chunk 7b: approval_gate_cap fanout to PolicyEngine -----------------

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_approval_gate_cap_threaded_to_engine_when_set(
        self, mock_policy_engine, _mock_build_hooks
    ):
        # Chunk 7b: submit-time-resolved cap on TaskConfig must reach
        # PolicyEngine so blueprint overrides (or the default-50 frozen
        # at submit) apply on every container, including restarts.
        config = _config(approval_gate_cap=200)
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        kwargs = mock_policy_engine.call_args.kwargs
        assert kwargs["approval_gate_cap"] == 200

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_approval_gate_cap_omitted_when_none(self, mock_policy_engine, _mock_build_hooks):
        # Legacy tasks (pre-Chunk-7b) don't carry approval_gate_cap.
        # Helper must NOT thread None — the engine's default-50
        # fallback is what makes the legacy behavior preserved.
        config = _config(approval_gate_cap=None)
        progress = MagicMock()

        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=progress)

        kwargs = mock_policy_engine.call_args.kwargs
        assert "approval_gate_cap" not in kwargs

    # --- Chunk 7c: cap + source surfaced in the init log line ---------------

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_init_log_includes_cap_and_threaded_source(
        self, _mock_policy_engine, _mock_build_hooks, capfd
    ):
        # Non-None cap came from the orchestrator payload (blueprint value
        # or the platform-default-50 frozen on the TaskRecord at submit).
        # Log must surface the value + ``approval_gate_cap_source=threaded``
        # using the same key name as ``create-task-core.ts`` so
        # CloudWatch Insights queries can join / filter across both ends
        # of the cascade without a field-name translation.
        config = _config(approval_gate_cap=200)
        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=MagicMock())

        captured = capfd.readouterr()
        assert "Cedar policy engine initialized" in captured.out
        assert "approval_gate_cap=200" in captured.out
        assert "approval_gate_cap_source=threaded" in captured.out

    @patch("hooks.build_hook_matchers")
    @patch("policy.PolicyEngine")
    def test_init_log_marks_engine_default_when_cap_none(
        self, _mock_policy_engine, _mock_build_hooks, capfd
    ):
        # Legacy task — cap falls through to ``PolicyEngine``'s own
        # default. Operator signal is ``approval_gate_cap_source=engine_default``
        # so a deploy with broken cap-plumbing (e.g. payload field
        # dropped) is visible in logs as every task reporting
        # engine_default instead of the expected threaded blueprint
        # values. ``unset`` (not ``<engine_default>``) for the numeric
        # value to avoid angle-bracket escaping in log-aggregation
        # tooling.
        config = _config(approval_gate_cap=None)
        _initialize_policy_engine_and_hooks(config=config, trajectory=None, progress=MagicMock())

        captured = capfd.readouterr()
        assert "approval_gate_cap_source=engine_default" in captured.out
        assert "approval_gate_cap=unset" in captured.out


class TestResolveAllowedTools:
    """The SDK tool surface (``allowed_tools``) is the second enforcement layer
    the design promises alongside Cedar's ``context.read_only``. These tests pin
    the seam between "config carries the workflow tool list" and "the SDK
    receives it" — previously every allowed_tools assertion lived at the
    validator/loader layer with zero coverage of the runtime hand-off (#248).
    """

    def test_workflow_tool_list_passed_through_verbatim(self):
        # A writeable workflow's declared list reaches the SDK unchanged.
        config = _config(allowed_tools=["Bash", "Read", "Write", "Edit"], read_only=False)
        assert _resolve_allowed_tools(config) == ["Bash", "Read", "Write", "Edit"]

    def test_empty_list_falls_back_to_full_surface(self):
        # Legacy/batch callers that never resolved a workflow get the built-in
        # full surface (preserves pre-#248 behavior). A copy, not the shared list.
        config = _config(allowed_tools=[], read_only=False)
        resolved = _resolve_allowed_tools(config)
        assert resolved == _FULL_TOOL_SURFACE
        assert resolved is not _FULL_TOOL_SURFACE

    def test_read_only_drops_write_and_edit_from_full_surface(self):
        # read_only with no explicit list: full surface minus Write/Edit.
        config = _config(allowed_tools=[], read_only=True)
        resolved = _resolve_allowed_tools(config)
        assert "Write" not in resolved
        assert "Edit" not in resolved
        assert resolved == ["Bash", "Read", "Glob", "Grep", "WebFetch"]

    def test_read_only_drops_write_and_edit_from_workflow_list(self):
        # Even if a (misconfigured) read-only workflow declares Write/Edit, the
        # runner strips them — the SDK can never receive a mutating tool on a
        # read-only lane. This is the defense-in-depth the HIGH finding flagged.
        config = _config(allowed_tools=["Bash", "Read", "Write", "Edit"], read_only=True)
        assert _resolve_allowed_tools(config) == ["Bash", "Read"]

    def test_read_only_drops_write_and_edit_entries_that_carry_a_specifier(self):
        # ``Edit(docs/**)`` names Edit as ``Edit`` does.
        tools = ["Bash", "Read", "Write(docs/**)", "Edit(docs/**)"]
        config = _config(allowed_tools=tools, read_only=True)
        assert _resolve_allowed_tools(config) == ["Bash", "Read"]

    def test_read_leaning_default_lane_keeps_its_restricted_list(self):
        # default/agent-v1 and web-research-v1 declare [Read, Glob, Grep,
        # WebFetch] and are read_only:false — Cedar's read_only rules do NOT
        # fire. Verify the restricted list survives intact (no fallback
        # widening): _resolve_disallowed_tools reads it to withhold Bash, Write,
        # Edit and NotebookEdit.
        restricted = ["Read", "Glob", "Grep", "WebFetch"]
        config = _config(allowed_tools=list(restricted), read_only=False)
        assert _resolve_allowed_tools(config) == restricted
        assert "Bash" not in _resolve_allowed_tools(config)
        assert "Write" not in _resolve_allowed_tools(config)


class TestResolveDisallowedTools:
    """A task's tool list decides which of ``Bash``, ``Write``, ``Edit`` and
    ``NotebookEdit`` its session is given: the SDK is told to withhold each of
    the first three that the list does not name, and ``NotebookEdit`` along with
    ``Edit``. The tools of ``_DISALLOWED_TOOLS`` are withheld from every task."""

    @pytest.mark.parametrize(
        ("tools", "withheld"),
        [
            pytest.param(list(_FULL_TOOL_SURFACE), [], id="full list"),
            pytest.param(
                ["Read", "Glob", "Grep", "WebFetch"],
                ["Bash", "Write", "Edit", "NotebookEdit"],
                id="none of the three named",
            ),
            pytest.param(["Bash", "Read"], ["Write", "Edit", "NotebookEdit"], id="Bash only"),
            pytest.param(["Read", "Write", "Edit"], ["Bash"], id="no Bash"),
            pytest.param(
                ["Bash(git status:*)", "Write(docs/**)", "Edit(docs/**)"],
                [],
                id="an entry with a specifier names its tool",
            ),
            pytest.param(
                ["BashOutput", "Write", "Edit"],
                ["Bash"],
                id="a longer name is another tool",
            ),
            pytest.param(
                ["Bash", "Write", "NotebookEdit"],
                ["Edit", "NotebookEdit"],
                id="NotebookEdit goes with Edit",
            ),
        ],
    )
    def test_withholds_bash_write_and_edit_where_not_named_and_notebookedit_with_edit(
        self, tools, withheld
    ):
        assert _resolve_disallowed_tools(tools) == [*_DISALLOWED_TOOLS, *withheld]


class TestResolveTools:
    """The SDK is told which built-in tools a session has: the tools the task's
    list names, and no other. It takes names, so an entry with a specifier is
    passed as the tool it names."""

    @pytest.mark.parametrize(
        ("allowed", "tools"),
        [
            pytest.param(list(_FULL_TOOL_SURFACE), list(_FULL_TOOL_SURFACE), id="full list"),
            pytest.param(
                ["Read", "Glob", "Grep", "WebFetch"],
                ["Read", "Glob", "Grep", "WebFetch"],
                id="a list without Bash, Write and Edit",
            ),
            pytest.param(
                ["Read", "Bash(git status:*)", "Edit(docs/**)"],
                ["Read", "Bash", "Edit"],
                id="an entry with a specifier names its tool",
            ),
            pytest.param(
                ["Bash(git status:*)", "Read", "Bash(git diff:*)", "Bash"],
                ["Bash", "Read"],
                id="a tool is named once",
            ),
        ],
    )
    def test_names_the_tool_of_each_entry_once_in_the_order_of_the_list(self, allowed, tools):
        assert _resolve_tools(allowed) == tools


class TestBedrockCostAttribution:
    """#215: wire Claude Code's Bedrock attribution channels (creds + header)."""

    def test_writes_attribution_file_and_sets_metadata_header_when_role_set(self, monkeypatch):
        monkeypatch.setenv("AGENT_SESSION_ROLE_ARN", "arn:aws:iam::1:role/SR")
        monkeypatch.delenv("ANTHROPIC_CUSTOM_HEADERS", raising=False)
        config = _config(user_id="alice", repo_url="owner/repo", task_id="t-9")

        with patch("bedrock_creds_helper.write_attribution_file") as mock_write:
            _setup_bedrock_cost_attribution(config)

        role_arn, tags = mock_write.call_args.args
        assert role_arn == "arn:aws:iam::1:role/SR"
        assert {"Key": "user_id", "Value": "alice"} in tags

        header = __import__("os").environ["ANTHROPIC_CUSTOM_HEADERS"]
        name, _, value = header.partition(": ")
        assert name == "X-Amzn-Bedrock-Request-Metadata"
        import json as _json

        assert _json.loads(value) == {
            "user_id": "alice",
            "repo": "owner/repo",
            "task_id": "t-9",
        }

    def test_no_attribution_file_when_role_unset_but_header_still_set(self, monkeypatch):
        # Local/dev: no SessionRole → no tagged creds (helper fails open), but the
        # invocation-log metadata header is still useful and harmless.
        monkeypatch.delenv("AGENT_SESSION_ROLE_ARN", raising=False)
        config = _config(user_id="bob", repo_url="o/r", task_id="t-1")
        with patch("bedrock_creds_helper.write_attribution_file") as mock_write:
            _setup_bedrock_cost_attribution(config)
        mock_write.assert_not_called()
        assert "X-Amzn-Bedrock-Request-Metadata" in __import__("os").environ.get(
            "ANTHROPIC_CUSTOM_HEADERS", ""
        )


class TestToolSurfaceHardening:
    """The off-session/defer vectors are hard-blocked via disallowed_tools (not
    the allow-list, which is auto-approve only), and repo-less tasks load no
    on-disk settings. Regression guard for the background-Workflow bug where a
    repo-less task launched a detached Workflow and finalized prematurely."""

    def test_workflow_task_agent_are_disallowed(self):
        # These must be present so they are removed from the model's context
        # even under permission_mode="bypassPermissions".
        assert "Workflow" in _DISALLOWED_TOOLS
        assert "Task" in _DISALLOWED_TOOLS
        assert "Agent" in _DISALLOWED_TOOLS

    def test_disallowed_tool_set_is_pinned(self):
        # #523: the block list is hand-enumerated ("name varies by CLI version"),
        # so a silent drop/rename would reopen the detached-work bug with nothing
        # to catch it. Pin the exact set — a deliberate change must update this,
        # forcing a look at whether a renamed off-session tool needs adding.
        assert set(_DISALLOWED_TOOLS) == {
            "Workflow",
            "Task",
            "Agent",
            "Monitor",
            "SendMessage",
            "CronCreate",
            "CronDelete",
            "CronList",
            "ScheduleWakeup",
        }

    def test_repo_less_loads_no_setting_sources(self):
        # requires_repo=False → no cloned repo → load nothing (keeps stray
        # on-disk skills that could spawn a background Workflow out of reach).
        config = _config(requires_repo=False, repo_url="", github_token="")
        assert _resolve_setting_sources(config) == []

    def test_repo_bound_loads_project_settings(self):
        config = _config(requires_repo=True)
        assert _resolve_setting_sources(config) == ["project"]

    def test_repo_optional_with_repo_loads_project_settings(self):
        # #523: a repo-optional workflow (requires_repo=False) GIVEN a repo takes
        # the clone path (pipeline gates on `not requires_repo and not repo_url`),
        # so it must load the cloned repo's ``.claude/`` config. Keying on
        # requires_repo would wrongly drop it — key on repo presence.
        config = _config(requires_repo=False, repo_url="owner/repo")
        assert _resolve_setting_sources(config) == ["project"]


class TestSetupAgentEnv:
    """Environment the Claude Code subprocess inherits."""

    def test_haiku_model_env_is_set_from_config(self, monkeypatch):
        # The env var is now sourced from config.haiku_model (not hardcoded), so
        # it is per-task overridable like ANTHROPIC_MODEL. Regression: bare
        # foundation-model id 400s on Bedrock — WebFetch's Haiku sub-calls hit
        # this — so config's default must be the us.* inference profile.
        import os

        # _setup_agent_env writes ANTHROPIC_DEFAULT_HAIKU_MODEL,
        # CLAUDE_CODE_USE_BEDROCK and CLAUDE_CODE_MODEL_CATALOG straight to
        # os.environ. Pre-claim them through monkeypatch so its teardown restores
        # them and this test can't leak into order-dependent neighbors (#523).
        monkeypatch.setenv("ANTHROPIC_DEFAULT_HAIKU_MODEL", "")
        monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "")
        monkeypatch.setenv("CLAUDE_CODE_MODEL_CATALOG", "")

        config = _config(haiku_model="us.anthropic.claude-haiku-4-5-20251001-v1:0")
        _setup_agent_env(config)
        assert (
            os.environ["ANTHROPIC_DEFAULT_HAIKU_MODEL"]
            == "us.anthropic.claude-haiku-4-5-20251001-v1:0"
        )

    def test_model_catalog_is_switched_off(self, monkeypatch):
        # Claude Code 2.1.311 and later fetch model settings on Bedrock from
        # downloads.claude.ai unless this variable says "off". The platform's DNS
        # allowlist does not name that host, and a task keeps the model table of
        # the pinned CLI, whatever value the process was started with.
        import os

        monkeypatch.setenv("ANTHROPIC_DEFAULT_HAIKU_MODEL", "")
        monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "")
        monkeypatch.setenv("CLAUDE_CODE_MODEL_CATALOG", "on")

        _setup_agent_env(_config())
        assert os.environ["CLAUDE_CODE_MODEL_CATALOG"] == "off"

    def test_instrumentation_variables_are_removed_from_the_process(self, monkeypatch):
        # The Claude Code CLI and what it starts (the Bash tool, so the target
        # repository's own Python) inherit os.environ. What the agent's
        # opentelemetry-instrument wrapper put there would make that Python try
        # to instrument itself with packages only the agent has.
        import os

        for name in (
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_MODEL_CATALOG",
        ):
            monkeypatch.setenv(name, "")
        monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318")
        monkeypatch.setenv("OTEL_PYTHON_DISTRO", "aws_distro")
        instrumentation = "/opt/venv/lib/opentelemetry/instrumentation/auto_instrumentation"
        monkeypatch.setenv("PYTHONPATH", os.pathsep.join((instrumentation, "/repo/src")))

        _setup_agent_env(_config())

        assert [name for name in os.environ if name.startswith("OTEL_")] == []
        assert os.environ["PYTHONPATH"] == "/repo/src"

    def test_python_path_of_instrumentation_only_is_removed(self, monkeypatch):
        import os

        for name in (
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_MODEL_CATALOG",
        ):
            monkeypatch.setenv(name, "")
        monkeypatch.setenv("PYTHONPATH", "/opt/venv/lib/opentelemetry/instrumentation")

        _setup_agent_env(_config())

        assert "PYTHONPATH" not in os.environ

    @pytest.mark.parametrize("repo_url", ["", "owner/repo"])
    @pytest.mark.parametrize("held", [(), ("GITHUB_TOKEN",), ("GITHUB_TOKEN", "GH_TOKEN")])
    def test_task_without_a_github_token_is_started_with_neither_variable(
        self, monkeypatch, held, repo_url
    ):
        # A task without a repository has no token, and one of a workflow that
        # leaves the repository optional may have none. The process can hold one
        # all the same: a local server is started with GITHUB_TOKEN, and
        # resolve_github_token keeps there what it fetched.
        import os

        for name in (
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_MODEL_CATALOG",
        ):
            monkeypatch.setenv(name, "")
        for name in held:
            monkeypatch.setenv(name, "ghp_held_by_the_process")

        _setup_agent_env(_config(requires_repo=False, repo_url=repo_url, github_token=""))

        assert [name for name in ("GITHUB_TOKEN", "GH_TOKEN") if name in os.environ] == []

    @pytest.mark.parametrize("requires_repo", [True, False])
    def test_task_with_a_github_token_is_started_with_it_in_both_variables(
        self, monkeypatch, requires_repo
    ):
        # The rule reads the token alone, whatever requires_repo says.
        import os

        for name in (
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_MODEL_CATALOG",
            "GITHUB_TOKEN",
            "GH_TOKEN",
        ):
            monkeypatch.setenv(name, "")

        _setup_agent_env(_config(requires_repo=requires_repo, github_token="ghp_of_the_task"))

        both = [os.environ.get(name) for name in ("GITHUB_TOKEN", "GH_TOKEN")]
        assert both == ["ghp_of_the_task", "ghp_of_the_task"]

    def test_config_default_haiku_model_is_an_inference_profile(self):
        # The platform default (no override) must be a GEO-PREFIXED profile, never a
        # bare foundation-model id — Claude 4.x cannot be invoked on-demand by bare
        # id. Asserted as "has a geo prefix" rather than "starts with us.": the
        # geography is a deploy-time choice (bedrockGeoRegion), so pinning one here
        # would fail the moment the platform default moves, which tells us nothing
        # about the property that matters.
        geos = ("global.", "us.", "us-gov.", "eu.", "apac.", "jp.", "au.")
        assert _config().haiku_model.startswith(geos)


class TestClaudeCliVersionProbe:
    """The diagnostic probe that killed every MicroVM task at turn 0 (P2-F5).

    ``agent/src/runner.py`` used ``timeout=10`` on ``claude --version``. On the
    ``lambda-microvm`` backend that failed EVERY task, reproducibly:

        TimeoutExpired: Command '['claude', '--version']' timed out after 10 seconds

    The binary answers in under a second in the same image locally; it is a 225 MiB
    statically linked ELF whose pages had never been touched before the snapshot was
    captured, so the first ``exec`` on a restored guest had to fault them all in.
    The primary fix is warming it in ``/ready`` (``server._warm_snapshot_binaries``);
    this bound is the backstop, and the point of these tests is that it stays loose.
    """

    def test_the_version_probe_bound_is_loose_enough_for_a_cold_start(self):
        # A version string for a log line: nothing branches on it, and the failure
        # mode is a dead task. Any cold-start environment must fit inside it.
        assert _CLAUDE_VERSION_PROBE_TIMEOUT_S >= 60

    def test_the_probe_passes_that_timeout_to_the_version_call_only(self, monkeypatch):
        calls: list[tuple[list[str], float]] = []

        def fake_run(argv, **kwargs):
            calls.append((list(argv), kwargs["timeout"]))
            return MagicMock(returncode=0, stdout="/usr/bin/claude\n")

        monkeypatch.setattr(runner.subprocess, "run", fake_run)
        _log_claude_cli_version()

        assert calls[0][0] == ["which", "claude"]
        assert calls[1][0] == ["claude", "--version"]
        # The PATH lookup keeps its tight bound — it touches none of the 225 MiB —
        # while the exec that DOES gets the loose one. Sharing one number would
        # either loosen a lookup that cannot hang or re-tighten the exec that can.
        assert calls[1][1] == _CLAUDE_VERSION_PROBE_TIMEOUT_S
        assert calls[0][1] < calls[1][1]

    def test_a_missing_cli_warns_and_skips_the_version_call(self, monkeypatch):
        calls: list[list[str]] = []

        def fake_run(argv, **_kwargs):
            calls.append(list(argv))
            return MagicMock(returncode=1, stdout="")

        monkeypatch.setattr(runner.subprocess, "run", fake_run)
        _log_claude_cli_version()
        # No point exec'ing a binary `which` could not find — and no exception:
        # this is diagnostics, so it must never be the thing that fails a task.
        assert calls == [["which", "claude"]]

    @pytest.mark.parametrize(
        "error",
        [
            subprocess.TimeoutExpired(["claude", "--version"], 60),
            FileNotFoundError(2, "No such file or directory", "claude"),
            PermissionError(13, "Permission denied", "claude"),
        ],
        ids=["timeout", "missing-binary", "not-executable"],
    )
    def test_a_failing_version_call_warns_instead_of_killing_the_task(
        self, monkeypatch, capfd, error
    ):
        # The other half of P2-F5. A looser timeout makes the 10 s failure unlikely,
        # not impossible — and a probe whose entire output is a log line must not be
        # able to end a task at turn 0 no matter how it fails.
        def fake_run(argv, **_kwargs):
            if argv[0] == "which":
                return MagicMock(returncode=0, stdout="/usr/bin/claude\n")
            raise error

        monkeypatch.setattr(runner.subprocess, "run", fake_run)

        _log_claude_cli_version()  # must not raise

        out = capfd.readouterr().out
        assert "claude CLI version probe failed (non-fatal)" in out
        assert type(error).__name__ in out
        # Degraded, not silent — and NOT reported as a successful probe.
        assert "claude CLI:" not in out

    def test_a_failing_path_lookup_also_only_warns(self, monkeypatch, capfd):
        # `which` itself can be absent on a minimal image; same rule applies.
        def fake_run(_argv, **_kwargs):
            raise FileNotFoundError(2, "No such file or directory", "which")

        monkeypatch.setattr(runner.subprocess, "run", fake_run)

        _log_claude_cli_version()

        assert "claude CLI version probe failed (non-fatal)" in capfd.readouterr().out

    def test_run_agent_invokes_the_cli_version_probe(self):
        sentinel = RuntimeError("stop after version probe")
        with (
            patch.object(runner, "_setup_agent_env"),
            patch.object(runner, "_log_claude_cli_version", side_effect=sentinel) as probe,
        ):
            try:
                asyncio.run(runner.run_agent("prompt", "system", _config()))
            except RuntimeError as error:
                assert error is sentinel
            else:
                raise AssertionError("run_agent continued past the version probe")

        probe.assert_called_once_with()


class TestRegisterGatewayServer:
    """The runner-side wiring that registers the AgentCore Gateway bridge.

    ``gateway_tools`` unit tests cover ``build_gateway_server`` itself; these
    pin the ``run_agent`` registration path — that a built server lands under
    ``GATEWAY_SERVER_NAME`` and that a disabled bridge adds nothing (#641 P1
    review flagged this wiring as untested / N6).
    """

    def test_registers_built_server_under_gateway_name(self):
        sentinel = object()
        with patch("runner.build_gateway_server", return_value=sentinel) as mock_build:
            mcp_servers: dict[str, Any] = {}
            _register_gateway_server(mcp_servers, "owner/repo")
        mock_build.assert_called_once_with("owner/repo")
        assert mcp_servers == {GATEWAY_SERVER_NAME: sentinel}

    def test_no_registration_when_bridge_disabled(self):
        # build_gateway_server returns None when the feature is off (URL unset)
        # or the SDK is missing — the runner must then offer no gateway tool.
        with patch("runner.build_gateway_server", return_value=None):
            mcp_servers: dict[str, Any] = {}
            _register_gateway_server(mcp_servers, "owner/repo")
        assert mcp_servers == {}

    def test_preserves_other_servers_already_registered(self):
        # Registration must be additive — a pre-registered server (e.g. the
        # clarification tool) is left untouched.
        sentinel = object()
        existing = object()
        with patch("runner.build_gateway_server", return_value=sentinel):
            mcp_servers: dict[str, Any] = {"clarification": existing}
            _register_gateway_server(mcp_servers, "owner/repo")
        assert mcp_servers == {
            "clarification": existing,
            GATEWAY_SERVER_NAME: sentinel,
        }

    def test_task_without_a_repository_is_not_offered_the_bridge(self, monkeypatch):
        # The tool of the bridge answers for the repository of the task.
        monkeypatch.setenv(GATEWAY_URL_ENV, "https://gw.example/mcp")
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        repo_less = _config(requires_repo=False, repo_url="", github_token="")
        mcp_servers: dict[str, Any] = {}

        _register_gateway_server(mcp_servers, repo_less.repo_url)
        assert mcp_servers == {}
        # The same deployment offers it to a task that has one.
        _register_gateway_server(mcp_servers, _config().repo_url)
        assert list(mcp_servers) == [GATEWAY_SERVER_NAME]

    def test_run_agent_registers_the_bridge_for_the_repository_of_the_task(self, monkeypatch):
        run = _run_agent(monkeypatch, _result(), config=_config(repo_url="Owner/Repo"))

        assert run.gateway_repo == "Owner/Repo"


def _run_agent(
    monkeypatch, *messages: Any, config: TaskConfig | None = None, **run_agent_kwargs: Any
) -> SimpleNamespace:
    """Run ``run_agent`` over ``messages`` in place of what the Claude Code CLI sends.

    The SDK client is replaced, so no CLI is started and nothing reaches Bedrock;
    the environment setup, the version probe, the policy engine and the gateway
    bridge are stubbed too. An exception among ``messages`` is raised in its place:
    a session that breaks off. ``run_agent_kwargs`` (``cwd``, ``trajectory``) are
    passed on. Returns the ``AgentResult``, the progress writer the run wrote its
    events to (a mock), the options the client was built with, the hooks that
    stand in for those of the policy engine and the repository the run asked the
    gateway bridge for.
    """
    seen: dict[str, Any] = {}
    hooks: dict[str, Any] = {}

    class Client:
        def __init__(self, options):
            seen["options"] = options

        async def connect(self):
            pass

        async def query(self, prompt):
            pass

        async def receive_response(self):
            for message in messages:
                if isinstance(message, Exception):
                    raise message
                yield message

        async def disconnect(self):
            pass

    progress = MagicMock()
    monkeypatch.setattr(sdk, "ClaudeSDKClient", Client)
    monkeypatch.setattr(runner, "_setup_agent_env", lambda _config: None)
    monkeypatch.setattr(runner, "_log_claude_cli_version", lambda: None)
    monkeypatch.setattr(runner, "_initialize_policy_engine_and_hooks", lambda **_kw: (None, hooks))
    monkeypatch.setattr(
        runner, "_register_gateway_server", lambda _servers, repo: seen.update(gateway_repo=repo)
    )
    monkeypatch.setattr(runner, "_ProgressWriter", MagicMock(return_value=progress))
    result: AgentResult = asyncio.run(
        runner.run_agent("prompt", "system", config or _config(), **run_agent_kwargs)
    )
    return SimpleNamespace(
        result=result,
        progress=progress,
        options=seen["options"],
        hooks=hooks,
        gateway_repo=seen["gateway_repo"],
    )


def _result(**fields: Any) -> sdk.ResultMessage:
    """The message that ends a run; a clean one unless ``fields`` say otherwise."""
    base: dict[str, Any] = {
        "subtype": "success",
        "duration_ms": 1200,
        "duration_api_ms": 900,
        "is_error": False,
        "num_turns": 1,
        "session_id": "session",
    }
    base.update(fields)
    return sdk.ResultMessage(**base)


class TestClarificationToolIsOfferedPerWorkflow:
    """``request_clarification`` holds a task for the requester's answer. Only the
    lane that opens a pull request reads the question the agent asked through it:
    a workflow whose pipeline path ignores the question must not be given the tool,
    or the tool tells the model that its question will be posted and nothing is."""

    @staticmethod
    def _offered(monkeypatch, workflow_id: str) -> bool:
        config = _config(resolved_workflow={"id": workflow_id, "version": "1.0.0"})
        options = _run_agent(monkeypatch, _result(), config=config).options
        return (
            CLARIFICATION_SERVER_NAME in options.mcp_servers
            and CLARIFICATION_TOOL_NAME in options.allowed_tools
        )

    def test_new_task_workflow_is_offered_the_tool(self, monkeypatch):
        assert self._offered(monkeypatch, "coding/new-task-v1") is True

    @pytest.mark.parametrize("workflow_id", sorted(runner._NO_CLARIFICATION_WORKFLOW_IDS))
    def test_excluded_workflow_is_one_that_ships_and_is_not_offered_the_tool(
        self, monkeypatch, workflow_id
    ):
        # An id that no workflow file has excludes nothing.
        assert load_workflow(workflow_id).id == workflow_id
        assert self._offered(monkeypatch, workflow_id) is False

    def test_research_workflow_is_not_offered_the_tool(self, monkeypatch):
        # Repo-less: its result is the agent's last message, uploaded as the
        # artifact. A question asked through the tool would be dropped and the
        # task would end COMPLETED.
        assert self._offered(monkeypatch, "knowledge/web-research-v1") is False


class TestOptionsOfTheSdkClient:
    """``run_agent`` hands the SDK client one options object. The tool lock, the
    policy hooks and the limits of the task all travel in it, and the session runs
    without whatever that call leaves out. The helpers that compute the pieces have
    tests of their own; these check that the pieces arrive."""

    def test_session_gets_the_tool_lock_the_hooks_and_the_limits_of_the_task(self, monkeypatch):
        config = _config(max_turns=7, max_budget_usd=1.5)
        run = _run_agent(monkeypatch, _result(), config=config, cwd="/w")

        options = run.options
        # No tool list on the config, so the full one applies: only the tools
        # that leave work running after the session are withheld.
        assert options.tools == _FULL_TOOL_SURFACE
        assert options.disallowed_tools == _DISALLOWED_TOOLS
        # Cedar policy, output screening, cancellation and nudges all run as hooks.
        assert options.hooks is run.hooks
        assert options.permission_mode == "bypassPermissions"
        assert options.setting_sources == ["project"]
        assert options.system_prompt == "system"
        assert options.cwd == "/w"
        assert options.max_turns == 7
        assert options.max_budget_usd == 1.5

    # Shown red: restore 1 MiB SDK limit (seeded locally on 007745f6, 2026-12-16)
    def test_real_sdk_transport_delivers_large_tool_output_for_screening(self, monkeypatch):
        from claude_agent_sdk._internal.transport.subprocess_cli import SubprocessCLITransport

        from hooks import post_tool_use_hook

        options = _run_agent(monkeypatch, _result()).options
        transport = SubprocessCLITransport(prompt="test", options=options)
        monkeypatch.setattr(transport, "_process", MagicMock())

        async def deliver(stdout):
            payload = {
                "type": "control_request",
                "request_id": "hook-1",
                "request": {
                    "subtype": "hook_callback",
                    "input": {
                        "tool_name": "Bash",
                        "tool_response": {"stdout": stdout, "stderr": ""},
                    },
                },
            }
            frame = json.dumps(payload) + "\n"

            async def chunks():
                for pos in range(0, len(frame), 65_536):
                    yield frame[pos : pos + 65_536]

            monkeypatch.setattr(transport, "_stdout_stream", chunks())
            message = await anext(transport.read_messages())
            return await post_tool_use_hook(message["request"]["input"], "tool-1", {})

        result = asyncio.run(deliver("complete line\n" + " " * 5_000_000))
        assert result["hookSpecificOutput"]["updatedToolOutput"] == {
            "stdout": "complete line\n[Output redacted: not screened beyond the scan limit]",
            "stderr": "",
        }
        with pytest.raises(sdk.CLIJSONDecodeError, match="maximum buffer size of 16777216"):
            asyncio.run(deliver(" " * (16 * 1024 * 1024)))

    def test_read_only_task_gets_neither_a_write_tool_nor_the_clarification_tool(self, monkeypatch):
        config = _config(read_only=True, allowed_tools=["Bash", "Read", "Write", "Edit"])
        options = _run_agent(monkeypatch, _result(), config=config).options

        assert options.allowed_tools == ["Bash", "Read"]
        assert options.tools == ["Bash", "Read"]
        # Bash, which the list names, is not among the withheld tools.
        assert options.disallowed_tools == [*_DISALLOWED_TOOLS, "Write", "Edit", "NotebookEdit"]
        assert options.mcp_servers == {}

    def test_session_has_the_built_in_tools_its_list_names_and_no_other(self, monkeypatch):
        config = _config(allowed_tools=["Read", "Glob", "Grep(TODO)", "WebFetch"])
        options = _run_agent(monkeypatch, _result(), config=config).options

        # ``tools`` is the SDK's list of the built-in tools of a session. It takes names.
        assert options.tools == ["Read", "Glob", "Grep", "WebFetch"]
        # The list as it is written stays the auto-approve list. The tool of an
        # MCP server is added there and is no built-in tool.
        written = ["Read", "Glob", "Grep(TODO)", "WebFetch"]
        assert options.allowed_tools == [*written, CLARIFICATION_TOOL_NAME]

    def test_tool_list_without_bash_write_and_edit_withholds_them_and_notebookedit(
        self, monkeypatch
    ):
        config = _config(allowed_tools=["Read", "Glob", "Grep", "WebFetch"])
        options = _run_agent(monkeypatch, _result(), config=config).options

        withheld = ["Bash", "Write", "Edit", "NotebookEdit"]
        assert options.disallowed_tools == [*_DISALLOWED_TOOLS, *withheld]

    @staticmethod
    def _options_of_each_shipped_workflow(monkeypatch) -> dict[str, Any]:
        """The options a task of each workflow file of the image runs with, by workflow id."""
        root = Path(__file__).resolve().parents[1] / "workflows"
        options = {}
        for path in sorted(root.rglob("*.yaml")):
            workflow_id = str(path.relative_to(root).with_suffix(""))
            config = build_config(
                repo_url="owner/repo",
                task_description="task",
                pr_number="1",
                github_token="ghp_test",
                aws_region="us-east-1",
                resolved_workflow={"id": workflow_id, "version": "1.0.0"},
            )
            options[workflow_id] = _run_agent(monkeypatch, _result(), config=config).options
        return options

    def test_each_shipped_workflow_has_the_built_in_tools_pinned_here(self, monkeypatch):
        # Every workflow file of the image, through the config a task of it runs
        # with: a new file or a changed tool list has to be entered below. A
        # session has no built-in tool that its line does not name. The names
        # are those of the pinned CLI, which ignores one it does not know.
        tools = {
            workflow_id: options.tools
            for workflow_id, options in self._options_of_each_shipped_workflow(monkeypatch).items()
        }

        # The tools a task's work is done with. NotebookEdit goes with Edit,
        # which refuses a notebook.
        writing = ["Bash", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "WebFetch"]
        reviewing = ["Bash", "Read", "Glob", "Grep", "WebFetch"]
        answering = ["Read", "Glob", "Grep", "WebFetch"]
        # What a coding workflow names beside them: Skill (the repository's own
        # skills and commands), TaskStop (it stops a command that runs on in the
        # background) and the built-in tools that list and read the resources of
        # an MCP server. The CLI puts those three into a session only when a
        # connected server declares resources.
        beside = ["Skill", "TaskStop"]
        resources = ["ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool"]
        assert tools == {
            "coding/new-task-v1": [*writing, *beside, *resources],
            "coding/pr-iteration-v1": [*writing, *beside, *resources],
            "coding/pr-review-v1": [*reviewing, *beside, *resources],
            "coding/restack-v1": [*writing, *beside, *resources],
            "default/agent-v1": answering,
            "knowledge/web-research-v1": answering,
        }

    def test_each_shipped_workflow_withholds_the_tools_pinned_here(self, monkeypatch):
        # Every workflow file of the image, as above.
        withheld = {
            workflow_id: [
                tool for tool in options.disallowed_tools if tool not in _DISALLOWED_TOOLS
            ]
            for workflow_id, options in self._options_of_each_shipped_workflow(monkeypatch).items()
        }

        assert withheld == {
            "coding/new-task-v1": [],
            "coding/pr-iteration-v1": [],
            "coding/pr-review-v1": ["Write", "Edit", "NotebookEdit"],
            "coding/restack-v1": [],
            "default/agent-v1": ["Bash", "Write", "Edit", "NotebookEdit"],
            "knowledge/web-research-v1": ["Bash", "Write", "Edit", "NotebookEdit"],
        }


class TestCleanResult:
    """The message that ends a run says how the run went. The runner copies it onto
    the ``AgentResult``: the pipeline takes the task's verdict, its cost and its
    token counts from there, and the final text is what a task without a repository
    delivers."""

    def test_status_final_text_cost_and_usage_are_recorded(self, monkeypatch):
        run = _run_agent(
            monkeypatch,
            _result(
                result="The cache is never invalidated.",
                total_cost_usd=0.42,
                usage={"input_tokens": 1200, "output_tokens": 340},
            ),
        )

        assert run.result.status == "success"
        assert run.result.result_text == "The cache is never invalidated."
        assert run.result.cost_usd == 0.42
        assert run.result.session_id == "session"
        assert run.result.usage == TokenUsage(input_tokens=1200, output_tokens=340)


# Credential-shaped values, assembled here so that this file holds no such literal:
# an AWS access key id, a GitHub token in a git URL, the value of a token header.
_AWS_KEY_ID = "AKIA" + "IOSFODNN7EXAMPLE"
_GIT_URL_TOKEN = "gh" + "s_" + "a1B2c3D4" * 5
_HEADER_TOKEN = "made-up-" + "0123456789"
_SECRETS = (_AWS_KEY_ID, _GIT_URL_TOKEN, _HEADER_TOKEN)
# 40 characters in the shape of a secret access key, from short pieces. The scanner
# knows such a key by the name that stands in front of it.
_AWS_SECRET_KEY = "wJalrXUt" + "nFEMI/K7" + "MDENG/bP" + "xRfiCYEX" + "AMPLEKEY"
# The key behind its name, with something between the two that a repr escapes:
# a quote (of a text that holds both kinds), a tab, a newline.
_KEY_BEHIND_ITS_NAME = [
    pytest.param(f"aws_secret_access_key='{_AWS_SECRET_KEY}' # \"prod\"", id="quoted"),
    pytest.param(f"aws_secret_access_key\t{_AWS_SECRET_KEY}", id="after a tab"),
    pytest.param(f"aws_secret_access_key:\n{_AWS_SECRET_KEY}", id="on the next line"),
]


def _assert_screened(recorded: str) -> None:
    """``recorded`` holds none of ``_SECRETS``: both steps of the screening ran."""
    for secret in _SECRETS:
        assert secret not in recorded
    # The marker of the output scanner, and the form the log redaction leaves.
    assert "[REDACTED-AWS_KEY]" in recorded
    assert "Authorization: token ***" in recorded


class TestErrorResult:
    """A result that the CLI marks as an error ends the run with status "error" and
    an error text. That text becomes the task's error message: the platform
    classifies the failure by it and quotes it in the reply to the requester."""

    def test_error_subtype_carries_the_reason_the_cli_gave(self, monkeypatch):
        # The error subtypes send no ``result``: their reason is in ``errors``.
        run = _run_agent(
            monkeypatch,
            _result(
                subtype="error_during_execution",
                is_error=True,
                errors=["queryParams builder failed: boom"],
            ),
        )

        assert run.result.status == "error"
        assert run.result.error == (
            "Agent session error (subtype='error_during_execution'): "
            "queryParams builder failed: boom"
        )

    def test_turn_limit_keeps_the_wrapper_the_classifier_reads(self, monkeypatch):
        run = _run_agent(
            monkeypatch,
            _result(
                subtype="error_max_turns",
                is_error=True,
                num_turns=31,
                errors=["Reached maximum number of turns (30)"],
            ),
        )

        # cdk/src/handlers/shared/error-classifier.ts keys on this wrapper, and
        # pipeline._resolve_overall_task_status on the subtype in it.
        assert run.result.error == "Agent session error (subtype='error_max_turns')"

    def test_several_reasons_are_all_kept(self, monkeypatch):
        run = _run_agent(
            monkeypatch,
            _result(subtype="error_during_execution", is_error=True, errors=["first", "second"]),
        )

        assert run.result.error.endswith("): first; second")

    def test_error_subtype_without_a_reason_is_the_wrapper_alone(self, monkeypatch):
        run = _run_agent(monkeypatch, _result(subtype="error_max_budget_usd", is_error=True))

        assert run.result.error == "Agent session error (subtype='error_max_budget_usd')"

    def test_failed_model_call_is_reported_with_its_result_text(self, monkeypatch):
        # A model call that the provider refuses ends the run with subtype
        # "success", ``is_error`` and the refusal as ``result``.
        refusal = "API Error: 403 You don't have access to the model with the specified model ID."
        run = _run_agent(monkeypatch, _result(is_error=True, result=f" {refusal}\n"))

        assert run.result.status == "error"
        assert run.result.error == refusal
        assert run.result.result_text == ""

    def test_reason_is_screened_before_it_is_recorded(self, monkeypatch, capfd):
        # The reason is the CLI's own account of what failed and may quote a
        # command or a URL. It is stored on the task record and posted to the
        # requester, so it is screened like tool output and redacted like a log
        # line.
        run = _run_agent(
            monkeypatch,
            _result(
                subtype="error_during_execution",
                is_error=True,
                errors=[
                    f"git push https://x-access-token:{_GIT_URL_TOKEN}@github.com/o/r failed",
                    f"denied for {_AWS_KEY_ID} with Authorization: token {_HEADER_TOKEN}",
                ],
            ),
        )

        assert run.result.error.startswith(
            "Agent session error (subtype='error_during_execution'): git push https://"
        )
        _assert_screened(run.result.error)
        _assert_screened(capfd.readouterr().out)

    # What the ``result`` of a failed run may quote, as its ``errors`` may.
    _RESULT_TEXT = (
        f"git push https://x-access-token:{_GIT_URL_TOKEN}@github.com/o/r failed: "
        f"denied for {_AWS_KEY_ID} with Authorization: token {_HEADER_TOKEN}"
    )

    def test_result_text_is_screened_before_it_is_logged_and_recorded(self, monkeypatch, capfd):
        # The text goes to three places: the log, the copy of the error for the
        # application log group and the task's error message.
        mirrored = MagicMock()
        monkeypatch.setattr(runner, "log_error_cw", mirrored)
        run = _run_agent(monkeypatch, _result(is_error=True, result=self._RESULT_TEXT))

        assert run.result.error.startswith("git push https://")
        _assert_screened(run.result.error)
        _assert_screened(capfd.readouterr().out)
        _assert_screened(mirrored.call_args.args[0])

    def test_text_of_a_result_of_subtype_error_is_screened_as_well(self, monkeypatch, capfd):
        run = _run_agent(monkeypatch, _result(subtype="error", result=self._RESULT_TEXT))

        assert run.result.error.startswith("git push https://")
        _assert_screened(run.result.error)
        _assert_screened(capfd.readouterr().out)


def _assistant(*blocks: Any, answer: str | None) -> sdk.AssistantMessage:
    """One message of the model answer ``answer``.

    The CLI sends an answer as one message per content block (thinking, text,
    each tool call), and every one of them carries the id of the answer.
    """
    return sdk.AssistantMessage(content=list(blocks), model="claude-opus-5-5", message_id=answer)


def _thinking(text: str) -> sdk.ThinkingBlock:
    return sdk.ThinkingBlock(thinking=text, signature="sig")


def _bash(tool_use_id: str, command: str) -> sdk.ToolUseBlock:
    return sdk.ToolUseBlock(id=tool_use_id, name="Bash", input={"command": command})


def _tool_result(tool_use_id: str, content: Any, is_error: bool = False) -> sdk.UserMessage:
    """What the CLI sends when a tool call has ended: a user message with its result."""
    block = sdk.ToolResultBlock(tool_use_id=tool_use_id, content=content, is_error=is_error)
    return sdk.UserMessage(content=[block])


def _turns_of(write: MagicMock) -> list[int]:
    """The ``turn`` of every event written through one progress-writer method."""
    return [call.kwargs["turn"] for call in write.call_args_list]


class TestTurnCount:
    """A turn is one answer of the model, which is what ``max_turns`` limits. The
    runner numbers its events by it. The CLI's ``num_turns`` is not this number:
    it grows with every tool result, so an answer that calls two tools adds two."""

    def test_messages_of_one_answer_are_one_turn(self, monkeypatch):
        trajectory = MagicMock()
        run = _run_agent(
            monkeypatch,
            _assistant(_thinking("Look at the tests first."), answer="msg_1"),
            _assistant(_bash("call_1", "npm test"), answer="msg_1"),
            _tool_result("call_1", "12 passing"),
            _assistant(sdk.TextBlock(text="All green."), answer="msg_2"),
            _result(num_turns=2),
            trajectory=trajectory,
        )

        assert run.result.turns == 2
        assert run.result.num_turns == 2
        # One event per message, numbered by the answer it belongs to.
        assert _turns_of(run.progress.write_agent_turn) == [1, 1, 2]
        assert _turns_of(run.progress.write_agent_tool_call) == [1]
        assert _turns_of(run.progress.write_agent_tool_result) == [1]
        assert _turns_of(trajectory.write_turn) == [1, 1, 2]

    def test_result_between_two_calls_of_one_answer_starts_no_turn(self, monkeypatch):
        # The CLI runs a tool while the answer that asked for it is still
        # arriving, so the result of the first call can precede the second call.
        run = _run_agent(
            monkeypatch,
            _assistant(_bash("call_1", "ls src"), answer="msg_1"),
            _tool_result("call_1", "a.py"),
            _assistant(_bash("call_2", "ls tests"), answer="msg_1"),
            _tool_result("call_2", "test_a.py"),
            _assistant(sdk.TextBlock(text="Two files."), answer="msg_2"),
            _result(num_turns=3),
        )

        assert run.result.turns == 2
        assert _turns_of(run.progress.write_agent_turn) == [1, 1, 2]
        assert _turns_of(run.progress.write_agent_tool_result) == [1, 1]

    def test_cost_update_is_numbered_like_the_events_around_it(self, monkeypatch):
        run = _run_agent(
            monkeypatch,
            _assistant(_bash("call_1", "ls src"), answer="msg_1"),
            _tool_result("call_1", "a.py"),
            _assistant(_bash("call_2", "ls tests"), answer="msg_1"),
            _tool_result("call_2", "test_a.py"),
            _assistant(sdk.TextBlock(text="Two files."), answer="msg_2"),
            _result(num_turns=3),
        )

        assert _turns_of(run.progress.write_agent_cost_update) == [2]
        assert run.result.num_turns == 3

    def test_run_without_a_result_reports_the_turns_it_saw(self, monkeypatch):
        # No result message (the stream broke off): the task record then takes
        # its turn counts from this number, and clamps it to max_turns.
        run = _run_agent(
            monkeypatch,
            _assistant(_thinking("Look at the tests first."), answer="msg_1"),
            _assistant(_bash("call_1", "npm test"), answer="msg_1"),
            _tool_result("call_1", "12 passing"),
            _assistant(sdk.TextBlock(text="All green."), answer="msg_2"),
        )

        assert run.result.status == "unknown"
        assert run.result.num_turns == 0
        assert run.result.turns == 2

    def test_message_without_an_answer_id_is_a_turn_of_its_own(self, monkeypatch):
        run = _run_agent(
            monkeypatch,
            _assistant(sdk.TextBlock(text="One."), answer=None),
            _assistant(sdk.TextBlock(text="Two."), answer=None),
            _result(num_turns=2),
        )

        assert run.result.turns == 2


class TestClarificationCallIsRecorded:
    """The agent asks its question by calling ``request_clarification``. The runner
    records the call, and the pipeline holds the task for whatever is recorded."""

    @staticmethod
    def _recorded(monkeypatch, tool_input: dict) -> str:
        call = sdk.ToolUseBlock(id="call_1", name=CLARIFICATION_TOOL_NAME, input=tool_input)
        run = _run_agent(monkeypatch, _assistant(call, answer="msg_1"), _result())
        return run.result.clarification_question

    def test_question_is_recorded_without_the_space_around_it(self, monkeypatch):
        recorded = self._recorded(monkeypatch, {"question": " Which page is slow? "})

        assert recorded == "Which page is slow?"

    @pytest.mark.parametrize(
        "tool_input",
        [{"question": ""}, {"question": "  "}, {}],
        ids=["empty", "blank", "missing"],
    )
    def test_call_without_a_question_is_recorded_all_the_same(self, monkeypatch, tool_input):
        # Not as the empty string, which is what a run without the call leaves.
        recorded = self._recorded(monkeypatch, tool_input)

        assert recorded
        assert recorded.strip() == ""


def _trace(trajectory: _TrajectoryWriter) -> list[dict]:
    """The events of the trace artifact, as ``bgagent trace download`` prints them."""
    artifact = trajectory.dump_gzipped_jsonl()
    assert artifact is not None
    _header, *events = [json.loads(line) for line in gzip.decompress(artifact).splitlines()]
    return events


class TestToolResultsAreRecorded:
    """The result of a tool call reaches the runner in a user message, after the
    message of the model that asked for it. It is written to the log, to the
    task's events and to the trajectory (the CloudWatch stream and the ``--trace``
    artifact)."""

    def test_trace_holds_what_the_tool_returned(self, monkeypatch):
        trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
        _run_agent(
            monkeypatch,
            _assistant(_bash("call_1", "npm test"), answer="msg_1"),
            _tool_result("call_1", "12 passing"),
            _assistant(sdk.TextBlock(text="All green."), answer="msg_2"),
            _result(num_turns=2),
            trajectory=trajectory,
        )

        events = _trace(trajectory)
        assert [event["event"] for event in events] == [
            "TRAJECTORY_TURN",
            "TRAJECTORY_TOOL_RESULT",
            "TRAJECTORY_TURN",
            "TRAJECTORY_RESULT",
        ]
        assert events[0]["tool_calls"] == [{"name": "Bash", "input": {"command": "npm test"}}]
        assert events[1] == {
            "event": "TRAJECTORY_TOOL_RESULT",
            "task_id": "t-runner-1",
            "turn": 1,
            "tool_name": "Bash",
            "is_error": False,
            "content": "12 passing",
        }

    def test_failed_call_is_recorded_as_an_error(self, monkeypatch):
        # A call that a hook denied or a command that failed: the CLI marks the
        # result, and its content can be a list of blocks.
        trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
        run = _run_agent(
            monkeypatch,
            _assistant(_bash("call_1", "git push --force"), answer="msg_1"),
            _tool_result("call_1", [{"type": "text", "text": "denied by policy"}], is_error=True),
            _result(),
            trajectory=trajectory,
        )

        recorded = _trace(trajectory)[1]
        assert recorded["is_error"] is True
        assert recorded["content"] == "[{'type': 'text', 'text': 'denied by policy'}]"
        run.progress.write_agent_tool_result.assert_called_once_with(
            tool_name="Bash",
            is_error=True,
            content="[{'type': 'text', 'text': 'denied by policy'}]",
            turn=1,
        )

    @pytest.mark.parametrize("text", _KEY_BEHIND_ITS_NAME)
    def test_credentials_in_a_list_of_blocks_are_replaced_as_in_a_string(
        self, monkeypatch, capfd, text
    ):
        # A result that is a list of content blocks is recorded as its repr, and a
        # repr escapes quotes, tabs and newlines: the strings are screened first.
        recorded = {}
        for shape, content in (("string", text), ("list", [{"type": "text", "text": text}])):
            trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
            run = _run_agent(
                monkeypatch,
                _assistant(_bash("call_1", "cat config"), answer="msg_1"),
                _tool_result("call_1", content),
                _result(),
                trajectory=trajectory,
            )
            recorded[shape] = (
                _trace(trajectory)[1]["content"]
                + run.progress.write_agent_tool_result.call_args.kwargs["content"]
                + capfd.readouterr().out
            )

        assert _AWS_SECRET_KEY not in recorded["string"]
        assert _AWS_SECRET_KEY not in recorded["list"]

    def test_long_output_is_cut_in_the_trace(self, monkeypatch):
        trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
        _run_agent(
            monkeypatch,
            _assistant(_bash("call_1", "cat big.log"), answer="msg_1"),
            _tool_result("call_1", "x" * 5000),
            _result(),
            trajectory=trajectory,
        )

        assert _trace(trajectory)[1]["content"] == "x" * 2000 + "... [truncated, 5000 chars total]"

    def test_credentials_in_a_result_are_replaced_before_it_is_recorded(self, monkeypatch, capfd):
        # The PostToolUse hook screens what a tool returns, but not every result
        # passes it (a failed command does not) and the CLI does not take every
        # rewrite. What the runner records is screened here, whatever came before.
        output = (
            f"remote: https://x-access-token:{_GIT_URL_TOKEN}@github.com/o/r\n"
            f"AWS_ACCESS_KEY_ID={_AWS_KEY_ID}\n"
            f"curl -H 'Authorization: token {_HEADER_TOKEN}' https://api.example.com"
        )
        trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
        run = _run_agent(
            monkeypatch,
            _assistant(_bash("call_1", "git remote -v && env"), answer="msg_1"),
            _tool_result("call_1", output, is_error=True),
            _result(),
            trajectory=trajectory,
        )

        in_trace = _trace(trajectory)[1]["content"]
        in_event = run.progress.write_agent_tool_result.call_args.kwargs["content"]
        assert in_trace.startswith("remote: https://")
        _assert_screened(in_trace)
        assert in_event == in_trace
        _assert_screened(capfd.readouterr().out)


class TestEventsOfTheRunAreScreened:
    """What the model thinks, says and hands to a tool is written to the task's
    events, and so is the text of an exception that ends the session. The events
    are read outside the session (``bgagent watch``, the web console, a Slack
    notice of an error), so the runner screens each text before the progress
    writer cuts it to a preview, as it screens the result of a tool call. The
    log, the container's output and the trajectory (the CloudWatch stream and the
    ``--trace`` artifact) hold the same texts, screened in the same way."""

    _TEXT = (
        f"git push https://x-access-token:{_GIT_URL_TOKEN}@github.com/o/r "
        f"with AWS_ACCESS_KEY_ID={_AWS_KEY_ID} "
        f"and -H 'Authorization: token {_HEADER_TOKEN}'"
    )

    @staticmethod
    def _recorded_input(monkeypatch, call: sdk.ToolUseBlock) -> str:
        """The text that the event of ``call`` holds of its input."""
        run = _run_agent(monkeypatch, _assistant(call, answer="msg_1"), _result())
        return run.progress.write_agent_tool_call.call_args.kwargs["tool_input"]

    def test_credentials_in_thinking_and_text_are_replaced(self, monkeypatch):
        run = _run_agent(
            monkeypatch,
            _assistant(
                _thinking(f"Plan: {self._TEXT}"),
                sdk.TextBlock(text=f"Running {self._TEXT}"),
                answer="msg_1",
            ),
            _result(),
        )

        recorded = run.progress.write_agent_turn.call_args.kwargs
        assert recorded["thinking"].startswith("Plan: git push https://")
        _assert_screened(recorded["thinking"])
        assert recorded["text"].startswith("Running git push https://")
        _assert_screened(recorded["text"])

    def test_credentials_in_a_tool_input_are_replaced(self, monkeypatch):
        recorded = self._recorded_input(monkeypatch, _bash("call_1", self._TEXT))

        assert recorded.startswith("{'command': ")
        _assert_screened(recorded)

    @pytest.mark.parametrize("command", _KEY_BEHIND_ITS_NAME)
    def test_strings_of_a_tool_input_are_screened_before_its_repr(self, monkeypatch, command):
        recorded = self._recorded_input(monkeypatch, _bash("call_1", command))

        assert _AWS_SECRET_KEY not in recorded

    def test_secret_under_a_key_of_a_tool_input_is_replaced(self, monkeypatch):
        # Name and value are two strings of the input: only the repr holds the pair.
        call = sdk.ToolUseBlock(
            id="call_1",
            name="mcp__vault__put",
            input={"aws_secret_access_key": _AWS_SECRET_KEY},
        )

        assert _AWS_SECRET_KEY not in self._recorded_input(monkeypatch, call)

    def test_arguments_after_a_replaced_value_stay_readable(self, monkeypatch):
        # The web console reads the arguments back from the repr. What is replaced must leave the
        # quote and the comma that close one. The quote that closes the header goes with the token.
        command = f'curl https://api.example.com -H "Authorization: token {_HEADER_TOKEN}"'
        call = sdk.ToolUseBlock(
            id="call_1", name="Bash", input={"command": command, "description": "List the items"}
        )

        assert self._recorded_input(monkeypatch, call) == (
            "{'command': 'curl https://api.example.com -H \"Authorization: token ***', "
            "'description': 'List the items'}"
        )

    def test_input_without_a_credential_is_recorded_as_its_repr(self, monkeypatch):
        # The form the web console reads the fields of a call from.
        run = _run_agent(
            monkeypatch, _assistant(_bash("call_1", "npm test"), answer="msg_1"), _result()
        )

        run.progress.write_agent_tool_call.assert_called_once_with(
            tool_name="Bash", tool_input="{'command': 'npm test'}", turn=1
        )

    def test_credentials_of_a_turn_are_replaced_in_the_trace_and_in_the_output(
        self, monkeypatch, capfd
    ):
        trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
        _run_agent(
            monkeypatch,
            _assistant(
                _thinking(f"Plan: {self._TEXT}"),
                sdk.TextBlock(text=f"Running {self._TEXT}"),
                _bash("call_1", self._TEXT),
                answer="msg_1",
            ),
            _result(),
            trajectory=trajectory,
        )

        turn = _trace(trajectory)[0]
        assert turn["thinking"].startswith("Plan: git push https://")
        _assert_screened(turn["thinking"])
        assert turn["text"].startswith("Running git push https://")
        _assert_screened(turn["text"])
        # The input of the call is still an object.
        command = turn["tool_calls"][0]["input"]["command"]
        assert command.startswith("git push https://")
        _assert_screened(command)
        # The log lines of the three blocks, and the text as the runner prints it.
        _assert_screened(capfd.readouterr().out)

    def test_text_blocks_of_one_message_are_recorded_screened_as_one_text(self, monkeypatch):
        # The name of a key ends one block and its value begins the next.
        trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
        run = _run_agent(
            monkeypatch,
            _assistant(
                sdk.TextBlock(text="aws_secret_access_key:"),
                sdk.TextBlock(text=_AWS_SECRET_KEY),
                answer="msg_1",
            ),
            _result(),
            trajectory=trajectory,
        )

        assert _AWS_SECRET_KEY not in run.progress.write_agent_turn.call_args.kwargs["text"]
        assert _AWS_SECRET_KEY not in _trace(trajectory)[0]["text"]

    @pytest.mark.parametrize(
        ("tool", "argument"),
        [
            (CLARIFICATION_TOOL_NAME, "question"),
            ("Bash", "command"),
            ("Grep", "pattern"),
            ("Write", "file_path"),
            ("mcp__docs__search", "query"),
        ],
    )
    def test_credentials_in_the_log_line_of_a_tool_call_are_replaced(
        self, monkeypatch, capfd, tool, argument
    ):
        call = sdk.ToolUseBlock(id="call_1", name=tool, input={argument: self._TEXT})
        _run_agent(monkeypatch, _assistant(call, answer="msg_1"), _result())

        _assert_screened(capfd.readouterr().out)

    def test_input_that_shows_a_secret_only_as_a_whole_is_recorded_as_its_screened_text(
        self, monkeypatch, capfd
    ):
        # Name and value are two strings of the input: screened one by one, both stay.
        call = sdk.ToolUseBlock(
            id="call_1",
            name="mcp__vault__put",
            input={"aws_secret_access_key": _AWS_SECRET_KEY},
        )
        trajectory = _TrajectoryWriter("t-runner-1", accumulate=True)
        run = _run_agent(
            monkeypatch, _assistant(call, answer="msg_1"), _result(), trajectory=trajectory
        )

        in_trace = _trace(trajectory)[0]["tool_calls"][0]["input"]
        assert _AWS_SECRET_KEY not in str(in_trace)
        # The text that the event of the call holds.
        assert in_trace == run.progress.write_agent_tool_call.call_args.kwargs["tool_input"]
        assert _AWS_SECRET_KEY not in capfd.readouterr().out

    def test_credentials_in_the_text_of_a_session_error_are_replaced(self, monkeypatch):
        mirrored = MagicMock()
        monkeypatch.setattr(runner, "log_error_cw", mirrored)
        run = _run_agent(monkeypatch, RuntimeError(self._TEXT))

        # The error log line, which also goes to the application log group.
        assert mirrored.call_args.args[0].startswith(
            "Exception during Claude session: RuntimeError: "
        )
        _assert_screened(mirrored.call_args.args[0])
        assert run.result.status == "error"
        recorded = run.progress.write_agent_error.call_args.kwargs
        assert recorded["error_type"] == "RuntimeError"
        assert recorded["message"].startswith("git push https://")
        _assert_screened(recorded["message"])
        # The same text is the task's error message, which the failure notice quotes.
        assert run.result.error.startswith("Claude session failed: git push https://")
        _assert_screened(run.result.error)
