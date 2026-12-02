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
 * Re-check of PR #1113, finding 4762751927: the orchestrate-task handler's
 * start-session step over a one-row fake task table, with the real `loadTask`,
 * `transitionTask`, `recordSessionStart`, `failTask`, `finalizeTask` and
 * `emitTaskEvent`. Only admission, hydration, the blueprint and the compute
 * strategy are stubbed. AgentCore backend.
 */

jest.mock('@aws/durable-execution-sdk-js', () => ({
  ...jest.requireActual('@aws/durable-execution-sdk-js'),
  withDurableExecution: (fn: unknown) => fn,
}));
jest.mock('../../src/handlers/shared/linear-feedback', () => ({ postIssueComment: jest.fn() }));
jest.mock('../../src/handlers/shared/jira-feedback', () => ({ reportIssueFailure: jest.fn() }));
const mockDdbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: (...a: unknown[]) => mockDdbSend(...a) }) },
  GetCommand: function GetCommand(input: unknown) { return { _type: 'Get', input }; },
  UpdateCommand: function UpdateCommand(input: unknown) { return { _type: 'Update', input }; },
  PutCommand: function PutCommand(input: unknown) { return { _type: 'Put', input }; },
  QueryCommand: function QueryCommand(input: unknown) { return { _type: 'Query', input }; },
  DeleteCommand: function DeleteCommand(input: unknown) { return { _type: 'Delete', input }; },
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() };
jest.mock('../../src/handlers/shared/logger', () => ({ logger: mockLogger }));
const mockAdmissionControl = jest.fn();
const mockHydrateAndTransition = jest.fn();
const mockLoadBlueprintConfig = jest.fn();
jest.mock('../../src/handlers/shared/orchestrator', () => ({
  ...jest.requireActual('../../src/handlers/shared/orchestrator'),
  admissionControl: (...a: unknown[]) => mockAdmissionControl(...a),
  hydrateAndTransition: (...a: unknown[]) => mockHydrateAndTransition(...a),
  loadBlueprintConfig: (...a: unknown[]) => mockLoadBlueprintConfig(...a),
}));
jest.mock('../../src/handlers/shared/preflight', () => ({
  runPreflightChecks: async () => ({ passed: true, checks: {} }),
}));
const mockStartSession = jest.fn();
const mockStopSession = jest.fn();
jest.mock('../../src/handlers/shared/compute-strategy', () => ({
  resolveComputeStrategy: () => ({
    startSession: (...a: unknown[]) => mockStartSession(...a),
    pollSession: jest.fn(),
    stopSession: (...a: unknown[]) => mockStopSession(...a),
  }),
}));
jest.mock('../../src/handlers/shared/strategies/ecs-strategy', () => ({ deleteEcsPayload: jest.fn() }));
jest.mock('../../src/handlers/shared/strategies/lambda-microvm-strategy', () => ({ deleteMicrovmPayload: jest.fn() }));

process.env.TASK_TABLE_NAME = 'Tasks';
process.env.TASK_EVENTS_TABLE_NAME = 'TaskEvents';
process.env.USER_CONCURRENCY_TABLE_NAME = 'Concurrency';
process.env.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME = 'LinearWorkspaceRegistry';
process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME = 'JiraWorkspaceRegistry';

import { retryPresets, type DurableExecutionHandler } from '@aws/durable-execution-sdk-js';
import { handler as exportedHandler } from '../../src/handlers/orchestrate-task';
import { fakeTaskRow } from './fake-task-row';

const handler = exportedHandler as unknown as DurableExecutionHandler<{ task_id: string }, void>;
const RUNTIME_ARN = 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/test';
const S1 = { sessionId: 'session-1', strategyType: 'agentcore', runtimeArn: RUNTIME_ARN };
const S2 = { sessionId: 'session-2', strategyType: 'agentcore', runtimeArn: RUNTIME_ARN };
/** The row as another run of the step leaves it after recording session-1. */
const NAMES_S1 = {
  status: 'RUNNING',
  session_id: 'session-1',
  compute_type: 'agentcore',
  compute_metadata: { runtimeArn: RUNTIME_ARN },
  agent_runtime_arn: RUNTIME_ARN,
};

