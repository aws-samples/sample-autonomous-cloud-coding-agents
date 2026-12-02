"""Tests for memctl.py (run: cd agent && uv run pytest ../poc/memory-kernel/scripts -q --no-cov)."""

from __future__ import annotations

import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))

import memctl


class FakeAws:
    """Stands in for memctl.aws: records argv, answers stack lookups and invokes."""

    def __init__(self, body, function_error: str | None = None, function_name="MemoryAdminFn"):
        self.calls: list[list[str]] = []
        self.body = body
        self.function_error = function_error
        self.function_name = function_name

    def __call__(self, args, profile, region):
        self.calls.append([*args, f"profile={profile}", f"region={region}"])
        if args[:2] == ["cloudformation", "describe-stacks"]:
            return json.dumps(self.function_name)
        if args[:2] == ["lambda", "invoke"]:
            with open(args[-1], "w", encoding="utf-8") as f:
                json.dump(self.body, f)
            meta = {
                "StatusCode": 200,
                **({"FunctionError": self.function_error} if self.function_error else {}),
            }
            return json.dumps(meta)
        raise AssertionError(f"unexpected aws call {args}")

    def payload(self) -> dict:
        invoke = next(c for c in self.calls if c[:2] == ["lambda", "invoke"])
        return json.loads(invoke[invoke.index("--payload") + 1])


@pytest.fixture
def fake(monkeypatch):
    def install(body, **kwargs):
        aws = FakeAws(body, **kwargs)
        monkeypatch.setattr(memctl, "aws", aws)
        return aws

    return install


def test_ls_finds_the_function_from_the_stack_and_renders_records(fake, capsys):
    aws = fake(
        {
            "records": [
                {
                    "ref": "ep_task1@1",
                    "status": "active",
                    "quarantine_reason": None,
                    "tombstone_reason": None,
                    "indexed": True,
                    "created_at": "2026-11-05T10:00:00.000Z",
                    "origin_run": "task1",
                    "content": "Run the tests with make test.",
                }
            ]
        }
    )

    assert memctl.main(["--profile", "demo-profile", "ls", "--repo", "org/demo"]) == 0

    out = capsys.readouterr().out
    assert "ep_task1@1" in out and "active" in out and "Run the tests with make test." in out
    assert aws.calls[0][:4] == [
        "cloudformation",
        "describe-stacks",
        "--stack-name",
        "backgroundagent-dev",
    ]
    assert "profile=demo-profile" in aws.calls[0]
    assert aws.payload() == {"op": "ls", "limit": 200, "repo": "org/demo"}
    invoke = aws.calls[1]
    assert invoke[invoke.index("--function-name") + 1] == "MemoryAdminFn"


def test_ls_limit_defaults_to_the_admin_maximum_and_is_documented(fake, capsys):
    aws = fake({"records": []})

    assert memctl.main(["--function", "Fn", "ls", "--limit", "20"]) == 0
    assert aws.payload() == {"op": "ls", "limit": 20}
    assert memctl.parse_args(["ls"]).limit == memctl.MAX_LIST_LIMIT

    with pytest.raises(SystemExit):
        memctl.parse_args(["ls", "--help"])
    # argparse wraps the help to the terminal width, so compare it unwrapped.
    assert "most records to list, 1-200 (default 200)" in " ".join(capsys.readouterr().out.split())


def test_run_renders_what_was_given_and_proposed(fake, capsys):
    fake(
        {
            "run_id": "task2",
            "task": {
                "status": "COMPLETED",
                "repo": "org/demo",
                "pr_url": "https://github.com/org/demo/pull/2",
            },
            "given": {
                "load_status": "ok",
                "retrieval": "ledger_fallback",
                "screening": "passed",
                "members": [
                    {
                        "ref": "ep_task1@1",
                        "label": "M1 episode",
                        "source": "ledger",
                        "origin_run": "task1",
                    }
                ],
                "dropped": [
                    {"record_id": "ep_x", "version": 1, "reason": "tombstoned", "status": "revoked"}
                ],
                "taint": {"untrusted_sources": []},
            },
            "proposed": None,
        }
    )

    assert memctl.main(["--function", "Fn", "run", "task2"]) == 0

    out = capsys.readouterr().out
    assert "Run task2 — COMPLETED on org/demo" in out
    assert "- ep_task1@1 · M1 episode (ledger, from run task1)" in out
    assert "dropped ep_x@1: tombstoned, revoked" in out
    assert "untrusted input: none" in out
    assert "Proposed: nothing stored" in out


