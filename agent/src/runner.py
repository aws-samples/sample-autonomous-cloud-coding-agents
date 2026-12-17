"""Agent invocation: environment setup and Claude Agent SDK execution.

Between-turns injection seam (nudges)
-------------------------------------
User nudges and other synthetic mid-task steering messages are injected via
the Claude Agent SDK's ``Stop`` hook (registered in ``hooks.build_hook_matchers``),
NOT the message-receive loop below.

Rationale for the Stop hook seam:
  * The SDK's ``ClaudeSDKClient.receive_response()`` generator is
    single-producer; calling ``client.query()`` mid-stream races with the
    CLI subprocess's stdin and is not reliable.
  * The Stop hook fires at a well-defined point — after the agent finishes a
    turn and before it decides to stop.  Returning
    ``{"decision": "block", "reason": "<text>"}`` causes the SDK to continue
    the conversation with ``<text>`` as the next user message, which is
    exactly the semantics we need for nudge injection.
  * A module-level registry ``hooks.between_turns_hooks`` lets other
    producers (e.g. approval gates) add hooks without touching this file.

Turn counting (``result.turns``) follows the answers of the model, which is
what ``max_turns`` limits: the first ``AssistantMessage`` of an answer adds one
(the CLI sends an answer as one message per content block). It is NOT affected
by the Stop hook's block/continue decision — nudge injection does not
double-count turns.
"""

from __future__ import annotations

import os
import subprocess
from typing import Any, Literal

from clarification_tool import (
    CLARIFICATION_SERVER_NAME,
    CLARIFICATION_TOOL_NAME,
    build_clarification_server,
)
from config import AGENT_WORKSPACE
from gateway_tools import GATEWAY_SERVER_NAME, build_gateway_server
from hooks import _map_strings, _screened
from models import AgentResult, TaskConfig, TokenUsage
from output_scanner import scan_tool_output
from progress_writer import _ProgressWriter
from shell import _clean_env, log, log_error_cw, truncate
from telemetry import _TrajectoryWriter


def _screened_text(value: Any) -> str:
    """Return *value* as the text that is recorded of it, screened.

    The input of a tool call is a dict and a tool result can be a list of
    content blocks: both are recorded as their ``str()``. Their strings are
    screened first, because ``str()`` escapes the quotes, tabs and newlines
    the patterns rely on. The text as a whole then passes the scanner, for
    what only a key and its value show together, but not the redaction of
    log lines: that takes everything up to the next blank, which here
    includes the quote and the comma that close a string, and the web
    console reads the arguments of a call back from this text.
    """
    if isinstance(value, str):
        return _screened(value)
    return scan_tool_output(str(_map_strings(value, _screened))).redacted_content


def _screened_input(tool_input: Any) -> Any:
    """Return the input of a tool call as it is logged and recorded, screened.

    The two steps of ``_screened_text``, with the shape of the input kept: each
    string in it is screened, so that the trajectory shows the arguments of a
    call as an object. Where the scanner then finds more in the text of the
    whole (a key and its value are two strings), that text takes the place of
    the input. In both cases the ``str()`` of the result is the text that
    ``_screened_text`` returns for a dict: what the task's event holds.
    """
    screened = _map_strings(tool_input, _screened)
    whole = str(screened)
    text = scan_tool_output(whole).redacted_content
    return screened if text == whole else text


def _format_tool_result(block) -> tuple[str, str]:
    """Extract status label and content string from a ToolResultBlock.

    The content goes to the log, to the task's events and to the trajectory,
    so it is screened here. The PostToolUse hook screens what a tool returns
    before the model reads it, but a call that failed does not pass that hook
    and the CLI does not take every rewrite.
    """
    status = "ERROR" if block.is_error else "ok"
    return status, _screened_text(block.content)


def _result_error_text(message: Any) -> str:
    """Return the error text of a result that the CLI marked ``is_error``.

    The CLI's ``result`` text when it sent one: a model call that the provider
    refused ends a run that way, under subtype "success". The error subtypes
    (turn limit, budget, error during execution) send no ``result``. Their
    reason is in ``errors`` and follows the wrapper that the error classifier
    keys on. Either text is the CLI's own account of what failed and may quote a
    command or a URL, so it is screened before it reaches the log and the task
    record.
    """
    text = str(getattr(message, "result", None) or "").strip()
    if text:
        return _screened(text)
    subtype = getattr(message, "subtype", "unknown")
    text = f"Agent session error (subtype={subtype!r})"
    # Not for the turn limit: its reason repeats the subtype, and the pipeline
    # appends what the stuck guard saw, of which a reply quotes 200 characters.
    if subtype == "error_max_turns":
        return text
    errors = "; ".join(str(error) for error in getattr(message, "errors", None) or [])
    return f"{text}: {_screened(errors)}" if errors else text


def _parse_token_usage(raw_usage: Any) -> TokenUsage:
    """Normalize a raw usage value (dict or dataclass) into a TokenUsage model."""
    fields = (
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
    )
    if isinstance(raw_usage, dict):
        values = {f: raw_usage.get(f, 0) for f in fields}
    else:
        values = {f: getattr(raw_usage, f, 0) for f in fields}
    return TokenUsage(**values)


