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

import type { AttributeValue, DynamoDBRecord } from 'aws-lambda';
import { MAX_BUDGET_USD_MAX } from '../../src/handlers/shared/types';

/** The bound the scoreboard applies to one task's cost: a hundred times the largest task budget. */
const LARGEST_COST_USD = 100 * MAX_BUDGET_USD_MAX;

const sendMock = jest.fn();

async function loadRollup(options: { enabled?: boolean } = {}) {
  jest.resetModules();
  sendMock.mockReset();
  if (options.enabled === false) {
    delete process.env.BUDGET_TABLE_NAME;
  } else {
    process.env.BUDGET_TABLE_NAME = 'Budgets';
  }
  jest.doMock('../../src/handlers/shared/ua', () => ({
    makeDocClient: () => ({ send: sendMock }),
    makeClient: () => ({ send: jest.fn() }),
  }));
  return import('../../src/handlers/budget-rollup');
}

function record(): DynamoDBRecord {
  return {
    eventID: 'event-1',
    eventName: 'MODIFY',
    eventSource: 'aws:dynamodb',
    eventVersion: '1.1',
    awsRegion: 'us-east-1',
    eventSourceARN: 'arn:stream',
    dynamodb: {
      SequenceNumber: 'seq-1',
      NewImage: {
        task_id: { S: 'task-1' },
        user_id: { S: 'user-1' },
        team_ids: { L: [{ S: 'Platform' }] },
        status: { S: 'COMPLETED' },
        cost_usd: { S: '8.5' },
        completed_at: { S: '2026-08-18T12:00:00Z' },
      },
    },
  };
}

/** `record()` with fields of its image replaced, or removed with `undefined`. */
function recordWith(fields: Record<string, AttributeValue | undefined>): DynamoDBRecord {
  const changed = record();
  Object.assign(changed.dynamodb!.NewImage!, fields);
  return changed;
}

