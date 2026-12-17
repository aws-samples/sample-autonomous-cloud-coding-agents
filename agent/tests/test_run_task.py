"""Tests of ``pipeline.run_task``: the decisions it makes around the agent.

``run_task`` hands the task's fields to the configuration, picks the post-hooks a
workflow gets, and passes what they return on to the verdict, the task record, the
Linear issue and the memory. The functions it calls have tests of their own; each
test here fails when ``run_task`` stops making one of those calls, or makes it with
something else.

The repository setup, the agent and the post-hooks are stubbed, and so is what a
task writes outside its container: the task record, the memory, the requests to
its issue tracker.
The workflow files, the configuration and the system prompt are the real ones.
"""

import hashlib
import io
import json
import os
import re
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

import repo
import runner
import shell
from config import NEEDS_INPUT_MARKER
from linear_reactions import react_task_finished
from models import AgentResult, RepoSetup
from pipeline import run_task
from post_hooks import VerifyOutcome
from workflow import load_workflow

_CLONE = "/workspace/repo"
_PR_URL = "https://github.com/o/r/pull/1"


def _workflow(workflow_id: str) -> dict:
    """The workflow of a task, as the orchestrator pins it in the payload."""
    return {"id": workflow_id, "version": "1.0.0"}


def _agent_succeeded(**fields) -> AgentResult:
    return AgentResult(status="success", turns=2, num_turns=2, cost_usd=0.01, **fields)


def _run_task(
    agent_result: AgentResult | None = None,
    *,
    setup: RepoSetup | None = None,
    setup_error: Exception | None = None,
    build: VerifyOutcome | None = None,
    agent_notes: str | None = None,
    **task_fields,
) -> SimpleNamespace:
    """Run task ``t-1`` on repository ``o/r`` with the repository setup, the agent
    and the post-hooks stubbed.

    ``agent_result`` is what the agent returns (a success by default), ``build``
    what the post-agent build returns (passed by default) and ``agent_notes`` the
    "Agent notes" section of the pull request. ``ensure_pr`` answers ``_PR_URL``.
    ``setup_error`` is what the repository setup raises instead of returning.
    The stubbed agent starts in the environment the runner prepares for the real
    one. The eyes on a Linear issue are not posted (their id is ``reaction-42``);
    what the task posts to its issue tracker besides goes to ``requests_post``
    and what it reads there to ``requests_get``, which both answer 200.
    ``task_fields`` go to ``run_task`` as they are. Returns the result, the stubs
    the tests assert on, the prompt, system prompt, working directory and
    configuration the agent was started with, and three lookups of a variable:
    ``clone_getenv`` in the environment the repository was set up in, ``getenv``
    in the one the agent was started with, ``command_getenv`` in the one a
    repository command would have got then."""
    run = SimpleNamespace()
    task: dict[str, Any] = {
        "repo_url": "o/r",
        "task_description": "x",
        "github_token": "ghp_test",
        "aws_region": "us-east-1",
        "task_id": "t-1",
        **task_fields,
    }

    def setup_repo(_config, progress=None):
        run.clone_getenv = dict(os.environ).get
        if setup_error:
            raise setup_error
        return setup or RepoSetup(repo_dir=_CLONE, branch="bgagent/test/branch")

    async def run_agent(prompt, system_prompt, config, cwd=None, trajectory=None):
        run.prompt, run.system_prompt, run.cwd, run.config = prompt, system_prompt, cwd, config
        runner._setup_agent_env(config)
        # A lookup and not the copy itself: pytest --showlocals prints ``run``.
        run.getenv = dict(os.environ).get
        run.command_getenv = shell._clean_env().get
        return agent_result or _agent_succeeded()

    span = MagicMock()
    span.__enter__ = MagicMock(return_value=span)
    span.__exit__ = MagicMock(return_value=False)
    with (
        patch("runner.run_agent", side_effect=run_agent),
        patch("repo.setup_repo", side_effect=setup_repo) as run.setup_repo,
        patch("pipeline.task_span", return_value=span),
        patch("pipeline.task_state") as task_state,
        patch("pipeline.reconcile_agent_branch") as run.reconcile_agent_branch,
        patch("pipeline.ensure_committed", return_value=False) as run.ensure_committed,
        patch(
            "pipeline.verify_build", return_value=build or VerifyOutcome(passed=True)
        ) as run.verify_build,
        patch("pipeline.verify_lint", return_value=VerifyOutcome(passed=True)) as run.verify_lint,
        patch("pipeline.ensure_pr", return_value=_PR_URL) as run.ensure_pr,
        patch("pipeline._extract_agent_notes", return_value=agent_notes),
        patch(
            "pipeline.agent_memory.write_task_episode", return_value=True
        ) as run.write_task_episode,
        patch(
            "pipeline.agent_memory.write_repo_learnings", return_value=True
        ) as run.write_repo_learnings,
        patch("pipeline.get_disk_usage", return_value=0),
        patch("pipeline.print_metrics"),
        patch("pipeline.react_task_started", return_value="reaction-42"),
        patch("pipeline.react_task_finished", wraps=react_task_finished) as run.react_task_finished,
        patch(
            "requests.post",
            return_value=MagicMock(status_code=200, content=b"{}", **{"json.return_value": {}}),
        ) as run.requests_post,
        patch(
            "requests.get",
            return_value=MagicMock(status_code=200, **{"json.return_value": {}}),
        ) as run.requests_get,
    ):
        task_state.get_task.return_value = None  # the task was not cancelled
        run.result = run_task(**task)
    run.write_terminal = task_state.write_terminal
    return run


