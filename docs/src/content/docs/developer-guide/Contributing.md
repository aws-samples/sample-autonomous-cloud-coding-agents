---
title: "Contributing Guidelines"
---

Thank you for your interest in contributing. Whether it's a bug report, new feature, or documentation improvement, we value contributions from the community.

## Reporting bugs and requesting features

Use the [GitHub issue tracker](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues) to report bugs or suggest features. Before filing, check [existing open](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues) and [recently closed](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues?q=is%3Aissue%20state%3Aclosed) issues. For bug reports, include reproduction steps, expected vs actual behavior, and your environment details.

## Contributing code

### 1. Open an issue first

Describe what you intend to contribute. This avoids duplicate work and gives maintainers a chance to provide early feedback on approach.

### 2. Set up your environment

Follow the [Quick Start](/sample-autonomous-cloud-coding-agents/getting-started/quick-start) to clone, install, and build the project. See the [Developer guide](/sample-autonomous-cloud-coding-agents/developer-guide/introduction) for local testing and the development workflow.

Use **[AGENTS.md](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/AGENTS.md)** to understand where to make changes (CDK vs CLI vs web console vs agent vs docs), which tests to extend, and common pitfalls (generated docs, mirrored API types, `mise` tasks). Package-specific detail lives in **`AGENTS.md`** under `cdk/`, `cli/`, `web/`, `agent/`, and `docs/`.

### 3. Implement your change

Guidelines:

- One logical change per pull request. Related changes (e.g. a feature + its tests) are fine together; unrelated changes should be separate PRs.
- Every change requires a unit test. Tests live alongside the code they cover (`cdk/test/` mirrors `cdk/src/`, `agent/tests/`, `cli/test/`).
- Follow the code style around you. Linters run automatically on every PR (ESLint for TypeScript, Ruff for Python, shellcheck for shell scripts); an ESLint warning fails the build like an error. `mise //cdk:eslint:check`, `mise //cli:eslint:check` and `mise //web:eslint:check` report findings without rewriting files (the tasks without `:check` apply `--fix`), and `mise run lint` runs the lint and type checks of agent, cdk, cli and web, and the agent's dead-code check, the same way. ESLint also rejects coverage-ignore comments (`istanbul ignore`, `c8 ignore`, `v8 ignore`, `node:coverage`) in cdk, cli and web, and in the agent `# pragma: no cover` and `# pragma: no branch` have no effect: test the code, or leave it counted as uncovered.
- If you change API types in `cdk/src/handlers/shared/types.ts`, update `cli/src/types.ts` to match, and `web/src/core/api/types.ts` where the console mirrors the type. `mise run check:types-sync` fails the build on drift.
- If you change docs sources (`docs/guides/`, `docs/design/`, `docs/decisions/`, `CONTRIBUTING.md`), run `mise //docs:sync` so generated content stays in sync.
- For significant features, add a design document to `docs/design/`.
- For cross-cutting or hard-to-reverse decisions, add an ADR to `docs/decisions/` (see [ADR README](/sample-autonomous-cloud-coding-agents/decisions/readme)).

### 4. Commit

