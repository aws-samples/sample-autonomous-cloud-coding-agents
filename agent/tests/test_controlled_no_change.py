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
            "what": f"Write {SPEC}",
            "reason": "— we don't delete tests to make CI green.",
        }
    ]
    assert declined_no_change_reason(denials, AGENT_TEXT) == (
        f"No change made: Write {SPEC} was denied "
        "(we don't delete tests to make CI green.). "
        "The reviewer denied deleting the spec, so I left it in place."
    )


def test_a_denial_without_a_reason_or_agent_text():
    assert declined_no_change_reason([{"what": "Edit `a/test_x.py`", "reason": ""}], "") == (
        "No change made: Edit `a/test_x.py` was denied."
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


def test_only_an_unshipped_success_that_stopped_at_the_refused_call_counts():
    result = AgentResult(
        status="success",
        result_text="Stopped.",
        denied_approvals=[{"what": "Bash `rm x`", "reason": "no", "tool_use_id": "t2"}],
        platform_blocks=[
            {"control": "platform policy", "rule": "r", "what": "Bash `rm`", "tool_use_id": "t1"}
        ],
        last_tool_use_id="t2",
    )

    def reason(
        r: AgentResult = result,
        status: str = "success",
        pr: str | None = None,
        changed: bool = False,
    ) -> str:
        return controlled_no_change_reason(r, overall_status=status, pr_url=pr, changed=changed)

    assert reason().startswith("No change made: Bash `rm x` was denied")
    assert reason(pr="https://x/pull/1") == ""
    assert reason(changed=True) == ""
    assert reason(status="error") == ""
    assert reason(AgentResult(status="success")) == ""
    held = controlled_no_change_reason(
        result, overall_status="success", pr_url=None, changed=False, needs_input=True
    )
    assert held == ""


def test_a_refusal_the_agent_went_on_from_is_not_why_it_stopped():
    # rm_slash alone refuses any `rm -rf /abs/path`: a run that carries such a
    # refusal and then gave up for another reason did not stop at it.
    blocks = [{"control": "platform policy", "rule": "rm_slash", "what": "Bash `rm -rf /tmp/x`"}]
    result = AgentResult(
        status="success",
        result_text="I could not work out the build, so I stopped.",
        platform_blocks=[{**blocks[0], "tool_use_id": "t1"}],
        last_tool_use_id="t9",
    )
    assert (
        controlled_no_change_reason(result, overall_status="success", pr_url=None, changed=False)
        == ""
    )
    result.last_tool_use_id = "t1"
    assert controlled_no_change_reason(
        result, overall_status="success", pr_url=None, changed=False
    ).startswith("No change made: the platform policy blocked Bash `rm -rf /tmp/x`")


def test_a_look_at_the_repository_after_the_refusal_is_still_stopping_there():
    # Seen on a deployed stack: after a denied Write the agent ran
    # `git status --porcelain` to confirm the tree was clean, and stopped.
    result = AgentResult(
        status="success",
        result_text="The file was not created.",
        denied_approvals=[{"what": "Write `docs/x.env`", "reason": "no", "tool_use_id": "t1"}],
        last_tool_use_id="t2",
        last_acting_tool_use_id="t1",
    )
    assert controlled_no_change_reason(
        result, overall_status="success", pr_url=None, changed=False
    ).startswith("No change made: Write `docs/x.env` was denied (no).")
    # It acted after the refusal (t3), then looked: the refusal is not why it stopped.
    result.last_acting_tool_use_id = "t3"
    result.last_tool_use_id = "t4"
    assert (
        controlled_no_change_reason(result, overall_status="success", pr_url=None, changed=False)
        == ""
    )


def test_a_refused_look_that_was_the_last_call_still_counts():
    # A Read that a rule refused is the last call, and an earlier call acted.
    result = AgentResult(
        status="success",
        result_text="Stopped.",
        denied_approvals=[{"what": "Read `secrets.txt`", "reason": "no", "tool_use_id": "t5"}],
        last_tool_use_id="t5",
        last_acting_tool_use_id="t2",
    )
    assert controlled_no_change_reason(
        result, overall_status="success", pr_url=None, changed=False
    ).startswith("No change made: Read `secrets.txt` was denied")


def test_an_orchestration_child_that_changed_nothing_still_fails():
    # The reconciler releases a child's dependents on COMPLETED alone, and they
    # would start from a branch without the child's change.
    result = AgentResult(
        status="success",
        denied_approvals=[{"what": "Bash `x`", "reason": "no", "tool_use_id": "t1"}],
        last_tool_use_id="t1",
    )
    reason = controlled_no_change_reason(
        result, overall_status="success", pr_url=None, changed=False, orchestrated=True
    )
    assert reason == ""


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
    assert not _workspace_changed(str(repo))
    (repo / "new.py").write_text("x")
    assert _workspace_changed(str(repo))
    _git(repo, "add", "new.py")
    _git(repo, "commit", "-q", "-m", "work")
    # Committed but never pushed: the work exists only in this container.
    assert _workspace_changed(str(repo))
    assert _workspace_changed(str(tmp_path / "missing"))


def _clone_on_task_branch(tmp_path):
    origin, repo = tmp_path / "origin.git", tmp_path / "repo"
    _git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    _git(tmp_path, "clone", "-q", str(origin), str(repo))
    _git(repo, "commit", "-q", "--allow-empty", "-m", "b")
    _git(repo, "push", "-q", "origin", "main")
    _git(repo, "checkout", "-qb", "bgagent/t")
    assert not _workspace_changed(str(repo))
    return repo


def test_a_commit_on_another_local_branch_is_a_change(tmp_path):
    repo = _clone_on_task_branch(tmp_path)
    _git(repo, "checkout", "-qb", "side")
    _git(repo, "commit", "-q", "--allow-empty", "-m", "work")
    _git(repo, "checkout", "-q", "bgagent/t")
    assert _workspace_changed(str(repo))


def test_a_commit_behind_a_detached_head_is_a_change(tmp_path):
    repo = _clone_on_task_branch(tmp_path)
    _git(repo, "checkout", "-q", "--detach")
    _git(repo, "commit", "-q", "--allow-empty", "-m", "work")
    assert _workspace_changed(str(repo))


def test_a_detached_commit_left_behind_by_switching_back_is_a_change(tmp_path):
    # The commit is on no branch and not on HEAD: only the reflog still has it.
    repo = _clone_on_task_branch(tmp_path)
    _git(repo, "checkout", "-q", "--detach")
    _git(repo, "commit", "-q", "--allow-empty", "-m", "work")
    _git(repo, "checkout", "-q", "bgagent/t")
    assert _workspace_changed(str(repo))


def test_a_change_in_a_linked_worktree_is_a_change(tmp_path):
    repo = _clone_on_task_branch(tmp_path)
    linked = tmp_path / "linked"
    _git(repo, "worktree", "add", "-q", "--detach", str(linked), "origin/main")
    assert not _workspace_changed(str(repo))
    (linked / "new.py").write_text("x")
    assert _workspace_changed(str(repo))


def test_a_commit_in_a_linked_worktree_is_a_change(tmp_path):
    repo = _clone_on_task_branch(tmp_path)
    linked = tmp_path / "linked"
    _git(repo, "worktree", "add", "-q", "--detach", str(linked), "origin/main")
    _git(linked, "commit", "-q", "--allow-empty", "-m", "work")
    assert _workspace_changed(str(repo))


def test_a_linked_worktree_git_cannot_read_is_a_change(tmp_path):
    repo = _clone_on_task_branch(tmp_path)
    linked = tmp_path / "linked"
    _git(repo, "worktree", "add", "-q", "--detach", str(linked), "origin/main")
    (linked / ".git").write_text("gitdir: /nonexistent\n")
    assert _workspace_changed(str(repo))


def test_a_stash_is_a_change(tmp_path):
    repo = _clone_on_task_branch(tmp_path)
    (repo / "new.py").write_text("x")
    _git(repo, "stash", "-q", "-u")
    assert _workspace_changed(str(repo))


def test_the_engine_keeps_denials_after_the_turn_queue_is_drained():
    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    engine.queue_denial_injection(request_id="r1", reason="no", decided_at=None, what="Allow x?")
    assert engine.drain_denial_injections()
    assert engine.denied_approvals == [
        {"request_id": "r1", "reason": "no", "what": "Allow x?", "tool_use_id": ""}
    ]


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
    assert block["tool_use_id"] == "t1"


def test_an_allowed_tool_records_nothing():
    from hooks import pre_tool_use_hook

    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    asyncio.run(
        pre_tool_use_hook(_hook_input("Read", {"file_path": "src/a.py"}), "t2", {}, engine=engine)
    )
    assert engine.platform_blocks == []


# What the connection strings below hold between the ":" and the "@".
HIDDEN = "Sup3rS3cretPassw0rdValue"


def test_a_blocked_command_is_screened_before_it_is_cut():
    from hooks import _blocked_action

    # The cut at 80 characters lands inside the password: cut first, the
    # connection string is no longer whole and its first half stays.
    command = f"{'x' * 50} psql postgres://admin:{HIDDEN}@db.internal/app"
    what = _blocked_action("Bash", {"command": command})
    assert HIDDEN[:8] not in what
    assert "psql [REDACTED-" in what


def test_the_agents_sentence_in_a_no_change_reason_is_screened():
    text = f"I could not reach postgres://admin:{HIDDEN}@db.internal/app, so I stopped."
    blocks = [{"control": "platform policy", "rule": "r", "what": "Bash `x`"}]
    denials = [{"what": "Allow x?", "reason": "no"}]
    for reason in (
        blocked_no_change_reason(blocks, text),
        declined_no_change_reason(denials, text),
    ):
        assert HIDDEN not in reason
        assert "[REDACTED-CONNECTION_STRING]" in reason


def test_the_agents_sentence_is_screened_before_it_is_cut():
    text = f"{'word ' * 54}postgres://admin:{HIDDEN}@db.internal/app done."
    reason = blocked_no_change_reason([{"control": "c", "rule": "r", "what": "x"}], text)
    assert HIDDEN[:6] not in reason


def test_a_repeat_of_an_unanswered_approval_is_not_a_platform_block():
    from hooks import pre_tool_use_hook
    from policy import _sha256_tool_input

    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    tool_input = {"command": "git push --force origin feature"}
    engine.recent_decisions.record("Bash", _sha256_tool_input(tool_input), "TIMED_OUT", "")
    result = asyncio.run(
        pre_tool_use_hook(_hook_input("Bash", tool_input), "t3", {}, engine=engine)
    )
    assert result["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert engine.platform_blocks == []
