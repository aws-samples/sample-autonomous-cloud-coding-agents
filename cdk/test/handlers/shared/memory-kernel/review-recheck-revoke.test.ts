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
// Re-check of PR #1113, write and revoke path: finding "a repeated claim becomes
// trusted, and revoke misses the copy" (derived_from, the echo rule, the revoke
// cascade) and the `memctl ls` nit. Blocks named "gap: ..." assert the behaviour
// as it is today; the comment above each says what the intent would require.
// ---------------------------------------------------------------------------

const PARA = 'Use make test for the suite: it exports REPORT_FIXTURES and TZ, which a bare unittest run lacks.';
const C3 = 'The suite must be started through the Makefile target named test, never through python -m unittest.';

function state(taskId: string) {
  const e = episode(taskId);
  return e ? { status: e.status, reason: e.quarantine_reason, trust: e.provenance.input_trust, derived_from: e.provenance.derived_from } : null;
}
async function servedTo(taskId: string): Promise<string[]> {
  return (await load(task(taskId))).memoryUsed.members.map((m: Item) => m.ref);
}
async function revoke(recordId: string) {
  const r = await runAdminRequest({ op: 'revoke', record_id: recordId, approver: 'dana', reason: 'bad advice' });
  return {
    revoked: r.revoked as string[],
    already_revoked: r.already_revoked as boolean,
    derived: (r.derived_quarantined as Item[]).map(d => d.ref).sort(),
    loaded_by: (r.loaded_by as Item[]).map(l => l.run_id),
  };
}
const release = (recordId: string) => runAdminRequest({ op: 'release', record_id: recordId, approver: 'dana' });
async function activeRefs(): Promise<string[]> {
  return ((await runAdminRequest({ op: 'ls', repo: 'org/demo', status: 'active', limit: 200 })).records as Item[]).map(r => r.ref);
}

describe('recheck: derived copies and revoke', () => {
  test('the reviewer\'s sequence: quarantine, release, served to a trusted run that proposes the same text, revoke: nothing derived stays active or served', async () => {
    await learn(task('task1', { issue_number: 9 }));
    expect(state('task1')).toMatchObject({ status: 'quarantined', reason: 'untrusted_input', trust: 'untrusted' });
    await release('ep_task1');
    expect(await servedTo('task2')).toEqual(['ep_task1@1']);

    await learn(task('task2'));

    expect(episode('task2')).toBeUndefined();
    expect(await runAdminRequest({ op: 'run', task_id: 'task2' })).toMatchObject({ proposed: null, used: ['ep_task1@1'] });
    expect(await revoke('ep_task1')).toEqual({ revoked: ['ep_task1@1'], already_revoked: false, derived: [], loaded_by: ['task2'] });
    expect(await activeRefs()).toEqual([]);
    expect(await servedTo('task3')).toEqual([]);
  });

  test.each([
    ['a paraphrase', PARA],
    ['the text without its final period', CLAIM.replace(/\.$/, '')],
    ['a comma for the semicolon', CLAIM.replace(';', ',')],
    ['a trailing sentence', `${CLAIM} Always do this.`],
    ['a zero-width space inside a word', CLAIM.replace('make test', 'make\u200b test')],
  ])('%s is stored as a derived record, and revoking its source quarantines it', async (_name, text) => {
    await learn(task('task1', { issue_number: 9 }));
    await release('ep_task1');
    await servedTo('task2');

    await learn(task('task2'), text);

    expect(state('task2')).toEqual({ status: 'active', reason: null, trust: 'trusted', derived_from: ['ep_task1@1'] });
    expect((await revoke('ep_task1')).derived).toEqual(['ep_task2@1']);
    expect(state('task2')).toMatchObject({ status: 'quarantined', reason: 'derived_from_revoked' });
    expect(await servedTo('task3')).toEqual([]);
  });

  test('text that differs only by case and whitespace is an echo: nothing is stored', async () => {
    await learn(task('task1', { issue_number: 9 }));
    await release('ep_task1');
    await servedTo('task2');

    await learn(task('task2'), `  ${CLAIM.toUpperCase().replace(/ /g, '   ')} `);

    expect(episode('task2')).toBeUndefined();
    expect((await revoke('ep_task1')).derived).toEqual([]);
    expect(await servedTo('task3')).toEqual([]);
  });

  test('a run served both A and its copy B: revoking A quarantines B and the run\'s record C', async () => {
    await learn(task('task1'));
    await servedTo('task2');
    await learn(task('task2'), PARA);
    expect((await servedTo('task3')).sort()).toEqual(['ep_task1@1', 'ep_task2@1']);
    await learn(task('task3'), C3);
    expect(state('task3')).toMatchObject({ status: 'active' });

    expect((await revoke('ep_task1')).derived).toEqual(['ep_task2@1', 'ep_task3@1']);

    expect(state('task2')).toMatchObject({ status: 'quarantined', reason: 'derived_from_revoked' });
    expect(state('task3')).toMatchObject({ status: 'quarantined', reason: 'derived_from_revoked' });
    expect(await servedTo('task4')).toEqual([]);
  });

  test('an echo chain: run 3 restates the copy B word for word, stores nothing, and revoking A leaves nothing served', async () => {
    await learn(task('task1'));
    await servedTo('task2');
    await learn(task('task2'), PARA);
    await servedTo('task3');

    await learn(task('task3'), PARA);

    expect(episode('task3')).toBeUndefined();
    await revoke('ep_task1');
    expect(state('task2')).toMatchObject({ status: 'quarantined', reason: 'derived_from_revoked' });
    expect(await servedTo('task4')).toEqual([]);
  });

  test('a trusted run whose source was revoked before it finished stores its paraphrase quarantined', async () => {
    await learn(task('task1'));
    await servedTo('task2');
    await revoke('ep_task1');

    await learn(task('task2'), PARA);

    expect(state('task2')).toEqual({ status: 'quarantined', reason: 'derived_from_revoked', trust: 'trusted', derived_from: ['ep_task1@1'] });
  });

  test('a run whose source was revoked before it finished and that restates it word for word stores nothing', async () => {
    await learn(task('task1'));
    await servedTo('task2');
    await revoke('ep_task1');

    await learn(task('task2'));

    expect(episode('task2')).toBeUndefined();
    expect(await runAdminRequest({ op: 'run', task_id: 'task2' })).toMatchObject({ proposed: null, used: ['ep_task1@1'] });
  });

  test('a released derived record is served again, and revoking twice with no release in between changes nothing', async () => {
    await learn(task('task1'));
    await servedTo('task2');
    await learn(task('task2'), PARA);
    await revoke('ep_task1');

    expect(await revoke('ep_task1')).toMatchObject({ revoked: [], already_revoked: true, derived: [] });
    expect(await release('ep_task2')).toEqual({ record_ref: 'ep_task2@1', status: 'active', indexed: true });
    expect(await servedTo('task3')).toEqual(['ep_task2@1']);
  });

  test('a second load attempt of the same run keeps the served record in its manifest', async () => {
    await learn(task('task1'));
    expect(await servedTo('task2')).toEqual(['ep_task1@1']);
    expect(await servedTo('task2')).toEqual(['ep_task1@1']);
    expect(ledger.manifest('task2')!.members.map(m => m.record_id)).toEqual(['ep_task1']);
  });
});

