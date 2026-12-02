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

// --- Mocks ---
const mockDdbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
  DeleteCommand: jest.fn((input: unknown) => ({ _type: 'Delete', input })),
  TransactWriteCommand: jest.fn((input: unknown) => ({ _type: 'TransactWrite', input })),
  UpdateCommand: jest.fn((input: unknown) => ({ _type: 'Update', input })),
}));
const mockIndexSend = jest.fn();
jest.mock('@aws-sdk/client-bedrock-agentcore', () => ({
  BedrockAgentCoreClient: jest.fn(() => ({ send: mockIndexSend })),
  RetrieveMemoryRecordsCommand: jest.fn((input: unknown) => ({ _type: 'Retrieve', input })),
  BatchCreateMemoryRecordsCommand: jest.fn((input: unknown) => ({ _type: 'BatchCreate', input })),
  BatchDeleteMemoryRecordsCommand: jest.fn((input: unknown) => ({ _type: 'BatchDelete', input })),
}));
const mockS3Send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  GetObjectCommand: jest.fn((input: unknown) => ({ _type: 'GetObject', input })),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() };
mockLogger.child.mockReturnValue(mockLogger);
jest.mock('../../../../src/handlers/shared/logger', () => ({ logger: mockLogger }));

process.env.MEMORY_LEDGER_TABLE_NAME = 'MemoryLedger';
process.env.TASK_TABLE_NAME = 'Tasks';
process.env.ARTIFACTS_BUCKET_NAME = 'artifacts-bucket';
process.env.TASK_EVENTS_TABLE_NAME = 'TaskEvents';
process.env.MEMORY_ID = 'mem-1';

import * as assert from 'node:assert/strict';
import { runAdminRequest } from '../../../../src/handlers/shared/memory-kernel/admin';
import { loadMemoryPack, type PackScreener } from '../../../../src/handlers/shared/memory-kernel/loader';
import { writeRunMemory } from '../../../../src/handlers/shared/memory-kernel/writer';
import type { TaskRecord } from '../../../../src/handlers/shared/types';
import { type Command, FakeLedger, FakeToolLog, type Item } from './fake-ledger';

const CLAIM = 'Run the tests with make test; it sets REPORT_FIXTURES and TZ=UTC, and bare unittest fails.';
const passScreen: PackScreener = async () => 'passed';

function task(taskId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    task_id: taskId,
    user_id: 'user-1',
    status: 'COMPLETED',
    repo: 'Org/Demo',
    task_description: 'Add a --since option',
    branch_name: `bgagent/${taskId}/x`,
    channel_source: 'api',
    pr_url: `https://github.com/org/demo/pull/${taskId}`,
    status_created_at: 'COMPLETED#2026-11-05T00:00:00Z',
    created_at: '2026-11-05T00:00:00Z',
    updated_at: '2026-11-05T00:00:00Z',
    resolved_workflow: { id: 'coding/new-task-v1', version: '1' },
    ...overrides,
  } as TaskRecord;
}

let ledger: FakeLedger;
/** Every run's tool log shows one harmless call, so the writer finds no untrusted read. */
let toolLog: FakeToolLog;
let tasks: Map<string, TaskRecord>;
/** The retrieval index: what the writer and release create and revoke deletes, by index record id. */
let index: Map<string, { ref: string; namespace: string; score: number }>;

function debrief(statement = CLAIM): Item {
  const text = JSON.stringify({ schema_version: 1, claims: [{ statement, evidence: ['Makefile'] }] });
  return { ContentLength: text.length, Body: { transformToString: async () => text } };
}

async function learn(t: TaskRecord, statement = CLAIM): Promise<void> {
  tasks.set(t.task_id, t);
  mockS3Send.mockResolvedValueOnce(debrief(statement));
  await writeRunMemory(t, { memoryId: 'mem-1', screen: passScreen });
}

