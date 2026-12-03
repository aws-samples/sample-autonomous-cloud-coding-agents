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
 * Memory kernel PoC: the read path behind the design's read-only ``/memory/*``
 * routes. One pure function per route over
 * a {@link LedgerReader}, so the read Lambda (DynamoDB) and the local viewer's
 * fixture mode (in memory) run the same code.
 *
 * Read-only by construction: the reader interface has no write method.
 * Responses use V1's envelope (``{data}``, ``{data, pagination}``,
 * ``{error: {code, message, request_id}}``). Events and manifests never carry
 * record content; record bodies carry it only when the caller asks for it and
 * the authorization hook allows it, otherwise ``content: null, redacted: true``.
 * A failed read is a 503, never an empty list, so "ledger down" never looks
 * like "no memory".
 */

import {
  DEFAULT_FACTORY_ID,
  LEDGER_INDEX,
  factoryPk,
  formatLedgerRef,
  memberLabel,
  META_SK,
  packIdForRun,
  packSk,
  recordPk,
  runPk,
  targetRecordsPk,
  targetRecordsSkPrefix,
  type MemoryLayer,
  type RecordStatus,
} from './ledger';

/** Bump when a response shape changes incompatibly. Clients ignore unknown fields. */
const QUERY_SCHEMA_VERSION = 1;

export type LedgerItem = Record<string, unknown>;
export type LedgerCursor = Record<string, string>;

export interface LedgerQuery {
  /** A GSI name; absent for the base table (then the read is strongly consistent). */
  readonly index?: (typeof LEDGER_INDEX)[keyof typeof LEDGER_INDEX];
  readonly pk: string;
  /** ``begins_with`` on the sort key. */
  readonly skPrefix?: string;
  /** ``>=`` on the sort key (used when there is no prefix). */
  readonly skFrom?: string;
  readonly limit: number;
  readonly newestFirst?: boolean;
  readonly cursor?: LedgerCursor;
}

/** The only access the read path has to the ledger. No method writes. */
export interface LedgerReader {
  /** Strongly consistent read of one base-table item. */
  get(pk: string, sk: string): Promise<LedgerItem | undefined>;
  /** One page of a key-condition query. */
  query(q: LedgerQuery): Promise<{ readonly items: LedgerItem[]; readonly cursor?: LedgerCursor }>;
  /** Base-table items for the keys, strongly consistent, in key order; missing keys are skipped. */
  batchGet(keys: ReadonlyArray<{ readonly PK: string; readonly SK: string }>): Promise<LedgerItem[]>;
  /**
   * Up to ``limit`` items of one entity type, in no particular order, and
   * whether the scan saw every matching item (a demo-scale scan; see ``/poc/runs``).
   */
  scanType(entityType: string, limit: number): Promise<{ readonly items: LedgerItem[]; readonly complete: boolean }>;
}

/** A Factory Run as the read path sees it (V1: the TaskTable row), harness- and model-neutral. */
export interface RunInfo {
  readonly run_id: string;
  readonly state: string;
  readonly target_ref: string | null;
  readonly workflow: string | null;
  readonly deliverables: ReadonlyArray<{ readonly type: 'pull_request'; readonly ref: string }>;
  readonly created_at: string | null;
}

export interface RunDirectory {
  /** Run records by id. Ids with no record (expired after 90 days, or unknown) are absent. */
  runs(ids: readonly string[]): Promise<ReadonlyMap<string, RunInfo>>;
}

/**
 * Decides one action (``memory:read`` or ``memory:read_content``) on one target
 * (``null`` when the item has no target, e.g. a repo-less run).
 */
export type Authorizer = (
  caller: QueryDeps['caller'],
  action: 'memory:read' | 'memory:read_content',
  target: string | null,
) => boolean;

type MemoryAction = Parameters<Authorizer>[1];

/**
 * Launch policy: every caller of the read path is an
 * operator or governance owner, who may read every record and its content.
 */
const allowOperators: Authorizer = () => true;

export interface QueryRequest {
  readonly path: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
}

export interface QueryResponse {
  readonly statusCode: number;
  readonly body: unknown;
}

