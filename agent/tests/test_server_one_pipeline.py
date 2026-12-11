"""The runtime server runs one task pipeline at a time."""

from __future__ import annotations

import os
import threading
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

import server

# Autouse here too: it joins the pipeline threads of a test before the stubs are undone.
from tests.test_server import reset_server_state  # noqa: F401

RUN_HOOK = f"{server.MICROVM_HOOK_PREFIX}/run"


@pytest.fixture
def client():
    return TestClient(server.app)


@pytest.fixture
def finish_pipelines(monkeypatch):
    """``run_task`` blocks until the function this yields is called.

    That function lets the pipelines end, waits for them and returns the task ids
    ``run_task`` was called with.
    """
    ran: list[str] = []
    release = threading.Event()

    def run_task(**kwargs):
        ran.append(kwargs["task_id"])
        release.wait(timeout=10)

    def finish() -> list[str]:
        release.set()
        for thread in threading.enumerate():
            if thread.name.startswith("pipeline-"):
                thread.join(timeout=10)
        return ran

    monkeypatch.setattr(server, "run_task", run_task)
    monkeypatch.setattr(server.task_state, "write_terminal", MagicMock())
    monkeypatch.setattr(server.task_state, "write_heartbeat", MagicMock())
    yield finish
    release.set()


def _invocation(task_id: str, **extra) -> dict:
    return {
        "input": {
            "task_id": task_id,
            "repo_url": "o/r",
            "prompt": "do a thing",
            "github_token": "ghp_x",
            "aws_region": "us-east-1",
            **extra,
        }
    }


def test_a_second_task_is_refused_while_a_pipeline_runs(client, finish_pipelines, monkeypatch):
    monkeypatch.setenv("TASK_STARTED_AT", "as the running task has it")
    assert client.post("/invocations", json=_invocation("t-first")).status_code == 200

    r = client.post(
        "/invocations", json=_invocation("t-second", task_started_at="2030-01-01T00:00:00Z")
    )

    assert r.status_code == 409
    assert r.json()["code"] == "TASK_ALREADY_RUNNING"
    assert client.post("/invocations", json=_invocation("")).status_code == 409
    assert os.environ["TASK_STARTED_AT"] == "as the running task has it"
    assert finish_pipelines() == ["t-first"]


def test_a_repeat_of_the_running_task_is_accepted_and_not_started_again(
    client, finish_pipelines, monkeypatch
):
    monkeypatch.setenv("TASK_STARTED_AT", "as the running task has it")
    first = client.post("/invocations", json=_invocation("t-first"))

    again = client.post(
        "/invocations", json=_invocation("t-first", task_started_at="2030-01-01T00:00:00Z")
    )

    assert again.status_code == 200
    assert again.json()["output"]["result"] == {"status": "accepted", "task_id": "t-first"}
    assert again.json()["output"]["result"] == first.json()["output"]["result"]
    assert os.environ["TASK_STARTED_AT"] == "as the running task has it"
    assert finish_pipelines() == ["t-first"]


def test_the_next_task_is_accepted_once_the_pipeline_has_ended(client, finish_pipelines):
    client.post("/invocations", json=_invocation("t-first"))
    assert finish_pipelines() == ["t-first"]

    r = client.post("/invocations", json=_invocation("t-second"))

    assert r.status_code == 200
    assert finish_pipelines() == ["t-first", "t-second"]


def test_the_run_hook_answers_the_same_way(client, finish_pipelines, monkeypatch):
    install = MagicMock()
    monkeypatch.setattr(server, "_install_platform_config", install)
    # The string of the hook body stands for the payload it resolves to.
    monkeypatch.setattr(
        server, "_resolve_microvm_run_payload", lambda task_id: ({"task_id": task_id}, {})
    )
    client.post("/invocations", json=_invocation("t-first"))

    def run_hook(task_id: str):
        return client.post(RUN_HOOK, json={"microvmId": "microvm-1", "runHookPayload": task_id})

    other = run_hook("t-second")
    again = run_hook("t-first")

    assert other.status_code == 409
    assert other.json()["code"] == "TASK_ALREADY_RUNNING"
    assert run_hook("").status_code == 409
    assert again.status_code == 200
    accepted = again.json()
    assert (accepted["status"], accepted["task_id"], accepted["microvm_id"]) == (
        "accepted",
        "t-first",
        "microvm-1",
    )
    install.assert_not_called()
    assert finish_pipelines() == ["t-first"]
