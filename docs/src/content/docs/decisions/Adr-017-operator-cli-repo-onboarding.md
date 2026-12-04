---
title: "ADR-017: Operator CLI repo onboarding"
---

**Status:** accepted
**Date:** 2026-06-22
**Last-updated:** 2026-12-03

## Context

Issue [#378](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues/378) filed `bgagent repo onboard` / `offboard` under P2 with a dependency on `POST /v1/repos`. Operators still need a way to register repos without a full CDK redeploy for the common case (platform-default runtime ARN and GitHub token secret). PR [#385](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/pull/385) ships the CLI write path first.

`REPO_ONBOARDING.md` previously stated that onboarding is CDK-only with no runtime repo CRUD. That remains true for **task submitters** (no REST API), but is incomplete for **operators** who can mutate `RepoTable` with IAM credentials.

Vision tenet 7 (observable, attributable) expects config-changing operations to leave an audit trail. `onboard` / `offboard` change `runtime_arn`, `github_token_secret_arn`, and related fields with no platform audit event today.

## Decision

1. **Allow operator CLI writes to `RepoTable`.** `bgagent repo onboard` and `offboard` are supported day-2 paths that reuse the same `RepoConfig` schema and soft-delete semantics as the `Blueprint` construct (`status=removed` + 30-day TTL, and the per-repo settings removed from the record). They do not replace CDK for repos that need egress rules or orchestrator IAM for custom runtime/token ARNs. Until the [amendment of 2026-11-26](#amendment-2026-11-26-the-cli-writes-every-per-repo-setting-that-is-plain-data) this list also held Cedar policies and pipeline customization: the CLI now writes Cedar policies and the pipeline's build and lint commands.

2. **Defer `POST /v1/repos`.** A REST API for repo CRUD remains future work. The CLI path is intentionally out-of-band (operator IAM, not Cognito task credentials) until an API design lands.

3. **Accept the audit gap for v1; track follow-up.** Operator onboard/offboard mutations are attributable only via CloudTrail DynamoDB API calls and local CLI output — not via `TaskEventsTable` or an equivalent platform audit stream. A follow-up issue should add structured audit records (actor, repo, before/after diff, timestamp) when the operator write path graduates from expedient to primary.

## Consequences

### Positive

- Operators can onboard a repo and submit a task in minutes without editing CDK and redeploying.
- Same gate behavior: non-onboarded repos still return `422 REPO_NOT_ONBOARDED`.
- Honest onboard notes warn when CDK deploy is still required for custom ARNs.

### Negative

- Two onboarding paths (CDK vs CLI) require documentation discipline; `REPO_ONBOARDING.md` now describes both.
- No first-class platform audit event on CLI mutations until follow-up work ships.
- CLI cannot express full Blueprint surface area: egress rules need a Blueprint. Until the amendment of 2026-11-26 this list also held Cedar and the pipeline.

### Follow-up

- Structured audit events for `repo onboard` / `offboard` (and eventual `POST /v1/repos`).
- REST API for repo CRUD when operator IAM is not the desired control plane ([#1021](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues/1021)).

## Amendment (2026-11-26): the CLI writes every per-repo setting that is plain data

Under decision 1 the CLI set six settings (compute type, runtime ARN, model, token secret, turn limit, poll interval) and left the rest to a `Blueprint` and a deploy. Most of the rest is plain data in the repository's `RepoTable` record: it creates no AWS resource, yet changing it took a deploy. The CLI now writes it. The amendment has two points, so that the second can be withdrawn on its own:

1. **Plain settings.** `bgagent repo onboard` also sets the cost budget, the memory token budget, the approval-gate cap, the build and lint commands, the system prompt additions, and the MCP server and skill pins, and it refuses a turn limit outside 1 to 500. `--unset <column>` removes a setting, so that the platform default applies again. To register or change a repository, both writers of the record make the same merging write: an `UpdateItem` that changes only the attributes it names and leaves the rest of the record as it is. The command's write is conditional on the record it compared: the command reads the record with a consistent read, and the write is refused unless the record's `status` and `updated_at` are still those read, or there is still no record. After a refused write the command stops and says to check the record and run the command again. A Blueprint's write has no condition. A setting that a Blueprint declares is written again by every deploy. For the registry asset lists the rule depends on what a list adds. On a repository that a Blueprint declares, the lists of MCP servers and of skills, which add tools and prompt text, are the Blueprint's: every deploy replaces each with the Blueprint's list, or removes it when the Blueprint lists none of that kind (left out, or `[]`), so a pin of these two kinds set with the CLI lasts until the next deploy. The list of policy modules, which adds rules, is removed only when the Blueprint declares it as `[]`: left out, it stays in the record. The removing writes do not merge: `bgagent repo offboard` and the delete of a Blueprint's custom resource mark the record removed, set its expiry and remove every per-repo setting from it, whichever writer stored it. A repository that is onboarded or declared again therefore starts from the settings of that command or Blueprint.
2. **Cedar.** `bgagent repo onboard` also sets a repository's Cedar policies (`--cedar-policy-file`) and its Cedar policy module pins (`--cedar-policy-module`). The values given replace the stored list. When a stored policy or policy module is not among those given, the command stops without writing and lists those entries; `--allow-drop` lets it drop them. `--unset cedar_policies` and `--unset cedar_policy_modules` stop the same way while the record holds entries of that list. The command refuses a policy file that holds no `permit` or `forbid` statement. Neither check parses Cedar, and neither writer parses the policy text: the agent's engine does when a task starts, and a task whose policies it cannot load fails. This point stands on its own: without it the two flags and `--allow-drop` go, with the stop on `--unset`, and `--unset` still removes both columns.

**What stays with a deploy.** Egress domains, which only a Blueprint declares (`networking.egressAllowlist`), and IAM for a custom runtime or token secret: the CLI stores the ARN, the grant is made in CDK.

**Audit records.** Decision 3 accepted the audit gap for v1 and tied structured audit records to the moment the operator write path "graduates from expedient to primary". This amendment makes that path the documented default ([REPO_ONBOARDING.md](/sample-autonomous-cloud-coding-agents/architecture/repo-onboarding#onboarding-mechanism)), so the moment that decision 3 names has come.

Decision 3 names CloudTrail as what attributes these writes. CloudTrail records a write to a DynamoDB item as a data event, so only when data events are switched on for the table, and the stack switches none on. The CLI now stamps its last change on the record: `last_cli_change` holds the caller's ARN, the time and the settings the command set and removed, and `bgagent repo show` prints it. For an offboard it says so and lists none of the settings that the offboard removed. A Blueprint's write does not name the attribute, so a deploy leaves it as it is. The stamp names the last change made with the CLI only and is an ordinary attribute of the record. Structured audit records (actor, repo, before/after diff, timestamp) are not built: they remain the follow-up of decision 3, and no issue tracks it yet.

## Changelog

- **2026-12-03 — Amended on 2026-11-26: the CLI writes every per-repo setting that is plain data.** The amendment lets `bgagent repo onboard` write the plain settings and, as a point of its own, Cedar policies and policy module pins (`--cedar-policy-file`, `--cedar-policy-module`, `--allow-drop`). It says what the two writers do to a record: a merging write, conditional for the command, and a removing write that drops the settings. Decision 1 and the third negative consequence follow it: they no longer list Cedar policies and the pipeline among what needs CDK. The Follow-up list links the issue that tracks the REST API. Decisions 1 to 3 stand: the CLI stays a supported operator path, the REST API stays deferred, and structured audit records stay a follow-up. The amendment widens what that path may write.
