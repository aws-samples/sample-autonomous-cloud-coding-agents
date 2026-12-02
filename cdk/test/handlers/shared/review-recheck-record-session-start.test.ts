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
 * Re-check of PR #1113, finding 4762751927: the real `recordSessionStart` over a
 * one-row fake task table, and the finalize nit (the memory kernel is invoked
 * only for COMPLETED runs), with the real `finalizeTask`.
 */

const mockDdbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: (...a: unknown[]) => mockDdbSend(...a) })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  UpdateCommand: jest.fn((input: unknown) => ({ _type: 'Update', input })),
}));
jest.mock('@aws-sdk/client-s3', () => ({ S3Client: jest.fn(() => ({ send: jest.fn() })) }));
const mockLambdaSend = jest.fn();
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn(() => ({ send: (...a: unknown[]) => mockLambdaSend(...a) })),
  InvokeCommand: jest.fn((input: unknown) => ({ _type: 'Invoke', input })),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() };
jest.mock('../../../src/handlers/shared/logger', () => ({ logger: mockLogger }));

process.env.TASK_TABLE_NAME = 'Tasks';
process.env.TASK_EVENTS_TABLE_NAME = 'TaskEvents';
process.env.USER_CONCURRENCY_TABLE_NAME = 'Concurrency';
process.env.MEMORY_KERNEL_FUNCTION_NAME = 'kernel-fn';
process.env.MEMORY_ID = 'mem-1';

import { finalizeTask, recordSessionStart } from '../../../src/handlers/shared/orchestrator';
import { fakeTaskRow } from '../fake-task-row';

type Cmd = { _type: string; input: Record<string, any> };
let fake: ReturnType<typeof fakeTaskRow>;
/** Task events, kernel invokes and slot releases, in order. */
let trace: string[];

function route(cmd: Cmd): Promise<unknown> | undefined {
  if (cmd.input.TableName === 'TaskEvents') { trace.push(`event:${cmd.input.Item.event_type}`); return Promise.resolve({}); }
  if (cmd.input.TableName === 'Concurrency') { trace.push('decrement'); return Promise.resolve({}); }
  return undefined;
}

function install(initial: Record<string, unknown>): void {
  fake = fakeTaskRow({ task_id: 'T1', user_id: 'user-1', repo: 'org/repo', ...initial });
  trace = [];
  mockDdbSend.mockImplementation(async (cmd: Cmd) => route(cmd) ?? fake.send(cmd as never));
}

const A = {
  session_id: 'session-A',
  started_at: '2026-12-01T00:00:00Z',
  compute_type: 'agentcore',
  compute_metadata: { runtimeArn: 'arn:A' },
  agent_runtime_arn: 'arn:A',
};
const B = {
  session_id: 'session-B',
  started_at: '2026-12-02T00:00:00Z',
  compute_type: 'agentcore',
  compute_metadata: { runtimeArn: 'arn:B' },
  agent_runtime_arn: 'arn:B',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockLambdaSend.mockReset();
  mockLogger.child.mockReturnValue(mockLogger);
});

describe('recheck 4762751927: recordSessionStart on a one-row fake', () => {
  test.each([
    ['RUNNING', 'already_recorded'], ['AWAITING_APPROVAL', 'already_recorded'], ['FINALIZING', 'already_recorded'],
    ['COMPLETED', 'terminal'], ['FAILED', 'terminal'], ['CANCELLED', 'terminal'], ['TIMED_OUT', 'terminal'],
  ])('U1 a %s row naming session-A keeps it when session-B is recorded (%s)', async (status, expected) => {
    install({ status, ...A });
    const before = structuredClone(fake.row);

    const out = await recordSessionStart('T1', B);

    expect(out.outcome).toBe(expected);
    expect(fake.row).toEqual(before);
    expect(fake.row.session_id).toBe('session-A');
    expect(fake.writes()).toBe(0);
  });

  test.each(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'])('U2 a %s row with no session id is left alone', async status => {
    install({ status });
    const before = structuredClone(fake.row);

    const out = await recordSessionStart('T1', B);

    expect(out).toEqual({ outcome: 'terminal', status });
    expect(fake.row).toEqual(before);
    expect(fake.writes()).toBe(0);
  });

  test('U3 a HYDRATING row (the normal first start) records the session and moves to RUNNING', async () => {
    install({ status: 'HYDRATING' });

    const out = await recordSessionStart('T1', B);

    expect(out.outcome).toBe('transitioned');
    expect(fake.row).toMatchObject({ status: 'RUNNING', session_id: 'session-B', agent_runtime_arn: 'arn:B' });
  });

  test.each(['RUNNING', 'AWAITING_APPROVAL', 'FINALIZING'])(
    'U4 a %s row with no session id gets the session; its status and the agent\'s started_at are kept', async status => {
      install({ status, started_at: 'AGENT-TIME' });

      const out = await recordSessionStart('T1', B);

      expect(out.outcome).toBe('agent_started_first');
      expect(fake.row).toMatchObject({ status, session_id: 'session-B', started_at: 'AGENT-TIME' });
    });

  test('U5 an AWAITING_APPROVAL row with the same session id: the write is idempotent', async () => {
    install({ status: 'AWAITING_APPROVAL', ...B, started_at: 'FIRST' });

    const out = await recordSessionStart('T1', B);

    expect(out.outcome).toBe('agent_started_first');
    expect(fake.row).toMatchObject({ status: 'AWAITING_APPROVAL', session_id: 'session-B', started_at: 'FIRST' });
  });

  test('U6 two concurrent records on a HYDRATING row: one wins and the other is told, without a write', async () => {
    install({ status: 'HYDRATING' });

    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism -- two fixed calls
    const outs = await Promise.all([recordSessionStart('T1', A), recordSessionStart('T1', B)]);

    expect(outs.map(o => o.outcome)).toEqual(['transitioned', 'already_recorded']);
    expect(fake.row).toMatchObject({ status: 'RUNNING', session_id: 'session-A' });
    expect(fake.writes()).toBe(1);
  });

  test.each(['SUBMITTED', 'QUEUED'])('U7 a %s row (not started by the agent): the original failure stands, no write', async status => {
    install({ status });

    await expect(recordSessionStart('T1', B)).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(fake.writes()).toBe(0);
  });
});

