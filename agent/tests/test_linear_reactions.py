"""Unit tests for linear_reactions — channel gating + GraphQL wire shape."""

from __future__ import annotations

import json
import threading
from typing import ClassVar
from unittest.mock import MagicMock, patch

import pytest

import linear_reactions
from linear_reactions import (
    EMOJI_FAILURE,
    EMOJI_STARTED,
    EMOJI_SUCCESS,
    LINEAR_GRAPHQL_URL,
    react_task_finished,
    react_task_started,
)
from shell import drop_held_secrets, held_secret, hold_secret


@pytest.fixture(autouse=True)
def _reset_module_state():
    """Reset module-level caches and the auth circuit breaker between tests
    so one test's state never leaks into another (viewer cache, consecutive
    auth-failure counter, circuit-open flag)."""
    linear_reactions._viewer_id_cache = None
    linear_reactions._consecutive_auth_failures = 0
    linear_reactions._auth_circuit_open = False
    yield
    linear_reactions._viewer_id_cache = None
    linear_reactions._consecutive_auth_failures = 0
    linear_reactions._auth_circuit_open = False


def _viewer_response(viewer_id: str = "viewer-bot") -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    payload = {"data": {"viewer": {"id": viewer_id}}}
    resp.content = b'{"ok": true}'
    resp.json.return_value = payload
    return resp


def _empty_reactions_response() -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    payload = {"data": {"issue": {"reactions": []}}}
    resp.content = b'{"ok": true}'
    resp.json.return_value = payload
    return resp


def _reactions_response(reactions: list[dict]) -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    payload = {"data": {"issue": {"reactions": reactions}}}
    resp.content = b'{"ok": true}'
    resp.json.return_value = payload
    return resp


def _clean_start_calls(reaction_id: str = "r-new") -> list[MagicMock]:
    """Side-effect list for a typical react_task_started call where the
    issue has no prior bgagent reactions to sweep. Order matches the
    runtime call sequence: 👀 is posted first; the sweep (viewer +
    reactions queries) runs after on a background thread.
      1. reactionCreate → returns the new 👀 id
      2. viewer query → returns the bot's id (sweep)
      3. issue reactions query → returns empty list (sweep)
    """
    return [
        _ok_response(reaction_id=reaction_id),
        _viewer_response("viewer-bot"),
        _empty_reactions_response(),
    ]


def _join_sweep_thread(timeout: float = 2.0) -> None:
    """Block until the daemonized sweep thread (started by react_task_started)
    finishes. Tests that assert on call counts must call this after the
    function returns — otherwise the sweep may still be in flight and
    `requests.post` mock counts will race."""
    for t in threading.enumerate():
        if t.name == "linear-reactions-sweep":
            t.join(timeout=timeout)


def _ok_response(reaction_id: str = "r-1") -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    payload = {"data": {"reactionCreate": {"success": True, "reaction": {"id": reaction_id}}}}
    resp.content = b'{"ok": true}'
    resp.json.return_value = payload
    return resp


def _ok_delete_response() -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    payload = {"data": {"reactionDelete": {"success": True}}}
    resp.content = b'{"ok": true}'
    resp.json.return_value = payload
    return resp


class TestChannelGate:
    """Non-Linear channels are silent no-ops — no network, no log noise."""

    def test_start_noop_for_slack(self):
        with patch("linear_reactions.requests.post") as post:
            assert react_task_started("slack", {"linear_issue_id": "X"}) is None
            post.assert_not_called()

    def test_start_noop_for_api(self):
        with patch("linear_reactions.requests.post") as post:
            assert react_task_started("api", None) is None
            post.assert_not_called()

    def test_finish_noop_for_webhook(self):
        with patch("linear_reactions.requests.post") as post:
            react_task_finished("webhook", None, success=True)
            post.assert_not_called()

    def test_start_noop_when_issue_id_missing(self):
        """Linear channel but no issue_id — can't address a reaction."""
        with patch("linear_reactions.requests.post") as post:
            assert react_task_started("linear", {}) is None
            assert react_task_started("linear", None) is None
            post.assert_not_called()


