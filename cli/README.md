# bgagent CLI

Command-line interface for the ABCA platform. Submit coding tasks, monitor their status, and manage results — all through the deployed REST API with Cognito authentication.

## Installation

The CLI is not published to npm: its package (`@abca/cli`) is private, and it belongs to the checkout you deploy the stack from (it checks the bootstrap version, reads the stack's `DeploymentFeatures` output, and shares API shapes with the handlers). From the repository root:

```bash
mise run install       # dependencies; also writes the bgagent command when there is none
mise run bgagent:install   # compiles the CLI and writes the bgagent command
```

`mise run bgagent:install`, run from the repository root, compiles the CLI and writes `~/.local/bin/bgagent` (`BGAGENT_BIN_DIR` sets another directory). It prints the line to add to your shell profile when that directory is not on your `PATH`, and warns when another `bgagent` comes first on it; remove any `alias bgagent=…` an older guide had you add. `mise run install` writes the command too, but only from a main checkout (a submodule or a `--separate-git-dir` clone counts as one), never a linked worktree (a throwaway issue worktree or a fork's pull request under review must not become what `bgagent` runs), only when there is none or to update this checkout's own, and never in CI. It does not compile: run `mise run build` or `mise //cli:compile` before the first `bgagent`.

**Which checkout runs.** `bgagent` always runs the CLI of the checkout that installed it, from whatever directory you run it in, and keeps that directory, so relative paths such as `--attachment` resolve where you typed them. It never runs CLI code from the directory you are in: typing `bgagent` inside a fork's pull request checked out for review in another directory does not run that fork's CLI with your credentials. It pins a directory, not a commit: check a fork's branch out in the pinned checkout and compile it, and `bgagent` runs that code. To use another checkout or worktree, run `mise run bgagent:install --force` from its repository root; without `--force` the task never replaces a `bgagent` it did not write or one that another checkout installed, even when that checkout has since been deleted (`bgagent` then says so).

**`bgagent setup` is the exception: it deploys the checkout you run it in.** Setup finds the repository from the working directory (or `--repo-root`) and runs that checkout's `mise //cdk:*` tasks there, so in a second checkout the CLI of the installing checkout deploys the second checkout's CDK app, with your AWS credentials. Run `bgagent setup` only from a checkout you mean to deploy, never from one under review.

**What the installer does not guard against.**

- `mise run install` itself runs the checkout's code (its `mise.toml`, yarn lifecycle scripts and this installer): only run it in a checkout you trust. The linked-worktree rule keeps an honest throwaway worktree from becoming what `bgagent` runs; it is no defence against a hostile checkout.
- A full clone (not a linked worktree) of a fork, or of any other repository with this layout, becomes what `bgagent` runs when `mise run install` runs in it and no `bgagent` exists yet. Check `head -3 ~/.local/bin/bgagent` (the `INSTALLED=` line) after a first install.
- A `bgagent` pinned to a checkout that was deleted runs what is later created at that path, as long as you own it. When you owned the checkout at install time, `bgagent` refuses (exit 126) a checkout or CLI entry point that is not yours, so another user who creates the path under a shared directory such as `/tmp` gets nothing run. When you did not own it (a root container on a bind mount, say), there is no such check. Either way, install from a checkout under your home directory, and after deleting a checkout run `mise run bgagent:install --force` from the one you keep.

**Configuration is per user, not per checkout.** `~/.bgagent/` (stack, API URL, tokens) is shared by every checkout. Use `bgagent configure --stack-name …` to switch stacks (operator commands also take `--stack-name`), or set `BGAGENT_CONFIG_DIR` per worktree.

Without the command, run the entrypoint from the repository root once it is compiled:

```bash
node cli/lib/bin/bgagent.js <command>
```

The examples below write `bgagent` for that command. `bgagent --version` prints the package version and the commit the CLI was compiled from (`-dirty` when `cli/src`, `cli/package.json` or `cli/tsconfig.json` had uncommitted changes or new files). A CLI that is not the `cli/` of a git checkout prints the version alone.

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

The repository must be onboarded to the platform, with `bgagent repo onboard` or a `Blueprint` CDK construct. If the repo is not onboarded, the API returns a `REPO_NOT_ONBOARDED` error.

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

### `bgagent replay <task-id>`

Fetch the replay bundle of a task you own: its events, the build and lint verdicts, the trace URI, the cost and the correlation ids in one answer ([Get replay bundle](../docs/design/API_CONTRACT.md#get-replay-bundle)).

```
bgagent replay <task-id> \
  --json                       Print the bundle as JSON instead of a summary
  --output <file>              Write the bundle as JSON to a file instead of stdout
  --force                      Overwrite the output file if it exists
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

### `bgagent api-key create` / `list` / `revoke`

Manage platform API keys for headless and CI use. A key cannot manage keys: these three commands need a `bgagent login` session. The key is displayed once, at creation time: store it securely. `bgagent webhook create`, `list` and `revoke` take a key with the `webhooks:manage` scope in place of a login: pass `--api-key <key>` or set `BGAGENT_API_KEY`. While the variable is set, every command that would send the login token sends the key instead, and only those three webhook commands accept a key: unset it before any other command that needs a login, the `api-key` commands included.

```
bgagent api-key create \
  --name <name>                Key name (required)
  --scopes <list>              Comma-separated scopes (default: webhooks:manage)
  --expires-at <iso>           ISO-8601 expiry timestamp (default: never)
  --output <text|json>         Output format (default: text)

bgagent api-key list \
  --include-revoked            Include revoked keys
  --limit <n>                  Maximum results to return
  --output <text|json>         Output format (default: text)

bgagent api-key revoke <key-id> \
  --output <text|json>         Output format (default: text)
```

### `bgagent registry publish` / `resolve` / `list` / `show`

Publish and look up the versioned assets of the [agent asset registry](../docs/design/REGISTRY.md): MCP servers, Cedar policy modules and skills. The commands need a stack that deploys the Agent Registry (the `agentRegistry` feature) and a CLI configured with the registry's API URL: `bgagent configure --stack-name <name>` reads it from the stack, and `bgagent configure --registry-api-url <url>` sets it by hand. `publish` requires the `RegistryPublisher` Cognito group, and `--auto-approve` the `RegistryApprover` group as well; `resolve`, `list` and `show` are open to every logged-in user.

```
bgagent registry publish \
  --kind <kind>                mcp_server, cedar_policy_module or skill (required)
  --namespace <namespace>      Owner namespace (required)
  --name <name>                Asset name (required)
  --asset-version <semver>     Exact version, for example 1.4.1 (required)
  --discovery <file>           JSON file with the discovery descriptor (required)
  --runtime <file>             JSON file with the runtime payload (required)
  --custom                     Store the record verbatim instead of as a native descriptor
  --auto-approve               Drive the record to APPROVED
  --output <text|json>         Output format (default: text)

bgagent registry resolve <ref> \
  --output <text|json>         Output format (default: text)

bgagent registry list \
  --kind <kind>                Filter by kind
  --namespace <namespace>      Filter by namespace
  --output <text|json>         Output format (default: text)

bgagent registry show <kind> <namespace> <name> \
  --output <text|json>         Output format (default: text)
```

`<ref>` is `registry://<kind>/<namespace>/<name>@<constraint>`. The constraint is required: an exact version (`1.4.1`), or a caret or tilde range (`^1.4.1`, `~1.4.1`).

## Operator commands

These commands support day-2 operations using **operator AWS credentials** (IAM profile or environment). They read CloudFormation outputs, DynamoDB, and Secrets Manager directly — no Cognito login required. The read-only and introspection commands (`platform`, `repo`, `runtime`, `ops`, `webhook test`, `admin list-users`) support `--output json` for scripting; the credential-writing commands (`github set-token`/`set-webhook-secret`, `admin invite-user`/`delete-user`/`reset-password`) do not.

Shared flags:

| Flag | Description |
|------|-------------|
| `--region <region>` | AWS region (defaults to `bgagent configure` region or `AWS_REGION`) |
| `--stack-name <name>` | CloudFormation stack name (default: `backgroundagent-dev`) |

### `bgagent setup`

Choose optional features, validate them against the target Region, and deploy from your ABCA checkout ([deployment profiles](../docs/guides/DEPLOYMENT_GUIDE.md#deployment-profiles)):

```
bgagent setup [--region <region>] [--stack-name <name>] [--repo-root <dir>]
bgagent setup --features slack,jira --yes          # non-interactive
bgagent setup --compute agentcore,ecs --features none --yes   # new install on both backends
bgagent setup --features none --no-deploy          # write abca.deployment.json only
bgagent setup -c networkTopology=split             # extra CDK context for diff and deploy (repeatable)
```

It first confirms the AWS account your credentials resolve to and lets you update an existing deployment or create a new one (named by you). For a new installation it then asks where agents run (AgentCore, ECS, or both), and prepares the account (CDK bootstrap) if needed. It then asks y/n per feature, shows a review screen, summarizes the changes, asks to deploy, and then shows live per-component progress and the result (complete, or the failed component and its cause). Raw CDK output is written to `~/.bgagent/logs/<stack>/setup-changes.log` and `setup-deploy.log`. New stacks default to the governed minimal profile. Existing stacks preselect their deployed features. Before writing `abca.deployment.json`, the wizard shows `cdk diff` and asks for confirmation. Deleting, replacing or orphaning state-bearing resources needs the stack name typed back, or `--yes --accept-data-loss` when non-interactive. The same applies when `--no-deploy` removes a stateful feature. Cancelling exits with code 130 and leaves the repository unchanged. After deploying, it configures the CLI from the stack outputs. After an update it then runs the checks of `bgagent platform doctor` and lists the ones that fail, without changing the exit status; a new installation gets that command as the last of its next steps. Features: `slack`, `linear`, `jira`, `deployPreviewScreenshots`, `agentRegistry`, `toolGateway`. A feature or compute backend the Region does not support fails with the supported Regions, before the diff.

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

### `bgagent platform doctor`

Smoke-check deployed platform readiness: Task API reachable, Cognito pool/client valid, platform GitHub token populated, at least one active onboarded repo, Bedrock model visible.

```
bgagent platform doctor \
  --output <text|json>         Output format (default: text)
```

Exits with code 1 when any check fails (warnings are acceptable). A repository record whose `status` the CLI cannot read is a warning: one check with the id `repo_record_readable` for each such record.

### `bgagent repo list`

List onboarded repositories (reads `RepoTable`).

```
bgagent repo list \
  --status <active|removed>    Filter by status
  --output <text|json>        Output format (default: text)
```

A record whose `status` is neither `active` nor `removed` is left out: the command lists the others and names the record on stderr, with `bgagent repo offboard <owner/repo>` as the command that marks it removed and removes its per-repo settings; for a key that is not of the form `owner/repo`, which no command takes, the line says to delete the item from the table. `bgagent runtime status` and `bgagent webhook test` without `--repo` read the records the same way. `bgagent platform doctor` leaves such a record out as well and reports it in its own output, not on stderr: one `warn` check per record (`repo_record_readable`) with the same text, right after the repository check, in the text and in the JSON output. A warning does not change the exit status.

### `bgagent repo show <owner/repo>`

Show full `RepoConfig` for a repository. Secret ARNs are redacted. When no per-blueprint token is configured, the output shows that the repo uses the **platform default** GitHub PAT (`GitHubTokenSecretArn`), not an empty/missing token. When no per-blueprint model is configured, the **platform default** model is shown as this deployment invokes it: with the geography of the stack's `BedrockGeoRegion` output (`us.anthropic.…` on a stack deployed with `-c bedrockGeoRegion=us`). A stack that predates that output shows the shipped `global.` profile.

```
bgagent repo show owner/repo \
  --output <text|json>        Output format (default: text)
```

`last_cli_change`, the line after `updated_at`, is the last change that `repo onboard` or `repo offboard` made to the record: `<time> by <arn> (repo onboard: set max_turns; unset model_id)`, or `(repo offboard)`. `<arn>` is the IAM ARN that the caller's credentials resolve to: both commands ask STS (`GetCallerIdentity`) before they write. The JSON output carries the map as stored: `by`, `at`, `set`, `unset`, and `offboard: true` after an offboard. An offboard removes every setting and lists none: its `set` and `unset` are empty. A Blueprint's deploy records nothing there and leaves the map as it is; a record that neither command has written has no such line.

### `bgagent repo onboard <owner/repo>`

Register a repository in `RepoTable`, or change its per-repo settings, without a CDK redeploy. The command writes the settings it names and leaves the other stored settings as they are. It always activates the repository, and says what it did: `onboarded`, `updated` or `re-activated` (`change` in the JSON output). With no overrides, tasks use the platform `RuntimeArn` and `GitHubTokenSecretArn` (IAM already granted at deploy). Custom `--runtime-arn` / `--token-secret-arn` values require matching `TaskOrchestrator` IAM via CDK — the command prints notes explaining this. Extra egress domains need a CDK `Blueprint` and a deploy.

```
bgagent repo onboard owner/repo \
  --compute-type <agentcore|ecs|lambda-microvm> \
  --runtime-arn <arn>              AgentCore runtime override (agentcore only) \
  --model <model-id> \
  --token-secret-arn <arn>         Secret of the GitHub token for the platform's own reads and checks \
  --max-turns <n>                  Default turn limit for tasks (1-500) \
  --poll-interval <ms>             Default agent poll interval in milliseconds \
  --max-budget <usd>               Default cost budget for tasks (0.01-100) \
  --memory-token-budget <tokens>   Token budget for the memory context of tasks \
  --approval-gate-cap <n>          Cap on the approval gates of a task (1-500) \
  --build-command <command>        Command the agent runs to build and verify the repository \
  --lint-command <command>         Command the agent runs to lint the repository \
  --system-prompt-file <path>      File with additional system prompt instructions \
  --cedar-policy-file <path>       File with Cedar rules, one tier per file (repeatable) \
  --mcp-server <ref>               registry://mcp_server/namespace/name@constraint (repeatable) \
  --cedar-policy-module <ref>      registry://cedar_policy_module/namespace/name@constraint (repeatable) \
  --skill <ref>                    registry://skill/namespace/name@constraint (repeatable) \
  --unset <column>                 Remove a setting, so that the platform default applies again (repeatable; stored cedar_policies or cedar_policy_modules need --allow-drop) \
  --allow-drop                     Let --cedar-policy-file, --cedar-policy-module and --unset drop stored rules and modules \
  --output <text|json>
```

- **Values.** Every setting flag refuses an empty value, and a number is written in digits only (the budget may have a decimal part).
- **Files.** `--system-prompt-file` and `--cedar-policy-file` read UTF-8 text and store it without surrounding whitespace. A file that is not UTF-8 or holds a NUL character is refused, and so is more than 64 KB of text (for the rule files, together). Keep these files in version control: the repository's row is the only other copy.
- **Lists replace.** `--cedar-policy-file`, `--mcp-server`, `--cedar-policy-module` and `--skill` take one entry per flag, and the entries given replace the stored list: pass every entry that should remain. When the stored list held entries, the command notes `<column>: stored entries replaced (<n> before, <m> now).` A list flag that is not given leaves its list alone.
- **Replacing rules or policy modules.** When `--cedar-policy-file` or `--cedar-policy-module` is given and a stored entry of that list is not among the entries given, the command writes nothing: it lists each such entry (a rule by its first line and its rule ids, a policy module by its ref) and names `--allow-drop`. With that flag it writes. A rule counts as given when a file holds the same text, surrounding whitespace and line endings aside; a policy module when a ref is the same up to its version constraint. `--unset cedar_policies` and `--unset cedar_policy_modules` stop the same way when the record stores entries of that list, and list every one of them.
- **A record that changes while the command runs.** The command reads the record with a consistent read, and writes on the condition that the record's `status` and `updated_at` are still those it read, or that there is still no record. When the condition fails, it writes nothing and ends with the error `The record of '<owner/repo>' changed while this command ran, so the write was refused. Check it with 'bgagent repo show <owner/repo>', then run the command again.` (exit code 1, nothing on stdout).
- **MCP servers and skills.** `--mcp-server` and `--skill` replace the stored list without that check. A deploy of a Blueprint that declares the repository replaces the list with the Blueprint's, or removes it when the Blueprint declares none; the command notes this.
- **Refs and rule text.** The command checks a registry ref for its `registry://<kind>/` prefix, and refuses one on a stack deployed without the Agent Registry. It refuses a rule file that holds no `permit` or `forbid` statement. It does not parse the rest of the ref or the Cedar text: a ref is resolved and rules are parsed when a task of the repository starts, so a wrong one fails the repository's tasks at start (the command notes this when rule files or policy modules are given). Check a ref with `bgagent registry resolve <ref>` first, and test rule files as the [Cedar policy guide](../docs/guides/CEDAR_POLICY_GUIDE.md#testing-policies-before-shipping) describes.
- **`--token-secret-arn <arn>`** names the Secrets Manager secret that holds the GitHub token of the platform's own reads, checks and status comments for the repository. The agent clones and pushes with the platform's token, the one in the secret of the `GitHubTokenSecretArn` stack output: store that token in every case (`bgagent github set-token`).
- **`--unset <column>`** takes the name of a setting in `RepoTable`: `compute_type`, `runtime_arn`, `model_id`, `github_token_secret_arn`, `max_turns`, `poll_interval_ms`, `max_budget_usd`, `memory_token_budget`, `approval_gate_cap`, `build_command`, `lint_command`, `system_prompt_overrides`, `cedar_policies`, `mcp_servers`, `cedar_policy_modules` or `skills`. It is refused for a repository that has no row, and for a setting the same command sets. Over stored entries of `cedar_policies` or `cedar_policy_modules` it also needs `--allow-drop`.
- **Build.** Rebuild the CLI from the checkout that is deployed (`mise //cli:build`), and check that `bgagent` runs that checkout: it runs the one that installed it (see [Installation](#installation)), and `bgagent --version` prints the commit it was compiled from. A build from before `repo onboard` merged its write into the record (its `--help` lists no `--unset`) replaces the whole record with the settings that build knows, so the others are dropped: the build and lint commands and the registry pins among them. `bgagent repo show <owner/repo>` lists what a record holds.

### `bgagent repo offboard <owner/repo>`

Soft-delete a repository: the command sets the record's `status` to `removed` and a `ttl` 30 days ahead, after which DynamoDB deletes the record. It also removes the record's per-repo settings: the 16 that `repo onboard` writes, and `egress_allowlist`. The key, `status`, `ttl`, `updated_at`, `onboarded_at` and `last_cli_change` stay. A repository that is onboarded or declared again starts from the settings of that command or Blueprint. The command does not read the record first, so it also retires a record that `bgagent repo list` leaves out because it cannot read its `status`. A repository without a record is refused.

```
bgagent repo offboard owner/repo \
  --output <text|json>
```

If a Blueprint declares the repository, the next CDK deploy activates it again, and it then stays active. To stop it for good, remove its Blueprint. The command prints both sentences, after a first one that says the per-repo settings are removed. The JSON output carries the three in `notes`, beside the record in `repo`, which holds no setting.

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
  --stack-name <name>         CloudFormation stack name (default: backgroundagent-dev)
```

With no flags, writes to the platform default `GitHubTokenSecretArn` stack output. When `--repo` is used, the CLI reads `github_token_secret_arn` from `RepoTable` if the Blueprint configured `credentials.githubTokenSecretArn`; otherwise it falls back to the platform default with a notice.

Store the platform's token, the one written with no flags, in every case: the agent clones and pushes with it. `--repo` writes the secret that the repository's record names (`bgagent repo onboard --token-secret-arn`, or `credentials.githubTokenSecretArn` on a Blueprint), which holds the token of the platform's own reads, checks and status comments for that repository.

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
  --stack-name <name>          CloudFormation stack name (default: backgroundagent-dev)

bgagent jira link <code>
```

All Jira admin commands default to `backgroundagent-dev`; pass `--stack-name` for every custom stack. `app-setup` prompts for `BGAGENT_PROXY_SECRET` so the value stays out of shell history and refuses to save unless the Forge identity probe returns `accountType=app` from the expected Jira site.

`invite-user` resolves the teammate's Jira identity through the tenant OAuth token, then writes a `pending#<code>` row (24h TTL) and prints the `bgagent jira link <code>` the teammate runs from their own machine. The teammate previews the Jira identity before confirming, so a wrong pick can be aborted rather than misattributed. If the identity is already linked, the command warns but still issues the code.

### `bgagent admin invite-user` / `list-users` / `delete-user` / `revoke-links` / `reset-password`

Manage Cognito users with operator AWS credentials (`cognito-idp:Admin*` on the deployment user pool). Works **before** `bgagent configure` when `--stack-name` is passed (reads `UserPoolId` from CloudFormation).

```
bgagent admin invite-user <email> \
  --stack-name backgroundagent-dev \
  --password <pwd>              # optional temporary password; auto-generated if omitted

bgagent admin list-users \
  --output <text|json>

bgagent admin delete-user <email>

bgagent admin revoke-links <email-or-user-id>

bgagent admin reset-password <email> \
  --password <pwd>              # optional; auto-generated if omitted
```

`invite-user` creates the user with a *temporary* password (rotated on the teammate's first login via `bgagent login`) and writes credentials plus an optional configure bundle to `~/.bgagent/invites/<email>.txt` (mode 0600). The temp password stops being valid once they set their own, so the admin-shared string never becomes a standing credential. `reset-password` instead sets a *permanent* password for an existing user (no first-login rotation). Replaces Quick Start Step 5 raw `aws cognito-idp` commands.

`revoke-links` ends the Slack, Linear and Jira account links of a user: each of the user's rows in the user-mapping tables gets the status `revoked` and stays in the table, and a revoked row resolves no user on any of the three surfaces. The command prints the number of links it ended on each surface, `✓ Ended the account links of <user id>: Slack 1, Linear 2, Jira not deployed`: 0 where the user has no link, `not deployed` where the stack has no such integration. A link that was ended before is not counted again; a link made in the seconds before the command can be missed, and the command can be run again. The user id is the `sub` of the Cognito user: pass it in place of the e-mail address when the Cognito user is gone, because an e-mail address that the pool does not hold ends the command with `User <email> was not found in pool <pool>.` `delete-user` disables the Cognito user, ends the links the same way and prints the same line, then deletes the user; when the links cannot be ended, the user stays disabled and is not deleted, the error says so, and the command can be run again. To keep a user that such a run left disabled, enable it with `aws cognito-idp admin-enable-user`: the CLI has no command for it. Both commands refuse a stack whose `UserPoolId` output is not the user pool the CLI administers: with a configured CLI, pass `--stack-name` when the stack is not `backgroundagent-dev`. `revoked` ends a link and is no ban: linking the identity again writes the row anew. A user who is deleted and invited again gets a new user id: the links have to be made again.

`delete-user` and `revoke-links` also need `cloudformation:DescribeStacks` on the stack, `dynamodb:Query` on the `PlatformUserIndex` of the deployed user-mapping tables, `dynamodb:UpdateItem` on those tables and `cognito-idp:ListUsers` on the user pool, which is not an `Admin*` action and which `list-users` and `reset-password` need as well. `delete-user` calls `cognito-idp:AdminDisableUser` before `cognito-idp:AdminDeleteUser`; `cognito-idp:Admin*` covers both. `revoke-links` calls no `Admin*` action and needs `cognito-idp:ListUsers` only when it is given an e-mail address.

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
