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

import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';

// -- DDB + downstream-module mocks (hoisted before handler import) --
// Default resolves to an empty-item Get so routing tests that don't
// care about DDB see the dispatcher short-circuit on "task not found"
// rather than throwing a TypeError. Per-test code can override with
// ``mockDdbSend.mockReset()`` + ``.mockResolvedValueOnce(...)`` as
// needed.
const mockDdbSend = jest.fn().mockResolvedValue({ Item: undefined });
// Stub the DDB client + command constructors. Using ``jest.fn`` for
// each command class gives us ``new GetCommand(input)`` producing a
// plain object we can inspect; the DocumentClient's ``send`` is routed
// to the mock above. ``requireActual`` on ``lib-dynamodb`` would pull
// in the real command implementations which internally instantiate
// ``client-dynamodb`` classes we've stubbed — that's the import cycle
// that surfaces as ``GetItemCommand is not a constructor``.
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  UpdateCommand: jest.fn((input: unknown) => ({ _type: 'Update', input })),
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
}));

const mockUpsertTaskComment: jest.Mock = jest.fn();
const mockRenderCommentBody: jest.Mock = jest.fn().mockReturnValue('rendered body');
jest.mock('../../src/handlers/shared/github-comment', () => ({
  upsertTaskComment: (args: unknown) => mockUpsertTaskComment(args),
  renderCommentBody: (args: unknown) => mockRenderCommentBody(args),
  // Stub class mirrors the production shape so the handler's
  // ``instanceof GitHubCommentError && err.httpStatus === 401`` check
  // fires correctly in the token-rotation test.
  GitHubCommentError: class GitHubCommentError extends Error {
    readonly httpStatus: number | undefined;
    constructor(message: string, httpStatus?: number) {
      super(message);
      this.name = 'GitHubCommentError';
      this.httpStatus = httpStatus;
    }
  },
}));

const mockLoadRepoConfig: jest.Mock = jest.fn();
jest.mock('../../src/handlers/shared/repo-config', () => ({
  loadRepoConfig: (repo: string) => mockLoadRepoConfig(repo),
}));

const mockResolveGitHubToken: jest.Mock = jest.fn();
const mockClearTokenCache: jest.Mock = jest.fn();
jest.mock('../../src/handlers/shared/context-hydration', () => ({
  resolveGitHubToken: (arn: string) => mockResolveGitHubToken(arn),
  clearTokenCache: () => mockClearTokenCache(),
}));

// The Slack notifier runs as a FanOutConsumer dispatcher rather than its own
// stream consumer. The dispatcher calls into ``slack-notify.ts::dispatchSlackEvent``; we
// mock that here so the fanout tests focus on routing invariants and
// leave the per-dispatcher Slack behaviour to ``slack-notify.test.ts``.
// Exposing the mock + the tagged ``SlackApiError`` class lets routing
// tests drive the two observable outcomes the dispatcher produces
// (resolve → ``fanout.slack.dispatched``; reject with SlackApiError →
// router-level ``fanout.slack.api_error`` warn without dispatcher
// rejection).
const mockDispatchSlackEvent: jest.Mock = jest.fn();
jest.mock('../../src/handlers/slack-notify', () => {
  class SlackApiError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'SlackApiError';
    }
  }
  return {
    dispatchSlackEvent: (ev: unknown, ddb: unknown) => mockDispatchSlackEvent(ev, ddb),
    SlackApiError,
  };
});

// Linear dispatcher posts via the existing `postIssueComment` helper
// in `linear-feedback.ts`. Mock it here so dispatcher tests
// observe the call shape without exercising the real OAuth-resolver
// + GraphQL path. Default ``{ ok: true }`` so a test that forgets to
// script the mock still drives the happy path (postIssueComment returns
// a LinearPostResult, not a bare boolean).
const mockPostIssueComment: jest.Mock = jest.fn().mockResolvedValue({ ok: true });
// Standalone comment-triggered iterations get a threaded reply to
// the human's @bgagent comment, on top of the metrics comment. replyToComment
// returns the new reply's comment-id string (or null), NOT a LinearPostResult.
const mockReplyToComment: jest.Mock = jest.fn().mockResolvedValue('reply-id');
// The settle of a standalone iteration ends by swapping the trigger comment's
// 👀 for the outcome emoji: swapCommentReaction(ctx, commentId, emoji).
const mockSwapCommentReaction: jest.Mock = jest.fn().mockResolvedValue(true);
// The standalone iteration MATURES a threaded reply (edit in
// place) via upsertThreadedReply(ctx, issueId, parentCommentId, body, existingId?)
// rather than posting a fresh replyToComment.
const mockUpsertThreadedReply: jest.Mock = jest.fn().mockResolvedValue('reply-id');
const mockPostIdentifiedComment: jest.Mock = jest.fn().mockResolvedValue({ ok: true });
jest.mock('../../src/handlers/shared/linear-feedback', () => ({
  postIdentifiedComment: (...args: unknown[]) => mockPostIdentifiedComment(...args),
  postIssueComment: (
    ctx: { linearWorkspaceId: string; registryTableName: string },
    issueId: string,
    body: string,
  ) => mockPostIssueComment(ctx, issueId, body),
  replyToComment: (
    ctx: { linearWorkspaceId: string; registryTableName: string },
    issueId: string,
    parentCommentId: string,
    body: string,
  ) => mockReplyToComment(ctx, issueId, parentCommentId, body),
  // Forwards the OPTIONS argument too: the convergence flags (preview
  // preservation, settle checks, outcome repair) are the whole contract between
  // the three writers of this one reply, so a mock that dropped them could not
  // observe whether the dispatcher asked for the right behaviour.
  upsertThreadedReply: (
    ctx: { linearWorkspaceId: string; registryTableName: string },
    issueId: string,
    parentCommentId: string,
    body: string,
    existingReplyId?: string,
    options?: Record<string, unknown>,
  ) => mockUpsertThreadedReply(ctx, issueId, parentCommentId, body, existingReplyId, options),
  // Without this entry the dispatcher died on the swap that ends a settle, so no
  // test could tell a settled record from one that is reported for retry.
  swapCommentReaction: (ctx: unknown, commentId: string, emoji: string) =>
    mockSwapCommentReaction(ctx, commentId, emoji),
  EMOJI_SUCCESS: 'white_check_mark',
  EMOJI_FAILURE: 'x',
  EMOJI_NEEDS_INPUT: 'question',
}));

// Jira dispatcher posts via `postIssueCommentAdf` in `jira-feedback.ts`.
// Mock it + `buildAdfDocument` so dispatcher tests observe the call
// shape without exercising the real OAuth-resolver + REST path. The
// `buildAdfDocument` stub returns the paragraph runs verbatim under `_adf`
// so tests can flatten them back to text (see `adfText`) instead of walking
// real ADF nodes. Default ``{ ok: true }`` drives the happy path.
const mockPostIssueCommentAdf: jest.Mock = jest.fn().mockResolvedValue({ ok: true });
const mockUpdateIssueCommentAdf: jest.Mock = jest.fn().mockResolvedValue({ ok: true });
const mockBuildAdfDocument: jest.Mock = jest.fn(
  (paragraphs: ReadonlyArray<ReadonlyArray<{ text: string }>>) => ({ _adf: paragraphs }),
);
const mockIterationStatus = jest.fn();
afterEach(() => {
  for (const [status] of mockIterationStatus.mock.calls) {
    expect(status).toEqual(expect.objectContaining({ terminal: true }));
  }
  mockIterationStatus.mockClear();
});
// Delivery convergence is exercised with real interleavings in jira-iteration-comment.test.ts.
jest.mock('../../src/handlers/shared/jira-iteration-comment', () => ({
  updateJiraIterationComment: (_ddb: unknown, _table: string, _task: string,
    ctx: unknown, issue: string, comment: string, status: { body: unknown; terminal: boolean }) => {
    mockIterationStatus(status);
    return mockUpdateIssueCommentAdf(ctx, issue, comment, status.body);
  },
}));

jest.mock('../../src/handlers/shared/jira-feedback', () => ({
  postIssueCommentAdf: (
    ctx: { cloudId: string; registryTableName: string },
    issueKey: string,
    body: unknown,
  ) => mockPostIssueCommentAdf(ctx, issueKey, body),
  updateIssueCommentAdf: (
    ctx: { cloudId: string; registryTableName: string },
    issueKey: string,
    commentId: string,
    body: unknown,
  ) => mockUpdateIssueCommentAdf(ctx, issueKey, commentId, body),
  buildAdfDocument: (paragraphs: ReadonlyArray<ReadonlyArray<{ text: string }>>) =>
    mockBuildAdfDocument(paragraphs),
  // The agent's own text goes through the real parser: it is pure.
  parseMarkdownBlocks: jest.requireActual('../../src/handlers/shared/jira-feedback').parseMarkdownBlocks,
}));

process.env.TASK_TABLE_NAME = 'Tasks';
process.env.TASK_APPROVALS_TABLE_NAME = 'Approvals';
process.env.GITHUB_TOKEN_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:0:secret:platform';
process.env.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME = 'LinearWorkspaceRegistry';
process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME = 'JiraWorkspaceRegistry';

/** Flatten the stubbed ADF (`{ _adf: paragraphs }`) back to a newline-joined
 *  string so Jira dispatcher tests can assert on rendered text the same way
 *  the Linear tests assert on the Markdown body string. */
function adfText(body: unknown): string {
  const paragraphs = (body as { _adf?: ReadonlyArray<ReadonlyArray<{ text: string }>> })._adf ?? [];
  return paragraphs.map((runs) => runs.map((r) => r.text).join('')).join('\n');
}

import {
  CHANNEL_DEFAULTS,
  parseStreamRecord,
  renderJiraFinalStatusComment,
  renderLinearFinalStatusComment,
  resolveChannelFilter,
  routeEvent,
  shouldFanOut,
  handler,
  type FanOutEvent,
  type TaskNotificationsConfig,
} from '../../src/handlers/fanout-task-events';
import { parseCommentTrigger } from '../../src/handlers/shared/comment-trigger';
import { MAX_REPLY_ATTEMPTS } from '../../src/handlers/shared/iteration-reply-claim';
import type { AdfBlock, AdfParagraph } from '../../src/handlers/shared/jira-feedback';
import {
  renderJiraFinalStatusText,
  renderJiraFinishedPointer,
} from '../../src/handlers/shared/jira-status-comment';

function mkRecord(
  eventName: 'INSERT' | 'MODIFY' | 'REMOVE',
  newImage: Record<string, { S?: string; N?: string; BOOL?: boolean; M?: Record<string, { S?: string }> }> | undefined,
): DynamoDBRecord {
  const id = Math.random().toString(36).slice(2);
  return {
    eventID: `evt-${id}`,
    eventName,
    eventSource: 'aws:dynamodb',
    // Every stream record carries its position in the shard. It is what the
    // handler reports for a failed record, so the tests read it back from here.
    dynamodb: { SequenceNumber: `seq-${id}`, ...(newImage && { NewImage: newImage as never }) },
  } as unknown as DynamoDBRecord;
}

function mkEvent(type: string, taskId = 't-1'): DynamoDBRecord {
  return mkRecord('INSERT', {
    task_id: { S: taskId },
    event_id: { S: `01ABC${type}` },
    event_type: { S: type },
    timestamp: { S: '2026-04-22T04:00:00Z' },
    metadata: { M: { code: { S: 'OK' } } },
  });
}

/** An ``agent_milestone`` event carrying ``metadata.milestone`` — the real
 *  shape the agent emits for pr_created (progress_writer.write_agent_milestone),
 *  which ``effectiveEventType`` unwraps for routing. ``details`` is the
 *  milestone's free-form text: for pr_created the agent puts the PR URL there. */
function mkMilestone(milestone: string, taskId = 't-1', details?: string): DynamoDBRecord {
  return mkRecord('INSERT', {
    task_id: { S: taskId },
    event_id: { S: `01ABC${milestone}` },
    event_type: { S: 'agent_milestone' },
    timestamp: { S: '2026-04-22T04:00:00Z' },
    metadata: { M: { milestone: { S: milestone }, ...(details !== undefined && { details: { S: details } }) } },
  });
}

describe('fanout-task-events: parseStreamRecord', () => {
  test('parses a well-formed INSERT into FanOutEvent', () => {
    const rec = mkEvent('task_completed', 't-parse-1');
    const parsed = parseStreamRecord(rec);
    expect(parsed).not.toBeNull();
    expect(parsed!.task_id).toBe('t-parse-1');
    expect(parsed!.event_type).toBe('task_completed');
    expect(parsed!.metadata).toEqual({ code: 'OK' });
  });

  test('returns null on REMOVE (tombstones are ignored)', () => {
    const rec = mkRecord('REMOVE', undefined);
    expect(parseStreamRecord(rec)).toBeNull();
  });

  test('returns null when NewImage is missing required fields', () => {
    const rec = mkRecord('INSERT', {
      task_id: { S: 't-bad' },
      // missing event_id, event_type, timestamp
    });
    expect(parseStreamRecord(rec)).toBeNull();
  });
});

describe('fanout-task-events: shouldFanOut filter (union of per-channel defaults)', () => {
  const make = (event_type: string): FanOutEvent => ({
    task_id: 't-1',
    event_id: 'e-1',
    event_type,
    timestamp: '2026-04-22T04:00:00Z',
  });

  // Per the fan-out design §6.2, the Slack dispatcher is the only
  // channel that consumes ``task_created`` / ``session_started`` /
  // ``task_timed_out`` — it gates further on ``channel_source ===
  // 'slack'`` so the extra lifecycle signals never reach API / webhook
  // / Linear tasks. That extra gate lives inside the dispatcher, so at
  // the filter layer these events now fan out.
  test.each([
    'task_failed',
    'task_completed',
    'task_cancelled',
    'task_stranded',
    'task_timed_out', // Slack lifecycle
    'task_created', // Slack lifecycle
    'session_started', // Slack lifecycle
    'agent_error',
    'pr_created',
    'approval_requested', // Cedar HITL
    'approval_stranded', // Cedar HITL
    'status_response', // Phase 2 forward-compat
  ])('%s is fanned out (matches at least one channel default)', (t) => {
    expect(shouldFanOut(make(t))).toBe(true);
  });

  test.each([
    // Bare ``agent_milestone`` (no ``metadata.milestone``) stays
    // dropped; wrapped milestones on the ``ROUTABLE_MILESTONES``
    // allowlist route by name — see the agent_milestone routing
    // suite below.
    'agent_milestone',
    'agent_turn',
    'agent_tool_call',
    'agent_tool_result',
    'agent_cost_update',
    'hydration_started',
    'hydration_complete',
    'admission_rejected',
    'something_else',
  ])('%s is NOT fanned out (verbose / internal)', (t) => {
    expect(shouldFanOut(make(t))).toBe(false);
  });
});

describe('fanout-task-events: per-channel filter contract (design §6.2)', () => {
  // Lock in the exact sets from the design doc so a drift in
  // CHANNEL_DEFAULTS surfaces here instead of in production telemetry.
  test('Slack subscribes to terminal + error + approval milestones + status_response + lifecycle (NOT pr_created)', () => {
    const f = CHANNEL_DEFAULTS.slack;
    expect([...f].sort()).toEqual([
      'agent_error',
      'approval_requested',
      'approval_stranded',
      'session_started',
      'status_response',
      'task_cancelled',
      'task_completed',
      'task_created',
      'task_failed',
      'task_stranded',
      'task_timed_out',
    ]);
    // ``pr_created`` is deliberately NOT in the Slack default — the
    // ``task_completed`` message already renders a "View PR" button
    // with the same URL, and posting both would visually duplicate.
    // GitHub keeps ``pr_created`` because the edit-in-place comment
    // benefits from the early checkpoint.
    expect(f.has('pr_created')).toBe(false);
  });

  test('every Slack-default event the dispatcher actually renders today is in NOTIFIABLE_EVENTS (drift guard)', () => {
    // The router subscribes Slack to events the dispatcher must
    // render. ``approval_requested``, ``approval_stranded``, and
    // ``status_response`` are forward-compat (no Slack-side renderer
    // today — the CLI surfaces approval UX; Slack is only in the
    // channel-defaults set so a future Slack-button renderer can
    // light up without changing the router filter). They're allowed
    // to be in CHANNEL_DEFAULTS.slack but absent from
    // NOTIFIABLE_EVENTS — when their emitters land, this test will
    // start failing and force the dispatcher update at the same time.
    // Every OTHER Slack default must be renderable, otherwise
    // telemetry lies. Use ``requireActual`` to bypass the
    // slack-notify mock and read the real exported NOTIFIABLE_EVENTS
    // set.
    const real = jest.requireActual<typeof import('../../src/handlers/slack-notify')>(
      '../../src/handlers/slack-notify',
    );
    const forwardCompat = new Set(['approval_requested', 'approval_stranded', 'status_response']);
    const expectedRenderable = [...CHANNEL_DEFAULTS.slack].filter(
      e => !forwardCompat.has(e),
    );
    for (const eventType of expectedRenderable) {
      expect(real.NOTIFIABLE_EVENTS.has(eventType)).toBe(true);
    }
  });

  test('Email subscribes to task_completed + task_failed + approval_requested only (minimal per §6.2)', () => {
    // Design §6.2 explicitly limits Email to these three types.
    // task_cancelled and task_stranded are NOT delivered via email —
    // the user already knows they cancelled; strands are an operator
    // signal handled via Slack / dashboards.
    const f = CHANNEL_DEFAULTS.email;
    expect([...f].sort()).toEqual([
      'approval_requested',
      'task_completed',
      'task_failed',
    ]);
    expect(f.has('task_cancelled')).toBe(false);
    expect(f.has('task_stranded')).toBe(false);
  });

  test('GitHub subscribes to pr_created + terminal events + task_timed_out (edit-in-place surface)', () => {
    const f = CHANNEL_DEFAULTS.github;
    expect([...f].sort()).toEqual([
      'pr_created',
      'task_cancelled',
      'task_completed',
      'task_failed',
      'task_stranded',
      'task_timed_out',
    ]);
  });

  test('Linear subscribes to pr_created + terminal events + task_timed_out (ADR-016 P4.5 courtesy comment + post-once final-status)', () => {
    // review should-fix: task_timed_out added so a Linear standalone iteration
    // that times out still settles (matches Jira/Slack, which already had it).
    const f = CHANNEL_DEFAULTS.linear;
    expect([...f].sort()).toEqual([
      'approval_decision_recorded',
      'approval_requested',
      'approval_stranded',
      'approval_timed_out',
      'pr_created',
      'task_cancelled',
      'task_completed',
      'task_failed',
      'task_stranded',
      'task_timed_out',
    ]);
  });

  test('Jira subscribes to terminal events + task_timed_out (post-once final-status comment)', () => {
    // Jira's post-once final-status comment. Mirrors Linear but also
    // includes ``task_timed_out`` (a distinct terminal event the
    // orchestrator now emits; Linear's default predates it).
    const f = CHANNEL_DEFAULTS.jira;
    expect([...f].sort()).toEqual([
      'task_cancelled',
      'task_completed',
      'task_failed',
      'task_stranded',
      'task_timed_out',
    ]);
    // Approvals / progress milestones are excluded — Jira has no
    // comment-edit API, so one comment per terminal event, not N.
    expect(f.has('pr_created')).toBe(false);
    expect(f.has('approval_requested')).toBe(false);
  });

  test('agent_error routes only to Slack, not Email or GitHub', () => {
    // Operator-focused event. Email fires once per outcome; GitHub
    // edits in place on PR activity; only Slack surfaces errors
    // directly so on-call can jump in.
    expect(CHANNEL_DEFAULTS.slack.has('agent_error')).toBe(true);
    expect(CHANNEL_DEFAULTS.email.has('agent_error')).toBe(false);
    expect(CHANNEL_DEFAULTS.github.has('agent_error')).toBe(false);
  });
});

