"""Memory write functions for AgentCore Memory.

Best-effort (fail-open): all write operations are wrapped in try/except
so a Memory API outage never blocks the agent pipeline. Infrastructure
errors (network, auth, throttling) are caught and logged at WARN level;
programming errors (TypeError, ValueError, AttributeError) are logged at
ERROR level to surface bugs quickly.
"""

import hashlib
import os
import re
import time

from repo_key import memory_actor_id
from sanitization import sanitize_external_content

_client = None

# Validates "owner/repo" format — must match the TypeScript-side isValidRepo pattern.
_REPO_PATTERN = re.compile(r"^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$")

# Current event schema version:
#   v1 = repos/ prefix
#   v2 = namespace templates (/{actorId}/...)
#   v3 = adds source_type provenance + content_sha256 integrity hash
_SCHEMA_VERSION = "3"

# Valid source_type values for provenance tracking (schema v3).
# Must stay in sync with MemorySourceType in cdk/src/handlers/shared/memory.ts.
MEMORY_SOURCE_TYPES = frozenset({"agent_episode", "agent_learning", "orchestrator_fallback"})


def _get_client():
    """Lazy-init and cache the AgentCore client for memory operations."""
    global _client
    if _client is not None:
        return _client
    from aws_session import platform_client

    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
    if not region:
        raise ValueError("AWS_REGION or AWS_DEFAULT_REGION must be set for memory operations")
    _client = platform_client("bedrock-agentcore", region_name=region)
    return _client


def _validate_repo(repo: str) -> None:
    """Raise ValueError if repo does not match expected owner/repo format."""
    if not _REPO_PATTERN.match(repo):
        raise ValueError(
            f"repo '{repo}' does not match expected owner/repo format "
            f"(pattern: {_REPO_PATTERN.pattern})"
        )


def _validate_actor(actor: str) -> None:
    """Validate a memory actorId: an ``owner/repo`` OR a ``user:{id}`` namespace.

    Repo-less knowledge tasks (#248 Phase 3) key memory on ``user:{user_id}``
    instead of a repo (ADR-014 addendum). Accept both forms so the same write
    path serves coding and knowledge tasks; reject anything else.
    """
    if actor.startswith("user:"):
        if not actor[len("user:") :]:
            raise ValueError("actor 'user:' namespace requires a non-empty user id")
        return
    _validate_repo(actor)


def _actor_id(actor: str) -> str:
    """The AgentCore ``actorId`` for a validated actor (ADR-030 §6).

    A repo key goes through ``memory_actor_id`` so a key outside the service's
    ``actorId`` pattern (``acme/site.js``) is hashed instead of rejected. The
    CDK read path maps the key the same way. ``user:{id}`` passes through.
    """
    return actor if actor.startswith("user:") else memory_actor_id(actor)


def _log_error(func_name: str, err: Exception, memory_id: str, task_id: str) -> None:
    """Log memory write failure with severity based on exception type."""
    is_programming_error = isinstance(err, (TypeError, ValueError, AttributeError, KeyError))
    level = "ERROR" if is_programming_error else "WARN"
    label = "unexpected error" if is_programming_error else "infra failure"
    print(
        f"[memory] [{level}] {func_name} {label}: {type(err).__name__}: {err}"
        f" (memory_id={memory_id}, task_id={task_id})",
        flush=True,
    )


