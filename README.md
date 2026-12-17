<div align="center">
  <h1>ABCA</h1>
  <img alt="ABCA" width="350" src="docs/imgs/ABCA.png" />

  <br />
  <br />

  <strong>
    Autonomous Background Coding Agents on AWS
  </strong>

  <br />
  <br />
  <p align="center">
    <img alt="Stability" src="https://img.shields.io/badge/stability-Experimental-important.svg?style=for-the-badge" />
  </p>
  <br />
</div>

> [!NOTE]
> **The current version of ABCA remains available for use and is not deprecated.** It is in maintenance mode and will continue to receive updates and security fixes.
>
> The team is investing in **the next version of ABCA (V2)**, informed by customer feedback, lessons learned, and advances across the industry. We are sharing this direction early to signal a future transition. **No migration is required at this time.**



https://github.com/user-attachments/assets/7d7356fa-f9f6-43c4-a618-94b5aa4f3f16



## What is ABCA

**ABCA (Autonomous Background Coding Agents on AWS)** is a sample of what a self-hosted background coding agents platform might look like on AWS. You submit a coding task (via Slack, Linear, Jira, CLI, or webhook), walk away, and come back to a ready-to-review PR. The agent clones the repo, writes code, runs tests, and opens the PR autonomously in an isolated cloud environment. No babysitting, no IDE sessions, no back-and-forth.

## Why it matters

- **Reclaim engineer time** — routine work runs in the background while humans focus on design and decisions
- **Faster cycle time** — tasks execute 24/7, no queue behind a human's calendar
- **Consistent quality** — every run includes lint, tests, and policy checks by default
- **Learns over time** — memory records task outcomes and per-repo learnings and feeds them into future runs
- **Cost-controlled** — per-task budgets, concurrency limits, and Cedar policy enforcement built in

## The Use Case

Users submit tasks through webhooks, CLI, Slack, Linear, or Jira. For each task, the orchestrator runs a **workflow**: an isolated environment is provisioned, an agent clones the target GitHub repository and works on the task. Depending on the workflow, the agent opens a new pull request (`coding/new-task-v1`), iterates on an existing PR to address review feedback (`coding/pr-iteration-v1`), or posts a read-only review on a PR (`coding/pr-review-v1`).

Key characteristics:

- **Ephemeral environments** — each task starts fresh, no in-process state carries over
- **Asynchronous** — no real-time conversation during execution
- **Repository-scoped** — coding tasks target a specific repo (some workflows, such as `knowledge/web-research-v1`, run without one)
- **Outcome-measurable** — the PR is either merged, revised, or rejected
- **Fire and forget** — submit, forget, review the outcome

## How it works

Each task follows a **workflow** — a declarative definition (see [`agent/workflows/`](./agent/workflows/) and [WORKFLOWS.md](./docs/design/WORKFLOWS.md)) that mixes deterministic steps (no LLM, predictable, cheap) with agentic steps (LLM-driven, flexible, expensive). Per-repo settings such as compute, model, and turn limits come from the repository's Blueprint configuration.

1. **Admission** — the orchestrator validates the request, checks concurrency limits, and queues the task if needed.
2. **Context hydration** — the platform gathers context: task description, GitHub issue or PR review context, and memory from past tasks on the same repo. The agent also loads the repository's `CLAUDE.md` instructions.
3. **Pre-flight** — fail-closed readiness checks verify GitHub API reachability and repository access before consuming compute. Doomed tasks fail fast with a clear reason (`GITHUB_UNREACHABLE`, `REPO_NOT_FOUND_OR_NO_ACCESS`) instead of burning runtime.
4. **Agent execution** — the agent runs in an isolated MicroVM with persistent session storage for select caches: clones the repo, creates a branch, edits code, commits, runs tests and lint. The orchestrator polls for completion without blocking compute.
5. **Finalization** — build and lint results are verified and reported in the PR body (a failing build marks the task `FAILED`), the task outcome and learnings are written to memory, and the orchestrator infers the result (PR or commits found) and updates task status.

Beyond single tasks:

- **Sub-issue orchestration** — a Linear parent issue or Jira ticket with sub-issues runs as a dependency graph, releasing each child task in order.
- **Operator console** — an optional web console ([`web/`](./web/README.md)) shows running tasks, stuck tasks, and pending approvals.
- **Agent Registry** — versioned MCP servers, Cedar policy modules, and skills that tasks can load at runtime ([REGISTRY.md](./docs/design/REGISTRY.md)).

For the full architecture, see [ARCHITECTURE.md](./docs/design/ARCHITECTURE.md).

## Current status

See the note above for maintenance status and the planned transition to V2.

See [GitHub issues](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues) for planned work; use priority labels (`P0`, `P1`, etc.) to indicate urgency.

## Getting started

### Claude Code plugin (recommended)

