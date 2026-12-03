"""Unit tests for config.py — build_config and constants."""

import os
from datetime import UTC
from unittest.mock import MagicMock, call, patch

import pytest

from config import (
    PR_WORKFLOW_IDS,
    build_config,
    clear_jira_task_credentials,
    resolve_jira_oauth_token,
    resolve_linear_api_token,
)
from models import MemoryUsed, MemoryUsedMember, TaskConfig

# Stamps that both `_is_expiring` helpers must treat as malformed. The two with a "Z"
# that is not the zone suffix pin the explicit `.replace("Z", "+00:00")`: parsed raw
# (ruff FURB162's unsafe fix) the first raises TypeError out of the resolver and the
# second is trusted until 2099.
_MALFORMED_EXPIRES_AT = ["this is not a date", "2099-01-01Z00:00:00", "2099-01-01Z00:00:00+00:00"]


class TestAgentWorkspaceConstant:
    def test_default_value(self, monkeypatch):
        monkeypatch.delenv("AGENT_WORKSPACE", raising=False)
        import importlib

        import config

        importlib.reload(config)
        assert config.AGENT_WORKSPACE == "/workspace"


class TestPRWorkflowIds:
    def test_contains_pr_iteration_workflow(self):
        assert "coding/pr-iteration-v1" in PR_WORKFLOW_IDS

    def test_contains_pr_review_workflow(self):
        assert "coding/pr-review-v1" in PR_WORKFLOW_IDS

    def test_does_not_contain_new_task_workflow(self):
        assert "coding/new-task-v1" not in PR_WORKFLOW_IDS


class TestWorkflowResolution:
    def test_default_workflow_when_omitted(self):
        # No resolved_workflow ⇒ defaults to the coding workflow + new_task principal.
        config = build_config(
            repo_url="owner/repo",
            task_description="fix bug",
            github_token="ghp_test123",
            aws_region="us-east-1",
        )
        assert config.resolved_workflow == {"id": "coding/new-task-v1", "version": "1.0.0"}
        assert config.policy_principal == "new_task"
        assert config.is_pr_workflow is False

    def test_haiku_model_defaults_to_inference_profile(self, monkeypatch):
        # No override, no env → platform default, which must be a GEO-PREFIXED
        # inference profile (Claude 4.x can't be invoked on-demand by bare model
        # id). The geography must match the deployment's bedrockGeoRegion, or a run
        # with no env set calls a profile the IAM grant does not cover.
        monkeypatch.delenv("ANTHROPIC_DEFAULT_HAIKU_MODEL", raising=False)
        config = build_config(
            repo_url="owner/repo",
            task_description="fix bug",
            github_token="ghp_test123",
            aws_region="us-east-1",
        )
        assert config.haiku_model == "global.anthropic.claude-haiku-5-5"

    def test_haiku_model_resolves_from_env(self, monkeypatch):
        # The deployed ANTHROPIC_DEFAULT_HAIKU_MODEL (set by agent.ts) flows
        # through config rather than being hardcoded in the runner.
        monkeypatch.setenv("ANTHROPIC_DEFAULT_HAIKU_MODEL", "us.anthropic.claude-haiku-x")
        config = build_config(
            repo_url="owner/repo",
            task_description="fix bug",
            github_token="ghp_test123",
            aws_region="us-east-1",
        )
        assert config.haiku_model == "us.anthropic.claude-haiku-x"

    def test_pr_iteration_workflow_requires_pr_number(self):
        with pytest.raises(ValueError, match="pr_number is required"):
            build_config(
                repo_url="owner/repo",
                github_token="ghp_test123",
                aws_region="us-east-1",
                resolved_workflow={"id": "coding/pr-iteration-v1", "version": "1.0.0"},
            )

    def test_pr_review_workflow_is_read_only_with_pr_review_principal(self):
        # #248 Phase 2a: pr-review keeps its "pr_review" identity principal, but
        # read-only enforcement now rides config.read_only (→ context.read_only),
        # not the principal literal.
        config = build_config(
            repo_url="owner/repo",
            github_token="ghp_test123",
            aws_region="us-east-1",
            resolved_workflow={"id": "coding/pr-review-v1", "version": "1.0.0"},
            pr_number="42",
        )
        assert config.is_pr_workflow is True
        assert config.policy_principal == "pr_review"
        assert config.read_only is True

    def test_pr_iteration_workflow_maps_to_pr_iteration_principal(self):
        config = build_config(
            repo_url="owner/repo",
            github_token="ghp_test123",
            aws_region="us-east-1",
            resolved_workflow={"id": "coding/pr-iteration-v1", "version": "1.0.0"},
            pr_number="42",
        )
        assert config.policy_principal == "pr_iteration"
        # pr_iteration is a writeable workflow — must NOT be read-only (else the
        # context.read_only hard-deny would wrongly block its Write/Edit).
        assert config.read_only is False

    def test_repoless_default_workflow_does_not_require_repo(self):
        # #248 Phase 3: default/agent-v1 is the repo-less platform default.
        config = build_config(
            task_description="Summarise these papers",
            aws_region="us-east-1",
            resolved_workflow={"id": "default/agent-v1", "version": "1.0.0"},
        )
        assert config.requires_repo is False
        assert config.repo_url == ""

    def test_workflow_load_failure_fails_closed(self, monkeypatch):
        # When the pinned workflow file can't load, the fallback must fail CLOSED:
        # an unrecognised id is treated as read-only (deny writes) and repo-bound,
        # rather than fail-open to writeable. Coding ids that ARE known-writeable
        # keep their writeable posture.
        import workflow as workflow_mod
        from workflow import WorkflowValidationError

        def boom(_workflow_id):
            raise WorkflowValidationError("simulated load failure")

        # build_config does `from workflow import load_workflow` at call time, so
        # patch the name on the workflow package the import resolves against.
        monkeypatch.setattr(workflow_mod, "load_workflow", boom)

        # Unknown id → read-only + requires repo (fail closed on both axes).
        cfg = build_config(
            repo_url="owner/repo",
            github_token="ghp_test123",
            task_description="x",
            aws_region="us-east-1",
            resolved_workflow={"id": "knowledge/mystery-v1", "version": "1.0.0"},
        )
        assert cfg.read_only is True
        assert cfg.requires_repo is True

        # Known-writeable coding id keeps writeable even on load failure.
        cfg2 = build_config(
            repo_url="owner/repo",
            github_token="ghp_test123",
            task_description="x",
            aws_region="us-east-1",
            resolved_workflow={"id": "coding/new-task-v1", "version": "1.0.0"},
        )
        assert cfg2.read_only is False
        assert cfg2.requires_repo is True


