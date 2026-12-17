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

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Scoreboard } from '../../src/core/api/types';
import { buildFixtures, MOCK_IDS, mockScoreboard } from '../../src/mocks/fixtures';
import { TEST_API_BASE } from '../helpers/server';

const DAY_MS = 86_400_000;

/** The mock API must reject what the real API rejects, or mock mode hides bugs. */
describe('mock API handlers', () => {
  it('rejects requests without a token like the Cognito authorizer', async () => {
    const res = await fetch(`${TEST_API_BASE}/tasks`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it.each(['0', '101', 'abc'])('rejects limit=%s', async (limit) => {
    const res = await fetch(`${TEST_API_BASE}/tasks?limit=${limit}`, { headers: { Authorization: 't' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('returns 404 for events of an unknown task', async () => {
    const res = await fetch(`${TEST_API_BASE}/tasks/nope/events`, { headers: { Authorization: 't' } });
    expect(res.status).toBe(404);
  });

  it.each([
    ['?view=scoreboard', '30d', 30],
    ['?view=scoreboard&range=30d', '30d', 30],
    ['?view=scoreboard&range=7d', '7d', 7],
  ])('answers /tasks%s with the scoreboard of that range and the period before it', async (query, range, days) => {
    const res = await fetch(`${TEST_API_BASE}/tasks${query}`, { headers: { Authorization: 't' } });
    expect(res.status).toBe(200);
    const { data } = await res.json() as { data: Scoreboard };
    expect(data.range).toBe(range);
    expect(Date.parse(data.current.to) - Date.parse(data.current.from)).toBe(days * DAY_MS);
    expect(data.previous).toMatchObject({ from: new Date(Date.parse(data.current.from) - days * DAY_MS).toISOString(), to: data.current.from });
  });

  it.each([
    ['?view=scoreboard&range=90d', 'Invalid range value. Expected "7d" or "30d".'],
    ['?view=scoreboard&range=', 'Invalid range value. Expected "7d" or "30d".'],
    ['?view=costs', 'Invalid view value. Expected "budget" or "scoreboard".'],
    ['?view=', 'Invalid view value. Expected "budget" or "scoreboard".'],
  ])('rejects /tasks%s with the message of the API', async (query, message) => {
    const res = await fetch(`${TEST_API_BASE}/tasks${query}`, { headers: { Authorization: 't' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: 'VALIDATION_ERROR', message, request_id: 'mock-request' } });
  });

  it('answers only with error codes that the API defines', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const defined = new Set([...read('../../../cdk/src/handlers/shared/response.ts').matchAll(/^ {2}([A-Z_]+): '\1',$/gm)].map((m) => m[1]));
    const mock = read('../../src/mocks/handlers.ts');
    const used = [...mock.matchAll(/error\(\d{3}, '([^']+)'/g)].map((m) => m[1]);
    // ponytail: both lists are read from source text, hence the two counts: the API's list has to be read at all, and
    // every `error(` in the mock but the function's own definition has to be a call whose code was read. An error
    // answer that does not come from `error()` is not seen. Upgrade path: a type for `code` in the mock's `error()`.
    expect(defined.size).toBeGreaterThan(20);
    expect(used).toHaveLength(mock.split('error(').length - 2);
    expect(used.filter((code) => !defined.has(code))).toEqual([]);
  });

  it('refuses a message to a finished task with the code of the API', async () => {
    const res = await fetch(`${TEST_API_BASE}/tasks/${MOCK_IDS.completed}/nudge`, {
      method: 'POST', headers: { Authorization: 't' }, body: JSON.stringify({ message: 'One more thing' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'TASK_ALREADY_TERMINAL' } });
  });

  it('answers a repeated Idempotency-Key with 200 and the task of the first request', async () => {
    const submit = () => fetch(`${TEST_API_BASE}/tasks`, {
      method: 'POST',
      headers: { Authorization: 't', 'Idempotency-Key': 'key-1' },
      body: JSON.stringify({ repo: 'acme/infra', task_description: 'Fix the footer link' }),
    });
    const first = await submit();
    const again = await submit();
    expect([first.status, again.status]).toEqual([201, 200]);
    const { data } = await first.json() as { data: { task_id: string } };
    expect(await again.json()).toMatchObject({ data: { task_id: data.task_id } });
  });

  it('rejects after together with desc with the message of the API', async () => {
    // `after` is a ULID: the API refuses any other shape before it looks at the combination.
    const res = await fetch(`${TEST_API_BASE}/tasks/${MOCK_IDS.running}/events?desc=1&after=01JF3KQZ8X0000000000000000`, { headers: { Authorization: 't' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Parameters `desc` and `after` are mutually exclusive.' } });
  });

  it('answers an approval of an unknown request with the message of the API', async () => {
    const res = await fetch(`${TEST_API_BASE}/tasks/${MOCK_IDS.awaiting}/approve`, {
      method: 'POST', headers: { Authorization: 't' }, body: JSON.stringify({ request_id: 'gone', decision: 'approve' }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'REQUEST_NOT_FOUND', message: 'Approval request not found or not owned by caller.' } });
  });
});

/** The mock tasks must follow what the console says of real ones, or mock mode contradicts its own explanations. */
describe('mock tasks', () => {
  it('have a cost only once they have finished, and none when they were cancelled or ran out of time', () => {
    const { tasks } = buildFixtures(new Date(), { history: true });
    expect([...new Set(tasks.filter((task) => task.cost_usd !== null).map((task) => task.status))].sort()).toEqual(['COMPLETED', 'FAILED']);
    // The 30 days of history hold cancelled tasks too, so the rule is checked there as well.
    expect(tasks.filter((task) => task.status === 'CANCELLED').length).toBeGreaterThan(1);
  });
});

/** The scoreboard samples are written by hand: they must add up the way the API's numbers do, or the page's counts contradict each other. */
describe('mock scoreboard', () => {
  it.each(['30d', '7d'] as const)('puts every new pull request of the %s sample in one of the four states, in both periods', (range) => {
    const { current, previous } = mockScoreboard(range, new Date());
    const periods = [current, previous].filter((period) => period !== null);
    expect(periods).toHaveLength(2);
    // No sample holds the pull request of an orchestration, so ABCA follows every new one.
    for (const { pull_requests: { merged, closed, open, unread }, outcomes, merged_clean: clean } of periods) {
      expect(merged + closed + open + unread).toBe(outcomes.verified_pr + outcomes.unverified_pr);
      expect(clean.total).toBe(merged);
    }
  });

  it('gives no count of the pull requests that wait only where the API would give none: the week before has some, all unread', () => {
    const { previous, open_over_7d: waiting } = mockScoreboard('7d', new Date());
    expect(waiting).toBeNull();
    // In the 7-day range only the pull requests of the week before are old enough to count.
    expect(previous?.pull_requests).toEqual({ merged: 0, closed: 0, open: 0, unread: 1 });
  });
});
