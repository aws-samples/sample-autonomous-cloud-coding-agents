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
 * The onboarding gate of create-task on DynamoDB Local: the handler and its repo lookup run as they are, against a repo table.
 * Opt-in: loopback endpoint in ABCA_DDB_LOCAL_ENDPOINT (CI sets it) and dummy credentials only.
 */
import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const endpoint = process.env.ABCA_DDB_LOCAL_ENDPOINT;
if (process.env.CI === 'true' && !endpoint) {
  throw new Error('CI requires ABCA_DDB_LOCAL_ENDPOINT; task creation tests must not skip');
}
if (endpoint && (new URL(endpoint).hostname !== '127.0.0.1' || new URL(endpoint).protocol !== 'http:')) {
  throw new Error('Task creation tests require an http://127.0.0.1 DynamoDB Local endpoint');
}
const raw = new DynamoDBClient({
  endpoint: endpoint ?? 'http://127.0.0.1:1',
  region: 'us-east-1',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});
const mockClient = DynamoDBDocumentClient.from(raw);
jest.mock('../../src/handlers/shared/ua', () => ({
  ...jest.requireActual('../../src/handlers/shared/ua'),
  makeDocClient: () => mockClient,
}));
const suffix = randomUUID();
const tasks = `create-tasks-${suffix}`;
const events = `create-events-${suffix}`;
const repos = `create-repos-${suffix}`;
Object.assign(process.env, { TASK_TABLE_NAME: tasks, TASK_EVENTS_TABLE_NAME: events, REPO_TABLE_NAME: repos });
// Without these the handler builds no client but DynamoDB's: it invokes no orchestrator, screens nothing and reads no budget.
for (const name of ['ORCHESTRATOR_FUNCTION_ARN', 'GUARDRAIL_ID', 'GUARDRAIL_VERSION', 'BUDGET_TABLE_NAME', 'ATTACHMENTS_BUCKET_NAME']) {
  delete process.env[name];
}
import { handler } from '../../src/handlers/create-task';

const local = endpoint ? describe : describe.skip;
jest.setTimeout(30_000);

local('create-task against DynamoDB Local', () => {
  beforeAll(async () => {
    for (const [name, ...keys] of [[tasks, 'task_id'], [events, 'task_id', 'event_id'], [repos, 'repo']]) {
      await raw.send(new CreateTableCommand({
        TableName: name,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: keys.map(key => ({ AttributeName: key, AttributeType: 'S' })),
        KeySchema: keys.map((key, index) => ({ AttributeName: key, KeyType: index ? 'RANGE' : 'HASH' })),
      }));
    }
  });
  afterAll(async () => {
    try { for (const name of [tasks, events, repos]) await raw.send(new DeleteTableCommand({ TableName: name })); } finally { raw.destroy(); }
  });

  /** A new user asks for a task on a new repository, whose row has the given status (none: no row). Returns that user's stored tasks too. */
  async function create(status?: string) {
    const [user, repo] = [randomUUID(), `acme/${randomUUID()}`];
    if (status) await mockClient.send(new PutCommand({ TableName: repos, Item: { repo, status } }));
    const response = await handler({
      body: JSON.stringify({ repo, workflow_ref: 'coding/new-task-v1', task_description: 'Add a health check endpoint' }),
      headers: {},
      requestContext: { authorizer: { claims: { sub: user } } },
    } as unknown as APIGatewayProxyEvent);
    const stored = (await mockClient.send(new ScanCommand({
      TableName: tasks,
      FilterExpression: 'user_id = :user',
      ExpressionAttributeValues: { ':user': user },
      ConsistentRead: true,
    }))).Items;
    return { user, repo, response, stored };
  }

  test('creates the task when the row of the repository is active', async () => {
    const { user, repo, response, stored } = await create('active');
    expect(response.statusCode).toBe(201);
    expect(stored).toMatchObject([{ task_id: JSON.parse(response.body).data.task_id, repo, user_id: user }]);
  });

  test.each([
    ['has no row', undefined],
    ['has a removed row', 'removed'],
  ])('refuses and stores no task when the repository %s', async (_name, status) => {
    const { response, stored } = await create(status);
    expect([response.statusCode, JSON.parse(response.body).error?.code]).toEqual([422, 'REPO_NOT_ONBOARDED']);
    expect(stored).toEqual([]);
  });
});
