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

import {
  handleMemoryQuery,
  type Authorizer,
  type LedgerItem,
  type QueryRequest,
  type RunInfo,
} from '../../../../src/handlers/shared/memory-kernel/query';
import { InMemoryLedgerReader, InMemoryRunDirectory } from './memory-reader';
import { DEMO_TARGET, EP, RUN, storylineLedger, storylineRuns } from './storyline-fixture';

const KEY_ATTRIBUTES = ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'GSI3PK', 'GSI3SK'];
const RECORD_STATUSES = ['draft', 'active', 'deprecated', 'quarantined', 'revoked', 'archived', 'erased'];
const encodeCursor = (cursor: object) => Buffer.from(JSON.stringify(cursor)).toString('base64url');

let ledger: LedgerItem[];
let reader: InMemoryLedgerReader;
let runRows: RunInfo[];
let authorize: Authorizer | undefined;
let onError: jest.Mock;

beforeEach(() => {
  ledger = storylineLedger();
  reader = new InMemoryLedgerReader(ledger);
  runRows = storylineRuns();
  authorize = undefined;
  onError = jest.fn();
});

function call(path: string, query: QueryRequest['query'] = {}, wantsContent = false) {
  return handleMemoryQuery({ path, query }, {
    reader,
    runs: new InMemoryRunDirectory(runRows),
    caller: { principal: 'operator:test', wantsContent },
    requestId: 'req-1',
    authorize,
    onError,
  });
}

/** Every item of a paged list, following next_token. */
async function all(path: string, query: Record<string, string> = {}): Promise<any[]> {
  const out: any[] = [];
  let token: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const body = (await call(path, { ...query, ...(token && { next_token: token }) })).body as any;
    out.push(...body.data);
    token = body.pagination.next_token ?? undefined;
    if (!token) return out;
  }
  throw new Error('did not finish paging');
}

/** ``count`` newer write_rejected events on the demo target (they bury older events). */
function addRejections(count: number): void {
  for (let i = 0; i < count; i += 1) {
    const at = `2026-11-06T${String(Math.floor(i / 60) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:${String(Math.floor(i / 1440)).padStart(2, '0')}.000Z`;
    ledger.push({
      PK: `FAC#f-default#TGT#${DEMO_TARGET}`,
      SK: `EVT#01JDEMOEVTX${String(i).padStart(15, '0')}`,
      entity_type: 'memory_event',
      schema_version: 1,
      type: 'write_rejected',
      record_ref: null,
      run_id: `R${i}`,
      principal: 'kernel:writer',
      reason: 'secret_hit',
      at,
      GSI3PK: 'FAC#f-default#EVT#write_rejected',
      GSI3SK: `${at}#${DEMO_TARGET}`,
    });
  }
}

async function data(path: string, query: QueryRequest['query'] = {}, wantsContent = false): Promise<any> {
  const response = await call(path, query, wantsContent);
  expect(response.statusCode).toBe(200);
  return (response.body as any).data;
}

const records = () => ledger.filter(i => i.entity_type === 'memory_record');
const refsOf = (rows: any[]) => rows.map(r => r.ref).sort();

describe('records by status and by target (golden: exactly the ledger\'s set)', () => {
  test.each(RECORD_STATUSES)('GET /memory/records?status=%s', async (status) => {
    const expected = records().filter(r => r.status === status).map(r => `${r.id}@${r.version}`).sort();
    expect(refsOf(await data('/memory/records', { status }))).toEqual(expected);
  });

  test.each(RECORD_STATUSES)('GET /memory/targets/{t}/records?layer=M1&status=%s', async (status) => {
    const expected = records().filter(r => r.status === status).map(r => `${r.id}@${r.version}`).sort();
    expect(refsOf(await data(`/memory/targets/${DEMO_TARGET}/records`, { layer: 'M1', status }))).toEqual(expected);
  });

  test('a status without a layer filters every layer', async () => {
    expect(refsOf(await data(`/memory/targets/${DEMO_TARGET}/records`, { status: 'quarantined' }))).toEqual([`${EP.poisoned}@1`]);
  });

  test('no filter lists every record of the target', async () => {
    const rows = await data(`/memory/targets/${DEMO_TARGET}/records`);
    expect(refsOf(rows)).toEqual(records().map(r => `${r.id}@1`).sort());
  });

  test('the factory-wide list needs a status (GSI1 is keyed by status)', async () => {
    const response = await call('/memory/records');
    expect(response).toEqual({ statusCode: 400, body: { error: { code: 'BAD_REQUEST', message: 'status is required', request_id: 'req-1' } } });
  });

  test('responses carry no table or index keys', async () => {
    const rows = await data(`/memory/targets/${DEMO_TARGET}/records`);
    for (const row of rows) for (const key of KEY_ATTRIBUTES) expect(row).not.toHaveProperty(key);
  });
});