export interface QueryDeps {
  readonly reader: LedgerReader;
  readonly runs: RunDirectory;
  readonly caller: {
    /** A label for logs. A Lambda Invoke carries no verified caller identity. */
    readonly principal: string;
    /** Whether the caller asked for record content. */
    readonly wantsContent: boolean;
  };
  readonly requestId: string;
  readonly factory?: string;
  /**
   * The one authorization hook every read passes: ``memory:read``
   * for each target-scoped item a route returns (denied items are left out of
   * lists, and a denied single item or target is a 404), ``memory:read_content``
   * for each record body. Per-target filtering later is a change of policy
   * here, not of the routes or the clients. Defaults to the launch policy.
   */
  readonly authorize?: Authorizer;
  /** Called with any error that is not a client error (the response is then a 503). */
  readonly onError?: (err: unknown) => void;
}

const RECORD_STATUSES: readonly RecordStatus[] = [
  'draft', 'active', 'deprecated', 'quarantined', 'revoked', 'archived', 'erased',
];

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
/** Filters run after DynamoDB's ``Limit``: read at most this many pages to fill one response. */
const MAX_FILTER_PAGES = 10;
/** ``/poc/runs`` lists at most this many manifests. */
const MAX_RUNS_LISTED = 200;
const MAX_CURSOR_VALUE_CHARS = 1024;

const TARGET_ID = /^t-[A-Za-z0-9]{1,64}$/;
const RECORD_ID = /^[a-z]+_[A-Za-z0-9]{1,128}$/;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const LAYER = /^M[1-9]$/;
const EVENT_TYPE = /^[a-z][a-z_]{0,63}$/;
const LEDGER_REF = /^[a-z]+_[A-Za-z0-9]{1,128}@[1-9][0-9]{0,5}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}(T[0-9:.]{1,18}Z?)?$/;
/** Table and GSI key attributes: stripped from every response. */
const KEY_ATTRIBUTES = new Set(['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'GSI3PK', 'GSI3SK']);

class QueryError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
  }
}

const badRequest = (message: string) => new QueryError(400, 'BAD_REQUEST', message);

function allowed(deps: QueryDeps, action: MemoryAction, target: string | null): boolean {
  return (deps.authorize ?? allowOperators)(deps.caller, action, target);
}

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

function param(req: QueryRequest, name: string): string | undefined {
  const value = req.query?.[name];
  return value === undefined || value === '' ? undefined : value;
}

function matching(value: string | undefined, pattern: RegExp, name: string): string | undefined {
  if (value !== undefined && !pattern.test(value)) throw badRequest(`invalid ${name}`);
  return value;
}

function statusParam(req: QueryRequest): RecordStatus | undefined {
  const value = param(req, 'status');
  if (value !== undefined && !RECORD_STATUSES.includes(value as RecordStatus)) throw badRequest('invalid status');
  return value as RecordStatus | undefined;
}

function limitParam(req: QueryRequest): number {
  const value = param(req, 'limit');
  if (value === undefined) return DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw badRequest(`limit must be 1-${MAX_LIMIT}`);
  return limit;
}

function encodeCursor(cursor: LedgerCursor | undefined): string | null {
  return cursor ? Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url') : null;
}

const keyNames = (index: LedgerQuery['index']) => (index ? [`${index}PK`, `${index}SK`] : ['PK', 'SK']);

/**
 * The request's ``next_token``, checked against the query it continues: the
 * key set of that table or index, the same partition, and a sort key inside the
 * same range. A token from another route or from other filters is a 400, not a
 * ledger error from DynamoDB.
 */
function cursorFor(req: QueryRequest, q: Omit<LedgerQuery, 'cursor'>): LedgerCursor | undefined {
  const token = param(req, 'next_token');
  if (token === undefined) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('invalid next_token');
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) throw badRequest('invalid next_token');
  const cursor = decoded as Record<string, unknown>;
  const [pkName, skName] = keyNames(q.index);
  const expected = new Set(['PK', 'SK', pkName, skName]);
  const keys = Object.keys(cursor);
  const sk = cursor[skName];
  const valid = keys.length === expected.size
    && keys.every(k => expected.has(k) && typeof cursor[k] === 'string' && (cursor[k] as string).length <= MAX_CURSOR_VALUE_CHARS)
    && cursor[pkName] === q.pk
    && typeof sk === 'string'
    && (q.skPrefix === undefined || sk.startsWith(q.skPrefix))
    && (q.skFrom === undefined || sk >= q.skFrom);
  if (!valid) throw badRequest('invalid next_token');
  return cursor as LedgerCursor;
}

