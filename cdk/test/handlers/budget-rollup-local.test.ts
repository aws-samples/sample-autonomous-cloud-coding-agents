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
 * What the budget table holds after repeated, reordered and failed deliveries of
 * TaskTable stream records: each task's cost once (docs/design/COST_MODEL.md).
 * Opt-in DynamoDB Local: loopback endpoint and dummy credentials only.
 */
// ponytail: the endpoint checks and the client with its send hooks are a copy of
// shared/microvm/lifecycle-local.test.ts. Move them to a shared module when a third suite needs the hooks.
import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBRecord } from 'aws-lambda';

const endpoint = process.env.ABCA_DDB_LOCAL_ENDPOINT;
if (process.env.CI === 'true' && !endpoint) {
  throw new Error('CI requires ABCA_DDB_LOCAL_ENDPOINT; budget rollup tests must not skip');
}
if (endpoint && (new URL(endpoint).hostname !== '127.0.0.1' || new URL(endpoint).protocol !== 'http:')) {
  throw new Error('Budget rollup tests require an http://127.0.0.1 DynamoDB Local endpoint');
}
const mockBeforeSend = jest.fn();
const mockAfterSend = jest.fn();
const mockClients: DynamoDBDocumentClient[] = [];
jest.mock('../../src/handlers/shared/ua', () => {
  const actual = jest.requireActual('../../src/handlers/shared/ua');
  return {
    ...actual,
    makeDocClient: () => {
      const client = actual.makeDocClient({
        endpoint: process.env.ABCA_DDB_LOCAL_ENDPOINT ?? 'http://127.0.0.1:1',
        region: 'us-east-1',
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      });
      const send = client.send.bind(client);
      client.send = async (command: unknown, options: unknown) => {
        await mockBeforeSend(command);
        const result = await send(command, options);
        await mockAfterSend(command, result);
        return result;
      };
      mockClients.push(client);
      return client;
    },
  };
});
const table = `budget-rollup-${randomUUID()}`;
process.env.BUDGET_TABLE_NAME = table;
import { rollupTaskCost } from '../../src/handlers/budget-rollup';
import {
  BUDGET_CONFIG_PERIOD, BUDGET_ROLLUP_PERIOD, checkBudgetAdmission, taskBudgetMarkerKey, teamBudgetScopeKey, userBudgetScopeKey,
} from '../../src/handlers/shared/budgets';

const raw = new DynamoDBClient({
  endpoint: endpoint ?? 'http://127.0.0.1:1',
  region: 'us-east-1',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});
const admin = DynamoDBDocumentClient.from(raw);
const local = endpoint ? describe : describe.skip;
jest.setTimeout(30_000);

const PERIOD = '2026-08';
/** The month's rows of a user and a team that one task of 8.5 dollars was added to. */
const ONCE = { user: { spend_usd: 8.5, task_count: 1 }, team: { spend_usd: 8.5, task_count: 1 } };

/** The stream record of a finished task, as far as the rollup reads it. By default for a user and a team that no other test has. */
function delivery(costUsd: number, { user, team } = { user: `user-${randomUUID()}`, team: `team-${randomUUID()}` }) {
  const taskId = `task-${randomUUID()}`;
  const record: DynamoDBRecord = {
    eventName: 'MODIFY',
    dynamodb: {
      NewImage: {
        task_id: { S: taskId },
        user_id: { S: user },
        team_ids: { L: [{ S: team }] },
        status: { S: 'COMPLETED' },
        cost_usd: { S: String(costUsd) },
        completed_at: { S: '2026-08-18T12:00:00Z' },
      },
    },
  };
  return { record, taskId, user, team };
}

/** What the table holds for a delivery: the month's rows of its user and of its team, and the marker of its task. */
async function rows(d: ReturnType<typeof delivery>) {
  const read = async (scopeKey: string, period: string) =>
    (await admin.send(new GetCommand({ TableName: table, Key: { scope_key: scopeKey, period }, ConsistentRead: true }))).Item;
  return {
    user: await read(userBudgetScopeKey(d.user), PERIOD),
    team: await read(teamBudgetScopeKey(d.team), PERIOD),
    marker: await read(taskBudgetMarkerKey(d.taskId), BUDGET_ROLLUP_PERIOD),
  };
}

