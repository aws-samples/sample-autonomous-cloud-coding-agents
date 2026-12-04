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

import type { DynamoDBRecord } from 'aws-lambda';

const ddbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: ddbSend })) },
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
  UpdateCommand: jest.fn((input: unknown) => ({ _type: 'Update', input })),
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  BatchGetCommand: jest.fn((input: unknown) => ({ _type: 'BatchGet', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
}));

const s3SendMock = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: s3SendMock })),
  GetObjectCommand: jest.fn((input: unknown) => ({ _type: 'S3Get', input })),
}));

const resolveLinearOauthTokenMock = jest.fn();
jest.mock('../../src/handlers/shared/linear-oauth-resolver', () => ({
  resolveLinearOauthToken: (...args: unknown[]) => resolveLinearOauthTokenMock(...args),
}));

const createTaskCoreMock = jest.fn();
jest.mock('../../src/handlers/shared/create-task-core', () => ({
  createTaskCore: (...args: unknown[]) => createTaskCoreMock(...args),
}));

const rollupTaskCostMock = jest.fn();
jest.mock('../../src/handlers/budget-rollup', () => ({
  rollupTaskCost: (...args: unknown[]) => rollupTaskCostMock(...args),
}));

const publishTaskMetricsMock = jest.fn();
jest.mock('../../src/handlers/scoreboard-metrics', () => ({
  publishTaskMetrics: (...args: unknown[]) => publishTaskMetricsMock(...args),
}));

const postIssueCommentMock = jest.fn();
const upsertStatusCommentMock = jest.fn();
const swapIssueReactionMock = jest.fn();
const swapCommentReactionMock = jest.fn();
const transitionIssueStateMock = jest.fn();
const revertIssueToNotStartedMock = jest.fn();
const replyToCommentMock = jest.fn();
const upsertThreadedReplyMock = jest.fn();
jest.mock('../../src/handlers/shared/linear-feedback', () => ({
  postIssueComment: (...args: unknown[]) => postIssueCommentMock(...args),
  upsertStatusComment: (...args: unknown[]) => upsertStatusCommentMock(...args),
  swapIssueReaction: (...args: unknown[]) => swapIssueReactionMock(...args),
  swapCommentReaction: (...args: unknown[]) => swapCommentReactionMock(...args),
  transitionIssueState: (...args: unknown[]) => transitionIssueStateMock(...args),
  revertIssueToNotStarted: (...args: unknown[]) => revertIssueToNotStartedMock(...args),
  replyToComment: (...args: unknown[]) => replyToCommentMock(...args),
  upsertThreadedReply: (...args: unknown[]) => upsertThreadedReplyMock(...args),
  EMOJI_SUCCESS: 'white_check_mark',
  EMOJI_FAILURE: 'x',
  EMOJI_NEEDS_INPUT: 'question',
}));

const jiraPostIssueCommentMock = jest.fn();
const jiraUpdateIssueCommentMock = jest.fn();
const jiraPostIssueCommentAdfMock = jest.fn();
const jiraUpdateIssueCommentAdfMock = jest.fn();
const jiraBuildAdfDocumentMock = jest.fn(
  (paragraphs: ReadonlyArray<ReadonlyArray<{ text: string }>>) => ({ _adf: paragraphs }),
);
const jiraTransitionIssueStateMock = jest.fn();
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
    return jiraUpdateIssueCommentAdfMock(ctx, issue, comment, status.body);
  },
}));

jest.mock('../../src/handlers/shared/jira-feedback', () => ({
  postIssueComment: (...args: unknown[]) => jiraPostIssueCommentMock(...args),
  updateIssueComment: (...args: unknown[]) => jiraUpdateIssueCommentMock(...args),
  postIssueCommentAdf: (...args: unknown[]) => jiraPostIssueCommentAdfMock(...args),
  updateIssueCommentAdf: (...args: unknown[]) => jiraUpdateIssueCommentAdfMock(...args),
  buildAdfDocument: (...args: Parameters<typeof jiraBuildAdfDocumentMock>) => jiraBuildAdfDocumentMock(...args),
  // The agent's own text goes through the real parser: it is pure.
  parseMarkdownBlocks: jest.requireActual('../../src/handlers/shared/jira-feedback').parseMarkdownBlocks,
  transitionIssueState: (...args: unknown[]) => jiraTransitionIssueStateMock(...args),
}));

const loggerMock = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../../src/handlers/shared/logger', () => ({ logger: loggerMock }));

process.env.ORCHESTRATION_TABLE_NAME = 'OrchestrationTable';
process.env.TASK_TABLE_NAME = 'TaskTable';
// Cascade surfacing: the cascade posts Linear comments only when the
// workspace registry is configured. Set it so the surfacing path is exercised.
process.env.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME = 'WorkspaceRegistry';
process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME = 'JiraWorkspaceRegistry';
process.env.ARTIFACTS_BUCKET_NAME = 'ArtifactsBucket';

import { TERMINAL_STATUSES } from '../../src/constructs/task-status';
import { handler, parseTerminalTaskRecord, refreshPanelAndSettle } from '../../src/handlers/orchestration-reconciler';
import type { Channel } from '../../src/handlers/shared/orchestration-channel';
import { registerChannelFactory } from '../../src/handlers/shared/orchestration-channel-factory';

beforeEach(() => {
  rollupTaskCostMock.mockReset().mockResolvedValue(false);
  publishTaskMetricsMock.mockReset().mockResolvedValue(false);
});

/** Build a TaskTable stream MODIFY record. */
function taskRecord(fields: {
  task_id?: string;
  status?: string;
  build_passed?: boolean;
  orchestration_id?: string;
  eventName?: 'INSERT' | 'MODIFY' | 'REMOVE';
  // Cascade markers (channel_metadata fields on an iteration/restack task).
  orchestration_sub_issue_id?: string;
  restack_predecessor_sub_issue_id?: string;
  orchestration_iteration?: boolean;
  // The human comment that triggered an iteration.
  trigger_comment_id?: string;
  // The issue that trigger comment lives on (the parent epic when routed).
  trigger_comment_issue_id?: string;
  // Raw agent error_message (drives the failure-reply detail).
  error_message?: string;
  // Whether the agent actually edited code; false marks a question/answer run.
  code_changed?: boolean;
  // What the agent said in a run without a commit.
  answer_text?: string;
  iteration_reply_comment_id?: string;
  cost_usd?: number;
  duration_s?: number;
  turns_attempted?: number;
  turns_completed?: string;
  max_turns?: number;
  // Stream sequence number (itemIdentifier for partial-batch reporting).
  sequenceNumber?: string;
  // When the write happened: the stream stamps it on the record, in seconds.
  written_at?: string;
  // The task's own times, as its record carries them.
  completed_at?: string;
  updated_at?: string;
}): DynamoDBRecord {
  const img: Record<string, unknown> = {};
  if (fields.task_id) img.task_id = { S: fields.task_id };
  if (fields.status) img.status = { S: fields.status };
  if (fields.completed_at) img.completed_at = { S: fields.completed_at };
  if (fields.updated_at) img.updated_at = { S: fields.updated_at };
  if (fields.build_passed !== undefined) img.build_passed = { BOOL: fields.build_passed };
  if (fields.code_changed !== undefined) img.code_changed = { BOOL: fields.code_changed };
  if (fields.answer_text) img.answer_text = { S: fields.answer_text };
  if (fields.cost_usd !== undefined) img.cost_usd = { N: String(fields.cost_usd) };
  if (fields.duration_s !== undefined) img.duration_s = { N: String(fields.duration_s) };
  if (fields.turns_attempted !== undefined) img.turns_attempted = { N: String(fields.turns_attempted) };
  if (fields.turns_completed !== undefined) img.turns_completed = { S: fields.turns_completed };
  if (fields.max_turns !== undefined) img.max_turns = { N: String(fields.max_turns) };
  if (fields.error_message) img.error_message = { S: fields.error_message };
  // PRODUCTION SHAPE: createTaskCore persists orchestration_id INSIDE the
  // nested channel_metadata MAP, not as a top-level attribute. The stream
  // image must mirror that or the reconciler skips every orchestration
  // child. (Regression: the first dev smoke had orchestration_id only in
  // channel_metadata and the reconciler — reading it top-level — ignored
  // all completions, so dependents never released.)
  const cm: Record<string, unknown> = {};
  if (fields.orchestration_id) cm.orchestration_id = { S: fields.orchestration_id };
  if (fields.orchestration_sub_issue_id) cm.orchestration_sub_issue_id = { S: fields.orchestration_sub_issue_id };
  if (fields.restack_predecessor_sub_issue_id) {
    cm.restack_predecessor_sub_issue_id = { S: fields.restack_predecessor_sub_issue_id };
  }
  if (fields.orchestration_iteration) cm.orchestration_iteration = { S: 'true' };
  if (fields.trigger_comment_id) cm.trigger_comment_id = { S: fields.trigger_comment_id };
  if (fields.trigger_comment_issue_id) cm.trigger_comment_issue_id = { S: fields.trigger_comment_issue_id };
  if (fields.iteration_reply_comment_id) {
    cm.iteration_reply_comment_id = { S: fields.iteration_reply_comment_id };
  }
  if (Object.keys(cm).length > 0) img.channel_metadata = { M: cm };
  return {
    eventName: fields.eventName ?? 'MODIFY',
    dynamodb: {
      NewImage: img as never,
      ...(fields.sequenceNumber !== undefined && { SequenceNumber: fields.sequenceNumber }),
      ...(fields.written_at !== undefined && { ApproximateCreationDateTime: Date.parse(fields.written_at) / 1000 }),
    },
  } as DynamoDBRecord;
}

describe('parseTerminalTaskRecord', () => {
  test('extracts a terminal orchestration child event', () => {
    const evt = parseTerminalTaskRecord(taskRecord({
      task_id: 'T1', status: 'COMPLETED', build_passed: true, orchestration_id: 'orch_1',
    }));
    expect(evt).toEqual({ taskId: 'T1', status: 'COMPLETED', buildPassed: true, orchestrationId: 'orch_1' });
  });

  test('reads turns_completed, the count max_turns limits, not turns_attempted', () => {
    const evt = parseTerminalTaskRecord(taskRecord({
      task_id: 'T1',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      turns_attempted: 90,
      turns_completed: '62',
      max_turns: 80,
    }));
    expect(evt).toMatchObject({ turns: 62, maxTurns: 80 });
  });

  test.each([undefined, '0', 'NaN'])('turns_completed %p is no count, so turns is left out', (turnsCompleted) => {
    const evt = parseTerminalTaskRecord(taskRecord({
      task_id: 'T1',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      turns_attempted: 90,
      turns_completed: turnsCompleted,
    }));
    expect(evt).not.toHaveProperty('turns');
  });

  test('skips non-terminal status', () => {
    expect(parseTerminalTaskRecord(taskRecord({ task_id: 'T1', status: 'RUNNING', orchestration_id: 'orch_1' }))).toBeNull();
  });

  test('skips tasks with no orchestration_id (non-orchestration tasks)', () => {
    expect(parseTerminalTaskRecord(taskRecord({ task_id: 'T1', status: 'COMPLETED' }))).toBeNull();
  });

  test('skips REMOVE events', () => {
    expect(parseTerminalTaskRecord(taskRecord({
      task_id: 'T1', status: 'COMPLETED', orchestration_id: 'orch_1', eventName: 'REMOVE',
    }))).toBeNull();
  });

  test('skips records with no NewImage', () => {
    expect(parseTerminalTaskRecord({ eventName: 'MODIFY', dynamodb: {} } as DynamoDBRecord)).toBeNull();
  });

  test('skips a terminal task carrying no orchestration_id (not an orchestration child)', () => {
    // The gate is the presence of orchestration_id, not the workflow: a task that
    // is not part of a graph must fall through rather than be mis-gated as a child
    // and released against a graph it has nothing to do with.
    expect(parseTerminalTaskRecord(plainTerminalRecord({ task_id: 'P1', status: 'COMPLETED' }))).toBeNull();
  });

  // Drift guard. The stream's FilterCriteria is built from TERMINAL_STATUSES, and
  // this handler decides independently which arriving records it acts on. If the
  // two ever disagree, a status either never reaches the handler or reaches it and
  // is dropped — and both look exactly like nothing happening. Driving EVERY
  // terminal status through the parser fails on drift in either direction: a
  // status added to the filter but not honoured here, or dropped here while the
  // filter still admits it.
  test.each(TERMINAL_STATUSES)('acts on %s — every status the stream filter admits', (status) => {
    const evt = parseTerminalTaskRecord(taskRecord({
      task_id: 'T1', status, orchestration_id: 'orch_1',
    }));
    expect(evt).not.toBeNull();
    expect(evt?.status).toBe(status);
  });

  test('a non-terminal status is NOT acted on, so the guard above cannot pass by accepting everything', () => {
    for (const status of ['RUNNING', 'PENDING', 'AWAITING_APPROVAL']) {
      expect(parseTerminalTaskRecord(taskRecord({
        task_id: 'T1', status, orchestration_id: 'orch_1',
      }))).toBeNull();
    }
  });
});

/** Build a terminal task stream record that carries NO orchestration_id. */
function plainTerminalRecord(fields: { task_id?: string; status?: string }): DynamoDBRecord {
  return {
    eventName: 'MODIFY',
    dynamodb: {
      NewImage: {
        task_id: { S: fields.task_id ?? 'T1' },
        status: { S: fields.status ?? 'COMPLETED' },
        resolved_workflow: { M: { id: { S: 'coding/new-task-v1' }, version: { S: '1.0.0' } } },
        user_id: { S: 'user-1' },
        repo: { S: 'o/r' },
      } as never,
    },
  } as DynamoDBRecord;
}

/** Mock the GSI lookup + loadOrchestration Query for a child set. */
function mockOrchestration(opts: {
  subIssueId: string;
  children: Array<{ sub_issue_id: string; depends_on?: string[]; child_status: string }>;
  /** Extra meta-row attributes, e.g. the recorded ``channel_source``. */
  meta?: Record<string, unknown>;
}): void {
  // Stateful, query-type-aware mock (robust to the reconciler's read
  // pattern: GSI lookup + possibly-repeated loadOrchestration + status
  // Updates). Status Updates mutate the in-memory rows so a subsequent
  // fresh loadOrchestration reflects them — which is exactly what the
  // concurrency-safe re-read relies on.
  const meta = {
    sub_issue_id: '#meta',
    orchestration_id: 'orch_1',
    parent_linear_issue_id: 'PARENT',
    linear_workspace_id: 'WS',
    repo: 'o/r',
    child_count: opts.children.length,
    platform_user_id: 'user-1',
    ...opts.meta,
  };
  const rows: Record<string, Record<string, unknown>> = {};
  for (const c of opts.children) {
    rows[c.sub_issue_id] = {
      orchestration_id: 'orch_1',
      sub_issue_id: c.sub_issue_id,
      depends_on: c.depends_on ?? [],
      child_status: c.child_status,
      repo: 'o/r',
      parent_linear_issue_id: 'PARENT',
      linear_workspace_id: 'WS',
    };
  }
  ddbSend.mockImplementation(async (cmd: { _type: string; input: Record<string, unknown> }) => {
    const { _type, input } = cmd;
    if (_type === 'Query' && input.IndexName === 'ChildTaskIndex') {
      return { Items: [{ ...rows[opts.subIssueId], sub_issue_id: opts.subIssueId }] };
    }
    if (_type === 'Query') { // loadOrchestration
      return { Items: [meta, ...Object.values(rows)] };
    }
    if (_type === 'Update') {
      const sk = (input.Key as { sub_issue_id: string }).sub_issue_id;
      const vals = input.ExpressionAttributeValues as Record<string, unknown>;
      const row = rows[sk];
      if (row) {
        if (vals[':s'] !== undefined) row.child_status = vals[':s'];
        if (vals[':released'] !== undefined) { row.child_status = 'released'; row.child_task_id = vals[':tid']; }
      }
      return {};
    }
    return {};
  });
}

