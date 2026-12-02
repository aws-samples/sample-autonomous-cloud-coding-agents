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

import * as fs from 'fs';
import * as path from 'path';

// --- Mocks ---
const mockDdbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
  BatchGetCommand: jest.fn((input: unknown) => ({ _type: 'BatchGet', input })),
  ScanCommand: jest.fn((input: unknown) => ({ _type: 'Scan', input })),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../../src/handlers/shared/logger', () => ({ logger: mockLogger }));

process.env.MEMORY_LEDGER_TABLE_NAME = 'MemoryLedger';
process.env.TASK_TABLE_NAME = 'Tasks';

import { handler } from '../../src/handlers/memory-read';

const record = (id: string) => ({
  PK: `FAC#f-default#REC#${id}`,
  SK: 'V#000001',
  GSI1PK: 'FAC#f-default#STATUS#active',
  GSI1SK: 'x',
  entity_type: 'memory_record',
  id,
  version: 1,
  layer: 'M1',
  status: 'active',
  content: 'Run make test.',
  scope: { factory: 'f-default', target: 't-A', work_item: null },
  provenance: { run_ids: ['R1'], evidence_paths: ['Makefile'] },
});
const key = (id: string) => ({ PK: `FAC#f-default#REC#${id}`, SK: 'V#000001' });

const sent = (type: string) => mockDdbSend.mock.calls.map(([cmd]) => cmd).filter(cmd => cmd._type === type);

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks keeps queued mockResolvedValueOnce values; never let one test's replies leak into the next.
  mockDdbSend.mockReset();
});

