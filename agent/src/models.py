"""Data models and enumerations for the agent pipeline."""

from __future__ import annotations

from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from sanitization import sanitize_external_content


class IssueComment(BaseModel):
    """Single GitHub issue comment — mirrors ``IssueComment`` in context-hydration.ts.

    ``author`` and ``body`` are sanitized by a field validator at construction,
    so EVERY instance — whatever code path built it — is safe by the time it
    exists. Consumers must not sanitize again.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    id: int
    author: str
    body: str

    @field_validator("author", "body", mode="after")
    @classmethod
    def _sanitize(cls, v: str) -> str:
        # Enforced here, not at the fetch site, so a future second fetcher
        # (or deserialization from a cache) cannot construct an instance
        # carrying raw attacker-controllable GitHub content. Idempotent:
        # re-validating already-sanitized text is a no-op.
        return sanitize_external_content(v)


class GitHubIssue(BaseModel):
    """GitHub issue slice — mirrors ``GitHubIssueContext`` in context-hydration.ts.

    Externally-sourced fields (``title``, ``body``, and each comment's
    ``author``/``body`` via :class:`IssueComment`) are sanitized by field
    validators at construction: every construction path — ``fetch_github_issue``,
    tests, any future fetcher or cache load — yields a sanitized instance.
    Consumers (e.g. ``assemble_prompt``) must not sanitize again and only
    apply presentation (untrusted-content delimiters).
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    title: str
    body: str = ""
    number: int
    comments: list[IssueComment] = Field(default_factory=list)

    @field_validator("title", "body", mode="after")
    @classmethod
    def _sanitize(cls, v: str) -> str:
        # See IssueComment._sanitize — same structural-enforcement rationale.
        return sanitize_external_content(v)