type Cmd = { _type: string; input: Record<string, any> };
let fake: ReturnType<typeof fakeTaskRow>;
let events: string[];
/** Releases of the user's concurrency slot. */
let decrements: number;
/** Runs before / after each command on the task table; may throw to fail the call. */
let beforeTaskCmd: (cmd: Cmd) => void;
let afterTaskCmd: (cmd: Cmd) => void;
let startAttempts: number;
let stepErrors: string[];

beforeEach(() => {
  jest.resetAllMocks();
  mockLogger.child.mockReturnValue(mockLogger);
  fake = fakeTaskRow({ task_id: 'TASK001', user_id: 'user-1', repo: 'org/repo', status: 'SUBMITTED' });
  events = [];
  decrements = 0;
  startAttempts = 0;
  stepErrors = [];
  beforeTaskCmd = () => {};
  afterTaskCmd = () => {};
  mockDdbSend.mockImplementation(async (cmd: Cmd) => {
    if (cmd.input.TableName === 'TaskEvents') { events.push(cmd.input.Item.event_type); return {}; }
    if (cmd.input.TableName === 'Concurrency') { decrements++; return {}; }
    if (cmd.input.TableName !== 'Tasks') throw new Error(`unexpected table ${cmd.input.TableName}`);
    beforeTaskCmd(cmd);
    const out = await fake.send(cmd as never);
    afterTaskCmd(cmd);
    return out;
  });
  mockLoadBlueprintConfig.mockResolvedValue({ compute_type: 'agentcore', runtime_arn: RUNTIME_ARN });
  mockAdmissionControl.mockResolvedValue(true);
  mockHydrateAndTransition.mockImplementation(async () => {
    fake.row.status = 'HYDRATING';
    return { repo_url: 'org/repo', task_id: 'TASK001' };
  });
  mockStartSession.mockResolvedValueOnce(S1).mockResolvedValueOnce(S2).mockResolvedValue({ ...S1, sessionId: 'session-3' });
});

/**
 * Runs the handler. `replay`: start-session runs to its end, its result is
 * lost, and it runs again. `concurrent`: two runs of the step at once.
 * `agentEnds`: the status the agent leaves a still-active task in during the
 * wait, or null when it writes none.
 */
async function run(mode: 'once' | 'replay' | 'concurrent' = 'once', agentEnds: string | null = 'COMPLETED') {
  const results: Record<string, unknown> = {};
  const step = async (name: string, fn: () => Promise<unknown>, opts?: { retryStrategy?: typeof retryPresets.default }) => {
    for (let attempt = 1; ; attempt++) {
      try {
        if (name === 'start-session') startAttempts++;
        return await fn();
      } catch (err) {
        stepErrors.push(`${name}#${attempt}: ${(err as Error).message}`);
        if (!(opts?.retryStrategy ?? retryPresets.default)(err as Error, attempt).shouldRetry) throw err;
      }
    }
  };
  const ctx = {
    step: async (name: string, fn: () => Promise<unknown>, opts?: { retryStrategy?: typeof retryPresets.default }) => {
      if (name === 'start-session' && mode === 'replay') await fn();
      if (name === 'start-session' && mode === 'concurrent') {
        // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism -- two fixed calls
        const [first, second] = await Promise.all([fn(), fn()]);
        results['start-session-first'] = first;
        results[name] = second;
        return second;
      }
      results[name] = await step(name, fn, opts);
      return results[name];
    },
    waitForCondition: async () => {
      if (agentEnds && ['RUNNING', 'AWAITING_APPROVAL', 'FINALIZING'].includes(String(fake.row.status))) fake.row.status = agentEnds;
      return { attempts: 1, lastStatus: fake.row.status };
    },
  };
  const [outcome] = await Promise.allSettled([handler({ task_id: 'TASK001' }, ctx as never)]);
  const sessionOf = (value: unknown): string | null | undefined =>
    (value === undefined ? undefined : (value as { sessionId?: string } | null)?.sessionId ?? null);
  return {
    handler: outcome.status === 'fulfilled' ? 'fulfilled' : `rejected: ${(outcome.reason as Error).message}`,
    /** The session id the step returned; null when it returned null; undefined when it never returned. */
    startResult: sessionOf(results['start-session']),
    firstStartResult: sessionOf(results['start-session-first']),
    starts: mockStartSession.mock.calls.length,
    stops: mockStopSession.mock.calls.map(call => call[0].sessionId as string),
    status: fake.row.status,
    sessionId: fake.row.session_id,
    events,
    decrements,
    startAttempts,
    stepErrors,
  };
}

