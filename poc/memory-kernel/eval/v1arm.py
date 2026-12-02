#!/usr/bin/env python3
"""v1arm: the paired runs against ABCA V1's own memory, on a stack with the kernel off.

  v1arm.py records --repo OWNER/NAME     list the repo's V1 memory records
  v1arm.py clear   --repo OWNER/NAME     delete them (this stack's test memory only)
  v1arm.py submit  --arm v1-empty --repo OWNER/NAME [--n 3]
  v1arm.py settle  --repo OWNER/NAME     wait until extraction stops adding records
  v1arm.py seed    --repo OWNER/NAME     one run of the seed task, on empty memory
  v1arm.py submit  --arm v1-with --repo OWNER/NAME [--n 3]
  v1arm.py wait | collect | report [--kernel-out DIR]

Same test task, seed task, measurements and PR checks as paired.py; only the memory
differs. With the kernel off, V1 memory works as shipped: each agent writes a task
episode and its "Agent notes" learnings as AgentCore Memory events (actor
OWNER/NAME), the stack's extraction strategies turn them into records under
/OWNER/NAME/knowledge/ and /OWNER/NAME/episodes/, and hydration retrieves the top 5
knowledge and top 3 episode records into the prompt (2,000-token budget).

Per run, "given memory" is the run's hydration_complete event (has_memory_context).
What the records said is snapshotted at submit time by repeating hydration's two
retrievals. ``v1-empty`` is the no-memory baseline on this stack (its prompt has no
debrief section, unlike the kernel stack's). ``report`` merges these arms with the
kernel stack's (--kernel-out) into one table. Run with the CLI configured for this
stack (BGAGENT_CONFIG_DIR) and AWS_PROFILE/AWS_REGION set.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

import paired
from paired import PairedError, read_jsonl, write_jsonl

HERE = Path(__file__).resolve().parent
DEFAULT_OUT = HERE / "out-v1"
DEFAULT_STACK = "backgroundagent-dev-v1mem"
ARMS = ("v1-empty", "v1-with")
REPORT_ARMS = ("without", "v1-empty", "v1-with", "with")
LABELS = {
    "without": "no memory, kernel stack",
    "v1-empty": "no memory, V1 stack",
    "v1-with": "V1 memory",
    "with": "new schema (kernel)",
}
# loadMemoryContext in cdk/src/handlers/shared/memory.ts
KNOWLEDGE_TOP_K = 5
EPISODES_TOP_K = 3
EPISODES_QUERY = "recent task episodes"
SETTLE_POLL_S = 60
SETTLE_STABLE_POLLS = 3
NOT_FOUND = 404


def aws_json(*args: str) -> dict:
    return json.loads(paired.run(["aws", *args, "--output", "json"], timeout=120))


def memory_id(stack: str) -> str:
    """The stack's AgentCore Memory: its id starts with the stack name, dashes dropped."""
    prefix = stack.replace("-", "") + "AgentMemory"
    memories = aws_json("bedrock-agentcore-control", "list-memories").get("memories", [])
    ids = [m["id"] for m in memories if m.get("id", "").startswith(prefix)]
    if len(ids) != 1:
        raise PairedError(f"expected one memory with id prefix {prefix}, found {ids or 'none'}")
    return ids[0]


def list_records(mem: str, repo: str) -> list[dict]:
    """Every long-term record under /OWNER/NAME/ (knowledge, episodes and reflections).
    ``--namespace-path`` is the prefix filter; ``--namespace`` matches exactly."""
    out = aws_json(
        "bedrock-agentcore", "list-memory-records", "--memory-id", mem,
        "--namespace-path", f"/{repo}/", "--max-results", "100",
    )  # fmt: skip
    return out.get("memoryRecordSummaries", [])


def record_view(rec: dict) -> dict:
    return {
        "id": rec.get("memoryRecordId"),
        "namespaces": rec.get("namespaces", []),
        "created_at": rec.get("createdAt"),
        "score": rec.get("score"),
        "text": (rec.get("content") or {}).get("text", ""),
    }


def retrieve_as_hydration(mem: str, repo: str, task: str) -> dict:
    """Hydration's two retrievals, repeated: what a run submitted now would be given
    (before hydration's 2,000-token budget, which keeps records in this order)."""

    def retrieve(namespace: str, query: str, top_k: int) -> list[dict]:
        out = aws_json(
            "bedrock-agentcore", "retrieve-memory-records", "--memory-id", mem,
            "--namespace", namespace, "--search-criteria",
            json.dumps({"searchQuery": query, "topK": top_k}),
        )  # fmt: skip
        return [record_view(r) for r in out.get("memoryRecordSummaries", [])]

    return {
        "repo_knowledge": retrieve(f"/{repo}/knowledge/", task, KNOWLEDGE_TOP_K),
        "past_episodes": retrieve(f"/{repo}/episodes/", EPISODES_QUERY, EPISODES_TOP_K),
    }


