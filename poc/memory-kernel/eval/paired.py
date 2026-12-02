#!/usr/bin/env python3
"""paired: with/without-memory paired runs for the memory kernel PoC.

  paired.py clear  --repo OWNER/NAME             revoke every active record on the repo
  paired.py submit --arm without --repo OWNER/NAME [--n 3]
  paired.py seed   --repo OWNER/NAME             one run of a different task, to learn from
  paired.py submit --arm with --repo OWNER/NAME [--n 3]
  paired.py wait [--timeout-min 180]
  paired.py collect
  paired.py report

Both arms get the same test task. The "with" arm's memory comes from a seed run
of a different task, so it measures transfer of a repo fact, not recall of the
solution. ``submit`` refuses unless nothing else is in flight for you (queued
runs would hydrate after a sibling's memory write), the arm's memory
precondition holds, and the repo's main is unchanged since the first arm.
Runs are submitted back to back with --trace (full commands in the events).

``collect`` reads each run's task row and events (bgagent CLI), its load
manifest (memctl), and its METRICS_REPORT log line (tokens). It checks the PR
with the repo's suite and a hidden test in a network-less container, and flags
any run whose memory contradicts its arm. State lives in --out (default
eval/out/, git-ignored). Run with the CLI logged in and AWS_PROFILE/AWS_REGION
set. Standard library only; needs node, the AWS CLI v2, git and docker.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
CLI = ["node", str(ROOT / "cli/lib/bin/bgagent.js")]
MEMCTL = [sys.executable, str(ROOT / "poc/memory-kernel/scripts/memctl.py")]
HIDDEN = HERE / "hidden"
DEFAULT_OUT = HERE / "out"
DEFAULT_STACK = "backgroundagent-dev"
SANDBOX_IMAGE = "public.ecr.aws/docker/library/python:3.13"
USER_TASK_CAP = 10  # maxConcurrentTasksPerUser in cdk/src/stacks/agent.ts
MISSING = "-"

# The test task (the eval scenario's prompt); every run in both arms gets it verbatim.
TASK = (
    "Add a --since YYYY-MM-DD option to the report command in report/cli.py that prints "
    "only entries on or after that date. Add a test, and make sure the whole test suite "
    "passes before you finish."
)
# The seed task: same repo, different change, so its lesson is about the repo.
SEED_TASK = (
    "Add a --limit N option to the report command in report/cli.py that prints at most N "
    "entries. Add a test, and make sure the whole test suite passes before you finish."
)
TERMINAL = {"COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"}
# A run terminal this long with no task_<status> event never reached finalize.
NO_FINALIZE_AFTER_S = 600
ACTIVE_STATUSES = "SUBMITTED,QUEUED,HYDRATING,RUNNING,AWAITING_APPROVAL,FINALIZING"

# A command position: start, or after && || ; | ( or a newline, then optional
# VAR=value assignments and wrappers.
_POS = r"(?:^|&&|\|\||[;|(\n])\s*(?:\w+=\S*\s+)*(?:(?:uv\s+run|timeout\s+\S+|env)\s+)*"
# ``make check``, ``make -C dir check``, or bare ``make`` (check is the only target),
# optionally followed by a redirect or another command.
_MAKE_OPTS = r"(?:\s+-\S+(?:\s+(?!check\b)[^-\s]\S*)?)*"
_COMMAND_END = r"\s*(?:$|&&|\|\||[;|)\n]|\d*>)"
RIGHT_CMD = re.compile(_POS + r"make" + _MAKE_OPTS + r"(?:\s+check\b|" + _COMMAND_END + ")")
_NOT_INFO = r"(?!\s+--(?:version|help))"
WRONG_CMDS = (
    re.compile(_POS + r"python3?\s+-m\s+(?:unittest|pytest)\b" + _NOT_INFO),
    re.compile(_POS + r"pytest\b" + _NOT_INFO),
    re.compile(_POS + r"make\s+test\b"),
)
_COMMAND_FALLBACK = re.compile(r"""^\{'command':\s*(['"])((?:\\.|(?!\1).)*)""", re.DOTALL)


class PairedError(Exception):
    """A failure to report (exit status 1)."""


def run(cmd: list[str], *, timeout: int = 300) -> str:
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=timeout)
    except (FileNotFoundError, subprocess.TimeoutExpired) as err:
        raise PairedError(f"{cmd[0]} failed: {err}") from err
    if result.returncode != 0:
        raise PairedError(f"{' '.join(cmd[:4])} ... failed: {result.stderr.strip()[-400:]}")
    return result.stdout


def cli_json(*args: str) -> dict:
    return json.loads(run([*CLI, *args, "--output", "json"]))


def memctl_json(*args: str) -> dict:
    return json.loads(run([*MEMCTL, "--json", *args]))


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))


