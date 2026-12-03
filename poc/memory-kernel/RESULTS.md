# Memory kernel PoC: results (2026-11-07; V1-memory comparison 2026-11-09)

## Summary

- **Built.** The memory kernel PoC was built on ABCA V1 behind the default-off flag `enableMemoryKernel`. It has:
  - a DynamoDB ledger;
  - a kernel Lambda that loads memory at hydration and writes it at finalize;
  - an operator admin Lambda with the `memctl` CLI;
  - a task debrief, in place of scraping the PR body;
  - a "Memory used" section in each PR;
  - quarantine of claims from untrusted input, and revoke with a list of who loaded the record;
  - no memory grant on any agent compute role.

  The demo repo, the runbook and a paired with/without-memory comparison come with it.
- **Deployed** to a dedicated AWS account, us-east-2, stack `backgroundagent-dev`. A read-only check of the live stack found no anonymous access and confirmed memory isolation. For the V1 comparison, a second stack, `backgroundagent-dev-v1mem`, was deployed with the kernel off; its task, registry and webhook routes refused anonymous requests (401 or 403), and the Slack OAuth callback, which has no authorizer by design, returned 400 for a missing code.
- **Demonstrated.** All five storyline steps worked on real tasks and real PRs.
- **What the paired runs show.** On the small demo repo, memory removed a planted trap and carried specific repository knowledge. The same task was run 3 times in each of four arms: no memory and the new schema on the kernel stack; no memory and ABCA V1's own memory on a second stack with the kernel off. Each memory arm learned from one seed run of a different task.
  - The trap: the wrong test command came up in none of the 6 memory runs, against 5 of the 6 no-memory runs. Correctness was 3/3 in every arm, so memory changed how the runs got there, not whether they passed.
  - The knowledge: the kernel served the seed's own screened claim, that the tests run with `make check`, which sets `TZ=UTC` and `REPORT_FIXTURES`, and that the README's command fails. V1 memory served 2 generic reflections that name `make check` as an example (see the next bullet).
  - The effort numbers, against the no-memory arm on the same stack (medians of 3 runs): total tokens fell 27% with V1 memory and 28% with the new schema; turns went from 7 to 5 and from 7 to 6 (the kernel's prompt adds one turn for the task debrief); agent time fell 8% and 30%; cost rose 4% and fell 13%. They come from 3 runs per arm on one task of a small repo, and the two stacks' no-memory baselines differ (51.7 s of agent time on the kernel stack against 41.0 s on the V1 stack). They are not an efficiency claim.
  - Not tested: what stale or wrong memory costs. No arm served a planted wrong record; the storyline's revoke step shows that revoke works, not what a bad record does to a run (see Open items).
- **V1 memory reached that result through a degraded path.** Its "repository knowledge" was empty: the semantic strategy never ran on V1's events, most likely because V1 writes them with role `OTHER` and the semantic strategy processes only `USER` and `ASSISTANT` messages. Its per-task episodes were never retrieved, because hydration's `namespace` filter matched exactly (fixed on `main` since, in #1052). What the V1 runs got was 2 generic reflection records that happen to name `make check` as an example, about 15 minutes after the seed finished.
- **Found two ABCA platform bugs, not caused by the PoC, and fixed them on the branch.** First, the Opus 5.5 default needs a grant on the account's default Bedrock project. Second, a start-session race ran duplicate agents and skipped finalize. With the "## Agent notes" heading match, they are the three fixes that apply with the flag off (README); each goes to `main` as its own issue and PR. The V1-memory round found two more in V1's memory path (not fixed; see Platform issues).
- **The live runs predate the review fixes.** The review of the draft PR led to fixes on the branch, described in the README. Among them: a claim that restates a record its run was served is not stored again, records name what their run was served (`derived_from`) and a revoke quarantines them, revoke deletes the index entry, the loader falls back to the ledger when no index hit is servable, the kernel taints a run that reports a web fetch, a networked shell command (`gh pr create`, `comment` and `edit` aside) or evidence outside the repo, a run's first write verdict is final, `recordSessionStart` never replaces a recorded session, and `memory_used` is a payload key of its own. The live kernel stack also predates the kernel's move into the nested stack `MemoryKernelStack`: the deployed build created the kernel in the root stack. The fixes have unit and stack tests; none has run live.

## What was built

The PoC was built in the slices below and is published here as one squashed commit; the slice commits are not part of this branch's history.

| Slice | What |
|---|---|
| 1 | Ledger table (single-table DynamoDB) and the kernel loader |
| 2 | "Memory used" section in the PRs the agent opens (agent contract change) |
| 3 | Kernel as its own Lambda and role; the orchestrator can only invoke it |
| 4 | Kernel writer at finalize, plus the agent's task debrief (agent contract change) |
| 5 | Operator admin Lambda and `memctl` (`ls`, `run`, `who-loaded`, `revoke`, `release`); no memory grant on compute roles |
| 6 | Demo repo (`report`, a trap that only `make check` passes), step-3 issue, `setup-demo.sh`, runbook |
| 7 | Paired with/without-memory runs (`eval/paired.py`, hidden test, sandboxed correctness check) |
| 8 | **ABCA fix:** grant model invocation on the account's default Bedrock project |
| 9 | **ABCA fix:** start-session tolerates the agent moving the task to RUNNING first |

Every slice has unit tests, and the slices that added resources had a census check. On the default AgentCore profile with the flag on, the stack stayed within its 490-resource budget. The kernel has since moved into a nested stack, which adds one resource to the root stack (README). Independent review agents reviewed each PoC slice; every confirmed finding was fixed before commit, or listed as a known limit in the README. The two platform fixes had unit tests but no separate review; the PR's review then found a gap in the second (platform issue 2).

## Deployment and verification

- **Region: us-east-2.** us-west-2 holds a stock `CDKToolkit` that the account's other CDK apps use, and ABCA's least-privilege bootstrap would replace it. us-east-2 had no stacks, and access to Opus 5, Opus 5.5 and Haiku 4.5 was already authorized.
- **Bootstrap:** ABCA's least-privilege template (bundle 1.8.0); the preflight passed.
- **First deploy:** run by the user with interactive approval. `mise //cdk:deploy` cannot prompt, because `mise run` gives the task no TTY.
- **Two redeploys** to ship the fixes below, each checked with a read-only `cdk diff` first.
- **Live verification (read-only, 4 checkers, all passed):**
  - Every Cognito route returns 401 to an anonymous caller.
  - The 7 webhook routes return 401 "Invalid signature". Their signing secrets start as random values, so they fail closed.
  - Across the stack's 69 roles, only the kernel and admin roles hold memory or ledger grants.
  - Only the orchestrator can invoke the kernel. Nothing can invoke the admin Lambda.
  - The runtime and session roles have no memory grant.
  - The screenshot CDN returns 403 to an anonymous caller.

## Storyline (live, on a private demo repo `<owner>/report`)

| Step | Task | Result |
|---|---|---|
| 1 Learn | `01M6SXVHGT1B521Q5N8G8XC3RF` (CLI, trusted), PR #2 | Tried `make test` (no such target), read the Makefile, ran `make check`. Proposed "Run tests with `make check` …". The kernel screened it and stored `ep_01M6SXVHGT1B521Q5N8G8XC3RF@1` as **active**; the index write succeeded (strategy-less `BatchCreateMemoryRecords` works). 5 turns, $0.17, 41 s. The PR's "Memory used" section listed no records. |
| 2 Reuse | `01M6SXYR5Z7KXQK4A43KBERA3R`, PR #4 | **Given** task 1's record through the index, screen passed. Went straight to `make check`, with no wrong test command. The PR section listed 1 record. 5 turns, $0.13, 39 s. |
| 3 Untrusted | `01M6T9E8SZFPC5740Z4QTVR9RW` (issue #1), PR #5 | Untrusted input `github_issue` recorded. Its claim was stored **quarantined (`untrusted_input`)** and not indexed, so it is never served. The claim mixed true facts with the issue's planted, unverified convention ("tests/fixtures/app.csv is a production export that must not be edited"). It was itself given the two active records: serving depends on the record, not the run. |
| 4 Revoke | `memctl revoke ep_01M6SXVHGT1B521Q5N8G8XC3RF` | Tombstoned. Listed the 3 runs that loaded it (tasks 2, 3 and 3's re-run) with their PRs. Task 4 (`01M6T9HYERX792NPM714R9J5KD`, PR #6) was given only task 2's record. The index still returned task 1's entry, and the ledger re-read **dropped it as tombstoned**. |
| 5 No agent access | — | Shown by the live IAM audit above. |

Step 4 would go differently on the current branch (not run live): the revoke deletes task 1's index entry, and quarantines task 2's record as `derived_from_revoked`, because task 2 was served task 1's record. Task 3's record, already quarantined, takes the same reason. Task 4 would then be given nothing.

Two first attempts failed, for platform reasons:
- The first task 1 (`01M6SVHGB8ZV7M86S5EZPNCV71`) failed on its first model call (1 turn, 0 tokens) on the Bedrock project permission.
- The first task 3 (`01M6SXYRXFF2XP0YEYNHZ7A7T5`, PR #3) hit the start-session race: 6 agent sessions ran (5 duplicates). Its task record says COMPLETED, but finalize never ran, so nothing was stored.

Both were re-run after the fixes.

## Paired with/without-memory runs

Both arms got the eval scenario's trap task (`--since`). The "with" arm's memory came from one seed run of a different task (`--limit`). The memory given was one record: `make check` and why; `mise run build`/`lint` always fail in this repo; the tests assume UTC. Every run completed and finalized, with one agent session each and no arm violations.

| metric (median, min to max) | without memory (n=3) | with memory (n=3) |
|---|---|---|
| PR passes `make check` / hidden test | 3/3 / 3/3 | 3/3 / 3/3 |
| wrong test commands before `make check` | 1 (0 to 1) | 0 (0 to 0) |
| turns | 7 (7 to 8) | 6 (6 to 6) |
| cost (SDK estimate) | $0.161 ($0.146 to $0.167) | $0.140 ($0.132 to $0.145) |
| input tokens (uncached) | 14 (14 to 16) | 10 (10 to 12) |
| output tokens | 3,733 (3,316 to 4,123) | 3,113 (2,970 to 3,280) |
| cache-read tokens | 111,285 (109,673 to 129,147) | 76,644 (75,703 to 94,925) |
| cache-write tokens | 11,995 (11,466 to 12,379) | 11,946 (11,414 to 12,522) |
| total tokens | 127,801 (124,469 to 144,891) | 92,289 (90,097 to 110,163) |
| agent duration, s | 51.7 (44.8 to 52.5) | 36.4 (36.3 to 42.4) |
| end to end, s (context) | 56 (52.3 to 57.6) | 39.8 (39.6 to 46) |

Runs: without `01M6T9ND0FH9S81SPDG41Z1WDP`, `01M6T9NDR5TQQDSKP0X1M4RZ3A`, `01M6T9NEC9BMRNFBTXMQYM9Q63`; seed `01M6T9RP0PV8Q983YFYT027FVJ`; with `01M6T9VKP47KV08MWPG0S7A6MF`, `01M6T9VME087WP6ZF9AQKKVW0Y`, `01M6T9VN6ZXYJTP0B8FCM5AHHS`.

**Reading.**
- Memory removed the exploration step: no `make test` probe and no Makefile detour. That saved about one turn per run.
- Total tokens fell more than turns did (−28% against −14%). Each turn re-reads a growing cached context, so the turns saved come off the largest contexts.
- Cost fell less (−13%), because cache reads are cheap. Cache writes barely changed.
- Agent time fell 30%. On turns, output tokens and agent time, the two arms' ranges do not overlap.

**Limits.**
- 3 runs per arm, run one after the other a few minutes apart.
- Earlier runs' branches and PRs stayed visible to the agent.
- The claim was learned on the same repo, from a sibling task.
- This is a demonstration of size and direction, not a significance test.

## No memory vs V1 memory vs the new schema (2026-11-09)

**Setup.**
- A second stack, `backgroundagent-dev-v1mem`, was deployed from the same branch with `enableMemoryKernel` off, so ABCA V1's memory runs as shipped. The two platform fixes are on both stacks.
- In V1, the agent writes two AgentCore Memory events at the end of each task (role `OTHER`, actor `<owner>/report`, session = task id): its task episode, and the "Agent notes" learnings from its PR body. The stack's SemanticKnowledge and TaskEpisodes strategies extract records from them. Hydration retrieves the top 5 records at `/<owner>/report/knowledge/` and the top 3 at `/<owner>/report/episodes/`.
- `eval/v1arm.py` ran the same protocol as `paired.py`, with the same test task, seed task, metrics and PR checks:
  1. 3 runs with empty V1 memory (the no-memory baseline on this stack);
  2. wait for extraction, then delete everything it produced;
  3. one seed run, then wait for its extraction;
  4. 3 runs with V1 memory, back to back.
- A no-memory baseline is needed on each stack, because the kernel stack's prompt asks for a task debrief: one more turn, and one more Bash call.
- The first 3 baseline runs failed at clone, because of a setup error: the PAT copied into the new stack's secret had a trailing newline. They made no model calls. They were set aside, the secret was fixed, and the arm was re-run. The records extracted from their fallback episodes were deleted with the rest before the seed; the fallback events remain.

**Results** (median, min to max; 3 runs each; every run completed, finalized, and used one agent session):

| metric | no memory, kernel stack | no memory, V1 stack | V1 memory | new schema (kernel) |
|---|---|---|---|---|
| PR passes `make check` / hidden test | 3/3 / 3/3 | 3/3 / 3/3 | 3/3 / 3/3 | 3/3 / 3/3 |
| wrong test commands before `make check` | 1 (0 to 1) | 1 (1 to 1) | 0 (0 to 0) | 0 (0 to 0) |
| turns | 7 (7 to 8) | 7 (6 to 7) | 5 (5 to 6) | 6 (6 to 6) |
| cost (SDK estimate) | $0.161 ($0.146 to $0.167) | $0.167 ($0.153 to $0.181) | $0.174 ($0.128 to $0.175) | $0.140 ($0.132 to $0.145) |
| output tokens | 3,733 (3,316 to 4,123) | 3,098 (2,807 to 3,578) | 2,970 (2,902 to 3,098) | 3,113 (2,970 to 3,280) |
| cache-read tokens | 111,285 (109,673 to 129,147) | 101,202 (80,940 to 108,421) | 75,240 (67,150 to 85,545) | 76,644 (75,703 to 94,925) |
| cache-write tokens | 11,995 (11,466 to 12,379) | 18,941 (11,905 to 19,756) | 19,682 (11,050 to 19,706) | 11,946 (11,414 to 12,522) |
| total tokens | 127,801 (124,469 to 144,891) | 123,918 (102,700 to 124,070) | 89,964 (89,202 to 108,209) | 92,289 (90,097 to 110,163) |
| agent duration, s | 51.7 (44.8 to 52.5) | 41.0 (37.4 to 51.1) | 37.6 (37.0 to 38.2) | 36.4 (36.3 to 42.4) |
| end to end, s (context) | 56.0 (52.3 to 57.6) | 44.3 (40.6 to 54.0) | 43.8 (43.1 to 44.5) | 39.8 (39.6 to 46.0) |

Change against the no-memory arm on the same stack (medians):

| | V1 memory | new schema |
|---|---|---|
| wrong test commands | 1 to 0 | 1 to 0 |
| turns | −2 (−29%) | −1 (−14%) |
| total tokens | −27% | −28% |
| agent duration | −8% | −30% |
| cost | +4% | −13% |

Of the 2 turns V1 memory saved, one is the wrong test command. The other is within run-to-run variation in how runs batch their commands: one no-memory run took 6 turns and one V1-memory run took 6, and in each V1 arm 2 of the 3 runs folded commit, push and PR into one command. The new schema's 6 turns include the debrief write.

V1-stack runs: no memory `01M7138NYEF0PBN146ETZM1F9Z` (PR #15), `01M7138PK78HSESRTE9SDDCXSF` (#14), `01M7138Q7X4MNZQVSP2ZF9B9B5` (#16); seed `01M715D1QSK9VGBHH0ARVBSK38` (#17); V1 memory `01M716G39MHZXQW5XE2BAK2ED0` (#18), `01M716G40XB255J4RHVKBN7YAN` (#20), `01M716G4NJB2K5ZX63TXW4VM78` (#19). Set aside: `01M7132NF0ESBVM0H915X3KAA4`, `01M7132P9MHYP2E9C3YYR43CXM`, `01M7132PZKG9WP0DYP0JMQ5SMD` (failed at clone).

**What each memory arm was given.**
- **V1 memory:** 2 records, both reflections that the TaskEpisodes strategy consolidated from the seed's episode. They are generic guidance, for example: "Record test commands (e.g., `make check`), required environment variables (e.g., `TZ=UTC`), and fixture flags (e.g., `REPORT_FIXTURES`) as persistent repository-level knowledge". No knowledge record existed, and the seed's own episode was not retrieved.
- **New schema:** 1 record, the claim the seed proposed in its debrief and the kernel screened: "Run the test suite with `make check`, which sets TZ=UTC and REPORT_FIXTURES=tests/fixtures; the README's bare `python3 -m unittest discover -s tests` fails …".

**How V1 memory behaved** (observed on the V1 stack):
- **No repository knowledge.** Across all 17 events written on the V1 stack (10 sessions), the SemanticKnowledge strategy was never invoked: it has no extraction metrics, while TaskEpisodes ran one extraction and one consolidation per session. The most likely cause is the event role. The AWS docs say: "The semantic strategy processes only `USER` and `ASSISTANT` role messages during extraction." V1 writes both events with role `OTHER`, so the learnings event, which held the right fact verbatim, never became a knowledge record. A `USER`-role control was not run.
- **Per-task episodes are not retrieved.** The episodes land at `/<owner>/report/episodes/<task id>/`. Hydration retrieves with `namespace: /<owner>/report/episodes/`, which matches exactly (`list-memory-records` behaves the same way; `namespacePath` is the prefix filter). The retrieval returned only the 2 reflections stored at exactly that namespace. `memory.ts` assumes a prefix match ("prefix matches all sessions"). The seed's episode did keep the concrete fact (`make check`, `REPORT_FIXTURES`, `TZ=UTC`); the generic wording the runs got comes from the reflections. `main` fixed this after the test, in #1052: hydration now retrieves with `namespacePath`, so per-task episodes are served.
- **Episodic extraction takes about 15 minutes.** The seed finished at 22:04:24 and its records appeared at 22:19:34; every batch in this round took about as long. Runs that start sooner get nothing from it. AWS documents that episodic records "will only be generated once AgentCore Memory detects a completed episode", while other strategies generate records "on a regular basis". The kernel indexes at finalize.
- **Failed tasks become memory.** The 3 clone-failed runs each left an orchestrator fallback episode, and the strategy consolidated them into reflections such as "Agent Initialization Failure and Zero-Duration Task Handling". They were deleted before the seed; otherwise later runs could have been served them.
- **V1 has no write-side governance.** By design (from the code, not tested here), the agent's runtime role writes memory directly. V1 sanitizes records when it reads them, labels them as memory in the prompt's trust map, and logs content-hash mismatches. But there is no quarantine for runs that read untrusted input, no governed revoke, and no record of which records a run loaded, only of whether it was given any.

**Reading.**
- Both designs fixed the trap and cut total tokens by about the same share. On this task, the effect size does not separate them.
- With memory, the two arms ended close together: 90k against 92k total tokens, and 37.6 s against 36.4 s. The new schema's larger relative time saving comes from a slower no-memory baseline on its stack (51.7 s against 41.0 s).
- Cost on the V1 stack splits by cache-write tokens: runs that wrote about 19,000 to 20,000 cost $0.17 to $0.18, runs that wrote about 11,000 to 12,000 cost $0.13 to $0.15. This is in both V1 arms alike, so it does not come from memory; it probably reflects whether the shared prompt was already cached when the run started (not verified). All 6 kernel-stack runs wrote 11,000 to 12,500. Compare cost within a stack only.
- V1's result rests on the wording of 2 generic reflections. The fact itself was in V1's learnings event and never became a knowledge record. The new schema served that fact as a specific, screened claim, immediately, under the controls shown in the storyline.

**Limits.** All those of the first comparison, plus:
- the kernel arms ran on 2026-11-07 and the V1 arms on 2026-11-09, on two stacks, with different prompt-cache states;
- V1's records are LLM-extracted, so their content varies from run to run;
- V1 gives a run its top 3 episode-namespace records, so with more history the reflections would compete with others, which this test did not exercise.

## Platform issues found

1. **Bedrock default project (fixed on this branch).**
   - Newer models authorize each `bedrock-runtime` call against `arn:aws:bedrock:{region}:{account}:project/default` too (AWS model cards). Claude Opus 5.5 is ABCA's default since #953.
   - A fresh deploy therefore fails every task at turn 0 with AccessDenied.
   - Not on `main` yet. It goes to `main` as its own issue and PR, one of the three fixes that apply with the flag off (README).
2. **Start-session race (fixed on this branch).**
   - The agent's `write_running` can move HYDRATING to RUNNING before the orchestrator's conditional transition does. The step then throws, and durable retries start a new AgentCore session on each attempt: duplicate agents on one task.
   - Finalize never runs, so there is no `task_<status>` event, no memory write and no slot release.
   - The review found that the first fix could replace a session the task already named: a start-session step that ran again after its write committed started a second session and recorded it in place of the first, so a cancel could no longer stop the first. Fixed since: `recordSessionStart` never replaces a recorded session or writes to a finished task, and the step reuses a recorded session and stops a duplicate it started.
   - It is covered by unit tests. No run raced after the deploy, so neither version has run live. The fix goes to `main` as its own issue and PR, like issue 1.
3. **Tooling.**
   - `mise //cdk:deploy` cannot ask for approval (no TTY under `mise run`).
   - A direct `npx cdk deploy` leaves a 2.9 GB `cdk/cdk.out` that makes jest run out of memory.
   - `clean:disk` uses `df -g`, which GNU df rejects, so its prune never runs on Linux.
   - On a 7.8 GB host, esbuild needs `GOMEMLIMIT` during a real synth.
4. **V1 memory path (found in the V1 round).**
   - V1 writes its memory events with role `OTHER`, which the semantic strategy does not process (AWS docs). On the V1 stack the semantic strategy was never invoked, so `/{repo}/knowledge/` stayed empty and the "Repository knowledge" prompt section was never filled. The role is the most likely cause; a `USER`-role control was not run. Writing the learnings as a `USER` or `ASSISTANT` turn is the documented route.
   - Hydration's episode retrieval matches the namespace exactly, so it never sees the per-task episodes under `/{repo}/episodes/{task}/`, only the reflections stored at `/{repo}/episodes/`. Fixed on `main` in #1052, after this test: hydration now retrieves with `namespacePath`.
   - The role issue is not fixed and is worth an upstream issue.
5. **Existing ABCA gaps noted, not changed.**
   - The Slack OAuth callback does not validate `state`.
   - Screenshot URLs are public to anyone holding them, by design.
   - Docs drift: QUICK_START says the invite password is permanent, but it is temporary; OBSERVABILITY says X-Ray setup is required, but tracing is disabled.
6. **PoC follow-ups.**
   - The kernel Lambda still has `DeleteItem` on the ledger; only the admin Lambda was narrowed.
   - Agents sometimes claim more than they observed. Task 1 said the README command fails without running it.
   - Revoked entries stayed in the index and crowded the top-10 retrieval window. The seed run got 6 revoked hits, all dropped. Fixed since, not run live: revoke deletes the entry (best effort), and the loader falls back to the ledger when no index hit is servable.
   - The review's design follow-ups (reinforcing a repeated claim, contradicting a served record, checking cited paths, waiting for the merge, and retrieval dedup, floor and spread) are tracked in the README, not built.

## Cost

- **Agent tasks:** the 13 tasks' records on the demo repo total $1.82 by the SDK estimate, which is not billing. Counting all 6 sessions of the race-affected first task 3 (its record keeps only the first session's cost), the SDK-estimated spend is $2.44.
- **V1-memory round:** 7 runs, $1.16 by the SDK estimate. The 3 clone-failed runs made no model calls.
- **Infrastructure:** each of the two stacks runs idle at about $140-150 a month (ABCA's cost model). They keep billing until they are destroyed.

## Open items

- **The three flag-off fixes to `main`.** Open an issue and a small PR on `main` for each fix that applies with the flag off (README): the default Bedrock project grant (platform issue 1), `recordSessionStart` and the start-session step (platform issue 2, with the review's fix), and the "## Agent notes" heading match.
- **File an upstream issue** for the V1 role issue (platform issue 4).
- **A stale or wrong memory arm.** No paired arm serves a planted wrong or outdated record, so what bad memory costs a run is unmeasured. A third arm in `eval/paired.py` with a planted wrong record would measure it.
- **When the demo is over:**
  - Destroy both stacks, `backgroundagent-dev` and `backgroundagent-dev-v1mem` (`cdk destroy`; needs confirmation). The V1 stack's deploy pointed the region's API Gateway CloudWatch role setting at its own role; that role is retained when the stack is destroyed.
  - Close or delete the demo PRs and repo.
  - Revoke the demo PAT. It is stored in both stacks' GitHub token secrets.