def _setup_bedrock_cost_attribution(config: TaskConfig) -> None:
    """Wire Bedrock cost attribution for the Claude Code subprocess.

    Claude Code makes the ``InvokeModel`` calls, so attribution is configured
    through *its* credential + header channels, not the agent's boto3:

    1. **Per-user/repo chargeback (CUR 2.0 / Cost Explorer).** Write the
       SessionRole ARN + ``{user_id, repo, task_id}`` STS tags to a 0600 file
       that ``bedrock_creds_helper.py`` reads on AgentCore/ECS. Claude Code's
       managed-settings ``awsCredentialExport`` runs that helper and signs
       Bedrock requests with the tagged assumed-role credentials. MicroVM
       instead uses the parent's scoped container-credential provider; its
       export helper returns no credentials and cannot supply a wake barrier.
       File writing is skipped when ``AGENT_SESSION_ROLE_ARN`` is unset
       (local/dev); the non-MicroVM helper can fall back to ambient credentials.

    2. **Per-call forensics (model-invocation logs).** Set
       ``X-Amzn-Bedrock-Request-Metadata`` via ``ANTHROPIC_CUSTOM_HEADERS`` on the
       process env. One container = one task = one Claude Code session, so a
       static-per-process header is effectively per-task. Set via the process
       env (not project settings) so the untrusted cloned repo cannot alter it.
    """
    import json

    from aws_session import MAX_TAG_VALUE_LEN, build_session_tags

    role_arn = os.environ.get("AGENT_SESSION_ROLE_ARN", "").strip()
    tags = build_session_tags(config.user_id, config.repo_url, config.task_id)
    if role_arn and tags:
        try:
            from bedrock_creds_helper import write_attribution_file

            write_attribution_file(role_arn, tags)
        except OSError as exc:
            # Fail open: attribution is observability, not isolation. Bedrock
            # still works on the compute role; we just lose tagged chargeback.
            log("WARN", f"Bedrock attribution file not written ({exc}); spend will be untagged")

    # Per-request metadata mirrors the STS tag values. Bedrock limits keys/values
    # to 256 chars and records them under ``requestMetadata`` in invocation logs.
    #
    # Unlike the tenant-data tags (kept out of os.environ so untrusted repo
    # subprocesses don't inherit them), this header MUST go on os.environ —
    # Claude Code reads ANTHROPIC_CUSTOM_HEADERS from the process env. The
    # exposure is acceptable: the values are the task's OWN {user_id, repo,
    # task_id} (self-referential, non-secret), so a spawned subprocess learns
    # only who it is already running for. json.dumps escapes newlines/quotes, so
    # a crafted repo slug cannot inject an extra (newline-separated) header.
    metadata = {t["Key"]: t["Value"][:MAX_TAG_VALUE_LEN] for t in tags}
    if metadata:
        os.environ["ANTHROPIC_CUSTOM_HEADERS"] = (
            f"X-Amzn-Bedrock-Request-Metadata: {json.dumps(metadata, separators=(',', ':'))}"
        )


