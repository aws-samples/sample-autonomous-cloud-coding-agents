"""Memory kernel PoC: the run's task debrief, its only way to propose memory.

With the memory kernel on (the payload carries ``memory_used``), the
agent writes a small JSON debrief to a file outside the repository, so it can
never be committed. After the post-hooks, platform code uploads the bytes
unchanged to ``artifacts/{task_id}/task_debrief.json``. At finalize the memory
kernel reads, validates and screens them and decides what, if anything, to
store. The agent never writes memory itself, and nothing is taken from the PR
body. The key layout and schema mirror cdk/src/handlers/shared/memory-kernel/writer.ts.
"""

from __future__ import annotations

import os
import stat

from aws_session import tenant_client
from config import AGENT_WORKSPACE
from shell import log

# The kernel rejects larger debriefs; the agent does not upload them.
DEBRIEF_MAX_BYTES = 16 * 1024
_ARTIFACT_KEY_PREFIX = "artifacts"
_DEBRIEF_OBJECT_NAME = "task_debrief.json"


def task_debrief_path(task_id: str) -> str:
    """Where the agent writes its debrief: beside the repo dir, never inside it."""
    return os.path.join(AGENT_WORKSPACE, f"{task_id}.debrief.json")


def debrief_prompt_section(task_id: str) -> str:
    """System-prompt section asking the agent for its debrief (kernel mode only)."""
    path = task_debrief_path(task_id)
    return (
        "\n\n## Memory debrief (required before you finish)\n\n"
        "Future tasks on this repository can learn from this one, but only through a debrief "
        f"you write as JSON to `{path}`. This file is outside the repository: never commit it. "
        'The PR\'s "## Agent notes" are for reviewers and are not remembered; this file is the '
        "only way to reach future tasks.\n\n"
        "```json\n"
        '{"schema_version": 1, "nothing_learned": false, "claims": ['
        '{"statement": "<one sentence>", "evidence": ["<repo-relative path>"]}]}\n'
        "```\n\n"
        "- At most 3 claims, each one sentence of at most 500 characters, about this repository "
        "(how to build or test it, a convention, a pitfall), not about this task.\n"
        '- In "evidence", list the repository files that show the claim is true, by path '
        'relative to the repository root, e.g. "Makefile" or "src/app.py" (no leading /).\n'
        "- Only claim what you saw for yourself in this run.\n"
        "- Never include secrets, tokens, credentials or personal data.\n"
        '- If nothing is worth remembering, write {"schema_version": 1, "nothing_learned": true, '
        '"claims": []}.'
    )


def upload_task_debrief(task_id: str) -> str | None:
    """Upload the agent's debrief bytes for the memory kernel. Fail-open; returns the S3 URI."""
    path = task_debrief_path(task_id)
    bucket = os.environ.get("ARTIFACTS_BUCKET_NAME")
    if not bucket:
        log("WARN", "ARTIFACTS_BUCKET_NAME not set — task debrief not uploaded")
        return None
    try:
        # Only a regular file the agent wrote: no symlink to something else in
        # the sandbox, and no FIFO, which would block the open forever.
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(path, flags)
        except FileNotFoundError:
            log("POST", "No task debrief written — nothing proposed for memory")
            # nosemgrep: py-silent-success-masking -- no debrief is valid (nothing learned)
            return None
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            log("WARN", "Task debrief is not a regular file — not uploaded")
            return None
        with os.fdopen(fd, "rb") as f:
            body = f.read(DEBRIEF_MAX_BYTES + 1)
        if len(body) > DEBRIEF_MAX_BYTES:
            log("WARN", f"Task debrief over {DEBRIEF_MAX_BYTES} bytes — not uploaded")
            return None
        key = f"{_ARTIFACT_KEY_PREFIX}/{task_id}/{_DEBRIEF_OBJECT_NAME}"
        region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
        tenant_client("s3", region_name=region).put_object(
            Bucket=bucket, Key=key, Body=body, ContentType="application/json"
        )
        log("POST", f"Task debrief uploaded ({len(body)} bytes) for the memory kernel")
        return f"s3://{bucket}/{key}"
    except Exception as e:
        log("WARN", f"Task debrief upload failed: {type(e).__name__}: {e}")
        # nosemgrep: py-silent-success-masking -- memory fails open; the run proceeds
        return None