This repository ships a [Claude Code plugin](https://docs.anthropic.com/en/docs/claude-code/plugins) that provides guided workflows for setup, deployment, task submission, and troubleshooting.

#### Installing the plugin

```bash
git clone https://github.com/aws-samples/sample-autonomous-cloud-coding-agents.git
cd sample-autonomous-cloud-coding-agents
claude --plugin-dir docs/abca-plugin
```

The `--plugin-dir` flag tells Claude Code to load the local plugin from the `docs/abca-plugin/` directory. The plugin's skills, commands, agents, and hooks will be available immediately.

> **Tip:** If you use Claude Code via VS Code or JetBrains, you can add `--plugin-dir docs/abca-plugin` to the extension's CLI arguments setting.

#### What the plugin provides

**Skills** (guided multi-step workflows — Claude activates these automatically based on your request):

| Skill | Triggers on | What it does |
|-------|------------|--------------|
| `setup` | "get started", "install", "first time setup" | Full guided setup: prerequisites, toolchain, deploy, smoke test |
| `deploy` | "deploy", "cdk diff", "destroy" | Deploy, diff, or destroy the CDK stack with pre-checks |
| `onboard-repo` | "add a repo", "onboard", 422 errors | Onboard a GitHub repository with `bgagent repo onboard` or a Blueprint |
| `submit-task` | "submit task", "run agent", "review PR", "quick submit" | Submit a coding task with prompt quality coaching (supports quick mode) |
| `troubleshoot` | "debug", "error", "not working", "failed" | Diagnose deployment, auth, or task execution issues |
| `status` | "status", "health check", "is ABCA running" | Platform health check: stack status, running tasks, build health |

**Agents** (specialized subagents, spawned automatically or via the Agent tool):

| Agent | When it's used |
|-------|---------------|
| `cdk-expert` | CDK architecture, construct design, handler implementation, stack modifications |
| `agent-debugger` | Task failure investigation, CloudWatch log analysis, agent runtime debugging |

**Hook** (runs automatically):

A `SessionStart` hook advertises available skills and agents so Claude can proactively suggest them when your request matches.

#### Local plugin development

If you're modifying the plugin itself, here's the file layout:

```
docs/abca-plugin/
  plugin.json                    # Plugin manifest (name, version, description)
  skills/
    setup/SKILL.md               # First-time setup workflow
    deploy/SKILL.md              # CDK deployment workflow
    onboard-repo/SKILL.md        # Repository onboarding workflow
    submit-task/SKILL.md         # Task submission (guided + quick mode)
    troubleshoot/SKILL.md        # Diagnostic workflow
    status/SKILL.md              # Platform health check
  agents/
    cdk-expert.md                # CDK infrastructure specialist
    agent-debugger.md            # Task failure debugger
  hooks/
    hooks.json                   # SessionStart capability advertisement
```

**Key conventions:**
- The plugin lives under `docs/` to keep documentation and plugin content colocated
- Skills live in subdirectories with a `SKILL.md` file (not flat `.md` files)
- Agents are flat `.md` files with YAML frontmatter
- The hook advertises plugin capabilities only (no project-specific content)

**After editing plugin files**, restart Claude Code with `claude --plugin-dir docs/abca-plugin` to pick up changes.

### Manual installation and deployment

Install [mise](https://mise.jdx.dev/getting-started.html) if you want to use repo tasks (`mise run install`, `mise run build`, and monorepo-prefixed ones such as `mise //cdk:build`). See [CONTRIBUTING.md](./CONTRIBUTING.md).

Follow the [Quick Start](./docs/guides/QUICK_START.mdx) to go from a clone to your first agent-created pull request in about 30 minutes; the [Developer Guide](./docs/guides/DEVELOPER_GUIDE.md) has the details of the environment and of local testing.
Then, follow the [User Guide](./docs/guides/USER_GUIDE.md) to learn how to use the system.

## Documentation

A documentation site is available containing design documents and guides to deploy and use the platform. You can access it [here](https://aws-samples.github.io/sample-autonomous-cloud-coding-agents/).

## Known issues

Deployment, upgrade and teardown issues, with their workarounds, are listed under [Known deployment issues](./docs/guides/DEPLOYMENT_GUIDE.md#known-deployment-issues) in the deployment guide. In particular, deleting a stack can stop in `DELETE_FAILED` for hours while AgentCore releases its network interfaces: see [Teardown blocked by AgentCore network interfaces](./docs/guides/DEPLOYMENT_GUIDE.md#teardown-blocked-by-agentcore-network-interfaces).

## Disclaimer

The example provided in this repository is for experimental and educational purposes only. It demonstrates concepts and techniques but is not intended for direct use in production environments.

## Operational Metrics Collection

Autonomous Background Coding Agent samples may collect anonymous operational metrics, including: the region a construct is deployed, the name and version of the construct deployed, and related information. We may use the metrics to maintain, provide, develop, and improve the constructs and AWS services.

## License

This library is licensed under the MIT-0 License. See the [LICENSE](./LICENSE) file.