class TestLinearPath:
    """channel='linear' with issue id → correct GraphQL shape per hook."""

    def test_start_posts_eyes_and_returns_reaction_id(self, monkeypatch):
        """Happy path: 👀 posted first → sweep dispatched on background thread."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            side_effect=_clean_start_calls(reaction_id="react-42"),
        ) as post:
            rid = react_task_started("linear", {"linear_issue_id": "issue-123"})
            assert rid == "react-42"
            # First call is the user-visible reactionCreate for 👀; this lands
            # before the sweep starts so the agent never blocks on Linear API.
            create_call = post.call_args_list[0]
            assert create_call.args[0] == LINEAR_GRAPHQL_URL
            assert create_call.kwargs["headers"]["Authorization"] == "lin_api_test"
            vars_ = create_call.kwargs["json"]["variables"]
            assert vars_["issueId"] == "issue-123"
            assert vars_["emoji"] == EMOJI_STARTED
            # Wait for sweep to finish so we can assert it ran.
            _join_sweep_thread()
            assert post.call_count == 3

    def test_finish_success_deletes_eyes_then_posts_check(self, monkeypatch):
        """✅ path: delete the 👀 reaction first, then post the success emoji."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            side_effect=[_ok_delete_response(), _ok_response()],
        ) as post:
            react_task_finished(
                "linear",
                {"linear_issue_id": "issue-abc"},
                success=True,
                started_reaction_id="react-42",
            )
            assert post.call_count == 2
            # First call: delete
            assert post.call_args_list[0].kwargs["json"]["variables"] == {"id": "react-42"}
            # Second call: create ✅
            assert post.call_args_list[1].kwargs["json"]["variables"]["emoji"] == EMOJI_SUCCESS
            assert post.call_args_list[1].kwargs["json"]["variables"]["issueId"] == "issue-abc"

    def test_finish_failure_deletes_eyes_then_posts_x(self, monkeypatch):
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            side_effect=[_ok_delete_response(), _ok_response()],
        ) as post:
            react_task_finished(
                "linear",
                {"linear_issue_id": "issue-abc"},
                success=False,
                started_reaction_id="react-42",
            )
            assert post.call_count == 2
            assert post.call_args_list[1].kwargs["json"]["variables"]["emoji"] == EMOJI_FAILURE

    def test_finish_without_reaction_id_only_posts_terminal(self, monkeypatch):
        """If the 👀 POST failed earlier, there's nothing to delete — skip deletion."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            return_value=_ok_response(),
        ) as post:
            react_task_finished(
                "linear",
                {"linear_issue_id": "issue-abc"},
                success=True,
                started_reaction_id=None,
            )
            assert post.call_count == 1
            assert post.call_args.kwargs["json"]["variables"]["emoji"] == EMOJI_SUCCESS

    def test_reaction_is_sent_with_the_token_the_task_holds(self, monkeypatch):
        """A task holds its token in the process (``shell.hold_secret``); the
        environment, which the other tests set as a local run does, has none."""
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        hold_secret("LINEAR_API_TOKEN", "lin_api_held")
        with patch("linear_reactions.requests.post", return_value=_ok_response()) as post:
            react_task_finished("linear", {"linear_issue_id": "issue-abc"}, success=True)

        assert post.call_args.kwargs["headers"]["Authorization"] == "lin_api_held"


class TestAgentSessionTasks:
    """A task started from a native Linear agent session posts no reactions —
    the session shows its state — but still moves the issue's workflow state."""

    SESSION_METADATA: ClassVar[dict[str, str]] = {
        "linear_issue_id": "issue-1",
        "linear_agent_session_id": "session-1",
    }

    def test_start_skips_reaction_but_transitions_state(self, monkeypatch):
        graphql = MagicMock()
        transition = MagicMock()
        monkeypatch.setattr(linear_reactions, "_graphql", graphql)
        monkeypatch.setattr(linear_reactions, "_transition_issue_state", transition)

        rid = linear_reactions.react_task_started(
            "linear", self.SESSION_METADATA, transition_state=True
        )

        assert rid is None
        graphql.assert_not_called()
        transition.assert_called_once_with(
            "issue-1", "started", ["In Progress"], self.SESSION_METADATA
        )

    def test_finish_skips_reactions_but_transitions_state(self, monkeypatch):
        graphql = MagicMock()
        transition = MagicMock()
        monkeypatch.setattr(linear_reactions, "_graphql", graphql)
        monkeypatch.setattr(linear_reactions, "_transition_issue_state", transition)

        linear_reactions.react_task_finished(
            "linear", self.SESSION_METADATA, success=True, transition_state=True
        )

        graphql.assert_not_called()
        transition.assert_called_once_with(
            "issue-1", "started", ["In Review"], self.SESSION_METADATA
        )