describe('memory read handler — ledger reads', () => {
  test('a status list queries GSI1 newest first (no consistent read on a GSI), then reads bodies consistently', async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Items: [{ ...key('ep_A'), status: 'active', layer: 'M1' }], LastEvaluatedKey: { ...key('ep_A'), GSI1PK: 'p', GSI1SK: 's' } })
      .mockResolvedValueOnce({ Responses: { MemoryLedger: [record('ep_A')] } });

    const response = await handler({ path: '/memory/records', query: { status: 'active', limit: '1' } }, { awsRequestId: 'rid' });

    expect(sent('Query')).toHaveLength(1);
    expect(sent('Query')[0].input).toEqual({
      TableName: 'MemoryLedger',
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': 'FAC#f-default#STATUS#active' },
      Limit: 1,
      ScanIndexForward: false,
    });
    expect(sent('BatchGet')[0].input).toEqual({
      RequestItems: { MemoryLedger: { Keys: [key('ep_A')], ConsistentRead: true } },
    });
    const body = response.body as any;
    expect(response.statusCode).toBe(200);
    expect(body.data).toEqual([expect.objectContaining({ ref: 'ep_A@1', content: null, redacted: true })]);
    expect(body.data[0]).not.toHaveProperty('GSI1PK');
    expect(body.pagination.has_more).toBe(true);
    expect(JSON.parse(Buffer.from(body.pagination.next_token, 'base64url').toString())).toEqual({ ...key('ep_A'), GSI1PK: 'p', GSI1SK: 's' });
  });

  test('read_content: true returns content; any other value does not', async () => {
    for (const [readContent, expected] of [[true, 'Run make test.'], ['true', null], [undefined, null]] as const) {
      mockDdbSend.mockResolvedValueOnce({ Items: [record('ep_A')] });
      const response = await handler({ path: '/memory/records/ep_A', read_content: readContent as any });
      expect((response.body as any).data.versions[0].content).toBe(expected);
    }
  });

  test('record detail is a strongly consistent base-table query', async () => {
    mockDdbSend.mockResolvedValueOnce({ Items: [record('ep_A')] });

    await handler({ path: '/memory/records/ep_A' });

    expect(sent('Query')[0].input).toEqual({
      TableName: 'MemoryLedger',
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: { ':pk': 'FAC#f-default#REC#ep_A', ':sk': 'V#' },
      Limit: 100,
      ScanIndexForward: true,
      ConsistentRead: true,
    });
  });

  test('a cursor is passed back as ExclusiveStartKey', async () => {
    const cursor = { PK: 'FAC#f-default#TGT#t-A', SK: 'EVT#01' };
    mockDdbSend.mockResolvedValueOnce({ Items: [] });

    await handler({
      path: '/memory/events',
      query: { target: 't-A', next_token: Buffer.from(JSON.stringify(cursor)).toString('base64url') },
    });

    expect(sent('Query')[0].input.ExclusiveStartKey).toEqual(cursor);
  });

  test('a filtered read asks for full pages and keeps reading until it has enough matches', async () => {
    const event = (n: number, type: string) => ({ PK: 'FAC#f-default#TGT#t-A', SK: `EVT#${n}`, entity_type: 'memory_event', type });
    mockDdbSend
      .mockResolvedValueOnce({ Items: [event(9, 'write_rejected'), event(8, 'write_rejected')], LastEvaluatedKey: { PK: 'FAC#f-default#TGT#t-A', SK: 'EVT#8' } })
      .mockResolvedValueOnce({ Items: [event(7, 'candidate_quarantined'), event(6, 'candidate_quarantined')] });

    const response = await handler({ path: '/memory/events', query: { target: 't-A', type: 'candidate_quarantined', limit: '1' } });

    expect(sent('Query').map(c => [c.input.Limit, c.input.ExclusiveStartKey])).toEqual([
      [100, undefined], [100, { PK: 'FAC#f-default#TGT#t-A', SK: 'EVT#8' }],
    ]);
    const body = response.body as any;
    expect(body.data.map((e: any) => e.event_id)).toEqual(['7']);
    // Resumes right after the last event returned, not after the end of the DynamoDB page.
    expect(JSON.parse(Buffer.from(body.pagination.next_token, 'base64url').toString())).toEqual({ PK: 'FAC#f-default#TGT#t-A', SK: 'EVT#7' });
  });

  test('retries unprocessed BatchGet keys, then returns bodies in index order', async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Items: [key('ep_A'), key('ep_B')] })
      .mockResolvedValueOnce({ Responses: { MemoryLedger: [record('ep_B')] }, UnprocessedKeys: { MemoryLedger: { Keys: [key('ep_A')] } } })
      .mockResolvedValueOnce({ Responses: { MemoryLedger: [record('ep_A')] } });

    const response = await handler({ path: '/memory/records', query: { status: 'active' } });

    expect(sent('BatchGet')).toHaveLength(2);
    expect(sent('BatchGet')[1].input.RequestItems.MemoryLedger.Keys).toEqual([key('ep_A')]);
    expect((response.body as any).data.map((r: any) => r.ref)).toEqual(['ep_A@1', 'ep_B@1']);
  });

  test('keys still unprocessed after three attempts fail the read (503, never a partial list)', async () => {
    mockDdbSend.mockResolvedValueOnce({ Items: [key('ep_A')] });
    mockDdbSend.mockResolvedValue({ Responses: { MemoryLedger: [] }, UnprocessedKeys: { MemoryLedger: { Keys: [key('ep_A')] } } });

    const response = await handler({ path: '/memory/records', query: { status: 'active' } });

    expect(sent('BatchGet')).toHaveLength(3);
    expect(response.statusCode).toBe(503);
    expect(mockLogger.error).toHaveBeenCalledWith('Memory read: ledger read failed', expect.objectContaining({ path: '/memory/records' }));
  });

  test('joins run state from the TaskTable, reading lifecycle fields only', async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Item: { PK: 'p', SK: 's', entity_type: 'run_pack', run_id: 'R1', members: [] } })
      .mockResolvedValueOnce({
        Responses: { Tasks: [{ task_id: 'R1', status: 'COMPLETED', repo: 'org/repo', pr_url: 'https://github.com/org/repo/pull/7' }] },
      });

    const response = await handler({ path: '/memory/runs/R1/manifest' });

    expect(sent('Get')[0].input).toEqual({
      TableName: 'MemoryLedger', Key: { PK: 'FAC#f-default#RUN#R1', SK: 'PACK#pk_R1' }, ConsistentRead: true,
    });
    expect(sent('BatchGet')[0].input).toEqual({
      RequestItems: {
        Tasks: {
          Keys: [{ task_id: 'R1' }],
          ConsistentRead: true,
          ProjectionExpression: '#id, #status, repo, pr_url, created_at, resolved_workflow',
          ExpressionAttributeNames: { '#id': 'task_id', '#status': 'status' },
        },
      },
    });
    expect((response.body as any).data.run).toEqual({
      run_id: 'R1',
      state: 'COMPLETED',
      target_ref: 'org/repo',
      workflow: null,
      created_at: null,
      deliverables: [{ type: 'pull_request', ref: 'https://github.com/org/repo/pull/7' }],
    });
  });

  test('/poc/runs scans for manifests only, bounded', async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Items: [{ entity_type: 'run_pack', run_id: 'R1', created_at: '2026-11-05T09:00:00Z' }], LastEvaluatedKey: { PK: 'a', SK: 'b' } })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Responses: { Tasks: [] } });

    const response = await handler({ path: '/poc/runs' });

    expect(sent('Scan').map(c => c.input)).toEqual([
      { TableName: 'MemoryLedger', FilterExpression: 'entity_type = :type', ExpressionAttributeValues: { ':type': 'run_pack' } },
      {
        TableName: 'MemoryLedger',
        FilterExpression: 'entity_type = :type',
        ExpressionAttributeValues: { ':type': 'run_pack' },
        ExclusiveStartKey: { PK: 'a', SK: 'b' },
      },
    ]);
    expect((response.body as any).data).toEqual([expect.objectContaining({ run_id: 'R1', run: null })]);
    expect((response.body as any).pagination.has_more).toBe(false);
  });

  test('/poc/runs says has_more when the scan stops at its page cap', async () => {
    mockDdbSend.mockImplementation(async (cmd: any) => (cmd._type === 'Scan'
      ? { Items: [], LastEvaluatedKey: { PK: 'a', SK: 'b' } }
      : { Responses: { Tasks: [] } }));

    const response = await handler({ path: '/poc/runs' });

    expect(sent('Scan')).toHaveLength(20);
    expect((response.body as any).pagination).toEqual({ next_token: null, has_more: true });
  });
});