class TestBuildConfig:
    def test_valid_config_returns_task_config(self):
        config = build_config(
            repo_url="owner/repo",
            task_description="fix bug",
            github_token="ghp_test123",
            aws_region="us-east-1",
            task_id="test-id",
        )
        assert isinstance(config, TaskConfig)
        assert config.repo_url == "owner/repo"
        assert config.task_id == "test-id"

    def test_missing_repo_raises(self):
        with pytest.raises(ValueError, match="repo_url"):
            build_config(
                repo_url="",
                task_description="fix bug",
                github_token="ghp_test",
                aws_region="us-east-1",
            )

    def test_auto_generated_task_id(self):
        config = build_config(
            repo_url="owner/repo",
            task_description="do something",
            github_token="ghp_test",
            aws_region="us-east-1",
        )
        assert config.task_id
        assert len(config.task_id) == 12


class TestMemoryUsed:
    """Memory kernel PoC: the payload's ``memory_used`` key, validated fail-soft."""

    @staticmethod
    def _config(**extra) -> TaskConfig:
        return build_config(
            repo_url="owner/repo",
            task_description="fix bug",
            github_token="ghp_test",
            aws_region="us-east-1",
            task_id="test-id",
            **extra,
        )

    def test_absent_by_default(self):
        assert self._config().memory_used is None

    def test_accepts_the_orchestrator_shape(self):
        config = self._config(
            memory_used={
                "pack_id": "pk_01TASK",
                "load_status": "ok",
                "members": [{"ref": "ep_01J8F2@1", "label": "M1 episode"}],
            }
        )
        assert config.memory_used == MemoryUsed(
            pack_id="pk_01TASK",
            load_status="ok",
            members=[MemoryUsedMember(ref="ep_01J8F2@1", label="M1 episode")],
        )

    @pytest.mark.parametrize(
        "memory_used",
        [
            {
                "pack_id": "pk_1",
                "load_status": "ok",
                "members": [{"ref": "ep_01@1", "label": "M2 repo-knowledge"}],
            },
            {"pack_id": "pk_1", "load_status": "ok", "extra": 1},
            "pk_1",
        ],
    )
    def test_an_invalid_value_is_dropped_and_logged_not_the_task(self, memory_used, capfd):
        # Memory fails open: orchestrator/agent drift must not fail every run.
        config = self._config(memory_used=memory_used)
        assert config.memory_used is None
        assert config.task_description == "fix bug"
        assert "Ignoring invalid memory_used from the orchestrator" in capfd.readouterr().out


