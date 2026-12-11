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

import { _resetSessionRetries, makeWatchCommand } from '../../src/commands/watch';
import { TaskEvent } from '../../src/types';

// The real client runs too, because its paging is part of what `watch` prints: only its token,
// its configuration and `fetch` are replaced.
jest.mock('../../src/auth', () => ({
  getAuthToken: jest.fn().mockResolvedValue('test-id-token'),
}));

jest.mock('../../src/config', () => ({
  loadConfig: jest.fn().mockReturnValue({
    api_url: 'https://api.example.com',
    region: 'us-east-1',
    user_pool_id: 'us-east-1_test',
    client_id: 'test-client-id',
  }),
}));

/**
 * The events API as `watch` meets it, in memory: the events of one task, oldest first, in pages
 * of at most 100 (50 when the request names no size), the `after` and `next_token` cursors, the
 * status of the task, and one request that fails when a test says so.
 */
class EventsApi {
  status = 'RUNNING';
  /** What happens after each read of the task, in order: more events, another status. */
  afterTaskRead: (() => void)[] = [];
  /** The number (from 0) of the request that is answered with a 503, if any. */
  failAt = -1;
  requests = 0;
  private readonly events: TaskEvent[] = [];

  readonly fetch = async (url: string): Promise<unknown> => {
    const answer = (status: number, body: unknown) => ({ ok: status === 200, status, statusText: '', json: async () => body });
    if (this.requests++ === this.failAt) {
      return answer(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'try again', request_id: 'req-1' } });
    }
    const { pathname, searchParams } = new URL(url);
    if (!pathname.endsWith('/events')) {
      const data = { task_id: 'task-1', status: this.status, error_classification: null, error_message: null };
      this.afterTaskRead.shift()?.();
      return answer(200, { data });
    }
    const limit = Math.min(Number(searchParams.get('limit') ?? 50), 100);
    const after = searchParams.get('after');
    const start = after
      ? this.events.filter(e => e.event_id <= after).length
      : Number(searchParams.get('next_token') ?? 0);
    const page = this.events.slice(start, start + limit);
    // As the store does: a full page says there is more, also when nothing follows it.
    const more = page.length === limit;
    return answer(200, { data: page, pagination: { next_token: more ? String(start + limit) : null, has_more: more } });
  };

  add(count: number): void {
    for (let i = 0; i < count; i += 1) {
      const n = this.events.length + 1;
      this.events.push({
        event_id: `evt-${String(n).padStart(5, '0')}`,
        event_type: 'agent_milestone',
        timestamp: '2026-04-16T12:00:00Z',
        metadata: { milestone: `m${n}` },
      });
    }
  }

  /** The ids of the task's events, oldest first. */
  ids(): string[] {
    return this.events.map(e => e.event_id);
  }
}

// ponytail: the scenarios are written by hand, so they cover only the sequences someone thought of.
// Upgrade path: generate the script (bursts, quiet rounds, the failing request) with fast-check.
describe('watch against a model of the events API', () => {
  const realFetch = global.fetch;
  const realSetTimeout = global.setTimeout;
  let consoleSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    // Every pause is over at once. A timer, not a microtask: a watch that never stops then runs
    // into the test's time limit instead of holding the worker for good.
    global.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as unknown as typeof setTimeout;
  });

  afterEach(() => {
    global.fetch = realFetch;
    global.setTimeout = realSetTimeout;
    process.exitCode = undefined;
    consoleSpy.mockRestore();
  });

  /** Runs `watch --output json` against the API and returns the event ids it printed, in order. */
  async function watched(api: EventsApi): Promise<string[]> {
    global.fetch = api.fetch as unknown as typeof fetch;
    consoleSpy.mockClear();
    process.exitCode = undefined;
    _resetSessionRetries();
    await makeWatchCommand().parseAsync(['node', 'test', 'task-1', '--output', 'json']);
    return consoleSpy.mock.calls.map(([line]) => (JSON.parse(String(line)) as TaskEvent).event_id);
  }

  /** A task with 230 events that gets 90 more, then nothing for a round, then 40 more, and completes. */
  function runningTask(): EventsApi {
    const api = new EventsApi();
    api.add(230);
    api.afterTaskRead = [() => api.add(90), () => undefined, () => api.add(40), () => { api.status = 'COMPLETED'; }];
    return api;
  }

  /** A task that failed before it is watched. */
  function endedTask(events: number): EventsApi {
    const api = new EventsApi();
    api.add(events);
    api.status = 'FAILED';
    return api;
  }

  test('prints every event of a running task once and in order, and exits 0 when it completes', async () => {
    const api = runningTask();

    expect(await watched(api)).toEqual(api.ids());
    expect(api.ids()).toHaveLength(360);
    expect(process.exitCode).toBe(0);
  });

  // 230 events end on a short page. 200 and 100 end on a full one, which says there is more: the
  // read after it comes back empty.
  test.each([230, 200, 100])('prints every event of a task that has already ended (%i events)', async (events) => {
    const api = endedTask(events);

    expect(await watched(api)).toEqual(api.ids());
    expect(process.exitCode).toBe(1);
  });

  // `requests` is what a calm run sends. Running: the two of the snapshot, then four rounds (three
  // pages and the task, then three times one page and the task). Ended: the two of the snapshot
  // and the two further pages.
  test.each([
    { kind: 'running', task: runningTask, requests: 12 },
    { kind: 'already ended', task: () => endedTask(230), requests: 4 },
  ])('prints the same when one request is answered with a 503, whichever it is ($kind task)', async ({ task, requests }) => {
    const calm = task();
    await watched(calm);
    expect(calm.requests).toBe(requests);

    for (let failAt = 0; failAt < requests; failAt += 1) {
      const api = task();
      api.failAt = failAt;
      expect({ failAt, ids: await watched(api) }).toEqual({ failAt, ids: calm.ids() });
    }
  });
});