describe('fanout-task-events: resolveChannelFilter overrides', () => {
  test('no overrides → channel default', () => {
    expect(resolveChannelFilter('slack')).toBe(CHANNEL_DEFAULTS.slack);
  });

  test('enabled=false returns empty set so no events dispatch', () => {
    const overrides: TaskNotificationsConfig = { email: { enabled: false } };
    expect(resolveChannelFilter('email', overrides).size).toBe(0);
  });

  test('explicit events replace defaults entirely', () => {
    const overrides: TaskNotificationsConfig = {
      slack: { events: ['task_completed'] },
    };
    const f = resolveChannelFilter('slack', overrides);
    expect([...f]).toEqual(['task_completed']);
    // Must NOT include the default agent_error — explicit overrides
    // replace, not augment.
    expect(f.has('agent_error')).toBe(false);
  });

  test('"default" token in an explicit list expands to the channel defaults', () => {
    const overrides: TaskNotificationsConfig = {
      slack: { events: ['default', 'agent_milestone'] },
    };
    const f = resolveChannelFilter('slack', overrides);
    // Inherits every default + the extra opt-in.
    for (const t of CHANNEL_DEFAULTS.slack) expect(f.has(t)).toBe(true);
    expect(f.has('agent_milestone')).toBe(true);
  });

  test('empty events list mutes the channel AND emits a footgun warn', async () => {
    // An empty explicit list is almost always a submission mistake
    // (e.g. ``jq '.events=[]'`` accident). Silent mute would be
    // a silent-failure trap; surface the WARN so operators see it.
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      const overrides: TaskNotificationsConfig = { slack: { events: [] } };
      expect(resolveChannelFilter('slack', overrides).size).toBe(0);
      const warnMeta = warnSpy.mock.calls.map(c => c[1] as Record<string, unknown> | undefined);
      const emptyWarn = warnMeta.find(m => m?.event === 'fanout.resolve.empty_events_override');
      expect(emptyWarn).toBeDefined();
      expect(emptyWarn?.channel).toBe('slack');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('other channels are unaffected when one is overridden', () => {
    const overrides: TaskNotificationsConfig = {
      slack: { enabled: false },
    };
    // Slack silenced — but email still sees terminal events.
    expect(resolveChannelFilter('slack', overrides).size).toBe(0);
    expect(resolveChannelFilter('email', overrides)).toBe(CHANNEL_DEFAULTS.email);
  });
});

describe('fanout-task-events: routeEvent (per-channel dispatch)', () => {
  const mk = (event_type: string): FanOutEvent => ({
    task_id: 't-route',
    event_id: 'e-route',
    event_type,
    timestamp: '2026-04-22T04:00:00Z',
  });

  test('task_completed routes to all five channels (slack, github, linear, jira, email)', async () => {
    // Linear and Jira are both on the dispatcher list:
    // terminal-events fan out to a deterministic platform-side comment
    // for Linear-/Jira-origin tasks. Each dispatcher short-circuits on
    // its own ``channel_source`` gate so non-matching tasks see no
    // observable effect, but the routing layer still counts it as
    // dispatched (the same way Slack's channel_source gate doesn't
    // remove it from the dispatched list for non-Slack tasks).
    const outcome = await routeEvent(mk('task_completed'));
    expect([...outcome.dispatched].sort()).toEqual(['email', 'github', 'jira', 'linear', 'slack']);
    expect(outcome.infraRejections).toEqual([]);
  });

  test('task_cancelled skips Email per §6.2 (Slack + GitHub + Linear + Jira)', async () => {
    // Regression guard against accidentally folding cancelled+stranded
    // into Email via a shared TERMINAL spread — design says Email is
    // minimal (task_completed, task_failed, approval_required only).
    // Linear and Jira are on the terminal-event default alongside
    // Slack + GitHub.
    const outcome = await routeEvent(mk('task_cancelled'));
    expect([...outcome.dispatched].sort()).toEqual(['github', 'jira', 'linear', 'slack']);
  });

  test('task_stranded skips Email per §6.2', async () => {
    const outcome = await routeEvent(mk('task_stranded'));
    expect([...outcome.dispatched].sort()).toEqual(['github', 'jira', 'linear', 'slack']);
  });

  test('task_timed_out routes to Slack + GitHub + Jira + Linear', async () => {
    // ``task_timed_out`` is a distinct terminal event the orchestrator emits.
    const outcome = await routeEvent(mk('task_timed_out'));
    expect([...outcome.dispatched].sort()).toEqual(['github', 'jira', 'linear', 'slack']);
  });

  test('agent_error routes only to Slack', async () => {
    const outcome = await routeEvent(mk('agent_error'));
    expect(outcome.dispatched).toEqual(['slack']);
  });

  test('pr_created routes to GitHub + Linear (ADR-016 P4.5 courtesy comment), not Slack', async () => {
    const outcome = await routeEvent(mk('pr_created'));
    expect([...outcome.dispatched].sort()).toEqual(['github', 'linear']);
    expect(outcome.dispatched).not.toContain('slack');
  });

  test('event with no subscribers returns an empty channel list', async () => {
    // ``agent_milestone`` is not in any channel's default — routing
    // must produce an empty list so the handler records dispatched=0.
    const outcome = await routeEvent(mk('agent_milestone'));
    expect(outcome.dispatched).toEqual([]);
    expect(outcome.infraRejections).toEqual([]);
  });

  test('per-task override silences one channel without affecting others', async () => {
    const overrides: TaskNotificationsConfig = { slack: { enabled: false } };
    const outcome = await routeEvent(mk('task_completed'), overrides);
    expect([...outcome.dispatched].sort()).toEqual(['email', 'github', 'jira', 'linear']);
    expect(outcome.dispatched).not.toContain('slack');
  });
});

describe('fanout-task-events: channel isolation', () => {
  test('one channel rejecting does NOT prevent the others from dispatching', async () => {
    // Simulate a Slack infra failure by making the dispatchSlackEvent
    // mock reject with a non-SlackApiError throw (SlackApiError would be
    // swallowed at the dispatcher boundary — see the SlackApiError
    // suppression test below). The router's ``Promise.allSettled`` must
    // record Slack as rejected while Email + GitHub complete normally.
    // The assertions verify two independent signals:
    //   (1) the other two dispatchers' work actually ran (proving the
    //       channels were attempted, not short-circuited)
    //   (2) Slack is omitted from the ``dispatched`` return so batch
    //       telemetry reflects reality
    mockDispatchSlackEvent.mockReset().mockRejectedValueOnce(
      Object.assign(new Error('slack infra down'), { name: 'ProvisionedThroughputExceededException' }),
    );
    const loggerModule = await import('../../src/handlers/shared/logger');
    const originalInfo = loggerModule.logger.info.bind(loggerModule.logger);
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    const observedEvents: string[] = [];
    const infoSpy = jest.spyOn(loggerModule.logger, 'info').mockImplementation(
      (msg: string, meta?: Record<string, unknown>) => {
        const ev = meta?.event as string | undefined;
        if (ev) observedEvents.push(ev);
        return originalInfo(msg, meta);
      },
    );
    try {
      const outcome = await routeEvent({
        task_id: 't-isol',
        event_id: 'e-isol',
        event_type: 'task_completed',
        timestamp: '2026-04-22T04:00:00Z',
      });

      // (1) Email ran its dispatch path (GitHub short-circuits on
      // "task not found" because the shared DDB mock returns no Item —
      // that's fine; the key invariant is that one channel's failure
      // doesn't block the others). Slack's dispatcher was invoked
      // exactly once even though it rejected.
      expect(observedEvents).toContain('fanout.email.dispatch_stub');
      expect(mockDispatchSlackEvent).toHaveBeenCalledTimes(1);

      // (2) Telemetry truthfulness: Slack must NOT be in ``dispatched``
      // because its dispatcher rejected. Email + GitHub + Linear + Jira
      // are. Linear and Jira are on the terminal-event
      // dispatcher list; for non-Linear/non-Jira tasks (this test omits
      // channel_source — those dispatchers short-circuit early but still
      // resolve cleanly so they count as dispatched).
      expect([...outcome.dispatched].sort()).toEqual(['email', 'github', 'jira', 'linear']);
      expect(outcome.dispatched).not.toContain('slack');

      // (3) Slack landed in ``infraRejections`` so the handler will
      // flag this record for partial-batch retry. Without this signal,
      // a transient Slack-side DDB throttle would be a permanent drop.
      expect(outcome.infraRejections).toEqual(['slack']);

      // The rejection surfaces in a warn log so operators can alert on it.
      const warnCalls = warnSpy.mock.calls.map(c => c[1] as Record<string, unknown> | undefined);
      const rejectedWarn = warnCalls.find(meta => meta?.event === 'fanout.dispatcher.rejected');
      expect(rejectedWarn).toBeDefined();
      expect(rejectedWarn?.channel).toBe('slack');
      // The warn flags the rejection as retryable so operators can
      // tell the difference between a noisy infra blip (this) and a
      // channel-terminal swallow like ``channel_not_found`` (which
      // emits ``fanout.slack.api_error`` instead).
      expect(rejectedWarn?.retryable).toBe(true);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      mockDispatchSlackEvent.mockReset();
    }
  });

  test('SlackApiError from the dispatcher is swallowed (counted as dispatched)', async () => {
    // Slack API errors like ``channel_not_found`` are not recoverable
    // by a Lambda retry. The fanout Slack dispatcher catches
    // SlackApiError internally and logs ``fanout.slack.api_error``
    // without propagating, so the router treats Slack as dispatched.
    // This keeps Lambda from burning retries on a bot-token misroute
    // while still surfacing the failure in CloudWatch.
    const { SlackApiError } = jest.requireMock<typeof import('../../src/handlers/slack-notify')>(
      '../../src/handlers/slack-notify',
    );
    mockDispatchSlackEvent.mockReset().mockRejectedValueOnce(
      new SlackApiError('slack chat.postMessage failed: channel_not_found'),
    );
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      const outcome = await routeEvent({
        task_id: 't-api-err',
        event_id: 'e-api-err',
        event_type: 'task_completed',
        timestamp: '2026-05-05T00:00:00Z',
      });

      // Slack is listed as dispatched despite the API error — the
      // router never saw a rejection because the dispatcher swallowed
      // it. The router-level ``fanout.dispatcher.rejected`` warn must
      // NOT fire for this case, and ``infraRejections`` must NOT
      // include Slack (so the handler does not push the record into
      // ``batchItemFailures`` — Lambda must not waste retries on
      // ``channel_not_found``).
      expect(outcome.dispatched).toContain('slack');
      expect(outcome.infraRejections).not.toContain('slack');
      const rejected = warnSpy.mock.calls.find(
        c => (c[1] as Record<string, unknown> | undefined)?.event === 'fanout.dispatcher.rejected',
      );
      expect(rejected).toBeUndefined();
      // The swallow was observable via ``fanout.slack.api_error``.
      const apiErr = warnSpy.mock.calls.find(
        c => (c[1] as Record<string, unknown> | undefined)?.event === 'fanout.slack.api_error',
      );
      expect(apiErr).toBeDefined();
    } finally {
      warnSpy.mockRestore();
      mockDispatchSlackEvent.mockReset();
    }
  });
});

describe('fanout-task-events: handler', () => {
  test('dispatches only filtered events', async () => {
    const event: DynamoDBStreamEvent = {
      Records: [
        mkEvent('agent_turn'), // dropped (verbose)
        mkEvent('task_completed'), // dispatched
        mkEvent('agent_cost_update'), // dropped
        mkEvent('pr_created'), // dispatched
      ],
    };
    // Must not throw; the log-only dispatchers just call logger.info.
    // Handler returns a ``DynamoDBBatchResponse`` so ``reportBatchItemFailures``
    // semantics are honored end-to-end. Empty ``batchItemFailures``
    // means every record succeeded from the event-source-mapping's perspective.
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });
  });

  test('per-task cap drops events beyond 20 per invocation', async () => {
    const records: DynamoDBRecord[] = [];
    // 25 milestones for the same task.
    for (let i = 0; i < 25; i++) {
      records.push(mkEvent('agent_milestone', 't-chatty'));
    }
    const event: DynamoDBStreamEvent = { Records: records };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });
    // No strong assertion possible without mocking logger — but the
    // call must not throw, and the cap path is exercised.
  });

  test('malformed records are dropped, not thrown', async () => {
    const event: DynamoDBStreamEvent = {
      Records: [
        mkRecord('INSERT', undefined),
        mkRecord('INSERT', { task_id: { S: 'x' } }), // missing fields
        mkEvent('task_completed'),
      ],
    };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });
  });

  test('REMOVE events are skipped', async () => {
    const event: DynamoDBStreamEvent = {
      Records: [mkRecord('REMOVE', undefined)],
    };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });
  });
});

// ---------------------------------------------------------------------------
// Chunk J — GitHub dispatcher integration
// ---------------------------------------------------------------------------

