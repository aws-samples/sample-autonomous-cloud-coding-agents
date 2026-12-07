---
title: "Roles"
---

ABCA is a **shared-stack-per-organization** platform — one CDK deployment, used by everyone on the team. Like a self-hosted GitLab or Linear instance: one company → one stack → many users. You generally do **not** run your own deployment to use someone else's; you join theirs as a Cognito user.

There are four lifecycle roles. They are often the same person early on, but the operations they perform are distinct:

| Role | What they do | Frequency |
|------|--------------|-----------|
| **Stack admin** | `cdk deploy` the stack; rotates platform-level secrets; runs `bgagent admin invite-user` to onboard teammates | Once + occasional |
| **Integration admin** | Installs Linear/Slack OAuth apps or the Jira 3LO + Forge apps once per workspace/site | One-time per workspace/site |
| **Repo onboarder** | Runs `bgagent repo onboard <owner/repo>` with AWS credentials, or registers a Blueprint in the CDK app and deploys, to register a repository with the platform | As needed; an operator with AWS credentials |
| **Teammate** | Runs `bgagent configure` once + `bgagent submit` / Linear or Jira label / Slack mention from then on | Daily user |

If you're a teammate joining an existing deployment, jump to [Joining an existing deployment](/sample-autonomous-cloud-coding-agents/using/authentication#joining-an-existing-deployment) below.

If you're standing up a new deployment from scratch, see the [Developer guide](/sample-autonomous-cloud-coding-agents/developer-guide/introduction) first, then come back here for the [admin onboarding flow](/sample-autonomous-cloud-coding-agents/using/authentication#get-stack-outputs).