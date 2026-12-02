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
 * Memory kernel PoC: the loader, the one read path for memory.
 *
 * Called at hydrate-context for every run. It finds candidates in the
 * retrieval index (AgentCore Memory) and resolves each in the ledger (the
 * authority), which serves only active versions. When no index candidate
 * resolves to a servable record (the index is empty, down, or returns only
 * revoked, quarantined, expired or unknown records), it resolves the target's
 * newest active records from the ledger instead. It then fits a token budget; screens the
 * assembled pack; writes a load item per member, re-reads the member with a
 * strongly consistent read; and writes the run's manifest (run_pack) before
 * anything is served.
 *
 * Fail-open: the loader never throws. When the ledger is unreachable, the
 * manifest cannot be written, or the deadline passes, the run gets no memory.
 */

import { createHash } from 'crypto';
import { BedrockAgentCoreClient, RetrieveMemoryRecordsCommand } from '@aws-sdk/client-bedrock-agentcore';
import {
  DeleteCommand,
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { logger } from '../logger';
import type { MemoryContext } from '../memory';
import { sanitizeExternalContent } from '../sanitization';
import type { TaskRecord } from '../types';
import { makeClient, makeDocClient } from '../ua';
import { CODING_WORKFLOW_ID, workflowUsesPr } from '../workflows';
import {
  DEFAULT_FACTORY_ID,
  type DroppedCandidate,
  type FactoryItem,
  factoryPk,
  formatLedgerRef,
  githubTargetRef,
  indexNamespace,
  LEDGER_INDEX,
  LEDGER_SCHEMA_VERSION,
  type LoadItem,
  loadSk,
  type MemoryRecordItem,
  type MemoryUsed,
  memberLabel,
  META_SK,
  type PackMember,
  packIdForRun,
  packSk,
  parseLedgerRef,
  recordPk,
  type RunPackItem,
  runPk,
  type TargetItem,
  targetPk,
  targetRecordsPk,
  targetRecordsSkPrefix,
  V1_HARNESS,
  versionSk,
} from './ledger';

const LEDGER_TABLE_NAME = process.env.MEMORY_LEDGER_TABLE_NAME;
const FACTORY_ID = DEFAULT_FACTORY_ID;

/** Version of {@link renderMemberLine}; recorded so a pack can be rebuilt and re-hashed. */
const RENDERER_VERSION = 'pack-render@1';
/** Same budget V1 memory used. */
const PACK_TOKEN_BUDGET = 2_000;
const CHARS_PER_TOKEN = 4;
/** Candidates asked of the index (topK) or the ledger fallback. */
const MAX_CANDIDATES = 10;
const MAX_MEMBERS = 5;
/** Per-record cap; longer records are skipped, never truncated. */
const MAX_RECORD_CHARS = 2_000;
/** Bounds the index call (retries included) so the ledger fallback still fits before the deadline. */
const INDEX_TIMEOUT_MS = 5_000;
/** The run starts without memory if the loader has not finished by then. */
const LOADER_DEADLINE_MS = 10_000;
/**
 * After the deadline, how long the abandoned load may run on to roll back its
 * own load items. The kernel Lambda freezes once the handler returns, so that
 * rollback must finish first. Deadline + stub + grace stays under the kernel
 * Lambda's timeout (MEMORY_KERNEL_TIMEOUT_SECONDS).
 */
const ABANDONED_GRACE_MS = 3_000;
/** RetrieveMemoryRecords caps searchQuery at 10,000 characters. */
const MAX_SEARCH_QUERY_CHARS = 10_000;
const STUB_LOAD_STATUS = 'loader_unavailable';

/** Result of screening the assembled pack text. */
export type PackScreening = 'passed' | 'blocked' | 'skipped';

/** Screens pack text (memory Guardrail); throws when screening is unavailable. */
export type PackScreener = (text: string) => Promise<PackScreening>;

export interface LoadMemoryPackOptions {
  /** AgentCore Memory used as the retrieval index; without it the ledger fallback is used. */
  readonly memoryId?: string;
  readonly screen?: PackScreener;
  /** Overrides the loader deadline (tests). */
  readonly deadlineMs?: number;
  /** Overrides how long a deadline-abandoned load may finish its rollback (tests). */
  readonly abandonedGraceMs?: number;
}

/** Project a manifest onto {@link MemoryUsed}; its members are exactly what the run was served. */
function memoryUsedFrom(manifest: RunPackItem): MemoryUsed {
  return {
    pack_id: manifest.pack_id,
    load_status: manifest.load_status,
    members: manifest.members.map(m => ({ ref: formatLedgerRef(m.record_id, m.version), label: m.label })),
  };
}

interface PackOutcome {
  /** What the run is served, in the agent's existing shape; undefined when nothing is served. */
  readonly memoryContext?: MemoryContext;
  /** The manifest as written (or, when the write failed, as the run was served). */
  readonly manifest: RunPackItem;
}

export interface MemoryPackResult extends PackOutcome {
  /** The manifest's members as refs and labels, for the PR's "Memory used" section. */
  readonly memoryUsed: MemoryUsed;
}

interface Candidate {
  readonly recordId: string;
  readonly version: number;
  readonly score: number | null;
  readonly source: 'index' | 'ledger';
}

interface Resolved {
  readonly candidate: Candidate;
  readonly record: MemoryRecordItem;
}

interface Selected {
  readonly member: PackMember;
  readonly line: string;
}

/** Set when the deadline passes, so a late loader serves and records nothing. */
interface LoadState {
  abandoned: boolean;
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

/**
 * Input sources a run reads that are not text its verified submitter wrote
 * (design "trust by origin"). Any one taints the run: claims it makes later
 * are quarantined, never served directly. Only API (CLI/REST) submissions,
 * authenticated with the submitter's own token, count as trusted text; an
 * unlabelled channel is untrusted. Covers only the inputs the task record
 * shows, which hydration gives the run. What the agent reads itself is not
 * here: at finalize the writer adds what the run reports in its tool-call
 * events and its debrief, which is self-reported and can leave a read out
 * (writer.ts, ``untrustedSourcesOf``).
 */
export function untrustedInputSources(task: TaskRecord): string[] {
  const sources: string[] = [];
  const workflowId = task.resolved_workflow?.id ?? CODING_WORKFLOW_ID;
  if (task.issue_number !== undefined) sources.push('github_issue');
  if (task.pr_number !== undefined || workflowUsesPr(workflowId)) sources.push('github_pull_request');
  if (task.channel_source !== 'api') sources.push(`channel:${task.channel_source ?? 'unlabelled'}`);
  if (task.attachments && task.attachments.length > 0) sources.push('attachments');
  if (task.channel_metadata?.orchestration_base_branch || task.channel_metadata?.orchestration_merge_branches) {
    sources.push('unmerged_branch');
  }
  return sources;
}

/** The text one member contributes to the pack: its ledger reference, label and content. */
function renderMemberLine(record: Pick<MemoryRecordItem, 'id' | 'version' | 'layer' | 'content'>): string {
  return `[${formatLedgerRef(record.id, record.version)} · ${memberLabel(record.layer)}] ${sanitizeExternalContent(record.content)}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function errorFields(err: unknown): Record<string, unknown> {
  return {
    error: err instanceof Error ? err.message : String(err),
    error_name: err instanceof Error ? err.name : undefined,
  };
}

function isConditionalCheckFailed(err: unknown): boolean {
  return err instanceof Error && err.name === 'ConditionalCheckFailedException';
}

function baseManifest(task: TaskRecord, packId: string): RunPackItem {
  const untrusted = untrustedInputSources(task);
  return {
    PK: runPk(FACTORY_ID, task.task_id),
    SK: packSk(packId),
    entity_type: 'run_pack',
    schema_version: LEDGER_SCHEMA_VERSION,
    factory: FACTORY_ID,
    run_id: task.task_id,
    pack_id: packId,
    principal: task.user_id,
    target_ref: task.repo ? githubTargetRef(task.repo) : null,
    target: null,
    recipe_ref: task.resolved_workflow ? `${task.resolved_workflow.id}@${task.resolved_workflow.version}` : null,
    harness: V1_HARNESS,
    arm: 'memory',
    arm_reason: null,
    load_status: 'ok',
    retrieval: 'none',
    index_status: 'skipped',
    members: [],
    dropped: [],
    screening: 'not_run',
    taint: { reasons: untrusted.length > 0 ? ['untrusted_input'] : [], untrusted_sources: untrusted },
    renderer_version: RENDERER_VERSION,
    budget_tokens: PACK_TOKEN_BUDGET,
    pack_tokens: 0,
    pack_sha256: null,
    base_commit: null,
    continuation_of: null,
    created_at: new Date().toISOString(),
  };
}

/**
 * Write the manifest unless a deadline stub is already there (the run was
 * told it has no memory). Returns the previous manifest of this pack, if any.
 */
async function putManifest(manifest: RunPackItem): Promise<RunPackItem | undefined> {
  const result = await ledger().send(new PutCommand({
    TableName: LEDGER_TABLE_NAME,
    Item: manifest,
    ConditionExpression: 'attribute_not_exists(PK) OR load_status <> :stub',
    ExpressionAttributeValues: { ':stub': STUB_LOAD_STATUS },
    ReturnValues: 'ALL_OLD',
  }));
  return result.Attributes as RunPackItem | undefined;
}

async function deleteLoadItem(recordId: string, runId: string): Promise<void> {
  await ledger().send(new DeleteCommand({
    TableName: LEDGER_TABLE_NAME,
    Key: { PK: recordPk(FACTORY_ID, recordId), SK: loadSk(runId) },
  }));
}

/** Best-effort removal of load items for members the run was not served. */
async function rollbackLoadItems(recordIds: readonly string[], runId: string): Promise<void> {
  for (const recordId of recordIds) {
    try {
      await deleteLoadItem(recordId, runId);
    } catch (err) {
      logger.warn('Memory kernel: failed to delete load item', {
        run_id: runId, record_id: recordId, metric_type: 'memory_kernel_load_item_orphan', ...errorFields(err),
      });
    }
  }
}

async function getItem<T>(pk: string, sk: string): Promise<T | undefined> {
  const result = await ledger().send(new GetCommand({
    TableName: LEDGER_TABLE_NAME,
    Key: { PK: pk, SK: sk },
    ConsistentRead: true,
  }));
  return result.Item as T | undefined;
}

async function indexCandidates(
  memoryId: string | undefined,
  targetId: string,
  query: string | undefined,
  dropped: DroppedCandidate[],
): Promise<{ candidates: Candidate[]; status: RunPackItem['index_status'] }> {
  if (!memoryId || !query) return { candidates: [], status: 'skipped' };
  try {
    // An abort signal, not requestTimeout: without throwOnRequestTimeout the
    // HTTP handler only logs when requestTimeout passes, and the call hangs on.
    const result = await retrievalIndex().send(new RetrieveMemoryRecordsCommand({
      memoryId,
      namespace: indexNamespace(FACTORY_ID, targetId, 'M1'),
      searchCriteria: { searchQuery: query.slice(0, MAX_SEARCH_QUERY_CHARS), topK: MAX_CANDIDATES },
    }), { abortSignal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
    // Sliced to topK: the loader resolves every candidate concurrently.
    const summaries = [...(result.memoryRecordSummaries ?? [])]
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, MAX_CANDIDATES);
    const candidates: Candidate[] = [];
    for (const summary of summaries) {
      const refValue = summary.metadata?.ledger_ref;
      const ref = refValue && 'stringValue' in refValue ? parseLedgerRef(refValue.stringValue ?? '') : undefined;
      if (!ref) {
        dropped.push({ record_id: null, version: null, included: false, reason: 'index_orphan', index_record_id: summary.memoryRecordId });
        continue;
      }
      candidates.push({ recordId: ref.recordId, version: ref.version, score: summary.score ?? null, source: 'index' });
    }
    return { candidates, status: summaries.length > 0 ? 'ok' : 'empty' };
  } catch (err) {
    logger.warn('Memory kernel: index retrieval failed, using the ledger fallback', {
      target: targetId, metric_type: 'memory_kernel_index_unavailable', ...errorFields(err),
    });
    return { candidates: [], status: 'error' };
  }
}

/**
 * A target's newest active M1 records straight from the ledger (no index
 * candidate was servable). Only well-formed ledger refs become candidates:
 * the agent drops a ``memory_used`` that holds anything else, and the PR's
 * "Memory used" section with it.
 */
async function ledgerCandidates(targetId: string, dropped: DroppedCandidate[]): Promise<Candidate[]> {
  const result = await ledger().send(new QueryCommand({
    TableName: LEDGER_TABLE_NAME,
    IndexName: LEDGER_INDEX.target,
    KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :prefix)',
    ExpressionAttributeValues: {
      ':pk': targetRecordsPk(FACTORY_ID, targetId),
      ':prefix': targetRecordsSkPrefix('M1', 'active'),
    },
    ScanIndexForward: false,
    Limit: MAX_CANDIDATES,
  }));
  const candidates: Candidate[] = [];
  for (const item of result.Items ?? []) {
    const ref = parseLedgerRef(formatLedgerRef(String(item.id), Number(item.version)));
    if (!ref) {
      dropped.push({ record_id: null, version: null, included: false, reason: 'malformed_ref' });
      continue;
    }
    candidates.push({ recordId: ref.recordId, version: ref.version, score: null, source: 'ledger' });
  }
  return candidates;
}

/**
 * Resolve a candidate in the ledger: serve the record's current active version
 * (the index may lag a version), never a revoked, quarantined, archived,
 * expired or tombstoned one.
 */
async function resolveCandidate(
  candidate: Candidate,
  targetId: string,
  principal: string,
  nowIso: string,
): Promise<Resolved | DroppedCandidate> {
  const result = await ledger().send(new QueryCommand({
    TableName: LEDGER_TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :versions)',
    ExpressionAttributeValues: { ':pk': recordPk(FACTORY_ID, candidate.recordId), ':versions': 'V#' },
    ConsistentRead: true,
  }));
  const versions = (result.Items ?? []) as MemoryRecordItem[];
  const drop = (reason: DroppedCandidate['reason'], record?: MemoryRecordItem): DroppedCandidate => ({
    record_id: candidate.recordId,
    version: record?.version ?? candidate.version,
    included: false,
    reason,
    ...(record && { status: record.status }),
  });
  if (versions.length === 0) return drop('not_in_ledger');

  const active = versions
    .filter(v => v.status === 'active' && !v.tombstone)
    .sort((a, b) => b.version - a.version)[0];
  if (!active) {
    const hinted = versions.find(v => v.version === candidate.version) ?? versions[versions.length - 1];
    return drop(hinted.tombstone ? 'tombstoned' : 'not_active', hinted);
  }
  if (active.eval_run) return drop('eval_copy', active);
  if (active.scope.factory !== FACTORY_ID || active.scope.target !== targetId) return drop('scope_mismatch', active);
  // Read authorization: a target-visible record serves any run on the target;
  // anything else (private, or an unknown value) only its origin principals.
  if (active.visibility !== 'target' && !active.provenance.principals.includes(principal)) {
    return drop('not_authorized', active);
  }
  if (active.expires_at <= nowIso) return drop('expired', active);
  if (sha256(active.content) !== active.provenance.content_sha256) return drop('integrity_mismatch', active);
  if (candidate.source === 'index' && active.version !== candidate.version) {
    logger.info('Memory kernel: index entry lags the ledger version', {
      record_id: active.id,
      index_version: candidate.version,
      ledger_version: active.version,
      metric_type: 'memory_kernel_index_repair_needed',
    });
  }
  return { candidate, record: active };
}

interface ResolveContext {
  readonly targetId: string;
  readonly principal: string;
  readonly nowIso: string;
  /** Records already resolved for this run: two hits for one record (mid-sync) collapse to the best-ranked one. */
  readonly seen: Set<string>;
  readonly dropped: DroppedCandidate[];
}

/** Resolve the candidates not seen yet, concurrently, and return the servable ones in rank order. */
async function resolveCandidates(candidates: readonly Candidate[], ctx: ResolveContext): Promise<Resolved[]> {
  const fresh: Candidate[] = [];
  for (const candidate of candidates) {
    if (ctx.seen.has(candidate.recordId)) continue;
    ctx.seen.add(candidate.recordId);
    fresh.push(candidate);
  }
  // At most MAX_CANDIDATES lookups: the index is sliced to topK, the ledger query is limited to it.
  // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism
  const outcomes = await Promise.all(fresh.map(c => resolveCandidate(c, ctx.targetId, ctx.principal, ctx.nowIso)));
  const resolved: Resolved[] = [];
  for (const outcome of outcomes) {
    if ('record' in outcome) resolved.push(outcome);
    else ctx.dropped.push(outcome);
  }
  return resolved;
}

/** Rank order is the candidates' order; skip (not stop at) members that do not fit. */
function selectMembers(resolved: readonly Resolved[], dropped: DroppedCandidate[]): Selected[] {
  const selected: Selected[] = [];
  const originRuns = new Set<string>();
  let tokens = 0;
  for (const { candidate, record } of resolved) {
    const drop = (reason: DroppedCandidate['reason']): void => {
      dropped.push({ record_id: record.id, version: record.version, included: false, reason });
    };
    const originRun = record.provenance.run_ids[0] ?? null;
    if (selected.length >= MAX_MEMBERS) { drop('over_member_cap'); continue; }
    if (originRun && originRuns.has(originRun)) { drop('same_origin_run'); continue; }
    if (record.content.length > MAX_RECORD_CHARS) { drop('over_length'); continue; }
    const line = renderMemberLine(record);
    const lineTokens = estimateTokens(line);
    if (tokens + lineTokens > PACK_TOKEN_BUDGET) { drop('over_budget'); continue; }
    tokens += lineTokens;
    if (originRun) originRuns.add(originRun);
    selected.push({
      line,
      member: {
        record_id: record.id,
        version: record.version,
        layer: record.layer,
        content_sha256: record.provenance.content_sha256,
        index_ref: record.index_ref ?? null,
        score: candidate.score,
        tokens: lineTokens,
        label: memberLabel(record.layer),
        origin_run: originRun,
        origin_principal: record.provenance.principals[0] ?? null,
        source: candidate.source,
      },
    });
  }
  return selected;
}

function dropAll(selected: readonly Selected[], reason: DroppedCandidate['reason']): DroppedCandidate[] {
  return selected.map(s => ({ record_id: s.member.record_id, version: s.member.version, included: false, reason }));
}

/**
 * Write a load item per member, then re-read the member's version with a
 * strongly consistent read; a member revoked or quarantined in between is
 * not served and its load item is deleted. So a revocation's load-item query,
 * run after its tombstone commits, either lists this run or the run never
 * receives the record. Throws (after rolling back) if a load item cannot be written.
 */
async function recordLoads(
  task: TaskRecord,
  packId: string,
  selected: readonly Selected[],
  dropped: DroppedCandidate[],
  state: LoadState,
): Promise<Selected[]> {
  const served: Selected[] = [];
  const written: string[] = [];
  try {
    for (const s of selected) {
      // Past the deadline the run gets no memory: write no more load items.
      if (state.abandoned) break;
      const { record_id: recordId, version } = s.member;
      const item: LoadItem = {
        PK: recordPk(FACTORY_ID, recordId),
        SK: loadSk(task.task_id),
        entity_type: 'load',
        schema_version: LEDGER_SCHEMA_VERSION,
        record_id: recordId,
        version,
        run_id: task.task_id,
        pack_id: packId,
        principal: task.user_id,
        loaded_at: new Date().toISOString(),
      };
      await ledger().send(new PutCommand({ TableName: LEDGER_TABLE_NAME, Item: item }));
      written.push(recordId);
      const current = await getItem<MemoryRecordItem>(recordPk(FACTORY_ID, recordId), versionSk(version));
      if (!current || current.status !== 'active' || current.tombstone) {
        dropped.push({
          record_id: recordId,
          version,
          included: false,
          reason: 'changed_during_load',
          ...(current && { status: current.status }),
        });
        await deleteLoadItem(recordId, task.task_id);
        written.pop();
        continue;
      }
      served.push(s);
    }
  } catch (err) {
    await rollbackLoadItems(written, task.task_id);
    throw err;
  }
  return served;
}

async function buildPack(task: TaskRecord, options: LoadMemoryPackOptions, state: LoadState): Promise<PackOutcome> {
  const packId = packIdForRun(task.task_id);
  const base = baseManifest(task, packId);
  const log = logger.child({ task_id: task.task_id, run_id: task.task_id, pack_id: packId });

  const finish = async (manifest: RunPackItem, served: readonly Selected[] = []): Promise<PackOutcome> => {
    const runId = task.task_id;
    const servedIds = served.map(s => s.member.record_id);
    const unserved = (reason: DroppedCandidate['reason'], loadStatus: RunPackItem['load_status']): RunPackItem => ({
      ...manifest,
      load_status: loadStatus,
      members: [],
      dropped: [...manifest.dropped, ...dropAll(served, reason)],
      pack_tokens: 0,
      pack_sha256: null,
    });
    if (state.abandoned) {
      await rollbackLoadItems(servedIds, runId);
      return { manifest: unserved('manifest_unwritten', STUB_LOAD_STATUS) };
    }
    let previous: RunPackItem | undefined;
    try {
      previous = await putManifest(manifest);
    } catch (err) {
      await rollbackLoadItems(servedIds, runId);
      if (isConditionalCheckFailed(err)) {
        log.warn('Memory kernel: a deadline stub manifest exists; serving no memory', { metric_type: 'memory_kernel_load_late' });
        return { manifest: unserved('manifest_unwritten', STUB_LOAD_STATUS) };
      }
      log.warn('Memory kernel: manifest write failed; serving no memory', {
        metric_type: 'memory_kernel_ledger_unavailable', ...errorFields(err),
      });
      return { manifest: unserved('manifest_unwritten', 'ledger_unavailable') };
    }
    // An earlier attempt of this hydrate step may have recorded members this attempt did not serve.
    const stale = (previous?.members ?? []).map(m => m.record_id).filter(id => !servedIds.includes(id));
    await rollbackLoadItems(stale, runId);

    log.info('Memory kernel: pack loaded', {
      metric_type: 'memory_kernel_load',
      load_status: manifest.load_status,
      arm: manifest.arm,
      retrieval: manifest.retrieval,
      index_status: manifest.index_status,
      members: manifest.members.length,
      dropped: manifest.dropped.length,
      pack_tokens: manifest.pack_tokens,
      screening: manifest.screening,
      untrusted_input: manifest.taint.untrusted_sources.length > 0,
    });
    if (served.length === 0) return { manifest };
    return { manifest, memoryContext: { repo_knowledge: [], past_episodes: served.map(s => s.line) } };
  };

  if (!task.repo) return finish({ ...base, arm: 'exempt', arm_reason: 'repo_less' });

  try {
    // Two fixed reads (factory and target switches).
    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism
    const [factory, target] = await Promise.all([
      getItem<FactoryItem>(factoryPk(FACTORY_ID), META_SK),
      getItem<TargetItem>(targetPk(FACTORY_ID, githubTargetRef(task.repo)), META_SK),
    ]);
    if (factory?.serving === 'off') return await finish({ ...base, load_status: 'serving_off' });
    // No target item: nothing has been learned for this repo yet.
    if (!target) return await finish(base);
    const withTarget: RunPackItem = { ...base, target: target.target_id };
    if (target.serving === 'off' || target.onboarding_state !== 'active') {
      return await finish({ ...withTarget, load_status: 'serving_off' });
    }

    const dropped: DroppedCandidate[] = [];
    const ctx: ResolveContext = {
      targetId: target.target_id, principal: task.user_id, nowIso: new Date().toISOString(), seen: new Set(), dropped,
    };
    const fromIndex = await indexCandidates(options.memoryId, target.target_id, task.task_description, dropped);
    let retrieval: RunPackItem['retrieval'] = fromIndex.candidates.length > 0 ? 'index' : 'none';
    const resolved = await resolveCandidates(fromIndex.candidates, ctx);
    // Decided after resolution: an index whose hits are all revoked,
    // quarantined, expired or unknown must not hide the target's active
    // records. index_status still says what the index returned.
    if (resolved.length === 0) {
      const fromLedger = (await ledgerCandidates(target.target_id, dropped)).filter(c => !ctx.seen.has(c.recordId));
      if (fromLedger.length > 0) retrieval = 'ledger_fallback';
      resolved.push(...await resolveCandidates(fromLedger, ctx));
    }

    let selected = selectMembers(resolved, dropped);
    let screening: RunPackItem['screening'] = 'not_run';
    if (selected.length > 0) {
      if (!options.screen) {
        screening = 'skipped';
      } else {
        try {
          screening = await options.screen(selected.map(s => s.line).join('\n'));
        } catch (err) {
          log.warn('Memory kernel: pack screening unavailable; serving no memory', {
            metric_type: 'memory_kernel_screen_failed', ...errorFields(err),
          });
          screening = 'failed';
        }
        if (screening === 'blocked' || screening === 'failed') {
          dropped.push(...dropAll(selected, screening === 'blocked' ? 'screen_blocked' : 'screen_failed'));
          selected = [];
        }
      }
    }

    const served = await recordLoads(task, base.pack_id, selected, dropped, state);
    const lines = served.map(s => s.line);
    return await finish({
      ...withTarget,
      retrieval,
      index_status: fromIndex.status,
      members: served.map(s => s.member),
      dropped,
      screening,
      taint: {
        ...base.taint,
        reasons: served.length > 0 ? ['memory_loaded', ...base.taint.reasons] : base.taint.reasons,
      },
      pack_tokens: served.reduce((sum, s) => sum + s.member.tokens, 0),
      pack_sha256: served.length > 0 ? sha256(`${RENDERER_VERSION}\n${lines.join('\n')}`) : null,
    }, served);
  } catch (err) {
    log.warn('Memory kernel: ledger unavailable; serving no memory', {
      metric_type: 'memory_kernel_ledger_unavailable', ...errorFields(err),
    });
    const manifest: RunPackItem = { ...base, load_status: 'ledger_unavailable' };
    try {
      if (!state.abandoned) await putManifest(manifest);
    } catch (writeErr) {
      log.warn('Memory kernel: could not record the ledger_unavailable manifest', errorFields(writeErr));
    }
    return { manifest };
  }
}

/**
 * Load the memory pack for one run (task). Never throws. The returned
 * ``memoryContext`` and ``memoryUsed`` are exactly what the manifest lists as
 * members. When the deadline passes first, the run gets no memory: a
 * ``loader_unavailable`` stub replaces any manifest of this run, the late
 * loader records nothing, and load items of a replaced manifest are deleted.
 */
export async function loadMemoryPack(task: TaskRecord, options: LoadMemoryPackOptions = {}): Promise<MemoryPackResult> {
  const outcome = await loadWithDeadline(task, options);
  return { ...outcome, memoryUsed: memoryUsedFrom(outcome.manifest) };
}

async function loadWithDeadline(task: TaskRecord, options: LoadMemoryPackOptions): Promise<PackOutcome> {
  const state: LoadState = { abandoned: false };
  const work = buildPack(task, options, state);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'deadline'>(resolve => {
    timer = setTimeout(() => resolve('deadline'), options.deadlineMs ?? LOADER_DEADLINE_MS);
  });
  const first = await Promise.race([work, deadline]);
  clearTimeout(timer);
  if (first !== 'deadline') return first;

  state.abandoned = true;
  logger.warn('Memory kernel: loader missed its deadline; the run starts without memory', {
    task_id: task.task_id, metric_type: 'memory_kernel_loader_unavailable',
  });
  const stub: RunPackItem = { ...baseManifest(task, packIdForRun(task.task_id)), load_status: STUB_LOAD_STATUS };
  try {
    const result = await ledger().send(new PutCommand({
      TableName: LEDGER_TABLE_NAME,
      Item: stub,
      ReturnValues: 'ALL_OLD',
    }));
    // A manifest written just before the stub (or by an earlier attempt) lists members this run never got.
    const replaced = result.Attributes as RunPackItem | undefined;
    await rollbackLoadItems((replaced?.members ?? []).map(m => m.record_id), task.task_id);
  } catch (err) {
    logger.warn('Memory kernel: could not record the deadline stub manifest', {
      task_id: task.task_id, metric_type: 'memory_kernel_ledger_unavailable', ...errorFields(err),
    });
  }
  // Let the abandoned load reach its own rollback (``finish``) before the
  // handler returns and Lambda freezes it; a load still stuck after the grace
  // period may leave load items behind (over-reporting, the safe direction).
  let grace: NodeJS.Timeout | undefined;
  await Promise.race([
    work.then(() => undefined),
    new Promise<void>(resolve => { grace = setTimeout(resolve, options.abandonedGraceMs ?? ABANDONED_GRACE_MS); }),
  ]);
  clearTimeout(grace);
  return { manifest: stub };
}