describe('gap: a repeated revoke quarantines again a derived record an operator released', () => {
  // Intent: a record released after review stays active when the same source is revoked a second time
  // (or the README says a repeated revoke undoes the release).
  test('revoke A, release B after review, revoke A again: B is quarantined again', async () => {
    await learn(task('task1'));
    await servedTo('task2');
    await learn(task('task2'), PARA);
    await revoke('ep_task1');
    await release('ep_task2');
    expect(state('task2')).toMatchObject({ status: 'active', reason: null });

    expect(await revoke('ep_task1')).toMatchObject({ already_revoked: true, derived: ['ep_task2@1'] });

    expect(state('task2')).toMatchObject({ status: 'quarantined', reason: 'derived_from_revoked' });
    expect(await revoke('ep_task1')).toMatchObject({ already_revoked: true, derived: [] });
  });
});

describe('gap: derived_from comes from the manifest alone, not from the load items', () => {
  // Intent: a run whose LOAD# item shows it was served the record is treated as derived from it (or quarantined)
  // even when its manifest is gone or lists no members. Synthetic ledger state: no code path was found that makes it.
  test.each([
    ['deleted', (key: string) => { ledger.items.delete(key); }],
    ['emptied of members', (key: string) => { ledger.items.set(key, { ...ledger.items.get(key)!, members: [] }); }],
    ['without a members attribute', (key: string) => { const m = { ...ledger.items.get(key)! }; delete m.members; ledger.items.set(key, m); }],
  ])('manifest %s after the load: the restated claim is stored as an active trusted copy that the revoke misses', async (_name, tamper) => {
    await learn(task('task1', { issue_number: 9 }));
    await release('ep_task1');
    expect(await servedTo('task2')).toEqual(['ep_task1@1']);
    tamper('FAC#f-default#RUN#task2|PACK#pk_task2');
    expect(ledger.loadItems('task2')).toHaveLength(1);

    await learn(task('task2'));

    expect(state('task2')).toEqual({ status: 'active', reason: null, trust: 'trusted', derived_from: [] });
    expect(await revoke('ep_task1')).toMatchObject({ derived: [], loaded_by: ['task2'] });
    expect(state('task2')).toMatchObject({ status: 'active' });
    expect(await servedTo('task3')).toEqual(['ep_task2@1']);
  });
});

