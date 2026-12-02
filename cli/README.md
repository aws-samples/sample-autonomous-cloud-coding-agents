# bgagent CLI

Command-line interface for the ABCA platform. Submit coding tasks, monitor their status, and manage results — all through the deployed REST API with Cognito authentication.

## Installation

The CLI is not published to npm: its package (`@abca/cli`) is private. Build it in the monorepo (`mise run install`, then `mise //cli:build`) and run it from there:

```bash
node cli/lib/bin/bgagent.js
```

The examples below write `bgagent` for that command.

## Quick start

After deploying the stack (`cd cdk && npx cdk deploy`), extract the outputs and configure the CLI:

```bash
# 1. Print stack outputs (replaces manual aws cloudformation describe-stacks)
bgagent platform outputs --stack-name backgroundagent-dev

# 2. Store the GitHub PAT (replaces aws secretsmanager put-secret-value)
bgagent github set-token --stack-name backgroundagent-dev

# 3. Configure the CLI (reads ApiUrl, UserPoolId, AppClientId from the stack)
bgagent configure --region us-east-1 --stack-name backgroundagent-dev

# Or pass fields explicitly / use --from-bundle from `admin invite-user`

# 4. Log in with your Cognito credentials
bgagent login --username you@example.com

# 5. Submit a task
bgagent submit --repo owner/repo --issue 42

# 6. Check status
bgagent list
bgagent status <task-id>
```

Operator commands (`platform`, `repo`, `github set-token`) use **operator AWS credentials** directly — Cognito login is not required.

## Commands

### `bgagent configure`

Save API endpoint and Cognito settings to `~/.bgagent/config.json`.

```
bgagent configure \
  --stack-name <name>     Read ApiUrl, UserPoolId, AppClientId from CloudFormation
  --from-bundle <base64>  All four fields from `bgagent admin invite-user`
  --api-url <url>         API Gateway base URL (override or manual configure)
  --region <region>       AWS region (required with --stack-name if unset in env)
  --user-pool-id <id>     Cognito User Pool ID
  --client-id <id>        Cognito App Client ID
```

First-time configure needs all four core fields. The easiest paths are `--stack-name backgroundagent-dev --region …` (same outputs as `bgagent platform outputs`) or `--from-bundle` after `admin invite-user`. Individual flags override stack-derived values.

Pointing the CLI at another user pool removes the cached login (`~/.bgagent/credentials.json`): its tokens belong to the previous deployment. Run `bgagent login` again.

### `bgagent login`

Authenticate with Cognito and cache tokens locally.

```
bgagent login \
  --username <email>      Cognito username (required)
  --password <password>   Password (prompts interactively if omitted)
```

Tokens are saved to `~/.bgagent/credentials.json` (mode 0600). The CLI automatically refreshes expired tokens using the cached refresh token.

**First login (invited users):** `admin invite-user` issues a *temporary* password, so your first login is a rotation. Cognito returns a `NEW_PASSWORD_REQUIRED` challenge and the CLI prompts you to set (and confirm) a permanent password, which replaces the admin-shared temp one. Run it interactively — **omit `--password`** so the CLI can prompt; passing `--password` (or piping on a non-TTY) skips the rotation prompt and fails with a clear "log in interactively" error rather than hanging. Temporary passwords also expire after a few days; if yours has lapsed the login reports that and asks the admin to re-run `invite-user`.

### `bgagent change-password`

Rotate the signed-in user's Cognito password (requires an active `bgagent login` session).

```
bgagent change-password
```

Prompts for your current password, then the new password twice (masked). Cognito enforces the pool's password policy on the new value — by default minimum 12 characters with an upper, lower, digit, and symbol. No flags: the current-password prompt doubles as verification, and the username is read from your cached session so you never retype your email.

### `bgagent submit`

Submit a new coding task.

```
bgagent submit \
  --repo <owner/repo>          GitHub repository (required)
  --issue <number>             GitHub issue number
  --task <description>         Task description
  --max-turns <number>         Maximum agent turns (1-500)
  --max-budget <dollars>       Maximum cost budget in USD (0.01-100)
  --idempotency-key <key>      Deduplication key
  --wait                       Wait for task to complete
  --output <text|json>         Output format (default: text)
```

At least one of `--issue` or `--task` is required.