describe('recheck 4762751927: start-session step', () => {
  test('H1 the normal first start on a HYDRATING row records the session and finalizes once', async () => {
    const s = await run('once');

    expect(s).toMatchObject({
      handler: 'fulfilled', startResult: 'session-1', starts: 1, stops: [], status: 'COMPLETED', sessionId: 'session-1', decrements: 1,
    });
    expect(s.events).toEqual(['session_started', 'task_completed']);
  });

  test('H2 a replay after the write committed starts no second session', async () => {
    const s = await run('replay');

    expect(s).toMatchObject({
      handler: 'fulfilled', startResult: 'session-1', starts: 1, stops: [], status: 'COMPLETED', sessionId: 'session-1', decrements: 1,
    });
    expect(s.events).toEqual(['session_started', 'task_completed']);
  });

  test('H2b a replay when the row is AWAITING_APPROVAL with the same session id reuses it', async () => {
    afterTaskCmd = cmd => { if (cmd._type === 'Update' && fake.row.status === 'RUNNING') fake.row.status = 'AWAITING_APPROVAL'; };

    const s = await run('replay', null);

    // No agent ends the task here, so finalize closes the approval wait as FAILED.
    expect(s).toMatchObject({
      handler: 'fulfilled', startResult: 'session-1', starts: 1, stops: [], status: 'FAILED', sessionId: 'session-1', decrements: 1,
    });
  });

  test('H3 two runs of the step at once: the loser stops its own session and both go on with the recorded one', async () => {
    const s = await run('concurrent');

    expect(s).toMatchObject({
      handler: 'fulfilled',
      starts: 2,
      stops: ['session-2'],
      sessionId: 'session-1',
      startResult: 'session-1',
      firstStartResult: 'session-1',
      decrements: 1,
    });
    expect(s.events).toEqual(['session_started', 'task_completed']);
  });

  test('H4 a lost race where stopping the duplicate throws: the recorded session is kept and the task goes on', async () => {
    mockStartSession.mockReset();
    mockStartSession.mockImplementation(async () => { Object.assign(fake.row, NAMES_S1); return S2; });
    mockStopSession.mockRejectedValue(new Error('AccessDenied'));

    const s = await run('once');

    expect(s).toMatchObject({
      handler: 'fulfilled', startResult: 'session-1', starts: 1, stops: ['session-2'], status: 'COMPLETED', sessionId: 'session-1', decrements: 1,
    });
    expect(mockLogger.warn).toHaveBeenCalledWith('Could not stop the duplicate session', expect.objectContaining({ session_id: 'session-2' }));
  });

  test('H5 a task cancelled during the start, where stopping the session throws: finalized once, nothing recorded', async () => {
    mockStartSession.mockReset();
    mockStartSession.mockImplementation(async () => { fake.row.status = 'CANCELLED'; return S1; });
    mockStopSession.mockRejectedValue(new Error('AccessDenied'));

    const s = await run('once');

    expect(s).toMatchObject({ handler: 'fulfilled', startResult: null, starts: 1, stops: ['session-1'], status: 'CANCELLED', decrements: 1 });
    expect(s.sessionId).toBeUndefined();
    expect(s.events).toEqual(['task_cancelled']);
  });

  test.each(['CANCELLED', 'COMPLETED', 'FAILED'])(
    'H7 the row names another session and is %s: this run\'s session is stopped, the row kept, one terminal event', async status => {
      mockStartSession.mockReset();
      mockStartSession.mockImplementation(async () => { Object.assign(fake.row, NAMES_S1, { status }); return S2; });

      const s = await run('once');

      expect(s).toMatchObject({
        handler: 'fulfilled', startResult: null, starts: 1, stops: ['session-2'], status, sessionId: 'session-1', decrements: 1,
      });
      expect(s.events).toEqual([`task_${status.toLowerCase()}`]);
    });

  test('H6c the HYDRATING to RUNNING write commits but its response is lost: the retry reuses the recorded session', async () => {
    let lost = false;
    afterTaskCmd = cmd => {
      if (cmd._type === 'Update' && fake.row.status === 'RUNNING' && !lost) {
        lost = true;
        throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
      }
    };

    const s = await run('once');

    expect(s).toMatchObject({
      handler: 'fulfilled',
      startResult: 'session-1',
      starts: 1,
      stops: [],
      status: 'COMPLETED',
      sessionId: 'session-1',
      decrements: 1,
      startAttempts: 2,
    });
    // As it is today: the reuse path emits no session_started, so this task's stream has none.
    expect(s.events).toEqual(['task_completed']);
  });

  test('H10 after a replay exactly one session is alive and the row names it, so a cancel can reach it', async () => {
    const s = await run('replay', null);

    expect(s.starts - s.stops.length).toBe(1);
    expect(s.sessionId).toBe('session-1');
    expect(s.decrements).toBe(1);
  });
});

