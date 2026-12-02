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
 * Memory kernel PoC: ledger schema, keys and vocabularies.
 *
 * The ledger (``MemoryLedgerTable``) is the system of record; the AgentCore
 * Memory is only a retrieval index that holds content plus a ``ledger_ref``.
 * Item shapes follow a "minimum viable ledger" for the memory design.
 * PoC simplifications: one factory, M1 episodes only,
 * a repo's ``owner/repo`` string (not its numeric id) as the provider target.
 */

/** Bump when an item shape changes incompatibly. Readers ignore unknown attributes. */
export const LEDGER_SCHEMA_VERSION = 1;

/** The PoC runs one factory per stack. */
export const DEFAULT_FACTORY_ID = 'f-default';

/** V1 runs one harness. */
export const V1_HARNESS = 'claude-agent-sdk';

/**
 * The kernel Lambda's timeout. Above the loader's own 10 s deadline, and below
 * the caller's invoke bound (client.ts), so a call the caller gives up on has
 * already finished or been stopped.
 */
export const MEMORY_KERNEL_TIMEOUT_SECONDS = 15;

/** GSI names; must match ``MemoryLedgerTable`` (asserted in its construct test). */
export const LEDGER_INDEX = {
  /** Records by status. */
  status: 'GSI1',
  /** A target's records by layer, status and creation time. */
  target: 'GSI2',
  /** Memory events by type and time, and the target list. */
  event: 'GSI3',
} as const;

/** M1 = episode from one run (the only layer the PoC stores and serves). */
export type MemoryLayer = 'M1';

/** Record statuses. Only ``active`` versions are served to new runs. */
export type RecordStatus = 'draft' | 'active' | 'deprecated' | 'quarantined' | 'revoked' | 'archived' | 'erased';

export type QuarantineReason =
  | 'claim_unverified' | 'untrusted_input' | 'ngram_untrusted'
  | 'flagged' | 'breaker' | 'cascade_revoked' | 'cascade_erased' | 'extractor_rollback'
  /** The run that wrote the record was served a record that is now revoked. */
  | 'derived_from_revoked';

/**
 * Where a record's index entry lives; set on a version once it is indexed.
 * A ``derived_from_revoked`` quarantine keeps it with the entry; a revoke
 * deletes the entry, then clears it.
 */
export interface IndexRef {
  readonly provider: 'agentcore';
  readonly memory_id: string;
  readonly record_id: string;
  readonly namespace: string;
}

export interface RecordProvenance {
  /** At most 20 entries; ``run_count`` holds the total. */
  readonly run_ids: readonly string[];
  readonly run_count: number;
  /** Origin principals (user ids); always complete, since erasure follows it. */
  readonly principals: readonly string[];
  readonly source_type: 'task_debrief_claim';
  readonly deliverable_ref?: readonly string[];
  readonly commit_sha?: string | null;
  readonly input_trust: 'trusted' | 'untrusted';
  readonly recipe_ref?: string | null;
  readonly harness?: string;
  /** Always a kernel principal: agents never write memory. */
  readonly written_by: string;
  readonly content_sha256: string;
  /** Repo paths the debrief cited as evidence (unverified in the PoC: no anchors yet). */
  readonly evidence_paths?: readonly string[];
  /**
   * Inputs that were not the submitter's own text: those hydration gave the
   * run, and those it reports itself (its tool log, its evidence), or
   * ``tool_log_unavailable``. Non-empty means quarantined.
   */
  readonly untrusted_sources?: readonly string[];
  /**
   * Of ``untrusted_sources``, those the run reported from inside its sandbox
   * (``tool:*``, ``evidence:*``): they can add taint, never vouch for a run.
   * Absent on records written before it existed.
   */
  readonly self_reported_sources?: readonly string[];
  /**
   * ``{id}@{version}`` of every record the run was served (its manifest's
   * members), whether or not the claim used them. Revoking one of them
   * quarantines this record. Absent on records written before it existed.
   */
  readonly derived_from?: readonly string[];
  /** Where the debrief the record came from was read. */
  readonly debrief_ref?: string;
}

