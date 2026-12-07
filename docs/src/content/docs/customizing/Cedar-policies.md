---
title: "Cedar policy guide"
---

This guide is for **blueprint authors** — repo owners writing the Cedar policies that govern what tool calls the agent can make unattended versus which ones pause for human approval.

> **If you are a task submitter** looking for how approvals work at the CLI, see [User guide — Approval gates](/sample-autonomous-cloud-coding-agents/using/approval-gates-cedar-hitl). This guide is about *writing* the rules that cause approvals.
>
> **For the full design** (fail-closed posture, engine internals, concurrency), see [Cedar HITL gates design doc](/sample-autonomous-cloud-coding-agents/architecture/cedar-hitl-gates).

## Two tiers, one language

Every Cedar policy in a blueprint is tagged with `@tier("hard")` or `@tier("soft")`:

- **Hard-deny** rules are absolute. A matching tool call is rejected; nothing — not `--pre-approve`, not the `all_session` scope — bypasses them. Use for policies that should never be overridable (e.g. `rm -rf /`, writes to `.git/`).
- **Soft-deny** rules pause the agent and ask a human. On approval the tool call proceeds; on denial the agent receives the deny reason and is expected to adapt.

Both tiers use the same Cedar syntax. The annotation is all that differs.

A file rule (action `write_file`) judges a write made with the Write, Edit or NotebookEdit tool, by the path the call names. A command rule (action `execute_bash`) judges a Bash call by the text of its command and matches the forms of the command that its patterns name. The rules are a safety net for an agent that follows its instructions. Protect the default branch on GitHub, and review the pull request.

## Where rules live

A repository's rules come from its `Blueprint` construct (`security.cedarPolicies`, an array of Cedar policy strings) and from any registry Cedar policy modules attached to it. The same array can be written without a deploy: `bgagent repo onboard <owner/repo> --cedar-policy-file <path>` takes one rule file per flag, and each file is one entry with one tier and must hold a `permit` or `forbid` statement. The files given replace the stored rules. When a stored rule is not among them, the command writes nothing and lists the rules it would drop; `--allow-drop` lets it drop them. `--unset cedar_policies` over stored rules stops the same way. The rules are appended to the platform's built-in rules. Each string declares its own tier:

```ts
// cdk/src/blueprints/definitions.ts, in resolveBlueprintDefinitions
definitions.push({
  id: 'PaymentsBlueprint',
  repo: 'acme/payments-api',
  security: {
    cedarPolicies: [
      `@tier("hard")
       @rule_id("block_prod_writes")
       forbid (principal, action == Agent::Action::"write_file", resource)
         when { context.file_path like "prod/*" || context.file_path like "*/prod/*" };`,
      `@tier("soft")
       @rule_id("deploy_staging")
       @severity("high")
       @approval_timeout_s("900")
       @category("destructive")
       forbid (principal, action == Agent::Action::"execute_bash", resource)
         when { context.command like "*terraform apply*" };`,
    ],
    approvalGateCap: 50, // optional per-task gate budget (1–500, default 50)
  },
});
```

- The hard rule blocks Write, Edit and NotebookEdit calls for files under any directory named `prod`, including nested directories. It matches both relative and absolute paths as supplied by the tool.
- Keep hard and soft rules in **separate entries**. An entry that declares both tiers, or `@rule_id` without a tier, fails task start rather than being guessed.
- An entry with no annotations at all is treated as a legacy soft rule with a generated rule ID (`legacy_extra_<n>`).
- The soft rule asks for approval with a 900-second limit. The task's approval window can shorten it. The default gives 300 seconds, `--approval-timeout 600` gives 600, and `--approval-timeout 3600` gives 900. The remaining task lifetime can shorten the window further.
- Disabling built-in soft rules is not supported yet. Neither is a per-repository cap on `--pre-approve` scopes: every repository accepts every scope, `bgagent submit` asks for no confirmation, and `tool_type:<name>` and `tool_group:<name>` approve every later gate of the tools they name.