describe('orchestration-reconciler handler', () => {
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset();
    createTaskCoreMock.mockResolvedValue({ statusCode: 201, body: JSON.stringify({ data: { task_id: 'child-task' } }) });
  });

  test('A succeeds → releases blocked dependent B', async () => {
    mockOrchestration({
      subIssueId: 'A',
      children: [
        { sub_issue_id: 'A', child_status: 'released' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
      ],
    });
    await handler({ Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' })] } as never);

    // B released via createTaskCore.
    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    const ctx = createTaskCoreMock.mock.calls[0][1];
    expect(ctx.idempotencyKey).toBe('orch_1_B');
  });

  test('the panel shows a dependent it has just started as running, not as blocked', async () => {
    // The rows are read before the release. Rendered as read, B would say
    // "blocked" while its agent runs, until the next event of this epic.
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    mockOrchestration({
      subIssueId: 'A',
      children: [
        { sub_issue_id: 'A', child_status: 'released' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
      ],
    });
    await handler({ Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' })] } as never);

    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    expect(body).toContain('- ✅ A — succeeded');
    expect(body).toContain('- 🔄 B — running');
    expect(body).not.toContain('blocked');
  });

  test('rolls up a terminal task even when it does not belong to an orchestration', async () => {
    rollupTaskCostMock.mockResolvedValueOnce(true);
    const record = taskRecord({ task_id: 'standalone', status: 'COMPLETED' });

    const result = await handler({ Records: [record] } as never);

    expect(rollupTaskCostMock).toHaveBeenCalledWith(record);
    expect(result.batchItemFailures).toEqual([]);
    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test('releases orchestration dependents before reporting a budget-rollup retry', async () => {
    mockOrchestration({
      subIssueId: 'A',
      children: [
        { sub_issue_id: 'A', child_status: 'released' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
      ],
    });
    rollupTaskCostMock.mockRejectedValueOnce(new Error('budget table unavailable'));
    const record = taskRecord({
      task_id: 'TA',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      sequenceNumber: 'seq-budget',
    });

    const result = await handler({ Records: [record] } as never);

    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    expect(createTaskCoreMock.mock.calls[0][1].idempotencyKey).toBe('orch_1_B');
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'seq-budget' }]);
  });

  test('rolls up spend even when orchestration reconciliation needs a retry', async () => {
    ddbSend.mockRejectedValueOnce(new Error('orchestration table unavailable'));
    rollupTaskCostMock.mockResolvedValueOnce(true);
    const record = taskRecord({
      task_id: 'TA',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      sequenceNumber: 'seq-orchestration',
    });

    const result = await handler({ Records: [record] } as never);

    expect(rollupTaskCostMock).toHaveBeenCalledWith(record);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'seq-orchestration' }]);
  });

  describe('the scoreboard metrics step', () => {
    const BATCH_LINE = 'Orchestration reconciler batch processed';
    const STEP_FAILED = 'Scoreboard metrics step failed: task not counted';

    test('runs for every record, after the budget rollup, and the batch line counts the lines written', async () => {
      publishTaskMetricsMock.mockResolvedValueOnce(true);
      const first = taskRecord({ task_id: 'T1', status: 'COMPLETED' });
      const second = taskRecord({ task_id: 'T2', status: 'FAILED' });

      const result = await handler({ Records: [first, second] } as never);

      expect(publishTaskMetricsMock.mock.calls).toEqual([[first], [second]]);
      const [rollupOfFirst, rollupOfSecond] = rollupTaskCostMock.mock.invocationCallOrder;
      const [metricsOfFirst] = publishTaskMetricsMock.mock.invocationCallOrder;
      expect(rollupOfFirst).toBeLessThan(metricsOfFirst);
      expect(metricsOfFirst).toBeLessThan(rollupOfSecond);
      expect(result.batchItemFailures).toEqual([]);
      expect(loggerMock.info).toHaveBeenCalledWith(BATCH_LINE, {
        records: 2, reconciled: 0, budget_rolled_up: 0, metrics_published: 1, metrics_failed: 0, failed: 0,
      });
    });

    test('a failure is logged and counted, and the record is not reported for retry', async () => {
      publishTaskMetricsMock.mockRejectedValueOnce(new Error('claim throttled'));
      const record = taskRecord({ task_id: 'T1', status: 'COMPLETED', sequenceNumber: 'seq-metrics' });

      const result = await handler({ Records: [record] } as never);

      expect(result.batchItemFailures).toEqual([]);
      // The only error line: the record itself did not fail.
      expect(loggerMock.error.mock.calls).toEqual([
        [STEP_FAILED, { sequence_number: 'seq-metrics', task_id: 'T1', error: 'claim throttled' }],
      ]);
      expect(loggerMock.info).toHaveBeenCalledWith(BATCH_LINE, {
        records: 1, reconciled: 0, budget_rolled_up: 0, metrics_published: 0, metrics_failed: 1, failed: 0,
      });
    });

    test('a failure does not fail the batch of a record without a sequence number', async () => {
      // Not an Error: whatever the step throws, the handler does not.
      publishTaskMetricsMock.mockRejectedValueOnce('claim throttled');
      const record = taskRecord({ task_id: 'T1', status: 'COMPLETED' });

      await expect(handler({ Records: [record] } as never)).resolves.toEqual({ batchItemFailures: [] });

      expect(loggerMock.error.mock.calls).toEqual([
        [STEP_FAILED, { sequence_number: undefined, task_id: 'T1', error: 'claim throttled' }],
      ]);
    });

    test('a failure leaves the other steps of its record, and the records after it, alone', async () => {
      mockOrchestration({
        subIssueId: 'A',
        children: [
          { sub_issue_id: 'A', child_status: 'released' },
          { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
        ],
      });
      rollupTaskCostMock.mockResolvedValue(true);
      publishTaskMetricsMock.mockRejectedValueOnce(new Error('claim throttled')).mockResolvedValueOnce(true);
      const first = taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1', sequenceNumber: 'seq-1' });
      const second = taskRecord({ task_id: 'standalone', status: 'COMPLETED', sequenceNumber: 'seq-2' });

      const result = await handler({ Records: [first, second] } as never);

      // The first record released its dependent and rolled up its spend, and the second got all three steps.
      expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
      expect(createTaskCoreMock.mock.calls[0][1].idempotencyKey).toBe('orch_1_B');
      expect(rollupTaskCostMock.mock.calls).toEqual([[first], [second]]);
      expect(publishTaskMetricsMock.mock.calls).toEqual([[first], [second]]);
      expect(result.batchItemFailures).toEqual([]);
      expect(loggerMock.info).toHaveBeenCalledWith(BATCH_LINE, {
        records: 2, reconciled: 1, budget_rolled_up: 2, metrics_published: 1, metrics_failed: 1, failed: 0,
      });
    });

    test('a failure does not hide the failure of another step of the same record', async () => {
      ddbSend.mockRejectedValue(new Error('orchestration table unavailable'));
      publishTaskMetricsMock.mockRejectedValue(new Error('claim throttled'));
      const reportable = taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1', sequenceNumber: 'seq-1' });
      const unreportable = taskRecord({ task_id: 'TB', status: 'COMPLETED', orchestration_id: 'orch_2' });

      await expect(handler({ Records: [reportable] } as never)).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'seq-1' }] });
      expect(loggerMock.info).toHaveBeenCalledWith(BATCH_LINE, {
        records: 1, reconciled: 0, budget_rolled_up: 0, metrics_published: 0, metrics_failed: 1, failed: 1,
      });
      await expect(handler({ Records: [unreportable] } as never)).rejects.toThrow('orchestration table unavailable');
    });
  });

  test('A fails → no release, B skipped (createTaskCore not called)', async () => {
    mockOrchestration({
      subIssueId: 'A',
      children: [
        { sub_issue_id: 'A', child_status: 'released' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
      ],
    });

    await handler({ Records: [taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1' })] } as never);

    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  // A child that fails DETERMINISTICALLY at release (guardrail 400) must not
  // only terminally-fail itself but ALSO transitively skip its dependents —
  // else a mid-graph guardrail failure hangs the epic at the blocked dependent
  // instead of looping. Failing only the leaf is not enough; the transitive
  // skip has to run too.
  test('A succeeds → B released but its create is guardrail-blocked (400) → B failed + dependent C skipped', async () => {
    // Graph: A (done) → B (about to release, will be guardrail-blocked) → C.
    mockOrchestration({
      subIssueId: 'A',
      children: [
        { sub_issue_id: 'A', child_status: 'succeeded' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
        { sub_issue_id: 'C', depends_on: ['B'], child_status: 'blocked' },
      ],
    });
    // B's task creation is deterministically blocked (guardrail); every other
    // create (there is none here) would 201. releaseReadyChildren releases B →
    // createTaskCore(B) → 400 → create_failed_terminal.
    createTaskCoreMock.mockReset().mockResolvedValue({
      statusCode: 400,
      body: '{"error":{"message":"Task description was blocked by content policy."}}',
    });

    await handler({ Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' })] } as never);

    // The reconciler tried to release B (one createTaskCore for the ready node).
    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    // B was written terminally 'failed' (failClaimTerminal) AND C was written
    // 'skipped' (transitive skip) — both via conditional Updates on the store.
    const updates = ddbSend.mock.calls
      .map((c) => c[0] as { _type: string; input: Record<string, unknown> })
      .filter((c) => c._type === 'Update');
    const wrote = (sk: string, status: string) => updates.some((u) =>
      (u.input.Key as { sub_issue_id?: string }).sub_issue_id === sk
      && (u.input.ExpressionAttributeValues as Record<string, unknown>)[':s'] === status
      || (sk === 'B' && (u.input.Key as { sub_issue_id?: string }).sub_issue_id === 'B'
        && (u.input.ExpressionAttributeValues as Record<string, unknown>)[':failed'] === 'failed'));
    // B → failed (failClaimTerminal uses :failed), C → skipped (:s).
    expect(updates.some((u) =>
      (u.input.Key as { sub_issue_id?: string }).sub_issue_id === 'B'
      && (u.input.ExpressionAttributeValues as Record<string, unknown>)[':failed'] === 'failed')).toBe(true);
    expect(wrote('C', 'skipped')).toBe(true);
    // The epic settled (panel posted) — not left hanging on a blocked C.
    expect(upsertStatusCommentMock).toHaveBeenCalled();
  });

  test('COMPLETED with build_passed=false → treated as failure, B not released', async () => {
    mockOrchestration({
      subIssueId: 'A',
      children: [
        { sub_issue_id: 'A', child_status: 'released' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
      ],
    });

    await handler({
      Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', build_passed: false, orchestration_id: 'orch_1' })],
    } as never);

    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test('a build-gate-failed child (COMPLETED, build_passed=false) reverts state AND swaps its ✅ reaction to ❌', async () => {
    // The agent moves a writeable child to "In Review" + reacts ✅ on agent-success
    // (regression-only build gate), but the platform gate independently marks it
    // failed. Left alone, the graph says failed while Linear reads "In Review" with
    // a ✅ reaction + PR link (the user's inconsistency). The reconciler pulls the
    // child back to not-started AND settles the reaction ✅→❌.
    revertIssueToNotStartedMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    mockOrchestration({
      subIssueId: 'A',
      children: [{ sub_issue_id: 'A', child_status: 'released' }],
    });
    await handler({
      Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', build_passed: false, orchestration_id: 'orch_1' })],
    } as never);
    expect(revertIssueToNotStartedMock).toHaveBeenCalledWith(expect.anything(), 'A');
    expect(swapIssueReactionMock).toHaveBeenCalledWith(expect.anything(), 'A', 'x');
  });

  test('a write made long after the task ended leaves the failed child\'s issue alone: a person may have taken it over (#1073)', async () => {
    // Every write on a finished task record arrives here with its terminal status.
    revertIssueToNotStartedMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    mockOrchestration({
      subIssueId: 'A',
      children: [{ sub_issue_id: 'A', child_status: 'released' }],
    });
    const ended = Date.parse('2026-11-24T10:00:00Z');
    const minutesAfterEnd = (minutes: number) => new Date(ended + minutes * 60_000).toISOString();
    /** The record of the task as a write made at that time delivers it, with these times of the task. */
    const write = (writtenAt: string, times: Record<string, unknown> = { completed_at: { S: minutesAfterEnd(0) } }) => {
      const record = taskRecord({
        task_id: 'TA',
        status: 'COMPLETED',
        build_passed: false,
        orchestration_id: 'orch_1',
        written_at: writtenAt,
      });
      Object.assign(record.dynamodb!.NewImage!, times);
      return { Records: [record] } as never;
    };
    /** How often A's issue was moved back, and how often its reaction was replaced. */
    const settled = () => [revertIssueToNotStartedMock, swapIssueReactionMock]
      .map((mock) => mock.mock.calls.filter((call) => call[1] === 'A').length);

    await handler(write(minutesAfterEnd(0)));
    expect(settled()).toEqual([1, 1]);

    // A write made soon after repeats the step on purpose: the orchestrator's
    // ttl stamp is its retry when the surface failed a call.
    await handler(write(minutesAfterEnd(4)));
    expect(settled()).toEqual([2, 2]);

    // A later one does not, for example the preview of a later push to the branch.
    // The end of the task decides, also when the write moves updated_at.
    await handler(write(minutesAfterEnd(6), {
      completed_at: { S: minutesAfterEnd(0) },
      updated_at: { S: minutesAfterEnd(6) },
      screenshot_url: { S: 'https://cdn.example/later-push.png' },
    }));
    expect(settled()).toEqual([2, 2]);

    // A record without completed_at has no time of its task's end. Once the row holds the
    // verdict it is a later write, also when it moved updated_at to its own time.
    await handler(write(minutesAfterEnd(6), { updated_at: { S: minutesAfterEnd(6) } }));
    expect(settled()).toEqual([2, 2]);

    // The panel is refreshed every time: a late write is how a preview reaches it.
    expect(upsertStatusCommentMock).toHaveBeenCalledTimes(4);
  });

  test('a genuinely FAILED child also reverts state + swaps reaction to ❌', async () => {
    revertIssueToNotStartedMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    mockOrchestration({
      subIssueId: 'A',
      children: [{ sub_issue_id: 'A', child_status: 'released' }],
    });
    await handler({
      Records: [taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1' })],
    } as never);
    expect(revertIssueToNotStartedMock).toHaveBeenCalledWith(expect.anything(), 'A');
    expect(swapIssueReactionMock).toHaveBeenCalledWith(expect.anything(), 'A', 'x');
  });

  test('a SUCCEEDING child is never reverted or ❌-reacted (leaves ✅ + In Review intact)', async () => {
    revertIssueToNotStartedMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    mockOrchestration({
      subIssueId: 'A',
      children: [{ sub_issue_id: 'A', child_status: 'released' }],
    });
    await handler({
      Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' })],
    } as never);
    expect(revertIssueToNotStartedMock).not.toHaveBeenCalledWith(expect.anything(), 'A');
    expect(swapIssueReactionMock).not.toHaveBeenCalledWith(expect.anything(), 'A', 'x');
  });

  test('non-orchestration / non-terminal records are skipped entirely', async () => {
    await handler({
      Records: [
        taskRecord({ task_id: 'T1', status: 'RUNNING', orchestration_id: 'orch_1' }),
        taskRecord({ task_id: 'T2', status: 'COMPLETED' }), // no orchestration_id
      ],
    } as never);
    expect(ddbSend).not.toHaveBeenCalled();
    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test('unresolvable sub_issue_id (GSI miss) → skip, no throw', async () => {
    ddbSend.mockResolvedValueOnce({ Items: [] }); // GSI miss
    await handler({ Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' })] } as never);
    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test.each(['linear', 'jira'])('an all-terminal %s epic embeds the integration preview on its parent', async (source) => {
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    const meta = {
      channel_source: source,
      parent_issue_ref: 'PARENT',
      credentials_ref: 'WS',
      sub_issue_id: '#meta',
      orchestration_id: 'orch_1',
      parent_linear_issue_id: 'PARENT',
      linear_workspace_id: 'WS',
      repo: 'o/r',
      child_count: 2,
      platform_user_id: 'u1',
      status_comment_id: 'panel-1',
    };
    // A (real leaf) + integration node, BOTH succeeded → all-terminal. The
    // integration node's task record carries a screenshot_url.
    const rows = [
      {
        orchestration_id: 'orch_1',
        sub_issue_id: 'A',
        depends_on: [],
        child_status: 'succeeded',
        child_task_id: 'task-A',
        repo: 'o/r',
        parent_linear_issue_id: 'PARENT',
        linear_workspace_id: 'WS',
        linear_identifier: 'ENG-1',
      },
      {
        orchestration_id: 'orch_1',
        sub_issue_id: 'orch_1__integration',
        depends_on: ['A'],
        child_status: 'succeeded',
        child_task_id: 'task-int',
        repo: 'o/r',
        parent_linear_issue_id: 'PARENT',
        linear_workspace_id: 'WS',
      },
    ];
    ddbSend.mockImplementation(async (cmd: { _type: string; input: Record<string, unknown> }) => {
      if (cmd._type === 'Query' && cmd.input.IndexName === 'ChildTaskIndex') {
        return { Items: [{ ...rows[1] }] }; // the integration node just completed
      }
      if (cmd._type === 'Query') return { Items: [meta, ...rows] };
      if (cmd._type === 'BatchGet') { // resolveChildPrUrls
        const keys = cmd.input.RequestItems as Record<string, { Keys: Array<{ task_id: string }> }>;
        const tbl = Object.keys(keys)[0];
        return { Responses: { [tbl]: keys[tbl].Keys.map((k) => ({ task_id: k.task_id, pr_url: `https://github.com/o/r/pull/${k.task_id.length}` })) } };
      }
      if (cmd._type === 'Get') { // resolveCombinedScreenshotUrl(task-int)
        const tid = (cmd.input.Key as { task_id: string }).task_id;
        return {
          Item: tid === 'task-int'
            ? { screenshot_url: 'https://cdn.example/combined.png', screenshot_preview_url: 'https://combined.vercel.app' }
            : {},
        };
      }
      return {};
    });

    await handler({
      Records: [taskRecord({
        task_id: 'task-int', status: 'COMPLETED', orchestration_id: 'orch_1',
      })],
    } as never);

    const calls = source === 'jira' ? jiraUpdateIssueCommentMock.mock.calls : upsertStatusCommentMock.mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe('PARENT');
    const body = calls[0][source === 'jira' ? 3 : 2] as string;
    if (source === 'jira') expect(jiraPostIssueCommentMock).not.toHaveBeenCalled();
    expect(body).toContain('✅'); // complete
    // The panel embeds the image AND deep-links to the live combined deploy.
    expect(body).toContain('[![combined preview](https://cdn.example/combined.png)](https://combined.vercel.app)');
    expect(body).toContain('[Open the combined preview](https://combined.vercel.app)');
  });

  test('a FAILED integration node surfaces its build-failure reason + CloudWatch pointer on the panel', async () => {
    // the synthetic integration node has no Linear sub-issue,
    // so a failed combined build previously surfaced as a bare "❌ … failed" with
    // NO reason and NO log pointer. The reconciler must now resolve the reason
    // from the failed task's record and render it as a panel sub-line.
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    const meta = {
      sub_issue_id: '#meta',
      orchestration_id: 'orch_1',
      parent_linear_issue_id: 'PARENT',
      linear_workspace_id: 'WS',
      repo: 'o/r',
      child_count: 2,
      platform_user_id: 'u1',
      status_comment_id: 'panel-1',
    };
    // A succeeded leaf + a FAILED integration node → all-terminal (with failures).
    const rows = [
      {
        orchestration_id: 'orch_1',
        sub_issue_id: 'A',
        depends_on: [],
        child_status: 'succeeded',
        child_task_id: 'task-A',
        repo: 'o/r',
        parent_linear_issue_id: 'PARENT',
        linear_workspace_id: 'WS',
        linear_identifier: 'ENG-1',
      },
      {
        orchestration_id: 'orch_1',
        sub_issue_id: 'orch_1__integration',
        depends_on: ['A'],
        child_status: 'failed',
        child_task_id: 'task-int',
        repo: 'o/r',
        parent_linear_issue_id: 'PARENT',
        linear_workspace_id: 'WS',
      },
    ];
    ddbSend.mockImplementation(async (cmd: { _type: string; input: Record<string, unknown> }) => {
      if (cmd._type === 'Query' && cmd.input.IndexName === 'ChildTaskIndex') {
        return { Items: [{ ...rows[1] }] }; // the integration node just went terminal (failed)
      }
      if (cmd._type === 'Query') return { Items: [meta, ...rows] };
      if (cmd._type === 'BatchGet') {
        const keys = cmd.input.RequestItems as Record<string, { Keys: Array<{ task_id: string }>; ProjectionExpression?: string }>;
        const tbl = Object.keys(keys)[0];
        const proj = keys[tbl].ProjectionExpression ?? '';
        // resolveChildFailureReasons projects error_message/build_passed; the
        // failed integration task carries the real build-gate error shape.
        if (proj.includes('error_message')) {
          return {
            Responses: {
              [tbl]: keys[tbl].Keys.map((k) => (
                k.task_id === 'task-int'
                  ? { task_id: k.task_id, error_message: "Task did not succeed (agent_status='success', build_ok=False)" }
                  : { task_id: k.task_id }
              )),
            },
          };
        }
        // resolveChildPrUrls projects task_id/pr_url.
        return { Responses: { [tbl]: keys[tbl].Keys.map((k) => ({ task_id: k.task_id, pr_url: `https://github.com/o/r/pull/${k.task_id.length}` })) } };
      }
      return {};
    });

    await handler({
      Records: [taskRecord({ task_id: 'task-int', status: 'FAILED', orchestration_id: 'orch_1' })],
    } as never);

    expect(upsertStatusCommentMock).toHaveBeenCalled();
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    expect(body).toContain('⚠️ **ABCA orchestration finished with failures**');
    // The diagnostic sub-line: names the combined merge build + points at CloudWatch by task id.
    expect(body).toMatch(/↳ Combined build failed after merging the sub-issue branches/);
    expect(body).toContain('CloudWatch for task `task-int`');
    // Never leaks raw build output (untrusted repo content).
    expect(body).not.toContain('build_ok');
  });

  // Partial-batch failure reporting. A record whose processing throws must be
  // reported by its sequence number (so only IT retries), not throw out of the
  // handler (which fails + re-drives the whole batch, re-reconciling healthy
  // siblings).
  test('a record that throws is reported in batchItemFailures, not rethrown; a healthy sibling still commits', async () => {
    // Make every DDB read throw so processing the FIRST record errors. The
    // second record (no sequence number) is processed after — with the throwing
    // mock it also errors, but has no seq, so it would rethrow; give BOTH a seq.
    ddbSend.mockRejectedValue(new Error('DDB throttled'));
    const rec1 = taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1', sequenceNumber: 'seq-1' });
    const rec2 = taskRecord({ task_id: 'TB', status: 'COMPLETED', orchestration_id: 'orch_2', sequenceNumber: 'seq-2' });

    const res = (await handler({ Records: [rec1, rec2] } as never)) as { batchItemFailures: { itemIdentifier: string }[] };
    // Both failed → both reported; the handler did NOT throw.
    expect(res.batchItemFailures.map((f) => f.itemIdentifier).sort()).toEqual(['seq-1', 'seq-2']);
  });

  test('a happy batch returns an empty batchItemFailures (nothing retried)', async () => {
    mockOrchestration({
      subIssueId: 'A',
      children: [
        { sub_issue_id: 'A', child_status: 'released' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
      ],
    });
    const res = (await handler({
      Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1', sequenceNumber: 'seq-1' })],
    } as never)) as { batchItemFailures: { itemIdentifier: string }[] };
    expect(res.batchItemFailures).toEqual([]);
  });

  test('a throwing record with NO sequence number rethrows (cannot isolate — fail the batch, never silently drop)', async () => {
    ddbSend.mockRejectedValue(new Error('DDB throttled'));
    const rec = taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' }); // no sequenceNumber
    await expect(handler({ Records: [rec] } as never)).rejects.toThrow('DDB throttled');
  });
});

/** Detect a cascade marker in parseTerminalTaskRecord. */
describe('parseTerminalTaskRecord — the cascade marker', () => {
  test('a restack task (carries restack_predecessor) → cascadeSubIssueId set', () => {
    const evt = parseTerminalTaskRecord(taskRecord({
      task_id: 'TR',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      orchestration_sub_issue_id: 'B',
      restack_predecessor_sub_issue_id: 'A',
    }));
    expect(evt?.cascadeSubIssueId).toBe('B');
  });

  test('an iteration task (orchestration_iteration=true) → cascadeSubIssueId set', () => {
    const evt = parseTerminalTaskRecord(taskRecord({
      task_id: 'TI',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      orchestration_sub_issue_id: 'A',
      orchestration_iteration: true,
    }));
    expect(evt?.cascadeSubIssueId).toBe('A');
  });

  test('a normal child task (no markers) → cascadeSubIssueId undefined', () => {
    const evt = parseTerminalTaskRecord(taskRecord({
      task_id: 'T1', status: 'COMPLETED', orchestration_id: 'orch_1',
    }));
    expect(evt?.cascadeSubIssueId).toBeUndefined();
  });
});

/** Mock for the cascade path: loadOrchestration + per-dependent GetCommand pr_url. */
function mockCascade(children: Array<{
  sub_issue_id: string;
  depends_on?: string[];
  child_status: string;
  child_task_id?: string;
  child_branch_name?: string;
  linear_identifier?: string;
  channel_metadata?: Record<string, string>;
}>, metaOverrides: Record<string, unknown> = {}): void {
  const meta = {
    sub_issue_id: '#meta',
    orchestration_id: 'orch_1',
    parent_linear_issue_id: 'PARENT',
    linear_workspace_id: 'WS',
    repo: 'o/r',
    child_count: children.length,
    platform_user_id: 'user-1',
    // A panel comment exists → the cascade EDITS it, rather than posting fresh.
    status_comment_id: 'panel-cmt-1',
    ...metaOverrides,
  };
  const rows = children.map((c) => ({
    orchestration_id: 'orch_1',
    sub_issue_id: c.sub_issue_id,
    depends_on: c.depends_on ?? [],
    child_status: c.child_status,
    repo: 'o/r',
    parent_linear_issue_id: 'PARENT',
    linear_workspace_id: 'WS',
    ...(c.child_task_id && { child_task_id: c.child_task_id }),
    ...(c.child_branch_name && { child_branch_name: c.child_branch_name }),
    ...(c.linear_identifier && { linear_identifier: c.linear_identifier }),
    ...(c.channel_metadata && { channel_metadata: c.channel_metadata }),
  }));
  ddbSend.mockImplementation(async (cmd: { _type: string; input: Record<string, unknown> }) => {
    if (cmd._type === 'Query') return { Items: [meta, ...rows] }; // loadOrchestration
    if (cmd._type === 'Get') { // resolvePrNumber for a dependent task
      const tid = (cmd.input.Key as { task_id: string }).task_id;
      return { Item: { task_id: tid, pr_url: `https://github.com/o/r/pull/${tid.length}` } };
    }
    if (cmd._type === 'BatchGet') { // resolveChildPrUrls for the panel
      const keys = (cmd.input.RequestItems as Record<string, { Keys: Array<{ task_id: string }> }>);
      const tbl = Object.keys(keys)[0];
      return { Responses: { [tbl]: keys[tbl].Keys.map((k) => ({ task_id: k.task_id, pr_url: `https://github.com/o/r/pull/${k.task_id.length}` })) } };
    }
    return {};
  });
}

describe('feedback surface is chosen from the orchestration row, not assumed', () => {
  // The reconciler is event-driven: it acts on an orchestration it LOADED, so the
  // surface is a property of that row. Picking the wrong one would address a
  // different tenant's API entirely.
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset().mockResolvedValue({ statusCode: 201, body: '{}' });
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
  });

  const completed = () => ({
    Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' })],
  }) as never;

  test('a row recording the Linear channel drives the Linear surface', async () => {
    mockOrchestration({
      subIssueId: 'A',
      children: [{ sub_issue_id: 'A', child_status: 'released' }],
      meta: { channel_source: 'linear' },
    });
    await handler(completed());
    expect(upsertStatusCommentMock).toHaveBeenCalled();
  });

  test('a row with NO recorded channel still drives Linear (rows seeded before the field existed)', async () => {
    mockOrchestration({
      subIssueId: 'A',
      children: [{ sub_issue_id: 'A', child_status: 'released' }],
    }); // no channel_source at all
    await handler(completed());
    expect(upsertStatusCommentMock).toHaveBeenCalled();
  });

  test('a Jira row drives the Jira adapter instead of posting to Linear', async () => {
    jiraPostIssueCommentMock.mockResolvedValue('jira-panel-1');
    mockOrchestration({
      subIssueId: 'A',
      children: [{ sub_issue_id: 'A', child_status: 'released' }],
      meta: {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    });
    await handler(completed());
    expect(upsertStatusCommentMock).not.toHaveBeenCalled();
    expect(swapIssueReactionMock).not.toHaveBeenCalled();
    expect(transitionIssueStateMock).not.toHaveBeenCalled();
    expect(jiraPostIssueCommentMock).toHaveBeenCalled();
  });
});

describe('orchestration-reconciler handler — cascading onto dependents', () => {
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset();
    createTaskCoreMock.mockResolvedValue({ statusCode: 201, body: '{}' });
    postIssueCommentMock.mockReset().mockResolvedValue(true);
  });

  test('restack on B completes → re-stacks B\'s direct dependent C (one hop)', async () => {
    // chain A→B→C, all started; the just-completed task re-stacked B.
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B' },
      { sub_issue_id: 'C', depends_on: ['B'], child_status: 'succeeded', child_task_id: 'task-C', child_branch_name: 'branch-C' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'restack-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'B',
        restack_predecessor_sub_issue_id: 'A',
      })],
    } as never);

    // Exactly one restack spawned — for C (B's direct dependent), NOT A.
    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    const [body, ctx] = createTaskCoreMock.mock.calls[0];
    expect(body.workflow_ref).toBe('coding/restack-v1');
    expect(ctx.channelMetadata.orchestration_sub_issue_id).toBe('C');
    expect(ctx.channelMetadata.restack_predecessor_sub_issue_id).toBe('B');
    expect(ctx.channelMetadata.orchestration_merge_branches).toBe(JSON.stringify(['branch-B']));
    // Idempotency keyed on the SOURCE task id (converges, no loop).
    expect(ctx.idempotencyKey).toContain('restack-task-1');
  });

  test('iteration on A completes → re-stacks A\'s direct dependent B', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
      })],
    } as never);
    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    expect(createTaskCoreMock.mock.calls[0][1].channelMetadata.orchestration_sub_issue_id).toBe('B');
  });

  test('a cascade that RE-OPENS the epic clears rollup_posted_at (so parent state can re-settle)', async () => {
    // A comment on an already-completed epic re-opens it. The first
    // completion's rollup_posted_at stamp must be cleared, or claimRollup stays
    // failed forever and the parent reaction/state never re-mirror (👀→✅).
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
      })],
    } as never);
    // An Update issued a `REMOVE rollup_posted_at` on the meta row.
    const clears = ddbSend.mock.calls
      .map((c) => c[0])
      .filter((cmd) => cmd?._type === 'Update'
        && typeof cmd.input?.UpdateExpression === 'string'
        && cmd.input.UpdateExpression.includes('REMOVE rollup_posted_at'));
    expect(clears.length).toBeGreaterThan(0);
  });

  test('FAILED iteration → no cascade', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-fail',
        status: 'FAILED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
      })],
    } as never);
    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test('an iteration that only answered a question re-stacks nothing and does not re-open the epic', async () => {
    // code_changed=false: the branch of A is where it was, so B has nothing new
    // to merge. A re-stack would be a whole agent session on B for no change.
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-question',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
        code_changed: false,
      })],
    } as never);

    expect(createTaskCoreMock).not.toHaveBeenCalled();
    const reopened = ddbSend.mock.calls
      .map((c) => c[0] as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd._type === 'Update' && /REMOVE rollup_posted_at/.test(cmd.input?.UpdateExpression ?? ''));
    expect(reopened).toHaveLength(0);
    // The panel is still refreshed, and reads as the finished epic it is.
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    expect(body).toMatch(/complete/i);
    expect(body).not.toMatch(/updating/i);
  });

  test('a re-stack that had nothing to merge does not re-stack the next dependent', async () => {
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B' },
      { sub_issue_id: 'C', depends_on: ['B'], child_status: 'succeeded', child_task_id: 'task-C', child_branch_name: 'branch-C' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'restack-B',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'B',
        restack_predecessor_sub_issue_id: 'A',
        code_changed: false,
      })],
    } as never);

    expect(createTaskCoreMock).not.toHaveBeenCalled();
    // B's own "updating" row still has to go: the panel is refreshed.
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    expect(body).not.toMatch(/updating/i);
  });

  test('cascade source with no started dependents → no restack', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' }, // not started
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
      })],
    } as never);
    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test('a re-stack of a NO-DEPENDENTS node still refreshes the panel + settles (not stuck)', async () => {
    // The hang this closes: a cascade source with no dependents returned
    // early without refreshing → the node's '🔄 updating' row never cleared and
    // the epic never re-settled to ✅. Here every child is already terminal, so
    // the completion settle must fire: panel edited + parent state mirrored.
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      // B is a leaf (nothing depends on it) AND has no dependents → planDirectRestack=0.
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ]);
    // A re-stack of B (the no-dependents leaf) completes.
    await handler({
      Records: [taskRecord({
        task_id: 'restack-B',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'B',
        restack_predecessor_sub_issue_id: 'A',
      })],
    } as never);

    // No further restack (B has no dependents).
    expect(createTaskCoreMock).not.toHaveBeenCalled();
    // But the panel WAS refreshed (settle) — and since all children are
    // terminal, it shows complete + mirrors parent state.
    expect(upsertStatusCommentMock).toHaveBeenCalled();
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    expect(body).toMatch(/complete/i);
    expect(body).not.toMatch(/updating/i); // the stale updating row is gone
    expect(transitionIssueStateMock).toHaveBeenCalled(); // parent settled
  });

  test('a recorded retry comment is settled to ✅ when the re-run epic ends clean', async () => {
    // The gap this closes: the retry path can only ack the comment (👀) — it
    // returns the moment the work is dispatched — so nothing ever told the user
    // whether their retry worked. Observed in practice: the comment sat on 👀
    // with no reply while the panel showed the finished epic right above it.
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ], { retry_comment_id: 'retry-cmt-1' });

    await handler({
      Records: [taskRecord({
        task_id: 'restack-B',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'B',
        restack_predecessor_sub_issue_id: 'A',
      })],
    } as never);

    // The marker moves off 👀 — it is the whole answer, since the retry path posts
    // no maturing reply.
    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'retry-cmt-1', 'white_check_mark');
    // And the record is cleared, so a later settle can't re-swap an answered comment.
    const cleared = ddbSend.mock.calls
      .map((c) => c[0] as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update' && /REMOVE retry_comment_id/.test(cmd.input?.UpdateExpression ?? ''));
    expect(cleared).toHaveLength(1);
  });

  test('a retry that ends with failures settles the comment to ❌, matching the panel header', async () => {
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'failed', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ], { retry_comment_id: 'retry-cmt-1' });

    await handler({
      Records: [taskRecord({
        task_id: 'restack-B',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'B',
        restack_predecessor_sub_issue_id: 'A',
      })],
    } as never);

    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'retry-cmt-1', 'x');
  });

  test('an epic still in flight does NOT settle the retry comment yet', async () => {
    // Premature settling would tell the user "done" while children are still
    // running. The cascade source here is a LEAF (nothing depends on it), which is
    // the shape that routes through the settle path — a source WITH dependents
    // refreshes the panel from the cascade branch instead and never reaches it, so
    // that fixture would pass this assertion without exercising anything.
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      // B: the leaf whose restack just completed. C is still running, so the epic
      // as a whole is NOT terminal.
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
      { sub_issue_id: 'C', child_status: 'released', child_task_id: 'task-C', child_branch_name: 'branch-C', linear_identifier: 'ENG-3' },
    ], { retry_comment_id: 'retry-cmt-1' });

    await handler({
      Records: [taskRecord({
        task_id: 'restack-B',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'B',
        restack_predecessor_sub_issue_id: 'A',
      })],
    } as never);

    // The settle path DID run — the panel shows the in-flight header (🔄 · n/m),
    // not a settled one — so it reached the gate and declined, rather than this
    // test never reaching the code.
    expect(upsertStatusCommentMock).toHaveBeenCalled();
    expect(upsertStatusCommentMock.mock.calls.at(-1)![2] as string).toMatch(/^🔄/);
    expect(swapCommentReactionMock).not.toHaveBeenCalledWith(expect.anything(), 'retry-cmt-1', expect.anything());
  });

  test('an epic with NO recorded retry comment settles nothing extra', async () => {
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ]);

    await handler({
      Records: [taskRecord({
        task_id: 'restack-B',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'B',
        restack_predecessor_sub_issue_id: 'A',
      })],
    } as never);

    const cleared = ddbSend.mock.calls
      .map((c) => c[0] as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update' && /retry_comment_id/.test(cmd.input?.UpdateExpression ?? ''));
    expect(cleared).toHaveLength(0);
  });

  test('a cascade source does NOT run normal child gating (no GSI sub-issue lookup)', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
      })],
    } as never);
    // Never queried ChildTaskIndex (that's the normal-gating path).
    const gsiCalls = ddbSend.mock.calls.filter(
      (c) => c[0]?._type === 'Query' && c[0]?.input?.IndexName === 'ChildTaskIndex');
    expect(gsiCalls).toHaveLength(0);
  });
});