class TestFailureIsSwallowed:
    """Reactions are advisory — network/API failures never propagate."""

    def test_http_error_does_not_raise(self, monkeypatch):
        """All three calls (viewer, reactions, create) return 500 — must not raise."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        resp = MagicMock()
        resp.status_code = 500
        resp.content = b"server error"
        resp.json.return_value = {}
        with patch("linear_reactions.requests.post", return_value=resp):
            # must not raise
            react_task_started("linear", {"linear_issue_id": "issue-1"})

    def test_request_exception_does_not_raise(self, monkeypatch):
        import requests as rq

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch("linear_reactions.requests.post", side_effect=rq.ConnectionError("nope")):
            # must not raise
            react_task_finished("linear", {"linear_issue_id": "issue-1"}, success=True)

    def test_graphql_errors_do_not_raise(self, monkeypatch):
        """All three calls return GraphQL `errors` envelopes — must not raise."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        resp = MagicMock()
        resp.status_code = 200
        resp.content = b'{"errors":[{"message":"boom"}]}'
        resp.json.return_value = {"errors": [{"message": "boom"}]}
        with patch("linear_reactions.requests.post", return_value=resp):
            react_task_started("linear", {"linear_issue_id": "issue-1"})

    def test_missing_token_does_not_raise(self, monkeypatch):
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        with patch("linear_reactions.requests.post") as post:
            react_task_started("linear", {"linear_issue_id": "issue-1"})
            post.assert_not_called()

    @pytest.mark.parametrize(
        "body",
        [b"<html><body>Sign in</body></html>", b"null", b"[]", b"42", b'"scalar"'],
        ids=["html", "null", "list", "number", "string"],
    )
    def test_200_without_a_json_object_does_not_raise(self, monkeypatch, body):
        """A 200 whose body is a proxy's HTML page, or JSON that is not an object,
        is one more failure: raised out of the hook, it would turn a finished task
        into FAILED. A real ``requests.Response``, so it fails the way requests does."""
        import requests as rq

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        resp = rq.Response()
        resp.status_code = 200
        resp._content = body
        with patch("linear_reactions.requests.post", return_value=resp):
            # must not raise
            react_task_finished("linear", {"linear_issue_id": "issue-1"}, success=True)
            assert linear_reactions._graphql("query Q { x }", {}) is None