function episode(taskId: string): Item | undefined {
  return ledger.get(`FAC#f-default#REC#ep_${taskId}`, 'V#000001');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLogger.child.mockReturnValue(mockLogger);
  ledger = new FakeLedger();
  toolLog = new FakeToolLog();
  tasks = new Map();
  mockDdbSend.mockImplementation(async (cmd: Command) => {
    if (cmd.input.TableName === 'Tasks') {
      assert.equal(cmd._type, 'Get');
      return { Item: tasks.get(cmd.input.Key.task_id) };
    }
    if (cmd.input.TableName === 'TaskEvents') return toolLog.send(cmd);
    return ledger.send(cmd);
  });
  index = new Map();
  let n = 0;
  mockIndexSend.mockImplementation(async (cmd: Command) => {
    if (cmd._type === 'BatchCreate') {
      n += 1;
      const [record] = cmd.input.records;
      // Earlier records score higher, so the top-K order is the order they were learned.
      index.set(`mem-index-${n}`, { ref: record.metadata.ledger_ref.stringValue, namespace: record.namespaces[0], score: 1 - n / 100 });
      return { successfulRecords: [{ memoryRecordId: `mem-index-${n}`, requestIdentifier: record.requestIdentifier }] };
    }
    if (cmd._type === 'BatchDelete') {
      const ids: string[] = cmd.input.records.map((r: Item) => r.memoryRecordId);
      const outcome = (id: string) => ({ memoryRecordId: id, status: index.has(id) ? 'SUCCEEDED' : 'FAILED' });
      const results = ids.map(outcome);
      ids.forEach(id => index.delete(id));
      return {
        successfulRecords: results.filter(r => r.status === 'SUCCEEDED'),
        failedRecords: results.filter(r => r.status === 'FAILED').map(r => ({ ...r, errorCode: 404, errorMessage: 'not found' })),
      };
    }
    const hits = [...index.entries()]
      .filter(([, entry]) => entry.namespace === cmd.input.namespace)
      .sort(([, a], [, b]) => b.score - a.score)
      .slice(0, cmd.input.searchCriteria.topK)
      .map(([id, entry]) => ({ memoryRecordId: id, score: entry.score, metadata: { ledger_ref: { stringValue: entry.ref } } }));
    return { memoryRecordSummaries: hits };
  });
});

// Re-check of PR #1113, finding 4762751905: revoke's best-effort index delete.

describe('recheck 4762751905: revoke index delete', () => {
  test('A1 the index delete throws on every revoke: the tombstone commits first, and the surviving entry is never served', async () => {
    await learn(task('task1'));
    await learn(task('task2'), `${CLAIM} Second lesson.`);
    const statusAtDelete: string[] = [];
    const base = mockIndexSend.getMockImplementation()!;
    mockIndexSend.mockImplementation(async (cmd: Command) => {
      if (cmd._type === 'BatchDelete') {
        statusAtDelete.push(episode('task1')!.status);

        // eslint-disable-next-line no-throw-literal -- revoke must also survive a rejection that is not an Error
        throw 'string failure, not an Error';
      }
      return base(cmd);
    });

    const first = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });
    const second = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    expect(statusAtDelete).toEqual(['revoked', 'revoked']);
    expect(first).toMatchObject({
      revoked: ['ep_task1@1'], index_deleted: [], index_delete_failed: [{ ref: 'ep_task1@1', error: 'string failure, not an Error' }],
    });
    expect(second).toMatchObject({
      already_revoked: true, index_deleted: [], index_delete_failed: [{ ref: 'ep_task1@1', error: 'string failure, not an Error' }],
    });
    expect(episode('task1')).toMatchObject({ status: 'revoked', tombstone: { reason: 'stale', approver: 'operator:dana' } });

    // The index now returns only the revoked entry: the other record drops out of the top K.
    for (const [id, entry] of index) if (entry.ref !== 'ep_task1@1') index.delete(id);
    expect(index.size).toBe(1);
    const pack = await loadMemoryPack({ ...task('task5'), status: 'HYDRATING' }, { memoryId: 'mem-1', screen: passScreen });

    expect(pack.manifest.retrieval).toBe('ledger_fallback');
    expect(pack.memoryUsed.members.map(m => m.ref)).toEqual(['ep_task2@1']);
    expect(pack.manifest.dropped).toEqual([
      { record_id: 'ep_task1', version: 1, included: false, reason: 'tombstoned', status: 'revoked' },
    ]);
    expect(JSON.stringify(pack.memoryContext)).not.toContain('ep_task1');
  });

  test('A2 the tombstone transaction fails: revoke rejects, no index delete is attempted, the record stays active', async () => {
    await learn(task('task1'));
    ledger.before = cmd => { if (cmd._type === 'TransactWrite') throw new Error('ddb down'); };

    await expect(runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' })).rejects.toThrow();

    expect(mockIndexSend.mock.calls.filter(c => c[0]._type === 'BatchDelete')).toHaveLength(0);
    expect(index.size).toBe(1);
    expect(episode('task1')!.status).toBe('active');
  });
});