class TestTaskFieldsReachWhatUsesThem:
    """The orchestrator sends the blueprint's settings and the task's branches as
    arguments of ``run_task``. One that is dropped on the way is replaced by a
    default, and nothing fails."""

    def test_fields_are_on_the_configuration_of_the_repository_setup_and_the_agent(self):
        fields: dict[str, Any] = {
            "issue_number": "42",
            "anthropic_model": "global.anthropic.claude-sonnet-4-6",
            "max_turns": 7,  # not 10, which the configuration falls back to
            "max_budget_usd": 1.5,
            "build_command": "npm run build",
            "lint_command": "npm run lint",
            "branch_name": "bgagent/t-1/login-page",
            "base_branch": "bgagent/t-0/session-store",
            "merge_branches": ["bgagent/t-00/schema"],
            "approval_timeout_s": 600,
            "initial_approvals": ["tool_type:Read"],
        }

        # With the orchestrator's context, as for every deployed task: the issue
        # is then not fetched from GitHub in the container.
        run = _run_task(hydrated_context={"user_prompt": "Fix the login page"}, **fields)

        assert {name: getattr(run.config, name) for name in fields} == fields
        # The repository setup, which branches the task off its predecessor and
        # runs the baseline build, works from the same configuration.
        assert run.setup_repo.call_args.args[0] is run.config

    def test_instructions_of_the_blueprint_are_in_the_system_prompt(self):
        # They do not travel in the configuration: the pipeline hands them to
        # the builder of the system prompt itself.
        run = _run_task(system_prompt_overrides="Always run the linter.")

        assert "Always run the linter." in run.system_prompt

    def test_build_and_lint_gates_run_the_commands_of_the_blueprint(self):
        run = _run_task(build_command="npm run build", lint_command="npm run lint")

        run.verify_build.assert_called_once_with(_CLONE, "npm run build")
        run.verify_lint.assert_called_once_with(_CLONE, "npm run lint")


class TestAttachmentsOfATaskWithARepository:
    def test_attachment_is_in_the_clone_and_named_in_the_prompt(self, tmp_path):
        image = b"not really a PNG"
        s3 = MagicMock()
        s3.get_object.return_value = {"Body": io.BytesIO(image)}

        with patch("aws_session.tenant_client", return_value=s3):
            run = _run_task(
                setup=RepoSetup(repo_dir=str(tmp_path), branch="bgagent/test/branch"),
                attachments=[
                    {
                        "attachment_id": "att-1",
                        "type": "image",
                        "content_type": "image/png",
                        "filename": "shot.png",
                        "s3_uri": "s3://attachments-bkt/attachments/u-1/t-1/att-1/shot.png",
                        "s3_version_id": "v1",
                        "size_bytes": len(image),
                        "checksum_sha256": hashlib.sha256(image).hexdigest(),
                    }
                ],
            )

        # The agent learns of the file from its prompt alone: the path named there
        # has to be the file, inside the directory the agent works in.
        named = re.search(r"`Read (\S+)`", run.prompt)
        assert named, run.prompt
        path = Path(named.group(1))
        assert path.is_relative_to(run.cwd)
        assert path.read_bytes() == image


