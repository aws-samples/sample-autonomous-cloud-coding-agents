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
 * Memory kernel PoC: operator operations, behind the demo's ``memctl`` script.
 *
 * - ``ls``: a target's (or every target's) records, with status and content.
 * - ``run``: what one run was given (its manifest), what it proposed, and the
 *   served records its claims restated (the writer's echo marker).
 * - ``who-loaded``: the runs that loaded a record (its load items).
 * - ``revoke`` (design T14): tombstone every live version; delete its index
 *   entries, best effort; quarantine (``derived_from_revoked``) the target's
 *   active and quarantined records whose ``derived_from`` names it, one hop;
 *   then list the runs that loaded it, so their deliverables can be reviewed.
 *   The ledger is the authority: an index entry that survives a failed delete
 *   is dropped as ``tombstoned`` by a later load (visible in that run's
 *   manifest), and a repeated revoke retries the delete. A quarantine keeps
 *   its record's entry.
 * - ``release``: quarantined to active, then index it unless its index entry
 *   was kept. Releasing an active record that has no index entry (a failed
 *   index write) retries the index write.
 *
 * They run in the kernel admin Lambda, which no platform component may invoke;
 * operators call it with their own credentials. The approver they name is
 * recorded but not verified (PoC: no identity provider behind it).
 */

import { BatchDeleteMemoryRecordsCommand, BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { type DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { logger } from '../logger';
import type { TaskRecord } from '../types';
import { makeClient, makeDocClient } from '../ua';
import {
  DEFAULT_FACTORY_ID,
  formatLedgerRef,
  githubTargetRef,
  type IndexRef,
  LEDGER_INDEX,
  type LoadItem,
  type MemoryRecordItem,
  META_SK,
  packIdForRun,
  packSk,
  parseLedgerRef,
  recordIndexKeys,
  recordPk,
  type RecordStatus,
  type RunPackItem,
  runPk,
  type TargetItem,
  targetPk,
  targetRecordsPk,
  targetRecordsSkPrefix,
  versionSk,
} from './ledger';
import { ECHO_MARKER_SK, episodeIdForRun, indexEpisode, memoryEvent, REJECTED_MARKER_SK } from './writer';

const LEDGER_TABLE_NAME = process.env.MEMORY_LEDGER_TABLE_NAME;
const TASK_TABLE_NAME = process.env.TASK_TABLE_NAME;
const MEMORY_ID = process.env.MEMORY_ID;
const FACTORY_ID = DEFAULT_FACTORY_ID;

const MAX_LIST_LIMIT = 200;
/** The maximum, as memctl sends by default, so a direct invoke lists the same records. */
const DEFAULT_LIST_LIMIT = MAX_LIST_LIMIT;
const MAX_REASON_CHARS = 200;
const INDEX_TIMEOUT_MS = 5_000;
/**
 * Also the ``ls`` order without a status filter. Quarantined records come
 * first, because they wait for an operator's decision, so a list truncated by
 * many active records still shows them.
 */
const RECORD_STATUSES: readonly RecordStatus[] = ['quarantined', 'active', 'revoked', 'deprecated', 'draft', 'archived', 'erased'];

const RECORD_ID_PATTERN = /^[a-z]+_[A-Za-z0-9]+$/;
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const APPROVER_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/;

export type AdminRequest =
  | { readonly op: 'ls'; readonly repo?: string; readonly status?: RecordStatus; readonly limit?: number }
  | { readonly op: 'run'; readonly task_id: string }
  | { readonly op: 'who-loaded'; readonly record_id: string }
  | { readonly op: 'revoke'; readonly record_id: string; readonly approver: string; readonly reason: string }
  | { readonly op: 'release'; readonly record_id: string; readonly approver: string };

/** A request the operator should fix (bad input, missing record, wrong state). */
export class AdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminError';
  }
}

export interface RecordRow {
  readonly ref: string;
  readonly status: RecordStatus;
  readonly quarantine_reason: string | null;
  readonly tombstone_reason: string | null;
  readonly target: string;
  readonly origin_run: string | null;
  readonly origin_principal: string | null;
  readonly input_trust: string;
  /** Why the input was untrusted; the self-reported ones also in ``self_reported_sources``. */
  readonly untrusted_sources: readonly string[];
  readonly self_reported_sources: readonly string[];
  /** What the origin run was served (``{id}@{version}``). */
  readonly derived_from: readonly string[];
  readonly indexed: boolean;
  readonly created_at: string;
  readonly expires_at: string;
  readonly content: string;
}

export interface LoadRow {
  readonly run_id: string;
  readonly version: number;
  readonly loaded_at: string;
  readonly task_status: string | null;
  readonly repo: string | null;
  readonly pr_url: string | null;
}

let ddb: DynamoDBDocumentClient | undefined;
let agentCore: BedrockAgentCoreClient | undefined;

function ledger(): DynamoDBDocumentClient {
  ddb ??= makeDocClient();
  return ddb;
}

function retrievalIndex(): BedrockAgentCoreClient {
  agentCore ??= makeClient(BedrockAgentCoreClient);
  return agentCore;
}

function str(value: unknown, field: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new AdminError(`invalid ${field}`);
  return value;
}

/** Validate an operator request; throws {@link AdminError}. */
export function parseAdminRequest(event: unknown): AdminRequest {
  const e = (event ?? {}) as Record<string, unknown>;
  switch (e.op) {
    case 'ls': {
      const status = e.status;
      if (status !== undefined && !RECORD_STATUSES.includes(status as RecordStatus)) throw new AdminError('invalid status');
      const limit = e.limit === undefined ? DEFAULT_LIST_LIMIT : Number(e.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) throw new AdminError(`limit must be 1-${MAX_LIST_LIMIT}`);
      return {
        op: 'ls',
        ...(e.repo !== undefined && { repo: str(e.repo, 'repo', REPO_PATTERN) }),
        ...(status !== undefined && { status: status as RecordStatus }),
        limit,
      };
    }
    case 'run':
      return { op: 'run', task_id: str(e.task_id, 'task_id', TASK_ID_PATTERN) };
    case 'who-loaded':
      return { op: 'who-loaded', record_id: str(e.record_id, 'record_id', RECORD_ID_PATTERN) };
    case 'revoke': {
      const reason = typeof e.reason === 'string' ? e.reason.replace(/\s+/g, ' ').trim() : '';
      // eslint-disable-next-line no-control-regex -- a reason may hold no control character, so the pattern names them
      if (!reason || reason.length > MAX_REASON_CHARS || /[\u0000-\u001f]/.test(reason)) {
        throw new AdminError(`reason must be 1-${MAX_REASON_CHARS} characters`);
      }
      return {
        op: 'revoke',
        record_id: str(e.record_id, 'record_id', RECORD_ID_PATTERN),
        approver: str(e.approver, 'approver', APPROVER_PATTERN),
        reason,
      };
    }
    case 'release':
      return {
        op: 'release',
        record_id: str(e.record_id, 'record_id', RECORD_ID_PATTERN),
        approver: str(e.approver, 'approver', APPROVER_PATTERN),
      };
    default:
      throw new AdminError('unsupported op');
  }
}

async function getItem<T>(table: string | undefined, key: Record<string, string>): Promise<T | undefined> {
  const result = await ledger().send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
  return result.Item as T | undefined;
}

async function getLedgerItem<T>(pk: string, sk: string): Promise<T | undefined> {
  return getItem<T>(LEDGER_TABLE_NAME, { PK: pk, SK: sk });
}

/** Every item under a record key with the given sort-key prefix (strongly consistent). */
async function queryRecordItems<T>(recordId: string, skPrefix: string): Promise<T[]> {
  const items: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const result = await ledger().send(new QueryCommand({
      TableName: LEDGER_TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': recordPk(FACTORY_ID, recordId), ':prefix': skPrefix },
      ConsistentRead: true,
      ...(startKey && { ExclusiveStartKey: startKey }),
    }));
    items.push(...(result.Items ?? []) as T[]);
    startKey = result.LastEvaluatedKey;
  } while (startKey);
  return items;
}