describe('fanout-task-events: GitHub dispatcher (Chunk J)', () => {
  const TASK_RECORD_BASE = {
    task_id: 't-gh',
    user_id: 'u-1',
    status: 'COMPLETED',
    repo: 'owner/repo',
    pr_number: 42,
    branch_name: 'bgagent/t-gh/fix',
    channel_source: 'api',
    status_created_at: 'COMPLETED#2026-04-30T12:00:00Z',
    created_at: '2026-04-30T11:50:00Z',
    updated_at: '2026-04-30T12:00:00Z',
  };

  beforeEach(() => {
    // Per-test-suite reset. After ``mockReset`` we re-establish a
    // permissive default so a test that forgets to script GetCommand
    // doesn't crash with a TypeError. Uses an implementation that
    // dispatches by command type so the GitHub + Linear dispatchers
    // can both call ``send`` (Get from each dispatcher, Update from
    // GitHub) without the test having to script every call sequence.
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Update') return Promise.resolve({});
      // Default Get → no Item (test overrides with ``mockResolvedValueOnce``
      // BEFORE invoking the handler). Pre-existing tests pass ``Item: TASK_RECORD_BASE``
      // via ``mockResolvedValueOnce`` chains; that takes precedence over this
      // impl thanks to mockResolvedValueOnce's stacking semantics.
      return Promise.resolve({ Item: undefined });
    });
    mockUpsertTaskComment.mockReset();
    mockRenderCommentBody.mockReset().mockReturnValue('rendered body');
    mockLoadRepoConfig.mockReset().mockResolvedValue(null);
    mockResolveGitHubToken.mockReset().mockResolvedValue('ghp_fake');
    mockClearTokenCache.mockReset();
    // Linear dispatcher's postIssueComment runs in parallel with the
    // GitHub dispatcher under the fan-out wiring. Stub it as
    // a no-op for these GitHub-focused tests so a non-Linear-channel
    // task short-circuits inside the dispatcher (channel_source ===
    // 'api' / 'github'). Pre-existing tests don't assert on it.
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: true });
  });

  test('first terminal event POSTs a new comment and persists the comment_id to TaskTable', async () => {
    // Get task record → upsert creates → UpdateItem persists.
    mockDdbSend
      .mockResolvedValueOnce({ Item: TASK_RECORD_BASE }) // GetCommand
      .mockResolvedValueOnce({}); // UpdateCommand
    mockUpsertTaskComment.mockResolvedValueOnce({
      commentId: 555,
      created: true,
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    expect(mockUpsertTaskComment).toHaveBeenCalledTimes(1);
    const upsertArg = mockUpsertTaskComment.mock.calls[0][0];
    expect(upsertArg).toMatchObject({
      repo: 'owner/repo',
      issueOrPrNumber: 42,
      token: 'ghp_fake',
      existingCommentId: undefined,
    });
    // Scenario 7-ext (redeploy) BLOCKER regression: the dispatcher
    // used to carry ``existingEtag`` for an ``If-Match`` PATCH header
    // that GitHub rejects with HTTP 400. The field must no longer be
    // passed on.
    expect(upsertArg).not.toHaveProperty('existingEtag');
    // UpdateCommand fired with the new id (no etag persistence). Find it
    // by command type rather than index — Linear's dispatcher ALSO
    // calls GetCommand against the same shared mock, so the
    // call sequence is no longer a deterministic [Get, Update].
    const updateCall = mockDdbSend.mock.calls.find(
      ([cmd]) => (cmd as { _type?: string })._type === 'Update',
    );
    expect(updateCall).toBeDefined();
    const update = updateCall![0] as {
      input: {
        ExpressionAttributeValues: Record<string, unknown>;
        UpdateExpression: string;
        ConditionExpression: string;
      };
    };
    expect(update.input.ExpressionAttributeValues[':cid']).toBe(555);
    expect(update.input.UpdateExpression).toBe('SET github_comment_id = :cid');
    expect(update.input.UpdateExpression).not.toMatch(/etag/);
    // First-ever POST guard: refuse to overwrite a sibling's comment id
    // that might have landed between our GetItem and this UpdateItem.
    expect(update.input.ConditionExpression).toContain('attribute_not_exists(github_comment_id)');
  });

  test('subsequent event passes the persisted comment_id so the helper PATCHes', async () => {
    // Both dispatchers (GitHub + Linear) call GetCommand against the
    // shared mock; provide the task record for both calls. PATCH path:
    // no UpdateCommand on a PATCH because there's no new state.
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') {
        return Promise.resolve({ Item: { ...TASK_RECORD_BASE, github_comment_id: 555 } });
      }
      return Promise.resolve({});
    });
    mockUpsertTaskComment.mockResolvedValueOnce({
      commentId: 555,
      created: false,
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    const upsertArg = mockUpsertTaskComment.mock.calls[0][0];
    expect(upsertArg.existingCommentId).toBe(555);
    // No UpdateCommand fired — the PATCH path skips ``saveCommentState``
    // since there's no new state. Linear's dispatcher only does a Get
    // (then short-circuits on channel_source !== 'linear' for this 'api'
    // task), so the only sends are: GitHub-Get, Linear-Get. No Update.
    const updateCalls = mockDdbSend.mock.calls.filter(
      ([cmd]) => (cmd as { _type?: string })._type === 'Update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  test('task with no issue_number and no pr_number skips the GitHub dispatcher', async () => {
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') {
        return Promise.resolve({
          Item: { ...TASK_RECORD_BASE, pr_number: undefined, issue_number: undefined },
        });
      }
      return Promise.resolve({});
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    expect(mockUpsertTaskComment).not.toHaveBeenCalled();
    // No UpdateCommand fired — nothing to persist. Both dispatchers
    // ran their Get (Linear short-circuits on channel_source) but no
    // writes happened.
    const updateCalls = mockDdbSend.mock.calls.filter(
      ([cmd]) => (cmd as { _type?: string })._type === 'Update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  test('missing task record (TTL race) → skip without throwing', async () => {
    mockDdbSend.mockResolvedValueOnce({ Item: undefined });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-missing')] };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });

    expect(mockUpsertTaskComment).not.toHaveBeenCalled();
  });

  test('upsertTaskComment rejection escalates to partial-batch retry', async () => {
    // An earlier router swallowed any dispatcher rejection, which hid
    // transient GitHub 5xxs as permanent drops. Now an
    // upsertTaskComment rejection lands in ``infraRejections`` and
    // the handler escalates the record for partial-batch retry —
    // matching the legacy ``SlackNotifyFn`` semantic where infra
    // errors triggered Lambda retry.
    mockDdbSend.mockResolvedValueOnce({ Item: TASK_RECORD_BASE });
    mockUpsertTaskComment.mockRejectedValueOnce(new Error('github 500'));

    const event = { Records: [mkEvent('task_completed', 't-gh')] } as DynamoDBStreamEvent;
    const result = await handler(event);
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe(event.Records[0].dynamodb?.SequenceNumber);
    // No UpdateCommand fires (no id to persist from a failed upsert).
    const updateCalls = mockDdbSend.mock.calls.filter(
      c => (c[0] as { _type?: string })._type === 'Update',
    );
    expect(updateCalls).toHaveLength(0);
  });

  test('dispatcher does NOT forward an If-Match-style ETag to upsertTaskComment (BLOCKER regression)', async () => {
    // Scenario 7-ext (redeploy) found that GitHub rejects any PATCH
    // on an issue comment carrying a conditional header with HTTP 400
    // ("Conditional request headers are not allowed in unsafe requests
    // unless supported by the endpoint"). The fanout dispatcher must
    // not carry an etag through to the helper, even when stray
    // ``github_comment_etag`` data exists on legacy TaskRecords from
    // before this fix landed.
    mockDdbSend
      .mockResolvedValueOnce({
        Item: {
          ...TASK_RECORD_BASE,
          github_comment_id: 555,
          // Legacy field — must be ignored by the new code path.
          github_comment_etag: '"legacy-etag-from-before-fix"',
        },
      });
    mockUpsertTaskComment.mockResolvedValueOnce({
      commentId: 555,
      created: false,
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    const upsertArg = mockUpsertTaskComment.mock.calls[0][0];
    expect(upsertArg.existingCommentId).toBe(555);
    expect(upsertArg).not.toHaveProperty('existingEtag');
  });

  test('404 → POST fallback persists new comment id with a prev-id condition guard', async () => {
    // Race guard (silent-failure review SIG-3): when the cached
    // comment was deleted upstream and the helper POSTed a new one,
    // the UpdateItem must require ``github_comment_id = :prev`` so
    // we cannot silently overwrite a sibling fanout invocation that
    // already re-posted (or that beat us to writing a fresh id).
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') {
        return Promise.resolve({
          Item: { ...TASK_RECORD_BASE, github_comment_id: 555 },
        });
      }
      return Promise.resolve({});
    });
    mockUpsertTaskComment.mockResolvedValueOnce({
      commentId: 999, // new id from the fallback POST
      created: true,
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    // Find the UpdateCommand by command type (Linear dispatcher's
    // GetCommand sits between GitHub's Get and Update).
    const updateCall = mockDdbSend.mock.calls.find(
      ([cmd]) => (cmd as { _type?: string })._type === 'Update',
    );
    expect(updateCall).toBeDefined();
    const update = updateCall![0] as {
      input: {
        ExpressionAttributeValues: Record<string, unknown>;
        UpdateExpression: string;
        ConditionExpression: string;
      };
    };
    expect(update.input.ExpressionAttributeValues[':cid']).toBe(999);
    expect(update.input.ExpressionAttributeValues[':prev']).toBe(555);
    expect(update.input.ConditionExpression).toContain('github_comment_id = :prev');
    expect(update.input.ConditionExpression).not.toContain('attribute_not_exists(github_comment_id)');
  });

  test('400 from PATCH surfaces as fanout.dispatcher.rejected without duplicate POST (If-Match regression guard)', async () => {
    // End-to-end version of silent-failure review MINOR-1: if a
    // future refactor accidentally reintroduces an If-Match (or any
    // conditional header) header, GitHub returns HTTP 400 for the
    // PATCH. The fanout handler must NOT retry via POST (only 404
    // triggers the fallback) and must NOT persist anything new. The
    // 400 surfaces as a warn through the batch-level
    // ``fanout.dispatcher.rejected`` log instead.
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      mockDdbSend.mockResolvedValueOnce({
        Item: { ...TASK_RECORD_BASE, github_comment_id: 555 },
      });
      const { GitHubCommentError } = jest.requireMock<typeof import('../../src/handlers/shared/github-comment')>(
        '../../src/handlers/shared/github-comment',
      );
      mockUpsertTaskComment.mockRejectedValueOnce(
        new GitHubCommentError(
          'PATCH /repos/owner/repo/issues/comments/555 failed: HTTP 400',
          400,
        ),
      );

      const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
      await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });

      // No UpdateCommand fires — the 400 path has nothing to persist.
      const updateCalls = mockDdbSend.mock.calls.filter(
        c => (c[0] as { _type?: string })._type === 'Update',
      );
      expect(updateCalls).toHaveLength(0);

      // GitHub 4xx (excluding 401 +
      // 404 which have dedicated handling) is treated as a
      // **channel-terminal** error. The dispatcher swallows it via a
      // dedicated ``fanout.github.api_error`` warn, NOT a generic
      // ``fanout.dispatcher.rejected``. This keeps Lambda from
      // burning retries on a fundamentally bad request — symmetric
      // with the SlackApiError swallow on ``channel_not_found``.
      const apiErrWarn = warnSpy.mock.calls.find(
        c => (c[1] as Record<string, unknown> | undefined)?.event === 'fanout.github.api_error',
      );
      expect(apiErrWarn).toBeDefined();
      expect((apiErrWarn?.[1] as Record<string, unknown>).http_status).toBe(400);
      expect(String((apiErrWarn?.[1] as Record<string, unknown>).error)).toContain('HTTP 400');

      // ``fanout.dispatcher.rejected`` must NOT fire — it is reserved
      // for retryable infra rejections under the new contract.
      const rejectedWarn = warnSpy.mock.calls.find(
        c => (c[1] as Record<string, unknown> | undefined)?.event === 'fanout.dispatcher.rejected',
      );
      expect(rejectedWarn).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test.each([403, 429])(
    'HTTP %s from GitHub escalates to partial-batch retry (rate-limit carve-out)',
    async (httpStatus) => {
      // 403 ("API rate limit exceeded") and 429 ("Too Many Requests")
      // are 4xx but transient. A blanket 4xx
      // swallow would permanently drop entire reconciliation waves
      // under sustained rate-limiting. The carve-out re-classifies
      // them as infra rejections so the record retries until the
      // rate-limit window clears (or DLQs after retryAttempts).
      mockDdbSend.mockResolvedValueOnce({
        Item: { ...TASK_RECORD_BASE, github_comment_id: 555 },
      });
      const { GitHubCommentError } = jest.requireMock<typeof import('../../src/handlers/shared/github-comment')>(
        '../../src/handlers/shared/github-comment',
      );
      mockUpsertTaskComment.mockRejectedValueOnce(
        new GitHubCommentError(
          `PATCH /repos/owner/repo/issues/comments/555 failed: HTTP ${httpStatus}`,
          httpStatus,
        ),
      );

      const record = mkEvent('task_completed', 't-gh');
      const result = await handler({ Records: [record] });

      // Record IS in batchItemFailures — Lambda will replay until
      // the rate-limit window opens. Critical: the swallow-as-terminal
      // path would have produced an empty array (silent drop).
      expect(result.batchItemFailures).toEqual([{ itemIdentifier: record.dynamodb?.SequenceNumber }]);
    },
  );

  test('falls back to issue_number when pr_number is absent', async () => {
    // Webhook-submitted issue tasks are the common real-world surface.
    mockDdbSend
      .mockResolvedValueOnce({
        Item: { ...TASK_RECORD_BASE, pr_number: undefined, issue_number: 7 },
      })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    expect(mockUpsertTaskComment.mock.calls[0][0].issueOrPrNumber).toBe(7);
  });

  test('loadRepoConfig throwing a transient error falls back to the platform default token', async () => {
    // DDB throttling must not black-hole GitHub comments;
    // the dispatcher falls back to the platform default ARN so
    // one flaky invocation doesn't silence the whole fleet.
    mockLoadRepoConfig.mockRejectedValueOnce(
      Object.assign(new Error('rate exceeded'), { name: 'ProvisionedThroughputExceededException' }),
    );
    mockDdbSend
      .mockResolvedValueOnce({ Item: TASK_RECORD_BASE })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    // Fallback to the platform env-var ARN (set at the top of this file).
    expect(mockResolveGitHubToken).toHaveBeenCalledWith('arn:aws:secretsmanager:us-east-1:0:secret:platform');
  });

  test('resolveGitHubToken throwing causes the dispatcher to skip without calling upsertTaskComment', async () => {
    // When Secrets Manager fails, we must NOT
    // attempt to write a comment with an undefined token.
    mockDdbSend.mockResolvedValueOnce({ Item: TASK_RECORD_BASE });
    mockResolveGitHubToken.mockRejectedValueOnce(new Error('secrets manager down'));

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });

    expect(mockUpsertTaskComment).not.toHaveBeenCalled();
  });

  test('saveCommentState ConditionalCheckFailed (task evicted) logs at INFO not ERROR', async () => {
    // Benign: the task was TTL-evicted between the Get and the
    // Update. Subsequent events for this task will also skip, so
    // no duplicate-comment risk. Must NOT alarm operators.
    //
    // Linear dispatcher also calls Get against the same mock;
    // dispatch on command type so its Get returns the same Item but
    // the GitHub UpdateCommand specifically rejects.
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') return Promise.resolve({ Item: TASK_RECORD_BASE });
      if (cmd?._type === 'Update') {
        return Promise.reject(
          Object.assign(new Error('condition failed'), { name: 'ConditionalCheckFailedException' }),
        );
      }
      return Promise.resolve({});
    });
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });

    // Upsert fired (comment posted); handler didn't throw.
    expect(mockUpsertTaskComment).toHaveBeenCalledTimes(1);
  });

  test('saveCommentState non-conditional failure (DDB throttling) logs at ERROR with error_id', async () => {
    // Non-ConditionalCheckFailed failures leave the task
    // without a comment_id, so the next event will duplicate. This
    // is a real persistence bug that must alarm distinctly.
    const errorSpy = jest.fn();
    jest.spyOn(
      (await import('../../src/handlers/shared/logger')).logger,
      'error',
    ).mockImplementation(errorSpy);

    // Linear dispatcher also calls Get; dispatch by command type so
    // it gets the Item (then short-circuits on channel_source !==
    // 'linear') while GitHub's Update specifically throttles.
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') return Promise.resolve({ Item: TASK_RECORD_BASE });
      if (cmd?._type === 'Update') {
        return Promise.reject(
          Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }),
        );
      }
      return Promise.resolve({});
    });
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    // The dedicated error_id tag must fire so operators can alarm on it.
    const errorCall = errorSpy.mock.calls.find(
      c => (c[1] as Record<string, unknown> | undefined)?.error_id === 'FANOUT_GITHUB_PERSIST_FAILED',
    );
    expect(errorCall).toBeDefined();
  });

  test('401 from GitHub clears the token cache and retries once with a fresh token', async () => {
    // Token rotation recovery. The first upsert rejects with
    // 401, the dispatcher evicts the cache, re-fetches, and retries.
    // We import the (mocked) class fresh so ``instanceof`` in the
    // handler matches the instance the test throws.
    const { GitHubCommentError } = jest.requireMock<typeof import('../../src/handlers/shared/github-comment')>(
      '../../src/handlers/shared/github-comment',
    );
    mockDdbSend
      .mockResolvedValueOnce({ Item: TASK_RECORD_BASE })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment
      .mockRejectedValueOnce(new GitHubCommentError('unauthorized', 401))
      .mockResolvedValueOnce({ commentId: 1, created: true });
    // Two token fetches — stale then fresh.
    mockResolveGitHubToken
      .mockResolvedValueOnce('ghp_stale')
      .mockResolvedValueOnce('ghp_fresh');

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    expect(mockClearTokenCache).toHaveBeenCalledTimes(1);
    expect(mockUpsertTaskComment).toHaveBeenCalledTimes(2);
    // Retry carried the fresh token.
    expect(mockUpsertTaskComment.mock.calls[1][0].token).toBe('ghp_fresh');
  });

  test('a 401 that persists after the token refresh is swallowed, not retried', async () => {
    // The token is expired or revoked: the freshly read secret is refused too,
    // and redelivering the record cannot change that. Leaving it retryable costs
    // three more invocations (each dispatching every other channel again) and a
    // DLQ entry per event until an operator replaces the token.
    const { GitHubCommentError } = jest.requireMock<typeof import('../../src/handlers/shared/github-comment')>(
      '../../src/handlers/shared/github-comment',
    );
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      mockDdbSend.mockResolvedValueOnce({ Item: TASK_RECORD_BASE });
      mockUpsertTaskComment
        .mockRejectedValueOnce(new GitHubCommentError('unauthorized', 401))
        .mockRejectedValueOnce(new GitHubCommentError('unauthorized', 401));

      const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
      await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });

      // One refresh, one retry — then it stops.
      expect(mockClearTokenCache).toHaveBeenCalledTimes(1);
      expect(mockUpsertTaskComment).toHaveBeenCalledTimes(2);
      const warns = warnSpy.mock.calls.map(c => c[1] as Record<string, unknown> | undefined);
      expect(warns.find(meta => meta?.event === 'fanout.github.api_error')).toMatchObject({
        task_id: 't-gh',
        http_status: 401,
      });
      expect(warns.find(meta => meta?.event === 'fanout.dispatcher.rejected')).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a retryable failure of the retry after a 401 still escalates to partial-batch retry', async () => {
    // Only the repeated 401 is final. A 5xx answered to the fresh token is as
    // transient as on a first attempt.
    const { GitHubCommentError } = jest.requireMock<typeof import('../../src/handlers/shared/github-comment')>(
      '../../src/handlers/shared/github-comment',
    );
    mockDdbSend.mockResolvedValueOnce({ Item: TASK_RECORD_BASE });
    mockUpsertTaskComment
      .mockRejectedValueOnce(new GitHubCommentError('unauthorized', 401))
      .mockRejectedValueOnce(new GitHubCommentError('bad gateway', 502));

    const record = mkEvent('task_completed', 't-gh');
    const result = await handler({ Records: [record] });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: record.dynamodb?.SequenceNumber }]);
  });

  test('per-repo github_token_secret_arn override takes precedence over platform default', async () => {
    mockLoadRepoConfig.mockResolvedValueOnce({
      repo: 'owner/repo',
      status: 'active',
      onboarded_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      github_token_secret_arn: 'arn:repo-specific',
    });
    mockDdbSend
      .mockResolvedValueOnce({ Item: TASK_RECORD_BASE })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await handler(event);

    expect(mockResolveGitHubToken).toHaveBeenCalledWith('arn:repo-specific');
  });

  // ---- PR link at pr_created: the task record gets pr_url only at the end ----

  test('pr_created shows the PR link from the milestone when the task record has no pr_url yet', async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Item: { ...TASK_RECORD_BASE, status: 'RUNNING' } })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    await handler({
      Records: [mkMilestone('pr_created', 't-gh', 'https://github.com/owner/repo/pull/42')],
    });

    const renderArg = mockRenderCommentBody.mock.calls[0][0];
    expect(renderArg.latestEventType).toBe('pr_created');
    expect(renderArg.prUrl).toBe('https://github.com/owner/repo/pull/42');
  });

  test('the pr_url of the task record wins over the milestone text', async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Item: { ...TASK_RECORD_BASE, pr_url: 'https://github.com/owner/repo/pull/42' } })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    await handler({
      Records: [mkMilestone('pr_created', 't-gh', 'https://github.com/owner/repo/pull/99')],
    });

    expect(mockRenderCommentBody.mock.calls[0][0].prUrl).toBe('https://github.com/owner/repo/pull/42');
  });

  test('a terminal event takes no PR link from its own metadata', async () => {
    // Only the pr_created milestone is known to carry the PR URL as its text.
    mockDdbSend.mockResolvedValueOnce({ Item: TASK_RECORD_BASE }).mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    await handler({
      Records: [mkRecord('INSERT', {
        task_id: { S: 't-gh' },
        event_id: { S: '01ABCtask_failed' },
        event_type: { S: 'task_failed' },
        timestamp: { S: '2026-04-22T04:00:00Z' },
        metadata: { M: { details: { S: 'https://example.com/not-a-pull-request' } } },
      })],
    });

    expect(mockRenderCommentBody.mock.calls[0][0].prUrl).toBeNull();
  });

  // ---- Timeout (#583) ----

  test('a timed-out task gets its comment updated', async () => {
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') {
        return Promise.resolve({
          Item: { ...TASK_RECORD_BASE, status: 'TIMED_OUT', github_comment_id: 555 },
        });
      }
      return Promise.resolve({});
    });
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 555, created: false });

    await handler({ Records: [mkEvent('task_timed_out', 't-gh')] });

    expect(mockUpsertTaskComment).toHaveBeenCalledTimes(1);
    expect(mockUpsertTaskComment.mock.calls[0][0].existingCommentId).toBe(555);
    expect(mockRenderCommentBody.mock.calls[0][0]).toMatchObject({
      status: 'TIMED_OUT',
      latestEventType: 'task_timed_out',
    });
  });

  // ---- Number-coercion regression (found in deploy validation) ----

  test('TaskRecord with string-typed cost_usd/duration_s renders without throwing (DDB Number coercion)', async () => {
    // Regression: the agent stores cost and duration as DynamoDB
    // strings. ``renderCommentBody`` calls
    // ``costUsd.toFixed(4)`` which throws TypeError on a string,
    // causing every terminal event on a pr_iteration task to be
    // rejected by the dispatcher. The fan-out boundary must coerce.
    mockDdbSend
      .mockResolvedValueOnce({
        Item: {
          ...TASK_RECORD_BASE,
          cost_usd: '0.20939010000000002',
          duration_s: '96.0',
        },
      })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });

    expect(mockRenderCommentBody).toHaveBeenCalledTimes(1);
    const renderArg = mockRenderCommentBody.mock.calls[0][0];
    // Coerced to finite numbers so ``.toFixed`` downstream works.
    expect(typeof renderArg.costUsd).toBe('number');
    expect(renderArg.costUsd).toBeCloseTo(0.2094, 4);
    expect(typeof renderArg.durationS).toBe('number');
    expect(renderArg.durationS).toBe(96);
    // Upsert reached the HTTP layer — no TypeError short-circuit.
    expect(mockUpsertTaskComment).toHaveBeenCalledTimes(1);
  });

  test('non-finite string cost collapses to null and emits a warn (surfaces writer bugs)', async () => {
    // Defense-in-depth: a corrupt ``cost_usd`` that parses to ``NaN``
    // must not produce a ``$NaN`` row. The coercion returns ``null``
    // so the optional render branch stays off, but must also emit a
    // ``fanout.numeric_coercion_failed`` warn so the writer bug is
    // not silently absorbed.
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      mockDdbSend
        .mockResolvedValueOnce({
          Item: { ...TASK_RECORD_BASE, cost_usd: 'not-a-number', duration_s: null },
        })
        .mockResolvedValueOnce({});
      mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

      const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
      await handler(event);

      const renderArg = mockRenderCommentBody.mock.calls[0][0];
      expect(renderArg.costUsd).toBeNull();
      expect(renderArg.durationS).toBeNull();

      const warnCall = warnSpy.mock.calls.find(
        c => (c[1] as Record<string, unknown> | undefined)?.event === 'numeric.coercion_failed',
      );
      expect(warnCall).toBeDefined();
      expect((warnCall?.[1] as Record<string, unknown>).field).toBe('cost_usd');
      expect((warnCall?.[1] as Record<string, unknown>).raw).toBe('not-a-number');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('absent cost_usd / duration_s fields (not just null) render as absent without warning', async () => {
    // The DDB Item may simply omit the attributes (task still RUNNING
    // at the time of the event). ``undefined`` inputs must not warn —
    // they're not corrupt, they're just not set yet.
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      const base = { ...TASK_RECORD_BASE } as Record<string, unknown>;
      delete base.cost_usd;
      delete base.duration_s;
      mockDdbSend.mockResolvedValueOnce({ Item: base }).mockResolvedValueOnce({});
      mockUpsertTaskComment.mockResolvedValueOnce({ commentId: 1, created: true });

      const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-gh')] };
      await handler(event);

      const renderArg = mockRenderCommentBody.mock.calls[0][0];
      expect(renderArg.costUsd).toBeNull();
      expect(renderArg.durationS).toBeNull();

      const coercionWarns = warnSpy.mock.calls.filter(
        c => (c[1] as Record<string, unknown> | undefined)?.event === 'numeric.coercion_failed',
      );
      expect(coercionWarns).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Slack dispatcher integration
// ---------------------------------------------------------------------------

describe('fanout-task-events: Slack dispatcher', () => {
  // Confirm the Slack dispatcher is wired into the router and receives
  // the parsed FanOutEvent (not a raw DynamoDB stream record). Detailed
  // per-behaviour coverage (dedup, thread management, reactions, session
  // cleanup) lives in ``slack-notify.test.ts``.

  beforeEach(() => {
    mockDdbSend.mockReset().mockResolvedValue({ Item: undefined });
    mockDispatchSlackEvent.mockReset().mockResolvedValue(undefined);
  });

  test('task_completed invokes the Slack dispatcher with the parsed event + shared ddb client', async () => {
    const event: DynamoDBStreamEvent = {
      Records: [mkEvent('task_completed', 't-slack')],
    };
    await handler(event);

    expect(mockDispatchSlackEvent).toHaveBeenCalledTimes(1);
    const [parsedEvent, ddbClient] = mockDispatchSlackEvent.mock.calls[0];
    // Event is the pre-parsed FanOutEvent shape, not a raw stream record.
    expect(parsedEvent).toMatchObject({
      task_id: 't-slack',
      event_type: 'task_completed',
    });
    // Routing threads the handler's shared DocumentClient through —
    // otherwise every dispatched event would pay a fresh client init.
    expect(ddbClient).toBeDefined();
  });

  test('task_created fans out (Slack lifecycle event)', async () => {
    // ``task_created`` used to be dropped at the
    // filter layer to keep integrations quiet by default. The Slack
    // dispatcher now gates further on ``channel_source === 'slack'``,
    // so re-admitting it at the filter is safe.
    const event: DynamoDBStreamEvent = {
      Records: [mkEvent('task_created', 't-slack-created')],
    };
    await handler(event);

    expect(mockDispatchSlackEvent).toHaveBeenCalledTimes(1);
    expect(mockDispatchSlackEvent.mock.calls[0][0].event_type).toBe('task_created');
  });

  test('session_started and task_timed_out reach the Slack dispatcher', async () => {
    const event: DynamoDBStreamEvent = {
      Records: [
        mkEvent('session_started', 't-slack-ss'),
        mkEvent('task_timed_out', 't-slack-to'),
      ],
    };
    await handler(event);

    const types = mockDispatchSlackEvent.mock.calls.map(c => c[0].event_type);
    expect(types.sort()).toEqual(['session_started', 'task_timed_out']);
  });

  test('Slack dispatcher infra rejection escalates record to partial-batch retry', async () => {
    // An infra error inside the
    // Slack dispatcher (DDB throttling on the task GetItem, Secrets
    // Manager 5xx, transient Slack API timeout) must NOT be silently
    // dropped. The handler routes the rejection through the
    // ``infraRejections`` channel and pushes the record into
    // ``batchItemFailures`` so Lambda retries it — the retry semantic a
    // dedicated Slack stream consumer used to provide.
    mockDispatchSlackEvent.mockReset().mockRejectedValueOnce(
      new Error('slack side ddb throttled'),
    );

    const record = mkEvent('task_completed', 't-slack-fail');
    const result = await handler({ Records: [record] });
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: record.dynamodb?.SequenceNumber }]);
  });

  test('Slack dispatcher SlackApiError swallow does NOT escalate to retry', async () => {
    // The other side of the boundary: ``channel_not_found`` and
    // similar terminal Slack API errors are wrapped in SlackApiError
    // and swallowed inside ``dispatchToSlack``. The router never sees
    // the rejection so the record advances cleanly. Pinning this
    // distinction prevents a future "let's just retry everything"
    // refactor from burning Lambda retries on channel_not_found.
    const { SlackApiError } = jest.requireMock<typeof import('../../src/handlers/slack-notify')>(
      '../../src/handlers/slack-notify',
    );
    mockDispatchSlackEvent.mockReset().mockRejectedValueOnce(
      new SlackApiError('slack chat.postMessage failed: channel_not_found'),
    );

    const event: DynamoDBStreamEvent = {
      Records: [mkEvent('task_completed', 't-slack-terminal')],
    };
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });
  });

  test('SlackApiError matched by name even when instanceof fails', async () => {
    // Defense-in-depth: if a bundler ever duplicates the slack-notify
    // module, two distinct SlackApiError classes coexist and
    // ``instanceof`` against one fails for instances of the other.
    // The dispatcher must fall back to ``err.name === 'SlackApiError'``
    // so a duplicated-class scenario doesn't flip the channel-terminal
    // swallow into an infinite retry loop. Synthesise that exact
    // shape: a plain Error with name === 'SlackApiError', NOT an
    // instance of the mock's SlackApiError class.
    const fakeForeignSlackApiError = new Error(
      'slack chat.postMessage failed: not_authed',
    );
    fakeForeignSlackApiError.name = 'SlackApiError';
    mockDispatchSlackEvent.mockReset().mockRejectedValueOnce(fakeForeignSlackApiError);

    const event: DynamoDBStreamEvent = {
      Records: [mkEvent('task_completed', 't-slack-foreign-class')],
    };
    // Must still be caught — record advances, no batchItemFailures.
    await expect(handler(event)).resolves.toEqual({ batchItemFailures: [] });
  });
});