The repository must be onboarded to the platform via a `Blueprint` CDK construct. If the repo is not onboarded, the API returns a `REPO_NOT_ONBOARDED` error.

When `--wait` is used, the CLI polls until the task reaches a terminal status (COMPLETED, FAILED, CANCELLED, TIMED_OUT) and exits with code 0 for COMPLETED or 1 otherwise. If the CLI stops waiting before that (the API keeps failing, or the maximum wait is reached), it exits with code 2: the task may still be running.

### `bgagent list`

List tasks for the authenticated user.

```
bgagent list \
  --status <s1,s2,...>         Filter by status (comma-separated)
  --repo <owner/repo>         Filter by repository
  --limit <n>                 Maximum results to return
  --output <text|json>        Output format (default: text)
```

The `HEARTBEAT` column is the age of the agent's last in-guest liveness beat, so `is anything still alive?` can be answered across tasks rather than one `bgagent status` at a time. The agent beats every 45 s on the `agentcore` and `lambda-microvm` backends, so anything much past that on a `RUNNING` task means the agent is hung. It shows `—` for terminal tasks (the last beat is noise next to a final status), and on `ecs`, where the agent runs the pipeline directly instead of serving HTTP and so beats only once at start.

### `bgagent budget status --me`

Show the logged-in user's personal monthly estimated spend and administrator-configured limit:

```
bgagent budget status --me [--output text|json]
```

This path uses Cognito authentication and requires no operator AWS credentials. It is read-only, does not expose team budgets, and reports personal spend even when no personal limit is configured.

### `bgagent stats`

Show the scoreboard of your own finished tasks: how the work you handed to agents turned into verified and merged pull requests, what it took of your attention and money, and whether it stayed inside the rules.

```
bgagent stats \
  --range <7d|30d>             Period the scoreboard covers (default: 30d)
  --repo <owner/repo>          Count the tasks of one repository only
  --output <text|json>         Output format (default: text)
```

