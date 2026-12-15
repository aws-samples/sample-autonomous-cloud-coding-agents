"""ADR-030 §6/§9: the agent copy of providerOfRepoKey / memoryActorId."""

from __future__ import annotations

import json
from pathlib import Path
from typing import get_args

import pytest

from repo_key import (
    ACTOR_ID_PATTERN,
    GIT_PROVIDER_VOCABULARY,
    IMPLEMENTED_GIT_PROVIDERS,
    RepoKeyError,
    is_prefixed_repo_key,
    memory_actor_id,
    provider_of_repo_key,
)
from workflow.models import VcsProvider

_CORPUS = json.loads(
    (Path(__file__).resolve().parents[2] / "contracts" / "repo-keys.json").read_text()
)["cases"]


@pytest.mark.parametrize("case", _CORPUS, ids=lambda c: c["note"])
def test_corpus(case: dict) -> None:
    if "error" in case:
        with pytest.raises(RepoKeyError) as exc:
            provider_of_repo_key(case["key"])
        assert exc.value.reason == case["error"]
        with pytest.raises(RepoKeyError):
            memory_actor_id(case["key"])
    else:
        assert provider_of_repo_key(case["key"]) == case["provider"]
        assert memory_actor_id(case["key"]) == case["memory_actor_id"]


@pytest.mark.parametrize(
    "case", [c for c in _CORPUS if "memory_actor_id" in c], ids=lambda c: c["note"]
)
def test_every_memory_actor_id_matches_the_actor_id_pattern(case: dict) -> None:
    assert ACTOR_ID_PATTERN.match(case["memory_actor_id"])


def test_actor_id_pattern_rejects_a_period() -> None:
    # The reason a bare key such as acme/site.js has to be hashed.
    assert ACTOR_ID_PATTERN.match("acme/site.js") is None
    assert ACTOR_ID_PATTERN.match("acme/site-js")


def test_corpus_covers_every_error_reason() -> None:
    reasons = {c["error"] for c in _CORPUS if "error" in c}
    assert reasons == {
        "empty",
        "too_long",
        "invalid_bare_key",
        "invalid_prefixed_key",
        "unknown_provider",
        "non_canonical_host",
        "github_com_must_be_bare",
        "invalid_path",
    }


def test_vocabulary_matches_workflow_vcs_provider_literal() -> None:
    assert set(GIT_PROVIDER_VOCABULARY) == set(get_args(VcsProvider))


def test_implemented_is_a_subset_of_vocabulary() -> None:
    assert set(IMPLEMENTED_GIT_PROVIDERS) <= set(GIT_PROVIDER_VOCABULARY)
    assert IMPLEMENTED_GIT_PROVIDERS == ("github",)


def test_is_prefixed_repo_key() -> None:
    assert not is_prefixed_repo_key("acme/web")
    assert is_prefixed_repo_key("gitlab:gitlab.com/g/p")


def test_unimplemented_repo_key_reason() -> None:
    from repo_key import unimplemented_repo_key_reason

    assert unimplemented_repo_key_reason("acme/web") is None
    unimplemented = unimplemented_repo_key_reason("gitlab:gitlab.com/g/p")
    assert unimplemented is not None and "not implemented" in unimplemented
    invalid = unimplemented_repo_key_reason("not-a-key")
    assert invalid is not None and "owner/repo" in invalid


def test_build_config_fails_before_clone_for_unimplemented_provider(monkeypatch) -> None:
    import config

    monkeypatch.setenv("AWS_REGION", "us-east-1")
    with pytest.raises(ValueError, match="not implemented"):
        config.build_config(
            repo_url="gitlab:gitlab.com/group/project",
            task_description="x",
            github_token="t",
        )


def test_provider_mismatch_reason() -> None:
    from repo_key import provider_mismatch_reason

    assert provider_mismatch_reason("w/v1", None, "acme/web") is None
    assert provider_mismatch_reason("w/v1", "github", "acme/web") is None
    with pytest.raises(RepoKeyError):
        provider_mismatch_reason("w/v1", "github", "not-a-key")
    reason = provider_mismatch_reason("w/v1", "gitlab", "acme/web")
    assert (
        reason == "workflow 'w/v1' requires provider 'gitlab', but repo 'acme/web' is on 'github'"
    )


def test_build_config_rejects_a_workflow_pinned_to_another_provider(monkeypatch) -> None:
    import config
    import workflow

    real = workflow.load_workflow("coding/new-task-v1")
    assert real.repo_config is not None
    pinned = real.model_copy(
        update={"repo_config": real.repo_config.model_copy(update={"provider": "gitlab"})}
    )
    monkeypatch.setattr(workflow, "load_workflow", lambda _id: pinned)
    monkeypatch.setenv("AWS_REGION", "us-east-1")
    with pytest.raises(ValueError, match="requires provider 'gitlab'"):
        config.build_config(
            repo_url="acme/web",
            task_description="x",
            github_token="t",
            resolved_workflow={"id": "coding/new-task-v1", "version": "1.0.0"},
        )