class TestSweepStaleReactions:
    """react_task_started sweeps prior bgagent-owned 👀/✅/❌ before posting
    the new 👀, so re-runs (label removed and re-applied; or pre-container ❌
    from the orchestrator/processor followed by a successful retry) don't
    show stale terminal markers next to the new 👀.

    Scoping rules the tests pin:
      - delete only the 3 bgagent emojis (eyes, white_check_mark, x)
      - delete only reactions owned by the API-token viewer
      - never touch human-added reactions, even if they happen to use the
        same emoji
      - never touch bot reactions of OTHER emojis (defensive)
      - sweep failures don't block the 👀 post that follows
    """

    def test_sweep_deletes_only_viewer_owned_bgagent_emojis(self, monkeypatch):
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        prior_reactions = [
            # Bot's own prior 👀, ✅, ❌ — should all be deleted.
            {"id": "r-bot-eyes", "emoji": EMOJI_STARTED, "user": {"id": "viewer-bot"}},
            {"id": "r-bot-check", "emoji": EMOJI_SUCCESS, "user": {"id": "viewer-bot"}},
            {"id": "r-bot-x", "emoji": EMOJI_FAILURE, "user": {"id": "viewer-bot"}},
            # Human-added 👀 — must NOT be deleted (different user id).
            {"id": "r-human-eyes", "emoji": EMOJI_STARTED, "user": {"id": "user-alice"}},
            # Bot's reaction of a non-bgagent emoji — must NOT be deleted (defensive).
            {"id": "r-bot-thumbsup", "emoji": "thumbsup", "user": {"id": "viewer-bot"}},
            # Human reaction with a non-bgagent emoji — must NOT be deleted.
            {"id": "r-human-rocket", "emoji": "rocket", "user": {"id": "user-bob"}},
        ]
        delete_resp = _ok_delete_response()
        with patch(
            "linear_reactions.requests.post",
            side_effect=[
                _ok_response(reaction_id="r-new-eyes"),  # new 👀 (first, user-visible)
                _viewer_response("viewer-bot"),  # sweep: viewer fetch
                _reactions_response(prior_reactions),  # sweep: reactions query
                delete_resp,  # delete r-bot-eyes
                delete_resp,  # delete r-bot-check
                delete_resp,  # delete r-bot-x
            ],
        ) as post:
            rid = react_task_started("linear", {"linear_issue_id": "issue-1"})
            assert rid == "r-new-eyes"
            _join_sweep_thread()

            # First call is the reactionCreate for the new 👀.
            assert post.call_args_list[0].kwargs["json"]["variables"]["emoji"] == EMOJI_STARTED

            # Pull out the reactionDelete calls and assert they are exactly
            # the 3 bot-owned bgagent reactions, no more, no less.
            delete_ids = [
                call.kwargs["json"]["variables"]["id"]
                for call in post.call_args_list
                if "reactionDelete" in call.kwargs["json"]["query"]
            ]
            assert sorted(delete_ids) == sorted(["r-bot-eyes", "r-bot-check", "r-bot-x"])

    def test_sweep_noop_when_issue_has_no_prior_reactions(self, monkeypatch):
        """Empty reactions list → no deletes, just the new 👀."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            side_effect=_clean_start_calls(),
        ) as post:
            react_task_started("linear", {"linear_issue_id": "issue-1"})
            _join_sweep_thread()
            # 3 calls total: create (👀), viewer, reactions (empty). No deletes.
            queries = [c.kwargs["json"]["query"] for c in post.call_args_list]
            assert sum("reactionDelete" in q for q in queries) == 0

    def test_sweep_noop_when_viewer_fetch_fails(self, monkeypatch):
        """Viewer fetch returning errors short-circuits the sweep — we
        can't safely filter without knowing the viewer id, so skip rather
        than risk deleting a human's reaction. The 👀 post still runs
        (and succeeds first, before the sweep even starts)."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        viewer_err = MagicMock()
        viewer_err.status_code = 200
        viewer_err.content = b'{"errors":[{"message":"auth"}]}'
        viewer_err.json.return_value = {"errors": [{"message": "auth"}]}
        with patch(
            "linear_reactions.requests.post",
            side_effect=[_ok_response(reaction_id="r-new"), viewer_err],
        ) as post:
            rid = react_task_started("linear", {"linear_issue_id": "issue-1"})
            assert rid == "r-new"
            _join_sweep_thread()
            # 2 calls: 👀 first (success), then failed viewer. No reactions query, no deletes.
            assert post.call_count == 2
            assert post.call_args_list[0].kwargs["json"]["variables"]["emoji"] == EMOJI_STARTED

    def test_sweep_failure_does_not_block_eyes_post(self, monkeypatch):
        """Reactions query fails → sweep gives up but the 👀 already landed
        (it posts first, before the sweep starts)."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        reactions_err = MagicMock()
        reactions_err.status_code = 500
        reactions_err.content = b"err"
        reactions_err.json.return_value = {}
        with patch(
            "linear_reactions.requests.post",
            side_effect=[
                _ok_response(reaction_id="r-new"),
                _viewer_response("viewer-bot"),
                reactions_err,
            ],
        ) as post:
            rid = react_task_started("linear", {"linear_issue_id": "issue-1"})
            assert rid == "r-new"
            _join_sweep_thread()
            assert post.call_count == 3

    def test_viewer_id_cached_across_calls(self, monkeypatch):
        """Second call within the same container reuses the cached viewer id —
        no second viewer query, just create + reactions."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            side_effect=[
                _ok_response(reaction_id="r-1"),  # 1st call's 👀
                _viewer_response("viewer-bot"),  # 1st call's viewer fetch (sweep)
                _empty_reactions_response(),  # 1st call's reactions query (sweep)
                _ok_response(reaction_id="r-2"),  # 2nd call's 👀
                _empty_reactions_response(),  # 2nd call's reactions only (cached viewer)
            ],
        ) as post:
            react_task_started("linear", {"linear_issue_id": "issue-1"})
            _join_sweep_thread()
            react_task_started("linear", {"linear_issue_id": "issue-1"})
            _join_sweep_thread()
            queries = [c.kwargs["json"]["query"] for c in post.call_args_list]
            # Only one viewer query across both calls.
            assert sum("Viewer" in q for q in queries) == 1

    def test_sweep_preserves_just_posted_eyes_via_exclude_id(self, monkeypatch):
        """If Linear's reactions query happens to return our just-posted 👀
        (e.g. on a tight retry where the prior run's reaction id was reused
        by Linear), the sweep MUST NOT delete it — exclude_id is what keeps
        the new marker safe. Tests would otherwise pass with exclude_id=None
        because the prior reaction ids never collide with the new one."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        new_rid = "r-new-eyes"
        prior_reactions = [
            # The just-posted 👀 — sweep must SKIP this one.
            {"id": new_rid, "emoji": EMOJI_STARTED, "user": {"id": "viewer-bot"}},
            # An older bgagent ❌ from a prior run — sweep MUST delete this.
            {"id": "r-old-x", "emoji": EMOJI_FAILURE, "user": {"id": "viewer-bot"}},
        ]
        with patch(
            "linear_reactions.requests.post",
            side_effect=[
                _ok_response(reaction_id=new_rid),
                _viewer_response("viewer-bot"),
                _reactions_response(prior_reactions),
                _ok_delete_response(),  # only one delete expected
            ],
        ) as post:
            react_task_started("linear", {"linear_issue_id": "issue-1"})
            _join_sweep_thread()
            delete_ids = [
                call.kwargs["json"]["variables"]["id"]
                for call in post.call_args_list
                if "reactionDelete" in call.kwargs["json"]["query"]
            ]
            # The new 👀 must NOT be deleted; only the old ❌ should be.
            assert delete_ids == ["r-old-x"]

    def test_sweep_finishes_with_the_token_it_was_started_with(self, monkeypatch):
        """The sweep is a thread and can still be running when its task ends,
        which is when ``run_task`` drops the ``LINEAR_API_TOKEN`` the task
        held."""
        monkeypatch.delenv("LINEAR_API_TOKEN", raising=False)
        hold_secret("LINEAR_API_TOKEN", "lin_api_test")
        responses = iter(
            [
                _ok_response(reaction_id="r-new-eyes"),
                _viewer_response("viewer-bot"),
                _reactions_response(
                    [{"id": "r-old-x", "emoji": EMOJI_FAILURE, "user": {"id": "viewer-bot"}}]
                ),
                _ok_delete_response(),
            ]
        )

        def linear(_url, **request):
            if "Viewer" in request["json"]["query"]:  # the first call of the sweep
                drop_held_secrets()  # the task ends
            return next(responses)

        with patch("linear_reactions.requests.post", side_effect=linear) as post:
            react_task_started("linear", {"linear_issue_id": "issue-1"})
            _join_sweep_thread()

        sent_with = [call.kwargs["headers"]["Authorization"] for call in post.call_args_list]
        assert sent_with == ["lin_api_test"] * 4  # the 👀, then the three calls of the sweep

    def test_sweep_sends_each_call_with_its_own_token(self, monkeypatch):
        """``LINEAR_API_TOKEN`` is the token of the task that is running, which
        need not be the task of the sweep any more."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_of_the_next_task")
        with patch(
            "linear_reactions.requests.post",
            side_effect=[
                _viewer_response("viewer-bot"),
                _reactions_response(
                    [{"id": "r-old-x", "emoji": EMOJI_FAILURE, "user": {"id": "viewer-bot"}}]
                ),
                _ok_delete_response(),
            ],
        ) as post:
            linear_reactions._sweep_stale_reactions("issue-1", "lin_api_test")

        sent_with = [call.kwargs["headers"]["Authorization"] for call in post.call_args_list]
        assert sent_with == ["lin_api_test"] * 3  # the viewer, the reactions, the delete

    def test_logged_answer_does_not_show_the_token_the_sweep_was_given(self, monkeypatch, capfd):
        """In what ``_graphql`` logs of an answer and of an error, ``***`` stands
        for a token that was handed to the call. Without one, the text is logged
        as it is."""
        import requests as rq

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_of_the_next_task")
        answer = MagicMock(status_code=200, content=b"{}")
        answer.json.return_value = {"errors": [{"message": "refused lin_api_test"}]}
        with patch(
            "linear_reactions.requests.post",
            side_effect=[answer, rq.ConnectionError("aborted lin_api_test"), rq.Timeout("slow")],
        ):
            linear_reactions._graphql("query Q { x }", {}, token="lin_api_test")
            linear_reactions._graphql("query Q { x }", {}, token="lin_api_test")
            linear_reactions._graphql("query Q { x }", {})

        logged = capfd.readouterr().out
        assert "GraphQL errors: [{'message': 'refused ***'}]" in logged
        assert "request failed (ConnectionError): aborted ***" in logged
        assert "request failed (Timeout): slow" in logged

    def test_logged_crash_of_the_sweep_does_not_show_the_token_it_was_given(self, capfd):
        with patch("linear_reactions.requests.post", side_effect=RuntimeError("boom lin_api_test")):
            linear_reactions._sweep_stale_reactions_safe("issue-1", "lin_api_test")

        assert "sweep thread crashed (RuntimeError): boom ***" in capfd.readouterr().out