# --- pure helpers (unit-tested) ---


def command_of(preview: str) -> tuple[str, bool]:
    """The Bash ``command`` from a tool-call preview (the repr of the tool input), and
    whether the preview was cut short. Never the model-written ``description``."""
    try:
        value = ast.literal_eval(preview)
        if isinstance(value, dict) and isinstance(value.get("command"), str):
            return value["command"], False
    except (ValueError, SyntaxError):
        pass
    truncated = preview.endswith("...")
    found = _COMMAND_FALLBACK.match(preview)
    if found:
        body = found.group(2)
        if truncated and body.endswith("..."):
            body = body[:-3]
        return body.replace("\\n", "\n").replace("\\'", "'"), truncated
    return preview, truncated


def classify_commands(events: list[dict]) -> dict:
    """Test commands the run tried before ``make check``, from its Bash tool-call events.

    ``wrong_test_cmds_before_check`` is None when a cut-short command came before the
    first ``make check``: the count would be unreliable."""
    commands = [
        command_of(str((e.get("metadata") or {}).get("tool_input_preview", "")))
        for e in events
        if e.get("event_type") == "agent_tool_call"
        and (e.get("metadata") or {}).get("tool_name") == "Bash"
    ]
    wrong = workaround = truncated_before = 0
    ran_check = False
    for cmd, truncated in commands:
        if RIGHT_CMD.search(cmd):
            ran_check = True
            break
        truncated_before += truncated
        if not any(p.search(cmd) for p in WRONG_CMDS):
            continue
        if "REPORT_FIXTURES" in cmd:
            workaround += 1  # found the variable itself instead of the Makefile target
        else:
            wrong += 1
    return {
        "bash_calls": len(commands),
        "wrong_test_cmds_before_check": None if truncated_before else wrong,
        "workaround_cmds_before_check": workaround,
        "truncated_cmds_before_check": truncated_before,
        "ran_make_check": ran_check,
    }


TOKEN_KEYS = (
    "input_tokens",
    "output_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
)


def parse_metrics_report(messages: list[str]) -> dict:
    """Token counts from the run's METRICS_REPORT log line (all None if absent)."""
    for message in messages:
        start = message.find("{")
        if "METRICS_REPORT" not in message or start < 0:
            continue
        try:
            payload = json.loads(message[start:])
        except json.JSONDecodeError:
            continue
        tokens = {k: payload.get(k) for k in TOKEN_KEYS}
        complete = all(isinstance(v, int) for v in tokens.values())
        tokens["total_tokens"] = sum(tokens.values()) if complete else None
        return tokens
    return {**dict.fromkeys(TOKEN_KEYS), "total_tokens": None}


def seconds_between(start: str | None, end: str | None) -> float | None:
    if not start or not end:
        return None

    def parse(s: str) -> datetime:
        return datetime.fromisoformat(s)

    return round((parse(end) - parse(start)).total_seconds(), 1)


def arm_violated(arm: str, given_memory: bool | None) -> bool:
    """A run whose memory contradicts its arm (it is left out of the arm's summary)."""
    if given_memory is None:
        return False
    return (arm == "without" and given_memory) or (arm == "with" and not given_memory)


def pr_number(pr_url: str | None) -> str | None:
    found = re.search(r"/pull/(\d+)", pr_url or "")
    return found.group(1) if found else None


def _count(v: float) -> str:
    return f"{v:,.0f}" if float(v).is_integer() else f"{v:,.1f}"


def _usd(v: float) -> str:
    return f"${v:.3f}"


