---
title: "Architecture Decision Records (ADRs)"
---

This directory captures significant design decisions for the ABCA project. Each ADR explains **why** a decision was made — not just what was decided — so that future contributors (human and AI) can understand the reasoning without excavating git history or PR discussions.

## Index

One row per record, in number order. A new record adds its row: the docs script test [`adr-index.test.mjs`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/docs/scripts/adr-index.test.mjs) fails on a record that has no row and on a row whose status is not the record's. "Enforced by" links the test files, two at most, that assert the decision or a part of it; `review only` means that no test does.

| ADR | Decision | Status | Enforced by |
|-----|----------|--------|-------------|
| [ADR-001](/sample-autonomous-cloud-coding-agents/decisions/adr-001-stacked-pull-requests) | Stacked pull requests for multi-PR features | accepted | review only |
| [ADR-002](/sample-autonomous-cloud-coding-agents/decisions/adr-002-least-privilege-bootstrap-policies) | Least-privilege CDK bootstrap policies as code | accepted | [`cdk/test/bootstrap/golden-baseline.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/bootstrap/golden-baseline.test.ts) |
| [ADR-003](/sample-autonomous-cloud-coding-agents/decisions/adr-003-contribution-governance) | Contribution governance for async agents and humans | accepted | review only |
| [ADR-004](/sample-autonomous-cloud-coding-agents/decisions/adr-004-tabula-rasa-documentation) | Tabula rasa documentation standard | accepted | review only |
| [ADR-005](/sample-autonomous-cloud-coding-agents/decisions/adr-005-feedback-loop) | Feedback loop — PR reviews propagate to issues and ADRs | proposed | review only |
| [ADR-006](/sample-autonomous-cloud-coding-agents/decisions/adr-006-feature-flags) | Feature flags for concurrent development | proposed | review only |
| [ADR-007](/sample-autonomous-cloud-coding-agents/decisions/adr-007-knowledge-acquisition) | Knowledge acquisition through progressive failure | proposed | review only |
| [ADR-008](/sample-autonomous-cloud-coding-agents/decisions/adr-008-definition-of-done) | Definition of Done (progressive maturity) | proposed | review only |
| [ADR-009](/sample-autonomous-cloud-coding-agents/decisions/adr-009-security-posture-dev-agents) | Security posture and blast radius for development-time agents | proposed | review only |
| [ADR-010](/sample-autonomous-cloud-coding-agents/decisions/adr-010-error-recovery) | Error recovery and rollback protocol | proposed | review only |
| [ADR-011](/sample-autonomous-cloud-coding-agents/decisions/adr-011-conflict-resolution) | Conflict resolution protocol | proposed | review only |
| [ADR-012](/sample-autonomous-cloud-coding-agents/decisions/adr-012-operational-knowledge-stack) | Operational knowledge as a three-layer stack (Decision → Guide → Skill) | proposed | review only |
| [ADR-013](/sample-autonomous-cloud-coding-agents/decisions/adr-013-tiered-validation-pyramid) | Tiered validation pyramid for agentic-first development | proposed | [`cdk/test/scripts/git-hooks.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/scripts/git-hooks.test.ts) |
| [ADR-014](/sample-autonomous-cloud-coding-agents/decisions/adr-014-workflow-driven-tasks) | Workflow-driven tasks with an agent-side step runner | accepted | [`agent/tests/test_workflow_validation_corpus.py`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/tests/test_workflow_validation_corpus.py) |
| [ADR-015](/sample-autonomous-cloud-coding-agents/decisions/adr-015-jira-integration) | Jira Cloud integration via label trigger, OAuth 3LO, and REST outbound | accepted | [`cdk/test/handlers/jira-webhook.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/handlers/jira-webhook.test.ts) |
| [ADR-016](/sample-autonomous-cloud-coding-agents/decisions/adr-016-pluggable-identity-and-auth) | Pluggable identity and authentication | proposed | [`agent/tests/test_channel_mcp.py`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/agent/tests/test_channel_mcp.py) |
| [ADR-017](/sample-autonomous-cloud-coding-agents/decisions/adr-017-operator-cli-repo-onboarding) | Operator CLI repo onboarding | accepted | [`cli/test/commands/repo-onboard.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cli/test/commands/repo-onboard.test.ts) |
| [ADR-018](/sample-autonomous-cloud-coding-agents/decisions/adr-018-linear-agent-session-interaction) | Linear agent-session as a future interaction channel | accepted | [`cdk/test/handlers/linear-webhook-processor-agent-session.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/handlers/linear-webhook-processor-agent-session.test.ts) |
| [ADR-019](/sample-autonomous-cloud-coding-agents/decisions/adr-019-agentcore-gateway-tool-federation) | Unify agent tools behind an AgentCore Gateway | proposed | [`cdk/test/constructs/tool-gateway.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/constructs/tool-gateway.test.ts) |
| [ADR-020](/sample-autonomous-cloud-coding-agents/decisions/adr-020-ears-requirements-syntax) | EARS syntax for normative requirements | accepted | [`cdk/test/scripts/check-requirement-coverage.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/scripts/check-requirement-coverage.test.ts) |
| [ADR-021](/sample-autonomous-cloud-coding-agents/decisions/adr-021-lambda-microvms-compute-backend) | AWS Lambda MicroVMs as a third ComputeStrategy backend | accepted | [`cdk/test/constructs/lambda-microvm-compute.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/constructs/lambda-microvm-compute.test.ts) |
| [ADR-022](/sample-autonomous-cloud-coding-agents/decisions/adr-022-agent-asset-registry) | Central agent asset registry | accepted | [`cdk/test/handlers/shared/registry-resolution-parity.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/handlers/shared/registry-resolution-parity.test.ts) |
| [ADR-023](/sample-autonomous-cloud-coding-agents/decisions/adr-023-cloudformation-stack-boundaries) | Optional network stack and deployment budgets | accepted | [`cdk/test/stacks/network.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/stacks/network.test.ts), [`cdk/test/synthesis/deployment.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/synthesis/deployment.test.ts) |
| [ADR-024](/sample-autonomous-cloud-coding-agents/decisions/adr-024-deployment-profiles) | Deployment profiles and regional capability validation | accepted | [`cdk/test/synthesis/deployment.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/synthesis/deployment.test.ts), [`cli/test/deployment-profile-vectors.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cli/test/deployment-profile-vectors.test.ts) |
| [ADR-025](/sample-autonomous-cloud-coding-agents/decisions/adr-025-trusted-approval-writer) | Trusted approval writer | proposed | [`cdk/test/handlers/request-approval.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/handlers/request-approval.test.ts), [`cdk/test/constructs/approval-request-service.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/constructs/approval-request-service.test.ts) |
| [ADR-026](/sample-autonomous-cloud-coding-agents/decisions/adr-026-content-screening-failure-posture) | Content-screening failure posture for webhook enrichment | accepted | [`cdk/test/handlers/jira-webhook-processor.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/handlers/jira-webhook-processor.test.ts), [`cdk/test/handlers/linear-webhook-processor.test.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cdk/test/handlers/linear-webhook-processor.test.ts) |
| [ADR-030](/sample-autonomous-cloud-coding-agents/decisions/adr-030-git-provider-abstraction) | Git provider abstraction (GitLab first, GitHub as reference) | proposed | review only |

## When to write an ADR

Write an ADR when a decision:

- Affects multiple packages or the overall architecture
- Establishes a pattern other code will follow
- Is non-obvious — a reasonable person might choose differently
- Is hard to reverse once implemented

Do **not** write an ADR for routine implementation choices that are self-evident from the code.

## Template

```markdown
# ADR-NNN: Title

**Status:** proposed | accepted | superseded | deprecated
**Date:** YYYY-MM-DD
**Last-updated:** YYYY-MM-DD (optional; add when the ADR is refined in place after acceptance)
**Enforced by:** the check that holds the decision (a test, a lint rule, a workflow step), or "review only"
**Supersedes:** ADR-NNN (if applicable)
**Superseded by:** ADR-NNN (if applicable)

## Context

What is the problem or situation that requires a decision? Include constraints, requirements, and forces at play.

## Decision

What was decided and why. Be specific — name the approach chosen.

## Consequences

What follows from this decision:
- (+) Positive outcomes
- (-) Negative outcomes or trade-offs
- (!) Risks or things to watch

## References

- Links to RFCs, issues, PRs, or external resources that informed the decision

## Changelog

(Optional; omit when first creating the ADR. Add this section on the first in-place refinement, one dated bullet per refinement. The decision date in `**Date:**` is never overwritten.)

- YYYY-MM-DD — What was refined and why (decision unchanged).
```

`**Date:**` records when the decision was **made/accepted** and is never overwritten — it is the historical anchor (which other ADRs existed, what the constraints were). `**Last-updated:**` records when the record was last **refined in place**; the `## Changelog` records *what* changed. See [Changing an accepted ADR](#changing-an-accepted-adr-refine-in-place-vs-supersede).

`**Enforced by:**` says "review only" for a decision that no check holds, so that a reader knows that a violation does not fail the build. In the index above, the same words mean only that no test asserts the decision: a lint rule or a workflow step may still hold it.

## Numbering

ADRs are numbered sequentially with zero-padded three-digit prefixes: `ADR-001-slug.md`, `ADR-002-slug.md`, etc. Numbers are never reused.

## Lifecycle

| Status | Meaning |
|--------|---------|
| `proposed` | Under discussion, not yet binding |
| `accepted` | Active and authoritative |
| `superseded` | Replaced by a newer ADR (link to successor) |
| `deprecated` | No longer applicable (context changed) |

A decision starts as `proposed` during RFC discussion and moves to `accepted` when the implementing PR merges.

### Changing an accepted ADR: refine in place vs. supersede

Lifecycle state (above) is **orthogonal** to ordinary upkeep. Two different operations apply to an accepted ADR, and the status table does not decide between them:

- **Refinement** — the decision is unchanged; you are clarifying wording, adding a consequence or risk, extracting operational prose to a guide/skill (see ADR-012), or fixing a reference. **Edit the file in place.** Status stays `accepted`.
- **Reversal** — the decision itself changes: a different approach is chosen, or what a reader must do changes. **Write a new ADR that supersedes the old one.** The old ADR becomes `superseded`.

**The boundary test:** *If the action a reader would take is unchanged, it's a refinement — edit in place. If a past reader following the old ADR would now do something different, it's a reversal — write a superseding ADR.*

| Change | What it is | What to do | Status effect | Date fields |
|--------|-----------|------------|---------------|-------------|
| Clarify wording; add a consequence/risk; extract prose to a guide/skill (per ADR-012); fix a broken reference | **Refinement** | Edit in place; append a dated `## Changelog` entry | none (`accepted`) | `Date:` unchanged; bump `Last-updated:` |
| Reverse the decision; choose a different approach; change what a reader must do | **Reversal** | New ADR with `**Supersedes:** ADR-NNN`; mark the old `**Superseded by:** ADR-MMM` | both change | new ADR gets its own `Date:` |
| The decision no longer applies (context evaporated) | **Obsolescence** | Mark `deprecated`; note why | `deprecated` | bump `Last-updated:` |

This replaces strict immutability with the mainstream ADR practice. Joel Parker Henderson's widely-cited guidance notes that *"In theory, immutability is ideal. In practice, mutability has worked better for our teams."* — insert new information into the existing ADR with a date stamp and a note. MADR's template uses a single `date` field meaning "when the decision was last updated"; this standard goes further, keeping the decision `Date:` immutable and recording refinements separately. The **decision date is never overwritten**; refinements are recorded in the `## Changelog` and the `Last-updated` field, keeping the record self-contained (an agent should not need to excavate git history to learn what was refined and when).

## Relationship to `docs/design/`

Design documents describe system shape, interfaces, and implementation detail. ADRs capture cross-cutting choices that constrain multiple designs. When a design decision is significant enough to be "hard to reverse" or "non-obvious," extract it as an ADR and reference it from the design doc. An ADR may supersede another ADR; a design doc is simply updated in place.

## Discovery

- **Agents:** `AGENTS.md` routes to this directory for understanding past design rationale.
- **Humans:** Browse this directory or the docs site under the "Decisions" section.
- **Search:** Each ADR title and context section are written to be grep-friendly.