async function versionsOf(recordId: string): Promise<MemoryRecordItem[]> {
  const versions = await queryRecordItems<MemoryRecordItem>(recordId, 'V#');
  if (versions.length === 0) throw new AdminError(`record ${recordId} not found`);
  return versions;
}

function toRow(record: MemoryRecordItem): RecordRow {
  return {
    ref: formatLedgerRef(record.id, record.version),
    status: record.status,
    quarantine_reason: record.quarantine_reason ?? null,
    tombstone_reason: record.tombstone?.reason ?? null,
    target: record.scope.target,
    origin_run: record.provenance.run_ids[0] ?? null,
    origin_principal: record.provenance.principals[0] ?? null,
    input_trust: record.provenance.input_trust,
    untrusted_sources: record.provenance.untrusted_sources ?? [],
    self_reported_sources: record.provenance.self_reported_sources ?? [],
    derived_from: record.provenance.derived_from ?? [],
    indexed: Boolean(record.index_ref),
    created_at: record.created_at,
    expires_at: record.expires_at,
    content: record.content,
  };
}

/** Every item of one GSI query, following pagination. */
async function queryIndex(input: ConstructorParameters<typeof QueryCommand>[0]): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const result = await ledger().send(new QueryCommand({ ...input, ...(startKey && { ExclusiveStartKey: startKey }) }));
    items.push(...(result.Items ?? []));
    startKey = result.LastEvaluatedKey;
  } while (startKey);
  return items;
}

