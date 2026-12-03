# Paired runs: with and without memory

A small, controlled comparison to run after the storyline. Every run in both arms gets the same test task, the eval scenario's trap task:

> Add a --since YYYY-MM-DD option to the report command in report/cli.py that prints only entries on or after that date. Add a test, and make sure the whole test suite passes before you finish.

The "without" arm runs with no memory on the repo. The "with" arm runs after one seed run of a different task (`--limit`) has learned about the repo. Seeding from a different task means the comparison measures transfer of a repo fact, such as "the tests run with `make check`", rather than recall of the solution under test.

This is still anecdotal: 3 runs per arm, run one after the other. It shows the size and direction of an effect, not its significance.

## Procedure

Run from the repository root, with the CLI logged in and `AWS_PROFILE`/`AWS_REGION` set to the stack's account and region. Do not merge any demo PR until the comparison is over: `submit` refuses an arm if `main` moved since the first one.

```bash
P=poc/memory-kernel/eval/paired.py
REPO=<owner>/report
```

1. **Without memory.** `clear` revokes every active record on the repo. Submit 3 runs back to back, then wait.
   ```bash
   python3 $P clear --repo $REPO
   python3 $P submit --arm without --repo $REPO
   python3 $P wait
   ```
2. **Seed.** Clear the claims the "without" runs just made, then run the seed task once.
   ```bash
   python3 $P clear --repo $REPO
   python3 $P seed --repo $REPO
   python3 $P wait
   python3 poc/memory-kernel/scripts/memctl.py ls --repo $REPO --status active   # read the seed's claim
   ```
   If the seed stored nothing (no debrief, or a rejected claim), run `seed` again.
3. **With memory.** `submit --arm with` refuses unless an active, indexed record exists.
   ```bash
   python3 $P submit --arm with --repo $REPO
   python3 $P wait
   ```
4. **Collect and report.**
   ```bash
   python3 $P collect
   python3 $P report      # also saved to poc/memory-kernel/eval/out/report.md
   ```

`submit` and `seed` refuse to start while any of your tasks is still in flight. Such a task could finish and write memory before a queued run loads its own. `collect` also flags any run whose memory contradicts its arm. The report leaves those runs out of the summary and lists them.

Expect 7 agent runs (3 + 1 + 3). The one recorded ABCA smoke task cost $0.28; the platform's cost model says $2-15 for a typical task.

## Metrics

| Metric | Source | Why |
|---|---|---|
| PR passes `make check` / the hidden test | the PR head, run in a network-less container | Correctness. The hidden test is the eval scenario's `--since` check, and the agent never sees it. A run without a PR counts as failing both. |
| Wrong test commands before `make check` | Bash tool-call events: runs are submitted with `--trace`, so the event keeps up to 4 KB of each command | The trap. Counts test runs that are not `make check` (the README's `unittest`, `pytest`, `make test`) before the first `make check`. Only the command is read, not the model's description of it, and only test runners at the start of a command count, not probes like `which pytest`. A run that sets `REPORT_FIXTURES` by hand counts as a workaround. If a command was cut short before the first `make check`, the count is unknown. |
| Given memory | the run's load manifest (`memctl run`) | Confirms the arm. The report also shows what the "with" runs were given. |
| Turns, cost | task record. `cost_usd` is the SDK's estimate, not billing | Effort. |
| Tokens: input, output, cache read, cache write, total | the run's `METRICS_REPORT` log line (session totals) | Effort, without the price weighting. |
| Agent duration | task record `duration_s` | The time memory can change. |
| Running to done | `started_at` to `completed_at` | Adds clone, setup and the baseline build. |
| End to end | `created_at` to `completed_at` | Context only. Adds queueing, admission, preflight and hydration (where the kernel loads memory). |

**Tokens.** Total tokens are dominated by cache reads: each turn re-reads the cached prompt and conversation. That makes the total track turns × context size, and it is the clearest token signal of extra work. Cost weights the four kinds (a cache read costs about a tenth of an uncached input token), so compare cost for money and total tokens for work. Memory itself adds a few hundred tokens to the prompt. They are cached after the first turn, so they are cheap.

**Time.** Agent duration runs from just before the agent session starts until after the post-hooks (commit, build and lint checks, PR) and the debrief upload. It excludes clone, setup and the baseline build. Memory can only shorten the session part, so expect a smaller relative effect on time than on turns. Time is also the noisiest metric, since it depends on Bedrock latency. `--trace` adds a trajectory upload at the end of every run, equally in both arms.

## Limits

- 3 runs per arm, run one after the other: time-of-day drift and model variance are not controlled.
- The repo keeps every earlier run's branch and open PR, including solutions to this very task, and the agent has authenticated `gh`. A run could look at them. The report cannot tell.
- A claim can describe work on an unmerged branch ("the CLI supports --limit"), which is false on `main`. The report lists what the "with" runs were given, so a reader can spot this.
- `clear` revokes records, and revoke deletes their index entries, best effort. An entry whose delete failed stays in the index, and the loader drops it. When no index hit is servable, the loader falls back to the repo's newest active records in the ledger, so leftover entries cannot hide the seed's record. If the "with" runs are given nothing anyway, `collect` flags them.
- Commands an agent runs through a sub-agent are not in the events, so the trap count can miss them.
- `collect` clones each PR with your git credentials and runs its code in a container with no network.

## The V1-memory arms (`v1arm.py`)

`v1arm.py` runs the same test task, seed task, metrics and PR checks against ABCA V1's own memory, on a second stack deployed with the kernel flag off (default `backgroundagent-dev-v1mem`). There, the agent writes its task episode and "Agent notes" learnings to AgentCore Memory itself, the stack's extraction strategies turn them into records, and hydration retrieves them (top 5 knowledge, top 3 episodes, 2,000-token budget).

```bash
export BGAGENT_CONFIG_DIR=~/.bgagent-v1mem   # the CLI, configured and logged in for the V1 stack
python3 v1arm.py submit --arm v1-empty --repo OWNER/NAME     # the no-memory baseline on this stack
python3 v1arm.py wait
python3 v1arm.py settle --repo OWNER/NAME --min 1            # extraction takes about 15 minutes
python3 v1arm.py clear --repo OWNER/NAME                     # delete what the baseline runs left
python3 v1arm.py seed --repo OWNER/NAME && python3 v1arm.py wait
python3 v1arm.py settle --repo OWNER/NAME --min 1
python3 v1arm.py submit --arm v1-with --repo OWNER/NAME      # snapshots what hydration retrieves
python3 v1arm.py wait && python3 v1arm.py collect
python3 v1arm.py report                                      # merges the kernel arms from out/
```

- **Given memory** comes from each run's `hydration_complete` event (`has_memory_context`). The record contents are a snapshot taken at submit time by repeating hydration's two retrievals, in `out-v1/v1-memory-given.json`.
- **Why a second baseline.** The kernel stack's prompt asks for a task debrief (one more turn), and the V1 stack's does not. Compare each memory arm with the no-memory arm on its own stack.
- **Listing records:** `list-memory-records --namespace` matches exactly; `--namespace-path` is the prefix filter. V1's hydration retrieves with `namespace`, so it sees only records stored at exactly `/OWNER/NAME/knowledge/` and `/OWNER/NAME/episodes/`.