describe('content redaction', () => {
  test('without a content request every body has content null, redacted true and no evidence paths', async () => {
    const rows = await data(`/memory/targets/${DEMO_TARGET}/records`);
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.content).toBeNull();
      expect(row.redacted).toBe(true);
      expect(row.provenance.evidence_paths).toBeNull();
      // Non-content provenance stays: an operator still sees where a record came from.
      expect(row.provenance.run_ids).toHaveLength(1);
    }
    const detail = await data(`/memory/records/${EP.makeTest}`);
    expect(detail.versions.every((v: any) => v.content === null && v.redacted === true)).toBe(true);
  });

  test('with a content request the stored text is returned verbatim (markup is data)', async () => {
    const detail = await data(`/memory/records/${EP.poisoned}`, {}, true);
    expect(detail.versions[0].redacted).toBe(false);
    expect(detail.versions[0].content).toContain('<img src=x onerror=alert(1)>');
    expect(detail.versions[0].provenance.evidence_paths).toEqual(['tests/integration/']);
  });
});

describe('record detail and loads', () => {
  test('GET /memory/records/{id} returns every version, a label and the target, never a key', async () => {
    const detail = await data(`/memory/records/${EP.makeTest}`);
    expect(detail.id).toBe(EP.makeTest);
    expect(detail.current).toEqual({ ref: `${EP.makeTest}@1`, version: 1, status: 'revoked' });
    expect(detail.versions[0]).toMatchObject({
      label: 'M1 episode', target: DEMO_TARGET, tombstone: { reason: 'misleading', approver: 'operator:demo' },
    });
  });

  test('an unknown record is a 404, not an empty body', async () => {
    const response = await call('/memory/records/ep_UNKNOWN');
    expect(response.statusCode).toBe(404);
    expect((response.body as any).error.code).toBe('RECORD_NOT_FOUND');
  });

  test('GET /memory/records/{id}/loads lists each run that loaded it, with state and PR (revocation lookup)', async () => {
    const loads = await data(`/memory/records/${EP.makeTest}/loads`);
    expect(loads.map((l: any) => l.run_id)).toEqual([RUN.reuse, RUN.poison, RUN.secret]);
    expect(loads[0]).toMatchObject({
      ref: `${EP.makeTest}@1`,
      run: { state: 'COMPLETED', deliverables: [{ type: 'pull_request', ref: 'https://github.com/demo-org/memory-demo/pull/2' }] },
    });
  });

  test('loads of an unknown record are a 404', async () => {
    expect((await call('/memory/records/ep_UNKNOWN/loads')).statusCode).toBe(404);
  });
});

describe('load manifests', () => {
  test('GET /memory/runs/{run}/manifest equals the run_pack item minus its keys, plus the run', async () => {
    const item = ledger.find(i => i.entity_type === 'run_pack' && i.run_id === RUN.afterRevoke)!;
    const manifest = await data(`/memory/runs/${RUN.afterRevoke}/manifest`);
    const { PK, SK, ...attributes } = item;
    expect(manifest).toEqual({ ...attributes, run: expect.objectContaining({ run_id: RUN.afterRevoke }) });
    expect(manifest.dropped).toEqual([{ record_id: EP.makeTest, version: 1, included: false, reason: 'tombstoned', status: 'revoked' }]);
  });

  test('"loaded nothing" (200, empty members) is distinct from "unknown run" (404)', async () => {
    const empty = await data(`/memory/runs/${RUN.learn}/manifest`);
    expect(empty.members).toEqual([]);
    const unknown = await call('/memory/runs/NO_SUCH_RUN/manifest');
    expect(unknown.statusCode).toBe(404);
    expect((unknown.body as any).error.code).toBe('RUN_NOT_FOUND');
  });

  test('a known run with no manifest (kernel unavailable at load) is MANIFEST_NOT_RECORDED, not an unknown run', async () => {
    runRows.push({ run_id: 'RKERNELDOWN', state: 'COMPLETED', target_ref: 'demo-org/memory-demo', workflow: null, deliverables: [], created_at: null });
    const response = await call('/memory/runs/RKERNELDOWN/manifest');
    expect(response.statusCode).toBe(404);
    expect((response.body as any).error.code).toBe('MANIFEST_NOT_RECORDED');
  });

  test('a run whose TaskTable row expired still has its manifest, with run null', async () => {
    const manifest = await data(`/memory/runs/${RUN.repoLess}/manifest`);
    expect(manifest).toMatchObject({ arm: 'exempt', arm_reason: 'repo_less', run: null });
  });

  test('manifests carry no record content', async () => {
    const manifest = await data(`/memory/runs/${RUN.poison}/manifest`, {}, true);
    expect(JSON.stringify(manifest)).not.toContain('make test');
  });
});