class TestAuthCircuitBreaker:
    """The circuit breaker in `_graphql` flips open after
    ``_AUTH_FAILURE_THRESHOLD`` consecutive 401/403s and short-circuits all
    subsequent calls until container restart. Auto-reset fixture clears
    ``_consecutive_auth_failures`` and ``_auth_circuit_open`` between tests.

    These tests target `_graphql` directly via the public `react_task_started`
    entry point — by exhausting the auth-failure budget on early sweeps and
    asserting later calls don't hit the network.
    """

    def _auth_response(self, status: int = 401) -> MagicMock:
        resp = MagicMock()
        resp.status_code = status
        resp.content = b'{"errors":[{"message":"auth"}]}'
        resp.json.return_value = {"errors": [{"message": "auth"}]}
        return resp

    def test_three_consecutive_401s_open_the_circuit(self, monkeypatch):
        """Threshold is 3 — call `_graphql` directly via the private API to
        exercise the increment + open logic without depending on the
        public-API call shape."""
        import linear_reactions

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            side_effect=[self._auth_response(401)] * 3,
        ) as post:
            assert linear_reactions._graphql("query Q { x }", {}) is None
            assert linear_reactions._graphql("query Q { x }", {}) is None
            assert linear_reactions._graphql("query Q { x }", {}) is None
            assert post.call_count == 3
        assert linear_reactions._consecutive_auth_failures == 3
        assert linear_reactions._auth_circuit_open is True

    def test_open_circuit_short_circuits_subsequent_calls(self, monkeypatch):
        """Once the circuit is open, no network calls — the function returns
        None immediately."""
        import linear_reactions

        linear_reactions._auth_circuit_open = True
        with patch("linear_reactions.requests.post") as post:
            assert linear_reactions._graphql("query Q { x }", {}) is None
            assert linear_reactions._graphql("query Q { x }", {}) is None
            post.assert_not_called()

    def test_2xx_response_resets_failure_counter(self, monkeypatch):
        """A 200 between 401s clears the counter — the circuit only trips on
        consecutive failures, not cumulative."""
        import linear_reactions

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        ok = MagicMock()
        ok.status_code = 200
        ok.content = b'{"data":{"x":1}}'
        ok.json.return_value = {"data": {"x": 1}}
        with patch(
            "linear_reactions.requests.post",
            side_effect=[
                self._auth_response(401),
                self._auth_response(401),
                ok,  # resets counter
                self._auth_response(401),
                self._auth_response(401),
            ],
        ):
            for _ in range(5):
                linear_reactions._graphql("query Q { x }", {})
        # 2 failures after the reset, threshold=3 → circuit still closed.
        assert linear_reactions._consecutive_auth_failures == 2
        assert linear_reactions._auth_circuit_open is False

    def test_non_auth_errors_do_not_increment_failure_counter(self, monkeypatch):
        """A 500 is a server problem, not an auth problem — must not
        contribute to the auth-failure budget."""
        import linear_reactions

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        five_hundred = MagicMock()
        five_hundred.status_code = 500
        five_hundred.content = b"server error"
        five_hundred.json.return_value = {}
        with patch(
            "linear_reactions.requests.post",
            side_effect=[five_hundred] * 5,
        ):
            for _ in range(5):
                linear_reactions._graphql("query Q { x }", {})
        assert linear_reactions._consecutive_auth_failures == 0
        assert linear_reactions._auth_circuit_open is False

    def test_403_treated_same_as_401(self, monkeypatch):
        """Both auth-failure status codes count toward the threshold."""
        import linear_reactions

        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with patch(
            "linear_reactions.requests.post",
            side_effect=[
                self._auth_response(401),
                self._auth_response(403),
                self._auth_response(401),
            ],
        ):
            for _ in range(3):
                linear_reactions._graphql("query Q { x }", {})
        assert linear_reactions._auth_circuit_open is True