def has_memory_context(events: list[dict]) -> bool | None:
    """The run's hydration_complete event says whether hydration gave it memory."""
    for e in events:
        if e.get("event_type") == "hydration_complete":
            return bool((e.get("metadata") or {}).get("has_memory_context"))
    return None


def arm_violated(arm: str, given_memory: bool | None) -> bool:
    if given_memory is None:
        return False
    return (arm == "v1-empty" and given_memory) or (arm == "v1-with" and not given_memory)


def _base_sha_matches(args: argparse.Namespace, sha: str) -> None:
    shas = [
        r["base_sha"]
        for out in (args.out, args.kernel_out)
        for r in read_jsonl(out / "runs.jsonl")
        if r.get("base_sha")
    ]
    if shas and sha != shas[0]:
        raise PairedError(f"main moved since the first arm ({shas[0][:8]} to {sha[:8]})")


# --- commands ---


def cmd_records(args: argparse.Namespace) -> None:
    records = [record_view(r) for r in list_records(memory_id(args.stack), args.repo)]
    for r in records:
        print(f"{r['id']} {','.join(r['namespaces'])}\n  {r['text'][:300]}")
    print(f"{len(records)} record(s) under /{args.repo}/")


def cmd_clear(args: argparse.Namespace) -> None:
    mem = memory_id(args.stack)
    total = 0
    while records := list_records(mem, args.repo):
        batch = [{"memoryRecordId": r["memoryRecordId"]} for r in records[:100]]
        out = aws_json(
            "bedrock-agentcore", "batch-delete-memory-records", "--memory-id", mem,
            "--records", json.dumps(batch),
        )  # fmt: skip
        # Deleting episodes can take their reflections with them: a 404 is already gone.
        failed = [f for f in out.get("failedRecords", []) if f.get("errorCode") != NOT_FOUND]
        if failed:
            raise PairedError(f"delete failed for {failed}")
        total += len(batch)
    print(f"{total} record(s) deleted under /{args.repo}/ in {mem}")


def cmd_settle(args: argparse.Namespace) -> None:
    """Extraction runs after the events land, so records keep arriving for a while."""
    mem = memory_id(args.stack)
    deadline = time.time() + args.timeout_min * 60
    counts: list[int] = []
    while True:
        counts.append(len(list_records(mem, args.repo)))
        stable = counts[-SETTLE_STABLE_POLLS:]
        if len(stable) == SETTLE_STABLE_POLLS and len(set(stable)) == 1 and stable[0] >= args.min:
            print(f"settled at {stable[0]} record(s)")
            return
        if time.time() > deadline:
            raise PairedError(f"not settled after {args.timeout_min} min: counts {counts}")
        print(f"{counts[-1]} record(s); next check in {SETTLE_POLL_S} s")
        time.sleep(SETTLE_POLL_S)


def _submit(args: argparse.Namespace, arm: str, task: str, n: int) -> None:
    paired._check_nothing_in_flight(n)
    mem = memory_id(args.stack)
    records = list_records(mem, args.repo)
    if arm in ("v1-empty", "seed") and records:
        raise PairedError(
            f"'{arm}' needs no V1 records under /{args.repo}/; run clear, then settle"
        )
    if arm == "v1-with" and not records:
        raise PairedError(f"'v1-with' needs V1 records under /{args.repo}/: run seed, then settle")
    sha = paired._base_sha(args.repo)
    _base_sha_matches(args, sha)
    if arm == "v1-with":
        snapshot = {
            "taken_at": datetime.now(UTC).isoformat(),
            "memory_id": mem,
            "all_records": [record_view(r) for r in records],
            "retrieved": retrieve_as_hydration(mem, args.repo, task),
        }
        (args.out / "v1-memory-given.json").parent.mkdir(parents=True, exist_ok=True)
        (args.out / "v1-memory-given.json").write_text(json.dumps(snapshot, indent=2) + "\n")
    extra = {"v1_records": len(records), "base_sha": sha} if arm != "seed" else {}
    paired._submit_runs(args, arm, task, n, extra)


def cmd_submit(args: argparse.Namespace) -> None:
    _submit(args, args.arm, paired.TASK, args.n)


def cmd_seed(args: argparse.Namespace) -> None:
    _submit(args, "seed", paired.SEED_TASK, 1)


def collect_one(r: dict, log_group: str) -> dict:
    task = paired.cli_json("status", r["task_id"])
    events = paired.cli_json("events", r["task_id"], "--all").get("data", [])
    row = paired.run_metrics(r, task, events, log_group)
    row["given_memory"] = has_memory_context(events)
    row["members"] = {True: "yes", False: "no"}.get(row["given_memory"], paired.MISSING)
    row["arm_violated"] = arm_violated(r["arm"], row["given_memory"])
    return row


