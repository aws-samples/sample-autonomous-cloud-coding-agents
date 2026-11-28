"""Tests for ``telemetry._metrics_payload_for_logging``.

The old implementation blanket-substituted ``[redacted]`` on every value
under ``_METRICS_REDACT_KEYS`` (just ``error``). That swallowed
legitimate structural-error strings like ``missing built-in hard-deny
policies: /app/policies/hard_deny.cedar`` whose diagnostic value is
high and secret-risk is zero (observed during end-to-end testing).

The new implementation routes ``error`` values through
``output_scanner.scan_tool_output`` and only substitutes
``[REDACTED-<LABEL>]`` on a real secret-pattern match.
"""

from __future__ import annotations

from telemetry import _metrics_payload_for_logging, print_metrics


class TestErrorScanning:
    def test_structural_error_passes_through(self) -> None:
        # The canonical case from T2.2: a file-not-found style error that
        # has no secrets in it. Under the old code this turned into
        # ``"[redacted]"``; under the new code it survives verbatim.
        err = "missing built-in hard-deny policies: /app/policies/hard_deny.cedar"
        out = _metrics_payload_for_logging({"error": err, "status": "error"})
        assert out["error"] == err
        assert out["status"] == "error"

    def test_benign_short_error_passes_through(self) -> None:
        out = _metrics_payload_for_logging({"error": "ECONNREFUSED"})
        assert out["error"] == "ECONNREFUSED"

    def test_empty_string_error_passes_through(self) -> None:
        out = _metrics_payload_for_logging({"error": ""})
        assert out["error"] == ""

    def test_none_error_stays_none(self) -> None:
        out = _metrics_payload_for_logging({"error": None})
        assert out["error"] is None

    def test_aws_access_key_redacted(self) -> None:
        # Assemble the literal from fragments so git-defender doesn't
        # block this test fixture (per the project's
        # ``feedback_code_defender_secret_fixtures`` rule).
        leaked = "AKIA" + "IOSFODNN7EXAMPLE"
        err = f"HTTP 403 with key {leaked} in request"
        out = _metrics_payload_for_logging({"error": err})
        assert out["error"] == "HTTP 403 with key [REDACTED-AWS_KEY] in request"

    def test_bearer_token_redacted(self) -> None:
        err = "401 Unauthorized: Bearer abcdefghijklmnop1234567890"
        out = _metrics_payload_for_logging({"error": err})
        assert out["error"] == "401 Unauthorized: [REDACTED-BEARER_TOKEN]"

    def test_connection_string_redacted(self) -> None:
        err = "connect error: postgres://app_user:s3cretPW@db.example.com/prod"
        out = _metrics_payload_for_logging({"error": err})
        assert out["error"] == "connect error: [REDACTED-CONNECTION_STRING]"


class TestNonErrorFieldsUntouched:
    def test_primitives_preserved(self) -> None:
        out = _metrics_payload_for_logging(
            {
                "cost_usd": 0.12,
                "turns": 5,
                "build_ok": True,
                "duration_s": None,
            }
        )
        assert out == {"cost_usd": 0.12, "turns": 5, "build_ok": True, "duration_s": None}

    def test_non_primitive_stringified(self) -> None:
        out = _metrics_payload_for_logging({"tags": ["a", "b"]})
        assert out["tags"] == "['a', 'b']"

    def test_numeric_error_passes_through_unscanned(self) -> None:
        # Some agent paths write exit codes into ``error``. Scanner is
        # string-only; numeric values bypass the scanner and preserve
        # type so downstream log queries can still filter on them.
        out = _metrics_payload_for_logging({"error": 127})
        assert out["error"] == 127


class TestAnswerLeftOut:
    ANSWER = "It is in src/login.py"

    def test_answer_text_is_not_part_of_the_payload(self) -> None:
        out = _metrics_payload_for_logging(
            {"status": "success", "code_changed": False, "answer_text": self.ANSWER}
        )
        assert out == {"status": "success", "code_changed": False}

    def test_event_is_sent_and_printed_without_the_answer(self, monkeypatch, capsys) -> None:
        sent: list[tuple[str, str, str]] = []
        monkeypatch.setenv("LOG_GROUP_NAME", "/made-up/group")
        monkeypatch.setattr("telemetry.put_log_event", lambda *args: sent.append(args))
        print_metrics({"task_id": "t-1", "status": "success", "answer_text": self.ANSWER})
        event = '{"event": "METRICS_REPORT", "task_id": "t-1", "status": "success"}'
        assert sent == [("/made-up/group", "metrics/t-1", event)]
        assert capsys.readouterr().out.splitlines()[0] == event


class TestValueOfACredentialTheProcessHolds:
    # No pattern knows the form of this value: the process holds it, as it holds
    # the token of the task's issue tracker.
    HELD = "made-up-value-0123456789"

    def test_replaced_in_the_error_and_in_every_other_string(self, monkeypatch) -> None:
        monkeypatch.setenv("LINEAR_API_TOKEN", self.HELD)
        out = _metrics_payload_for_logging(
            {
                "error": f"the tracker answered 401 to {self.HELD}",
                "pr_url": f"https://example.test/o/r/pull/7#{self.HELD}",
                "tags": ["a", self.HELD],
            }
        )
        assert out == {
            "error": "the tracker answered 401 to ***",
            "pr_url": "https://example.test/o/r/pull/7#***",
            "tags": "['a', '***']",
        }