/** The table (and index) keys of an item: a cursor that resumes right after it. */
function cursorAfter(item: LedgerItem, index: LedgerQuery['index']): LedgerCursor {
  const cursor: LedgerCursor = { PK: String(item.PK), SK: String(item.SK) };
  for (const name of keyNames(index)) cursor[name] = String(item[name]);
  return cursor;
}

type Keep = (item: LedgerItem) => boolean;

/** All of the given conditions, or undefined when none applies (an unfiltered read). */
function allOf(...conditions: Array<Keep | false | undefined>): Keep | undefined {
  const active = conditions.filter((c): c is Keep => typeof c === 'function');
  return active.length ? item => active.every(c => c(item)) : undefined;
}

/** An authorization filter on each item's target, only when a policy is set (the launch policy allows all). */
function readable(deps: QueryDeps, targetOf: (item: LedgerItem) => string | null): Keep | undefined {
  return deps.authorize ? item => allowed(deps, 'memory:read', targetOf(item)) : undefined;
}

/**
 * Up to ``q.limit`` items that pass ``keep``, and a cursor that resumes right
 * after the last one returned. Filters run after DynamoDB's ``Limit``, so a
 * filtered read asks for full pages and keeps reading, at most
 * {@link MAX_FILTER_PAGES} pages (then the response is short and has_more).
 */
