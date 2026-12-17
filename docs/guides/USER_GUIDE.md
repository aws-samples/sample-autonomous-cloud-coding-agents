# User guide

## Overview

ABCA is a platform for running autonomous background coding agents on AWS. You submit a task (a GitHub repository + a task description or issue number), an agent works autonomously in an isolated environment, and delivers a pull request when done. This guide covers how to submit coding tasks, monitor their progress, and get the most out of the platform.

There are six ways to interact with the platform. You can use them independently or combine them for different workflows:

1. **CLI** (recommended) - The `bgagent` CLI authenticates via Cognito and calls the Task API. Best for individual developers submitting tasks from the terminal. Handles login, token caching, and output formatting.
2. **REST API** (direct) - Call the Task API endpoints directly with a JWT token. Best for building custom integrations, dashboards, or internal tools on top of the platform. Full validation, audit logging, and idempotency support.
3. **Webhook** - External systems (CI pipelines, GitHub Actions) can create tasks via HMAC-authenticated HTTP requests. Best for automated workflows where tasks should be triggered by events (e.g., a new issue is labeled, a PR needs review). No Cognito credentials needed; uses a shared secret per integration.
4. **Slack** - Submit tasks by @mentioning the bot and receive threaded progress notifications with reaction-based status. See the [Slack setup guide](./SLACK_SETUP_GUIDE.md).
5. **Linear** - Apply a label to a Linear issue to trigger a task; the platform posts progress comments and status reactions back on the issue as it works. The label has one variant — `bgagent` (do it) and `bgagent:help` (explain the labels). See [Trigger labels](./LINEAR_SETUP_GUIDE.md#trigger-labels) in the Linear setup guide.
6. **Jira** - Add a label to a Jira Cloud issue to trigger a task; a dedicated Forge `bgagent` app posts comments and transitions through Jira REST v3 while the triggering human remains the task owner. See the [Jira setup guide](./JIRA_SETUP_GUIDE.md).

For example, a team might use the **CLI** for ad-hoc tasks, **webhooks** to auto-trigger `coding/pr-review-v1` on every new PR via GitHub Actions, **Slack** for quick team-wide requests, **Linear** or **Jira** for tickets that already live in the PM tool, and the **REST API** to build a dashboard that tracks task status across repositories.

## Roles

ABCA is a **shared-stack-per-organization** platform — one CDK deployment, used by everyone on the team. Like a self-hosted GitLab or Linear instance: one company → one stack → many users. You generally do **not** run your own deployment to use someone else's; you join theirs as a Cognito user.

There are four lifecycle roles. They are often the same person early on, but the operations they perform are distinct:

| Role | What they do | Frequency |
|------|--------------|-----------|
| **Stack admin** | `cdk deploy` the stack; rotates platform-level secrets; runs `bgagent admin invite-user` to onboard teammates | Once + occasional |
| **Integration admin** | Installs Linear/Slack OAuth apps or the Jira 3LO + Forge apps once per workspace/site | One-time per workspace/site |
| **Repo onboarder** | Runs `bgagent repo onboard <owner/repo>` with AWS credentials, or registers a Blueprint in the CDK app and deploys, to register a repository with the platform | As needed; an operator with AWS credentials |
| **Teammate** | Runs `bgagent configure` once + `bgagent submit` / Linear or Jira label / Slack mention from then on | Daily user |

If you're a teammate joining an existing deployment, jump to [Joining an existing deployment](#joining-an-existing-deployment) below.

If you're standing up a new deployment from scratch, see the [Developer guide](./DEVELOPER_GUIDE.md) first, then come back here for the [admin onboarding flow](#get-stack-outputs).

## Prerequisites

- The CDK stack deployed (see [Developer guide](./DEVELOPER_GUIDE.md))
- A Cognito user account (see [Authentication](#authentication) below)
- **Repositories must be onboarded** before tasks can target them (see [Repository onboarding](#repository-onboarding) below)
- For the **CLI**: the `bgagent` command, from `mise run install` and `mise run build` at the repo root (see [Using the CLI](#using-the-cli))

## Authentication

The platform uses two authentication mechanisms depending on the channel:

- **CLI / REST API** - Amazon Cognito User Pool with JWT tokens. Self-signup is disabled; an administrator must create your account.
- **Webhooks** - HMAC-SHA256 signatures using per-integration shared secrets stored in AWS Secrets Manager.

Both channels are protected by AWS WAF at the API Gateway edge (rate limiting, common exploit protection). Downstream services never see raw tokens or secrets - the gateway extracts the user identity and attaches it to internal messages.

```mermaid
flowchart TB
    subgraph "CLI / REST API"
        U[User] -->|username + password| C[Amazon Cognito]
        C -->|JWT ID token| U
        U -->|Authorization: Bearer token| GW[API Gateway]
        GW -->|Cognito authorizer validates JWT| L[Lambda handler]
    end

    subgraph "Webhook"
        E[External system] -->|POST + HMAC signature| GW2[API Gateway]
        GW2 -->|REQUEST authorizer checks webhook exists| L2[Lambda handler]
        L2 -->|Fetches secret from Secrets Manager,\nverifies HMAC-SHA256| L2
    end

    L -->|user_id from JWT sub| T[Task created]
    L2 -->|user_id from webhook owner| T
```

**CLI / REST API flow:**

1. **Authenticate** - The user sends username and password to Amazon Cognito via the CLI (`bgagent login`) or the AWS SDK (`initiate-auth`).
2. **Receive token** - Cognito validates credentials and returns a JWT ID token. The CLI caches it locally (`~/.bgagent/credentials.json`) and auto-refreshes on expiry.
3. **Call the API** - Every request includes the raw ID token (no `Bearer` prefix) in the `Authorization: <token>` header.
4. **Validate** - API Gateway's Cognito authorizer verifies the JWT signature, expiration, and audience. Invalid tokens are rejected with `401`.
5. **Extract identity** - The Lambda handler reads the `sub` claim from the validated JWT and uses it as `user_id` for task ownership and audit.

**Webhook flow:**

1. **Send request** - The external system (CI pipeline, GitHub Actions) sends a `POST` to `/v1/webhooks/tasks` with two headers: `X-Webhook-Id` (identifies the integration) and `X-Webhook-Signature` (`sha256=<hex>`).
2. **Check webhook exists** - A Lambda REQUEST authorizer verifies that the webhook ID exists and is active in DynamoDB. Revoked or unknown webhooks are rejected with `403`.
3. **Verify signature** - The handler fetches the webhook's shared secret from AWS Secrets Manager, computes `HMAC-SHA256(secret, raw_request_body)`, and compares it to the provided signature using constant-time comparison (`crypto.timingSafeEqual`). Mismatches are rejected with `403`.
4. **Extract identity** - The `user_id` is the Cognito user who originally created the webhook integration. Tasks created via webhook are owned by that user.

### Joining an existing deployment

If your team already has ABCA deployed and someone (the "stack admin") has invited you, this is your path. You will **not** run `cdk deploy`, will **not** run `bgagent linear setup`, and will not need AWS credentials. You're a tenant on a shared deployment.

Three steps:

1. **Get a config bundle from your admin.** They run `bgagent admin invite-user your-email@example.com` and send you the output via Slack / 1Password / email. The output looks like:

   ```
   ✓ Created Cognito user your-email@example.com
   ✓ Set temporary password (teammate is prompted to set a permanent one on first login)

   Share with the new teammate:
   ────────────────────────────────────────────────────────────────
     email:         your-email@example.com
     temp password: K9$mPq2nL!vXf3Hb
     bundle:        eyJhcGlfdXJsIjoiaHR0cHM6Ly9hYmMxMjM…
   ────────────────────────────────────────────────────────────────
   ```

   The `bundle` is a base64 blob carrying the four config fields (API URL, region, user pool ID, app client ID) so you don't have to type them as separate flags. The **temp password is a one-time credential** — you'll replace it on first login (below), after which the admin-shared string is no longer valid.

2. **Configure your CLI from the bundle:**

   ```bash
   bgagent configure --from-bundle <paste the base64 string>
   ```

3. **Log in and set your permanent password:**

   ```bash
   bgagent login --username your-email@example.com
   # paste the temp password when prompted for "Password:"
   # then, because this is your first login, you'll be prompted to set a
   # new (permanent) password and confirm it
   ```

   On first login Cognito requires you to rotate the admin-generated temp password. The CLI prompts `New password:` + `Confirm new password:`, sets it, and caches your tokens in `~/.bgagent/credentials.json` (auto-refreshed thereafter). Subsequent logins just use your permanent password. Do this interactively — omit `--password` so the CLI can prompt you.

You're in. `bgagent submit`, `bgagent list`, `bgagent status` work against the shared stack. Tasks you submit are attributed to your Cognito user; concurrency caps and budgets are scoped to you.

Want to rotate your password later? Run `bgagent change-password` (prompts for your current password, then the new one twice). Cognito enforces the pool's password policy — minimum 12 characters with an upper, lower, digit, and symbol.

**You do not run** `bgagent linear setup`, `bgagent jira setup`, `bgagent jira app-setup`, or `bgagent slack setup` — those are workspace-level operations performed once by the stack/workspace admin. If you want Linear- or Jira-triggered tasks to be attributed to *you* (not auto-dropped), the admin needs to map your Linear identity or Jira account to your Cognito user; ask them about [Linear user linking](./LINEAR_SETUP_GUIDE.md#inviting-teammates) or [Jira user linking](./JIRA_SETUP_GUIDE.md#6-link-your-jira-identity).

If something looks broken (commands fail with `Not configured` or `401 Unauthorized`), re-paste the bundle and re-run `bgagent login`. The bundle holds no secrets — your password (separate) is the credential.

### Get stack outputs

After deployment, retrieve the API URL and Cognito identifiers. Set `REGION` to the AWS region where you deployed the stack (for example `us-east-1`). Use the same value for all `aws` and `bgagent configure` commands below  - a mismatch often surfaces as a confusing Cognito “app client does not exist” error.

```bash
REGION=<your-deployment-region>

API_URL=$(aws cloudformation describe-stacks --stack-name backgroundagent-dev \
  --region "$REGION" \
  --query 'Stacks[0].Outputs[?OutputKey==`ApiUrl`].OutputValue' --output text)
USER_POOL_ID=$(aws cloudformation describe-stacks --stack-name backgroundagent-dev \
  --region "$REGION" \
  --query 'Stacks[0].Outputs[?OutputKey==`UserPoolId`].OutputValue' --output text)
APP_CLIENT_ID=$(aws cloudformation describe-stacks --stack-name backgroundagent-dev \
  --region "$REGION" \
  --query 'Stacks[0].Outputs[?OutputKey==`AppClientId`].OutputValue' --output text)
```

### Invite a teammate (admin)

```bash
bgagent admin invite-user teammate@example.com
```

This wraps Cognito `admin-create-user` with the right defaults (email-verified so the account is usable immediately, suppress-email so SES isn't required) and prints a shareable config bundle plus an auto-generated strong **temporary** password. Send the bundle + temp password to the teammate; they paste them into `bgagent configure --from-bundle <bundle>` + `bgagent login --username <email>`, and on that first login Cognito prompts them to set a permanent password only they know. That first-login rotation means the credential you shared over Slack/email stops being valid once they're in — the admin-generated string is transient by design.

The CLI command requires the running shell to have AWS credentials with `cognito-idp:AdminCreateUser` on the configured user pool — i.e. you're acting as the stack admin, not as a Cognito-authenticated end-user. (No `AdminSetUserPassword` is issued for invites; the teammate rotates their own password on first login. `bgagent admin reset-password` still uses `AdminSetUserPassword` to set a permanent password when an admin must recover an account.)

**Pool constraints** (enforced server-side; the CLI handles them, but useful to know if you ever need to bypass it with raw AWS CLI):

- **Username MUST be an email address.** The pool is configured with email as the sign-in alias.
- **Password policy**: minimum 12 characters, with at least one uppercase, lowercase, digit, and symbol.
- **`email_verified=true` attribute is required.** An invited user sits in `FORCE_CHANGE_PASSWORD` state by design (they rotate the temp password on first login); with `email_verified` set, `initiate-auth` returns the `NEW_PASSWORD_REQUIRED` challenge and login proceeds through it. Without it, `initiate-auth` fails with `User is not confirmed`.
- **`--message-action SUPPRESS`** stops Cognito from trying to email the temp password — required unless you've set up SES verified identities.

#### Raw AWS CLI fallback

If you can't run `bgagent admin invite-user` (e.g., you're scripting this from CI without the CLI installed), the underlying call is:

```bash
aws cognito-idp admin-create-user \
  --region "$REGION" \
  --user-pool-id $USER_POOL_ID \
  --username user@example.com \
  --user-attributes Name=email,Value=user@example.com Name=email_verified,Value=true \
  --temporary-password 'TempPass123!@' \
  --message-action SUPPRESS
```

This creates the user with a **temporary** password (state `FORCE_CHANGE_PASSWORD`) and pre-verifies the email — matching what `bgagent admin invite-user` does. The teammate rotates the temp password on their first `bgagent login`. Hand them the temp password plus the four config fields manually (or build the bundle: `echo '{"api_url":"…","region":"…","user_pool_id":"…","client_id":"…"}' | base64`).

> If you deliberately want a login-ready **permanent** password with no first-login prompt (e.g. a service account), add a second call — but for human teammates prefer the rotate-on-first-login default above:
>
> ```bash
> aws cognito-idp admin-set-user-password \
>   --region "$REGION" \
>   --user-pool-id $USER_POOL_ID \
>   --username user@example.com \
>   --password 'YourPerm@nent1Pass!' \
>   --permanent
> ```

### Obtain a JWT token

```bash
TOKEN=$(aws cognito-idp initiate-auth \
  --region "$REGION" \
  --client-id $APP_CLIENT_ID \
  --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters USERNAME=user@example.com,PASSWORD='YourPerm@nent1Pass!' \
  --query 'AuthenticationResult.IdToken' --output text)
```

Use this token in the `Authorization` header for all API requests.

## Repository onboarding

Before submitting tasks against a repository, the repository must be **onboarded** to the platform. A platform administrator onboards it with `bgagent repo onboard <owner/repo>`, which needs no deploy, or with a `Blueprint` in the CDK app, which is checked in and applied by a deploy. Both write the repository's configuration record to the `RepoTable` DynamoDB table.

If you submit a task against a repository that has not been onboarded, the API returns a `422` error with code `REPO_NOT_ONBOARDED`:

```json
{
  "error": {
    "code": "REPO_NOT_ONBOARDED",
    "message": "Repository 'owner/repo' is not onboarded. Register it with 'bgagent repo onboard' or a Blueprint before submitting tasks."
  }
}
```

Contact your platform administrator to onboard a new repository. For details on how administrators register repositories, see the [Developer guide](./DEVELOPER_GUIDE.md#repository-preparation).

`bgagent repo offboard <owner/repo>` marks a repository's record removed, and so does deleting its Blueprint and deploying. Both also remove the per-repo settings from the record. A task submitted for a removed repository is answered `REPO_NOT_ONBOARDED`. A record that the command removed expires about 30 days later. A record that a deleted Blueprint removed expires 30 days after the synthesis of the last deploy that still declared the repository: less than 30 days after the removal, and at once when that deploy is more than 30 days old. If a Blueprint declares a repository that the command offboarded, the next deploy activates it again, and it then stays active: to stop it for good, remove its Blueprint.

A repository that is registered again starts from the settings of the new registration. A record that an earlier version removed is the exception: the earlier CLI, and the delete of a Blueprint that an earlier version last deployed, left the settings in the record. Such a record keeps them until it expires, and a repository registered again in that time has them, except those the new registration changes. `bgagent repo show <owner/repo>` lists what a record holds. To remove the settings of such a record, run `bgagent repo offboard <owner/repo>` on it again before the repository is registered again (its 30 days then start again), or `bgagent repo onboard <owner/repo> --unset <column>` for each setting afterwards.

## Per-repo overrides

A repository's record can hold settings that override the platform defaults. Set them with the flags of `bgagent repo onboard <owner/repo>`, which changes only the settings it names and needs no deploy, or declare them in the repository's Blueprint, which every deploy writes again. For how `model_id` is layered against the platform default, per-task overrides, and the IAM invoke allowlist — plus the cost tradeoffs of picking a different model — see [Model configuration](./DEVELOPER_GUIDE.md#model-configuration).

| Setting | Description | Set with (`repo onboard` flag, Blueprint property) | Default |
|---|---|---|---|
| `compute_type` | Compute strategy (`agentcore`, `ecs`, or `lambda-microvm`) | `--compute-type`, `compute.type` (`agentcore` or `ecs`) | `agentcore` |
| `runtime_arn` | AgentCore runtime ARN override | `--runtime-arn`, `compute.runtimeArn` | Platform default |
| `model_id` | Bedrock inference-profile ID (geo-prefixed, matching the deployment's `bedrockGeoRegion`) | `--model`, `agent.modelId` | `global.anthropic.claude-opus-5-5` |
| `max_turns` | Default turn limit for tasks, 1–500 | `--max-turns`, `agent.maxTurns` | 100 |
| `max_budget_usd` | Default cost budget in USD per task, `0.01`–`100` | `--max-budget`, `agent.maxBudgetUsd` | None (unlimited) |
| `memory_token_budget` | Token budget for the memory context (repository knowledge and past task episodes) loaded into the agent's prompt; a positive integer | `--memory-token-budget`, `agent.memoryTokenBudget` | 2000 |
| `system_prompt_overrides` | Additional system prompt instructions | `--system-prompt-file`, `agent.systemPromptOverrides` | None |
| `github_token_secret_arn` | Secrets Manager ARN of the GitHub token for the platform's own reads, checks and status comments of this repository. On the compute backends the stack deploys, the agent clones and pushes with the platform's token, and pre-flight checks access to the repository with that token; for a repository on an AgentCore runtime of its own (`runtime_arn`), pre-flight checks access with this one | `--token-secret-arn`, `credentials.githubTokenSecretArn` | Platform default |
| `poll_interval_ms` | Poll interval for awaiting completion (5000–300000) | `--poll-interval`, `pipeline.pollIntervalMs` | 30000 |
| `build_command` | Command the agent runs to build and verify the repository | `--build-command`, `pipeline.buildCommand` | `mise run build` |
| `lint_command` | Command the agent runs to lint the repository | `--lint-command`, `pipeline.lintCommand` | `mise run lint` |
| `approval_gate_cap` | Cap on the approval gates of one task, 1–500 | `--approval-gate-cap`, `security.approvalGateCap` | 50 |
| `cedar_policies` | The repository's own Cedar rules, added to the built-in ones (see the [Cedar policy guide](./CEDAR_POLICY_GUIDE.md)) | `--cedar-policy-file`, `security.cedarPolicies` | None |
| `mcp_servers` | MCP servers pinned from the registry | `--mcp-server`, `assets.mcpServers` | None |
| `cedar_policy_modules` | Cedar policy modules pinned from the registry | `--cedar-policy-module`, `assets.cedarPolicyModules` | None |
| `skills` | Skills pinned from the registry | `--skill`, `assets.skills` | None |

`--system-prompt-file` and `--cedar-policy-file` name UTF-8 text files of at most 64 KB (the rule files together). Keep these files in version control: the repository's record is the only other copy. A rule file must hold a `permit` or `forbid` statement. The command does not parse the rules: they are parsed when a task of the repository starts. The four list flags (`--cedar-policy-file`, `--mcp-server`, `--cedar-policy-module`, `--skill`) take one entry each and can be repeated; the entries given replace the stored list, so pass every entry that should remain. For rule files and policy modules the command stops when a stored entry is not among those given (a rule by its text, a module by its ref without the version constraint): it writes nothing and lists the entries it would drop, and `--allow-drop` lets it drop them. `--unset cedar_policies` and `--unset cedar_policy_modules` stop the same way over stored entries. For MCP servers and skills there is no such check, and a deploy of a Blueprint that declares the repository replaces the list with the Blueprint's, or removes it when the Blueprint lists none.

A repository's settings are configuration, not secrets. Commands, prompt files and rule files are stored in the record, printed by `bgagent repo show` (rule text with `--output json`), passed to every task of the repository and, when set in a Blueprint, part of the stack's template and of the log of each deploy. A credential belongs in Secrets Manager.

Some things still take a deploy: extra egress domains, which only a Blueprint can add (`networking.egressAllowlist`); IAM for a custom runtime or token secret; and what the stack does not have yet. `bgagent repo onboard` refuses a model outside the stack's grant list, a compute backend the stack does not deploy and a registry pin on a stack without the Agent Registry, and its message says what to deploy.

> `lambda-microvm` is **experimental** and requires operator setup (a re-bootstrap to policy bundle ≥ 1.9.0 and a supported Region) before a repo can select it. Keep production repos on `agentcore` or `ecs` — see the [Deployment guide](./DEPLOYMENT_GUIDE.md#lambda-microvms-backend-experimental).

When you specify `--max-turns` (CLI) or `max_turns` (API) on a task, your value takes precedence over the repository's default. If neither is specified, the platform default (100) is used. The same override pattern applies to `--max-budget` / `max_budget_usd`, except there is no platform default  - if neither the task nor the repository's record specifies a budget, no cost limit is applied. A stored `max_turns` or `max_budget_usd` outside the range that the API accepts for a task is held to that range when a task starts, and a stored value of zero or less counts as not set.

`memory_token_budget` has no per-task override: the value in the repository's record applies to every task on it, and the platform default (2000) applies to a repository whose record has none. The budget trims what context hydration retrieves from memory (at most five knowledge records and three episodes); it does not retrieve more. A value that is not a positive integer is refused by `bgagent repo onboard` and fails at CDK synth. `bgagent repo show <owner/repo>` prints the value in effect.

### Removing a per-repo override

`bgagent repo onboard <owner/repo> --unset <column>` removes a setting from the repository's record, so that the platform default applies again. The column is the setting's name in the table above, and the flag can be repeated:

```bash
bgagent repo onboard owner/repo --unset max_budget_usd --unset model_id
```

The command refuses a repository that has no record, and a setting that the same command also sets. For a `cedar_policies` or `cedar_policy_modules` list that holds entries, it stops and lists them unless `--allow-drop` is given. Like every `repo onboard`, it leaves the settings it does not name as they are, and it activates the repository, also one that was offboarded. Afterwards `bgagent repo show <owner/repo>` no longer marks the setting `(per-blueprint override)`, the label of every stored value, whichever way it was stored.

If a Blueprint declares the setting, delete it there too: otherwise the next deploy writes it back. Deleting it from the Blueprint alone does not remove it. A deploy writes the settings the Blueprint declares and leaves the rest of the record as it is, so the repository keeps the last value: a deleted `agent.maxBudgetUsd` is still the default budget of its tasks, and a deleted `agent.modelId` still selects the old model. An empty string or an empty `security.cedarPolicies` does not clear a setting either. The registry asset lists are the exception. On a repository that a Blueprint declares, a deploy removes a list of MCP servers or of skills when the Blueprint lists none (left out, or declared as `[]`), also a list that was set with `--mcp-server` or `--skill`. A list of policy modules stays unless the Blueprint declares it as `[]` (`assets: { cedarPolicyModules: [] }`) or `bgagent repo onboard <owner/repo> --unset cedar_policy_modules --allow-drop` is run.

To change a setting, run `bgagent repo onboard` with the new value. If a Blueprint declares the setting, change it there and redeploy instead: every deploy writes the Blueprint's value again, so a value set with the command lasts only until the next deploy. The change applies to tasks that start after it, one that is waiting in the queue included. A task that is already running keeps the values it started with. [Repository onboarding](../design/REPO_ONBOARDING.md#blueprint-construct) explains why a deploy leaves the settings a Blueprint does not declare alone.

### Where can I set `max_budget_usd`?

Every place a per-task runtime budget can come from:

| Surface | How | Scope | Notes |
|---|---|---|---|
| Per task, CLI | `bgagent submit --max-budget <dollars>` | One task | Range `0.01`–`100`; rejected client-side before the request is sent |
| Per task, REST | `max_budget_usd` in the `POST /v1/tasks` body | One task | Same `0.01`–`100` range, validated server-side |
| Per repo, CLI | `bgagent repo onboard <owner/repo> --max-budget <dollars>` | Every task on that repo | Persisted to `RepoTable.max_budget_usd` without a deploy; same `0.01`–`100` range, refused before any AWS call |
| Per repo, Blueprint | `agent.maxBudgetUsd` on the repo's `Blueprint` construct | Every task on that repo | Persisted to `RepoTable.max_budget_usd`; same `0.01`–`100` range, enforced at CDK synth so an out-of-range value cannot deploy |
| Local batch runs | `MAX_BUDGET_USD` shell env | One local run | **Local `entrypoint.py` batch mode only.** The deployed AgentCore **server** mode ignores this variable — it reads the budget from the `/invocations` request body, so setting it on the runtime has no effect |
| Platform-wide per-task default | — | — | **None exists.** Unset means unlimited (see below) |

The two levels that apply to a deployed task resolve in this order: **per-task value wins, then the repository's default, then no budget at all.** A change of the repository's default does not move a running task's budget.

Administrators set the repository's default with the CLI, or with `agent.maxBudgetUsd` in its Blueprint:

```bash
# every task on this repo caps at $5 unless overridden
bgagent repo onboard my-org/my-repo --max-budget 5
```

Run `bgagent repo show <owner/repo>` to see which value is in effect; the `max_budget_usd` line reads `(per-blueprint override)` when the repo pins one and `(platform default) unlimited` when it does not. Deleting `agent.maxBudgetUsd` from the Blueprint does not lift the budget: see [Removing a per-repo override](#removing-a-per-repo-override).

### Per-task budgets are unlimited by default

There is intentionally no platform-wide **per-task runtime** ceiling. A hard runtime cap kills a long-running task mid-change — the failure mode is a half-finished branch and no PR. The intended runtime controls are the per-repo default above, the per-task flag, and `max_turns`. Administrators can separately configure monthly user/team admission budgets below; those reject new work instead of interrupting work already in progress.

The documented escape hatch for cost is **choosing a lighter-token model** rather than relying on a cap:

- **Per repo:** `bgagent repo onboard <owner/repo> --model <model-id>`, or `agent.modelId` in its Blueprint — no agent code change and no agent redeploy
- **Per task:** `model_id` in the task payload

The model you pick must be in the platform's Bedrock IAM grant list, or the task fails at turn 0 with `AccessDenied` — the grant is the gate, so a lighter model is only reachable if it has been granted. For how the model layers resolve, the grant list, and the measured cost comparison, see [Model configuration](./DEVELOPER_GUIDE.md#model-configuration).

Note that the reported `cost_usd` is a client-side estimate, not authoritative billing — see [Cost attribution](./COST_ATTRIBUTION.md).

### Monthly user and team budgets

Operators can set recurring monthly USD limits for a Cognito user or team. Team IDs are Cognito group names, and every configured group budget applies to each member. Standard users can inspect their personal limit but cannot change it or view other users' budgets.

For the lowest-overhead organization-wide control, create one Cognito group such as `Everyone`, add every existing user, and make group assignment part of the new-user onboarding process. The budget command validates an existing group; it does not create the group or manage membership.

```bash
# One shared organization pool. Every member contributes to the same limit.
bgagent budget set --team Everyone --monthly-usd 10000 --hard-stop

# Alert at 80% and 100%, but continue admitting tasks.
bgagent budget set --user alice@example.com --monthly-usd 100

# Reject new tasks after the Platform group reaches 100%.
bgagent budget set --team Platform --monthly-usd 1000 --hard-stop

# Show every configured scope, or select one scope. JSON is also available.
bgagent budget status
bgagent budget status --user alice@example.com
bgagent budget status --team Platform --output json

# Cognito-authenticated users can inspect only their own personal scope.
bgagent budget status --me
bgagent budget status --me --output json
```

`budget set` and operator-scoped `budget status` use AWS credentials and discover `BudgetTableName` and `UserPoolId` from the deployed CloudFormation stack. A user may be supplied by email or Cognito username/subject; a team must already exist as a Cognito group. Running `budget set` again replaces the recurring limit and enables or disables the hard stop for that scope.

`budget status --me` is different: it uses the caller's cached Cognito login and the authenticated REST API, requires no operator AWS credentials, and never permits mutation. It reports personal estimated spend even when no personal limit is configured. Team and organization budgets are not exposed by this view and may still block new work.

Monthly accounting uses terminal task `cost_usd` estimates and UTC calendar months. A task is attributed to its submitting user and the user's Cognito groups captured when the task was created. Failed tasks count when they report a positive cost. Running tasks do not count until they finish, so concurrent or long-running work can overshoot a limit.

At 80% and 100%, each scope claims a CloudWatch threshold metric for the UTC month. The metric is emitted before the claim is persisted so a crash cannot permanently suppress an alert; a concurrent or crash retry can rarely emit a harmless duplicate. The aggregate threshold alarms notify the shared `OperationalAlerts` SNS topic; simultaneous scope crossings may be coalesced into one alarm notification, so inspect the `OrchestrationReconciler` Lambda logs for exact scope and spend details. `--hard-stop` rejects new task creation at 100% with `429 BUDGET_EXCEEDED`. Existing tasks, same-user idempotent replays, and tasks already awaiting upload confirmation are not interrupted.

Like `max_budget_usd`, monthly spend is based on the Claude Agent SDK's estimated `cost_usd`, not the AWS invoice. Use AWS Cost Explorer or CUR 2.0 for authoritative financial controls.

Administrative overhead is one budget command per controlled scope. A single `Everyone` group needs one initial bulk membership pass and one group assignment for each new user; the recurring limit and UTC-month reset require no monthly maintenance. See [Cost attribution](./COST_ATTRIBUTION.md#setting-up-cost-controls) for the setup checklist and incremental AWS cost.

## Workflows

Every task runs a **workflow** — a named, versioned recipe that decides whether to clone a repo, which tools the agent may use, and how the result is delivered. You select one with `workflow_ref` (REST/webhook) or `--workflow` (CLI); the `--pr`/`--review-pr` flags select the coding PR workflows for you. A REST or webhook request without `workflow_ref` falls back to the conservative `default/agent-v1`; `bgagent submit` with `--repo` and none of these flags sends `coding/new-task-v1`. Workflows replace the old `task_type` field — see [Workflows](../design/WORKFLOWS.md) for the full design and how to author your own.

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

## Using the REST API

The Task API exposes 5 endpoints under the base URL from the `ApiUrl` stack output. All endpoints require Cognito JWT authentication (`Authorization: Bearer <token>`).

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/tasks` | Create a new task (selects a workflow via `workflow_ref`, or resolves a default) |
| `GET` | `/tasks` | List your tasks with optional filters (status, repo, pagination) |
| `GET` | `/tasks/{task_id}` | Get full detail for a specific task |
| `DELETE` | `/tasks/{task_id}` | Cancel a running or queued task |
| `GET` | `/tasks/{task_id}/events` | Get the chronological audit log for a task |

### Create a task

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "owner/repo",
    "workflow_ref": "coding/new-task-v1",
    "task_description": "Add input validation to the /users POST endpoint"
  }'
```

**Example response** right after submit (`status` is `SUBMITTED`; `branch_name` is reserved up front; `session_id`, `pr_url`, cost, and timing stay `null` until the orchestrator and agent progress):

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo": "awslabs/agent-plugins", "workflow_ref": "coding/new-task-v1", "task_description": "add codeowners field to RFC issue template"}'
```

```json
{"data":{"task_id":"01KN36YGQV6BEPDD7CVMKP1PF3","status":"SUBMITTED","repo":"awslabs/agent-plugins","issue_number":null,"task_description":"add codeowners field to RFC issue template","branch_name":"bgagent/01KN36YGQV6BEPDD7CVMKP1PF3/add-codeowners-field-to-rfc-issue-template","session_id":null,"pr_url":null,"error_message":null,"error_classification":null,"created_at":"2026-04-01T00:26:30.011Z","updated_at":"2026-04-01T00:26:30.011Z","started_at":null,"completed_at":null,"duration_s":null,"cost_usd":null,"build_passed":null,"max_turns":null,"max_budget_usd":null,"prompt_version":null}}
```

To create a task from a GitHub issue:

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo": "owner/repo", "workflow_ref": "coding/new-task-v1", "issue_number": 42}'
```

To iterate on an existing pull request (address review feedback):

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo": "owner/repo", "workflow_ref": "coding/pr-iteration-v1", "pr_number": 42}'
```

You can optionally include `task_description` with `coding/pr-iteration-v1` to provide additional instructions alongside the review feedback:

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo": "owner/repo", "workflow_ref": "coding/pr-iteration-v1", "pr_number": 42, "task_description": "Focus on the null check Alice flagged in the auth module"}'
```

To request a read-only review of an existing pull request:

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo": "owner/repo", "workflow_ref": "coding/pr-review-v1", "pr_number": 55}'
```

You can optionally include `task_description` with `coding/pr-review-v1` to focus the review on specific areas:

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo": "owner/repo", "workflow_ref": "coding/pr-review-v1", "pr_number": 55, "task_description": "Focus on security implications and error handling"}'
```

> **Selecting a workflow.** `workflow_ref` chooses which workflow runs the task, in the form `<id>[@<constraint>]` (e.g. `coding/new-task-v1`). It replaced the old `task_type` field (see [Workflows](../design/WORKFLOWS.md)). Omit it and the platform falls back to the conservative `default/agent-v1`. The one-to-one mapping from the retired `task_type` values is `new_task → coding/new-task-v1`, `pr_iteration → coding/pr-iteration-v1`, `pr_review → coding/pr-review-v1`.

**Request body fields:**

| Field | Type | Required | Description |
|---|---|---|---|
| `repo` | string | Yes | GitHub repository in `owner/repo` format |
| `issue_number` | number | One of these | GitHub issue number |
| `task_description` | string | is required | Free-text task description |
| `pr_number` | number | | PR number to iterate on or review (required for `coding/pr-iteration-v1` and `coding/pr-review-v1`) |
| `workflow_ref` | string | No | Workflow selector `<id>[@<constraint>]` (e.g. `coding/new-task-v1`). Replaces the retired `task_type`. Omitted ⇒ `default/agent-v1`, which requires `task_description` (an `issue_number` alone is answered `400`). With a repository, `default/agent-v1` reads it and delivers an answer as the task's artifact (see [Workflows](#workflows)). For a task that changes the repository and opens a pull request, send `coding/new-task-v1`. |
| `max_turns` | number | No | Maximum agent turns (1–500). Overrides the per-repo Blueprint default. Platform default: 100. |
| `max_budget_usd` | number | No | Maximum cost budget in USD (0.01–100). When reached, the agent stops regardless of remaining turns. Overrides the per-repo Blueprint default. If omitted, no budget limit is applied. |

**Content screening:** Task descriptions are automatically screened by Amazon Bedrock Guardrails for prompt injection before the task is created. If content is blocked, you receive a `400 VALIDATION_ERROR` ("Task description was blocked by content policy.")  - revise the description and retry. If the screening service is temporarily unavailable, you receive a `503` error  - retry after a short delay. For PR workflows (`coding/pr-iteration-v1`, `coding/pr-review-v1`), the PR content (title, body, branch names, comment authors and bodies, rendered review paths, and diff) is also screened during context hydration; if blocked, the task transitions to `FAILED`.

**Idempotency:** Include an `Idempotency-Key` header (alphanumeric, dashes, underscores, max 128 chars) to prevent duplicate task creation on retries:

```bash
curl -X POST "$API_URL/tasks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: my-unique-key-123" \
  -d '{"repo": "owner/repo", "workflow_ref": "coding/new-task-v1", "task_description": "Fix bug"}'
```

### List tasks

```bash
curl "$API_URL/tasks" -H "Authorization: $TOKEN"
```

**Query parameters:**

| Parameter | Description |
|---|---|
| `status` | Filter by status (e.g., `RUNNING` or `RUNNING,SUBMITTED`) |
| `repo` | Filter by repository |
| `limit` | Max results per page (default: 20, max: 100) |
| `next_token` | Pagination token from a previous response |

Example with filters:

```bash
curl "$API_URL/tasks?status=RUNNING,SUBMITTED&limit=10" -H "Authorization: $TOKEN"
```

### Get task detail

```bash
curl "$API_URL/tasks/<TASK_ID>" -H "Authorization: $TOKEN"
curl "$API_URL/tasks/01KJDSS94G3VA55CW1M534EC7Q" -H "Authorization: $TOKEN"
```

Returns the full task record including status, timestamps, PR URL, cost, and error details.

**Example** (after a successful run  - `status` is `COMPLETED`, `pr_url` populated):

```bash
curl "$API_URL/tasks/01KN36YGQV6BEPDD7CVMKP1PF3" -H "Authorization: $TOKEN"
```

```json
{"data":{"task_id":"01KN36YGQV6BEPDD7CVMKP1PF3","status":"COMPLETED","repo":"awslabs/agent-plugins","issue_number":null,"task_description":"add codeowners field to RFC issue template","branch_name":"bgagent/01KN36YGQV6BEPDD7CVMKP1PF3/add-codeowners-field-to-rfc-issue-template","session_id":"3eb8f3fb-808d-47d6-8557-309fb9369ea7","pr_url":"https://github.com/awslabs/agent-plugins/pull/42","error_message":null,"error_classification":null,"created_at":"2026-04-01T00:26:30.011Z","updated_at":"2026-04-01T00:30:32Z","started_at":"2026-04-01T00:26:35.350Z","completed_at":"2026-04-01T00:30:32Z","duration_s":125.9,"cost_usd":0.15938219999999997,"build_passed":null,"max_turns":null,"max_budget_usd":null,"prompt_version":"1c9c10e027a2"}}
```

### Cancel a task

```bash
curl -X DELETE "$API_URL/tasks/<TASK_ID>" -H "Authorization: $TOKEN"
```

Transitions the task to `CANCELLED` and records a cancellation event. Only tasks in non-terminal states can be cancelled.

### Get task events (audit log)

```bash
curl "$API_URL/tasks/<TASK_ID>/events" -H "Authorization: $TOKEN"
```

Returns the chronological event log for a task (e.g., `task_created`, `preflight_failed`, `session_started`, `task_completed`). Supports `limit` and `next_token` pagination parameters. If the task failed before the agent ran, inspect `preflight_failed` entries for `reason` and `detail` (see **Task events** under **Task lifecycle**).

## Using the CLI

The `bgagent` CLI is the recommended way to interact with the platform. It authenticates via Cognito, manages token caching, and provides formatted output.

The CLI is not published to npm; it runs from your checkout of **this repository**. `mise run install` writes the `bgagent` command to `~/.local/bin`, and `mise run build` (or `mise run bgagent:install`, which also writes the command) compiles the CLI it runs. `bgagent` always runs the CLI of the checkout that installed it, from any directory, and keeps that directory, so relative paths such as `--attachment` resolve where you typed them; `mise run bgagent:install --force` from another checkout switches it. `bgagent setup` is the exception: it deploys the CDK app of the checkout you run it in, so run it only from a checkout you mean to deploy. Without the command, `node cli/lib/bin/bgagent.js` from the repo root takes the same subcommands. The [CLI README](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/cli/README.md#installation) has the details.

### Setup

```bash
mise run bgagent:install   # from the repo root: compile the CLI, write the bgagent command

# Configure with your stack outputs
bgagent configure \
  --api-url $API_URL \
  --region "$REGION" \
  --user-pool-id $USER_POOL_ID \
  --client-id $APP_CLIENT_ID

# Log in
bgagent login --username user@example.com
```

### Operator commands (stack admin)

Stack admins can introspect deployment state, onboard repositories and run smoke checks **without Cognito login** — these commands use operator AWS credentials (IAM profile / `AWS_REGION`):

```bash
# Print stack outputs (ApiUrl, UserPoolId, AppClientId, GitHubTokenSecretArn, …)
bgagent platform outputs --stack-name backgroundagent-dev

# Smoke-check API, Cognito, GitHub token, Bedrock model, onboarded repos
bgagent platform doctor --stack-name backgroundagent-dev

# List onboarded repositories
bgagent repo list

# Show RepoConfig for one repo (secret ARNs redacted)
bgagent repo show owner/repo

# Onboard a repository, or change its per-repo settings (no deploy)
bgagent repo onboard owner/repo
bgagent repo onboard owner/repo --max-budget 5 --build-command 'npm run build && npm test'

# Remove a per-repo setting, so that the platform default applies again
bgagent repo onboard owner/repo --unset max_budget_usd

# Remove a repository: its record is marked removed, loses its per-repo settings
# and expires about 30 days later.
# A Blueprint that still declares it activates it again at the next deploy.
bgagent repo offboard owner/repo

# Store the platform's GitHub token, with which the agent clones and pushes
bgagent github set-token
# For a repository whose record names a token secret of its own: store, in addition
# and not instead, the token of the platform's own reads and checks of that repository
bgagent github set-token --repo owner/repo

# End a user's Slack, Linear and Jira account links
bgagent admin revoke-links teammate@example.com
```

`repo onboard` prints whether it `onboarded`, `updated` or `re-activated` the repository. It needs `dynamodb:GetItem` and `dynamodb:UpdateItem` on the table of the `RepoTableName` stack output, in addition to `cloudformation:DescribeStacks` for the stack outputs, and `lambda:ListManagedMicrovmImages` when the repository's compute type is `lambda-microvm`. When the record changed between the command's read and its write (another `status` or `updated_at`, or a record that appeared or is gone), the command writes nothing: it prints an error that names `bgagent repo show` and says to run the command again, and exits with code 1. [Per-repo overrides](#per-repo-overrides) lists the settings and their flags.

`repo onboard` and `repo offboard` record their change on the repository's record, and `repo show` prints it as `last_cli_change`: when the record was last changed with the CLI, by whom, and which settings that command set and removed. An offboard removes every setting and names none: its line ends in `(repo offboard)`. The name is the ARN that the command's AWS credentials resolve to; for a role of IAM Identity Center it ends with the session name, which is often an e-mail address. Every function that reads the table can read the value. The line names the last change made with the CLI only: a deploy of a Blueprint records none, and an earlier change is not kept. A full history needs CloudTrail data events for the table, which the operator switches on: the stack switches none on.

`admin revoke-links <email-or-user-id>` ends a user's account links: it marks the user's rows in the Slack, Linear and Jira user-mapping tables `revoked` and keeps them, and a revoked row resolves no user on any of the three surfaces. `admin delete-user <email>` disables the Cognito user, ends the links the same way and then deletes the user; when the links cannot be ended the user stays disabled and the command can be run again. It needs `cognito-idp:AdminDisableUser` and `cognito-idp:AdminDeleteUser` on the user pool. For the links both commands need `cloudformation:DescribeStacks` on the stack, `dynamodb:Query` on the `PlatformUserIndex` of the user-mapping tables and `dynamodb:UpdateItem` on those tables; finding a user by e-mail needs `cognito-idp:ListUsers`. `revoked` ends a link and is no ban: linking the identity again writes the row anew.

The operator commands `platform`, `repo`, `runtime`, `ops`, `webhook test` and `admin list-users` accept `--output json`; the credential-writing `github` and `admin invite-user`/`delete-user`/`reset-password` commands and `admin revoke-links` do not. Region defaults to `bgagent configure --region` or `AWS_REGION`.

### Submitting a task

```bash
# From a GitHub issue
bgagent submit --repo owner/repo --issue 42

# From a text description
bgagent submit --repo owner/repo --task "Add input validation to the /users POST endpoint"

# Iterate on an existing pull request (address review feedback)
bgagent submit --repo owner/repo --pr 42

# Iterate on a PR with additional instructions
bgagent submit --repo owner/repo --pr 42 --task "Focus on the null check Alice flagged"

# Review an existing pull request (read-only  - posts structured review comments)
bgagent submit --repo owner/repo --review-pr 55

# Review a PR with a specific focus area
bgagent submit --repo owner/repo --review-pr 55 --task "Focus on security and error handling"

# Select an explicit workflow (overrides the one --pr/--review-pr would imply)
bgagent submit --repo owner/repo --task "Research the tradeoffs" --workflow knowledge/web-research-v1

# Submit with attachments (local files)
bgagent submit --repo owner/repo --task "Fix this bug" \
  --attachment screenshot.png \
  --attachment error.log

# Submit with a URL attachment
bgagent submit --repo owner/repo --task "Implement this design" \
  --attachment https://figma.com/file/abc123/export.png

# Submit and wait for completion
bgagent submit --repo owner/repo --issue 42 --wait
```

**Example** (default `text` output immediately after a successful submit  - task is `SUBMITTED`, branch name reserved):

```bash
bgagent submit --repo awslabs/agent-plugins --task "add codeowners field to RFC issue template"
```

```text
Task:        01KN37PZ77P1W19D71DTZ15X6X
Status:      SUBMITTED
Repo:        awslabs/agent-plugins
Description: add codeowners field to RFC issue template
Branch:      bgagent/01KN37PZ77P1W19D71DTZ15X6X/add-codeowners-field-to-rfc-issue-template
Created:     2026-04-01T00:39:51.271Z
```

**Options:**

| Flag | Description |
|---|---|
| `--repo` | GitHub repository (`owner/repo`). Required. |
| `--issue` | GitHub issue number. |
| `--task` | Task description text. |
| `--pr` | PR number to iterate on. Selects the `coding/pr-iteration-v1` workflow. The agent checks out the PR's branch, reads review feedback, and pushes updates. |
| `--review-pr` | PR number to review. Selects the `coding/pr-review-v1` workflow. The agent checks out the PR's branch, analyzes changes read-only, and posts structured review comments. |
| `--workflow` | Workflow to run, as `<id>[@<constraint>]` (e.g. `coding/new-task-v1`). Overrides the workflow implied by `--pr`/`--review-pr`; without any of the three flags the CLI sends `coding/new-task-v1`. |
| `--attachment` | Attach a local file or URL (repeatable). Local files ≤ 500 KB are sent inline, up to 3 MB in total; the other files use presigned upload. URLs are fetched during hydration. See [Attachments](#attachments) below. |
| `--max-turns` | Maximum agent turns (1–500). Overrides per-repo Blueprint default. Platform default: 100. |
| `--max-budget` | Maximum cost budget in USD (0.01–100). Overrides per-repo Blueprint default. No default limit. |
| `--idempotency-key` | Idempotency key for deduplication. |
| `--trace` | Enable detailed tracing: raises progress preview cap to 4 KB and uploads full NDJSON trajectory to S3 on completion. Download with `bgagent trace download`. |
| `--approval-timeout` | Cedar HITL per-task approval timeout in seconds (default 300). A matching rule with its own `@approval_timeout_s` annotation still takes the minimum. See [Approval gates](#approval-gates-cedar-hitl). |
| `--microvm-sleep-after` | Seconds to wait for approval before putting a Lambda MicroVM to sleep (default 60; 0–3600 accepted). Use `off` to keep it awake. Requires the deployment's automatic-sleep feature to be enabled; does not change approval deadlines or affect other compute backends. |
| `--pre-approve` | Cedar HITL scope to approve up-front (repeatable). Scope forms: `all_session`, `tool_type:<name>`, `tool_group:<name>`, `bash_pattern:<glob>`, `write_path:<glob>`, `rule:<rule_id>`. Every repository accepts every scope, and `submit` asks for no confirmation. `tool_type:<name>` and `tool_group:<name>` approve every later gate of the tools they name. Hard-deny rules are always enforced. |
| `--wait` | Poll until the task reaches a terminal status. |
| `--output` | Output format: `text` (default) or `json`. |

At least one of `--issue`, `--task`, `--pr`, or `--review-pr` is required. The `--pr` and `--review-pr` flags are mutually exclusive.

### Attachments

Attachments let you provide non-text context to the agent — screenshots of bugs, design mockups, CSV data, log files, or URLs to external resources. Every attachment passes through security screening before reaching the agent.

**Supported file types:**

| Category | Types | Extensions |
|---|---|---|
| Images | PNG, JPEG | `.png`, `.jpg` |
| Text files | Plain text, CSV, Markdown, JSON, PDF, Log | `.txt`, `.csv`, `.md`, `.json`, `.pdf`, `.log` |

**Limits:**

| Limit | Value |
|---|---|
| Max attachments per task | 10 |
| Max size per attachment | 10 MB |
| Max total size per task | 50 MB |
| URL attachments | HTTPS only |

**Usage:**

```bash
# Local file (the MIME type comes from the file extension)
bgagent submit --repo owner/repo --task "Fix this layout" \
  --attachment screenshot.png

# Multiple attachments
bgagent submit --repo owner/repo --task "Analyze these logs" \
  --attachment error.log \
  --attachment metrics.csv

# URL attachment (fetched during task hydration)
bgagent submit --repo owner/repo --task "Implement this design" \
  --attachment https://example.com/mockup.png
```

The CLI automatically routes attachments through the optimal upload path:

- **Files ≤ 500 KB** are sent inline (base64-encoded in the request body), up to 3 MB in total.
- **Files > 500 KB**, and smaller files once 3 MB are sent inline, use presigned upload (uploaded directly to S3, then confirmed).
- **URLs** are validated at submission and fetched during context hydration with SSRF protection.

**Security screening:**

All attachments are screened before reaching the agent:

- **Images**: Magic bytes validation, dimension checks (max 8000px per side), Bedrock Guardrail content screening (prompt attack detection). Only PNG and JPEG are accepted.
- **Text files**: Magic bytes validation, Bedrock Guardrail text content screening. PDFs have text extracted (max 50 pages) before screening.
- **URLs**: HTTPS-only enforcement, DNS resolution pinning (prevents DNS rebinding/SSRF), private IP blocking, redirect validation, size and timeout limits.

If any attachment fails screening, the entire task is rejected with a clear error identifying the problematic file. Re-submit without the flagged attachment.

### Checking task status

#### Single task

```bash
bgagent status <TASK_ID>

# Poll until completion
bgagent status <TASK_ID> --wait
```

**Example** (default `text` output once the task has finished  - `COMPLETED`, with session id, PR link, duration, and cost):

```bash
bgagent status 01KN37PZ77P1W19D71DTZ15X6X
```

```text
Task:        01KN37PZ77P1W19D71DTZ15X6X
Status:      COMPLETED
Repo:        awslabs/agent-plugins
Description: add codeowners field to RFC issue template
Branch:      bgagent/01KN37PZ77P1W19D71DTZ15X6X/add-codeowners-field-to-rfc-issue-template
Session:     9891af91-bfc6-488f-bfe6-ce8f8c9a63cf
PR:          https://github.com/awslabs/agent-plugins/pull/43
Created:     2026-04-01T00:39:51.271Z
Started:     2026-04-01T00:39:56.647Z
Completed:   2026-04-01T00:43:49Z
Duration:    148.6s
Cost:        $0.1751
```

#### All tasks

```bash
bgagent list
bgagent list --status RUNNING,SUBMITTED
bgagent list --repo owner/repo --limit 10
```

The table is `TASK ID`, `STATUS`, `REPO`, `CREATED`, `HEARTBEAT`, `DESCRIPTION`.

#### Is a running task actually alive? (`HEARTBEAT`)

While a task is `RUNNING` the agent writes a liveness beat every 45 seconds. `bgagent status` shows it as a `Heartbeat:` line and `bgagent list` as a `HEARTBEAT` column, both as an **age** rather than a timestamp, because the age is the signal:

```text
  Heartbeat:     12s ago
```

- **Under ~1 minute** - healthy; the agent is working.
- **Several minutes and climbing** - the agent is hung, deadlocked, or was OOM-killed inside an otherwise-healthy compute environment. The platform detects this itself and fails the task rather than letting it burn its full timeout, so you do not need to act; the failure message will name the compute substrate.
- **`—`** - nothing to report. Shown for terminal tasks (the last beat means nothing next to a final status), before the first beat arrives, and on the `ecs` backend, where the agent runs the pipeline directly rather than serving HTTP and so beats only once at start.

### Viewing task events

```bash
bgagent events <TASK_ID>
bgagent events <TASK_ID> --limit 20
bgagent events <TASK_ID> --output json
```

Use **`--output json`** to see the full payload for **`preflight_failed`** (`reason`, `detail`, and per-check metadata). See **Task events** under **Task lifecycle** for how to interpret common `reason` values.

### Watching a task in real time

Stream progress events (turns, tool calls, tool results, milestones, cost updates) from a running task and exit automatically when it reaches a terminal state.

```bash
bgagent watch <TASK_ID>

# JSON output (one event per line) — useful for scripting
bgagent watch <TASK_ID> --output json
```

The command exits with `0` on `COMPLETED`, `1` on `FAILED` / `CANCELLED` / `TIMED_OUT`, or `2` when repeated API failures prevent it from continuing. Run the command again to resume. Pressing Ctrl+C exits with `130`, including while the CLI is reading a finished task's events. The task itself keeps its status.

### Steering a running task (nudge)

Send a mid-run message to the agent while it is working. The agent emits a `nudge_acknowledged` milestone before incorporating your guidance into its next turn.

```bash
bgagent nudge <TASK_ID> "Focus on the auth module first"

# Example: redirect scope mid-task
bgagent nudge <TASK_ID> "Skip the docs update, just fix the handler"
```

Nudges are delivered between turns — the agent finishes its current tool call before reading the message. You can send multiple nudges; each one is acknowledged in order.

### Tracing a task

Submit a task with `--trace` to enable detailed tracing. This raises the progress-writer preview cap from 200 chars to 4 KB and uploads a full gzipped NDJSON trajectory to S3 when the task finishes.

```bash
# Submit with tracing enabled
bgagent submit --repo owner/repo --issue 42 --trace

# Download the trace after the task completes
bgagent trace download <TASK_ID>

# Pipe to jq for analysis
bgagent trace download <TASK_ID> | jq -s .

# Save raw gzip to a file
bgagent trace download <TASK_ID> -o trace.ndjson.gz

# Overwrite existing file
bgagent trace download <TASK_ID> -o trace.ndjson.gz --force
```

### Debug output

Add `--verbose` to any `bgagent` command to emit the full HTTP request/response cycle on stderr. This is useful for diagnosing auth, network, or API contract issues.

```bash
bgagent --verbose status <TASK_ID>
bgagent --verbose submit --repo owner/repo --task "Fix the bug"
```

### Cancelling a task

```bash
bgagent cancel <TASK_ID>
```

### Reading your scoreboard (stats)

`bgagent stats` prints the scoreboard of your own finished tasks: how long the work you handed to agents took, how often it ended in a verified and then a merged pull request, how much of your attention and money it needed, and whether it stayed inside the rules.

```bash
# Your tasks of the last 30 days
bgagent stats

# The last 7 days, in one repository
bgagent stats --range 7d --repo owner/repo

# The same numbers as JSON
bgagent stats --output json
```

**Options:**

| Flag | Description |
|---|---|
| `--range` | Period the numbers cover: `7d` or `30d` (default). It ends at the moment of the request. |
| `--repo` | Count the tasks of one repository only (`owner/repo`, in any letter case). |
| `--output` | Output format: `text` (default) or `json`. `json` prints the scoreboard as the API returns it (see [API_CONTRACT.md](../design/API_CONTRACT.md#list-tasks)). |

The numbers stand under four headings, Speed, Quality, Leverage and Trust, and the finished tasks per outcome follow them. Under a number stand the counts it rests on and, for some, the same number for the period of that length before. A number with nothing to compute it from shows `-`, and the line under it says why. The **Scoreboard** page of the operator console shows the same numbers under the same labels.

What a number counts is defined in one document, the observability design: [The numbers](../design/OBSERVABILITY.md#the-numbers) has a row for every number, under the label the command prints, [Words](../design/OBSERVABILITY.md#words) defines the terms those rows use and the six outcomes, and [Not counted and not measured](../design/OBSERVABILITY.md#not-counted-and-not-measured) lists what the scoreboard does not see.

**Limits:**

- **Your own tasks only.** No option shows another user's numbers or a team's; every user's are on the CloudWatch dashboard, in the "Factory scoreboard" row.
- **7 or 30 days.** The numbers cover the last 7 or 30 days, beside the period of the same length before, and no option reaches further back.
- **`--repo` filters after the read.** A request reads a bounded number of your task records and then counts those of the repository, so the notice that the numbers cover part of the range can appear for a repository with few tasks.

## Approval gates (Cedar HITL)

The platform evaluates every tool call the agent is about to make (Bash, Write, Edit, WebFetch, ...) against a Cedar policy set. Most calls resolve to a plain **Allow** or **Deny** with no human involvement. For a small, explicitly-marked set of rules, the decision is **require-approval**: the agent pauses, the task transitions to `AWAITING_APPROVAL`, and you are asked to make the call.

The mechanism is Cedar HITL gates — "Human-In-The-Loop." It is the same policy language you can already author at the blueprint level, with one added annotation (`@tier("soft")`) that flips a rule from hard-deny to require-approval.

For the full design and guarantees (atomicity, fail-closed posture, timeout semantics, late-approval handling), see [Cedar HITL gates design doc](../design/CEDAR_HITL_GATES.md). For writing policies, see the [Cedar policy guide](./CEDAR_POLICY_GUIDE.md).

### When a gate fires

When a rule marked `@tier("soft")` matches a tool call:

1. The agent stops before invoking the tool.
2. A row is atomically written to the approvals table and the task status flips to `AWAITING_APPROVAL`.
3. A progress event (`approval_requested`) is emitted so `bgagent watch` shows the gate in real time.
4. The task waits for your decision up to the rule's timeout (default 300 s, configurable per-rule and per-task).
5. On approval, the agent proceeds; on denial, the deny reason is best-effort injected back into the agent's context so it can adapt; on timeout, the gate is treated as a denial with `timed_out` as the reason.

A decision is recorded at most once per request. Replaying approve/deny on the same `(task_id, request_id)` is idempotent.

If the operator console cannot confirm your answer, the API may already have recorded it. Check the task's activity before answering again. A request can also leave the pending list because it expired or was answered elsewhere.

### Listing pending approvals

```bash
bgagent pending
```

Lists every approval across your tasks that is currently awaiting your decision. The default text output gives you the `request_id`, tool, severity, the reason the rule matched, the tool-input preview, the expiry time, and ready-to-run `approve` / `deny` command lines. Pipe through `--output json` for scripting.

The preview is the first 256 characters of the tool input. Text that the agent's secret scanner takes for a credential is shown as a marker such as `[REDACTED-AWS_KEY]` or `***`. Your decision applies to the call as the agent made it, including what the preview does not show. If the rules named and what is shown are not enough to decide, deny: the agent is told, and tries another way.

```text
1 pending approval(s):

  task_id:    01KN37PZ77P1W19D71DTZ15X6X
  request_id: 01R...
  tool:       Bash    severity: high
  reason:     Bash command matches force-push pattern
  rules:      force_push_any
  preview:    git push --force origin feature/xyz
  created:    2026-05-13T12:04:12Z
  expires:    2026-05-13T12:09:12Z (timeout_s=300)
  approve:    bgagent approve 01KN37PZ77P1W19D71DTZ15X6X 01R...
  deny:       bgagent deny 01KN37PZ77P1W19D71DTZ15X6X 01R... --reason "..."
```

### Approving a gate

```bash
bgagent approve <TASK_ID> <REQUEST_ID>
bgagent approve <TASK_ID> <REQUEST_ID> --scope tool_type:Bash
bgagent approve <TASK_ID> <REQUEST_ID> --scope rule:force_push_any
bgagent approve <TASK_ID> <REQUEST_ID> --scope all_session --yes
```

The `--scope` flag controls how long the approval carries forward within the running task:

| Scope | Effect |
|---|---|
| `this_call` | Default. Approves only the exact tool call that is waiting. The next matching gate will ask again. |
| `tool_type_session` | Approves every call to the same tool type (e.g. `Bash`) for the rest of this task. |
| `tool_type:<name>` | Same as `tool_type_session`, but pinned to a specific tool (`tool_type:Bash`). |
| `tool_group_session` / `tool_group:<name>` | Same pattern by tool group (`tool_group:file_write` covers `Edit` and `Write`). For a tool that is in no group, `tool_group_session` covers that call only. |
| `bash_pattern:<glob>` | Approves Bash commands matching a glob (e.g. `bash_pattern:pytest*`). |
| `write_path:<glob>` | Approves Write, Edit and NotebookEdit calls whose target path matches the glob (e.g. `write_path:tests/**`). |
| `rule:<rule_id>` | Approves that rule for the rest of the task. A call that several soft rules gate passes only when each of them is approved (see [Rule ids](#rule-ids)). |
| `all_session` | Nuclear option — approves every subsequent gate in the task. Requires `--yes`. |

Approvals only affect the current task; they do not persist across tasks.

A `bash_pattern:` scope approves a single command with its output redirections (`2>&1`, `> out.log`) and input from a file (`< in.txt`). A command line that chains, pipes or substitutes another command (`;`, `&&`, `||`, `&`, `|`, a line break, `$(...)`, backticks, `<(...)` or `>(...)`, also inside quotes) is judged by the rules as if the scope were not set, and so is a path with a `..` segment under a `write_path:` scope. A command line that begins with variable assignments (`NAME=value command`) is judged by the rules too when the glob begins with the command. To have such a line covered, spell out each assignment in the glob (`bash_pattern:AWS_PROFILE=dev terraform apply*`); a glob that begins with `*` is not held to this.

### Denying a gate

```bash
bgagent deny <TASK_ID> <REQUEST_ID>
bgagent deny <TASK_ID> <REQUEST_ID> --reason "run the migration dry-run first"
bgagent deny <TASK_ID> <REQUEST_ID> --reason-file deny.txt
```

The optional `--reason` text is sanitized and truncated server-side, then best-effort injected into the agent's Stop-hook context so it can adapt (try a different approach, ask you a question, or stop gracefully) instead of retrying blindly. Use `--reason-file` when the reason is multi-line and would otherwise require careful shell quoting.

A deny tells the agent to stop trying that kind of action, not only that one call. With the refused call the agent gets your reason, the name of the rule that gated the call, and an instruction not to retry the action with variations. It has to find another way to do the task, or report why it is blocked.

Put what matters most first. With the refused call the agent sees only about the first 200 characters of a long reason (that message is limited to 500 characters). The full text is in the Stop-hook injection described above.

For the next 60 seconds, any other call of the same tool that the same rule gates is refused at once, without a new approval request. `bgagent watch` shows each such refusal as a `policy_decision` milestone. After that window a new attempt opens a new request. A gate that times out does less. The agent then gets no such instruction, and only the identical call is refused for 60 seconds.

If you want the action to go through this time and be asked again the next time, approve it with the default scope `this_call` instead of denying. To stop being asked about a rule for the rest of the task, approve with `--scope rule:<rule_id>`. A call that several soft rules gate passes only when each of them is approved: when a request names two rules and is approved with the scope of one, the next such call raises a request that names the other.

### Rule ids

Each approval request names every rule that gates the call and is not approved yet (the `rules:` line of `bgagent pending`), and `--scope rule:<rule_id>` and `--pre-approve rule:<rule_id>` take those ids. A `rule:` scope approves its own rule only, and a call that several soft rules gate passes only when each of them is approved. `git push --force origin main` matches `force_push_any` and `force_push_main`: a task that pre-approves `rule:force_push_any` still asks before that push, in a request that names `force_push_main`, unless it also pre-approves `rule:force_push_main`.

The built-in rules are listed below. A **hard** rule is absolute: the call is refused, and neither an approval scope nor `--pre-approve` bypasses it. A **soft** rule pauses the task for your approval.

| Rule id | Tier | What it stops |
|---|---|---|
| `read_only_forbid_write` | hard | the Write tool in a read-only workflow, for example a pull-request review |
| `read_only_forbid_edit` | hard | the Edit and NotebookEdit tools in a read-only workflow |
| `rm_slash` | hard | the usual forms of a forced recursive `rm` on a path that starts with `/`, the filesystem root included |
| `write_git_internals` | hard | a write with the Write, Edit or NotebookEdit tool into the repository's `.git/` directory |
| `write_git_internals_nested` | hard | a write with the Write, Edit or NotebookEdit tool into a nested `.git/` directory |
| `drop_table` | hard | a shell command that contains SQL `DROP TABLE`, in uppercase or in lowercase, except a few plain searches and messages (see below) |
| `force_push_any` | soft | the usual forms of a forced `git push` |
| `force_push_main` | soft | the usual forms of a forced push to `main`, `prod`, `production` or a branch whose name starts with `prod-` |
| `push_to_protected_branch` | soft | the usual forms of a direct push to `main`, `master`, `prod`, `production`, a branch whose name starts with `prod-` or a `release/` branch |
| `write_env_files` | soft | a write with the Write, Edit or NotebookEdit tool to a path that ends in `.env` |
| `write_credentials` | soft | a write with the Write, Edit or NotebookEdit tool to a path that contains `credentials` |

A file rule judges a write made with the Write, Edit or NotebookEdit tool, by the path the call names. A command rule judges a Bash call by the text of its command and matches the usual forms of the command: the patterns in [`hard_deny.cedar`](../../agent/policies/hard_deny.cedar) and [`soft_deny.cedar`](../../agent/policies/soft_deny.cedar) are the reference, with the plain command forms that [`policy.py`](../../agent/src/policy.py) recognizes. Where the command is nothing but one `git push` to `origin`, `force_push_main` and `push_to_protected_branch` compare the whole name of the destination branch: `production` and `prod-eu` are protected, `product-page` and `main-menu` are not. `drop_table` does not stop a command that is nothing but a `grep` or `rg` search for the words. Where the words are in lowercase, it also does not stop a command that is nothing but a `git commit -m`, a `gh pr create` or `gh pr edit` with title and body, or a `git log --grep=`. Chained, piped or with a substitution, such a command is refused. The rules are a safety net for an agent that follows its instructions. Protect the default branch on GitHub, and review the pull request.

A repository's own rules are named on the approval requests they raise (`bgagent pending`). Reading their text needs operator access with AWS credentials: `bgagent repo show <owner/repo> --output json` prints the repository's inline rules and names the registry modules attached to it.

### Pre-approving scopes at submit time

If you trust a task to make a certain class of changes without interactive confirmation, pre-approve them up front:

```bash
bgagent submit --repo owner/repo --issue 42 \
  --pre-approve tool_type:Bash \
  --pre-approve 'write_path:tests/**'

# Per-task timeout override (platform default is 300s)
bgagent submit --repo owner/repo --issue 42 --approval-timeout 600
```

`--pre-approve` can be repeated up to 20 times. Valid scope forms are `all_session` and those of the `approve --scope` table above that name their target: `tool_type:<name>`, `tool_group:<name>`, `bash_pattern:<glob>`, `write_path:<glob>` and `rule:<rule_id>`. `this_call`, `tool_type_session` and `tool_group_session` stand for a call that is waiting for approval and are rejected. Hard-deny rules are still enforced — `--pre-approve` only short-circuits soft-deny rules.

Every repository accepts every scope: no setting of a repository limits what a task may pre-approve (a per-repository cap is designed and not built: see the [Cedar policy guide](./CEDAR_POLICY_GUIDE.md#capacity-and-ux-budgets)). `bgagent submit` asks for no confirmation, also for `all_session`, for which `bgagent approve` needs `--yes`. `tool_type:<name>` and `tool_group:<name>` approve every later gate of the tools they name, whichever rule raises it: `tool_type:Bash` approves every later gate of a Bash call.

`--approval-timeout` sets the task-wide default; a rule with its own `@approval_timeout_s` annotation still takes the minimum of the two.

For Lambda MicroVM tasks, a waiting approval can put the worker to sleep so it
stops billing compute. With the defaults (a 300-second approval window and a
60-second sleep delay) the worker sleeps after one minute and wakes when you
answer, or 60 seconds before the deadline so a timeout is still recorded
normally. `--microvm-sleep-after 120` selects two minutes and
`--microvm-sleep-after off` keeps the worker awake. The delay starts when each
approval request is created; sleep never extends the approval deadline. The API
equivalent is `microvm_sleep_after_s` (zero means off), and task details return
the saved setting. Automatic sleep is disabled by default for new deployments.
An operator enables it after [verifying the deployed image and
coordinator](../verification/README.md#live-acceptance-for-an-installation).

## Webhook integration

Webhooks allow external systems (CI pipelines, GitHub Actions, custom automation) to create tasks without Cognito credentials. Each webhook integration has its own HMAC-SHA256 shared secret.

### Managing webhooks (CLI)

The `bgagent webhook` commands manage webhook integrations directly from the terminal:

```bash
# Create a webhook — returns the secret (shown once)
bgagent webhook create --name "My CI Pipeline"

# List active webhooks
bgagent webhook list

# Revoke a webhook (soft delete — 7-day secret recovery window)
bgagent webhook revoke <WEBHOOK_ID>
```

### Managing webhooks (REST API)

Webhook management requires Cognito authentication (same as the REST API).

#### Create a webhook

```bash
curl -X POST "$API_URL/webhooks" \
  -H "Authorization: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "My CI Pipeline"}'
```

The response includes a `secret` field  - **store it securely, it is only shown once**:

```json
{
  "data": {
    "webhook_id": "01HYX...",
    "name": "My CI Pipeline",
    "secret": "<webhook-secret-64-hex-characters>",
    "webhook_url": "https://<api-id>.execute-api.<region>.amazonaws.com/v1/webhooks/tasks",
    "created_at": "2025-03-15T10:30:00Z"
  }
}
```

`webhook_url` is the endpoint to enter in the external system: the URL that [Submitting tasks via webhook](#submitting-tasks-via-webhook) posts to. It belongs to the deployment, not to the webhook, so every webhook gets the same one. `bgagent webhook create` prints it as `URL:`.

Webhook names must be 1-64 characters: alphanumeric, spaces, hyphens, or underscores, starting and ending with an alphanumeric character.

#### List webhooks

```bash
curl "$API_URL/webhooks" -H "Authorization: $TOKEN"
```

By default, revoked webhooks are excluded. To include them:

```bash
curl "$API_URL/webhooks?include_revoked=true" -H "Authorization: $TOKEN"
```

Supports `limit` and `next_token` pagination parameters.

#### Revoke a webhook

```bash
curl -X DELETE "$API_URL/webhooks/<WEBHOOK_ID>" -H "Authorization: $TOKEN"
```

Revocation is a soft delete: the webhook record is marked `revoked` and the secret is scheduled for deletion (7-day recovery window). Revoked webhooks can no longer authenticate requests. Revoked webhook records are automatically deleted from DynamoDB after 30 days (configurable via `webhookRetentionDays`).

### Submitting tasks via webhook

Use the webhook endpoint with HMAC-SHA256 authentication instead of a JWT:

```bash
WEBHOOK_ID="01HYX..."
WEBHOOK_SECRET="a1b2c3d4..."
BODY='{"repo": "owner/repo", "workflow_ref": "coding/new-task-v1", "task_description": "Fix the login bug"}'

# Compute HMAC-SHA256 signature
SIGNATURE=$(echo -n "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | cut -d' ' -f2)

curl -X POST "$API_URL/webhooks/tasks" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Id: $WEBHOOK_ID" \
  -H "X-Webhook-Signature: sha256=$SIGNATURE" \
  -d "$BODY"
```

The request body is that of `POST /v1/tasks` (same `repo`, `issue_number`, `task_description`, `workflow_ref`, `pr_number`, `max_turns`, `max_budget_usd` fields), except for presigned attachments. The `Idempotency-Key` header is also supported. You can submit `coding/pr-iteration-v1` tasks via webhook to automate PR feedback loops, or `coding/pr-review-v1` tasks to trigger automated code reviews.

An attachment on the webhook is a URL attachment, or inline data while the whole request body stays within 8 KB: AWS WAF answers a larger body on this route with `403`, which leaves less than 6 KB for the content of the files. A presigned attachment, one without data and without a URL, is answered `400 VALIDATION_ERROR`: an upload is confirmed on `POST /v1/tasks/{task_id}/confirm-uploads`, which takes a signed-in user, so presigned upload is available on `POST /v1/tasks` only. The [API contract](../design/API_CONTRACT.md#create-task) lists the fields of an attachment.

For example, a request body with an inline file and a URL attachment (`data` is the file's content in base64):

```json
{
  "repo": "owner/repo",
  "workflow_ref": "coding/new-task-v1",
  "task_description": "Fix the error in the attached log",
  "attachments": [
    {"type": "file", "filename": "error.log", "content_type": "text/x-log", "data": "RXJyb3I6IGNvbm5lY3Rpb24gcmVmdXNlZAo="},
    {"type": "url", "url": "https://example.com/mockup.png"}
  ]
}
```

**Example response** (same shape as a successful `POST /tasks`  - `status` is `SUBMITTED`; session, PR, and cost fields are `null` until the run progresses):

```json
{"data":{"task_id":"01KN38AB1SE79QA4MBNAHFBQAN","status":"SUBMITTED","repo":"awslabs/agent-plugins","issue_number":null,"task_description":"add codeowners field to RFC issue template","branch_name":"bgagent/01KN38AB1SE79QA4MBNAHFBQAN/add-codeowners-field-to-rfc-issue-template","session_id":null,"pr_url":null,"error_message":null,"error_classification":null,"created_at":"2026-04-01T00:50:25.977Z","updated_at":"2026-04-01T00:50:25.977Z","started_at":null,"completed_at":null,"duration_s":null,"cost_usd":null,"build_passed":null,"max_turns":null,"max_budget_usd":null,"prompt_version":null}}
```

**Required headers:**

| Header | Description |
|---|---|
| `X-Webhook-Id` | The webhook integration ID |
| `X-Webhook-Signature` | `sha256=` followed by the hex-encoded HMAC-SHA256 of the raw request body using the webhook secret |

Tasks created via webhook are owned by the Cognito user who created the webhook integration. They appear in that user's task list and can be managed (status, cancel, events) through the normal REST API or CLI.

### Webhook authentication flow

1. The caller sends `POST /v1/webhooks/tasks` with `X-Webhook-Id` and `X-Webhook-Signature` headers.
2. A Lambda REQUEST authorizer extracts the `X-Webhook-Id` header, looks up the webhook record in DynamoDB, and verifies `status: active`. On success it returns an Allow policy with `context: { userId, webhookId }`.
3. The webhook handler fetches the shared secret from Secrets Manager (cached in-memory with a 5-minute TTL).
4. The handler computes `HMAC-SHA256(secret, request_body)` and performs a constant-time comparison with the provided signature.
5. On success, the task is created under the webhook owner's identity. On failure, a `401 Unauthorized` response is returned.

**Note:** HMAC verification is performed by the handler (not the authorizer) because API Gateway REST API v1 does not pass the request body to Lambda REQUEST authorizers. Authorizer result caching is disabled (`resultsCacheTtl: 0`) because each request has a unique signature.

## Task lifecycle

When you create a task, the platform orchestrates it through these states:

```mermaid
flowchart LR
    S[SUBMITTED] --> H[HYDRATING]
    H --> R[RUNNING]
    R <--> A[AWAITING_APPROVAL]
    R --> C[COMPLETED]
    R --> F[FAILED]
    R --> X[CANCELLED]
    R --> T[TIMED_OUT]
    A --> X
    H --> F
    H --> X
    S --> F
    S --> X
    S <--> Q[QUEUED]
    Q --> F
    Q --> X
```

The orchestrator uses Lambda Durable Functions to manage the lifecycle durably - long-running tasks (up to 9 hours) survive transient failures and Lambda timeouts. The agent commits work regularly, so partial progress is never lost.

| Status | Meaning |
|---|---|
| `PENDING_UPLOADS` | Initial state while presigned attachment uploads are pending confirmation |
| `SUBMITTED` | Task accepted; orchestrator invoked asynchronously |
| `QUEUED` | You are at your concurrency limit; the task waits for a free slot and starts automatically. See [Concurrency limits](#concurrency-limits). |
| `HYDRATING` | Orchestrator passed admission control; assembling the agent payload |
| `RUNNING` | Agent session started and actively working on the task |
| `AWAITING_APPROVAL` | Agent paused at a Cedar HITL gate; waiting for your `approve` or `deny` decision. See [Approval gates](#approval-gates-cedar-hitl). |
| `FINALIZING` | Agent session ended; task is wrapping up (post-session hooks / PR finalization) before reaching a terminal state |
| `COMPLETED` | Agent finished and the task succeeded. Depending on the [workflow](#workflows), the result is a new pull request, an update or a review of an existing one, an artifact, or an answer or a question from the agent with no change to the code |
| `FAILED` | Something went wrong - pre-flight check failed, guardrail blocked the content, the task stayed queued for more than 24 hours, or the agent encountered an error |
| `CANCELLED` | Task was cancelled by the user |
| `TIMED_OUT` | Task exceeded the maximum allowed duration (~8 hours, the AgentCore max session duration; the orchestrator safety-net timer is slightly longer) |

A task that is expected to open a new pull request ends as `FAILED`, not `COMPLETED`, when its agent reports success but leaves no commit on the task's branch, no pull request and no question. The platform expects a new pull request from every `coding/new-task-v1` task.

The error is "No change was delivered" (`deliverable=lost` in the `error_message`). Either the agent made no change, for example because the repository already had what you asked for, or its changes were lost before they reached the branch. The platform cannot tell which. Check the repository before you retry. If it has what you asked for, a retry ends the same way. [#751](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues/751) tracks a way for the agent to report that no change was needed.

Terminal states: `COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`. `AWAITING_APPROVAL` is not terminal — a decision (or an approval-timeout) always flips it back to `RUNNING` or onto a terminal state.

Task records in terminal states are automatically deleted after 90 days (configurable via `taskRetentionDays`).

### Concurrency limits

Each user can run up to 10 tasks concurrently. If you exceed the limit, the task is queued (`QUEUED`) instead of failing: it starts automatically, oldest first, as your active tasks finish or are cancelled, and fails only if it is still queued 24 hours after submission. A task with an uploaded file attachment (a file over 500 KB, or a smaller one once 3 MB are sent inline) is checked when you confirm its uploads: if your slots are all in use at that moment, the confirmation is refused with `429 RATE_LIMIT_EXCEEDED`. Through the API, confirm again once a slot is free, within 30 minutes of submitting; after that the unconfirmed task is cancelled. `bgagent submit` does not retry the confirmation: submit the task again.

There is no system-wide cap - the theoretical maximum is `number_of_users * per_user_limit`. The hard ceiling is the AgentCore concurrent sessions quota for your AWS account (check the [AWS Service Quotas console](https://console.aws.amazon.com/servicequotas/) for Bedrock AgentCore in your region).

### Task events

Each lifecycle transition is recorded as an audit event. Query them with:

```bash
curl "$API_URL/tasks/<TASK_ID>/events" -H "Authorization: $TOKEN"
```

Available events:

- **Lifecycle** - `task_created`, `session_started`, `task_completed`, `task_failed`, `task_cancelled`, `task_timed_out`
- **Orchestration** - `admission_queued`, `queue_pickup`, `hydration_started`, `hydration_complete`
- **Checks** - `preflight_failed`, `guardrail_blocked`
- **Interactive** - `nudge_acknowledged`, `agent_milestone`
- **Approvals (Cedar HITL)** - `approval_decision_recorded`, written when a request is approved or denied, and milestones of `agent_milestone`, among them `approval_requested`, `approval_granted`, `approval_denied`, `approval_timed_out` and `approval_stranded`
- **Output** - `pr_created`, `pr_updated`
- **After the task** - `pr_outcome_recorded`: ABCA read on GitHub that the pull request the task opened was merged or closed, which can be days after the task finished. ABCA reads about once an hour, and the event comes with the read that records it

**Error classifiers** on terminal failure events provide a specific reason:

| Classifier | Meaning |
|---|---|
| `error_max_turns` | Agent exhausted its turn limit without completing |
| `error_max_budget_usd` | Agent hit the cost budget ceiling |
| `error_during_execution` | Agent encountered a runtime error during execution |

Event records follow the same 90-day retention as task records.

### Troubleshooting preflight failures

If a task fails with a `preflight_failed` event, the platform rejected the run before the agent started - no compute was consumed. Check the event's `reason` field to understand what went wrong:

- `GITHUB_UNREACHABLE` - The platform could not reach the GitHub API. Check network connectivity and GitHub status.
- `REPO_NOT_FOUND_OR_NO_ACCESS` - The GitHub PAT does not have access to the target repository, or the repo does not exist.
- `INSUFFICIENT_GITHUB_REPO_PERMISSIONS` - The PAT lacks the required permissions for the workflow. For `coding/new-task-v1` and `coding/pr-iteration-v1`, you need Contents (read/write) and Pull requests (read/write). For `coding/pr-review-v1`, Triage or higher is enough.
- `PR_NOT_FOUND_OR_CLOSED` - The specified PR does not exist or is already closed.
- `PR_FROM_FORK` - The specified PR comes from a fork. The agent works on branches of the onboarded repository, and the branch of this PR is in the fork. Push the branch to the repository itself, open the PR from there, and submit the task for that PR.

On the compute backends the stack deploys, pre-flight checks access to the repository with the platform's token, with which the agent clones and pushes. For a repository whose record names a token secret of its own, `REPO_NOT_FOUND_OR_NO_ACCESS` and `INSUFFICIENT_GITHUB_REPO_PERMISSIONS` are therefore about the platform's token: the `detail` then starts with `The platform's GitHub token, which the agent uses, cannot reach or push to <repo>:`, and the secret to update is the platform's (`bgagent github set-token` without `--repo`).

To fix permission issues, update the GitHub PAT in AWS Secrets Manager and submit a new task. See [Developer guide - Repository preparation](./DEVELOPER_GUIDE.md#repository-preparation) for the full permissions table.

### Viewing logs

The application logs are in the CloudWatch log group:

```
/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/jean_cloude
```

Filter by task ID to find logs for a specific task.

### Notifications (GitHub edit-in-place)

When a task targets a pull request (`coding/pr-iteration-v1` or `coding/pr-review-v1`) or was submitted for a GitHub issue (`--issue`, or `issue_number` through the API), the platform automatically posts a status comment on that pull request or issue and edits it in place as the task progresses. This gives collaborators visibility into the agent's work without polling the CLI or API.

The notification plane uses DynamoDB Streams to fan out task events to channel-specific dispatchers: this GitHub comment for every task with a pull request or issue target, and the Slack, Linear and Jira notifications for tasks that came from those channels. Email notifications are not sent yet.

The status comment shows the task ID, the repository, the status, the last event and, once the agent has opened one, a link to the pull request. A task that the agent finished itself, successfully or not, also shows the duration and the cost of the run. A task that was cancelled or timed out shows neither: the agent records both when it ends the run itself. The comment is posted or updated when the agent opens the pull request and when the task ends, whether it completed, failed, was cancelled or timed out.

### Preview-deploy screenshots (optional)

If your repo is wired to a deploy provider that publishes GitHub `deployment_status` events (Vercel, Amplify Hosting, Netlify, GitHub Actions custom CD, etc.), ABCA can capture a full-page screenshot of each preview URL and post it as an image comment on the open PR — and, when a task started from Linear opened the PR, on that task's Linear issue.

This runs independently of the agent: there's no LLM involved, just a Lambda that drives a headless browser via AgentCore Browser. End-to-end latency is typically 10–15 seconds after the deploy provider reports success.

Setup is opt-in and per-repo. See the [Deploy preview screenshots guide](./DEPLOY_PREVIEW_SCREENSHOTS_GUIDE.md) for the wiring (one webhook on the repo, one secret pasted into AWS).

## What the agent does

The agent is the part of the platform that actually writes code. When the orchestrator finishes preparing a task (admission, context hydration, pre-flight checks), it hands off to an agent running inside an isolated compute environment. Today the platform supports **Amazon Bedrock AgentCore Runtime** as the default compute backend - each agent session runs in a Firecracker MicroVM with session-scoped storage and automatic cleanup. The architecture is designed to support additional compute backends (ECS on Fargate, ECS on EC2) for repositories that need more resources or custom toolchains beyond the AgentCore 2 GB image limit. See the [Compute design](../design/COMPUTE.md) for the full comparison.

Inside the compute environment, the agent has access to the repository, a foundation model (Claude), and a set of developer tools (file editing, terminal, GitHub CLI). It works autonomously - reading code, making changes, running builds, and interacting with GitHub - until the task is done or a limit is reached.

Every session of a coding workflow starts the same way: clone the repo, install dependencies, load project configuration (`CLAUDE.md`, `.claude/` settings, agents, rules), and understand the codebase. What happens next depends on the task type.

### New task

The agent creates a branch (`bgagent/<task-id>/<short-description>`), reads the codebase to understand the project structure, and implements the requested changes. It runs the build and tests throughout, commits incrementally so progress is never lost, and opens a pull request when done. The PR includes a summary of changes, build results, and key decisions.

### PR iteration

The agent checks out the existing PR branch and reads all review feedback - inline comments, conversation comments, and the current diff. It makes focused changes to address the feedback, runs the build and tests, and pushes to the same branch. It does not create a new PR; it updates the existing one and posts a comment summarizing what was addressed.

### PR review

The agent checks out the PR branch in read-only mode - file editing and writing tools are disabled. It analyzes the diff, description, and existing comments, optionally using repository memory (codebase patterns from past tasks) for additional context. It composes structured findings with a severity level (minor, medium, major, critical) and posts them as a single batch review via the GitHub Reviews API, followed by a summary comment.

## Tips for being a good citizen

The platform is a shared resource - compute, model tokens, and GitHub API calls cost money and consume quotas. These practices help you get better results while keeping the platform healthy for everyone.

### Set up your repository for success

The agent is only as good as the context it receives. A well-prepared repository leads to faster, higher-quality results.

- **Onboard first** - Repositories must be registered with `bgagent repo onboard` or a Blueprint before tasks can target them. If you get a `REPO_NOT_ONBOARDED` error, contact your platform administrator.
- **Add a CLAUDE.md** - This is the single most impactful thing you can do. The agent loads project configuration from `CLAUDE.md`, `.claude/rules/*.md`, `.claude/settings.json`, and `.mcp.json` in your repository. Use these to document build commands, coding conventions, architecture decisions, and constraints. A good `CLAUDE.md` prevents the agent from guessing and reduces wasted turns. See the [Prompt guide](./PROMPT_GUIDE.md#repo-level-instructions) for examples.
- **Keep your PAT aligned** - If tasks fail with `preflight_failed`, the GitHub PAT likely lacks the permissions the task type needs. Check the event's `reason` and `detail` fields and update the secret in Secrets Manager: the platform's when the detail names the platform's token (see [Troubleshooting preflight failures](#troubleshooting-preflight-failures)). A task whose error starts `PushCapabilityError:` (not `Pre-flight check failed:`) passed that check, but GitHub refused the token a push when the agent tested it right after cloning, before any work was done: the error names the cause and the fix, such as the token type and the permission to add. See [Repository preparation](./DEVELOPER_GUIDE.md#repository-preparation) for the full permissions table.

### Write effective task descriptions

The quality of your task description directly affects the quality of the output. A vague description means more agent turns (higher cost) and less predictable results.

- **Prefer issues over free text** - When using `--issue` (CLI) or `issue_number` (API), the agent fetches the full issue body including labels, comments, and linked context. This is usually richer than a short text description and gives the agent more to work with.
- **Be specific about scope** - "Fix the auth bug" is expensive because the agent has to explore. "Fix the null pointer in `src/auth/validate.ts` when the token is expired" is cheap because the agent knows exactly where to look.
- **Mention acceptance criteria** - If you know what "done" looks like (tests pass, specific behavior changes, a file gets created), say so. The agent will use these as exit conditions.

### Control cost and resource usage

Every task consumes model tokens, compute time, and GitHub API calls. Setting limits upfront prevents runaway costs and keeps the platform available for your teammates.

- **Set turn limits** - Use `--max-turns` (CLI) or `max_turns` (API) to cap the number of agent iterations (1-500). If not specified, the per-repo Blueprint default applies, falling back to the platform default of 100. Start low for simple tasks and increase if needed.
- **Set cost budgets** - Use `--max-budget` (CLI) or `max_budget_usd` (API) to set a hard cost limit in USD ($0.01-$100). When the budget is reached, the agent stops regardless of remaining turns. If neither the task nor the repository's record specifies a budget, no cost limit is applied - be intentional about this.
- **Check cost after completion** - The task status includes reported cost. Use this to calibrate your limits for future similar tasks.
- **Don't waste compute on doomed tasks** - If your PAT is wrong, the repo isn't onboarded, or the PR is closed, the task will fail at pre-flight. Fix the setup before retrying.

### Handle edge cases gracefully

- **Content screening** - Task descriptions and PR context are screened by Bedrock Guardrails for prompt injection. If your task is unexpectedly blocked, check the task events for a `guardrail_blocked` entry and revise your description.
- **Idempotency** - If you're creating tasks via the API and might retry on network errors, include an `Idempotency-Key` header to prevent duplicate tasks.
- **Concurrency** - You share a per-user concurrency limit (default: 10 tasks). If you hit the limit, new tasks are queued and start as active ones finish; cancel one you no longer need to free a slot.
