/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

import fc from 'fast-check';
import { validateDag, type DagNode } from '../../../src/handlers/shared/orchestration-dag';
import {
  computeReconcilePlan,
  computeRecoveryPlan,
  type ReconcileChild,
  type StatusUpdate,
  type TerminalOutcome,
} from '../../../src/handlers/shared/orchestration-reconcile';
import type { ChildStatus } from '../../../src/handlers/shared/orchestration-store';

// The laws that docs/research/orchestration-reconciler-correctness.md (section 2) states for the
// release decision, as far as the planning functions decide them for one snapshot of the rows, on
// generated graphs: I1 (no premature start), I3 (no lost release), I5 (failure closure) and I6
// (completion soundness). Every child carries any status: the laws hold for every input, not only
// for the states that a run can reach. The named cases are in orchestration-dag.test.ts and
// orchestration-reconcile.test.ts.

/**
 * The same 1,000 cases in every run and on every machine. A failure prints the case that fails,
 * shrunk. Not fewer: in only one or two cases of a hundred does a child that depends on the failed
 * or recovered one through another child, and not directly, have a status that the plan changes.
 */
const RUN = { seed: 20261210, numRuns: 1000 };

const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

/**
 * The children of an acyclic graph of 1 to 7 nodes, each in any status. A child draws a rank and
 * the ids that it would depend on, and depends on those of them that are there with a lower rank:
 * neither the order of the children nor their ids say who depends on whom. No draw depends on
 * another one, so a failing case shrinks to a few children.
 */
const graph: fc.Arbitrary<ReconcileChild[]> = fc
  .uniqueArray(fc.record({
    sub_issue_id: fc.constantFrom(...IDS),
    rank: fc.nat(),
    wanted: fc.subarray(IDS),
    child_status: fc.constantFrom<ChildStatus>('ready', 'blocked', 'releasing', 'released', 'succeeded', 'failed', 'skipped'),
  }), { minLength: 1, maxLength: IDS.length, selector: (child) => child.sub_issue_id })
  .map((drawn) => drawn.map(({ rank, wanted, ...child }) => ({
    ...child,
    depends_on: wanted.filter((id) => drawn.some((other) => other.sub_issue_id === id && other.rank < rank)),
  })));

/** The same graph as validateDag reads it. */
const dag = graph.map((children) => children.map(({ sub_issue_id, depends_on }): DagNode => ({ id: sub_issue_id, depends_on })));

/** Such children, and any end of the task of one of them. */
const planCase = fc.record({
  children: graph,
  pick: fc.nat(),
  status: fc.constantFrom<TerminalOutcome['status']>('COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'),
  build_passed: fc.constantFrom(true, false, undefined),
}).map(({ children, pick, status, build_passed }) => ({
  children,
  outcome: { sub_issue_id: children[pick % children.length].sub_issue_id, status, build_passed },
}));

/** A success for the release rule: the task completed and its build is not known to have failed. */
const succeeds = (outcome: TerminalOutcome): boolean => outcome.status === 'COMPLETED' && outcome.build_passed !== false;

/** The ids of the children that depend on `id`, directly or through other children. */
function dependentsOf(id: string, children: readonly ReconcileChild[]): string[] {
  return children.filter((c) => c.depends_on.includes(id)).flatMap((c) => [c.sub_issue_id, ...dependentsOf(c.sub_issue_id, children)]);
}

/** The status of every child once the status updates of a plan are applied in order. */
function statusesAfter(children: readonly ReconcileChild[], updates: readonly StatusUpdate[]): Map<string, ChildStatus> {
  const statuses = new Map(children.map((c) => [c.sub_issue_id, c.child_status]));
  for (const update of updates) statuses.set(update.sub_issue_id, update.child_status);
  return statuses;
}

describe('validateDag on generated graphs', () => {
  test('I1 for the layering: an acyclic graph is accepted, and its sorted layers hold every node once, later than each of its predecessors', () => {
    fc.assert(fc.property(dag, (nodes) => {
      const result = validateDag(nodes);
      expect(result).toMatchObject({ ok: true });
      const layers = result.ok ? result.layers : [];
      const layerOf = new Map(layers.flatMap((layer, at) => layer.map((id) => [id, at] as const)));
      expect(layers.flat().sort()).toEqual(nodes.map((n) => n.id).sort());
      expect(layers).toEqual(layers.map((layer) => [...layer].sort()));
      expect(nodes.filter((n) => n.depends_on.some((dep) => layerOf.get(dep)! >= layerOf.get(n.id)!))).toEqual([]);
    }), RUN);
  });

  test('an acyclic graph plus the reverse of one of its edges is rejected as a cycle that names both ends of that edge', () => {
    fc.assert(fc.property(dag, fc.nat(), (nodes, pick) => {
      const edges = nodes.flatMap((n) => n.depends_on.map((dep) => [n.id, dep]));
      fc.pre(edges.length > 0);
      const [dependent, predecessor] = edges[pick % edges.length];
      const cyclic = nodes.map((n) => (n.id === predecessor ? { id: n.id, depends_on: [...n.depends_on, dependent] } : n));
      expect(validateDag(cyclic)).toMatchObject({ ok: false, reason: 'cycle', offendingIds: expect.arrayContaining([dependent, predecessor]) });
    }), RUN);
  });
});

