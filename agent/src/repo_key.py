"""Repository keys: the provider a key names, and its AgentCore Memory identity.

ADR-030 §1 and §6. The provider of a repository is derived from its key, never
stored beside it:

- a bare ``owner/repo`` key means github.com;
- every other key is ``<provider>:<host>/<path>``, with ``<provider>`` taken
  from the ADR-014 ``VcsProvider`` vocabulary and ``<host>`` already canonical.

The same two functions exist in CDK (``cdk/src/handlers/shared/repo-key.ts``)
and the CLI (``cli/src/repo-key.ts``). All three pass every case in
``contracts/repo-keys.json``, so the copies cannot drift.
"""

from __future__ import annotations

import hashlib
import re
from typing import Final

from shared_constants import SHARED_CONSTANTS

_GIT_PROVIDERS_CONTRACT = SHARED_CONSTANTS["git_providers"]

#: Every provider id a key may name (ADR-014 ``VcsProvider``).
GIT_PROVIDER_VOCABULARY = tuple(_GIT_PROVIDERS_CONTRACT["vocabulary"])
#: Providers the platform can run a task against today.
IMPLEMENTED_GIT_PROVIDERS = tuple(_GIT_PROVIDERS_CONTRACT["implemented"])

#: Longest key that can travel as an STS session tag value (ADR-030 §6).
MAX_REPO_KEY_LENGTH: Final = 256

# A bare GitHub key: same grammar as CDK ``isValidRepo``. No segment is only dots.
_BARE_KEY = re.compile(r"^(?!\.+/)[a-zA-Z0-9._-]+/(?!\.+$)[a-zA-Z0-9._-]+$")
_PREFIXED_KEY = re.compile(r"^([^:/]+):([^/]*)/(.*)$")
_HOST_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$")
_PATH_SEGMENT = re.compile(r"^(?!\.+$)[a-zA-Z0-9._-]+$")

# The bare form is the only spelling of a github.com repository.
_GITHUB_COM_HOSTS: Final = frozenset({"github.com"})

# AgentCore Memory ``CreateEvent`` ``actorId`` pattern, anchored. The service
# spells the class ``[a-zA-Z0-9-_/]``; the dash is moved last here so it cannot
# be read as a ``9-_`` range. No period is allowed.
ACTOR_ID_PATTERN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_/-]*(?::[a-zA-Z0-9_/-]+)*[a-zA-Z0-9_/-]*$")
_ACTOR_HASH_HEX_CHARS: Final = 32
# A prefixed key's path has at least an owner (or group) and a repository.
_MIN_PATH_SEGMENTS: Final = 2


class RepoKeyError(ValueError):
    """A repo key that names no provider. ``reason`` is the corpus error code."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def is_prefixed_repo_key(key: str) -> bool:
    """True when the key carries a ``<provider>:`` prefix (any prefix, valid or not)."""
    return ":" in key


def _check_host(provider: str, host: str, key: str) -> None:
    if not host:
        raise RepoKeyError("non_canonical_host", f"repo key '{key}' has an empty host")
    labels = host.split(".")
    if host.startswith("www.") or not all(_HOST_LABEL.match(label) for label in labels):
        # Covers upper case, a trailing dot, an empty label, a port and non-ASCII.
        raise RepoKeyError(
            "non_canonical_host",
            f"repo key '{key}' has a host that is not canonical "
            "(lower-case ASCII, no port, no trailing dot, no 'www.')",
        )
    if provider == "github" and host in _GITHUB_COM_HOSTS:
        raise RepoKeyError(
            "github_com_must_be_bare",
            f"repo key '{key}' names github.com; use the bare 'owner/repo' form",
        )


def provider_of_repo_key(key: str) -> str:
    """Return the provider id the key names, or raise ``RepoKeyError``.

    Hosts are checked, never normalised: a non-canonical host is an error, so a
    repository has exactly one spelling.
    """
    if not key:
        raise RepoKeyError("empty", "repo key is empty")
    if len(key) > MAX_REPO_KEY_LENGTH:
        raise RepoKeyError("too_long", f"repo key is longer than {MAX_REPO_KEY_LENGTH} characters")
    if not is_prefixed_repo_key(key):
        if not _BARE_KEY.match(key):
            raise RepoKeyError(
                "invalid_bare_key", f"repo key '{key}' is not of the form 'owner/repo'"
            )
        return "github"

    match = _PREFIXED_KEY.match(key)
    if not match:
        raise RepoKeyError(
            "invalid_prefixed_key",
            f"repo key '{key}' is not of the form '<provider>:<host>/<path>'",
        )
    provider, host, path = match.groups()
    if provider not in GIT_PROVIDER_VOCABULARY:
        raise RepoKeyError(
            "unknown_provider", f"repo key '{key}' names unknown provider '{provider}'"
        )
    _check_host(provider, host, key)
    segments = path.split("/")
    if len(segments) < _MIN_PATH_SEGMENTS or not all(_PATH_SEGMENT.match(s) for s in segments):
        raise RepoKeyError(
            "invalid_path",
            f"repo key '{key}' needs a path of at least two non-empty segments",
        )
    return provider


def memory_actor_id(key: str) -> str:
    """Map a repo key to a stable AgentCore Memory ``actorId`` (ADR-030 §6).

    A key that already matches the ``actorId`` pattern maps to itself, so
    existing memory stays reachable. Any other key maps to
    ``<provider>_<first 32 hex chars of SHA-256(key)>``.
    """
    provider = provider_of_repo_key(key)
    if ACTOR_ID_PATTERN.match(key):
        return key
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:_ACTOR_HASH_HEX_CHARS]
    return f"{provider}_{digest}"


def unimplemented_repo_key_reason(key: str) -> str | None:
    """Why the agent cannot run against this key, or None (ADR-030 §9).

    The agent fails a task whose key names no provider, or a provider the
    platform has not implemented, before any clone or other repository side
    effect.
    """
    try:
        provider = provider_of_repo_key(key)
    except RepoKeyError as err:
        return str(err)
    if provider not in IMPLEMENTED_GIT_PROVIDERS:
        return f"repo key '{key}' names provider '{provider}', which is not implemented"
    return None


def provider_mismatch_reason(workflow_id: str, required: str | None, key: str) -> str | None:
    """Why a workflow that sets ``repo_config.provider`` cannot run on this key.

    ``None`` when the workflow leaves the provider to the key, or the key names
    that provider (ADR-030 §9). Call it only for a key that has passed
    ``unimplemented_repo_key_reason``: an invalid key raises ``RepoKeyError``.
    """
    if required is None:
        return None
    provider = provider_of_repo_key(key)
    if provider == required:
        return None
    return (
        f"workflow '{workflow_id}' requires provider '{required}', "
        f"but repo '{key}' is on '{provider}'"
    )
