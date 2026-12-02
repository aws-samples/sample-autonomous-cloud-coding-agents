"""Tests for v1arm.py (run: cd agent && uv run pytest ../poc/memory-kernel/eval -q --no-cov)."""

from __future__ import annotations

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))

import paired
import v1arm

MEM = "backgroundagentdevv1memAgentMemory599EA52B-abc"


def hydrated(has_memory: bool) -> dict:
    return {"event_type": "hydration_complete", "metadata": {"has_memory_context": has_memory}}


class FakeAws:
    """Stands in for paired.run: the CLI, git, the AgentCore Memory calls, logs and docker."""

    def __init__(self, out):
        self.out = out
        self.records: list[dict] = []
        self.in_flight: list[dict] = []
        self.sha = "a" * 40
        self.submits = 0
        self.deleted: list[str] = []
        self.has_memory = {"T1": False, "T2": True}

    def __call__(self, cmd, **_kwargs):
        if cmd[0] == "node":
            return json.dumps(self.cli(cmd[2:-2]))
        if cmd[:2] == ["git", "ls-remote"]:
            return f"{self.sha}\trefs/heads/main\n"
        if cmd[0] == "git":
            return ""
        if cmd[:2] == ["aws", "bedrock-agentcore-control"]:
            other = {"id": "backgroundagentdevAgentMemory2EB404A5-x"}
            return json.dumps({"memories": [other, {"id": MEM}]})
        if cmd[:2] == ["aws", "bedrock-agentcore"]:
            return json.dumps(self.memory(cmd[2], cmd))
        if cmd[:3] == ["aws", "logs", "filter-log-events"]:
            return json.dumps({"events": []})
        if cmd[:2] == ["docker", "run"]:
            return "suite=0 hidden=1\n"
        raise AssertionError(f"unexpected command {cmd}")

    def memory(self, op, cmd):
        assert cmd[cmd.index("--memory-id") + 1] == MEM
        if op == "list-memory-records":
            assert "--namespace" not in cmd  # an exact match: it would miss every record
            assert cmd[cmd.index("--namespace-path") + 1] == "/o/r/"
            return {"memoryRecordSummaries": self.records}
        if op == "batch-delete-memory-records":
            ids = [r["memoryRecordId"] for r in json.loads(cmd[cmd.index("--records") + 1])]
            self.deleted += ids
            self.records = [r for r in self.records if r["memoryRecordId"] not in ids]
            gone = [{"memoryRecordId": i, "errorCode": 404} for i in ids if i.startswith("gone")]
            return {"successfulRecords": [], "failedRecords": gone}
        if op == "retrieve-memory-records":
            namespace = cmd[cmd.index("--namespace") + 1]
            criteria = json.loads(cmd[cmd.index("--search-criteria") + 1])
            hits = [r for r in self.records if r["namespaces"][0].startswith(namespace)]
            return {"memoryRecordSummaries": hits[: criteria["topK"]]}
        raise AssertionError(f"unexpected memory op {op}")

    def cli(self, args):
        if args[0] == "list":
            return {"data": self.in_flight}
        if args[0] == "submit":
            self.submits += 1
            return {"task_id": f"T{self.submits}"}
        if args[0] == "status":
            return {
                "task_id": args[1],
                "status": "COMPLETED",
                "turns_attempted": 6,
                "pr_url": f"https://github.com/o/r/pull/{args[1][1:]}",
            }
        if args[0] == "events":
            return {"data": [hydrated(self.has_memory[args[1]])]}
        raise AssertionError(f"unexpected cli {args}")


def record(rid: str, namespace: str, text: str) -> dict:
    return {"memoryRecordId": rid, "namespaces": [namespace], "content": {"text": text}}


@pytest.fixture
def fake(monkeypatch, tmp_path):
    fa = FakeAws(tmp_path / "v1")
    monkeypatch.setattr(paired, "run", fa)
    return fa


def main(fake, *argv):
    return v1arm.main(["--out", str(fake.out), "--kernel-out", str(fake.out.parent / "k"), *argv])