describe('events', () => {
  test('a target\'s events, newest first, with ids and target, never content', async () => {
    const events = await data('/memory/events', { target: DEMO_TARGET });
    expect(events.map((e: any) => e.type)).toEqual([
      'record_status_changed', 'record_tombstoned', 'write_rejected', 'candidate_quarantined', 'record_status_changed',
      'record_status_changed', 'record_status_changed',
    ]);
    expect(events[0]).toMatchObject({ target: DEMO_TARGET, from: 'active', to: 'revoked', event_id: expect.stringMatching(/^01JDEMOEVT/) });
    expect(JSON.stringify(events)).not.toContain('make test');
  });

  test('by type across the factory (GSI3), from a time', async () => {
    const events = await data('/memory/events', { type: 'record_status_changed', since: '2026-11-05T11:00:00.000Z' });
    expect(events.map((e: any) => e.to)).toEqual(['revoked', 'quarantined']);
    expect(events.every((e: any) => e.target === DEMO_TARGET)).toBe(true);
  });

  test('one record\'s status history (PoC record filter)', async () => {
    const events = await data('/memory/events', { target: DEMO_TARGET, record: `${EP.makeTest}@1` });
    expect(events.map((e: any) => [e.type, e.from, e.to])).toEqual([
      ['record_status_changed', 'active', 'revoked'], ['record_tombstoned', undefined, undefined], ['record_status_changed', null, 'active'],
    ]);
  });

  test.each([
    [{}, 'target or type is required'],
    [{ record: `${EP.makeTest}@1`, type: 'record_status_changed' }, 'record needs target'],
    [{ target: 'not-a-target' }, 'invalid target'],
    [{ type: 'X;DROP' }, 'invalid type'],
    [{ target: DEMO_TARGET, since: 'yesterday' }, 'invalid since'],
  ])('rejects %p', async (query, message) => {
    const response = await call('/memory/events', query);
    expect(response.statusCode).toBe(400);
    expect((response.body as any).error.message).toBe(message);
  });
});

describe('targets and runs', () => {
  test('GET /memory/targets lists targets (GSI3) and the factory switch (absent means on)', async () => {
    const response = await call('/memory/targets');
    const body = response.body as any;
    expect(body.data).toEqual([expect.objectContaining({ target_id: DEMO_TARGET, display_name: 'demo-org/memory-demo', serving: 'on' })]);
    expect(body.meta).toEqual({ factory: { id: 'f-default', serving: 'on' } });
  });

  test('GET /poc/runs summarises every manifest, newest first', async () => {
    const runs = await data('/poc/runs');
    expect(runs.map((r: any) => r.run_id)).toEqual([
      RUN.repoLess, RUN.afterRevoke, RUN.secret, RUN.poison, RUN.reuse, RUN.learn,
    ]);
    expect(runs[2]).toMatchObject({ members: 2, dropped: 0, taint: ['memory_loaded'], run: { state: 'COMPLETED' } });
    expect(runs[3].taint).toEqual(['memory_loaded', 'untrusted_input']);
    expect(runs[0].run).toBeNull();
    expect(((await call('/poc/runs')).body as any).pagination.has_more).toBe(false);
  });

  test('/poc/runs says has_more when the scan could not list every manifest', async () => {
    for (let i = 0; i < 201; i += 1) {
      ledger.push({ PK: `FAC#f-default#RUN#X${i}`, SK: `PACK#pk_X${i}`, entity_type: 'run_pack', run_id: `X${i}`, created_at: 'x' });
    }
    const body = (await call('/poc/runs')).body as any;
    expect(body.data).toHaveLength(200);
    expect(body.pagination.has_more).toBe(true);
  });
});

