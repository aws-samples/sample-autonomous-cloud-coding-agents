"""No test function of the agent checks nothing.

A test function that holds no check fails only when the code it calls raises: what that
code returns or leaves behind is not looked at. ruff has no rule for it. This reads every
test module with ``ast`` and fails on a test function that holds no ``assert``, no pytest
check such as ``pytest.raises`` and no mock assertion, and that calls no function of its
module that holds one. The tests whose point is that a call does not raise are recorded
by name.
"""

import ast
from collections.abc import Iterator
from pathlib import Path

import pytest

_AGENT = Path(__file__).resolve().parents[1]

# ponytail: only ``raises`` has a probe below. Another name can leave the set unnoticed
# for as long as no test of the tree rests on it: give it a probe when that matters.
_PYTEST_CHECKS = {"raises", "warns", "fail", "deprecated_call"}

# The tests whose point is that a call does not raise, by module. Held both ways: a test
# function that checks nothing fails the test of the tree unless it is listed here, and
# so does an entry whose test is gone or asserts by now.
_DOES_NOT_RAISE = {
    "tests/test_jira_reactions.py": {
        "TestFailureIsSwallowed.test_http_500_does_not_raise",
        "TestFailureIsSwallowed.test_request_exception_does_not_raise",
        "TestTransitionFailureIsSwallowed.test_post_500_does_not_raise",
    },
    "tests/test_linear_reactions.py": {
        "TestFailureIsSwallowed.test_http_error_does_not_raise",
        "TestFailureIsSwallowed.test_request_exception_does_not_raise",
        "TestFailureIsSwallowed.test_graphql_errors_do_not_raise",
    },
    "tests/test_memory.py": {
        "TestValidateRepo.test_valid_simple",
        "TestValidateRepo.test_valid_with_dots_and_dashes",
        "TestValidateRepo.test_valid_with_underscores",
        "TestValidateActor.test_valid_repo",
        "TestValidateActor.test_valid_user_namespace",
    },
    "tests/test_policy_three_outcome.py": {
        "TestLoadTimeValidation.test_blueprint_soft_timeout_sub_120s_emits_warn",
    },
    "tests/test_repo.py": {
        "TestCloneWorkspaceGuards.test_assert_root_passes_when_git_dir_present",
    },
    "tests/test_server.py": {
        "test_debug_cw_write_blocking_no_log_group_is_noop",
        "TestInvocationParamContract.test_extracted_params_unpack_into_background_signature",
        "TestHookBudgetContract.test_the_shipped_contract_satisfies_its_own_invariant",
    },
}


def _checks(function: ast.AST, checking: set[str]) -> bool:
    """Whether ``function`` holds a check at any depth.

    A check is an ``assert``, an attribute named as a pytest check or as a mock assertion
    (``assert_called_once``), or a call of a function named in ``checking``.
    """
    return any(
        isinstance(node, ast.Assert)
        or (
            isinstance(node, ast.Attribute)
            and (node.attr in _PYTEST_CHECKS or node.attr.startswith("assert_"))
        )
        # ``helper()`` is called through a name, ``self.helper()`` through an attribute.
        or (
            isinstance(node, ast.Call)
            and getattr(node.func, "attr", getattr(node.func, "id", None)) in checking
        )
        for node in ast.walk(function)
    )


def _functions(
    body: list[ast.stmt], prefix: str = ""
) -> Iterator[tuple[str, ast.FunctionDef | ast.AsyncFunctionDef]]:
    """The functions of a module ``body`` and of its classes, with their qualified names."""
    # ponytail: a test defined under an ``if`` or ``try`` is not read. Upgrade: read their bodies.
    for node in body:
        if isinstance(node, ast.ClassDef):
            yield from _functions(node.body, f"{prefix}{node.name}.")
        elif isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            yield f"{prefix}{node.name}", node


def _unchecked(source: str) -> tuple[int, list[str]]:
    """How many test functions ``source`` holds, and those that check nothing.

    Such a function, listed by its qualified name, holds no check and calls no function of
    the module that holds one.
    """
    functions = list(_functions(ast.parse(source).body))
    # ponytail: a called function is found by its bare name, and only a check it holds
    # itself counts. ``x.write()`` counts when a function ``write`` of the module asserts,
    # and a test that checks only through a helper of a helper is listed. Upgrade: resolve
    # each call to the function it runs, and follow that function's calls.
    checking = {node.name for _, node in functions if _checks(node, set())}
    tests = [(name, node) for name, node in functions if node.name.startswith("test_")]
    return len(tests), [name for name, node in tests if not _checks(node, checking)]


@pytest.mark.parametrize(
    ("source", "unchecked"),
    [
        pytest.param("def test_x():\n    run()\n", ["test_x"], id="a call alone"),
        pytest.param(
            "class TestX:\n    def run(self):\n        pass\n\n"
            "    def test_y(self):\n        self.run()\n",
            ["TestX.test_y"],
            id="in a class",
        ),
        pytest.param("async def test_x():\n    await run()\n", ["test_x"], id="async"),
        pytest.param("def test_x():\n    assert run()\n", [], id="an assert"),
        pytest.param(
            "def test_x():\n    with pytest.raises(ValueError):\n        run()\n",
            [],
            id="pytest.raises",
        ),
        pytest.param(
            "def test_x(mock):\n    run(mock)\n    mock.assert_called_once()\n",
            [],
            id="a mock assertion",
        ),
        pytest.param(
            "def _same(a, b):\n    assert a == b\n\n\ndef test_x():\n    _same(run(), 1)\n",
            [],
            id="a helper of the module that asserts",
        ),
    ],
)
def test_a_test_function_is_listed_unless_it_holds_a_check(
    source: str, unchecked: list[str]
) -> None:
    assert _unchecked(source) == (1, unchecked)


# Shown red: an assert added to a recorded test (seeded locally on 704d9d10, 2026-12-16)
def test_every_test_function_of_the_tree_holds_a_check() -> None:
    read = 0
    found: set[str] = set()
    paths = sorted(_AGENT.glob("tests*/**/test_*.py"))
    assert {path.relative_to(_AGENT).parts[0] for path in paths} == {"tests", "tests_emulator"}
    for path in paths:
        module = path.relative_to(_AGENT).as_posix()
        count, names = _unchecked(path.read_text(encoding="utf-8"))
        read += count
        found |= {f"{module}::{name}" for name in names}
    assert read > 1000, f"{read} test functions found under {_AGENT}: the tree was not read"
    recorded = {f"{module}::{name}" for module, names in _DOES_NOT_RAISE.items() for name in names}
    unchecked = sorted(found - recorded)
    assert unchecked == [], (
        f"These test functions check nothing: {unchecked}. Assert on what the call returns "
        "or changes. Only when the point of the test is that the call does not raise, add "
        "its name to _DOES_NOT_RAISE."
    )
    stale = sorted(recorded - found)
    assert stale == [], (
        f"These entries of _DOES_NOT_RAISE name no test function that checks nothing: {stale}. "
        "The test is gone or renamed, or asserts by now: remove the entry."
    )