class TestWhichRunsAreHeldForInput:
    """Clarify-and-hold: the agent of a new task asks a question instead of guessing.
    Nothing is built and no pull request is opened; the question is the task's
    answer. ``test_pipeline.py`` tests the hold after a ``request_clarification``
    call; these are the older way into it, and the runs that must not be held."""

    def test_marker_that_opens_the_last_message_holds_the_task(self, tmp_path):
        # The older signal, kept for a model that types the marker instead of
        # calling the tool.
        run = _run_task(
            _agent_succeeded(result_text=f"{NEEDS_INPUT_MARKER}\nWhich page is slow?"),
            # Not a repository: nothing was pushed, as after a question.
            setup=RepoSetup(repo_dir=str(tmp_path), branch="bgagent/test/branch"),
        )

        run.verify_build.assert_not_called()
        run.ensure_pr.assert_not_called()
        # What the platform reads as "asked a question": nothing changed, and an
        # answer. The requester is shown the question without the marker.
        assert run.result["code_changed"] is False
        assert run.result["answer_text"] == "Which page is slow?"

    def test_task_whose_agent_asked_nothing_is_not_held(self):
        run = _run_task(_agent_succeeded(result_text="The login page caches its queries now."))

        run.verify_build.assert_called_once()
        run.ensure_pr.assert_called_once()

    def test_iteration_on_a_pull_request_is_not_held(self):
        # An iteration answers a question through its own path (no commit, the
        # last message is the answer), and it may have committed before it asked.
        # A hold skips the push: held, those commits would stay in the container.
        run = _run_task(
            _agent_succeeded(clarification_question="Which page is slow?"),
            resolved_workflow=_workflow("coding/pr-iteration-v1"),
            pr_number="7",
        )

        run.verify_build.assert_called_once()
        run.ensure_pr.assert_called_once()


class TestPostHooksOfAPullRequestTask:
    """A task on an existing pull request ends in the post-hooks its workflow
    declares: an iteration adds commits to the pull request, a review only reads
    it."""

    @pytest.mark.parametrize(
        ("workflow_id", "strategy", "writes"),
        [
            pytest.param("coding/pr-iteration-v1", "push_resolve", True, id="iteration"),
            pytest.param("coding/pr-review-v1", "resolve", False, id="review"),
        ],
    )
    def test_post_hooks_follow_the_workflow(self, workflow_id, strategy, writes):
        run = _run_task(resolved_workflow=_workflow(workflow_id), pr_number="7")

        # What ensure_pr does to the pull request: push and look it up for an
        # iteration, look it up only for a review. Its default, "create", is for a
        # task that opens its own pull request.
        assert run.ensure_pr.call_args.kwargs["strategy"] == strategy
        # A review is read-only: neither the repair of the branch nor the
        # safety-net commit may run on the pull request under review.
        assert run.reconcile_agent_branch.called is writes
        assert run.ensure_committed.called is writes


class TestBuildThatRanIntoItsTimeLimit:
    def test_task_fails_with_the_timeout_marker(self):
        # The build was killed at its time limit, which is not a failed build. The
        # platform tells the two apart by this marker in the task's error.
        run = _run_task(build=VerifyOutcome(passed=False, timed_out=True))

        assert run.result["status"] == "error"
        assert "build_ok=timeout" in run.result["error"]