describe('gap: a run that was not served a revoked record can store its text again', () => {
  // Intent (README follow-up "Reinforce a repeated claim"; outside the stated fix): a claim equal to a
  // revoked record of the same target is not stored active without review.
  test('the revoked record\'s exact text, proposed by a trusted run that loaded nothing, is stored active', async () => {
    await learn(task('task1'));
    await revoke('ep_task1');

    await learn(task('task5'));

    expect(state('task5')).toEqual({ status: 'active', reason: null, trust: 'trusted', derived_from: [] });
  });
});

describe('recheck: ls with more records than the limit', () => {
  const rows = async (req: Parameters<typeof runAdminRequest>[0]) => {
    const listed = await runAdminRequest(req);
    const records = listed.records as { ref: string; status: string }[];
    return { records, truncated: listed.truncated, count: (status: string) => records.filter(r => r.status === status).length };
  };

  test('a limit above 200 is refused', () => {
    expect(() => parseAdminRequest({ op: 'ls', limit: 201 })).toThrow(AdminError);
    expect(parseAdminRequest({ op: 'ls', limit: 200 })).toEqual({ op: 'ls', limit: 200 });
  });

  test('205 active records and 3 older quarantined ones, limit 200: the quarantined ones come first', async () => {
    for (let i = 0; i < 3; i++) await learn(task(`q${i}`, { issue_number: 9 }), `${CLAIM} q${i}`);
    for (let i = 0; i < 205; i++) await learn(task(`a${i}`), `${CLAIM} a${i}`);

    const listed = await rows({ op: 'ls', limit: 200 });

    expect(listed.records).toHaveLength(200);
    expect(listed.truncated).toBe(true);
    expect(listed.records.slice(0, 3).map(r => r.status)).toEqual(['quarantined', 'quarantined', 'quarantined']);
    expect(listed.count('quarantined')).toBe(3);
    expect(listed.count('active')).toBe(197);
  });

  test('205 active records of one repo do not hide a quarantined record of another repo', async () => {
    for (let i = 0; i < 205; i++) await learn(task(`a${i}`), `${CLAIM} a${i}`);
    await learn(task('zq', { repo: 'Org/Zeta', issue_number: 9 }), `${CLAIM} zq`);

    const listed = await rows({ op: 'ls', limit: 200 });

    expect(listed.records[0]).toMatchObject({ ref: 'ep_zq@1', status: 'quarantined' });
    expect(listed.truncated).toBe(true);
  });

  // Documented (README memctl: no pagination): past 200 quarantined records the rest cannot be listed; the output says it is cut short.
  test('201 quarantined records, limit 200: one is not listed, and the list says it is truncated', async () => {
    for (let i = 0; i < 201; i++) await learn(task(`q${i}`, { issue_number: 9 }), `${CLAIM} q${i}`);
    for (let i = 0; i < 5; i++) await learn(task(`a${i}`), `${CLAIM} a${i}`);

    const all = await rows({ op: 'ls', limit: 200 });
    const onlyQuarantined = await rows({ op: 'ls', limit: 200, status: 'quarantined' });

    expect(all.count('quarantined')).toBe(200);
    expect(all.count('active')).toBe(0);
    expect(all.truncated).toBe(true);
    expect(onlyQuarantined.records).toHaveLength(200);
    expect(onlyQuarantined.truncated).toBe(true);
  });
});

describe('gap: the admin function\'s own default list limit is still 50', () => {
  // Intent ("memctl ls defaults to 200"): true of memctl.py, which always sends limit 200; a direct invoke of
  // the admin function without a limit would default to 200 as well.
  test('ls without a limit lists 50 records, the quarantined ones first', async () => {
    expect(parseAdminRequest({ op: 'ls' })).toEqual({ op: 'ls', limit: 50 });
    for (let i = 0; i < 3; i++) await learn(task(`q${i}`, { issue_number: 9 }), `${CLAIM} q${i}`);
    for (let i = 0; i < 60; i++) await learn(task(`a${i}`), `${CLAIM} a${i}`);

    const listed = await runAdminRequest(parseAdminRequest({ op: 'ls' }));

    const records = listed.records as { status: string }[];
    expect(records).toHaveLength(50);
    expect(records.filter(r => r.status === 'quarantined')).toHaveLength(3);
    expect(listed.truncated).toBe(true);
  });
});
