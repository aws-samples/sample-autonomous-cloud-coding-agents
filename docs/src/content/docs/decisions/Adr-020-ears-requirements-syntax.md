---
title: "ADR-020: EARS syntax for normative requirements"
---

**Status:** accepted
**Date:** 2026-07-28
**Last-updated:** 2026-12-11

## Context

ADRs, RFCs, and design docs in this repository state requirements in free-form prose. Prose requirements are ambiguous: they mix a trigger, a state, and a response in one sentence, omit the actor, and use vague verbs ("should", "handles", "supports") that a reader — human or agent — cannot test. ADR-004 (tabula rasa documentation) already demands testable, one-idea-per-sentence writing, but offers no concrete grammar for the requirement statements themselves.

Autonomous agents consume these documents as instructions. An agent cannot ask a clarifying question at 3 a.m.; an ambiguous "the system should retry on failure" leaves the retry count, trigger condition, and target component unspecified. The cost of ambiguity lands on the agent that must implement or verify the requirement.

EARS (Easy Approach to Requirements Syntax, <https://alistairmavin.com/ears/>) is a lightweight, well-documented set of five sentence templates that force each requirement to name its actor, its trigger or condition, and a single testable response. It requires no tooling and reads as ordinary English.

Issue [#666](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues/666) proposes adopting EARS as the required syntax for normative requirements. This ADR records that decision — and, to dogfood it, states its own decision in EARS.

## Decision

Adopt EARS as the required syntax for normative requirements in ADRs. The requirements below are themselves written in EARS.

### The five EARS patterns

| Pattern | Template |
|---------|----------|
| Ubiquitous | The `<system>` shall `<response>`. |
| Event-driven | When `<trigger>`, the `<system>` shall `<response>`. |
| State-driven | While `<state>`, the `<system>` shall `<response>`. |
| Optional-feature | Where `<feature>`, the `<system>` shall `<response>`. |
| Unwanted-behavior | If `<trigger>`, then the `<system>` shall `<response>`. |

### Normative requirements (in EARS)

- The ADR author shall express every normative requirement using exactly one of the five EARS patterns.
- When an author writes a normative requirement in an ADR, the author shall use the verb "shall" for the response.
- While an ADR holds `accepted` status, its normative requirements shall remain expressed in EARS syntax.
- Where a requirement applies only to an optional feature, the author shall use the EARS optional-feature pattern.
- If a normative requirement is written as ambiguous prose instead of an EARS pattern, then the reviewer shall request changes before the ADR is accepted.
- When an author writes a normative requirement in a new ADR, the author shall start its bullet with an identifier of the form `ADR-NNN-RNN` and shall not reuse the identifier of a removed requirement.

### Identifiers and tests

An identifier ties a requirement to the test that covers it. In `ADR-NNN-RNN`, `NNN` is the number of the record and `NN` a two-digit number that the record uses once. The identifier stands in bold at the start of the bullet: `- **ADR-026-R03** If the guardrail blocks advisory enrichment, ...`. The check reads a requirement only in this form: a `- ` list item on one line, the identifier followed by a space, and `[verified-by: review]`, where it applies, on that line.

- The test that covers a requirement names the identifier in its title, on the line that opens the `describe`, `test` or `it` call. Its file must match the unit-test collection patterns for cdk, cli or web in [the coverage contract](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/contracts/coverage-thresholds.json). The check ignores calls marked `skip`, `todo` or `failing`.
- A requirement that binds a person, which no test can hold, ends with `[verified-by: review]`.

`mise run check:requirements` is part of `mise run drift-prevention`, so of the build, and runs [`scripts/check-requirement-coverage.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/scripts/check-requirement-coverage.ts). It fails on a bullet that says `shall` and has no identifier, in a record that numbers a requirement; on an identifier with the number of another record, or one that two requirements carry; on an identifier that no test title names, unless its requirement carries `[verified-by: review]`; on a test title that names an identifier no record defines; and when no record numbers a requirement. It does not read `agent/tests` yet. The check reads a record once one of its requirements carries an identifier. [ADR-026](/sample-autonomous-cloud-coding-agents/decisions/adr-026-content-screening-failure-posture) is the first. The earlier records, this one included, keep their requirements unnumbered until a change numbers them.

### Scope

EARS applies to **normative** statements — the requirements an implementation or reviewer must satisfy. Context, rationale, consequences, and other explanatory prose are unaffected; forcing narrative text into `shall` sentences would harm readability without adding testability. RFCs and design docs are encouraged, but not required, to follow EARS for their requirement statements.

## Consequences

- (+) Each requirement names its actor, trigger, and a single testable response — an agent can implement and verify it without inferring intent.
- (+) The grammar is five templates and needs no tooling; the barrier to adoption is a style habit, not a build step.
- (+) Complements ADR-004: EARS is the concrete sentence grammar for the "testable documentation" that ADR-004 asks for in the abstract.
- (-) Authors must learn five patterns and re-cast prose requirements, adding minor authoring friction.
- (-) Reviewers gain a new thing to check; the unwanted-behavior requirement above makes it a review gate.
- (!) Existing ADRs are not retrofitted. This standard applies to new normative requirements; back-conversion is incremental, not a rewrite (same posture as ADR-004).
- (!) EARS covers atomic requirements well but is awkward for complex conditional logic; authors may decompose one complex rule into several EARS statements rather than nest clauses.

## References

- Issue [#666](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues/666) — proposal to adopt EARS, written entirely in EARS
- EARS — Easy Approach to Requirements Syntax: <https://alistairmavin.com/ears/>
- Mavin, A. et al., "Easy Approach to Requirements Syntax (EARS)", IEEE RE 2009
- ADR-004 — tabula rasa documentation standard (testable, one-idea-per-sentence writing this ADR makes concrete)

## Changelog

- 2026-12-11 — A normative requirement of a new ADR now starts with an identifier, so that the test that covers it can name it and the build fails when none does: one more requirement, and the section "Identifiers and tests". ADR-026 is the first record with identifiers (the decision to write requirements in EARS is unchanged).