def _hash_content(text: str) -> str:
    """SHA-256 of the UTF-8 text; must match hashContent in cdk/src/handlers/shared/memory.ts."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def write_task_episode(
    memory_id: str,
    actor: str,
    task_id: str,
    status: str,
    pr_url: str | None = None,
    cost_usd: float | None = None,
    duration_s: float | None = None,
    self_feedback: str | None = None,
) -> bool:
    """Write a task episode to AgentCore Memory as a short-term event.

    The event captures the outcome of one task execution, including
    status, PR URL, cost, duration, and any self-feedback from the
    agent's "## Agent notes" section in the PR body.

    Uses actorId=``actor`` and sessionId=task_id so the extraction strategy
    namespace templates (/{actorId}/episodes/{sessionId}/) place records into
    the correct namespace. ``actor`` is an ``owner/repo`` for coding tasks or a
    ``user:{user_id}`` namespace for repo-less knowledge tasks (#248 Phase 3).

    Metadata includes source_type='agent_episode' for provenance tracking
    and content_sha256 for integrity auditing on read (schema v3).

    Returns True on success, False on failure (fail-open).
    """
    try:
        _validate_actor(actor)
        client = _get_client()

        parts = [
            f"Task {task_id} completed with status: {status}.",
        ]
        if pr_url:
            parts.append(f"PR: {pr_url}.")
        if duration_s is not None:
            parts.append(f"Duration: {duration_s}s.")
        if cost_usd is not None:
            parts.append(f"Cost: ${cost_usd:.4f}.")
        if self_feedback:
            parts.append(f"Agent notes: {self_feedback}")

        episode_text = " ".join(parts)
        # Hash the sanitized form; store the original. The read path re-sanitizes
        # and checks against this hash: sanitize(original) at write == sanitize(stored) at read.
        sanitized_text = sanitize_external_content(episode_text)
        content_hash = _hash_content(sanitized_text)

        metadata = {
            "task_id": {"stringValue": task_id},
            "type": {"stringValue": "task_episode"},
            "source_type": {"stringValue": "agent_episode"},
            "content_sha256": {"stringValue": content_hash},
            "schema_version": {"stringValue": _SCHEMA_VERSION},
        }
        if pr_url:
            metadata["pr_url"] = {"stringValue": pr_url}

        client.create_event(
            memoryId=memory_id,
            actorId=_actor_id(actor),
            sessionId=task_id,
            eventTimestamp=_iso_now(),
            payload=[
                {
                    "conversational": {
                        "content": {"text": episode_text},
                        "role": "OTHER",
                    }
                }
            ],
            metadata=metadata,
        )

        print("[memory] Task episode written", flush=True)
        return True
    except Exception as e:
        _log_error("write_task_episode", e, memory_id, task_id)
        return False


def write_repo_learnings(
    memory_id: str,
    repo: str,
    task_id: str,
    learnings: str,
) -> bool:
    """Write repository learnings to AgentCore Memory.

    Captures patterns, conventions, and insights discovered about the
    repository during task execution. Stored as a separate event so
    the semantic extraction strategy can surface them in future tasks.

    Uses actorId=memory_actor_id(repo) and sessionId=task_id so the extraction strategy
    namespace templates (/{actorId}/knowledge/) place records into
    the correct per-repo namespace.

    Metadata includes source_type='agent_learning' for provenance tracking
    and content_sha256 for integrity auditing on read (schema v3).
    Note: hash auditing only happens on the TS orchestrator read path
    (loadMemoryContext in memory.ts) where mismatches are logged but
    records are kept — the Python side does not independently check hashes.

    Returns True on success, False on failure (fail-open).
    """
    try:
        _validate_repo(repo)
        client = _get_client()

        learnings_text = f"Repository learnings: {learnings}"
        # Hash the sanitized form; store the original. The read path re-sanitizes
        # and checks against this hash: sanitize(original) at write == sanitize(stored) at read.
        sanitized_text = sanitize_external_content(learnings_text)
        content_hash = _hash_content(sanitized_text)

        client.create_event(
            memoryId=memory_id,
            actorId=memory_actor_id(repo),
            sessionId=task_id,
            eventTimestamp=_iso_now(),
            payload=[
                {
                    "conversational": {
                        "content": {"text": learnings_text},
                        "role": "OTHER",
                    }
                }
            ],
            metadata={
                "task_id": {"stringValue": task_id},
                "type": {"stringValue": "repo_learnings"},
                "source_type": {"stringValue": "agent_learning"},
                "content_sha256": {"stringValue": content_hash},
                "schema_version": {"stringValue": _SCHEMA_VERSION},
            },
        )

        print("[memory] Repo learnings written", flush=True)
        return True
    except Exception as e:
        _log_error("write_repo_learnings", e, memory_id, task_id)
        return False


def _iso_now() -> str:
    """Return current time as ISO 8601 string."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