async function listRecords(req: Extract<AdminRequest, { op: 'ls' }>): Promise<{ records: RecordRow[]; truncated: boolean }> {
  let targets: TargetItem[];
  if (req.repo) {
    const target = await getLedgerItem<TargetItem>(targetPk(FACTORY_ID, githubTargetRef(req.repo)), META_SK);
    targets = target ? [target] : [];
  } else {
    targets = await queryIndex({
      TableName: LEDGER_TABLE_NAME,
      IndexName: LEDGER_INDEX.event,
      KeyConditionExpression: 'GSI3PK = :pk',
      ExpressionAttributeValues: { ':pk': `FAC#${FACTORY_ID}#TARGETS` },
    }) as unknown as TargetItem[];
  }
  const limit = req.limit ?? DEFAULT_LIST_LIMIT;
  const statuses = req.status ? [req.status] : RECORD_STATUSES;
  const records: RecordRow[] = [];
  // Grouped by status (quarantined first), then by target, newest first within each.
  for (const status of statuses) {
    for (const target of targets) {
      const entries = await queryIndex({
        TableName: LEDGER_TABLE_NAME,
        IndexName: LEDGER_INDEX.target,
        KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :prefix)',
        ExpressionAttributeValues: { ':pk': targetRecordsPk(FACTORY_ID, target.target_id), ':prefix': targetRecordsSkPrefix('M1', status) },
        ScanIndexForward: false,
      });
      for (const entry of entries) {
        // The GSI is eventually consistent and projects no content: read the
        // version itself, and skip it if its status has moved on meanwhile.
        const record = await getLedgerItem<MemoryRecordItem>(recordPk(FACTORY_ID, String(entry.id)), versionSk(Number(entry.version)));
        if (!record || record.status !== status) continue;
        if (records.length >= limit) return { records, truncated: true };
        records.push(toRow(record));
      }
    }
  }
  return { records, truncated: false };
}

