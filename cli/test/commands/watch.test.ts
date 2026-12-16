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

import { ApiClient } from '../../src/api-client';
import {
  _getSessionRetries,
  _resetSessionRetries,
  formatTerminalMessage,
  makeWatchCommand,
  nextCadence,
  renderEvent,
} from '../../src/commands/watch';
import { loadConfig as loadConfigMocked } from '../../src/config';
import { ApiError, CliError } from '../../src/errors';
import { transientRetryDelayMs } from '../../src/retry';
import { TaskEvent } from '../../src/types';

jest.mock('../../src/api-client');

// Config is mocked per-test.
jest.mock('../../src/config', () => ({
  loadConfig: jest.fn(),
}));

// Auth token fetch is stubbed — the real getAuthToken loads config + credentials.
jest.mock('../../src/auth', () => ({
  getAuthToken: jest.fn().mockResolvedValue('test-id-token'),
}));

const loadConfig = loadConfigMocked as jest.MockedFunction<typeof loadConfigMocked>;

/** Default config for polling tests. */
const CONFIG_POLLING = {
  api_url: 'https://api.example.com',
  region: 'us-east-1',
  user_pool_id: 'us-east-1_test',
  client_id: 'test-client-id',
};

// Helper to create a TaskEvent
function makeEvent(overrides: Partial<TaskEvent> & { event_type: string }): TaskEvent {
  const { event_id, event_type, timestamp, metadata, ...rest } = overrides;
  return {
    event_id: event_id ?? 'evt-001',
    event_type,
    timestamp: timestamp ?? '2026-04-16T12:00:00Z',
    metadata: metadata ?? {},
    ...rest,
  } as TaskEvent;
}

// ---------------------------------------------------------------------------
// renderEvent — formatting
// ---------------------------------------------------------------------------

describe('renderEvent', () => {
  test('renders agent_turn', () => {
    const event = makeEvent({
      event_type: 'agent_turn',
      metadata: { turn: 1, model: 'claude-4', tool_calls_count: 2, thinking_preview: 'hmm', text_preview: 'hello' },
    });
    const output = renderEvent(event);
    expect(output).toContain('Turn #1');
    expect(output).toContain('claude-4');
    expect(output).toContain('2 tool calls');
    expect(output).toContain('Thinking: hmm');
    expect(output).toContain('Text: hello');
  });

  test('renders agent_tool_call', () => {
    const event = makeEvent({
      event_type: 'agent_tool_call',
      metadata: { tool_name: 'Bash', tool_input_preview: 'ls -la', turn: 1 },
    });
    const output = renderEvent(event);
    expect(output).toContain('▶ Bash');
    expect(output).toContain('ls -la');
  });

  test('renders agent_tool_result', () => {
    const event = makeEvent({
      event_type: 'agent_tool_result',
      metadata: { tool_name: 'Bash', is_error: true, content_preview: 'not found', turn: 1 },
    });
    const output = renderEvent(event);
    expect(output).toContain('◀ Bash');
    expect(output).toContain('[ERROR]');
    expect(output).toContain('not found');
  });

  test('renders agent_tool_result without error flag', () => {
    const event = makeEvent({
      event_type: 'agent_tool_result',
      metadata: { tool_name: 'Bash', is_error: false, content_preview: 'ok', turn: 1 },
    });
    const output = renderEvent(event);
    expect(output).not.toContain('[ERROR]');
  });

  test('renders agent_milestone', () => {
    const event = makeEvent({
      event_type: 'agent_milestone',
      metadata: { milestone: 'repo_setup_complete', details: 'branch=main' },
    });
    const output = renderEvent(event);
    expect(output).toContain('★ repo_setup_complete');
    expect(output).toContain('branch=main');
  });

  test('renders approval milestone metadata when details is absent', () => {
    const event = makeEvent({
      event_type: 'agent_milestone',
      metadata: {
        milestone: 'approval_requested',
        severity: 'high',
        request_id: 'req-abc',
        timeout_s: 300,
        matching_rule_ids: ['rule-1', 'rule-2'],
        scope: 'this_call',
      },
    });
    const output = renderEvent(event);
    expect(output).toContain('★ approval_requested');
    expect(output).toContain('[sev=high]');
    expect(output).toContain('request_id=req-abc');
    expect(output).toContain('timeout=300s');
    expect(output).toContain('rules=rule-1,rule-2');
    expect(output).toContain('scope=this_call');
  });

  test('renders policy_decision milestone metadata', () => {
    const event = makeEvent({
      event_type: 'agent_milestone',
      metadata: {
        milestone: 'policy_decision',
        severity: 'medium',
        matching_rule_ids: ['deny-net'],
      },
    });
    const output = renderEvent(event);
    expect(output).toContain('★ policy_decision');
    expect(output).toContain('[sev=medium]');
    expect(output).toContain('rules=deny-net');
  });

  test('falls back to a compact JSON dump for unrecognized milestone metadata', () => {
    const event = makeEvent({
      event_type: 'agent_milestone',
      metadata: { milestone: 'custom_phase', phase: 7, note: 'halfway' },
    });
    const output = renderEvent(event);
    expect(output).toContain('★ custom_phase');
    expect(output).toContain('"phase":7');
    expect(output).toContain('"note":"halfway"');
    // ``milestone`` is already rendered in the prefix — not duplicated in the dump.
    expect(output).not.toContain('"milestone"');
  });

  test('renders a bare milestone with no metadata', () => {
    const event = makeEvent({
      event_type: 'agent_milestone',
      metadata: { milestone: 'started' },
    });
    const output = renderEvent(event);
    expect(output).toContain('★ started');
    expect(output).not.toContain('{');
  });

  test('renders agent_cost_update', () => {
    const event = makeEvent({
      event_type: 'agent_cost_update',
      metadata: { cost_usd: 0.0512, input_tokens: 1000, output_tokens: 500, turn: 5 },
    });
    const output = renderEvent(event);
    expect(output).toContain('$0.0512');
    expect(output).toContain('1000 in');
    expect(output).toContain('500 out');
  });

  test('renders agent_error', () => {
    const event = makeEvent({
      event_type: 'agent_error',
      metadata: { error_type: 'RuntimeError', message_preview: 'something broke' },
    });
    const output = renderEvent(event);
    expect(output).toContain('✖ RuntimeError');
    expect(output).toContain('something broke');
  });

  test('renders agent_blocked with kind, resource, and remediation hint', () => {
    const event = makeEvent({
      event_type: 'agent_blocked',
      metadata: {
        kind: 'egress_denied',
        detail: 'connection to registry.npmjs.org refused',
        remediation_hint: 'allowlist registry.npmjs.org in DNS Firewall',
        retryable: false,
        resource: 'registry.npmjs.org',
      },
    });
    const output = renderEvent(event);
    expect(output).toContain('⛔ BLOCKED (egress_denied)');
    expect(output).toContain('[registry.npmjs.org]');
    expect(output).toContain('connection to registry.npmjs.org refused');
    expect(output).toContain('↳ allowlist registry.npmjs.org in DNS Firewall');
  });

  test('renders agent_blocked without a resource', () => {
    const event = makeEvent({
      event_type: 'agent_blocked',
      metadata: {
        kind: 'policy_fail_closed',
        detail: 'Cedar engine unavailable',
        remediation_hint: 'check policy engine health',
        retryable: false,
      },
    });
    const output = renderEvent(event);
    expect(output).toContain('⛔ BLOCKED (policy_fail_closed)');
    expect(output).not.toContain('[undefined]');
  });

  test('renders unknown event type with JSON metadata', () => {
    const event = makeEvent({
      event_type: 'custom_event',
      metadata: { foo: 'bar' },
    });
    const output = renderEvent(event);
    expect(output).toContain('custom_event');
    expect(output).toContain('"foo"');
  });

  test('renders agent_turn with 1 tool call (singular)', () => {
    const event = makeEvent({
      event_type: 'agent_turn',
      metadata: { turn: 1, model: 'claude-4', tool_calls_count: 1 },
    });
    const output = renderEvent(event);
    expect(output).toContain('1 tool call)');
    expect(output).not.toContain('1 tool calls');
  });
});

