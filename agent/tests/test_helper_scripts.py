"""The two Python programs in the repository's ``scripts/`` directory.

``orchestration_debug.py`` prints the rows that ``orchestration-debug.sh`` reads from
the orchestration table; ``linear_epic.py`` creates a test epic in Linear. Neither is
part of a package, and nothing else in the build runs them. The first is run as the
program it is. The second is loaded from its path, and the test that runs a command
replaces the one function that calls Linear: no test sends a request or needs a token.
"""

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

_SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"


def _orchestration_debug(mode, items) -> str:
    """What ``orchestration_debug.py <mode>`` prints for the items of a table read."""
    run = subprocess.run(
        [sys.executable, str(_SCRIPTS / "orchestration_debug.py"), mode],
        input=json.dumps({"Items": items}),
        capture_output=True,
        text=True,
        check=False,
    )
    assert run.returncode == 0, run.stderr
    return run.stdout


def test_rows_mode_prints_an_orchestration_and_keeps_the_secret_arn_out():
    out = _orchestration_debug(
        "rows",
        [
            {
                "sub_issue_id": {"S": "b-uuid"},
                "display_id": {"S": "ENG-3"},
                "child_status": {"S": "failed"},
                "depends_on": {"L": [{"S": "a-uuid"}]},
                "child_task_id": {"S": "task-9"},
            },
            {
                "sub_issue_id": {"S": "#meta"},
                # The name this attribute had before `parent_issue_ref`.
                "parent_linear_issue_id": {"S": "ENG-1"},
                "repo": {"S": "owner/repo"},
                "child_count": {"N": "2"},
                "platform_user_id": {"S": "user-1"},
                "linear_oauth_secret_arn": {
                    "S": "arn:aws:secretsmanager:us-east-1:123456789012:secret:linear"
                },
            },
            {
                "sub_issue_id": {"S": "a-uuid"},
                # The name this attribute had before `display_id`.
                "linear_identifier": {"S": "ENG-2"},
                "child_status": {"S": "succeeded"},
            },
        ],
    )

    assert out.splitlines() == [
        "  PARENT  issue=ENG-1  repo=owner/repo  children=2",
        "          release_ctx: user=user-1  oauth=yes",
        "  ENG-2      succeeded   deps=[]  task=-",
        "  ENG-3      FAILED      deps=['a-uuid']  task=task-9",
    ]


def test_list_mode_says_so_when_no_orchestration_exists():
    assert _orchestration_debug("list", []).startswith("  (none")


@pytest.fixture
def linear_epic(monkeypatch):
    """``linear_epic.py`` as a module."""
    # No scripts/__pycache__/: the root .dockerignore does not exclude it, and a file that
    # appears there changes the image hash under the CDK suite, which runs at the same time.
    monkeypatch.setattr(sys, "dont_write_bytecode", True)
    spec = importlib.util.spec_from_file_location("linear_epic", _SCRIPTS / "linear_epic.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ponytail: `create-epic` is the one command run here. `trigger`, `inspect` and `teardown`
# have no test: record what they send the same way when one of them changes.
def test_create_epic_puts_the_children_under_the_parent_and_a_dependency_blocks_its_dependent(
    linear_epic, monkeypatch, tmp_path
):
    sent = []

    def gql(query, variables):
        sent.append((query, variables))
        if "issueCreate" in query:
            title = variables["i"]["title"]
            return {"issueCreate": {"issue": {"id": f"id-{title}", "identifier": title}}}
        return {}

    monkeypatch.setattr(linear_epic, "gql", gql)
    spec = tmp_path / "spec.json"
    spec.write_text(
        json.dumps(
            {
                "title": "epic",
                "nodes": [
                    {"key": "B", "title": "blocked", "depends_on": ["A"]},
                    {"key": "A", "title": "blocker"},
                ],
            }
        ),
        encoding="utf-8",
    )
    command = ["create-epic", "--spec", str(spec), "--team", "team-1", "--project", "project-1"]
    monkeypatch.setattr(sys, "argv", ["linear_epic.py", *command])

    linear_epic.main()

    created = [variables["i"] for query, variables in sent if "issueCreate" in query]
    assert [(issue["title"], issue.get("parentId")) for issue in created] == [
        ("epic", None),
        ("blocked", "id-epic"),
        ("blocker", "id-epic"),
    ]
    relations = [variables["i"] for query, variables in sent if "issueRelationCreate" in query]
    assert relations == [
        {"issueId": "id-blocker", "relatedIssueId": "id-blocked", "type": "blocks"}
    ]


# ponytail: `file:` stands for every scheme of urllib's default handlers. A handler added
# for one other scheme alone (ftp, data, plain http) passes: give it a case when that matters.
def test_opener_for_linear_has_no_handler_for_a_file_url(linear_epic):
    assert linear_epic.https_opener().open("file:///etc/hosts") is None


def test_without_a_token_in_the_environment_the_program_exits(linear_epic, monkeypatch):
    monkeypatch.delenv("LINEAR_PAT", raising=False)

    with pytest.raises(SystemExit, match="LINEAR_PAT"):
        linear_epic.pat()