describe('orchestration-reconciler handler — cascade surfacing via the panel', () => {
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset().mockResolvedValue({ statusCode: 201, body: '{}' });
    postIssueCommentMock.mockReset().mockResolvedValue(true);
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
  });

  const iterEvent = (sub: string) => ({
    Records: [taskRecord({
      task_id: 'iter-task-1',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      orchestration_sub_issue_id: sub,
      orchestration_iteration: true,
    })],
  }) as never;

  test('refreshes the panel with the impacted row as "updating per comment" — NO standalone parent/sub-issue comments', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ]);
    await handler(iterEvent('A'));
    // The panel is edited (upsertStatusComment), NOT a stream of new comments.
    expect(upsertStatusCommentMock).toHaveBeenCalled();
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    // Impacted dependent B shows '🔄 … updating per ENG-1's comment'.
    expect(body).toMatch(/ENG-2.*updating per ENG-1's comment/);
    // The retired standalone '🔄 Re-stacked' / 'revised' parent comments are GONE.
    expect(postIssueCommentMock).not.toHaveBeenCalled();
  });

  test('idempotent replay (200, NOT 201) does NOT re-mark the panel as updating', async () => {
    createTaskCoreMock.mockResolvedValue({ statusCode: 200, body: '{}' });
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ]);
    await handler(iterEvent('A'));
    // No NEW restack task created → no panel "updating" refresh from the cascade.
    expect(upsertStatusCommentMock).not.toHaveBeenCalled();
  });

  test('integration-node dependent renders friendly in the panel (never raw id)', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'orch_1__integration', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-int', child_branch_name: 'branch-int' },
    ]);
    await handler(iterEvent('A'));
    expect(upsertStatusCommentMock).toHaveBeenCalled();
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    expect(body).toContain('Integration — combined result');
    expect(body).not.toContain('orch_1__integration');
  });

  test('a restack from a PREDECESSOR change (not a comment) says "updating to include … change"', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ]);
    // restack source (carries restack_predecessor, NOT orchestration_iteration).
    await handler({
      Records: [taskRecord({
        task_id: 'restack-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        restack_predecessor_sub_issue_id: 'Z',
      })],
    } as never);
    const body = upsertStatusCommentMock.mock.calls.at(-1)![2] as string;
    expect(body).toMatch(/ENG-2.*updating to include ENG-1's change/);
  });
});