// ---------------------------------------------------------------------------
// watch command — polling path
// ---------------------------------------------------------------------------

describe('watch command — polling', () => {
  let consoleSpy: jest.SpiedFunction<typeof console.log>;
  let stderrSpy: jest.SpiedFunction<typeof process.stderr.write>;
  const mockGetTaskEvents = jest.fn();
  const mockGetTask = jest.fn();
  const catchUpEvents = jest.fn();

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockGetTaskEvents.mockReset();
    mockGetTask.mockReset();
    catchUpEvents.mockReset().mockResolvedValue([]);
    loadConfig.mockReset();
    loadConfig.mockReturnValue(CONFIG_POLLING);
    process.exitCode = undefined;
    // L3 item 5: module-level retry counter is process-lived; reset between
    // tests so the flap warn fires deterministically in the dedicated test.
    _resetSessionRetries();

    (ApiClient as jest.MockedClass<typeof ApiClient>).mockImplementation(() => ({
      createTask: jest.fn(),
      listTasks: jest.fn(),
      getTask: mockGetTask,
      cancelTask: jest.fn(),
      getTaskEvents: mockGetTaskEvents,
      catchUpEvents,
      createWebhook: jest.fn(),
      listWebhooks: jest.fn(),
      revokeWebhook: jest.fn(),
    }) as unknown as ApiClient);
  });

  afterEach(() => {
    // beforeEach resets exitCode between tests, but only afterEach saves
    // the LAST test's value (130 from the SIGINT test) from leaking into
    // the Jest worker's own exit status — green assertions, exit 130.
    process.exitCode = undefined;
    consoleSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  // Shown red: rethrew the interrupted page read (seeded locally on 007745f6, 2026-12-16)
  test.each(['SIGINT', 'SIGTERM'] as const)('%s while paging a terminal task exits 130', async signal => {
    mockGetTaskEvents.mockResolvedValue({ data: [makeEvent({ event_type: 'task_created' })], pagination: { has_more: true, next_token: 'next' } });
    mockGetTask.mockResolvedValue({ status: 'COMPLETED' });
    catchUpEvents.mockImplementation(async (_taskId, _cursor, opts: { signal: AbortSignal }) => {
      process.emit(signal);
      opts.signal.throwIfAborted();
    });
    await makeWatchCommand().parseAsync(['node', 'test', 'task-interrupted', '--output', 'json']);
    expect(process.exitCode).toBe(130);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  // Shown red: treated any error after a signal as an interrupt (seeded locally on 007745f6, 2026-12-16)
  test('an authorization failure during terminal paging still propagates when interrupted', async () => {
    mockGetTaskEvents.mockResolvedValue({ data: [makeEvent({ event_type: 'task_created' })], pagination: { has_more: true, next_token: 'next' } });
    mockGetTask.mockResolvedValue({ status: 'COMPLETED' });
    catchUpEvents.mockImplementation(async () => {
      process.emit('SIGINT');
      throw new ApiError(401, 'UNAUTHORIZED', 'token expired', 'request');
    });
    await expect(makeWatchCommand().parseAsync(['node', 'test', 'task-interrupted'])).rejects.toThrow('token expired');
    expect(process.exitCode).not.toBe(130);
  });

  test('polls events and exits on terminal state', async () => {
    const events = [
      makeEvent({ event_id: 'evt-001', event_type: 'agent_milestone', metadata: { milestone: 'start', details: '' } }),
    ];

    mockGetTaskEvents.mockResolvedValue({
      data: events,
      pagination: { next_token: null, has_more: false },
    });
    mockGetTask.mockResolvedValue({ status: 'COMPLETED' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-1']);

    expect(mockGetTaskEvents).toHaveBeenCalledWith('task-1', expect.objectContaining({ limit: 100 }));
    expect(mockGetTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ signal: expect.anything() }));
    expect(process.exitCode).toBe(0);
  });

  test('sets exit code 1 for FAILED task', async () => {
    mockGetTaskEvents.mockResolvedValue({
      data: [],
      pagination: { next_token: null, has_more: false },
    });
    mockGetTask.mockResolvedValue({ status: 'FAILED' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-2']);

    expect(process.exitCode).toBe(1);
  });

  test('does not re-display already seen events', async () => {
    // Snapshot returns 2 events + status=RUNNING; polling then catches up
    // with exactly the 1 new event past the cursor, then COMPLETED.
    const snapshotEvents = [
      makeEvent({ event_id: 'evt-001', event_type: 'agent_milestone', metadata: { milestone: 'repo_setup', details: '' } }),
      makeEvent({ event_id: 'evt-002', event_type: 'agent_turn', metadata: { turn: 1, model: 'c4', tool_calls_count: 0 } }),
    ];
    const newEvent = makeEvent({
      event_id: 'evt-003',
      event_type: 'agent_milestone',
      metadata: { milestone: 'done', details: '' },
    });

    mockGetTaskEvents.mockResolvedValue({
      data: snapshotEvents,
      pagination: { next_token: null, has_more: false },
    });

    const mockCatchUpEvents = jest.fn().mockResolvedValue([newEvent]);
    (ApiClient as jest.MockedClass<typeof ApiClient>).mockImplementation(() => ({
      createTask: jest.fn(),
      listTasks: jest.fn(),
      getTask: mockGetTask,
      cancelTask: jest.fn(),
      getTaskEvents: mockGetTaskEvents,
      catchUpEvents: mockCatchUpEvents,
      createWebhook: jest.fn(),
      listWebhooks: jest.fn(),
      revokeWebhook: jest.fn(),
    }) as unknown as ApiClient);

    let taskPollCount = 0;
    mockGetTask.mockImplementation(async () => {
      taskPollCount++;
      return { status: taskPollCount >= 2 ? 'COMPLETED' : 'RUNNING' };
    });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-dedup']);

    // Snapshot prints 2, catchUp returns 1 → 3 total console.log calls.
    expect(consoleSpy.mock.calls.length).toBe(3);
    // catchUp must be called with the snapshot's last event_id as the cursor.
    // Chunk H added a ``{signal}`` trailing arg for Ctrl+C propagation.
    expect(mockCatchUpEvents).toHaveBeenCalledWith(
      'task-dedup',
      'evt-002',
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  test('polling drains all events past the 100-item page limit (regression: BLOCKER silent-stall)', async () => {
    // Snapshot returns the first 100 events; server reports has_more=true.
    // Polling must call catchUpEvents(taskId, 'evt-100'), which drains the
    // tail. Regression guard for the silent-stall bug where watch passed
    // {limit: 100} with no after-cursor and the server replayed the same
    // oldest 100 events forever.
    const snapshotEvents = Array.from({ length: 100 }, (_, i) =>
      makeEvent({
        event_id: `evt-${String(i + 1).padStart(3, '0')}`,
        event_type: 'agent_milestone',
        metadata: { milestone: `m${i + 1}`, details: '' },
      }),
    );
    const tailEvents = Array.from({ length: 50 }, (_, i) =>
      makeEvent({
        event_id: `evt-${String(i + 101).padStart(3, '0')}`,
        event_type: 'agent_milestone',
        metadata: { milestone: `m${i + 101}`, details: '' },
      }),
    );

    mockGetTaskEvents.mockResolvedValue({
      data: snapshotEvents,
      pagination: { next_token: 'token-after-100', has_more: true },
    });

    const mockCatchUpEvents = jest.fn().mockResolvedValue(tailEvents);
    (ApiClient as jest.MockedClass<typeof ApiClient>).mockImplementation(() => ({
      createTask: jest.fn(),
      listTasks: jest.fn(),
      getTask: mockGetTask,
      cancelTask: jest.fn(),
      getTaskEvents: mockGetTaskEvents,
      catchUpEvents: mockCatchUpEvents,
      createWebhook: jest.fn(),
      listWebhooks: jest.fn(),
      revokeWebhook: jest.fn(),
    }) as unknown as ApiClient);

    let taskPollCount = 0;
    mockGetTask.mockImplementation(async () => {
      taskPollCount++;
      return { status: taskPollCount >= 2 ? 'COMPLETED' : 'RUNNING' };
    });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-big']);

    // Snapshot prints 100 events, catchUp returns the 50-event tail.
    expect(consoleSpy.mock.calls.length).toBe(150);
    expect(mockCatchUpEvents).toHaveBeenCalledWith(
      'task-big',
      'evt-100',
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  test('outputs JSON when --output json', async () => {
    const event = makeEvent({ event_id: 'evt-001', event_type: 'agent_milestone', metadata: { milestone: 'test', details: '' } });
    mockGetTaskEvents.mockResolvedValue({
      data: [event],
      pagination: { next_token: null, has_more: false },
    });
    mockGetTask.mockResolvedValue({ status: 'COMPLETED' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-json', '--output', 'json']);

    const output = consoleSpy.mock.calls[0][0] as string;
    const parsed = JSON.parse(output);
    expect(parsed.event_type).toBe('agent_milestone');
  });

  test('prints the terminal line with the task id on stderr', async () => {
    mockGetTaskEvents.mockResolvedValue({
      data: [],
      pagination: { next_token: null, has_more: false },
    });
    mockGetTask.mockResolvedValue({ task_id: 'task-done', status: 'COMPLETED' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-done']);

    const stderrOutput = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(stderrOutput).toBe('Task task-done completed.\n');
  });

  test('prints snapshot tail + exit 0 when task already COMPLETED', async () => {
    const tail = [
      makeEvent({ event_id: 'evt-001', event_type: 'agent_milestone', metadata: { milestone: 'done', details: 'ok' } }),
    ];
    mockGetTaskEvents.mockResolvedValue({
      data: tail,
      pagination: { next_token: null, has_more: false },
    });
    mockGetTask.mockResolvedValue({ status: 'COMPLETED' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-already-done']);

    // The snapshot event should have been rendered exactly once.
    const stdout = consoleSpy.mock.calls.map(c => String(c[0])).join('\n');
    expect(stdout).toContain('done');
    expect(process.exitCode).toBe(0);
  });

  test('prints snapshot tail + exit 1 when task already FAILED', async () => {
    mockGetTaskEvents.mockResolvedValue({
      data: [],
      pagination: { next_token: null, has_more: false },
    });
    mockGetTask.mockResolvedValue({ status: 'FAILED' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-already-failed']);

    expect(process.exitCode).toBe(1);
  });

  // -------- Chunk H: transient retry + abort propagation --------

  test('retries transient 5xx on getTaskEvents and exits cleanly when the next call succeeds', async () => {
    // Empty snapshot → polling loop fires getTaskEvents. First call 503s,
    // retry succeeds with an empty page, then the task-detail poll returns
    // COMPLETED. The command must exit 0, not propagate the 503.
    mockGetTaskEvents
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } }) // snapshot
      .mockRejectedValueOnce(new ApiError(503, 'SERVICE_UNAVAILABLE', 'svc down', 'req-1'))
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } });

    mockGetTask
      .mockResolvedValueOnce({ status: 'RUNNING' }) // snapshot
      .mockResolvedValueOnce({ status: 'COMPLETED' }); // after retry succeeded

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-retry-5xx']);

    expect(process.exitCode).toBe(0);
    // Three getTaskEvents calls total: snapshot, failed, retry-succeeded.
    expect(mockGetTaskEvents).toHaveBeenCalledTimes(3);
  });

  test('does not retry on 4xx — deterministic errors propagate immediately', async () => {
    // Snapshot succeeds with RUNNING; the first poll returns a 403 which is
    // deterministic. The command must surface it without retrying.
    mockGetTaskEvents
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } })
      .mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'nope', 'req-1'));

    mockGetTask.mockResolvedValueOnce({ status: 'RUNNING' });

    const cmd = makeWatchCommand();
    await expect(cmd.parseAsync(['node', 'test', 'task-403'])).rejects.toThrow();

    // Exactly one failing poll after the snapshot; no retries on 4xx.
    expect(mockGetTaskEvents).toHaveBeenCalledTimes(2);
  });

  test('does not retry on 401 auth-expired — surfaces login hint immediately', async () => {
    // A token that expires mid-session previously got silently retried 5
    // times then presented with a misleading "re-run to resume" message.
    // The retry classifier must treat 401 as non-transient so the user
    // sees the real ``bgagent login`` hint on the first failure.
    mockGetTaskEvents
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } })
      .mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'token expired', 'req-1'));

    mockGetTask.mockResolvedValueOnce({ status: 'RUNNING' });

    const cmd = makeWatchCommand();
    await expect(cmd.parseAsync(['node', 'test', 'task-401'])).rejects.toThrow(/token expired/);
    expect(mockGetTaskEvents).toHaveBeenCalledTimes(2);
  });

  test('does not retry on CliError (programmer / contract violation) — propagates first failure', async () => {
    // Whitelist contract: only 5xx ApiError + TypeError('fetch failed')
    // retry. Everything else (including our own CliError) is terminal so
    // real bugs surface immediately instead of hiding behind 5 silent
    // retries.
    mockGetTaskEvents
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } })
      .mockRejectedValueOnce(new CliError('bad response shape'));

    mockGetTask.mockResolvedValueOnce({ status: 'RUNNING' });

    const cmd = makeWatchCommand();
    await expect(cmd.parseAsync(['node', 'test', 'task-cli-err'])).rejects.toThrow(/bad response shape/);
    expect(mockGetTaskEvents).toHaveBeenCalledTimes(2);
  });

  test('SIGINT mid-poll sets exit code 130 (POSIX convention)', async () => {
    // Snapshot succeeds with RUNNING; the first poll's getTaskEvents is
    // set up to fire SIGINT on the *next* event loop tick before it
    // resolves. The poll loop should check signal.aborted and exit via
    // the aborted branch — process.exitCode must be 130, not 0/1.
    mockGetTaskEvents
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } }) // snapshot
      .mockImplementationOnce(async () => {
        // Fire SIGINT just before returning so the poll loop sees
        // signal.aborted === true after the await.
        process.emit('SIGINT' as never);
        return { data: [], pagination: { next_token: null, has_more: false } };
      });

    mockGetTask.mockResolvedValue({ status: 'RUNNING' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-sigint']);

    expect(process.exitCode).toBe(130);
  });

  test('session-level retry counter surfaces a "flapping" stderr warn exactly once (L3 item 5)', async () => {
    // Regression guard: before L3, ``withTransientRetry`` reset the
    // per-op attempt counter on every successful poll. A 50% flapping
    // upstream would retry-and-recover forever without ever surfacing
    // a signal to the user. The session counter accumulates across all
    // retries; crossing 10 emits the stderr warn once.
    _resetSessionRetries();
    const realSetTimeout = global.setTimeout;
    global.setTimeout = ((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout;

    try {
      // Snapshot (1 call to each), then a flapping pattern: fail-then-succeed
      // alternating for getTaskEvents so each poll incurs exactly 1 retry.
      // We need >= 10 retries to cross the threshold, so run 12 flap cycles
      // followed by a terminal poll.
      mockGetTaskEvents.mockResolvedValueOnce({
        data: [],
        pagination: { next_token: null, has_more: false },
      }); // snapshot

      for (let i = 0; i < 12; i += 1) {
        mockGetTaskEvents.mockRejectedValueOnce(
          new ApiError(503, 'SERVICE_UNAVAILABLE', 'flap', `req-${i}`),
        );
        mockGetTaskEvents.mockResolvedValueOnce({
          data: [],
          pagination: { next_token: null, has_more: false },
        });
      }

      // Snapshot task poll + per-loop polls. Return COMPLETED after enough
      // flaps to cross the threshold (12 retries → well past the 10 threshold).
      let taskCallCount = 0;
      mockGetTask.mockImplementation(async () => {
        taskCallCount += 1;
        // 1 snapshot + 12 poll iterations = terminal on the 13th task call
        return { status: taskCallCount >= 13 ? 'COMPLETED' : 'RUNNING' };
      });

      const cmd = makeWatchCommand();
      await cmd.parseAsync(['node', 'test', 'task-flapping']);

      // Session counter must have accumulated past the threshold.
      expect(_getSessionRetries()).toBeGreaterThanOrEqual(10);

      // Warn must have fired EXACTLY once despite crossing threshold
      // multiple times (threshold 10, saw 12 retries).
      const stderrOutput = stderrSpy.mock.calls.map(c => String(c[0])).join('');
      const warnMatches = stderrOutput.match(/upstream is flapping/g) ?? [];
      expect(warnMatches).toHaveLength(1);
      expect(stderrOutput).toMatch(/retries so far; results may be delayed/);
    } finally {
      global.setTimeout = realSetTimeout;
      _resetSessionRetries();
    }
  });

  test('exhausted retry budget throws a "re-run to resume" message', async () => {
    // Snapshot succeeds; then every subsequent events call fails with 503.
    // Budget is 5 retries, so the command must reject with a clear message
    // pointing the user back at ``bgagent watch``. We stub ``setTimeout``
    // globally to run synchronously so the jittered backoff sleeps don't
    // blow the Jest timeout.
    const realSetTimeout = global.setTimeout;
    // Run every scheduled timer on the next microtask — retry sleeps +
    // cadence sleeps both resolve promptly so the poll loop can churn
    // through the failure budget without blowing the Jest timeout. Using
    // ``queueMicrotask`` (rather than a synchronous ``fn()``) preserves
    // the callback/handler ordering the real implementation expects
    // inside ``abortableSleep``.
    global.setTimeout = ((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout;
    try {
      mockGetTaskEvents.mockResolvedValueOnce({
        data: [],
        pagination: { next_token: null, has_more: false },
      });
      // MAX_TRANSIENT_RETRIES = 5 → 1 initial failure + 5 retries = 6 total.
      // Queuing exactly 6 makes the test's intent obvious.
      for (let i = 0; i < 6; i += 1) {
        mockGetTaskEvents.mockRejectedValueOnce(new ApiError(503, 'SERVICE_UNAVAILABLE', 'svc down', `req-${i}`));
      }

      mockGetTask.mockResolvedValueOnce({ status: 'RUNNING' });

      const cmd = makeWatchCommand();
      const run = cmd.parseAsync(['node', 'test', 'task-503-storm']);
      await expect(run).rejects.toThrow(
        /Exceeded retry budget.*Re-run .bgagent watch/,
      );
      // The message counts the six requests that failed, and the exit code is the one
      // `--wait` gives up with: 1 is what a task that ended FAILED returns.
      await expect(run).rejects.toThrow(/after 6 transient failures/);
      await expect(run).rejects.toBeInstanceOf(CliError);
      await expect(run).rejects.toHaveProperty('exitCode', 2);
    } finally {
      global.setTimeout = realSetTimeout;
    }
  });

  test('SIGINT during initial snapshot exits 130 without logging a failure', async () => {
    // Snapshot-level abort must surface as exit 130, NOT as an
    // "Initial snapshot failed: The operation was aborted" error log.
    // The snapshot mock throws an AbortError after the user interrupt.
    mockGetTaskEvents.mockImplementationOnce(async () => {
      process.emit('SIGINT' as never);
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    });
    mockGetTask.mockResolvedValue({ status: 'RUNNING' });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-snap-abort']);

    expect(process.exitCode).toBe(130);
    const stderrOutput = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(stderrOutput).not.toMatch(/Initial snapshot failed/);
  });

  test('non-abort error during snapshot still propagates with its original message', async () => {
    // Race guard: a real error (e.g. token expired) during snapshot
    // must NOT be swallowed by the exit-130 path even if the user
    // coincidentally hits Ctrl+C at the same moment. The snapshot
    // catch branch only honors 130 for actual AbortError from our
    // signal; other errors carry their ``bgagent login`` hint through.
    mockGetTaskEvents.mockRejectedValueOnce(
      new ApiError(401, 'UNAUTHORIZED', 'token expired (UNAUTHORIZED)\nHint: Run `bgagent login`', 'req-1'),
    );
    mockGetTask.mockRejectedValueOnce(
      new ApiError(401, 'UNAUTHORIZED', 'token expired (UNAUTHORIZED)\nHint: Run `bgagent login`', 'req-2'),
    );

    const cmd = makeWatchCommand();
    await expect(cmd.parseAsync(['node', 'test', 'task-real-err'])).rejects.toThrow(/token expired/);
    // Must NOT have exited 130 — real errors win over coincidental abort.
    expect(process.exitCode).not.toBe(130);
  });

  test('initial snapshot retries transient errors before giving up (cold-start hardening)', async () => {
    // Regression guard: Chunk H wrapped the polling loop's API calls
    // in ``withTransientRetry`` but left ``fetchInitialSnapshot``
    // making raw calls. A single cold-start ``fetch failed`` / 5xx on
    // the snapshot would crash the watch command before the polling
    // loop got a chance to stabilise (observed Scenario 2 deploy
    // validation). The snapshot must now retry transient errors too.
    _resetSessionRetries();
    const realSetTimeout = global.setTimeout;
    global.setTimeout = ((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout;

    try {
      // getTaskEvents: 503 → 503 → success. getTask: succeeds cleanly.
      mockGetTaskEvents
        .mockRejectedValueOnce(new ApiError(503, 'SERVICE_UNAVAILABLE', 'cold-start 1', 'req-1'))
        .mockRejectedValueOnce(new ApiError(503, 'SERVICE_UNAVAILABLE', 'cold-start 2', 'req-2'))
        .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } }) // snapshot success
        .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } }); // first poll

      mockGetTask.mockResolvedValueOnce({ status: 'RUNNING' }) // snapshot
        .mockResolvedValueOnce({ status: 'COMPLETED' }); // first poll

      const cmd = makeWatchCommand();
      await cmd.parseAsync(['node', 'test', 'task-cold-start']);

      // All three snapshot getTaskEvents attempts fired (2 retries + 1 success).
      // Plus 1 polling-loop call after snapshot completes.
      expect(mockGetTaskEvents).toHaveBeenCalledTimes(4);
      expect(process.exitCode).toBe(0);
      // The session retry counter recorded the 2 snapshot retries.
      expect(_getSessionRetries()).toBeGreaterThanOrEqual(2);
    } finally {
      global.setTimeout = realSetTimeout;
    }
  });

  test('initial snapshot exhausts retry budget on persistent 5xx and surfaces a "re-run" hint', async () => {
    // Budget-exhaustion path: the retry wrapper gives up after
    // MAX_TRANSIENT_RETRIES (5) attempts and throws a message that
    // tells the user to re-run. The cursor is durable, so resumption
    // is safe.
    _resetSessionRetries();
    const realSetTimeout = global.setTimeout;
    global.setTimeout = ((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout;

    try {
      // 6 attempts will be made (attempt=1..5 all throw, attempt=6
      // crosses the budget). getTaskEvents is the only leg that fails;
      // its sibling getTask succeeds once, and after SIG #2's abort
      // plumbing kicks in, getTask's retry loop is short-circuited by
      // the aborted signal rather than burning its own budget.
      mockGetTaskEvents.mockRejectedValue(
        new ApiError(503, 'SERVICE_UNAVAILABLE', 'persistent flap', 'req-x'),
      );
      mockGetTask.mockResolvedValue({ status: 'RUNNING' });

      const cmd = makeWatchCommand();
      const run = cmd.parseAsync(['node', 'test', 'task-exhaust']);
      await expect(run).rejects.toThrow(
        /Exceeded retry budget .* Re-run `bgagent watch/,
      );
      // An API that is down from the first request ends the same way: exit code 2.
      await expect(run).rejects.toHaveProperty('exitCode', 2);
      // 6 attempts: 5 retries + the initial call.
      expect(mockGetTaskEvents).toHaveBeenCalledTimes(6);
    } finally {
      global.setTimeout = realSetTimeout;
    }
  });

  test('snapshot error aborts the shared controller so a sibling retry loop terminates (resource-leak guard)', async () => {
    // SIG #2 regression guard: the two snapshot calls run under
    // ``Promise.all`` with independent retry wrappers. If one leg
    // throws a non-transient error (401), the sibling leg must NOT
    // keep retrying a flaky 503 in the background — that would pollute
    // CloudWatch metrics, burn sessionRetries, and hit rate limits
    // after the command has already decided to fail.
    _resetSessionRetries();
    const realSetTimeout = global.setTimeout;
    global.setTimeout = ((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout;

    try {
      // getTaskEvents: 401 (non-transient, rethrows immediately).
      // getTask: would retry 503 indefinitely if not aborted. We
      // verify the abort cancels the second call before it burns
      // the full retry budget.
      mockGetTaskEvents.mockRejectedValueOnce(
        new ApiError(401, 'UNAUTHORIZED', 'token expired', 'req-e'),
      );
      let taskAttempts = 0;
      mockGetTask.mockImplementation(async () => {
        taskAttempts += 1;
        throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'slow flap', 'req-t');
      });

      const cmd = makeWatchCommand();
      await expect(cmd.parseAsync(['node', 'test', 'task-abort'])).rejects.toThrow(/token expired/);

      // Without the abort in the snapshot catch, getTask would retry
      // MAX_TRANSIENT_RETRIES times before giving up. With the abort,
      // it should stop at most a handful of attempts in (the exact
      // count depends on Promise.all race timing with queueMicrotask,
      // but it must be strictly less than 6 = initial + 5 retries).
      expect(taskAttempts).toBeLessThan(6);
    } finally {
      global.setTimeout = realSetTimeout;
    }
  });

  test('initial snapshot does NOT retry 4xx errors (auth failures should surface immediately)', async () => {
    // 4xx errors are deterministic — retrying would be futile and
    // would delay the user's ``bgagent login`` hint. The retry wrapper
    // classifies 401 as non-transient and rethrows immediately.
    mockGetTaskEvents.mockRejectedValueOnce(
      new ApiError(401, 'UNAUTHORIZED', 'token expired', 'req-1'),
    );
    mockGetTask.mockRejectedValueOnce(
      new ApiError(401, 'UNAUTHORIZED', 'token expired', 'req-2'),
    );

    const cmd = makeWatchCommand();
    await expect(cmd.parseAsync(['node', 'test', 'task-401'])).rejects.toThrow(/token expired/);
    // Exactly one attempt — no retries on 4xx.
    expect(mockGetTaskEvents).toHaveBeenCalledTimes(1);
  });

  test('SIGINT after terminal status lands still honors exit 130 (POSIX contract)', async () => {
    // If the user Ctrl+Cs between onTerminal firing and the command
    // resolving, their intent to interrupt is the load-bearing signal.
    // The ``signal.aborted`` check must come before ``finalStatus`` so
    // shells see 130, not 0.
    mockGetTaskEvents
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } }) // snapshot
      .mockResolvedValueOnce({ data: [], pagination: { next_token: null, has_more: false } }); // first poll

    // Task returns COMPLETED on first poll; we abort during the
    // task-detail call so ``finalStatus`` AND ``signal.aborted`` are
    // both set by the time runPolling evaluates its exit-code block.
    mockGetTask
      .mockResolvedValueOnce({ status: 'RUNNING' }) // snapshot
      .mockImplementationOnce(async () => {
        process.emit('SIGINT' as never);
        return { status: 'COMPLETED' };
      });

    const cmd = makeWatchCommand();
    await cmd.parseAsync(['node', 'test', 'task-sigint-vs-terminal']);

    expect(process.exitCode).toBe(130);
  });
});

// ---------------------------------------------------------------------------
// Chunk H: transient retry jitter — pure function
// ---------------------------------------------------------------------------

describe('transientRetryDelayMs (equal-jitter backoff)', () => {
  test('never returns 0 — equal-jitter floor prevents retry storms', () => {
    // Self-DOS guard: a full-jitter impl (``Math.random() * base``)
    // can produce 0 delays and tight-loop a degraded service. Equal
    // jitter pins at least half the base delay as a fixed floor.
    // Sample enough attempts and values to catch any leak.
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      for (let i = 0; i < 200; i += 1) {
        const ms = transientRetryDelayMs(attempt);
        expect(ms).toBeGreaterThan(0);
      }
    }
  });

  test('respects the 5000 ms ladder ceiling', () => {
    for (let i = 0; i < 200; i += 1) {
      // Attempt 10 would produce base = 500 * 1024 if unbounded.
      expect(transientRetryDelayMs(10)).toBeLessThanOrEqual(5_000);
    }
  });

  test('pins the backoff curve: 1-based attempts → 1000/2000/4000/5000ms bases', () => {
    // Regression pin: an extraction to retry.ts once changed the exponent
    // to 2**(attempt-1), silently halving every delay. Equal jitter means
    // the result lies in [base/2, base) — assert both bounds per attempt.
    const expectedBases = [1000, 2000, 4000, 5000, 5000];
    expectedBases.forEach((base, idx) => {
      const attempt = idx + 1;
      for (let i = 0; i < 100; i += 1) {
        const ms = transientRetryDelayMs(attempt);
        expect(ms).toBeGreaterThanOrEqual(base / 2);
        expect(ms).toBeLessThan(base);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Chunk H: adaptive cadence state machine — pure function
// ---------------------------------------------------------------------------

describe('nextCadence (adaptive polling state)', () => {
  test('stays at 500 ms when events are arriving', () => {
    const s0 = { intervalMs: 500, consecutiveEmptyPolls: 0 };
    const s1 = nextCadence(s0, true);
    expect(s1).toEqual({ intervalMs: 500, consecutiveEmptyPolls: 0 });
  });

  test('climbs the backoff ladder on consecutive empty polls', () => {
    // Ladder is 1 s → 2 s → 5 s and caps at 5 s.
    let s = { intervalMs: 500, consecutiveEmptyPolls: 0 };
    s = nextCadence(s, false);
    expect(s).toEqual({ intervalMs: 1_000, consecutiveEmptyPolls: 1 });
    s = nextCadence(s, false);
    expect(s).toEqual({ intervalMs: 2_000, consecutiveEmptyPolls: 2 });
    s = nextCadence(s, false);
    expect(s).toEqual({ intervalMs: 5_000, consecutiveEmptyPolls: 3 });
    // Further empty polls stay pinned at the cap — don't escalate beyond 5 s.
    s = nextCadence(s, false);
    expect(s).toEqual({ intervalMs: 5_000, consecutiveEmptyPolls: 4 });
  });

  test('resets to fast cadence on the next event, regardless of how deep the backoff was', () => {
    const deepBackoff = { intervalMs: 5_000, consecutiveEmptyPolls: 7 };
    const reset = nextCadence(deepBackoff, true);
    expect(reset).toEqual({ intervalMs: 500, consecutiveEmptyPolls: 0 });
  });
});

// ---------------------------------------------------------------------------
// formatTerminalMessage — carry-forward from Scenario 7-ext take 3 polish
// ---------------------------------------------------------------------------

describe('formatTerminalMessage', () => {
  // Pre-fix, watch printed ``Task completed.`` / ``Task failed.`` with
  // no task_id and no failure classification — a user watching multiple
  // tasks (or scrolling back through a log) couldn't tell which task
  // ended or why. The formatter now includes the task_id always, and
  // the error classification (or raw message) on non-COMPLETED
  // terminals.

  test('COMPLETED renders task_id + status without an error clause', () => {
    expect(formatTerminalMessage({
      task_id: '01KQ...XXX',
      status: 'COMPLETED',
      error_classification: null,
      error_message: null,
    })).toBe('Task 01KQ...XXX completed.');
  });

  test('FAILED with structured classification renders category + title + raw first line', () => {
    // Chunk 10 E2E T2.2 follow-up: the classification alone is
    // a human-readable summary but the raw error_message carries
    // load-bearing context (file paths, IDs, remediation hints) that
    // users need inline. Append the first line so multi-line stack
    // traces don't spill into the terminal render.
    expect(formatTerminalMessage({
      task_id: 'T1',
      status: 'FAILED',
      error_classification: {
        category: 'guardrail',
        title: 'PR context blocked',
        description: 'Bedrock Guardrail flagged the PR context',
        remedy: 'Tune the guardrail or redact the triggering content',
        retryable: false,
      },
      error_message: 'Guardrail blocked: PR context blocked by content policy: CONTENT/PROMPT_ATTACK (LOW)',
    })).toBe(
      'Task T1 failed. guardrail: PR context blocked — Guardrail blocked: PR context blocked by content policy: CONTENT/PROMPT_ATTACK (LOW)',
    );
  });

  test('FAILED with known classification but no error_message keeps the classification-only path', () => {
    // When the server classified but dropped the raw message, the
    // category+title is all we have — don't append a dangling em-dash.
    expect(formatTerminalMessage({
      task_id: 'T1b',
      status: 'FAILED',
      error_classification: {
        category: 'guardrail',
        title: 'PR context blocked',
        description: '',
        remedy: '',
        retryable: false,
      },
      error_message: null,
    })).toBe('Task T1b failed. guardrail: PR context blocked');
  });

  test('FAILED with UNKNOWN classification prefers raw error_message over the bland title', () => {
    // Chunk 10 E2E T2.2 key fix: the classifier's catch-all branch
    // previously turned ``missing built-in hard-deny policies: ...``
    // (a concrete, actionable error) into the useless string
    // ``unknown: Unexpected error`` on the user's terminal. The real
    // signal was in ``error_message`` all along — show it.
    expect(formatTerminalMessage({
      task_id: 'T1c',
      status: 'FAILED',
      error_classification: {
        category: 'unknown',
        title: 'Unexpected error',
        description: 'An unrecognized error occurred during task execution.',
        remedy: 'Check the full error message and agent logs for details.',
        retryable: false,
      },
      error_message: 'missing built-in hard-deny policies: /app/policies/hard_deny.cedar',
    })).toBe(
      'Task T1c failed. missing built-in hard-deny policies: /app/policies/hard_deny.cedar',
    );
  });

  test('FAILED with UNKNOWN classification and no error_message falls back to the bland title', () => {
    // Edge case: UNKNOWN + null message should still render SOMETHING
    // rather than a bare prefix, so the user at least knows it wasn't
    // a success.
    expect(formatTerminalMessage({
      task_id: 'T1d',
      status: 'FAILED',
      error_classification: {
        category: 'unknown',
        title: 'Unexpected error',
        description: '',
        remedy: '',
        retryable: false,
      },
      error_message: null,
    })).toBe('Task T1d failed. unknown: Unexpected error');
  });

  test('FAILED without classification falls back to error_message', () => {
    // Classifier gap / older records / transient: the raw
    // ``error_message`` is the only signal. Trim whitespace so the
    // fallback doesn't leak leading/trailing newlines into the TTY.
    expect(formatTerminalMessage({
      task_id: 'T2',
      status: 'FAILED',
      error_classification: null,
      error_message: '  raw server message with whitespace\n',
    })).toBe('Task T2 failed. raw server message with whitespace');
  });

  test('FAILED with neither classification nor message degrades to bare prefix', () => {
    // Defense-in-depth: never emit a trailing space / orphan colon.
    expect(formatTerminalMessage({
      task_id: 'T3',
      status: 'FAILED',
      error_classification: null,
      error_message: null,
    })).toBe('Task T3 failed.');
  });

  test('CANCELLED with non-unknown classification still renders category + title + first line', () => {
    // Regression guard: the ``status === 'COMPLETED'`` check must be
    // exact so CANCELLED / TIMED_OUT still render the classification.
    // Note: cancellation currently classifies as ``unknown: User
    // cancelled``, which falls through to the raw-message path —
    // test the NON-unknown branch with a synthesized classification.
    expect(formatTerminalMessage({
      task_id: 'T4',
      status: 'CANCELLED',
      error_classification: {
        category: 'guardrail',
        title: 'PR context blocked',
        description: '',
        remedy: '',
        retryable: false,
      },
      error_message: 'Guardrail blocked: PR context',
    })).toBe(
      'Task T4 cancelled. guardrail: PR context blocked — Guardrail blocked: PR context',
    );
  });
});