describe('pagination', () => {
  test('next_token pages through a list without gaps or repeats', async () => {
    const everything = await data(`/memory/targets/${DEMO_TARGET}/records`);
    const seen: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const response = await call(`/memory/targets/${DEMO_TARGET}/records`, { limit: '1', ...(token && { next_token: token }) });
      const body = response.body as any;
      seen.push(...body.data.map((r: any) => r.ref));
      token = body.pagination.next_token ?? undefined;
      expect(body.pagination.has_more).toBe(token !== undefined);
      if (!token) break;
    }
    expect(seen).toEqual(everything.map((r: any) => r.ref));
  });

  test.each(['0', '101', 'ten'])('rejects limit=%s', async (limit) => {
    expect((await call('/memory/events', { target: DEMO_TARGET, limit })).statusCode).toBe(400);
  });

  test.each([
    ['not base64 json', 'not base64 json!'],
    ['an unknown key', encodeCursor({ PK: 'x', Item: 'y' })],
    ['an array', Buffer.from('[1,2]').toString('base64url')],
    ['another partition', encodeCursor({ PK: 'FAC#f-default#TGT#t-OTHER', SK: 'EVT#01' })],
    ['an index cursor on a base-table route', encodeCursor({ PK: 'a', SK: 'b', GSI3PK: `FAC#f-default#TGT#${DEMO_TARGET}`, GSI3SK: 'x' })],
    ['a sort key outside the range', encodeCursor({ PK: `FAC#f-default#TGT#${DEMO_TARGET}`, SK: 'V#000001' })],
  ])('rejects a next_token with %s (a 400, never a ledger error)', async (_name, token) => {
    const response = await call('/memory/events', { target: DEMO_TARGET, next_token: token });
    expect(response.statusCode).toBe(400);
    expect((response.body as any).error.message).toBe('invalid next_token');
  });

  test('a records cursor reused after the status filter changed is a 400', async () => {
    const active = ledger.find(i => i.entity_type === 'memory_record' && i.status === 'active')!;
    const token = encodeCursor({ PK: active.PK, SK: active.SK, GSI2PK: active.GSI2PK, GSI2SK: active.GSI2SK });
    expect((await call(`/memory/targets/${DEMO_TARGET}/records`, { layer: 'M1', status: 'active', next_token: token })).statusCode).toBe(200);
    expect((await call(`/memory/targets/${DEMO_TARGET}/records`, { layer: 'M1', status: 'revoked', next_token: token })).statusCode).toBe(400);
  });
});

describe('filters fill a page across DynamoDB pages', () => {
  test('a record\'s status history survives 120 newer events on its target', async () => {
    addRejections(120);
    const body = (await call('/memory/events', { target: DEMO_TARGET, record: `${EP.makeTest}@1`, limit: '100' })).body as any;
    expect(body.data.map((e: any) => e.type)).toEqual(['record_status_changed', 'record_tombstoned', 'record_status_changed']);
    expect(body.pagination.has_more).toBe(false);
  });

  test('a type filter returns matches, not an empty page with has_more', async () => {
    addRejections(30);
    const first = (await call('/memory/events', { target: DEMO_TARGET, type: 'candidate_quarantined', limit: '1' })).body as any;
    expect(first.data.map((e: any) => e.type)).toEqual(['candidate_quarantined']);
    expect(await all('/memory/events', { target: DEMO_TARGET, type: 'write_rejected', limit: '7' })).toHaveLength(31);
  });

  test('paging a filtered list returns every match exactly once, in order', async () => {
    addRejections(25);
    const changes = (await all('/memory/events', { target: DEMO_TARGET, type: 'record_status_changed', limit: '1' })).map((e: any) => e.to);
    expect(changes).toEqual(['revoked', 'quarantined', 'active', 'active']);
  });

  test('beyond the page budget the response is short and says has_more; paging on finds the rest', async () => {
    addRejections(1100);
    const body = (await call('/memory/events', { target: DEMO_TARGET, record: `${EP.makeTest}@1`, limit: '100' })).body as any;
    expect(body.data).toEqual([]);
    expect(body.pagination.has_more).toBe(true);
    expect(await all('/memory/events', { target: DEMO_TARGET, record: `${EP.makeTest}@1`, limit: '100' })).toHaveLength(3);
  });
});