local('budget rollup against DynamoDB Local', () => {
  beforeAll(async () => {
    await raw.send(new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [{ AttributeName: 'scope_key', AttributeType: 'S' }, { AttributeName: 'period', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'scope_key', KeyType: 'HASH' }, { AttributeName: 'period', KeyType: 'RANGE' }],
    }));
  });
  // The rollup writes its log lines and its metric lines to stdout.
  let stdout: jest.SpyInstance;
  beforeEach(() => {
    mockBeforeSend.mockReset();
    mockAfterSend.mockReset();
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    try { await raw.send(new DeleteTableCommand({ TableName: table })); } finally { for (const client of mockClients) client.destroy(); raw.destroy(); }
  });

  test('one delivery adds the cost to the month of its user and of its team, and writes the marker of its task', async () => {
    const d = delivery(8.5);

    await expect(rollupTaskCost(d.record)).resolves.toBe(true);

    expect(await rows(d)).toMatchObject({ ...ONCE, marker: { cost_usd: 8.5, rolled_up_period: PERIOD } });
  });

  test('a second delivery of the same record changes no row', async () => {
    const d = delivery(8.5);
    await expect(rollupTaskCost(d.record)).resolves.toBe(true);
    const counted = await rows(d);

    const again = await rollupTaskCost(d.record);

    expect(await rows(d)).toEqual(counted);
    expect(again).toBe(false);
  });

  test('two tasks of one user and team add up to the same total in either order of delivery', async () => {
    for (const [first, second] of [[8.5, 1.25], [1.25, 8.5]]) {
      const a = delivery(first);
      const b = delivery(second, a);

      await expect(rollupTaskCost(a.record)).resolves.toBe(true);
      await expect(rollupTaskCost(b.record)).resolves.toBe(true);

      expect(await rows(b)).toMatchObject({ user: { spend_usd: 9.75, task_count: 2 }, team: { spend_usd: 9.75, task_count: 2 } });
    }
  });

  test('a delivery whose transaction is cancelled for a conflict fails and stores nothing, and its redelivery counts the cost once', async () => {
    const d = delivery(8.5);
    // ponytail: DynamoDB Local never reports a conflict, so what DynamoDB answers to a conflicting transaction
    // is thrown in front of the send. Two rollups of one user at the same moment need a real table.
    const cancelled = Object.assign(new Error('transaction conflict'), { name: 'TransactionCanceledException' });
    mockBeforeSend.mockImplementation(async command => {
      if (command instanceof TransactWriteCommand) throw cancelled;
    });

    await expect(rollupTaskCost(d.record)).rejects.toBe(cancelled);
    expect(await rows(d)).toEqual({ user: undefined, team: undefined, marker: undefined });

    mockBeforeSend.mockReset();
    await expect(rollupTaskCost(d.record)).resolves.toBe(true);
    expect(await rows(d)).toMatchObject(ONCE);
  });

  test('a delivery whose reply is lost after the write is counted, and its redelivery adds nothing', async () => {
    const d = delivery(8.5);
    mockAfterSend.mockImplementation(async command => {
      if (command instanceof TransactWriteCommand) throw new Error('lost reply');
    });

    await expect(rollupTaskCost(d.record)).rejects.toThrow('lost reply');
    mockAfterSend.mockReset();
    const again = await rollupTaskCost(d.record);

    expect(await rows(d)).toMatchObject(ONCE);
    expect(again).toBe(false);
  });

  test('a later record of a counted task with another cost adds nothing: the first amount stands', async () => {
    const d = delivery(8.5);
    await expect(rollupTaskCost(d.record)).resolves.toBe(true);
    d.record.dynamodb!.NewImage!.cost_usd = { S: '1.25' };

    const again = await rollupTaskCost(d.record);

    expect(await rows(d)).toMatchObject({ ...ONCE, marker: { cost_usd: 8.5 } });
    expect(again).toBe(false);
  });

  // Shown red: returned null above the scoreboard bound (seeded locally on 007745f6, 2026-12-16)
  test('a task above the scoreboard bound charges its team once and activates the monthly hard stop', async () => {
    const d = delivery(10_001);
    await admin.send(new PutCommand({
      TableName: table,
      Item: { scope_key: teamBudgetScopeKey(d.team), period: BUDGET_CONFIG_PERIOD, monthly_limit_usd: 10_000, hard_stop: true },
    }));

    await expect(rollupTaskCost(d.record)).resolves.toBe(true);
    await expect(rollupTaskCost(d.record)).resolves.toBe(false);
    expect(await rows(d)).toMatchObject({
      marker: { cost_usd: 10_001 },
      user: { spend_usd: 10_001, task_count: 1 },
      team: { spend_usd: 10_001, task_count: 1, alerted_100_at: expect.any(String) },
    });
    const admission = await checkBudgetAdmission(d.user, [d.team], new Date('2026-08-19T00:00:00Z'));
    expect(admission.blocked).toMatchObject({ scopeType: 'team', scopeId: d.team, spendUsd: 10_001 });
  });

  test('a warning threshold that a task crosses is reported once over two deliveries and claimed on the spend row', async () => {
    const d = delivery(8.5);
    await admin.send(new PutCommand({
      TableName: table,
      Item: { scope_key: userBudgetScopeKey(d.user), period: BUDGET_CONFIG_PERIOD, monthly_limit_usd: 10, hard_stop: true },
    }));

    expect([await rollupTaskCost(d.record), await rollupTaskCost(d.record)]).toEqual([true, false]);

    const lines = stdout.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines.filter(line => 'BudgetThresholdCrossed' in line))
      .toEqual([expect.objectContaining({ Threshold: '80', scope_id: d.user, spend_usd: 8.5 })]);
    expect((await rows(d)).user).toMatchObject({ ...ONCE.user, alerted_80_at: expect.any(String) });
  });
});
