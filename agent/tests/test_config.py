"""Unit tests for config.py — build_config and constants."""

import os
from datetime import UTC
from unittest.mock import MagicMock, call, patch

import pytest

from config import (
    build_config,
    clear_jira_task_credentials,
    resolve_jira_oauth_token,
    resolve_linear_api_token,
)
from models import TaskConfig
from shell import held_secret, hold_secret
from workflow import WorkflowValidationError, load_workflow
from workflow.models import RequiredInputs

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


class TestUsesPullRequest:
    @pytest.mark.parametrize(
        ("workflow_id", "expected"),
        [
            ("coding/pr-iteration-v1", True),
            ("coding/pr-review-v1", True),
            ("coding/restack-v1", True),
            ("coding/new-task-v1", False),
            ("default/agent-v1", False),
            ("knowledge/web-research-v1", False),
        ],
    )
    def test_shipped_workflow(self, workflow_id, expected):
        assert load_workflow(workflow_id).uses_pull_request is expected

    def test_build_config_reads_it_from_the_workflow_not_from_its_id(self, monkeypatch):
        # all_of holds a second name: the rule is "names pr_number", not "is [pr_number]".
        synthetic = load_workflow("coding/new-task-v1").model_copy(
            update={
                "id": "synthetic/on-a-pr-v1",
                "required_inputs": RequiredInputs(all_of=["task_description", "pr_number"]),
            }
        )
        monkeypatch.setattr("workflow.load_workflow", lambda workflow_id: synthetic)
        config = build_config(
            repo_url="owner/repo",
            task_description="x",
            github_token="ghp_test123",
            aws_region="us-east-1",
            resolved_workflow={"id": "synthetic/on-a-pr-v1", "version": "1.0.0"},
            pr_number="42",
        )
        assert config.is_pr_workflow is True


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

    def test_unloadable_workflow_raises(self):
        with pytest.raises(WorkflowValidationError, match="not found"):
            build_config(
                repo_url="owner/repo",
                github_token="ghp_test123",
                task_description="x",
                aws_region="us-east-1",
                resolved_workflow={"id": "knowledge/mystery-v1", "version": "1.0.0"},
            )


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
        # For the repository alone: the token that was passed in counts.
        with pytest.raises(ValueError, match=r"^repo_url is required \(e\.g\., 'owner/repo'\)$"):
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


class TestGitHubTokenOfATask:
    """build_config gives a task a GitHub token when the task has a repository,
    whatever its workflow. ``requires_repo: false`` leaves the repository
    optional: a task of such a workflow that names one is cloned, and the clone
    needs the token.

    ``resolve_github_token`` is stubbed: it answers with the token of the
    process (``GITHUB_TOKEN``, or the secret that ``GITHUB_TOKEN_SECRET_ARN``
    names)."""

    @pytest.mark.parametrize("workflow_id", ["default/agent-v1", "knowledge/web-research-v1"])
    @pytest.mark.parametrize("passed_in", ["", "ghp_passed_in"])
    def test_task_without_a_repository_gets_none_and_none_is_resolved(self, workflow_id, passed_in):
        with patch("config.resolve_github_token", return_value="ghp_resolved") as resolve:
            config = build_config(
                task_description="Summarise these papers",
                github_token=passed_in,
                aws_region="us-east-1",
                resolved_workflow={"id": workflow_id, "version": "1.0.0"},
            )

        assert config.github_token == ""
        resolve.assert_not_called()

    @pytest.mark.parametrize(
        "workflow_id", ["default/agent-v1", "knowledge/web-research-v1", "coding/new-task-v1"]
    )
    @pytest.mark.parametrize(
        ("passed_in", "expected"), [("", "ghp_resolved"), ("ghp_passed_in", "ghp_passed_in")]
    )
    def test_task_with_a_repository_gets_the_token_whatever_its_workflow(
        self, workflow_id, passed_in, expected
    ):
        with patch("config.resolve_github_token", return_value="ghp_resolved"):
            config = build_config(
                repo_url="owner/repo",
                task_description="Fix the flaky test",
                github_token=passed_in,
                aws_region="us-east-1",
                resolved_workflow={"id": workflow_id, "version": "1.0.0"},
            )

        assert config.github_token == expected

    def test_repository_named_in_the_environment_counts(self, monkeypatch):
        # REPO_URL names the repository of a local run, and the task is cloned from it.
        monkeypatch.setenv("REPO_URL", "owner/repo")
        with patch("config.resolve_github_token", return_value="ghp_resolved"):
            config = build_config(
                task_description="Fix the flaky test",
                aws_region="us-east-1",
                resolved_workflow={"id": "default/agent-v1", "version": "1.0.0"},
            )

        assert (config.repo_url, config.github_token) == ("owner/repo", "ghp_resolved")