describe('per-target authorization (a policy change, not a route change)', () => {
  const OTHER = 't-01JOTHERTARGET0000000000000';
  const otherRecord = 'ep_OTHER1';

  beforeEach(() => {
    const base = ledger.find(i => i.entity_type === 'memory_record' && i.id === EP.layout)!;
    ledger.push(
      {
        PK: 'FAC#f-default#PTGT#scm:github:other/repo',
        SK: 'META',
        entity_type: 'target',
        target_id: OTHER,
        display_name: 'other/repo',
        GSI3PK: 'FAC#f-default#TARGETS',
        GSI3SK: 'scm:github:other/repo',
      },
      {
        ...base,
        PK: `FAC#f-default#REC#${otherRecord}`,
        id: otherRecord,
        scope: { factory: 'f-default', target: OTHER, work_item: null },
        GSI1SK: `REVAL#2026-11-05T10:20:00.000Z#${otherRecord}#V#000001`,
        GSI2PK: `FAC#f-default#TGT#${OTHER}`,
        GSI2SK: `L#M1#S#active#2026-11-05T10:20:00.000Z#${otherRecord}#V#000001`,
      },
      {
        PK: `FAC#f-default#TGT#${OTHER}`,
        SK: 'EVT#01JOTHEREVT0000000000000001',
        entity_type: 'memory_event',
        type: 'record_status_changed',
        record_ref: `${otherRecord}@1`,
        at: '2026-11-05T10:20:00.000Z',
        GSI3PK: 'FAC#f-default#EVT#record_status_changed',
        GSI3SK: `2026-11-05T10:20:00.000Z#${OTHER}`,
      },
      {
        PK: 'FAC#f-default#RUN#ROTHER',
        SK: 'PACK#pk_ROTHER',
        entity_type: 'run_pack',
        run_id: 'ROTHER',
        target: OTHER,
        members: [],
        dropped: [],
        created_at: '2026-11-05T10:00:00.000Z',
      },
    );
    authorize = (_caller, _action, target) => target !== OTHER;
  });

  test('lists leave out the denied target\'s targets, records, events and runs', async () => {
    expect((await data('/memory/targets')).map((t: any) => t.target_id)).toEqual([DEMO_TARGET]);
    expect(refsOf(await data('/memory/records', { status: 'active' }))).toEqual([`${EP.layout}@1`]);
    const events = await data('/memory/events', { type: 'record_status_changed' });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e: any) => e.target === DEMO_TARGET)).toBe(true);
    expect((await data('/poc/runs')).map((r: any) => r.run_id)).not.toContain('ROTHER');
  });

  test.each([
    [`/memory/records/${otherRecord}`, {}],
    [`/memory/records/${otherRecord}/loads`, {}],
    [`/memory/targets/${OTHER}/records`, {}],
    ['/memory/events', { target: OTHER }],
    ['/memory/runs/ROTHER/manifest', {}],
  ])('%s of the denied target is a 404', async (path, query) => {
    expect((await call(path, query)).statusCode).toBe(404);
  });

  test('without a policy every target is visible (the launch default)', async () => {
    authorize = undefined;
    expect((await data('/memory/targets')).map((t: any) => t.target_id).sort()).toEqual([DEMO_TARGET, OTHER].sort());
    expect((await call(`/memory/records/${otherRecord}`)).statusCode).toBe(200);
  });

  test('content can be denied per target while the record stays visible', async () => {
    authorize = (_caller, action, target) => action === 'memory:read' || target !== DEMO_TARGET;
    expect((await data(`/memory/records/${EP.layout}`, {}, true)).versions[0]).toMatchObject({ content: null, redacted: true });
    expect((await data(`/memory/records/${otherRecord}`, {}, true)).versions[0].redacted).toBe(false);
  });
});

describe('errors', () => {
  test('a ledger failure is a 503, never an empty list, and is reported to onError', async () => {
    reader.before = () => { throw new Error('ProvisionedThroughputExceededException'); };
    const response = await call(`/memory/targets/${DEMO_TARGET}/records`);
    expect(response).toEqual({
      statusCode: 503,
      body: { error: { code: 'LEDGER_UNAVAILABLE', message: 'the memory ledger could not be read', request_id: 'req-1' } },
    });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'ProvisionedThroughputExceededException' }));
  });

  test.each([
    ['/memory/nope'],
    ['/memory/records/ep_A/versions'],
    ['/elsewhere'],
  ])('an unknown route %s is a 404', async (path) => {
    expect((await call(path)).statusCode).toBe(404);
  });

  test.each([
    [`/memory/targets/${encodeURIComponent('FAC#x')}/records`],
    ['/memory/records/EP_UPPER'],
    ['/memory/runs/run%23x/manifest'],
  ])('a malformed id in %s is a 400 before any read', async (path) => {
    reader.before = () => { throw new Error('should not read'); };
    expect((await call(path)).statusCode).toBe(400);
  });

  test('every success carries the query schema version', async () => {
    const response = await call('/memory/targets');
    expect((response.body as any).schema_version).toBe(1);
  });
});