describe('orchestration-reconciler handler — the iteration ack reply', () => {
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset().mockResolvedValue({ statusCode: 201, body: '{}' });
    postIssueCommentMock.mockReset().mockResolvedValue(true);
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-cmt-1');
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    swapCommentReactionMock.mockReset().mockResolvedValue(true);
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    replyToCommentMock.mockReset().mockResolvedValue('reply-1');
    upsertThreadedReplyMock.mockReset().mockResolvedValue('reply-1');
    jiraPostIssueCommentMock.mockReset().mockResolvedValue('jira-reply-1');
    jiraUpdateIssueCommentMock.mockReset().mockResolvedValue(true);
    jiraPostIssueCommentAdfMock.mockReset().mockResolvedValue({
      ok: true,
      commentId: 'jira-result-1',
    });
    jiraUpdateIssueCommentAdfMock.mockReset().mockResolvedValue({ ok: true });
    jiraBuildAdfDocumentMock.mockClear();
    jiraTransitionIssueStateMock.mockReset().mockResolvedValue(true);
  });

  /** An iteration event carrying the human comment id that triggered it. */
  const iterEventWithComment = (status: string, commentId = 'human-cmt-1', buildPassed?: boolean, errorMessage?: string) => ({
    Records: [taskRecord({
      task_id: 'iter-task-1',
      status,
      orchestration_id: 'orch_1',
      orchestration_sub_issue_id: 'A',
      orchestration_iteration: true,
      trigger_comment_id: commentId,
      ...(buildPassed !== undefined && { build_passed: buildPassed }),
      ...(errorMessage !== undefined && { error_message: errorMessage }),
    })],
  }) as never;

  test('successful iteration → ✅ threaded reply to the triggering comment, linking the PR', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    await handler(iterEventWithComment('COMPLETED'));

    expect(upsertThreadedReplyMock).toHaveBeenCalledTimes(1);
    // Signature: replyToComment(ctx, issueId, parentCommentId, body).
    const [, issueId, parentCommentId, body] = upsertThreadedReplyMock.mock.calls[0];
    expect(issueId).toBe('A'); // the sub-issue the comment lives on
    expect(parentCommentId).toBe('human-cmt-1');
    // The PR ref is a clickable markdown link when the URL resolves.
    expect(body).toMatch(/^✅ Updated — \[PR #\d+\]\(https:\/\/.*\)\./);
    // The trigger comment's 👀 swaps to ✅, and the sub-issue
    // advances to In Review (platform-owned settle, not agent-flapped).
    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'human-cmt-1', 'white_check_mark');
    // The channel passes the same-category-regression flag explicitly; a plain
    // advance never allows one.
    expect(transitionIssueStateMock).toHaveBeenCalledWith(expect.anything(), 'A', 'started', ['In Review'], false);
  });

  test('a Jira orchestration iteration finishes its progress comment and posts metrics separately', async () => {
    mockCascade(
      [{
        sub_issue_id: 'KAN-2',
        child_status: 'succeeded',
        child_task_id: 'task-A',
        child_branch_name: 'branch-A',
      }],
      {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    );

    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'KAN-2',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        trigger_comment_issue_id: 'KAN-2',
        iteration_reply_comment_id: 'jira-status-1',
        cost_usd: 1.25,
        duration_s: 125,
        turns_attempted: 19,
        turns_completed: '12',
        max_turns: 100,
      })],
    } as never);

    const statusUpdate = jiraUpdateIssueCommentAdfMock.mock.calls.find(
      (([, , commentId]) => commentId === 'jira-status-1'),
    );
    expect(statusUpdate).toBeDefined();
    const [ctx, issueKey, commentId, body] = statusUpdate!;
    expect(ctx).toEqual({
      cloudId: 'cloud-1',
      registryTableName: 'JiraWorkspaceRegistry',
    });
    expect(issueKey).toBe('KAN-2');
    expect(commentId).toBe('jira-status-1');
    expect(body).toEqual({
      _adf: [[{ text: '✅ Finished — result posted below.', strong: true }]],
    });
    const finalPost = jiraPostIssueCommentAdfMock.mock.calls.find(
      (([, postedIssueKey, postedBody]) => {
        const text = (postedBody._adf as Array<Array<{ text: string }>>)
          .flat()
          .map((run) => run.text)
          .join('');
        return postedIssueKey === 'KAN-2'
          && text.includes('cost: $1.25 • turns: 12 / 100 • duration: 2m 5s');
      }),
    );
    expect(finalPost).toBeDefined();
    const finalRuns = (finalPost![2]._adf as Array<Array<{ text: string; href?: string }>>).flat();
    expect(finalRuns.map((run) => run.text).join('')).toContain('task iter-task-1');
    expect(finalRuns).toContainEqual(expect.objectContaining({
      text: expect.stringContaining('/pull/'),
      href: expect.stringContaining('/pull/'),
    }));
    expect(upsertThreadedReplyMock).not.toHaveBeenCalled();
  });

  test('a Jira orchestration iteration that answered a question posts the answer in its result', async () => {
    mockCascade(
      [{
        sub_issue_id: 'KAN-2',
        child_status: 'succeeded',
        child_task_id: 'task-A',
        child_branch_name: 'branch-A',
      }],
      {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    );

    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'KAN-2',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        trigger_comment_issue_id: 'KAN-2',
        iteration_reply_comment_id: 'jira-status-1',
        code_changed: false,
        answer_text: 'Because the queue already retries.',
      })],
    } as never);

    // The status comment points at the answer ...
    const pointer = jiraUpdateIssueCommentAdfMock.mock.calls.find(
      (([, , commentId]) => commentId === 'jira-status-1'),
    );
    expect(pointer![3]).toEqual({
      _adf: [[{ text: '💬 Finished — answer posted below.', strong: true }]],
    });
    // ... so the result posted below it has to carry it, right after the header.
    expect(jiraPostIssueCommentAdfMock).toHaveBeenCalledTimes(1);
    const [, issueKey, result] = jiraPostIssueCommentAdfMock.mock.calls[0];
    expect(issueKey).toBe('KAN-2');
    const lines = (result._adf as Array<Array<{ text: string }>>)
      .map((runs) => runs.map((run) => run.text).join(''));
    expect(lines.slice(0, 2)).toEqual(['✅ Task completed', 'Because the queue already retries.']);
  });

  test('a Jira orchestration iteration that completes with a red build names the reason in its result', async () => {
    // The gate counts regressions only: a build that was red before the
    // iteration leaves the task COMPLETED with build_passed=false, and no
    // error message that a reason could be read from.
    mockCascade(
      [{
        sub_issue_id: 'KAN-2',
        child_status: 'succeeded',
        child_task_id: 'task-A',
        child_branch_name: 'branch-A',
      }],
      {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    );

    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        build_passed: false,
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'KAN-2',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        trigger_comment_issue_id: 'KAN-2',
        iteration_reply_comment_id: 'jira-status-1',
      })],
    } as never);

    const pointer = jiraUpdateIssueCommentAdfMock.mock.calls.find(
      (([, , commentId]) => commentId === 'jira-status-1'),
    );
    expect(pointer![3]).toEqual({
      _adf: [[{ text: '❌ Finished — details posted below.', strong: true }]],
    });
    expect(jiraPostIssueCommentAdfMock).toHaveBeenCalledTimes(1);
    const [, , result] = jiraPostIssueCommentAdfMock.mock.calls[0];
    const header = (result._adf as Array<Array<{ text: string }>>)[0].map((run) => run.text).join('');
    expect(header).toBe(
      '⚠️ Shipped a PR but stopped early — Build or tests did not pass — review and decide if more work is needed',
    );
  });

  test('a Jira iteration advances the sub-issue with the review status of its own project mapping', async () => {
    // The agent moved KAN-2 to the mapped status when it pushed. Without that
    // name the adapter falls back to its name heuristic, which can take the
    // rework transition from the mapped status back to In Progress.
    mockCascade(
      [{
        sub_issue_id: 'KAN-2',
        child_status: 'succeeded',
        child_task_id: 'task-A',
        child_branch_name: 'branch-A',
        channel_metadata: { jira_issue_key: 'KAN-2', jira_status_on_pr: 'QA Review' },
      }],
      {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    );

    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'KAN-2',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        trigger_comment_issue_id: 'KAN-2',
        iteration_reply_comment_id: 'jira-status-1',
      })],
    } as never);

    expect(jiraTransitionIssueStateMock).toHaveBeenCalledWith(
      { cloudId: 'cloud-1', registryTableName: 'JiraWorkspaceRegistry' },
      'KAN-2',
      'in_review',
      { inReview: 'QA Review' },
      undefined,
    );
  });

  test('a failed Jira terminal update releases the claim for redelivery', async () => {
    mockCascade(
      [{
        sub_issue_id: 'KAN-2',
        child_status: 'succeeded',
        child_task_id: 'task-A',
        child_branch_name: 'branch-A',
      }],
      {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    );
    jiraUpdateIssueCommentAdfMock.mockImplementation(
      (_ctx, _issueKey, commentId) => Promise.resolve(
        commentId === 'jira-status-1'
          ? { ok: false, retryable: false }
          : { ok: true },
      ),
    );

    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'KAN-2',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        trigger_comment_issue_id: 'KAN-2',
        iteration_reply_comment_id: 'jira-status-1',
      })],
    } as never);

    const claims = ddbSend.mock.calls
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
    expect(claims[0].input?.UpdateExpression).toBe('SET ack_replied_at = :now');
    expect(claims[1].input?.UpdateExpression).toContain('REMOVE ack_replied_at');
    expect(claims[1].input?.ExpressionAttributeValues?.[':ours'])
      .toBe(claims[0].input?.ExpressionAttributeValues?.[':now']);
    expect(jiraPostIssueCommentAdfMock).not.toHaveBeenCalled();
  });

  test.each([false, true])('Jira result-post failure folds the outcome into the status comment (retry budget exhausted: %s)', async (exhausted) => {
    mockCascade(
      [{
        sub_issue_id: 'KAN-2',
        child_status: 'succeeded',
        child_task_id: 'task-A',
        child_branch_name: 'branch-A',
      }],
      {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    );
    jiraPostIssueCommentAdfMock.mockResolvedValue({
      ok: false,
      retryable: exhausted,
    });

    if (exhausted) {
      const base = ddbSend.getMockImplementation()!;
      ddbSend.mockImplementation(async (command: { _type: string; input: Record<string, unknown> }) => {
        if (String(command.input.UpdateExpression).includes('REMOVE ack_replied_at')) {
          throw Object.assign(new Error('attempts exhausted'), { name: 'ConditionalCheckFailedException' });
        }
        if (command.input.ProjectionExpression === 'ack_reply_attempts') return { Item: { ack_reply_attempts: 3 } };
        return base(command);
      });
    }

    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'KAN-2',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        trigger_comment_issue_id: 'KAN-2',
        iteration_reply_comment_id: 'jira-status-1',
        cost_usd: 1.25,
      })],
    } as never);

    expect(jiraUpdateIssueCommentAdfMock).toHaveBeenCalledTimes(2);
    const [, , commentId, fallbackBody] = jiraUpdateIssueCommentAdfMock.mock.calls[1];
    expect(commentId).toBe('jira-status-1');
    const runs = (fallbackBody._adf as Array<Array<{ text: string; href?: string }>>).flat();
    expect(runs.map((run) => run.text).join('')).toContain('cost: $1.25');
    expect(runs).toContainEqual(expect.objectContaining({
      href: expect.stringContaining('/pull/'),
    }));
    const releases = ddbSend.mock.calls
      .map(([command]) => command as {
        _type?: string;
        input?: { UpdateExpression?: string };
      })
      .filter(command =>
        command._type === 'Update'
        && /REMOVE ack_replied_at/.test(command.input?.UpdateExpression ?? ''),
      );
    expect(releases).toHaveLength(exhausted ? 1 : 0);
  });

  test('redelivered Jira iteration matures its status comment once', async () => {
    mockCascade(
      [{
        sub_issue_id: 'KAN-2',
        child_status: 'succeeded',
        child_task_id: 'task-A',
        child_branch_name: 'branch-A',
      }],
      {
        channel_source: 'jira',
        parent_issue_ref: 'KAN-1',
        credentials_ref: 'cloud-1',
      },
    );
    let ackClaims = 0;
    const base = ddbSend.getMockImplementation()!;
    ddbSend.mockImplementation(async (command: {
      _type: string;
      input: Record<string, unknown>;
    }) => {
      if (
        command._type === 'Update'
        && String(command.input.UpdateExpression).includes('ack_replied_at')
      ) {
        ackClaims += 1;
        if (ackClaims > 1) {
          throw Object.assign(new Error('claimed'), {
            name: 'ConditionalCheckFailedException',
          });
        }
        return {};
      }
      return base(command);
    });
    const event = {
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'KAN-2',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        trigger_comment_issue_id: 'KAN-2',
        iteration_reply_comment_id: 'jira-status-1',
      })],
    } as never;

    await handler(event);
    await handler(event);

    const statusUpdates = jiraUpdateIssueCommentAdfMock.mock.calls.filter(
      (([, , commentId]) => commentId === 'jira-status-1'),
    );
    expect(statusUpdates).toHaveLength(1);
    const resultPosts = jiraPostIssueCommentAdfMock.mock.calls.filter(
      (([, issueKey, body]) => {
        const text = (body._adf as Array<Array<{ text: string }>>)
          .flat()
          .map((run) => run.text)
          .join('');
        return issueKey === 'KAN-2' && text.includes('task iter-task-1');
      }),
    );
    expect(resultPosts).toHaveLength(1);
  });

  test('a no-change iteration (a question) settles 💬 and leaves the sub-issue state alone', async () => {
    // An answer is neither a success-edit nor a failure. ✅ would imply "PR
    // updated, merge-worthy" and advancing the sub-issue would claim work landed
    // — nothing changed, so the comment gets ❓ and the state is untouched.
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
        trigger_comment_id: 'human-cmt-1',
        code_changed: false, // the agent answered without editing anything
      })],
    } as never);

    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'human-cmt-1', 'question');
    // The SUB-ISSUE is not advanced. (The parent epic still settles on its own,
    // since every child is terminal — that's the panel mirror, not this answer.)
    expect(transitionIssueStateMock).not.toHaveBeenCalledWith(
      expect.anything(), 'A', expect.anything(), expect.anything(), expect.anything(),
    );
  });

  test('a PARENT-routed iteration replies on the PARENT issue, not the sub-issue', async () => {
    // The human commented on the parent epic and the router resolved it to
    // sub-issue A. The ✅/❌ reply must use the PARENT issue id as
    // commentCreate's issueId — else Linear rejects the reply (parentId belongs
    // to a different issue) and the human sees 👀 then silence.
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'iter-task-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        orchestration_iteration: true,
        trigger_comment_id: 'parent-cmt-1',
        trigger_comment_issue_id: 'PARENT', // comment lives on the parent epic
      })],
    } as never);

    expect(upsertThreadedReplyMock).toHaveBeenCalledTimes(1);
    const [, issueId, parentCommentId] = upsertThreadedReplyMock.mock.calls[0];
    expect(issueId).toBe('PARENT'); // NOT 'A' — the reply targets the parent comment's issue
    expect(parentCommentId).toBe('parent-cmt-1');
  });

  test('a FAILED iteration (agent crash) → ❌ reply with a classified reason + the CloudWatch task id', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    await handler(iterEventWithComment('FAILED', 'human-cmt-1', undefined, 'agent_status="error_max_turns"'));

    expect(upsertThreadedReplyMock).toHaveBeenCalledTimes(1);
    const [, , , body] = upsertThreadedReplyMock.mock.calls[0];
    expect(body).toMatch(/^❌/);
    expect(body).toMatch(/Exceeded max turns/i); // classified
    expect(body).toMatch(/CloudWatch for task `iter-task-1`/);
    // retryable agent/timeout → plain reply-to-retry next step (retryGuidance).
    expect(body).toMatch(/reply here with any extra guidance/i);
    // A failed iteration still does not cascade onto dependents.
    expect(createTaskCoreMock).not.toHaveBeenCalled();
    // The trigger comment's 👀 swaps to ❌, but the sub-issue state
    // is LEFT in place on failure (the ❌ + reply convey it; never demote).
    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'human-cmt-1', 'x');
    expect(transitionIssueStateMock).not.toHaveBeenCalled();
  });

  test('a COMPLETED-but-build-failed iteration → ❌ build/test reply pointing at the build log in CloudWatch', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    // COMPLETED, build_passed=false, NO error_message → build/test failure shape.
    await handler(iterEventWithComment('COMPLETED', 'human-cmt-1', false));

    expect(upsertThreadedReplyMock).toHaveBeenCalledTimes(1);
    const [, , , body] = upsertThreadedReplyMock.mock.calls[0];
    expect(body).toMatch(/build\/tests didn't pass/i);
    // Build-gate failures point at the agent's CloudWatch build log
    // (the build ran in the microVM), not the PR's GitHub checks.
    expect(body).toMatch(/build log in CloudWatch/i);
    expect(body).not.toMatch(/PR's checks/i);
    // build_passed=false ⇒ not a success ⇒ no cascade onto dependents.
    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test('build_passed=false → ❌ reply (treated as not-successful)', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    await handler(iterEventWithComment('COMPLETED', 'human-cmt-1', false));
    const [, , , body] = upsertThreadedReplyMock.mock.calls[0];
    expect(body).toMatch(/^❌/);
  });

  test('idempotent: redelivery loses the claim → no duplicate reply', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    // First Update (the ack claim) wins; a second Update with the same key is
    // rejected by the conditional → simulate the redelivery losing the claim.
    let ackClaims = 0;
    const base = ddbSend.getMockImplementation()!;
    ddbSend.mockImplementation(async (cmd: { _type: string; input: Record<string, unknown> }) => {
      if (cmd._type === 'Update' && (cmd.input.UpdateExpression as string)?.includes('ack_replied_at')) {
        ackClaims += 1;
        if (ackClaims > 1) {
          const err = new Error('conditional');
          (err as { name?: string }).name = 'ConditionalCheckFailedException';
          throw err;
        }
        return {};
      }
      return base(cmd);
    });

    await handler(iterEventWithComment('COMPLETED'));
    await handler(iterEventWithComment('COMPLETED')); // redelivery

    // Replied exactly once across both deliveries.
    expect(upsertThreadedReplyMock).toHaveBeenCalledTimes(1);
  });

  test('the terminal settle asks the surface to restore the outcome if it gets overwritten', async () => {
    // The progress writers avoid clobbering by reading the body first, but that is
    // a read then a separate write, and the surface offers no conditional update
    // to close the gap — so the writer holding the outcome verifies afterwards.
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    await handler(iterEventWithComment('COMPLETED'));

    const options = upsertThreadedReplyMock.mock.calls[0][5] as Record<string, unknown>;
    expect(options).toMatchObject({ preservePreview: true, repairIfOverwritten: true });
    // A terminal render must never yield to progress; only the reverse.
    expect(options.skipIfSettled).toBeFalsy();
  });

  test('a FAILED reply hands the claim back and defers the settle while attempts remain', async () => {
    // Two hazards if the claim is kept: no redelivery can retry the reply, and the
    // progress + heartbeat writers treat the claim as "an outcome landed" and stand
    // down — so the reply stalls on its last progress text. Settling the comment to
    // ✅ on top of that would be worse still: the reaction would say done while the
    // reply says working.
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    upsertThreadedReplyMock.mockReset().mockResolvedValue(null);

    await handler(iterEventWithComment('COMPLETED'));

    const acks = ddbSend.mock.calls
      .map((c) => c[0] as { _type?: string; input?: { UpdateExpression?: string; ExpressionAttributeValues?: Record<string, unknown> } })
      .filter((cmd) => cmd?._type === 'Update' && /ack_replied_at/.test(cmd.input?.UpdateExpression ?? ''));
    expect(acks[0].input?.UpdateExpression).toBe('SET ack_replied_at = :now');
    expect(acks[1].input?.UpdateExpression).toContain('REMOVE ack_replied_at');
    // Released conditionally on this run's own stamp, so a concurrent delivery that
    // has already claimed and replied keeps its claim.
    expect(acks[1].input?.ExpressionAttributeValues?.[':ours'])
      .toBe(acks[0].input?.ExpressionAttributeValues?.[':now']);
    expect(swapCommentReactionMock).not.toHaveBeenCalled();
    expect(transitionIssueStateMock).not.toHaveBeenCalledWith(
      expect.anything(), 'A', 'started', ['In Review'], false,
    );
  });

  test('once the retry budget is spent it settles the REACTION anyway, rather than leaving 👀', async () => {
    // Observed in practice: with a reply that could never succeed, the release
    // re-woke this handler (it writes to the task record, whose stream feeds it)
    // ~900 times, and the trigger comment sat on 👀 with no reply at all. A
    // permanent "still working" is worse than an outcome carried by the marker
    // alone.
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    upsertThreadedReplyMock.mockReset().mockResolvedValue(null);
    const base = ddbSend.getMockImplementation()!;
    ddbSend.mockImplementation(async (cmd: { _type: string; input: Record<string, unknown> }) => {
      const expr = String(cmd.input?.UpdateExpression ?? '');
      if (cmd._type === 'Update' && expr.includes('REMOVE ack_replied_at')) {
        const err = new Error('conditional');
        (err as { name?: string }).name = 'ConditionalCheckFailedException';
        throw err;
      }
      // The budget re-read that distinguishes "spent" from "not ours".
      if (cmd._type === 'Get' && cmd.input?.ProjectionExpression === 'ack_reply_attempts') {
        return { Item: { ack_reply_attempts: 3 } };
      }
      return base(cmd);
    });

    await handler(iterEventWithComment('COMPLETED'));

    // The outcome still reaches the human, as a reaction.
    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'human-cmt-1', 'white_check_mark');
  });

  test('a SUCCESSFUL reply keeps the claim, so the once-only guarantee survives the fix', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
    ]);
    await handler(iterEventWithComment('COMPLETED'));

    const released = ddbSend.mock.calls
      .map((c) => c[0] as { _type?: string; input?: { UpdateExpression?: string } })
      .filter((cmd) => cmd?._type === 'Update' && /REMOVE ack_replied_at/.test(cmd.input?.UpdateExpression ?? ''));
    expect(released).toHaveLength(0);
    expect(swapCommentReactionMock).toHaveBeenCalled();
  });

  test('a restack (no trigger_comment_id) → no ack reply', async () => {
    mockCascade([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'task-A', child_branch_name: 'branch-A', linear_identifier: 'ENG-1' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', child_branch_name: 'branch-B', linear_identifier: 'ENG-2' },
    ]);
    await handler({
      Records: [taskRecord({
        task_id: 'restack-1',
        status: 'COMPLETED',
        orchestration_id: 'orch_1',
        orchestration_sub_issue_id: 'A',
        restack_predecessor_sub_issue_id: 'Z',
      })],
    } as never);
    expect(upsertThreadedReplyMock).not.toHaveBeenCalled();
  });
});