describe('computeReconcilePlan on generated graphs', () => {
  test('I1 no premature start, I3 no lost release: a success marks its child succeeded, releases exactly the blocked children whose predecessors have all succeeded, and leaves the others', () => {
    fc.assert(fc.property(planCase, ({ children, outcome }) => {
      fc.pre(succeeds(outcome));
      const plan = computeReconcilePlan(outcome, children);
      const after = statusesAfter(children, plan.statusUpdates);
      const startable = children.filter((c) => c.child_status === 'blocked' && c.sub_issue_id !== outcome.sub_issue_id
        && c.depends_on.every((dep) => after.get(dep) === 'succeeded'));
      expect([...plan.toRelease].sort()).toEqual(startable.map((c) => c.sub_issue_id).sort());
      expect(children.map((c) => after.get(c.sub_issue_id))).toEqual(children.map((c) => {
        if (c.sub_issue_id === outcome.sub_issue_id) return 'succeeded';
        return startable.includes(c) ? 'released' : c.child_status;
      }));
    }), RUN);
  });

  test('I5 failure closure: a failure releases nothing, fails its child, skips every dependent that has not started and leaves the others', () => {
    fc.assert(fc.property(planCase, ({ children, outcome }) => {
      fc.pre(!succeeds(outcome));
      const plan = computeReconcilePlan(outcome, children);
      const after = statusesAfter(children, plan.statusUpdates);
      const dependents = dependentsOf(outcome.sub_issue_id, children);
      expect(plan.toRelease).toEqual([]);
      expect(children.map((c) => after.get(c.sub_issue_id))).toEqual(children.map((c) => {
        if (c.sub_issue_id === outcome.sub_issue_id) return 'failed';
        const unstarted = c.child_status === 'blocked' || c.child_status === 'ready';
        return unstarted && dependents.includes(c.sub_issue_id) ? 'skipped' : c.child_status;
      }));
    }), RUN);
  });

  test('I6 completion soundness: completion is reported exactly when every child is succeeded, failed or skipped after the plan', () => {
    fc.assert(fc.property(planCase, ({ children, outcome }) => {
      const plan = computeReconcilePlan(outcome, children);
      const after = [...statusesAfter(children, plan.statusUpdates).values()];
      expect(plan.orchestrationComplete).toBe(after.every((status) => ['succeeded', 'failed', 'skipped'].includes(status)));
    }), RUN);
  });
});

describe('computeRecoveryPlan on generated graphs', () => {
  test('plans nothing for a child that is not failed', () => {
    fc.assert(fc.property(graph, fc.nat(), (children, pick) => {
      const { sub_issue_id, child_status } = children[pick % children.length];
      fc.pre(child_status !== 'failed');
      expect(computeRecoveryPlan(sub_issue_id, children)).toEqual({ statusUpdates: [], toRelease: [] });
    }), RUN);
  });

  test('I1, I3: a failed child succeeds, every skipped dependent is blocked again, the others stay, and exactly the blocked children whose predecessors have all succeeded are to release', () => {
    fc.assert(fc.property(graph, fc.nat(), (children, pick) => {
      const recovered = children[pick % children.length];
      fc.pre(recovered.child_status === 'failed');
      const plan = computeRecoveryPlan(recovered.sub_issue_id, children);
      const after = statusesAfter(children, plan.statusUpdates);
      const dependents = dependentsOf(recovered.sub_issue_id, children);
      expect(children.map((c) => after.get(c.sub_issue_id))).toEqual(children.map((c) => {
        if (c === recovered) return 'succeeded';
        return c.child_status === 'skipped' && dependents.includes(c.sub_issue_id) ? 'blocked' : c.child_status;
      }));
      const startable = children.filter((c) => after.get(c.sub_issue_id) === 'blocked' && c.depends_on.every((dep) => after.get(dep) === 'succeeded'));
      expect([...plan.toRelease].sort()).toEqual(startable.map((c) => c.sub_issue_id).sort());
    }), RUN);
  });
});
