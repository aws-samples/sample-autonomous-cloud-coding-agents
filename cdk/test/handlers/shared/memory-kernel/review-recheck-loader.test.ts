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

import { createHash } from 'crypto';

// --- Mocks ---
const mockDdbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
  DeleteCommand: jest.fn((input: unknown) => ({ _type: 'Delete', input })),
}));
const mockIndexSend = jest.fn();
jest.mock('@aws-sdk/client-bedrock-agentcore', () => ({
  BedrockAgentCoreClient: jest.fn(() => ({ send: mockIndexSend })),
  RetrieveMemoryRecordsCommand: jest.fn((input: unknown) => ({ _type: 'Retrieve', input })),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() };
mockLogger.child.mockReturnValue(mockLogger);
jest.mock('../../../../src/handlers/shared/logger', () => ({ logger: mockLogger }));

process.env.MEMORY_LEDGER_TABLE_NAME = 'MemoryLedger';

import {
  type MemoryRecordItem,
  type RecordStatus,
  recordIndexKeys,
} from '../../../../src/handlers/shared/memory-kernel/ledger';
import {
  loadMemoryPack,
  type PackScreener,
} from '../../../../src/handlers/shared/memory-kernel/loader';
import type { TaskRecord } from '../../../../src/handlers/shared/types';
import { type Command, FakeLedger, type Item } from './fake-ledger';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TARGET_ID = 't-01TARGET';
const REPO = 'Org/Repo';

const baseTask: TaskRecord = {
  task_id: 'task-2',
  user_id: 'user-1',
  status: 'HYDRATING',
  repo: REPO,
  task_description: 'Fix the failing test suite',
  branch_name: 'bgagent/task-2/fix',
  channel_source: 'api',
  status_created_at: 'HYDRATING#2026-11-03T00:00:00Z',
  created_at: '2026-11-03T00:00:00Z',
  updated_at: '2026-11-03T00:00:00Z',
  resolved_workflow: { id: 'coding/new-task-v1', version: '1' },
};

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

interface RecordOptions {
  version?: number;
  status?: RecordStatus;
  content?: string;
  target?: string;
  originRun?: string;
  createdAt?: string;
  expiresAt?: string;
  tombstone?: { reason: string; approver: string } | null;
  evalRun?: boolean;
  contentSha?: string;
  visibility?: 'private' | 'target';
  principals?: string[];
}

function makeRecord(id: string, opts: RecordOptions = {}): MemoryRecordItem {
  const version = opts.version ?? 1;
  const status = opts.status ?? 'active';
  const content = opts.content ?? `Run tests with make test (${id}).`;
  const createdAt = opts.createdAt ?? '2026-11-01T00:00:00.000Z';
  const scope = { factory: 'f-default', target: opts.target ?? TARGET_ID, work_item: null };
  return {
    PK: `FAC#f-default#REC#${id}`,
    SK: `V#${String(version).padStart(6, '0')}`,
    entity_type: 'memory_record',
    schema_version: 1,
    id,
    version,
    supersedes: version > 1 ? `${id}@${version - 1}` : null,
    layer: 'M1',
    content,
    content_format: 'text/plain',
    scope,
    visibility: opts.visibility ?? 'target',
    data_class: 'memory:target-private',
    trust: 0.5,
    provenance: {
      run_ids: [opts.originRun ?? `run-of-${id}`],
      run_count: 1,
      principals: opts.principals ?? ['user-0'],
      source_type: 'task_debrief_claim',
      input_trust: 'trusted',
      written_by: 'kernel:writer',
      content_sha256: opts.contentSha ?? sha256(content),
    },
    outcome: 'pending',
    status,
    status_changed_at: createdAt,
    status_changed_by: 'kernel:writer',
    created_at: createdAt,
    expires_at: opts.expiresAt ?? '2099-01-01T00:00:00.000Z',
    tombstone: opts.tombstone ?? null,
    index_ref: null,
    ...(opts.evalRun && { eval_run: true }),
    ...recordIndexKeys({ id, version, layer: 'M1', created_at: createdAt, scope }, status, createdAt),
  };
}

function seedTarget(ledger: FakeLedger, overrides: Item = {}): void {
  ledger.put({
    PK: 'FAC#f-default#PTGT#scm:github:org/repo',
    SK: 'META',
    entity_type: 'target',
    schema_version: 1,
    target_id: TARGET_ID,
    provider_id: 'scm:github:org/repo',
    display_name: REPO,
    onboarding_state: 'active',
    serving: 'on',
    created_at: '2026-11-01T00:00:00.000Z',
    ...overrides,
  });
}

function indexHit(ref: string | undefined, score = 0.8, recordId = `mem-${ref ?? 'orphan'}`): Item {
  return {
    memoryRecordId: recordId,
    content: { text: 'index copy' },
    memoryStrategyId: 'none',
    namespaces: [`/f-default/${TARGET_ID}/m1/`],
    createdAt: new Date(),
    score,
    ...(ref && { metadata: { ledger_ref: { stringValue: ref } } }),
  };
}

const passScreen: PackScreener = async () => 'passed';
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
};

let ledger: FakeLedger;

beforeEach(() => {
  jest.clearAllMocks();
  mockLogger.child.mockReturnValue(mockLogger);
  ledger = new FakeLedger();
  mockDdbSend.mockImplementation((cmd: Command) => ledger.send(cmd));
  mockIndexSend.mockResolvedValue({ memoryRecordSummaries: [] });
});

// Re-check of PR #1113, finding 4762751905 (ledger fallback) and the concurrent-lookup nit.

const REV = { status: 'revoked' as const, tombstone: { reason: 'stale', approver: 'operator:dana' } };
const servedIds = (): string[] => ledger.manifest('task-2')!.members.map(m => m.record_id);
const droppedReasons = (): string[] => ledger.manifest('task-2')!.dropped.map(d => `${d.record_id}:${d.reason}`);
const revokeOnLoadPut = (recordId: string) => (cmd: Command): void => {
  if (cmd._type === 'Put' && cmd.input.Item.entity_type === 'load') {
    ledger.update(`FAC#f-default#REC#${recordId}`, 'V#000001', { status: 'revoked', tombstone: { reason: 'x', approver: 'o' } });
  }
};

describe('recheck 4762751905: ledger fallback', () => {
  test('L1 reviewer case: 1 revoked index hit, 1 active record in the ledger, serves the active record', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_REV', REV));
    ledger.put(makeRecord('ep_OK'));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_REV@1', 0.9)] });

    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual(['ep_OK']);
    expect(result.memoryContext?.past_episodes).toHaveLength(1);
    expect(ledger.manifest('task-2')).toMatchObject({ retrieval: 'ledger_fallback', index_status: 'ok' });
    expect(droppedReasons()).toEqual(['ep_REV:tombstoned']);
  });

  // Documented in the README Limits ("It does not top up a pack"): not a gap against the stated fix.
  test.each([[6, 4], [9, 1]])('L2 partial: %i revoked + %i active hits serve only the active hits, with 6 more active in the ledger', async (nRev, nAct) => {
    seedTarget(ledger);
    const revoked = Array.from({ length: nRev }, (_, i) => `ep_R${i}`);
    const active = Array.from({ length: nAct }, (_, i) => `ep_A${i}`);
    revoked.forEach(id => ledger.put(makeRecord(id, REV)));
    active.forEach(id => ledger.put(makeRecord(id)));
    Array.from({ length: 6 }, (_, i) => `ep_X${i}`).forEach(id => ledger.put(makeRecord(id)));
    mockIndexSend.mockResolvedValueOnce({
      memoryRecordSummaries: [...revoked, ...active].map((id, i) => indexHit(`${id}@1`, 0.99 - i / 100)),
    });

    await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual(active);
    expect(ledger.manifest('task-2')!.retrieval).toBe('index');
    expect(droppedReasons()).toEqual(revoked.map(id => `${id}:tombstoned`));
  });

  test('L3 all 10 hits expired, 3 newer unexpired records in the ledger: fallback serves them newest first', async () => {
    seedTarget(ledger);
    const expired = Array.from({ length: 10 }, (_, i) => `ep_E${i}`);
    expired.forEach(id => ledger.put(makeRecord(id, { expiresAt: '2020-01-01T00:00:00.000Z', createdAt: '2026-09-01T00:00:00.000Z' })));
    ['ep_N1', 'ep_N2', 'ep_N3'].forEach((id, i) => ledger.put(makeRecord(id, { createdAt: `2026-11-0${i + 1}T00:00:00.000Z` })));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: expired.map((id, i) => indexHit(`${id}@1`, 0.99 - i / 100)) });

    await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual(['ep_N3', 'ep_N2', 'ep_N1']);
    expect(ledger.manifest('task-2')!.retrieval).toBe('ledger_fallback');
  });

  test('L4 10 hits that are not in the ledger: fallback serves the active record', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_OK'));
    mockIndexSend.mockResolvedValueOnce({
      memoryRecordSummaries: Array.from({ length: 10 }, (_, i) => indexHit(`ep_GHOST${i}@1`, 0.9 - i / 100)),
    });

    await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual(['ep_OK']);
    expect(ledger.manifest('task-2')!.retrieval).toBe('ledger_fallback');
    expect(ledger.manifest('task-2')!.dropped.filter(d => d.reason === 'not_in_ledger')).toHaveLength(10);
  });

  test('L5 the ledger target query throws during fallback: fails open, nothing served, no load items', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_REV', REV));
    ledger.put(makeRecord('ep_OK'));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_REV@1', 0.9)] });
    ledger.before = cmd => { if (cmd._type === 'Query' && cmd.input.IndexName) throw new Error('GSI throttled'); };

    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(result.memoryContext).toBeUndefined();
    expect(result.memoryUsed).toMatchObject({ load_status: 'ledger_unavailable', members: [] });
    expect(ledger.manifest('task-2')!.load_status).toBe('ledger_unavailable');
    expect(ledger.loadItems('task-2')).toEqual([]);
  });

  test('L5b one fallback candidate lookup throws: fails open, nothing served, no load items', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_REV', REV));
    ledger.put(makeRecord('ep_OK'));
    ledger.put(makeRecord('ep_OK2', { createdAt: '2026-11-02T00:00:00.000Z' }));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_REV@1', 0.9)] });
    ledger.before = cmd => {
      if (cmd._type === 'Query' && cmd.input.ExpressionAttributeValues[':pk'] === 'FAC#f-default#REC#ep_OK2') throw new Error('boom');
    };

    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(result.memoryContext).toBeUndefined();
    expect(result.memoryUsed).toMatchObject({ load_status: 'ledger_unavailable', members: [] });
    expect(ledger.loadItems('task-2')).toEqual([]);
  });

  test('L6/L7 a stale target index lists a revoked and a quarantined record as active: neither is served', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_REVHIT', REV));
    ledger.put(makeRecord('ep_REV2', REV));
    ledger.put(makeRecord('ep_Q', { status: 'quarantined' }));
    ledger.put(makeRecord('ep_OK'));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_REVHIT@1', 0.9)] });
    mockDdbSend.mockImplementation(async (cmd: Command) => {
      if (cmd._type === 'Query' && cmd.input.IndexName === 'GSI2') {
        // An eventually consistent GSI that still shows them under the active prefix.
        return { Items: ['ep_REVHIT', 'ep_REV2', 'ep_Q', 'ep_OK'].map(id => ({ id, version: 1, status: 'active' })) };
      }
      return ledger.send(cmd);
    });

    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual(['ep_OK']);
    expect(JSON.stringify(result.memoryContext)).not.toMatch(/ep_REV|ep_Q/);
    expect(droppedReasons()).toEqual(['ep_REVHIT:tombstoned', 'ep_REV2:tombstoned', 'ep_Q:not_active']);
  });

  test('L8 cap and order in fallback: 12 active records, the 5 newest are served newest first', async () => {
    seedTarget(ledger);
    for (let i = 1; i <= 12; i++) {
      const n = String(i).padStart(2, '0');
      ledger.put(makeRecord(`ep_${n}`, { createdAt: `2026-10-${n}T00:00:00.000Z` }));
    }
    ledger.put(makeRecord('ep_REV', REV));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_REV@1', 0.9)] });

    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual(['ep_12', 'ep_11', 'ep_10', 'ep_09', 'ep_08']);
    expect(result.memoryContext?.past_episodes.map(l => l.slice(0, 8))).toEqual(['[ep_12@1', '[ep_11@1', '[ep_10@1', '[ep_09@1', '[ep_08@1']);
    expect(ledger.manifest('task-2')!.dropped.filter(d => d.reason === 'over_member_cap')).toHaveLength(5);
    expect(ledger.loadItems('task-2')).toHaveLength(5);
  });

  test('L9 a fallback record revoked between resolution and load is not served', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_REV', REV));
    ledger.put(makeRecord('ep_OK'));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_REV@1', 0.9)] });
    ledger.before = revokeOnLoadPut('ep_OK');

    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(result.memoryContext).toBeUndefined();
    expect(droppedReasons()).toEqual(['ep_REV:tombstoned', 'ep_OK:changed_during_load']);
    expect(ledger.loadItems('task-2')).toEqual([]);
  });
});