@pytest.mark.usefixtures("fake")
def test_memory_id_picks_this_stacks_memory_only():
    assert v1arm.memory_id("backgroundagent-dev-v1mem") == MEM
    with pytest.raises(paired.PairedError):
        v1arm.memory_id("nope")


def test_given_memory_comes_from_the_hydration_event():
    assert v1arm.has_memory_context([hydrated(True)]) is True
    assert v1arm.has_memory_context([hydrated(False)]) is False
    assert v1arm.has_memory_context([]) is None
    assert v1arm.arm_violated("v1-empty", True)
    assert v1arm.arm_violated("v1-with", False)
    assert not v1arm.arm_violated("v1-with", True)
    assert not v1arm.arm_violated("seed", True)


def test_empty_and_seed_refuse_existing_records_and_with_needs_them(fake):
    fake.records = [record("r1", "/o/r/knowledge/", "Run make check.")]
    assert main(fake, "submit", "--arm", "v1-empty", "--repo", "o/r") == 1
    assert main(fake, "seed", "--repo", "o/r") == 1
    fake.records = []
    assert main(fake, "submit", "--arm", "v1-with", "--repo", "o/r") == 1
    assert fake.submits == 0


def test_clear_deletes_every_record_under_the_repo(fake):
    fake.records = [record(f"r{i}", "/o/r/episodes/s/", "x") for i in range(2)]
    fake.records.append(record("gone-reflection", "/o/r/episodes/", "x"))  # 404: already gone

    assert main(fake, "clear", "--repo", "o/r") == 0
    assert fake.deleted == ["r0", "r1", "gone-reflection"]
    assert fake.records == []


def test_with_snapshots_what_hydration_would_retrieve(fake):
    fake.records = [
        record("k1", "/o/r/knowledge/", "Run make check."),
        record("e1", "/o/r/episodes/s/", "Added --limit."),
    ]

    assert main(fake, "submit", "--arm", "v1-with", "--repo", "o/r", "--n", "2") == 0
    snap = json.loads((fake.out / "v1-memory-given.json").read_text())
    assert [r["text"] for r in snap["retrieved"]["repo_knowledge"]] == ["Run make check."]
    assert [r["text"] for r in snap["retrieved"]["past_episodes"]] == ["Added --limit."]
    runs = paired.read_jsonl(fake.out / "runs.jsonl")
    assert [(r["arm"], r["v1_records"]) for r in runs] == [("v1-with", 2), ("v1-with", 2)]


def test_submit_refuses_when_main_moved_since_the_kernel_arms(fake):
    kernel_runs = fake.out.parent / "k" / "runs.jsonl"
    paired.write_jsonl(kernel_runs, [{"arm": "without", "base_sha": "b" * 40}])

    assert main(fake, "submit", "--arm", "v1-empty", "--repo", "o/r") == 1
    assert fake.submits == 0


def test_collect_and_report_merge_the_kernel_arms(fake):
    paired.write_jsonl(
        fake.out / "runs.jsonl",
        [{"arm": "v1-empty", "task_id": "T1", "repo": "o/r"},
         {"arm": "v1-with", "task_id": "T2", "repo": "o/r"}],
    )  # fmt: skip
    paired.write_jsonl(
        fake.out.parent / "k" / "metrics.jsonl",
        [{"arm": "without", "task_id": "K1", "turns": 7},
         {"arm": "with", "task_id": "K2", "turns": 5}],
    )  # fmt: skip

    assert main(fake, "collect") == 0
    rows = paired.read_jsonl(fake.out / "metrics.jsonl")
    assert [(r["given_memory"], r["arm_violated"]) for r in rows] == [(False, False), (True, False)]
    assert rows[0]["hidden_passes"] is False

    assert main(fake, "report") == 0
    text = (fake.out / "report.md").read_text()
    header = next(line for line in text.splitlines() if line.startswith("| metric"))
    assert header == (
        "| metric | no memory, kernel stack (n=1) | no memory, V1 stack (n=1) "
        "| V1 memory (n=1) | new schema (kernel) (n=1) |"
    )
    assert "| turns | 7 (7 to 7) | 6 (6 to 6) | 6 (6 to 6) | 5 (5 to 5) |" in text
