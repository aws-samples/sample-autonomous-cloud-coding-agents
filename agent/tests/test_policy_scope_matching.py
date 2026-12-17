"""What a ``write_path:`` and a ``bash_pattern:`` pre-approval scope cover.

A ``write_path:`` scope covers the paths its glob names that have no ``..``
segment. A ``bash_pattern:`` scope covers one command that its glob names. Any
other call is judged by the soft rules, like a call without a scope.

The calls go through ``PolicyEngine.evaluate_tool_use`` with the rules shipped
in ``agent/policies/``: without cedarpy ``policy`` does not import and every
test here fails.
"""

import pytest

from policy import Outcome, PolicyDecision, PolicyEngine

_PRE_APPROVED = "Pre-approved by allowlist"
_PUSH = "git push --force origin main"


def _decide(scope: str, tool: str, target: str) -> PolicyDecision:
    engine = PolicyEngine(task_type="new_task", repo="owner/repo", initial_approvals=[scope])
    key = {"Bash": "command", "NotebookEdit": "notebook_path"}.get(tool, "file_path")
    return engine.evaluate_tool_use(tool, {key: target})


# Shown red: `..` rule skipped for NotebookEdit (seeded locally on fb945deb + dd187fed, 2026-12-16)
@pytest.mark.parametrize("tool", ["Write", "Edit", "NotebookEdit"])
@pytest.mark.parametrize(
    ("path", "rule_id"),
    [
        ("docs/../.env", "write_env_files"),
        ("docs/guides/../../.aws/credentials", "write_credentials"),
    ],
)
def test_write_path_scope_leaves_a_path_with_a_parent_segment_to_the_rules(
    tool: str, path: str, rule_id: str
) -> None:
    decision = _decide("write_path:docs/*", tool, path)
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


@pytest.mark.parametrize(
    ("glob", "command"),
    [
        pytest.param("pytest*", f"pytest=1 {_PUSH}", id="NAME=value"),
        pytest.param("pytest*", f"pytest+=1 {_PUSH}", id="NAME+=value"),
        pytest.param("pytest*", f"pytest[0]=1 {_PUSH}", id="NAME[0]=value"),
        pytest.param("?pytest*", f" pytest=1 {_PUSH}", id="NAME=value after a blank"),
        # In a glob `[` opens a character class, so this glob begins with no assignment.
        pytest.param("python[23]*", f"python3=1 {_PUSH}", id="a glob with a character class"),
        pytest.param(
            "PY*PATH=src pytest*",
            f"PY=1 {_PUSH} PATH=src pytest",
            id="a glob with a wildcard in the variable name",
        ),
        pytest.param("CI=* npm test*", f"CI=1 {_PUSH} npm test", id="wildcard assignment value"),
        pytest.param("CI=1 pytest*", f"CI=1 pytest=1 {_PUSH}", id="one more than its glob has"),
        pytest.param(
            "AWS_PROFILE=dev terraform apply*",
            f"AWS_PROFILE=dev terraform apply; {_PUSH}",
            id="the assignment of its glob, then another command",
        ),
    ],
)
def test_bash_pattern_scope_leaves_a_line_that_begins_with_an_assignment_to_the_rules(
    glob: str, command: str
) -> None:
    decision = _decide(f"bash_pattern:{glob}", "Bash", command)
    assert decision.outcome == Outcome.REQUIRE_APPROVAL, decision
    assert "force_push_any" in decision.matching_rule_ids


def test_bash_pattern_scope_covers_a_leading_assignment_only_on_a_line_its_glob_matches() -> None:
    # The glob that spells out an assignment does not match this line; the other one does.
    engine = PolicyEngine(
        task_type="new_task",
        repo="owner/repo",
        initial_approvals=["bash_pattern:pytest*", "bash_pattern:CI=1 make*"],
    )
    decision = engine.evaluate_tool_use("Bash", {"command": f"pytest=1 {_PUSH}"})
    assert decision.outcome == Outcome.REQUIRE_APPROVAL, decision
    assert "force_push_any" in decision.matching_rule_ids


@pytest.mark.parametrize(
    ("glob", "command"),
    [
        pytest.param("pytest*", "pytest --maxfail=1 -k a=b", id="an = in an argument"),
        pytest.param(
            "AWS_PROFILE=dev terraform apply*",
            "AWS_PROFILE=dev terraform apply -auto-approve",
            id="a glob that begins with NAME=",
        ),
        pytest.param(
            "PYTHONPATH+=:src pytest*",
            "PYTHONPATH+=:src pytest -q",
            id="a glob that begins with NAME+=",
        ),
        pytest.param(
            "*git push --force*",
            "GIT_TRACE=1 git push --force origin feature/login",
            id="a glob that begins with *",
        ),
    ],
)
def test_bash_pattern_scope_pre_approves_a_line_whose_first_word_its_glob_names(
    glob: str, command: str
) -> None:
    decision = _decide(f"bash_pattern:{glob}", "Bash", command)
    assert decision.outcome == Outcome.ALLOW, decision
    assert decision.reason == _PRE_APPROVED
