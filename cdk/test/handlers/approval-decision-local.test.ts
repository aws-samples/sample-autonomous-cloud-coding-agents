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
 * approve-task and deny-task on DynamoDB Local, which evaluates the conditions of their transaction.
 * Opt-in: loopback endpoint in ABCA_DDB_LOCAL_ENDPOINT (CI sets it) and dummy credentials only.
 */
import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const endpoint = process.env.ABCA_DDB_LOCAL_ENDPOINT;
if (process.env.CI === 'true' && !endpoint) {
  throw new Error('CI requires ABCA_DDB_LOCAL_ENDPOINT; approval decision tests must not skip');
}
if (endpoint && (new URL(endpoint).hostname !== '127.0.0.1' || new URL(endpoint).protocol !== 'http:')) {
  throw new Error('Approval decision tests require an http://127.0.0.1 DynamoDB Local endpoint');
}
const raw = new DynamoDBClient({
  endpoint: endpoint ?? 'http://127.0.0.1:1',
  region: 'us-east-1',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});
const mockClient = DynamoDBDocumentClient.from(raw);
// Only the client is replaced: the audit write and the wake helper run as they are.
jest.mock('../../src/handlers/shared/ua', () => ({
  ...jest.requireActual('../../src/handlers/shared/ua'),
  makeDocClient: () => mockClient,
}));
const suffix = randomUUID();
const tasks = `decision-tasks-${suffix}`;
const approvals = `decision-approvals-${suffix}`;
const events = `decision-events-${suffix}`;
Object.assign(process.env, { TASK_TABLE_NAME: tasks, TASK_APPROVALS_TABLE_NAME: approvals, TASK_EVENTS_TABLE_NAME: events });
import { handler as approve } from '../../src/handlers/approve-task';
import { handler as deny } from '../../src/handlers/deny-task';

type Row = Record<string, unknown>;
interface Given { caller: string; requestId: string; task: Row; approval?: Row }
const epoch = () => Math.floor(Date.now() / 1000);
const local = endpoint ? describe : describe.skip;
jest.setTimeout(30_000);

local('approve and deny against DynamoDB Local', () => {
  beforeAll(async () => {
    for (const [name, ...sortKey] of [[tasks], [approvals, 'request_id'], [events, 'event_id']]) {
      const keys = ['task_id', ...sortKey];
      await raw.send(new CreateTableCommand({
        TableName: name,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: keys.map(key => ({ AttributeName: key, AttributeType: 'S' })),
        KeySchema: keys.map((key, index) => ({ AttributeName: key, KeyType: index ? 'RANGE' : 'HASH' })),
      }));
    }
  });
  afterAll(async () => {
    try { for (const name of [tasks, approvals, events]) await raw.send(new DeleteTableCommand({ TableName: name })); } finally { raw.destroy(); }
  });

  /**
   * A task that waits on a pending request of its owner, who is the caller; a case changes one field.
   * The task has no compute_type, so the wake helper stops at its first read.
   */
  async function seed(change: (given: Given) => void = () => undefined): Promise<Given> {
    const [taskId, requestId, owner] = [randomUUID(), randomUUID(), randomUUID()];
    const given: Given = {
      caller: owner,
      requestId,
      task: { task_id: taskId, user_id: owner, status: 'AWAITING_APPROVAL', awaiting_approval_request_id: requestId },
      approval: { task_id: taskId, request_id: requestId, user_id: owner, status: 'PENDING', deadline_epoch: epoch() + 300 },
    };
    change(given);
    await mockClient.send(new PutCommand({ TableName: tasks, Item: given.task }));
    if (given.approval) await mockClient.send(new PutCommand({ TableName: approvals, Item: given.approval }));
    return given;
  }
  const decide = (handler: typeof approve, decision: string, { caller, requestId, task }: Given) => handler({
    pathParameters: { task_id: task.task_id },
    body: JSON.stringify({ request_id: requestId, decision }),
    requestContext: { authorizer: { claims: { sub: caller } } },
  } as unknown as APIGatewayProxyEvent);
  async function stored({ requestId, task: { task_id } }: Given) {
    const read = async (table: string, key: Row) =>
      (await mockClient.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item;
    return {
      task: await read(tasks, { task_id }),
      approval: await read(approvals, { task_id, request_id: requestId }),
      events: (await mockClient.send(new QueryCommand({
        TableName: events,
        KeyConditionExpression: 'task_id = :task',
        ExpressionAttributeValues: { ':task': task_id },
        ConsistentRead: true,
      }))).Items,
    };
  }

  describe.each([['approve', approve, 'APPROVED'], ['deny', deny, 'DENIED']] as const)('%s', (decision, handler, decided) => {
    test.each<[string, (given: Given) => void]>([
      ['a pending request of the caller', () => undefined],
      ['a request without deadline_epoch', given => { delete given.approval!.deadline_epoch; }],
    ])('records the decision on %s', async (_name, change) => {
      const given = await seed(change);
      const response = await decide(handler, decision, given);
      expect(response.statusCode).toBe(202);
      const after = await stored(given);
      expect(after.approval).toMatchObject({ ...given.approval, status: decided, decided_at: JSON.parse(response.body).data.decided_at });
      expect(after.events).toMatchObject([
        { event_type: 'approval_decision_recorded', metadata: { request_id: given.requestId, status: decided } },
      ]);
    });

    test.each<[string, number, string, (given: Given) => void]>([
      ['the caller is not the user of the request', 404, 'REQUEST_NOT_FOUND', given => { given.caller = randomUUID(); }],
      ['the request is already APPROVED', 404, 'REQUEST_NOT_FOUND', given => { given.approval!.status = 'APPROVED'; }],
      ['the request is already DENIED', 404, 'REQUEST_NOT_FOUND', given => { given.approval!.status = 'DENIED'; }],
      ['the deadline is the current second', 404, 'REQUEST_NOT_FOUND', given => { given.approval!.deadline_epoch = epoch(); }],
      ['the request does not exist', 404, 'REQUEST_NOT_FOUND', given => { delete given.approval; }],
      ['the task waits on another request', 409, 'TASK_NOT_AWAITING_APPROVAL', given => { given.task.awaiting_approval_request_id = randomUUID(); }],
      ['the task no longer waits for approval', 409, 'TASK_NOT_AWAITING_APPROVAL', given => { given.task.status = 'CANCELLED'; }],
    ])('refuses and leaves both rows and the events as they were when %s', async (_name, status, code, change) => {
      const given = await seed(change);
      const response = await decide(handler, decision, given);
      expect([response.statusCode, JSON.parse(response.body).error?.code]).toEqual([status, code]);
      expect(await stored(given)).toEqual({ task: given.task, approval: given.approval, events: [] });
    });
  });

  test('approve and deny at the same time leave one decision', async () => {
    // Repeated: a round whose two calls happen to run one after the other does not show that the decision is atomic.
    for (let round = 0; round < 3; round++) {
      const given = await seed();
      // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism -- exactly two decisions exercise the race
      const responses = await Promise.all([decide(approve, 'approve', given), decide(deny, 'deny', given)]);
      expect(responses.map(response => response.statusCode).sort()).toEqual([202, 404]);
      const winner = JSON.parse(responses.find(response => response.statusCode === 202)!.body).data.status;
      const after = await stored(given);
      expect(after.approval).toMatchObject({ status: winner });
      expect(after.events).toMatchObject([{ event_type: 'approval_decision_recorded', metadata: { status: winner } }]);
    }
  });
});