/** One immutable version of a memory record (``FAC#{f}#REC#{id}`` / ``V#{version}``). */
export interface MemoryRecordItem {
  readonly PK: string;
  readonly SK: string;
  readonly entity_type: 'memory_record';
  readonly schema_version: number;
  readonly id: string;
  readonly version: number;
  /** ``{id}@{version}`` of the version this one replaces; null for v1. */
  readonly supersedes: string | null;
  readonly layer: MemoryLayer;
  readonly content: string;
  readonly content_format: 'text/plain';
  readonly scope: { readonly factory: string; readonly target: string; readonly work_item: string | null };
  readonly visibility: 'private' | 'target';
  readonly data_class: string;
  /** Fixed per source type in the minimum viable ledger. */
  readonly trust: number;
  readonly provenance: RecordProvenance;
  readonly outcome: 'pending' | 'accepted' | 'not_accepted' | 'none';
  readonly status: RecordStatus;
  readonly status_changed_at: string;
  readonly status_changed_by: string;
  readonly quarantine_reason?: QuarantineReason | null;
  readonly archive_reason?: string | null;
  readonly created_at: string;
  readonly expires_at: string;
  readonly revoked_at?: string | null;
  readonly tombstone?: { readonly reason: string; readonly approver: string } | null;
  readonly index_ref?: IndexRef | null;
  /** True only for eval-isolated copies, which are never served. */
  readonly eval_run?: boolean;
  readonly GSI1PK: string;
  readonly GSI1SK: string;
  readonly GSI2PK: string;
  readonly GSI2SK: string;
}

/** Maps a provider target (repo) to its ledger target id (``FAC#{f}#PTGT#{provider id}`` / ``META``). */
export interface TargetItem {
  readonly PK: string;
  readonly SK: string;
  readonly entity_type: 'target';
  readonly schema_version: number;
  /** Ledger target id (``t-...``); index namespaces use it, never the repo name. */
  readonly target_id: string;
  readonly provider_id: string;
  readonly display_name: string;
  readonly onboarding_state: 'active' | 'offboarding' | 'erased';
  /** Serve-no-memory switch for this target (design T16). */
  readonly serving: 'on' | 'off';
  readonly created_at: string;
  /** GSI3: the factory's target list. */
  readonly GSI3PK?: string;
  readonly GSI3SK?: string;
}

/**
 * Memory event types the PoC writes. Events carry ids and reasons, never
 * content. ``record_echoed``: a run's claim restated the record it names, so
 * the run stored nothing new for that claim (the echo rule).
 */
export type MemoryEventType = 'record_status_changed' | 'candidate_quarantined' | 'write_rejected' | 'record_tombstoned' | 'record_echoed';

/** Why a write proposal was refused (``write_rejected``). */
export type RejectReason = 'invalid_debrief' | 'secret_hit' | 'guardrail_block';

/** Why a write proposal was refused or quarantined, or a record quarantined later. */
export type WriteReason = RejectReason | 'untrusted_input' | 'derived_from_revoked';

/** One memory event (``FAC#{f}#TGT#{target}`` / ``EVT#{ulid}``), in the same transaction as its change. */
export interface MemoryEventItem {
  readonly PK: string;
  readonly SK: string;
  readonly entity_type: 'memory_event';
  readonly schema_version: number;
  readonly type: MemoryEventType;
  readonly record_ref: string | null;
  readonly run_id: string;
  readonly principal: string;
  readonly reason: WriteReason | null;
  /** ``record_status_changed`` only; ``from`` is null when the record is created. */
  readonly from?: RecordStatus | null;
  readonly to?: RecordStatus;
  readonly at: string;
  readonly GSI3PK: string;
  readonly GSI3SK: string;
}

/** Factory-wide switches (``FAC#{f}#FACTORY`` / ``META``). Absent means serving on. */
export interface FactoryItem {
  readonly PK: string;
  readonly SK: string;
  readonly entity_type: 'factory';
  readonly schema_version: number;
  readonly serving: 'on' | 'off';
}