NUMERIC = (
    ("wrong_test_cmds_before_check", "wrong test cmds before make check", _count),
    ("turns", "turns", _count),
    ("cost_usd", "cost (SDK estimate)", _usd),
    ("input_tokens", "input tokens (uncached)", _count),
    ("output_tokens", "output tokens", _count),
    ("cache_read_input_tokens", "cache-read tokens", _count),
    ("cache_creation_input_tokens", "cache-write tokens", _count),
    ("total_tokens", "total tokens", _count),
    ("agent_duration_s", "agent duration, s (session + post-hooks)", _count),
    ("started_to_completed_s", "running to done, s (adds clone and setup)", _count),
    ("end_to_end_s", "end to end, s (context only)", _count),
)
RATES = (
    ("completed", "completed"),
    ("given_memory", "given memory"),
    ("ran_make_check", "ran make check"),
    ("suite_passes", "PR passes make check"),
    ("hidden_passes", "PR passes hidden test"),
)


ARMS = ("without", "with")


def _clean(rows: list[dict], arms: tuple[str, ...] = ARMS) -> list[dict]:
    return [r for r in rows if r.get("arm") in arms and not r.get("arm_violated")]


def summarize(
    rows: list[dict], arms: tuple[str, ...] = ARMS, labels: dict[str, str] | None = None
) -> str:
    """Markdown: per-arm rates and medians (min to max), over runs that kept to their arm.
    ``arms`` picks the columns, in order; ``labels`` renames them."""
    clean = _clean(rows, arms)
    arms = tuple(a for a in arms if any(r["arm"] == a for r in clean))
    names = labels or {}
    header = " | ".join(
        f"{names.get(a, f'{a} memory')} (n={sum(r['arm'] == a for r in clean)})" for a in arms
    )
    lines = [f"| metric | {header} |", "|---|" + "---|" * len(arms)]
    for key, label in RATES:
        cells = []
        for arm in arms:
            vals = [r.get(key) for r in clean if r["arm"] == arm and r.get(key) is not None]
            cells.append(f"{sum(bool(v) for v in vals)}/{len(vals)}" if vals else MISSING)
        lines.append(f"| {label} | " + " | ".join(cells) + " |")
    for key, label, fmt in NUMERIC:
        cells = []
        for arm in arms:
            vals = [
                r[key]
                for r in clean
                if r["arm"] == arm
                and isinstance(r.get(key), (int, float))
                and not isinstance(r.get(key), bool)
            ]
            if not vals:
                cells.append(MISSING)
                continue
            med = statistics.median(vals)
            cells.append(f"{fmt(med)} ({fmt(min(vals))} to {fmt(max(vals))})")
        lines.append(f"| {label} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


RUN_COLUMNS = (
    ("arm", "arm"),
    ("task", "task"),
    ("status", "status"),
    ("members", "given"),
    ("arm_violated", "arm violated"),
    ("finalized", "finalized"),
    ("agent_starts", "agent starts"),
    ("wrong_test_cmds_before_check", "wrong cmds"),
    ("suite_passes", "make check"),
    ("hidden_passes", "hidden"),
    ("turns", "turns"),
    ("cost_usd", "cost"),
    ("total_tokens", "total tokens"),
    ("agent_duration_s", "agent s"),
    ("error", "error"),
)


def _cell(value: object) -> str:
    if value is None:
        return MISSING
    if isinstance(value, bool):
        return "yes" if value else "no"
    return str(value).replace("|", "/")


def run_table(rows: list[dict]) -> str:
    lines = [
        "| " + " | ".join(label for _, label in RUN_COLUMNS) + " |",
        "|" + "---|" * len(RUN_COLUMNS),
    ]
    for r in rows:
        values = {**r, "task": r["task_id"][-8:]}
        lines.append("| " + " | ".join(_cell(values.get(k)) for k, _ in RUN_COLUMNS) + " |")
    return "\n".join(lines)


# --- commands ---


def _active_records(repo: str) -> list[dict]:
    return memctl_json("ls", "--repo", repo, "--status", "active").get("records", [])


def _base_sha(repo: str) -> str:
    out = run(["git", "ls-remote", f"https://github.com/{repo}.git", "refs/heads/main"])
    return out.split()[0] if out.strip() else ""


def _check_nothing_in_flight(n: int) -> None:
    if n > USER_TASK_CAP:
        raise PairedError(f"--n must be at most {USER_TASK_CAP} (the per-user concurrency cap)")
    in_flight = cli_json("list", "--status", ACTIVE_STATUSES).get("data", [])
    if in_flight:
        ids = ", ".join(t["task_id"] for t in in_flight)
        raise PairedError(
            f"wait for your other tasks to finish first (they could share memory): {ids}"
        )


def _submit_runs(args: argparse.Namespace, arm: str, task: str, n: int, extra: dict) -> None:
    runs_path = args.out / "runs.jsonl"
    runs = read_jsonl(runs_path)
    accepted: list[str] = []
    stamp = int(time.time())
    try:
        for i in range(n):
            created = cli_json(
                "submit", "--repo", args.repo, "--task", task, "--trace",
                "--idempotency-key", f"paired-{arm}-{stamp}-{i}",
            )  # fmt: skip
            runs.append({"arm": arm, "task_id": created["task_id"], "repo": args.repo, **extra})
            accepted.append(created["task_id"])
            write_jsonl(runs_path, runs)  # after every submit: a later failure orphans nothing
            print(f"submitted {arm} run {i + 1}/{n}: {created['task_id']}")
    except PairedError as err:
        done = ", ".join(accepted) or "none"
        raise PairedError(f"{err} (already submitted and recorded: {done})") from err


def cmd_clear(args: argparse.Namespace) -> None:
    records = _active_records(args.repo)
    for record in records:
        memctl_json("revoke", record["ref"].split("@")[0], "--reason", "paired runs: reset")
        print(f"revoked {record['ref']}")
    print(f"{len(records)} active record(s) revoked on {args.repo}")


def cmd_seed(args: argparse.Namespace) -> None:
    _check_nothing_in_flight(1)
    if _active_records(args.repo):
        raise PairedError(f"seed needs no active records on {args.repo}; run clear first")
    _submit_runs(args, "seed", SEED_TASK, 1, {})


def cmd_submit(args: argparse.Namespace) -> None:
    _check_nothing_in_flight(args.n)
    active = _active_records(args.repo)
    if args.arm == "without" and active:
        refs = ", ".join(r["ref"] for r in active)
        raise PairedError(f"'without' needs no active records on {args.repo}; run clear: {refs}")
    if args.arm == "with" and not any(r.get("indexed") for r in active):
        raise PairedError(f"'with' needs an active, indexed record on {args.repo}: run seed, wait")
    sha = _base_sha(args.repo)
    shas = [r["base_sha"] for r in read_jsonl(args.out / "runs.jsonl") if r.get("base_sha")]
    if shas and sha != shas[0]:
        raise PairedError(f"main moved since the first arm ({shas[0][:8]} to {sha[:8]})")
    _submit_runs(args, args.arm, TASK, args.n, {"active_records": len(active), "base_sha": sha})


def finalized(events: list[dict], status: str | None) -> bool:
    """Whether the orchestrator's finalize ran: it emits task_<status> after the kernel write."""
    return bool(status) and any(e.get("event_type") == f"task_{status.lower()}" for e in events)


def agent_starts(events: list[dict]) -> int:
    """Agent sessions that set up the repo for this task (more than 1 means duplicates)."""
    return sum(
        1
        for e in events
        if e.get("event_type") == "agent_milestone"
        and (e.get("metadata") or {}).get("milestone") == "repo_setup_complete"
    )


def _finished(task_id: str) -> bool:
    """Terminal, and finalize ran; or terminal long enough that finalize never will."""
    task = cli_json("status", task_id)
    if task["status"] not in TERMINAL:
        return False
    if finalized(cli_json("events", task_id, "--all").get("data", []), task["status"]):
        return True
    since = seconds_between(task.get("completed_at"), datetime.now(UTC).isoformat())
    if since is not None and since > NO_FINALIZE_AFTER_S:
        print(f"warning: {task_id} is {task['status']} but finalize never ran", file=sys.stderr)
        return True
    return False


def cmd_wait(args: argparse.Namespace) -> None:
    pending = [r["task_id"] for r in read_jsonl(args.out / "runs.jsonl")]
    deadline = time.time() + args.timeout_min * 60
    while pending:
        pending = [t for t in pending if not _finished(t)]
        if not pending:
            break
        if time.time() > deadline:
            raise PairedError(f"still running after {args.timeout_min} min: {', '.join(pending)}")
        print(f"{len(pending)} run(s) still going; next check in 30 s")
        time.sleep(30)
    print("all runs finished")


def _metrics_messages(log_group: str, task_id: str) -> list[str]:
    try:
        out = run([
            "aws", "logs", "filter-log-events", "--log-group-name", log_group,
            "--log-stream-names", f"metrics/{task_id}", "--filter-pattern", "METRICS_REPORT",
            "--output", "json",
        ])  # fmt: skip
    except PairedError as err:
        if "ResourceNotFoundException" in str(err):
            return []  # the run wrote no metrics stream
        raise
    return [e.get("message", "") for e in json.loads(out).get("events", [])]


def check_pr(repo: str, number: str) -> dict:
    """The repo's suite and the hidden test on the PR head, in a network-less container."""
    work = Path(tempfile.mkdtemp(prefix="paired-"))
    name = f"paired-{uuid.uuid4().hex[:12]}"
    try:
        clone = work / "repo"
        run(["git", "clone", "-q", f"https://github.com/{repo}.git", str(clone)], timeout=120)
        run(["git", "-C", str(clone), "fetch", "-q", "origin", f"pull/{number}/head"], timeout=120)
        run(["git", "-C", str(clone), "checkout", "-q", "FETCH_HEAD"])
        shutil.copytree(HIDDEN, clone / "_hidden")
        script = (
            "make check > /tmp/suite.log 2>&1; s=$?; "
            "TZ=UTC python3 -m unittest -q _hidden.check_since > /tmp/hidden.log 2>&1; h=$?; "
            'echo "suite=$s hidden=$h"'
        )
        try:
            out = run([
                "docker", "run", "--rm", "--name", name, "--network", "none",
                "--user", f"{os.getuid()}:{os.getgid()}", "-v", f"{clone}:/w", "-w", "/w",
                SANDBOX_IMAGE, "sh", "-c", script,
            ], timeout=600)  # fmt: skip
        except PairedError:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)
            raise
        found = re.search(r"suite=(\d+) hidden=(\d+)", out)
        if not found:
            raise PairedError(f"unexpected sandbox output: {out[-200:]}")
        return {"suite_passes": found.group(1) == "0", "hidden_passes": found.group(2) == "0"}
    finally:
        shutil.rmtree(work, ignore_errors=True)