describe('gap: ledger fallback is decided at resolution and limited before filtering', () => {
  // Intent ("when no index hit is servable it queries the ledger") would require served = ['ep_OK'] via ledger_fallback.
  test('L10 the only index hit resolves active but is revoked before its load re-read: nothing is served, no fallback', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_HIT'));
    ledger.put(makeRecord('ep_OK'));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_HIT@1', 0.9)] });
    ledger.before = revokeOnLoadPut('ep_HIT');

    await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual([]);
    expect(ledger.manifest('task-2')!.retrieval).toBe('index');
    expect(droppedReasons()).toEqual(['ep_HIT:changed_during_load']);
  });

  // Intent would require served = ['ep_OLDOK'] via ledger_fallback (the fallback query is Limit 10, filtered afterwards).
  // Not reachable with the current writer, which gives every record the same 30-day expiry.
  test('L3b 10 expired hits that are also the 10 newest active rows hide an older servable record', async () => {
    seedTarget(ledger);
    const expired = Array.from({ length: 10 }, (_, i) => `ep_E${i}`);
    expired.forEach(id => ledger.put(makeRecord(id, { expiresAt: '2020-01-01T00:00:00.000Z', createdAt: '2026-11-02T00:00:00.000Z' })));
    ledger.put(makeRecord('ep_OLDOK', { createdAt: '2026-10-01T00:00:00.000Z' }));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: expired.map((id, i) => indexHit(`${id}@1`, 0.99 - i / 100)) });

    await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(servedIds()).toEqual([]);
    expect(ledger.manifest('task-2')!.retrieval).toBe('index');
    expect(ledger.manifest('task-2')!.dropped.filter(d => d.reason === 'expired')).toHaveLength(10);
  });

  // Intent would require served = ['ep_OLDOK'].
  // Not reachable with the current writer, which always writes visibility 'target'.
  test('L3c the 10 newest active rows are private to another user and hide an older target-visible record', async () => {
    seedTarget(ledger);
    Array.from({ length: 10 }, (_, i) => `ep_P${i}`).forEach(id => ledger.put(makeRecord(id, {
      visibility: 'private', principals: ['user-0'], createdAt: '2026-11-02T00:00:00.000Z',
    })));
    ledger.put(makeRecord('ep_OLDOK', { createdAt: '2026-10-01T00:00:00.000Z' }));

    await loadMemoryPack(baseTask, { screen: passScreen });

    expect(servedIds()).toEqual([]);
    expect(ledger.manifest('task-2')!.retrieval).toBe('ledger_fallback');
    expect(ledger.manifest('task-2')!.dropped.filter(d => d.reason === 'not_authorized')).toHaveLength(10);
  });
});