class TestResolveLinearApiToken:
    """Phase 2.0b-O2: token resolves from per-workspace Secrets Manager.

    The orchestrator stamps `linear_oauth_secret_arn` into the task's
    channel_metadata at creation time. resolve_linear_api_token reads
    the secret JSON via boto3 and holds the access_token as
    `LINEAR_API_TOKEN` for linear_reactions.
    """

    def test_returns_cached_value_without_calling_secrets_manager(self, monkeypatch):
        """Fast-path: if LINEAR_API_TOKEN is already set, no SDK call fires."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_oauth_cached")
        with patch("boto3.client") as mock_boto:
            assert resolve_linear_api_token() == "lin_oauth_cached"
            mock_boto.assert_not_called()

    def test_returns_the_token_it_holds_without_calling_secrets_manager(self, monkeypatch):
        """The same fast path for the token an earlier call of the task resolved."""
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        hold_secret("LINEAR_API_TOKEN", "lin_held")
        with patch("boto3.client") as mock_boto:
            assert resolve_linear_api_token({"linear_oauth_secret_arn": "arn:t"}) == "lin_held"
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

    def test_resolves_from_secrets_manager_and_holds_the_token(self, monkeypatch):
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

        # Held in the process for subsequent reads, and not put into its environment.
        assert held_secret("LINEAR_API_TOKEN") == "lin_oauth_fresh"
        assert "LINEAR_API_TOKEN" not in os.environ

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

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        hold_secret("LINEAR_API_TOKEN", "lin_old")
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
        assert held_secret("LINEAR_API_TOKEN") == "lin_new"
        assert "LINEAR_API_TOKEN" not in os.environ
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
        hold_secret("LINEAR_API_TOKEN", "lin_oauth_vault_at_start")
        mock_client = MagicMock()
        mock_client.get_workload_access_token_for_user_id.return_value = {
            "workloadAccessToken": "wat-xyz",
        }
        mock_client.get_resource_oauth2_token.return_value = {"accessToken": "lin_oauth_vault"}
        with patch("boto3.client", return_value=mock_client):
            assert resolve_linear_api_token(self._meta(), force=True) == "lin_oauth_vault"

        assert held_secret("LINEAR_API_TOKEN") == "lin_oauth_vault"
        assert "LINEAR_API_TOKEN" not in os.environ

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
        # Nothing held on the fail-closed path: linear_reactions then skips its calls.
        assert held_secret("LINEAR_API_TOKEN") == ""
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

        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        hold_secret("LINEAR_API_TOKEN", "lin_at_start")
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
        assert held_secret("LINEAR_API_TOKEN") == "lin_at_start"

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
    secret JSON via boto3 and holds the access_token as `JIRA_API_TOKEN`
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

    def test_returns_the_token_it_holds_without_calling_secrets_manager(self, monkeypatch):
        """The same fast path for the token an earlier call of the task resolved."""
        monkeypatch.delenv("JIRA_API_TOKEN", raising=False)
        monkeypatch.delenv("JIRA_OAUTH_SECRET_ARN", raising=False)
        hold_secret("JIRA_API_TOKEN", "jira_oauth_held")
        with patch("boto3.client") as mock_boto:
            assert resolve_jira_oauth_token() == "jira_oauth_held"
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
        names = (
            "JIRA_API_TOKEN",
            "JIRA_APP_ACTOR_CONFIGURED",
            "JIRA_APP_ACTOR_PROXY_URL",
            "JIRA_APP_ACTOR_SHARED_SECRET",
        )
        for name in names:
            monkeypatch.setenv(name, "stale")
            hold_secret(name, "stale")

        clear_jira_task_credentials()

        assert "JIRA_API_TOKEN" not in os.environ
        assert "JIRA_APP_ACTOR_CONFIGURED" not in os.environ
        assert "JIRA_APP_ACTOR_PROXY_URL" not in os.environ
        assert "JIRA_APP_ACTOR_SHARED_SECRET" not in os.environ
        # ... and none is held any more.
        assert [held_secret(name) for name in names] == [""] * len(names)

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

    def test_resolves_from_secrets_manager_and_holds_the_token(self, monkeypatch):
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

        # Held in the process for subsequent reads, and not put into its environment.
        assert held_secret("JIRA_API_TOKEN") == "jira_oauth_fresh"
        assert "JIRA_API_TOKEN" not in os.environ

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

    def test_resolves_forge_app_actor_even_when_oauth_token_is_expiring(self, monkeypatch, capfd):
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

        assert held_secret("JIRA_APP_ACTOR_CONFIGURED") == "1"
        assert held_secret("JIRA_APP_ACTOR_PROXY_URL").endswith("/public/trigger")
        assert held_secret("JIRA_APP_ACTOR_SHARED_SECRET") == "s" * 64
        assert [name for name in os.environ if name.startswith("JIRA_APP_ACTOR_")] == []
        # ``shell.log`` writes to fd 1 directly, hence capfd.
        assert "Forge app-actor writes remain enabled." in capfd.readouterr().out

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

        assert held_secret("JIRA_APP_ACTOR_CONFIGURED") == "1"
        assert held_secret("JIRA_APP_ACTOR_PROXY_URL") == ""
        assert held_secret("JIRA_APP_ACTOR_SHARED_SECRET") == ""
        assert [name for name in os.environ if name.startswith("JIRA_APP_ACTOR_")] == []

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

        assert held_secret("JIRA_API_TOKEN") == ""
        assert held_secret("JIRA_APP_ACTOR_CONFIGURED") == ""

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
        # Nothing held on the fail-closed path.
        assert held_secret("JIRA_API_TOKEN") == ""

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