describe('gap: a session this run started is left running when settling the start fails', () => {
  // Intent ("stops a session it started when the row names another one") would require stops = ['session-2'].
  test('H6 a lost race where the row read that settles it fails: session-2 is never stopped and no row names it', async () => {
    mockStartSession.mockReset();
    mockStartSession
      .mockImplementationOnce(async () => { Object.assign(fake.row, NAMES_S1); return S2; })
      .mockResolvedValue({ ...S1, sessionId: 'session-3' });
    let updates = 0;
    let failed = false;
    beforeTaskCmd = cmd => {
      if (cmd._type === 'Update') updates++;
      // The read that follows recordSessionStart's two conditional failures.
      if (cmd._type === 'Get' && updates >= 2 && !failed) {
        failed = true;
        throw Object.assign(new Error('read throttled'), { name: 'ThrottlingException' });
      }
    };

    const s = await run('once');

    expect(s).toMatchObject({
      handler: 'fulfilled', startResult: 'session-1', starts: 1, status: 'COMPLETED', sessionId: 'session-1', decrements: 1, startAttempts: 2,
    });
    expect(s.stepErrors).toEqual(['start-session#1: read throttled']);
    expect(s.stops).toEqual([]); // flip to ['session-2'] with the fix
  });

  // Intent ("a replay starts no second session") would require starts = 1, or session-1 stopped before the retry starts another.
  // The handler's own comment lists this window for ECS and AgentCore as a follow-up; it was there before this PR.
  test('H6b the agent moved the task to RUNNING first and the record write fails uncommitted: a second session is started', async () => {
    mockStartSession.mockReset();
    mockStartSession.mockImplementationOnce(async () => { fake.row.status = 'RUNNING'; return S1; }).mockResolvedValue(S2);
    let updates = 0;
    beforeTaskCmd = cmd => {
      if (cmd._type === 'Update' && ++updates === 2) throw Object.assign(new Error('write throttled'), { name: 'ThrottlingException' });
    };

    const s = await run('once');

    expect(s).toMatchObject({ handler: 'fulfilled', startResult: 'session-2', sessionId: 'session-2', decrements: 1, startAttempts: 2 });
    expect(s.starts).toBe(2); // flip to 1 with the fix
    expect(s.stops).toEqual([]); // session-1 keeps running, and the row no longer names it
  });
});

describe('gap: a task cancelled during hydration is never finalized by its execution', () => {
  // Intent ("the task is finalized and its slot released") would require a fulfilled handler, task_cancelled and decrements = 1.
  // The pre-start throw was there before this PR.
  test('H9 terminal at the pre-start read: no session, the step fails on every retry, no finalize and no slot release', async () => {
    mockHydrateAndTransition.mockImplementation(async () => {
      fake.row.status = 'CANCELLED';
      return { repo_url: 'org/repo', task_id: 'TASK001' };
    });

    const s = await run('once');

    expect(s.starts).toBe(0);
    expect(s.status).toBe('CANCELLED');
    expect(s.handler).toBe('rejected: Task is CANCELLED, no session started');
    expect(s.startAttempts).toBeGreaterThan(1);
    expect(s.events).toEqual([]);
    expect(s.decrements).toBe(0); // flip to 1 with the fix
  });
});