// ---------------------------------------------------------------------------
// Linear dispatcher
// ---------------------------------------------------------------------------

describe('fanout-task-events: Linear dispatcher', () => {
  const TASK_RECORD_LINEAR = {
    task_id: 't-lin',
    user_id: 'u-1',
    status: 'COMPLETED',
    repo: 'owner/repo',
    branch_name: 'bgagent/t-lin/fix',
    channel_source: 'linear',
    channel_metadata: {
      linear_issue_id: 'issue-uuid-42',
      linear_workspace_id: 'org-uuid-acme',
    },
    status_created_at: 'COMPLETED#2026-04-30T12:00:00Z',
    created_at: '2026-04-30T11:50:00Z',
    updated_at: '2026-04-30T12:00:00Z',
    cost_usd: 0.55,
    turns_attempted: 41,
    turns_completed: '27',
    max_turns: 100,
    duration_s: 221,
    pr_url: 'https://github.com/owner/repo/pull/13',
  };

  beforeEach(() => {
    mockDdbSend.mockReset().mockResolvedValue({ Item: undefined });
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: true });
    mockReplyToComment.mockReset().mockResolvedValue('reply-id');
    mockUpsertThreadedReply.mockReset().mockResolvedValue('reply-id');
    mockSwapCommentReaction.mockReset().mockResolvedValue(true);
    // Slack/GitHub mocks aren't asserted here but leaving them
    // un-reset would let prior-test rejections bleed in.
    mockDispatchSlackEvent.mockReset().mockResolvedValue(undefined);
    // GitHub dispatcher resolves cleanly so it doesn't reject the
    // batch — its dispatcher will skip on "no comment target" since
    // the Linear test record has no pr_number/issue_number, but the
    // upsertTaskComment mock is harmless either way.
    mockUpsertTaskComment.mockReset().mockResolvedValue({ commentId: 1, created: false });
    mockRenderCommentBody.mockReset().mockReturnValue('rendered body');
    mockLoadRepoConfig.mockReset().mockResolvedValue(null);
    mockResolveGitHubToken.mockReset().mockResolvedValue('ghp_fake');
  });

  // Helper: configure the shared DDB mock so EVERY GetCommand returns
  // the supplied Item. Both GitHub and Linear dispatchers call Get
  // against the shared mock; they need the same record back.
  const mockGet = (item: unknown) => {
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') return Promise.resolve({ Item: item });
      return Promise.resolve({});
    });
  };

  describe('approval notices (#1001)', () => {
    const pendingRow = {
      user_id: 'u-1',
      status: 'PENDING',
      tool_name: 'Bash',
      severity: 'medium',
      reason: 'Review this',
      tool_input_preview: '{"command":"git push"}',
      timeout_s: 1800,
      created_at: '2026-09-16T12:00:00Z',
    };
    const awaiting = { ...TASK_RECORD_LINEAR, status: 'AWAITING_APPROVAL', awaiting_approval_request_id: 'g1' };
    const answer = (approvalRow: unknown, task: unknown) => mockDdbSend.mockImplementation(async (command: any) => {
      if (command._type !== 'Get') return {};
      return { Item: command.input.TableName === 'Approvals' ? approvalRow : task };
    });

    test.each([false, true])('posts the request as a reply-able notice without settling the task (post failure=%s)', async fails => {
      answer(pendingRow, awaiting);
      if (fails) mockPostIdentifiedComment.mockResolvedValueOnce({ ok: false, retryable: true });
      const outcome = await routeEvent({
        task_id: 't-lin',
        event_id: 'approval-event',
        event_type: 'agent_milestone',
        timestamp: '2026-09-16T12:00:00Z',
        metadata: { milestone: 'approval_requested', request_id: 'g1' },
      });
      expect(mockPostIdentifiedComment).toHaveBeenCalledTimes(1);
      const posted = mockPostIdentifiedComment.mock.calls[0][1];
      expect(posted.issueId).toBe('issue-uuid-42');
      expect(posted.body).toContain('Approval needed');
      expect(posted.body).toContain('Reply approve, or deny with an optional reason');
      expect(posted.body).toContain('bgagent approve t-lin g1 --scope this_call');
      expect(mockPostIssueComment).not.toHaveBeenCalled();
      expect(mockUpsertThreadedReply).not.toHaveBeenCalled();
      const updates = mockDdbSend.mock.calls.filter(([c]: any[]) => c._type === 'Update');
      // Thread mapping first (keyed on the comment id), then the delivery receipt.
      expect(updates[0][0].input.Key.task_id).toMatch(/^LINEAR_COMMENT#org-uuid-acme#/);
      if (fails) {
        expect(outcome.infraRejections).toHaveLength(1);
        expect(updates).toHaveLength(1);
      } else {
        expect(outcome.infraRejections).toHaveLength(0);
        expect(updates).toHaveLength(2);
        expect(updates[1][0].input.ExpressionAttributeNames).toEqual({ '#marker': 'notified_linear_approval_requested' });
      }
    });

    test('an outcome notice closes the reply thread even when the post fails', async () => {
      answer({ ...pendingRow, status: 'TIMED_OUT' }, { ...awaiting, status: 'RUNNING' });
      mockPostIssueComment.mockResolvedValueOnce({ ok: false, retryable: false });
      await routeEvent({
        task_id: 't-lin',
        event_id: 'timeout-event',
        event_type: 'agent_milestone',
        timestamp: '2026-09-16T12:30:00Z',
        metadata: { milestone: 'approval_timed_out', request_id: 'g1' },
      });
      const updates = mockDdbSend.mock.calls.filter(([c]: any[]) => c._type === 'Update');
      expect(updates[0][0].input.UpdateExpression).toBe('SET #ttl = if_not_exists(#ttl, :ttl)');
      expect(mockPostIssueComment.mock.calls[0][2]).toContain('Approval request timed out');
      expect(updates.some(([c]: any[]) => c.input.ExpressionAttributeNames?.['#marker'])).toBe(false);
    });

    test('a task that ends while waiting closes its reply thread before the terminal comment', async () => {
      answer(pendingRow, { ...awaiting, status: 'CANCELLED' });
      await routeEvent({
        task_id: 't-lin',
        event_id: 'cancel-event',
        event_type: 'task_cancelled',
        timestamp: '2026-09-16T12:10:00Z',
        metadata: {},
      });
      const updates = mockDdbSend.mock.calls.filter(([c]: any[]) => c._type === 'Update');
      expect(updates[0][0].input.Key.task_id).toMatch(/^LINEAR_COMMENT#org-uuid-acme#/);
      expect(updates[0][0].input.UpdateExpression).toBe('SET #ttl = if_not_exists(#ttl, :ttl)');
    });

    test('a non-approval milestone is not treated as an approval', async () => {
      answer(pendingRow, awaiting);
      await routeEvent({
        task_id: 't-lin',
        event_id: 'other',
        event_type: 'agent_milestone',
        timestamp: '2026-09-16T12:00:00Z',
        metadata: { milestone: 'approval_gate_cap_reached', request_id: 'g1' },
      });
      expect(mockPostIdentifiedComment).not.toHaveBeenCalled();
    });
  });

  test('task_completed posts ✅ comment with cost / turns / duration on linked Linear issue', async () => {
    mockGet(TASK_RECORD_LINEAR);

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    const [ctx, issueId, body] = mockPostIssueComment.mock.calls[0];
    expect(ctx).toEqual({
      linearWorkspaceId: 'org-uuid-acme',
      registryTableName: 'LinearWorkspaceRegistry',
    });
    expect(issueId).toBe('issue-uuid-42');
    expect(body).toContain('✅');
    expect(body).toContain('Task completed');
    expect(body).toContain('$0.55');
    expect(body).toContain('27 / 100');
    expect(body).not.toContain('41 / 100');
    expect(body).toContain('3m 41s');
    // The PR URL IS rendered on the ✅ success path. The old
    // behavior omitted it, assuming the agent's own step-2 "PR opened" comment
    // always carries it — but that comment can silently not fire (observed: a
    // task opened a PR but posted no PR-opened comment, so the
    // link was lost entirely). The terminal completion comment is the
    // platform-owned surface, so it must carry the link; a duplicate is far
    // cheaper than a missing PR.
    expect(body).toContain('https://github.com/owner/repo/pull/13');
    expect(body).toContain('t-lin');
  });

  test.each([undefined, 0, '0'])('turns_completed %p is no count, so turns_attempted is not shown', async (turnsCompleted) => {
    mockGet({ ...TASK_RECORD_LINEAR, turns_completed: turnsCompleted });

    await handler({ Records: [mkEvent('task_completed', 't-lin')] });

    const [, , body] = mockPostIssueComment.mock.calls[0];
    expect(body).toContain('turns: —');
  });

  test('task_failed without PR renders ❌ frame', async () => {
    mockGet({
      ...TASK_RECORD_LINEAR,
      pr_url: undefined,
      error_message: 'Generic crash',
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_failed', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    const [, , body] = mockPostIssueComment.mock.calls[0];
    expect(body).toContain('❌');
    expect(body).not.toContain('Shipped a PR');
  });

  test('error_max_turns + pr_url renders ⚠️ "shipped a PR but stopped early" frame', async () => {
    // The motivating real-world case: a task hit its max-turns cap
    // on turn 101 but had successfully opened a PR before the cap fired.
    // The Linear comment should frame this as ⚠️ shipped-but-stopped,
    // not ❌ failed — the work landed and the requester needs to see
    // the PR link.
    mockGet({
      ...TASK_RECORD_LINEAR,
      // Terminal event-type stays 'task_failed' for max-turns; the
      // classifier reads the error_message text to derive the title.
      error_message: 'Task did not succeed: agent_status="error_max_turns"',
      turns_attempted: 101,
      turns_completed: 100,
      cost_usd: 3.44,
      duration_s: 1272,
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_failed', 't-lin')] };
    await handler(event);

    const [, , body] = mockPostIssueComment.mock.calls[0];
    expect(body).toContain('⚠️');
    expect(body).toContain('Shipped a PR but stopped early');
    expect(body).toContain('https://github.com/owner/repo/pull/13');
    expect(body).toContain('$3.44');
    expect(body).toContain('100 / 100');
    expect(body).toContain('21m 12s');
  });

  test('non-Linear task short-circuits — postIssueComment never called', async () => {
    // The dispatcher gates on ``channel_source === 'linear'``. Slack
    // and GitHub origin tasks (which still fan out to Linear's
    // dispatcher because terminal-events are subscribed for all
    // channels) must not cause a Linear API call.
    mockGet({ ...TASK_RECORD_LINEAR, channel_source: 'github' });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).not.toHaveBeenCalled();
  });

  // ─── ADR-016 P4.5: first-run "PR opened" courtesy comment on pr_created ─────

  test('pr_created posts a "🔗 Opened PR" comment for a first-run task', async () => {
    mockGet({ ...TASK_RECORD_LINEAR, pr_number: 13 });

    const event: DynamoDBStreamEvent = { Records: [mkMilestone('pr_created', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    const [, issueId, body] = mockPostIssueComment.mock.calls[0];
    expect(issueId).toBe('issue-uuid-42');
    expect(body).toContain('🔗');
    expect(body).toContain('PR #13');
    expect(body).toContain('https://github.com/owner/repo/pull/13');
  });

  test('pr_created without a PR url yet posts nothing (nothing to link)', async () => {
    mockGet({ ...TASK_RECORD_LINEAR, pr_url: undefined });

    const event: DynamoDBStreamEvent = { Records: [mkMilestone('pr_created', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).not.toHaveBeenCalled();
  });

  test('pr_created links the PR from the milestone when the task record has no pr_url yet', async () => {
    // The agent stores pr_url on the task with its terminal status, after it
    // has written this milestone (and then memory, reactions, the trace). A
    // task read made for the milestone therefore often comes too early, and
    // nothing delivers the milestone again. The milestone carries the URL.
    mockGet({ ...TASK_RECORD_LINEAR, pr_url: undefined });

    const event: DynamoDBStreamEvent = {
      Records: [mkMilestone('pr_created', 't-lin', 'https://github.com/owner/repo/pull/13')],
    };
    await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    const [, issueId, body] = mockPostIssueComment.mock.calls[0];
    expect(issueId).toBe('issue-uuid-42');
    expect(body).toBe('🔗 Opened a pull request: https://github.com/owner/repo/pull/13');
  });

  test.each(['', 'PR opened on branch bgagent/t-lin/fix', 'http://github.com/owner/repo/pull/13'])(
    'pr_created whose milestone text is not an https URL (%j) posts nothing',
    async (details) => {
      mockGet({ ...TASK_RECORD_LINEAR, pr_url: undefined });

      await handler({ Records: [mkMilestone('pr_created', 't-lin', details)] });

      expect(mockPostIssueComment).not.toHaveBeenCalled();
    },
  );

  test('pr_created is post-once — already-posted marker skips the comment', async () => {
    mockGet({ ...TASK_RECORD_LINEAR, pr_number: 13, linear_pr_comment_event_id: 'prior-event' });

    const event: DynamoDBStreamEvent = { Records: [mkMilestone('pr_created', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).not.toHaveBeenCalled();
  });

  test('pr_created RETRYABLE failure escalates to partial-batch retry, no marker persisted', async () => {
    mockGet({ ...TASK_RECORD_LINEAR, pr_number: 13 });
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: false, retryable: true });

    const event: DynamoDBStreamEvent = { Records: [mkMilestone('pr_created', 't-lin')] };
    const result = await handler(event);

    // Transient failure → record enters batchItemFailures so Lambda retries.
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe(event.Records[0].dynamodb?.SequenceNumber);
    // Marker NOT persisted — the retry will re-post.
    const updateCalls = mockDdbSend.mock.calls.filter((c) => (c[0] as { _type?: string })._type === 'Update');
    expect(updateCalls).toHaveLength(0);
  });

  test('pr_created TERMINAL failure stays log-only (no retry, no marker)', async () => {
    mockGet({ ...TASK_RECORD_LINEAR, pr_number: 13 });
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: false, retryable: false });

    const event: DynamoDBStreamEvent = { Records: [mkMilestone('pr_created', 't-lin')] };
    const result = await handler(event);

    // Non-retryable (auth/bad-id) → don't burn retries; record is not flagged.
    expect(result.batchItemFailures).toHaveLength(0);
  });

  test('pr_created on an iteration matures the threaded reply instead of posting a top-level comment', async () => {
    mockGet({
      ...TASK_RECORD_LINEAR,
      pr_number: 13,
      channel_metadata: {
        ...TASK_RECORD_LINEAR.channel_metadata,
        trigger_comment_id: 'trigger-c1',
        iteration_reply_comment_id: 'reply-c1',
      },
    });

    const event: DynamoDBStreamEvent = { Records: [mkMilestone('pr_created', 't-lin')] };
    await handler(event);

    expect(mockUpsertThreadedReply).toHaveBeenCalledTimes(1);
    expect(mockPostIssueComment).not.toHaveBeenCalled();
  });

  test('a pr_created milestone delivered AFTER the settle does NOT overwrite the outcome', async () => {
    // This handler runs off the TaskEvents stream,
    // so a progress milestone can arrive after the task went terminal. It then
    // rendered "🔄 Working" over "✅ Updated", leaving the reply contradicting
    // both the trigger comment's ✅ reaction and reality. ack_replied_at is
    // stamped by whichever path owns the terminal reply, so it marks "settled".
    mockGet({
      ...TASK_RECORD_LINEAR,
      pr_number: 13,
      ack_replied_at: '2026-07-25T01:14:04.301Z',
      channel_metadata: {
        ...TASK_RECORD_LINEAR.channel_metadata,
        trigger_comment_id: 'trigger-c1',
        iteration_reply_comment_id: 'reply-c1',
      },
    });

    const event: DynamoDBStreamEvent = { Records: [mkMilestone('pr_created', 't-lin')] };
    await handler(event);

    // The stale progress edit is refused outright.
    expect(mockUpsertThreadedReply).not.toHaveBeenCalled();
    expect(mockPostIssueComment).not.toHaveBeenCalled();
  });

  test('Linear-origin task missing channel_metadata.linear_issue_id — skip with warning', async () => {
    // Defensive: a properly-admitted Linear task should always have
    // these fields, but if it doesn't we'd rather log + skip than
    // throw or post a comment to the wrong issue.
    mockGet({
      ...TASK_RECORD_LINEAR,
      channel_metadata: { linear_workspace_id: 'org-uuid-acme' }, // no issue id
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).not.toHaveBeenCalled();
  });

  test('terminal post failure (auth, bad issue id) does not reject the dispatcher', async () => {
    // Terminal failures log-and-resolve: retrying won't fix a revoked
    // workspace or a GraphQL validation error, so the routing layer
    // must not flag the record for retry.
    mockGet(TASK_RECORD_LINEAR);
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: false, retryable: false });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    const result = await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    // Critical: resolve, don't reject. No batchItemFailures.
    expect(result).toEqual({ batchItemFailures: [] });
  });

  test('retryable post failure (network, 5xx, 429) escalates to batchItemFailures', async () => {
    // A transient Linear blip must NOT permanently drop the final-status
    // comment — for the agent-crash case it is the user's only
    // completion signal. The dispatcher throws, routeEvent records an
    // infra rejection, and the record lands in batchItemFailures so
    // Lambda retries. The retry is idempotent: no marker was persisted.
    mockGet(TASK_RECORD_LINEAR);
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: false, retryable: true });

    const records = [mkEvent('task_completed', 't-lin')];
    const event: DynamoDBStreamEvent = { Records: records };
    const result = await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0]).toEqual({ itemIdentifier: records[0].dynamodb?.SequenceNumber });

    // And no marker write: the retry must be allowed to post.
    const updates = mockDdbSend.mock.calls
      .map(([cmd]) => cmd as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update'
        && cmd.input?.UpdateExpression?.includes('linear_final_comment_event_id'));
    expect(updates).toHaveLength(0);
  });

  test('successful post persists the post-once marker on the TaskRecord', async () => {
    mockGet(TASK_RECORD_LINEAR);

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    const updates = mockDdbSend.mock.calls
      .map(([cmd]) => cmd as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update'
        && cmd.input?.UpdateExpression?.includes('linear_final_comment_event_id'));
    expect(updates).toHaveLength(1);
  });

  test('marker already on the TaskRecord → retry skips the duplicate post (idempotency)', async () => {
    // Partial-batch retry scenario: a sibling channel's infra rejection
    // pushed the whole stream record into batchItemFailures, so the
    // Linear dispatcher re-runs for an event whose comment already
    // posted. Linear has no edit API — the marker must suppress the
    // duplicate.
    mockGet({ ...TASK_RECORD_LINEAR, linear_final_comment_event_id: 'EVT001' });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    const result = await handler(event);

    expect(mockPostIssueComment).not.toHaveBeenCalled();
    expect(result).toEqual({ batchItemFailures: [] });
  });

  test('failed post does not persist the marker (next retry may post)', async () => {
    mockGet(TASK_RECORD_LINEAR);
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: false, retryable: false });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    await handler(event);

    const updates = mockDdbSend.mock.calls
      .map(([cmd]) => cmd as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update'
        && cmd.input?.UpdateExpression?.includes('linear_final_comment_event_id'));
    expect(updates).toHaveLength(0);
  });

  test('marker persist failure does not reject the dispatcher (post already succeeded)', async () => {
    // A marker-write outage must not convert a successful post into a
    // batch retry — that retry would be the very duplicate the marker
    // exists to prevent on the NEXT terminal event, so log-and-continue
    // is the least-bad option.
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') return Promise.resolve({ Item: TASK_RECORD_LINEAR });
      if (cmd?._type === 'Update') return Promise.reject(new Error('DDB throttled'));
      return Promise.resolve({});
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
    const result = await handler(event);

    expect(mockPostIssueComment).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ batchItemFailures: [] });
  });

  test('LINEAR_WORKSPACE_REGISTRY_TABLE_NAME unset → dispatcher logs WARN and skips', async () => {
    // The deploy-misconfig safety valve: if a stack is built without the
    // Linear integration but somehow ends up with the dispatcher in the
    // map, the missing env var must short-circuit cleanly. WARN +
    // error_id so the operator sees an alarmable signal — the Linear
    // comment is the *only* completion signal for the agent-crash case,
    // so silent drops are exactly what this dispatcher exists
    // to prevent.
    const original = process.env.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME;
    delete process.env.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME;
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      mockGet(TASK_RECORD_LINEAR);

      const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-lin')] };
      const result = await handler(event);

      expect(mockPostIssueComment).not.toHaveBeenCalled();
      expect(result).toEqual({ batchItemFailures: [] });
      const missingEnvWarn = warnSpy.mock.calls
        .map(c => c[1] as Record<string, unknown> | undefined)
        .find(meta => meta?.event === 'fanout.linear.missing_env');
      expect(missingEnvWarn).toBeDefined();
      expect(missingEnvWarn?.error_id).toBe('FANOUT_LINEAR_MISSING_ENV');
    } finally {
      warnSpy.mockRestore();
      if (original !== undefined) process.env.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME = original;
    }
  });

  test('error_max_turns WITHOUT pr_url renders ❌ frame, not ⚠️ (the no-PR boundary)', async () => {
    // The flip the other direction: without a PR, even a max-turns
    // failure is a plain ❌. Pins the (eventType, prUrl) discriminator —
    // the requester only sees ⚠️ when the agent shipped something.
    mockGet({
      ...TASK_RECORD_LINEAR,
      pr_url: undefined,
      error_message: 'Task did not succeed: agent_status="error_max_turns"',
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_failed', 't-lin')] };
    await handler(event);

    const [, , body] = mockPostIssueComment.mock.calls[0];
    expect(body).toContain('❌');
    expect(body).not.toContain('⚠️');
    expect(body).not.toContain('Shipped a PR');
    // Classifier title still appears on the ❌ frame. The actual title
    // for max-turns errors is "Exceeded max turns" (see error-classifier.ts).
    expect(body).toContain('Exceeded max turns');
  });

  // A STANDALONE comment-triggered iteration (trigger_comment_id but
  // no orchestration_iteration) gets a threaded ✅/❌ reply to the human's
  // comment, on top of the metrics comment. Idempotent via the ack claim.
  describe('standalone iteration threaded reply', () => {
    const STANDALONE = {
      ...TASK_RECORD_LINEAR,
      channel_metadata: {
        linear_issue_id: 'issue-uuid-42',
        linear_workspace_id: 'org-uuid-acme',
        trigger_comment_id: 'human-cmt-7',
      },
      pr_url: 'https://github.com/owner/repo/pull/13',
    };

    test('task_completed → ✅ MATURED threaded reply (not a fresh comment, no top-level metrics comment)', async () => {
      mockGet(STANDALONE);
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });

      // The reply MATURES via upsertThreadedReply, NOT replyToComment.
      expect(mockUpsertThreadedReply).toHaveBeenCalledTimes(1);
      // Signature: upsertThreadedReply(ctx, issueId, parentCommentId, body, existingId?).
      const [, issueId, parentCommentId, body] = mockUpsertThreadedReply.mock.calls[0];
      expect(issueId).toBe('issue-uuid-42'); // the issue the comment lives on
      expect(parentCommentId).toBe('human-cmt-7');
      // PR ref is a clickable markdown link (pr_url present in STANDALONE).
      expect(body).toMatch(/^✅ Updated — \[PR #13\]\(https:\/\/github\.com\/owner\/repo\/pull\/13\)\./);
      // The separate top-level "Task completed" metrics comment is
      // SUPPRESSED for iterations (its cost folds into the reply) — that's the
      // clutter we removed.
      expect(mockPostIssueComment).not.toHaveBeenCalled();
    });

    test('task_failed (agent crash) → ❌ reply with classified reason + CloudWatch task id', async () => {
      mockGet({ ...STANDALONE, error_message: 'agent_status="error_max_turns"' });
      await handler({ Records: [mkEvent('task_failed', 't-lin')] });
      const [, , , body] = mockUpsertThreadedReply.mock.calls[0];
      expect(body).toMatch(/^❌/);
      expect(body).toMatch(/Exceeded max turns/i); // classified
      expect(body).toMatch(/CloudWatch for task `t-lin`/);
      // retryable agent/timeout → plain reply-to-retry next step (retryGuidance).
      expect(body).toMatch(/reply here with any extra guidance/i);
    });

    test('task_completed but build_passed=false → ❌ build/test reply pointing at the CloudWatch build log', async () => {
      mockGet({ ...STANDALONE, build_passed: false, error_message: undefined });
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });
      const [, , , body] = mockUpsertThreadedReply.mock.calls[0];
      expect(body).toMatch(/build\/tests didn't pass/i);
      // The agent ran the build inside its own sandbox → its log is in CloudWatch,
      // not the PR's GitHub checks (the repo may have no CI).
      expect(body).toMatch(/build log in CloudWatch for task `t-lin`/);
      expect(body).not.toMatch(/PR's checks/i);
    });

    test('renders the clickable preview thumbnail from a LATE consistent re-read', async () => {
      // The early task load has NO screenshot (the deploy lands later). The
      // terminal-settle does a strongly-consistent re-read right before rendering
      // and picks up the screenshot the webhook persisted onto THIS iteration
      // task — so the thumbnail renders without depending on the racy comment edit.
      const PNG = 'https://cdn.example/screenshots/iter.png';
      const DEPLOY = 'https://app.vercel.app';
      mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string; input?: { ConsistentRead?: boolean } }) => {
        if (cmd?._type === 'Get' && cmd.input?.ConsistentRead) {
          // the late re-read: screenshot has landed durably by now
          return Promise.resolve({ Item: { screenshot_url: PNG, screenshot_preview_url: DEPLOY } });
        }
        if (cmd?._type === 'Get') return Promise.resolve({ Item: STANDALONE }); // early load: no screenshot
        return Promise.resolve({});
      });
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });
      const [, , , body] = mockUpsertThreadedReply.mock.calls[0];
      // Clickable thumbnail: screenshot PNG embedded, linking to the deploy.
      expect(body).toContain(`[![preview](${PNG})](${DEPLOY})`);
    });

    test('an ORCHESTRATION iteration (orchestration_iteration=true) is NOT replied here (reconciler owns it)', async () => {
      mockGet({
        ...STANDALONE,
        channel_metadata: { ...STANDALONE.channel_metadata, orchestration_iteration: 'true' },
      });
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });
      expect(mockUpsertThreadedReply).not.toHaveBeenCalled();
    });

    test('a plain Linear task WITHOUT trigger_comment_id gets no threaded reply', async () => {
      mockGet(TASK_RECORD_LINEAR); // no trigger_comment_id
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });
      expect(mockUpsertThreadedReply).not.toHaveBeenCalled();
    });

    test('the terminal settle asks the surface to restore the outcome if it gets overwritten', async () => {
      mockGet(STANDALONE);
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });

      const options = mockUpsertThreadedReply.mock.calls[0][5] as Record<string, unknown>;
      expect(options).toMatchObject({ preservePreview: true, repairIfOverwritten: true });
      expect(options.skipIfSettled).toBeFalsy();
    });

    test('a terminal reply that FAILS hands its claim back so a redelivery can retry', async () => {
      // Claiming the reply and then failing to write it used to be terminal in both
      // directions: no redelivery could retry (the claim was taken), and the
      // progress + heartbeat writers read that same claim as "an outcome landed"
      // and stood down too — so the reply stayed on its last progress text and the
      // human's request read as unanswered forever.
      mockGet(STANDALONE);
      mockUpsertThreadedReply.mockReset().mockResolvedValue(null);

      await handler({ Records: [mkEvent('task_completed', 't-lin')] });

      const updates = mockDdbSend.mock.calls
        .map((c) => c[0] as { _type?: string; input?: { UpdateExpression?: string; ExpressionAttributeValues?: Record<string, unknown> } })
        .filter((cmd) => cmd?._type === 'Update' && /ack_replied_at/.test(cmd.input?.UpdateExpression ?? ''));
      expect(updates[0].input?.UpdateExpression).toBe('SET ack_replied_at = :now');
      expect(updates[1].input?.UpdateExpression).toContain('REMOVE ack_replied_at');
      // The release is conditional on the stamp this run wrote, so it cannot strip
      // a claim another delivery has since taken and already replied under.
      expect(updates[1].input?.ExpressionAttributeValues?.[':ours'])
        .toBe(updates[0].input?.ExpressionAttributeValues?.[':now']);
    });

    test('a terminal reply that fails reports its record, so the event is delivered again', async () => {
      // Handing the claim back does not bring the event back by itself: the
      // release is a write to the task table, and this Lambda reads only the
      // stream of the task EVENTS table. Unless the record is reported as failed,
      // the reply stays on "On it" and the trigger comment keeps its 👀 for good.
      mockGet(STANDALONE);
      mockUpsertThreadedReply.mockReset().mockResolvedValue(null);
      const record = mkEvent('task_completed', 't-lin');

      const result = await handler({ Records: [record] });

      expect(result.batchItemFailures).toEqual([{ itemIdentifier: record.dynamodb?.SequenceNumber }]);
      // Not settled yet: no ✅ beside a reply that still says "On it".
      expect(mockSwapCommentReaction).not.toHaveBeenCalled();
    });

    test('a reply that keeps failing is retried on three redeliveries, then settled by the reaction alone', async () => {
      // The event source retries a failed record three times (four deliveries,
      // ``retryAttempts`` in fanout-consumer.ts) and the claim may be handed back
      // MAX_REPLY_ATTEMPTS = 3 times. The fourth delivery therefore finds the
      // budget spent, keeps the claim, lets the reaction carry the outcome and
      // reports success: nothing reaches the DLQ.
      let attempts = 0;
      mockDdbSend.mockReset().mockImplementation((cmd: {
        _type?: string;
        input?: { ProjectionExpression?: string; UpdateExpression?: string };
      }) => {
        if (cmd?._type === 'Get' && cmd.input?.ProjectionExpression === 'ack_reply_attempts') {
          return Promise.resolve({ Item: { ack_reply_attempts: attempts } });
        }
        if (cmd?._type === 'Get') return Promise.resolve({ Item: STANDALONE });
        if (cmd?._type === 'Update' && /REMOVE ack_replied_at/.test(cmd.input?.UpdateExpression ?? '')) {
          if (attempts >= MAX_REPLY_ATTEMPTS) {
            return Promise.reject(Object.assign(new Error('spent'), { name: 'ConditionalCheckFailedException' }));
          }
          attempts += 1;
        }
        return Promise.resolve({});
      });
      mockUpsertThreadedReply.mockReset().mockResolvedValue(null);
      const record = mkEvent('task_failed', 't-lin');

      const reported: number[] = [];
      for (let delivery = 1; delivery <= 4; delivery += 1) {
        reported.push((await handler({ Records: [record] })).batchItemFailures.length);
      }

      expect(reported).toEqual([1, 1, 1, 0]);
      expect(mockUpsertThreadedReply).toHaveBeenCalledTimes(4);
      expect(mockSwapCommentReaction).toHaveBeenCalledTimes(1);
      expect(mockSwapCommentReaction).toHaveBeenCalledWith(expect.anything(), 'human-cmt-7', 'x');
    });

    test('a failed reply whose claim another delivery has taken is left to that delivery', async () => {
      // The release is refused although attempts remain: the claim is no longer
      // this delivery's, so there is nothing to retry and nothing to settle.
      mockDdbSend.mockReset().mockImplementation((cmd: {
        _type?: string;
        input?: { ProjectionExpression?: string; UpdateExpression?: string };
      }) => {
        if (cmd?._type === 'Get' && cmd.input?.ProjectionExpression === 'ack_reply_attempts') {
          return Promise.resolve({ Item: { ack_reply_attempts: 1 } });
        }
        if (cmd?._type === 'Get') return Promise.resolve({ Item: STANDALONE });
        if (cmd?._type === 'Update' && /REMOVE ack_replied_at/.test(cmd.input?.UpdateExpression ?? '')) {
          return Promise.reject(Object.assign(new Error('not ours'), { name: 'ConditionalCheckFailedException' }));
        }
        return Promise.resolve({});
      });
      mockUpsertThreadedReply.mockReset().mockResolvedValue(null);

      const result = await handler({ Records: [mkEvent('task_completed', 't-lin')] });

      expect(result.batchItemFailures).toEqual([]);
      expect(mockSwapCommentReaction).not.toHaveBeenCalled();
    });

    test('a SUCCESSFUL reply keeps its claim — the once-only guarantee still holds', async () => {
      mockGet(STANDALONE);
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });

      const removes = mockDdbSend.mock.calls
        .map((c) => c[0] as { _type?: string; input?: { UpdateExpression?: string } })
        .filter((cmd) => cmd?._type === 'Update' && /REMOVE ack_replied_at/.test(cmd.input?.UpdateExpression ?? ''));
      expect(removes).toHaveLength(0);
    });

    test('idempotent: a redelivered terminal event that loses the ack claim does not double-reply', async () => {
      // Get returns the record; the ack-claim Update throws ConditionalCheckFailed.
      mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string; input?: { UpdateExpression?: string } }) => {
        if (cmd?._type === 'Get') return Promise.resolve({ Item: STANDALONE });
        if (cmd?._type === 'Update' && cmd.input?.UpdateExpression?.includes('ack_replied_at')) {
          const err = new Error('conditional');
          (err as { name?: string }).name = 'ConditionalCheckFailedException';
          return Promise.reject(err);
        }
        return Promise.resolve({});
      });
      await handler({ Records: [mkEvent('task_completed', 't-lin')] });
      expect(mockUpsertThreadedReply).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// renderLinearFinalStatusComment — table-driven tests for the formatter