describe('memory read handler — requests', () => {
  test.each([
    ['no path', {}],
    ['a path outside /memory and /poc', { path: '/v1/tasks' }],
    ['a path with an encoded separator', { path: '/memory/records/ep_A%2Fx' }],
    ['a query that is not a string map', { path: '/memory/events', query: { target: ['t-A'] } }],
    ['too many query parameters', { path: '/memory/events', query: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`p_${'x'.repeat(i)}`, '1'])) }],
  ])('refuses %s without a read', async (_name, event) => {
    const response = await handler(event as any, { awsRequestId: 'rid' });
    expect(response).toEqual({ statusCode: 400, body: { error: { code: 'BAD_REQUEST', message: 'unsupported request', request_id: 'rid' } } });
    expect(mockDdbSend).not.toHaveBeenCalled();
  });

  test('logs path, status and caller label, never query values or content', async () => {
    mockDdbSend.mockResolvedValueOnce({ Items: [record('ep_A')] });

    await handler({ path: '/memory/records/ep_A', read_content: true, principal: 'operator:alice' });

    expect(mockLogger.info).toHaveBeenCalledWith('Memory read served', {
      metric_type: 'memory_read', path: '/memory/records/ep_A', status_code: 200, principal: 'operator:alice', content_requested: true,
    });
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('make test');
  });

  test('the handler imports no DynamoDB write command (read-only by construction)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/handlers/memory-read.ts'), 'utf8');
    expect(source).not.toMatch(/\b(Put|Update|Delete|TransactWrite|BatchWrite)(Item)?Command\b/);
    const query = fs.readFileSync(path.join(__dirname, '../../src/handlers/shared/memory-kernel/query.ts'), 'utf8');
    expect(query).not.toMatch(/@aws-sdk/);
  });
});
