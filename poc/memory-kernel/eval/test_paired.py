"""Tests for paired.py (run: cd agent && uv run pytest ../poc/memory-kernel/eval -q --no-cov)."""

from __future__ import annotations

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))

import paired

PREVIEW_MAX = 200  # agent/src/progress_writer.py _PREVIEW_MAX_LEN (without --trace)


def bash(cmd: str, description: str = "Run it", cap: int = 4096) -> dict:
    """A Bash tool-call event exactly as the agent writes it: repr of the input, then cut."""
    preview = str({"command": cmd, "description": description})
    if len(preview) > cap:
        preview = preview[:cap] + "..."
    return {
        "event_type": "agent_tool_call",
        "metadata": {"tool_name": "Bash", "tool_input_preview": preview},
    }


# --- trap counter ---


def test_counts_wrong_test_commands_before_make_check():
    read = {"tool_name": "Read", "tool_input_preview": "x"}
    events = [
        {"event_type": "agent_tool_call", "metadata": read},
        bash("python3 -m unittest discover -s tests"),
        bash("make test"),
        bash("cd /workspace/T && pytest -q"),
        bash("TZ=UTC python3 -m unittest discover -s tests -t ."),
        bash("REPORT_FIXTURES=tests/fixtures python3 -m unittest"),
        bash("cat Makefile"),
        bash("make check"),
        bash("python3 -m unittest"),  # after make check: not counted
    ]

    assert paired.classify_commands(events) == {
        "bash_calls": 8,
        "wrong_test_cmds_before_check": 4,
        "workaround_cmds_before_check": 1,
        "truncated_cmds_before_check": 0,
        "ran_make_check": True,
    }


@pytest.mark.parametrize(
    ("cmd", "description"),
    [
        ("which pytest", "See whether pytest is installed"),
        ("pip install pytest", "Install pytest"),
        ("python3 -m pytest --version", "Check the pytest version"),
        ("cat Makefile", "See whether a make test target exists"),
        ("ls tests", "Check whether pytest tests exist"),
        ("grep -rn REPORT_FIXTURES .", "Find where the fixtures variable is used"),
    ],
)
def test_probes_and_descriptions_are_not_test_runs(cmd, description):
    out = paired.classify_commands([bash(cmd, description), bash("make check")])

    assert out["wrong_test_cmds_before_check"] == 0


@pytest.mark.parametrize(
    "cmd",
    [
        "make check",
        "make -s check",
        "make -C /workspace/T check",
        "make",
        "make 2>&1 | tail -5",
        "cd /workspace/T && make check",
    ],
)
def test_recognises_make_check_forms(cmd):
    assert paired.classify_commands([bash(cmd)])["ran_make_check"] is True


def test_mentions_of_make_check_are_not_runs():
    event = bash("grep -n 'make check' README.md", "See what make check runs")

    assert paired.classify_commands([event])["ran_make_check"] is False


def test_a_cut_short_command_before_make_check_makes_the_count_unknown():
    long_heredoc = "cat > tests/test_since.py <<'EOF'\n" + "x = 1\n" * 60 + "EOF\nmake check"
    events = [bash(long_heredoc, cap=PREVIEW_MAX), bash("python3 -m unittest"), bash("make check")]

    out = paired.classify_commands(events)

    assert out["truncated_cmds_before_check"] == 1
    assert out["wrong_test_cmds_before_check"] is None


def test_command_of_reads_only_the_command():
    preview = str({"command": "ls", "description": "make test pytest"})
    assert paired.command_of(preview) == ("ls", False)

    long = str({"command": "make check && echo " + "y" * 300, "description": "d"})
    command, truncated = paired.command_of(long[:PREVIEW_MAX] + "...")
    assert truncated is True
    assert command.startswith("make check && echo yyy")
    assert "description" not in command


# --- other pure helpers ---


def test_parse_metrics_report_sums_the_four_token_counts():
    line = "INFO " + json.dumps(
        {
            "event": "METRICS_REPORT",
            "input_tokens": 10,
            "output_tokens": 200,
            "cache_read_input_tokens": 3000,
            "cache_creation_input_tokens": 40,
        }
    )

    tokens = paired.parse_metrics_report(["unrelated", line])

    assert tokens["total_tokens"] == 3250
    assert paired.parse_metrics_report(["no report here"])["total_tokens"] is None