The built-in rules are in [`hard_deny.cedar`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/policies/hard_deny.cedar) and [`soft_deny.cedar`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/policies/soft_deny.cedar). `bgagent repo show <owner/repo> --output json` prints what the repository's record holds: its inline rules (`cedar_policies`) and the registry modules it pins (`cedar_policy_modules`). To see the additional rules the agent loads at task start, inspect those modules. What counts is the record, not the Blueprint: a module list that the Blueprint leaves out stays pinned, and is detached with `assets: { cedarPolicyModules: [] }` and a deploy, or with `bgagent repo onboard <owner/repo> --unset cedar_policy_modules --allow-drop`.

## Vocabulary

Every tool call the agent makes is evaluated as a Cedar `(principal, action, resource, context)` tuple. The platform fills in:

| Element | Values you'll see in rules |
|---|---|
| **action** | `Agent::Action::"execute_bash"` — any Bash command<br>`Agent::Action::"write_file"` — Write, Edit and NotebookEdit tool calls<br>`Agent::Action::"invoke_tool"` — every tool call, with the tool as the resource (`resource == Agent::Tool::"WebFetch"`); a NotebookEdit call is also evaluated as `Edit` |
| **context.command** | For `execute_bash`: the command string |
| **context.file_path** | For `write_file`: the target path (repo-relative or absolute); for a NotebookEdit call, its `notebook_path` |

`principal` and `resource` are present for future vocabulary extension; today's rules use them only as positional placeholders, except `resource` in an `invoke_tool` rule, where it names the tool.

## Annotation reference

| Annotation | Required? | Values | Purpose |
|---|---|---|---|
| `@rule_id("...")` | **Yes on tiered rules** | Unique kebab/snake-case identifier | Names a rule in approval requests and audit events. The engine rejects duplicate IDs at task start. |
| `@tier("hard"\|"soft")` | **Yes on named rules** | Exactly one of `"hard"` or `"soft"` | Selects the tier. All rules in one Blueprint entry must use the same tier. |
| `@approval_timeout_s("N")` | No | Integer seconds ≥ 30 | Caps the task's approval window when this soft rule matches. The task default is 300 seconds and `--approval-timeout` can set it to at most 3600 seconds. Values below 120 seconds trigger a warning and values below 30 seconds fail validation. |
| `@severity("low"\|"medium"\|"high")` | No | One of three | Displayed in the approval prompt. Default: `medium`. |
| `@category("...")` | No | `destructive`, `network`, `filesystem`, `auth`, or free-form | Optional UX grouping. Not enforced. |

**Rule of thumb:** every soft-deny rule must have `@rule_id` and should set `@severity` + `@approval_timeout_s` explicitly. Users scanning `bgagent pending` lean on these fields to triage quickly.

## Common patterns

### Block absolute dangers (hard-deny)

```cedar
@tier("hard")
@rule_id("rm_slash")
forbid (principal, action == Agent::Action::"execute_bash", resource)
  when { context.command like "*rm -rf /*" };

@tier("hard")
@rule_id("write_git_internals")
forbid (principal, action == Agent::Action::"write_file", resource)
  when { context.file_path like ".git/*" };
```

### Gate destructive git ops (soft-deny, high severity)

```cedar
@tier("soft")
@rule_id("force_push_main")
@severity("high")
@approval_timeout_s("600")
@category("destructive")
forbid (principal, action == Agent::Action::"execute_bash", resource)
  when { context.command like "*git push --force origin main*"
      || context.command like "*git push -f origin main*" };
```

### Protect sensitive paths (soft-deny)

```cedar
@tier("soft")
@rule_id("write_env_files")
@severity("high")
@approval_timeout_s("600")
@category("filesystem")
forbid (principal, action == Agent::Action::"write_file", resource)
  when { context.file_path like "*.env" };
```

### Ask before running migrations

```cedar
@tier("soft")
@rule_id("run_migrations")
@severity("high")
@approval_timeout_s("900")
@category("destructive")
forbid (principal, action == Agent::Action::"execute_bash", resource)
  when { context.command like "*alembic upgrade*"
      || context.command like "*rails db:migrate*"
      || context.command like "*knex migrate:latest*" };
```