class MemoryContext(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    repo_knowledge: list[str] = Field(default_factory=list)
    past_episodes: list[str] = Field(default_factory=list)


# Trust classification for content sources — mirrors ContentTrustLevel in context-hydration.ts.
# 'trusted': user-supplied input, 'untrusted-external': GitHub-sourced content,
# 'memory': memory records.
ContentTrustLevel = Literal["trusted", "untrusted-external", "memory"]

# Bump when this agent supports a new orchestrator HydratedContext shape
# (see cdk/src/handlers/shared/context-hydration.ts).
SUPPORTED_HYDRATED_CONTEXT_VERSION = 1

# Attachment types — mirrors AttachmentType in cdk/src/handlers/shared/types.ts.
AttachmentType = Literal["image", "file", "url"]

# A SHA-256 digest rendered as lowercase hex is always 64 characters.
SHA256_HEX_LEN = 64


class AttachmentConfig(BaseModel):
    """Attachment descriptor from the orchestrator — mirrors AgentAttachmentPayload in types.ts."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    attachment_id: str
    type: AttachmentType
    content_type: str
    filename: str
    s3_uri: str
    s3_version_id: str
    size_bytes: int
    source_url: str | None = None
    token_estimate: int | None = None
    checksum_sha256: str

    @model_validator(mode="after")
    def _validate_integrity_fields(self) -> Self:
        if not self.s3_version_id:
            raise ValueError("s3_version_id is required for integrity verification")
        if not self.checksum_sha256:
            raise ValueError("checksum_sha256 is required for integrity verification")
        # checksum must be lowercase hex (SHA-256 = 64 hex chars)
        if len(self.checksum_sha256) != SHA256_HEX_LEN or not all(
            c in "0123456789abcdef" for c in self.checksum_sha256
        ):
            raise ValueError("checksum_sha256 must be a 64-character lowercase hex string")
        return self


class HydratedContext(BaseModel):
    """Orchestrator context JSON — keep in sync with HydratedContext in context-hydration.ts."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    version: int = 1
    user_prompt: str
    issue: GitHubIssue | None = None
    memory_context: MemoryContext | None = None
    sources: list[str] = Field(default_factory=list)
    token_estimate: int = 0
    truncated: bool = False
    fallback_error: str | None = None
    guardrail_blocked: str | None = None
    resolved_branch_name: str | None = None
    resolved_base_branch: str | None = None
    content_trust: dict[str, ContentTrustLevel] | None = None

    @model_validator(mode="after")
    def version_supported(self) -> Self:
        if self.version > SUPPORTED_HYDRATED_CONTEXT_VERSION:
            raise ValueError(
                f"HydratedContext schema version {self.version} is not supported by this agent "
                f"(max supported: {SUPPORTED_HYDRATED_CONTEXT_VERSION}). "
                "Deploy an updated agent container image."
            )
        return self


class TaskConfig(BaseModel):
    model_config = ConfigDict(validate_assignment=True)

    # repo_url / github_token default to "" so a repo-less TaskConfig (a
    # knowledge workflow with no repo) is constructible. The
    # _validate_requires_repo_has_repo validator below enforces that a repo-BOUND
    # config (requires_repo=True, the default) still carries a repo_url — so
    # dropping the field-level requirement does not weaken the coding-path
    # invariant.
    repo_url: str = ""
    issue_number: str = ""
    task_description: str = ""
    github_token: str = ""
    aws_region: str
    anthropic_model: str = "global.anthropic.claude-opus-5-5"
    # The "small/fast" model Claude Code uses for auxiliary work (e.g. WebFetch
    # page summarization). Must be a cross-region INFERENCE-PROFILE id (geo
    # prefix), not a bare foundation-model id — Claude 4.x cannot be invoked
    # on-demand by bare id on Bedrock. Threaded to ANTHROPIC_DEFAULT_HAIKU_MODEL.
    #
    # A deployed task never reaches this default: the stack injects both model env
    # vars from its resolved bedrockGeoRegion. It applies to direct construction
    # (tests, local runs), so it must name the same geography as the deployment or
    # those paths silently exercise a different one.
    haiku_model: str = "global.anthropic.claude-haiku-5-5"
    dry_run: bool = False
    max_turns: int = 10
    max_budget_usd: float | None = None
    system_prompt_overrides: str = ""
    # Per-repo build/lint verification commands. When set (from the blueprint,
    # via the payload), the agent runs these instead of the hardcoded
    # ``mise run build`` / ``mise run lint`` to gate build/lint regressions.
    # Empty → default to mise. Set for non-mise repos (e.g. ``npm run build``) so
    # gating actually runs the repo's real command.
    build_command: str = ""
    lint_command: str = ""
    # The pinned workflow this task runs ({"id", "version"}), resolved at the
    # create-task boundary and threaded through the payload. None on local/batch
    # runs, where the pipeline defaults to coding/new-task-v1.
    resolved_workflow: dict | None = None
    # The Cedar principal identity derived from the resolved workflow
    # (id→legacy map, else "new_task"). The Agent::TaskAgent::"<id>" principal
    # scheme is unchanged; read-only enforcement no longer keys off this
    # principal — it keys off ``read_only`` below.
    policy_principal: str = "new_task"
    # Whether the resolved workflow is read-only (may not mutate the working
    # tree). Threaded into the Cedar request ``context.read_only`` so the
    # hard-deny Write/Edit rules fire for *any* read-only workflow, and drives the
    # runner's allowed_tools tightening.
    read_only: bool = False
    # The SDK tool surface for this task, from the resolved workflow's
    # ``agent_config.allowed_tools``. This is the second enforcement layer
    # alongside ``read_only``: ``run_agent`` passes it to
    # ``ClaudeAgentOptions.allowed_tools`` verbatim, and drops ``Write``/``Edit``
    # when ``read_only`` is true. Empty list means "fall back to the built-in
    # full surface" so legacy/batch callers that never resolved a workflow keep
    # working unchanged; a workflow that wants to restrict tools MUST declare a
    # non-empty list (every shipped workflow does).
    allowed_tools: list[str] = Field(default_factory=list)
    # Whether the resolved workflow requires a repo. False for repo-less
    # knowledge workflows: the pipeline skips clone/build/PR and drives the agent
    # + deliver_artifact steps through the workflow runner. Defaults True so
    # coding tasks (and any caller that omits it) keep the repo-bound path.
    requires_repo: bool = True
    # True when the resolved workflow operates on an existing PR (pr_* coding
    # workflows) — gates the "resume existing branch / resolve PR" behavior that
    # the removed task_type used to signal.
    is_pr_workflow: bool = False
    branch_name: str = ""
    pr_number: str = ""
    task_id: str = ""
    # Inbound channel the task was submitted from (mirrors ChannelSource in
    # cdk/src/handlers/shared/types.ts: api | webhook | slack | linear | jira).
    # Gates channel-specific MCP wiring and prompt additions. Empty string means
    # "no channel context" (legacy / local).
    channel_source: str = ""
    channel_metadata: dict[str, str] = Field(default_factory=dict)
    # Platform user_id (Cognito ``sub``) threaded from the orchestrator
    # payload. Required ONLY when ``trace`` is true — the agent writes
    # the trajectory dump to ``traces/<user_id>/<task_id>.jsonl.gz``,
    # and the ``get-trace-url`` handler's per-caller-prefix guard refuses
    # to presign keys outside the caller's own ``traces/<user_id>/``
    # prefix. Empty-string default for local batch runs (no orchestrator
    # in the loop; no trace upload).
    user_id: str = ""
    # Opt-in debug trajectory capture. Threaded to BOTH the pipeline.py
    # milestone writer AND the runner.py turn/tool writer — the runner's
    # writer is where thinking/tool_input/tool_result previews live, so
    # dropping ``trace`` here silently no-ops the feature for the fields
    # that matter.
    trace: bool = False
    # Enriched mid-flight by pipeline.py:
    cedar_policies: list[str] = []
    # Registry assets (#246) resolved by the orchestrator and threaded in the
    # payload. Each entry is ``{kind, namespace, name, version, runtime}``; the
    # per-kind loaders (registry.loader) apply them — mcp_server merges into
    # ``.mcp.json`` (PR 2); cedar_policy_module / skill land in PR 3.
    resolved_assets: list[dict[str, Any]] = Field(default_factory=list)
    # Cedar human-in-the-loop approvals. Per-task approval defaults threaded
    # from the orchestrator payload; consumed by PolicyEngine at
    # construction so the engine seeds ApprovalAllowlist and adopts
    # the per-task timeout default.
    approval_timeout_s: int | None = None
    initial_approvals: list[str] = []
    # TaskTable-persisted ``approval_gate_count`` seeded into the session
    # counter so container restarts resume the cumulative gate budget
    # without resetting to 0. Threaded from the orchestrator payload; zero
    # default preserves legacy callers.
    initial_approval_gate_count: int = 0
    # Per-task approval-gate cap resolved at task submit-time from
    # ``Blueprint.security.approvalGateCap`` (or the platform default of 50).
    # Persisted on the TaskRecord so it survives container restarts and
    # mid-task blueprint edits do not shift the cap beneath a running task.
    # ``None`` when the orchestrator payload did not include the field
    # (legacy tasks); PolicyEngine falls back to its own default of 50 in
    # that case.
    approval_gate_cap: int | None = None
    issue: GitHubIssue | None = None
    base_branch: str | None = None
    # Predecessor branches to merge into this child's branch before work,
    # for a diamond child (2+ predecessors) that branches off the default
    # branch but must see all predecessors' code. Empty for root + linear
    # children (linear children stack via ``base_branch`` instead).
    merge_branches: list[str] = Field(default_factory=list)
    # Attachments from the orchestrator payload. Validated as
    # AttachmentConfig models. Empty list for tasks without attachments.
    attachments: list[AttachmentConfig] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_trace_requires_user_id(self) -> Self:
        """Fail at construction when trace=True without a user_id.

        The trace trajectory is uploaded to
        ``traces/<user_id>/<task_id>.jsonl.gz``. An empty ``user_id``
        produces ``traces//<task_id>.jsonl.gz``, which the
        ``get-trace-url`` handler's per-caller-prefix guard refuses.
        Catching this at construction time surfaces the misconfiguration
        locally / in CI instead of deferring to runtime S3 upload.
        """
        if self.trace and not self.user_id:
            raise ValueError(
                "trace=True requires a non-empty user_id. Local/batch runs "
                "without an orchestrator must either set trace=False (the "
                "default) or supply user_id explicitly. The trace trajectory "
                "is uploaded to traces/<user_id>/<task_id>.jsonl.gz (design "
                "§10.1), and the get-trace-url handler refuses keys outside "
                "the caller's traces/<user_id>/ prefix."
            )
        return self

    @model_validator(mode="after")
    def _validate_requires_repo_has_repo(self) -> Self:
        """Fail at construction when a repo-bound config has no repo.

        ``requires_repo`` defaults True, so a config that requires a repo but
        carries an empty ``repo_url`` is an illegal state the repo-bound pipeline
        (clone/build/PR) cannot run. The create-task boundary and ``build_config``
        already enforce this upstream; this validator makes the invariant
        self-enforcing on the type so a directly-constructed ``TaskConfig`` (tests,
        future call sites) cannot represent it silently. Mirrors
        ``_validate_trace_requires_user_id`` above.
        """
        if self.requires_repo and not self.repo_url:
            raise ValueError(
                "requires_repo=True requires a non-empty repo_url. A repo-less "
                "workflow must set requires_repo=False (resolved from the "
                "workflow's requires_repo); a repo-bound workflow must supply "
                "repo_url ('owner/repo')."
            )
        return self


class RepoSetup(BaseModel):
    model_config = ConfigDict(frozen=True)

    repo_dir: str
    branch: str
    notes: list[str] = []
    build_before: bool = True
    lint_before: bool = True
    default_branch: str = "main"
    # True when the build verification command is INERT — it could not run
    # at all (no build task / command not found) AND no explicit build_command
    # was configured. In that state build-regression gating is effectively OFF
    # (a change that breaks the build still reports success), so the agent
    # surfaces a one-time warning on the PR. Distinct from a genuinely red build
    # (command ran, exited non-zero), which IS meaningful gating signal.
    build_gate_inert: bool = False
    # Same notion for lint. True when the lint verification command is INERT
    # — could not run at all (no lint task / command not found) AND no explicit
    # lint_command was configured. In that state lint verification is meaningless
    # (the default ``mise run lint`` fails for "no such task", not a real lint
    # error), so lint_passed is treated as inert rather than a genuine FAIL.
    # Mirrors build_gate_inert. Lint never gates the task verdict regardless
    # (only a workflow declaring a gating verify_lint step opts in), so this
    # affects reporting + the persisted lint_passed signal, not pass/fail gating.
    lint_gate_inert: bool = False
    # The branch HEAD sha captured right after checkout, BEFORE the agent runs.
    # On a PR-iteration the post-hooks compare the final HEAD to this to decide
    # whether the iteration actually committed anything — a question-only comment
    # ("where is the login page?") makes no commit, and the platform must report
    # "answered / no change" rather than a misleading "✅ Updated — PR #N". Empty
    # when the sha couldn't be read (treated as "unknown" → defaults to the
    # change-made path, the safe-for-back-compat side).
    head_sha_before: str = ""


class TokenUsage(BaseModel):
    model_config = ConfigDict(frozen=True)

    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_input_tokens: int = 0
    cache_creation_input_tokens: int = 0


class AgentResult(BaseModel):
    status: str = "unknown"
    # Answers of the model, counted by the runner: what `max_turns` limits.
    turns: int = 0
    # The Claude Code CLI's own `ResultMessage.num_turns` (0 when no result
    # arrived). A different count: see `TaskResult.turns_attempted`.
    num_turns: int = 0
    cost_usd: float | None = None
    session_id: str = ""
    error: str | None = None
    # HTTP status of the model call that ended the run on an error
    # (`ResultMessage.api_error_status`), when the CLI sent one.
    api_error_status: int | None = None
    usage: TokenUsage | None = None
    # The agent's final result text (ResultMessage.result on success). For a
    # repo-less knowledge task this IS the deliverable that deliver_artifact
    # uploads/posts. Empty for coding tasks (their product is the PR, not the
    # text).
    result_text: str = ""
    # Clarify-before-spend: the question text captured when the agent
    # called the ``request_clarification`` tool instead of doing the work. A
    # non-empty value is the deterministic hold-and-ask signal — the pipeline
    # skips build/PR and surfaces this question to the requester (no charge for a
    # guess). Empty when the agent proceeded normally. Preferred over the older
    # NEEDS_INPUT_MARKER text sentinel (a tool call can't be mis-reproduced).
    clarification_question: str = ""
    # Requests a person DENIED during the run ({request_id, reason, what}), and the
    # platform controls that blocked the agent ({control, rule, what}). A coding task
    # that then delivers nothing ended as asked, not with lost work.
    denied_approvals: list[dict] = Field(default_factory=list)
    platform_blocks: list[dict] = Field(default_factory=list)
    # The id of the last tool call the model made. A denial or a block explains
    # an empty result only when it refused this call: the agent stopped there.
    last_tool_use_id: str = ""
    # The id of the last tool call that was more than a look at the repository
    # (``runner._only_looks``). An agent that is refused often confirms that the
    # tree is clean and then stops: that look does not mean it went on working.
    last_acting_tool_use_id: str = ""
    # Approval gates opened so far this task, which seed a resumed run's engine.
    approval_gate_count: int = 0
    # Approval scopes in force at the end of the run (pre-approvals plus scopes a
    # person granted, such as "Approve for this task"), which seed a resumed run.
    approval_scopes: list[str] = Field(default_factory=list)


class TaskResult(BaseModel):
    status: str
    agent_status: str = "unknown"
    pr_url: str | None = None
    # Tri-state: True/False once the post-run gate runs; None when it did not
    # (repo-less workflow has no build/lint; a crash before post-hooks). The
    # None case is persisted as "absent" by write_terminal's `is not None` guard,
    # so the replay bundle reports verification:null rather than a fictional
    # build_passed:false for a gate that never executed.
    build_passed: bool | None = None
    lint_passed: bool | None = None
    cost_usd: float | None = None
    # Two counts, because the Claude Code CLI's own one is not the count that
    # `max_turns` limits:
    #   * `turns_completed`: the answers of the model, counted by the runner
    #     and clamped to `max_turns`. This is what the limit counts.
    #   * `turns_attempted`: the CLI's `ResultMessage.num_turns`, kept raw
    #     for debugging (the runner's count when the CLI reported none). On a
    #     run stopped at the limit it is `max_turns + 1`: the attempt the CLI
    #     aborted is counted. On every other run it grows with each tool
    #     result rather than with each answer (an answer that calls two tools
    #     adds two), so it can exceed `max_turns` on a task that never reached
    #     the limit. The CLI does not document this count: the description is
    #     of version 2.1.319, to be checked again when the pinned version
    #     changes.
    # The legacy `turns` field is retained (= `turns_attempted`) so
    # existing DDB consumers keep working during the transition.
    turns: int | None = None
    turns_attempted: int | None = None
    turns_completed: int | None = None
    duration_s: float = 0.0
    task_id: str = ""
    disk_before: str = ""
    disk_after: str = ""
    disk_delta: str = ""
    prompt_version: str | None = None
    memory_written: bool = False
    error: str | None = None
    session_id: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    # S3 URI of the uploaded --trace trajectory dump, or ``None`` when
    # the task did not run with ``--trace`` / the upload was skipped or
    # failed. Threaded into ``task_state.write_terminal`` so the
    # TaskRecord's ``trace_s3_uri`` field is set atomically with the
    # terminal-status transition.
    trace_s3_uri: str | None = None
    # S3 URI of a repo-less workflow's delivered artifact (deliver_artifact),
    # or ``None`` for coding tasks / when no artifact was delivered.
    # Surfaced on TaskDetail so the user can retrieve the knowledge-task output.
    artifact_uri: str | None = None
    # True when this run advanced the PR branch HEAD (a real commit landed),
    # False when it ran but the branch is unchanged (a question-only iteration),
    # None when not a PR-iteration / unknown (no baseline sha). The Linear/Slack
    # settle reply reads this: False → "💬 answered, no change", True/None → the
    # existing "✅ Updated — PR #N". None defaults to the change-made side for
    # back-compat with pre-fix tasks.
    code_changed: bool | None = None
    # The agent's final answer text, surfaced verbatim on a no-change iteration
    # reply so a question gets an actual answer (not an empty "✅ Updated").
    # Distinct from result_text's repo-less-artifact role; populated only for
    # the no-op-iteration reply path. Empty otherwise.
    answer_text: str = ""
    # Set when a coding task ended with no change because a person denied what it
    # needed or a platform control blocked it ("No change made: …"); the platform
    # shows it instead of "Task completed".
    no_change_reason: str = ""
    # The branch HEAD sha AFTER this run pushed (PR workflows). The screenshot
    # webhook matches a deploy's commit sha → the iteration task that pushed it,
    # so the preview thumbnail lands on the RIGHT iteration's reply when two
    # iterations on one PR overlap (else "newest task" mis-attributes it). Empty
    # when unknown (rev-parse failed / non-PR run) → webhook falls back to newest.
    head_sha: str = ""
    # OTEL trace id (32-char hex) of the task's root span, captured at terminal
    # write so the replay bundle can correlate the task to its CloudWatch/X-Ray
    # trace. ``None`` when tracing is unavailable (local/dev).
    otel_trace_id: str | None = None