async function readPage(deps: QueryDeps, q: LedgerQuery, keep?: Keep): Promise<{ items: LedgerItem[]; cursor?: LedgerCursor }> {
  const items: LedgerItem[] = [];
  const pageLimit = keep ? MAX_LIMIT : q.limit;
  let cursor = q.cursor;
  for (let page = 0; page < MAX_FILTER_PAGES; page += 1) {
    const result = await deps.reader.query({ ...q, limit: pageLimit, cursor });
    for (const [i, item] of result.items.entries()) {
      if (keep && !keep(item)) continue;
      items.push(item);
      if (items.length === q.limit) {
        return { items, cursor: i === result.items.length - 1 ? result.cursor : cursorAfter(item, q.index) };
      }
    }
    cursor = result.cursor;
    if (!cursor) return { items };
  }
  return { items, cursor };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function withoutKeys(item: LedgerItem): LedgerItem {
  return Object.fromEntries(Object.entries(item).filter(([k]) => !KEY_ATTRIBUTES.has(k)));
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function recordTarget(item: LedgerItem): string | null {
  const scope = item.scope as { target?: unknown } | undefined;
  return str(scope?.target);
}

/**
 * One record version as the API returns it. Content, and the evidence paths
 * the agent cited (also agent-written text), are returned only when the caller
 * asked for content and the hook allows it.
 */
function recordView(item: LedgerItem, deps: QueryDeps): LedgerItem {
  const target = recordTarget(item);
  const show = deps.caller.wantsContent && allowed(deps, 'memory:read_content', target);
  const provenance = item.provenance as LedgerItem | undefined;
  return {
    ...withoutKeys(item),
    ref: formatLedgerRef(String(item.id), Number(item.version)),
    label: item.layer === 'M1' ? memberLabel(item.layer as MemoryLayer) : String(item.layer),
    target,
    content: show ? item.content ?? null : null,
    redacted: !show,
    ...(provenance && !show && 'evidence_paths' in provenance && { provenance: { ...provenance, evidence_paths: null } }),
  };
}

/** An event's ledger target: from its partition (``FAC#f#TGT#t``), else its GSI3 sort key (``{at}#{t}``). */
function eventTarget(item: LedgerItem): string | null {
  const pk = String(item.PK ?? '');
  const marker = '#TGT#';
  if (pk.includes(marker)) return pk.slice(pk.indexOf(marker) + marker.length);
  const suffix = String(item.GSI3SK ?? '').split('#')[1];
  return suffix && suffix !== '-' ? suffix : null;
}

function eventView(item: LedgerItem): LedgerItem {
  return { event_id: String(item.SK ?? '').replace(/^EVT#/, ''), target: eventTarget(item), ...withoutKeys(item) };
}

function list(data: unknown[], cursor: LedgerCursor | undefined, extra: LedgerItem = {}): LedgerItem {
  const nextToken = encodeCursor(cursor);
  return { data, pagination: { next_token: nextToken, has_more: nextToken !== null }, ...extra };
}

async function runsFor(deps: QueryDeps, ids: readonly (string | null)[]): Promise<ReadonlyMap<string, RunInfo>> {
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === 'string' && RUN_ID.test(id)))];
  return wanted.length ? deps.runs.runs(wanted) : new Map();
}

/** A target-addressed route: a target the caller may not read looks like one that does not exist. */
function requireTarget(deps: QueryDeps, targetId: string): void {
  if (!allowed(deps, 'memory:read', targetId)) throw new QueryError(404, 'TARGET_NOT_FOUND', `no target ${targetId}`);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** ``GET /memory/targets``: the factory's targets (GSI3) and its serving switch. */
async function listTargets(req: QueryRequest, deps: QueryDeps, factory: string): Promise<LedgerItem> {
  const q = { index: LEDGER_INDEX.event, pk: `FAC#${factory}#TARGETS`, limit: limitParam(req) };
  // Two fixed reads: the target list and the factory switch.
  // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism
  const [page, factoryItem] = await Promise.all([
    readPage(deps, { ...q, cursor: cursorFor(req, q) }, readable(deps, item => str(item.target_id))),
    deps.reader.get(factoryPk(factory), META_SK),
  ]);
  return list(page.items.map(withoutKeys), page.cursor, { meta: { factory: { id: factory, serving: str(factoryItem?.serving) ?? 'on' } } });
}

/** Records for GSI entries, read from the base table (GSIs carry list fields only), that the caller may read. */
async function recordsFor(entries: LedgerItem[], deps: QueryDeps): Promise<LedgerItem[]> {
  const items = await deps.reader.batchGet(entries.map(e => ({ PK: String(e.PK), SK: String(e.SK) })));
  return items.filter(item => allowed(deps, 'memory:read', recordTarget(item))).map(item => recordView(item, deps));
}

/** ``GET /memory/targets/{t}/records?layer=&status=``: a target's records (GSI2). */
async function listTargetRecords(targetId: string, req: QueryRequest, deps: QueryDeps, factory: string): Promise<LedgerItem> {
  matching(targetId, TARGET_ID, 'target');
  const layer = matching(param(req, 'layer'), LAYER, 'layer') as MemoryLayer | undefined;
  const status = statusParam(req);
  requireTarget(deps, targetId);
  // GSI2SK = L#{layer}#S#{status}#...: a status without a layer cannot be a prefix, so it filters.
  const skPrefix = layer ? (status ? targetRecordsSkPrefix(layer, status) : `L#${layer}#`) : 'L#';
  const q = { index: LEDGER_INDEX.target, pk: targetRecordsPk(factory, targetId), skPrefix, limit: limitParam(req), newestFirst: true };
  const page = await readPage(deps, { ...q, cursor: cursorFor(req, q) }, allOf(status !== undefined && !layer && (e => e.status === status)));
  return list(await recordsFor(page.items, deps), page.cursor);
}

/**
 * ``GET /memory/records?status=&layer=``: the factory's records in one
 * status (GSI1). GSI1 entries carry no target, so records the caller may not
 * read are left out after the base-table read (a page can be short).
 */
async function listRecordsByStatus(req: QueryRequest, deps: QueryDeps, factory: string): Promise<LedgerItem> {
  const status = statusParam(req);
  if (!status) throw badRequest('status is required');
  const layer = matching(param(req, 'layer'), LAYER, 'layer');
  const q = { index: LEDGER_INDEX.status, pk: `FAC#${factory}#STATUS#${status}`, limit: limitParam(req), newestFirst: true };
  const page = await readPage(deps, { ...q, cursor: cursorFor(req, q) }, allOf(layer !== undefined && (e => e.layer === layer)));
  return list(await recordsFor(page.items, deps), page.cursor);
}

/** Every version of a record the caller may read; a 404 otherwise. */
async function recordVersions(recordId: string, deps: QueryDeps, factory: string): Promise<LedgerItem[]> {
  matching(recordId, RECORD_ID, 'record id');
  const page = await deps.reader.query({ pk: recordPk(factory, recordId), skPrefix: 'V#', limit: MAX_LIMIT });
  if (page.items.length === 0 || !allowed(deps, 'memory:read', recordTarget(page.items[0]))) {
    throw new QueryError(404, 'RECORD_NOT_FOUND', `no record ${recordId}`);
  }
  return page.items;
}

/** ``GET /memory/records/{id}``: every version, authoritative (strongly consistent). */
async function getRecord(recordId: string, deps: QueryDeps, factory: string): Promise<LedgerItem> {
  const versions = (await recordVersions(recordId, deps, factory)).map(item => recordView(item, deps));
  const current = versions.find(v => v.status === 'active') ?? versions[versions.length - 1];
  return {
    data: {
      id: recordId,
      current: { ref: current.ref, version: current.version, status: current.status },
      versions,
    },
  };
}

/** ``GET /memory/records/{id}/loads``: which runs loaded the record, with their state and deliverables. */
async function listLoads(recordId: string, req: QueryRequest, deps: QueryDeps, factory: string): Promise<LedgerItem> {
  await recordVersions(recordId, deps, factory);
  const q = { pk: recordPk(factory, recordId), skPrefix: 'LOAD#', limit: limitParam(req) };
  const page = await readPage(deps, { ...q, cursor: cursorFor(req, q) });
  const runs = await runsFor(deps, page.items.map(i => str(i.run_id)));
  const loads = page.items.map(item => {
    const runId = String(item.run_id);
    return { ...withoutKeys(item), ref: formatLedgerRef(recordId, Number(item.version)), run: runs.get(runId) ?? null };
  });
  return list(loads, page.cursor);
}

/**
 * ``GET /memory/runs/{run}/manifest``: what the run loaded and what was
 * dropped, and why. "Loaded nothing" is a manifest with no members. With no
 * manifest, a run the TaskTable knows is ``MANIFEST_NOT_RECORDED`` (the PoC
 * writes none when the kernel or the ledger was unavailable at load, or when
 * the run stopped before hydration); otherwise ``RUN_NOT_FOUND``.
 */
async function getManifest(runId: string, deps: QueryDeps, factory: string): Promise<LedgerItem> {
  matching(runId, RUN_ID, 'run id');
  const item = await deps.reader.get(runPk(factory, runId), packSk(packIdForRun(runId)));
  const runs = await runsFor(deps, [runId]);
  const run = runs.get(runId) ?? null;
  if (!item) {
    if (run) {
      throw new QueryError(404, 'MANIFEST_NOT_RECORDED',
        `run ${runId} exists but no load manifest was recorded (kernel or ledger unavailable at load, or the run stopped before hydration)`);
    }
    throw new QueryError(404, 'RUN_NOT_FOUND', `no load manifest and no run record for ${runId} (run records expire after 90 days)`);
  }
  if (!allowed(deps, 'memory:read', str(item.target))) throw new QueryError(404, 'RUN_NOT_FOUND', `no load manifest for run ${runId}`);
  return { data: { ...withoutKeys(item), run } };
}

/**
 * ``GET /memory/events?target=&type=&since=``: governance events, newest
 * first. PoC extension: ``record={id}@{version}`` narrows a target's events to
 * one record (its status history; the design defers a per-record index).
 */
async function listEvents(req: QueryRequest, deps: QueryDeps, factory: string): Promise<LedgerItem> {
  const target = matching(param(req, 'target'), TARGET_ID, 'target');
  const type = matching(param(req, 'type'), EVENT_TYPE, 'type');
  const since = matching(param(req, 'since'), TIMESTAMP, 'since');
  const record = matching(param(req, 'record'), LEDGER_REF, 'record');
  if (!target && !type) throw badRequest('target or type is required');
  if (record && !target) throw badRequest('record needs target');
  if (target) requireTarget(deps, target);

  const limit = limitParam(req);
  const q: Omit<LedgerQuery, 'cursor'> = target
    ? { pk: targetRecordsPk(factory, target), skPrefix: 'EVT#', limit, newestFirst: true }
    : { index: LEDGER_INDEX.event, pk: `FAC#${factory}#EVT#${type}`, skFrom: since, limit, newestFirst: true };
  const page = await readPage(deps, { ...q, cursor: cursorFor(req, q) }, allOf(
    target !== undefined && type !== undefined && (e => e.type === type),
    target !== undefined && since !== undefined && (e => String(e.at) >= since),
    record !== undefined && (e => e.record_ref === record),
    target === undefined && readable(deps, eventTarget),
  ));
  return list(page.items.map(eventView), page.cursor);
}

/**
 * PoC ``GET /poc/runs``: load manifests found by a scan, sorted newest first.
 * The design has no list-runs route (an operator starts from a run id or a
 * record). Beyond {@link MAX_RUNS_LISTED} manifests the scan returns an
 * arbitrary subset, not the newest, and ``has_more`` is true.
 */
async function listRuns(deps: QueryDeps): Promise<LedgerItem> {
  const { items, complete } = await deps.reader.scanType('run_pack', MAX_RUNS_LISTED);
  const visible = items.filter(item => allowed(deps, 'memory:read', str(item.target)));
  const runs = await runsFor(deps, visible.map(i => str(i.run_id)));
  const rows = visible
    .map(item => {
      const runId = String(item.run_id);
      const taint = item.taint as { reasons?: unknown } | undefined;
      return {
        run_id: runId,
        pack_id: item.pack_id,
        target_ref: item.target_ref ?? null,
        target: item.target ?? null,
        created_at: item.created_at,
        arm: item.arm,
        arm_reason: item.arm_reason ?? null,
        load_status: item.load_status,
        retrieval: item.retrieval,
        screening: item.screening,
        members: Array.isArray(item.members) ? item.members.length : 0,
        dropped: Array.isArray(item.dropped) ? item.dropped.length : 0,
        taint: Array.isArray(taint?.reasons) ? taint.reasons : [],
        run: runs.get(runId) ?? null,
      };
    })
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return { data: rows, pagination: { next_token: null, has_more: !complete } };
}

type Route = (match: RegExpExecArray, req: QueryRequest, deps: QueryDeps, factory: string) => Promise<LedgerItem>;

const ROUTES: ReadonlyArray<readonly [RegExp, Route]> = [
  [/^\/memory\/targets$/, (_m, req, deps, f) => listTargets(req, deps, f)],
  [/^\/memory\/targets\/([^/]+)\/records$/, (m, req, deps, f) => listTargetRecords(m[1], req, deps, f)],
  [/^\/memory\/records$/, (_m, req, deps, f) => listRecordsByStatus(req, deps, f)],
  [/^\/memory\/records\/([^/]+)$/, (m, _req, deps, f) => getRecord(m[1], deps, f)],
  [/^\/memory\/records\/([^/]+)\/loads$/, (m, req, deps, f) => listLoads(m[1], req, deps, f)],
  [/^\/memory\/runs\/([^/]+)\/manifest$/, (m, _req, deps, f) => getManifest(m[1], deps, f)],
  [/^\/memory\/events$/, (_m, req, deps, f) => listEvents(req, deps, f)],
  [/^\/poc\/runs$/, (_m, _req, deps) => listRuns(deps)],
];

function errorBody(code: string, message: string, requestId: string): LedgerItem {
  return { error: { code, message, request_id: requestId } };
}

/** Serve one read-only ``/memory/*`` (or ``/poc/*``) query. Never throws. */
export async function handleMemoryQuery(req: QueryRequest, deps: QueryDeps): Promise<QueryResponse> {
  const factory = deps.factory ?? DEFAULT_FACTORY_ID;
  const path = typeof req.path === 'string' && req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
  try {
    for (const [pattern, route] of ROUTES) {
      const match = typeof path === 'string' ? pattern.exec(path) : null;
      if (match) {
        const body = await route(match, req, deps, factory);
        return { statusCode: 200, body: { ...body, schema_version: QUERY_SCHEMA_VERSION } };
      }
    }
    throw new QueryError(404, 'NOT_FOUND', 'no such route');
  } catch (err) {
    if (err instanceof QueryError) {
      return { statusCode: err.statusCode, body: errorBody(err.code, err.message, deps.requestId) };
    }
    deps.onError?.(err);
    return { statusCode: 503, body: errorBody('LEDGER_UNAVAILABLE', 'the memory ledger could not be read', deps.requestId) };
  }
}