class TestWhatIsWrittenToMemory:
    """After a task the pipeline files an episode in memory, and the agent's notes
    as learnings about the repository. A later task is given what is stored under
    its repository, or under its user when it has no repository."""

    def test_task_without_a_repository_is_filed_under_its_user(self, monkeypatch):
        monkeypatch.setenv("ARTIFACTS_BUCKET_NAME", "artifacts-bkt")
        with patch("aws_session.tenant_client"):  # the upload of the answer
            run = _run_task(
                _agent_succeeded(result_text="Token buckets suit this API."),
                repo_url="",
                resolved_workflow=_workflow("knowledge/web-research-v1"),
                user_id="u-1",
                memory_id="mem-1",
            )

        assert run.result["status"] == "success"
        run.write_task_episode.assert_called_once()
        # The namespace context hydration reads for a task without a repository.
        assert run.write_task_episode.call_args.kwargs["actor"] == "user:u-1"

    def test_notes_of_a_task_with_a_repository_are_filed_under_the_repository(self):
        run = _run_task(memory_id="mem-1", agent_notes="The tests need Node 22.")

        run.write_task_episode.assert_called_once()
        episode = run.write_task_episode.call_args.kwargs
        assert episode["actor"] == "o/r"
        assert episode["self_feedback"] == "The tests need Node 22."
        run.write_repo_learnings.assert_called_once_with(
            memory_id="mem-1", repo="o/r", task_id="t-1", learnings="The tests need Node 22."
        )
        assert run.result["memory_written"] is True


class TestHowAFinishedTaskIsRecorded:
    """The terminal write is the record of the task: the API and the notifications
    read its status from it, the budget roll-up its cost."""

    def test_green_build_with_a_pull_request_is_recorded_as_completed(self):
        run = _run_task()

        run.write_terminal.assert_called_once()
        task_id, status, record = run.write_terminal.call_args.args
        assert (task_id, status) == ("t-1", "COMPLETED")
        expected = {
            "status": "success",
            "pr_url": _PR_URL,
            "build_passed": True,
            "lint_passed": True,
            "cost_usd": 0.01,
            "turns_attempted": 2,
        }
        assert {name: record[name] for name in expected} == expected

    def test_build_that_regressed_is_recorded_as_failed(self):
        # The build passed before the agent ran and fails after it.
        run = _run_task(
            build=VerifyOutcome(passed=False),
            channel_source="linear",
            channel_metadata={"linear_issue_id": "iss-1"},
        )

        _task_id, status, record = run.write_terminal.call_args.args
        assert status == "FAILED"
        assert record["build_passed"] is False
        # The Linear issue gets the failure mark in place of the eyes posted at the
        # start, although a pull request was opened for the red build.
        finished = run.react_task_finished.call_args.kwargs
        assert finished["success"] is False
        assert finished["started_reaction_id"] == "reaction-42"


_TASK_ENVIRON = {
    "GIT_AUTHOR_NAME": "bgagent",
    "GIT_AUTHOR_EMAIL": "bgagent@noreply.github.com",
    "GIT_COMMITTER_NAME": "bgagent",
    "GIT_COMMITTER_EMAIL": "bgagent@noreply.github.com",
    "GITHUB_TOKEN": "ghp_test",
    "GH_TOKEN": "ghp_test",
    "TASK_ID": "t-1",
    "PROMPT_VERSION": "1c9c10e027a2",
    "WORKFLOW_ID": "coding/new-task-v1",
    "WORKFLOW_STEP": "implement",
}

_FORGE_PROXY = "https://t-1.webtrigger.atlassian.app/public/trigger"

