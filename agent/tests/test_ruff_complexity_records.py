"""No function above the complexity ceiling has more paths than its comment records.

ruff ``C901`` fails the lint on a function with a cyclomatic complexity above 15
(``max-complexity`` in ``pyproject.toml``). A function that was above the ceiling
when it was set carries ``# noqa: C901 -- <value> ...`` on its ``def`` line, and the
first number is the record: the value the function must not exceed. The comment
switches the rule off for that function, so nothing else compares the two numbers.
This lints with the comments ignored and holds each function ruff reports to the
record on its line.
"""

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

_AGENT = Path(__file__).resolve().parents[1]

# The body of a function with a complexity of 17: 16 branches.
_BRANCHES = "".join(f"    if x == {n}:\n        return {n}\n" for n in range(16))


def _grown(*paths: str) -> tuple[int, list[str]]:
    """Lint ``paths`` (none: the agent directory) for ``C901`` alone.

    Returns how many functions ruff reported, and a line for each whose value is not
    at or below the record on its ``def`` line.
    """
    done = subprocess.run(
        [
            sys.executable,
            "-m",
            "ruff",
            "check",
            "--config",
            "pyproject.toml",
            "--no-cache",
            "--ignore-noqa",
            "--select",
            "C901",
            "--output-format",
            "json",
            "--exit-zero",  # a finding is an answer here; only a run that failed exits non-zero
            *paths,
        ],
        cwd=_AGENT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    reported = json.loads(done.stdout)
    grown = []
    for found in reported:
        row = found["location"]["row"]
        line = Path(found["filename"]).read_text(encoding="utf-8").split("\n")[row - 1]
        now = re.search(r"is too complex \((\d+) > ", found["message"])
        recorded = re.search(r"noqa: C901 -- (\d+)", line)
        # A message or a comment without a number fails the comparison as well.
        if not (now and recorded and int(now[1]) <= int(recorded[1])):
            grown.append(
                f"{found['filename']}:{row} {found['message']}. "
                f"Recorded: {recorded[1] if recorded else 'nothing'}."
            )
    return len(reported), grown


@pytest.mark.parametrize(
    # The comment on the ``def`` line, and the record the function is listed with (None:
    # it is not listed).
    ("comment", "recorded"),
    [
        pytest.param("# noqa: C901 -- 16 when the ceiling was set", "16", id="above its record"),
        pytest.param("# noqa: C901 -- 17 when the ceiling was set", None, id="at its record"),
        pytest.param("# noqa: C901 -- 18 when the ceiling was set", None, id="below its record"),
        pytest.param("# noqa: C901", "nothing", id="no record"),
    ],
)
def test_a_function_is_listed_unless_its_comment_records_its_value_or_more(
    tmp_path: Path, comment: str, recorded: str | None
) -> None:
    planted = tmp_path / "planted.py"
    planted.write_text(f"def planted(x):  {comment}\n{_BRANCHES}    return x\n", encoding="utf-8")
    listed = [f"{planted}:1 `planted` is too complex (17 > 15). Recorded: {recorded}."]
    assert _grown(str(planted)) == (1, listed if recorded else [])


def test_no_function_of_the_tree_is_above_its_record() -> None:
    reported, grown = _grown()
    assert grown == [], (
        "A function has more paths than the number after `# noqa: C901 -- ` on its line, or "
        "carries no such number. Move the new branch into a helper: do not raise the number, "
        "and do not add the comment to new code."
    )
    assert reported, (
        "ruff reported no function above the ceiling, so nothing was compared. Once no "
        "function carries the comment, this file can go."
    )
