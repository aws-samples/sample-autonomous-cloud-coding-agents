"""Unit tests for task_debrief.py — the memory kernel PoC's debrief channel."""

import os

import pytest

import task_debrief
from models import HydratedContext, MemoryUsed, RepoSetup
from prompt_builder import build_system_prompt
from tests.conftest import make_task_config


class _S3Recorder:
    def __init__(self, error: Exception | None = None):
        self.calls: list[dict] = []
        self._error = error

    def put_object(self, **kwargs):
        self.calls.append(kwargs)
        if self._error:
            raise self._error
        return {}


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(task_debrief, "AGENT_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("ARTIFACTS_BUCKET_NAME", "artifacts-bucket")
    monkeypatch.setenv("AWS_REGION", "us-east-1")
    return tmp_path


@pytest.fixture
def s3(monkeypatch):
    recorder = _S3Recorder()
    monkeypatch.setattr(task_debrief, "tenant_client", lambda service, **kw: recorder)
    return recorder


class TestDebriefPath:
    def test_lives_beside_the_repo_dir_not_in_it(self, workspace):
        path = task_debrief.task_debrief_path("TASK01")
        assert path == os.path.join(str(workspace), "TASK01.debrief.json")
        repo_dir = os.path.join(str(workspace), "TASK01")
        assert not path.startswith(repo_dir + os.sep)


class TestPromptSection:
    _HC = HydratedContext(user_prompt="Fix it")
    _USED = MemoryUsed(pack_id="pk_TASK01", load_status="ok", members=[])

    def _setup(self) -> RepoSetup:
        return RepoSetup(repo_dir="/workspace/TASK01", branch="bgagent/TASK01/fix")

    def test_kernel_mode_asks_for_the_debrief_at_its_path(self, workspace):
        config = make_task_config(task_id="TASK01", memory_used=self._USED)
        prompt = build_system_prompt(config, self._setup(), self._HC, "")
        assert "## Memory debrief (required before you finish)" in prompt
        assert task_debrief.task_debrief_path("TASK01") in prompt
        assert '"nothing_learned": true' in prompt

    def test_read_only_runs_are_not_asked_for_a_debrief(self):
        config = make_task_config(task_id="TASK01", read_only=True, memory_used=self._USED)
        prompt = build_system_prompt(config, self._setup(), self._HC, "")
        assert "Memory debrief" not in prompt

    def test_v1_mode_has_no_debrief_section(self):
        config = make_task_config(task_id="TASK01")
        prompt = build_system_prompt(config, self._setup(), self._HC, "")
        assert "Memory debrief" not in prompt


class TestUpload:
    def test_uploads_the_bytes_unchanged_for_the_kernel(self, workspace, s3):
        body = b'{"schema_version": 1, "claims": []}'
        (workspace / "TASK01.debrief.json").write_bytes(body)

        uri = task_debrief.upload_task_debrief("TASK01")

        assert uri == "s3://artifacts-bucket/artifacts/TASK01/task_debrief.json"
        assert s3.calls == [
            {
                "Bucket": "artifacts-bucket",
                "Key": "artifacts/TASK01/task_debrief.json",
                "Body": body,
                "ContentType": "application/json",
            }
        ]

    def test_no_debrief_written_uploads_nothing(self, workspace, s3):
        assert task_debrief.upload_task_debrief("TASK01") is None
        assert s3.calls == []

    def test_oversized_debrief_is_not_uploaded(self, workspace, s3):
        (workspace / "TASK01.debrief.json").write_bytes(b"x" * (task_debrief.DEBRIEF_MAX_BYTES + 1))
        assert task_debrief.upload_task_debrief("TASK01") is None
        assert s3.calls == []

    def test_a_symlinked_debrief_is_refused(self, workspace, s3, tmp_path_factory):
        secret = tmp_path_factory.mktemp("elsewhere") / "credentials"
        secret.write_text("aws_secret_access_key=...")
        os.symlink(secret, workspace / "TASK01.debrief.json")

        assert task_debrief.upload_task_debrief("TASK01") is None
        assert s3.calls == []

    def test_a_fifo_at_the_debrief_path_neither_blocks_nor_uploads(self, workspace, s3):
        os.mkfifo(workspace / "TASK01.debrief.json")

        assert task_debrief.upload_task_debrief("TASK01") is None
        assert s3.calls == []

    def test_no_bucket_configured_uploads_nothing(self, workspace, s3, monkeypatch):
        monkeypatch.delenv("ARTIFACTS_BUCKET_NAME")
        (workspace / "TASK01.debrief.json").write_bytes(b"{}")
        assert task_debrief.upload_task_debrief("TASK01") is None
        assert s3.calls == []

    def test_an_s3_failure_never_fails_the_task(self, workspace, monkeypatch):
        failing = _S3Recorder(error=RuntimeError("AccessDenied"))
        monkeypatch.setattr(task_debrief, "tenant_client", lambda service, **kw: failing)
        (workspace / "TASK01.debrief.json").write_bytes(b"{}")

        assert task_debrief.upload_task_debrief("TASK01") is None
        assert len(failing.calls) == 1