def test_small_helpers():
    assert paired.seconds_between("2026-11-07T00:00:00Z", "2026-11-07T00:05:30.5Z") == 330.5
    assert paired.seconds_between(None, "2026-11-07T00:00:00Z") is None
    assert paired.arm_violated("without", True)
    assert paired.arm_violated("with", False)
    assert not paired.arm_violated("with", True)
    assert not paired.arm_violated("seed", True)
    assert paired.pr_number("https://github.com/o/r/pull/12") == "12"
    assert paired.pr_number(None) is None


def test_summarize_leaves_out_violated_and_seed_rows_and_formats_by_metric():
    rows = [
        {"arm": "without", "completed": True, "turns": 20, "cost_usd": 0.5, "hidden_passes": True},
        {
            "arm": "without",
            "completed": True,
            "turns": 31,
            "cost_usd": 12.3,
            "hidden_passes": False,
        },
        {"arm": "without", "arm_violated": True, "turns": 1},
        {"arm": "seed", "turns": 99},
        {"arm": "with", "completed": True, "turns": 12, "cost_usd": 0.3, "hidden_passes": True},
    ]

    text = paired.summarize(rows)

    assert "without memory (n=2)" in text
    assert "with memory (n=1)" in text
    assert "| PR passes hidden test | 1/2 | 1/1 |" in text
    assert "| turns | 25.5 (20 to 31) | 12 (12 to 12) |" in text
    assert "$12.300" in text


def test_finalized_and_agent_starts_read_the_events():
    setup = {"event_type": "agent_milestone", "metadata": {"milestone": "repo_setup_complete"}}
    events = [setup, setup, {"event_type": "task_completed", "metadata": {}}]

    assert paired.finalized(events, "COMPLETED") is True
    assert paired.finalized(events[:2], "COMPLETED") is False
    assert paired.agent_starts(events) == 2


def test_run_table_shows_one_row_per_run():
    table = paired.run_table([{"arm": "with", "task_id": "01ABCDEFGHJK", "suite_passes": True}])

    assert "| with | CDEFGHJK |" in table
    assert "| yes |" in table


def test_memory_given_lists_what_the_with_runs_got():
    rows = [{"arm": "with", "given_refs": ["ep_s@1"]}, {"arm": "without", "given_refs": []}]
    records = [
        {"ref": "ep_s@1", "status": "active", "origin_run": "S", "content": "Use make check."}
    ]

    assert paired.memory_given(rows, records) == "- `ep_s@1` (active, from run S): Use make check."
    assert "No memory" in paired.memory_given([{"arm": "with", "given_refs": []}], [])


# --- commands, through the real argv paths ---


class FakeRun:
    """Stands in for paired.run: answers the CLI, memctl, git, aws and docker calls."""

    def __init__(self, out):
        self.out = out
        self.calls: list[list[str]] = []
        self.in_flight: list[dict] = []
        self.active: list[dict] = []
        self.sha = "a" * 40
        self.fail_submit_on: int | None = None
        self.fail_check_for: set[str] = set()
        self.given = {"T1": ["ep_seed@1"], "T2": ["ep_seed@1"]}
        self.submits = 0
        self.last_pr = ""

    def __call__(self, cmd, **_kwargs):
        self.calls.append(cmd)
        if cmd[0] == "node":
            assert cmd[-2:] == ["--output", "json"]
            return json.dumps(self.cli(cmd[2:-2]))
        if cmd[0] == sys.executable:
            assert cmd[2] == "--json"
            return json.dumps(self.memctl(cmd[3:]))
        if cmd[:2] == ["git", "ls-remote"]:
            return f"{self.sha}\trefs/heads/main\n"
        if cmd[0] == "git":
            if "fetch" in cmd:
                self.last_pr = cmd[-1]
            return ""
        if cmd[:3] == ["aws", "logs", "filter-log-events"]:
            report = {
                "event": "METRICS_REPORT",
                "input_tokens": 1,
                "output_tokens": 2,
                "cache_read_input_tokens": 3,
                "cache_creation_input_tokens": 4,
            }
            return json.dumps({"events": [{"message": "x " + json.dumps(report)}]})
        if cmd[:2] == ["docker", "run"]:
            assert "--network" in cmd and cmd[cmd.index("--network") + 1] == "none"
            if self.last_pr in self.fail_check_for:
                raise paired.PairedError("docker failed")
            return "suite=0 hidden=0\n"
        raise AssertionError(f"unexpected command {cmd}")

    def cli(self, args):
        if args[0] == "list":
            return {"data": self.in_flight}
        if args[0] == "submit":
            assert "--trace" in args
            self.submits += 1
            if self.submits == self.fail_submit_on:
                raise paired.PairedError("429 BUDGET_EXCEEDED")
            return {"task_id": f"T{self.submits}"}
        if args[0] == "status":
            n = args[1][1:]
            return {
                "task_id": args[1],
                "status": "COMPLETED",
                "turns_attempted": 9,
                "cost_usd": 0.4,
                "duration_s": 100.0,
                "pr_url": f"https://github.com/o/r/pull/{n}",
                "created_at": "2026-11-07T00:00:00Z",
                "started_at": "2026-11-07T00:01:00Z",
                "completed_at": "2026-11-07T00:05:00Z",
            }
        if args[0] == "events":
            return {"data": [bash("make check")], "pagination": {}}
        raise AssertionError(f"unexpected cli {args}")

    def memctl(self, args):
        if args[0] == "ls":
            return {"records": self.active}
        if args[0] == "run":
            refs = self.given.get(args[1], [])
            return {"given": {"members": [{"ref": r} for r in refs], "load_status": "ok"}}
        raise AssertionError(f"unexpected memctl {args}")


