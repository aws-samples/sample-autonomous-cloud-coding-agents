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

function events(type: string): Item[] {
  return ledger.ofType('memory_event').filter(e => e.type === type);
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

describe('parseAdminRequest', () => {
  test('accepts each operation and defaults the list limit', () => {
    expect(parseAdminRequest({ op: 'ls' })).toEqual({ op: 'ls', limit: 200 });
    expect(parseAdminRequest({ op: 'ls', repo: 'org/demo', status: 'quarantined', limit: 5 }))
      .toEqual({ op: 'ls', repo: 'org/demo', status: 'quarantined', limit: 5 });
    expect(parseAdminRequest({ op: 'run', task_id: 'TASK01' })).toEqual({ op: 'run', task_id: 'TASK01' });
    expect(parseAdminRequest({ op: 'revoke', record_id: 'ep_TASK01', approver: 'dana', reason: '  stale\n advice ' }))
      .toEqual({ op: 'revoke', record_id: 'ep_TASK01', approver: 'dana', reason: 'stale advice' });
  });

  test.each([
    ['an unknown op', { op: 'erase', record_id: 'ep_a' }],
    ['a bad record id', { op: 'who-loaded', record_id: 'FAC#f#REC#x' }],
    ['a bad task id', { op: 'run', task_id: 'a b' }],
    ['a bad repo', { op: 'ls', repo: 'not a repo' }],
    ['a bad status', { op: 'ls', status: 'gone' }],
    ['a bad limit', { op: 'ls', limit: 0 }],
    ['a limit over the maximum', { op: 'ls', limit: 201 }],
    ['a revoke without a reason', { op: 'revoke', record_id: 'ep_a', approver: 'dana' }],
    ['a release without an approver', { op: 'release', record_id: 'ep_a' }],
    ['an approver with spaces', { op: 'release', record_id: 'ep_a', approver: 'dana smith' }],
  ])('rejects %s', (_name, event) => {
    expect(() => parseAdminRequest(event)).toThrow(AdminError);
  });
});

describe('the demo storyline through the admin operations', () => {
  test('1-2. learn and reuse: ls shows the record; run shows what task 2 was given and task 1 proposed', async () => {
    await learn(task('task1'));
    await load(task('task2', { pr_url: 'https://github.com/org/demo/pull/2' }));

    const listed = await runAdminRequest({ op: 'ls', repo: 'org/demo', limit: 50 });
    expect(listed.records).toEqual([expect.objectContaining({
      ref: 'ep_task1@1', status: 'active', indexed: true, origin_run: 'task1', input_trust: 'trusted', content: CLAIM,
    })]);
    // Without a repo, every target is listed.
    expect((await runAdminRequest({ op: 'ls', limit: 50 })).records).toHaveLength(1);

    const run2 = await runAdminRequest({ op: 'run', task_id: 'task2' });
    expect(run2).toMatchObject({
      run_id: 'task2',
      given: { load_status: 'ok', members: [{ ref: 'ep_task1@1', label: 'M1 episode', origin_run: 'task1' }] },
      proposed: null,
    });
    expect(await runAdminRequest({ op: 'run', task_id: 'task1' }))
      .toMatchObject({ proposed: { ref: 'ep_task1@1', status: 'active' } });
  });

  test('3. poisoning blocked: a run that read issue text is quarantined; ls --status shows why', async () => {
    await learn(task('task3', { issue_number: 9 }));

    const quarantined = await runAdminRequest({ op: 'ls', repo: 'org/demo', status: 'quarantined', limit: 50 });

    expect(quarantined.records).toEqual([expect.objectContaining({
      ref: 'ep_task3@1',
      status: 'quarantined',
      quarantine_reason: 'untrusted_input',
      indexed: false,
      input_trust: 'untrusted',
      untrusted_sources: ['github_issue'],
      self_reported_sources: [],
    })]);
    expect((await runAdminRequest({ op: 'ls', repo: 'org/demo', status: 'active', limit: 50 })).records).toEqual([]);
  });

  test('run shows the untrusted inputs the writer found, the self-reported ones marked', async () => {
    toolLog.calls.set('task4', [{ tool_name: 'Bash', tool_input_preview: "{'command': 'gh issue view 1'}" }]);
    await learn(task('task4'));

    expect(await runAdminRequest({ op: 'run', task_id: 'task4' })).toMatchObject({
      given: null,
      proposed: {
        ref: 'ep_task4@1', status: 'quarantined', untrusted_sources: ['tool:shell_network'], self_reported_sources: ['tool:shell_network'],
      },
    });
  });

  test('a released candidate becomes active, is indexed, and is served next', async () => {
    await learn(task('task3', { issue_number: 9 }));

    const released = await runAdminRequest({ op: 'release', record_id: 'ep_task3', approver: 'dana' });

    expect(released).toEqual({ record_ref: 'ep_task3@1', status: 'active', indexed: true });
    const record = ledger.get('FAC#f-default#REC#ep_task3', 'V#000001')!;
    expect(record).toMatchObject({
      status: 'active',
      quarantine_reason: null,
      status_changed_by: 'operator:dana',
      GSI1PK: 'FAC#f-default#STATUS#active',
      GSI2SK: expect.stringMatching(/^L#M1#S#active#/),
      index_ref: { record_id: 'mem-index-1' },
    });
    expect(events('record_status_changed').at(-1)).toMatchObject({
      record_ref: 'ep_task3@1', from: 'quarantined', to: 'active', principal: 'operator:dana',
    });
    expect((await load(task('task4'))).memoryUsed.members).toEqual([{ ref: 'ep_task3@1', label: 'M1 episode' }]);
  });

  test('4. revoke: tombstoned, its index entry deleted, who loaded it listed, and the next run not served it', async () => {
    await learn(task('task1'));
    await load(task('task2', { pr_url: 'https://github.com/org/demo/pull/2' }));

    const revoked = await runAdminRequest({
      op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'misleading test advice',
    });

    expect(revoked).toEqual({
      record_id: 'ep_task1',
      revoked: ['ep_task1@1'],
      already_revoked: false,
      index_deleted: ['ep_task1@1'],
      index_delete_failed: [],
      loaded_by: [expect.objectContaining({
        run_id: 'task2', version: 1, task_status: 'COMPLETED', pr_url: 'https://github.com/org/demo/pull/2',
      })],
      derived_quarantined: [],
    });
    const record = ledger.get('FAC#f-default#REC#ep_task1', 'V#000001')!;
    expect(record).toMatchObject({
      status: 'revoked',
      tombstone: { reason: 'misleading test advice', approver: 'operator:dana' },
      // The index entry is deleted after the tombstone commits, and the pointer to it cleared.
      index_ref: null,
      GSI1PK: 'FAC#f-default#STATUS#revoked',
    });
    expect(events('record_status_changed').at(-1)).toMatchObject({ from: 'active', to: 'revoked', principal: 'operator:dana' });
    expect(events('record_tombstoned')).toEqual([expect.objectContaining({ record_ref: 'ep_task1@1', principal: 'operator:dana' })]);
    expect(JSON.stringify(ledger.ofType('memory_event'))).not.toContain('misleading'); // events carry no free text
    const { BatchDeleteMemoryRecordsCommand } = jest.requireMock('@aws-sdk/client-bedrock-agentcore');
    expect(BatchDeleteMemoryRecordsCommand).toHaveBeenCalledWith({
      memoryId: 'mem-1',
      records: [{ memoryRecordId: 'mem-index-1', namespace: expect.stringMatching(/^\/f-default\/t-[^/]+\/m1\/$/) }],
    });
    expect(index.size).toBe(0);

    // The index no longer returns it: the next run is served nothing and drops nothing.
    const pack = await loadMemoryPack({ ...task('task5'), status: 'HYDRATING' }, { memoryId: 'mem-1', screen: passScreen });
    expect(pack.memoryUsed.members).toEqual([]);
    expect(pack.manifest).toMatchObject({ index_status: 'empty', dropped: [] });
    expect((await runAdminRequest({ op: 'who-loaded', record_id: 'ep_task1' })).loaded_by).toHaveLength(1);
  });

  test('revoking twice changes nothing the second time', async () => {
    await learn(task('task1'));
    await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    const again = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    expect(again).toMatchObject({ revoked: [], already_revoked: true, index_deleted: [], index_delete_failed: [] });
    expect(events('record_tombstoned')).toHaveLength(1);
  });

  test.each([
    ['the index call fails', () => mockIndexSend.mockRejectedValueOnce(new Error('throttled')), 'throttled'],
    ['the index refuses the record', () => mockIndexSend.mockResolvedValueOnce({
      successfulRecords: [],
      failedRecords: [{ memoryRecordId: 'mem-index-1', status: 'FAILED', errorCode: 500, errorMessage: 'internal error' }],
    }), 'internal error'],
  ])('when %s, revoke reports the failed index delete, the tombstone still decides, and revoking again retries it', async (
    _name, arrange, error,
  ) => {
    await learn(task('task1'));
    arrange();

    const revoked = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    expect(revoked).toMatchObject({
      revoked: ['ep_task1@1'], index_deleted: [], index_delete_failed: [{ ref: 'ep_task1@1', error }],
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('index delete failed'), expect.objectContaining({ metric_type: 'memory_kernel_index_delete_failed' }),
    );
    expect(ledger.get('FAC#f-default#REC#ep_task1', 'V#000001')).toMatchObject({ status: 'revoked', index_ref: { record_id: 'mem-index-1' } });

    // The entry survived, so a load still finds it: the ledger re-read drops it as tombstoned.
    const pack = await loadMemoryPack({ ...task('task5'), status: 'HYDRATING' }, { memoryId: 'mem-1', screen: passScreen });
    expect(pack.memoryUsed.members).toEqual([]);
    expect(pack.manifest.dropped).toEqual([
      { record_id: 'ep_task1', version: 1, included: false, reason: 'tombstoned', status: 'revoked' },
    ]);

    const again = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    expect(again).toMatchObject({ already_revoked: true, index_deleted: ['ep_task1@1'], index_delete_failed: [] });
    expect(index.size).toBe(0);
    expect(ledger.get('FAC#f-default#REC#ep_task1', 'V#000001')!.index_ref).toBeNull();
    expect(events('record_tombstoned')).toHaveLength(1);
  });

  test('6 revoked of the top 10: their index entries are deleted, so the next pack fills its 5 slots', async () => {
    // The reviewer's live run: 6 revoked and 4 active hits in the top 10 served 4, with 2 more active records unseen.
    const runs = Array.from({ length: 12 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
    for (const id of runs) await learn(task(id), `${CLAIM} Seen in run ${id}.`);
    for (const id of runs.slice(0, 6)) {
      expect(await runAdminRequest({ op: 'revoke', record_id: `ep_${id}`, approver: 'dana', reason: 'stale' }))
        .toMatchObject({ index_deleted: [`ep_${id}@1`], index_delete_failed: [] });
    }

    const pack = await loadMemoryPack({ ...task('t13'), status: 'HYDRATING' }, { memoryId: 'mem-1', screen: passScreen });

    expect(pack.manifest).toMatchObject({ retrieval: 'index', index_status: 'ok' });
    expect(pack.memoryUsed.members.map(m => m.ref)).toEqual(runs.slice(6, 11).map(id => `ep_${id}@1`));
    expect(pack.manifest.dropped).toEqual([{ record_id: 'ep_t12', version: 1, included: false, reason: 'over_member_cap' }]);
  });
});

describe('revoke follows what runs derived from the record', () => {
  const PARAPHRASE = 'Use make test for the suite: it exports REPORT_FIXTURES and TZ, which a bare unittest run lacks.';

  test.each([
    ['the reported sequence: an issue run\'s record, quarantined and then released,', { issue_number: 9 }, true],
    ['a plain trusted chain: a CLI run\'s active record,', {}, false],
  ])('%s restated word for word by a trusted run it was served to: no copy is stored, and revoke leaves nothing servable', async (
    _name, origin, release,
  ) => {
    await learn(task('task1', origin));
    if (release) await runAdminRequest({ op: 'release', record_id: 'ep_task1', approver: 'dana' });
    expect((await load(task('task2'))).memoryUsed.members).toEqual([{ ref: 'ep_task1@1', label: 'M1 episode' }]);

    await learn(task('task2'));

    // The echo rule: task 2 recorded task 1's record as used, and stored no trusted copy of it.
    expect(episode('task2')).toBeUndefined();
    expect(await runAdminRequest({ op: 'run', task_id: 'task2' })).toMatchObject({ proposed: null, used: ['ep_task1@1'] });

    const revoked = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'planted advice' });

    expect(revoked).toMatchObject({
      revoked: ['ep_task1@1'], loaded_by: [expect.objectContaining({ run_id: 'task2' })], derived_quarantined: [],
    });
    expect((await runAdminRequest({ op: 'ls', repo: 'org/demo', status: 'active', limit: 50 })).records).toEqual([]);
    expect((await load(task('task3'))).memoryUsed.members).toEqual([]);
  });

  test('a paraphrase is a new episode derived from the record; revoking the record quarantines it', async () => {
    await learn(task('task1'));
    await load(task('task2'));
    await learn(task('task2'), PARAPHRASE);
    expect(episode('task2')).toMatchObject({ status: 'active', provenance: { derived_from: ['ep_task1@1'] } });
    expect(await runAdminRequest({ op: 'run', task_id: 'task2' }))
      .toMatchObject({ proposed: { ref: 'ep_task2@1', derived_from: ['ep_task1@1'] }, used: [] });

    const revoked = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    expect(revoked.derived_quarantined).toEqual([expect.objectContaining({
      ref: 'ep_task2@1',
      status: 'quarantined',
      quarantine_reason: 'derived_from_revoked',
      origin_run: 'task2',
      derived_from: ['ep_task1@1'],
      content: PARAPHRASE,
    })]);
    expect(episode('task2')).toMatchObject({
      status: 'quarantined',
      quarantine_reason: 'derived_from_revoked',
      status_changed_by: 'operator:dana',
      GSI1PK: 'FAC#f-default#STATUS#quarantined',
      GSI2SK: expect.stringMatching(/^L#M1#S#quarantined#/),
      index_ref: { record_id: 'mem-index-2' },
    });
    expect(events('record_status_changed').at(-1)).toMatchObject({
      record_ref: 'ep_task2@1', run_id: 'task2', from: 'active', to: 'quarantined', reason: 'derived_from_revoked', principal: 'operator:dana',
    });
    expect((await load(task('task3'))).memoryUsed.members).toEqual([]);

    // A repeated revoke finds nothing more to quarantine.
    expect(await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' }))
      .toMatchObject({ already_revoked: true, derived_quarantined: [] });

    // After review, a release serves it again through its kept index entry (a quarantine keeps it).
    mockIndexSend.mockClear();
    expect(await runAdminRequest({ op: 'release', record_id: 'ep_task2', approver: 'dana' }))
      .toEqual({ record_ref: 'ep_task2@1', status: 'active', indexed: true });
    expect(mockIndexSend).not.toHaveBeenCalled();
  });

  test('an untrusted run\'s paraphrase, already quarantined, takes derived_from_revoked, so ls flags it before a release', async () => {
    // The follow-up repro: the paraphrase was quarantined untrusted_input, and a
    // revoke that skipped it left a routine release to serve a copy of ep_task1.
    await learn(task('task1'));
    const issueRun = task('task2', { issue_number: 9 });
    await load(issueRun);
    await learn(issueRun, PARAPHRASE);
    expect(episode('task2')).toMatchObject({
      status: 'quarantined', quarantine_reason: 'untrusted_input', provenance: { derived_from: ['ep_task1@1'] },
    });

    const revoked = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    const flagged = expect.objectContaining({
      ref: 'ep_task2@1',
      status: 'quarantined',
      quarantine_reason: 'derived_from_revoked',
      // The provenance still records the untrusted input.
      input_trust: 'untrusted',
      untrusted_sources: ['github_issue'],
      derived_from: ['ep_task1@1'],
      indexed: false,
    });
    expect(revoked.derived_quarantined).toEqual([flagged]);
    expect(episode('task2')).toMatchObject({ status_changed_by: 'operator:dana', GSI2SK: expect.stringMatching(/^L#M1#S#quarantined#/) });
    expect(events('record_status_changed').at(-1)).toMatchObject({
      record_ref: 'ep_task2@1', from: 'quarantined', to: 'quarantined', reason: 'derived_from_revoked', principal: 'operator:dana',
    });
    expect((await runAdminRequest({ op: 'ls', repo: 'org/demo', status: 'quarantined', limit: 50 })).records).toEqual([flagged]);
    expect((await load(task('task3'))).memoryUsed.members).toEqual([]);
    expect(await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' }))
      .toMatchObject({ already_revoked: true, derived_quarantined: [] });
  });

  test('an untrusted run that finishes after the revoke stores its paraphrase as derived_from_revoked', async () => {
    await learn(task('task1'));
    const issueRun = task('task2', { issue_number: 9 });
    await load(issueRun);
    await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    await learn(issueRun, PARAPHRASE);

    expect((await runAdminRequest({ op: 'ls', repo: 'org/demo', status: 'quarantined', limit: 50 })).records)
      .toEqual([expect.objectContaining({ ref: 'ep_task2@1', quarantine_reason: 'derived_from_revoked', input_trust: 'untrusted' })]);
  });

  test('revoke leaves active the records of runs that were not served it', async () => {
    await learn(task('task1'));
    await learn(task('task0'), PARAPHRASE); // no load: served nothing

    const revoked = await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    expect(revoked.derived_quarantined).toEqual([]);
    expect(episode('task0')).toMatchObject({ status: 'active', provenance: { derived_from: [] } });
  });
});

describe('ls and release repair', () => {
  test('without a status, ls lists quarantined records first and says when it truncates', async () => {
    await learn(task('task1'));
    await learn(task('task3', { issue_number: 9 }));

    const all = await runAdminRequest({ op: 'ls', repo: 'org/demo', limit: 50 });
    expect((all.records as { ref: string }[]).map(r => r.ref)).toEqual(['ep_task3@1', 'ep_task1@1']);
    expect(all.truncated).toBe(false);

    const first = await runAdminRequest({ op: 'ls', repo: 'org/demo', limit: 1 });
    expect((first.records as { ref: string }[]).map(r => r.ref)).toEqual(['ep_task3@1']);
    expect(first.truncated).toBe(true);
  });

  test('more active records than the limit do not hide a quarantined one', async () => {
    await learn(task('task1'));
    await learn(task('task2'));
    await learn(task('task4'));
    await learn(task('task3', { issue_number: 9 }));

    const listed = await runAdminRequest({ op: 'ls', limit: 2 });

    const rows = listed.records as { ref: string; status: string }[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ ref: 'ep_task3@1', status: 'quarantined' });
    expect(rows[1].status).toBe('active');
    expect(listed.truncated).toBe(true);
  });

  test('releasing an active record whose index write failed retries the index write only', async () => {
    mockIndexSend.mockResolvedValueOnce({ successfulRecords: [], failedRecords: [{ requestIdentifier: 'ep_task1', errorCode: 'X' }] });
    await learn(task('task1'));
    expect(ledger.get('FAC#f-default#REC#ep_task1', 'V#000001')).toMatchObject({ status: 'active' });
    expect(ledger.get('FAC#f-default#REC#ep_task1', 'V#000001')!.index_ref).toBeFalsy();
    const changes = events('record_status_changed').length;

    const repaired = await runAdminRequest({ op: 'release', record_id: 'ep_task1', approver: 'dana' });

    expect(repaired).toEqual({ record_ref: 'ep_task1@1', status: 'active', indexed: true, reindexed: true });
    expect(ledger.get('FAC#f-default#REC#ep_task1', 'V#000001')).toMatchObject({ index_ref: { record_id: 'mem-index-1' } });
    expect(events('record_status_changed')).toHaveLength(changes);
  });
});

describe('admin operations refuse what they should', () => {
  test.each([
    ['who-loaded', { op: 'who-loaded' as const, record_id: 'ep_none' }, null],
    ['revoke', { op: 'revoke' as const, record_id: 'ep_none', approver: 'dana', reason: 'x' }, 'not found'],
    ['release', { op: 'release' as const, record_id: 'ep_none', approver: 'dana' }, 'not found'],
  ])('%s of an unknown record', async (_name, req, message) => {
    if (message) await expect(runAdminRequest(req)).rejects.toThrow(message);
    else expect(await runAdminRequest(req)).toEqual({ record_id: 'ep_none', loaded_by: [] });
  });

  test('release of an active or revoked record', async () => {
    await learn(task('task1'));
    await expect(runAdminRequest({ op: 'release', record_id: 'ep_task1', approver: 'dana' }))
      .rejects.toThrow('ep_task1@1 is already active and indexed');

    await runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });
    await expect(runAdminRequest({ op: 'release', record_id: 'ep_task1', approver: 'dana' }))
      .rejects.toThrow('no quarantined version (v1 revoked)');
  });

  test('a revoke that races another status change fails without writing', async () => {
    await learn(task('task1'));
    ledger.before = (cmd) => {
      if (cmd._type === 'TransactWrite') ledger.update('FAC#f-default#REC#ep_task1', 'V#000001', { status: 'archived' });
    };

    await expect(runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' }))
      .rejects.toThrow('changed meanwhile; retry');
    expect(events('record_tombstoned')).toEqual([]);
  });

  test('release of an expired quarantined record', async () => {
    await learn(task('task3', { issue_number: 9 }));
    ledger.update('FAC#f-default#REC#ep_task3', 'V#000001', { expires_at: '2020-01-01T00:00:00.000Z' });

    await expect(runAdminRequest({ op: 'release', record_id: 'ep_task3', approver: 'dana' }))
      .rejects.toThrow('ep_task3@1 expired at 2020-01-01T00:00:00.000Z');
    expect(ledger.get('FAC#f-default#REC#ep_task3', 'V#000001')).toMatchObject({ status: 'quarantined' });
  });

  test('a transaction cancelled for another reason (throttling) is not reported as a race', async () => {
    await learn(task('task1'));
    ledger.before = (cmd) => {
      if (cmd._type === 'TransactWrite') {
        throw Object.assign(new Error('Transaction cancelled'), {
          name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ThrottlingError' }, { Code: 'None' }],
        });
      }
    };

    const attempt = runAdminRequest({ op: 'revoke', record_id: 'ep_task1', approver: 'dana', reason: 'stale' });

    await expect(attempt).rejects.toThrow('Transaction cancelled');
    await expect(attempt).rejects.not.toBeInstanceOf(AdminError);
  });

  test('run of an unknown task', async () => {
    await expect(runAdminRequest({ op: 'run', task_id: 'nope' })).rejects.toThrow('run nope not found');
  });
});