# For each issue tracker: what Secrets Manager holds; the names under which a
# task from that tracker holds it; the issue of the task; and where the feedback
# on that issue goes, with which token. The Forge proxy of a Jira tenant takes no
# token: a request to it is signed, and is only made with the proxy's key.
_TRACKERS = {
    "linear": (
        {"access_token": "lin_oauth_of_the_task"},
        {"LINEAR_API_TOKEN": "lin_oauth_of_the_task"},
        {"linear_issue_id": "iss-1"},
        ("https://api.linear.app/graphql", "lin_oauth_of_the_task"),
    ),
    "jira": (
        {
            "access_token": "jira_oauth_of_the_task",
            "app_actor_proxy_url": _FORGE_PROXY,
            "app_actor_shared_secret": "forge_secret_of_the_task_0123456789",
        },
        {
            "JIRA_API_TOKEN": "jira_oauth_of_the_task",
            "JIRA_APP_ACTOR_CONFIGURED": "1",
            "JIRA_APP_ACTOR_PROXY_URL": _FORGE_PROXY,
            "JIRA_APP_ACTOR_SHARED_SECRET": "forge_secret_of_the_task_0123456789",
        },
        {"jira_cloud_id": "cloud-1", "jira_issue_key": "KAN-1"},
        (_FORGE_PROXY, None),
    ),
}


def _environ_watch() -> Callable[[], set[str]]:
    """Returns a function that names the variables that have changed since this
    call. The copy of the environment stays in here: in a failed comparison, or in
    a local that pytest ``--showlocals`` prints, it would show the host's variables."""
    before = dict(os.environ)

    def changed() -> set[str]:
        return {
            name
            for name in before.keys() | os.environ.keys()
            if before.get(name) != os.environ.get(name)
        }

    return changed