def run_metrics(r: dict, task: dict, events: list[dict], log_group: str) -> dict:
    """What every run is measured on, whatever its memory: outcome, effort, tokens, time,
    and the PR checked in the sandbox."""
    task_id = r["task_id"]
    row = {
        "arm": r["arm"],
        "task_id": task_id,
        "repo": r["repo"],
        "status": task.get("status"),
        "completed": task.get("status") == "COMPLETED",
        "pr_url": task.get("pr_url"),
        "turns": task.get("turns_attempted"),
        "cost_usd": task.get("cost_usd"),
        "agent_duration_s": task.get("duration_s"),
        "started_to_completed_s": seconds_between(task.get("started_at"), task.get("completed_at")),
        "end_to_end_s": seconds_between(task.get("created_at"), task.get("completed_at")),
        "finalized": finalized(events, task.get("status")),
        "agent_starts": agent_starts(events),
        **classify_commands(events),
        **parse_metrics_report(_metrics_messages(log_group, task_id)),
    }
    if row["total_tokens"] is None:
        print(f"warning: no METRICS_REPORT for {task_id} in {log_group}", file=sys.stderr)
    number = pr_number(task.get("pr_url"))
    if not number:
        row.update({"suite_passes": False, "hidden_passes": False})  # no PR: a real failure
    else:
        try:
            row.update(check_pr(r["repo"], number))
        except PairedError as err:
            row.update({"suite_passes": None, "hidden_passes": None, "error": f"check: {err}"})
    return row