describe('the panel preview on a CHAIN (no integration node)', () => {
  test('reads the preview off the final node instead of showing none', async () => {
    // A chain has ONE leaf, so no integration node is seeded — by then everything
    // has converged on the last child, and a synthetic node would re-run what that
    // child just did. But the reviewer reads the PARENT panel, so "no integration
    // node" must not mean "no preview": the final node holds exactly the artifact
    // they want. Previously the panel showed nothing at all on a chain.
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    const meta = {
      sub_issue_id: '#meta',
      orchestration_id: 'orch_1',
      parent_linear_issue_id: 'PARENT',
      linear_workspace_id: 'WS',
      repo: 'o/r',
      child_count: 2,
      platform_user_id: 'u1',
      status_comment_id: 'panel-1',
    };
    const base = { orchestration_id: 'orch_1', repo: 'o/r', parent_linear_issue_id: 'PARENT', linear_workspace_id: 'WS' };
    // A → B: B is the sole leaf and the one that just completed.
    const rows = [
      { ...base, sub_issue_id: 'A', depends_on: [], child_status: 'succeeded', child_task_id: 'task-A', linear_identifier: 'ENG-1' },
      { ...base, sub_issue_id: 'B', depends_on: ['A'], child_status: 'succeeded', child_task_id: 'task-B', linear_identifier: 'ENG-2' },
    ];
    ddbSend.mockImplementation(async (cmd: { _type: string; input: Record<string, unknown> }) => {
      if (cmd._type === 'Query' && cmd.input.IndexName === 'ChildTaskIndex') return { Items: [{ ...rows[1] }] };
      if (cmd._type === 'Query') return { Items: [meta, ...rows] };
      if (cmd._type === 'BatchGet') {
        const keys = cmd.input.RequestItems as Record<string, { Keys: Array<{ task_id: string }> }>;
        const tbl = Object.keys(keys)[0];
        return { Responses: { [tbl]: keys[tbl].Keys.map((k) => ({ task_id: k.task_id, pr_url: `https://github.com/o/r/pull/${k.task_id.length}` })) } };
      }
      if (cmd._type === 'Get') {
        const tid = (cmd.input.Key as { task_id: string }).task_id;
        // Only the FINAL node carries a screenshot; the first child's is stale.
        return {
          Item: tid === 'task-B'
            ? { screenshot_url: 'https://cdn.example/final.png', screenshot_preview_url: 'https://final.vercel.app' }
            : { screenshot_url: 'https://cdn.example/WRONG-first-child.png' },
        };
      }
      return {};
    });

    await handler({
      Records: [{
        eventName: 'MODIFY',
        dynamodb: {
          NewImage: {
            task_id: { S: 'task-B' },
            status: { S: 'COMPLETED' },
            orchestration_id: { S: 'orch_1' },
            build_passed: { BOOL: true },
          } as never,
        },
      }],
    } as never);

    const panel = upsertStatusCommentMock.mock.calls.map((c) => String(c[2])).join('\n');
    expect(panel).toContain('https://cdn.example/final.png');
    expect(panel).not.toContain('WRONG-first-child');
    // Clickable deep-link to the running site, not just a static PNG.
    expect(panel).toContain('https://final.vercel.app');
    // NOT presented as a combined result — nothing was merged on a chain.
    expect(panel).toContain('🖼️ **Preview**');
    expect(panel).not.toContain('Combined preview');
  });
});

type StoreRow = Record<string, unknown>;
type StoreCommand = { _type: string; input: Record<string, unknown> };

/** Whether a row satisfies a ConditionExpression of the kind the orchestration
 *  code writes: alternatives joined by OR, each a list of clauses joined by AND,
 *  or one such list followed by ``AND (b OR c)``. */
function conditionHolds(row: StoreRow, expression: unknown, vals: StoreRow): boolean {
  if (expression === undefined) return true;
  const nested = /^(.+) AND \((.+)\)$/.exec(String(expression));
  if (nested) return conditionHolds(row, nested[1], vals) && conditionHolds(row, nested[2], vals);
  return String(expression).split(' OR ').some((alternative) => alternative.split(' AND ').every((clause) => {
    const absent = /^attribute_not_exists\((\w+)\)$/.exec(clause);
    if (absent) return row[absent[1]] === undefined;
    const prefix = /^begins_with\((\w+), (:\w+)\)$/.exec(clause);
    if (prefix) return typeof row[prefix[1]] === 'string' && (row[prefix[1]] as string).startsWith(String(vals[prefix[2]]));
    const [, attr, op, rhs] = /^(\w+) (=|<>|IN) (.+)$/.exec(clause)!;
    if (op === 'IN') return rhs.slice(1, -1).split(', ').some((v) => row[attr] === vals[v]);
    return (row[attr] === vals[rhs]) === (op === '=');
  }));
}

/**
 * A stateful OrchestrationTable for the tests in which the ORDER of two writers
 * decides what is stored. Unlike {@link mockOrchestration} it refuses an Update
 * whose condition does not hold, as DynamoDB does. ``before`` runs a second
 * writer at a chosen point of the handler: between its read and its write, or
 * between two of its writes.
 */
function orchestrationStore(
  children: Array<{
    sub_issue_id: string;
    depends_on?: string[];
    child_status: string;
    child_task_id?: string;
    child_branch_name?: string;
    failure_reason?: string;
    unsettled_task_id?: string;
  }>,
  meta: StoreRow = {},
) {
  const rows = new Map<string, StoreRow>([['#meta', {
    sub_issue_id: '#meta',
    orchestration_id: 'orch_1',
    parent_linear_issue_id: 'PARENT',
    linear_workspace_id: 'WS',
    repo: 'o/r',
    child_count: children.length,
    platform_user_id: 'user-1',
    status_comment_id: 'panel-1',
    ...meta,
  }]]);
  for (const c of children) {
    rows.set(c.sub_issue_id, {
      orchestration_id: 'orch_1',
      repo: 'o/r',
      parent_linear_issue_id: 'PARENT',
      linear_workspace_id: 'WS',
      depends_on: [],
      ...c,
    });
  }
  /** TaskTable records, by task id: what the panel and the cascade read of a child's task. */
  const tasks = new Map<string, StoreRow>();
  let pending: { when: (cmd: StoreCommand) => boolean; run: () => unknown } | undefined;

  ddbSend.mockImplementation(async (cmd: StoreCommand) => {
    if (pending?.when(cmd)) {
      const { run } = pending;
      pending = undefined;
      await run();
    }
    const { _type, input } = cmd;
    if (_type === 'BatchGet') {
      const [[table, { Keys }]] = Object.entries(input.RequestItems as Record<string, { Keys: Array<{ task_id: string }> }>);
      return { Responses: { [table]: Keys.flatMap((k) => tasks.get(k.task_id) ?? []) } };
    }
    // A Get of a task record is answered from ``tasks`` as well; any other command on that table finds nothing.
    if (input.TableName !== 'OrchestrationTable') {
      return _type === 'Get' ? { Item: tasks.get((input.Key as { task_id: string }).task_id) } : {};
    }
    if (_type === 'Query') {
      const taskId = (input.ExpressionAttributeValues as StoreRow)[':tid'];
      const items = [...rows.values()].filter((r) => input.IndexName === undefined || r.child_task_id === taskId);
      return { Items: items.map((r) => ({ ...r })) };
    }
    // Update: applied only when its condition holds.
    const row = rows.get((input.Key as { sub_issue_id: string }).sub_issue_id)!;
    const vals = (input.ExpressionAttributeValues ?? {}) as StoreRow;
    if (!conditionHolds(row, input.ConditionExpression, vals)) {
      throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    }
    const expression = String(input.UpdateExpression);
    for (const assignment of /SET (.+?)(?= REMOVE |$)/.exec(expression)?.[1].split(', ') ?? []) {
      const [attr, value] = assignment.split(' = ');
      row[attr] = vals[value];
    }
    for (const attr of /REMOVE (.+?)(?= SET |$)/.exec(expression)?.[1].split(', ') ?? []) delete row[attr];
    return {};
  });

  return {
    row: (subIssueId: string) => rows.get(subIssueId)!,
    status: (subIssueId: string) => rows.get(subIssueId)?.child_status,
    meta: rows.get('#meta')!,
    tasks,
    /** Run ``run`` once, just before the first command that ``when`` accepts. */
    before(when: (cmd: StoreCommand) => boolean, run: () => unknown): void {
      pending = { when, run };
    },
  };
}

/** What the handler logs for a record whose late write leaves a failed child's issue as it is. */
const LEFT_ALONE_AS_LATE = 'Reconciler left the issue of a failed child alone: a late write on its task record';

