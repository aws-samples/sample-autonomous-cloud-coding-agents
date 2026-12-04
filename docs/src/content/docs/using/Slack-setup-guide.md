---
title: "Slack integration setup guide"
---

This guide walks through setting up the ABCA Slack integration. Once configured, your team can submit tasks by mentioning `@Shoof` in any channel and receive real-time notifications as tasks progress.

## Prerequisites

- ABCA CDK stack deployed (see [Developer guide](/sample-autonomous-cloud-coding-agents/developer-guide/introduction)) with the `slack` feature enabled in its [deployment profile](/sample-autonomous-cloud-coding-agents/getting-started/deployment-guide#deployment-profiles) (`bgagent setup --features slack,…`)
- A Cognito user account configured (see [User guide](/sample-autonomous-cloud-coding-agents/using/overview))
- A Slack workspace where you are authorized to install apps (if your workspace requires admin approval for app installs, request it through your Slack administrator)
- AWS CLI configured with credentials for your ABCA account

## Quick start

```bash
bgagent slack setup
```

This single command handles everything: deploying the stack (if needed), generating the Slack App manifest URL, prompting for credentials, and showing the install link. Follow the on-screen instructions.

## How it works

- **@Shoof mentions**: `@Shoof fix the bug in org/repo#42` submits a task. Reactions on your message show progress: :eyes: (received) → :hourglass_flowing_sand: (working) → :white_check_mark: (done)
- **DMs**: Message Shoof directly for private task submissions
- **Notifications**: Threaded messages show task_created → completed (with PR link, duration, cost). The Cancel button lets you stop a running task.
- **Multi-workspace**: Each workspace installs via OAuth and gets its own bot token

## Step-by-step setup

### Step 1: Run the setup wizard

```bash
bgagent slack setup
```

If the stack isn't deployed yet, it will offer to deploy for you.

### Step 2: Create the Slack App

The wizard outputs a URL that opens Slack's "Create New App" page with everything pre-filled (scopes, events, commands, URLs). Click the link, select your workspace, and create the app.

### Step 3: Enter credentials

The wizard prompts for three values from your new app's **Basic Information → App Credentials** page:

| Field | Format |
|-------|--------|
| Signing Secret | 32 hex characters |
| Client Secret | 32 hex characters |
| Client ID | Numeric (e.g. 12345.67890) |

![App Credentials location](/sample-autonomous-cloud-coding-agents/imgs/find-credentials.png)

Format validation catches obvious typos (wrong length, non-hex characters). If the format is wrong, it loops back to re-enter. Note: the actual values cannot be verified until the app is installed — if you paste the wrong secret by mistake, you'll get an error at install time.

### Step 4: Verify Event Subscriptions

In the Slack App dashboard, go to **Event Subscriptions**:

![Finding Event Subscriptions](/sample-autonomous-cloud-coding-agents/imgs/find-even-subscriptions.png)

1. The Request URL may show "Your URL didn't respond" — click **Retry**
2. Wait for the green "Verified" checkmark
3. Click **Save Changes**

![Event Subscriptions before](/sample-autonomous-cloud-coding-agents/imgs/enable-events-before.png)

Click **Retry** and wait for the green checkmark:

![Event Subscriptions after](/sample-autonomous-cloud-coding-agents/imgs/enable-events-after.png)

The first attempt may time out due to Lambda cold start. The retry always succeeds.

### Step 5: Install the app

The wizard outputs an OAuth install URL. Open it in your browser — do **not** use the "Install App" button in the Slack dashboard (it won't connect to your backend).

After clicking **Allow**, you'll see a success page. The bot token is now stored and Shoof can respond to messages.

### Step 6: Link your account

In Slack:
```
/bgagent link
```

In your terminal:
```bash
bgagent slack link <CODE>
```

This one-time step connects your Slack identity to your ABCA (Cognito) account. The code has ten characters and expires in 10 minutes.

### Step 7: Test it

In any channel where Shoof is added:
```
@Shoof fix the README typo in org/repo#1
```

You should see:
- :eyes: reaction on your message immediately
- A "Task submitted" message in the thread
- :hourglass_flowing_sand: reaction when the agent starts
- :white_check_mark: reaction and "Task completed" with a View PR button when done

## Usage

### Submit a task

Mention Shoof with a repo and description:
```
@Shoof fix the login bug in org/repo#42
@Shoof update the README in org/repo
@Shoof fix https://github.com/org/repo/issues/42
```

A pasted GitHub link to a repo, an issue or a pull request names the repo like `org/repo` or `org/repo#42` does. The link that names the repo is taken out of the task description, together with any words you turned into the link: the agent gets the repo, the issue or pull request number and the rest of your message, so say in words what a linked comment asks for.

For private submissions, DM Shoof directly:
```
fix the login bug in org/repo#42
```

Attachments in Slack (files, images, snippets) do not reach the agent. When Slack reports one on a mention or a direct message, that message starts no task, with or without text, and Shoof replies in the thread. To give the agent a file, use `bgagent submit --attachment <path-or-url>` from the CLI.

Each mention or direct message starts a task of its own, and a later message is not added to a task that is already running. `bgagent nudge <task-id> "<message>"` does that from the CLI; the "Task submitted" message shows the task ID.

### Cancel a task

Click the **Cancel Task** button in the thread while the agent is working. The task is marked cancelled at once, and the orchestrator stops its compute when it next polls the task: polls are 30 seconds apart by default, and at most 300 where the repository sets `poll_interval_ms`.

### Get help

```
/bgagent help
```

### Slash commands

| Command | Purpose |
|---------|---------|
| `/bgagent link` | Link your Slack account (one-time) |
| `/bgagent help` | Show usage instructions |

## Troubleshooting

### @Shoof doesn't respond

1. Is Shoof added to the channel? Use `/invite @Shoof` or add via channel settings.
2. Were credentials entered correctly? Delete the app and re-run `bgagent slack setup`.
3. Check CloudWatch logs for the `SlackEventsFn` Lambda — look for "Invalid Slack event signature" (wrong signing secret).

### "Your Slack account is not linked"

Run `/bgagent link` in Slack, then `bgagent slack link <code>` in your terminal.

### "Repository not onboarded"

The repo must be registered with `bgagent repo onboard` or a Blueprint before submitting tasks. See the [User guide](/sample-autonomous-cloud-coding-agents/using/overview).

In a channel that has a default repo (`bgagent slack onboard-channel`) you get this answer only for a repo that is given as a GitHub link, that is written with an issue number (`org/repo#42`), or that has the same owner as the repo the task would otherwise run on: the channel's default, or an onboarded repo named in the same message. Any other `word/word`, a repo of another owner included, is read as part of the description.

A GitHub link to a repo, an issue or a pull request names its repo wherever it stands in the message, also in pasted output, so a link to an issue of a repo that is not onboarded gets this answer too. To refer to such an issue in a task for another repo, write the onboarded repo the task is for before the link. A link to anything else (another site, or a file, a branch or a workflow run on GitHub) names no repo and stays in the description.

The "Task submitted" message names the repo the task runs on; if that is not what you meant, click **Cancel Task** on the "Agent started working" message.

### OAuth install fails (bad_client_secret)

The credentials stored don't match your app. Delete the app and re-run `bgagent slack setup`, making sure to paste the correct values.

### Event Subscriptions URL doesn't verify

Click **Retry** — the first attempt times out due to Lambda cold start. The retry succeeds.

## Multi-workspace support

The integration supports multiple Slack workspaces. The app that `bgagent slack setup` has you create can be installed only in the workspace it was created in. Other workspaces can install it once you activate public distribution for the app in Slack (**Manage Distribution → Activate Public Distribution** in the Slack App dashboard); each workspace admin then opens the OAuth install URL from `bgagent slack setup` output. Every workspace that completes the install is stored as an installation with its own bot token, which lets Shoof post there. What lets a person submit tasks is the account link ([Step 6](#step-6-link-your-account)); users in each workspace link their accounts independently.

## Ending a person's account links

`bgagent admin revoke-links <email-or-user-id>` ends a person's Slack, Linear and Jira account links, and `bgagent admin delete-user <email>` does the same before it deletes the person's ABCA account. Both run with operator AWS credentials, like the other `bgagent admin` commands. The links are marked revoked and kept. A revoked link stops working at once: Shoof answers that person's mentions, direct messages and **Cancel Task** clicks with "Your Slack account is not linked". Revoking ends a link and does not prevent a new one: a person who still has an ABCA account can link again with `/bgagent link`. A person whose ABCA account is disabled or deleted cannot: `bgagent slack link <code>` answers `Your account is not active.`

## Removing the integration

To uninstall from a workspace: **Slack → Settings → Manage Apps → Shoof → Remove App**. The bot token is automatically scheduled for deletion.

To remove the Slack integration from your ABCA deployment entirely, delete the Slack App, then run `bgagent setup` and disable Slack. This deletes the installation, user and channel mapping tables (see [What disabling a feature removes](/sample-autonomous-cloud-coding-agents/getting-started/deployment-guide#what-disabling-a-feature-removes)).