def _setup_agent_env(config: TaskConfig) -> None:
    """Configure process environment for the Claude Code CLI subprocess.

    Sets Bedrock credentials and strips OTEL auto-instrumentation vars.
    """
    os.environ["CLAUDE_CODE_USE_BEDROCK"] = "1"
    # Claude Code 2.1.311 and later load model settings on Bedrock from a signed
    # file on downloads.claude.ai. A task keeps the model table built into the
    # pinned CLI, as before that release: the platform's DNS allowlist
    # (cdk/src/constructs/dns-firewall.ts) does not name that host, and what a
    # model may do should change with a reviewed CLI bump, not between two runs
    # of one image.
    os.environ["CLAUDE_CODE_MODEL_CATALOG"] = "off"
    os.environ["AWS_REGION"] = config.aws_region
    os.environ["ANTHROPIC_MODEL"] = config.anthropic_model
    # A task that has no token, as one without a repository, gets neither
    # variable: resolve_github_token caches the token in GITHUB_TOKEN, and the
    # CLI and every command the agent starts inherit this environment.
    for name in ("GITHUB_TOKEN", "GH_TOKEN"):
        if config.github_token:
            os.environ[name] = config.github_token
        else:
            os.environ.pop(name, None)

    _setup_bedrock_cost_attribution(config)
    # DO NOT set ANTHROPIC_LOG — any logging level causes the CLI to write to
    # stderr, which fills the OS pipe buffer (64 KB) and deadlocks the
    # single-threaded Node.js CLI process (blocked stderr write prevents stdout
    # writes, while the SDK is waiting on stdout).  The stderr callback in
    # ClaudeAgentOptions cannot drain fast enough to prevent this.
    os.environ.pop("ANTHROPIC_LOG", None)
    # Small/fast auxiliary model (WebFetch summarization etc.), from config like
    # ANTHROPIC_MODEL above — resolved from the deployed ANTHROPIC_DEFAULT_HAIKU_MODEL
    # env (agent.ts) with a platform default in config.py. Must be a cross-region
    # INFERENCE-PROFILE id (``us.`` prefix): Claude 4.x cannot be invoked on-demand
    # by bare model id on Bedrock (400 "on-demand throughput isn't supported",
    # seen on WebFetch's Haiku sub-calls); config.py resolves that default.
    os.environ["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = config.haiku_model

    # Strip OTEL auto-instrumentation vars from os.environ so target-repo
    # child processes (mise run build, pytest, semgrep, etc.) don't attempt
    # Python OTEL auto-instrumentation using the agent's packages.
    # The agent's own TracerProvider is already configured at startup — it does
    # not re-read env vars, so removing them is safe.
    cleaned = _clean_env()
    for key in os.environ.keys() - cleaned.keys():
        del os.environ[key]
    os.environ.update(cleaned)


def _initialize_policy_engine_and_hooks(
    *,
    config: TaskConfig,
    trajectory: _TrajectoryWriter | None,
    progress: _ProgressWriter,
) -> tuple[Any, dict]:
    """Construct the per-task ``PolicyEngine`` and wire its hook matchers.

    Extracted from ``run_agent`` so the policy-engine bootstrap path is
    directly unit-testable without spinning up the full SDK / agent loop.
    Handles:

    * Threading per-task approval params (``initial_approvals``,
      ``approval_timeout_s``, and ``initial_approval_gate_count``)
      through to ``PolicyEngine.__init__``.
    * Emitting the ``pre_approvals_loaded`` milestone unconditionally so
      "no pre-approvals seeded" is explicit rather than inferred from silence.
    * Building the SDK hook matchers that route PreToolUse / PostToolUse /
      Stop invocations through the engine.
    """
    from hooks import build_hook_matchers
    from policy import PolicyEngine

    cedar_policies = config.cedar_policies
    # Per-task approval defaults threaded from the orchestrator payload.
    # Engine clamps invalid values at construction.
    engine_kwargs: dict = {}
    if config.initial_approvals:
        engine_kwargs["initial_approvals"] = list(config.initial_approvals)
    if config.approval_timeout_s is not None:
        engine_kwargs["task_default_timeout_s"] = config.approval_timeout_s
    # Seed the session counter from the TaskTable persisted value so a
    # container restart mid-task resumes the cumulative gate budget and the
    # ``approval_gate_cap`` remains the terminal bound across restarts.
    if config.initial_approval_gate_count:
        engine_kwargs["initial_approval_gate_count"] = config.initial_approval_gate_count
    # Adopt the per-task cap resolved at submit-time (blueprint override or
    # platform default, frozen on the TaskRecord). When absent (a legacy task
    # that predates the persisted cap), ``PolicyEngine`` falls back to
    # DEFAULT_APPROVAL_GATE_CAP.
    if config.approval_gate_cap is not None:
        engine_kwargs["approval_gate_cap"] = config.approval_gate_cap
    policy_engine = PolicyEngine(
        task_type=config.policy_principal,
        repo=config.repo_url,
        read_only=config.read_only,
        blueprint_policies=cedar_policies or None,
        **engine_kwargs,
    )
    # Surface the resolved cap + its source so operators can distinguish a
    # blueprint-threaded value from the engine's compile-time default on a
    # container restart. Mirrors the ``approval_gate_cap_source`` field on the
    # handler's "Task created" log so both ends of the cascade carry the same
    # key name — CloudWatch Insights queries can filter/group by
    # ``approval_gate_cap_source`` across handler + agent events. Value domains
    # differ intentionally: the handler distinguishes ``blueprint`` vs
    # ``platform_default``, but the agent only sees the threaded number
    # (blueprint-set or default-50 frozen on the TaskRecord both look the same
    # from here), so it emits ``threaded`` vs ``engine_default`` (the latter
    # only fires for legacy tasks that have no cap on the TaskRecord at all).
    # Cross-reference the handler log at
    # ``create-task-core.ts::logger.info('Task created', ...)`` for the
    # ground-truth blueprint-vs-default distinction.
    if config.approval_gate_cap is not None:
        cap_log = f" approval_gate_cap={config.approval_gate_cap} approval_gate_cap_source=threaded"
    else:
        cap_log = " approval_gate_cap=unset approval_gate_cap_source=engine_default"
    log(
        "AGENT",
        f"Cedar policy engine initialized for task_type={config.policy_principal}"
        + (f" with {len(cedar_policies)} extra policies" if cedar_policies else "")
        + cap_log,
    )

    # Surface the starting pre-approval posture to the live SSE stream +
    # retained DDB record so operators can see exactly which scopes were
    # seeded at task start. Emit unconditionally (count=0, scopes=[]) so "no
    # pre-approvals seeded" is explicit rather than inferred from silence.
    progress.write_approval_pre_approvals_loaded(
        count=len(config.initial_approvals),
        scopes=list(config.initial_approvals),
    )

    hooks = build_hook_matchers(
        engine=policy_engine,
        trajectory=trajectory,
        task_id=config.task_id or "",
        progress=progress,
        user_id=config.user_id or "",
        repo_url=config.repo_url or "",
    )
    return policy_engine, hooks


# The built-in full tool surface, used when a config carries no workflow tool
# list (legacy/batch callers that never resolved a workflow).
_FULL_TOOL_SURFACE = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch"]
# Tools that mutate the working tree — dropped from the SDK surface for any
# read-only workflow.
_WRITE_TOOLS = frozenset(("Write", "Edit"))
# Clarify-before-spend (UX #4): workflows that do NOT get the request_clarification
# tool. pr-iteration already has its own answer-only path; web/default artifact
# tasks don't open PRs. Only the plain PR-producing new_task path benefits from an
# ask-instead-of-guess signal.
_NO_CLARIFICATION_WORKFLOW_IDS = frozenset(
    (
        "coding/pr-iteration-v1",
        "coding/pr-review-v1",
        "coding/restack-v1",
        "default/agent-v1",
        "knowledge/web-research-v1",
    )
)

# Tools that DEFER work off-session and are hard-blocked for every task. These
# launch detached / cross-session orchestration that a one-shot headless agent
# has no supervisor to await: the ``Workflow`` tool returns a task id and runs
# in the background (its result arrives via a notification into an interactive
# session that does not exist here), and ``Task``/``Agent`` can spawn background
# subagents. We saw a repo-less task launch a background ``Workflow`` and then
# finalize on the first ResultMessage with a placeholder artifact while the real
# research ran on, detached (task 01KWDEFQH6...). CRITICAL: ``allowed_tools`` is
# only an auto-APPROVE list — per the Agent SDK docs it does NOT restrict the
# surface; unlisted tools fall through to ``permission_mode``, and under
# ``bypassPermissions`` they are simply allowed. ``disallowed_tools`` is the
# hard lock (it removes the tool from the model's context even under bypass,
# also when the task's ``tools`` list names it), so the block must live there,
# not in the allow-list.
# ``_resolve_disallowed_tools`` extends this list, per task, with those of
# ``Bash``, ``Write``, ``Edit`` and ``NotebookEdit`` that the task's tool list
# withholds.
# ``Workflow`` (background multi-agent orchestration) is the one that bit us;
# ``Task``/``Agent`` are the sub-agent spawners (name varies by CLI version, so
# block both); ``Monitor`` streams a background command's output mid-turn;
# ``SendMessage`` resumes/relaunches background agents; the ``Cron*`` tools
# and ``ScheduleWakeup`` schedule deferred work (a wake-up tells the model to
# end its turn, and the runner takes that first result as final, so nothing
# waits for it). All are "return now, work continues off-session"
# vectors a one-shot task cannot await. NOT blockable here: background ``Bash``
# (a ``run_in_background`` PARAMETER of Bash, not a tool name) — but a detached
# Bash child dies with the MicroVM on return, so it can't produce
# arrives-later work the way a cloud Workflow does; the deliver-artifact
# deferral guard (deliverers._reject_if_deferral) is the backstop for a final
# message that still names that background machinery; a promise in ordinary
# words is not matched.
_DISALLOWED_TOOLS = [
    "Workflow",
    "Task",
    "Agent",
    "Monitor",
    "SendMessage",
    "CronCreate",
    "CronDelete",
    "CronList",
    "ScheduleWakeup",
]


def _tool_of(entry: str) -> str:
    """The tool a tool-list entry names: ``Bash`` for ``Bash`` and for ``Bash(git status:*)``."""
    return entry.split("(", 1)[0]


def _resolve_allowed_tools(config: TaskConfig) -> list[str]:
    """Resolve the SDK ``allowed_tools`` (auto-approve) list for a task.

    - The resolved workflow's ``agent_config.allowed_tools`` (threaded onto
      ``config.allowed_tools``) is passed to the SDK verbatim. An empty list —
      a config built without a workflow; the list of a workflow file has at
      least one entry — falls back to the built-in full surface.
    - ``Write``/``Edit`` entries are dropped whenever ``config.read_only`` is true.

    IMPORTANT: to the SDK this list only governs auto-approval, NOT the reachable
    surface: a tool omitted here is not blocked — it falls through to
    ``permission_mode`` (``bypassPermissions`` ⇒ allowed). The surface is
    locked by the two lists built from this one: ``tools``, built by
    ``_resolve_tools`` (the built-in tools this list names, and no other), and
    ``disallowed_tools``, built by ``_resolve_disallowed_tools``:
    ``_DISALLOWED_TOOLS`` for every task, plus each of ``Bash``, ``Write`` and
    ``Edit`` that this list does not name, and ``NotebookEdit`` along with
    ``Edit``. NOTE the Cedar PreToolUse hooks are NOT a backstop for an unknown
    tool name: the engine default-permits on no-match (``policy.py``), so it
    only denies the specific actions it has ``forbid`` rules for (e.g.
    Write/Edit under read_only) — ``Workflow``/``Task``/``Agent`` match nothing
    and would be allowed. So ``disallowed_tools`` is the ONLY thing keeping them
    out of a session whose list names them; do not rely on this allow-list, nor
    on Cedar, to remove a tool from the surface.
    """
    tools = list(config.allowed_tools) if config.allowed_tools else list(_FULL_TOOL_SURFACE)
    if config.read_only:
        tools = [t for t in tools if _tool_of(t) not in _WRITE_TOOLS]
    return tools


def _resolve_tools(allowed_tools: list[str]) -> list[str]:
    """Resolve the SDK ``tools`` list for a task: the built-in tools its session has.

    The tool that each entry of ``allowed_tools`` (the list
    ``_resolve_allowed_tools`` returned) names, once. The CLI takes names here
    and ignores one it does not know: an entry with a specifier would name no
    tool. A session has no built-in tool outside this list. The tools of an MCP
    server are not built-in tools and are not limited by it; the tools that list
    and read a server's resources (``ListMcpResourcesTool``,
    ``ReadMcpResourceTool``, ``ReadMcpResourceDirTool``) are built-in, so a
    session has them only where the list names them.
    """
    return list(dict.fromkeys(_tool_of(entry) for entry in allowed_tools))


def _resolve_disallowed_tools(allowed_tools: list[str]) -> list[str]:
    """Resolve the SDK ``disallowed_tools`` list for a task: what its session is not given.

    ``_DISALLOWED_TOOLS``, plus each of ``Bash``, ``Write`` and ``Edit`` that
    ``allowed_tools`` (the list ``_resolve_allowed_tools`` returned) does not
    name, plus ``NotebookEdit`` when ``Edit`` is not named: ``NotebookEdit``
    goes with ``Edit``, and an entry of its own does not keep it.

    The CLI withholds these whatever ``tools`` (``_resolve_tools``) says: from
    a list that names one of them, and from a list that it reads as its default
    set and not as names (``default``).
    """
    named = {_tool_of(entry) for entry in allowed_tools}
    withheld = [tool for tool in ("Bash", "Write", "Edit") if tool not in named]
    if "Edit" in withheld:
        withheld.append("NotebookEdit")
    return [*_DISALLOWED_TOOLS, *withheld]


def _resolve_setting_sources(config: TaskConfig) -> list[Literal["user", "project", "local"]]:
    """Which on-disk Claude Code settings the CLI may load for this task.

    A task with a cloned repo loads ``["project"]`` so the repo's own
    ``.claude/`` config is honored. A task with no repo loads nothing —
    defense-in-depth that also stops a stray on-disk skill (e.g. one that spawns
    a background Workflow) from being reachable. Kept as a named helper so the
    policy is unit-testable without driving the SDK.

    Keys on ``repo_url`` (repo presence), NOT ``requires_repo`` (a static
    workflow property): a repo-optional workflow given a repo takes the
    repo-bound clone path (``pipeline.py`` gates on ``not requires_repo and not
    repo_url``), so keying on ``requires_repo`` would clone the repo but drop
    its ``.claude/`` config. Mirrors ``create-task-core.ts`` keying
    ``branch_name`` on repo presence for the same reason.
    """
    return ["project"] if config.repo_url else []


#: Timeout (seconds) for the ``claude --version`` diagnostic probe.
#:
#: 60, not the original 10 (ADR-021 P2-F5, live 2026-08-07). This probe killed
#: EVERY task on the ``lambda-microvm`` backend at turn 0, reproducibly:
#:
#:   TimeoutExpired: Command '['claude', '--version']' timed out after 10 seconds
#:
#: The binary was fine — the same image answers ``2.1.191 (Claude Code)`` in under
#: a second locally. It is a 225 MiB (236,305,136-byte) statically linked ELF, and
#: on a MicroVM restored from a snapshot that never touched it, the first ``exec``
#: must fault all of its pages in from lazily-restored storage.
#:
#: The real fix is warming the binary BEFORE the snapshot is captured
#: (``_warm_snapshot_binaries`` in ``server.py``'s ``/ready`` hook); this bound is
#: the belt to that braces, and it is deliberately loose because a tight bound buys
#: NOTHING here: the call prints a version string into a log line, and its failure
#: mode is a dead task. Any cold-start environment (a fresh container, a cold page
#: cache, a throttled volume) has to fit inside it. 60 s still fails loudly on a
#: genuinely broken binary.
_CLAUDE_VERSION_PROBE_TIMEOUT_S = 60

#: Timeout (seconds) for ``which claude``. Unchanged at 5: a PATH lookup touches no
#: page of the 225 MiB binary, so it is not subject to the hydration cost above.
_WHICH_CLAUDE_TIMEOUT_S = 5


def _log_claude_cli_version() -> None:
    """Log the resolved ``claude`` path and version, for protocol-mismatch triage.

    Diagnostics only — nothing branches on the result, which is exactly why the
    timeout above is loose. Extracted from ``run_agent`` so the probe is assertable
    in a unit test without standing up the SDK client: this line, and only this
    line, is what failed every task on the MicroVM backend (P2-F5).

    **Diagnostics-only means it cannot fail the task.** Raising the timeout to 60 s
    made P2-F5 unlikely; it did not make it impossible, and a probe whose entire
    output is a log line has no business propagating. So every failure mode of the
    two ``subprocess.run`` calls is caught and downgraded to a ``WARN``:
    ``TimeoutExpired`` (``SubprocessError``) for a still-hydrating binary,
    ``FileNotFoundError`` / ``PermissionError`` (``OSError``) for a missing or
    non-executable ``which``/``claude``. The real ``claude`` invocation happens
    inside the SDK client below and still fails loudly — this line does not.
    """
    try:
        cli_path = subprocess.run(
            ["which", "claude"], capture_output=True, text=True, timeout=_WHICH_CLAUDE_TIMEOUT_S
        )
        if cli_path.returncode != 0:
            log("WARN", "claude CLI not found on PATH")
            return
        cli_ver = subprocess.run(
            ["claude", "--version"],
            capture_output=True,
            text=True,
            timeout=_CLAUDE_VERSION_PROBE_TIMEOUT_S,
        )
    except (subprocess.SubprocessError, OSError) as exc:
        log("WARN", f"claude CLI version probe failed (non-fatal): {type(exc).__name__}: {exc}")
        return
    log("AGENT", f"claude CLI: {cli_path.stdout.strip()} version={cli_ver.stdout.strip()}")


def _register_gateway_server(mcp_servers: dict[str, Any], task_repo: str) -> None:
    """Register the AgentCore Gateway bridge into ``mcp_servers`` if enabled.

    Mutates ``mcp_servers`` in place, adding the bridge under
    :data:`GATEWAY_SERVER_NAME` when :func:`build_gateway_server` returns a
    server (feature deployed + SDK present) for ``task_repo``, the repository
    of the task. A no-op otherwise, also for a task without one. Extracted from
    ``run_agent`` so the registration wiring is unit-testable without driving
    the whole SDK session (the #641 P1 review flagged this path as untested).
    """
    gateway_server = build_gateway_server(task_repo)
    if gateway_server is not None:
        mcp_servers[GATEWAY_SERVER_NAME] = gateway_server
        log("AGENT", "AgentCore Gateway tool bridge registered (mcp__abca_gateway__*)")


async def run_agent(  # noqa: C901 -- 40 since #904 (37 when the ceiling of 15 was set); must not grow
    prompt: str,
    system_prompt: str,
    config: TaskConfig,
    cwd: str = AGENT_WORKSPACE,
    trajectory: _TrajectoryWriter | None = None,
) -> AgentResult:
    """Invoke the Claude Agent SDK and stream output."""
    from claude_agent_sdk import (
        AssistantMessage,
        ClaudeAgentOptions,
        ClaudeSDKClient,
        ResultMessage,
        SystemMessage,
        TextBlock,
        ThinkingBlock,
        ToolResultBlock,
        ToolUseBlock,
        UserMessage,
    )

    _setup_agent_env(config)

    stderr_line_count = 0

    def _on_stderr(line: str) -> None:
        nonlocal stderr_line_count
        stderr_line_count += 1
        log("CLI", line.rstrip())

    # Log SDK and CLI versions for diagnosing protocol mismatches
    import claude_agent_sdk as _sdk

    sdk_version = getattr(_sdk, "__version__", "unknown")
    log("AGENT", f"claude-agent-sdk version: {sdk_version}")
    _log_claude_cli_version()

    # SDK tool surface — see _resolve_allowed_tools for the policy.
    allowed_tools = _resolve_allowed_tools(config)
    tools = _resolve_tools(allowed_tools)

    # Create trajectory writer and Cedar policy engine with hook matchers.
    # ``trace=config.trace`` is load-bearing: this writer emits the turn /
    # tool_call / tool_result / error previews that the --trace flag is
    # meant to raise to 4 KB. The pipeline.py milestone writer is a
    # separate instance; dropping trace here silently no-ops the feature
    # for every preview field that matters.
    #
    # When the caller (pipeline.py) injects a pre-built ``trajectory`` we
    # use it as-is so the pipeline can retain access to the accumulator
    # after ``run_agent`` returns (the --trace S3 upload runs in
    # pipeline.py on terminal state). For standalone
    # invocations we fall back to a fresh writer with no accumulator.
    if trajectory is None:
        trajectory = _TrajectoryWriter(config.task_id or "unknown")
    progress = _ProgressWriter(
        config.task_id or "unknown",
        trace=config.trace,
        user_id=config.user_id,
        repo=config.repo_url,
    )

    # Map tool_use_id → tool_name so we can label ToolResultBlocks that arrive
    # in UserMessages (ToolResultBlock carries only the id, not the name).
    tool_use_id_to_name: dict[str, str] = {}

    # Engine is consumed by ``build_hook_matchers`` inside the helper; the
    # caller only needs the hook matchers for ``ClaudeAgentOptions``.
    _policy_engine, hooks = _initialize_policy_engine_and_hooks(
        config=config,
        trajectory=trajectory,
        progress=progress,
    )

    # Clarify-before-spend (UX #4): register the in-process request_clarification
    # tool for writeable PR-producing workflows (new_task). It lets the agent STOP
    # and ask a question instead of guessing on a vague request; the runner
    # captures the call below. Gated OFF for read-only workflows (pr-review) and
    # artifact planners — they have their own terminal shapes and
    # shouldn't grow an ask-instead path.
    mcp_servers: dict[str, Any] = {}
    workflow_id = (config.resolved_workflow or {}).get("id", "")
    offer_clarification = not config.read_only and workflow_id not in _NO_CLARIFICATION_WORKFLOW_IDS
    if offer_clarification:
        clar_server = build_clarification_server()
        if clar_server is not None:
            mcp_servers[CLARIFICATION_SERVER_NAME] = clar_server
            # Under bypassPermissions MCP tools surface without being in
            # allowed_tools, but list it explicitly so intent is clear + robust
            # to a future permission-mode change.
            allowed_tools = [*allowed_tools, CLARIFICATION_TOOL_NAME]

    # AgentCore Gateway federation (ADR-019 P1): register the in-process
    # SigV4-signed bridge to the Gateway's read-only tools when the feature is
    # deployed (ABCA_TOOL_GATEWAY_URL set via --context enableToolGateway=true).
    # Offered regardless of read_only — the tool is itself read-only. No-op when
    # the URL is unset, the task has no repository or the SDK is unavailable.
    _register_gateway_server(mcp_servers, config.repo_url)

    options = ClaudeAgentOptions(
        model=config.anthropic_model,
        system_prompt=system_prompt,
        # The built-in tools of the session: those the task's tool list names.
        tools=tools,
        allowed_tools=allowed_tools,
        # Hard surface lock (NOT allowed_tools — that is auto-approve only). Keeps
        # off-session/defer vectors out of the model's context even under
        # bypassPermissions, so a one-shot headless task cannot launch detached
        # work it has no supervisor to await, and keeps out those of Bash, Write,
        # Edit and NotebookEdit that the task's tool list withholds. See
        # _resolve_disallowed_tools.
        disallowed_tools=_resolve_disallowed_tools(allowed_tools),
        permission_mode="bypassPermissions",
        cwd=cwd,
        # The SDK frames one NDJSON record, including the tool result and its envelope,
        # before screening. This buffer can receive a 10 MiB attachment in base64;
        # the hook replaces an oversized image or PDF result with the scan-limit marker.
        max_buffer_size=16 * 1024 * 1024,
        max_turns=config.max_turns,
        setting_sources=_resolve_setting_sources(config),
        hooks=hooks,
        max_budget_usd=config.max_budget_usd,
        stderr=_on_stderr,
        # An empty dict is the option's default, so it is passed as it is.
        mcp_servers=mcp_servers,
    )

    result = AgentResult()
    message_counts = {"system": 0, "assistant": 0, "result": 0, "other": 0}
    # The model answer that the last assistant message was part of (its id).
    answer_id: str | None = None

    # Use ClaudeSDKClient (connect/query/receive_response) instead of the
    # standalone query() function.  This matches the official AWS sample:
    # https://github.com/aws-samples/sample-deploy-ClaudeAgentSDK-based-agents-to-AgentCore-Runtime
    client = ClaudeSDKClient(options=options)
    from microvm_credentials import ScopedCredentialBroker
    from microvm_lifecycle import get_context

    broker = None
    try:
        lifecycle = get_context(config.task_id or "")
        if lifecycle is not None:
            broker = ScopedCredentialBroker(lifecycle)
            options.env.update(broker.environment)
        log("AGENT", "Connecting to Claude Code CLI subprocess...")
        await client.connect()
        log("AGENT", "Connected. Sending prompt...")
        await client.query(prompt=prompt)
        log("AGENT", "Prompt sent. Receiving messages...")
        async for message in client.receive_response():
            if isinstance(message, SystemMessage):
                message_counts["system"] += 1
                log("SYS", f"{message.subtype}: {message.data}")
                if message.subtype == "init" and isinstance(message.data, dict):
                    cli_ver = message.data.get("claude_code_version", "?")
                    log("SYS", f"CLI reports version: {cli_ver}")
                log("AGENT", "Waiting for next message from CLI...")

            elif isinstance(message, AssistantMessage):
                message_counts["assistant"] += 1
                # A turn is one answer of the model. The CLI sends an answer as
                # one message per content block (thinking, text, each tool call),
                # all with the id of the answer, and a tool result may arrive
                # between two of them. A message without an id counts as an
                # answer of its own.
                if message.message_id is None or message.message_id != answer_id:
                    result.turns += 1
                answer_id = message.message_id
                log("TURN", f"#{result.turns} (model: {message.model})")

                # Per-message accumulators for trajectory
                turn_thinking = ""
                turn_text = ""
                turn_tool_calls: list[dict] = []

                for block in message.content:
                    if isinstance(block, ThinkingBlock):
                        log("THINK", truncate(_screened(block.thinking), 200))
                        turn_thinking += block.thinking + "\n"
                    elif isinstance(block, TextBlock):
                        print(_screened(block.text), flush=True)
                        turn_text += block.text + "\n"
                    elif isinstance(block, ToolUseBlock):
                        tool_input = block.input
                        screened_input = _screened_input(tool_input)
                        # Clarify-before-spend (UX #4): the agent called the
                        # request_clarification tool → capture its question. This
                        # is the deterministic hold signal (a tool call, not a
                        # reproduced sentinel). Last call wins if it somehow asks
                        # twice; the pipeline treats any non-empty value as a hold.
                        if block.name == CLARIFICATION_TOOL_NAME:
                            q = ""
                            if isinstance(tool_input, dict):
                                q = str(tool_input.get("question", "")).strip()
                            # Any non-empty value flags the hold; " " if the arg
                            # was blank so the signal still fires.
                            result.clarification_question = (
                                q or result.clarification_question or " "
                            )
                            log("TOOL", f"request_clarification: {truncate(_screened(q), 300)}")
                        elif block.name == "Bash":
                            cmd = tool_input.get("command", "")
                            log("TOOL", f"Bash: {truncate(_screened(cmd), 300)}")
                        elif block.name in ("Read", "Glob", "Grep"):
                            log("TOOL", f"{block.name}: {truncate(str(screened_input))}")
                        elif block.name in ("Write", "Edit"):
                            path = tool_input.get("file_path", "")
                            log("TOOL", f"{block.name}: {_screened(str(path))}")
                        else:
                            log("TOOL", f"{block.name}: {truncate(str(screened_input))}")
                        turn_tool_calls.append({"name": block.name, "input": screened_input})
                        # Track for later correlation with ToolResultBlocks in UserMessages
                        tool_use_id = getattr(block, "id", "") or getattr(block, "tool_use_id", "")
                        if tool_use_id:
                            tool_use_id_to_name[tool_use_id] = block.name

                # The trajectory and the events record the same text, screened
                # before either writer cuts it: a credential cut in two is not
                # recognised.
                turn_thinking = _screened(turn_thinking.strip())
                turn_text = _screened(turn_text.strip())

                # Write trajectory event for this message. The results of its
                # tool calls are not known yet: write_tool_result records each
                # one when it arrives (UserMessage branch).
                trajectory.write_turn(
                    turn=result.turns,
                    model=message.model,
                    thinking=turn_thinking,
                    text=turn_text,
                    tool_calls=turn_tool_calls,
                    tool_results=[],
                )

                # Write progress events for this message.
                progress.write_agent_turn(
                    turn=result.turns,
                    model=message.model,
                    thinking=turn_thinking,
                    text=turn_text,
                    tool_calls_count=len(turn_tool_calls),
                )
                for tc in turn_tool_calls:
                    progress.write_agent_tool_call(
                        tool_name=tc["name"],
                        tool_input=str(tc["input"]),
                        turn=result.turns,
                    )
                # Tool result events are written from the UserMessage branch
                # (ToolResultBlocks arrive as UserMessage content, not in
                # AssistantMessage content).

            elif isinstance(message, ResultMessage):
                message_counts["result"] += 1
                subtype = getattr(message, "subtype", "unknown")
                result.status = subtype
                result.cost_usd = getattr(message, "total_cost_usd", None)
                result.num_turns = getattr(message, "num_turns", 0)
                result.session_id = getattr(message, "session_id", "") or ""

                err_payload = getattr(message, "result", None)
                is_terminal_error = bool(getattr(message, "is_error", False))
                # On a non-error result, ``message.result`` is the agent's final
                # text — the deliverable for a repo-less knowledge task. Capture
                # it so deliver_artifact can upload/post it.
                if not is_terminal_error and err_payload:
                    result.result_text = str(err_payload)
                # The Claude Code CLI may emit ResultMessage with subtype "success"
                # while setting is_error for Bedrock entitlement / model-access failures.
                # Treat that as a hard failure so the pipeline writes FAILED (not COMPLETED).
                if is_terminal_error:
                    err_text = _result_error_text(message)
                    log("ERROR", err_text)
                    result.error = err_text
                    result.status = "error"
                elif subtype == "error" and err_payload:
                    result.error = _screened(str(err_payload))
                    log("ERROR", result.error)

                # Capture token usage from ResultMessage
                raw_usage = getattr(message, "usage", None)
                usage: TokenUsage | None = None
                if raw_usage is not None:
                    # Handle both object (dataclass) and dict forms
                    usage = _parse_token_usage(raw_usage)
                    result.usage = usage
                    if all(v == 0 for v in usage.model_dump().values()):
                        log(
                            "WARN",
                            f"All token usage values are zero — usage object "
                            f"type={type(raw_usage).__name__}",
                        )
                    else:
                        log(
                            "USAGE",
                            f"input={usage.input_tokens} "
                            f"output={usage.output_tokens} "
                            f"cache_read={usage.cache_read_input_tokens} "
                            f"cache_create={usage.cache_creation_input_tokens}",
                        )

                log(
                    "DONE",
                    f"status={result.status} turns={result.num_turns} "
                    f"cost=${result.cost_usd or 0:.4f} "
                    f"duration={message.duration_ms / 1000:.1f}s",
                )
                if message.is_error and message.result:
                    # Mirror SDK-level result errors to APPLICATION_LOGS
                    # so the dashboard + ``bgagent status`` see them
                    # (stdout-only logs route to runtime-DEFAULT, not
                    # the group TaskDashboard reads).
                    log_error_cw(_screened(str(message.result)), task_id=config.task_id or None)

                # Write trajectory result summary (use effective status after is_error remap)
                trajectory.write_result(
                    subtype=result.status,
                    num_turns=result.num_turns,
                    cost_usd=result.cost_usd,
                    duration_ms=getattr(message, "duration_ms", 0),
                    duration_api_ms=getattr(message, "duration_api_ms", 0),
                    session_id=getattr(message, "session_id", ""),
                    usage=usage,
                )

                # Write progress cost update event. Its ``turn`` is the number
                # the turn and tool events carry, not the CLI's ``num_turns``.
                input_toks = usage.input_tokens if usage else 0
                output_toks = usage.output_tokens if usage else 0
                progress.write_agent_cost_update(
                    cost_usd=result.cost_usd,
                    input_tokens=input_toks,
                    output_tokens=output_toks,
                    turn=result.turns,
                )

            elif isinstance(message, UserMessage):
                message_counts["other"] += 1
                # UserMessage carries tool results fed back to the model.
                # For hook-denied calls, content is a ToolResultBlock with
                # is_error=True and the denial reason.
                if isinstance(message.content, list):
                    for block in message.content:
                        if isinstance(block, ToolResultBlock):
                            # A later project hook can deny a call our pre-hook
                            # allowed without emitting either post-tool hook.
                            # The CLI's error result retires only that call;
                            # unrelated active/background work remains fenced.
                            if lifecycle is not None and block.is_error:
                                lifecycle.tool_finished(block.tool_use_id)
                            status, content = _format_tool_result(block)
                            log("RESULT", f"[{status}] {truncate(content)}")
                            tool_name = tool_use_id_to_name.get(
                                getattr(block, "tool_use_id", ""), ""
                            )
                            progress.write_agent_tool_result(
                                tool_name=tool_name,
                                is_error=bool(block.is_error),
                                content=content,
                                turn=result.turns,
                            )
                            trajectory.write_tool_result(
                                turn=result.turns,
                                tool_name=tool_name,
                                is_error=bool(block.is_error),
                                content=content,
                            )
                elif isinstance(message.content, str):
                    log("USER", truncate(message.content))

            else:
                message_counts["other"] += 1
                log(
                    "MSG",
                    f"Unrecognized message type: {type(message).__name__}: "
                    f"{truncate(str(message), 300)}",
                )

    except Exception as e:
        # The text of an exception may quote a command or a URL.
        err_text = _screened(str(e))
        # Mirror the SDK-loop crash to APPLICATION_LOGS so operators
        # see it on the dashboard widget + ``bgagent status`` and not
        # just on the runtime-DEFAULT stream.
        log_error_cw(
            f"Exception during Claude session: {type(e).__name__}: {err_text}",
            task_id=config.task_id or None,
        )
        progress.write_agent_error(error_type=type(e).__name__, message=err_text)
        if result.status == "unknown":
            result.status = "error"
            result.error = f"Claude session failed: {err_text}"
    finally:
        # Also cover startup/query failure and cancellation, before pipeline
        # teardown removes the task's lifecycle registry entry.
        try:
            await client.disconnect()
        finally:
            if broker is not None:
                broker.close()

    log("AGENT", f"Generator finished. Messages received: {message_counts}")
    log("AGENT", f"CLI stderr lines received: {stderr_line_count}")
    if message_counts["assistant"] == 0 and message_counts["system"] > 0:
        log(
            "WARN",
            "Got init SystemMessage but zero AssistantMessages. The CLI subprocess "
            "started but produced no turns. Likely causes: (1) Bedrock API auth/connectivity "
            "failure, (2) SDK↔CLI protocol mismatch, (3) CLI crash after init. "
            "Check [CLI] stderr lines above for errors.",
        )
    if message_counts["result"] == 0:
        log(
            "WARN",
            "No ResultMessage received from the agent SDK — "
            "agent metrics (cost, turns) will be unavailable",
        )

    return result