def _secret(access_token) -> dict:
    """What Secrets Manager returns for a workspace's secret that holds ``access_token``."""
    bundle = {"access_token": access_token, "expires_at": "2999-01-01T00:00:00Z"}
    return {"SecretString": json.dumps(bundle)}


def _answer(status: int, data: dict | None = None) -> MagicMock:
    """Linear's answer with HTTP ``status``; ``data`` is the GraphQL data of a 200."""
    return MagicMock(status_code=status, content=b"{}", **{"json.return_value": {"data": data}})


class TestRepeatAfter401:
    """Linear may refuse a token once it has been replaced, and a Lambda can store
    the replacement while a task runs. After a 401 for the token the task holds,
    the workspace's secret is read again; when it holds another token, the call is
    sent once more with that one, which the task holds from then on."""

    METADATA: ClassVar[dict[str, str]] = {
        "linear_issue_id": "issue-1",
        "linear_oauth_secret_arn": "arn:secret",
    }

    @pytest.fixture
    def secrets_manager(self, monkeypatch):
        """The task holds ``lin_api_old``; the workspace's secret holds ``lin_api_new``."""
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        hold_secret("LINEAR_API_TOKEN", "lin_api_old")
        client = MagicMock()
        client.get_secret_value.return_value = _secret("lin_api_new")
        monkeypatch.setattr("boto3.client", MagicMock(return_value=client))
        return client

    @pytest.mark.parametrize("refused", range(4), ids=["eyes", "mark", "states", "state change"])
    def test_refused_call_of_the_final_update_is_sent_once_more_with_the_token_stored_since(
        self, secrets_manager, capfd, refused
    ):
        in_progress = {"id": "s-prog", "name": "In Progress", "type": "started", "position": 2}
        in_review = {"id": "s-review", "name": "In Review", "type": "started", "position": 1002}
        team = {"states": {"nodes": [in_progress, in_review]}}
        answers = [
            _ok_delete_response(),
            _ok_response(),
            _answer(200, {"issue": {"state": in_progress, "team": team}}),
            _answer(200, {"issueUpdate": {"success": True}}),
        ]
        answers.insert(refused, _answer(401))
        with patch("linear_reactions.requests.post", side_effect=answers) as post:
            react_task_finished(
                "linear",
                self.METADATA,
                success=True,
                started_reaction_id="r-eyes",
                transition_state=True,
            )

        sent = post.call_args_list
        sent_with = [request.kwargs["headers"]["Authorization"] for request in sent]
        assert sent_with == ["lin_api_old"] * (refused + 1) + ["lin_api_new"] * (4 - refused)
        assert sent[refused].kwargs["json"] == sent[refused + 1].kwargs["json"]
        # The update ran to its end, on the answers to the repeated calls.
        assert sent[-1].kwargs["json"]["variables"] == {"id": "issue-1", "stateId": "s-review"}
        secrets_manager.get_secret_value.assert_called_once_with(SecretId="arn:secret")
        assert linear_reactions._consecutive_auth_failures == 0
        logged = capfd.readouterr().out
        assert "HTTP 401 from Linear; stored token changed, repeating" in logged
        assert "lin_api_" not in logged

    def test_eyes_refused_at_the_start_are_posted_with_the_token_stored_since(
        self, secrets_manager
    ):
        answers = [_answer(401), *_clean_start_calls(reaction_id="r-new")]
        with patch("linear_reactions.requests.post", side_effect=answers) as post:
            assert react_task_started("linear", self.METADATA) == "r-new"
            _join_sweep_thread()

        # The sweep that follows is handed the token the task holds by then.
        sent_with = [request.kwargs["headers"]["Authorization"] for request in post.call_args_list]
        assert sent_with == ["lin_api_old", "lin_api_new", "lin_api_new", "lin_api_new"]

    @pytest.mark.parametrize(
        ("status", "token", "stored", "reads", "logged"),
        [
            (403, "", "lin_api_new", 0, "HTTP 403 from Linear (auth)"),
            (401, "lin_api_of_a_sweep", "lin_api_new", 0, "HTTP 401 from Linear (auth)"),
            (401, "", "lin_api_old", 1, "HTTP 401 from Linear (auth)"),
            (401, "", 42, 1, "stored token not read again: TypeError"),
        ],
        ids=["403", "a caller's own token", "the same token stored", "a token that is no string"],
    )
    def test_is_not_repeated_and_counts_one_auth_failure(
        self, secrets_manager, capfd, status, token, stored, reads, logged
    ):
        """A sweep is handed its token and may outlive its task: a token read for it
        would be held as that of the task running by then. A read that raises (``42``
        is no token) is one more failure of an advisory call, as a request error is."""
        secrets_manager.get_secret_value.return_value = _secret(stored)
        with patch("linear_reactions.requests.post", return_value=_answer(status)) as post:
            assert linear_reactions._graphql("query Q { x }", {}, token, self.METADATA) is None

        assert post.call_count == 1
        assert secrets_manager.get_secret_value.call_count == reads
        assert held_secret("LINEAR_API_TOKEN") == "lin_api_old"
        assert linear_reactions._consecutive_auth_failures == 1
        assert logged in capfd.readouterr().out

    def test_token_stored_since_that_is_refused_as_well_counts_one_auth_failure(
        self, secrets_manager
    ):
        with patch("linear_reactions.requests.post", return_value=_answer(401)) as post:
            react_task_finished("linear", self.METADATA, success=True)
            assert (post.call_count, linear_reactions._consecutive_auth_failures) == (2, 1)
            # From here the secret holds the token that was refused: no repeat, and
            # the third 401 in a row opens the circuit as before.
            react_task_finished("linear", self.METADATA, success=True)
            react_task_finished("linear", self.METADATA, success=True)

        sent_with = [request.kwargs["headers"]["Authorization"] for request in post.call_args_list]
        assert sent_with == ["lin_api_old", "lin_api_new", "lin_api_new", "lin_api_new"]
        assert linear_reactions._auth_circuit_open is True
        # The secret is read once for each refused call of the task, never for the repeat.
        assert secrets_manager.get_secret_value.call_count == 3