/** Why the loader did not serve a candidate (recorded in the manifest's ``dropped``). */
export type DropReason =
  | 'not_in_ledger' | 'index_orphan' | 'malformed_ref' | 'not_active' | 'tombstoned' | 'expired' | 'scope_mismatch' | 'not_authorized'
  | 'integrity_mismatch' | 'eval_copy' | 'same_origin_run' | 'over_length' | 'over_budget'
  | 'over_member_cap' | 'screen_blocked' | 'screen_failed' | 'changed_during_load'
  | 'manifest_unwritten';

/** Outcome of a load (the run pack). */
export type LoadStatus = 'ok' | 'ledger_unavailable' | 'serving_off' | 'loader_unavailable';

/** ``memory`` loads; ``exempt`` loads nothing by design (e.g. a repo-less task). */
export type LoadArm = 'memory' | 'exempt';

export type TaintReason = 'memory_loaded' | 'untrusted_input';

export interface PackMember {
  readonly record_id: string;
  readonly version: number;
  readonly layer: MemoryLayer;
  readonly content_sha256: string;
  readonly index_ref: IndexRef | null;
  /** Index similarity score; null for a ledger-fallback candidate. */
  readonly score: number | null;
  readonly tokens: number;
  /** Kernel-assigned, non-content label for the "Memory used" section. */
  readonly label: string;
  readonly origin_run: string | null;
  readonly origin_principal: string | null;
  readonly source: 'index' | 'ledger';
}

export interface DroppedCandidate {
  readonly record_id: string | null;
  readonly version: number | null;
  readonly included: false;
  readonly reason: DropReason;
  /** The ledger status, when the reason is a status. */
  readonly status?: RecordStatus;
  /** The index record id, for a hit the ledger could not resolve. */
  readonly index_record_id?: string;
}

/** The load manifest: what one run was given (``FAC#{f}#RUN#{run}`` / ``PACK#{pack}``). */
export interface RunPackItem {
  readonly PK: string;
  readonly SK: string;
  readonly entity_type: 'run_pack';
  readonly schema_version: number;
  readonly factory: string;
  readonly run_id: string;
  readonly pack_id: string;
  readonly principal: string;
  /** Provider target (``scm:github:owner/repo``); null for a repo-less run. */
  readonly target_ref: string | null;
  /** Ledger target id; null when the target has no ledger item yet. */
  readonly target: string | null;
  readonly recipe_ref: string | null;
  readonly harness: string;
  readonly arm: LoadArm;
  readonly arm_reason: string | null;
  readonly load_status: LoadStatus;
  /** Which retrieval produced the candidates. */
  readonly retrieval: 'index' | 'ledger_fallback' | 'none';
  readonly index_status: 'ok' | 'empty' | 'error' | 'skipped';
  readonly members: readonly PackMember[];
  readonly dropped: readonly DroppedCandidate[];
  readonly screening: 'passed' | 'blocked' | 'failed' | 'skipped' | 'not_run';
  readonly taint: { readonly reasons: readonly TaintReason[]; readonly untrusted_sources: readonly string[] };
  readonly renderer_version: string;
  readonly budget_tokens: number;
  readonly pack_tokens: number;
  readonly pack_sha256: string | null;
  /** V1 hydration sees no commit; the agent clones later. */
  readonly base_commit: string | null;
  readonly continuation_of: string | null;
  readonly created_at: string;
}

/**
 * What a run was served, for the PR's "Memory used" section: ledger refs and
 * labels only, never content. The kernel returns it to the orchestrator, which
 * passes it to the agent as the payload's own ``memory_used`` key, next to
 * ``hydrated_context``. Mirrors ``MemoryUsed`` in agent/src/models.py.
 */
export interface MemoryUsed {
  readonly pack_id: string;
  readonly load_status: LoadStatus;
  readonly members: ReadonlyArray<{ readonly ref: string; readonly label: string }>;
}

