"""The Linear and Jira status calls of the pipeline: a failure is logged and the task goes on."""

from __future__ import annotations

import ast
import inspect
from unittest.mock import patch

import pytest

import pipeline
from linear_reactions import react_task_started

_STATUS_CALLS = {
    "react_task_started",
    "react_task_finished",
    "comment_task_started",
    "transition_task_started",
    "transition_pr_opened",
}


@pytest.mark.parametrize(
    "reply",
    [
        pytest.param({"reactionCreate": {"success": False, "reaction": None}}, id="null reaction"),
        pytest.param({"reactionCreate": None}, id="null reactionCreate"),
        pytest.param({"reactionCreate": {}}, id="empty reactionCreate"),
        pytest.param({"other": 1}, id="no reactionCreate"),
    ],
)
def test_a_reply_without_a_reaction_yields_no_reaction_id(reply):
    with (
        patch("linear_reactions._graphql", return_value=reply),
        patch("linear_reactions._sweep_stale_reactions_safe"),
    ):
        assert react_task_started("linear", {"linear_issue_id": "X"}) is None


def test_a_status_call_that_raises_is_logged_and_the_task_goes_on(capfd):
    def post_reaction(*args, **kwargs):
        raise RuntimeError("no answer")

    def echo(*args, **kwargs):
        return args, kwargs

    assert pipeline._advisory(post_reaction, "linear", success=True) is None
    logged = capfd.readouterr().out
    assert (
        "WARN post_reaction failed; it does not decide the task: RuntimeError: no answer" in logged
    )

    assert pipeline._advisory(echo, "jira", success=True) == (("jira",), {"success": True})


def test_every_channel_status_call_of_the_pipeline_goes_through_the_guard():
    # ponytail: read from the source, not seen in a run: a call made through its module
    # (`linear_reactions.react_task_finished()`) or under another name passes unseen.
    # Upgrade: run `run_task` with each call raising, in the harness of test_run_task.py.
    called, guarded = set(), set()
    for node in ast.walk(ast.parse(inspect.getsource(pipeline))):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            called.add(node.func.id)
            if node.func.id == "_advisory":
                guarded.add(ast.unparse(node.args[0]))

    assert called & _STATUS_CALLS == set()
    assert guarded == _STATUS_CALLS
