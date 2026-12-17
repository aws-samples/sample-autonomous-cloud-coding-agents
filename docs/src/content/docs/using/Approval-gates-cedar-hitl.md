---
title: "Approval gates (Cedar HITL)"
---

The platform evaluates every tool call the agent is about to make (Bash, Write, Edit, WebFetch, ...) against a Cedar policy set. Most calls resolve to a plain **Allow** or **Deny** with no human involvement. For a small, explicitly-marked set of rules, the decision is **require-approval**: the agent pauses, the task transitions to `AWAITING_APPROVAL`, and you are asked to make the call.

The mechanism is Cedar HITL gates — "Human-In-The-Loop." It is the same policy language you can already author at the blueprint level, with one added annotation (`@tier("soft")`) that flips a rule from hard-deny to require-approval.

For the full design and guarantees (atomicity, fail-closed posture, timeout semantics, late-approval handling), see [Cedar HITL gates design doc](/sample-autonomous-cloud-coding-agents/architecture/cedar-hitl-gates). For writing policies, see the [Cedar policy guide](/sample-autonomous-cloud-coding-agents/customizing/cedar-policies).

### When a gate fires

When a rule marked `@tier("soft")` matches a tool call:

1. The agent stops before invoking the tool.
2. A row is atomically written to the approvals table and the task status flips to `AWAITING_APPROVAL`.
3. A progress event (`approval_requested`) is emitted so `bgagent watch` shows the gate in real time.
4. The task waits for your decision up to the rule's timeout (default 300 s, configurable per-rule and per-task).
5. On approval, the agent proceeds; on denial, the deny reason is best-effort injected back into the agent's context so it can adapt; on timeout, the gate is treated as a denial with `timed_out` as the reason.

A decision is recorded at most once per request. Replaying approve/deny on the same `(task_id, request_id)` is idempotent.

If the operator console cannot confirm your answer, the API may already have recorded it. Check the task's activity before answering again. A request can also leave the pending list because it expired or was answered elsewhere.

### Listing pending approvals

```bash
bgagent pending
```

Lists every approval across your tasks that is currently awaiting your decision. The default text output gives you the `request_id`, tool, severity, the reason the rule matched, the tool-input preview, the expiry time, and ready-to-run `approve` / `deny` command lines. Pipe through `--output json` for scripting.

The preview is the first 256 characters of the tool input. Text that the agent's secret scanner takes for a credential is shown as a marker such as `[REDACTED-AWS_KEY]` or `***`. Your decision applies to the call as the agent made it, including what the preview does not show. If the rules named and what is shown are not enough to decide, deny: the agent is told, and tries another way.

```text
1 pending approval(s):

  task_id:    01KN37PZ77P1W19D71DTZ15X6X
  request_id: 01R...
  tool:       Bash    severity: high
  reason:     Bash command matches force-push pattern
  rules:      force_push_any
  preview:    git push --force origin feature/xyz
  created:    2026-05-13T12:04:12Z
  expires:    2026-05-13T12:09:12Z (timeout_s=300)
  approve:    bgagent approve 01KN37PZ77P1W19D71DTZ15X6X 01R...
  deny:       bgagent deny 01KN37PZ77P1W19D71DTZ15X6X 01R... --reason "..."
```

### Approving a gate

```bash
bgagent approve <TASK_ID> <REQUEST_ID>
bgagent approve <TASK_ID> <REQUEST_ID> --scope tool_type:Bash
bgagent approve <TASK_ID> <REQUEST_ID> --scope rule:force_push_any
bgagent approve <TASK_ID> <REQUEST_ID> --scope all_session --yes
```

The `--scope` flag controls how long the approval carries forward within the running task:

| Scope | Effect |
|---|---|
| `this_call` | Default. Approves only the exact tool call that is waiting. The next matching gate will ask again. |
| `tool_type_session` | Approves every call to the same tool type (e.g. `Bash`) for the rest of this task. |
| `tool_type:<name>` | Same as `tool_type_session`, but pinned to a specific tool (`tool_type:Bash`). |
| `tool_group_session` / `tool_group:<name>` | Same pattern by tool group (`tool_group:file_write` covers `Edit` and `Write`). For a tool that is in no group, `tool_group_session` covers that call only. |
| `bash_pattern:<glob>` | Approves Bash commands matching a glob (e.g. `bash_pattern:pytest*`). |
| `write_path:<glob>` | Approves Write, Edit and NotebookEdit calls whose target path matches the glob (e.g. `write_path:tests/**`). |
| `rule:<rule_id>` | Approves that rule for the rest of the task. A call that several soft rules gate passes only when each of them is approved (see [Rule ids](#rule-ids)). |
| `all_session` | Nuclear option — approves every subsequent gate in the task. Requires `--yes`. |

Approvals only affect the current task; they do not persist across tasks.

A `bash_pattern:` scope approves a single command with its output redirections (`2>&1`, `> out.log`) and input from a file (`< in.txt`). A command line that chains, pipes or substitutes another command (`;`, `&&`, `||`, `&`, `|`, a line break, `$(...)`, backticks, `<(...)` or `>(...)`, also inside quotes) is judged by the rules as if the scope were not set, and so is a path with a `..` segment under a `write_path:` scope. A command line that begins with variable assignments (`NAME=value command`) is judged by the rules too when the glob begins with the command. To have such a line covered, spell out each assignment in the glob (`bash_pattern:AWS_PROFILE=dev terraform apply*`); a glob that begins with `*` is not held to this.

### Denying a gate

```bash
bgagent deny <TASK_ID> <REQUEST_ID>
bgagent deny <TASK_ID> <REQUEST_ID> --reason "run the migration dry-run first"
bgagent deny <TASK_ID> <REQUEST_ID> --reason-file deny.txt
```

The optional `--reason` text is sanitized and truncated server-side, then best-effort injected into the agent's Stop-hook context so it can adapt (try a different approach, ask you a question, or stop gracefully) instead of retrying blindly. Use `--reason-file` when the reason is multi-line and would otherwise require careful shell quoting.

A deny tells the agent to stop trying that kind of action, not only that one call. With the refused call the agent gets your reason, the name of the rule that gated the call, and an instruction not to retry the action with variations. It has to find another way to do the task, or report why it is blocked.

Put what matters most first. With the refused call the agent sees only about the first 200 characters of a long reason (that message is limited to 500 characters). The full text is in the Stop-hook injection described above.

For the next 60 seconds, any other call of the same tool that the same rule gates is refused at once, without a new approval request. `bgagent watch` shows each such refusal as a `policy_decision` milestone. After that window a new attempt opens a new request. A gate that times out does less. The agent then gets no such instruction, and only the identical call is refused for 60 seconds.

If you want the action to go through this time and be asked again the next time, approve it with the default scope `this_call` instead of denying. To stop being asked about a rule for the rest of the task, approve with `--scope rule:<rule_id>`. A call that several soft rules gate passes only when each of them is approved: when a request names two rules and is approved with the scope of one, the next such call raises a request that names the other.

### Rule ids

Each approval request names every rule that gates the call and is not approved yet (the `rules:` line of `bgagent pending`), and `--scope rule:<rule_id>` and `--pre-approve rule:<rule_id>` take those ids. A `rule:` scope approves its own rule only, and a call that several soft rules gate passes only when each of them is approved. `git push --force origin main` matches `force_push_any` and `force_push_main`: a task that pre-approves `rule:force_push_any` still asks before that push, in a request that names `force_push_main`, unless it also pre-approves `rule:force_push_main`.

The built-in rules are listed below. A **hard** rule is absolute: the call is refused, and neither an approval scope nor `--pre-approve` bypasses it. A **soft** rule pauses the task for your approval.

| Rule id | Tier | What it stops |
|---|---|---|
| `read_only_forbid_write` | hard | the Write tool in a read-only workflow, for example a pull-request review |
| `read_only_forbid_edit` | hard | the Edit and NotebookEdit tools in a read-only workflow |
| `rm_slash` | hard | the usual forms of a forced recursive `rm` on a path that starts with `/`, the filesystem root included |
| `write_git_internals` | hard | a write with the Write, Edit or NotebookEdit tool into the repository's `.git/` directory |
| `write_git_internals_nested` | hard | a write with the Write, Edit or NotebookEdit tool into a nested `.git/` directory |
| `drop_table` | hard | a shell command that contains SQL `DROP TABLE`, in uppercase or in lowercase, except a few plain searches and messages (see below) |
| `force_push_any` | soft | the usual forms of a forced `git push` |
| `force_push_main` | soft | the usual forms of a forced push to `main`, `prod`, `production` or a branch whose name starts with `prod-` |
| `push_to_protected_branch` | soft | the usual forms of a direct push to `main`, `master`, `prod`, `production`, a branch whose name starts with `prod-` or a `release/` branch |
| `write_env_files` | soft | a write with the Write, Edit or NotebookEdit tool to a path that ends in `.env` |
| `write_credentials` | soft | a write with the Write, Edit or NotebookEdit tool to a path that contains `credentials` |

A file rule judges a write made with the Write, Edit or NotebookEdit tool, by the path the call names. A command rule judges a Bash call by the text of its command and matches the usual forms of the command: the patterns in [`hard_deny.cedar`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/policies/hard_deny.cedar) and [`soft_deny.cedar`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/policies/soft_deny.cedar) are the reference, with the plain command forms that [`policy.py`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/src/policy.py) recognizes. Where the command is nothing but one `git push` to `origin`, `force_push_main` and `push_to_protected_branch` compare the whole name of the destination branch: `production` and `prod-eu` are protected, `product-page` and `main-menu` are not. `drop_table` does not stop a command that is nothing but a `grep` or `rg` search for the words. Where the words are in lowercase, it also does not stop a command that is nothing but a `git commit -m`, a `gh pr create` or `gh pr edit` with title and body, or a `git log --grep=`. Chained, piped or with a substitution, such a command is refused. The rules are a safety net for an agent that follows its instructions. Protect the default branch on GitHub, and review the pull request.

A repository's own rules are named on the approval requests they raise (`bgagent pending`). Reading their text needs operator access with AWS credentials: `bgagent repo show <owner/repo> --output json` prints the repository's inline rules and names the registry modules attached to it.

### Pre-approving scopes at submit time

If you trust a task to make a certain class of changes without interactive confirmation, pre-approve them up front:

```bash
bgagent submit --repo owner/repo --issue 42 \
  --pre-approve tool_type:Bash \
  --pre-approve 'write_path:tests/**'

# Per-task timeout override (platform default is 300s)
bgagent submit --repo owner/repo --issue 42 --approval-timeout 600
```

`--pre-approve` can be repeated up to 20 times. Valid scope forms are `all_session` and those of the `approve --scope` table above that name their target: `tool_type:<name>`, `tool_group:<name>`, `bash_pattern:<glob>`, `write_path:<glob>` and `rule:<rule_id>`. `this_call`, `tool_type_session` and `tool_group_session` stand for a call that is waiting for approval and are rejected. Hard-deny rules are still enforced — `--pre-approve` only short-circuits soft-deny rules.

Every repository accepts every scope: no setting of a repository limits what a task may pre-approve (a per-repository cap is designed and not built: see the [Cedar policy guide](/sample-autonomous-cloud-coding-agents/customizing/cedar-policies#capacity-and-ux-budgets)). `bgagent submit` asks for no confirmation, also for `all_session`, for which `bgagent approve` needs `--yes`. `tool_type:<name>` and `tool_group:<name>` approve every later gate of the tools they name, whichever rule raises it: `tool_type:Bash` approves every later gate of a Bash call.

`--approval-timeout` sets the task-wide default; a rule with its own `@approval_timeout_s` annotation still takes the minimum of the two.

For Lambda MicroVM tasks, a waiting approval can put the worker to sleep so it
stops billing compute. With the defaults (a 300-second approval window and a
60-second sleep delay) the worker sleeps after one minute and wakes when you
answer, or 60 seconds before the deadline so a timeout is still recorded
normally. `--microvm-sleep-after 120` selects two minutes and
`--microvm-sleep-after off` keeps the worker awake. The delay starts when each
approval request is created; sleep never extends the approval deadline. The API
equivalent is `microvm_sleep_after_s` (zero means off), and task details return
the saved setting. Automatic sleep is disabled by default for new deployments.
An operator enables it after [verifying the deployed image and
coordinator](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/docs/verification/README.md#live-acceptance-for-an-installation).