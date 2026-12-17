# Hold the reference documents and instruction files to the code

Issue: none yet

## Goal

Every reference document and every instruction file is held to the code by a check of the build: when the text and the code disagree, a test fails and names the place. The steps come from an assessment of this repository with the Cairn plugins for Claude Code, on 2026-12-09 at commit `681770d5`.

## Steps

- [x] A `bgagent` command or long option shown in a guide, README, runbook, plugin skill or command file exists in the CLI, and `cli/README.md` or the user guide names every command: [`cli/test/docs-commands.test.ts`](../../cli/test/docs-commands.test.ts)
- [x] Every decision record has a status, a date and a row with that status in the index of `docs/decisions/README.md`: [`docs/scripts/adr-index.test.mjs`](../scripts/adr-index.test.mjs)
- [x] Every generated page of the docs site has a sidebar entry, and the link validator of the site takes no options: [`docs/scripts/site-config.test.mjs`](../scripts/site-config.test.mjs)
- [ ] A test that every route of the REST API has a row in the endpoint summary of [`API_CONTRACT.md`](../design/API_CONTRACT.md). `cdk/src` registers 38 routes on three REST APIs and the summary has 16 rows. Seven of the 22 routes without a row are routes of the documented API that the CLI calls, and one is the stub that answers 410 for the removed rule listing (`GET /v1/repos/{repo_id}/policies`), which the document describes in a section of its own. First decide whether the other 14 belong in that document: the seven that Slack, Linear, Jira and GitHub call, the four of the registry API and the three of the console API.
- [ ] A section in [`cli/README.md`](../../cli/README.md) for the seven commands that only the user guide names: `nudge`, `approve`, `deny`, `pending`, `linear`, `watch`, `trace`.
- [ ] A check that the packages and the `mise` tasks named in the instruction files exist: the `AGENTS.md` files, the command files and the skills and agents of the plugin.
- [ ] Three statements of design documents and decision records, corrected once the open pull requests that rewrite those documents have merged (#1104 and #1092 change all three): [`WORKFLOWS.md`](../design/WORKFLOWS.md) says that a validator reads the workflow schema at CDK synth, and no file under `cdk/` reads it; [`CEDAR_HITL_GATES.md`](../design/CEDAR_HITL_GATES.md) shows `bgagent run`, a command the CLI does not have; [`ADR-015`](../decisions/ADR-015-jira-integration.md) says that the Jira channel has no comment-command trigger, and it has one.
- [ ] The Mermaid diagrams parsed at build: the 28 blocks are drawn in the reader's browser, and nothing reads them before. Needs the `mermaid` package, a new dependency of `docs/`.
- [ ] A scheduled check of the external links, which `mise //docs:link-check` skips. Needs a new workflow.
- [ ] The ESLint rule `jsdoc/check-param-names` in `cdk` and `cli`: 37 findings in 12 files to correct first, after #1092, which rewrites the comments of nine of the ten that had findings before #1104. `web` has no jsdoc plugin.

## Progress log

- 2026-12-11: plan written, with the first three checks. The counts in the steps are of this date.
- 2026-12-16: the counts of the route, command, Mermaid and jsdoc steps were taken again on the tree of #1104, which removes `bgagent policies`, the row of the rule listing in the endpoint summary (the route stays, as a stub that answers 410) and one Mermaid block, and adds four findings of `jsdoc/check-param-names` in two files.

## Decision log

- 2026-12-11: `docs/design/`, `docs/decisions/` and `docs/research/` stay outside the command check. They describe designs, also commands and options that were never built.