describe('gap: recordSessionStart replaces a session id on a HYDRATING row', () => {
  // Intent ("a recorded session is never replaced") would require stored session-A and outcome already_recorded.
  // No writer was found that leaves a HYDRATING row naming a different session, so this is an observation.
  test('U8 a HYDRATING row that already names session-A is moved to RUNNING with session-B', async () => {
    install({ status: 'HYDRATING', ...A });

    const out = await recordSessionStart('T1', B);

    expect(out.outcome).toBe('transitioned');
    expect(fake.row).toMatchObject({ status: 'RUNNING', session_id: 'session-B' });
  });
});

/** A kernel that answers; each invoke is traced. */
function kernelAnswers(): void {
  mockLambdaSend.mockImplementation(async () => {
    trace.push('kernel-invoke');
    return { Payload: new TextEncoder().encode('{"status":"written"}') };
  });
}

describe('recheck nit: finalize invokes the kernel only for COMPLETED runs', () => {
  test.each([
    ['COMPLETED', ['kernel-invoke', 'event:task_completed', 'decrement']],
    ['FAILED', ['event:task_failed', 'decrement']],
    ['CANCELLED', ['event:task_cancelled', 'decrement']],
    ['TIMED_OUT', ['event:task_timed_out', 'decrement']],
  ])('F1 a %s row: kernel, terminal event and one slot release, in order', async (status, expected) => {
    install({ status });
    kernelAnswers();

    await finalizeTask('T1', { attempts: 3 }, 'user-1');

    expect(trace).toEqual(expected);
  });

  test.each(['FAILED', 'CANCELLED', 'TIMED_OUT'])('F2 a %s row with a kernel that never answers: finalize does not wait on it', async status => {
    install({ status });
    mockLambdaSend.mockImplementation(() => new Promise(() => {}));

    const started = Date.now();
    await finalizeTask('T1', { attempts: 3 }, 'user-1');

    expect(Date.now() - started).toBeLessThan(500);
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(trace).toEqual([`event:task_${status.toLowerCase()}`, 'decrement']);
  });

  test.each([
    ['RUNNING', 'TIMED_OUT', 'event:task_timed_out'],
    ['AWAITING_APPROVAL', 'FAILED', 'event:task_failed'],
    ['HYDRATING', 'FAILED', 'event:task_failed'],
  ])('F3 a %s row at the end of the poll window ends as %s with no kernel call and one slot release', async (status, ended, event) => {
    install({ status });
    kernelAnswers();

    await finalizeTask('T1', { attempts: 3 }, 'user-1');

    expect(fake.row.status).toBe(ended);
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(trace).toEqual([event, 'decrement']);
  });

  test('F5 a COMPLETED row with a kernel that throws: the event and the slot release still happen', async () => {
    install({ status: 'COMPLETED' });
    mockLambdaSend.mockRejectedValue(new Error('kernel down'));

    await finalizeTask('T1', { attempts: 3 }, 'user-1');

    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(trace).toEqual(['event:task_completed', 'decrement']);
  });
});

describe('gap: a run that completes while finalize takes the stale-heartbeat path gets no kernel write', () => {
  // Intent ("the kernel is invoked at finalize for COMPLETED runs") would require one kernel invoke before task_completed.
  test('F4 RUNNING with an unhealthy session, the agent writes COMPLETED first: task_completed and one release, kernel not invoked', async () => {
    install({ status: 'RUNNING' });
    kernelAnswers();
    mockDdbSend.mockImplementation(async (cmd: Cmd) => {
      const routed = route(cmd);
      if (routed) return routed;
      if (cmd._type === 'Update') fake.row.status = 'COMPLETED'; // the agent wins just before finalize's transition
      return fake.send(cmd as never);
    });

    await finalizeTask('T1', { attempts: 3, sessionUnhealthy: true }, 'user-1');

    expect(fake.row.status).toBe('COMPLETED');
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(trace).toEqual(['event:task_completed', 'decrement']);
  });
});