class TestWhatATaskLeavesInTheEnvironment:
    """A task puts into the environment of the process what git, ``gh``, the agent
    and the commit hook read there. The credentials of its issue tracker it holds
    in the process instead (``shell.hold_secret``). The process can go on after
    the task: a server that takes the next one, a script, this test run.
    ``run_task`` leaves the environment as it found it, and holds nothing."""

    @pytest.fixture(params=["unset", "set"])
    def caller(self, request, monkeypatch) -> None:
        """The process that calls ``run_task`` has none of the variables of
        ``_TASK_ENVIRON``, or a value of its own in each."""
        for name in _TASK_ENVIRON:
            if request.param == "unset":
                monkeypatch.delenv(name, raising=False)
            else:
                monkeypatch.setenv(name, f"the caller's {name}")

    @pytest.fixture(params=_TRACKERS)
    def tracker(self, request, monkeypatch) -> SimpleNamespace:
        """A task from Linear or from Jira, in a process that has none of the
        tracker's credentials. Returns the fields of the task, the names it
        holds the credentials under, and where its feedback goes with which
        token."""
        stored, credentials, issue, feedback = _TRACKERS[request.param]
        for name in credentials:
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        secrets_manager = MagicMock()
        secrets_manager.get_secret_value.return_value = {
            "SecretString": json.dumps({**stored, "expires_at": "2999-01-01T00:00:00Z"})
        }
        monkeypatch.setattr("aws_session.platform_client", MagicMock(return_value=secrets_manager))
        arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:tracker-oauth"
        return SimpleNamespace(
            fields={
                "channel_source": request.param,
                "channel_metadata": {f"{request.param}_oauth_secret_arn": arn, **issue},
            },
            credentials=credentials,
            feedback=feedback,
        )

    def test_agent_sees_the_values_of_the_task_and_the_caller_gets_its_own_back(self, caller):
        changed = _environ_watch()

        run = _run_task(prompt_version="1c9c10e027a2")

        assert {name: run.getenv(name) for name in _TASK_ENVIRON} == _TASK_ENVIRON
        assert changed() == set()

    def test_task_that_fails_leaves_it_as_it_found_it(self, caller):
        changed = _environ_watch()

        # The clone fails after the variables were set for it.
        with pytest.raises(RuntimeError, match="clone failed"):
            _run_task(setup_error=RuntimeError("clone failed"), prompt_version="1c9c10e027a2")

        assert changed() == set()

    def test_task_without_a_repository_leaves_it_as_it_found_it(self, caller, monkeypatch):
        # It returns before run_task sets any of the variables, and it has no
        # GitHub token: the runner takes the caller's away while the agent runs.
        monkeypatch.setenv("ARTIFACTS_BUCKET_NAME", "artifacts-bkt")
        changed = _environ_watch()

        with patch("aws_session.tenant_client"):  # the upload of the answer
            run = _run_task(
                _agent_succeeded(result_text="Token buckets suit this API."),
                repo_url="",
                resolved_workflow=_workflow("knowledge/web-research-v1"),
            )

        assert run.result["status"] == "success"
        run.setup_repo.assert_not_called()
        assert [name for name in ("GITHUB_TOKEN", "GH_TOKEN") if run.getenv(name) is not None] == []
        assert changed() == set()

    def test_token_the_configuration_fetched_is_gone_after_the_task(self, monkeypatch):
        # A payload without a token, as on ECS: the configuration reads the token
        # from Secrets Manager and keeps it in GITHUB_TOKEN.
        fetched = "ghp_from_secrets_manager"
        secrets_manager = MagicMock()
        secrets_manager.get_secret_value.return_value = {"SecretString": fetched}
        monkeypatch.setenv(
            "GITHUB_TOKEN_SECRET_ARN",
            "arn:aws:secretsmanager:us-east-1:123456789012:secret:github-token",
        )
        changed = _environ_watch()

        with patch("aws_session.platform_client", return_value=secrets_manager):
            run = _run_task(github_token="")

        assert run.getenv("GITHUB_TOKEN") == fetched
        assert changed() == set()

    def test_what_the_runner_changes_for_the_agent_is_undone_after_the_task(self, monkeypatch):
        # The runner switches Claude Code to Bedrock, and takes the variables of
        # the agent's own instrumentation away from the programs the agent starts.
        monkeypatch.delenv("CLAUDE_CODE_USE_BEDROCK", raising=False)
        monkeypatch.setenv("OTEL_PYTHON_DISTRO", "aws_distro")
        for_the_agent = {"CLAUDE_CODE_USE_BEDROCK": "1", "OTEL_PYTHON_DISTRO": None}
        changed = _environ_watch()

        run = _run_task()

        assert {name: run.getenv(name) for name in for_the_agent} == for_the_agent
        assert changed() == set()

    def test_tracker_credentials_are_held_not_exported_and_dropped_after_the_task(self, tracker):
        changed = _environ_watch()

        run = _run_task(**tracker.fields)

        # Neither the agent nor a command of the repository is started with one.
        assert [name for name in tracker.credentials if run.getenv(name) is not None] == []
        assert [name for name in tracker.credentials if run.command_getenv(name) is not None] == []
        # The feedback on the issue is sent with them all the same.
        sent = {
            (request.args[0], request.kwargs["headers"].get("Authorization"))
            for request in run.requests_post.call_args_list + run.requests_get.call_args_list
        }
        assert sent == {tracker.feedback}
        assert [name for name in tracker.credentials if shell.held_secret(name)] == []
        assert changed() == set()

    def test_task_of_a_tracker_that_fails_leaves_no_credential_behind(self, tracker):
        changed = _environ_watch()

        with pytest.raises(RuntimeError, match="clone failed"):
            _run_task(setup_error=RuntimeError("clone failed"), **tracker.fields)

        assert [name for name in tracker.credentials if shell.held_secret(name)] == []
        assert changed() == set()

    def test_tracker_credentials_of_the_caller_are_back_after_the_task(self, tracker, monkeypatch):
        for name in tracker.credentials:
            monkeypatch.setenv(name, f"the caller's {name}")
        changed = _environ_watch()

        _run_task(**tracker.fields)

        assert changed() == set()


_ANSWER = "The parser is in src/parse.py."
_GITHUB_TOKEN_VARIABLES = ["GITHUB_TOKEN", "GH_TOKEN"]


def _holding_the_token(getenv: Callable[[str], str | None]) -> list[str]:
    """Those of the two GitHub token variables that hold the task's token in the
    environment ``getenv`` looks into. Names, not values: a value is a credential."""
    return [name for name in _GITHUB_TOKEN_VARIABLES if getenv(name) == _TASK_ENVIRON[name]]