// ---------------------------------------------------------------------------

describe('renderLinearFinalStatusComment', () => {
  // The dispatcher tests above exercise the renderer indirectly through
  // the full handler stack. These tests call the exported renderer
  // directly to cover edge cases the integration fixtures don't:
  // null-metric fallbacks, formatDuration boundaries (`<60s`,
  // exact-minute), and the title-on-⚠️ rendering for the shipped-but-stopped case.

  test('all metrics null → renders em-dash placeholders', () => {
    // The crash-before-metrics case: the agent died so early that no
    // turns were attempted, no cost was tagged, and duration was zero.
    // Better to show `—` than `0` or `null`.
    const body = renderLinearFinalStatusComment({
      eventType: 'task_failed',
      prUrl: null,
      costUsd: null,
      turns: null,
      maxTurns: null,
      durationS: null,
      taskId: 't-empty',
      errorTitle: null,
    });
    expect(body).toContain('cost: — • turns: — • duration: —');
  });

  test('turns present but maxTurns null → renders just turns without slash', () => {
    // A max-turns-cap config that never materialised on the task
    // (older record, schema gap). Don't render `27 / null`.
    const body = renderLinearFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.5,
      turns: 27,
      maxTurns: null,
      durationS: 60,
      taskId: 't',
      errorTitle: null,
    });
    expect(body).toContain('turns: 27 ');
    expect(body).not.toContain('27 /');
  });

  test('✅ task_completed with prUrl null → NO PR line', () => {
    // Relaxing the render guard to `if (args.prUrl)` makes "✅ completed +
    // prUrl null → no PR: line" a LIVE branch (it was previously structurally
    // guaranteed by the old ⚠️-only condition). Pin its absence so a future
    // stray or `PR: null` line can't creep in unnoticed.
    const body = renderLinearFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.5,
      turns: 10,
      maxTurns: 100,
      durationS: 60,
      taskId: 't',
      errorTitle: null,
    });
    expect(body).toContain('✅');
    expect(body).not.toContain('PR:');
  });

  test('formatDuration: under 60s → seconds only', () => {
    const body = renderLinearFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.01,
      turns: 1,
      maxTurns: 100,
      durationS: 42,
      taskId: 't',
      errorTitle: null,
    });
    expect(body).toContain('duration: 42s');
  });

  test('formatDuration: exact minute → `Nm` without zero seconds', () => {
    // ``180 → 3m`` not ``3m 0s``. Cosmetic but the regex anchored.
    const body = renderLinearFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.01,
      turns: 1,
      maxTurns: 100,
      durationS: 180,
      taskId: 't',
      errorTitle: null,
    });
    expect(body).toContain('duration: 3m');
    expect(body).not.toContain('3m 0s');
  });

  test('formatDuration: minutes + seconds → `Nm Ss`', () => {
    const body = renderLinearFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.01,
      turns: 1,
      maxTurns: 100,
      durationS: 221,
      taskId: 't',
      errorTitle: null,
    });
    expect(body).toContain('duration: 3m 41s');
  });

  test('⚠️ frame renders the classifier title alongside the shipped-but-stopped line', () => {
    // The most useful context for the warning frame is *why* the agent
    // stopped early. Render the classifier title alongside "Shipped a
    // PR but stopped early" so the requester sees both outcomes.
    const body = renderLinearFinalStatusComment({
      eventType: 'task_failed',
      prUrl: 'https://github.com/owner/repo/pull/35',
      costUsd: 3.44,
      turns: 101,
      maxTurns: 100,
      durationS: 1272,
      taskId: 't-abca-91',
      errorTitle: 'Hit max-turns cap',
    });
    expect(body).toContain('⚠️');
    expect(body).toContain('Shipped a PR but stopped early');
    expect(body).toContain('Hit max-turns cap');
  });

  test('❌ frame includes classifier title when known', () => {
    const body = renderLinearFinalStatusComment({
      eventType: 'task_failed',
      prUrl: null,
      costUsd: 0.05,
      turns: 3,
      maxTurns: 100,
      durationS: 30,
      taskId: 't',
      errorTitle: 'Insufficient GitHub permissions',
    });
    expect(body).toContain('❌');
    expect(body).toContain('Insufficient GitHub permissions');
  });

  test('❌ frame renders without colon when errorTitle is null (clean fallback)', () => {
    // Distinct from the "Unexpected error" case — this is what happens
    // when the classifier returns null (empty error_message). Header
    // should not render a stranded ": " trailing the subtype.
    const body = renderLinearFinalStatusComment({
      eventType: 'task_cancelled',
      prUrl: null,
      costUsd: null,
      turns: null,
      maxTurns: null,
      durationS: null,
      taskId: 't',
      errorTitle: null,
    });
    expect(body).toContain('❌');
    expect(body).toContain('cancelled');
    expect(body).not.toMatch(/cancelled:\s/);
  });

  test('❌ task_timed_out reads "Task timed out", not the raw subtype "timed_out"', () => {
    // The only subscribed subtype with an underscore in it. The Jira renderer
    // of the same comment prints it in words.
    const body = renderLinearFinalStatusComment({
      eventType: 'task_timed_out',
      prUrl: null,
      costUsd: 0.1,
      turns: 5,
      maxTurns: 5,
      durationS: 3600,
      taskId: 't-timeout',
      errorTitle: null,
    });
    expect(body.split('\n')[0]).toBe('❌ **Task timed out**');
  });

  describe('clarify-before-spend — needsInput hold', () => {
    test('renders the question as 💬, not a ✅/❌, with no cost/turns subtitle', () => {
      const body = renderLinearFinalStatusComment({
        eventType: 'task_completed',
        prUrl: null,
        costUsd: 0.02,
        turns: 2,
        maxTurns: 100,
        durationS: 15,
        taskId: 't-hold',
        errorTitle: null,
        needsInput: true,
        answerText: 'Which part feels slow — initial load, filtering, or chart rendering? And a target (e.g. under 1s)?',
      });
      expect(body).toContain('💬');
      expect(body).not.toContain('✅');
      expect(body).not.toContain('❌');
      // The question is surfaced verbatim.
      expect(body).toContain('Which part feels slow');
      // No metrics subtitle (it reads like a person asking, not a task report).
      expect(body).not.toContain('cost:');
      // Invites a reply so the conversation continues.
      expect(body).toMatch(/reply/i);
    });

    test('falls back to a generic ask when answerText is empty', () => {
      const body = renderLinearFinalStatusComment({
        eventType: 'task_completed',
        prUrl: null,
        costUsd: null,
        turns: null,
        maxTurns: null,
        durationS: null,
        taskId: 't-hold2',
        errorTitle: null,
        needsInput: true,
        answerText: '',
      });
      expect(body).toContain('💬');
      expect(body).toMatch(/more detail/i);
    });
  });
});

