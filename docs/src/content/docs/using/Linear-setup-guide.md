---
title: "Linear integration setup guide"
---

Set up the ABCA Linear integration so that applying a label to a Linear issue triggers an autonomous task. The agent posts progress comments back on the issue as it works, and opens a pull request.

## Prerequisites

- ABCA CDK stack deployed (see [Developer guide](/sample-autonomous-cloud-coding-agents/developer-guide/introduction)) with the `linear` feature enabled in its [deployment profile](/sample-autonomous-cloud-coding-agents/getting-started/deployment-guide#deployment-profiles)
- A Cognito user account configured (see [User guide](/sample-autonomous-cloud-coding-agents/using/overview))
- A Linear workspace where you have **admin** access — `actor=app` installs are workspace-wide and Linear requires an admin to approve them
- The `bgagent` CLI installed and logged in (`bgagent configure` + `bgagent login`)

## How it works

You create a Linear OAuth app and authorize it on your workspace. When someone adds the trigger label to an issue in a mapped project, Linear fires a webhook at ABCA; the receiver verifies the HMAC signature, looks up the workspace, resolves a Linear API token, and creates a task. The agent clones the repo, makes the change, opens a PR, and comments back on the issue.

The app is installed with `actor=app`, so everything ABCA writes is attributed to the app rather than to whoever clicked Authorize.

### Where the Linear credential lives

One of two places, chosen automatically at setup time:

| | When it's used | What's stored |
|---|---|---|
| **AgentCore Identity vault** | **Default** whenever the stack deploys AgentCore and not Lambda MicroVMs (the standard deployment). A deployment without AgentCore (for example `compute_types=ecs`), or with MicroVMs, can opt in with `--context enableLinearIdentityVault=true`, provided its region has AgentCore Identity | Nothing long-lived. AgentCore holds the refresh token and mints short-lived access tokens on demand. |
| **Secrets Manager** | Deployments without AgentCore, deployments with MicroVMs, or `--context enableLinearIdentityVault=false` | An OAuth token bundle in `bgagent-linear-oauth-<slug>`, refreshed and rotated by ABCA only when ABCA uses Linear. |

Prefer the vault. With Secrets Manager, a workspace that ABCA does not use for long enough can be left with an expired refresh token, and re-authorizing needs a browser that can reach the CLI's `localhost` callback. The vault's hosted consent page works from any machine.

Existing vault deployments keep their resources and logical IDs, so turning the default on changes nothing for them. A Secrets Manager workspace on a stack that now has the vault keeps working until you re-run `bgagent linear setup <slug>`, which moves it to the vault.

The vault can be configured with any selected backend. Lambda MicroVMs remains experimental; its image must include the current shared configuration contract.

`bgagent linear setup` picks whichever the deployment supports and tells you which one it used. There is no flag. If the vault isn't available it prints one line and continues on Secrets Manager:

```
AgentCore Identity not available in us-east-1 — using Secrets Manager.
```

A workspace that started on Secrets Manager and later moves to the vault **keeps** its Secrets Manager token as a fallback. A workspace onboarded straight onto the vault has no such token by design — it needs the vault to be reachable.

**Keep the vault on once a workspace was set up through it.** A deploy that resolves the vault to off (AgentCore or MicroVMs added to or removed from `compute_types`, `--context enableLinearIdentityVault=false`, a rollback to a version without the vault default) deletes the workload identity. A workspace onboarded straight onto the vault then has no token anywhere. ABCA raises no alert for it; each event logs `LINEAR_VAULT_OFF_FOR_VAULT_WORKSPACE` in the webhook processor's log, and `bgagent linear setup` refuses to move the workspace to Secrets Manager while its registry row exists. Redeploy with `--context enableLinearIdentityVault=true`, or delete the registry row and run setup again.

When a workspace's authorization dies, ABCA records it on the registry row and publishes to the `OperationalAlerts` topic. That topic has **no subscribers unless you deployed with `alertEmail`**, so set it if you want to hear about a dead workspace rather than discover it from `bgagent platform doctor`.

A vault call that fails is not such a death. When the vault answers with an error (a throttle, a missing permission, a deleted credential provider) rather than saying that a new consent is needed, ABCA records and announces nothing. That event uses the Secrets Manager token if the workspace has a usable one and is otherwise dropped, with `Vault token resolution failed` in the function's log. The next event asks the vault again.

#### Using the vault with Lambda MicroVMs

Use split networking when the full MicroVM-plus-vault configuration exceeds the 490-resource budget. `compute_types` can include MicroVM alongside AgentCore or ECS, or select MicroVM alone; an unchanged legacy `compute_type=lambda-microvm` keeps AgentCore. The guest execution role receives the mint grant, and the `/run` configuration carries `LINEAR_VAULT_ENABLED` and `LINEAR_WORKLOAD_IDENTITY_NAME`. Rebuild the MicroVM image from this checkout before enabling the vault: a guest image built before those two keys were in the contract rejects every run that carries them, and a deploy does not rebuild the image. That is why a stack with MicroVMs keeps the vault off unless `--context enableLinearIdentityVault=true` is given. Verify consent and token minting in a live rehearsal; synthesis alone does not qualify this experimental backend.

#### One workload identity per stack

The vault mints tokens under an AgentCore workload identity named after the stack (for example `abca_linear_oauth_AbcaAgentStack`), published as the `LinearVaultWorkloadName` output. These names are unique per account **and region**, so two vault-enabled stacks must not share one — the second to deploy would overwrite the first's consent-callback allowlist.

A grant is bound to that name, so **renaming it orphans every consent already given**. If you deployed the vault before this was stack-scoped, pin the old name instead of re-authorizing every workspace:

```bash
--context linearVaultWorkloadName=abca_linear_oauth
```

### Multi-workspace

One ABCA deployment can serve several Linear workspaces. Each gets its own registry row and its own `bgagent-linear-oauth-<slug>` secret, keyed by Linear's `organizationId`. Run setup once per workspace.

## Setup

### 1. Find the workspace slug

The slug is the URL key in `https://linear.app/<slug>/…`. Linear → Settings → Workspace → URL key, or read it off any URL while signed into the workspace.

### 2. Create the Linear OAuth app

```bash
bgagent linear app-template
```

This prints the exact field values to paste, with the URLs already resolved from your stack — you shouldn't need to look anything up. Open [Linear Settings → API → New application](https://linear.app/settings/api/applications/new), **signed into the workspace you're onboarding** (use Linear's sidebar switcher if needed), and fill in what it prints.

Two fields deserve attention:

- **Redirect URIs** — paste exactly what the template prints, one per line. Linear compares these as exact strings, and reports any mismatch as a cryptic `Invalid redirect_uri parameter for the application`. Don't retype them, don't add variants, and don't let a line wrap into two entries. On a stack with the Identity vault, a **first** run has nothing to paste yet: the URI Linear needs is the vault's callback, which `bgagent linear setup` creates, prints, and asks you to add before re-running. If setup instead falls back to Secrets Manager, it tells you to register the hosted consent page — the template lists that page separately for this reason.
- **Webhooks** — turn this ON and fill in the URL the template prints, with **Issues** and **Comments** both ticked under *Data change events*. Leave every **App events** checkbox off (see the warning below). Then copy the **Webhook signing secret** (`lin_wh_…`); setup asks for it.

Click **Create** and copy the **Client ID** and **Client Secret**.

> **Don't enable Linear's agent / app-notification events** unless you opted into [native agent sessions](#native-agent-sessions-opt-in). By default ABCA is a **comment-based** integration: it posts a maturing threaded reply and reacts 👀→✅ on ordinary comments. With agent-session events on, Linear renders an `@mention` of the app as its interactive agent-activity surface instead of a comment thread, which breaks the reply/reaction UX. A stack without the opt-in ignores agent-session events and logs a WARN naming the workspace. If comments start behaving "interactively", this toggle is why.

> **One webhook, not two.** The app's own webhook is all ABCA needs. A separate workspace webhook (Linear → Settings → API → Webhooks) works equally well as an *alternative* — but pointing both at ABCA delivers every event twice under two different signing secrets, and only one of them can verify. Pick one.

### 3. Authorize the app

```bash
bgagent linear setup <slug>
```

It prompts for the three values from step 2 — **Client ID**, **Client Secret**, and the **webhook signing secret** — then prints one URL to open and waits. Authorize in the browser, then paste back the value the page shows. One command, one consent — and because consent happens in a browser that never needs to reach your machine, this works from a cloud desktop, an SSH session, or a container.

**On the vault, the first run stops early.** The vault redirects Linear through a callback URL that AgentCore mints while registering your app, so it cannot exist before that first run. Setup prints it and stops:

```
  → Registering the Linear app with the Identity vault... ✓

  One more Redirect URI to add to the Linear app.
  Copy the whole line below — leading spaces make it invalid:

https://bedrock-agentcore.us-east-1.amazonaws.com/identities/oauth2/callback/<id>

  Then re-run:  bgagent linear setup <slug>
```

Add that URI to the app, re-run the same command, and it proceeds to consent. This happens once per workspace. (`bgagent linear app-template --slug <slug>` will include the URI once the provider exists, if you'd rather regenerate the whole template.)

The signing secret is **required** the first time a workspace is onboarded — there is nothing to fall back to, and a workspace without its own secret fails every signature check while looking perfectly installed. On later runs the prompt offers to keep the stored one, so re-running (say, to re-authorize after a revocation) doesn't send you back to the Linear app page.

All three values can also be passed as flags (`--client-id`, `--client-secret`, `--webhook-secret`) for non-interactive use; interactive is preferred so secrets stay out of shell history.

Finally it offers a picker so you can map your own Linear identity to your ABCA account — pick yourself. ([Why a picker is needed.](#why-the-two-step-handshake))

### 4. Create the trigger labels in Linear

ABCA matches labels **by name**, so you create them yourself: Linear → Settings → Labels, or inline on any issue.

| Label | Give it this description |
|---|---|
| `bgagent` | Hand this issue to ABCA — makes the change and opens a PR |
| `bgagent:help` | ABCA explains what its labels do |

Add the descriptions. Linear shows them on hover in the label picker, which is the only hint a first-time teammate gets. Grouping both under a shared label group keeps them together in the picker.

### 5. Map a Linear project to a GitHub repo

```bash
bgagent linear list-projects --slug <slug>          # find the project UUID
bgagent linear onboard-project <project-uuid> --repo owner/repo
```

Pass `--label <name>` to use a trigger label other than `bgagent`. Also available: `--team-id` (debug only), `--region`, `--stack-name`.

`onboard-project` asks Linear which workspace owns the project and records it on the mapping, so a later webhook naming that project can be checked against the workspace whose signature it arrived with. Narrow the search with `--slug <slug>` when you know the workspace. If the Linear API is unreachable, `--workspace-id <uuid>` records an owner without verifying it — a wrong value routes the project's tasks nowhere.

Mappings created before this was recorded have no owning workspace. `bgagent platform doctor` reports them. That is harmless while a stack has one workspace, since there is no other tenant a project could be steered at — but re-run `onboard-project` for each of them before onboarding a second workspace, with the same `--repo` and the same `--label`: the command rewrites the whole mapping, and without `--label` the trigger label goes back to `bgagent`.

### Signing secrets in a multi-workspace install

Every workspace must have its own webhook signing secret, read from its own Linear app. `setup` asks for it and refuses to continue without one, and records on the workspace's registry row that the secret is genuinely that workspace's.

A workspace onboarded by an older release may instead be holding a copy of the first workspace's secret. Two workspaces sharing one secret means either can produce a delivery the other's signature check accepts, so **on a stack with more than one active workspace those deliveries are rejected with a 401** until each workspace has its own. Fix it per workspace with `bgagent linear update-webhook-secret <slug>`, which also records that the secret is that workspace's own — pass `--stack-name` if you are not using the default.

On an existing multi-workspace stack, run `bgagent linear backfill-secret-provenance --dry-run` before deploying this change. It records ownership automatically for every workspace whose stored secret differs from the stack-wide value — which proves the secret was never copied from it, since copying is the only way a workspace ends up with someone else's — and names the ones that still need `update-webhook-secret`. `bgagent platform doctor` reports the same thing, and stays quiet on a single-workspace stack where a shared secret cannot reach another tenant.

For the same reason, the stack-wide back-compat secret is only accepted on a single-workspace stack. It cannot say which workspace sent a delivery, and with two or more tenants there is no safe way to guess, so a stack-wide-signed delivery is rejected instead. Single-workspace installs are unaffected: every check here compares against the number of active workspaces first, and with one tenant none of them changes behaviour.

### 6. Test

Apply the trigger label to an issue in that project. Within ~30 seconds the agent posts `🤖 Starting on this issue…`, then a PR link when it's done.

## Using it

- **Trigger a task** — apply the trigger label to an issue in a mapped project. The title and description become the task.
- **Iterate** — reply to ABCA's comment with `@bgagent <what you want>`. The trigger phrase is always `@bgagent`, whatever you named the app.
- **Check status** — the issue's progress comments, or `bgagent list` / `bgagent status <task-id>`.
- **Cancel** — `bgagent cancel <task-id>`. Removing the label does *not* cancel a running task.

### Approval gates

When a task on a Linear issue hits a [Cedar approval gate](/sample-autonomous-cloud-coding-agents/architecture/cedar-hitl-gates), ABCA posts an **approval notice** on the issue: what the agent wants to run, why it is gated, and its decision deadline. When the gate resolves (approved, denied, timed out, or stranded), it posts one **outcome** comment. Each request gets exactly one notice and one outcome, even if events are redelivered.

To decide from Linear, **reply to the notice comment** while signed in as the task owner:

- `approve` — approves this one action (the same as `bgagent approve <task-id> <request-id>` with the default `this_call` scope).
- `deny` or `deny <reason>` — denies it, and passes the reason to the agent. `deny: <reason>` and `deny - <reason>` also work.

Three kinds of request can be denied from Linear but approved only with `bgagent approve`, and their notice says so:

- A request with high severity (`force_push_main`, `write_env_files` and `write_credentials` among the built-in rules), as the [approval gates design](/sample-autonomous-cloud-coding-agents/architecture/cedar-hitl-gates#112-fan-out-plane-interaction--slack-button--cognito-mapping) has it for chat channels.
- A request whose saved arguments hold something that looks like a credential. The notice hides it, so it would ask you to approve what you can't read. `bgagent pending` shows the whole request.
- A shell command whose notice hides part of it, as described below.

A notice for a file change (`Write`, `Edit`) names the file but not the new content, since everyone who can open the issue can read the notice. `bgagent pending` shows the content. The same holds for a shell command: the notice replaces the body of a heredoc with `(input text not shown; run bgagent pending)`, and when the command names a `.env` file or a path with `credentials` in it, the notice shows only the program and that file.

ABCA acknowledges the decision in the same thread. Only the Linear user linked to the task's owner (through [inviting teammates](#inviting-teammates)) can decide. A reply from anyone else, or to a request that has already been decided or has expired, gets a short explanation in the thread and changes nothing. Replies from bots and apps, replies whose text no longer matches what Linear holds (for example, edited before ABCA read them), and any other comments in the thread are ignored. Broader scopes (`--scope`) are available only through the CLI and API.

### Trigger labels

| Label | What it does | Use it when |
|-------|--------------|-------------|
| `bgagent` | **Do it.** Reads the issue, makes the change, opens a PR. If the issue already has sub-issues, runs those in dependency order instead (see [orchestration](#parentsub-issue-orchestration)). | The issue is a single well-defined piece of work, or a parent whose sub-issues you've already written. |
| `bgagent:help` | **Explain the labels.** Posts a one-time comment describing each label, creates no task. Remove it afterward. | You want a reminder of the options. |

**You decide the breakdown.** ABCA runs the graph you declare — it does not split an issue for you. For multi-part work, create the sub-issues and their `Blocks` / `Blocked by` links yourself, then label the parent. A plain label on a multi-part issue runs it as ONE task.

### Parent/sub-issue orchestration

Apply the trigger label to a **parent issue that has sub-issues** and ABCA orchestrates the epic instead of creating one task:

1. **Discovery** — reads the sub-issues and their `blocked by` / `blocking` relations, builds a DAG, and rejects cycles with a terminal comment on the parent.
2. **Dependency-ordered execution** — root sub-issues start immediately; a blocked sub-issue waits until **all** its blockers reach terminal success (one that completes but fails its build does **not** release its dependents). Independent sub-issues run in parallel.
3. **Stacked PRs** — a sub-issue with one predecessor branches from that predecessor's branch; with several, it branches from the default branch and merges all predecessors in. Review the stack bottom-up.
4. **Rollup** — when every sub-issue is terminal, ABCA posts an aggregate comment on the parent (succeeded / failed / skipped, plus per-child status). Each sub-issue also gets its own final comment.
5. **Failure handling** — a failed or cancelled sub-issue causes its transitive dependents to be **skipped**; independent siblings still finish.

The parent issue itself spawns no task — a human-authored sub-issue graph is treated as consent to execute.

#### Adding a sub-issue to a running epic

The graph is read **at trigger time**, so a sub-issue created afterward isn't picked up automatically. Create it (with its `blocked by` edges), then **re-apply the trigger label to the parent**. ABCA diffs the current graph against what it has, adds only the new nodes, and releases any that are immediately runnable. Re-applying with no new sub-issues is safe: sub-issues that are running or have succeeded are left alone. It retries the ones that failed or were skipped, and it reads again the title and description of every sub-issue that is not running and has not succeeded, so a reworded sub-issue starts with its new text.

Re-applying the label is deliberately the explicit "execute this" signal — the same consent model as the initial trigger — so newly drafted sub-issues don't start the instant you create them.

Current limitations:

- **No "cancel the whole epic" command.** Cancelling one sub-issue's task stops it and skips its dependents, but there's no single command for an in-flight orchestration.
- A scheduled backstop (~10 min) recovers sub-issues whose terminal events were lost to a transient outage, so a stalled orchestration self-heals.
- Multi-predecessor ("diamond") sub-issues merge their predecessors' branches at start time; re-integrating a dependent after a predecessor is edited in review is a tracked follow-up.

### Attachments and documents

The platform pre-hydrates context and hands it to the agent at task-creation time. The agent has **no Linear tools** and fetches nothing at runtime — it works from that snapshot.

Gathered on **every** trigger path (labelled issue, orchestration, `@bgagent` comment): the issue title and description, recent human comments, the reporter's uploaded files (inline images and paperclip attachments), and any project wiki documents.

- Every attachment is screened through **Bedrock Guardrails** before entering the agent's context.
- **Supported**: images (PNG, JPEG) and text-family files (PDF, plain text, CSV, Markdown, JSON, log).
- **Rejected**: everything else (`.docx`, `.zip`, …). The reporter gets a comment asking them to remove or convert the file and re-trigger.

No extra setup — this is automatic once the workspace and project are onboarded.

## Native agent sessions (opt-in)

Linear's [Agents API](https://linear.app/developers/agents) gives an installed app a first-class agent UI: people **@-mention or delegate an issue** to it, follow up **inside the session**, and watch typed progress (thoughts, actions, a final response) instead of a comment thread. ABCA can answer through that API instead of the `@bgagent` comment protocol. It's an additive, flag-gated channel ([ADR-018](/sample-autonomous-cloud-coding-agents/decisions/adr-018-linear-agent-session-interaction) Phase 2): the label triggers, the epic orchestration and the AWS compute are unchanged. Only how a standalone issue is triggered and how its progress is shown changes.

> **Developer Preview.** Linear marks the Agents API as subject to change before GA. Keep the flag off on stacks where a Preview-API change would hurt.

**Enable it.** Turn on both halves together, in this order:

1. Deploy the stack with the flag:

   ```bash
   mise //cdk:deploy -- --context enableLinearAgentSessions=true
   ```

2. In the Linear app (*Settings → API → Applications → your app → Webhooks*), tick **Agent session events** under *App events*. Leave **Issues** and **Comments** ticked. Inbox notifications and permission changes stay off.

If you do these the other way round, every mention in the meantime opens a session that nothing answers, and Linear shows "did not respond". To turn the channel off, reverse the order: untick **Agent session events** first, then redeploy without the flag.

3. Delegate one issue to bgagent in each workspace you enabled. ABCA switches a workspace's standalone `@bgagent` mentions over to sessions once it has received a session event from that workspace, and this is the first one. Skip it and the first mention may be answered by both the session and the comment flow.

**Step 2 is per workspace.** The flag is stack-wide, but the toggle belongs to each workspace's Linear app. A workspace whose app lacks the toggle isn't affected by the flag: its `@bgagent` comments, label triggers and epics keep working as before.

> **@-mentions need the WAF fix.** A session opened by an @-mention carries XML-like context that the API's web application firewall has been seen to reject. Deploy a version that includes the signed-webhook WAF rule ([#1065](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/pull/1065)) before you turn the flag on. Without it, once a workspace has delivered its first session, a standalone `@bgagent` mention there gets no session and no comment reply. Delegating an issue works either way.

**Turning it off for one workspace.** Untick **Agent session events** in that workspace's Linear app. Linear doesn't tell ABCA about this, so ABCA goes back to answering that workspace's `@bgagent` comments once it has seen no session event from it for 14 days. To switch back immediately, remove the `agent_sessions_seen_at` attribute from the workspace's row in the Linear workspace registry table.

**What changes once it's on**

| You do in Linear | ABCA does |
|---|---|
| @-mention bgagent on an issue, or delegate the issue to it | Acknowledges within seconds with a *thought*, then starts a coding task on the project's mapped repo. If the issue already has an ABCA pull request and your mention carries an instruction, it iterates on that PR instead. The session shows **Started coding task** or **Iterating on pull request**. |
| — the task runs | Keeps the session's checklist current: *Understand the ticket*, *Set up the repository*, *Write the code*, *Open the pull request*, *Ready for your review* (an update to an existing PR has its own wording). The checklist only moves forward. |
| — the agent works | Shows what it's doing right now as one line that the next one replaces ("Reading `src/app.ts`", "Running `npm test`"), the agent's own messages, and its setup steps (issue context gathered, repository cloned, your nudge picked up). At most 30 lasting entries per task; the one-line updates don't count. Nothing is shown while the task waits for an approval. When Linear is slow, ABCA skips progress updates for a while rather than delay the final message. |
| — the agent opens a PR | Attaches the pull request to the session header and posts an **Opened pull request** action. |
| — a long run is in progress | Posts a short-lived "Still working" thought at most every 10 minutes, so the session never goes stale (Linear's idle limit is 30 minutes). |
| — the task finishes | Posts one final activity carrying the same outcome, cost, turns and duration as the comment channel: a *response* on success, an *elicitation* if the run stopped to ask you a question, an *error* on failure. Its last line says whether you need to do anything. Linear turns it into the thread comment. A task that completes with a pull request moves the issue to *In Review*; a failed task leaves it where it is. |
| — the agent hits an approval gate | Posts the request with **Approve once** / **Deny** buttons and the time by which it is denied if nobody answers (30 minutes by default; see `security.approvalTimeoutSeconds`). Choose one, or reply `deny <reason>`. A request that Linear can only deny (see [Approval gates](#approval-gates)) comes without buttons. Only the task owner can decide; anyone else, or any other reply, gets the choice again. A decision made elsewhere (`bgagent approve`, a comment reply) or a timeout shows up as a note. |
| — you're at your concurrency limit | Posts a "Queued" thought in the session, and "Still queued (N min so far)" every 15 minutes. The task starts on its own when a slot frees up. |
| Reply inside the session while the task runs | Your message goes to the running agent as a nudge (the same guardrail screening, 2,000-character cap and per-minute limit as `bgagent nudge`). The agent picks it up at its next step. Only the task's owner can steer it. |
| Reply `approve` or `deny` when nothing is waiting | Says nothing is waiting and starts nothing, so a late answer after a timeout can't start new work. Once the task has had an approval request, `deny <reason>` is a late answer as well. A run that ended with a question takes `approve` or `deny` as its answer. |
| Reply after the task has finished | Starts a follow-up task. If the run stopped to ask a question, your reply resumes the original request with the answer. Otherwise it's a PR iteration if a PR exists, or new work from your message plus the issue. |
| Click **Stop** in the session | Cancels the running task and shuts its agent down, like `bgagent cancel`, then confirms with a final response. Only the task's owner can stop it. |

**What stays on the comment path.** Linear sessions are per-issue and can't roll up across issues. So mentions on an **epic** or on a **started sub-issue of an orchestration** are still handled by the `@bgagent` comment flow and its epic panel. The session for those mentions replies with a pointer and closes. Label triggers (`bgagent`, `bgagent:help`) are unchanged. In a workspace that delivers session events, ABCA no longer acts on standalone `@bgagent` comments, because the session answers that same mention and acting on both would start two tasks.

**Re-delegating a finished issue does nothing.** Linear opens no new session and sends ABCA nothing when you delegate an issue whose session is already complete. To restart work, reply inside the existing session.

**Who can act.** Every session request, `stop` included, needs a linked ABCA user ([Inviting teammates](#inviting-teammates)). An unlinked user is told to link their account and nothing runs. A refusal closes the session it was made in, unless that is the session a running task reports into; there it's a note, so someone else's run isn't marked finished or failed. A new task is attributed to whoever asked for it. Steering or stopping a *running* task follows the API's rule: only its owner can do it.

**Reactions.** A session task gets no 👀/✅/❌ reactions on the issue, since the session shows that state. The issue still moves to *In Progress* when work starts, and to *In Review* when the task completes with a pull request.

**Not yet supported in sessions:** image and file attachments from the issue description (use a label trigger for those).

## Adding another workspace

Run `bgagent linear setup <slug>` again for the new workspace. It's the only command that supports the Identity vault, and it will walk the same one-consent flow.

You need a new OAuth app only if you want per-workspace isolation. To reuse one app across workspaces, edit it and toggle **Public: ON** so it can be authorized from any workspace. Trade-off: a shared app revokes everywhere at once; per-workspace apps fail independently.

`bgagent linear add-workspace <slug>` is an older, Secrets-Manager-only path that defaults the Client ID to your existing workspace's value (press Enter to reuse). It does not use the vault; prefer `setup` unless you specifically want that.

## Inviting teammates

Setup links **your** Linear identity to your ABCA account. Teammates need their own binding so their triggers run under their account — their concurrency, cost attribution, and notifications.

### Admin: generate the invite

```bash
bgagent linear invite-user <slug>
```

Pick the teammate from the list of human members. You get a one-time code (24h TTL) and a command to send them.

### Teammate: redeem it

They need an ABCA account first. If they don't have one:

1. **Admin** runs `bgagent admin invite-user teammate@example.com` to create their Cognito user (see [User guide → Joining an existing deployment](/sample-autonomous-cloud-coding-agents/using/authentication#joining-an-existing-deployment) for the full Cognito-side flow).
2. **Teammate** pastes the bundle + temp password from the admin into:

   ```bash
   bgagent configure --from-bundle <bundle>
   bgagent login --username teammate@example.com
   # first login prompts you to set a permanent password (temp password is one-time)
   ```

3. **Teammate**: `bgagent linear link <code>`

The CLI shows them the Linear name and email and asks for confirmation **before** writing the mapping. If the admin picked the wrong person, the teammate sees it and aborts.

### Why the two-step handshake

`actor=app` installs the app under a synthetic bot user (`<uuid>@oauthapp.linear.app`). Linear's `viewer` query during setup returns that bot user, not the human who clicked Authorize — hence the picker for self-linking.

For teammates, the admin can't authenticate as them, so the binding splits in two: the admin asserts the Linear identity, the teammate confirms from their own authenticated session. No API keys change hands, and no admin can silently misattribute.

## Reference

### How webhook signature verification works

Linear generates a fresh signing secret per webhook subscription. ABCA stores each workspace's secret on its OAuth bundle (`bgagent-linear-oauth-<slug>`) and, on each event:

1. Parses the body for `organizationId` — untrusted at this point, used only to select which secret to verify against.
2. Looks up that workspace's registry row. If `status='active'` and the bundle has a `webhook_signing_secret`, verifies the HMAC. Match → dispatch. **Mismatch → 401 with no fallback**, since falling back to the stack-wide secret would let an attacker bypass the per-workspace one.
3. If there's no row, or no per-workspace secret (a pre-migration single-workspace install), falls back to the stack-wide `LinearWebhookSecret`. Match → trusted, otherwise 401.

**Trust model.** `organizationId` is attacker-controlled but only *selects* the secret; forging a signature still requires the secret itself. The no-fallback-on-mismatch rule is what prevents cross-workspace impersonation.

### Limits and quotas

Linear's rate limits per installed app, per workspace: **5,000 requests/hour** and **3,000,000 complexity points/hour**. A typical task makes ~10 calls.

Linear access tokens expire in 24h. On the Secrets Manager path ABCA refreshes via the stored `refresh_token` and writes the rotated token back; if Linear returns `invalid_grant` because a concurrent caller already refreshed, the resolver re-reads the secret and uses the fresh token. On the vault path AgentCore owns refresh entirely.

## Troubleshooting

### "Invalid redirect_uri parameter for the application"

The URI you're being redirected to isn't registered on the app. Linear reports this at authorize time and the error names the *application*, not the URI, so compare carefully:

- **Is every URI the template printed actually listed?** On the vault, that includes the AgentCore callback that the first `setup` run prints — a missing one fails here, mid-consent.
- **Did the save take?** Reload the app page and confirm the field still holds the value. Linear validates the whole field at once, so one bad line loses the good ones — and the error then looks like it's about the line you just added.
- **Any leading or trailing whitespace?** A copied line can carry indentation. Linear rejects that URI as invalid.
- **One URI per line, no wildcards, no line wrapping.** A wrapped URI becomes two malformed entries.

If the app has been edited repeatedly through failed saves, creating a fresh app with the correct URIs from the start is faster than auditing it.

### Webhook doesn't trigger a task

- Is the project mapped? `aws dynamodb scan --table-name <LinearProjectMappingTableName>`
- Is the workspace registered? Scan `LinearWorkspaceRegistryTable` for the payload's `organizationId`.
- Is **Comments** ticked on the webhook as well as **Issues**? Without it, labels still work but `@bgagent` replies silently never arrive.
- Is the label spelled as configured? Matching is case-insensitive but must be the same word.
- Check CloudWatch for `WebhookFn` and `WebhookProcessorFn`. Common: `Invalid Linear webhook signature`, `Refusing the stack-wide fallback on a multi-workspace stack`, `Linear webhook from revoked workspace — rejecting without stack-wide fallback`, `Linear workspace is not onboarded`, `Linear project is not onboarded`, `Linear actor has no linked platform user`.

### Linear stops responding and an "authorization revoked" alert arrives

ABCA probes every registered workspace's grant every 12 hours, as well as whenever an event needs a token. The probe refreshes tokens that are about to expire, which keeps a grant alive even when nobody uses Linear for a while. If Linear rejects a grant, the workspace is marked `revoked` and one alert goes to the **OperationalAlerts** SNS topic (stack output `OperationalAlertsTopicArn`). Subscribe an email or chat endpoint to it, or deploy with `-c alertEmail=…`, because it ships with no subscribers. A workspace marked `revoked` because the identity vault asked for consent is probed again on each run, and turns active by itself once the vault returns a token.

To recover, re-authorize the workspace:

```bash
bgagent linear setup <slug>
```

The probe's summary is in the `WebhookProcessorFn` logs ("Linear grant health probe"), listing any workspace without a usable token.

### Webhook signature verification fails repeatedly

The stored signing secret doesn't match the subscription Linear is sending from — usually because the webhook was configured in Linear without telling ABCA, or the secret was rotated:

```bash
bgagent linear update-webhook-secret <slug>
```

To see what's stored:

```bash
aws secretsmanager get-secret-value --secret-id bgagent-linear-oauth-<slug> \
  --query SecretString --output text | jq .webhook_signing_secret
```

If the failing event's `organizationId` matches no registered workspace and the stack-wide secret doesn't match either, a Linear workspace you haven't onboarded has a webhook pointed here — onboard it or remove the webhook.

### Comments render as "interactive agent activity"

An `@mention` shows up as an interactive agent widget rather than a comment, and replies/reactions don't behave like a thread. The OAuth app is configured as a Linear **agent**.

Fix: untick the app's **App events** checkboxes (agent session events, inbox notifications, permission changes). Keep the webhook enabled with the **Issues** and **Comments** data-change events. No redeploy needed. If you want the interactive surface, enable [native agent sessions](#native-agent-sessions-opt-in) instead; with the flag on, ABCA answers in the session.

To confirm ABCA is seeing agent-mode traffic:

```bash
aws logs filter-log-events --log-group-name /aws/lambda/<stack>-LinearIntegrationWebhookFn... \
  --filter-pattern "agent-mode"
```

A `WARN … Ignoring Linear agent-mode webhook …` line names the offending workspace.

### Agent doesn't post comments to Linear

- Does the secret exist? `aws secretsmanager describe-secret --secret-id bgagent-linear-oauth-<slug>`
- Does the registry row's `oauth_secret_arn` match it, with `status='active'`?
- Check the webhook-processor logs, not the agent container — token resolution and attachment screening happen there, before the task is dispatched.
- `WARN linear_reactions: HTTP 401 from Linear` — the refresh token was revoked Linear-side. Re-run `bgagent linear setup <slug>`.
- `resolve_linear_api_token: stored token is expiring and the agent does not refresh` (agent log) — the agent read the stored token in its last minute or after it expired. The agent never renews the token itself; the next Lambda that needs one does. Until then that task posts no reactions and does not move the issue's state.
- On the vault path, a "consent required" outcome means the grant is gone; re-run setup.

## Removing a workspace

Deregister a workspace with a single command — the inverse of `setup` / `add-workspace`:

```bash
bgagent linear remove-workspace <slug>
```

This runs server-side (through an authenticated `DELETE /v1/linear/workspaces/{slug}` call, so the DynamoDB and Secrets Manager permissions stay on the API role, not on your local IAM identity) and by default:

- Marks the registry row `status=revoked` with `revoked_reason=admin_removed` (preserves the audit trail), so the workspace stops resolving tokens and routing webhooks the instant the command returns. The OAuth resolver refuses every non-`active` row except one it re-probes — a `revoked` row whose reason is `vault_consent_required` — and `admin_removed` is deliberately not that reason, so an admin removal is terminal rather than a latch a later vault probe can clear.
- Deletes the per-workspace `bgagent-linear-oauth-<slug>` secret from Secrets Manager, and reports which of three things happened: `deleted` (a live secret was destroyed), `absent` (already gone — a re-run, or a prior partial teardown), or `not_applicable` (this workspace is vault-managed and has no Secrets Manager secret of its own).

Only the workspace **admin** — the platform user who ran `setup` / `add-workspace` for the slug — may remove it. You are prompted to re-type the slug before anything is torn down.

> **Vault-managed workspaces are not fully torn down by this command.** If the registry row has a `provider_name`, the workspace's credential lives in an AgentCore OAuth2 credential provider created outside CloudFormation, and this command does not delete it — it names it. The CLI prints the exact `delete-oauth2-credential-provider` follow-up; see [Vault-managed workspaces: the credential provider outlives the stack](#vault-managed-workspaces-the-credential-provider-outlives-the-stack) below.

Flags:

- `--purge` — delete the registry row entirely instead of keeping it with `status=revoked` (drops the audit trail). The row is still revoked first (fail-closed) and is only hard-deleted after the OAuth secret is confirmed gone.
- `--yes` — skip the slug-confirmation prompt (for scripted use).

> **Project→repo mappings are not removed by this command.** Mapping rows carry no workspace identifier, so they cannot be attributed to a workspace. Remove a workspace's mappings by project id (see below).

Then delete the Linear webhook from [Linear Settings → API](https://linear.app/settings/api) and uninstall the OAuth app from [Workspace Settings → Integrations](https://linear.app/settings/integrations) on the Linear side.

### Deactivating a single project mapping

To remove one project→repo mapping (the only supported way to tear a mapping down):

```bash
aws dynamodb update-item \
  --table-name <LinearProjectMappingTableName> \
  --key '{"linear_project_id":{"S":"<uuid>"}}' \
  --update-expression 'SET #s = :removed' \
  --expression-attribute-names '{"#s":"status"}' \
  --expression-attribute-values '{":removed":{"S":"removed"}}'
```

### Manual fallback

If `remove-workspace` returns the `SECRET_DELETE_FAILED` error code, the workspace is already revoked (fail-closed, so it no longer resolves tokens or routes webhooks), but its OAuth secret was orphaned. The handler records this durably on the registry row: `secret_deletion_failed = true`, `secret_deletion_error` (the failing error name), and `orphaned_oauth_secret_arn` (the exact secret ARN to purge). When you see that marker — or the error code — run the `delete-secret` step below against `orphaned_oauth_secret_arn` to finish teardown.

If `remove-workspace` returns the `WORKSPACE_SLUG_AMBIGUOUS` error code (HTTP 409), more than one `active` registry row carries the slug, and the command changed nothing. The message names the `linear_workspace_id` of each of those rows. On a row, `team_keys` (the workspace's Linear team keys, such as the `ENG` of `ENG-42`, when recorded), `installed_at` and `installed_by_platform_user_id` tell them apart.

1. Use the `update-item` command below to revoke each workspace that should go, by its id. Leave out the `delete-secret` step and the credential-provider step as long as another `active` row carries the slug. The rows share the secret and the provider, both named after the slug.
2. Run `bgagent linear setup` again for each workspace that stays, under its own URL key if that differs from the slug. `setup` prints the workspace it authorized, which has to be that one.

Once a single `active` row is left for the slug, `remove-workspace <slug>` works again. Run it if that workspace should go too, and it deletes the secret and names the provider as usual.

If no `active` row is left for the slug, because each one was revoked by hand or set up again under another URL key, finish teardown by hand. Run the `delete-secret` step for the slug and, if the workspaces were vault-managed, the credential-provider step.

If the CLI is unavailable, you can revoke a workspace directly (equivalent to the default `remove-workspace` flow). **Run the registry revoke first, then delete the secret** — the same order the handler uses. Deleting the secret first leaves an `active` registry row with no credential behind it: token resolution then fails per-event without latching the row (the resolver deliberately declines to infer a revocation from a missing secret), so the workspace keeps advertising itself as active, and webhook signature verification — which lets Secrets Manager errors bubble so a transient failure can't silently downgrade to the stack-wide secret — makes the receiver return 500 and Linear retry the delivery. Revoking first shuts the workspace off deterministically at the registry, and the secret delete is then pure cleanup.

```bash
aws dynamodb update-item \
  --table-name <LinearWorkspaceRegistryTableName> \
  --key '{"linear_workspace_id":{"S":"<linear-org-uuid>"}}' \
  --update-expression 'SET #s = :revoked, revoked_reason = :reason' \
  --condition-expression '#s = :active' \
  --expression-attribute-names '{"#s":"status"}' \
  --expression-attribute-values '{":revoked":{"S":"revoked"},":active":{"S":"active"},":reason":{"S":"admin_removed"}}'

aws secretsmanager delete-secret --secret-id bgagent-linear-oauth-<slug> --force-delete-without-recovery
```

The `--condition-expression` makes a second run against an already-revoked row fail with `ConditionalCheckFailedException` instead of silently re-revoking. `remove-workspace` behaves the same way for a workspace it has removed: it leaves out rows revoked with `admin_removed`, so **re-running it on an already-removed workspace returns 404**, not a second success. That 404 does not distinguish "removed" from "never existed". A workspace that the platform itself marked `revoked` because its Linear grant died (`revoked_reason` `refresh_token_rejected` or `vault_consent_required`) is not removed yet: marking it deleted nothing, so whatever secret it has is still in Secrets Manager, and `remove-workspace` removes it like an active one. A row revoked by hand without a `revoked_reason` is accepted too; if its secret is already gone the command reports `absent`.

Vault-managed workspaces need one more step after these two — see [the credential-provider section](#vault-managed-workspaces-the-credential-provider-outlives-the-stack).

### Vault-managed workspaces: the credential provider outlives the stack

If the workspace was onboarded with the Identity vault (its registry row has a
`provider_name`), `setup` created an **AgentCore credential provider** outside
CloudFormation. `cdk destroy` removes the workload identity but leaves the provider
behind, holding your Linear Client ID, Client Secret, and a live grant that keeps
refreshing. It will not appear in `cdk diff` or drift detection.

List and delete them explicitly:

```bash
aws bedrock-agentcore-control list-oauth2-credential-providers --region <region>
aws bedrock-agentcore-control delete-oauth2-credential-provider \
  --name bgagent-linear-oauth-<slug> --region <region>
```

Do this **before** `cdk destroy` if you can — afterwards you have to know the provider
names, since nothing left in the account references them.
