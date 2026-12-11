"""What a ``write_path:`` and a ``bash_pattern:`` pre-approval scope cover.

A ``write_path:`` scope covers the paths its glob names that have no ``..``
segment. A ``bash_pattern:`` scope covers one command that its glob names. Any
other call is judged by the soft rules, like a call without a scope.

The calls go through ``PolicyEngine.evaluate_tool_use`` with the rules shipped
in ``agent/policies/``: without cedarpy the engine denies them and every test
here fails.
"""

import pytest

from policy import Outcome, PolicyDecision, PolicyEngine

_PRE_APPROVED = "Pre-approved by allowlist"
_PUSH = "git push --force origin main"


def _decide(scope: str, tool: str, target: str) -> PolicyDecision:
    engine = PolicyEngine(task_type="new_task", repo="owner/repo", initial_approvals=[scope])
    key = "command" if tool == "Bash" else "file_path"
    return engine.evaluate_tool_use(tool, {key: target})


@pytest.mark.parametrize(
    ("path", "rule_id"),
    [
        ("docs/../.env", "write_env_files"),
        ("docs/guides/../../.aws/credentials", "write_credentials"),
    ],
)
def test_write_path_scope_leaves_a_path_with_a_parent_segment_to_the_rules(
    path: str, rule_id: str
) -> None:
    decision = _decide("write_path:docs/*", "Write", path)
    assert decision.outcome == Outcome.REQUIRE_APPROVAL, decision
    assert rule_id in decision.matching_rule_ids


@pytest.mark.parametrize(
    "path",
    [
        pytest.param("docs/.env", id="a file in the directory"),
        pytest.param("docs/v1..v2/.env", id="two dots inside a name"),
    ],
)
def test_write_path_scope_pre_approves_a_path_under_its_directory(path: str) -> None:
    # Without the scope the rule for `.env` files asks about these paths.
    decision = _decide("write_path:docs/*", "Write", path)
    assert decision.outcome == Outcome.ALLOW, decision
    assert decision.reason == _PRE_APPROVED


@pytest.mark.parametrize(
    "command",
    [
        pytest.param(f"npm test; {_PUSH}", id="after a semicolon"),
        pytest.param(f"npm test && {_PUSH}", id="after &&"),
        pytest.param(f"npm test || {_PUSH}", id="after ||"),
        pytest.param(f"npm test & {_PUSH}", id="after a background job"),
        pytest.param(f"npm test | {_PUSH}", id="after a pipe"),
        pytest.param(f"npm test\n{_PUSH}", id="on a second line"),
        pytest.param(f"npm test $({_PUSH})", id="in a command substitution"),
        pytest.param(f"npm test `{_PUSH}`", id="in backticks"),
        pytest.param(f"npm test <({_PUSH})", id="in an input process substitution"),
        pytest.param(f"npm test >({_PUSH})", id="in an output process substitution"),
        # A backslash makes the `>` or `<` an argument, so the `&` ends the command.
        pytest.param(f"npm test \\>& {_PUSH}", id="after an & that follows an escaped >"),
        pytest.param(f"npm test \\<& {_PUSH}", id="after an & that follows an escaped <"),
    ],
)
def test_bash_pattern_scope_leaves_a_line_with_another_command_to_the_rules(command: str) -> None:
    decision = _decide("bash_pattern:npm test*", "Bash", command)
    assert decision.outcome == Outcome.REQUIRE_APPROVAL, decision
    assert "force_push_any" in decision.matching_rule_ids


@pytest.mark.parametrize(
    "redirection",
    [
        pytest.param("", id="none"),
        pytest.param(" 2>&1", id="stderr to stdout"),
        pytest.param(" > push.log", id="stdout to a file"),
        pytest.param(" &> push.log", id="both to a file"),
    ],
)
def test_bash_pattern_scope_pre_approves_one_command_with_its_redirections(
    redirection: str,
) -> None:
    command = "git push --force origin feature/login" + redirection
    decision = _decide("bash_pattern:git push --force*", "Bash", command)
    assert decision.outcome == Outcome.ALLOW, decision
    assert decision.reason == _PRE_APPROVED