/** One per served member, under the record (``FAC#{f}#REC#{id}`` / ``LOAD#{run}``): the revocation lookup. */
export interface LoadItem {
  readonly PK: string;
  readonly SK: string;
  readonly entity_type: 'load';
  readonly schema_version: number;
  readonly record_id: string;
  readonly version: number;
  readonly run_id: string;
  readonly pack_id: string;
  readonly principal: string;
  readonly loaded_at: string;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** Sort key of the singleton items (target, factory). */
export const META_SK = 'META';

/** Version sort keys are zero-padded so all versions of a record sort together. */
const VERSION_WIDTH = 6;

export function recordPk(factory: string, recordId: string): string {
  return `FAC#${factory}#REC#${recordId}`;
}

export function versionSk(version: number): string {
  return `V#${String(version).padStart(VERSION_WIDTH, '0')}`;
}

export function loadSk(runId: string): string {
  return `LOAD#${runId}`;
}

export function runPk(factory: string, runId: string): string {
  return `FAC#${factory}#RUN#${runId}`;
}

/** One pack per run, so a retried load rewrites its own manifest. */
export function packIdForRun(runId: string): string {
  return `pk_${runId}`;
}

export function packSk(packId: string): string {
  return `PACK#${packId}`;
}

export function targetPk(factory: string, providerId: string): string {
  return `FAC#${factory}#PTGT#${providerId}`;
}

export function factoryPk(factory: string): string {
  return `FAC#${factory}#FACTORY`;
}

/** GSI2 partition: one target's records. Also the PK of that target's memory events. */
export function targetRecordsPk(factory: string, targetId: string): string {
  return `FAC#${factory}#TGT#${targetId}`;
}

/** GSI2 sort-key prefix selecting a layer and status, newest last. */
export function targetRecordsSkPrefix(layer: MemoryLayer, status: RecordStatus): string {
  return `L#${layer}#S#${status}#`;
}

/**
 * The four GSI attributes of a record version in a given status. Status is part
 * of the GSI1 and GSI2 keys, so every status change rewrites all four.
 */
export function recordIndexKeys(
  record: Pick<MemoryRecordItem, 'id' | 'version' | 'layer' | 'created_at' | 'scope'>,
  status: RecordStatus,
  statusChangedAt: string,
): Pick<MemoryRecordItem, 'GSI1PK' | 'GSI1SK' | 'GSI2PK' | 'GSI2SK'> {
  const { factory, target } = record.scope;
  const ref = `${record.id}#${versionSk(record.version)}`;
  return {
    GSI1PK: `FAC#${factory}#STATUS#${status}`,
    // No revalidation date in the minimum viable ledger: sort by when the record entered the status.
    GSI1SK: `REVAL#${statusChangedAt}#${ref}`,
    GSI2PK: targetRecordsPk(factory, target),
    GSI2SK: `${targetRecordsSkPrefix(record.layer, status)}${record.created_at}#${ref}`,
  };
}

/**
 * Provider-qualified target id for a GitHub repo. GitHub names are
 * case-insensitive, so the id is lower-cased to give one target per repo.
 */
export function githubTargetRef(repo: string): string {
  return `scm:github:${repo.toLowerCase()}`;
}

/**
 * Index namespace for a target's records of one layer. Built from ledger ids
 * only: repo names can hold characters (``.``) a namespace rejects.
 */
export function indexNamespace(factory: string, targetId: string, layer: MemoryLayer): string {
  return `/${factory}/${targetId}/${layer.toLowerCase()}/`;
}

/** ``{id}@{version}``: the reference stored in index metadata and in ``supersedes``. */
export function formatLedgerRef(recordId: string, version: number): string {
  return `${recordId}@${version}`;
}

const LEDGER_REF_PATTERN = /^([a-z]+_[A-Za-z0-9]+)@([1-9][0-9]{0,5})$/;

/** Parse a ``{id}@{version}`` reference; undefined when malformed. */
export function parseLedgerRef(ref: string): { recordId: string; version: number } | undefined {
  const match = LEDGER_REF_PATTERN.exec(ref);
  if (!match) return undefined;
  return { recordId: match[1], version: Number(match[2]) };
}

const LAYER_LABELS: Readonly<Record<MemoryLayer, string>> = { M1: 'M1 episode' };

/** Non-content label for the "Memory used" section, built only from schema fields. */
export function memberLabel(layer: MemoryLayer): string {
  return LAYER_LABELS[layer];
}
