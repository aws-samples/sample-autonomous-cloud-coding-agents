---
title: "Workflows"
---

Every task runs a **workflow** — a named, versioned recipe that decides whether to clone a repo, which tools the agent may use, and how the result is delivered. You select one with `workflow_ref` (REST/webhook) or `--workflow` (CLI); the `--pr`/`--review-pr` flags select the coding PR workflows for you. A REST or webhook request without `workflow_ref` falls back to the conservative `default/agent-v1`; `bgagent submit` with `--repo` and none of these flags sends `coding/new-task-v1`. Workflows replace the old `task_type` field — see [Workflows](/sample-autonomous-cloud-coding-agents/architecture/workflows) for the full design and how to author your own.

The shipped workflows that cover the full lifecycle of a code change:

| Workflow | Description | Outcome |
|---|---|---|
| `coding/new-task-v1` | Create a new branch, implement changes, and open a new PR. | New pull request |
| `coding/pr-iteration-v1` | Check out an existing PR's branch, read review feedback, address it, and push updates. | Updated pull request |
| `coding/pr-review-v1` | Check out an existing PR's branch, analyze the changes read-only, and post a structured review. | Review comments on the PR |
| `knowledge/web-research-v1` | Research a question from the task description and attachments (no repo required), delivering a written result. | Research artifact |
| `default/agent-v1` | The conservative fallback when nothing else is selected: run the request through a read-leaning agent and deliver the result. No repo, build, or PR assumptions. | Artifact |

A task of `default/agent-v1` or `knowledge/web-research-v1` has the built-in tools Read, Glob, Grep and WebFetch and no other, so none of Bash, Write, Edit and NotebookEdit. When its request names a repository, the repository is cloned for the agent to read: the platform runs no install and no build in it and commits and pushes nothing, the answer is delivered as the task's artifact, and the task ends `COMPLETED` without a pull request. Such a task has no `Skill` tool: the agent is not shown the skills and commands in the repository's `.claude/` directory and cannot invoke them.

An artifact is an object in the artifacts bucket (the `TraceArtifactsBucketName` stack output), under `artifacts/<task_id>/`; the bucket keeps an object for 7 days. The task carries the object's `s3://` URI (`artifact_uri`, the `Artifact:` line of `bgagent status`), not its text: reading the object needs AWS credentials that can read that key. The task's events carry the first 200 characters of the answer (4 KB for a task submitted with `--trace`). In the object and in the events, text that the agent's secret scanner takes for a credential is shown as a marker such as `[REDACTED-AWS_KEY]` or `***`. Some text that only looks like a credential is replaced too, for example the token of an `Authorization` header in an example, or the end of an identifier such as `daily_highs_and_lows`.

### When to use each coding workflow

**`coding/new-task-v1`** (the mapping target for the old `new_task`) - You have a feature request, bug report, or task description and want the agent to implement it from scratch. The agent creates a fresh branch, writes code, runs tests, and opens a new PR. Use this for greenfield work: adding features, fixing bugs, writing tests, refactoring, or updating documentation. Submitted via the CLI with `--issue`/`--task` and no PR flag.

**`coding/pr-iteration-v1`** (CLI `--pr`) - A reviewer left feedback on an existing PR and you want the agent to address it. The agent reads the review comments, makes targeted changes, and pushes to the same branch. Use this to accelerate the review-fix-push cycle without context-switching from your current work.

**`coding/pr-review-v1`** (CLI `--review-pr`) - You want a structured code review of an existing PR before a human reviewer looks at it. The agent reads the changes and posts review comments without modifying code. Use this as a first-pass review to catch issues early, especially for large PRs or when reviewers are busy.

### Combining coding workflows

The three coding workflows work together as a development loop:

```mermaid
flowchart LR
    A[coding/new-task-v1] --> B[PR opened]
    B --> C[coding/pr-review-v1]
    C --> D{Approved?}
    D -- No --> E[coding/pr-iteration-v1]
    E --> C
    D -- Yes --> F[Merge]
```

1. Submit a `coding/new-task-v1` task - the agent implements the change and opens a PR.
2. Submit a `coding/pr-review-v1` task on the new PR - the agent posts structured review comments.
3. Submit a `coding/pr-iteration-v1` task - the agent addresses the review feedback and pushes updates.
4. Repeat steps 2-3 until the PR is ready to merge.

You can automate this loop with webhooks: trigger `coding/pr-review-v1` automatically when a PR is opened, and `coding/pr-iteration-v1` when review comments are posted.