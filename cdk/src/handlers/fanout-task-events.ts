/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

/**
 * Fan-out plane router (design §6 / §8.9).
 *
 * DynamoDB Streams on `TaskEventsTable` deliver NEW_IMAGE records to
 * this Lambda. For each record we resolve a per-channel event filter
 * (``CHANNEL_DEFAULTS`` modulo optional per-task overrides from
 * `TaskRecord.notifications`, §6.5) and hand the event only to the
 * channels whose filter includes it. Channels do NOT share a single
 * union filter — Slack wants interactive signals (errors, approvals,
 * status responses) that would be noise on Email, while GitHub only
 * cares about PR activity + terminal outcomes.
 *
 * Dispatcher state: GitHub edits a single issue comment in place
 * (Chunk J). Slack posts threaded Block Kit messages with emoji
 * transitions and session-message cleanup via the ``slack-notify``
 * helper (this router absorbed what used to be a standalone Slack
 * stream consumer, dropping ``TaskEventsTable`` from two stream
 * readers back to one). Email remains a log-only stub until SES
 * wiring lands.
 */

import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type {
  DynamoDBBatchItemFailure,
  DynamoDBBatchResponse,
  DynamoDBRecord,
  DynamoDBStreamEvent,
} from 'aws-lambda';
import { TaskStatus, TERMINAL_STATUSES } from '../constructs/task-status';
import {
  approvalNotificationMarkdown, isApprovalNotification, loadApprovalNotification, markApprovalNotificationDelivered,
  APPROVAL_NOTIFICATION_EVENTS as LINEAR_APPROVAL_EVENTS,
} from './shared/approval-notifications';
import { clearTokenCache, resolveGitHubToken } from './shared/context-hydration';
import { classifyError } from './shared/error-classifier';
import { renderFailureReply } from './shared/failure-reply';
import { renderCommentBody, upsertTaskComment } from './shared/github-comment';
import { sumIterationCostForIssue as sumIterationCostForIssueShared } from './shared/iteration-cost';
import { renderMaturingReply } from './shared/iteration-reply';
import { claimTerminalReply, releaseReplyClaim, terminalReplyClaimed } from './shared/iteration-reply-claim';
import {
  buildAdfDocument,
  parseMarkdownBlocks,
  postIssueCommentAdf,
  type AdfBlock,
} from './shared/jira-feedback';
import { updateJiraIterationComment } from './shared/jira-iteration-comment';
import {
  jiraIterationFrame,
  renderJiraFinalStatusComment,
  renderJiraFinishedPointer,
  type JiraFinishedPointerKind,
} from './shared/jira-status-comment';
import { addAgentSessionExternalUrl, emitAgentActivity, setAgentSessionPlan, type AgentActivityContent } from './shared/linear-agent-session';
import { isLinearAgentSessionsEnabled, SESSION_STOP_CANCELLED_VIA } from './shared/linear-agent-session-event';
import { closeLinearApprovalThread, type LinearApprovalThread, saveLinearApprovalThread } from './shared/linear-approval-thread';
import {
  EMOJI_FAILURE,
  EMOJI_NEEDS_INPUT,
  EMOJI_SUCCESS,
  postIdentifiedComment,
  postIssueComment,
  resolveToken,
  swapCommentReaction,
  transitionIssueState,
  upsertThreadedReply,
  type LinearFeedbackContext,
  type LinearPostResult,
} from './shared/linear-feedback';
import { sessionApprovalActivity, sessionApprovalNoticeId } from './shared/linear-session-approval';
import {
  checklistKind,
  checklistMoveForEvent,
  closingLine,
  renderChecklist,
  type ChecklistEnding,
  type ChecklistState,
  type SessionOutcome,
} from './shared/linear-session-checklist';
import {
  LINEAR_SESSION_PROGRESS_EVENTS,
  LINEAR_SESSION_PROGRESS_MILESTONES,
  progressActivityId,
  sessionProgressActivity,
  type SessionProgressActivity,
} from './shared/linear-session-progress';
import { logger } from './shared/logger';
import { coerceNumericOrNull, completedTurnsOrNull } from './shared/numeric';
import { loadRepoConfig } from './shared/repo-config';
import { encodeMarkdownUrl } from './shared/screenshot-url';
import { prNumberFromTask } from './shared/task-pr-number';
import type { ChannelConfig, TaskNotificationsConfig, TaskRecord } from './shared/types';
import { makeDocClient } from './shared/ua';
import { dispatchSlackEvent, SlackApiError } from './slack-notify';

// Re-export the shared types so existing test imports (and any future
// caller that only imports from the handler module) continue to work.
export type { ChannelConfig, TaskNotificationsConfig };

/** Terminal task event types — shared by every channel's default filter.
 *  Kept as a single set so changes land in one place. */
const TERMINAL_EVENT_TYPES = [
  'task_completed',
  'task_failed',
  'task_cancelled',
  'task_stranded',
] as const;

/** Agent event the session keep-alive rides on (subscribed only with the flag on). */
const LINEAR_SESSION_HEARTBEAT_EVENT = 'agent_turn';

/**
 * Cedar HITL approval milestones (design §11.1 + fan-out rules in §11.2).
 *
 * - ``approval_requested`` / ``approval_stranded`` go to Slack so the
 *   user sees the gate on their phone.
 * - ``approval_requested`` (high severity only — enforced by the
 *   dispatcher, not the filter) goes to Email.
 * - Granted / denied / timed_out are user-facing UX confirmations the
 *   CLI already surfaces; routing them to Slack too would create
 *   notification fatigue. Kept out of every channel's default.
 *
 * Events are milestone names from the `agent_milestone` event_type
 * stream; the fan-out Lambda unwraps them before routing.
 */
const APPROVAL_NOTIFICATION_EVENTS = [
  'approval_requested',
  'approval_stranded',
] as const;

/**
 * Per-channel default event-type subscriptions (design §6.2).
 *
 * Channels do NOT share a single filter — Slack wants interactive
 * signals (errors, approvals, status responses) while Email stays
 * minimal (terminal + approval only) and GitHub edits-in-place on
 * `pr_created` + terminal. Routing this per-channel up-front means
 * one user's chatty Slack settings can't spam their email, and
 * vice-versa, without any per-task config writer.
 *
 * Approval milestones (§11.2):
 *   - ``approval_requested`` / ``approval_stranded`` are the two
 *     user-facing "something needs you" signals that get fanned out.
 *     Every other ``approval_*`` milestone is internal bookkeeping
 *     (caps, clipping, late-wins) or a UX confirmation the CLI
 *     already surfaces; routing those to Slack / Email would create
 *     notification fatigue without adding value.
 *   - Per-user rate limit of 10 approval-related messages per minute
 *     is enforced in the dispatcher, not in this filter.
 */
export type NotificationChannel = 'slack' | 'email' | 'github' | 'linear' | 'jira';

export const CHANNEL_DEFAULTS: Record<NotificationChannel, ReadonlySet<string>> = {
  // Slack is the "on-call" channel per §6.2 — all terminal outcomes
  // (including cancellations, strands, and timeouts) plus agent_error,
  // the Cedar HITL approval-gate milestones, and the Phase 2/3
  // interactive signals. ``task_created`` and ``session_started`` are
  // additionally delivered for Slack-origin tasks so the
  // rocket/hourglass-flowing-sand message sequence lines up with the
  // @mention thread — the Slack dispatcher itself enforces
  // ``channel_source === 'slack'`` so the noisier early lifecycle
  // events do not reach non-Slack tasks.
  //
  // ``pr_created`` is intentionally NOT in the Slack default — even
  // though the original §6.2 design listed it. The
  // ``task_completed`` message renders a "View PR" button carrying
  // the same URL, and posting both produced visual duplication
  // (observed during dev-stack verification: two messages
  // back-to-back with identical View PR buttons). GitHub's default
  // keeps ``pr_created`` because the edit-in-place comment surface
  // genuinely benefits from the early checkpoint.
  slack: new Set<string>([
    ...TERMINAL_EVENT_TYPES,
    'task_timed_out',
    'task_created',
    'session_started',
    'agent_error',
    ...APPROVAL_NOTIFICATION_EVENTS,
    'status_response', // Phase 2 (not yet emitted)
  ]),
  // Email is deliberately minimal per §6.2: task_completed, task_failed,
  // and high-severity approval requests. Cancellations and strands are
  // intentionally NOT delivered. Severity-gating happens in the
  // dispatcher (§11.2 — Slack approvals accept low/medium,
  // high severity stays CLI-only for Slack buttons but is still OK
  // for email-as-notification).
  email: new Set<string>([
    'task_completed',
    'task_failed',
    'approval_requested',
  ]),
  // GitHub edits a single issue comment in place (§6.4) covering
  // pr_created + terminal, including cancellations, strands, and
  // timeouts so the comment reflects the task's final outcome. Approval
  // signals are intentionally NOT posted to GitHub: the issue comment
  // is for progress, not synchronous gating.
  github: new Set<string>([
    ...TERMINAL_EVENT_TYPES,
    'task_timed_out',
    'pr_created',
  ]),
  // Linear posts deterministic status comments on the platform tier
  // (ADR-016: Linear is fully deterministic — the agent has no Linear MCP
  // and posts nothing itself). Two events:
  //   * ``pr_created`` — the first-run "🔗 PR opened" courtesy comment (or,
  //     for a comment-iteration, matures the threaded reply to "🔄 Working").
  //     This replaces the agent's old step-2 MCP save_comment.
  //   * terminal — the final ✅/⚠️/❌ status with cost / turns / duration /
  //     pr_url metrics. Fires even when the agent crashes (error_max_turns,
  //     OOM) before any PR, which is the motivating case: without a
  //     platform-side comment the requester gets no completion signal at all.
  //
  // Linear's `save_comment` doesn't support edit, so each is post-once (no
  // live updates a la GitHub edit-in-place), idempotent across partial-batch
  // retries via per-event markers. The start "🤖 Starting" comment is posted
  // even earlier, at task-admission in the webhook processor (ADR-016 P4.5).
  linear: new Set<string>([
    ...TERMINAL_EVENT_TYPES,
    ...LINEAR_APPROVAL_EVENTS,
    'pr_created',
    // Include task_timed_out so a Linear standalone iteration
    // that TIMES OUT still settles (its 👀→✅/❌ + terminal reply come through the
    // fanout plane). Without it a timed-out iteration's threaded reply matured to
    // 🔄 and never resolved. Matches the Jira/Slack defaults, which already have it.
    'task_timed_out',
    // Agent-session channel (ADR-018 Phase 2): per-turn events drive the throttled
    // keep-alive activity that stops a long run's Linear session going `stale`
    // (30 min idle), and these plus tool calls, queueing, context and milestones are
    // streamed into the session as progress (#1066). Subscribed only with the flag
    // on, so a default deployment does not pay a task read per agent turn.
    ...(isLinearAgentSessionsEnabled() ? [...LINEAR_SESSION_PROGRESS_EVENTS] : []),
  ]),
  // Jira posts a single deterministic final-status comment on terminal
  // events — the Jira analogue of the Linear default above.
  // Before this, Jira-origin tasks relied solely on the agent-side
  // ``jira_reactions.py`` terminal comment, which only carried
  // success/failure + PR URL and never fired at all if the agent crashed
  // before reaching its final-comment path (max-turns, OOM). This
  // dispatcher owns the terminal comment instead — with cost / turns /
  // duration — and fires even on an agent crash. ``task_timed_out`` is
  // included (unlike Linear, which predates it) because the orchestrator
  // now emits it as a distinct terminal event (``orchestrator.ts``); the
  // Slack + email defaults already subscribe to it.
  //
  // Ordinary Jira tasks receive a post-once terminal comment, with idempotency
  // carried by ``jira_final_comment_event_id``. Comment-triggered iterations
  // instead edit their stored status comment under a terminal-writer claim.
  // The agent-side start comment ("🤖 ABCA picked up this issue…") stays for
  // ordinary tasks' in-flight progress.
  jira: new Set<string>([
    ...TERMINAL_EVENT_TYPES,
    'task_timed_out',
  ]),
};

/**
 * Resolve the effective event-type filter for a channel.
 *
 * For v1 this is always the channel's default set — per-task
 * overrides (design §6.5 `TaskRecord.notifications`) are forward-
 * compatible plumbing: when Chunk K adds a DDB read, a caller can
 * pass `overrides` and enable/disable the channel or override its
 * event list. Today the value is always `undefined`, so every task
 * inherits the defaults.
 *
 * Resolution rules:
 *   - ``{ enabled: false }`` → empty set (channel opted out).
 *   - ``events`` absent      → channel default.
 *   - ``events: []``         → empty set (treated as opt-out with
 *                              a WARN, since an empty explicit list
 *                              is almost always a submission mistake —
 *                              we surface it rather than silently mute).
 *   - ``events: ["default", …]`` → ``"default"`` expands to the
 *                              channel default, other entries are
 *                              added on top.
 *   - ``events: [only literals]`` → the explicit list REPLACES the
 *                              default entirely.
 */
export function resolveChannelFilter(
  channel: NotificationChannel,
  overrides?: TaskNotificationsConfig,
): ReadonlySet<string> {
  const channelOverride = overrides?.[channel];
  if (channelOverride?.enabled === false) return new Set<string>();
  if (!channelOverride?.events) return CHANNEL_DEFAULTS[channel];
  if (channelOverride.events.length === 0) {
    // An empty explicit list silently muting a channel would be a
    // footgun once Chunk K exposes this at the submit-time API. Log
    // a WARN so operators see the mute; downstream validation should
    // catch this at submission, but defense-in-depth matters here
    // because the DDB path is cheap to bypass.
    logger.warn('[fanout] channel override has empty events list — muting channel', {
      event: 'fanout.resolve.empty_events_override',
      channel,
    });
    return new Set<string>();
  }
  const expanded = new Set<string>();
  for (const e of channelOverride.events) {
    if (e === 'default') {
      for (const d of CHANNEL_DEFAULTS[channel]) expanded.add(d);
    } else {
      expanded.add(e);
    }
  }
  return expanded;
}

/** Stable channel iteration order, derived from ``CHANNEL_DEFAULTS``'s
 *  insertion order so adding a fourth channel (append to
 *  ``NotificationChannel`` + ``CHANNEL_DEFAULTS`` + ``DISPATCHERS``)
 *  does not require a matching edit here. */
const CHANNELS = Object.keys(CHANNEL_DEFAULTS) as readonly NotificationChannel[];

/** Union of every channel's currently-subscribed events. Used as the
 *  outer guard: events no channel cares about short-circuit before we
 *  spin up dispatchers, keeping the stream-processor narrow. */
function unionSubscribedTypes(overrides?: TaskNotificationsConfig): ReadonlySet<string> {
  const u = new Set<string>();
  for (const ch of CHANNELS) {
    for (const t of resolveChannelFilter(ch, overrides)) u.add(t);
  }
  return u;
}

/** Tight-loop suppression to bound spam per task for chatty agents. The
 *  hard cap is per Lambda invocation (not global) so a pathological
 *  agent can at worst emit `MAX_EVENTS_PER_TASK_PER_INVOCATION` events
 *  to each channel per stream poll (~1 s). A future follow-up can
 *  promote this to a DDB-backed rate limiter if needed. */
const MAX_EVENTS_PER_TASK_PER_INVOCATION = 20;

export interface FanOutEvent {
  readonly task_id: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly timestamp: string;
  readonly metadata?: Record<string, unknown>;
}

/**
 * Flatten a DynamoDB Stream NEW_IMAGE record to a plain `FanOutEvent`.
 * Returns `null` for records we can't parse (deletes, garbage, test
 * harness events) — let them fall out rather than crash the batch.
 */