def cmd_collect(args: argparse.Namespace) -> None:
    log_group = f"/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/{args.stack}"
    rows: list[dict] = []
    for r in read_jsonl(args.out / "runs.jsonl"):
        try:
            row = collect_one(r, log_group)
        except PairedError as err:
            row = {"arm": r["arm"], "task_id": r["task_id"], "repo": r["repo"], "error": str(err)}
        rows.append(row)
        write_jsonl(args.out / "metrics.jsonl", rows)
        print(f"collected {r['arm']} {r['task_id']}{' (with errors)' if 'error' in row else ''}")
    failures = sum("error" in row for row in rows)
    if failures:
        raise PairedError(f"{failures} run(s) had errors; see the error column in the report")


def v1_memory_given(out: Path) -> str:
    path = out / "v1-memory-given.json"
    if not path.exists():
        return "No snapshot: the v1-with arm was not submitted."
    snap = json.loads(path.read_text())
    lines = [
        (
            f"{len(snap['all_records'])} record(s) under the repo's namespaces when the arm was "
            f"submitted ({snap['taken_at'][:16]} UTC). Hydration's retrievals returned:"
        )
    ]
    for key, label in (("repo_knowledge", "Repository knowledge"), ("past_episodes", "Episodes")):
        lines.append(f"\n{label} ({len(snap['retrieved'][key])}):")
        lines += [f"- {rec['text']}" for rec in snap["retrieved"][key]]
    return "\n".join(lines)


def cmd_report(args: argparse.Namespace) -> None:
    rows = read_jsonl(args.kernel_out / "metrics.jsonl") + read_jsonl(args.out / "metrics.jsonl")
    if not rows:
        raise PairedError("no metrics yet: run collect first")
    violated = [r["task_id"] for r in rows if r.get("arm_violated")]
    left_out = (
        f"Left out of the summary (memory contradicted the arm): {', '.join(violated)}\n\n"
        if violated
        else ""
    )
    stamp = datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC")
    text = (
        f"# No memory vs V1 memory vs the new schema ({stamp})\n\n"
        f"Test task (every run): {paired.TASK}\n\n"
        f"Seed task (what the memory arms learned from): {paired.SEED_TASK}\n\n"
        f"{left_out}## Per arm (median, min to max)\n\n"
        f"{paired.summarize(rows, REPORT_ARMS, LABELS)}\n\n"
        f"## V1 memory given to the v1-with runs\n\n{v1_memory_given(args.out)}\n\n"
        f"## Per run\n\n{paired.run_table(rows)}\n"
    )
    (args.out / "report.md").write_text(text)
    print(text)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="v1arm.py", description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="state directory")
    parser.add_argument("--kernel-out", type=Path, default=paired.DEFAULT_OUT,
                        help="the kernel stack's paired.py state directory")  # fmt: skip
    parser.add_argument("--stack", default=DEFAULT_STACK, help="the kernel-off stack's name")
    sub = parser.add_subparsers(dest="command", required=True)
    for name, text in (
        ("records", "list the repo's V1 memory records"),
        ("clear", "delete the repo's V1 memory records"),
        ("seed", "one run of the seed task, on empty memory"),
        ("settle", "wait until extraction stops adding records"),
    ):
        p = sub.add_parser(name, help=text)
        p.add_argument("--repo", required=True, help="OWNER/NAME, exactly as onboarded")
        if name == "settle":
            p.add_argument("--min", type=int, default=0, help="records needed to settle")
            p.add_argument("--timeout-min", type=int, default=30)
    s = sub.add_parser("submit", help="check the arm's preconditions and submit N identical runs")
    s.add_argument("--arm", choices=ARMS, required=True)
    s.add_argument("--repo", required=True, help="OWNER/NAME, exactly as onboarded")
    s.add_argument("--n", type=int, default=3)
    w = sub.add_parser("wait", help="wait until every run finished and finalized")
    w.add_argument("--timeout-min", type=int, default=180)
    sub.add_parser("collect", help="gather metrics and check each PR")
    sub.add_parser("report", help="print and save the three-way comparison")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    handlers = {
        "records": cmd_records,
        "clear": cmd_clear,
        "settle": cmd_settle,
        "seed": cmd_seed,
        "submit": cmd_submit,
        "wait": paired.cmd_wait,
        "collect": cmd_collect,
        "report": cmd_report,
    }
    try:
        handlers[args.command](args)
    except PairedError as err:
        print(f"v1arm: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    os.environ.setdefault("AWS_MAX_ATTEMPTS", "3")
    sys.exit(main())