The numbers are those of the console's Scoreboard page, under its four headings, each with the counts it rests on and, where the page compares, the number of the period before; a number with nothing to compute it from shows `-` and the reason. `--output json` prints the response of `GET /v1/tasks?view=scoreboard`. What each number counts and leaves out: [Factory scoreboard](../docs/design/OBSERVABILITY.md#factory-scoreboard). The command's limits: [Reading your scoreboard (stats)](../docs/guides/USER_GUIDE.md#reading-your-scoreboard-stats).

### `bgagent status <task-id>`

Get detailed status for a specific task.

```
bgagent status <task-id> \
  --wait                       Wait for terminal status
  --output <text|json>         Output format (default: text)
```

### `bgagent cancel <task-id>`

Cancel a running task.

```
bgagent cancel <task-id> \
  --output <text|json>         Output format (default: text)
```

### `bgagent events <task-id>`

View the event timeline for a task.

```
bgagent events <task-id> \
  --limit <n>                  Maximum events to return
  --output <text|json>         Output format (default: text)
```

### `bgagent webhook create`

Create a new webhook integration. The HMAC secret is displayed once at creation time — store it securely.

The output also shows the webhook URL (`webhook_url` in JSON output): the endpoint to enter in the external system. It belongs to the API deployment, not to the webhook, so it is the same for every webhook and there is no need to fetch it again.

```
bgagent webhook create \
  --name <name>                Webhook name (required)
  --output <text|json>         Output format (default: text)
```

### `bgagent webhook list`

List webhook integrations for the authenticated user.

```
bgagent webhook list \
  --include-revoked            Include revoked webhooks
  --limit <n>                  Maximum results to return
  --output <text|json>         Output format (default: text)
```

### `bgagent webhook revoke <webhook-id>`

Revoke a webhook. Revoked webhooks can no longer create tasks.

```
bgagent webhook revoke <webhook-id> \
  --output <text|json>         Output format (default: text)
```

## Operator commands

These commands support day-2 operations using **operator AWS credentials** (IAM profile or environment). They read CloudFormation outputs, DynamoDB, and Secrets Manager directly — no Cognito login required. The read-only and introspection commands (`platform`, `repo`, `runtime`, `ops`, `webhook test`, `admin list-users`) support `--output json` for scripting; the credential-writing commands (`github set-token`/`set-webhook-secret`, `admin invite-user`/`delete-user`/`reset-password`) do not.

Shared flags:

| Flag | Description |
|------|-------------|
| `--region <region>` | AWS region (defaults to `bgagent configure` region or `AWS_REGION`) |
| `--stack-name <name>` | CloudFormation stack name (default: the stack the CLI is configured for, else `backgroundagent-dev`) |

The configured stack is the one `bgagent setup` or `bgagent configure --stack-name` last wrote to `~/.bgagent/config.json`. Releases before #1085 always defaulted to `backgroundagent-dev`. When the configured stack has another name and `--stack-name` is absent, the command prints a note on stderr naming the stack it acts on. A script that must act on `backgroundagent-dev` whatever the configuration should pass `--stack-name backgroundagent-dev`.

### `bgagent setup`

Choose optional features, validate them against the target Region, and deploy from your ABCA checkout ([deployment profiles](../docs/guides/DEPLOYMENT_GUIDE.md#deployment-profiles)):

```
bgagent setup [--region <region>] [--stack-name <name>] [--repo-root <dir>]
bgagent setup --features slack,jira --yes          # non-interactive
bgagent setup --compute agentcore,ecs --features none --yes   # new install on both backends
bgagent setup --features none --no-deploy          # write abca.deployment.json only
bgagent setup -c networkTopology=split             # extra CDK context for diff and deploy (repeatable)
```

It first confirms the AWS account your credentials resolve to and lets you update an existing deployment or create a new one (named by you). For a new installation it then asks where agents run (AgentCore, ECS, or both), and prepares the account (CDK bootstrap) if needed. It then asks y/n per feature, shows a review screen, summarizes the changes, asks to deploy, and then shows live per-component progress and the result (complete, or the failed component and its cause). Raw CDK output is written to `~/.bgagent/logs/<stack>/setup-changes.log` and `setup-deploy.log`. New stacks default to the governed minimal profile. Existing stacks preselect their deployed features. Before writing `abca.deployment.json`, the wizard shows `cdk diff` and asks for confirmation. Deleting, replacing or orphaning state-bearing resources needs the stack name typed back, or `--yes --accept-data-loss` when non-interactive. The same applies when `--no-deploy` removes a stateful feature. Cancelling exits with code 130 and leaves the repository unchanged. After deploying, it configures the CLI from the stack outputs. Features: `slack`, `linear`, `jira`, `deployPreviewScreenshots`, `agentRegistry`, `toolGateway`. A feature or compute backend the Region does not support fails with the supported Regions, before the diff.

Commands for a feature the stack omits (for example `bgagent slack setup`) fail and point back to `bgagent setup`.

### `bgagent budget status|set`

Inspect or configure recurring monthly user/team USD limits with operator AWS credentials:

```
bgagent budget status [--user <email-or-id> | --team <cognito-group>] [--output text|json]
bgagent budget set (--user <email-or-id> | --team <cognito-group>) \
  --monthly-usd <amount> [--hard-stop]
```

`set` replaces the scope's recurring limit. Omitting `--hard-stop` keeps admission open after 100% while retaining 80%/100% alerts. Team scopes are existing Cognito groups; the command does not create groups or manage membership.

### `bgagent platform outputs`

Print CloudFormation stack outputs (`ApiUrl`, `UserPoolId`, `AppClientId`, `GitHubTokenSecretArn`, etc.).

```
bgagent platform outputs \
  --output <text|json>         Output format (default: text)
```

### `bgagent platform list`

List the ABCA deployments in a Region, so you can see what `--stack-name` can name. It is read-only: it calls CloudFormation `ListStacks` only and writes nothing.

```
bgagent platform list \
  --region <region>            AWS region (defaults to configured region or AWS_REGION)
  --output <text|json>         Output format (default: text)
```

A stack is a deployment when it is live (not deleted), is not a nested stack, and its template description is the one `AgentStack` is deployed with. The `-network` and `-console` stacks of a split topology are not listed. Per deployment the command shows the stack name, its status, the time of its last update (its creation time if it was never updated), and marks the one the CLI is configured for in that Region (`~/.bgagent/config.json`). Text output:

```
ABCA deployments in us-east-1:

  STACK                STATUS           LAST UPDATED
  backgroundagent-dev  UPDATE_COMPLETE  2026-02-03T04:05:06.000Z  (configured)
  abca-staging         CREATE_COMPLETE  2026-01-20T10:00:00.000Z
```

JSON output (`configured` is `false` for every entry when the CLI is not configured for a stack in that Region):

```json
{
  "region": "us-east-1",
  "deployments": [
    { "stack_name": "backgroundagent-dev", "status": "UPDATE_COMPLETE", "last_updated": "2026-02-03T04:05:06.000Z", "configured": true }
  ]
}
```

Exit codes: `0` when the listing succeeds, including when no deployment is found (text prints `No ABCA deployments found in <region>.`, JSON prints an empty `deployments` array). `1` when AWS rejects the call (for example missing `cloudformation:ListStacks` permission) or no Region can be resolved.

### `bgagent platform doctor`

Smoke-check deployed platform readiness: Task API reachable, Cognito pool/client valid, platform GitHub token populated, at least one active onboarded repo, Bedrock model visible.

```
bgagent platform doctor \
  --output <text|json>         Output format (default: text)
```

Exits with code 1 when any check fails (warnings are acceptable). It also warns when an integration credential under an account-wide name is readable by two or more deployments of the Region, or by none (that connection no longer works). That check reads secret names and stack outputs only.

### `bgagent platform integrations`

Show which deployment owns each Slack workspace, Jira site and Linear workspace of the Region, hand one over, and move connections made before the ownership rule to the secret name of their deployment. See [Integration ownership](../docs/guides/DEPLOYMENT_GUIDE.md#integration-ownership).

```
bgagent platform integrations list [--region <region>] [--output <text|json>]
bgagent platform integrations handoff <slack|jira|linear> <id> --to <deployment> [--from <owner>] [--slug <slug>]
bgagent platform integrations release <slack|jira|linear> <id> [--owner <deployment>] [--slug <slug>]
bgagent platform integrations migrate <slack|jira|linear> <id> [--stack-name <owner>]
```

`list` reads the ownership claims (`bgagent-claims/*`), which hold no credential. `handoff` changes the claim only while `--from` (default: the configured stack) still owns it, and `--to` must be a live deployment; it reports whether the claim moved, was not owned by `--from`, did not exist, or changed while it was handed over. `release` deletes the claim of an installation so that any deployment can connect it; it refuses a claim another deployment holds, and `--owner` names a retired stack. For a Linear workspace on the identity vault, `--slug` also hands over or releases its `slug=<slug>` claim. `migrate` first checks that the connection belongs to the deployment (an active installation or registry row and an existing credential), then claims the installation, copies its credential to `bgagent/<deployment>/<provider>/<id>` and points the Jira or Linear registry row at the copy. It leaves the legacy secret in place and is safe to repeat. The `<id>` is the Slack team id or the Jira cloud id. For Linear, `handoff` and `release` take the Linear workspace id that the claim is keyed by (`list` shows it), and `migrate` takes the workspace slug.

### `bgagent repo list`

List repositories onboarded via Blueprint constructs (reads `RepoTable`).

```
bgagent repo list \
  --status <active|removed>    Filter by status
  --output <text|json>        Output format (default: text)
```

### `bgagent repo show <owner/repo>`

Show full `RepoConfig` for a repository. Secret ARNs are redacted. When no per-blueprint token is configured, the output shows that the repo uses the **platform default** GitHub PAT (`GitHubTokenSecretArn`), not an empty/missing token. When no per-blueprint model is configured, the **platform default** model is shown as this deployment invokes it: with the geography of the stack's `BedrockGeoRegion` output (`us.anthropic.…` on a stack deployed with `-c bedrockGeoRegion=us`). A stack that predates that output shows the shipped `global.` profile.

```
bgagent repo show owner/repo \
  --output <text|json>        Output format (default: text)
```

### `bgagent repo onboard <owner/repo>`

Register or re-activate a repository in `RepoTable` without a CDK redeploy. With no overrides, tasks use the platform `RuntimeArn` and `GitHubTokenSecretArn` (IAM already granted at deploy). Custom `--runtime-arn` / `--token-secret-arn` values require matching `TaskOrchestrator` IAM via CDK — the command prints notes explaining this. Prefer CDK `Blueprint` constructs for durable lifecycle, Cedar policies, and egress validation.

```
bgagent repo onboard owner/repo \
  --compute-type <agentcore|ecs> \
  --runtime-arn <arn>         AgentCore runtime override (agentcore only) \
  --model <model-id> \
  --token-secret-arn <arn> \
  --max-turns <n> \
  --poll-interval <ms>        Default agent poll interval in milliseconds \
  --output <text|json>
```

### `bgagent repo offboard <owner/repo>`

Soft-delete a repository (`status=removed` + TTL), matching Blueprint delete semantics. An existing Blueprint will re-activate the repo on the next CDK deploy.

```
bgagent repo offboard owner/repo \
  --output <text|json>
```

### `bgagent runtime status`

Show **per-blueprint** effective compute substrate and runtime ARN (merged with platform `RuntimeArn`), then probe unique AgentCore runtimes via the control-plane API. ECS blueprints are listed separately — they use the platform ECS cluster/task definition, not per-repo `runtime_arn`.

```
bgagent runtime status \
  --repo <owner/repo>         Limit to one repository \
  --output <text|json>
```

### `bgagent ops stuck-tasks`

List tasks that have been in `SUBMITTED`, `HYDRATING`, or `AWAITING_APPROVAL` longer than the stranded-task reconciler thresholds (defaults: 1200s / 7200s). Text output includes Cognito email plus username UUID. `AGE(s)` / `age_seconds` is the time in the current status; rows are listed oldest-created first.

```
bgagent ops stuck-tasks \
  --stranded-timeout <seconds> \
  --approval-timeout <seconds> \
  --output <text|json>
```

### `bgagent ops concurrency`

Compare `UserConcurrencyTable` counters with live active task counts per user. Resolves Cognito usernames to email (same as `bgagent admin list-users`).

```
bgagent ops concurrency \
  --limit <n>                 Per-user limit (default: 10) \
  --output <text|json>
```

### `bgagent webhook test <webhook-id>`

Send a signed sample payload to `POST /v1/webhooks/tasks` (creates a real task — cancel afterward if this was only a connectivity check).

```
bgagent webhook test <webhook-id> \
  --secret <secret>           From `webhook create` output \
  --fetch-secret              Read secret from Secrets Manager (operator IAM) \
  --repo <owner/repo>         Target repo (defaults to first active repo) \
  --api-url <url>             Defaults to configure api_url or stack ApiUrl \
  --output <text|json>
```

### `bgagent github set-token`

Store a GitHub personal access token in Secrets Manager (interactive masked prompt).

```
bgagent github set-token \
  --repo <owner/repo>         Target a blueprint's per-repo token secret (when configured)
  --secret-arn <arn>          Write to an explicit Secrets Manager ARN
  --region <region>           AWS region (defaults to configured region)
  --stack-name <name>         CloudFormation stack name (default: the stack the CLI is configured for, else backgroundagent-dev)
```

With no flags, writes to the platform default `GitHubTokenSecretArn` stack output. When `--repo` is used, the CLI reads `github_token_secret_arn` from `RepoTable` if the Blueprint configured `credentials.githubTokenSecretArn`; otherwise it falls back to the platform default with a notice.

### `bgagent github webhook-info` / `set-webhook-secret`

Configure the preview-deploy screenshot pipeline webhook. See [Deploy preview screenshots guide](../docs/guides/DEPLOY_PREVIEW_SCREENSHOTS_GUIDE.md).

### `bgagent jira app-template` / `setup` / `update-webhook-secret` / `app-setup` / `map` / `invite-user` / `link`

Manage the Jira Cloud integration. `setup` authorizes a tenant via OAuth (3LO) for inbound reads and human lookup. `update-webhook-secret` rotates the admin-console webhook secret in both required Secrets Manager locations without repeating OAuth. `app-setup` verifies and stores the signed Forge proxy used for outbound comments and transitions as the dedicated `bgagent` app actor. `map` routes a Jira project to a GitHub repo; the two-step `invite-user` → `link` handshake links a teammate's Jira identity to their platform user. See the [Jira setup guide](../docs/guides/JIRA_SETUP_GUIDE.md) for Forge deployment, secret handling, permissions, and the full walkthrough.

```
bgagent jira app-template

bgagent jira setup \
  --region <region> \
  --stack-name <stack-name>

bgagent jira update-webhook-secret <cloud-id> \
  --region <region> \
  --stack-name <stack-name>

bgagent jira app-setup <cloud-id> \
  --proxy-url https://<installation>.webtrigger.atlassian.app/public/<id> \
  --region <region> \
  --stack-name <stack-name>

bgagent jira map <cloud-id> <PROJECT-KEY> \
  --repo owner/repo \
  --region <region> \
  --stack-name <stack-name>

bgagent jira invite-user <cloud-id> <account-id-or-email> \
  --region <region>            AWS region (defaults to configured region) \
  --stack-name <name>          CloudFormation stack name (default: the stack the CLI is configured for, else backgroundagent-dev)

bgagent jira link <code>
```

Without `--stack-name`, Jira admin commands act on the stack the CLI is configured for (`bgagent setup` or `bgagent configure --stack-name`), else `backgroundagent-dev`. `app-setup` prompts for `BGAGENT_PROXY_SECRET` so the value stays out of shell history and refuses to save unless the Forge identity probe returns `accountType=app` from the expected Jira site.

`invite-user` resolves the teammate's Jira identity through the tenant OAuth token, then writes a `pending#<code>` row (24h TTL) and prints the `bgagent jira link <code>` the teammate runs from their own machine. The teammate previews the Jira identity before confirming, so a wrong pick can be aborted rather than misattributed. If the identity is already linked, the command warns but still issues the code.

### `bgagent admin invite-user` / `list-users` / `delete-user` / `reset-password`

Manage Cognito users with operator AWS credentials (`cognito-idp:Admin*` on the deployment user pool). Works **before** `bgagent configure` when `--stack-name` is passed (reads `UserPoolId` from CloudFormation).

```
bgagent admin invite-user <email> \
  --stack-name backgroundagent-dev \
  --password <pwd>              # optional temporary password; auto-generated if omitted

bgagent admin list-users \
  --output <text|json>

bgagent admin delete-user <email>

bgagent admin reset-password <email> \
  --password <pwd>              # optional; auto-generated if omitted
```

`invite-user` creates the user with a *temporary* password (rotated on the teammate's first login via `bgagent login`) and writes credentials plus an optional configure bundle to `~/.bgagent/invites/<email>.txt` (mode 0600). The temp password stops being valid once they set their own, so the admin-shared string never becomes a standing credential. `reset-password` instead sets a *permanent* password for an existing user (no first-login rotation). Replaces Quick Start Step 5 raw `aws cognito-idp` commands.

## Output formats

**Text mode** (default) prints human-readable output:
- `status` and `submit` show a key-value detail view
- `list` shows an aligned table (TASK ID, STATUS, REPO, CREATED, HEARTBEAT, DESCRIPTION)
- `events` shows a timeline (TIMESTAMP, EVENT TYPE, METADATA)
- `webhook create` shows webhook details, the URL to post tasks to, and the one-time HMAC secret
- `webhook list` shows an aligned table (WEBHOOK ID, NAME, STATUS, CREATED)
- `webhook revoke` shows the revoked webhook details

For failed tasks, the error display is structured when a classification is available:

```
Error:       [AUTH] Repository not found or inaccessible
             The GitHub token cannot access the target repository. It may not exist or the token lacks visibility.
  Remedy:    Check that the repository name is correct and the configured PAT has access to it.
  Retryable: no
  Detail:    Pre-flight check failed: REPO_NOT_FOUND_OR_NO_ACCESS — GitHub API returned HTTP 404 for acme/widgets
```

The classifier covers 10 error categories: `auth`, `network`, `concurrency`, `compute`, `agent`, `guardrail`, `config`, `timeout`, `blocked`, and `unknown`. When no classification is available, the raw error message is shown.

**JSON mode** (`--output json`) prints the raw API response as pretty-printed JSON, suitable for piping to `jq` or other tools.

## Configuration

Configuration is stored in `~/.bgagent/`:

| File | Contents | Permissions |
|------|----------|-------------|
| `config.json` | `api_url`, `region`, `user_pool_id`, `client_id` | 0644 |
| `credentials.json` | `id_token`, `refresh_token`, `token_expiry` | 0600 |

Override the config directory by setting the `BGAGENT_CONFIG_DIR` environment variable.

## Authentication

The CLI uses Cognito `USER_PASSWORD_AUTH` for initial login and `REFRESH_TOKEN_AUTH` for automatic token refresh. Tokens are refreshed automatically when they are within 5 minutes of expiry. If the refresh token itself has expired, the CLI will prompt you to run `bgagent login` again.

## License

Apache-2.0