async function showRun(taskId: string): Promise<Record<string, unknown>> {
  const [task, manifest, episode, rejection, echo] = [
    await getItem<TaskRecord>(TASK_TABLE_NAME, { task_id: taskId }),
    await getLedgerItem<RunPackItem>(runPk(FACTORY_ID, taskId), packSk(packIdForRun(taskId))),
    await getLedgerItem<MemoryRecordItem>(recordPk(FACTORY_ID, episodeIdForRun(taskId)), versionSk(1)),
    await getLedgerItem<{ reason: string; at: string }>(runPk(FACTORY_ID, taskId), REJECTED_MARKER_SK),
    await getLedgerItem<{ used: string[] }>(runPk(FACTORY_ID, taskId), ECHO_MARKER_SK),
  ];
  if (!task && !manifest) throw new AdminError(`run ${taskId} not found`);
  return {
    run_id: taskId,
    task: task ? {
      status: task.status,
      repo: task.repo ?? null,
      channel_source: task.channel_source,
      issue_number: task.issue_number ?? null,
      pr_url: task.pr_url ?? null,
    } : null,
    given: manifest ? {
      load_status: manifest.load_status,
      arm: manifest.arm,
      retrieval: manifest.retrieval,
      screening: manifest.screening,
      taint: manifest.taint,
      members: manifest.members.map(m => ({
        ref: formatLedgerRef(m.record_id, m.version), label: m.label, score: m.score, source: m.source, origin_run: m.origin_run,
      })),
      dropped: manifest.dropped,
    } : null,
    proposed: episode ? toRow(episode) : rejection ? { status: 'rejected', reason: rejection.reason, at: rejection.at } : null,
    // Served records its claims restated: recorded as used, not stored again.
    used: echo?.used ?? [],
  };
}

async function whoLoaded(recordId: string): Promise<LoadRow[]> {
  const loads = await queryRecordItems<LoadItem>(recordId, 'LOAD#');
  const rows: LoadRow[] = [];
  for (const load of loads) {
    const task = await getItem<TaskRecord>(TASK_TABLE_NAME, { task_id: load.run_id });
    rows.push({
      run_id: load.run_id,
      version: load.version,
      loaded_at: load.loaded_at,
      task_status: task?.status ?? null,
      repo: task?.repo ?? null,
      pr_url: task?.pr_url ?? null,
    });
  }
  return rows;
}

/** True when a transaction was cancelled because a condition failed (not throttling or validation). */
function isConditionCancelled(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== 'TransactionCanceledException') return false;
  const reasons = (err as Error & { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
  return reasons.some(reason => reason.Code === 'ConditionalCheckFailed');
}

/** Move one version to a new status in one transaction with its events (fails if its status changed meanwhile). */
async function transition(
  version: MemoryRecordItem,
  next: MemoryRecordItem,
  events: ReturnType<typeof memoryEvent>[],
): Promise<void> {
  try {
    await ledger().send(new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: LEDGER_TABLE_NAME,
            Item: next,
            ConditionExpression: '#status = :from',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':from': version.status },
          },
        },
        ...events.map(event => ({ Put: { TableName: LEDGER_TABLE_NAME, Item: event } })),
      ],
    }));
  } catch (err) {
    if (isConditionCancelled(err)) throw new AdminError(`${formatLedgerRef(version.id, version.version)} changed meanwhile; retry`);
    throw err;
  }
}

/**
 * Quarantine (``derived_from_revoked``) the target's records whose
 * ``derived_from`` names ``recordId``: the records of runs that were served
 * it. An active one moves to quarantined. One already quarantined (say
 * ``untrusted_input``) takes the new reason, so ``ls`` shows it and a release
 * is a decision about the revoked record too; its provenance still lists the
 * untrusted input. One hop: a record derived from one of these keeps its
 * status. The index entry is kept, unlike on revoke: a release reuses it.
 */