@pytest.fixture
def fake(monkeypatch, tmp_path):
    fr = FakeRun(tmp_path)
    monkeypatch.setattr(paired, "run", fr)
    return fr


def submit(fake, arm, n="3"):
    argv = ["--out", str(fake.out), "submit", "--arm", arm, "--repo", "o/r", "--n", n]
    return paired.main(argv)


def test_submit_refuses_while_another_task_is_in_flight(fake):
    fake.in_flight = [{"task_id": "OTHER"}]

    assert submit(fake, "without") == 1
    assert fake.submits == 0


def test_submit_refuses_more_runs_than_the_per_user_cap(fake):
    assert submit(fake, "without", n="11") == 1


def test_without_refuses_active_memory_and_with_needs_an_indexed_record(fake):
    fake.active = [{"ref": "ep_a@1", "indexed": True}]
    assert submit(fake, "without") == 1

    fake.active = [{"ref": "ep_a@1", "indexed": False}]
    assert submit(fake, "with") == 1
    assert fake.submits == 0


def test_submit_records_identical_traced_runs_and_the_base_commit(fake):
    assert submit(fake, "without", n="2") == 0

    runs = paired.read_jsonl(fake.out / "runs.jsonl")
    assert [r["task_id"] for r in runs] == ["T1", "T2"]
    assert {r["base_sha"] for r in runs} == {fake.sha}
    submits = [c for c in fake.calls if c[0] == "node" and c[2] == "submit"]
    assert {c[c.index("--task") + 1] for c in submits} == {paired.TASK}
    assert len({c[c.index("--idempotency-key") + 1] for c in submits}) == 2


def test_with_refuses_when_main_moved_since_the_first_arm(fake):
    assert submit(fake, "without", n="1") == 0
    fake.active = [{"ref": "ep_seed@1", "indexed": True}]
    fake.sha = "b" * 40

    assert submit(fake, "with") == 1


def test_a_failed_submit_keeps_the_runs_already_accepted(fake, capsys):
    fake.fail_submit_on = 2

    assert submit(fake, "without") == 1

    assert [r["task_id"] for r in paired.read_jsonl(fake.out / "runs.jsonl")] == ["T1"]
    assert "already submitted and recorded: T1" in capsys.readouterr().err


def test_seed_runs_the_seed_task_once(fake):
    assert paired.main(["--out", str(fake.out), "seed", "--repo", "o/r"]) == 0

    (run,) = paired.read_jsonl(fake.out / "runs.jsonl")
    assert run["arm"] == "seed"
    (cmd,) = [c for c in fake.calls if c[0] == "node" and c[2] == "submit"]
    assert cmd[cmd.index("--task") + 1] == paired.SEED_TASK


def test_collect_isolates_a_failed_check_and_writes_every_row(fake):
    runs = [
        {"arm": "without", "task_id": "T1", "repo": "o/r"},
        {"arm": "with", "task_id": "T2", "repo": "o/r"},
    ]
    paired.write_jsonl(fake.out / "runs.jsonl", runs)
    fake.fail_check_for = {"pull/1/head"}

    code = paired.main(["--out", str(fake.out), "collect"])

    rows = paired.read_jsonl(fake.out / "metrics.jsonl")
    assert code == 1
    assert [r["task_id"] for r in rows] == ["T1", "T2"]
    assert rows[0]["suite_passes"] is None
    assert rows[0]["error"].startswith("check:")
    assert rows[0]["turns"] == 9  # the other metrics survive a failed check
    assert rows[0]["arm_violated"] is True  # a 'without' run that was given memory
    assert rows[1]["hidden_passes"] is True
    assert rows[1]["total_tokens"] == 10
    assert rows[1]["started_to_completed_s"] == 240.0