afterEach(() => {
  jest.dontMock('../../src/handlers/shared/ua');
  delete process.env.BUDGET_TABLE_NAME;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('budget rollup handler', () => {
  test('is a no-op when the optional budget table is not wired', async () => {
    const rollup = await loadRollup({ enabled: false });

    await expect(rollup.rollupTaskCost(record())).resolves.toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
  });

  test('parses terminal task cost and team scopes', async () => {
    const rollup = await loadRollup();
    expect(rollup.parseTaskCostEvent(record())).toEqual({
      taskId: 'task-1',
      userId: 'user-1',
      teamIds: ['Platform'],
      period: '2026-08',
      costUsd: 8.5,
    });
  });

  /** What `record()` parses to. A row below gives the fields that differ, or null for a record that is not counted. */
  const PARSED = { taskId: 'task-1', userId: 'user-1', teamIds: ['Platform'], period: '2026-08', costUsd: 8.5 };

  test.each<[string, DynamoDBRecord, Partial<typeof PARSED> | null]>([
    ['counts an insert', { ...record(), eventName: 'INSERT' }, {}],
    ['does not count a removal', { ...record(), eventName: 'REMOVE' }, null],
    ['does not count a record without a new image', { ...record(), dynamodb: {} }, null],
    ['does not count a status that is not terminal', recordWith({ status: { S: 'RUNNING' } }), null],
    ['counts a failed task', recordWith({ status: { S: 'FAILED' } }), {}],
    ['counts a cancelled task', recordWith({ status: { S: 'CANCELLED' } }), {}],
    ['counts a timed-out task', recordWith({ status: { S: 'TIMED_OUT' } }), {}],
    ['does not count a record without a task id', recordWith({ task_id: undefined }), null],
    ['does not count a record without a user id', recordWith({ user_id: undefined }), null],
    ['reads a cost stored as a number', recordWith({ cost_usd: { N: '2.25' } }), { costUsd: 2.25 }],
    ['counts the largest cost the scoreboard takes', recordWith({ cost_usd: { S: String(LARGEST_COST_USD) } }), { costUsd: LARGEST_COST_USD }],
    ['does not count a cost of zero', recordWith({ cost_usd: { S: '0' } }), null],
    ['does not count a negative cost', recordWith({ cost_usd: { S: '-1' } }), null],
    ['does not count a cost that is no number', recordWith({ cost_usd: { S: 'abc' } }), null],
    ['does not count an infinite cost', recordWith({ cost_usd: { S: 'Infinity' } }), null],
    ['gives no teams for a record without any', recordWith({ team_ids: undefined }), { teamIds: [] }],
    [
      'sorts the teams and drops a repeated one and one that is no string',
      recordWith({ team_ids: { L: [{ S: 'B' }, { S: 'A' }, { S: 'B' }, { N: '1' }] } }),
      { teamIds: ['A', 'B'] },
    ],
    [
      'takes the month of completed_at, from its first second, when updated_at is in a later month',
      recordWith({ completed_at: { S: '2026-08-01T00:00:00Z' }, updated_at: { S: '2026-09-01T00:00:00Z' } }),
      { period: '2026-08' },
    ],
    [
      'takes the month of updated_at when there is no completed_at',
      recordWith({ completed_at: undefined, updated_at: { S: '2026-07-31T23:59:59Z' } }),
      { period: '2026-07' },
    ],
    ['takes the current month when there is no finish time', recordWith({ completed_at: undefined }), { period: '2026-03' }],
    ['takes the current month when the finish time is no date', recordWith({ completed_at: { S: 'not a date' } }), { period: '2026-03' }],
  ])('parseTaskCostEvent %s', async (_title, changed, expected) => {
    const rollup = await loadRollup();
    jest.useFakeTimers({ now: Date.parse('2026-03-01T00:00:00Z') });
    const parsed = rollup.parseTaskCostEvent(changed);

    expect(parsed).toStrictEqual(expected && { ...PARSED, ...expected });
  });

  // Shown red: returned null above the scoreboard bound (seeded locally on 007745f6, 2026-12-16)
  test('counts the exact scoreboard bound without warning', async () => {
    const rollup = await loadRollup();
    const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(rollup.parseTaskCostEvent(recordWith({ cost_usd: { S: String(LARGEST_COST_USD) } })))
      .toEqual({ ...PARSED, costUsd: LARGEST_COST_USD });
    expect(stdout).not.toHaveBeenCalled();
  });

  test.each([LARGEST_COST_USD + 0.01, 1e9])('warns and counts a cost above the scoreboard bound: %s', async cost => {
    const rollup = await loadRollup();
    const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true);

    expect(rollup.parseTaskCostEvent(recordWith({ cost_usd: { S: String(cost) } }))).toEqual({ ...PARSED, costUsd: cost });
    expect(stdout.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([expect.objectContaining({
      level: 'WARN', task_id: 'task-1', cost_usd: cost, max_task_cost_usd: LARGEST_COST_USD,
    })]);
  });

  test('rejects a task with more scopes than one transaction supports', async () => {
    const rollup = await loadRollup();
    const overflow = record();
    overflow.dynamodb!.NewImage!.team_ids = {
      L: Array.from({ length: 99 }, (_, index) => ({ S: `Team-${index}` })),
    };

    await expect(rollup.rollupTaskCost(overflow))
      .rejects.toThrow('has 100 budget scopes; maximum is 99');
    expect(sendMock).not.toHaveBeenCalled();
  });

  test('writes one transaction and emits the 80 percent threshold once', async () => {
    const rollup = await loadRollup();
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    sendMock
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Responses: {
          Budgets: [
            {
              scope_key: 'USER#user-1',
              period: 'CONFIG',
              monthly_limit_usd: 10,
              hard_stop: true,
            },
            {
              scope_key: 'USER#user-1',
              period: '2026-08',
              spend_usd: 8.5,
            },
          ],
        },
      })
      .mockResolvedValueOnce({});

    const result = await rollup.rollupTaskCost(record());

    expect(result).toBe(true);
    const transaction = sendMock.mock.calls[0][0];
    expect(transaction.input.TransactItems).toHaveLength(3);
    expect(transaction.input.TransactItems[0].Put).toMatchObject({
      Item: {
        scope_key: 'TASK#task-1',
        period: 'ROLLUP',
        task_id: 'task-1',
        rolled_up_period: '2026-08',
        cost_usd: 8.5,
      },
      ConditionExpression: 'attribute_not_exists(scope_key)',
    });
    expect(transaction.input.TransactItems.slice(1)).toEqual([
      expect.objectContaining({
        Update: expect.objectContaining({
          Key: { scope_key: 'USER#user-1', period: '2026-08' },
          UpdateExpression: expect.stringContaining('ADD spend_usd :cost, task_count :one'),
          ExpressionAttributeValues: expect.objectContaining({
            ':cost': 8.5,
            ':one': 1,
          }),
        }),
      }),
      expect.objectContaining({
        Update: expect.objectContaining({
          Key: { scope_key: 'TEAM#Platform', period: '2026-08' },
          UpdateExpression: expect.stringContaining('ADD spend_usd :cost, task_count :one'),
          ExpressionAttributeValues: expect.objectContaining({
            ':cost': 8.5,
            ':one': 1,
          }),
        }),
      }),
    ]);
    expect(stdout.mock.calls.map(call => String(call[0])).join('')).toContain('"Threshold":"80"');
  });

  test('emits both 80 and 100 percent thresholds for one large rollup', async () => {
    const rollup = await loadRollup();
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    sendMock
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Responses: {
          Budgets: [
            {
              scope_key: 'USER#user-1',
              period: 'CONFIG',
              monthly_limit_usd: 10,
              hard_stop: true,
            },
            {
              scope_key: 'USER#user-1',
              period: '2026-08',
              spend_usd: 12,
            },
          ],
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    await expect(rollup.rollupTaskCost(record())).resolves.toBe(true);

    const output = stdout.mock.calls.map(call => String(call[0])).join('');
    expect(output.match(/"Threshold":"80"/g)).toHaveLength(1);
    expect(output.match(/"Threshold":"100"/g)).toHaveLength(1);
  });

  test('does not re-emit a threshold that was already claimed', async () => {
    const rollup = await loadRollup();
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    sendMock
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Responses: {
          Budgets: [
            {
              scope_key: 'USER#user-1',
              period: 'CONFIG',
              monthly_limit_usd: 10,
              hard_stop: true,
            },
            {
              scope_key: 'USER#user-1',
              period: '2026-08',
              spend_usd: 8.5,
              alerted_80_at: '2026-08-18T12:00:00.000Z',
            },
          ],
        },
      });

    await expect(rollup.rollupTaskCost(record())).resolves.toBe(true);

    expect(stdout).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  test('treats an existing task marker as an idempotent replay', async () => {
    const rollup = await loadRollup();
    const canceled = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
    });
    sendMock
      .mockRejectedValueOnce(canceled)
      .mockResolvedValueOnce({ Item: { scope_key: 'TASK#task-1' } })
      .mockResolvedValueOnce({ Responses: { Budgets: [] } });

    const result = await rollup.rollupTaskCost(record());

    expect(result).toBe(false);
    expect(sendMock).toHaveBeenCalledTimes(3);
  });

  test('rethrows a cancelled transaction when no task marker exists', async () => {
    const rollup = await loadRollup();
    const canceled = Object.assign(new Error('transaction conflict'), {
      name: 'TransactionCanceledException',
    });
    sendMock
      .mockRejectedValueOnce(canceled)
      .mockResolvedValueOnce({});

    await expect(rollup.rollupTaskCost(record())).rejects.toBe(canceled);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  test('retries threshold claims after the spend transaction already committed', async () => {
    const rollup = await loadRollup();
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const canceled = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
    });
    sendMock
      // First delivery: spend commits, then the read needed for alerts fails.
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('read throttled'))
      // Retry: marker proves the spend is already applied.
      .mockRejectedValueOnce(canceled)
      .mockResolvedValueOnce({ Item: { scope_key: 'TASK#task-1' } })
      .mockResolvedValueOnce({
        Responses: {
          Budgets: [
            {
              scope_key: 'USER#user-1',
              period: 'CONFIG',
              monthly_limit_usd: 10,
              hard_stop: true,
            },
            {
              scope_key: 'USER#user-1',
              period: '2026-08',
              spend_usd: 8.5,
            },
          ],
        },
      })
      .mockResolvedValueOnce({});

    await expect(rollup.rollupTaskCost(record())).rejects.toThrow('read throttled');
    await expect(rollup.rollupTaskCost(record())).resolves.toBe(false);

    expect(stdout.mock.calls.map(call => String(call[0])).join('')).toContain('"Threshold":"80"');
  });

  test('re-emits a threshold when its first claim write fails', async () => {
    const rollup = await loadRollup();
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const canceled = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
    });
    const budgetState = {
      Responses: {
        Budgets: [
          {
            scope_key: 'USER#user-1',
            period: 'CONFIG',
            monthly_limit_usd: 10,
            hard_stop: true,
          },
          {
            scope_key: 'USER#user-1',
            period: '2026-08',
            spend_usd: 8.5,
          },
        ],
      },
    };
    sendMock
      // First delivery commits spend and emits, but cannot persist the claim.
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(budgetState)
      .mockRejectedValueOnce(new Error('claim throttled'))
      // Retry proves spend was already applied, then re-emits and claims.
      .mockRejectedValueOnce(canceled)
      .mockResolvedValueOnce({ Item: { scope_key: 'TASK#task-1' } })
      .mockResolvedValueOnce(budgetState)
      .mockResolvedValueOnce({});

    await expect(rollup.rollupTaskCost(record())).rejects.toThrow('claim throttled');
    await expect(rollup.rollupTaskCost(record())).resolves.toBe(false);

    const output = stdout.mock.calls.map(call => String(call[0])).join('');
    expect(output.match(/"Threshold":"80"/g)).toHaveLength(2);
  });

  test('throws so the shared stream consumer retries the record', async () => {
    const rollup = await loadRollup();
    sendMock.mockRejectedValue(new Error('ddb unavailable'));

    await expect(rollup.rollupTaskCost(record())).rejects.toThrow('ddb unavailable');
  });
});
