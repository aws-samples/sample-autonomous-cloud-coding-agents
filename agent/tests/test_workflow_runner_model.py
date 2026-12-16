"""The workflow step runner compared with a small model, on generated step lists.

``_model`` says in a few lines what ``run_workflow`` has to do with a list of steps:
which of them run, how the run ends and at which step it failed. The test draws step
lists, the way each step's handler ends and an ``only_kinds`` filter, and holds the
runner to the model on each.
"""

from types import SimpleNamespace

from hypothesis import given, settings
from hypothesis import strategies as st

from workflow import Step, StepContext, StepOutcome, Workflow, run_workflow
from workflow.runner import _step_key

_KINDS = ("hydrate_context", "run_agent", "deliver_artifact")
# A step is its name (s0, s1, ...), its kind, its ``on_failure`` policy and the way
# its handler ends: ``ok`` is listed twice, so that half of the handlers end well.
_STEPS = st.lists(
    st.tuples(
        st.sampled_from(_KINDS),
        st.sampled_from(("fail", "continue", "skip_remaining")),
        st.sampled_from(("ok", "ok", "failed", "raises")),
    ),
    min_size=1,
    max_size=6,
).map(lambda steps: [(f"s{i}", *step) for i, step in enumerate(steps)])
# No filter in two cases of three, else any subset of the kinds.
_ONLY_KINDS = st.one_of(st.none(), st.none(), st.sets(st.sampled_from(_KINDS)))
# What a workflow has to state beside its steps.
_WORKFLOW = {
    "id": "coding/new-task-v1",
    "version": "1.0.0",
    "domain": "coding",
    "prompt": {"template": "do the thing"},
    "hydration": {"sources": ["task_description"]},
    "agent_config": {"tier": "standard"},
    "terminal_outcomes": {"primary": "pr_url"},
    "status": "production",
}


def _model(steps, only_kinds):
    """The names of the steps that run, the status of the run and the step it failed at."""
    ran = []
    for name, kind, on_failure, ends in steps:
        if only_kinds is not None and kind not in only_kinds:
            continue
        ran.append(name)
        if ends != "ok" and on_failure == "fail":
            return ran, "failed", name
        if ends != "ok" and on_failure == "skip_remaining":
            break
    return ran, "succeeded", None


def test_runner_agrees_with_the_model_on_generated_steps(monkeypatch):
    # run_workflow leaves both in os.environ. Set here, so that pytest restores them.
    monkeypatch.setenv("WORKFLOW_ID", "")
    monkeypatch.setenv("WORKFLOW_STEP", "")
    endings = set()

    @given(steps=_STEPS, only_kinds=_ONLY_KINDS)
    @settings(derandomize=True, database=None, deadline=None, max_examples=300)
    def agrees(steps, only_kinds):
        script = {name: ends for name, _, _, ends in steps}
        calls = []
        milestones = []

        def handler(step: Step, ctx: StepContext) -> StepOutcome:
            name = _step_key(step)
            calls.append(name)
            if script[name] == "raises":
                raise RuntimeError("scripted")
            status = "succeeded" if script[name] == "ok" else "failed"
            return StepOutcome(kind=step.kind, name=name, status=status)

        workflow = Workflow.model_validate(
            {
                **_WORKFLOW,
                "steps": [{"name": n, "kind": k, "on_failure": p} for n, k, p, _ in steps],
            }
        )
        progress = SimpleNamespace(write_agent_milestone=milestones.append)
        ctx = StepContext(workflow=workflow, config=object(), progress=progress)  # ty: ignore[invalid-argument-type]
        result = run_workflow(
            workflow, ctx, handlers=dict.fromkeys(_KINDS, handler), only_kinds=only_kinds
        )

        ran, status, failed_at = _model(steps, only_kinds)
        assert calls == ran
        assert [outcome.name for outcome in result.outcomes] == ran
        assert result.status == status
        assert (result.failed_step.name if result.failed_step else None) == failed_at
        assert milestones == [
            f"step:{name}:{mark}"
            for name in ran
            for mark in ("start", "succeeded" if script[name] == "ok" else "failed")
        ]
        selected = [name for name, kind, _, _ in steps if only_kinds is None or kind in only_kinds]
        endings.add((status, len(ran) < len(selected)))

    agrees()
    # Every ending is among the generated cases: failed and not, each with and
    # without steps that the run did not reach.
    assert endings == {(s, left) for s in ("failed", "succeeded") for left in (True, False)}