Commit messages must follow [Conventional Commits](https://www.conventionalcommits.org):

```
feat(orchestrator): add retry logic for transient GitHub API failures

The orchestrator now retries GitHub API calls up to 3 times with
exponential backoff when it receives 5xx responses during pre-flight.

Closes #123
```

Rules:
- Title format: `feat(module):`, `fix(module):`, or `chore(module):` - lowercase, no period at the end.
- Body: describe the motivation (why, not what). Reference issues with `Fixes #xxx` or `Closes #xxx`.
- Breaking changes: add `BREAKING CHANGE: description` at the end of the body.

### 5. Pull request

- Push to a fork and open a PR against `main`.
- The PR title and description become the squash commit message, so keep them accurate throughout the review.
- The CI `build` workflow runs `mise run install` then `mise run build` (lint, type checks and tests of every package, the CDK synth, the docs build, and the drift and file-hygiene checks). The security scans run in a second required workflow, as the job `Secrets, deps, and workflow scan`.
- Iterate on review feedback by pushing new commits to the same branch. Maintainers squash-merge when approved.
- For structured reviews (human or agent), use the [`review_pr` command](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/.abca/commands/review_pr.md) — including the **human review heuristics** (Proportionality, Coherence, Clarity, Appropriateness) for smell dimensions automation cannot catch. To review a queue of PRs in one pass, use the [`review_prs` command](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/.abca/commands/review_prs.md), which derives a filtered work-list and runs `review_pr` across each.

### PR checklist

- [ ] Unit test added
- [ ] Integration test added (if introducing new CloudFormation resource types or cross-service configuration)
- [ ] Documentation updated (README, guides, or design docs as appropriate)
- [ ] Title follows conventional commits (`feat(module):`, `fix(module):`, `chore(module):`)
- [ ] Breaking changes documented in commit body

### AI-assisted contributions

A change written with an AI coding assistant is welcome on the same terms as any other:

- **Disclose it.** Name the tool and the model under "AI assistance" in the pull request, or write "none".
- **A person answers for it.** The person named under "Human owner" has read every line, has run the checks listed under "Verification" and answers the review. That an assistant wrote something is not a reason for it.
- **Any assistant may be used.** What the repository tells assistants is in [AGENTS.md](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/AGENTS.md); it binds the person who uses one.

## Tooling

This repository uses [mise](https://mise.jdx.dev/) for tool versions and monorepo tasks. The root `mise.toml` defines config roots for `cdk`, `agent`, `cli`, `docs`, and `web`.

Common commands:

| Command | What it does |
|---|---|
| `mise run install` | Install all dependencies (Yarn workspaces + Python) and, from a main checkout with no `bgagent` yet (or to update this checkout's own), the `bgagent` command |
| `mise run bgagent:install` | From the repo root: compile the CLI and install the `bgagent` command into `~/.local/bin`, which always runs this checkout (`--force` replaces another checkout's) |
| `mise run build` | Full build: agent quality, the cdk, cli, web and docs builds, the Jira Forge app tests, and the drift and file-hygiene checks (`mise run drift-prevention`) |
| `mise //cdk:build` | CDK only: compile + lint + type-check + test + synth |
| `mise //agent:quality` | Agent only: lint + format + type check + dead code + tests |
| `mise //cli:build` | CLI only: compile + type-check + test + lint |
| `mise //docs:build` | Docs only: sync sources, script tests, Markdown structure lint, `astro check`, Astro build (fails on a broken internal link or anchor) |
| `mise run check:fast` | Fast check without a test run: `mise run lint` and `mise run drift-prevention` |
| `mise run hooks:run` | Run pre-commit and pre-push checks locally |
| `mise run upgrade` | Upgrade dependencies within declared ranges (Yarn workspaces + agent `uv.lock`) |

Keep settings for one machine out of the repository: mise reads an untracked `mise.local.toml` next to a `mise.toml`. Committing that file, or a `.mise.toml`, `.miserc.toml`, `.yarnrc`, `.yarnrc.yml` or `.npmrc`, in the repository root or a package directory fails `mise run check:coverage-thresholds-sync`, because such a file can change how a pinned test command runs without changing its text (the exact names and directories are `LAUNCHER_CONFIGS` in `scripts/check-coverage-thresholds-sync.ts`).

### Dependency upgrades

The `upgrade-main` GitHub workflow runs `mise run upgrade` daily and opens a PR labeled `auto-approve` when lockfiles change. Upgrades stay within the ranges declared in each manifest — exact pins are never rewritten, which keeps the Cedar engine parity pair (`cedarpy` / `@cedar-policy/cedar-wasm`) untouched; those move only together, by hand, with refreshed parity fixtures.

PRs labeled `auto-approve` are approved automatically by the `auto-approve` workflow; only apply the label to automated PRs whose changes are gated by the full build (e.g. the dependency-upgrade PRs).

The tools that the gates run are not part of that upgrade. `prek`, `gitleaks`, `uv`, `semgrep`, `osv-scanner`, `grype`, `zizmor` and `shellcheck` are pinned to exact versions in the root `mise.toml` (`uv` and `trivy` in `agent/mise.toml`), and every workflow that installs mise pins the mise version (`version:` under `jdx/mise-action`). Nothing bumps these pins automatically: bump them by pull request, to a release that is at least 7 days old, and keep `uv` the same in both files and in the `uv` image that `agent/Dockerfile` copies from. After pulling a change to a pin, run `mise install`.

### Accepting a scanner finding

Accepting a dependency or image finding that cannot be fixed yet is a maintainer's decision. Ask first. An accepted finding carries a reason and an expiry date.

- For the dependency scan (`mise run security:deps`), add an `[[IgnoredVulns]]` entry with `id`, `effectiveUntil = YYYY-MM-DD` and `reason` to the `osv-scanner.toml` in the directory of the lockfile the finding is reported for.
- For the image scan (`mise //agent:security:image`), add a line `<id> exp:YYYY-MM-DD` to `agent/.trivyignore`, with the reason in a comment above it. A finding without a fixed version needs no entry, because the scan hides it (`--ignore-unfixed`) until a fix is published. If the scan reports a Debian package, rebuild and scan with `AGENT_IMAGE_NO_CACHE=1 mise //agent:security:image` before considering an exception. This refreshes the cached apt layer so the scan picks up Debian's available fixes.

Say in the reason what was checked and what has to happen before the entry can go.

The date is the first day on which the entry no longer applies. From that day the scan fails again in the pre-push hook and in the weekly Security workflow, and in the required pull-request job: the dependency scan when the change touches a lockfile or an `osv-scanner.toml`, the image scan when that job builds the agent image. From 21 days before that day the weekly workflow lists the entry in its rolling issue, `Security suite needs attention`. Remove an entry as soon as the fix can be taken; renew it only with a reason that is still true.

### Git hooks

`mise run install` automatically installs [prek](https://github.com/j178/prek) git hooks. These run on every commit and push:

- **pre-commit** - File-hygiene checks (trailing whitespace, final newline, conflict markers, YAML and JSON syntax), gitleaks on staged changes, and the checks that belong to the files you staged: ESLint and the type check (`tsc --noEmit`) for cdk, cli and web, the agent quality task for Python (it includes `ty check`), shellcheck for shell scripts, the docs sync and `astro check`, the Markdown structure lint, the docs script tests, and the drift checks for API types and shared constants. The coverage contract check runs on every commit.
- **pre-push** - Security scans (`mise run hooks:pre-push:security`) and tests across all packages (`mise run hooks:pre-push:tests`).

Each type-check hook runs when a TypeScript file of its package is staged and checks the whole package (`mise //cdk:typecheck`, `mise //cli:typecheck`, `mise //web:typecheck`: about 9, 5 and 2 seconds), because the compiler cannot check one file under the settings of its project.

While the hooks run, prek sets the unstaged changes of tracked files aside and leaves untracked files in place. The staged part of a file therefore has to type-check without its unstaged part, and a new file is checked whether it is staged or not.

A hook can be skipped (`git commit --no-verify`), and a commit that only deletes files starts none of these hooks, so the build, which runs the same tasks, stays the gate.

If `core.hooksPath` is set outside this repository (in your global or system git config, often by another hook manager), prek refuses to install its hooks, and `mise run install` skips them with a warning instead of failing. To switch to prek, unset it (`git config --unset-all --global core.hooksPath`) or set a hooks path for this repository only (`git config --local core.hooksPath <path>`), then run `mise run hooks:install`. To keep your own hook manager, run these checks through it instead.

The build's transaction tests use DynamoDB Local through
`ABCA_DDB_LOCAL_ENDPOINT` (a loopback HTTP endpoint). CI starts a Docker service
pinned by image digest and supplies its mapped port to both CDK and Python tests;
those tests fail if `CI=true` without an endpoint. To reproduce locally, start
DynamoDB Local with `-inMemory -sharedDb`, bind port 8000 to loopback, and run
`ABCA_DDB_LOCAL_ENDPOINT=http://127.0.0.1:8000 mise run build`.

### Type checks in your editor

A language server shows a type error while you write, before the commit hook does. It reports what the gate reports only when it runs the same checker with the same settings:

- **TypeScript** - Use the TypeScript of the workspace (`node_modules/typescript`, the version the type-check tasks run), not the copy bundled with the editor. In VS Code that is the command **TypeScript: Select TypeScript Version**. The language server reads the `tsconfig.json` of the package a file belongs to: `cdk/src/`, `cli/src/` and the TypeScript of `web/` (`src/`, `test/`, `vite.config.ts`) are checked with the settings of the build. Files under `cdk/test/`, `cdk/scripts/`, `cli/test/` and the root `scripts/` belong to no `tsconfig.json`: the tasks that check them (`mise //cdk:typecheck`, `mise //cli:typecheck`, `mise run check:scripts`) take their settings from a file or from flags that a language server does not look for. The editor checks those files without these settings, and with TypeScript 6 it reports `describe`, `__dirname` or `node:fs` as unknown names. For them the tasks are the check.
- **Python** - Use the language server of ty, the checker of the gate, in the version that `agent/pyproject.toml` pins: `uv run --locked ty server` in `agent/`, or the ty extension of your editor pointed at `agent/.venv/bin/ty`. Open `agent/` as a workspace folder, alone or next to the repository root in a multi-root workspace: the server reads `[tool.ty]` from the `pyproject.toml` of the workspace folder, and with the repository root as the only folder it reports the agent's own modules as unresolved imports. Another Python language server applies its own rules (Pyright, which `.claude/settings.json` enables for Claude Code, or Pylance): what it reports and what `ty check` reports can differ.

## Code of Conduct

This project has adopted the [Amazon Open Source Code of Conduct](https://aws.github.io/code-of-conduct). For questions, contact opensource-codeofconduct@amazon.com.

## Security issue notifications

If you discover a potential security issue, notify AWS/Amazon Security via the [vulnerability reporting page](http://aws.amazon.com/security/vulnerability-reporting/). Do **not** create a public GitHub issue.

## Licensing

See the [LICENSE](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/LICENSE) file. We will ask you to confirm the licensing of your contribution and may request a [Contributor License Agreement (CLA)](http://en.wikipedia.org/wiki/Contributor_License_Agreement) for larger changes.

***
&copy; Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