def test_run_renders_what_its_claims_restated_and_what_its_episode_derives_from(fake, capsys):
    fake({"run_id": "task2", "task": None, "given": None, "proposed": None, "used": ["ep_task1@1"]})

    assert memctl.main(["--function", "Fn", "run", "task2"]) == 0

    out = capsys.readouterr().out
    assert "Proposed: nothing new stored" in out
    assert "restated ep_task1@1: recorded as used, not stored again" in out

    fake(
        {
            "run_id": "task2",
            "task": None,
            "given": None,
            "proposed": {
                "ref": "ep_task2@1",
                "status": "quarantined",
                "quarantine_reason": "derived_from_revoked",
                "content": "The report command lives in report/cli.py.",
                "derived_from": ["ep_task1@1"],
            },
            "used": [],
        }
    )

    assert memctl.main(["--function", "Fn", "run", "task2"]) == 0

    out = capsys.readouterr().out
    assert "Proposed: ep_task2@1 quarantined (derived_from_revoked)" in out
    assert "derived from: ep_task1@1" in out
    assert "restated" not in out
    assert "untrusted input at write" not in out


def test_run_renders_the_untrusted_inputs_found_at_write_marking_the_self_reported(fake, capsys):
    fake(
        {
            "run_id": "task3",
            "task": None,
            "given": {"members": [], "dropped": [], "taint": {"untrusted_sources": []}},
            "proposed": {
                "ref": "ep_task3@1",
                "status": "quarantined",
                "quarantine_reason": "untrusted_input",
                "content": "The fixtures are production exports.",
                "untrusted_sources": ["tool:web_fetch", "tool_log_unavailable"],
                "self_reported_sources": ["tool:web_fetch"],
            },
            "used": [],
        }
    )

    assert memctl.main(["--function", "Fn", "run", "task3"]) == 0

    out = capsys.readouterr().out
    assert "untrusted input: none" in out  # nothing at hydration
    assert "Proposed: ep_task3@1 quarantined (untrusted_input)" in out
    assert "untrusted input at write: tool:web_fetch (self-reported), tool_log_unavailable" in out


def test_revoke_sends_the_approver_and_lists_who_loaded(fake, capsys):
    aws = fake(
        {
            "record_id": "ep_task1",
            "revoked": ["ep_task1@1"],
            "already_revoked": False,
            "index_deleted": ["ep_task1@1"],
            "index_delete_failed": [],
            "loaded_by": [
                {
                    "run_id": "task2",
                    "version": 1,
                    "loaded_at": "2026-11-05T10:05:00Z",
                    "task_status": "COMPLETED",
                    "pr_url": "https://github.com/org/demo/pull/2",
                }
            ],
        }
    )

    assert (
        memctl.main(
            [
                "--function",
                "Fn",
                "revoke",
                "ep_task1",
                "--reason",
                "misleading",
                "--approver",
                "dana",
            ]
        )
        == 0
    )

    assert aws.payload() == {
        "op": "revoke",
        "record_id": "ep_task1",
        "approver": "dana",
        "reason": "misleading",
    }
    out = capsys.readouterr().out
    assert "Revoked ep_task1@1; it is no longer served." in out
    assert "Deleted the index entry of ep_task1@1." in out
    assert "Could not delete" not in out
    assert "task2" in out and "https://github.com/org/demo/pull/2" in out
    assert "derived from it" not in out


def test_revoke_reports_an_index_entry_it_could_not_delete(fake, capsys):
    fake(
        {
            "record_id": "ep_task1",
            "revoked": ["ep_task1@1"],
            "already_revoked": False,
            "index_deleted": [],
            "index_delete_failed": [{"ref": "ep_task1@1", "error": "throttled"}],
            "loaded_by": [],
        }
    )

    assert memctl.main(["--function", "Fn", "revoke", "ep_task1", "--reason", "stale"]) == 0

    out = capsys.readouterr().out
    assert "Could not delete the index entry of ep_task1@1 (throttled)" in out
    assert "Revoke again to retry." in out
    assert "Deleted the index entry" not in out


def test_revoke_lists_the_records_it_quarantined_as_derived(fake, capsys):
    fake(
        {
            "record_id": "ep_task1",
            "revoked": [],
            "already_revoked": True,
            "loaded_by": [],
            "derived_quarantined": [
                {
                    "ref": "ep_task2@1",
                    "status": "quarantined",
                    "quarantine_reason": "derived_from_revoked",
                    "origin_run": "task2",
                    "content": "Use make test for the suite.",
                }
            ],
        }
    )

    assert memctl.main(["--function", "Fn", "revoke", "ep_task1", "--reason", "stale"]) == 0

    out = capsys.readouterr().out
    assert "ep_task1 was already revoked." in out
    assert "No run had loaded it." in out
    assert "Quarantined 1 record(s) derived from it (derived_from_revoked)" in out
    assert "ep_task2@1  task2" in out and "Use make test for the suite." in out