// ---------------------------------------------------------------------------
// Jira dispatcher — mirrors the Linear dispatcher suite above
// ---------------------------------------------------------------------------

describe('fanout-task-events: Jira dispatcher', () => {
  const TASK_RECORD_JIRA = {
    task_id: 't-jira',
    user_id: 'u-1',
    status: 'COMPLETED',
    repo: 'owner/repo',
    branch_name: 'bgagent/t-jira/fix',
    channel_source: 'jira',
    channel_metadata: {
      jira_cloud_id: 'cloud-uuid-acme',
      jira_issue_key: 'KAN-42',
    },
    status_created_at: 'COMPLETED#2026-06-30T12:00:00Z',
    created_at: '2026-06-30T11:50:00Z',
    updated_at: '2026-06-30T12:00:00Z',
    cost_usd: 0.55,
    turns_attempted: 41,
    turns_completed: '27',
    max_turns: 100,
    duration_s: 221,
    pr_url: 'https://github.com/owner/repo/pull/13',
  };

  beforeEach(() => {
    mockDdbSend.mockReset().mockResolvedValue({ Item: undefined });
    mockPostIssueCommentAdf.mockReset().mockResolvedValue({ ok: true });
    mockUpdateIssueCommentAdf.mockReset().mockResolvedValue({ ok: true });
    mockBuildAdfDocument.mockClear();
    // Keep the sibling dispatchers quiet so they don't reject the batch.
    mockDispatchSlackEvent.mockReset().mockResolvedValue(undefined);
    mockUpsertTaskComment.mockReset().mockResolvedValue({ commentId: 1, created: false });
    mockRenderCommentBody.mockReset().mockReturnValue('rendered body');
    mockLoadRepoConfig.mockReset().mockResolvedValue(null);
    mockResolveGitHubToken.mockReset().mockResolvedValue('ghp_fake');
    mockPostIssueComment.mockReset().mockResolvedValue({ ok: true });
  });

  const mockGet = (item: unknown) => {
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') return Promise.resolve({ Item: item });
      return Promise.resolve({});
    });
  };

  test('task_completed posts ✅ comment with cost / turns / duration + PR link on the Jira issue', async () => {
    mockGet(TASK_RECORD_JIRA);

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    await handler(event);

    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    const [ctx, issueKey, body] = mockPostIssueCommentAdf.mock.calls[0];
    expect(ctx).toEqual({ cloudId: 'cloud-uuid-acme', registryTableName: 'JiraWorkspaceRegistry' });
    expect(issueKey).toBe('KAN-42');
    const text = adfText(body);
    expect(text).toContain('✅');
    expect(text).toContain('Task completed');
    expect(text).toContain('$0.55');
    expect(text).toContain('27 / 100');
    expect(text).not.toContain('41 / 100');
    expect(text).toContain('3m 41s');
    // Unlike Linear, the PR URL IS rendered on the ✅ success path — the
    // agent-side terminal comment (which carried it) was demoted to this
    // dispatcher, so this is Jira's only surviving PR-link surface.
    expect(text).toContain('https://github.com/owner/repo/pull/13');
    expect(text).toContain('t-jira');
  });

  test.each([undefined, 0, '0'])('turns_completed %p is no count, so turns_attempted is not shown', async (turnsCompleted) => {
    mockGet({ ...TASK_RECORD_JIRA, turns_completed: turnsCompleted });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    const [, , body] = mockPostIssueCommentAdf.mock.calls[0];
    expect(adfText(body)).toContain('turns: —');
  });

  test('task_failed without PR renders ❌ frame', async () => {
    mockGet({ ...TASK_RECORD_JIRA, pr_url: undefined, error_message: 'Generic crash' });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_failed', 't-jira')] };
    await handler(event);

    const [, , body] = mockPostIssueCommentAdf.mock.calls[0];
    const text = adfText(body);
    expect(text).toContain('❌');
    expect(text).not.toContain('Shipped a PR');
  });

  test('error_max_turns + pr_url renders ⚠️ "shipped a PR but stopped early" frame', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      error_message: 'Task did not succeed: agent_status="error_max_turns"',
      turns_attempted: 101,
      turns_completed: 100,
      cost_usd: 3.44,
      duration_s: 1272,
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_failed', 't-jira')] };
    await handler(event);

    const [, , body] = mockPostIssueCommentAdf.mock.calls[0];
    const text = adfText(body);
    expect(text).toContain('⚠️');
    expect(text).toContain('Shipped a PR but stopped early');
    expect(text).toContain('https://github.com/owner/repo/pull/13');
    expect(text).toContain('$3.44');
    expect(text).toContain('100 / 100');
    expect(text).toContain('21m 12s');
  });

  test('task_timed_out posts a Jira comment (Jira default subscribes to it)', async () => {
    mockGet({ ...TASK_RECORD_JIRA, error_message: 'Task did not succeed: timed out', pr_url: undefined });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_timed_out', 't-jira')] };
    await handler(event);

    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    const [, , body] = mockPostIssueCommentAdf.mock.calls[0];
    expect(adfText(body)).toContain('❌');
  });

  test('standalone iteration finishes its progress comment and posts a separate result', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        trigger_comment_issue_id: 'KAN-42',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(mockUpdateIssueCommentAdf).toHaveBeenCalledTimes(1);
    const [ctx, issueKey, commentId, body] = mockUpdateIssueCommentAdf.mock.calls[0];
    expect(ctx).toEqual({
      cloudId: 'cloud-uuid-acme',
      registryTableName: 'JiraWorkspaceRegistry',
    });
    expect(issueKey).toBe('KAN-42');
    expect(commentId).toBe('status-comment-1');
    expect(adfText(body)).toBe('✅ Finished — result posted below.');

    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    const [, finalIssueKey, finalBody] = mockPostIssueCommentAdf.mock.calls[0];
    expect(finalIssueKey).toBe('KAN-42');
    expect(adfText(finalBody)).toContain('cost: $0.55 • turns: 27 / 100 • duration: 3m 41s');
    expect(adfText(finalBody)).toContain('task t-jira');
    const finalRuns = (finalBody as {
      _adf: ReadonlyArray<ReadonlyArray<{ text: string; href?: string }>>;
    })._adf.flat();
    expect(finalRuns).toContainEqual(expect.objectContaining({
      text: 'https://github.com/owner/repo/pull/13',
      href: 'https://github.com/owner/repo/pull/13',
    }));
  });

  test('standalone iteration that answered a question posts the answer in its result', async () => {
    // The reviewer asked a question and the agent replied without a commit:
    // the pointer says "answer posted below", so the result has to carry it.
    mockGet({
      ...TASK_RECORD_JIRA,
      code_changed: false,
      answer_text: 'Because the queue already retries.\n\nSee worker.ts.',
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(adfText(mockUpdateIssueCommentAdf.mock.calls[0][3])).toBe('💬 Finished — answer posted below.');
    // The header stays first (it is the marker the webhook processor knows
    // ABCA's own comments by); each line of the answer is its own paragraph.
    expect(adfText(mockPostIssueCommentAdf.mock.calls[0][2])).toBe([
      '✅ Task completed',
      'Because the queue already retries.',
      '',
      'See worker.ts.',
      'cost: $0.55 • turns: 27 / 100 • duration: 3m 41s',
      'PR: https://github.com/owner/repo/pull/13',
      'task t-jira',
    ].join('\n'));
  });

  test('the answer comment is never read as a trigger, even when the answer spells out the mention', async () => {
    // As for the question of a held run below: on a site without the Forge app
    // Jira attributes this comment to the setup user, and it now carries the
    // agent's own text. The webhook processor tells it by its leading marker.
    mockGet({
      ...TASK_RECORD_JIRA,
      code_changed: false,
      answer_text: 'Nothing to change. For the other layout, comment "@bgagent use layout B".',
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    const body = mockPostIssueCommentAdf.mock.calls[0][2] as {
      _adf: ReadonlyArray<ReadonlyArray<{ text: string; strong?: boolean }>>;
    };
    // As the processor reads the comment back: from an ADF body (marks are lost) ...
    const fromAdf = adfText(body);
    // ... and from a wiki-text body, where bold is an asterisk.
    const fromWiki = body._adf
      .map((runs) => runs.map((run) => (run.strong ? `*${run.text}*` : run.text)).join(''))
      .join('\n\n');
    for (const readBack of [fromAdf, fromWiki]) {
      expect(readBack).toContain('@bgagent');
      expect(parseCommentTrigger(readBack).triggered).toBe(false);
    }
  });

  test('standalone iteration that completes with a red build is reported as a failure', async () => {
    // A build that was already red before the iteration does not fail the task
    // (the gate counts regressions only), so it ends COMPLETED with
    // build_passed=false. That is not a clean success: Linear, the reconciler
    // and the re-render in jira-iteration-comment.ts all give it the failure
    // rendering.
    mockGet({
      ...TASK_RECORD_JIRA,
      build_passed: false,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(adfText(mockUpdateIssueCommentAdf.mock.calls[0][3])).toBe('❌ Finished — details posted below.');
    const result = adfText(mockPostIssueCommentAdf.mock.calls[0][2]);
    expect(result).toMatch(/^⚠️ Shipped a PR but stopped early/);
    expect(result).not.toContain('✅');
    // Such a run stores no error message, so the frame names the reason itself.
    expect(result.split('\n')[0]).toBe(
      '⚠️ Shipped a PR but stopped early — Build or tests did not pass — review and decide if more work is needed',
    );
  });

  test('standalone iteration that only answers, on a pull request whose build is red, posts its answer', async () => {
    // "Why does the build fail?": the run changes no code, so the red build is
    // not its outcome, and the failure frame would leave the answer out.
    mockGet({
      ...TASK_RECORD_JIRA,
      build_passed: false,
      code_changed: false,
      answer_text: 'The lint step fails: worker.ts has an unused import.',
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(adfText(mockPostIssueCommentAdf.mock.calls[0][2])).toBe([
      '✅ Task completed',
      'The lint step fails: worker.ts has an unused import.',
      'cost: $0.55 • turns: 27 / 100 • duration: 3m 41s',
      'PR: https://github.com/owner/repo/pull/13',
      'task t-jira',
    ].join('\n'));
    expect(adfText(mockUpdateIssueCommentAdf.mock.calls[0][3])).toBe('💬 Finished — answer posted below.');
  });

  test('standalone iteration that changed code and completes with a red build is still a failure', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      build_passed: false,
      code_changed: true,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(adfText(mockUpdateIssueCommentAdf.mock.calls[0][3])).toBe('❌ Finished — details posted below.');
    expect(adfText(mockPostIssueCommentAdf.mock.calls[0][2]))
      .toMatch(/^⚠️ Shipped a PR but stopped early — Build or tests did not pass/);
  });

  test('a run that stopped to ask a question posts the question, not a completion', async () => {
    // Clarify-and-hold: the agent asked instead of guessing, so nothing shipped
    // (no PR, code_changed=false, answer_text = the question). "✅ Task completed"
    // would read as done and the question would appear nowhere on the issue.
    mockGet({
      ...TASK_RECORD_JIRA,
      pr_url: undefined,
      code_changed: false,
      answer_text: 'Which login page do you mean?\nThe admin one or the customer one?',
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    const text = adfText(mockPostIssueCommentAdf.mock.calls[0][2]);
    expect(text).toMatch(/^🤖 ABCA has a question before it starts\n/);
    // Each line of the question is its own paragraph: ADF text does not honor newlines.
    expect(text).toContain('Which login page do you mean?\nThe admin one or the customer one?');
    expect(text).not.toContain('Task completed');
    expect(text).not.toContain('✅');
    // Jira has no reply-to-resume path, so the comment says how to run again.
    expect(text).toMatch(/re-apply the trigger label/);
    expect(text).toContain('task t-jira');
  });

  test('the question of a held run is rendered from its Markdown, not posted as literal text', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      pr_url: undefined,
      code_changed: false,
      answer_text: 'Do you mean `login.tsx` or **the admin page**?\n```\nsrc/login.tsx\nsrc/admin/login.tsx\n```',
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    const body = mockPostIssueCommentAdf.mock.calls[0][2] as { _adf: ReadonlyArray<unknown> };
    expect(body._adf.slice(0, 3)).toEqual([
      // The marker of ABCA's own comments stays the first run.
      [{ text: '🤖 ' }, { text: 'ABCA has a question before it starts', strong: true }],
      [
        { text: 'Do you mean ' },
        { text: 'login.tsx', code: true },
        { text: ' or ' },
        { text: 'the admin page', strong: true },
        { text: '?' },
      ],
      { code: 'src/login.tsx\nsrc/admin/login.tsx' },
    ]);
  });

  test('a link or an image in the question of a held run stays as typed: the text is the agent\'s own', async () => {
    const question = 'Which one: [Open live preview](https://example.org/x) or ![x](https://example.org/y.png)?';
    mockGet({ ...TASK_RECORD_JIRA, pr_url: undefined, code_changed: false, answer_text: question });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    const body = mockPostIssueCommentAdf.mock.calls[0][2] as { _adf: ReadonlyArray<unknown> };
    // One run without an href: no link mark, the URLs in view.
    expect(body._adf[1]).toEqual([{ text: question }]);
  });

  test('a held run without a stored question still asks for detail', async () => {
    mockGet({ ...TASK_RECORD_JIRA, pr_url: undefined, code_changed: false });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    const text = adfText(mockPostIssueCommentAdf.mock.calls[0][2]);
    expect(text).toContain('ABCA has a question');
    expect(text).toMatch(/more detail/i);
    expect(text).not.toContain('Task completed');
  });

  test('the question comment is never read as a trigger, even when the question spells out the mention', async () => {
    // Jira attributes ABCA's comments to the user who authorized the app, so the
    // webhook processor can tell them from a human's only by their leading
    // marker. This is the one platform comment that carries the agent's own text.
    mockGet({
      ...TASK_RECORD_JIRA,
      pr_url: undefined,
      code_changed: false,
      answer_text: 'Should @bgagent change the login page or the signup page?',
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    const body = mockPostIssueCommentAdf.mock.calls[0][2] as {
      _adf: ReadonlyArray<ReadonlyArray<{ text: string; strong?: boolean }>>;
    };
    // As the processor reads the comment back: from an ADF body (marks are lost) ...
    const fromAdf = adfText(body);
    // ... and from a wiki-text body, where bold is an asterisk.
    const fromWiki = body._adf
      .map((runs) => runs.map((run) => (run.strong ? `*${run.text}*` : run.text)).join(''))
      .join('\n\n');
    for (const readBack of [fromAdf, fromWiki]) {
      expect(readBack).toContain('@bgagent');
      expect(parseCommentTrigger(readBack).triggered).toBe(false);
    }
    // The guard is the leading marker: the same question on its own does trigger.
    expect(parseCommentTrigger('Should @bgagent change the login page or the signup page?').triggered).toBe(true);
  });

  test.each([
    ['a failed run', 'task_failed', {}, '❌'],
    ['a completed run that opened a PR', 'task_completed', { pr_url: 'https://github.com/owner/repo/pull/13' }, '✅ Task completed'],
    ['an iteration that answered without a change', 'task_completed', {
      channel_metadata: { ...TASK_RECORD_JIRA.channel_metadata, trigger_comment_id: 'human-comment-1' },
    }, '✅ Task completed'],
  ] as const)('%s is not rendered as a question', async (_name, eventType, overrides, expected) => {
    mockGet({ ...TASK_RECORD_JIRA, pr_url: undefined, code_changed: false, answer_text: 'A question?', ...overrides });

    await handler({ Records: [mkEvent(eventType, 't-jira')] });

    const text = adfText(mockPostIssueCommentAdf.mock.calls[0][2]);
    expect(text).toContain(expected);
    expect(text).not.toContain('has a question');
  });

  test('a first-run task with a red build keeps its ordinary completion comment', async () => {
    // The red-build rule above is the iteration rule; the first run of an issue
    // is rendered from the event alone, as on Linear.
    mockGet({ ...TASK_RECORD_JIRA, build_passed: false });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(adfText(mockPostIssueCommentAdf.mock.calls[0][2])).toContain('✅ Task completed');
  });

  test('orchestrated iteration leaves terminal maturation to the reconciler', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
        orchestration_iteration: 'true',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(mockUpdateIssueCommentAdf).not.toHaveBeenCalled();
    expect(mockPostIssueCommentAdf).not.toHaveBeenCalled();
  });

  test('redelivered standalone iteration loses the terminal claim and does not edit twice', async () => {
    const task = {
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    };
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') return Promise.resolve({ Item: task });
      if (cmd?._type === 'Update') {
        return Promise.reject(Object.assign(new Error('claimed'), {
          name: 'ConditionalCheckFailedException',
        }));
      }
      return Promise.resolve({});
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(mockUpdateIssueCommentAdf).not.toHaveBeenCalled();
  });

  test('iteration without a captured reply id honors the post-once marker on redelivery', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      jira_final_comment_event_id: 'EVT001',
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
      },
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(mockUpdateIssueCommentAdf).not.toHaveBeenCalled();
    expect(mockPostIssueCommentAdf).not.toHaveBeenCalled();
  });

  test('standalone iteration whose status comment cannot be edited still posts its result', async () => {
    // The status comment was deleted while the task ran (Jira answers the edit
    // with a 404, which no retry changes). The outcome must not go with it: it
    // is posted as its own comment, as for an iteration that has no status comment.
    const task = {
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    };
    mockGet(task);
    mockUpdateIssueCommentAdf.mockResolvedValue({
      ok: false,
      retryable: false,
    });

    const result = await handler({
      Records: [mkEvent('task_completed', 't-jira')],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    const posted = adfText(mockPostIssueCommentAdf.mock.calls[0][2]);
    expect(posted).toContain('✅ Task completed');
    expect(posted).toContain('task t-jira');
    // The claim stays: the outcome has landed, so a redelivery must not post it again.
    const claims = mockDdbSend.mock.calls
      .map(([command]) => command as {
        _type?: string;
        input?: { UpdateExpression?: string };
      })
      .filter(command =>
        command._type === 'Update'
        && /ack_replied_at/.test(command.input?.UpdateExpression ?? ''),
      );
    expect(claims.map(command => command.input?.UpdateExpression)).toEqual(['SET ack_replied_at = :now']);
  });

  test('standalone iteration whose status comment stays uneditable after its retries still posts its result', async () => {
    const task = {
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    };
    // The retry budget of the claim is spent: the release is refused.
    mockDdbSend.mockReset().mockImplementation((cmd: {
      _type?: string;
      input?: { ProjectionExpression?: string; UpdateExpression?: string };
    }) => {
      if (cmd?._type === 'Get' && cmd.input?.ProjectionExpression === 'ack_reply_attempts') {
        return Promise.resolve({ Item: { ack_reply_attempts: 3 } });
      }
      if (cmd?._type === 'Get') return Promise.resolve({ Item: task });
      if (cmd?._type === 'Update' && /REMOVE ack_replied_at/.test(cmd.input?.UpdateExpression ?? '')) {
        return Promise.reject(Object.assign(new Error('spent'), { name: 'ConditionalCheckFailedException' }));
      }
      return Promise.resolve({});
    });
    mockUpdateIssueCommentAdf.mockResolvedValue({
      ok: false,
      retryable: true,
    });

    const result = await handler({
      Records: [mkEvent('task_completed', 't-jira')],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    expect(adfText(mockPostIssueCommentAdf.mock.calls[0][2])).toContain('task t-jira');
  });

  test('transient standalone iteration update failure releases the claim and retries the record', async () => {
    const task = {
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    };
    mockGet(task);
    mockUpdateIssueCommentAdf.mockResolvedValue({
      ok: false,
      retryable: true,
    });
    const record = mkEvent('task_completed', 't-jira');

    const result = await handler({ Records: [record] });

    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: record.dynamodb?.SequenceNumber },
    ]);
    const claims = mockDdbSend.mock.calls
      .map(([command]) => command as {
        _type?: string;
        input?: {
          UpdateExpression?: string;
          ExpressionAttributeValues?: Record<string, unknown>;
        };
      })
      .filter(command =>
        command._type === 'Update'
        && /ack_replied_at/.test(command.input?.UpdateExpression ?? ''),
      );
    expect(claims).toHaveLength(2);
    expect(claims[0].input?.UpdateExpression).toBe('SET ack_replied_at = :now');
    expect(claims[1].input?.UpdateExpression).toContain('REMOVE ack_replied_at');
    // The release is conditional on the stamp this run wrote.
    expect(claims[1].input?.ExpressionAttributeValues?.[':ours'])
      .toBe(claims[0].input?.ExpressionAttributeValues?.[':now']);
    // Nothing is posted before the retry: the pointer comes first.
    expect(mockPostIssueCommentAdf).not.toHaveBeenCalled();
  });

  test('terminal separate-result failure folds the full outcome into the status comment', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });
    mockPostIssueCommentAdf.mockResolvedValue({
      ok: false,
      retryable: false,
    });

    await handler({ Records: [mkEvent('task_completed', 't-jira')] });

    expect(mockUpdateIssueCommentAdf).toHaveBeenCalledTimes(2);
    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    const [, , fallbackCommentId, fallbackBody] = mockUpdateIssueCommentAdf.mock.calls[1];
    expect(fallbackCommentId).toBe('status-comment-1');
    expect(adfText(fallbackBody)).toContain('cost: $0.55 • turns: 27 / 100 • duration: 3m 41s');
    expect(adfText(fallbackBody)).toContain('task t-jira');
    const releases = mockDdbSend.mock.calls
      .map(([command]) => command as {
        _type?: string;
        input?: { UpdateExpression?: string };
      })
      .filter(command =>
        command._type === 'Update'
        && /REMOVE ack_replied_at/.test(command.input?.UpdateExpression ?? ''),
      );
    expect(releases).toHaveLength(0);
  });

  test('retryable separate-result failure releases the claim and retries the record', async () => {
    mockGet({
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    });
    mockPostIssueCommentAdf.mockResolvedValue({
      ok: false,
      retryable: true,
    });
    const record = mkEvent('task_completed', 't-jira');

    const result = await handler({ Records: [record] });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: record.dynamodb?.SequenceNumber }]);
    expect(mockUpdateIssueCommentAdf).toHaveBeenCalledTimes(1);
    const releases = mockDdbSend.mock.calls
      .map(([command]) => command as {
        _type?: string;
        input?: { UpdateExpression?: string };
      })
      .filter(command =>
        command._type === 'Update'
        && /REMOVE ack_replied_at/.test(command.input?.UpdateExpression ?? ''),
      );
    expect(releases).toHaveLength(1);
  });

  test('exhausted separate-result retries fold the full outcome into the status comment', async () => {
    const task = {
      ...TASK_RECORD_JIRA,
      channel_metadata: {
        ...TASK_RECORD_JIRA.channel_metadata,
        trigger_comment_id: 'human-comment-1',
        iteration_reply_comment_id: 'status-comment-1',
      },
    };
    mockDdbSend.mockReset().mockImplementation((cmd: {
      _type?: string;
      input?: {
        ProjectionExpression?: string;
        UpdateExpression?: string;
      };
    }) => {
      if (cmd?._type === 'Get' && cmd.input?.ProjectionExpression === 'ack_reply_attempts') {
        return Promise.resolve({ Item: { ack_reply_attempts: 3 } });
      }
      if (cmd?._type === 'Get') return Promise.resolve({ Item: task });
      if (cmd?._type === 'Update' && /REMOVE ack_replied_at/.test(cmd.input?.UpdateExpression ?? '')) {
        return Promise.reject(Object.assign(new Error('spent'), {
          name: 'ConditionalCheckFailedException',
        }));
      }
      return Promise.resolve({});
    });
    mockPostIssueCommentAdf.mockResolvedValue({
      ok: false,
      retryable: true,
    });

    const result = await handler({
      Records: [mkEvent('task_completed', 't-jira')],
    });

    expect(result.batchItemFailures).toEqual([]);
    expect(mockUpdateIssueCommentAdf).toHaveBeenCalledTimes(2);
    expect(adfText(mockUpdateIssueCommentAdf.mock.calls[1][3])).toContain('task t-jira');
  });

  test('non-Jira task short-circuits — postIssueCommentAdf never called', async () => {
    mockGet({ ...TASK_RECORD_JIRA, channel_source: 'github' });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    await handler(event);

    expect(mockPostIssueCommentAdf).not.toHaveBeenCalled();
  });

  test('Jira-origin task missing jira_issue_key — skip without posting', async () => {
    mockGet({ ...TASK_RECORD_JIRA, channel_metadata: { jira_cloud_id: 'cloud-uuid-acme' } });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    await handler(event);

    expect(mockPostIssueCommentAdf).not.toHaveBeenCalled();
  });

  test('terminal post failure (auth, bad issue key) does not reject the dispatcher', async () => {
    mockGet(TASK_RECORD_JIRA);
    mockPostIssueCommentAdf.mockReset().mockResolvedValue({ ok: false, retryable: false });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    const result = await handler(event);

    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ batchItemFailures: [] });
  });

  test('retryable post failure (network, 5xx, 429) escalates to batchItemFailures', async () => {
    mockGet(TASK_RECORD_JIRA);
    mockPostIssueCommentAdf.mockReset().mockResolvedValue({ ok: false, retryable: true });

    const records = [mkEvent('task_completed', 't-jira')];
    const event: DynamoDBStreamEvent = { Records: records };
    const result = await handler(event);

    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0]).toEqual({ itemIdentifier: records[0].dynamodb?.SequenceNumber });

    // No marker write — the retry must be allowed to post.
    const updates = mockDdbSend.mock.calls
      .map(([cmd]) => cmd as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update'
        && cmd.input?.UpdateExpression?.includes('jira_final_comment_event_id'));
    expect(updates).toHaveLength(0);
  });

  test('successful post persists the post-once marker on the TaskRecord', async () => {
    mockGet(TASK_RECORD_JIRA);

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    await handler(event);

    const updates = mockDdbSend.mock.calls
      .map(([cmd]) => cmd as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update'
        && cmd.input?.UpdateExpression?.includes('jira_final_comment_event_id'));
    expect(updates).toHaveLength(1);
  });

  test('marker already on the TaskRecord → retry skips the duplicate post (idempotency)', async () => {
    mockGet({ ...TASK_RECORD_JIRA, jira_final_comment_event_id: 'EVT001' });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    const result = await handler(event);

    expect(mockPostIssueCommentAdf).not.toHaveBeenCalled();
    expect(result).toEqual({ batchItemFailures: [] });
  });

  test('failed post does not persist the marker (next retry may post)', async () => {
    mockGet(TASK_RECORD_JIRA);
    mockPostIssueCommentAdf.mockReset().mockResolvedValue({ ok: false, retryable: false });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    await handler(event);

    const updates = mockDdbSend.mock.calls
      .map(([cmd]) => cmd as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update'
        && cmd.input?.UpdateExpression?.includes('jira_final_comment_event_id'));
    expect(updates).toHaveLength(0);
  });

  test('marker persist failure does not reject the dispatcher (post already succeeded)', async () => {
    mockDdbSend.mockReset().mockImplementation((cmd: { _type?: string }) => {
      if (cmd?._type === 'Get') return Promise.resolve({ Item: TASK_RECORD_JIRA });
      if (cmd?._type === 'Update') return Promise.reject(new Error('DDB throttled'));
      return Promise.resolve({});
    });

    const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
    const result = await handler(event);

    expect(mockPostIssueCommentAdf).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ batchItemFailures: [] });
  });

  test('JIRA_WORKSPACE_REGISTRY_TABLE_NAME unset → dispatcher logs WARN and skips', async () => {
    const original = process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME;
    delete process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME;
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      mockGet(TASK_RECORD_JIRA);

      const event: DynamoDBStreamEvent = { Records: [mkEvent('task_completed', 't-jira')] };
      const result = await handler(event);

      expect(mockPostIssueCommentAdf).not.toHaveBeenCalled();
      expect(result).toEqual({ batchItemFailures: [] });
      const missingEnvWarn = warnSpy.mock.calls
        .map(c => c[1] as Record<string, unknown> | undefined)
        .find(meta => meta?.event === 'fanout.jira.missing_env');
      expect(missingEnvWarn).toBeDefined();
      expect(missingEnvWarn?.error_id).toBe('FANOUT_JIRA_MISSING_ENV');
    } finally {
      warnSpy.mockRestore();
      if (original !== undefined) process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME = original;
    }
  });
});