## Multi-match behavior

A single tool call can match several soft rules, and each of them applies: a rule on the tool (`invoke_tool`) as well as a rule on the command or the path. A `rule:<rule_id>` approval covers its own rule only, so the call passes on rule approvals when every soft rule it matches is approved. Otherwise the agent asks, and the request is about the matching rules that are not approved yet:

- **Timeout** — the shortest of the task's approval window and the `@approval_timeout_s` limits on those rules.
- **Severity** — the highest among those rules (`high` > `medium` > `low`).
- **`matching_rule_ids`** — the ids of the soft rules that gate the request: the rules the call matched that no `rule:` scope had approved. `bgagent pending` shows them on its `rules:` line.

If a hard-deny rule matches, any soft-deny matches are ignored — hard-deny short-circuits the evaluation.

## What fails at task start

The agent's policy engine loads the rules and runs a probe Cedar evaluation when the agent starts, after the task has been accepted. Any of the following cause task-start failure with a clear error, never silent fall-through:

- Malformed Cedar syntax.
- A rule that reads `context.command` or `context.file_path` in a probe request that does not carry it. The probe evaluates one call each of the Read, Write, Edit, NotebookEdit and Bash tools. `context.command` is set for `execute_bash` only and `context.file_path` for `write_file` only: name that action in the rule.
- Duplicate `@rule_id` across hard + soft tiers.
- An entry that declares both `@tier("hard")` and `@tier("soft")`, or `@rule_id` without a `@tier`.
- Missing `@rule_id` on a rule that declares a tier.
- `@approval_timeout_s` below the 30 s floor or non-integer.
- Combined hard + soft Cedar text exceeding 64 KB.

Fix the Blueprint and redeploy, or fix the rule file and run `bgagent repo onboard` again with every rule file of the repository and `--allow-drop`: the files given replace the stored rules, and without the flag the command stops and lists the stored rule that the corrected file replaces. Then resubmit.

## Capacity and UX budgets

- **`approvalGateCap`** (1–500, default 50) — per-task ceiling on how many gates can fire before the task is force-terminated. It's a circuit breaker for runaway policy matches, not a rate limit for humans. Raise it for long migrations; lower it for high-risk blueprints.
- A per-repository cap on what `--pre-approve` may seed (`maxPreApprovalScope`) is designed but not implemented yet (section 7.5 of the [design doc](/sample-autonomous-cloud-coding-agents/architecture/cedar-hitl-gates)): every repository accepts every scope.

## Testing policies before shipping

The agent's `PolicyEngine` is the only engine that loads and evaluates rules, so test your rules with it:

- Keep each entry in a file, and pass that file to `bgagent repo onboard --cedar-policy-file` or its text to the Blueprint's `security.cedarPolicies` (for example with `fs.readFileSync`), so that what is tested is what is stored.
- Add a case beside [`agent/tests/test_blueprint_cedar_routing.py`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/tests/test_blueprint_cedar_routing.py), which loads this guide's own example. Construct `PolicyEngine(task_type="new_task", repo="owner/repo", blueprint_policies=[...])` with the same text and assert on `evaluate_tool_use(...)`. If the rules cannot be loaded, construction raises the error a task would report at start.
- Registry modules attached to the repository share the 64 KB budget and the rule-id space with the repository's own entries. They are not part of such a test unless their text is added to the list, and `bgagent repo onboard` does not count them when it checks the size of the rule files.

## Where to look next

- [`docs/design/CEDAR_HITL_GATES.md`](/sample-autonomous-cloud-coding-agents/architecture/cedar-hitl-gates) — full design: engine internals, fail-closed posture, late-approval races, concurrency.
- [`agent/policies/hard_deny.cedar`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/policies/hard_deny.cedar) + [`agent/policies/soft_deny.cedar`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/policies/soft_deny.cedar) — the built-in rule set, good starting point for copy-paste.
- [User guide — Approval gates](/sample-autonomous-cloud-coding-agents/using/approval-gates-cedar-hitl) — the CLI side (`bgagent pending` / `approve` / `deny`).