class TestTransitionIssueState:
    """Workflow-state transition: a writeable single task moves the issue
    Backlog → In Progress →
    In Review, forward-only. Mocks ``_graphql`` directly so we assert on the
    decision logic, not the wire format (covered elsewhere)."""

    _STATES: ClassVar[list[dict]] = [
        {"id": "s-backlog", "name": "Backlog", "type": "backlog", "position": 0},
        {"id": "s-todo", "name": "Todo", "type": "unstarted", "position": 1},
        {"id": "s-prog", "name": "In Progress", "type": "started", "position": 2},
        {"id": "s-review", "name": "In Review", "type": "started", "position": 1002},
        {"id": "s-done", "name": "Done", "type": "completed", "position": 3},
    ]

    def _issue(self, current_state: dict) -> dict:
        return {"issue": {"state": current_state, "team": {"states": {"nodes": self._STATES}}}}

    def _cur(self, name: str) -> dict:
        return next(s for s in self._STATES if s["name"] == name)

    def test_backlog_to_in_progress_moves_forward(self):
        set_calls = []

        def fake_graphql(query, variables, **_):
            if "IssueStates" in query:
                return self._issue(self._cur("Backlog"))
            set_calls.append(variables)
            return {"issueUpdate": {"success": True}}

        with patch("linear_reactions._graphql", side_effect=fake_graphql):
            linear_reactions._transition_issue_state("issue-1", "started", ["In Progress"])
        assert len(set_calls) == 1
        assert set_calls[0]["stateId"] == "s-prog"  # preferred name wins

    def test_in_progress_to_in_review_on_finish(self):
        set_calls = []

        def fake_graphql(query, variables, **_):
            if "IssueStates" in query:
                return self._issue(self._cur("In Progress"))
            set_calls.append(variables)
            return {"issueUpdate": {"success": True}}

        with patch("linear_reactions._graphql", side_effect=fake_graphql):
            linear_reactions._transition_issue_state("issue-1", "started", ["In Review"])
        assert set_calls[0]["stateId"] == "s-review"

    def test_never_demotes_a_completed_issue(self):
        """A human already marked it Done — a start transition must NOT reopen it."""
        set_calls = []

        def fake_graphql(query, variables, **_):
            if "IssueStates" in query:
                return self._issue(self._cur("Done"))
            set_calls.append(variables)
            return {"issueUpdate": {"success": True}}

        with patch("linear_reactions._graphql", side_effect=fake_graphql):
            linear_reactions._transition_issue_state("issue-1", "started", ["In Progress"])
        assert set_calls == []  # backward move (completed → started) skipped

    def test_without_a_preferred_name_the_lowest_position_state_wins(self):
        """No state of the type carries a preferred name: take the first one in
        the team's own workflow order (lowest position; list order breaks a tie)."""
        states = [
            {"id": "s-backlog", "name": "Backlog", "type": "backlog", "position": 0},
            {"id": "s-qa", "name": "QA", "type": "started", "position": 7},
            {"id": "s-doing", "name": "Doing", "type": "started", "position": 3},
            {"id": "s-pairing", "name": "Pairing", "type": "started", "position": 3},
        ]
        set_calls = []

        def fake_graphql(query, variables, **_):
            if "IssueStates" in query:
                return {"issue": {"state": states[0], "team": {"states": {"nodes": states}}}}
            set_calls.append(variables)
            return {"issueUpdate": {"success": True}}

        with patch("linear_reactions._graphql", side_effect=fake_graphql):
            linear_reactions._transition_issue_state("issue-1", "started", ["In Progress"])
        assert [call["stateId"] for call in set_calls] == ["s-doing"]

    def test_no_op_when_already_in_target_state(self):
        set_calls = []

        def fake_graphql(query, variables, **_):
            if "IssueStates" in query:
                return self._issue(self._cur("In Progress"))
            set_calls.append(variables)
            return {"issueUpdate": {"success": True}}

        with patch("linear_reactions._graphql", side_effect=fake_graphql):
            linear_reactions._transition_issue_state("issue-1", "started", ["In Progress"])
        assert set_calls == []

    def test_gate_off_means_started_does_not_transition(self, monkeypatch):
        """react_task_started with transition_state=False posts 👀 but never
        touches issue state (the read_only/planning path)."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with (
            patch("linear_reactions._transition_issue_state") as trans,
            patch("linear_reactions.requests.post", side_effect=_clean_start_calls("r-x")),
        ):
            react_task_started("linear", {"linear_issue_id": "issue-1"}, transition_state=False)
            _join_sweep_thread()
        trans.assert_not_called()

    def test_gate_on_transitions_started_to_in_progress(self, monkeypatch):
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with (
            patch("linear_reactions._transition_issue_state") as trans,
            patch("linear_reactions.requests.post", side_effect=_clean_start_calls("r-x")),
        ):
            react_task_started("linear", {"linear_issue_id": "issue-1"}, transition_state=True)
            _join_sweep_thread()
        trans.assert_called_once_with(
            "issue-1", "started", ["In Progress"], {"linear_issue_id": "issue-1"}
        )

    def test_finish_success_transitions_to_in_review_when_gated(self, monkeypatch):
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with (
            patch("linear_reactions._transition_issue_state") as trans,
            patch(
                "linear_reactions.requests.post",
                side_effect=[_ok_delete_response(), _ok_response("r-term")],
            ),
        ):
            react_task_finished(
                "linear",
                {"linear_issue_id": "issue-1"},
                success=True,
                started_reaction_id="r-eyes",
                transition_state=True,
            )
        trans.assert_called_once_with(
            "issue-1", "started", ["In Review"], {"linear_issue_id": "issue-1"}
        )

    def test_finish_failure_does_not_transition(self, monkeypatch):
        """A failed run leaves the state (In Progress) — the ❌ conveys it."""
        monkeypatch.setenv("LINEAR_API_TOKEN", "lin_api_test")
        with (
            patch("linear_reactions._transition_issue_state") as trans,
            patch(
                "linear_reactions.requests.post",
                side_effect=[_ok_delete_response(), _ok_response("r-term")],
            ),
        ):
            react_task_finished(
                "linear",
                {"linear_issue_id": "issue-1"},
                success=False,
                started_reaction_id="r-eyes",
                transition_state=True,
            )
        trans.assert_not_called()