describe('orchestration-reconciler handler — an event of a task that no longer decides its row', () => {
  // A terminal task record is written again long after its status was set: the
  // preview screenshot of a later push is stamped on the task that opened the
  // branch, and that MODIFY still carries the old terminal status. By then the
  // row may have been moved on (a comment repaired the child, a retry reset it),
  // and it keeps the old task id until it is released again, so the late event
  // still resolves to it.
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset().mockResolvedValue({
      statusCode: 201, body: JSON.stringify({ data: { task_id: 'T-new', branch_name: 'branch-new' } }),
    });
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    revertIssueToNotStartedMock.mockReset().mockResolvedValue(true);
  });

  /** A later write to A's first task, which ended FAILED. */
  const lateFailure = () => ({
    Records: [taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1' })],
  }) as never;
  /** The iteration that a reviewer's comment started on A, and that fixed it. */
  const repair = () => ({
    Records: [taskRecord({
      task_id: 'TI',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      orchestration_sub_issue_id: 'A',
      orchestration_iteration: true,
      code_changed: true,
    })],
  }) as never;

  test('after a comment repaired the child, it stays succeeded and its issue is not reverted', async () => {
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
    ]);
    await handler(lateFailure());

    expect(store.status('A')).toBe('succeeded');
    expect(revertIssueToNotStartedMock).not.toHaveBeenCalled();
    expect(swapIssueReactionMock).not.toHaveBeenCalledWith(expect.anything(), 'A', 'x');
    // B was left waiting when A was repaired (no free slot): the event is still
    // a wake-up, and B starts because A is succeeded.
    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    expect(store.status('B')).toBe('released');
  });

  test('the repair is processed between the read and the write of the late event: it still stands', async () => {
    // The same two events, interleaved. The late event reads the rows while A is
    // failed; the repair is then processed completely; only then the late event
    // writes.
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'failed', child_task_id: 'TA', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'skipped' },
    ]);
    store.before((cmd) => cmd._type === 'Update', () => handler(repair()));

    await handler(lateFailure());

    expect(store.status('A')).toBe('succeeded');
    expect(store.status('B')).toBe('released');
    expect(revertIssueToNotStartedMock).not.toHaveBeenCalled();
  });

  test('the late event is processed before the repair: the repair still stands', async () => {
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'failed', child_task_id: 'TA', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'skipped' },
    ]);
    await handler(lateFailure());
    await handler(repair());

    expect(store.status('A')).toBe('succeeded');
    expect(store.status('B')).toBe('released');
  });

  test.each(['blocked', 'releasing', 'skipped'])('after a retry reset the child to %s, the old failure is not written back', async (status) => {
    // P runs again, so A is not releasable: the late event has to leave it as it is.
    const store = orchestrationStore([
      { sub_issue_id: 'P', child_status: 'released', child_task_id: 'TP' },
      { sub_issue_id: 'A', depends_on: ['P'], child_status: status, child_task_id: 'TA' },
    ]);
    await handler(lateFailure());

    expect(store.status('A')).toBe(status);
    expect(revertIssueToNotStartedMock).not.toHaveBeenCalled();
  });

  test('after the child was released again, an event of its earlier task is not applied to the new run', async () => {
    // The index that maps a task to its row lags behind the row: for a moment
    // after the new release it still resolves the earlier task to the row, which
    // by then is `released` again, for the new task.
    const store = orchestrationStore([{ sub_issue_id: 'A', child_status: 'ready', child_task_id: 'TA' }]);
    store.before(
      (cmd) => cmd._type === 'Query' && cmd.input.IndexName === undefined,
      () => Object.assign(store.row('A'), { child_status: 'released', child_task_id: 'T2' }),
    );
    await handler(lateFailure());

    expect(store.row('A')).toMatchObject({ child_status: 'released', child_task_id: 'T2' });
    expect(revertIssueToNotStartedMock).not.toHaveBeenCalled();
  });

  test('a child that a retry left ready is started by the late event, not failed again', async () => {
    // The retry found no free slot and left A ready, with the id of its failed task.
    const store = orchestrationStore([{ sub_issue_id: 'A', child_status: 'ready', child_task_id: 'TA' }]);
    await handler(lateFailure());

    expect(store.status('A')).toBe('released');
    expect(revertIssueToNotStartedMock).not.toHaveBeenCalled();
  });

  test('a late write that is the first to reach the row fails the child and skips its dependents: only the issue is left alone', async () => {
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'released', child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
    ]);
    const record = taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1', written_at: '2026-11-24T10:06:00Z' });
    Object.assign(record.dynamodb!.NewImage!, { completed_at: { S: '2026-11-24T10:00:00Z' } });
    await handler({ Records: [record] } as never);

    expect(store.status('A')).toBe('failed');
    expect(store.status('B')).toBe('skipped');
    expect(upsertStatusCommentMock).toHaveBeenCalledTimes(1);
    expect(revertIssueToNotStartedMock).not.toHaveBeenCalled();
    expect(swapIssueReactionMock).not.toHaveBeenCalledWith(expect.anything(), 'A', 'x');
    // No earlier record settled the issue, which can now contradict the graph: a warning says so.
    expect(loggerMock.warn).toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, {
      orchestration_id: 'orch_1',
      sub_issue_id: 'A',
      task_id: 'TA',
      completed_at: '2026-11-24T10:00:00Z',
      written_at: '2026-11-24T10:06:00.000Z',
      brought_verdict: true,
    });
  });

  test.each([
    ['the first delivery', 'released'],
    ['a redelivery, after the first one died before it skipped the dependents,', 'failed'],
  ])('%s of a failure fails the child, skips its dependents and reverts its issue', async (_name, status) => {
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: status, child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
    ]);
    // The write that ended the task. A redelivery is the same record again, with the same times.
    await handler({
      Records: [taskRecord({
        task_id: 'TA',
        status: 'FAILED',
        orchestration_id: 'orch_1',
        completed_at: '2026-11-24T10:00:00Z',
        written_at: '2026-11-24T10:00:00Z',
      })],
    } as never);

    expect(store.status('A')).toBe('failed');
    expect(store.status('B')).toBe('skipped');
    expect(revertIssueToNotStartedMock).toHaveBeenCalledWith(expect.anything(), 'A');
    expect(createTaskCoreMock).not.toHaveBeenCalled();
  });

  test('a dependent that was released since the rows were read is not skipped; the rest of the failure still applies', async () => {
    // A refused skip is not a stale event: only that one dependent is left alone.
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'released', child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked' },
      { sub_issue_id: 'C', depends_on: ['A'], child_status: 'blocked' },
    ]);
    store.before(
      (cmd) => cmd._type === 'Update' && (cmd.input.Key as { sub_issue_id: string }).sub_issue_id === 'B',
      () => { store.row('B').child_status = 'released'; },
    );
    await handler(lateFailure());

    expect(store.status('A')).toBe('failed');
    expect(store.status('B')).toBe('released');
    expect(store.status('C')).toBe('skipped');
    expect(revertIssueToNotStartedMock).toHaveBeenCalledWith(expect.anything(), 'A');
  });
});

describe('orchestration-reconciler handler — the issue of a failed sub-issue and the time of the write (#1073)', () => {
  // The handler moves the issue of a failed child back and replaces its reaction
  // for every record of the task that is not late. Late is: written more than
  // five minutes after completed_at or, for a record that lacks one of the two
  // times, written when the row already held the verdict. A try that was not late
  // and did not land is owed to the next record of the task, however late that
  // one is. A late try is the last one.
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset();
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    revertIssueToNotStartedMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
  });

  const ENDED = '2026-11-24T10:00:00Z';
  const DAY = 24 * 3600;
  /** The time that many seconds after the task ended. */
  const after = (seconds: number) => new Date(Date.parse(ENDED) + seconds * 1000).toISOString();
  /** The table with one sub-issue, A, whose task TA ended FAILED. */
  const childA = (row: { child_status: string; unsettled_task_id?: string }, meta: StoreRow = {}) =>
    orchestrationStore([{ sub_issue_id: 'A', child_task_id: 'TA', ...row }], meta);
  /**
   * The record of TA as a write made that many seconds after the task ended
   * delivers it. ``times``: the times of the task that the record carries.
   */
  const write = (seconds: number, times: { completed_at?: string; updated_at?: string } = { completed_at: ENDED }) => ({
    Records: [taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1', written_at: after(seconds), ...times })],
  }) as never;
  /** How often A's issue was moved back, and how often its reaction was replaced. */
  const settled = () => [revertIssueToNotStartedMock, swapIssueReactionMock]
    .map((mock) => mock.mock.calls.filter((call) => call[1] === 'A').length);
  const isMarkWrite = (cmd: StoreCommand) => String(cmd.input.UpdateExpression).includes('unsettled_task_id');
  /** The writes of the mark that the handler sent, in order. */
  const markWrites = () => ddbSend.mock.calls.map(([cmd]) => cmd as StoreCommand).filter(isMarkWrite).map((cmd) => cmd.input);
  /** What the handler logs when it sets the mark, removes it, or fails to write it. */
  const OWED = 'Settle of a failed child did not land: owed to the next record of its task';
  const NO_LONGER_OWED = 'Settle of a failed child is no longer owed';
  const MARK_NOT_WRITTEN = 'Could not record whether the settle of a failed child is owed (non-fatal)';
  /** ... and for a late try that did not land. */
  const LAST_TRY_DID_NOT_LAND = 'Settle of a failed child did not land on its last try: its issue can contradict the graph';
  const IDS = { orchestration_id: 'orch_1', sub_issue_id: 'A', task_id: 'TA' };

  test('the write that ends the task settles the issue, the next one 30 s later settles it again, one made days later does not', async () => {
    const store = childA({ child_status: 'released' });
    // The adapter moves the issue once: a repeat finds nothing to move and answers false.
    revertIssueToNotStartedMock.mockResolvedValueOnce(true).mockResolvedValue(false);

    await handler(write(0));
    expect(settled()).toEqual([1, 1]);
    // The orchestrator's ttl stamp, one poll later: the retry of a surface call that failed.
    await handler(write(30));
    expect(settled()).toEqual([2, 2]);
    // The preview screenshot of a later push to the branch.
    await handler(write(3 * DAY));
    expect(settled()).toEqual([2, 2]);

    expect(store.status('A')).toBe('failed');
    // Every try landed: nothing is owed, and the row is not written for it.
    expect(markWrites()).toEqual([]);
    expect(loggerMock.info).toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, {
      orchestration_id: 'orch_1',
      sub_issue_id: 'A',
      task_id: 'TA',
      completed_at: ENDED,
      written_at: after(3 * DAY),
      brought_verdict: false,
    });
    expect(loggerMock.warn).not.toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, expect.anything());
  });

  test.each([
    ['exactly five minutes after the end is not late: the issue is settled', 300, [1, 1]],
    // The stream stamps the write in whole seconds.
    ['five minutes and one second after the end is late: the issue is left alone', 301, [0, 0]],
  ])('a record written %s', async (_name, seconds, expected) => {
    childA({ child_status: 'failed' });
    await handler(write(seconds));

    expect(settled()).toEqual(expected);
  });

  test.each([
    ['no time of its write', undefined],
    // The stream writes a number of seconds. Some tools turn it into a date string.
    ['a date string for the time of its write', after(0)],
    // What a serializer writes for a member that is not there.
    ['null for the time of its write', null],
  ])('a record with completed_at and %s is judged by the row: it settles the issue when it brings the verdict and leaves it alone once the row holds it', async (_name, stamp) => {
    const store = childA({ child_status: 'released' });
    const record = taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1', completed_at: ENDED });
    if (stamp !== undefined) Object.assign(record.dynamodb!, { ApproximateCreationDateTime: stamp });

    await handler({ Records: [record] } as never);
    expect(store.status('A')).toBe('failed');
    expect(settled()).toEqual([1, 1]);

    // The same record again. Without both times it cannot be told from a write made days later.
    await handler({ Records: [record] } as never);
    expect(settled()).toEqual([1, 1]);
    expect(loggerMock.info).toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, { ...IDS, completed_at: ENDED, written_at: null, brought_verdict: false });
  });

  test('a time of its write that comes as text is read as the number of seconds it is', async () => {
    // The example record of the Lambda guide on event filtering carries the stamp as "1678831218.0".
    childA({ child_status: 'failed' });
    const written = (seconds: number) => {
      const record = taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1', completed_at: ENDED });
      Object.assign(record.dynamodb!, { ApproximateCreationDateTime: `${Date.parse(after(seconds)) / 1000}.0` });
      return { Records: [record] } as never;
    };

    await handler(written(30));
    expect(settled()).toEqual([1, 1]);
    await handler(written(301));
    expect(settled()).toEqual([1, 1]);
  });

  test('a record without completed_at leaves the issue alone once the row holds the verdict, also when its write moved updated_at', async () => {
    // Such a record has no time of its task's end. If updated_at were read in its
    // place, a write that sets it to its own time would pass for the end of the task.
    childA({ child_status: 'failed' });
    await handler(write(3 * DAY, { updated_at: after(3 * DAY) }));

    expect(settled()).toEqual([0, 0]);
    expect(loggerMock.info).toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, expect.objectContaining({
      completed_at: null,
      written_at: after(3 * DAY),
      brought_verdict: false,
    }));
  });

  test('a late record that carries neither time is logged with null for both', async () => {
    childA({ child_status: 'failed' });
    await handler({ Records: [taskRecord({ task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1' })] } as never);

    expect(settled()).toEqual([0, 0]);
    expect(loggerMock.info).toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, { ...IDS, completed_at: null, written_at: null, brought_verdict: false });
  });

  test('a completed_at that is not a time counts as none: the row decides, not the time of the write', async () => {
    childA({ child_status: 'failed' });
    await handler(write(30, { completed_at: 'not a time' }));

    expect(settled()).toEqual([0, 0]);
  });

  test('a record without completed_at settles the issue when it is the one that brings the verdict to the row', async () => {
    const store = childA({ child_status: 'released' });
    await handler(write(3 * DAY, { updated_at: after(3 * DAY) }));

    expect(store.status('A')).toBe('failed');
    expect(settled()).toEqual([1, 1]);
  });

  test('a settle that did not land is owed: the next write settles the issue however late it is, and the one after it leaves the issue alone', async () => {
    const store = childA({ child_status: 'released' });
    // The tracker is down. The Linear adapter does not throw then: both calls answer false.
    revertIssueToNotStartedMock.mockResolvedValue(false);
    swapIssueReactionMock.mockResolvedValue(false);
    await handler(write(0));
    await handler(write(30));
    expect(settled()).toEqual([2, 2]);
    expect(store.row('A').unsettled_task_id).toBe('TA');
    expect(loggerMock.warn).toHaveBeenCalledWith(OWED, IDS);

    // The tracker is back when the next write comes, long after the window.
    revertIssueToNotStartedMock.mockResolvedValue(true);
    swapIssueReactionMock.mockResolvedValue(true);
    await handler(write(3 * DAY));
    expect(settled()).toEqual([3, 3]);
    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
    expect(loggerMock.info).toHaveBeenCalledWith(NO_LONGER_OWED, IDS);
    // That record was tried, and its try landed: neither line of a late record is written for it.
    expect(loggerMock.info).not.toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, expect.anything());
    expect(loggerMock.warn).not.toHaveBeenCalledWith(LAST_TRY_DID_NOT_LAND, expect.anything());

    await handler(write(4 * DAY));
    expect(settled()).toEqual([3, 3]);

    // The mark was set once and removed once, on condition, and nothing else was written with it.
    const row = { TableName: 'OrchestrationTable', Key: { orchestration_id: 'orch_1', sub_issue_id: 'A' } };
    expect(markWrites()).toEqual([
      {
        ...row,
        UpdateExpression: 'SET unsettled_task_id = :tid',
        ConditionExpression: 'child_task_id = :tid',
        ExpressionAttributeValues: { ':tid': 'TA' },
      },
      {
        ...row,
        UpdateExpression: 'REMOVE unsettled_task_id',
        ConditionExpression: 'unsettled_task_id = :tid',
        ExpressionAttributeValues: { ':tid': 'TA' },
      },
    ]);
  });

  test('a try inside the window that lands removes the mark: a later write leaves the issue alone', async () => {
    const store = childA({ child_status: 'released' });
    swapIssueReactionMock.mockResolvedValueOnce(false);
    await handler(write(0));
    expect(store.row('A').unsettled_task_id).toBe('TA');

    await handler(write(30));
    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
    await handler(write(3 * DAY));
    expect(settled()).toEqual([2, 2]);
  });

  test.each([
    ['the tracker is still down', false],
    ['a marker stays that cannot be removed', true],
  ])('a late try is the last one whatever the surface answers (%s): a warning says that it did not land', async (_name, reverted) => {
    const store = childA({ child_status: 'failed', unsettled_task_id: 'TA' });
    // The reaction call answers false in both cases: its answer does not tell them apart.
    revertIssueToNotStartedMock.mockResolvedValue(reverted);
    swapIssueReactionMock.mockResolvedValue(false);
    await handler(write(3 * DAY));
    expect(settled()).toEqual([1, 1]);
    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
    // Without it the last line would be the one that the settle is no longer owed.
    expect(loggerMock.warn).toHaveBeenCalledWith(LAST_TRY_DID_NOT_LAND, { ...IDS, state_reverted: reverted });

    await handler(write(4 * DAY));
    expect(settled()).toEqual([1, 1]);
  });

  test.each([
    // The state call throws: the reaction call is not made.
    ['the state call', revertIssueToNotStartedMock, [1, 0], [2, 1]],
    // The state is moved back, then the reaction call throws.
    ['the reaction call', swapIssueReactionMock, [1, 1], [2, 2]],
  ])('a throw of %s inside the window leaves the settle owed, and the next try makes both calls', async (_name, call, first, second) => {
    const store = childA({ child_status: 'released' });
    call.mockRejectedValueOnce(new Error('surface unavailable'));
    await handler(write(0));
    expect(settled()).toEqual(first);
    expect(store.row('A').unsettled_task_id).toBe('TA');
    // A try inside the window is not the last one: no line says that it was.
    expect(loggerMock.warn).not.toHaveBeenCalledWith(LAST_TRY_DID_NOT_LAND, expect.anything());

    await handler(write(3 * DAY));
    expect(settled()).toEqual(second);
    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
  });

  test.each([
    // What the state call did is not known when it threw: the line says null.
    ['the state call', revertIssueToNotStartedMock, [1, 0], null],
    ['the reaction call', swapIssueReactionMock, [1, 1], true],
    // The state call found nothing to move, then the reaction call threw: the line says false.
    ['the reaction call, after a state call that moved nothing,', swapIssueReactionMock, [1, 1], false],
  ])('a late try is the last one also when %s throws: the mark is removed, a warning says that it did not land, and the next late write leaves the issue alone', async (_name, call, calls, stateReverted) => {
    const store = childA({ child_status: 'failed', unsettled_task_id: 'TA' });
    if (stateReverted === false) revertIssueToNotStartedMock.mockResolvedValue(false);
    // On every try: if the mark stayed, every later write would try again.
    call.mockRejectedValue(new Error('surface unavailable'));
    await handler(write(3 * DAY));
    expect(settled()).toEqual(calls);
    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
    expect(loggerMock.warn).toHaveBeenCalledWith(LAST_TRY_DID_NOT_LAND, { ...IDS, state_reverted: stateReverted });

    await handler(write(4 * DAY));
    expect(settled()).toEqual(calls);
  });

  test('a mark that names another task is not this task\'s: a late write leaves the issue alone', async () => {
    // What an earlier run of the sub-issue left on the row.
    const store = childA({ child_status: 'failed', unsettled_task_id: 'T-earlier' });
    await handler(write(3 * DAY));

    expect(settled()).toEqual([0, 0]);
    expect(store.row('A').unsettled_task_id).toBe('T-earlier');
  });

  test.each([
    ['repaired by a comment', 'succeeded'],
    ['skipped again after a retry of its predecessor', 'skipped'],
  ])('a settle that is owed is not tried once the sub-issue was %s: the task no longer decides its row', async (_name, status) => {
    const store = childA({ child_status: status, unsettled_task_id: 'TA' });
    await handler(write(3 * DAY));

    expect(settled()).toEqual([0, 0]);
    expect(store.row('A').unsettled_task_id).toBe('TA');
  });

  test('a surface without a reaction on the issue owes nothing', async () => {
    // Jira has neither of the two calls: there is no answer that could say "not landed".
    childA({ child_status: 'released' }, { channel_source: 'jira' });
    await handler(write(0));

    expect(markWrites()).toEqual([]);
  });

  test('a surface that has neither call is not logged as left alone: the step does nothing there for any record', async () => {
    childA({ child_status: 'released' }, { channel_source: 'jira' });
    // Late and the first to reach the row, then late: on Linear a warning and an info line.
    await handler(write(6 * 60));
    await handler(write(3 * DAY));

    expect(loggerMock.warn).not.toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, expect.anything());
    expect(loggerMock.info).not.toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, expect.anything());
  });

  test.each<[string, Partial<Channel>]>([
    ['the state call alone', { revertState: () => Promise.resolve(true) }],
    ['the reaction call alone', { replaceIssueReaction: () => Promise.resolve(true) }],
  ])('a surface that has %s is logged as left alone, like one that has both', async (_name, calls) => {
    // Linear has both calls and Jira neither, and this handler is given no other surface.
    // The registry takes any adapter: one with a single call stands in for Jira's here.
    const restore = registerChannelFactory('jira', () => ({
      kind: 'another-tracker',
      postComment: () => Promise.resolve(null),
      upsertComment: () => Promise.resolve({ commentId: 'panel-1' }),
      reportFailure: () => Promise.resolve(),
      ...calls,
    }));
    try {
      childA({ child_status: 'failed' }, { channel_source: 'jira' });
      await handler(write(3 * DAY));
    } finally {
      restore();
    }

    expect(loggerMock.info).toHaveBeenCalledWith(LEFT_ALONE_AS_LATE, expect.objectContaining({ brought_verdict: false }));
  });

  test('a mark that cannot be written is a warning: the record is processed to its end and not reported for retry', async () => {
    const store = childA({ child_status: 'released' });
    swapIssueReactionMock.mockResolvedValue(false);
    store.before(isMarkWrite, () => { throw new Error('table unavailable'); });
    const record = taskRecord({
      task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1', sequenceNumber: 'seq-1', completed_at: ENDED, written_at: ENDED,
    });

    await expect(handler({ Records: [record] } as never)).resolves.toEqual({ batchItemFailures: [] });

    expect(loggerMock.warn).toHaveBeenCalledWith(MARK_NOT_WRITTEN, { ...IDS, owed: true, error: 'table unavailable' });
    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
    expect(upsertStatusCommentMock).toHaveBeenCalledTimes(1);
  });

  test('a mark that cannot be removed stays: a warning, no retry of the record, and the next late write tries once more', async () => {
    const store = childA({ child_status: 'failed', unsettled_task_id: 'TA' });
    store.before(isMarkWrite, () => { throw new Error('table unavailable'); });
    const record = taskRecord({
      task_id: 'TA', status: 'FAILED', orchestration_id: 'orch_1', sequenceNumber: 'seq-1', completed_at: ENDED, written_at: after(3 * DAY),
    });

    await expect(handler({ Records: [record] } as never)).resolves.toEqual({ batchItemFailures: [] });

    expect(settled()).toEqual([1, 1]);
    expect(loggerMock.warn).toHaveBeenCalledWith(MARK_NOT_WRITTEN, { ...IDS, owed: false, error: 'table unavailable' });
    expect(store.row('A').unsettled_task_id).toBe('TA');

    await handler(write(4 * DAY));
    expect(settled()).toEqual([2, 2]);
    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
  });

  test('the mark is not set on a row that was released again while the surface was called', async () => {
    const store = childA({ child_status: 'released' });
    swapIssueReactionMock.mockResolvedValue(false);
    store.before(isMarkWrite, () => Object.assign(store.row('A'), { child_status: 'released', child_task_id: 'T2' }));
    await handler(write(0));

    expect(store.row('A')).not.toHaveProperty('unsettled_task_id');
    // The store refused the write on its condition. That is its answer, not a failure: no line.
    expect(loggerMock.warn).not.toHaveBeenCalledWith(OWED, expect.anything());
    expect(loggerMock.warn).not.toHaveBeenCalledWith(MARK_NOT_WRITTEN, expect.anything());
  });

  test('a mark that has become another task\'s since the row was read is not removed', async () => {
    const store = childA({ child_status: 'failed', unsettled_task_id: 'TA' });
    store.before(isMarkWrite, () => Object.assign(store.row('A'), { child_task_id: 'T2', unsettled_task_id: 'T2' }));
    await handler(write(3 * DAY));

    expect(settled()).toEqual([1, 1]);
    expect(store.row('A').unsettled_task_id).toBe('T2');
    expect(loggerMock.info).not.toHaveBeenCalledWith(NO_LONGER_OWED, expect.anything());
    expect(loggerMock.warn).not.toHaveBeenCalledWith(MARK_NOT_WRITTEN, expect.anything());
  });
});