class TestResolveLinearApiToken:
    """Phase 2.0b-O2: token resolves from per-workspace Secrets Manager.

    The orchestrator stamps `linear_oauth_secret_arn` into the task's
    channel_metadata at creation time. resolve_linear_api_token reads
    the secret JSON via boto3 and caches the access_token in
    `LINEAR_API_TOKEN` for linear_reactions.
    """

    def test_returns_cached_value_without_calling_secrets_manager(self, monkeypatch):
        """Fast-path: if LINEAR_API_TOKEN is already set, no SDK call fires."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_oauth_cached")
        with patch("boto3.client") as mock_boto:
            assert resolve_linear_api_token() == "lin_oauth_cached"
            mock_boto.assert_not_called()

    def test_returns_empty_when_secret_arn_missing(self, monkeypatch):
        """Without channel_metadata.linear_oauth_secret_arn or env, no source — empty."""
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.delenv("LINEAR_OAUTH_SECRET_ARN", raising=False)
        with patch("boto3.client") as mock_boto:
            assert resolve_linear_api_token() == ""
            mock_boto.assert_not_called()

    def test_returns_empty_when_region_missing(self, monkeypatch):
        """No region → can't construct boto3 client → empty + WARN, no SDK call."""
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.delenv("AWS_REGION", raising=False)
        monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
        with patch("boto3.client") as mock_boto:
            assert resolve_linear_api_token({"linear_oauth_secret_arn": "arn:test"}) == ""
            mock_boto.assert_not_called()

    def test_resolves_from_secrets_manager_and_caches_in_env(self, monkeypatch):
        """Happy path: channel_metadata carries the ARN, secret has access_token + future expiry."""
        from datetime import datetime, timedelta

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        token_payload = {
            "access_token": "lin_oauth_fresh",
            "refresh_token": "lin_refresh_xyz",
            "expires_at": future,
            "scope": "read write app:assignable app:mentionable",
            "client_id": "cid",
            "client_secret": "csec",
            "workspace_id": "ws-uuid",
            "workspace_slug": "acme",
            "installed_at": "2026-05-19T08:00:00Z",
            "updated_at": "2026-05-19T08:00:00Z",
            "installed_by_platform_user_id": "cog-sub",
        }
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(token_payload),
        }
        with patch("boto3.client", return_value=mock_sm):
            resolved = resolve_linear_api_token({"linear_oauth_secret_arn": "arn:test"})
            assert resolved == "lin_oauth_fresh"

        # Cached for subsequent reads.
        import os as _os

        assert _os.environ.get("LINEAR_API_TOKEN") == "lin_oauth_fresh"
        # Reset for other tests.
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_returns_empty_on_secrets_manager_access_denied(self, monkeypatch):
        """ClientError surfaces as empty + ERROR log, never crashes the agent."""
        from botocore.exceptions import ClientError

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        mock_sm = MagicMock()
        mock_sm.get_secret_value.side_effect = ClientError(
            {"Error": {"Code": "AccessDeniedException", "Message": "no perms"}},
            "GetSecretValue",
        )
        with patch("boto3.client", return_value=mock_sm):
            assert resolve_linear_api_token({"linear_oauth_secret_arn": "arn:test"}) == ""

    def test_falls_back_to_env_var_when_channel_metadata_omits_arn(self, monkeypatch):
        """LINEAR_OAUTH_SECRET_ARN env var is the back-compat fallback."""
        from datetime import datetime, timedelta

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        monkeypatch.setenv("LINEAR_OAUTH_SECRET_ARN", "arn:from-env")
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "lin_oauth_envpath",
                    "refresh_token": "rt",
                    "expires_at": future,
                    "scope": "read",
                    "client_id": "c",
                    "client_secret": "s",
                    "workspace_id": "w",
                    "workspace_slug": "s",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with patch("boto3.client", return_value=mock_sm):
            assert resolve_linear_api_token() == "lin_oauth_envpath"
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_force_replaces_the_cached_token_with_the_stored_one(self, monkeypatch):
        """The token cached when the task started may have expired by the time it ends.

        ``force`` reads the secret again, so the final reaction is sent with the
        token a Lambda has stored in the meantime.
        """
        import json
        from datetime import datetime, timedelta

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_old")
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": json.dumps(
                {"access_token": "lin_new", "refresh_token": "rt", "expires_at": future}
            ),
        }
        with patch("boto3.client", return_value=mock_sm):
            resolved = resolve_linear_api_token({"linear_oauth_secret_arn": "arn:t"}, force=True)

        assert resolved == "lin_new"
        assert os.environ.get("LINEAR_API_TOKEN") == "lin_new"
        # The agent only reads the secret: what it holds was written by a Lambda.
        assert mock_sm.method_calls == [call.get_secret_value(SecretId="arn:t")]

    def test_force_keeps_the_cached_token_when_there_is_nothing_to_resolve(self, monkeypatch):
        """A local run with a preset token and no secret: the preset stays in place."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_preset")
        monkeypatch.delenv("LINEAR_OAUTH_SECRET_ARN", raising=False)
        with patch("boto3.client") as mock_boto:
            assert resolve_linear_api_token(force=True) == ""
            mock_boto.assert_not_called()

        assert os.environ.get("LINEAR_API_TOKEN") == "lin_preset"


class TestResolveLinearApiTokenVaultPath:
    """RFC #249 Phase 1: token minted via the AgentCore Identity Token Vault.

    When LINEAR_VAULT_ENABLED and the task carries linear_provider_name +
    linear_workspace_id, the vault path is tried first; any failure falls back
    to the Secrets-Manager path so the vault never blocks a task.
    """

    def _enable_vault(self, monkeypatch):
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        monkeypatch.setenv("LINEAR_VAULT_ENABLED", "true")
        monkeypatch.setenv("LINEAR_WORKLOAD_IDENTITY_NAME", "abca_linear_oauth")

    def _meta(self):
        return {
            "linear_provider_name": "bgagent-linear-oauth-acme",
            "linear_workspace_id": "org-abc",
            "linear_oauth_secret_arn": "arn:sm:acme",
        }

    def test_prefers_the_recorded_vault_user_id(self, monkeypatch):
        """The subject comes from the task, not from the workspace UUID.

        Consent binds the grant to a slug-derived subject, because the organization
        UUID is not knowable until a token exists. Deriving it here would look up a
        grant that was never created, so every mint on a correctly onboarded
        workspace would fail as "consent required" and fall back to Secrets Manager.
        """
        self._enable_vault(monkeypatch)
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.return_value = {
            "workloadAccessToken": "wat-xyz",
        }
        mock_client.get_resource_oauth2_token.return_value = {"accessToken": "lin_oauth_vault"}
        meta = {**self._meta(), "linear_vault_user_id": "linear-ws-acme"}
        with patch("boto3.client", return_value=mock_client):
            assert resolve_linear_api_token(meta) == "lin_oauth_vault"
        mock_client.get_workload_access_token_for_user_id.assert_called_once_with(
            workloadName="abca_linear_oauth", userId="linear-ws-acme"
        )

    def test_falls_back_to_derived_user_id_when_none_recorded(self, monkeypatch):
        """Workspaces onboarded before the id was recorded keep working.

        Their grant really is under linear-workspace-<orgId>; preferring the
        recorded id must not orphan them.
        """
        self._enable_vault(monkeypatch)
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.return_value = {
            "workloadAccessToken": "wat-xyz",
        }
        mock_client.get_resource_oauth2_token.return_value = {"accessToken": "lin_oauth_vault"}
        with patch("boto3.client", return_value=mock_client):
            assert resolve_linear_api_token(self._meta()) == "lin_oauth_vault"
        mock_client.get_workload_access_token_for_user_id.assert_called_once_with(
            workloadName="abca_linear_oauth", userId="linear-workspace-org-abc"
        )

    def test_mints_via_vault_and_caches(self, monkeypatch):
        """Happy path: user-bound workload token then exchange → access token, no SM read."""
        self._enable_vault(monkeypatch)
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.return_value = {
            "workloadAccessToken": "wat-xyz",
        }
        mock_client.get_resource_oauth2_token.return_value = {"accessToken": "lin_oauth_vault"}
        with patch("boto3.client", return_value=mock_client):
            resolved = resolve_linear_api_token(self._meta())
        assert resolved == "lin_oauth_vault"
        # User id is per-workspace; SM secret was never read.
        mock_client.get_workload_access_token_for_user_id.assert_called_once_with(
            workloadName="abca_linear_oauth", userId="linear-workspace-org-abc"
        )
        # customParameters are part of the vault's cache key: omitting them made
        # every resolve a cache miss ("needs consent") despite a valid cached
        # grant, silently degrading to Secrets Manager. Live-proven.
        assert mock_client.get_resource_oauth2_token.call_args.kwargs["customParameters"] == {
            "actor": "app",
            "prompt": "consent",
        }
        mock_client.get_secret_value.assert_not_called()
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_force_asks_the_vault_again_instead_of_returning_the_cached_token(self, monkeypatch):
        """At the end of a task the vault hands out the token that is valid then."""
        self._enable_vault(monkeypatch)
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_oauth_vault_at_start")
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.return_value = {
            "workloadAccessToken": "wat-xyz",
        }
        mock_client.get_resource_oauth2_token.return_value = {"accessToken": "lin_oauth_vault"}
        with patch("boto3.client", return_value=mock_client):
            assert resolve_linear_api_token(self._meta(), force=True) == "lin_oauth_vault"

        assert os.environ.get("LINEAR_API_TOKEN") == "lin_oauth_vault"

    def test_consent_required_falls_back_to_secrets_manager(self, monkeypatch):
        """authorizationUrl (no accessToken) → fall through to the SM token."""
        from datetime import datetime, timedelta

        self._enable_vault(monkeypatch)
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.return_value = {
            "workloadAccessToken": "wat"
        }
        mock_client.get_resource_oauth2_token.return_value = {
            "authorizationUrl": "https://bedrock-agentcore.../authorize?request_uri=urn:x",
        }
        mock_client.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "lin_oauth_sm_fallback",
                    "refresh_token": "rt",
                    "expires_at": future,
                    "scope": "read",
                    "client_id": "c",
                    "client_secret": "s",
                    "workspace_id": "w",
                    "workspace_slug": "s",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with patch("boto3.client", return_value=mock_client):
            resolved = resolve_linear_api_token(self._meta())
        assert resolved == "lin_oauth_sm_fallback"
        mock_client.get_secret_value.assert_called()
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_vault_error_falls_back_to_secrets_manager(self, monkeypatch):
        """A ClientError on the vault call degrades to the SM path, never raises."""
        from datetime import datetime, timedelta

        from botocore.exceptions import ClientError

        self._enable_vault(monkeypatch)
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.side_effect = ClientError(
            {"Error": {"Code": "AccessDeniedException", "Message": "no perms"}},
            "GetWorkloadAccessTokenForUserId",
        )
        mock_client.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "lin_oauth_sm_after_error",
                    "refresh_token": "rt",
                    "expires_at": future,
                    "scope": "read",
                    "client_id": "c",
                    "client_secret": "s",
                    "workspace_id": "w",
                    "workspace_slug": "s",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with patch("boto3.client", return_value=mock_client):
            resolved = resolve_linear_api_token(self._meta())
        assert resolved == "lin_oauth_sm_after_error"
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_vault_error_with_a_secret_that_carries_no_grant_yields_no_token(self, monkeypatch):
        """A workspace onboarded straight onto the vault stores no token in its secret.

        When the vault call fails, the Secrets Manager fallback has nothing to
        use: ``bgagent linear setup`` writes the four grant fields as empty
        strings. The agent used to post the empty refresh_token to Linear
        before it gave up.
        """
        from botocore.exceptions import ClientError

        self._enable_vault(monkeypatch)
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.side_effect = ClientError(
            {"Error": {"Code": "ThrottlingException", "Message": "slow down"}},
            "GetWorkloadAccessTokenForUserId",
        )
        mock_client.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "",
                    "refresh_token": "",
                    "expires_at": "",
                    "scope": "",
                    "client_id": "c",
                    "client_secret": "s",
                    "workspace_id": "w",
                    "workspace_slug": "s",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with (
            patch("boto3.client", return_value=mock_client),
            patch(
                "urllib.request.urlopen",
                side_effect=AssertionError("the agent asked Linear for a new token"),
            ) as urlopen_mock,
        ):
            assert resolve_linear_api_token(self._meta()) == ""
            urlopen_mock.assert_not_called()

    def test_skips_vault_when_no_provider_name(self, monkeypatch):
        """SM-only install (no linear_provider_name) → vault never called."""
        from datetime import datetime, timedelta

        self._enable_vault(monkeypatch)
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_client = MagicMock()
        mock_client.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "lin_oauth_sm_only",
                    "refresh_token": "rt",
                    "expires_at": future,
                    "scope": "read",
                    "client_id": "c",
                    "client_secret": "s",
                    "workspace_id": "w",
                    "workspace_slug": "s",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with patch("boto3.client", return_value=mock_client):
            resolved = resolve_linear_api_token({"linear_oauth_secret_arn": "arn:sm:acme"})
        assert resolved == "lin_oauth_sm_only"
        mock_client.get_workload_access_token_for_user_id.assert_not_called()
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_disabled_flag_skips_vault(self, monkeypatch):
        """LINEAR_VAULT_ENABLED unset → vault never called even with provider_name."""
        from datetime import datetime, timedelta

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.delenv("LINEAR_VAULT_ENABLED", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_client = MagicMock()
        mock_client.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "lin_oauth_sm_flag_off",
                    "refresh_token": "rt",
                    "expires_at": future,
                    "scope": "read",
                    "client_id": "c",
                    "client_secret": "s",
                    "workspace_id": "w",
                    "workspace_slug": "s",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with patch("boto3.client", return_value=mock_client):
            resolved = resolve_linear_api_token(self._meta())
        assert resolved == "lin_oauth_sm_flag_off"
        mock_client.get_workload_access_token_for_user_id.assert_not_called()
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)


class TestResolveLinearApiTokenNoRefresh:
    """The agent NEVER refreshes the Linear OAuth token.

    Linear rotates the refresh_token on every use, and the agent role has
    `secretsmanager:GetSecretValue` only (no Put). If the agent refreshed it
    would keep the rotated replacement only in memory for this one task and
    leave Secrets Manager holding the spent refresh_token. Linear accepts a
    spent one again for 30 minutes; on a workspace where no Lambda asks for a
    token in that time the next refresh is rejected and the workspace needs
    re-onboarding. So the resolver uses a still-valid stored token verbatim and
    fails CLOSED (empty string, reactions no-op) when the stored token is
    expiring. The trusted Lambda path (linear-oauth-resolver.ts, which has
    PutSecretValue) owns all refreshes.
    """

    @staticmethod
    def _stored(**overrides):
        from datetime import datetime, timedelta

        # Default: token expires in 30s so _is_expiring returns True.
        soon = (datetime.now(UTC) + timedelta(seconds=30)).isoformat().replace("+00:00", "Z")
        base = {
            "access_token": "lin_old",
            "refresh_token": "rt-old",
            "expires_at": soon,
            "scope": "read write",
            "client_id": "cid",
            "client_secret": "csec",
            "workspace_id": "ws-uuid",
            "workspace_slug": "acme",
            "installed_at": "2026-05-19T08:00:00Z",
            "updated_at": "2026-05-19T08:00:00Z",
            "installed_by_platform_user_id": "cog",
        }
        base.update(overrides)
        return base

    def test_expiring_token_fails_closed_without_network_call(self, monkeypatch, capfd):
        """Expiring stored token → empty string, and NO /oauth/token POST.

        This is the regression guard for the rotating-refresh-token bug: the
        agent must not consume the stored refresh_token.
        """
        import json
        from unittest.mock import patch as upatch

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(self._stored())}

        with (
            patch("boto3.client", return_value=mock_sm),
            upatch(
                "urllib.request.urlopen",
                side_effect=AssertionError("the agent asked Linear for a new token"),
            ) as urlopen_mock,
        ):
            assert resolve_linear_api_token({"linear_oauth_secret_arn": "arn:t"}) == ""
            urlopen_mock.assert_not_called()
        # The secret is read and never written: the Lambdas are its only writers.
        assert mock_sm.method_calls == [call.get_secret_value(SecretId="arn:t")]
        # Nothing cached on the fail-closed path: linear_reactions then skips its calls.
        assert os.environ.get("LINEAR_API_TOKEN") in (None, "")
        # ``shell.log`` writes to fd 1 directly, hence capfd.
        assert "stored token is expiring and the agent does not refresh" in capfd.readouterr().out
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_expiring_token_at_task_end_leaves_the_cached_one_in_place(self, monkeypatch):
        """``force`` at the end of a task, and no Lambda has stored a new token yet.

        Nothing is asked of Linear, and the final reaction is tried with the
        token the task started with.
        """
        import json
        from unittest.mock import patch as upatch

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_at_start")
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(self._stored())}

        with (
            patch("boto3.client", return_value=mock_sm),
            upatch(
                "urllib.request.urlopen",
                side_effect=AssertionError("the agent asked Linear for a new token"),
            ) as urlopen_mock,
        ):
            resolved = resolve_linear_api_token({"linear_oauth_secret_arn": "arn:t"}, force=True)
            urlopen_mock.assert_not_called()

        assert resolved == ""
        assert mock_sm.method_calls == [call.get_secret_value(SecretId="arn:t")]
        assert os.environ.get("LINEAR_API_TOKEN") == "lin_at_start"

    @pytest.mark.parametrize("bad_stamp", _MALFORMED_EXPIRES_AT)
    def test_malformed_expires_at_fails_closed_with_warn_log(self, monkeypatch, capfd, bad_stamp):
        """Unparseable expires_at is treated as expiring → fail closed, no network call."""
        import json
        from unittest.mock import patch as upatch

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        bad = self._stored(expires_at=bad_stamp)
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(bad)}

        with (
            patch("boto3.client", return_value=mock_sm),
            upatch("urllib.request.urlopen") as urlopen_mock,
        ):
            assert resolve_linear_api_token({"linear_oauth_secret_arn": "arn:t"}) == ""
            urlopen_mock.assert_not_called()
        assert f"malformed expires_at '{bad_stamp}'" in capfd.readouterr().out
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)

    def test_corrupted_secret_json_returns_empty_with_error_log(self, monkeypatch):
        """A corrupted SM payload → empty string return, no traceback."""
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": "this is { not } valid json",
        }
        with patch("boto3.client", return_value=mock_sm):
            assert resolve_linear_api_token({"linear_oauth_secret_arn": "arn:t"}) == ""
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)


class TestResolveJiraOauthToken:
    """Jira Cloud OAuth token resolves from per-tenant Secrets Manager.

    The orchestrator stamps `jira_oauth_secret_arn` into the task's
    channel_metadata at creation time. resolve_jira_oauth_token reads the
    secret JSON via boto3 and caches the access_token in `JIRA_API_TOKEN`
    for the agent-side Jira REST calls (jira_reactions).

    Unlike the Linear resolver, the agent NEVER refreshes the Jira token:
    Atlassian rotates the refresh_token on every use and the agent role has
    GetSecretValue only (no Put), so a refresh would burn the stored
    refresh_token and brick the tenant. See TestResolveJiraOauthTokenNoRefresh.
    """

    def test_returns_cached_value_without_calling_secrets_manager(self, monkeypatch):
        """Fast-path: if JIRA_API_TOKEN is already set, no SDK call fires."""
        monkeypatch.setenv("JIRA_API_TOKEN", "jira_oauth_cached")
        with patch("boto3.client") as mock_boto:
            assert resolve_jira_oauth_token() == "jira_oauth_cached"
            mock_boto.assert_not_called()

    def test_returns_empty_when_secret_arn_missing(self, monkeypatch):
        """Without channel_metadata.jira_oauth_secret_arn or env, no source — empty."""
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.delenv("JIRA_OAUTH_SECRET_ARN", raising=False)
        with patch("boto3.client") as mock_boto:
            assert resolve_jira_oauth_token() == ""
            mock_boto.assert_not_called()

    def test_clear_jira_task_credentials_removes_oauth_and_app_actor_values(
        self,
        monkeypatch,
    ):
        for name in (
            "JIRA_API_TOKEN",
            "JIRA_APP_ACTOR_CONFIGURED",
            "JIRA_APP_ACTOR_PROXY_URL",
            "JIRA_APP_ACTOR_SHARED_SECRET",
        ):
            monkeypatch.setenv(name, "stale")

        clear_jira_task_credentials()

        assert "JIRA_API_TOKEN" not in os.environ
        assert "JIRA_APP_ACTOR_CONFIGURED" not in os.environ
        assert "JIRA_APP_ACTOR_PROXY_URL" not in os.environ
        assert "JIRA_APP_ACTOR_SHARED_SECRET" not in os.environ

    def test_metadata_bound_task_clears_stale_app_actor_when_secret_arn_missing(
        self,
        monkeypatch,
    ):
        """A malformed next task cannot inherit another tenant's Forge credentials."""
        monkeypatch.delenv("JIRA_OAUTH_SECRET_ARN", raising=False)
        monkeypatch.setenv("JIRA_API_TOKEN", "previous-human-token")
        monkeypatch.setenv("JIRA_APP_ACTOR_CONFIGURED", "1")
        monkeypatch.setenv(
            "JIRA_APP_ACTOR_PROXY_URL",
            "https://previous.webtrigger.atlassian.app/public/trigger",
        )
        monkeypatch.setenv("JIRA_APP_ACTOR_SHARED_SECRET", "s" * 64)

        with patch("boto3.client") as mock_boto:
            assert resolve_jira_oauth_token({"jira_cloud_id": "next-tenant"}) == ""
            mock_boto.assert_not_called()

        assert "JIRA_API_TOKEN" not in os.environ
        assert "JIRA_APP_ACTOR_CONFIGURED" not in os.environ
        assert "JIRA_APP_ACTOR_PROXY_URL" not in os.environ
        assert "JIRA_APP_ACTOR_SHARED_SECRET" not in os.environ

    def test_returns_empty_when_region_missing(self, monkeypatch):
        """No region → can't construct boto3 client → empty + WARN, no SDK call."""
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.delenv("AWS_REGION", raising=False)
        monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
        with patch("boto3.client") as mock_boto:
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:test"}) == ""
            mock_boto.assert_not_called()

    def test_resolves_from_secrets_manager_and_caches_in_env(self, monkeypatch):
        """Happy path: channel_metadata carries the ARN, secret has access_token + future expiry."""
        from datetime import datetime, timedelta

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        token_payload = {
            "access_token": "jira_oauth_fresh",
            "refresh_token": "jira_refresh_xyz",
            "expires_at": future,
            "scope": "read:jira-work write:jira-work offline_access",
            "client_id": "cid",
            "client_secret": "csec",
            "cloud_id": "cloud-uuid",
            "site_url": "https://acme.atlassian.net",
            "installed_at": "2026-05-19T08:00:00Z",
            "updated_at": "2026-05-19T08:00:00Z",
            "installed_by_platform_user_id": "cog-sub",
        }
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(token_payload),
        }
        with patch("boto3.client", return_value=mock_sm):
            resolved = resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:test"})
            assert resolved == "jira_oauth_fresh"

        # Cached for subsequent reads.
        import os as _os

        assert _os.environ.get("JIRA_API_TOKEN") == "jira_oauth_fresh"
        # Reset for other tests.
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)

    def test_obtains_secretsmanager_client_via_platform_client(self, monkeypatch):
        """The Secrets Manager client is built through aws_session.platform_client
        (carrying the md/ solution User-Agent), not a naked boto3.client. (#319)"""
        from datetime import datetime, timedelta

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "jira_via_platform_client",
                    "refresh_token": "rt",
                    "expires_at": future,
                    "scope": "read:jira-work",
                    "client_id": "c",
                    "client_secret": "s",
                    "cloud_id": "cloud-uuid",
                    "site_url": "https://acme.atlassian.net",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with patch("aws_session.platform_client", return_value=mock_sm) as pc:
            resolved = resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:test"})
            assert resolved == "jira_via_platform_client"
            pc.assert_called_with("secretsmanager", region_name="us-east-1")
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)

    def test_graceful_skip_when_boto3_imports_unavailable(self, monkeypatch):
        """If the in-function boto3/platform_client import fails, the resolver
        degrades to '' rather than raising — the graceful-skip guard is preserved."""
        import builtins

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        real_import = builtins.__import__

        def fake_import(name, *args, **kwargs):
            if name == "boto3" or name == "aws_session":
                raise ImportError(f"simulated missing {name}")
            return real_import(name, *args, **kwargs)

        monkeypatch.setattr(builtins, "__import__", fake_import)
        assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:test"}) == ""
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)

    def test_resolves_forge_app_actor_even_when_oauth_token_is_expiring(self, monkeypatch):
        """Forge credentials are independent of the human 3LO token lifetime."""
        import json
        from datetime import datetime, timedelta

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        soon = (datetime.now(UTC) + timedelta(seconds=10)).isoformat().replace("+00:00", "Z")
        token_payload = {
            "access_token": "expired-human-token",
            "refresh_token": "refresh",
            "expires_at": soon,
            "scope": "read:jira-work write:jira-work",
            "client_id": "cid",
            "client_secret": "csec",
            "cloud_id": "cloud-uuid",
            "site_url": "https://acme.atlassian.net",
            "installed_at": "2026-05-19T08:00:00Z",
            "updated_at": "2026-05-19T08:00:00Z",
            "installed_by_platform_user_id": "cog-sub",
            "app_actor_proxy_url": ("https://install.webtrigger.atlassian.app/public/trigger"),
            "app_actor_shared_secret": "s" * 64,
            "app_actor_configured_at": "2026-07-23T00:00:00Z",
        }
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(token_payload)}

        with patch("boto3.client", return_value=mock_sm):
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:test"}) == ""

        assert os.environ["JIRA_APP_ACTOR_CONFIGURED"] == "1"
        assert os.environ["JIRA_APP_ACTOR_PROXY_URL"].endswith("/public/trigger")
        assert os.environ["JIRA_APP_ACTOR_SHARED_SECRET"] == "s" * 64
        monkeypatch.delenv("JIRA_APP_ACTOR_CONFIGURED", raising=False)
        monkeypatch.delenv("JIRA_APP_ACTOR_PROXY_URL", raising=False)
        monkeypatch.delenv("JIRA_APP_ACTOR_SHARED_SECRET", raising=False)

    def test_metadata_only_app_actor_configuration_fails_closed(self, monkeypatch):
        import json

        monkeypatch.setenv("AWS_REGION", "us-east-1")
        token_payload = {
            "access_token": "human-token",
            "refresh_token": "refresh",
            "expires_at": "2099-01-01T00:00:00Z",
            "app_actor_account_id": "app-account-1",
            "app_actor_proxy_url": ["not", "a", "string"],
            "app_actor_shared_secret": 123,
        }
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(token_payload)}

        with patch("boto3.client", return_value=mock_sm):
            assert (
                resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:metadata-only"})
                == "human-token"
            )

        assert os.environ["JIRA_APP_ACTOR_CONFIGURED"] == "1"
        assert "JIRA_APP_ACTOR_PROXY_URL" not in os.environ
        assert "JIRA_APP_ACTOR_SHARED_SECRET" not in os.environ
        monkeypatch.delenv("JIRA_APP_ACTOR_CONFIGURED", raising=False)

    def test_returns_empty_on_secrets_manager_access_denied(self, monkeypatch):
        """ClientError surfaces as empty + ERROR log, never crashes the agent."""
        from botocore.exceptions import ClientError

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        mock_sm = MagicMock()
        mock_sm.get_secret_value.side_effect = ClientError(
            {"Error": {"Code": "AccessDeniedException", "Message": "no perms"}},
            "GetSecretValue",
        )
        with patch("boto3.client", return_value=mock_sm):
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:test"}) == ""

    @pytest.mark.parametrize("payload", [[], 5, "scalar", True])
    def test_returns_empty_on_valid_non_object_secret_json(self, monkeypatch, payload):
        """Valid JSON scalars/lists must not escape as AttributeError."""
        import json

        monkeypatch.setenv("AWS_REGION", "us-east-1")
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(payload)}

        with patch("boto3.client", return_value=mock_sm):
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:non-object"}) == ""

        assert "JIRA_API_TOKEN" not in os.environ
        assert "JIRA_APP_ACTOR_CONFIGURED" not in os.environ

    def test_falls_back_to_env_var_when_channel_metadata_omits_arn(self, monkeypatch):
        """JIRA_OAUTH_SECRET_ARN env var is the back-compat fallback."""
        from datetime import datetime, timedelta

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        monkeypatch.setenv("JIRA_OAUTH_SECRET_ARN", "arn:from-env")
        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": __import__("json").dumps(
                {
                    "access_token": "jira_oauth_envpath",
                    "refresh_token": "rt",
                    "expires_at": future,
                    "scope": "read:jira-work",
                    "client_id": "c",
                    "client_secret": "s",
                    "cloud_id": "cl",
                    "site_url": "https://x.atlassian.net",
                    "installed_at": "x",
                    "updated_at": "x",
                    "installed_by_platform_user_id": "u",
                }
            ),
        }
        with patch("boto3.client", return_value=mock_sm):
            assert resolve_jira_oauth_token() == "jira_oauth_envpath"
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)


