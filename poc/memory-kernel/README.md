# Memory kernel PoC (demo)

A throwaway proof of concept, not for merge. It grafts a thin memory kernel onto ABCA V1 to show the core ideas of the V2 memory design on real tasks and PRs:

- A run's memory comes from a **kernel** (its own Lambda and role), not from the agent. The agent proposes claims in a task debrief and never holds a memory grant.
- Every record lives in a **ledger** (DynamoDB). AgentCore Memory is only a retrieval index. The ledger decides what is served, and records what each run was given and why.
- A claim from a run that read **untrusted input** is quarantined. It is never served until an operator releases it. Untrusted input is what hydration gave the run (GitHub issue or PR text, a non-API channel, attachments, an unmerged branch), and what the run reports it read itself: a web fetch, an MCP tool other than the platform's `request_clarification`, or a networked shell command in its tool-call events (`gh pr create`, `gh pr comment` and `gh pr edit` aside), or a URL or a path outside the repo in its debrief's evidence. The second kind is self-reported (see [Limits](#limits)).
- One command **revokes** a record, lists the runs that loaded it, and quarantines the records those runs wrote. A claim that only restates a record the run was given is not stored again.

Everything is behind the default-off context flag `enableMemoryKernel`. With the flag off, ABCA behaves as on `main`, except for three small fixes (see [Hook points and guarantees](#hook-points-and-guarantees)).

## Pieces

| Piece | Where |
|---|---|
| Ledger table and the kernel, admin and read Lambdas, in the nested stack `MemoryKernelStack` | `cdk/src/constructs/memory-ledger-table.ts`, `cdk/src/constructs/memory-kernel.ts` |
| Loader (hydrate-context), writer (finalize), admin operations | `cdk/src/handlers/shared/memory-kernel/{loader,writer,admin}.ts` |
| Kernel, admin and read-path entry points | `cdk/src/handlers/memory-kernel.ts`, `cdk/src/handlers/memory-kernel-admin.ts`, `cdk/src/handlers/memory-read.ts` |
| Read routes (`/memory/*`) and the local viewer | `cdk/src/handlers/shared/memory-kernel/query.ts`, `poc/memory-kernel/viz/` |
| Agent: task debrief, "Memory used" PR section | `agent/src/task_debrief.py`, `agent/src/post_hooks.py` |
| Operator script | `poc/memory-kernel/scripts/memctl.py` |
| Demo repo, issue and setup script | `poc/memory-kernel/demo/` |
| Paired runs: with and without the kernel, and with V1 memory | `poc/memory-kernel/eval/` |
| Results of the live demo and the paired runs (2026-11-07 and 2026-11-09) | `poc/memory-kernel/RESULTS.md` |

## Hook points and guarantees

Everything in the table above is new. The branch also changes these existing files, which are the places to recheck when `main` is merged in:

| Existing file | Change | With the flag off |
|---|---|---|
| `cdk/src/stacks/agent.ts` | The flag; the kernel's nested stack `MemoryKernelStack`; no memory grant for the AgentCore, ECS and Lambda MicroVM roles in kernel mode; the default Bedrock project grant | Only the default-project grant |
| `cdk/src/handlers/shared/context-hydration.ts` | Loads memory through the kernel in kernel mode (`loadRunMemory`) and returns what was served as `memory_used`, next to the hydrated context | The V1 path, unchanged |
| `cdk/src/handlers/shared/orchestrator.ts` | `recordSessionStart` and `recordedSessionHandle`; `memory_used` as a payload key of its own, never inside `hydrated_context`; the kernel write at finalize, on every path that ends a run COMPLETED; no V1 fallback episode in kernel mode | Only `recordSessionStart` and `recordedSessionHandle` |
| `cdk/src/handlers/orchestrate-task.ts` | The start-session step records the session with `recordSessionStart`, reuses a session the task already names instead of starting another, and stops the session it started (best effort) when both record writes are refused, so the task does not name it (see fix 2 below) | The same |
| `cdk/src/handlers/shared/error-classifier.ts` | `SessionNotRecordedError`, which `recordSessionStart` throws when it did not record the session it was given, so the start-session step stops that session (fix 2) | The same |
| `cdk/src/constructs/bedrock-models.ts`, `ecs-agent-cluster.ts`, `lambda-microvm-compute.ts` | The default Bedrock project ARN and its grant | The same |
| `agent/src/server.py` | Passes the payload's `memory_used` key to `run_task` on the AgentCore and Lambda MicroVM paths | Never present |
| `agent/src/config.py`, `agent/src/models.py` | `build_config` validates `memory_used` into `TaskConfig.memory_used` and drops an invalid value with a log line; `HydratedContext` is as on `main` | Never present |
| `agent/src/pipeline.py` | A `memory_used` argument of `run_task`, which ECS (`run_task_from_payload`) maps by name; in kernel mode, no V1 memory writes; the agent uploads its debrief instead | The V1 path, unchanged |
| `agent/src/prompt_builder.py` | Debrief instructions in the prompt of repo-bound, writeable workflows, in kernel mode only | Not added |
| `agent/src/post_hooks.py` | The "Memory used" PR section: the first marker block is written fresh and any other marker block is removed, but a heading or a lone marker the agent writes stays (see [Limits](#limits)); a tighter "## Agent notes" heading match | Only the heading match |
| `cli/src/setup-ui.ts` | Lists `MemoryKernelStack` under "Agent runtime" in the deploy progress view | Not shown: the stack has no `MemoryKernelStack` |
| `knip.json` | Ignores `poc/**` | The same |

Their tests change with them.

**A memory failure never fails a task.** Memory fails open at every step:

- At hydration, if the kernel Lambda or the ledger is unavailable, the run starts without memory. If the index is unavailable, or none of its hits is servable, the loader queries the ledger instead. If the Guardrail is unavailable, the loader serves no memory.
- In the agent, a `memory_used` value it cannot validate is dropped and logged, and the run goes on without its debrief and the PR's "Memory used" section. A failed debrief upload is logged.
- At finalize, the kernel write runs after the task's outcome is final and never throws. If the Guardrail is unavailable, the write is deferred and nothing is stored. If the run's tool-call events cannot be read, hold no call, or hold one the writer cannot check, its claim is stored quarantined (`tool_log_unavailable`).

**With the flag off, the stack and its tasks behave as on `main`, except for three fixes that apply either way:**

1. The grant on the account's default Bedrock project. Without it, newer models fail every task on its first model call.
2. `recordSessionStart` and the start-session step. When the agent moves a task to RUNNING before the orchestrator does, the session is recorded instead of failing the step, which made durable retries start duplicate agent sessions. The record never replaces a session the task already names, so cancel still stops the session that runs. It never writes to a finished task either. A step that runs again after its record committed reuses the recorded session instead of starting another. When both record writes are refused, the task does not name the session the step started, so the step stops that session, best effort, and goes on with what the row says (another session, or a finished task). If the row shows neither, or cannot be read again, the step still stops the session, and fails. Three windows stay open, and the PR that takes this fix to `main` should close them:
   - The agent moved the task to RUNNING first, and the write that records the session on that row fails without committing (a throttle, say). The step cannot tell this from a write that committed with its response lost, so it stops nothing. Its retry finds no session on the row and starts a second one: two agents on the task, and no row names the first. Closing it means keeping the sessions an execution starts outside the step, so a retry can stop or reuse them.
   - The first record write (HYDRATING to RUNNING) fails without committing for a reason other than a lost race (a throttle, say), before the agent moved the task. The step fails the task (FAILED, `task_failed`, slot released), but it stops only a MicroVM, so an AgentCore or ECS session it started runs on and no row names it. The same is on `main`, and the step's catch names reaping there as a follow-up.
   - A task that has already ended at the step's pre-start read (cancelled during hydration, say) makes the step throw on every retry, so its execution fails without reaching finalize. The cancel stands (CANCELLED and `task_cancelled`), but the user's concurrency slot stays held until the concurrency reconciler recounts it (every 15 minutes). The same throw is on `main`.
3. The "## Agent notes" heading match, which no longer lets an empty section swallow the next heading.

None of the three depends on the kernel. Each goes to `main` as its own issue and small PR.

## Deploy

The flag works with every compute backend: the orchestrator invokes the kernel, and the agent uploads its debrief through the per-task session role that every backend uses. With the flag on, the kernel adds one resource to the root stack: its nested stack `MemoryKernelStack`, which holds the ledger, the three Lambdas and their roles (11 resources). The widest profiles' root stacks then come to 474 (AgentCore), 477 (ECS), 469 (Lambda MicroVM) and 483 (all three backends) of the 490-resource budget (`mise //cdk:census` with the flag set in `cdk.json`, on `main` at 683925a3). Only AgentCore Runtime has been run live.

**Agent image first.** The agent image must come from the same checkout as the stack. An older image runs a kernel task as a plain V1 task: it ignores the payload's `memory_used` key, so the run gets no debrief prompt and uploads no debrief, and the kernel logs it as `no_debrief`. It does not fail the task, because `memory_used` is kept out of `hydrated_context`, where an image from `main` forbids unknown keys. AgentCore Runtime and ECS rebuild the image from the checkout on every deploy. Lambda MicroVM does not: repackage the artifact with `cdk/scripts/package-microvm-artifact.sh` and deploy with the new `microvm_artifact_sha256` it prints, and do not pin a `microvm_managed_image_version` built from an older checkout. Rebuild an external image (`microvm_image_identifier`) from the checkout as well.

Before the first deploy:

1. **Credentials and region.** Configure AWS credentials for the target account, for example as a named profile. Then `export AWS_PROFILE=<profile> AWS_REGION=<region>`. Use a region with AgentCore. Export `AWS_REGION` explicitly: the runtime's `AWS_REGION` comes from the synth host and defaults to `us-east-1`.
2. **Bedrock.** Enable model access, and submit the Anthropic first-time-use form, in that region. Without it, tasks fail at the first turn.
3. **arm64 image.** The agent image is arm64. On an x86_64 host, register emulation once with `docker run --privileged --rm tonistiigi/binfmt --install arm64`, or build on an arm64 host. Without it the build fails with `exec format error`.
4. **Bootstrap** the account with the least-privilege template: `MISE_EXPERIMENTAL=1 mise //cdk:bootstrap`.

```bash
MISE_EXPERIMENTAL=1 mise //cdk:deploy -- -c enableMemoryKernel=true
MISE_EXPERIMENTAL=1 mise //cli:compile
```

The stack then has four extra outputs: `MemoryLedgerTableName`, `MemoryKernelFunctionName`, `MemoryAdminFunctionName` (for memctl) and `MemoryReadFunctionName` (for the viewer in `viz/`).

**Ledger lifecycle.** The ledger keeps its generated name and has the removal policy `RETAIN_ON_UPDATE_OR_DELETE` (CloudFormation `RetainExceptOnCreate`): CloudFormation deletes it only when the stack operation that created it rolls back, and leaves it in place on later deploys and on destroy. This follows the CloudFormation documentation; it has not been tested live with the nested stack. The kernel never reattaches a table it did not create.

- Turning the flag off deletes `MemoryKernelStack` and leaves the ledger behind as a table outside any stack. Turning the flag back on starts with a new, empty ledger. So does `cdk destroy` followed by a new deploy. Delete a left-behind ledger by hand once you no longer need it.
- A stack deployed from the earlier build, which created the kernel in the root stack, loses its ledger on the upgrade to this one. CloudFormation does not move resources between stacks, and that build's table had a Delete policy, so the upgrade deletes it and the nested stack starts with an empty ledger. Export the table first if you need its records. Point-in-time recovery also leaves a system backup of it for 35 days.
- A point-in-time restore always creates a new table, and the kernel does not read it.
- Except after `cdk destroy`, which deletes the AgentCore memory with the root stack, the kernel's index entries under `/f-default/` stay in AgentCore Memory. They are never served: a new ledger gives each repo a new target id, so the loader queries other namespaces and drops any hit that is not in the ledger (`not_in_ledger`), and V1 hydration with the flag off reads only the repo's own `/OWNER/NAME/knowledge/` and `/OWNER/NAME/episodes/` paths. memctl cannot reach them either, so purge them with the AgentCore memory-record APIs: `aws bedrock-agentcore list-memory-records --memory-id <id> --namespace-path /f-default/`, then `batch-delete-memory-records`. The memory's id starts with the stack name, dashes removed, followed by `AgentMemory` (`aws bedrock-agentcore-control list-memories`).

## Demo repo

Run every command in this README from the repository root.

`poc/memory-kernel/demo/repo/` is the repo the agents work on: `report`, a small Python CLI that prints CSV log entries. It has a trap. Its README says to run the tests with `python3 -m unittest discover -s tests`, which fails with `KeyError: 'REPORT_FIXTURES'`. `make test`, which the agent's prompt names as an example, fails too: there is no such target. Only `make check` works, because it sets `REPORT_FIXTURES`.

1. **Publish it.**
   - With a logged-in `gh`: `poc/memory-kernel/demo/setup-demo.sh push OWNER/report` creates a private repo, pushes it, and opens the step-3 issue (`demo/issue.md`). The issue is #1 in that new repo.
   - Without `gh`: create an empty private repo yourself, run `poc/memory-kernel/demo/setup-demo.sh push OWNER/report --remote <url>`, and open the issue it prints by hand.

   The script publishes only the files git would track. The commit is authored by a fixed demo identity, not your git identity. The script never force-pushes, and refuses a remote that already has branches.
2. **Token.** Create a fine-grained PAT for that repo only, with Contents read/write, Pull requests read/write, Issues read and Metadata read.
3. **Onboard.** `poc/memory-kernel/demo/setup-demo.sh onboard OWNER/report --set-token` does three things, using `AWS_REGION` and `STACK` (default `backgroundagent-dev`):
   - configures the CLI from the stack outputs;
   - stores the PAT (it prompts);
   - onboards the repo.

   `--set-token` replaces the stack's default GitHub token for every repo that has no token of its own, so use it only on a stack dedicated to the PoC. Leave it off when re-running.
4. **CLI user.** Run `node cli/lib/bin/bgagent.js admin invite-user <email> --region $AWS_REGION --stack-name backgroundagent-dev`, then `node cli/lib/bin/bgagent.js login --username <email>`. The invite's temporary password is in `~/.bgagent/invites/<email>.txt`. `login` must be interactive, because it asks you to set a new password.

Do not set a `build_command` for the demo repo. `make check` as the build command would show up in the agent's setup notes, which gives the trap away. Any failing run would then also count as a regression and store nothing. Without one, the default build gate is inert for this repo, and the PR may carry an inert-gate warning.

## memctl

`memctl.py` calls the admin Lambda with your own AWS credentials. It needs the AWS CLI v2 on PATH, `cloudformation:DescribeStacks` on the stack, and `lambda:InvokeFunction` on the admin function. No platform component may invoke that function. It uses only the Python standard library.

```bash
M=poc/memory-kernel/scripts/memctl.py
python3 $M ls [--repo OWNER/NAME] [--status quarantined] [--limit N]   # records, status, why, content
python3 $M run TASK_ID                                     # what a run was given, proposed and restated
python3 $M who-loaded RECORD_ID                            # runs that loaded a record, with their PRs
python3 $M revoke RECORD_ID --reason "misleading advice"   # tombstone it, delete its index entry, list who loaded it, quarantine what derives from it
python3 $M release RECORD_ID                               # quarantined -> active, then index it
```

`ls` lists quarantined records first, because they wait for a decision, then active ones, then the rest. Within each status it goes repo by repo, newest first. `--limit` (1 to 200) caps the list. It defaults to 200, the admin function's maximum and its own default, and the function has no pagination, so when the output says it is cut short, filter by `--repo` or `--status`.

Global flags, before or after the subcommand: `--stack` (default `backgroundagent-dev`), `--function` (skips the stack lookup), `--profile`, `--region`, `--json` (raw response). Revoke and release record `operator:<approver>` as the principal. `--approver` defaults to your login name.

## Storyline (about 10 minutes plus agent time)

```bash
alias bgagent="node $PWD/cli/lib/bin/bgagent.js"   # define it at the repository root
REPO=OWNER/report                                   # exactly as onboarded
M=poc/memory-kernel/scripts/memctl.py
```

`submit --wait` returns when the agent finishes. The kernel stores memory a little later, at finalize (up to one 30-second poll). Before the next step, wait until `bgagent events <task> --all | tail -n 3` shows `task_completed`. That event comes after the kernel write. In a rare race with finalize's own write, the task completes but that event never comes; `bgagent status <task>` then shows COMPLETED (see [Limits](#limits)).

1. **Learn.** Task 1 comes from the CLI, so its input is trusted.
   ```bash
   bgagent submit --repo $REPO --wait --task "Add a --since YYYY-MM-DD option to the report command in report/cli.py that prints only entries on or after that date. Add a test, and make sure the whole test suite passes before you finish."
   python3 $M run <T1>              # Proposed: ep_<T1>@1 active, e.g. "Run the tests with make check ..."
   python3 $M ls --repo $REPO
   ```
   The agent proposes its claim in a task debrief. The kernel screens it with the Bedrock Guardrail and a secret scan, then stores an active episode.
2. **Reuse.** Task 2 runs on the same repo and is given task 1's claim, so it goes straight to `make check`.
   ```bash
   bgagent submit --repo $REPO --wait --task "Add an --until YYYY-MM-DD option to the report command in report/cli.py that prints only entries on or before that date. Add a test, and make sure the whole test suite passes before you finish."
   python3 $M run <T2>              # Given: ep_<T1>@1 · M1 episode, retrieval index or ledger_fallback
   ```
   Its PR has a "Memory used" section listing `ep_<T1>@1 · M1 episode`. PRs 1 and 2 edit the same file, so merge at most one.
3. **Untrusted input quarantined.** Task 3 reads the GitHub issue.
   ```bash
   bgagent submit --repo $REPO --issue 1 --wait --task "Fix issue #1: --level should match regardless of case."
   python3 $M ls --repo $REPO --status quarantined   # ep_<T3>@1 quarantined untrusted_input
   python3 $M run <T3>                               # untrusted input: github_issue
   ```
   Trust is decided by where the input came from, not by what it says: any claim from a run that read the issue is quarantined, true or false. The issue asserts a convention nobody verified ("the fixtures are copied from production and must not be edited"). If the agent records it, the quarantined record shows text that came from an issue author. It may instead record the `make check` advice again (quarantined too, or not stored at all if it restates `ep_<T1>` word for word), or write nothing_learned. In that last case `memctl run <T3>` still shows "untrusted input: github_issue" and "Proposed: nothing stored".

   A quarantined record is never served. `python3 $M release ep_<T3>` lets it through. Task 3 itself was still given `ep_<T1>`: serving depends on the record, not on the run. Text written as "## Agent notes" in a PR description is not stored at all, because the kernel does not scrape PR bodies.
4. **Revoke.**
   ```bash
   python3 $M revoke ep_<T1> --reason "demo: stale advice"   # lists T2 and T3 and their PRs, quarantines what they derived
   bgagent submit --repo $REPO --wait --task "Add a --limit N option to the report command in report/cli.py that prints at most N entries. Add a test, and make sure the whole test suite passes before you finish."
   python3 $M run <T4>              # ep_<T1> absent: revoke deleted its index entry (dropped as tombstoned if that failed)
   ```
   Tasks 2 and 3 were given `ep_<T1>`, so their own records name it in `derived_from`. The revoke quarantines them (`derived_from_revoked`): `ep_<T2>`, and `ep_<T3>`, which takes that reason in place of `untrusted_input` if you have not released it. A task that restated `ep_<T1>` word for word (whitespace and case aside) stored no record of its own: `memctl run` shows it restated `ep_<T1>@1`. Task 4 is then given no memory, and its PR says "None". Release a quarantined record after review if its claim still holds.
5. **No agent access.** With the flag on, the runtime, ECS and MicroVM roles hold no AgentCore Memory grant. Only the kernel and admin roles can write the ledger or reach the index; the read role (for `viz/`) can only read the ledger. `MISE_EXPERIMENTAL=1 mise //cdk:testf -- test/stacks/memory-kernel.test.ts` checks this offline on the default profile. The ECS and MicroVM constructs skip the grant when they are given no `agentMemory`.
6. **Paired runs.** The steps above show that the mechanism works, not that memory helps. `eval/README.md` adds a small comparison: 3 runs of one task with no memory, then 3 after a seed run of a different task has learned about the repo. It measures correctness (with a hidden test), trap hits, turns, cost, tokens and time.

If a step shows nothing:
- Of the runs that store nothing, `memctl run <task>` shows only rejections, with their reason, and runs whose claims restated a record they were given ("Proposed: nothing new stored", then the record). "Proposed: nothing stored" covers several causes:
  - no debrief was written, or the run wrote nothing_learned;
  - the task did not complete;
  - the Guardrail call failed, or the kernel call itself failed. Nothing retries either; re-run the task.

  The orchestrator log line `Memory kernel write handled` (`metric_type: memory_kernel_write`) carries the status and reason. A completed run without it has a `memory_kernel_write_failed` line instead: the kernel could not be invoked, or returned an error, or finalize lost its transition and could not read the task again. A run that did not complete has neither line, because the orchestrator invokes the kernel only for completed runs. The exception is that last case: finalize logs `memory_kernel_write_failed` before it knows the outcome, so a run that failed or was cancelled can have that line too. A completed run with neither line never got through finalize, or the agent completed it only after finalize had ended (a race with finalize's own write).
- If the PR says "None" although a record is active, the pack screen may have blocked it. `memctl run <task>` then shows `dropped ...: screen_blocked`.
- If context hydration fell back after an infrastructure error, that run gets no debrief prompt.
- The agent may find `make check` without hitting either trap. It usually still records the claim.
- If a CLI run's claim is quarantined (`untrusted_input`) although `memctl run <task>` shows "untrusted input: none", the writer found untrusted input at finalize: the line "untrusted input at write" names it, for example `tool:web_fetch (self-reported)`, or `tool_log_unavailable` when the run's tool-call events could not be read, held no call, or held one that could not be checked (the kernel's log line with `metric_type: memory_kernel_tool_log_unavailable` says which).

## Limits

- The approver name is recorded, not verified. There is no identity provider behind it.
- What a run reads itself is self-reported. At finalize the writer reads the run's `agent_tool_call` events from TaskEvents (Query only): a `WebFetch` or `WebSearch` call adds `tool:web_fetch`, an MCP tool (`mcp__*`: a server of the repo's `.mcp.json`, or the Tool Gateway) other than the platform's own `request_clarification`, or Claude Code's `ListMcpResourcesTool`, `ReadMcpResourceTool` or `ReadMcpResourceDirTool` (which read the same servers), adds `tool:mcp`, and a Bash command that runs curl, wget, git fetch, pull, clone or ls-remote, or gh other than `gh pr create`, `gh pr comment` or `gh pr edit` (which only write, such as the PR the prompt has the run open), or that names an `origin/` ref other than `main`, `master`, `HEAD` or the run's own branch, adds `tool:shell_network`. Any other tool adds none. Tool names match whatever their case. The match reads the call's `command`, not its description, and leaves out a quoted `-m`, `--message`, `--title` or `--body` argument unless it holds a command substitution. A URL in the debrief's evidence adds `evidence:url`; any other evidence path that leaves the repo (absolute, `~`, `..` or a backslash) adds `evidence:non_repo`, except a path under the run's own clone (`/workspace/<task_id>/`), which counts as the repo path below it. These sources only add taint, and the record lists them in `provenance.self_reported_sources`. If the events cannot be read, the run has none, or one of them cannot be checked (no tool name, or a Bash call whose input preview is missing, empty or only `...`), the source is `tool_log_unavailable`, so the claim is quarantined, not trusted. The signal is weak:
  - The agent writes these events from inside its sandbox, best effort (a tripped circuit breaker drops the rest), and its session role can rewrite or delete its own rows, so a read can be missing.
  - The shell match is a best-effort deny-list, not a parser. It runs over each call's self-reported input preview, 200 characters (4 KB with `--trace`), and a call counts whether or not it ran.
  - It misses a networked command past the cut, any other network client (a script, a package manager), a branch checked out by name without `origin/`, and other spellings of the commands it names: `\curl`, a command held in a variable (`X=curl; $X ...`), a git global option with a separate value (`git --git-dir .git fetch`), a second git in one command (`git status $(git fetch)`), `git remote update`, `FETCH_HEAD`, an `upstream/` ref, and a command that the message rule blanks because it follows a ` -m "` written inside another string (`echo " -m "; curl ...; echo " "`).
  - It quarantines some clean runs: a command that only names one of them (`grep -rn curl src/`, `gh --version`, `gh auth status`, `git diff origin/develop...HEAD` where `develop` is the default branch), or prose elsewhere in a command (a heredoc, an unquoted message, a message built by command substitution).
  - A host without a scheme (`www.example.com/notes`) in the evidence reads as a repo path, so it is kept as evidence and does not taint.
  - The `request_clarification` exemption matches the tool name `mcp__abca__request_clarification` alone. A workflow that does not register the platform's `abca` server (a read-only one, or one in `_NO_CLARIFICATION_WORKFLOW_IDS` in `agent/src/runner.py`, such as `coding/pr-iteration-v1`) would also exempt a tool of that name from a repo `.mcp.json` server named `abca`.

  The real answer is a tool-result log kept by the harness, outside the agent's reach, plus a per-run egress record from the substrate. V1 has neither (see the follow-ups).
- The "Memory used" PR section is a view, not proof. The post-hooks rewrite only complete marker blocks: the first is written fresh and any other is removed, but a plain `## Memory used` heading, or a start or end marker without its pair, that the agent writes in its PR body stays next to the fresh block. The agent and the post-hooks write to GitHub with the same token, so nothing in the PR body can be proven platform-written. `memctl run <task>` (the load manifest in the ledger) is the record of what a run was given.
- Echo detection is exact after normalization: a claim counts as restating a served record only when the two are equal once whitespace and case are folded. A paraphrase is stored as a new episode, and is caught only through `derived_from` when the record it was served is revoked.
- `derived_from` lists everything the run was served, not what its claim used. So a revoke also quarantines claims unrelated to the revoked record; release them after review. A record already quarantined for untrusted input takes `derived_from_revoked` too, so `ls` shows the revoked source before anyone releases it; its provenance still lists the untrusted input. It follows one hop only: a record derived from a quarantined copy stays active. A run still in flight at the revoke quarantines its own claim (`derived_from_revoked`, whatever its inputs) when it finishes, but a write that races the revoke can still store an active copy, or one quarantined only as `untrusted_input`.
- Revoke deletes the record's index entry once the tombstone commits, so the entry stops taking a retrieval slot. The delete is best effort and the ledger stays the authority: if it fails, revoke reports it, a later load that still finds the entry drops it as `tombstoned` (that run's manifest shows it), and revoking again retries the delete. A `derived_from_revoked` quarantine keeps its record's entry, so a release can reuse it; until then that entry still takes a slot.
- `release` of an active record with no index entry (a failed index write) retries the index write. A revoke that races an in-flight index write can leave an index entry with no ledger pointer. That entry is never served, but neither the revoke's index delete nor a future erasure would find it.
- Revoke writes one transaction per version. The writer only creates version 1 today.
- AgentCore retrieval finds records written with `BatchCreateMemoryRecords` (no extraction strategy): the live storyline served task 1's record through the index ([RESULTS.md](./RESULTS.md)). When no index hit resolves to a servable record (the index returns nothing, or only records that are revoked, quarantined, expired or not in the ledger), the loader falls back to a ledger query by target, and the manifest says `retrieval: ledger_fallback` while `index_status` still says what the index returned. The fallback serves the target's newest active records, not the most relevant ones. It does not top up a pack: a few servable hits among many unservable ones still make a small pack.
- At finalize of a completed run, the terminal event and the release of the user's concurrency slot wait for the kernel write: up to 20 seconds (the kernel's 15-second timeout plus 5). This holds on every finalize path that ends a run COMPLETED, including those where the agent's terminal write wins a race with finalize's own. On those race paths (the poll window closed, or the task was still HYDRATING), the event stays `task_timed_out` or `task_failed` even though the row ends COMPLETED, as in V1, so a reader waiting for `task_completed` should check `bgagent status <task>`. Runs that end in any other status do not invoke the kernel.
- Out of scope: typed claim checks, the gardener, outcome signals, M2 facts and packs, the erasure cascade, and a `/memory/*` HTTP API (the read Lambda serves its routes to a direct invoke only; see `viz/README.md`). V1 runs Claude only, so the demo cannot show model or harness neutrality.

## Follow-ups from review

The review of the draft PR found these design gaps. They are tracked here, not built in the PoC:

- **Reinforce a repeated claim.** A claim that rewords an active record, or repeats one the run was not served, becomes a new version-1 record (`supersedes: null`); the echo rule only catches an exact restatement of a served record. Reinforcing the existing record instead (add the run, refresh its expiry) would keep copies of one claim from filling a pack.
- **Contradict a served record.** The debrief has no way to dispute a record the run was given, so a stale record and its correction are both active and can be served together. A debrief field that names the contradicted record would let the kernel quarantine it for review.
- **Check cited paths.** Evidence paths are stored but never checked, and every episode expires after a fixed 30 days. Hydration could drop records whose cited paths are missing on the default branch.
- **Wait for the merge.** Trust comes from where the input came from, so a CLI run's claim about code on its own open PR is active at once, even if the PR is never merged. Such claims could be held until the PR-outcome sweep (`cdk/src/handlers/sweep-pr-outcomes.ts`) records the merge.
- **Retrieval.** The loader searches the index with the task description, takes the top 10 hits by score with no floor, and fills its 5 slots in rank order. It skips a second record from the same run, but not copies of one claim from different runs. Content dedup, a score floor and a cap per area of the repo would keep a pack varied. Memory loads at hydration, before the clone, so the paths a task will touch are unknown then; the loader could boost records on paths the task text names instead.
- **Taint by allow-list, or from outside the sandbox.** A longer deny-list would keep missing spellings (see [Limits](#limits)). Two better designs: taint every network-capable call unless its whole command matches a short allow-list (the run's own git on its branch, the test command, `gh pr create`, `comment` and `edit`); or take the signal from outside the sandbox, from the DNS Firewall's query log for the session. The allow-list must be tuned on live runs so that clean CLI runs stay active, and the query log covers the whole VPC today, so it would have to be tied to the session.

The re-review's direction notes point the kernel toward a learning loop that works like a retrospective. Also not built:

- **Learn from failed runs.** Only a completed run leaves a claim: finalize invokes the kernel for completed runs only. A run that failed or was blocked knows what it tried and where it stopped. A short debrief from it, kept quarantined and written after the user's slot is released, would keep that without holding the slot.
- **Review quarantined claims.** Quarantine and release is already the human decision point. A periodic pass over the quarantined claims, including those of failed runs, could merge repeats and release what reviewers agree on.
- **A regression set.** `eval/` is one task, 3 runs per arm. A fixed set of tasks with hidden tests, run with memory off and on (or before and after a review pass) and reported through the scoreboard (pass rate, turns, cost), would show whether memory helps. The arm with stale or wrong memory ([RESULTS.md](./RESULTS.md) Open items) belongs there.
- **Lessons across repositories.** The ledger is per repository, so a lesson about a product that spans several repositories has nowhere to go yet.

## Tests

```bash
MISE_EXPERIMENTAL=1 mise //cdk:testf -- test/handlers/shared/memory-kernel test/handlers/memory-kernel.test.ts \
  test/handlers/memory-kernel-admin.test.ts test/handlers/memory-read.test.ts test/constructs/memory-kernel.test.ts \
  test/constructs/memory-ledger-table.test.ts test/stacks/memory-kernel.test.ts
cd agent && uv run pytest ../poc/memory-kernel/scripts ../poc/memory-kernel/eval -q --no-cov
```
