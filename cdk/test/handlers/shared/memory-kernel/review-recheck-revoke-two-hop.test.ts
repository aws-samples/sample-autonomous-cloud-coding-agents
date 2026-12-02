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
import { AdminError, parseAdminRequest, runAdminRequest } from '../../../../src/handlers/shared/memory-kernel/admin';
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

async function load(t: TaskRecord) {
  tasks.set(t.task_id, t);
  return loadMemoryPack({ ...t, status: 'HYDRATING' }, { screen: passScreen });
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

// ---------------------------------------------------------------------------
// Re-check of PR #1113, write and revoke path: the two-hop chain. The block
// named "gap: ..." asserts the behaviour as it is today; the comment above it
// says what the intent would require.
// ---------------------------------------------------------------------------

const PARA = 'Use make test for the suite: it exports REPORT_FIXTURES and TZ, which a bare unittest run lacks.';
const C3 = 'The suite must be started through the Makefile target named test, never through python -m unittest.';

async function servedTo(taskId: string): Promise<string[]> {
  return (await load(task(taskId))).memoryUsed.members.map((m: Item) => m.ref);
}

describe('gap: revoke follows one hop only (documented in README Limits)', () => {
  // Intent: revoking A also quarantines C, the record of a run that was served A's copy B but not A itself
  // (follow derived_from transitively), so nothing that descends from A is served after the revoke.
  test('A served to run 2, which writes B; B but not A served to run 3, which writes C; revoke A: C stays active and is served', async () => {
    await learn(task('task1'));
    expect(await servedTo('task2')).toEqual(['ep_task1@1']);
    await learn(task('task2'), PARA);
    expect(episode('task2')).toMatchObject({ status: 'active', provenance: { derived_from: ['ep_task1@1'] } });
    // Four newer records push A out of run 3's pack (5 members at most); B is still in it.
    for (let i = 0; i < 4; i++) await learn(task(`f${i}`), `Filler fact number ${i} about the repository layout and tooling.`);
    const run3 = await servedTo('task3');
    expect(run3).toContain('ep_task2@1');
    expect(run3).not.toContain('ep_task1@1');
    await learn(task('task3'), C3);
    expect(episode('task3')!.provenance.derived_from).toContain('ep_task2@1');
    expect(episode('task3')!.provenance.derived_from).not.toContain('ep_task1@1');

    const revoked = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'bad advice' });

    expect((revoked.derived_quarantined as Item[]).map(d => d.ref)).toEqual(['ep_task2@1']);
    expect(episode('task1')).toMatchObject({ status: 'revoked' });
    expect(episode('task2')).toMatchObject({ status: 'quarantined', quarantine_reason: 'derived_from_revoked' });
    expect(episode('task3')).toMatchObject({ status: 'active', quarantine_reason: null });
    const run4 = await servedTo('task4');
    expect(run4).toContain('ep_task3@1');
    expect(run4).not.toContain('ep_task2@1');
    expect(run4).not.toContain('ep_task1@1');
    // The harness names used above, so the shared header has no unused import.
    expect([AdminError, parseAdminRequest, FakeToolLog].every(Boolean)).toBe(true);
  });
});