export function parseStreamRecord(record: DynamoDBRecord): FanOutEvent | null {
  if (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY') return null;
  const img = record.dynamodb?.NewImage;
  if (!img) return null;

  const task_id = img.task_id?.S;
  const event_id = img.event_id?.S;
  const event_type = img.event_type?.S;
  const timestamp = img.timestamp?.S;
  if (!task_id || !event_id || !event_type || !timestamp) return null;

  let metadata: Record<string, unknown> | undefined;
  const metaImg = img.metadata;
  if (metaImg?.M) {
    metadata = {};
    for (const [k, v] of Object.entries(metaImg.M)) {
      if (v.S !== undefined) metadata[k] = v.S;
      else if (v.N !== undefined) metadata[k] = Number(v.N);
      else if (v.BOOL !== undefined) metadata[k] = v.BOOL;
      else if (v.NULL !== undefined) metadata[k] = null;
    }
  }

  return { task_id, event_id, event_type, timestamp, metadata };
}

/**
 * Allowlist of ``agent_milestone`` names that are eligible to be
 * unwrapped into their effective routing type. Keeping this narrow is
 * a **structural** defense against naming drift: a future refactor
 * that accidentally renames an unrelated milestone (e.g.
 * ``task_cancelled_acknowledged`` → ``task_cancelled``) must not
 * silently start fanning out as a terminal. If a new milestone should
 * reach channels, add it here AND to the relevant channel default.
 *
 * The milestones the agent emits today (see
 * ``agent/src/progress_writer.py``, ``agent/src/pipeline.py``, and
 * ``agent/src/hooks.py``) are: ``pr_created``, ``nudge_acknowledged``,
 * ``repo_setup_complete``, ``agent_execution_complete``,
 * ``task_cancelled_acknowledged``, ``cancel_detected``,
 * ``trajectory_uploaded``, ``trace_truncated``. Only ``pr_created``
 * is currently in any channel's default filter (§6.2 Slack + GitHub).
 */
const ROUTABLE_MILESTONES: ReadonlySet<string> = new Set([
  'pr_created', ...LINEAR_APPROVAL_EVENTS, ...LINEAR_SESSION_PROGRESS_MILESTONES,
]);

/**
 * Unwrap ``agent_milestone`` events to their milestone name for
 * routing and rendering purposes.
 *
 * The agent writes named checkpoints (``pr_created``,
 * ``nudge_acknowledged``, ``repo_setup_complete``, …) as a single
 * ``agent_milestone`` event with ``metadata.milestone`` carrying the
 * name — see ``agent/src/progress_writer.py::write_agent_milestone``
 * and the design doc §4.2 event-types table. The watch CLI already
 * reads ``metadata.milestone`` when rendering those events.
 *
 * The fan-out filters are expressed against **effective** event types
 * (e.g. ``pr_created``, design §6.2 GitHub default set), so the
 * router must unwrap before matching — otherwise every milestone
 * routes as the string ``agent_milestone`` and gets dropped.
 *
 * Unwrap is restricted to ``ROUTABLE_MILESTONES`` so a future
 * milestone whose name happens to collide with a terminal / error
 * event type cannot silently fan out. Non-milestone events, bare
 * ``agent_milestone`` events without a well-formed milestone name,
 * and milestones outside the allowlist all keep their original
 * routing (i.e. match on the wrapper ``agent_milestone``).
 */
export function effectiveEventType(event: FanOutEvent): string {
  if (event.event_type !== 'agent_milestone') return event.event_type;
  const milestone = event.metadata?.milestone;
  if (typeof milestone !== 'string' || milestone.length === 0) return event.event_type;
  if (!ROUTABLE_MILESTONES.has(milestone)) return event.event_type;
  return milestone;
}

/** True if any subscribed channel wants this event. Used as the outer
 *  guard so events nobody cares about short-circuit before we spin
 *  dispatchers. Matches on the unwrapped effective event type so
 *  ``agent_milestone`` carriers route by their milestone name. */
export function shouldFanOut(event: FanOutEvent, overrides?: TaskNotificationsConfig): boolean {
  return unionSubscribedTypes(overrides).has(effectiveEventType(event));
}

/**
 * Per-channel dispatcher implementations. Slack and GitHub both talk to
 * real external APIs today; Email is still a log-only stub until SES
 * wiring lands.
 *
 * Dispatchers do NOT catch infra errors themselves. Error isolation
 * lives in ``routeEvent`` where ``Promise.allSettled`` records
 * per-channel outcomes and a single ``fanout.dispatcher.rejected`` warn
 * fires on rejection — keeping one error sink ensures batch telemetry
 * (`dispatched` count) reflects reality: a channel whose dispatcher
 * threw is NOT counted as dispatched. Slack swallows ``SlackApiError``
 * internally (the Slack API rejecting a message — e.g.
 * ``channel_not_found`` — is not recoverable by a Lambda retry).
 */
const ddb = makeDocClient();

/**
 * Slack dispatcher — hands the event to the in-module
 * ``handlers/slack-notify.ts`` helper. The helper gates on
 * ``channel_source === 'slack'`` (so non-Slack tasks short-circuit after
 * a single DDB Get without any Slack API call) and preserves every
 * behaviour the old standalone ``SlackNotifyFn`` stream consumer had:
 * terminal-event dedup, threaded replies, emoji transitions, session
 * message cleanup. Slack-specific API failures are tagged with
 * ``SlackApiError`` so the router records a dispatcher-rejected warn
 * without escalating to the partial-batch retry path (a retry can't
 * fix ``channel_not_found``). Infra errors (DDB, Secrets Manager) are
 * rethrown unchanged so ``routeEvent``'s ``Promise.allSettled`` surfaces
 * them alongside any other dispatcher's rejection.
 */
async function dispatchToSlack(event: FanOutEvent): Promise<void> {
  // Pass the effective event type to the Slack dispatcher so
  // ``agent_milestone`` carriers (e.g. ``pr_created``) reach the
  // matching renderer. Without this rewrite, the dispatcher's
  // NOTIFIABLE_EVENTS gate would silently drop every milestone-wrapped
  // event the router subscribed Slack to, lying in
  // ``fanout.batch.complete`` telemetry.
  const effectiveType = effectiveEventType(event);
  const effectiveEvent = effectiveType === event.event_type
    ? event
    : { ...event, event_type: effectiveType };
  try {
    await dispatchSlackEvent(effectiveEvent, ddb);
  } catch (err) {
    // Match SlackApiError by class OR by ``name`` so a bundler that
    // duplicates the slack-notify module (rare with NodejsFunction
    // tree-shaking but possible if the module ever gets dual-bundled)
    // can't make ``instanceof`` silently fail and turn a
    // channel-terminal swallow into an infinite Lambda retry loop.
    // Mirrors how ``GitHubCommentError`` is duck-typed by name in
    // dispatchToGitHubComment.
    const isSlackApiErr =
      err instanceof SlackApiError
      || (err instanceof Error && err.name === 'SlackApiError');
    if (isSlackApiErr) {
      logger.warn('[fanout/slack] Slack API error — swallowing per channel policy', {
        event: 'fanout.slack.api_error',
        task_id: event.task_id,
        event_id: event.event_id,
        event_type: event.event_type,
        effective_event_type: effectiveType,
        error: (err as Error).message,
      });
      return;
    }
    throw err;
  }
}

/**
 * Load the TaskRecord fields the GitHub dispatcher needs. Returns
 * ``null`` if the task vanished (race with TTL cleanup) or if the
 * TaskTable env var is missing in a broken deployment — the dispatcher
 * logs and skips instead of failing the batch.
 */
async function loadTaskForComment(taskId: string): Promise<TaskRecord | null> {
  const tableName = process.env.TASK_TABLE_NAME;
  if (!tableName) {
    logger.warn('[fanout/github] TASK_TABLE_NAME not set — cannot dispatch', {
      event: 'fanout.github.missing_env',
    });
    return null;
  }
  const result = await ddb.send(new GetCommand({
    TableName: tableName,
    Key: { task_id: taskId },
  }));
  return (result.Item as TaskRecord | undefined) ?? null;
}

/**
 * Has a terminal settle already claimed this task's maturing reply? Thin wrapper
 * binding this handler's client + table to the shared claim protocol.
 */
async function terminalReplyAlreadyClaimed(taskId: string): Promise<boolean> {
  const tableName = process.env.TASK_TABLE_NAME;
  if (!tableName) return false;
  return terminalReplyClaimed(ddb, tableName, taskId);
}

/**
 * Strongly-consistent re-read of just the two screenshot fields,
 * taken late (right before the terminal-settle renders) so it reflects the
 * screenshot the deploy webhook persisted AFTER the early task load. ConsistentRead
 * beats the read-after-write lag that let the comment-edit race clobber the
 * preview. Best-effort: returns nulls on any failure (caller falls
 * back to the loaded task's values).
 */
async function reloadScreenshotFields(taskId: string): Promise<{ screenshotUrl: string | null; deployUrl: string | null }> {
  const tableName = process.env.TASK_TABLE_NAME;
  if (!tableName) return { screenshotUrl: null, deployUrl: null };
  try {
    const res = await ddb.send(new GetCommand({
      TableName: tableName,
      Key: { task_id: taskId },
      ProjectionExpression: 'screenshot_url, screenshot_preview_url',
      ConsistentRead: true,
    }));
    const item = res.Item as { screenshot_url?: string; screenshot_preview_url?: string } | undefined;
    return {
      screenshotUrl: typeof item?.screenshot_url === 'string' ? item.screenshot_url : null,
      deployUrl: typeof item?.screenshot_preview_url === 'string' ? item.screenshot_preview_url : null,
    };
  } catch (err) {
    logger.warn('[fanout/linear] screenshot re-read failed (non-fatal)', {
      task_id: taskId, error: err instanceof Error ? err.message : String(err),
    });
    return { screenshotUrl: null, deployUrl: null };
  }
}

/**
 * Persist the ``github_comment_id`` on the TaskRecord after a
 * successful POST (either the first-ever dispatch or a 404 re-POST
 * fallback). Subsequent PATCHes are no-ops on the TaskRecord because
 * there is no additional state to carry — per-comment concurrency
 * relies on DDB Stream ordering, not on a stored ETag.
 *
 * The ConditionExpression guards two races:
 *   1. ``attribute_exists(task_id)`` — a concurrent TTL eviction would
 *      otherwise create a zombie record with only this field.
 *   2. Comment-id overwrite guard — the write is only allowed if (a)
 *      no comment has ever been persisted for this task, or (b) the
 *      stored id matches the one the caller thought was there. Without
 *      this clause, a 404 → POST fallback racing a concurrent fanout
 *      invocation could overwrite a sibling's freshly-posted comment id
 *      with our own new id, silently orphaning the sibling's comment.
 *      Under the normal single-writer flow the guard is a no-op.
 *
 * The caller (``dispatchToGitHubComment``) decides how to react to
 * each failure mode: ConditionalCheckFailedException (task evicted or
 * sibling-writer won the race) is benign; any other error is a real
 * persistence bug that risks a duplicate comment on the next event
 * (logged at ERROR with a dedicated ``FANOUT_GITHUB_PERSIST_FAILED``
 * error_id so operators can alarm).
 *
 * NOTE for new channels: prefer ``saveDispatchMarker`` (below), which owns
 * the shared never-throw / benign-CCF classification. This function predates
 * it and keeps its established log event names (``persist_benign_evicted``
 * / ``persist_failed``) because operators may filter on them.
 */
async function saveCommentState(
  taskId: string,
  commentId: number,
  previousCommentId: number | undefined,
): Promise<void> {
  const tableName = process.env.TASK_TABLE_NAME;
  if (!tableName) return;
  const base = {
    TableName: tableName,
    Key: { task_id: taskId },
    UpdateExpression: 'SET github_comment_id = :cid',
  };
  if (previousCommentId === undefined) {
    // First-ever POST: require the field to be absent so a sibling
    // invocation that beat us cannot be silently overwritten.
    await ddb.send(new UpdateCommand({
      ...base,
      ExpressionAttributeValues: { ':cid': commentId },
      ConditionExpression: 'attribute_exists(task_id) AND attribute_not_exists(github_comment_id)',
    }));
  } else {
    // 404 re-POST fallback: require the stored id to match the one we
    // thought was there before racing to overwrite it.
    await ddb.send(new UpdateCommand({
      ...base,
      ExpressionAttributeValues: {
        ':cid': commentId,
        ':prev': previousCommentId,
      },
      ConditionExpression: 'attribute_exists(task_id) AND github_comment_id = :prev',
    }));
  }
}

/** Name of the AWS SDK v3 conditional-failure error. Checking ``name``
 *  rather than ``instanceof`` keeps the check decoupled from the
 *  specific SDK client class the DocumentClient wraps. */
const CONDITIONAL_CHECK_FAILED = 'ConditionalCheckFailedException';

/**
 * Shared post-once / dedup marker writer for channel dispatchers, called AFTER a
 * successful external post to record that it happened so a later event/retry
 * skips it. It does NOT gate the post (the post already occurred by the time this
 * runs); it is best-effort dedup, not a claim.
 *
 * Load-bearing invariant: a successful external post must NEVER turn into a batch
 * retry because the marker write failed (the retry IS the duplicate the marker
 * exists to prevent). So this helper never throws — it classifies the failure and
 * returns:
 *
 *   - ConditionalCheckFailedException → benign INFO (TTL eviction, or a concurrent
 *     invocation already wrote the marker — both posts may exist; cosmetic).
 *   - anything else → ERROR with the channel's ``error_id`` so operators can alarm
 *     on "marker unwritten → next event/retry may duplicate" distinctly.
 *
 * KNOWN GAP: because the marker is written after the post, two
 * concurrent invocations — or a successful post whose marker write is throttled,
 * then a sibling-channel partial-batch retry — can each post once. Closing this
 * needs a claim-BEFORE-post protocol with release-on-retryable-failure (else a
 * retryable post failure would strand the marker and DROP the comment); tracked
 * as a fan-out-wide idempotency change, not done here. Impact: a rare duplicate
 * courtesy/status comment, never a lost one.
 */
async function saveDispatchMarker(opts: {
  readonly taskId: string;
  readonly updateExpression: string;
  readonly conditionExpression: string;
  readonly values: Record<string, unknown>;
  readonly channel: string;
  readonly errorId: string;
  readonly logContext?: Record<string, unknown>;
}): Promise<void> {
  const tableName = process.env.TASK_TABLE_NAME;
  if (!tableName) return;
  try {
    await ddb.send(new UpdateCommand({
      TableName: tableName,
      Key: { task_id: opts.taskId },
      UpdateExpression: opts.updateExpression,
      ExpressionAttributeValues: opts.values,
      ConditionExpression: opts.conditionExpression,
    }));
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === CONDITIONAL_CHECK_FAILED) {
      logger.info(`[fanout/${opts.channel}] marker condition failed — benign (eviction or sibling race)`, {
        event: `fanout.${opts.channel}.marker_condition_failed`,
        task_id: opts.taskId,
        ...opts.logContext,
      });
      return;
    }
    logger.error(`[fanout/${opts.channel}] marker persist failed — next event/retry may duplicate`, {
      event: `fanout.${opts.channel}.marker_persist_failed`,
      error_id: opts.errorId,
      task_id: opts.taskId,
      error_name: name,
      error: err instanceof Error ? err.message : String(err),
      ...opts.logContext,
    });
  }
}

/**
 * Persist the post-once marker after a successful Linear final-status
 * comment (see ``dispatchToLinear``). Linear has no comment-edit API, so
 * the marker is what makes the post idempotent across partial-batch
 * retries.
 */