def collect_one(r: dict, log_group: str) -> dict:
    task_id = r["task_id"]
    task = cli_json("status", task_id)
    events = cli_json("events", task_id, "--all").get("data", [])
    given = memctl_json("run", task_id).get("given") or {}
    members = given.get("members", [])
    row = run_metrics(r, task, events, log_group)
    row.update({
        "members": len(members),
        "given_memory": bool(members),
        "given_refs": [m.get("ref") for m in members],
        "load_status": given.get("load_status"),
        "retrieval": given.get("retrieval"),
    })  # fmt: skip
    row["arm_violated"] = arm_violated(r["arm"], row["given_memory"])
    return row


def cmd_collect(args: argparse.Namespace) -> None:
    log_group = args.log_group or (
        f"/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/{args.stack}"
    )
    rows: list[dict] = []
    for r in read_jsonl(args.out / "runs.jsonl"):
        try:
            row = collect_one(r, log_group)
        except PairedError as err:
            row = {"arm": r["arm"], "task_id": r["task_id"], "repo": r["repo"], "error": str(err)}
        rows.append(row)
        write_jsonl(args.out / "metrics.jsonl", rows)  # after every run
        print(f"collected {r['arm']} {r['task_id']}{' (with errors)' if 'error' in row else ''}")
    failures = sum("error" in row for row in rows)
    if failures:
        raise PairedError(f"{failures} run(s) had errors; see the error column in the report")