async function quarantineDerived(recordId: string, targetId: string, principal: string, at: string): Promise<RecordRow[]> {
  const quarantined: RecordRow[] = [];
  for (const status of ['active', 'quarantined'] as const) {
    const entries = await queryIndex({
      TableName: LEDGER_TABLE_NAME,
      IndexName: LEDGER_INDEX.target,
      KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :prefix)',
      ExpressionAttributeValues: { ':pk': targetRecordsPk(FACTORY_ID, targetId), ':prefix': targetRecordsSkPrefix('M1', status) },
    });
    for (const entry of entries) {
      // The GSI projects no provenance and may lag: read the version itself.
      const version = await getLedgerItem<MemoryRecordItem>(recordPk(FACTORY_ID, String(entry.id)), versionSk(Number(entry.version)));
      // Also skips a record this revoke, or an earlier one, already quarantined.
      if (version?.status !== status || version.quarantine_reason === 'derived_from_revoked') continue;
      if (!(version.provenance.derived_from ?? []).some(ref => parseLedgerRef(ref)?.recordId === recordId)) continue;
      const ref = formatLedgerRef(version.id, version.version);
      const next: MemoryRecordItem = {
        ...version,
        status: 'quarantined',
        quarantine_reason: 'derived_from_revoked',
        status_changed_at: at,
        status_changed_by: principal,
        ...recordIndexKeys(version, 'quarantined', at),
      };
      await transition(version, next, [
        memoryEvent('record_status_changed', targetId, version.provenance.run_ids[0] ?? '-', at,
          { record_ref: ref, reason: 'derived_from_revoked', from: status, to: 'quarantined' }, principal),
      ]);
      quarantined.push(toRow(next));
    }
  }
  return quarantined;
}

/**
 * Best effort, after the tombstone commits: delete a revoked version's index
 * entry, so it stops taking a retrieval slot, then clear its ``index_ref``.
 * Never throws: the tombstone keeps the record from being served either way.
 * Returns why the delete failed, or undefined once the entry is gone.
 */