async function saveLinearCommentState(taskId: string, eventId: string): Promise<void> {
  await saveDispatchMarker({
    taskId,
    updateExpression: 'SET linear_final_comment_event_id = :eid',
    conditionExpression: 'attribute_exists(task_id) AND attribute_not_exists(linear_final_comment_event_id)',
    values: { ':eid': eventId },
    channel: 'linear',
    errorId: 'FANOUT_LINEAR_PERSIST_FAILED',
    logContext: { event_id: eventId },
  });
}

/**
 * Persist the post-once marker after a successful first-run Linear "PR opened"
 * courtesy comment (ADR-016 P4.5). The pr_created analogue of
 * ``saveLinearCommentState`` — a distinct attribute so the PR-opened and
 * terminal comments are independently idempotent.
 */
async function saveLinearPrCommentState(taskId: string, eventId: string): Promise<void> {
  await saveDispatchMarker({
    taskId,
    updateExpression: 'SET linear_pr_comment_event_id = :eid',
    conditionExpression: 'attribute_exists(task_id) AND attribute_not_exists(linear_pr_comment_event_id)',
    values: { ':eid': eventId },
    channel: 'linear',
    errorId: 'FANOUT_LINEAR_PR_PERSIST_FAILED',
    logContext: { event_id: eventId },
  });
}

/** Persist the post-once marker after the PR link is attached to a Linear agent session. */
async function saveLinearSessionPrLinkState(taskId: string, eventId: string): Promise<void> {
  await saveDispatchMarker({
    taskId,
    updateExpression: 'SET linear_session_pr_link_event_id = :eid',
    conditionExpression: 'attribute_exists(task_id) AND attribute_not_exists(linear_session_pr_link_event_id)',
    values: { ':eid': eventId },
    channel: 'linear',
    errorId: 'FANOUT_LINEAR_SESSION_LINK_PERSIST_FAILED',
    logContext: { event_id: eventId },
  });
}

/**
 * Persist the post-once marker after a successful ordinary Jira final-status
 * comment (see ``dispatchToJira``). Iteration comments are edited in place and
 * use the shared terminal-reply claim instead.
 */
async function saveJiraCommentState(taskId: string, eventId: string): Promise<void> {
  await saveDispatchMarker({
    taskId,
    updateExpression: 'SET jira_final_comment_event_id = :eid',
    conditionExpression: 'attribute_exists(task_id) AND attribute_not_exists(jira_final_comment_event_id)',
    values: { ':eid': eventId },
    channel: 'jira',
    errorId: 'FANOUT_JIRA_PERSIST_FAILED',
    logContext: { event_id: eventId },
  });
}

/**
 * Resolve the GitHub comment target for this task. Prefers ``pr_number``
 * (the design-intent surface for pr_iteration / pr_review tasks) and
 * falls back to ``issue_number``. Returns ``null`` if the task has
 * neither — new_task tasks submitted via the API (no webhook) have no
 * upstream surface to comment on.
 */
function resolveCommentTarget(task: TaskRecord): number | null {
  return task.pr_number ?? task.issue_number ?? null;
}

/**
 * The PR link to show for an event. The agent stores ``pr_url`` on the task
 * only with its terminal status, after it wrote the ``pr_created`` milestone,
 * so the task read made for that milestone often comes too early. The
 * milestone carries the URL itself, as its ``details`` text
 * (``agent/src/pipeline.py``), so that is the fallback.
 */
function prUrlFor(task: TaskRecord, event: FanOutEvent): string | null {
  if (task.pr_url) return task.pr_url;
  const details = event.metadata?.details;
  return effectiveEventType(event) === 'pr_created' && typeof details === 'string' && /^https:\/\/\S+$/.test(details)
    ? details
    : null;
}

/**
 * Resolve the GitHub token ARN for a task. Per-repo config wins; fall
 * back to the Lambda's platform default env var so freshly-onboarded
 * repos without an override still work.
 *
 * Error classification:
 *   - ``ResourceNotFoundException`` (RepoTable absent in dev) → fall
 *     back to the platform default silently.
 *   - ``AccessDeniedException`` → hard fail. An IAM misconfig means
 *     the dispatcher would use the wrong token for every repo, and
 *     silently falling back would mask the deployment bug.
 *   - Anything else (throttling, transient DDB errors, schema
 *     violations) → log at error and fall back so one flaky DDB
 *     invocation doesn't black-hole GitHub comments platform-wide.
 */