// ---------------------------------------------------------------------------
// renderJiraFinalStatusComment — table-driven tests for the ADF formatter
// ---------------------------------------------------------------------------

describe('renderJiraFinalStatusComment', () => {
  // No case here has a fenced block of the agent's answer (those are in
  // shared/jira-status-comment.test.ts): every block is a paragraph.
  type Paragraphs = ReadonlyArray<AdfParagraph>;

  /** Flatten the renderer's ADF-paragraph output to a single string. */
  const flatten = (paragraphs: ReadonlyArray<AdfBlock>) =>
    (paragraphs as Paragraphs).map((runs) => runs.map((r) => r.text).join('')).join('\n');

  test('all metrics null → renders em-dash placeholders', () => {
    const text = flatten(renderJiraFinalStatusComment({
      eventType: 'task_failed',
      prUrl: null,
      costUsd: null,
      turns: null,
      maxTurns: null,
      durationS: null,
      taskId: 't-empty',
      errorTitle: null,
    }));
    expect(text).toContain('cost: — • turns: — • duration: —');
  });

  test('✅ success path renders the PR link (the agent\'s own PR-opened comment is not guaranteed)', () => {
    const paragraphs = renderJiraFinalStatusComment({
      eventType: 'task_completed',
      prUrl: 'https://github.com/o/r/pull/7',
      costUsd: 0.5,
      turns: 3,
      maxTurns: 100,
      durationS: 60,
      taskId: 't',
      errorTitle: null,
    }) as Paragraphs;
    const text = flatten(paragraphs);
    expect(text).toContain('✅');
    expect(text).toContain('PR: https://github.com/o/r/pull/7');
    // The header is bold (ADF strong mark) — the serializer maps this. The
    // emoji stays outside the bold run: read back as wiki text the comment
    // then still starts with the marker ABCA knows its own comments by.
    expect(paragraphs[0]).toEqual([{ text: '✅ ' }, { text: 'Task completed', strong: true }]);
    // The URL run carries an href so buildAdfDocument emits a clickable
    // link mark — a bare URL in ADF text is NOT auto-linked.
    // Find the run whose text is the URL and assert its href.
    const urlRun = paragraphs.flat().find((r) => r.text === 'https://github.com/o/r/pull/7');
    expect(urlRun).toEqual({ text: 'https://github.com/o/r/pull/7', href: 'https://github.com/o/r/pull/7' });
    expect(renderJiraFinalStatusText({
      eventType: 'task_completed',
      prUrl: 'https://github.com/o/r/pull/7',
      costUsd: 0.5,
      turns: 3,
      maxTurns: 100,
      durationS: 60,
      taskId: 't',
      errorTitle: null,
    })).toContain('[https://github.com/o/r/pull/7](https://github.com/o/r/pull/7)');
  });

  test.each([
    ['result', '✅ Finished — result posted below.'],
    ['details', '❌ Finished — details posted below.'],
    ['answer', '💬 Finished — answer posted below.'],
  ] as const)('renders the %s terminal pointer', (kind, expected) => {
    expect(flatten(renderJiraFinishedPointer(kind))).toBe(expected);
  });

  test('✅ success path without a PR omits the PR line', () => {
    const text = flatten(renderJiraFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.5,
      turns: 3,
      maxTurns: 100,
      durationS: 60,
      taskId: 't',
      errorTitle: null,
    }));
    expect(text).not.toContain('PR:');
  });

  test('⚠️ frame renders the classifier title + PR link, bolding only through the reason', () => {
    const paragraphs = renderJiraFinalStatusComment({
      eventType: 'task_failed',
      prUrl: 'https://github.com/owner/repo/pull/35',
      costUsd: 3.44,
      turns: 101,
      maxTurns: 100,
      durationS: 1272,
      taskId: 't-abca-91',
      errorTitle: 'Hit max-turns cap',
    }) as Paragraphs;
    const text = flatten(paragraphs);
    expect(text).toContain('⚠️');
    expect(text).toContain('Shipped a PR but stopped early');
    expect(text).toContain('Hit max-turns cap');
    expect(text).toContain('PR: https://github.com/owner/repo/pull/35');
    // Bold scope mirrors Linear: the reason is bold, the trailing advice is
    // a separate un-bolded run.
    expect(paragraphs[0][0]).toEqual({
      text: '⚠️ Shipped a PR but stopped early — Hit max-turns cap',
      strong: true,
    });
    expect(paragraphs[0][1]).toEqual({ text: ' — review and decide if more work is needed' });
  });

  test('❌ task_timed_out humanizes the subtype — "Task timed out", not "timed_out"', () => {
    // Jira is the only channel routing task_timed_out through this renderer,
    // so the multi-word subtype is a case the copied-from-Linear code never
    // exercised.
    const paragraphs = renderJiraFinalStatusComment({
      eventType: 'task_timed_out',
      prUrl: null,
      costUsd: 0.1,
      turns: 5,
      maxTurns: 5,
      durationS: 3600,
      taskId: 't-timeout',
      errorTitle: null,
    }) as Paragraphs;
    expect(paragraphs[0][0]).toEqual({ text: '❌ Task timed out', strong: true });
    expect(flatten(paragraphs)).not.toContain('timed_out');
  });

  test('❌ frame renders without a colon when errorTitle is null', () => {
    const text = flatten(renderJiraFinalStatusComment({
      eventType: 'task_cancelled',
      prUrl: null,
      costUsd: null,
      turns: null,
      maxTurns: null,
      durationS: null,
      taskId: 't',
      errorTitle: null,
    }));
    expect(text).toContain('❌');
    expect(text).toContain('cancelled');
    expect(text).not.toMatch(/cancelled:\s/);
  });

  test('turns present but maxTurns null → renders just turns without slash', () => {
    const text = flatten(renderJiraFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.5,
      turns: 27,
      maxTurns: null,
      durationS: 60,
      taskId: 't',
      errorTitle: null,
    }));
    expect(text).toContain('turns: 27 ');
    expect(text).not.toContain('27 /');
  });

  test('shows the answer of a completed run between the header and the metrics', () => {
    const input = {
      prUrl: null,
      costUsd: 0.5,
      turns: 3,
      maxTurns: 100,
      durationS: 60,
      taskId: 't',
      errorTitle: null,
      answerText: '  Because the queue already retries.  ',
    };
    expect(flatten(renderJiraFinalStatusComment({ ...input, eventType: 'task_completed' }))).toBe([
      '✅ Task completed',
      'Because the queue already retries.',
      'cost: $0.50 • turns: 3 / 100 • duration: 1m',
      'task t',
    ].join('\n'));
    // The agent stores its last message for every run without a commit. On a
    // failed run that is not an answer, and the failure frame stays as it is.
    expect(flatten(renderJiraFinalStatusComment({ ...input, eventType: 'task_failed' })))
      .not.toContain('queue');
  });

  test('task-id footer run is italic (ADF em mark)', () => {
    const paragraphs = renderJiraFinalStatusComment({
      eventType: 'task_completed',
      prUrl: null,
      costUsd: 0.5,
      turns: 3,
      maxTurns: 100,
      durationS: 60,
      taskId: 't-foot',
      errorTitle: null,
    }) as Paragraphs;
    expect(paragraphs[paragraphs.length - 1][0]).toEqual({ text: 'task t-foot', em: true });
  });
});

