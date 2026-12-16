"""The Cedar schema of the requests the policy engine sends, and what is held to it.

``agent/policies/agent.cedarschema`` names the engine's three actions and, for
each, the principal, the resource and the context attributes of its requests.
Held to it here:

- the rules shipped in ``agent/policies/``: a rule that reads an attribute its
  action does not carry, or names an action or an entity type that does not
  exist, does not validate;
- the requests ``PolicyEngine`` sends, in its start-up probe and for a tool
  call: a request with a context attribute the schema does not list, or without
  one it lists, fails here.

The engine does not load the schema: it is applied here only.
"""

import json

# Hard import (not importorskip): without cedarpy nothing here is checked.
import cedarpy
import pytest

import policy
from policy import PolicyEngine

_SCHEMA = (policy._POLICIES_DIR / "agent.cedarschema").read_text()


@pytest.mark.parametrize("name", ["hard_deny.cedar", "soft_deny.cedar"])
def test_shipped_rules_validate_against_the_schema(name: str) -> None:
    text = (policy._POLICIES_DIR / name).read_text()
    rules = json.loads(cedarpy.policies_to_json_str(text))["staticPolicies"]
    rule_ids = {pid: rule.get("annotations", {}).get("rule_id", pid) for pid, rule in rules.items()}
    result = cedarpy.validate_policies(text, _SCHEMA)
    # Cedar reports an error once for each place a rule has it: listed once here.
    errors = {f"{rule_ids.get(e.policy_id, e.policy_id)}: {e.error}" for e in result.errors}
    assert result.validation_passed, (
        f"agent/policies/{name} does not validate against agent/policies/agent.cedarschema:\n"
        + "\n".join(sorted(errors))
        + "\nA rule may name only the actions and entity types of the schema and read only the "
        "context attributes its action carries. If policy.py now sends more, add it to the schema."
    )


def test_rule_reading_an_attribute_its_action_does_not_carry_does_not_validate() -> None:
    # What the test above fails on: ``execute_bash`` carries ``command``, not ``file_path``.
    rule = (
        'forbid (principal, action == Agent::Action::"execute_bash", resource) '
        'when { context.file_path like "*.env" };'
    )
    result = cedarpy.validate_policies(rule, _SCHEMA)
    assert not result.validation_passed
    assert any("file_path" in error.error for error in result.errors), result.errors


def test_engine_requests_conform_to_the_schema(monkeypatch: pytest.MonkeyPatch) -> None:
    real = cedarpy.is_authorized
    sent = []

    def record(request, policies, entities, *args, **kwargs):
        sent.append((request, entities))
        return real(request, policies, entities, *args, **kwargs)

    monkeypatch.setattr(cedarpy, "is_authorized", record)
    # Built after the wrap: the engine's start-up probe sends requests of its own.
    engine = PolicyEngine(task_type="new_task", repo="owner/repo")
    at_start = len(sent)
    for tool, tool_input in (
        ("Read", {"file_path": "src/main.py"}),
        ("Write", {"file_path": "src/main.py"}),
        ("Edit", {"file_path": "src/main.py"}),
        ("Bash", {"command": "ls"}),
        ("Bash", {"command": "git push -u origin main"}),
        ("Bash", {"command": "git push --force origin maintenance/cleanup"}),
    ):
        engine.evaluate_tool_use(tool, tool_input)

    # Over the tool calls only: the probe's requests alone would satisfy it.
    assert {request["action"] for request, _ in sent[at_start:]} >= {
        f'Agent::Action::"{action}"' for action in ("invoke_tool", "write_file", "execute_bash")
    }
    # With a schema, Cedar refuses a request whose principal, resource or context is not
    # what the schema says for its action: a context attribute missing, or one more.
    for request, entities in sent:
        result = real(request, "permit (principal, action, resource);", entities, schema=_SCHEMA)
        assert result.diagnostics.errors == [], (
            f"the engine's request {request} does not conform to agent/policies/agent.cedarschema"
        )