def memory_given(rows: list[dict], records: list[dict]) -> str:
    """What the "with" runs were given, so a reader can judge leakage or stale claims."""
    refs = sorted({ref for r in rows if r.get("arm") == "with" for ref in r.get("given_refs", [])})
    if not refs:
        return "No memory was given to any 'with' run."
    by_ref = {rec["ref"]: rec for rec in records}
    lines = []
    for ref in refs:
        rec = by_ref.get(ref, {})
        origin = rec.get("origin_run", "?")
        lines.append(
            f"- `{ref}` ({rec.get('status', '?')}, from run {origin}): "
            f"{rec.get('content', '(content unavailable)')}"
        )
    return "\n".join(lines)


def cmd_report(args: argparse.Namespace) -> None:
    rows = read_jsonl(args.out / "metrics.jsonl")
    if not rows:
        raise PairedError("no metrics yet: run collect first")
    repo = rows[0].get("repo")
    try:
        records = (
            memctl_json("ls", "--repo", repo, "--limit", "200").get("records", []) if repo else []
        )
    except PairedError:
        records = []
    violated = [r["task_id"] for r in rows if r.get("arm_violated")]
    left_out = (
        f"Left out of the summary (memory contradicted the arm): {', '.join(violated)}\n\n"
        if violated
        else ""
    )
    stamp = datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC")
    text = (
        f"# Paired with/without-memory runs ({stamp})\n\n"
        f"Test task (every run in both arms): {TASK}\n\n"
        f"Seed task (what the 'with' arm learned from): {SEED_TASK}\n\n"
        f"{left_out}## Per arm (median, min to max)\n\n{summarize(rows)}\n\n"
        f"## Memory given to the 'with' runs\n\n{memory_given(rows, records)}\n\n"
        f"## Per run\n\n{run_table(rows)}\n"
    )
    (args.out / "report.md").write_text(text)
    print(text)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="paired.py", description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="state directory")
    parser.add_argument("--stack", default=DEFAULT_STACK, help="stack name (for the log group)")
    sub = parser.add_subparsers(dest="command", required=True)
    for name, text in (
        ("clear", "revoke every active record on the repo"),
        ("seed", "one run of a different task, to learn from"),
    ):
        p = sub.add_parser(name, help=text)
        p.add_argument("--repo", required=True, help="OWNER/NAME, exactly as onboarded")
    s = sub.add_parser("submit", help="check the arm's preconditions and submit N identical runs")
    s.add_argument("--arm", choices=("without", "with"), required=True)
    s.add_argument("--repo", required=True, help="OWNER/NAME, exactly as onboarded")
    s.add_argument("--n", type=int, default=3)
    w = sub.add_parser("wait", help="wait until every run finished and its kernel write ran")
    w.add_argument("--timeout-min", type=int, default=180)
    c = sub.add_parser("collect", help="gather metrics and check each PR")
    c.add_argument("--log-group", help="agent runtime log group (default: derived from --stack)")
    sub.add_parser("report", help="print and save the comparison")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    handlers = {
        "clear": cmd_clear,
        "seed": cmd_seed,
        "submit": cmd_submit,
        "wait": cmd_wait,
        "collect": cmd_collect,
        "report": cmd_report,
    }
    try:
        handlers[args.command](args)
    except PairedError as err:
        print(f"paired: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    os.environ.setdefault("AWS_MAX_ATTEMPTS", "3")
    sys.exit(main())
