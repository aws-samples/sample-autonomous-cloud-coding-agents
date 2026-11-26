"""A coding task that changes nothing because a person or a platform control stopped it.

Seen live: a reviewer denied deleting an existing test, the agent correctly changed
nothing and finished, and the delivery gate failed the task as deliverable=lost with
an "I could not finish" error. The same happened when a policy blocked a write the
agent then (correctly) did not work around.
"""

from __future__ import annotations

import asyncio
import subprocess

from models import AgentResult
from pipeline import (
    _apply_delivery_gate,
    _workspace_changed,
    blocked_no_change_reason,
    controlled_no_change_reason,
    declined_no_change_reason,
)
from policy import PolicyEngine

SPEC = "`e2e/cypress/integration/transfer_spec.js`"
AGENT_TEXT = "The reviewer denied deleting the spec, so I left it in place. I did not try again."


def _gate(no_change_reason: str, *, commit_landed: bool = False) -> tuple[str, str | None]:
    return _apply_delivery_gate(
        "success",
        None,
        workflow_read_only=False,
        artifact_workflow=False,
        needs_input=False,
        ensure_pr_strategy="create",
        pr_url=None,
        commit_landed=commit_landed,
        no_change_reason=no_change_reason,
    )


def test_no_denials_means_no_reason():
    assert declined_no_change_reason([], "anything") == ""


def test_a_denial_names_what_was_denied_why_and_what_the_agent_did():
    denials = [
        {
            "request_id": "r1",
            "what": f"Allow rewriting the existing test {SPEC} (1 line(s))? "
            "[Soft-deny: modify_existing_test]",
            "reason": "— we don't delete tests to make CI green.",
        }
    ]
    assert declined_no_change_reason(denials, AGENT_TEXT) == (
        f"No change made: rewriting the existing test {SPEC} was denied "
        "(we don't delete tests to make CI green.). "
        "The reviewer denied deleting the spec, so I left it in place."
    )


def test_an_edit_question_without_a_reason_or_agent_text():
    what = (
        "Allow changing the existing test `a/test_x.py`? (replaces 2 line(s) with 2) [Soft-deny: x]"
    )
    assert declined_no_change_reason([{"what": what, "reason": ""}], "") == (
        "No change made: changing the existing test `a/test_x.py` was denied."
    )


def test_a_block_names_the_control_what_and_rule():
    blocks = [
        {"control": "platform policy", "rule": "write_git_internals", "what": "Write `.git/config`"}
    ]
    assert blocked_no_change_reason(blocks, "I left the git config alone. Nothing else.") == (
        "No change made: the platform policy blocked Write `.git/config` (write_git_internals). "
        "I left the git config alone."
    )
    assert blocked_no_change_reason([], "x") == ""


def test_a_denial_wins_over_a_block_and_only_an_unshipped_success_counts():
    result = AgentResult(
        status="success",
        result_text="Stopped.",
        denied_approvals=[{"what": "Allow deleting `x`?", "reason": "no"}],
        platform_blocks=[{"control": "platform policy", "rule": "r", "what": "Bash `rm`"}],
    )

    def reason(
        r: AgentResult = result,
        status: str = "success",
        pr: str | None = None,
        changed: bool = False,
    ) -> str:
        return controlled_no_change_reason(r, overall_status=status, pr_url=pr, changed=changed)

    assert reason().startswith("No change made: deleting `x` was denied")
    assert reason(pr="https://x/pull/1") == ""
    assert reason(changed=True) == ""
    assert reason(status="error") == ""
    assert reason(AgentResult(status="success")) == ""
    held = controlled_no_change_reason(
        result, overall_status="success", pr_url=None, changed=False, needs_input=True
    )
    assert held == ""


def test_the_delivery_gate_lets_a_controlled_no_change_complete():
    assert _gate("No change made: …") == ("success", None)
    status, error = _gate("")
    assert status == "error" and "deliverable=lost" in (error or "")
    # A commit that reached the branch is still a lost PR, whatever the reason.
    assert _gate("No change made: …", commit_landed=True)[0] == "error"


def _git(repo, *args: str) -> None:
    identity = ["-c", "user.name=t", "-c", "user.email=t@e"]
    subprocess.run(["git", *identity, *args], cwd=repo, check=True, capture_output=True)


def test_work_left_in_the_clone_is_a_change(tmp_path):
    origin, repo = tmp_path / "origin.git", tmp_path / "repo"
    _git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    _git(tmp_path, "clone", "-q", str(origin), str(repo))
    _git(repo, "commit", "-q", "--allow-empty", "-m", "b")
    _git(repo, "push", "-q", "origin", "main")
    _git(repo, "checkout", "-qb", "bgagent/t")
    assert not _workspace_changed(str(repo), "main")
    (repo / "new.py").write_text("x")
    assert _workspace_changed(str(repo), "main")
    _git(repo, "add", "new.py")
    _git(repo, "commit", "-q", "-m", "work")
    # Committed but never pushed: the work exists only in this container.
    assert _workspace_changed(str(repo), "main")
    assert _workspace_changed(str(tmp_path / "missing"), "main")


def test_the_engine_keeps_denials_after_the_turn_queue_is_drained():
    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    engine.queue_denial_injection(request_id="r1", reason="no", decided_at=None, what="Allow x?")
    assert engine.drain_denial_injections()
    assert engine.denied_approvals == [{"request_id": "r1", "reason": "no", "what": "Allow x?"}]


def _hook_input(tool_name: str, tool_input: dict) -> dict:
    return {
        "hook_event_name": "PreToolUse",
        "tool_name": tool_name,
        "tool_input": tool_input,
        "tool_use_id": "t1",
        "session_id": "s",
        "transcript_path": "/tmp/t",
        "cwd": "/workspace",
    }


def test_a_hard_deny_in_the_pre_tool_use_hook_is_recorded():
    from hooks import pre_tool_use_hook

    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    hook_input = _hook_input("Write", {"file_path": ".git/config", "content": "x"})
    result = asyncio.run(pre_tool_use_hook(hook_input, "t1", {}, engine=engine))
    assert result["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert len(engine.platform_blocks) == 1
    block = engine.platform_blocks[0]
    assert block["control"] == "platform policy"
    assert "write_git_internals" in block["rule"]
    assert block["what"] == "Write `.git/config`"


def test_an_allowed_tool_records_nothing():
    from hooks import pre_tool_use_hook

    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    asyncio.run(
        pre_tool_use_hook(_hook_input("Read", {"file_path": "src/a.py"}), "t2", {}, engine=engine)
    )
    assert engine.platform_blocks == []
