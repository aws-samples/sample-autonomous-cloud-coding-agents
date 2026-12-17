"""ruff reports an AWS client or session that is built outside ``src/aws_session.py``.

Every AWS call of the agent carries the solution User-Agent (#319), and only the
factories in ``src/aws_session.py`` attach it. The lint holds that with ``TID251``:
the ``banned-api`` table in ``pyproject.toml`` names the ways to get a client or a
session without them. A table that has lost the ``boto3.client`` or the
``boto3.Session`` entry still passes the lint. So each row here lints a snippet as
the named file, with the configuration and the working directory of the lint task,
and lists the codes ruff must report: none where the snippet has to stay legal.
"""

import json
import subprocess
import sys
from pathlib import Path

import pytest

_AGENT = Path(__file__).resolve().parents[1]

_CLIENT = 'import boto3\n\nclient = boto3.client("s3")\n'
_SESSION = "import boto3\n\nsession = boto3.Session()\n"
_FACTORY = 'import aws_session\n\nclient = aws_session.tenant_client("s3")\n'


# ponytail: only `boto3.client` and `boto3.Session` have a row. An entry without one
# can leave the table and the lint may still pass: give it a row when that matters.
@pytest.mark.parametrize(
    ("name", "snippet", "codes"),
    [
        pytest.param("src/probe.py", _CLIENT, ["TID251"], id="a client in src"),
        pytest.param("src/probe.py", _SESSION, ["TID251"], id="a session in src"),
        pytest.param("src/probe.py", _FACTORY, [], id="the factory in src"),
        pytest.param("tests/probe.py", _CLIENT, [], id="a client in a test"),
    ],
)
def test_ruff_reports_each_snippet_with_exactly_the_codes_listed(
    name: str, snippet: str, codes: list[str]
) -> None:
    done = subprocess.run(
        [
            sys.executable,
            "-m",
            "ruff",
            "check",
            # No --select: the rules that pyproject.toml selects run, so TID must be one.
            "--config",
            "pyproject.toml",
            "--no-cache",
            "--output-format",
            "json",
            "--exit-zero",  # a finding is an answer here; only a run that failed exits non-zero
            "--stdin-filename",
            name,
            "-",
        ],
        cwd=_AGENT,  # per-file-ignores of a named configuration are relative to this
        input=snippet,
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    assert [found["code"] for found in json.loads(done.stdout)] == codes