class TestTaskOfARepositoryOptionalWorkflowThatNamesARepository:
    """default/agent-v1 and knowledge/web-research-v1 leave the repository optional.
    A task of theirs whose request names one has it cloned for the agent to read,
    and delivers the agent's answer as the artifact, as a task without one does."""

    _OPTIONAL = ("default/agent-v1", "knowledge/web-research-v1")

    @pytest.fixture(autouse=True)
    def _artifacts_bucket(self, monkeypatch):
        """The bucket the answer is uploaded to; ``self.s3`` is the client it gets."""
        monkeypatch.setenv("ARTIFACTS_BUCKET_NAME", "artifacts-bkt")
        with patch("aws_session.tenant_client") as tenant_client:
            self.s3 = tenant_client.return_value
            yield

    @pytest.mark.parametrize("workflow_id", _OPTIONAL)
    def test_token_is_there_for_the_clone_and_not_in_the_environment_of_the_agent(
        self, workflow_id, monkeypatch
    ):
        # The process that calls run_task has a token of its own in both
        # variables: the agent does not get that one either.
        for name in _GITHUB_TOKEN_VARIABLES:
            monkeypatch.setenv(name, f"the caller's {name}")
        changed = _environ_watch()

        run = _run_task(
            _agent_succeeded(result_text=_ANSWER), resolved_workflow=_workflow(workflow_id)
        )

        assert _holding_the_token(run.clone_getenv) == _GITHUB_TOKEN_VARIABLES
        # Unset when the agent starts, not empty: neither the agent nor a command
        # it starts finds the variable.
        for getenv in (run.getenv, run.command_getenv):
            assert [name for name in _GITHUB_TOKEN_VARIABLES if getenv(name) is not None] == []
        assert not run.config.github_token
        assert run.result["status"] == "success"
        assert changed() == set()

    def test_token_is_out_of_the_environment_before_the_runner_prepares_it(self):
        # The pipeline removes the variables itself once the clone is done: here
        # the runner changes nothing, and the agent still starts without them.
        with patch("runner._setup_agent_env"):
            run = _run_task(
                _agent_succeeded(result_text=_ANSWER),
                resolved_workflow=_workflow("default/agent-v1"),
            )

        assert _holding_the_token(run.clone_getenv) == _GITHUB_TOKEN_VARIABLES
        assert [name for name in _GITHUB_TOKEN_VARIABLES if run.getenv(name) is not None] == []

    def test_coding_task_keeps_the_token(self):
        run = _run_task()

        assert _holding_the_token(run.clone_getenv) == _GITHUB_TOKEN_VARIABLES
        assert _holding_the_token(run.getenv) == _GITHUB_TOKEN_VARIABLES
        assert run.config.github_token == _TASK_ENVIRON["GITHUB_TOKEN"]

    def test_task_that_requires_its_repository_and_delivers_an_artifact_keeps_the_token(self):
        # coding/new-task-v1 with an artifact as its primary outcome. No such
        # workflow ships; the rule reads requires_repo, not the outcome.
        coding = load_workflow("coding/new-task-v1")
        outcomes = coding.terminal_outcomes.model_copy(update={"primary": "artifact"})
        planning = coding.model_copy(
            update={"id": "synthetic/plan-v1", "terminal_outcomes": outcomes}
        )

        with patch("workflow.load_workflow", return_value=planning):
            run = _run_task(
                _agent_succeeded(result_text=_ANSWER),
                resolved_workflow=_workflow("synthetic/plan-v1"),
            )

        assert run.result["artifact_uri"] == "s3://artifacts-bkt/artifacts/t-1/result.md"
        assert _holding_the_token(run.clone_getenv) == _GITHUB_TOKEN_VARIABLES
        assert _holding_the_token(run.getenv) == _GITHUB_TOKEN_VARIABLES
        assert run.config.github_token == _TASK_ENVIRON["GITHUB_TOKEN"]

    # Shown red: repository-optional task never cloned (seeded locally on 5d81b278, 2026-12-16)
    @pytest.mark.parametrize("workflow_id", _OPTIONAL)
    def test_answer_is_delivered_and_nothing_is_built_or_opened_as_a_pull_request(
        self, workflow_id
    ):
        run = _run_task(
            _agent_succeeded(result_text=_ANSWER), resolved_workflow=_workflow(workflow_id)
        )

        run.setup_repo.assert_called_once()
        for post_hook in (
            run.reconcile_agent_branch,
            run.ensure_committed,
            run.verify_build,
            run.verify_lint,
            run.ensure_pr,
        ):
            post_hook.assert_not_called()
        self.s3.put_object.assert_called_once()
        assert self.s3.put_object.call_args.kwargs["Body"] == _ANSWER.encode()
        _task_id, status, record = run.write_terminal.call_args.args
        assert status == "COMPLETED"
        expected = {
            "status": "success",
            "artifact_uri": "s3://artifacts-bkt/artifacts/t-1/result.md",
            "pr_url": None,
            # Neither gate ran: the record carries no verdict.
            "build_passed": None,
            "lint_passed": None,
        }
        assert {name: record[name] for name in expected} == expected

    # Shown red: artifact rule on the outcome alone (seeded locally on 704d9d10, 2026-12-16)
    def test_comment_workflow_delivers_its_comment_and_nothing_is_built_or_pushed(self):
        # default/agent-v1 with a comment as its primary outcome, delivered by a
        # comment step. No such workflow ships; the validator accepts one.
        default = load_workflow("default/agent-v1")
        outcomes = default.terminal_outcomes.model_copy(update={"primary": "comment"})
        steps = [
            step.model_copy(update={"target": "comment"})
            if step.kind == "deliver_artifact"
            else step
            for step in default.steps
        ]
        answering = default.model_copy(
            update={"id": "synthetic/answer-v1", "terminal_outcomes": outcomes, "steps": steps}
        )

        with (
            patch("workflow.load_workflow", return_value=answering),
            patch("pipeline._ProgressWriter") as progress_writer,
        ):
            run = _run_task(
                _agent_succeeded(result_text=_ANSWER),
                resolved_workflow=_workflow("synthetic/answer-v1"),
            )
            # The rule of the push preflight: the repository setup is stubbed here.
            pushes = repo._task_pushes(run.config)

        for post_hook in (
            run.reconcile_agent_branch,
            run.ensure_committed,
            run.verify_build,
            run.verify_lint,
            run.ensure_pr,
        ):
            post_hook.assert_not_called()
        assert pushes is False
        written = progress_writer.return_value.write_agent_milestone.call_args_list
        assert [call.args for call in written][-3:] == [
            ("step:deliver:start",),
            ("delivered_comment", _ANSWER),
            ("step:deliver:succeeded",),
        ]
        self.s3.put_object.assert_not_called()
        _task_id, status, record = run.write_terminal.call_args.args
        assert status == "COMPLETED"
        assert (record["pr_url"], record["artifact_uri"]) == (None, None)

    @pytest.mark.parametrize("workflow_id", _OPTIONAL)
    def test_prompt_names_the_clone_the_agent_is_started_in(self, workflow_id):
        run = _run_task(
            _agent_succeeded(result_text=_ANSWER), resolved_workflow=_workflow(workflow_id)
        )

        assert run.cwd == _CLONE
        assert f"\nWorking directory: {_CLONE}\n" in run.system_prompt
        assert "The GitHub repository `o/r` is cloned at the working directory" in run.system_prompt

    @pytest.mark.parametrize("repo_url", ["o/r", ""], ids=["repository", "no repository"])
    def test_agent_that_ends_without_an_answer_fails_the_task_with_its_own_error(self, repo_url):
        # The same run ends the same way with and without a repository.
        stopped_at_the_turn_limit = AgentResult(
            status="error",
            error="Agent session error (subtype='error_max_turns')",
            turns=30,
            num_turns=31,
        )

        run = _run_task(
            stopped_at_the_turn_limit,
            repo_url=repo_url,
            resolved_workflow=_workflow("default/agent-v1"),
        )

        assert run.result["status"] == "error"
        assert run.result["error"] == "Agent session error (subtype='error_max_turns')"
        assert run.result["artifact_uri"] is None
        self.s3.put_object.assert_not_called()
        run.ensure_pr.assert_not_called()
        run.write_terminal.assert_called_once()
        assert run.write_terminal.call_args.args[1] == "FAILED"