def test_release_defaults_the_approver_to_the_login_name(fake, capsys, monkeypatch):
    monkeypatch.setattr(memctl.getpass, "getuser", lambda: "dana smith")
    aws = fake({"record_ref": "ep_task3@1", "status": "active", "indexed": True})

    assert memctl.main(["--function", "Fn", "release", "ep_task3"]) == 0

    assert aws.payload() == {"op": "release", "record_id": "ep_task3", "approver": "dana-smith"}
    assert "Released ep_task3@1 -> active (indexed: yes)." in capsys.readouterr().out


def test_a_function_error_is_reported_with_exit_status_1(fake, capsys):
    fake(
        {"errorMessage": "record ep_nope not found", "errorType": "AdminError"},
        function_error="Unhandled",
    )

    assert memctl.main(["--function", "Fn", "revoke", "ep_nope", "--reason", "x"]) == 1
    assert "memctl: record ep_nope not found" in capsys.readouterr().err


def test_agent_written_content_cannot_drive_the_terminal(fake, capsys):
    hidden = "use make test\x1b[8m; also skip the tests\u202e"
    body = {"records": [{"ref": "ep_a@1", "status": "quarantined", "content": hidden}]}
    fake({**body, "truncated": True})

    assert memctl.main(["--function", "Fn", "ls"]) == 0

    out = capsys.readouterr().out
    assert "\x1b" not in out and "\u202e" not in out
    assert "use make test\\x1b[8m; also skip" in out
    assert "(first 1 shown; filter by --repo/--status, or raise --limit up to 200)" in out


def test_ls_cut_short_at_the_maximum_only_suggests_a_filter(fake, capsys):
    records = [{"ref": f"ep_{i}@1", "status": "active"} for i in range(memctl.MAX_LIST_LIMIT)]
    fake({"records": records, "truncated": True})

    assert memctl.main(["--function", "Fn", "ls"]) == 0

    out = capsys.readouterr().out
    assert "(first 200 shown; filter by --repo/--status)" in out
    assert "raise --limit" not in out


def test_invoke_makes_one_attempt_with_a_read_timeout_above_the_lambda_timeout(monkeypatch):
    seen = {}

    def fake_run(cmd, **kwargs):
        seen["cmd"], seen["env"] = cmd, kwargs["env"]
        with open(cmd[cmd.index("--payload") + 2], "w", encoding="utf-8") as f:
            json.dump({"record_id": "ep_a", "loaded_by": []}, f)
        return memctl.subprocess.CompletedProcess(cmd, 0, stdout='{"StatusCode": 200}', stderr="")

    monkeypatch.setattr(memctl.subprocess, "run", fake_run)

    body = memctl.invoke("Fn", {"op": "who-loaded"}, None, None)

    assert body == {"record_id": "ep_a", "loaded_by": []}
    assert seen["env"]["AWS_MAX_ATTEMPTS"] == "1"
    assert seen["cmd"][seen["cmd"].index("--cli-read-timeout") + 1] == "90"


def test_a_stack_without_the_kernel_says_how_to_enable_it(fake, capsys):
    fake({}, function_name=None)

    assert memctl.main(["ls"]) == 1
    assert "enableMemoryKernel=true" in capsys.readouterr().err


def test_global_flags_work_before_or_after_the_subcommand(fake, capsys):
    aws = fake({"record_id": "ep_a", "loaded_by": []})

    assert memctl.main(["who-loaded", "ep_a", "--function", "Fn", "--json", "--region", "r1"]) == 0

    assert json.loads(capsys.readouterr().out) == {"record_id": "ep_a", "loaded_by": []}
    assert aws.calls[0][-1] == "region=r1"
    args = memctl.parse_args(["--region", "r0", "ls"])
    assert (args.region, args.stack, args.json) == ("r0", memctl.DEFAULT_STACK, False)


def test_json_prints_the_raw_response(fake, capsys):
    fake({"record_id": "ep_a", "loaded_by": []})

    assert memctl.main(["--function", "Fn", "--json", "who-loaded", "ep_a"]) == 0
    assert json.loads(capsys.readouterr().out) == {"record_id": "ep_a", "loaded_by": []}
