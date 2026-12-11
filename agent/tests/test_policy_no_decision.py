"""A Cedar answer that is neither allow nor deny denies the call, on either tier.

The pinned cedarpy gives ``NoDecision`` only together with errors, which deny
already, so the answer without errors is faked here.
"""

import cedarpy
import pytest

from policy import Outcome, PolicyEngine


@pytest.mark.parametrize("tier", ["hard", "soft"])
def test_cedar_no_decision_denies_fail_closed(tier, monkeypatch):
    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    tier_policies = getattr(engine, f"_{tier}_policies")
    real = cedarpy.is_authorized

    def fake(request, policies, entities, *args, **kwargs):
        if policies == tier_policies:
            return cedarpy.AuthzResult({"decision": "NoDecision"})
        return real(request, policies, entities, *args, **kwargs)

    monkeypatch.setattr(cedarpy, "is_authorized", fake)
    result = engine.evaluate_tool_use("Bash", {"command": "echo hi"})

    assert result.outcome == Outcome.DENY
    assert result.fail_closed is True
    assert result.reason == "fail-closed: RuntimeError"