async function resolveTokenSecretArn(repo: string): Promise<string | null> {
  let repoConfig: Awaited<ReturnType<typeof loadRepoConfig>> = null;
  try {
    repoConfig = await loadRepoConfig(repo);
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'AccessDeniedException') {
      // Hard fail — IAM deny means every task in this deploy would
      // silently fall back to the platform default, hiding the bug.
      throw err;
    }
    if (name === 'ResourceNotFoundException') {
      logger.info('[fanout/github] RepoTable not present — using platform default token', {
        event: 'fanout.github.repo_table_absent',
        repo,
      });
    } else {
      logger.error('[fanout/github] loadRepoConfig transient error — falling back to platform token', {
        event: 'fanout.github.repo_config_failed',
        error_id: 'FANOUT_REPO_CONFIG_FAILED',
        repo,
        error_name: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return repoConfig?.github_token_secret_arn
    ?? process.env.GITHUB_TOKEN_SECRET_ARN
    ?? null;
}

async function dispatchToGitHubComment(event: FanOutEvent): Promise<void> {
  const task = await loadTaskForComment(event.task_id);
  if (!task) {
    logger.warn('[fanout/github] task not found — skipping comment', {
      event: 'fanout.github.task_missing',
      task_id: event.task_id,
    });
    return;
  }

  // A repo-less workflow has no GitHub repo to comment on —
  // skip the GitHub channel entirely. (resolveCommentTarget would also return
  // null below, but guarding on repo first narrows the type for upsertParams.)
  if (!task.repo) {
    logger.info('[fanout/github] repo-less task — skipping GitHub channel', {
      event: 'fanout.github.no_repo',
      task_id: event.task_id,
    });
    return;
  }

  const targetNumber = resolveCommentTarget(task);
  if (targetNumber === null) {
    // No issue / PR to comment on (API-submitted new_task with only a
    // task_description). Skip silently at debug level.
    logger.info('[fanout/github] no issue/pr target for task — skipping', {
      event: 'fanout.github.no_target',
      task_id: event.task_id,
    });
    return;
  }

  const tokenArn = await resolveTokenSecretArn(task.repo);
  if (!tokenArn) {
    logger.warn('[fanout/github] no GitHub token ARN configured — skipping', {
      event: 'fanout.github.no_token_arn',
      task_id: event.task_id,
      repo: task.repo,
    });
    return;
  }

  let token: string;
  try {
    token = await resolveGitHubToken(tokenArn);
  } catch (err) {
    logger.warn('[fanout/github] token resolution failed — skipping', {
      event: 'fanout.github.token_resolve_failed',
      task_id: event.task_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  // Render the effective event type so comment bodies read
  // ``pr_created`` / ``nudge_acknowledged`` rather than the wrapper
  // ``agent_milestone``. Matches the watch CLI's rendering of these
  // milestones (``cli/src/commands/watch.ts``).
  const renderedEventType = effectiveEventType(event);
  const body = renderCommentBody({
    taskId: task.task_id,
    status: task.status,
    repo: task.repo,
    latestEventType: renderedEventType,
    latestEventAt: event.timestamp,
    prUrl: prUrlFor(task, event),
    // The agent stores these fields as DynamoDB strings (see
    // ``shared/numeric.ts``). Without coercion
    // ``costUsd.toFixed(4)`` throws ``TypeError`` and the dispatcher
    // is rejected for every terminal event.
    durationS: coerceNumericOrNull(
      task.duration_s,
      { field: 'duration_s', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
    costUsd: coerceNumericOrNull(
      task.cost_usd,
      { field: 'cost_usd', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
  });

  const upsertParams = {
    repo: task.repo,
    issueOrPrNumber: targetNumber,
    body,
    token,
    existingCommentId: task.github_comment_id,
  };

  let result;
  try {
    result = await upsertTaskComment(upsertParams);
  } catch (err) {
    // On 401 we treat the cached token as stale (rotation / expiry),
    // evict the cache, and retry exactly once. A cold token fetch is
    // cheap (one Secrets Manager call) and this self-heals the common
    // rotation case without operator intervention. Identify by duck-
    // typing on ``name`` + ``httpStatus`` rather than ``instanceof`` so
    // downstream callers (and tests that mock the module) can throw
    // a compatible shape without being the exact same class instance.
    const isGhErr = err instanceof Error && err.name === 'GitHubCommentError';
    const httpStatus = (err as { httpStatus?: unknown }).httpStatus;
    if (isGhErr && httpStatus === 401) {
      logger.warn('[fanout/github] 401 from GitHub — evicting token cache and retrying once', {
        event: 'fanout.github.token_stale_retry',
        task_id: event.task_id,
        token_arn: tokenArn,
      });
      clearTokenCache();
      const freshToken = await resolveGitHubToken(tokenArn);
      try {
        result = await upsertTaskComment({ ...upsertParams, token: freshToken });
      } catch (retryErr) {
        // The freshly read token is refused as well, so it is expired or
        // revoked: redelivering the record cannot change that. Channel-
        // terminal like the 4xx answers below; anything else is rethrown.
        if (
          !(retryErr instanceof Error)
          || retryErr.name !== 'GitHubCommentError'
          || (retryErr as { httpStatus?: unknown }).httpStatus !== 401
        ) {
          throw retryErr;
        }
        logger.warn('[fanout/github] 401 from GitHub with a fresh token too — swallowing per channel policy', {
          event: 'fanout.github.api_error',
          task_id: event.task_id,
          event_id: event.event_id,
          http_status: 401,
          token_arn: tokenArn,
          error: retryErr.message,
        });
        return;
      }
    } else if (
      isGhErr
      && typeof httpStatus === 'number'
      && httpStatus >= 400
      && httpStatus < 500
      // 403 (most often "API rate limit exceeded" on GitHub) and 429
      // ("Too Many Requests") are 4xx but **transient** — retrying
      // after the rate-limit window opens fixes them. Carving them
      // out here keeps a reconciliation wave from permanently
      // dropping every GitHub comment under the swallow path. The
      // batch retry pumps the backoff naturally; if it never clears,
      // the record DLQs after retryAttempts.
      && httpStatus !== 403
      && httpStatus !== 429
    ) {
      // Channel-terminal: a 4xx from GitHub (excluding the handled 401
      // rotation path, the 404 re-POST handled inside
      // ``upsertTaskComment``, and the 403/429 rate-limit carve-out
      // above) means the request itself is malformed or the resource
      // is gone — retrying will not change the outcome. Swallow the
      // rejection so this router does not push the
      // record into ``batchItemFailures`` and burn Lambda retries.
      // Log a dedicated warn so operators can alarm distinctly from
      // the retryable infra path.
      logger.warn('[fanout/github] terminal 4xx from GitHub — swallowing per channel policy', {
        event: 'fanout.github.api_error',
        task_id: event.task_id,
        event_id: event.event_id,
        http_status: httpStatus,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    } else {
      throw err;
    }
  }

  // Only the upserts that POSTed (either first-ever or 404 re-POST
  // fallback) have new state to persist. Steady-state PATCHes reuse
  // the same ``github_comment_id``, and we no longer track an ETag
  // since GitHub's PATCH endpoint doesn't honor ``If-Match``
  // (concurrency is handled upstream by DDB Stream ordering; see
  // ``shared/github-comment.ts`` file header).
  if (result.created) {
    try {
      await saveCommentState(task.task_id, result.commentId, task.github_comment_id);
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      if (errName === CONDITIONAL_CHECK_FAILED) {
        // Benign: either the task was TTL-evicted between our GetItem
        // and this UpdateItem (subsequent events for this task will
        // also GetItem-miss and skip), or a sibling fanout invocation
        // that raced us already wrote a comment id (our comment
        // survives as an orphan with the bgagent marker, safe to
        // reconcile offline). Either way no duplicate-comment-runaway
        // risk to chase here.
        logger.info('[fanout/github] saveCommentState condition failed — benign (eviction or sibling race)', {
          event: 'fanout.github.persist_benign_evicted',
          task_id: task.task_id,
        });
      } else {
        // Non-conditional failure (DDB throttling, IAM deny, etc.) is a
        // real persistence bug: the comment WAS posted but its id is
        // not on the TaskRecord. The next event will POST a second
        // comment instead of PATCHing. Log at ERROR with an error_id so
        // operators can alarm on persistent GitHub dispatch failures
        // distinctly from the generic dispatcher-rejected stream.
        logger.error('[fanout/github] saveCommentState failed — next event may duplicate comment', {
          event: 'fanout.github.persist_failed',
          error_id: 'FANOUT_GITHUB_PERSIST_FAILED',
          task_id: task.task_id,
          comment_id: result.commentId,
          created: result.created,
          error_name: errName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  logger.info('[fanout/github] comment dispatched', {
    event: 'fanout.github.dispatched',
    task_id: task.task_id,
    comment_id: result.commentId,
    created: result.created,
    event_type: event.event_type,
    effective_event_type: renderedEventType,
  });
}

async function dispatchToEmail(event: FanOutEvent): Promise<void> {
  logger.info('[fanout/email] would send', {
    event: 'fanout.email.dispatch_stub',
    task_id: event.task_id,
    event_type: event.event_type,
    effective_event_type: effectiveEventType(event),
  });
}

/**
 * Render the first-run "PR opened" courtesy comment (ADR-016 P4.5). Kept short
 * — the 🔗 prefix is in the self-trigger guard's bot-comment markers so it never
 * re-triggers ABCA, and the terminal comment carries the authoritative outcome.
 */
export function renderLinearPrOpenedComment(prUrl: string, prNumber: number | null): string {
  const ref = prNumber != null ? `PR #${prNumber}` : 'a pull request';
  return `🔗 Opened ${ref}: ${prUrl}`;
}

/**
 * Render the Linear final-status comment body. Inputs are already
 * coerced to native types by the caller; this function only formats.
 *
 * ``prUrl``, when present, renders on ALL frames — the ✅ success frame as much
 * as the ⚠️ shipped-but-stopped one. The completion comment is the terminal,
 * platform-owned surface, so it must carry the PR link authoritatively rather
 * than assume the agent's own "PR opened" comment did (it does not always fire
 * — see the render note below). Only the framing/header flips on the outcome.
 *
 * The framing flips between three outcomes based on `(eventType, prUrl)`:
 *
 *   1. ``task_completed``                        → ✅ "Task completed"
 *   2. any non-completed terminal event WITH PR  → ⚠️ "Shipped a PR but stopped early"
 *      (the motivating case is hitting the max-turns cap after opening a PR,
 *      but the same framing applies to any terminal failure — budget cap,
 *      agent crash, etc. — that managed to ship a PR before stopping)
 *   3. any non-completed terminal event NO PR    → ❌ "Task <subtype>" + classifier title
 *
 * The ⚠️ frame appends the classifier title when one is available so the
 * requester sees both outcomes (the PR shipped, AND the reason it
 * stopped — e.g. "Hit max-turns cap").
 *
 * Cost / turns / duration appear as a subtitle line. Missing values
 * (e.g. failure before the agent emitted any tokens) render as `—`.
 */
export function renderLinearFinalStatusComment(args: {
  eventType: string;
  prUrl: string | null;
  costUsd: number | null;
  turns: number | null;
  maxTurns: number | null;
  durationS: number | null;
  taskId: string;
  errorTitle: string | null;
  /**
   * Clarify-before-spend: the agent judged the request too ambiguous to
   * implement and asked a question instead of guessing — no PR, no charge for a
   * guess. When true, render the answer text as a 💬 question rather than a ✅.
   */
  needsInput?: boolean;
  /** The agent's clarifying question (surfaced verbatim when needsInput). */
  answerText?: string | null;
}): string {
  const isCompleted = args.eventType === 'task_completed';
  const shippedDespiteFailure = !isCompleted && args.prUrl != null;

  // Clarify-and-hold: the deliverable is a question, so the whole comment is
  // just that question under a 💬 header — no cost/turns subtitle (it reads like
  // a person asking), no ❌ (nothing failed), no PR line (there isn't one).
  if (args.needsInput) {
    const question = (args.answerText ?? '').trim();
    const lines = ['💬 **A quick question before I start**', ''];
    lines.push(question || 'Could you share a bit more detail so I build the right thing?');
    lines.push('', 'Reply with the details and I\'ll get going.', '', `_task ${args.taskId}_`);
    return lines.join('\n');
  }

  let header: string;
  if (isCompleted) {
    header = '✅ **Task completed**';
  } else if (shippedDespiteFailure) {
    // Append the classifier title (when known) so the requester sees
    // *why* the agent stopped, not just that it shipped a PR. For a
    // max-turns stop this renders "...stopped early — Hit max-turns cap".
    const reason = args.errorTitle ? ` — ${args.errorTitle}` : '';
    header = `⚠️ **Shipped a PR but stopped early${reason}** — review and decide if more work is needed`;
  } else {
    const reason = args.errorTitle ? `: ${args.errorTitle}` : '';
    header = `❌ **Task ${args.eventType.replace(/^task_/, '').replace(/_/g, ' ')}${reason}**`;
  }

  const costStr = args.costUsd != null ? `$${args.costUsd.toFixed(2)}` : '—';
  const turnsStr = args.turns != null
    ? `${args.turns}${args.maxTurns != null ? ` / ${args.maxTurns}` : ''}`
    : '—';
  const durationStr = args.durationS != null
    ? formatDuration(args.durationS)
    : '—';

  const lines: string[] = [
    header,
    '',
    `cost: ${costStr} • turns: ${turnsStr} • duration: ${durationStr}`,
  ];
  // Render the PR URL whenever the task produced one — on BOTH the ✅ success and
  // the ⚠️ "shipped a PR but stopped early" paths. The prior code rendered it only
  // on ⚠️, on the assumption that "on ✅ the agent's own step-2 'PR opened' comment
  // reliably carries the link, so duplicating it is noise." That assumption FAILS
  // when the agent skips its PR-opened comment — observed in practice, where a
  // task opened a PR (pr_url on the record) but posted no
  // PR-opened comment, so the ✅ completion comment omitted it and the link was
  // LOST entirely. The completion comment is the terminal, platform-owned surface;
  // rendering pr_url here guarantees the link is never lost, and a duplicate with
  // the agent's own comment is far cheaper than a missing PR. (Duplicate terminal
  // comments can't spam because the CALLER, `dispatchToLinear`, posts this body at
  // most once per task via the `linear_final_comment_event_id` idempotency marker
  // — this formatter is pure and enforces nothing; a future caller on a
  // non-idempotent path would need its own guard.)
  if (args.prUrl) {
    lines.push('', `PR: ${args.prUrl}`);
  }
  lines.push('', `_task ${args.taskId}_`);
  return lines.join('\n');
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

/** The Linear issue comment for an approval event: a request waiting for a decision, the decision, a timeout or a stranded wait. */
async function dispatchLinearApprovalNotice(
  event: FanOutEvent,
  task: TaskRecord,
  effectiveType: string,
  approvalsTable: string | undefined,
  workspaceId: string,
  issueId: string,
  registryTableName: string,
): Promise<void> {
  if (!approvalsTable) {
    logger.warn('[fanout/linear] approval notice skipped: TASK_APPROVALS_TABLE_NAME unset', {
      event: 'fanout.linear.approval_unconfigured', task_id: event.task_id,
    });
    return;
  }
  // The notice compares the task's live gate with the saved row, so read the
  // task consistently: a stale read would silently drop a real request.
  const liveTask = (await ddb.send(new GetCommand({
    TableName: process.env.TASK_TABLE_NAME, Key: { task_id: task.task_id }, ConsistentRead: true,
  }))).Item as TaskRecord | undefined;
  if (!liveTask) return;
  const notification = await loadApprovalNotification(ddb, liveTask, effectiveType, event.metadata ?? {}, 'linear');
  if (!notification) return;
  const thread: LinearApprovalThread = {
    workspaceId, issueId, taskId: task.task_id, requestId: notification.requestId, userId: notification.userId,
  };
  const ctx = { linearWorkspaceId: workspaceId, registryTableName };
  const body = approvalNotificationMarkdown(notification);
  // Retention follows the saved closure even if Linear cannot take the notice.
  if (effectiveType !== 'approval_requested') await closeLinearApprovalThread(ddb, approvalsTable, thread);
  const result = effectiveType === 'approval_requested'
    ? await postIdentifiedComment(ctx, { id: await saveLinearApprovalThread(ddb, approvalsTable, thread), issueId, body })
    : await postIssueComment(ctx, issueId, body);
  if (!result.ok) {
    logger.warn('Linear approval notification failed', {
      event: 'fanout.linear.approval_post_failed',
      task_id: task.task_id,
      request_id: notification.requestId,
      retryable: result.retryable,
    });
    if (result.retryable) throw new Error('Retryable Linear approval notification failure');
    return;
  }
  await markApprovalNotificationDelivered(ddb, notification);
  logger.info('Linear approval notification delivered', {
    event: 'fanout.linear.approval_dispatched', task_id: task.task_id, request_id: notification.requestId,
  });
}

/** A task that ends while waiting for approval: start the retention of its Linear reply thread. */
async function closeEndedApprovalThread(
  event: FanOutEvent,
  task: TaskRecord,
  approvalsTable: string | undefined,
  workspaceId: string,
  issueId: string,
): Promise<void> {
  if (approvalsTable && task.awaiting_approval_request_id
    && (TERMINAL_EVENT_TYPES as readonly string[]).includes(event.event_type)) {
    await closeLinearApprovalThread(ddb, approvalsTable, {
      workspaceId,
      issueId,
      taskId: task.task_id,
      requestId: task.awaiting_approval_request_id,
      userId: task.user_id,
    });
  }
}

/**
 * Linear dispatcher — posts a deterministic final-status comment when a
 * Linear-origin task reaches a terminal event. Mirrors Slack's structural
 * shape (channel_source gate, best-effort, single error-isolation point):
 *
 *   1. Load TaskRecord. Skip if missing (TTL eviction race).
 *   2. Gate on ``channel_source === 'linear'`` so non-Linear tasks
 *      short-circuit after one DDB Get.
 *   3. Read ``linear_issue_id`` + ``linear_workspace_id`` from
 *      ``channel_metadata``. Skip if either is missing — defensive,
 *      shouldn't happen for properly-admitted Linear tasks.
 *   4. Render the comment + post via the existing ``postIssueComment``
 *      helper, which never throws and classifies failures as
 *      retryable (network, timeout, 5xx/429) or terminal (auth,
 *      GraphQL errors, unresolvable token).
 *
 * Failure handling: terminal failures log-and-resolve — retrying won't
 * fix a revoked workspace or a bad issue id, and burning Lambda
 * retries on them would only delay sibling channels. Retryable
 * failures THROW so ``routeEvent`` records an infra rejection and the
 * record lands in ``batchItemFailures`` for a Lambda retry — without
 * this, a 30-second Linear blip permanently loses the final-status
 * comment, which for the agent-crash case is the user's only
 * completion signal. The retry is idempotent: the post-once marker
 * below is persisted only after a successful post, so a re-run either
 * posts the missing comment or short-circuits on the marker.
 */
async function dispatchToLinear(event: FanOutEvent): Promise<void> {
  const registryTableName = process.env.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME;
  if (!registryTableName) {
    // WARN with error_id so this is alarmable. The Linear comment is
    // the *only* completion signal for the agent-crash case, so a
    // misconfigured env var would silently drop every Linear-origin
    // task's metrics — exactly the gap this dispatcher was built to
    // close. The GitHub dispatcher uses the same WARN+error_id pattern
    // for its missing-env path.
    logger.warn('[fanout/linear] LINEAR_WORKSPACE_REGISTRY_TABLE_NAME not set — skipping', {
      event: 'fanout.linear.missing_env',
      error_id: 'FANOUT_LINEAR_MISSING_ENV',
      task_id: event.task_id,
    });
    return;
  }

  // Session-progress events (per-turn, tool calls, …) reach this dispatcher for
  // EVERY task once the session flag is on. Decide from memory before paying a
  // task read: a task known not to be a session task has nothing to show, and a
  // session task's text-less turn inside its keep-alive window has nothing to post.
  const progressOnly = LINEAR_SESSION_PROGRESS_EVENTS.has(effectiveEventType(event));
  if (progressOnly && progressCanSkipTaskRead(event)) return;

  const task = await loadTaskForComment(event.task_id);
  // Only a row that was actually read says what kind of task this is: a miss
  // (not replicated yet, a transient read) must not switch its keep-alive off.
  if (progressOnly && task) rememberHeartbeatTask(event.task_id, task);
  if (!task) {
    logger.warn('[fanout/linear] task not found — skipping comment', {
      event: 'fanout.linear.task_missing',
      task_id: event.task_id,
    });
    return;
  }

  // channel_source gate — short-circuit non-Linear tasks. Same shape
  // Slack uses to keep the GitHub edit-in-place comment from racing
  // against the platform-side Linear comment when channel_source is
  // 'github'/'slack'/'api'.
  if (task.channel_source !== 'linear') {
    return;
  }

  const issueId = task.channel_metadata?.linear_issue_id;
  const workspaceId = task.channel_metadata?.linear_workspace_id;
  if (!issueId || !workspaceId) {
    logger.warn('[fanout/linear] task missing linear_issue_id or linear_workspace_id — skipping', {
      event: 'fanout.linear.metadata_missing',
      task_id: event.task_id,
      has_issue_id: Boolean(issueId),
      has_workspace_id: Boolean(workspaceId),
    });
    return;
  }

  // Agent-session tasks (ADR-018 Phase 2) report through typed activities in
  // their Linear session instead of issue comments — Linear renders the
  // session's final `response` as the thread comment itself.
  const agentSessionId = task.channel_metadata?.linear_agent_session_id;
  if (agentSessionId) {
    await dispatchToLinearAgentSession(event, task, agentSessionId, {
      linearWorkspaceId: workspaceId,
      registryTableName,
    });
    return;
  }
  // Session progress only matters to session tasks. (The comment path below would
  // otherwise read any `agent_milestone` as the PR milestone.)
  if (progressOnly) return;

  const approvalsTable = process.env.TASK_APPROVALS_TABLE_NAME;
  const effectiveType = effectiveEventType(event);
  if (isApprovalNotification(effectiveType)) {
    await dispatchLinearApprovalNotice(event, task, effectiveType, approvalsTable, workspaceId, issueId, registryTableName);
    return;
  }
  await closeEndedApprovalThread(event, task, approvalsTable, workspaceId, issueId);

  // Iteration-UX: this task is a comment-iteration when it carries a maturing
  // reply id (set at trigger time). For those, the progress + terminal status
  // lives in that ONE edited reply, NOT in fresh top-level comments.
  const iterationReplyId = task.channel_metadata?.iteration_reply_comment_id;
  const triggerCommentId = task.channel_metadata?.trigger_comment_id;
  const isIteration = Boolean(triggerCommentId);

  // pr_created milestone:
  //   * iteration → mature the threaded reply to "🔄 Working".
  //   * first-run (non-iteration) → post the "🔗 PR opened" courtesy comment.
  //     This replaces the agent's old step-2 `mcp__linear-server__save_comment`
  //     (ADR-016 P4.5): the agent has no Linear MCP, so the platform posts it.
  //     Post-once via `linear_pr_comment_event_id` so a pr_created redelivery
  //     (or a sibling channel's infra-rejection re-run) doesn't duplicate it.
  if (event.event_type === 'agent_milestone') {
    if (isIteration && iterationReplyId && triggerCommentId) {
      // Do NOT overwrite a reply that has already settled. This handler runs off
      // the TaskEvents stream, so a milestone can be DELIVERED after the task
      // went terminal — and then this progress text ("Working…") lands on top of
      // the terminal "✅ Updated", leaving the reply contradicting both the
      // trigger comment's ✅ reaction and reality (observed in practice with one
      // second between each step: the settle, then this edit, then a stale
      // milestone dispatch). The terminal writer stamps ``ack_replied_at`` before it
      // renders, so that marker is the ordering signal; a progress edit is
      // strictly less important than the outcome, so it yields.
      if (await terminalReplyAlreadyClaimed(task.task_id)) {
        logger.info('[fanout/linear] skipping a progress edit — the reply already settled', {
          event: 'fanout.linear.progress_after_settle',
          task_id: task.task_id,
        });
        return;
      }
      await upsertThreadedReply(
        { linearWorkspaceId: workspaceId, registryTableName },
        issueId,
        triggerCommentId,
        renderMaturingReply({
          state: 'working',
          ...(typeof task.pr_number === 'number' && { prNumber: task.pr_number }),
        }),
        iterationReplyId,
        // Second layer: the record check above can't see a settle that stamped
        // its marker but hasn't rendered yet (several reads separate the two), so
        // also refuse at the surface if the body already shows an outcome.
        { skipIfSettled: true },
      );
      return;
    }
    // First-run PR-opened comment. Skip if we've already posted it, or if
    // neither the task nor the milestone gives a PR URL (nothing to link).
    const prUrl = prUrlFor(task, event);
    if (task.linear_pr_comment_event_id || !prUrl) return;
    const prBody = renderLinearPrOpenedComment(prUrl, task.pr_number ?? null);
    const prResult = await postIssueComment(
      { linearWorkspaceId: workspaceId, registryTableName },
      issueId,
      prBody,
    );
    if (prResult.ok) {
      logger.info('[fanout/linear] PR-opened comment dispatched', {
        event: 'fanout.linear.pr_comment_dispatched',
        task_id: task.task_id,
        issue_id: issueId,
      });
      await saveLinearPrCommentState(task.task_id, event.event_id);
    } else {
      logger.warn('[fanout/linear] PR-opened comment post failed', {
        event: 'fanout.linear.pr_comment_failed',
        error_id: 'FANOUT_LINEAR_PR_COMMENT_FAILED',
        task_id: task.task_id,
        issue_id: issueId,
        retryable: prResult.retryable,
      });
      if (prResult.retryable) {
        // Mirror the terminal path: escalate a TRANSIENT failure (500/429/network)
        // to routeEvent's Promise.allSettled so the record enters batchItemFailures
        // and Lambda retries. Safe because the post-once marker was NOT persisted —
        // the retry re-posts, or short-circuits on the marker if a concurrent run
        // won. Terminal failures (auth, bad issue id) stay log-only — a retry can't
        // fix them and would burn the event-source's bounded retryAttempts.
        throw new Error(
          `[fanout/linear] transient Linear PR-opened post failure for task ${task.task_id} — escalating for batch retry`,
        );
      }
    }
    return; // milestones never post the terminal status comment
  }

  // Idempotency across partial-batch retries: Linear has no comment
  // edit API, so a re-run of this dispatcher (e.g. a sibling channel's
  // infra rejection pushed the whole stream record into
  // ``batchItemFailures``) would post a duplicate final-status comment.
  // The marker is persisted after the first successful post below.
  if (task.linear_final_comment_event_id) {
    logger.info('[fanout/linear] final comment already posted — skipping (idempotent retry)', {
      event: 'fanout.linear.already_posted',
      task_id: task.task_id,
      posted_event_id: task.linear_final_comment_event_id,
      event_id: event.event_id,
    });
    return;
  }

  // Iteration-UX: an iteration's outcome + cost goes into the matured threaded
  // reply (below), NOT a fresh top-level "Task completed" comment — that
  // top-level comment is the clutter we're removing. Only the FIRST task (and
  // any non-iteration Linear task) posts the headline top-level status comment.
  if (!isIteration) {
    const body = renderLinearFinalStatusComment(linearFinalStatusArgs(task, event));

    const postResult = await postIssueComment(
      { linearWorkspaceId: workspaceId, registryTableName },
      issueId,
      body,
    );

    // Split the success / failure path so post-failure can be alarmed
    // distinctly. The underlying linear-feedback.ts path already WARNs
    // on the specific failure reason (auth, network, etc.); this
    // backstop ensures a steady drip of post-failures shows up in the
    // dispatcher's own log channel for cross-channel alarms.
    if (postResult.ok) {
      logger.info('[fanout/linear] comment dispatched', {
        event: 'fanout.linear.dispatched',
        task_id: task.task_id,
        issue_id: issueId,
        event_type: event.event_type,
        posted: true,
      });
      await saveLinearCommentState(task.task_id, event.event_id);
    } else {
      logger.warn('[fanout/linear] postIssueComment failed — Linear API path failed', {
        event: 'fanout.linear.post_failed',
        error_id: 'FANOUT_LINEAR_POST_FAILED',
        task_id: task.task_id,
        issue_id: issueId,
        event_type: event.event_type,
        posted: false,
        retryable: postResult.retryable,
      });
      if (postResult.retryable) {
      // Escalate to routeEvent's Promise.allSettled so the record
      // enters batchItemFailures and Lambda retries. Safe because the
      // marker above was NOT persisted — the retry posts the missing
      // comment or, if a concurrent run won, short-circuits on the
      // marker. Terminal failures stay log-only: a retry cannot fix
      // them and would burn the event-source's bounded retryAttempts.
        throw new Error(
          `[fanout/linear] transient Linear post failure for task ${task.task_id} — escalating for batch retry`,
        );
      }
    }
  } // end if (!isIteration) — top-level headline status comment

  // Iteration-UX: a STANDALONE comment-triggered iteration (carries
  // trigger_comment_id but NOT orchestration_iteration — those get the
  // reconciler's reply) closes the human's @bgagent conversation by MATURING the
  // threaded reply (👀→✅/💬 + cost + running total) it posted at trigger time.
  // Orchestration iterations are settled by the reconciler instead (skipped here
  // via the orchestration_iteration guard inside replyToStandaloneTrigger).
  await replyToStandaloneTrigger(event, task, registryTableName, workspaceId, issueId);
}

/**
 * What this container remembers about a task for the per-turn heartbeat:
 * whether it is an agent-session task at all (fixed at creation), and when its
 * keep-alive window was last claimed. Only ever used to SKIP work — the
 * conditional write in ``emitLinearSessionHeartbeat`` stays the throttle.
 */
interface HeartbeatTaskMemo {
  readonly sessionTask: boolean;
  readonly heartbeatAtMs: number;
}
const HEARTBEAT_MEMO_MAX_ENTRIES = 2000;
const heartbeatMemo = new Map<string, HeartbeatTaskMemo>();

/**
 * True when a session-progress event can be dropped without reading the task: the
 * task is known not to be a session task, or this is a turn with no text (a bare
 * keep-alive) inside the session's keep-alive window.
 */
function progressCanSkipTaskRead(event: FanOutEvent): boolean {
  const memo = heartbeatMemo.get(event.task_id);
  if (!memo) return false;
  if (!memo.sessionTask) return true;
  return event.event_type === LINEAR_SESSION_HEARTBEAT_EVENT
    && sessionProgressActivity(event.event_type, event.metadata) === null
    && heartbeatCanSkipTaskRead(event.task_id);
}

function heartbeatCanSkipTaskRead(taskId: string): boolean {
  const memo = heartbeatMemo.get(taskId);
  if (!memo) return false;
  return !memo.sessionTask || Date.now() - memo.heartbeatAtMs < LINEAR_SESSION_HEARTBEAT_INTERVAL_MS;
}

function rememberHeartbeatTask(taskId: string, task: TaskRecord, heartbeatAtMs?: number): void {
  // Bounded: a warm container sees many tasks. Dropping everything is fine —
  // a forgotten task costs one read to relearn.
  if (heartbeatMemo.size >= HEARTBEAT_MEMO_MAX_ENTRIES && !heartbeatMemo.has(taskId)) heartbeatMemo.clear();
  const recorded = task.linear_session_heartbeat_at ? Date.parse(task.linear_session_heartbeat_at) : 0;
  heartbeatMemo.set(taskId, {
    sessionTask: task.channel_source === 'linear' && Boolean(task.channel_metadata?.linear_agent_session_id),
    heartbeatAtMs: heartbeatAtMs ?? (Number.isFinite(recorded) ? recorded : 0),
  });
}

/** Test seam: forget what this container learned about tasks' heartbeats. */
export function resetLinearHeartbeatMemoForTests(): void {
  heartbeatMemo.clear();
}

/**
 * Minimum gap between keep-alive activities. Linear marks a session `stale`
 * after 30 minutes without an activity; 10 minutes keeps a long run visibly
 * alive with ample margin for a slow turn, at ≤6 activities per hour.
 */
const LINEAR_SESSION_HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
/** Every event that settles a session task (the Linear default's terminal set). */
const LINEAR_SESSION_TERMINAL_EVENTS: ReadonlySet<string> = new Set([...TERMINAL_EVENT_TYPES, 'task_timed_out']);

/**
 * Agent-session dispatcher (ADR-018 Phase 2). Maps task progress onto the
 * session the task was started from:
 *
 *  - ``pr_created`` → the PR is attached to the session header
 *    (``addedExternalUrls``) and announced as an ``action``.
 *  - ``agent_turn`` → a throttled, ephemeral ``thought`` so a long run never
 *    lets the session go ``stale``.
 *  - terminal → one final activity carrying the same outcome / cost / turns /
 *    duration body as the comment channel: ``response`` on success or cancel,
 *    ``elicitation`` when the run held to ask a question, ``error`` otherwise.
 *
 * Idempotency reuses the comment channel's post-once markers (a session task
 * never posts those comments). Retryable Linear failures throw so the record
 * lands in ``batchItemFailures``, exactly like ``dispatchToLinear``; the
 * heartbeat is best-effort and never throws.
 */
async function dispatchToLinearAgentSession(
  event: FanOutEvent,
  task: TaskRecord,
  agentSessionId: string,
  ctx: LinearFeedbackContext,
): Promise<void> {
  const effective = effectiveEventType(event);
  if (isApprovalNotification(effective)) {
    await dispatchSessionApproval(event, task, agentSessionId, ctx);
    return;
  }
  await advanceSessionChecklist(event, task, agentSessionId, ctx);
  if (LINEAR_SESSION_PROGRESS_EVENTS.has(effective)) {
    const progress = sessionProgressActivity(effective, event.metadata);
    if (progress) {
      await emitLinearSessionProgress(event, task, agentSessionId, ctx, progress);
      return;
    }
    // A turn without text is still the keep-alive below.
    if (effective !== LINEAR_SESSION_HEARTBEAT_EVENT) return;
  }
  const isTerminalEvent = LINEAR_SESSION_TERMINAL_EVENTS.has(effective);
  if (effective !== 'pr_created' && effective !== LINEAR_SESSION_HEARTBEAT_EVENT && !isTerminalEvent) return;
  const logCtx = { task_id: task.task_id, linear_agent_session_id: agentSessionId, event_type: effective };

  if (effective === LINEAR_SESSION_HEARTBEAT_EVENT) {
    await emitLinearSessionHeartbeat(event, task, agentSessionId, ctx);
    return;
  }
  if (effective === 'task_cancelled' && event.metadata?.cancelled_via === SESSION_STOP_CANCELLED_VIA) {
    // The stop handler already posted "Stopped." — that IS the session's close.
    // Stamp the post-once marker so a later terminal event for the same task
    // (a reconciler `task_failed` / `task_stranded`, a second `task_cancelled`)
    // short-circuits below instead of posting a second closing activity.
    logger.info('[fanout/linear-session] cancel came from a session stop — confirmation already posted', logCtx);
    if (!task.linear_final_comment_event_id) await saveLinearCommentState(task.task_id, event.event_id);
    return;
  }
  // After a stop the session must stay quiet; the PR link still rides the final status.
  if (effective === 'pr_created'
    && (task.linear_pr_comment_event_id || !task.pr_url || task.status === TaskStatus.CANCELLED)) return;
  if (isTerminalEvent && task.linear_final_comment_event_id) {
    logger.info('[fanout/linear-session] final activity already emitted — skipping (idempotent retry)', logCtx);
    return;
  }

  const token = await resolveToken(ctx);
  if (!token) {
    logger.warn('[fanout/linear-session] no Linear token for workspace — skipping', {
      ...logCtx, error_id: 'FANOUT_LINEAR_SESSION_NO_TOKEN',
    });
    return;
  }

  let result: LinearPostResult;
  if (effective === 'pr_created') {
    const prUrl = task.pr_url!;
    const label = typeof task.pr_number === 'number' ? `Pull request #${task.pr_number}` : 'Pull request';
    // Own marker: `addedExternalUrls` appends, so repeating it on a retry of the
    // activity below would duplicate the header link, and a failed attach has
    // to be retried on its own.
    if (!task.linear_session_pr_link_event_id) {
      const link = await addAgentSessionExternalUrl(token, agentSessionId, { label, url: prUrl });
      if (link.ok) {
        await saveLinearSessionPrLinkState(task.task_id, event.event_id);
      } else {
        logger.warn('[fanout/linear-session] could not attach PR link to session', { ...logCtx, retryable: link.retryable });
        if (link.retryable) {
          throw new Error(
            `[fanout/linear-session] transient Linear PR-link failure for task ${task.task_id} — escalating for batch retry`,
          );
        }
      }
    }
    result = await emitAgentActivity(token, agentSessionId, {
      type: 'action', action: 'Opened pull request', parameter: prUrl,
    });
    if (result.ok) await saveLinearPrCommentState(task.task_id, event.event_id);
  } else {
    result = await emitAgentActivity(token, agentSessionId, linearSessionTerminalActivity(task, event));
    if (result.ok) {
      await saveLinearCommentState(task.task_id, event.event_id);
      // Only on success, as the agent's own move: a failed run's pull request is not ready for review.
      if (event.event_type === 'task_completed' && sessionOutcome(task, event) === 'pr') await moveSessionIssueToReview(task, ctx);
    }
  }

  if (result.ok) {
    logger.info('[fanout/linear-session] activity dispatched', logCtx);
    return;
  }
  logger.warn('[fanout/linear-session] activity emit failed', {
    ...logCtx, error_id: 'FANOUT_LINEAR_SESSION_EMIT_FAILED', retryable: result.retryable,
  });
  if (result.retryable) {
    // Same contract as dispatchToLinear: the marker was not persisted, so a
    // batch retry re-emits or short-circuits on a concurrent run's marker.
    throw new Error(
      `[fanout/linear-session] transient Linear activity failure for task ${task.task_id} — escalating for batch retry`,
    );
  }
}

/**
 * An approval notice in the task's session (#1066): a pending request is a choice with
 * Approve / Deny buttons, anything after it a note. Same loader as the comment channel,
 * so a delayed "please approve" for a request that is no longer open is never shown.
 * Retried through the batch like the comment channel's notice; the activity id is
 * derived from the notice, so a retry is the same activity.
 */
async function dispatchSessionApproval(
  event: FanOutEvent,
  task: TaskRecord,
  agentSessionId: string,
  ctx: LinearFeedbackContext,
): Promise<void> {
  const effective = effectiveEventType(event);
  const logCtx = { task_id: task.task_id, linear_agent_session_id: agentSessionId, event_type: effective };
  const approvalsTable = process.env.TASK_APPROVALS_TABLE_NAME;
  if (!approvalsTable) {
    logger.warn('[fanout/linear-session] approval notice skipped: TASK_APPROVALS_TABLE_NAME unset', logCtx);
    return;
  }
  // After the final response a new activity would reopen the session.
  if (task.linear_final_comment_event_id) return;
  // A decision made in the session already has its reply there.
  if (effective === 'approval_decision_recorded'
    && String(event.metadata?.decision_source ?? '').startsWith('["linear_session"')) return;
  const liveTask = (await ddb.send(new GetCommand({
    TableName: process.env.TASK_TABLE_NAME, Key: { task_id: task.task_id }, ConsistentRead: true,
  }))).Item as TaskRecord | undefined;
  if (!liveTask) return;
  const notification = await loadApprovalNotification(ddb, liveTask, effective, event.metadata ?? {}, 'linear_session');
  if (!notification) return;
  const token = await resolveToken(ctx);
  if (!token) {
    // The resolver also returns null when the secret cannot be read once. A request
    // that is never shown is denied when it times out, so it is retried; a note is not.
    logger.warn('[fanout/linear-session] approval notice: no workspace token', { ...logCtx, request_id: notification.requestId });
    if (effective === 'approval_requested') {
      throw new Error(`[fanout/linear-session] no Linear token for the approval request ${notification.requestId} of task ${task.task_id}`);
    }
    return;
  }
  const activity = sessionApprovalActivity(effective, notification);
  const result = await emitAgentActivity(token, agentSessionId, activity.content, {
    id: sessionApprovalNoticeId(effective, notification.requestId),
    ...(activity.signal && { signal: activity.signal, signalMetadata: activity.signalMetadata }),
  });
  if (!result.ok) {
    logger.warn('[fanout/linear-session] approval notice failed', { ...logCtx, retryable: result.retryable });
    if (result.retryable) throw new Error(`[fanout/linear-session] transient approval notice failure for task ${task.task_id}`);
    return;
  }
  await markApprovalNotificationDelivered(ddb, notification);
  logger.info('[fanout/linear-session] approval notice dispatched', { ...logCtx, request_id: notification.requestId });
}

/**
 * How a finished task reads in its session: a pull request to review (also one shipped
 * by a run that then stopped early), a question back, no change, a stop, or a failure.
 * A follow-up on an existing pull request carries its ``pr_url`` whether or not it
 * pushed, so ``code_changed === false`` is what says it changed nothing.
 */
function sessionOutcome(task: TaskRecord, event: FanOutEvent): SessionOutcome {
  if (event.event_type === 'task_completed') {
    if (task.code_changed === false) {
      // Same shape as the elicitation: no PR and no code change means the run asked a question.
      return task.pr_url ? 'no_change' : 'question';
    }
    return task.pr_url ? 'pr' : 'no_change';
  }
  if (event.event_type === 'task_cancelled') return 'cancelled';
  return task.pr_url ? 'pr' : 'failed';
}

/** ``#12`` from a pull request URL. */
function prLabel(prUrl: string | undefined): string | undefined {
  const n = prUrl?.match(/\/pull\/(\d+)/)?.[1];
  return n ? `#${n}` : undefined;
}

/**
 * Move the session's checklist (#1066). In-flight events move it forward only, with a
 * conditional write on ``linear_checklist_stage``; the terminal event completes it, or
 * cancels what was left. Best effort: the checklist is a view, never worth a batch retry.
 */
async function advanceSessionChecklist(
  event: FanOutEvent,
  task: TaskRecord,
  agentSessionId: string,
  ctx: LinearFeedbackContext,
): Promise<void> {
  const kind = checklistKind(task.resolved_workflow?.id);
  if (!kind || task.linear_final_comment_event_id) return;
  const effective = effectiveEventType(event);
  const recorded = task.linear_checklist_stage ?? 0;
  let state: ChecklistState;
  let ending: ChecklistEnding | undefined;
  if (LINEAR_SESSION_TERMINAL_EVENTS.has(effective)) {
    const outcome = sessionOutcome(task, event);
    if (outcome === 'question') {
      state = { stage: recorded, note: 'waiting on your answer' };
    } else {
      state = { stage: recorded, pr: prLabel(task.pr_url) };
      ending = outcome === 'pr' && event.event_type === 'task_completed' ? 'done' : 'stopped';
    }
  } else {
    if (TERMINAL_STATUSES.includes(task.status)) return;
    const move = checklistMoveForEvent(effective);
    if (!move) return;
    state = { ...move, pr: prLabel(task.pr_url) };
  }
  const logCtx = { task_id: task.task_id, linear_agent_session_id: agentSessionId, event_type: effective };
  // The task's last write is not skipped: one per task, and the checklist would stay mid-way.
  const inFlight = !LINEAR_SESSION_TERMINAL_EVENTS.has(effective);
  try {
    if (inFlight && !progressBudgetOpen(logCtx)) return;
    if (!ending && state.note !== 'waiting on your answer' && !(await claimChecklistStage(task.task_id, state.stage))) return;
    const result = await spendProgressBudget(logCtx, async () => {
      const token = await resolveToken(ctx);
      return token
        ? setAgentSessionPlan(token, agentSessionId, renderChecklist(kind, state, ending), { timeoutMs: LINEAR_PROGRESS_TIMEOUT_MS })
        : null;
    });
    if (result && !result.ok) logger.warn('[fanout/linear-session] checklist not updated', { ...logCtx, retryable: result.retryable });
  } catch (err) {
    logger.warn('[fanout/linear-session] checklist update failed (best effort)', {
      ...logCtx, error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Record a checklist stage if it is past the recorded one; false when it is not (nothing to show). */
async function claimChecklistStage(taskId: string, stage: number): Promise<boolean> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: process.env.TASK_TABLE_NAME,
      Key: { task_id: taskId },
      UpdateExpression: 'SET linear_checklist_stage = :s',
      ConditionExpression: 'attribute_exists(task_id) AND (attribute_not_exists(linear_checklist_stage) OR linear_checklist_stage < :s)',
      ExpressionAttributeValues: { ':s': stage },
    }));
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * A session task that completes with a pull request moves its issue to "In Review" (a
 * ``started`` state, so a person's later move to Done is never undone). Best effort.
 */
async function moveSessionIssueToReview(task: TaskRecord, ctx: LinearFeedbackContext): Promise<void> {
  const issueId = task.channel_metadata?.linear_issue_id;
  if (!issueId) return;
  try {
    await transitionIssueState(ctx, issueId, 'started', ['In Review'], false, true);
  } catch (err) {
    logger.warn('[fanout/linear-session] could not move the issue to In Review (best effort)', {
      task_id: task.task_id, error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Persistent progress activities per session task; ephemeral ones replace each other and are not counted. */
const LINEAR_SESSION_PROGRESS_CAP = 30;

/**
 * Timeout of one progress or checklist write to Linear. Lifecycle posts keep the
 * 5 s default: they are the ones a batch is retried for.
 */
const LINEAR_PROGRESS_TIMEOUT_MS = 2_000;

/**
 * What progress and checklist writes may spend in one invocation, out of the
 * function's 60 s. Progress runs inside the record loop, so without a budget a slow
 * Linear could time the invocation out, and a timeout retries the whole batch,
 * lifecycle events of every channel included.
 */
const LINEAR_PROGRESS_BUDGET_MS = 15_000;

/** The progress budget of the running invocation; reset at the start of each one. */
let progressBudget = { spentMs: 0, paused: false };

/** Start the progress budget of an invocation (the handler, and tests that call routeEvent). */
export function startLinearProgressBudget(): void {
  progressBudget = { spentMs: 0, paused: false };
}

/** False once progress has spent its budget or Linear timed out in this invocation. */
function progressBudgetOpen(logCtx: Record<string, unknown>): boolean {
  if (!progressBudget.paused && progressBudget.spentMs >= LINEAR_PROGRESS_BUDGET_MS) pauseProgress(logCtx, 'budget_spent');
  return !progressBudget.paused;
}

function pauseProgress(logCtx: Record<string, unknown>, reason: 'budget_spent' | 'linear_unavailable'): void {
  progressBudget.paused = true;
  logger.warn('[fanout/linear-session] progress paused for the rest of this batch', {
    ...logCtx, event: 'fanout.linear.progress_paused', reason, spent_ms: progressBudget.spentMs,
  });
}

/**
 * Run one progress or checklist write and charge its time to the budget. A retryable
 * failure (a timeout, a network error, a 5xx or 429) pauses progress for the rest of
 * the batch: the next write would most likely wait just as long.
 */
async function spendProgressBudget(
  logCtx: Record<string, unknown>,
  write: () => Promise<LinearPostResult | null>,
): Promise<LinearPostResult | null> {
  const start = Date.now();
  try {
    const result = await write();
    if (result && !result.ok && result.retryable && !progressBudget.paused) pauseProgress(logCtx, 'linear_unavailable');
    return result;
  } finally {
    progressBudget.spentMs += Date.now() - start;
  }
}

/**
 * Emit one progress activity into the task's session (#1066). Best effort: a failure is
 * logged and never retried through the batch, since the next event supersedes it. Never
 * posts after the session's final activity or into a finished task, because an activity
 * after the closing `response` would reopen the session, nor while the task waits for approval. Persistent activities are capped
 * per task by the event ids recorded on the task row, and a failed post gives its slot
 * back; the activity id is derived from the event id, so a re-run record emits the same
 * activity.
 */
async function emitLinearSessionProgress(
  event: FanOutEvent,
  task: TaskRecord,
  agentSessionId: string,
  ctx: LinearFeedbackContext,
  progress: SessionProgressActivity,
): Promise<void> {
  if (task.linear_final_comment_event_id || TERMINAL_STATUSES.includes(task.status)) return;
  // A task waiting for approval is paused at a gated action. Tool calls written after
  // that action would read in the session as if it had run.
  if (task.status === TaskStatus.AWAITING_APPROVAL) return;
  const logCtx = { task_id: task.task_id, linear_agent_session_id: agentSessionId, event_type: effectiveEventType(event) };
  const persistent = !progress.ephemeral;
  try {
    if (!progressBudgetOpen(logCtx)) return;
    if (persistent && !(await claimProgressSlot(task.task_id, event.event_id))) return;
    const result: LinearPostResult = await spendProgressBudget(logCtx, async () => {
      const token = await resolveToken(ctx);
      return token
        ? emitAgentActivity(token, agentSessionId, progress.content, {
          ephemeral: progress.ephemeral,
          id: progressActivityId(event.event_id),
          timeoutMs: LINEAR_PROGRESS_TIMEOUT_MS,
        })
        : null;
    }) ?? { ok: false, retryable: false };
    if (!result.ok) {
      logger.warn('[fanout/linear-session] progress activity not emitted', { ...logCtx, retryable: result.retryable });
      if (persistent) await releaseProgressSlot(task.task_id, event.event_id);
    }
  } catch (err) {
    logger.warn('[fanout/linear-session] progress activity failed (best effort)', {
      ...logCtx, error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Take one of the task's persistent progress slots for this event; false once the cap
 * is reached. A slot is the event id in a string set, so a re-run of the same event
 * holds the slot it already has rather than taking a second one.
 */
async function claimProgressSlot(taskId: string, eventId: string): Promise<boolean> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: process.env.TASK_TABLE_NAME,
      Key: { task_id: taskId },
      UpdateExpression: 'ADD linear_session_progress_event_ids :id',
      ConditionExpression: 'attribute_exists(task_id) AND (attribute_not_exists(linear_session_progress_event_ids)'
        + ' OR size(linear_session_progress_event_ids) < :cap OR contains(linear_session_progress_event_ids, :eid))',
      ExpressionAttributeValues: { ':id': new Set([eventId]), ':eid': eventId, ':cap': LINEAR_SESSION_PROGRESS_CAP },
    }));
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/** Give back the slot of an event whose activity was not posted, so failures do not use up the cap. */
async function releaseProgressSlot(taskId: string, eventId: string): Promise<void> {
  await ddb.send(new UpdateCommand({
    TableName: process.env.TASK_TABLE_NAME,
    Key: { task_id: taskId },
    UpdateExpression: 'DELETE linear_session_progress_event_ids :id',
    ExpressionAttributeValues: { ':id': new Set([eventId]) },
  }));
}

/**
 * Event ids of tool calls that a later tool call of the same task in this batch
 * supersedes. Only the newest one is shown (it is an ephemeral "currently doing" line,
 * replaced by the next activity anyway), which keeps a busy agent's Linear calls down.
 */
export function supersededToolCallIds(records: DynamoDBStreamEvent['Records']): Set<string> {
  const latest = new Map<string, string>();
  const all: Array<{ taskId: string; eventId: string }> = [];
  for (const record of records) {
    const ev = parseStreamRecord(record);
    if (!ev || ev.event_type !== 'agent_tool_call') continue;
    all.push({ taskId: ev.task_id, eventId: ev.event_id });
    latest.set(ev.task_id, ev.event_id);
  }
  return new Set(all.filter((c) => latest.get(c.taskId) !== c.eventId).map((c) => c.eventId));
}

/** The session's final activity for a terminal event. */
export function linearSessionTerminalActivity(task: TaskRecord, event: FanOutEvent): AgentActivityContent {
  const args = linearFinalStatusArgs(task, event);
  const body = `${renderLinearFinalStatusComment(args)}\n\n${closingLine(sessionOutcome(task, event))}`;
  if (event.event_type === 'task_completed') {
    return args.needsInput ? { type: 'elicitation', body } : { type: 'response', body };
  }
  if (event.event_type === 'task_cancelled') return { type: 'response', body };
  return { type: 'error', body };
}

/**
 * Claim the heartbeat window with a conditional write, then emit an ephemeral
 * ``thought``. The claim (not the emit) is the throttle, so concurrent batches
 * and redeliveries cannot double-post; a lost emit just waits for the next
 * window. Never throws.
 */
async function emitLinearSessionHeartbeat(
  event: FanOutEvent,
  task: TaskRecord,
  agentSessionId: string,
  ctx: LinearFeedbackContext,
): Promise<void> {
  const tableName = process.env.TASK_TABLE_NAME;
  if (!tableName || TERMINAL_STATUSES.includes(task.status)) return;
  const now = Date.now();
  const cutoffIso = new Date(now - LINEAR_SESSION_HEARTBEAT_INTERVAL_MS).toISOString();
  // Cheap pre-check on the record already loaded: most turns land inside the
  // window, and a failed conditional write still costs a write unit.
  if (task.linear_session_heartbeat_at && task.linear_session_heartbeat_at >= cutoffIso) return;
  try {
    await ddb.send(new UpdateCommand({
      TableName: tableName,
      Key: { task_id: task.task_id },
      UpdateExpression: 'SET linear_session_heartbeat_at = :now',
      ConditionExpression: 'attribute_exists(task_id) AND (attribute_not_exists(linear_session_heartbeat_at) OR linear_session_heartbeat_at < :cutoff)',
      ExpressionAttributeValues: {
        ':now': new Date(now).toISOString(),
        ':cutoff': cutoffIso,
      },
    }));
  } catch (err) {
    if ((err as Error)?.name !== CONDITIONAL_CHECK_FAILED) {
      logger.warn('[fanout/linear-session] heartbeat claim failed', {
        task_id: task.task_id, error: err instanceof Error ? err.message : String(err),
      });
    }
    // Lost the claim to another container: its window is as good as ours.
    if ((err as Error)?.name === CONDITIONAL_CHECK_FAILED) rememberHeartbeatTask(task.task_id, task, now);
    return;
  }
  rememberHeartbeatTask(task.task_id, task, now);
  const token = await resolveToken(ctx);
  if (!token) return;
  const turn = typeof event.metadata?.turn === 'number' ? event.metadata.turn : null;
  const result = await emitAgentActivity(
    token,
    agentSessionId,
    { type: 'thought', body: turn !== null ? `Still working (turn ${turn}).` : 'Still working.' },
    { ephemeral: true },
  );
  if (!result.ok) {
    logger.warn('[fanout/linear-session] heartbeat emit failed', {
      task_id: task.task_id, linear_agent_session_id: agentSessionId, retryable: result.retryable,
    });
  }
}

/**
 * Inputs for ``renderLinearFinalStatusComment`` from the task record. Shared by
 * the comment dispatcher and the agent-session dispatcher so both report the
 * same outcome, cost, turns and duration.
 */
function linearFinalStatusArgs(
  task: TaskRecord,
  event: FanOutEvent,
): Parameters<typeof renderLinearFinalStatusComment>[0] {
  // Derive an error title from `error_message` via the shared classifier.
  // Same data the API surfaces as `error_classification.title` —
  // "Hit max-turns cap", "Insufficient GitHub permissions", etc.
  //
  // Returns null only when error_message is empty/undefined (the
  // task_completed case). For any non-empty error_message that doesn't
  // match a known pattern, returns the UNKNOWN_CLASSIFICATION fallback
  // ("Unexpected error") — so a generic failure still gets a structured
  // title rather than nothing. See error-classifier.ts.
  const classification = classifyError(task.error_message);
  return {
    eventType: event.event_type,
    prUrl: task.pr_url ?? null,
    // Clarify-before-spend: a new_task run that HELD to ask a question
    // carries code_changed===false + answer_text (the question) and made no PR.
    // Surface it as a 💬 question, not a ✅ "Task completed" (which would read as
    // "done" when nothing shipped). Only the no-PR + code_changed===false shape.
    needsInput: task.code_changed === false && !task.pr_url,
    answerText: typeof task.answer_text === 'string' ? task.answer_text : null,
    // DDB returns numeric attributes as strings at the Document-client
    // boundary; coerce so toFixed/comparisons work. Same pattern the
    // GitHub dispatcher uses.
    costUsd: coerceNumericOrNull(
      task.cost_usd,
      { field: 'cost_usd', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
    turns: completedTurnsOrNull(coerceNumericOrNull(
      task.turns_completed,
      { field: 'turns_completed', task_id: task.task_id, event_id: event.event_id },
      logger,
    )),
    maxTurns: coerceNumericOrNull(
      task.max_turns,
      { field: 'max_turns', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
    durationS: coerceNumericOrNull(
      task.duration_s,
      { field: 'duration_s', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
    taskId: task.task_id,
    errorTitle: classification?.title ?? null,
  };
}

/**
 * Post the threaded ✅/❌ reply for a standalone comment-triggered
 * iteration. Idempotent: claims the one reply by conditionally stamping
 * ``ack_replied_at`` on the task record, so a redelivered terminal stream
 * record never double-replies (mirrors the reconciler's orchestration-iteration
 * ack). Best-effort, with one exception: a reply that failed while attempts
 * remain throws, so that the stream record is delivered again.
 */
async function replyToStandaloneTrigger(
  event: FanOutEvent,
  task: TaskRecord,
  registryTableName: string,
  workspaceId: string,
  issueId: string,
): Promise<void> {
  const cm = task.channel_metadata;
  const triggerCommentId = cm?.trigger_comment_id;
  // Only standalone iterations: must have a trigger comment AND must NOT be an
  // orchestration iteration (the reconciler owns that reply).
  if (!triggerCommentId || cm?.orchestration_iteration === 'true') return;

  const tableName = process.env.TASK_TABLE_NAME;
  if (!tableName) return;

  // Claim the single reply for this task (dedup redelivered terminal events).
  const claim = await claimTerminalReply(ddb, tableName, task.task_id, event.timestamp);
  if (!claim.won) return; // lost the claim (replay) or errored → don't double-reply

  // A clean success = completed AND the build/tests passed. A completed task
  // whose build is red is NOT a clean ack — it gets the failure reply
  // (consistent with the reconciler's success gate).
  const completed = event.event_type === 'task_completed';
  const succeeded = completed && task.build_passed !== false;
  const prNumber = prNumberFromTask(task);

  // Iteration-UX: cumulative cost across ALL iteration tasks on this PR/issue
  // (incl. this one), so the reply shows a running total over many rounds.
  const issueIdForCost = task.channel_metadata?.linear_issue_id ?? issueId;
  const { total: runningTotalUsd, partial: runningTotalPartial } =
    await sumIterationCostForIssue(issueIdForCost, task);
  const thisCost = coerceNumericOrNull(
    task.cost_usd, { field: 'cost_usd', task_id: task.task_id, event_id: event.event_id }, logger,
  );
  const durationS = coerceNumericOrNull(
    task.duration_s, { field: 'duration_s', task_id: task.task_id, event_id: event.event_id }, logger,
  );
  // The screenshot webhook persists screenshot_url onto THIS task
  // (the iteration task) durably, but it lands AFTER the deploy — well after the
  // early loadTaskForComment() that produced ``task``. Re-read those two fields
  // strongly-consistent right before rendering, so we render the preview from the
  // freshest durable state instead of racing the (eventually-consistent) comment
  // edit the webhook also makes (which used to clobber the preview). Falls back
  // to the loaded task's values on read failure.
  const shot = await reloadScreenshotFields(task.task_id);
  const screenshotUrl = shot.screenshotUrl ?? (typeof task.screenshot_url === 'string' ? task.screenshot_url : null);
  const deployUrl = shot.deployUrl ?? (typeof task.screenshot_preview_url === 'string' ? task.screenshot_preview_url : null);

  // Build the maturing-reply terminal state. code_changed===false (a
  // question) → 💬 answered; else ✅ updated. A failure → ❌ with the sanitized
  // reason. Cost / running total / screenshot fold into the one reply.
  let state: 'updated' | 'answered' | 'failed';
  if (!succeeded) state = 'failed';
  else if (task.code_changed === false) state = 'answered';
  else state = 'updated';

  const body = state === 'failed'
    ? renderFailureReply({
      status: completed ? TaskStatus.COMPLETED : TaskStatus.FAILED,
      buildPassed: typeof task.build_passed === 'boolean' ? task.build_passed : null,
      ...(typeof task.error_message === 'string' && { errorMessage: task.error_message }),
      taskId: task.task_id,
    })
    : renderMaturingReply({
      state,
      prNumber,
      ...(typeof task.pr_url === 'string' && { prUrl: task.pr_url }),
      ...(typeof task.answer_text === 'string' && { answerText: task.answer_text }),
      costUsd: thisCost,
      durationS,
      runningTotalUsd,
      runningTotalPartial,
      // Only fold the preview thumbnail in on a real edit (a question didn't
      // change the UI). The screenshot links to the live deploy when known.
      ...(state === 'updated' && screenshotUrl ? { screenshotUrl } : {}),
      ...(state === 'updated' && screenshotUrl && deployUrl ? { deployUrl: encodeMarkdownUrl(deployUrl) } : {}),
    });

  // Iteration-UX: EDIT the maturing reply posted at trigger time (👀 On it →
  // terminal) rather than posting a fresh comment. Falls back to a new threaded
  // reply when the ack-reply id wasn't captured (best-effort at trigger).
  const replyCtx = { linearWorkspaceId: workspaceId, registryTableName };
  const existingReplyId = task.channel_metadata?.iteration_reply_comment_id;
  // preservePreview: this terminal-settle and the screenshot webhook's preview
  // append race on this one reply (observed in practice). Carry an already-landed
  // `[preview]` link onto the freshly-rendered terminal body so they converge.
  const replyId = await upsertThreadedReply(
    replyCtx, issueId, triggerCommentId, body, existingReplyId,
    // repairIfOverwritten: a progress milestone delivered at the same moment can
    // land on top of this outcome, and the surface has no conditional update to
    // prevent it — so re-assert the outcome if that happened.
    { preservePreview: true, repairIfOverwritten: true },
  );
  if (!replyId) {
    // The claim must not outlive a reply that never landed: holding it would stop
    // both a redelivery from retrying AND the progress writers from touching the
    // reply again (they read the claim as "an outcome has landed"), leaving the
    // human's request looking unanswered forever. Hand it back — but only while
    // attempts remain, so a reply that can never land is not retried without end.
    const release = await releaseReplyClaim(ddb, tableName, task.task_id, claim.stamp);
    if (release !== 'exhausted') {
      // Stop before the reaction swap so the comment does not read ✅ next to a
      // reply that still says "On it".
      logger.warn('[fanout/linear] terminal reply edit failed — deferring to another attempt', {
        event: 'fanout.linear.terminal_reply_failed',
        task_id: task.task_id,
        issue_id: issueId,
        release,
      });
      if (release === 'released') {
        // The retry has to be asked for: the release is a write to the task table,
        // and this Lambda reads only the stream of the task EVENTS table. Reporting
        // the record as failed is what delivers the event again. ('not_ours' means
        // another delivery owns the reply, so there is nothing to retry.)
        throw new Error(
          `[fanout/linear] terminal reply failed for task ${task.task_id} — escalating for batch retry`,
        );
      }
      return;
    }
    // No attempt is coming, so fall through and let the reaction carry the
    // outcome: 👀 left forever reads as "still working", which is worse than an
    // outcome shown only as a marker.
    logger.error('[fanout/linear] giving up on the terminal reply — settling via the reaction alone', {
      event: 'fanout.linear.terminal_reply_abandoned',
      task_id: task.task_id,
      issue_id: issueId,
    });
  }

  // Swap the TRIGGER comment's 👀 → ✅ / 💬 / ❌ so the human's comment reads
  // "done" at a glance, not just the threaded reply. The orchestration path does
  // this in the reconciler; the standalone path was missing it, leaving a
  // stale 👀 on every plain-issue iteration forever. Best-effort + idempotent
  // (the ack_replied_at claim above gates this to once; the swap re-converges).
  const reaction = state === 'failed' ? EMOJI_FAILURE : (state === 'answered' ? EMOJI_NEEDS_INPUT : EMOJI_SUCCESS);
  await swapCommentReaction(replyCtx, triggerCommentId, reaction);
}

/**
 * Running-total cost for the reply, delegating to the shared implementation so the
 * reconciler and this dispatcher cannot report different numbers for the same
 * issue. (They previously had separate copies, which had already drifted on how a
 * string ``cost_usd`` was handled.)
 */
async function sumIterationCostForIssue(
  issueId: string,
  current: TaskRecord,
): Promise<{ total: number | null; partial: boolean }> {
  const tableName = process.env.TASK_TABLE_NAME;
  const currentCost = coerceNumericOrNull(current.cost_usd, { field: 'cost_usd', task_id: current.task_id }, logger) ?? 0;
  // No table or no issue means only this task's own cost is knowable. That is not
  // a partial SUM — there was nothing else to add — so it is reported as complete.
  if (!tableName || !issueId) return { total: currentCost || null, partial: false };
  return sumIterationCostForIssueShared({
    ddb,
    taskTableName: tableName,
    linearIssueId: issueId,
    thisTaskId: current.task_id,
    thisCost: currentCost,
    logLabel: 'fanout/linear',
  });
}

export { renderJiraFinalStatusComment };

/**
 * Clarify-and-hold on a Jira issue: the first run stopped to ask a question
 * and shipped nothing (``code_changed === false``, no PR), so the comment is
 * that question — "✅ Task completed" would read as done. Null for any other
 * outcome, including an iteration that answered without changing code. Jira
 * has no reply-to-resume path (Linear has one), hence the closing line.
 *
 * The question is the agent's own text and may spell out the ``@bgagent``
 * mention, and Jira attributes this comment to the user who authorized the
 * app. So it opens with ``🤖 ABCA ``, a marker ``isKnownAbcaComment``
 * (``shared/comment-trigger.ts``) refuses to read as a trigger, with the
 * emoji outside the bold run so the marker survives a wiki-text body too.
 */
function renderJiraHoldQuestion(task: TaskRecord, event: FanOutEvent): ReadonlyArray<AdfBlock> | null {
  if (
    task.channel_metadata?.trigger_comment_id
    || event.event_type !== 'task_completed'
    || task.code_changed !== false
    || task.pr_url
  ) {
    return null;
  }
  const question = typeof task.answer_text === 'string' ? task.answer_text.trim() : '';
  return [
    [{ text: '🤖 ' }, { text: 'ABCA has a question before it starts', strong: true }],
    // Rendered from the Markdown the agent wrote it in.
    ...parseMarkdownBlocks(question || 'Could you share a bit more detail so I build the right thing?'),
    [{ text: 'Add the details to the issue, then re-apply the trigger label to run it again.' }],
    [{ text: `task ${task.task_id}`, em: true }],
  ];
}

/**
 * Jira dispatcher — posts a deterministic final-status comment when a
 * Jira-origin task reaches a terminal event. The Jira analogue of
 * ``dispatchToLinear``; structurally identical:
 *
 *   1. Guard on ``JIRA_WORKSPACE_REGISTRY_TABLE_NAME`` (deploy-misconfig).
 *   2. Load TaskRecord. Skip if missing (TTL eviction race).
 *   3. Gate on ``channel_source === 'jira'`` so non-Jira tasks short-circuit
 *      after one DDB Get.
 *   4. Read ``jira_cloud_id`` + ``jira_issue_key`` from ``channel_metadata``.
 *      Skip if either is missing — defensive; shouldn't happen for a
 *      properly-admitted Jira task.
 *   5. Idempotency: skip if the ``jira_final_comment_event_id`` marker is set.
 *   6. Render ADF + post via ``postIssueCommentAdf`` (which owns the
 *      OAuth-refresh-and-retry-once behaviour), then persist the marker.
 *
 * Failure handling matches Linear: terminal failures log-and-resolve (a
 * retry cannot fix a revoked tenant or bad issue key); retryable failures
 * THROW so ``routeEvent`` records an infra rejection and the record lands
 * in ``batchItemFailures`` for a Lambda retry. The retry is idempotent —
 * the marker is persisted only after a successful post.
 */
async function dispatchToJira(event: FanOutEvent): Promise<void> {
  const registryTableName = process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME;
  if (!registryTableName) {
    // WARN with error_id so this is alarmable — same shape as the Linear
    // dispatcher. The final-status comment is the only completion signal
    // that survives an agent crash, so a misconfigured env var would
    // silently drop every Jira-origin task's metrics.
    logger.warn('[fanout/jira] JIRA_WORKSPACE_REGISTRY_TABLE_NAME not set — skipping', {
      event: 'fanout.jira.missing_env',
      error_id: 'FANOUT_JIRA_MISSING_ENV',
      task_id: event.task_id,
    });
    return;
  }

  const task = await loadTaskForComment(event.task_id);
  if (!task) {
    logger.warn('[fanout/jira] task not found — skipping comment', {
      event: 'fanout.jira.task_missing',
      task_id: event.task_id,
    });
    return;
  }

  // channel_source gate — short-circuit non-Jira tasks after one DDB Get.
  if (task.channel_source !== 'jira') {
    return;
  }

  const cloudId = task.channel_metadata?.jira_cloud_id;
  const issueKey = task.channel_metadata?.jira_issue_key;
  if (!cloudId || !issueKey) {
    logger.warn('[fanout/jira] task missing jira_cloud_id or jira_issue_key — skipping', {
      event: 'fanout.jira.metadata_missing',
      task_id: event.task_id,
      has_cloud_id: Boolean(cloudId),
      has_issue_key: Boolean(issueKey),
    });
    return;
  }

  const iterationReplyId = task.channel_metadata?.iteration_reply_comment_id;
  const isIteration = Boolean(task.channel_metadata?.trigger_comment_id);
  const isOrchestratedIteration =
    task.channel_metadata?.orchestration_iteration === 'true';
  // The reconciler owns an orchestrated iteration's terminal comment because it
  // must settle that comment before continuing the dependent restack cascade.
  if (isOrchestratedIteration) return;

  // Ordinary Jira terminal comments and iterations whose acknowledgement was
  // never captured both use the post-once fallback below. A re-run (for
  // example, because a sibling channel rejected the record) would otherwise
  // duplicate that comment, so honor the marker persisted after the first post.
  if ((!isIteration || !iterationReplyId) && task.jira_final_comment_event_id) {
    logger.info('[fanout/jira] final comment already posted — skipping (idempotent retry)', {
      event: 'fanout.jira.already_posted',
      task_id: task.task_id,
      posted_event_id: task.jira_final_comment_event_id,
      event_id: event.event_id,
    });
    return;
  }

  // Same classifier the Linear dispatcher + API surface use — "Hit max-turns
  // cap", "Insufficient GitHub permissions", etc. Returns null only when
  // error_message is empty (the task_completed case).
  const classifiedTitle = classifyError(task.error_message)?.title ?? null;

  // A completed iteration whose build is red is not a clean success: it gets
  // the failure pointer and frame, with the reason, as it does on Linear, in
  // the reconciler and when ``jira-iteration-comment.ts`` re-renders the
  // comment. Not here when it changed no code: it answered a question, the
  // build was red before it, and the failure frame would leave its answer
  // out. The first run of an issue is rendered from the event alone.
  const { eventType, errorTitle } = isIteration && task.code_changed !== false
    ? jiraIterationFrame(event.event_type, task.build_passed, classifiedTitle)
    : { eventType: event.event_type, errorTitle: classifiedTitle };

  const paragraphs = renderJiraHoldQuestion(task, event) ?? renderJiraFinalStatusComment({
    eventType,
    prUrl: task.pr_url ?? null,
    // The agent stores cost, duration and the turn counters as DynamoDB
    // strings; coerce so toFixed/comparisons work. Same pattern the
    // GitHub + Linear dispatchers use.
    costUsd: coerceNumericOrNull(
      task.cost_usd,
      { field: 'cost_usd', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
    turns: completedTurnsOrNull(coerceNumericOrNull(
      task.turns_completed,
      { field: 'turns_completed', task_id: task.task_id, event_id: event.event_id },
      logger,
    )),
    maxTurns: coerceNumericOrNull(
      task.max_turns,
      { field: 'max_turns', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
    durationS: coerceNumericOrNull(
      task.duration_s,
      { field: 'duration_s', task_id: task.task_id, event_id: event.event_id },
      logger,
    ),
    taskId: task.task_id,
    errorTitle,
    // An iteration that answered a question: the pointer below says "answer
    // posted below", so the result carries what the agent said.
    answerText: task.answer_text,
  });

  if (isIteration && iterationReplyId) {
    const tableName = process.env.TASK_TABLE_NAME;
    if (!tableName) return;
    const claim = await claimTerminalReply(
      ddb,
      tableName,
      task.task_id,
      event.timestamp,
    );
    if (!claim.won) return;

    const pointerKind: JiraFinishedPointerKind = eventType !== 'task_completed'
      ? 'details'
      : (task.code_changed === false ? 'answer' : 'result');
    const updateResult = await updateJiraIterationComment(
      ddb, tableName, task.task_id,
      { cloudId, registryTableName },
      issueKey,
      iterationReplyId,
      { body: buildAdfDocument(renderJiraFinishedPointer(pointerKind)), terminal: true },
    );
    if (!updateResult.ok) {
      // A transient failure hands the claim back and retries the record while
      // attempts remain. A status comment that cannot be edited at all (it was
      // deleted, or the attempts are spent) must not take the outcome with it:
      // the claim stays and the result is posted below as its own comment.
      const release = updateResult.retryable
        ? await releaseReplyClaim(ddb, tableName, task.task_id, claim.stamp)
        : undefined;
      logger.warn('[fanout/jira] iteration pointer update failed (non-fatal)', {
        event: 'fanout.jira.iteration_pointer_failed',
        task_id: task.task_id,
        jira_issue_key: issueKey,
        comment_id: iterationReplyId,
        retryable: updateResult.retryable,
        release,
      });
      if (updateResult.retryable && release !== 'exhausted') {
        throw new Error(
          `[fanout/jira] transient Jira iteration pointer failure for task ${task.task_id}`,
        );
      }
    }

    const finalResult = await postIssueCommentAdf(
      { cloudId, registryTableName },
      issueKey,
      buildAdfDocument(paragraphs),
    );
    if (finalResult.ok) {
      logger.info('[fanout/jira] iteration result posted separately', {
        event: 'fanout.jira.iteration_result_posted',
        task_id: task.task_id,
        jira_issue_key: issueKey,
        pointer_comment_id: iterationReplyId,
        result_comment_id: finalResult.commentId,
      });
      return;
    }

    if (!finalResult.retryable) {
      const fallback = await updateJiraIterationComment(
        ddb, tableName, task.task_id,
        { cloudId, registryTableName },
        issueKey,
        iterationReplyId,
        { body: buildAdfDocument(paragraphs), terminal: true },
      );
      if (fallback.ok) {
        logger.warn('[fanout/jira] iteration result post failed terminally — folded outcome into status comment', {
          event: 'fanout.jira.iteration_result_folded',
          task_id: task.task_id,
          jira_issue_key: issueKey,
          comment_id: iterationReplyId,
        });
        return;
      }
      logger.error('[fanout/jira] terminal result and fallback status update both failed', {
        event: 'fanout.jira.iteration_result_fallback_failed',
        task_id: task.task_id,
        jira_issue_key: issueKey,
        comment_id: iterationReplyId,
        fallback_retryable: fallback.retryable,
      });
      return;
    }

    const release = await releaseReplyClaim(
      ddb,
      tableName,
      task.task_id,
      claim.stamp,
    );
    logger.warn('[fanout/jira] iteration result post failed (non-fatal)', {
      event: 'fanout.jira.iteration_result_failed',
      task_id: task.task_id,
      jira_issue_key: issueKey,
      retryable: finalResult.retryable,
      release,
    });
    if (release === 'exhausted') {
      const fallback = await updateJiraIterationComment(
        ddb, tableName, task.task_id,
        { cloudId, registryTableName },
        issueKey,
        iterationReplyId,
        { body: buildAdfDocument(paragraphs), terminal: true },
      );
      logger.warn('[fanout/jira] iteration result retries exhausted — folded outcome into status comment', {
        event: 'fanout.jira.iteration_result_exhausted',
        task_id: task.task_id,
        jira_issue_key: issueKey,
        comment_id: iterationReplyId,
        folded: fallback.ok,
      });
      return;
    }
    if (release === 'released') {
      throw new Error(
        `[fanout/jira] transient Jira iteration result failure for task ${task.task_id}`,
      );
    }
    return;
  }

  const postResult = await postIssueCommentAdf(
    { cloudId, registryTableName },
    issueKey,
    buildAdfDocument(paragraphs),
  );

  if (postResult.ok) {
    logger.info('[fanout/jira] comment dispatched', {
      event: 'fanout.jira.dispatched',
      task_id: task.task_id,
      jira_cloud_id: cloudId,
      jira_issue_key: issueKey,
      event_type: event.event_type,
      posted: true,
    });
    await saveJiraCommentState(task.task_id, event.event_id);
  } else {
    logger.warn('[fanout/jira] postIssueCommentAdf failed — Jira REST path failed', {
      event: 'fanout.jira.post_failed',
      error_id: 'FANOUT_JIRA_POST_FAILED',
      task_id: task.task_id,
      jira_cloud_id: cloudId,
      jira_issue_key: issueKey,
      event_type: event.event_type,
      posted: false,
      retryable: postResult.retryable,
    });
    if (postResult.retryable) {
      // Escalate to routeEvent's Promise.allSettled so the record enters
      // batchItemFailures and Lambda retries. Safe because the marker above
      // was NOT persisted — the retry posts the missing comment or, if a
      // concurrent run won, short-circuits on the marker. Terminal failures
      // stay log-only: a retry cannot fix them.
      throw new Error(
        `[fanout/jira] transient Jira post failure for task ${task.task_id} — escalating for batch retry`,
      );
    }
  }
}

/** Exposed for testing: the per-channel dispatcher callable by the
 *  handler. Each key's absence from the routing map disables its
 *  dispatcher; the signature is uniform so adding a channel is one
 *  entry. */
const DISPATCHERS: Record<NotificationChannel, (ev: FanOutEvent) => Promise<void>> = {
  slack: dispatchToSlack,
  github: dispatchToGitHubComment,
  linear: dispatchToLinear,
  jira: dispatchToJira,
  email: dispatchToEmail,
};

/**
 * Outcome of routing one event to every subscribed channel. ``dispatched``
 * is the list of channels that succeeded; ``infraRejections`` is the list
 * of channels whose dispatcher rejected with an *infrastructure* error
 * (DDB throttle, Secrets Manager outage, transient Slack 5xx). Channel-
 * terminal errors (e.g. Slack ``channel_not_found``, GitHub 4xx PATCH)
 * are swallowed inside the dispatcher itself and never appear here —
 * they are observable through ``fanout.<channel>.api_error`` warn lines.
 *
 * The handler reads ``infraRejections.length > 0`` to decide whether to
 * push the record into ``batchItemFailures`` so Lambda retries the
 * record with the partial-batch contract. This restores the retry
 * semantic the standalone Slack stream consumer had before this router
 * absorbed it (its handler rethrew non-``SlackApiError`` so Lambda retried
 * the batch). Without this distinction, a transient DDB throttle inside the
 * Slack dispatcher would be a permanent drop instead of a retry.
 */
export interface RouteOutcome {
  readonly dispatched: ReadonlyArray<NotificationChannel>;
  readonly infraRejections: ReadonlyArray<NotificationChannel>;
}

/**
 * Route an event to every subscribed channel. A dispatcher rejection
 * must NOT block sibling channels — we use ``Promise.allSettled`` so
 * one Slack outage can't drop a GitHub comment or vice-versa.
 *
 * Returns ``{ dispatched, infraRejections }``. A successful dispatch
 * lands in ``dispatched``; a rejection lands in ``infraRejections``
 * because the dispatcher itself is responsible for swallowing channel-
 * terminal errors (Slack ``channel_not_found``, etc.) before throwing.
 * Anything that reaches the router as a rejection is, by contract, a
 * retryable failure — and the handler will flag the record for
 * partial-batch retry.
 */
export async function routeEvent(
  ev: FanOutEvent,
  overrides?: TaskNotificationsConfig,
): Promise<RouteOutcome> {
  const attempted: NotificationChannel[] = [];
  const tasks: Promise<unknown>[] = [];
  // Match against the effective type so ``agent_milestone`` carriers
  // (``pr_created``, ``nudge_acknowledged``, …) reach the channels
  // subscribed to those milestone names.
  const effective = effectiveEventType(ev);
  for (const ch of CHANNELS) {
    const filter = resolveChannelFilter(ch, overrides);
    if (!filter.has(effective)) continue;
    attempted.push(ch);
    tasks.push(DISPATCHERS[ch](ev));
  }
  // Parallelism is bounded by the dispatcher list (5 channels:
  // slack/github/linear/jira/email), not by program input, so the
  // unbounded-parallelism lint does not apply.

  const results = await Promise.allSettled(tasks);

  const dispatched: NotificationChannel[] = [];
  const infraRejections: NotificationChannel[] = [];
  results.forEach((r, i) => {
    const ch = attempted[i];
    if (r.status === 'fulfilled') {
      dispatched.push(ch);
      return;
    }
    // The dispatcher rejected. By contract this is an *infra* error —
    // channel-terminal errors are swallowed inside the dispatcher
    // before reaching us. Mark for partial-batch retry and emit the
    // warn so operators can alert on the rate of retryable failures.
    infraRejections.push(ch);
    const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
    logger.warn('[fanout] dispatcher rejected — flagging record for retry', {
      event: 'fanout.dispatcher.rejected',
      channel: ch,
      task_id: ev.task_id,
      event_id: ev.event_id,
      event_type: ev.event_type,
      effective_event_type: effectiveEventType(ev),
      error: reason,
      retryable: true,
    });
  });
  return { dispatched, infraRejections };
}

/**
 * Lambda entry point. Invoked by the DynamoDB Streams event source
 * mapping with batches of NEW_IMAGE records from `TaskEventsTable`.
 *
 * Returns a ``DynamoDBBatchResponse`` so the event-source-mapping's
 * ``reportBatchItemFailures: true`` setting (see
 * ``constructs/fanout-consumer.ts``) can honor partial-batch semantics.
 * Without a structured return, a single poisonous record would cause
 * Lambda to retry the **entire batch** from the stream checkpoint,
 * replaying every sibling event and defeating the per-task ordering
 * guarantee promised by ``ParallelizationFactor: 1`` upstream.
 *
 * Partial-failure surface (per-record try/catch below):
 *   - ``routeEvent`` wraps each dispatcher in ``Promise.allSettled``, so
 *     dispatcher rejections are already caught at the channel granularity
 *     and do not reach here. What DOES reach here is a throw BEFORE the
 *     ``allSettled`` — e.g. ``resolveTokenSecretArn`` throwing
 *     ``AccessDeniedException`` on an IAM misconfig (deliberate hard fail
 *     inside ``dispatchToGitHubComment``), a synchronous throw in
 *     ``loadTaskForComment`` on a broken DDB env, or any future writer
 *     that opens a non-``allSettled`` code path.
 *   - Parse / filter / rate-limit errors are defensive — today they
 *     cannot throw, but catching them keeps one stray ``throw`` in a
 *     future refactor (e.g. a stricter ``parseStreamRecord``) from
 *     crashing the whole batch.
 *
 * On any caught throw we push the record's stream sequence number as the
 * ``itemIdentifier``: it is the only value Lambda can checkpoint a shard
 * on. Lambda checkpoints at the lowest one reported and retries from
 * there — the failed record and those after it, not the ones before it —
 * which isolates the poison pill per design §6 + §8.9 expectations.
 *
 * Two review findings shaped this shape: the fanout handler used to return
 * ``void`` despite ``reportBatchItemFailures: true``, and a ``routeEvent``
 * throw from ``resolveTokenSecretArn`` could crash the whole batch.
 */
// ``DynamoDBStreamHandler`` constrains the return to ``void | Promise<void>``,
// which blocks the ``DynamoDBBatchResponse`` we must return for
// ``reportBatchItemFailures: true`` to work. Typing the
// handler as a plain 1-arg async function lets us return a structured
// response; Lambda's nodejs24.x runtime detects any 3-arg shape as
// callback-style and rejects it at init with
// ``Runtime.CallbackHandlerDeprecated`` (observed on a real deploy).
// Tests still invoke with trailing args — JS silently
// ignores extra params, so ``handler(event, ctx, cb)`` keeps working.
export const handler = async (
  event: DynamoDBStreamEvent,
): Promise<DynamoDBBatchResponse> => {
  startLinearProgressBudget();
  const perTaskCounts = new Map<string, number>();
  // Session-progress events have their own per-task budget, so a burst of them can
  // never push a task's PR or terminal event out of the batch.
  const perTaskProgressCounts = new Map<string, number>();
  const supersededToolCalls = supersededToolCallIds(event.Records);
  const batchItemFailures: DynamoDBBatchItemFailure[] = [];
  let processed = 0;
  let dispatched = 0;
  let dropped = 0;

  // v1: no per-task override; every event uses the channel defaults.
  // Chunk K wires a DDB read here to load ``TaskRecord.notifications``.
  const overrides: TaskNotificationsConfig | undefined = undefined;

  for (const record of event.Records) {
    processed++;
    const sequenceNumber = record.dynamodb?.SequenceNumber;
    try {
      const ev = parseStreamRecord(record);
      if (!ev) {
        dropped++;
        continue;
      }
      if (!shouldFanOut(ev, overrides)) {
        dropped++;
        continue;
      }
      if (supersededToolCalls.has(ev.event_id)) {
        dropped++;
        continue;
      }

      const counts = LINEAR_SESSION_PROGRESS_EVENTS.has(effectiveEventType(ev)) ? perTaskProgressCounts : perTaskCounts;
      const seen = counts.get(ev.task_id) ?? 0;
      if (seen >= MAX_EVENTS_PER_TASK_PER_INVOCATION) {
        logger.warn('[fanout] per-task cap hit — dropping event', {
          event: 'fanout.rate_limit.hit',
          task_id: ev.task_id,
          event_id: ev.event_id,
          event_type: ev.event_type,
          effective_event_type: effectiveEventType(ev),
          cap: MAX_EVENTS_PER_TASK_PER_INVOCATION,
        });
        dropped++;
        continue;
      }
      counts.set(ev.task_id, seen + 1);

      const outcome = await routeEvent(ev, overrides);
      if (outcome.dispatched.length > 0) dispatched++;
      // Per-channel infra rejections (DDB throttle, Secrets Manager
      // 5xx, transient Slack 5xx) escalate to the partial-batch retry
      // path. ``routeEvent`` already logged a warn per rejection; we
      // just need to make sure Lambda retries the record so the next
      // attempt has a chance to succeed. Without this push, a transient
      // failure would be silently dropped — the regression that
      // motivated this fix.
      if (outcome.infraRejections.length > 0 && sequenceNumber !== undefined) {
        batchItemFailures.push({ itemIdentifier: sequenceNumber });
      }
    } catch (err) {
      // Poison-pill isolation: one record's unhandled throw must not
      // crash the batch. See the handler doc block for the full list of
      // paths that can reach here (notably AccessDeniedException from
      // ``resolveTokenSecretArn``).
      //
      // The sequence number is the stream-record identifier Lambda uses
      // for the retry cursor; on Kinesis-style event-source-mappings with
      // ``reportBatchItemFailures: true`` the service retries all
      // records at-or-after the lowest-sequence failure. Returning even
      // one failed itemIdentifier is enough to preserve ordering across
      // the whole batch for that task.
      logger.warn('[fanout] record threw — flagging for partial-batch retry', {
        event: 'fanout.record.failed',
        event_id: record.eventID,
        error: err instanceof Error ? err.message : String(err),
        error_name: err instanceof Error ? err.name : undefined,
      });
      if (sequenceNumber !== undefined) {
        batchItemFailures.push({ itemIdentifier: sequenceNumber });
      }
    }
  }

  logger.info('[fanout] batch complete', {
    event: 'fanout.batch.complete',
    records: event.Records.length,
    processed,
    dispatched,
    dropped,
    failed: batchItemFailures.length,
    unique_tasks: perTaskCounts.size,
  });

  return { batchItemFailures };
};