function seedTen(): string[] {
  seedTarget(ledger);
  const ids = Array.from({ length: 10 }, (_, i) => `ep_${i}`);
  ids.forEach(id => ledger.put(makeRecord(id)));
  mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: ids.map((id, i) => indexHit(`${id}@1`, 0.9 - i / 100)) });
  return ids;
}
const isLookup = (cmd: Command, id?: string): boolean => cmd._type === 'Query' && !cmd.input.IndexName
  && String(cmd.input.ExpressionAttributeValues[':pk']).startsWith('FAC#f-default#REC#')
  && (!id || cmd.input.ExpressionAttributeValues[':pk'] === `FAC#f-default#REC#${id}`);

describe('recheck nit: candidate lookups run concurrently under the deadline', () => {
  test('N1 the 10 lookups are in flight together and rank order is kept', async () => {
    seedTen();
    let inFlight = 0;
    let peak = 0;
    mockDdbSend.mockImplementation(async (cmd: Command) => {
      if (!isLookup(cmd)) return ledger.send(cmd);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 50));
      inFlight--;
      return ledger.send(cmd);
    });

    const started = Date.now();
    await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });

    expect(peak).toBe(10);
    expect(Date.now() - started).toBeLessThan(400); // 10 sequential lookups would take 500 ms
    expect(servedIds()).toEqual(['ep_0', 'ep_1', 'ep_2', 'ep_3', 'ep_4']);
  });

  test('N3 a lookup that answers after the deadline serves and records nothing', async () => {
    seedTen();
    mockDdbSend.mockImplementation(async (cmd: Command) => {
      if (isLookup(cmd, 'ep_7')) await new Promise(resolve => setTimeout(resolve, 120));
      return ledger.send(cmd);
    });

    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen, deadlineMs: 40, abandonedGraceMs: 1_000 });
    await new Promise(resolve => setTimeout(resolve, 200));
    await flush();

    expect(result.memoryContext).toBeUndefined();
    expect(result.memoryUsed).toMatchObject({ load_status: 'loader_unavailable', members: [] });
    expect(ledger.manifest('task-2')).toMatchObject({ load_status: 'loader_unavailable', members: [] });
    expect(ledger.loadItems('task-2')).toEqual([]);
  });

  test('N4 a hung lookup in the fallback path also ends at the deadline with no memory', async () => {
    seedTarget(ledger);
    ledger.put(makeRecord('ep_REV', REV));
    ledger.put(makeRecord('ep_OK'));
    mockIndexSend.mockResolvedValueOnce({ memoryRecordSummaries: [indexHit('ep_REV@1', 0.9)] });
    mockDdbSend.mockImplementation(async (cmd: Command) => {
      if (isLookup(cmd, 'ep_OK')) return new Promise(() => {});
      return ledger.send(cmd);
    });

    const started = Date.now();
    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen, deadlineMs: 50, abandonedGraceMs: 30 });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.memoryContext).toBeUndefined();
    expect(result.memoryUsed).toMatchObject({ load_status: 'loader_unavailable', members: [] });
    expect(ledger.loadItems('task-2')).toEqual([]);
  });
});

describe('gap: a hung lookup holds the caller for the deadline plus the abandoned-load grace', () => {
  // Intent ("respects the 10 s deadline") would require a return at about 10 s; today it is 10 s + 3 s grace.
  test('N2 one lookup hangs forever at the default deadline: no memory, returned after about 13 s', async () => {
    seedTen();
    mockDdbSend.mockImplementation(async (cmd: Command) => {
      if (isLookup(cmd, 'ep_7')) return new Promise(() => {});
      return ledger.send(cmd);
    });

    const started = Date.now();
    const result = await loadMemoryPack(baseTask, { memoryId: 'mem-1', screen: passScreen });
    const elapsed = Date.now() - started;

    expect(result.memoryContext).toBeUndefined();
    expect(result.memoryUsed).toMatchObject({ load_status: 'loader_unavailable', members: [] });
    expect(ledger.loadItems('task-2')).toEqual([]);
    expect(elapsed).toBeGreaterThanOrEqual(12_500);
    expect(elapsed).toBeLessThan(14_500);
  }, 30_000);
});