class TestResolveJiraOauthTokenNoRefresh:
    """The agent NEVER refreshes the Jira OAuth token.

    Atlassian rotates the refresh_token on every use, and the agent role has
    `secretsmanager:GetSecretValue` only (no Put). If the agent refreshed it
    would consume the stored refresh_token, keep the rotated replacement only
    in memory for this task, and leave Secrets Manager holding a dead
    refresh_token — bricking the tenant on the next resolve. So the resolver
    uses a still-valid stored token verbatim and fails CLOSED (empty string,
    advisory comments no-op) when the stored token is expiring. The trusted
    Lambda path (jira-oauth-resolver.ts, which has PutSecretValue) owns all
    refreshes.
    """

    @staticmethod
    def _stored(**overrides):
        from datetime import datetime, timedelta

        # Default: token expires in 30s so _is_expiring returns True.
        soon = (datetime.now(UTC) + timedelta(seconds=30)).isoformat().replace("+00:00", "Z")
        base = {
            "access_token": "jira_old",
            "refresh_token": "rt-old",
            "expires_at": soon,
            "scope": "read:jira-work write:jira-work",
            "client_id": "cid",
            "client_secret": "csec",
            "cloud_id": "cloud-uuid",
            "site_url": "https://acme.atlassian.net",
            "installed_at": "2026-05-19T08:00:00Z",
            "updated_at": "2026-05-19T08:00:00Z",
            "installed_by_platform_user_id": "cog",
        }
        base.update(overrides)
        return base

    def test_expiring_token_fails_closed_without_network_call(self, monkeypatch):
        """Expiring stored token → empty string, and NO /oauth/token POST.

        This is the regression guard for the rotating-refresh-token bug: the
        agent must not consume the stored refresh_token.
        """
        import json
        from unittest.mock import patch as upatch

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(self._stored())}

        with (
            patch("boto3.client", return_value=mock_sm),
            upatch("urllib.request.urlopen") as urlopen_mock,
        ):
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:t"}) == ""
            urlopen_mock.assert_not_called()
        # Nothing cached on the fail-closed path.
        import os as _os

        assert _os.environ.get("JIRA_API_TOKEN") in (None, "")
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)

    def test_valid_token_used_verbatim_without_network_call(self, monkeypatch):
        """A still-valid stored token is returned as-is, with no refresh POST."""
        import json
        from datetime import datetime, timedelta
        from unittest.mock import patch as upatch

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        future = (datetime.now(UTC) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")
        valid = self._stored(access_token="jira_valid", expires_at=future)
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(valid)}

        with (
            patch("boto3.client", return_value=mock_sm),
            upatch("urllib.request.urlopen") as urlopen_mock,
        ):
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:t"}) == "jira_valid"
            urlopen_mock.assert_not_called()
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)

    @pytest.mark.parametrize("bad_stamp", _MALFORMED_EXPIRES_AT)
    def test_malformed_expires_at_fails_closed(self, monkeypatch, bad_stamp):
        """Unparseable expires_at is treated as expiring → fail closed, no network call."""
        import json
        from unittest.mock import patch as upatch

        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        bad = self._stored(expires_at=bad_stamp)
        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {"SecretString": json.dumps(bad)}

        with (
            patch("boto3.client", return_value=mock_sm),
            upatch("urllib.request.urlopen") as urlopen_mock,
        ):
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:t"}) == ""
            urlopen_mock.assert_not_called()
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)

    def test_corrupted_secret_json_returns_empty_with_error_log(self, monkeypatch):
        """Corrupted SM payload → empty string return, no traceback."""
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")

        mock_sm = MagicMock()
        mock_sm.get_secret_value.return_value = {
            "SecretString": "this is { not } valid json",
        }
        with patch("boto3.client", return_value=mock_sm):
            assert resolve_jira_oauth_token({"jira_oauth_secret_arn": "arn:t"}) == ""
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