describe('orchestration-reconciler handler — an iteration on a failed sub-issue', () => {
  const SETTLED_AT = '2026-01-01T00:00:00.000Z';
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset().mockResolvedValue({
      statusCode: 201, body: JSON.stringify({ data: { task_id: 'T-new', branch_name: 'branch-new' } }),
    });
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
  });

  /** A failed with a pull request open, so B was skipped and the epic settled. */
  const settledWithFailure = () => orchestrationStore([
    { sub_issue_id: 'A', child_status: 'failed', child_task_id: 'TA', child_branch_name: 'branch-A' },
    { sub_issue_id: 'B', depends_on: ['A'], child_status: 'skipped' },
  ], { rollup_posted_at: SETTLED_AT });
  const iteration = (codeChanged?: boolean) => ({
    Records: [taskRecord({
      task_id: 'TI',
      status: 'COMPLETED',
      orchestration_id: 'orch_1',
      orchestration_sub_issue_id: 'A',
      orchestration_iteration: true,
      ...(codeChanged !== undefined && { code_changed: codeChanged }),
    })],
  }) as never;

  test.each([
    ['pushed a commit', true],
    ['comes from an agent that does not say whether it pushed', undefined],
  ])('one that %s recovers the node, starts its skipped dependent and re-opens the epic', async (_name, codeChanged) => {
    const store = settledWithFailure();
    await handler(iteration(codeChanged));

    expect(store.status('A')).toBe('succeeded');
    expect(store.status('B')).toBe('released');
    expect(store.meta.rollup_posted_at).toBeUndefined();
  });

  test('a dependent that is refused for good when the recovery starts it has its own dependents skipped in the same run', async () => {
    // A → B → C. The fix on A puts B and C back to waiting and starts B, which
    // the guardrail refuses. B never becomes a task, so no event comes for C.
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'failed', child_task_id: 'TA', child_branch_name: 'branch-A' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'skipped' },
      { sub_issue_id: 'C', depends_on: ['B'], child_status: 'skipped' },
    ], { rollup_posted_at: SETTLED_AT });
    createTaskCoreMock.mockResolvedValue({
      statusCode: 400, body: '{"error":{"message":"Task description was blocked by content policy."}}',
    });

    await handler(iteration(true));

    expect(createTaskCoreMock).toHaveBeenCalledTimes(1);
    expect(store.status('A')).toBe('succeeded');
    expect(store.row('B')).toMatchObject({
      child_status: 'failed', failure_reason: expect.stringContaining('Blocked by content policy'),
    });
    // Put back to waiting by the recovery, then skipped: not left as it was.
    const writtenToC = ddbSend.mock.calls
      .map(([cmd]) => cmd as StoreCommand)
      .filter((cmd) => cmd._type === 'Update' && (cmd.input.Key as { sub_issue_id: string }).sub_issue_id === 'C')
      .map((cmd) => (cmd.input.ExpressionAttributeValues as StoreRow)[':s']);
    expect(writtenToC).toEqual(['blocked', 'skipped']);
    expect(store.status('C')).toBe('skipped');
    // The epic has ended again, and the panel of this run says so.
    expect(upsertStatusCommentMock.mock.calls.at(-1)![2]).toContain('finished with failures');
    expect(store.meta.rollup_posted_at).toBeDefined();
    expect(store.meta.rollup_posted_at).not.toBe(SETTLED_AT);
  });

  test('one that only answered a question leaves the node failed, its dependent skipped and the epic settled', async () => {
    // Nothing was fixed: the branch is where the failed run left it.
    const store = settledWithFailure();
    await handler(iteration(false));

    expect(store.status('A')).toBe('failed');
    expect(store.status('B')).toBe('skipped');
    expect(createTaskCoreMock).not.toHaveBeenCalled();
    expect(store.meta.rollup_posted_at).toBe(SETTLED_AT);
  });
});