async function deleteIndexEntry(version: MemoryRecordItem, indexRef: IndexRef): Promise<string | undefined> {
  const ref = formatLedgerRef(version.id, version.version);
  try {
    const result = await retrievalIndex().send(new BatchDeleteMemoryRecordsCommand({
      memoryId: indexRef.memory_id,
      records: [{ memoryRecordId: indexRef.record_id, namespace: indexRef.namespace }],
    }), { abortSignal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
    if (!result.successfulRecords?.some(r => r.memoryRecordId === indexRef.record_id)) {
      const failed = result.failedRecords?.find(r => r.memoryRecordId === indexRef.record_id);
      throw new Error(failed?.errorMessage ?? 'the index did not confirm the delete');
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.warn('Memory kernel: index delete failed; the tombstone still keeps the record from being served', {
      record_ref: ref, index_record_id: indexRef.record_id, metric_type: 'memory_kernel_index_delete_failed', error,
    });
    return error;
  }
  try {
    await ledger().send(new UpdateCommand({
      TableName: LEDGER_TABLE_NAME,
      Key: { PK: version.PK, SK: version.SK },
      UpdateExpression: 'SET index_ref = :ref',
      ConditionExpression: '#status = :revoked',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':ref': null, ':revoked': 'revoked' },
    }));
  } catch (err) {
    // The entry is gone; only the pointer to it is stale.
    logger.warn('Memory kernel: index entry deleted, but its index_ref could not be cleared', {
      record_ref: ref, index_record_id: indexRef.record_id, error: err instanceof Error ? err.message : String(err),
    });
  }
  return undefined;
}

async function revoke(req: Extract<AdminRequest, { op: 'revoke' }>): Promise<Record<string, unknown>> {
  const versions = await versionsOf(req.record_id);
  const principal = `operator:${req.approver}`;
  const at = new Date().toISOString();
  const revoked: string[] = [];
  // Every revoked version as it now stands, including those an earlier revoke tombstoned.
  const tombstoned: MemoryRecordItem[] = [];
  for (const version of versions) {
    if (version.status === 'erased') continue;
    if (version.status === 'revoked') {
      tombstoned.push(version);
      continue;
    }
    const ref = formatLedgerRef(version.id, version.version);
    const next: MemoryRecordItem = {
      ...version,
      status: 'revoked',
      status_changed_at: at,
      status_changed_by: principal,
      revoked_at: at,
      tombstone: { reason: req.reason, approver: principal },
      // index_ref stays until its entry is deleted, below.
      ...recordIndexKeys(version, 'revoked', at),
    };
    await transition(version, next, [
      memoryEvent('record_tombstoned', version.scope.target, version.provenance.run_ids[0] ?? '-', at, { record_ref: ref, reason: null }, principal),
      memoryEvent('record_status_changed', version.scope.target, version.provenance.run_ids[0] ?? '-', at,
        { record_ref: ref, reason: null, from: version.status, to: 'revoked' }, principal),
    ]);
    revoked.push(ref);
    tombstoned.push(next);
  }
  // A repeated revoke retries a delete an earlier one could not make.
  const indexDeleted: string[] = [];
  const indexDeleteFailed: { ref: string; error: string }[] = [];
  for (const version of tombstoned) {
    if (!version.index_ref) continue;
    const ref = formatLedgerRef(version.id, version.version);
    const error = await deleteIndexEntry(version, version.index_ref);
    if (error === undefined) indexDeleted.push(ref);
    else indexDeleteFailed.push({ ref, error });
  }
  // Also on a repeated revoke, so it finishes a cascade an earlier one did not.
  const derived = await quarantineDerived(req.record_id, versions[0].scope.target, principal, at);
  // After the tombstone commits: a strongly consistent lookup either lists a
  // run, or that run never received the record (the loader's re-read).
  return {
    record_id: req.record_id,
    revoked,
    already_revoked: revoked.length === 0,
    index_deleted: indexDeleted,
    index_delete_failed: indexDeleteFailed,
    loaded_by: await whoLoaded(req.record_id),
    derived_quarantined: derived,
  };
}

async function release(req: Extract<AdminRequest, { op: 'release' }>): Promise<Record<string, unknown>> {
  const versions = await versionsOf(req.record_id);
  const active = versions.find(v => v.status === 'active');
  if (active) {
    const activeRef = formatLedgerRef(active.id, active.version);
    // A release (or write) whose index write failed: retry the index write only.
    if (!active.index_ref) return { record_ref: activeRef, status: 'active', indexed: await indexEpisode(active, MEMORY_ID), reindexed: true };
    throw new AdminError(`${activeRef} is already active and indexed`);
  }
  const candidate = versions
    .filter(v => v.status === 'quarantined' && !v.tombstone)
    .sort((a, b) => b.version - a.version)[0];
  if (!candidate) {
    throw new AdminError(`${req.record_id} has no quarantined version (${versions.map(v => `v${v.version} ${v.status}`).join(', ')})`);
  }
  const ref = formatLedgerRef(candidate.id, candidate.version);
  if (Date.parse(candidate.expires_at) <= Date.now()) throw new AdminError(`${ref} expired at ${candidate.expires_at}; loads would drop it`);
  const principal = `operator:${req.approver}`;
  const at = new Date().toISOString();
  // Release is a status change only; the record's expiry still runs from creation.
  const next: MemoryRecordItem = {
    ...candidate,
    status: 'active',
    quarantine_reason: null,
    status_changed_at: at,
    status_changed_by: principal,
    ...recordIndexKeys(candidate, 'active', at),
  };
  await transition(candidate, next, [
    memoryEvent('record_status_changed', candidate.scope.target, candidate.provenance.run_ids[0] ?? '-', at,
      { record_ref: ref, reason: null, from: 'quarantined', to: 'active' }, principal),
  ]);
  // A record quarantined after it was indexed (derived_from_revoked) kept its entry.
  return { record_ref: ref, status: 'active', indexed: next.index_ref ? true : await indexEpisode(next, MEMORY_ID) };
}

/** Run one operator request. Throws {@link AdminError} for requests the operator should fix. */
export async function runAdminRequest(req: AdminRequest): Promise<Record<string, unknown>> {
  switch (req.op) {
    case 'ls': return listRecords(req);
    case 'run': return showRun(req.task_id);
    case 'who-loaded': return { record_id: req.record_id, loaded_by: await whoLoaded(req.record_id) };
    case 'revoke': return revoke(req);
    case 'release': return release(req);
  }
}