// ---------------------------------------------------------------------------
// Scenario 7-extended — agent_milestone routing regression
// ---------------------------------------------------------------------------

/** Stream record for an ``agent_milestone`` event carrying a named
 *  milestone in ``metadata.milestone`` — the shape written by
 *  ``agent/src/progress_writer.py::write_agent_milestone``. */
function mkMilestoneRecord(milestone: string, taskId = 't-1'): DynamoDBRecord {
  return mkRecord('INSERT', {
    task_id: { S: taskId },
    event_id: { S: `01MILE${milestone}` },
    event_type: { S: 'agent_milestone' },
    timestamp: { S: '2026-05-04T14:34:57Z' },
    metadata: { M: { milestone: { S: milestone } } },
  });
}

describe('fanout-task-events: agent_milestone routing (effective event type)', () => {
  // The agent writes named checkpoints (``pr_created``,
  // ``nudge_acknowledged``, …) with ``event_type = agent_milestone``
  // and ``metadata.milestone`` carrying the name (see
  // ``agent/src/progress_writer.py::write_agent_milestone``). The
  // channel-default filters are expressed against the milestone names
  // directly (design §6.2), so routing unwraps the wrapper before
  // matching. Without unwrap, ``pr_created`` would fan out to zero
  // channels — observed in Scenario 7-extended.

  const makeMilestone = (milestone: string): FanOutEvent => ({
    task_id: 't-1',
    event_id: 'e-1',
    event_type: 'agent_milestone',
    timestamp: '2026-05-04T14:34:57Z',
    metadata: { milestone },
  });

  test('shouldFanOut unwraps agent_milestone to its milestone name', () => {
    // ``pr_created`` is in the GitHub default → fan out (Slack
    // explicitly excludes pr_created; see CHANNEL_DEFAULTS comment).
    expect(shouldFanOut(makeMilestone('pr_created'))).toBe(true);
  });

  test('shouldFanOut drops agent_milestone with a non-subscribed milestone', () => {
    // ``repo_setup_complete`` is deliberately NOT in any channel's
    // default — verbose opt-in only, per §6.2.
    expect(shouldFanOut(makeMilestone('repo_setup_complete'))).toBe(false);
  });

  test('shouldFanOut keeps old behavior when metadata.milestone is missing or malformed', () => {
    // Backwards-compat: a bare ``agent_milestone`` event (shouldn't
    // happen in practice — the writer always sets ``milestone``) must
    // not crash the router; it simply doesn't match any default. We
    // cover: missing ``metadata`` entirely, empty ``metadata`` object,
    // missing ``milestone`` key, empty-string milestone, and a
    // non-string milestone value.
    const bare: FanOutEvent = {
      task_id: 't-1',
      event_id: 'e-1',
      event_type: 'agent_milestone',
      timestamp: '2026-05-04T14:34:57Z',
    };
    expect(shouldFanOut(bare)).toBe(false);
    expect(shouldFanOut({ ...bare, metadata: {} })).toBe(false);
    expect(shouldFanOut({ ...bare, metadata: { foo: 'bar' } })).toBe(false);
    expect(shouldFanOut({ ...bare, metadata: { milestone: '' } })).toBe(false);
    expect(shouldFanOut({ ...bare, metadata: { milestone: 42 as unknown as string } })).toBe(false);
  });

  test('shouldFanOut rejects milestones outside the routing allowlist even if they match a channel default', () => {
    // Structural defense against naming drift: a future rename that
    // accidentally makes ``metadata.milestone`` equal an existing
    // channel-default entry (e.g. ``task_cancelled``) must NOT start
    // silently fanning out. Only the allowlist (today: ``pr_created``)
    // is eligible for unwrap.
    const colliding: FanOutEvent = {
      task_id: 't-collide',
      event_id: 'e-collide',
      event_type: 'agent_milestone',
      timestamp: '2026-05-04T14:34:57Z',
      metadata: { milestone: 'task_cancelled' },
    };
    // ``task_cancelled`` is in Slack + GitHub defaults as a terminal
    // event type — but unwrap must still refuse because the milestone
    // is outside ``ROUTABLE_MILESTONES``.
    expect(shouldFanOut(colliding)).toBe(false);
  });

  test('routeEvent dispatches agent_milestone(pr_created) to GitHub + Linear (ADR-016 P4.5), not Slack', async () => {
    // Slack stays opted out (task_completed carries View PR); Linear joined
    // for the first-run "🔗 PR opened" courtesy comment.
    const outcome = await routeEvent(makeMilestone('pr_created'));
    expect([...outcome.dispatched].sort()).toEqual(['github', 'linear']);
    expect(outcome.dispatched).not.toContain('slack');
  });

  test('routeEvent drops agent_milestone(agent_turn-like) that no channel subscribes to', async () => {
    // ``nudge_acknowledged`` is in no channel default today. Must
    // still route cleanly (empty list) rather than throw.
    const outcome = await routeEvent(makeMilestone('nudge_acknowledged'));
    expect(outcome.dispatched).toEqual([]);
  });

  test('handler dispatches GitHub comment on agent_milestone(pr_created) stream record', async () => {
    // End-to-end guard: the DynamoDB Stream shape for pr_created is
    // an ``agent_milestone`` wrapper. The handler must read the
    // milestone name from metadata, match the GitHub default filter,
    // load the task, and reach ``upsertTaskComment``.
    mockDdbSend
      .mockResolvedValueOnce({
        Item: {
          task_id: 't-milestone',
          user_id: 'u-1',
          status: 'RUNNING',
          repo: 'owner/repo',
          pr_number: 99,
          branch_name: 'bgagent/t-milestone/fix',
          channel_source: 'api',
          status_created_at: 'RUNNING#2026-05-04T14:34:57Z',
          created_at: '2026-05-04T14:30:00Z',
          updated_at: '2026-05-04T14:34:57Z',
        },
      })
      .mockResolvedValueOnce({});
    mockUpsertTaskComment.mockResolvedValueOnce({
      commentId: 777,
      created: true,
    });

    const event: DynamoDBStreamEvent = {
      Records: [mkMilestoneRecord('pr_created', 't-milestone')],
    };
    await handler(event);

    expect(mockUpsertTaskComment).toHaveBeenCalledTimes(1);
    // Comment body renders ``pr_created`` (the effective type),
    // not the wrapper ``agent_milestone``. Cross-check: the watch
    // CLI renders ``★ pr_created: ...`` on the same record, so the
    // two surfaces stay consistent.
    const renderArg = mockRenderCommentBody.mock.calls[0][0];
    expect(renderArg.latestEventType).toBe('pr_created');
  });
});

// ---------------------------------------------------------------------------
// Partial-batch response contract for fanout delivery.
// ---------------------------------------------------------------------------

/**
 * Stream record with a caller-supplied ``eventID`` so the test can
 * assert which record surfaces in ``batchItemFailures``. ``mkEvent``
 * uses ``Math.random()`` for the id which is fine for parse tests but
 * useless when we need to cross-reference the failure identifier.
 * The record's sequence number, which is that identifier, is derived
 * from the ``eventID`` unless the test gives one.
 */
function mkEventWithId(
  type: string,
  eventID: string,
  taskId = 't-fail',
  sequenceNumber = `seq-${eventID}`,
): DynamoDBRecord {
  return {
    eventID,
    eventName: 'INSERT',
    eventSource: 'aws:dynamodb',
    dynamodb: {
      SequenceNumber: sequenceNumber,
      NewImage: {
        task_id: { S: taskId },
        event_id: { S: `01ABC${type}` },
        event_type: { S: type },
        timestamp: { S: '2026-05-05T00:00:00Z' },
        metadata: { M: { code: { S: 'OK' } } },
      } as never,
    },
  } as unknown as DynamoDBRecord;
}

describe('fanout-task-events: partial-batch response', () => {
  // The construct sets ``reportBatchItemFailures: true`` on
  // the event-source-mapping, so the handler must return a batch response
  // rather than ``void``. Returning ``void`` makes Lambda retry the WHOLE
  // batch on any unhandled throw — replaying every sibling event and
  // defeating the per-task ordering guarantee promised upstream by
  // ``ParallelizationFactor: 1``.
  //
  // The architecturally reachable poison-pill path is a
  // throw that bypasses ``routeEvent``'s ``Promise.allSettled``. The
  // isolation works today for async rejections (``resolveTokenSecretArn``
  // → ``AccessDeniedException`` is caught), but a future refactor that
  // drops ``allSettled`` or introduces a sync-throw path before the
  // dispatcher list is built would surface that throw at the handler.
  // The tests below exercise the handler's defensive try/catch by
  // injecting a throw from a dependency the handler uses OUTSIDE
  // ``routeEvent`` — the ``logger.warn`` call in the rate-limit path —
  // which is the same failure shape the handler must tolerate for any
  // future escape from ``allSettled`` containment.

  beforeEach(() => {
    mockDdbSend.mockReset().mockResolvedValue({ Item: undefined });
    mockUpsertTaskComment.mockReset();
    mockRenderCommentBody.mockReset().mockReturnValue('rendered body');
    mockLoadRepoConfig.mockReset().mockResolvedValue(null);
    mockResolveGitHubToken.mockReset().mockResolvedValue('ghp_fake');
    mockClearTokenCache.mockReset();
  });

  test('a failed record is reported by its stream sequence number, not by its eventID', async () => {
    // Lambda checkpoints a DynamoDB stream on a sequence number: the handler
    // returns "the sequence number of the first failed record in the batch" and
    // Lambda "retries all records starting from that checkpoint"
    // (https://docs.aws.amazon.com/lambda/latest/dg/services-ddb-batchfailurereporting.html).
    // An eventID is not a position in the shard, so Lambda cannot resume from it.
    mockDdbSend.mockResolvedValueOnce({
      Item: {
        task_id: 't-seq',
        user_id: 'u-1',
        status: 'COMPLETED',
        repo: 'owner/repo',
        pr_number: 42,
        branch_name: 'bgagent/t-seq/fix',
        channel_source: 'api',
        status_created_at: 'COMPLETED#2026-05-05T00:00:00Z',
        created_at: '2026-05-05T00:00:00Z',
        updated_at: '2026-05-05T00:00:00Z',
      },
    });
    mockUpsertTaskComment.mockRejectedValueOnce(new Error('github 502'));

    const result = await handler({
      Records: [mkEventWithId('task_completed', 'e-1', 't-seq', '4900')],
    });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '4900' }]);
  });

  test('AccessDeniedException from resolveTokenSecretArn lands in infraRejections and flags the record for retry', async () => {
    // An earlier version swallowed this rejection inside
    // ``Promise.allSettled``, which silently dropped transient infra
    // errors. Now the dispatcher's rejection lands in
    // ``infraRejections`` and the handler escalates it to the partial-
    // batch retry path. AccessDenied is technically a hard configuration
    // failure (not transient), but treating it as retryable is correct
    // — operators will see the record stuck in retry and the warn rate
    // climbing on ``fanout.dispatcher.rejected`` until they fix the
    // IAM policy. Silently dropping was the worse failure mode.
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(() => undefined);
    try {
      mockDdbSend.mockResolvedValueOnce({
        Item: {
          task_id: 't-boom',
          user_id: 'u-1',
          status: 'COMPLETED',
          repo: 'owner/repo',
          pr_number: 42,
          branch_name: 'bgagent/t-boom/fix',
          channel_source: 'api',
          status_created_at: 'COMPLETED#2026-05-05T00:00:00Z',
          created_at: '2026-05-05T00:00:00Z',
          updated_at: '2026-05-05T00:00:00Z',
        },
      });
      mockLoadRepoConfig.mockRejectedValueOnce(
        Object.assign(new Error('iam deny'), { name: 'AccessDeniedException' }),
      );

      const poisonId = 'evt-access-denied';
      const event: DynamoDBStreamEvent = {
        Records: [mkEventWithId('task_completed', poisonId, 't-boom')],
      };

      const result = await handler(event);

      // Record is flagged for partial-batch retry — Lambda will replay
      // from this record's sequence number, leaving earlier siblings alone.
      expect(result.batchItemFailures).toEqual([{ itemIdentifier: `seq-${poisonId}` }]);

      // The rejection is observable through the dispatcher-rejected
      // warn so operators can alarm distinctly from the generic
      // record-failed warn.
      const rejectedWarn = warnSpy.mock.calls.find(
        c => (c[1] as Record<string, unknown> | undefined)?.event === 'fanout.dispatcher.rejected',
      );
      expect(rejectedWarn).toBeDefined();
      expect((rejectedWarn?.[1] as Record<string, unknown>).channel).toBe('github');
      expect((rejectedWarn?.[1] as Record<string, unknown>).retryable).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('unhandled throw OUTSIDE routeEvent flags the record as a batch item failure', async () => {
    // Defense-in-depth proof: when SOMETHING in the record-processing
    // loop throws past ``routeEvent``'s containment (simulated here by
    // making ``logger.warn`` throw on the rate-limit path — the
    // closest real non-``routeEvent`` code path), the handler's
    // per-record try/catch must push the record's sequence number into
    // ``batchItemFailures`` so Lambda retries from that record. A handler
    // that returned void would make Lambda retry the ENTIRE
    // batch, replaying every sibling event and defeating per-task
    // ordering.
    const loggerModule = await import('../../src/handlers/shared/logger');
    // Rate-limit warn on the 21st event throws; earlier events succeed.
    let warnCalls = 0;
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(
      (_msg: string, meta?: Record<string, unknown>) => {
        if (meta?.event === 'fanout.rate_limit.hit') {
          warnCalls++;
          throw new Error('simulated: logger broke during rate-limit warn');
        }
      },
    );
    try {
      // 21 events for the same task — the 21st triggers the rate-limit
      // warn, which throws, escaping ``routeEvent`` entirely (the
      // cap check happens BEFORE ``routeEvent`` is called).
      const records: DynamoDBRecord[] = [];
      for (let i = 0; i < 21; i++) {
        records.push(mkEventWithId('agent_milestone', `evt-${i}`, 't-chatty'));
      }
      // Only the 21st record should be in batchItemFailures — events
      // 0..19 succeed (within cap), event 20 trips the cap and throws.
      // Note that ``agent_milestone`` with no metadata.milestone does
      // not match any filter (so it's dropped), but the cap check is
      // purely per-task per invocation and fires regardless; to make
      // the record reach the cap check we use ``task_completed`` which
      // routes to all three channels and survives ``shouldFanOut``.
      records.length = 0;
      for (let i = 0; i < 21; i++) {
        records.push(mkEventWithId('task_completed', `evt-${i}`, 't-chatty'));
      }

      const result = await handler({ Records: records });

      expect(warnCalls).toBeGreaterThan(0);
      // The 21st record (index 20) is the one that hit the cap and
      // threw via the broken warn. Everything before it succeeded
      // from the handler's perspective (``routeEvent`` short-circuits
      // on "task not found" since the shared DDB mock returns no Item).
      expect(result.batchItemFailures).toEqual([
        { itemIdentifier: 'seq-evt-20' },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('successful records do NOT appear in batchItemFailures (mixed batch)', async () => {
    // Mixed batch: one record throws past routeEvent (via the same
    // rate-limit-warn trick as above but in a simpler shape — we make
    // the second record specifically trigger the throw), the other
    // routes cleanly. The response must list ONLY the failing record.
    const loggerModule = await import('../../src/handlers/shared/logger');
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(
      (_msg: string, meta?: Record<string, unknown>) => {
        if (meta?.event === 'fanout.rate_limit.hit') {
          throw new Error('simulated broken logger');
        }
      },
    );
    try {
      // Send 21 events for 't-chatty' (trips the cap on the 21st → throws)
      // preceded by ONE event for 't-ok' (dispatches cleanly).
      const records: DynamoDBRecord[] = [];
      records.push(mkEventWithId('task_completed', 'evt-ok', 't-ok'));
      for (let i = 0; i < 21; i++) {
        records.push(mkEventWithId('task_completed', `evt-chatty-${i}`, 't-chatty'));
      }
      const result = await handler({ Records: records });

      expect(result.batchItemFailures).toHaveLength(1);
      expect(result.batchItemFailures[0]).toEqual({ itemIdentifier: 'seq-evt-chatty-20' });
      // Specifically NOT the successful record.
      expect(result.batchItemFailures.map(f => f.itemIdentifier)).not.toContain('seq-evt-ok');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('poisonous record emits a fanout.record.failed warn so operators can alarm', async () => {
    // The warn is the observability counterpart to the structured
    // retry response — operators grep CloudWatch for the event name
    // and alarm on its rate.
    const loggerModule = await import('../../src/handlers/shared/logger');
    const allWarns: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const warnSpy = jest.spyOn(loggerModule.logger, 'warn').mockImplementation(
      (msg: string, meta?: Record<string, unknown>) => {
        allWarns.push({ msg, meta });
        if (meta?.event === 'fanout.rate_limit.hit') {
          throw new Error('simulated broken logger for rate-limit path');
        }
      },
    );
    try {
      const records: DynamoDBRecord[] = [];
      for (let i = 0; i < 21; i++) {
        records.push(mkEventWithId('task_completed', `evt-${i}`, 't-chatty'));
      }
      await handler({ Records: records });

      const failedWarn = allWarns.find(w => w.meta?.event === 'fanout.record.failed');
      expect(failedWarn).toBeDefined();
      expect(failedWarn?.meta?.event_id).toBe('evt-20');
      // The underlying error message propagates into the warn so the
      // alarm can point at the root cause rather than just the fact of
      // a failure.
      expect(String(failedWarn?.meta?.error)).toContain('simulated broken logger');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('batch with zero throws returns an empty batchItemFailures array', async () => {
    // Regression guard: the structured-response shape must hold even
    // when nothing fails. Lambda's event-source-mapping treats an
    // empty array as "all records succeeded" and advances the cursor.
    const event: DynamoDBStreamEvent = {
      Records: [
        mkEvent('agent_turn'), // dropped (verbose)
        mkEvent('task_completed'), // dispatched (GitHub short-circuits on missing task)
      ],
    };
    const result = await handler(event);
    expect(result).toEqual({ batchItemFailures: [] });
  });
});