describe('orchestration-reconciler handler — the once-only claim of the final status', () => {
  // The first settle of a finished epic stamps rollup_posted_at on the meta row
  // BEFORE it edits the panel; every later settle (a redelivery, the sweep) that
  // finds the stamp leaves the parent's state and reaction alone.
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset();
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    swapCommentReactionMock.mockReset().mockResolvedValue(true);
  });

  /** The last running child of the epic ends: every child is terminal. */
  const lastChildCompleted = () => ({
    Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1' })],
  }) as never;
  const lastChild = [{ sub_issue_id: 'A', child_status: 'released', child_task_id: 'TA' }];
  const parentSettled = () => [
    transitionIssueStateMock.mock.calls.some((c) => c[1] === 'PARENT'),
    swapIssueReactionMock.mock.calls.some((c) => c[1] === 'PARENT' && c[2] === 'white_check_mark'),
  ];

  test('a final panel edit that fails gives the claim back, and the next settle posts the final status', async () => {
    const store = orchestrationStore(lastChild);
    // Linear is down or the workspace token cannot be read: nothing lands.
    upsertStatusCommentMock.mockResolvedValueOnce(null);
    transitionIssueStateMock.mockResolvedValueOnce(false);
    swapIssueReactionMock.mockResolvedValueOnce(false);

    await handler(lastChildCompleted());
    expect(store.meta.rollup_posted_at).toBeUndefined();

    // The next delivery of the record (or the next sweep run) is the settle that lands.
    transitionIssueStateMock.mockClear();
    swapIssueReactionMock.mockClear();
    await handler(lastChildCompleted());
    expect(store.meta.rollup_posted_at).toEqual(expect.any(String));
    expect(upsertStatusCommentMock.mock.calls.at(-1)![2]).toContain('✅ **ABCA orchestration complete**');
    expect(parentSettled()).toEqual([true, true]);
  });

  test('a final panel edit that lands keeps the claim: a later settle leaves the parent alone', async () => {
    const store = orchestrationStore(lastChild);
    await handler(lastChildCompleted());
    const stamp = store.meta.rollup_posted_at;
    expect(stamp).toEqual(expect.any(String));
    expect(parentSettled()).toEqual([true, true]);

    transitionIssueStateMock.mockClear();
    swapIssueReactionMock.mockClear();
    await handler(lastChildCompleted());
    expect(store.meta.rollup_posted_at).toBe(stamp);
    expect(parentSettled()).toEqual([false, false]);
  });

  test('a settle that arrives while the failing one holds the claim leaves the parent to the next one', async () => {
    const store = orchestrationStore(lastChild);
    // The first settle's edit fails slowly; a second delivery is processed meanwhile.
    let secondSettledTheParent: boolean[] = [];
    upsertStatusCommentMock.mockImplementationOnce(async () => {
      await handler(lastChildCompleted());
      secondSettledTheParent = parentSettled();
      return null;
    });
    transitionIssueStateMock.mockResolvedValueOnce(false);
    swapIssueReactionMock.mockResolvedValueOnce(false);

    await handler(lastChildCompleted());
    // The second lost the claim and left the parent alone; the first gave the claim back.
    expect(secondSettledTheParent).toEqual([false, false]);
    expect(store.meta.rollup_posted_at).toBeUndefined();

    transitionIssueStateMock.mockClear();
    swapIssueReactionMock.mockClear();
    await handler(lastChildCompleted());
    expect(store.meta.rollup_posted_at).toEqual(expect.any(String));
    expect(parentSettled()).toEqual([true, true]);
  });

  test('a claim that another settle has taken since is not given back', async () => {
    // The edit takes seconds to fail. Meanwhile the epic is re-opened (which
    // removes the stamp), ends again, and that settle lands: the stamp is now
    // its own, and removing it would settle the parent once more.
    const store = orchestrationStore(lastChild);
    upsertStatusCommentMock.mockResolvedValueOnce(null);
    store.before(
      (cmd) => cmd._type === 'Update' && String(cmd.input.UpdateExpression).includes('REMOVE rollup_posted_at'),
      () => { store.meta.rollup_posted_at = 'stamp-of-the-later-settle'; },
    );

    await handler(lastChildCompleted());
    expect(store.meta.rollup_posted_at).toBe('stamp-of-the-later-settle');
  });

  test('a settle that lost the claim leaves it alone, even when it carries the timestamp of the winner', async () => {
    // The sweep calls this settle too, and can do so in the millisecond in which
    // the reconciler does. The two stamps are then equal, and only having won
    // the claim says whose it is.
    const store = orchestrationStore([{ sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'TA' }]);
    const now = '2026-06-09T12:00:00.000Z';
    const settle = () => refreshPanelAndSettle(
      'orch_1',
      [{
        orchestration_id: 'orch_1',
        sub_issue_id: 'A',
        parent_issue_ref: 'PARENT',
        credentials_ref: 'WS',
        repo: 'o/r',
        depends_on: [],
        child_status: 'succeeded',
        child_task_id: 'TA',
        created_at: now,
        updated_at: now,
      }],
      { credentials_ref: 'WS', parent_issue_ref: 'PARENT', status_comment_id: 'panel-1' },
      now,
    );

    await settle(); // wins the claim, and its edit lands
    upsertStatusCommentMock.mockResolvedValueOnce(null);
    await settle(); // loses the claim, and its edit fails

    expect(store.meta.rollup_posted_at).toBe(now);
  });

  test('an epic whose panel has no comment yet keeps the claim', async () => {
    // No id came back, and there was none to edit: that is a failed post, but it
    // is also what a surface that hands back no ids reports for a comment it did
    // post. Giving the claim back there would post the final status again on
    // every settle.
    const store = orchestrationStore(lastChild, { status_comment_id: undefined });
    upsertStatusCommentMock.mockResolvedValueOnce(null);

    await handler(lastChildCompleted());
    expect(store.meta.rollup_posted_at).toEqual(expect.any(String));
  });

  test('a claim that cannot be given back does not fail the record', async () => {
    const store = orchestrationStore(lastChild);
    upsertStatusCommentMock.mockResolvedValueOnce(null);
    store.before(
      (cmd) => cmd._type === 'Update' && String(cmd.input.UpdateExpression).includes('REMOVE rollup_posted_at'),
      () => { throw new Error('throttled'); },
    );

    const result = await handler({
      Records: [taskRecord({ task_id: 'TA', status: 'COMPLETED', orchestration_id: 'orch_1', sequenceNumber: 'seq-1' })],
    } as never);
    expect(result.batchItemFailures).toEqual([]);
    expect(store.meta.rollup_posted_at).toEqual(expect.any(String));
  });

  test('the retry comment gets its outcome from the settle that lands, not from the one that failed', async () => {
    const store = orchestrationStore(lastChild, { retry_comment_id: 'retry-cmt-1' });
    upsertStatusCommentMock.mockResolvedValueOnce(null);

    await handler(lastChildCompleted());
    expect(swapCommentReactionMock).not.toHaveBeenCalled();
    expect(store.meta.retry_comment_id).toBe('retry-cmt-1');

    await handler(lastChildCompleted());
    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'retry-cmt-1', 'white_check_mark');
    expect(store.meta.retry_comment_id).toBeUndefined();
  });

  describe('for one day after the epic ended', () => {
    // An edit that can never land: the panel comment was deleted (by a person, or
    // by a retry whose new panel could not be posted), or its issue is gone.
    // Giving the claim back for such an epic on every sweep run, for as long as
    // its rows exist, repeats the parent's state and reaction calls each time and
    // never answers the retry comment.
    const ENDED = Date.parse('2026-06-08T12:00:00.000Z');
    /**
     * A settle of the finished epic, as the sweep makes one, this long after its last sub-issue ended.
     * `reopenedAt` is the stamp of the meta row of an epic that was re-opened since.
     */
    const settleAfter = (store: ReturnType<typeof orchestrationStore>, minutes: number, reopenedAt?: string) => {
      const now = new Date(ENDED + minutes * 60_000).toISOString();
      return refreshPanelAndSettle(
        'orch_1',
        [{
          orchestration_id: 'orch_1',
          sub_issue_id: 'A',
          parent_issue_ref: 'PARENT',
          credentials_ref: 'WS',
          repo: 'o/r',
          depends_on: [],
          child_status: 'succeeded',
          child_task_id: 'TA',
          created_at: new Date(ENDED).toISOString(),
          updated_at: new Date(ENDED).toISOString(),
        }],
        {
          credentials_ref: 'WS',
          parent_issue_ref: 'PARENT',
          status_comment_id: 'panel-1',
          ...(typeof store.meta.retry_comment_id === 'string' && { retry_comment_id: store.meta.retry_comment_id }),
          ...(reopenedAt !== undefined && { updated_at: reopenedAt }),
        },
        now,
      ).then(() => now);
    };
    const finished = () => orchestrationStore(
      [{ sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'TA' }],
      { retry_comment_id: 'retry-cmt-1' },
    );

    test('a final edit that fails 25 hours after the end keeps the claim and answers the retry comment', async () => {
      const store = finished();
      upsertStatusCommentMock.mockResolvedValue(null);

      const now = await settleAfter(store, 25 * 60);

      expect(store.meta.rollup_posted_at).toBe(now);
      expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'retry-cmt-1', 'white_check_mark');
      expect(store.meta.retry_comment_id).toBeUndefined();
    });

    test('the sweep stops trying an edit that never lands', async () => {
      const store = finished();
      upsertStatusCommentMock.mockResolvedValue(null);

      // Inside the day every run claims, fails and gives the claim back.
      for (const minutes of [10, 20, 23 * 60 + 50]) {
        await settleAfter(store, minutes);
        expect(store.meta.rollup_posted_at).toBeUndefined();
      }
      expect(swapCommentReactionMock).not.toHaveBeenCalled();

      // The first run after it keeps the claim and answers the retry comment.
      const kept = await settleAfter(store, 24 * 60 + 10);
      expect(store.meta.rollup_posted_at).toBe(kept);
      expect(swapCommentReactionMock).toHaveBeenCalledTimes(1);

      // The runs after that find the claim taken and leave the parent alone.
      transitionIssueStateMock.mockClear();
      swapIssueReactionMock.mockClear();
      await settleAfter(store, 24 * 60 + 20);
      expect(store.meta.rollup_posted_at).toBe(kept);
      expect(parentSettled()).toEqual([false, false]);
      expect(swapCommentReactionMock).toHaveBeenCalledTimes(1);
    });

    test('an epic that was re-opened since gets its claim back for a day after the re-open', async () => {
      // A comment on a sub-issue two days after the epic ended: its change is
      // re-stacked onto the dependents, which writes no child row. When the
      // re-stack ends the rows are two days old, and the epic ended a minute ago.
      // Every re-open stamps the meta row.
      const store = finished();
      upsertStatusCommentMock.mockResolvedValue(null);
      const reopened = new Date(ENDED + (48 * 60 - 10) * 60_000).toISOString();

      await settleAfter(store, 48 * 60, reopened);
      expect(store.meta.rollup_posted_at).toBeUndefined();
      expect(swapCommentReactionMock).not.toHaveBeenCalled();

      // A day after the re-open, an edit that still fails is given up as well.
      const kept = await settleAfter(store, 72 * 60, reopened);
      expect(store.meta.rollup_posted_at).toBe(kept);
      expect(swapCommentReactionMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('orchestration-reconciler handler — a panel that shows the text already', () => {
  // A settle renders the panel each time. Its comment is edited only when the
  // text differs from what the last settle wrote there: the tracker may notify
  // the watchers of the issue of an edit, and the sweep settles a finished epic
  // again for an hour. What a settle wrote is on the meta row as a hash.
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset().mockResolvedValue({ statusCode: 201, body: '{}' });
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    swapCommentReactionMock.mockReset().mockResolvedValue(true);
  });

  /** A terminal record of a task of the epic. */
  const completed = (taskId: string, markers: Parameters<typeof taskRecord>[0] = {}) => ({
    Records: [taskRecord({ task_id: taskId, status: 'COMPLETED', orchestration_id: 'orch_1', ...markers })],
  }) as never;
  /** The last running sub-issue of the epic; the record of `TA` ends it. */
  const lastChild = [{ sub_issue_id: 'A', child_status: 'released', child_task_id: 'TA' }];
  /** The texts written to the panel so far, in the order of the calls. */
  const panels = () => upsertStatusCommentMock.mock.calls.map((c) => c[2] as string);
  const FINAL = '✅ **ABCA orchestration complete**';

  test('a second settle with the same sub-issues, links and comment leaves the comment alone', async () => {
    const store = orchestrationStore(lastChild);
    await handler(completed('TA'));
    expect(panels()).toHaveLength(1);
    expect(store.meta.status_comment_hash).toEqual(expect.any(String));

    await handler(completed('TA')); // a redelivery, or one of the sweep's repeats
    expect(panels()).toHaveLength(1);
  });

  test('a link that landed late is written, once', async () => {
    const store = orchestrationStore(lastChild);
    await handler(completed('TA'));
    store.tasks.set('TA', { task_id: 'TA', pr_url: 'https://github.com/o/r/pull/7' });

    await handler(completed('TA'));
    expect(panels()).toHaveLength(2);
    expect(panels()[1]).toContain('[PR](https://github.com/o/r/pull/7)');

    await handler(completed('TA'));
    expect(panels()).toHaveLength(2);
  });

  test('only an edit that returned an id is recorded: one that failed is made again', async () => {
    const store = orchestrationStore(lastChild);
    upsertStatusCommentMock.mockResolvedValueOnce(null);

    await handler(completed('TA'));
    expect(store.meta.status_comment_hash).toBeUndefined();

    await handler(completed('TA'));
    expect(panels()).toHaveLength(2);
    expect(panels()[1]).toBe(panels()[0]);
    expect(store.meta.status_comment_hash).toEqual(expect.any(String));
  });

  test('a panel that the settle posted as a new comment is recorded for that comment', async () => {
    const store = orchestrationStore(lastChild, { status_comment_id: undefined });
    upsertStatusCommentMock.mockResolvedValue('panel-9');

    await handler(completed('TA'));
    expect(store.meta.status_comment_id).toBe('panel-9');

    await handler(completed('TA'));
    expect(panels()).toHaveLength(1);
  });

  test('a settle that wins the claim over a panel that shows the text settles the parent without an edit', async () => {
    const store = orchestrationStore(lastChild, { retry_comment_id: 'retry-cmt-1' });
    // The first settle holds the claim and its edit fails. A second delivery,
    // processed meanwhile, loses the claim; its edit lands and is recorded.
    upsertStatusCommentMock.mockImplementationOnce(async () => {
      await handler(completed('TA'));
      return null;
    });
    await handler(completed('TA'));
    expect(store.meta.rollup_posted_at).toBeUndefined();
    expect(panels()).toHaveLength(2);
    expect(swapCommentReactionMock).not.toHaveBeenCalled();
    transitionIssueStateMock.mockClear();
    swapIssueReactionMock.mockClear();

    await handler(completed('TA'));
    expect(panels()).toHaveLength(2);
    // The edit that was left out counts as one that landed: the claim is kept,
    // the parent gets its final state and the retry comment its outcome.
    expect(store.meta.rollup_posted_at).toEqual(expect.any(String));
    expect(transitionIssueStateMock.mock.calls.some((c) => c[1] === 'PARENT')).toBe(true);
    expect(swapIssueReactionMock.mock.calls.some((c) => c[1] === 'PARENT' && c[2] === 'white_check_mark')).toBe(true);
    expect(swapCommentReactionMock).toHaveBeenCalledWith(expect.anything(), 'retry-cmt-1', 'white_check_mark');
  });

  // The settle is not the only writer of the panel. What it recorded must not
  // outlast a write of another one, also when the text is the same again.
  describe('after another writer of the panel', () => {
    test('a re-stack that ends on the text shown before it: the settle edits the panel again', async () => {
      const store = orchestrationStore([
        { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'TA', child_branch_name: 'branch-A' },
        { sub_issue_id: 'B', depends_on: ['A'], child_status: 'released', child_task_id: 'TB', child_branch_name: 'branch-B' },
      ]);
      store.tasks.set('TB', { task_id: 'TB', pr_url: 'https://github.com/o/r/pull/2' });

      // The epic ends: the settle writes the final panel and records it.
      await handler(completed('TB'));
      expect(panels()).toHaveLength(1);
      expect(panels()[0]).toContain(FINAL);
      const recorded = store.meta.status_comment_hash;
      expect(recorded).toEqual(expect.any(String));

      // A comment on A is answered by an iteration, whose change is re-stacked
      // onto B. The cascade re-opens the epic, which stamps the meta row, and
      // writes the panel itself: B is updating.
      await handler(completed('iter-1', { orchestration_sub_issue_id: 'A', orchestration_iteration: true }));
      expect(panels()).toHaveLength(2);
      expect(panels()[1]).toContain('— updating per');
      expect(store.meta.updated_at).toEqual(expect.any(String));
      expect(store.meta.status_comment_hash).toBe(recorded);

      // The re-stack of B ends. No row and no link has changed: the settle
      // renders the text of the first panel, and the comment shows another.
      await handler(completed('restack-1', { orchestration_sub_issue_id: 'B', restack_predecessor_sub_issue_id: 'A' }));
      expect(panels()).toHaveLength(3);
      expect(panels()[2]).toBe(panels()[0]);
    });

    test('a panel that was posted anew as another comment is edited, although its text is the recorded one', async () => {
      const store = orchestrationStore(lastChild);
      await handler(completed('TA'));
      expect(store.meta.status_comment_hash).toEqual(expect.any(String));
      // A retry on Linear deletes the comment of the panel, posts the panel as
      // a new one below its note and names that one on the meta row.
      store.meta.status_comment_id = 'panel-2';

      await handler(completed('TA'));
      expect(panels()).toHaveLength(2);
      expect(panels()[1]).toBe(panels()[0]);
      expect(upsertStatusCommentMock.mock.calls[1][3]).toBe('panel-2');
    });

    describe('settles that wrote the panel at the same time', () => {
      // With two texts (one settle read the rows while B was running, the other
      // ends the epic) nothing says whose edit the comment shows, so neither
      // hash may stand: the next settle writes the panel again. With one text
      // the comment shows it either way. A third settle that is still on its
      // way must meet what the two left, whatever it read.
      const IN_PROGRESS = '🔄 **ABCA orchestration** · 1/2 complete';
      const headings = () => panels().map((text) => text.split('\n')[0]);
      const twoChildren = () => orchestrationStore([
        { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'TA' },
        { sub_issue_id: 'B', child_status: 'released', child_task_id: 'TB' },
      ]);
      const row = (subIssueId: string, status: 'succeeded' | 'released' | 'blocked') => ({
        orchestration_id: 'orch_1',
        sub_issue_id: subIssueId,
        parent_issue_ref: 'PARENT',
        credentials_ref: 'WS',
        repo: 'o/r',
        depends_on: [],
        child_status: status,
        child_task_id: `T${subIssueId}`,
        created_at: '2026-06-09T12:00:00.000Z',
        updated_at: '2026-06-09T12:00:00.000Z',
      });
      /** Another settle, which read these rows and found nothing recorded. */
      const settleOf = (...rows: Array<ReturnType<typeof row>>) => refreshPanelAndSettle(
        'orch_1',
        rows,
        { credentials_ref: 'WS', parent_issue_ref: 'PARENT', status_comment_id: 'panel-1' },
        new Date().toISOString(),
      );
      const settleWithB = (status: 'succeeded' | 'released' | 'blocked') => settleOf(row('A', 'succeeded'), row('B', status));
      /** The next settles of the finished epic (a redelivery, the sweep): the first writes the final panel, once. */
      const finalPanelIsWrittenAgainOnce = async () => {
        const written = panels().length;
        await handler(completed('TB'));
        expect(panels()).toHaveLength(written + 1);
        expect(panels()[written]).toContain(FINAL);
        await handler(completed('TB'));
        expect(panels()).toHaveLength(written + 1);
      };

      test('the older text lands while the other settle moves the parent to its final state → the final panel is written again', async () => {
        // The settle that ends the epic records last, after the older text landed.
        twoChildren();
        transitionIssueStateMock.mockImplementationOnce(async () => {
          await settleWithB('released');
          return true;
        });

        await handler(completed('TB'));
        expect(headings()).toEqual([FINAL, IN_PROGRESS]);
        await finalPanelIsWrittenAgainOnce();
      });

      test('the edit of the older text is answered when the other settle has finished → the final panel is written again', async () => {
        // The settle of the older rows records last.
        twoChildren();
        upsertStatusCommentMock.mockImplementationOnce(async () => {
          await handler(completed('TB'));
          return 'panel-1';
        });

        await settleWithB('released');
        expect(headings()).toEqual([IN_PROGRESS, FINAL]); // in the order of the calls
        await finalPanelIsWrittenAgainOnce();
      });

      test('both wrote the same text → the next settle leaves the comment alone', async () => {
        // The sweep settles the finished epic in the moment in which the reconciler does.
        twoChildren();
        transitionIssueStateMock.mockImplementationOnce(async () => {
          await settleWithB('succeeded');
          return true;
        });

        await handler(completed('TB'));
        expect(headings()).toEqual([FINAL, FINAL]);

        await handler(completed('TB'));
        expect(panels()).toHaveLength(2);
      });

      test('three settles that found nothing recorded, the one that ends the epic records last → the final panel is written again', async () => {
        // The settle that ends the epic edits first. Two settles of older rows
        // edit after it, and the second of them finds the record of the first:
        // what it leaves in its place is not "nothing recorded".
        twoChildren();
        transitionIssueStateMock.mockImplementationOnce(async () => {
          await settleWithB('released');
          await settleWithB('blocked');
          return true;
        });

        await handler(completed('TB'));
        expect(headings()).toEqual([FINAL, IN_PROGRESS, IN_PROGRESS]);
        await finalPanelIsWrittenAgainOnce();
      });

      test('a settle that read the task records before a link landed edits last and records first → the link is written again', async () => {
        const link = { task_id: 'TA', pr_url: 'https://github.com/o/r/pull/7' };
        const store = orchestrationStore(lastChild);
        // The epic ends: the final panel, without a link, is written and recorded.
        await handler(completed('TA'));
        // The sweep read the meta row before that settle recorded its panel, and
        // the task records before the link landed: it found nothing recorded and
        // renders that text again. A second record of the task is settled
        // meanwhile, with the link. The sweep edits after that settle, and
        // records before it.
        store.tasks.set('TA', link);
        store.before(
          (cmd) => cmd._type === 'Update' && String(cmd.input.UpdateExpression).startsWith('SET status_comment_hash'),
          async () => {
            store.tasks.delete('TA');
            await settleOf(row('A', 'succeeded'));
            store.tasks.set('TA', link);
          },
        );
        await handler(completed('TA'));
        expect(panels().map((text) => text.includes(link.pr_url))).toEqual([false, true, false]);

        // The comment shows the panel without the link: the next settle writes the link again, once.
        await handler(completed('TA'));
        expect(panels()).toHaveLength(4);
        expect(panels()[3]).toBe(panels()[1]);
        await handler(completed('TA'));
        expect(panels()).toHaveLength(4);
      });
    });
  });
});

describe('orchestration-reconciler handler — the reason shown for a failed sub-issue', () => {
  // A retry keeps the id of the task that failed before. When the retry itself
  // is refused (budget used up, repository not onboarded), the row is failed
  // again and carries the reason of the refusal, next to that old task id.
  const REFUSED = "Couldn't start — a monthly budget is exhausted. Adjust the budget or wait for the next UTC "
    + 'month, then reply `@bgagent retry` on the epic to re-run.';
  beforeEach(() => {
    ddbSend.mockReset();
    createTaskCoreMock.mockReset().mockResolvedValue({
      statusCode: 201, body: JSON.stringify({ data: { task_id: 'T2', branch_name: 'branch-2' } }),
    });
    upsertStatusCommentMock.mockReset().mockResolvedValue('panel-1');
    transitionIssueStateMock.mockReset().mockResolvedValue(true);
    swapIssueReactionMock.mockReset().mockResolvedValue(true);
    revertIssueToNotStartedMock.mockReset().mockResolvedValue(true);
  });

  const event = (taskId: string, status: string) => ({
    Records: [taskRecord({ task_id: taskId, status, orchestration_id: 'orch_1' })],
  }) as never;
  const lastPanel = () => upsertStatusCommentMock.mock.calls.at(-1)![2] as string;

  test('after a retry that could not start, the panel says why, not how the earlier run failed', async () => {
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'failed', child_task_id: 'T1', failure_reason: REFUSED },
    ]);
    store.tasks.set('T1', { task_id: 'T1', build_passed: false });

    await handler(event('TA', 'COMPLETED')); // any settle of the finished epic: a late write, the sweep

    expect(lastPanel()).toContain('a monthly budget is exhausted');
    expect(lastPanel()).not.toContain('Build/tests failed');
  });

  test('a start that is refused in the pass that renders the panel is reported by that pass', async () => {
    // A ends and B, which a retry reset and which still names its earlier task,
    // is started by the same invocation. The budget is used up.
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'released', child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked', child_task_id: 'T1' },
    ]);
    store.tasks.set('T1', { task_id: 'T1', build_passed: false });
    createTaskCoreMock.mockResolvedValue({ statusCode: 429, body: '{"error":{"code":"BUDGET_EXCEEDED"}}' });

    await handler(event('TA', 'COMPLETED'));

    expect(store.row('B')).toMatchObject({ child_status: 'failed', child_task_id: 'T1', failure_reason: REFUSED });
    expect(lastPanel()).toContain('a monthly budget is exhausted');
    expect(lastPanel()).not.toContain('Build/tests failed');
  });

  test('a late event of the earlier task, processed while the retry is refused, shows the refusal', async () => {
    // The two events interleaved: the event of T1 reads the rows while B is
    // failed by T1; the retry then resets B, tries to start it and is refused;
    // only then the event writes its (unchanged) verdict and renders the panel.
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'succeeded', child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'failed', child_task_id: 'T1' },
    ]);
    store.tasks.set('T1', { task_id: 'T1', build_passed: false });
    store.before((cmd) => cmd._type === 'Update', () => { store.row('B').failure_reason = REFUSED; });

    await handler(event('T1', 'FAILED'));

    expect(store.row('B')).toMatchObject({ child_status: 'failed', child_task_id: 'T1', failure_reason: REFUSED });
    expect(lastPanel()).toContain('a monthly budget is exhausted');
    expect(lastPanel()).not.toContain('Build/tests failed');
  });

  test('after a later retry that did start and then failed, the panel says how that run failed', async () => {
    // The other order. B is waiting again (a second retry reset it) and still
    // carries the reason of the refused one. A ends, B starts as T2 and its
    // build fails: the reason of the refusal must not be what the panel shows.
    const store = orchestrationStore([
      { sub_issue_id: 'A', child_status: 'released', child_task_id: 'TA' },
      { sub_issue_id: 'B', depends_on: ['A'], child_status: 'blocked', child_task_id: 'T1', failure_reason: REFUSED },
    ]);
    store.tasks.set('T2', { task_id: 'T2', build_passed: false });

    await handler(event('TA', 'COMPLETED'));
    // The start took the reason of the refusal off the row.
    expect(store.row('B')).toMatchObject({ child_status: 'released', child_task_id: 'T2' });
    expect(store.row('B').failure_reason).toBeUndefined();
    await handler(event('T2', 'FAILED'));

    expect(store.status('B')).toBe('failed');
    expect(lastPanel()).toContain('Build/tests failed — see the build log in CloudWatch for task `T2`');
    expect(lastPanel()).not.toContain('a monthly budget is exhausted');
  });
});
