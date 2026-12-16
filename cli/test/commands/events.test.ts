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
import { makeEventsCommand } from '../../src/commands/events';

jest.mock('../../src/api-client');

describe('events command', () => {
  let consoleSpy: jest.SpiedFunction<typeof console.log>;
  const mockGetTaskEvents = jest.fn();

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    mockGetTaskEvents.mockReset();
    (ApiClient as jest.MockedClass<typeof ApiClient>).mockImplementation(() => ({
      createTask: jest.fn(),
      listTasks: jest.fn(),
      getTask: jest.fn(),
      cancelTask: jest.fn(),
      getTaskEvents: mockGetTaskEvents,
      createWebhook: jest.fn(),
      listWebhooks: jest.fn(),
      revokeWebhook: jest.fn(),
    }) as unknown as ApiClient);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  test('shows events for a task', async () => {
    mockGetTaskEvents.mockResolvedValue({
      data: [{
        event_id: 'evt-1',
        event_type: 'TASK_SUBMITTED',
        timestamp: '2026-01-01T00:00:00Z',
        metadata: {},
      }],
      pagination: { next_token: null, has_more: false },
    });

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc']);

    expect(mockGetTaskEvents).toHaveBeenCalledWith('abc', { limit: undefined });
    const output = consoleSpy.mock.calls[0][0] as string;
    expect(output).toContain('TASK_SUBMITTED');
  });

  test('passes limit option', async () => {
    mockGetTaskEvents.mockResolvedValue({
      data: [],
      pagination: { next_token: null, has_more: false },
    });

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc', '--limit', '5']);

    expect(mockGetTaskEvents).toHaveBeenCalledWith('abc', { limit: 5 });
  });

  test('--all drains every page via next_token', async () => {
    mockGetTaskEvents
      .mockResolvedValueOnce({
        data: [{ event_id: 'e1', event_type: 'A', timestamp: 't1', metadata: {} }],
        pagination: { next_token: 'tok-1', has_more: true },
      })
      .mockResolvedValueOnce({
        data: [{ event_id: 'e2', event_type: 'B', timestamp: 't2', metadata: {} }],
        pagination: { next_token: null, has_more: false },
      });

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc', '--all']);

    expect(mockGetTaskEvents).toHaveBeenCalledTimes(2);
    expect(mockGetTaskEvents).toHaveBeenNthCalledWith(1, 'abc', { nextToken: undefined, limit: 100 });
    expect(mockGetTaskEvents).toHaveBeenNthCalledWith(2, 'abc', { nextToken: 'tok-1', limit: 100 });
    const output = consoleSpy.mock.calls[0][0] as string;
    expect(output).toContain('A');
    expect(output).toContain('B');
    // No "(More events available)" hint when draining everything.
    expect(consoleSpy.mock.calls.every(c => !String(c[0]).includes('More events available'))).toBe(true);
  });

  test('--all emits combined JSON with terminal pagination', async () => {
    mockGetTaskEvents
      .mockResolvedValueOnce({
        data: [{ event_id: 'e1', event_type: 'A', timestamp: 't1', metadata: {} }],
        pagination: { next_token: 'tok-1', has_more: true },
      })
      .mockResolvedValueOnce({
        data: [{ event_id: 'e2', event_type: 'B', timestamp: 't2', metadata: {} }],
        pagination: { next_token: null, has_more: false },
      });

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc', '--all', '--output', 'json']);

    const parsed = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(parsed.data).toHaveLength(2);
    expect(parsed.pagination.has_more).toBe(false);
  });

  test('rejects a non-positive --limit', async () => {
    const cmd = makeEventsCommand();
    await expect(
      cmd.parseAsync(['node', 'test', 'abc', '--limit', '0']),
    ).rejects.toThrow('--limit must be a positive integer');
    expect(mockGetTaskEvents).not.toHaveBeenCalled();
  });

  test('--all --limit N caps the TOTAL events, not the page size', async () => {
    // Regression: --limit was once forwarded as the server's per-page size
    // during the drain, so `--all --limit 2` returned EVERY event in
    // 2-event pages instead of 2 events total.
    mockGetTaskEvents
      .mockResolvedValueOnce({
        data: [
          { event_id: 'e1', event_type: 'A', timestamp: 't1', metadata: {} },
          { event_id: 'e2', event_type: 'B', timestamp: 't2', metadata: {} },
          { event_id: 'e3', event_type: 'C', timestamp: 't3', metadata: {} },
        ],
        pagination: { next_token: 'tok-1', has_more: true },
      });

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc', '--all', '--limit', '2', '--output', 'json']);

    // Limit satisfied by the first page — no second fetch, output truncated.
    expect(mockGetTaskEvents).toHaveBeenCalledTimes(1);
    expect(mockGetTaskEvents).toHaveBeenCalledWith('abc', { nextToken: undefined, limit: 100 });
    const parsed = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(parsed.data).toHaveLength(2);
    expect(parsed.data.map((e: { event_id: string }) => e.event_id)).toEqual(['e1', 'e2']);
    // Regression: the raw last-page cursor was once returned alongside the
    // sliced events — has_more=true and a next_token pointing PAST the
    // dropped events, so a script following it silently skipped them. The
    // cap must emit a terminal cursor.
    expect(parsed.pagination).toEqual({ has_more: false, next_token: null });
  });

  test('--all prints a truncation notice in text mode when the page cap trips', async () => {
    // Every page reports has_more=true, so the drain stops only at the
    // defensive MAX_PAGES cap (100). Without the notice, a capped drain is
    // indistinguishable from a complete one in text mode.
    mockGetTaskEvents.mockResolvedValue({
      data: [{ event_id: 'e', event_type: 'A', timestamp: 't', metadata: {} }],
      pagination: { next_token: 'tok-loop', has_more: true },
    });
    const stderrSpy = jest.spyOn(console, 'error').mockImplementation();

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc', '--all']);

    expect(mockGetTaskEvents).toHaveBeenCalledTimes(100);
    expect(
      stderrSpy.mock.calls.some(c => String(c[0]).includes('Stopped after 100 pages')),
    ).toBe(true);
    stderrSpy.mockRestore();
  });

  test('rejects a non-numeric --limit', async () => {
    const cmd = makeEventsCommand();
    await expect(
      cmd.parseAsync(['node', 'test', 'abc', '--limit', 'abc']),
    ).rejects.toThrow('--limit must be a positive integer');
  });

  test('still shows the more-events hint without --all', async () => {
    mockGetTaskEvents.mockResolvedValue({
      data: [{ event_id: 'e1', event_type: 'A', timestamp: 't1', metadata: {} }],
      pagination: { next_token: 'tok-1', has_more: true },
    });

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc']);

    expect(consoleSpy.mock.calls.some(c => String(c[0]).includes('More events available'))).toBe(true);
  });

  test('outputs JSON when --output json', async () => {
    const response = {
      data: [{ event_id: 'evt-1', event_type: 'TASK_SUBMITTED', timestamp: '2026-01-01T00:00:00Z', metadata: {} }],
      pagination: { next_token: null, has_more: false },
    };
    mockGetTaskEvents.mockResolvedValue(response);

    const cmd = makeEventsCommand();
    await cmd.parseAsync(['node', 'test', 'abc', '--output', 'json']);

    expect(consoleSpy).toHaveBeenCalledWith(JSON.stringify(response, null, 2));
  });
});
