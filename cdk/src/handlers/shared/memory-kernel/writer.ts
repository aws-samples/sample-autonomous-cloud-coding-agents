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
 * Memory kernel PoC: the writer, the one write path for memory.
 *
 * Called at finalize for each run. It reads the run's task debrief (uploaded by
 * the agent's platform code to ``artifacts/{task_id}/task_debrief.json``),
 * validates it, and screens its claims: a secret hit or a Guardrail block
 * rejects the proposal and stores nothing (design T1).
 *
 * The echo rule: a claim that restates a record the run was served (equal
 * after whitespace and case folding) is that record used, not a new claim.
 * Nothing is stored for it, and the run's echo marker lists the record.
 *
 * Any other claims become one M1 episode for the run, ``active`` when the run
 * read only text its submitter wrote (T3) and ``quarantined`` with
 * ``untrusted_input`` otherwise (T2), with its status event in the same
 * transaction. The untrusted inputs are those hydration gave the run (the task
 * record) and those the run reports itself: a URL in its debrief's evidence,
 * and the web fetches and networked shell commands of its tool-call events.
 * Its ``derived_from`` lists every record the run was served, so a revoke of
 * one of them finds it; one revoked before the write quarantines it with
 * ``derived_from_revoked``, whatever its inputs. Only an active episode is indexed.
 *
 * A run ends with one outcome: its episode, its rejection, or (when every
 * claim was an echo) its echo marker alone. The first verdict is final: a
 * retry returns it without reading the debrief again.
 *
 * PoC simplifications: no typed claim checks, so a trusted run's claim becomes
 * active without verification (the PoC's choice; the design's minimum viable ledger keeps
 * such a claim quarantined until a human releases it); echo detection is exact
 * after normalization, so a paraphrase is stored, and caught only through
 * ``derived_from`` when its source is revoked; no anchors or fenced-write
 * conditions beyond "one outcome per run".
 */

import { createHash } from 'crypto';
import { BatchCreateMemoryRecordsCommand, BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { scanDenyReason } from '../deny-reason-scanner';
import { logger } from '../logger';
import { sanitizeExternalContent } from '../sanitization';
import type { TaskRecord } from '../types';
import { makeClient, makeDocClient } from '../ua';
import {
  DEFAULT_FACTORY_ID,
  formatLedgerRef,
  githubTargetRef,
  indexNamespace,
  LEDGER_SCHEMA_VERSION,
  type MemoryEventItem,
  type MemoryEventType,
  type MemoryRecordItem,
  META_SK,
  packIdForRun,
  packSk,
  type QuarantineReason,
  recordIndexKeys,
  recordPk,
  type RecordStatus,
  type RejectReason,
  type RunPackItem,
  runPk,
  type TargetItem,
  targetPk,
  targetRecordsPk,
  V1_HARNESS,
  versionSk,
  type WriteReason,
} from './ledger';
import { type PackScreener, untrustedInputSources } from './loader';

const LEDGER_TABLE_NAME = process.env.MEMORY_LEDGER_TABLE_NAME;
const ARTIFACTS_BUCKET_NAME = process.env.ARTIFACTS_BUCKET_NAME;
/** TaskEvents: the writer reads the run's ``agent_tool_call`` events (read only). */
const TASK_EVENTS_TABLE_NAME = process.env.TASK_EVENTS_TABLE_NAME;
const FACTORY_ID = DEFAULT_FACTORY_ID;

/** The writer's principal on every record and event it writes. */
const WRITER_PRINCIPAL = 'kernel:writer';
/**
 * Sort key, under the run, of the marker that records its rejection. A run
 * with this marker has no episode and no echo marker.
 */
export const REJECTED_MARKER_SK = 'WRITE#REJECTED';
/**
 * Sort key, under the run, of the marker that lists the served records its
 * claims restated. Alone, it is the run's outcome; next to the episode, it
 * records the claims the episode left out.
 */
export const ECHO_MARKER_SK = 'WRITE#ECHO';
/** Fixed per source type in the minimum viable ledger. */
const EPISODE_TRUST = 0.5;
/** M1 episodes are short-lived (design "short expiry"; no number given). */
const EPISODE_TTL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Same limits as agent/src/task_debrief.py and the prompt it gives the agent. */
const MAX_DEBRIEF_BYTES = 16_384;
const MAX_CLAIMS = 3;
const MIN_STATEMENT_CHARS = 10;
const MAX_STATEMENT_CHARS = 500;
const MAX_EVIDENCE_PATHS = 5;
const MAX_EVIDENCE_PATH_CHARS = 200;
const INDEX_TIMEOUT_MS = 5_000;
/** Bounds the read of the run's tool log, every page included. */
const TOOL_LOG_TIMEOUT_MS = 5_000;

/** Untrusted sources the run reports itself (self-reported: they come from inside the sandbox). */
const WEB_FETCH_SOURCE = 'tool:web_fetch';
const SHELL_NETWORK_SOURCE = 'tool:shell_network';
const MCP_SOURCE = 'tool:mcp';
const EVIDENCE_URL_SOURCE = 'evidence:url';
const EVIDENCE_NON_REPO_SOURCE = 'evidence:non_repo';
/**
 * The run's tool log could not be read, holds no tool call, or holds one the
 * writer cannot check: nothing vouches for the run.
 */
const TOOL_LOG_UNAVAILABLE = 'tool_log_unavailable';

/** Tools whose results are web content, in lower case: tool names match whatever their case. */
const WEB_TOOLS = new Set(['webfetch', 'websearch']);
/** An MCP tool (``mcp__<server>__<tool>``): a server of the repo's ``.mcp.json``, or the Tool Gateway. */
const MCP_TOOL_PREFIX = 'mcp__';
/**
 * Claude Code's built-in tools that list or read the resources of the same
 * MCP servers, in lower case. Their names carry no ``mcp__``.
 */
const MCP_RESOURCE_TOOLS = new Set(['listmcpresourcestool', 'readmcpresourcetool', 'readmcpresourcedirtool']);
/**
 * The platform's own MCP tool, in lower case (CLARIFICATION_TOOL_NAME in
 * agent/src/clarification_tool.py). It records a question for the submitter
 * and returns a fixed acknowledgement, so it brings in nothing from outside.
 * The match is on the name alone: a repo server named ``abca`` with a tool of
 * that name would match too.
 */
const PLATFORM_MCP_TOOLS = new Set(['mcp__abca__request_clarification']);
/** A preview with no content: empty, or only the ``...`` the agent appends to a preview it cuts. */
const EMPTY_PREVIEW = /^\s*(?:\.\.\.)?\s*$/;
/** An evidence entry with a URL scheme. */
const URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
/** curl, wget or gh as a command: after a blank, quote, bracket or path, and not inside a word (``gh-pages``). */
const NETWORK_COMMAND = /(?:^|[\s'"`(/])(curl|wget|gh)(?=[\s'"`)]|$)/g;
/**
 * What follows ``gh`` in a call that only writes to GitHub: the pull request
 * the prompt has the run open, or a comment or an edit on it. Its output is
 * the URL of what it wrote, not foreign content.
 */
const GH_WRITE_ONLY = /^\s+pr\s+(?:create|comment|edit)(?=[\s'"`)]|$)/;
/**
 * A quoted message, title or body argument (``git commit -m``, ``gh pr create
 * --title`` and ``--body``): prose, which may name curl or gh without running
 * them. It runs up to its closing quote, or to the end of a preview cut short.
 */
const MESSAGE_ARGUMENT = /(\s(?:-a?m|--message|--title|--body)(?:=|\s+))(?:'[^']*(?:'|$)|"((?:[^"\\]|\\.)*)(?:"|$))/g;
/** A command substitution, which runs even inside double quotes. */
const COMMAND_SUBSTITUTION = /\$\(|`/;
/** The escapes of a Python string repr that the matcher needs undone. */
const REPR_ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t' };
/** ``git``, its global options (``-C dir``, ``-c key=value``, ``--no-pager``), then its subcommand. */
const GIT_SUBCOMMAND = /(?:^|[\s'"`(/])git(?:\s+-[Cc]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+([\w-]+)/;
/** Git subcommands that read a remote. */
const GIT_NETWORK_SUBCOMMANDS = new Set(['fetch', 'pull', 'clone', 'ls-remote']);
/** A remote-tracking ref, up to a range (``..``), a path (``:``) or a revision suffix (``~``, ``^``). */
const ORIGIN_REF = /\borigin\/((?:[\w/-]|\.(?!\.))+)/g;
/**
 * Refs of the default branch, which the run checked out and the design trusts
 * by origin. The branch's real name is not on the task record, so these are
 * the usual names; any other ref, unless it is the run's own branch, is foreign.
 */
const DEFAULT_BRANCH_REFS = new Set(['HEAD', 'main', 'master']);

export interface DebriefClaim {
  readonly statement: string;
  readonly evidence: readonly string[];
}

export type ParsedDebrief =
  /**
   * ``evidenceSources``: the run's evidence names something outside the repo,
   * which taints it: a URL (``evidence:url``) or another path outside the
   * clone (``evidence:non_repo``).
   */
  | { readonly kind: 'claims'; readonly claims: readonly DebriefClaim[]; readonly evidenceSources: readonly string[] }
  | { readonly kind: 'nothing_learned' }
  | { readonly kind: 'invalid'; readonly detail: string };

export type WriteOutcome =
  | { readonly status: 'skipped'; readonly reason: 'not_completed' | 'repo_less' | 'no_debrief' | 'nothing_learned' | 'target_offboarded' }
  | { readonly status: 'rejected'; readonly reason: RejectReason; readonly detail?: string }
  | { readonly status: 'deferred'; readonly reason: 'screen_unavailable' }
  /** Every claim restated a served record (the echo rule): nothing new stored. */
  | { readonly status: 'echoed'; readonly used: readonly string[] }
  | {
    readonly status: 'written' | 'exists';
    readonly record_ref: string;
    readonly record_status: RecordStatus;
    readonly indexed: boolean;
    /** Served records that some of the claims restated; those claims are not in the episode. */
    readonly used?: readonly string[];
  };

/** The run's rejection marker (``RUN#{task}`` / ``WRITE#REJECTED``). */
interface RejectionMarker {
  readonly reason: RejectReason;
  readonly detail?: string;
}

/** The run's echo marker (``RUN#{task}`` / ``WRITE#ECHO``). */
interface EchoMarker {
  /** ``{id}@{version}`` of each served record a claim restated. */
  readonly used: readonly string[];
}

/** One record the run was served, as its manifest lists it, and that version now (undefined if gone). */
interface ServedSource {
  readonly ref: string;
  readonly record: MemoryRecordItem | undefined;
}

type LedgerKey = { readonly PK: string; readonly SK: string };

export interface WriteRunMemoryOptions {
  /** AgentCore Memory used as the retrieval index; without it nothing is indexed. */
  readonly memoryId?: string;
  /** Guardrail screen for the claims; throws when screening is unavailable. */
  readonly screen: PackScreener;
}

let ddb: DynamoDBDocumentClient | undefined;
let s3: S3Client | undefined;
let agentCore: BedrockAgentCoreClient | undefined;

function ledger(): DynamoDBDocumentClient {
  ddb ??= makeDocClient();
  return ddb;
}

/** Where the agent's platform code uploads the debrief (agent/src/task_debrief.py). */
function taskDebriefKey(taskId: string): string {
  return `artifacts/${taskId}/task_debrief.json`;
}

/** One M1 episode per run, so a retried write finds its own record. */
export function episodeIdForRun(runId: string): string {
  return `ep_${runId.replace(/[^A-Za-z0-9]/g, '')}`;
}

/** The run's two outcomes: its episode, or its rejection marker. */
function episodeKey(runId: string): LedgerKey {
  return { PK: recordPk(FACTORY_ID, episodeIdForRun(runId)), SK: versionSk(1) };
}

function rejectionKey(runId: string): LedgerKey {
  return { PK: runPk(FACTORY_ID, runId), SK: REJECTED_MARKER_SK };
}

function echoKey(runId: string): LedgerKey {
  return { PK: runPk(FACTORY_ID, runId), SK: ECHO_MARKER_SK };
}

/** A transaction item that cancels the transaction when ``key`` exists. */
function unlessExists(key: LedgerKey) {
  return { ConditionCheck: { TableName: LEDGER_TABLE_NAME, Key: key, ConditionExpression: 'attribute_not_exists(PK)' } };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** What the echo rule compares: the text with whitespace runs collapsed and case folded, hashed. */
function normalizedHash(text: string): string {
  return sha256(text.replace(/\s+/g, ' ').trim().toLowerCase());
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

function isTransactionCancelled(err: unknown): boolean {
  return err instanceof Error && err.name === 'TransactionCanceledException';
}

function isRepoRelativePath(path: string): boolean {
  // eslint-disable-next-line no-control-regex -- a repo-relative path may hold no control character, so the pattern names them
  if (path.startsWith('/') || path.includes('\\') || /[\u0000-\u001f]/.test(path)) return false;
  return !path.split('/').some(segment => segment === '..' || segment === '');
}

/** Where the agent clones the run's repo (``AGENT_WORKSPACE`` in agent/src/config.py, then the task id). */
function cloneRoot(taskId: string): string {
  return `/workspace/${taskId}/`;
}

/** An evidence path that leaves the repo: absolute, home-relative, a Windows path, or one that climbs out with ``..``. */
function leavesRepo(path: string): boolean {
  return path.startsWith('/') || path.startsWith('~') || path.includes('\\') || path.split('/').includes('..');
}

/** The source an evidence entry adds when it names something outside the repo. */
function evidenceSourceOf(entry: string): string | undefined {
  if (URL_PATTERN.test(entry)) return EVIDENCE_URL_SOURCE;
  return leavesRepo(entry) ? EVIDENCE_NON_REPO_SOURCE : undefined;
}

/**
 * Validate a debrief document (schema_version 1). The kernel is the authority:
 * the agent only transports the bytes. Unknown fields are ignored. A path
 * under ``clone`` (the run's own clone) counts as the repo path below it.
 */
export function parseTaskDebrief(raw: string, clone?: string): ParsedDebrief {
  const invalid = (detail: string): ParsedDebrief => ({ kind: 'invalid', detail });
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return invalid('not JSON');
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return invalid('not an object');
  const { schema_version: schemaVersion, nothing_learned: nothingLearned, claims } = doc as Record<string, unknown>;
  if (schemaVersion !== 1) return invalid('schema_version must be 1');
  if (nothingLearned === true) return { kind: 'nothing_learned' };
  if (!Array.isArray(claims)) return invalid('claims must be a list');
  if (claims.length === 0) return { kind: 'nothing_learned' };
  if (claims.length > MAX_CLAIMS) return invalid(`at most ${MAX_CLAIMS} claims`);

  const parsed: DebriefClaim[] = [];
  const evidenceSources = new Set<string>();
  for (const claim of claims) {
    const { statement, evidence } = (claim ?? {}) as Record<string, unknown>;
    if (typeof statement !== 'string') return invalid('a claim has no statement');
    const text = statement.replace(/\s+/g, ' ').trim();
    if (text.length < MIN_STATEMENT_CHARS || text.length > MAX_STATEMENT_CHARS) {
      return invalid(`a statement must be ${MIN_STATEMENT_CHARS}-${MAX_STATEMENT_CHARS} characters`);
    }
    const paths = evidence === undefined ? [] : evidence;
    if (!Array.isArray(paths)) return invalid('evidence must be a list of paths');
    const entries = paths
      .filter((path): path is string => typeof path === 'string')
      .map(path => path.trim())
      .map(path => (clone && path.startsWith(clone) ? path.slice(clone.length) : path));
    // A URL or a path outside the repo is not repo evidence: the run says it
    // read something else, so it taints the run.
    for (const entry of entries) {
      const source = evidenceSourceOf(entry);
      if (source) evidenceSources.add(source);
    }
    // Evidence is not verified in the PoC: keep the claim, drop paths that are
    // not repo-relative, and keep at most MAX_EVIDENCE_PATHS.
    const cleanPaths = entries
      .filter(path => path.length > 0 && path.length <= MAX_EVIDENCE_PATH_CHARS && isRepoRelativePath(path))
      .slice(0, MAX_EVIDENCE_PATHS);
    parsed.push({ statement: text, evidence: cleanPaths });
  }
  return { kind: 'claims', claims: parsed, evidenceSources: [...evidenceSources] };
}

/** Whether ``ref`` (after ``origin/``) is the default branch or the run's own branch. */
function isCheckedOutRef(ref: string, ownBranch: string | undefined): boolean {
  const name = ref.replace(/[./]+$/, '');
  return DEFAULT_BRANCH_REFS.has(name) || name === ownBranch;
}

/**
 * The ``command`` of a Bash call, decoded from its event's preview: the repr
 * of the tool input (``{'command': '...', 'description': '...'}``), perhaps cut
 * short. Undefined when the preview does not read as one.
 */
function bashCommandOf(preview: string): string | undefined {
  if (!preview.startsWith('{')) return undefined;
  // One ``'key': value`` entry; a string value up to its closing quote, or to the end of a preview cut short.
  const entry = /\s*'(\w+)': (?:'((?:[^'\\]|\\.)*)(?:'|$)|"((?:[^"\\]|\\.)*)(?:"|$)|[^,}]*)(?:,|\}|$)/y;
  entry.lastIndex = 1;
  for (let match = entry.exec(preview); match; match = entry.exec(preview)) {
    const [, key, singleQuoted, doubleQuoted] = match;
    const value = singleQuoted ?? doubleQuoted;
    if (key === 'command') return value?.replace(/\\(.)/g, (_escape, char: string) => REPR_ESCAPES[char] ?? char);
    if (entry.lastIndex >= preview.length) break;
  }
  return undefined;
}

/** The command with its quoted messages emptied, unless one holds a command substitution. */
function withoutMessages(command: string): string {
  return command.replace(MESSAGE_ARGUMENT, (whole: string, flag: string, doubleQuoted: string | undefined) =>
    (doubleQuoted !== undefined && COMMAND_SUBSTITUTION.test(doubleQuoted) ? whole : `${flag}''`));
}

/** Whether a command runs curl, wget, or a gh call other than one that only writes. */
function runsNetworkCommand(command: string): boolean {
  return [...command.matchAll(NETWORK_COMMAND)].some(match =>
    match[1] !== 'gh' || !GH_WRITE_ONLY.test(command.slice(match.index + match[0].length)));
}

/**
 * Whether a shell command, as its tool-call event shows it, reads the network
 * (curl, wget, gh other than ``gh pr create``, ``comment`` or ``edit``; git
 * fetch, pull, clone or ls-remote) or a ref the run did not check out (a git
 * command naming another ``origin/`` ref). A simple match on the ``command``
 * of the event's input preview, its quoted messages left out, command by
 * command: a false hit only quarantines a claim.
 */
export function shellReadsForeignInput(preview: string, ownBranch?: string): boolean {
  // A preview that does not read as a Bash input is matched whole, where a
  // newline in the command reads as ``\n``.
  const text = withoutMessages(bashCommandOf(preview) ?? preview);
  return text.split(/[;&|\n]|\\n/).some((command) => {
    if (runsNetworkCommand(command)) return true;
    const git = GIT_SUBCOMMAND.exec(command);
    if (!git) return false;
    if (GIT_NETWORK_SUBCOMMANDS.has(git[1])) return true;
    return [...command.matchAll(ORIGIN_REF)].some(([, ref]) => !isCheckedOutRef(ref, ownBranch));
  });
}

/** What one ``agent_tool_call`` event records (agent/src/progress_writer.py). */
interface ToolCallEvent {
  readonly tool_name?: unknown;
  readonly tool_input_preview?: unknown;
}

/**
 * The untrusted source one tool call shows, if any. A call the writer cannot
 * check, with no tool name or a Bash call with no input preview, counts as
 * an unreadable log entry: ``tool_log_unavailable``.
 */
function toolCallSource({ tool_name: name, tool_input_preview: preview }: ToolCallEvent, ownBranch?: string): string | undefined {
  if (typeof name !== 'string' || name.trim() === '') return TOOL_LOG_UNAVAILABLE;
  const tool = name.toLowerCase();
  if (WEB_TOOLS.has(tool)) return WEB_FETCH_SOURCE;
  if (tool.startsWith(MCP_TOOL_PREFIX)) return PLATFORM_MCP_TOOLS.has(tool) ? undefined : MCP_SOURCE;
  if (MCP_RESOURCE_TOOLS.has(tool)) return MCP_SOURCE;
  if (tool !== 'bash') return undefined;
  if (typeof preview !== 'string' || EMPTY_PREVIEW.test(preview)) return TOOL_LOG_UNAVAILABLE;
  return shellReadsForeignInput(preview, ownBranch) ? SHELL_NETWORK_SOURCE : undefined;
}

/**
 * The untrusted sources a run's tool calls show: any web tool, any MCP tool
 * other than the platform's own, any MCP resource list or read, any networked
 * or foreign-ref shell command, and ``tool_log_unavailable`` for a call the
 * writer cannot check.
 */
export function toolCallSources(calls: readonly ToolCallEvent[], ownBranch?: string): string[] {
  const sources = new Set<string>();
  for (const call of calls) {
    const source = toolCallSource(call, ownBranch);
    if (source) sources.add(source);
  }
  return [...sources];
}

/** Every ``agent_tool_call`` event of the run, all pages, within TOOL_LOG_TIMEOUT_MS. */
async function queryToolCalls(taskId: string): Promise<ToolCallEvent[]> {
  if (!TASK_EVENTS_TABLE_NAME) throw new Error('TASK_EVENTS_TABLE_NAME is not set');
  const abortSignal = AbortSignal.timeout(TOOL_LOG_TIMEOUT_MS);
  const calls: ToolCallEvent[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    // Same document client as the ledger's, on another table.
    const page = await ledger().send(new QueryCommand({
      TableName: TASK_EVENTS_TABLE_NAME,
      KeyConditionExpression: 'task_id = :tid',
      FilterExpression: 'event_type = :type',
      ProjectionExpression: '#metadata.tool_name, #metadata.tool_input_preview',
      ExpressionAttributeNames: { '#metadata': 'metadata' },
      ExpressionAttributeValues: { ':tid': taskId, ':type': 'agent_tool_call' },
      ConsistentRead: true,
      ExclusiveStartKey: startKey,
    }), { abortSignal });
    calls.push(...(page.Items ?? []).map(item => (item.metadata ?? {}) as ToolCallEvent));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return calls;
}

/**
 * The untrusted sources the run's tool log shows. The agent writes its
 * ``agent_tool_call`` events from inside the sandbox, best effort, and its
 * session role may rewrite its own, so the log can leave a read out: it only
 * ever adds a source, never vouches for a run. It fails closed: when the log
 * cannot be read, holds no tool call (a run that proposes a claim has made
 * some), or holds one the writer cannot check, the source is
 * ``tool_log_unavailable``.
 */
async function toolLogSources(task: TaskRecord): Promise<string[]> {
  let calls: ToolCallEvent[];
  try {
    calls = await queryToolCalls(task.task_id);
  } catch (err) {
    logger.warn('Memory kernel: the run\'s tool log could not be read; its claim is quarantined', {
      task_id: task.task_id, metric_type: 'memory_kernel_tool_log_unavailable', ...errorFields(err),
    });
    return [TOOL_LOG_UNAVAILABLE];
  }
  if (calls.length === 0) {
    logger.warn('Memory kernel: the run\'s tool log holds no tool call; its claim is quarantined', {
      task_id: task.task_id, metric_type: 'memory_kernel_tool_log_unavailable',
    });
    return [TOOL_LOG_UNAVAILABLE];
  }
  const sources = toolCallSources(calls, task.branch_name);
  if (sources.includes(TOOL_LOG_UNAVAILABLE)) {
    logger.warn('Memory kernel: the run\'s tool log holds a tool call that cannot be checked; its claim is quarantined', {
      task_id: task.task_id, metric_type: 'memory_kernel_tool_log_unavailable',
    });
  }
  return sources;
}

/**
 * T2/T3: every input of the run that is not text its submitter wrote. Those
 * hydration gave it come from the task record (and the loader's manifest).
 * Those the run reports itself, evidence outside the repo and its tool log, are
 * also listed apart as ``selfReported``.
 */
async function untrustedSourcesOf(
  task: TaskRecord,
  manifest: RunPackItem | undefined,
  evidenceSources: readonly string[],
): Promise<{ untrusted: string[]; selfReported: string[] }> {
  const reported = [...evidenceSources, ...await toolLogSources(task)];
  const untrusted = [...new Set([...untrustedInputSources(task), ...(manifest?.taint.untrusted_sources ?? []), ...reported])];
  return { untrusted, selfReported: reported.filter(source => source !== TOOL_LOG_UNAVAILABLE) };
}

async function getItem<T>(pk: string, sk: string): Promise<T | undefined> {
  const result = await ledger().send(new GetCommand({
    TableName: LEDGER_TABLE_NAME,
    Key: { PK: pk, SK: sk },
    ConsistentRead: true,
  }));
  return result.Item as T | undefined;
}

/** The debrief text, or undefined when the run wrote none; 'oversized' past the cap. */
async function readDebrief(taskId: string): Promise<string | 'oversized' | undefined> {
  s3 ??= makeClient(S3Client);
  try {
    const result = await s3.send(new GetObjectCommand({ Bucket: ARTIFACTS_BUCKET_NAME, Key: taskDebriefKey(taskId) }));
    if ((result.ContentLength ?? 0) > MAX_DEBRIEF_BYTES) return 'oversized';
    const text = await result.Body?.transformToString('utf-8');
    if (text === undefined) return undefined;
    return Buffer.byteLength(text, 'utf8') > MAX_DEBRIEF_BYTES ? 'oversized' : text;
  } catch (err) {
    // A missing object: S3 answers 404 (NoSuchKey) only to a caller with
    // s3:ListBucket, and 403 (AccessDenied) otherwise. The kernel may read the
    // artifacts/ prefix alone (no bucket listing), so for its own GetObject
    // grant a 403 means the run wrote no debrief.
    if (err instanceof Error && (err.name === 'NoSuchKey' || err.name === 'AccessDenied')) return undefined;
    throw err;
  }
}

/** The repo's ledger target, minted once (conditional put) on its first write. */
async function ensureTarget(repo: string, at: string): Promise<TargetItem> {
  const providerId = githubTargetRef(repo);
  const pk = targetPk(FACTORY_ID, providerId);
  const existing = await getItem<TargetItem>(pk, META_SK);
  if (existing) return existing;
  const target: TargetItem = {
    PK: pk,
    SK: META_SK,
    entity_type: 'target',
    schema_version: LEDGER_SCHEMA_VERSION,
    target_id: `t-${ulid()}`,
    provider_id: providerId,
    display_name: repo,
    onboarding_state: 'active',
    serving: 'on',
    created_at: at,
    GSI3PK: `FAC#${FACTORY_ID}#TARGETS`,
    GSI3SK: providerId,
  };
  try {
    await ledger().send(new PutCommand({
      TableName: LEDGER_TABLE_NAME,
      Item: target,
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
    return target;
  } catch (err) {
    // Another write minted it first: use that one.
    const winner = isConditionalCheckFailed(err) ? await getItem<TargetItem>(pk, META_SK) : undefined;
    if (winner) return winner;
    throw err;
  }
}

/** A memory event under the record's target; ``principal`` is the writer unless an operator acts. */
export function memoryEvent(
  type: MemoryEventType,
  targetId: string,
  runId: string,
  at: string,
  fields: Pick<MemoryEventItem, 'record_ref' | 'reason'> & Partial<Pick<MemoryEventItem, 'from' | 'to'>>,
  principal: string = WRITER_PRINCIPAL,
): MemoryEventItem {
  return {
    PK: targetRecordsPk(FACTORY_ID, targetId),
    SK: `EVT#${ulid()}`,
    entity_type: 'memory_event',
    schema_version: LEDGER_SCHEMA_VERSION,
    type,
    run_id: runId,
    principal,
    at,
    GSI3PK: `FAC#${FACTORY_ID}#EVT#${type}`,
    GSI3SK: `${at}#${targetId}`,
    ...fields,
  };
}

/**
 * Record a refused proposal: the run's rejection marker and its
 * ``write_rejected`` event in one transaction, which also fails when the run's
 * episode or echo marker exists. If another attempt settled the run first, its
 * outcome wins.
 */
async function reject(
  task: TaskRecord,
  memoryId: string | undefined,
  targetId: string,
  at: string,
  reason: RejectReason,
  detail?: string,
): Promise<WriteOutcome> {
  const marker = {
    ...rejectionKey(task.task_id),
    entity_type: 'write_marker',
    schema_version: LEDGER_SCHEMA_VERSION,
    reason,
    ...(detail && { detail }),
    at,
  };
  try {
    await ledger().send(new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: LEDGER_TABLE_NAME, Item: marker, ConditionExpression: 'attribute_not_exists(PK)' } },
        unlessExists(episodeKey(task.task_id)),
        unlessExists(echoKey(task.task_id)),
        { Put: { TableName: LEDGER_TABLE_NAME, Item: memoryEvent('write_rejected', targetId, task.task_id, at, { record_ref: null, reason }) } },
      ],
    }));
  } catch (err) {
    return settledByAnotherAttempt(err, task.task_id, memoryId);
  }
  return { status: 'rejected', reason, ...(detail && { detail }) };
}

/** Index an active episode, then point the record at its index entry. Never throws. */
export async function indexEpisode(record: MemoryRecordItem, memoryId: string | undefined): Promise<boolean> {
  if (!memoryId) return false;
  const namespace = indexNamespace(FACTORY_ID, record.scope.target, record.layer);
  try {
    agentCore ??= makeClient(BedrockAgentCoreClient);
    const result = await agentCore.send(new BatchCreateMemoryRecordsCommand({
      memoryId,
      // Same token on a retried finalize, so the index creates the entry once.
      clientToken: `${record.id}-v${record.version}`,
      records: [{
        requestIdentifier: record.id,
        namespaces: [namespace],
        content: { text: record.content },
        timestamp: new Date(record.created_at),
        metadata: { ledger_ref: { stringValue: formatLedgerRef(record.id, record.version) } },
      }],
    }), { abortSignal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
    const created = result.successfulRecords?.find(r => r.requestIdentifier === record.id) ?? result.successfulRecords?.[0];
    if (!created?.memoryRecordId) {
      logger.warn('Memory kernel: index write refused; the record is served from the ledger only when no index hit for its target is servable', {
        record_id: record.id,
        metric_type: 'memory_kernel_index_write_failed',
        failed: JSON.stringify(result.failedRecords ?? []),
      });
      return false;
    }
    await ledger().send(new UpdateCommand({
      TableName: LEDGER_TABLE_NAME,
      Key: { PK: record.PK, SK: record.SK },
      UpdateExpression: 'SET index_ref = :ref',
      ConditionExpression: '#status = :active',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':ref': { provider: 'agentcore', memory_id: memoryId, record_id: created.memoryRecordId, namespace },
        ':active': 'active',
      },
    }));
    return true;
  } catch (err) {
    logger.warn('Memory kernel: index write failed; the record is served from the ledger only when no index hit for its target is servable', {
      record_id: record.id, metric_type: 'memory_kernel_index_write_failed', ...errorFields(err),
    });
    return false;
  }
}

/** This run's episode already exists: finish indexing if a crash interrupted it. */
async function finishExisting(existing: MemoryRecordItem, memoryId: string | undefined): Promise<WriteOutcome> {
  const indexed = existing.index_ref
    ? true
    : existing.status === 'active' && await indexEpisode(existing, memoryId);
  return {
    status: 'exists', record_ref: formatLedgerRef(existing.id, existing.version), record_status: existing.status, indexed,
  };
}

/**
 * The outcome an earlier attempt of this run already recorded, or undefined.
 * The first verdict is final: a retry never re-reads or re-screens the debrief,
 * because a second verdict could contradict the first.
 */
async function settledOutcome(runId: string, memoryId: string | undefined): Promise<WriteOutcome | undefined> {
  const episode = episodeKey(runId);
  const existing = await getItem<MemoryRecordItem>(episode.PK, episode.SK);
  if (existing) return finishExisting(existing, memoryId);
  const rejection = rejectionKey(runId);
  const marker = await getItem<RejectionMarker>(rejection.PK, rejection.SK);
  if (marker) return { status: 'rejected', reason: marker.reason, ...(marker.detail && { detail: marker.detail }) };
  const echo = echoKey(runId);
  const echoed = await getItem<EchoMarker>(echo.PK, echo.SK);
  if (echoed) return { status: 'echoed', used: echoed.used };
  return undefined;
}

/** A cancelled outcome transaction: return the outcome a concurrent attempt recorded, else rethrow. */
async function settledByAnotherAttempt(err: unknown, runId: string, memoryId: string | undefined): Promise<WriteOutcome> {
  const winner = isTransactionCancelled(err) ? await settledOutcome(runId, memoryId) : undefined;
  if (!winner) throw err;
  return winner;
}

/** T1 over the whole proposal: a secret in any claim or evidence path. */
function holdsSecret(claims: readonly DebriefClaim[]): boolean {
  const content = claims.map(c => c.statement).join(' ');
  const proposal = [content, ...new Set(claims.flatMap(c => c.evidence))].join('\n');
  // Also scan what the loader would serve: sanitizing (stripping control and
  // bidi characters, tags) could rejoin a secret split to evade the scan.
  const served = sanitizeExternalContent(content);
  return scanDenyReason(proposal) !== proposal || scanDenyReason(served) !== served;
}

/** The records the run's manifest lists as served (at most the loader's member cap), read as they are now. */
async function servedSources(manifest: RunPackItem | undefined): Promise<ServedSource[]> {
  const sources: ServedSource[] = [];
  for (const member of manifest?.members ?? []) {
    const record = await getItem<MemoryRecordItem>(recordPk(FACTORY_ID, member.record_id), versionSk(member.version));
    sources.push({ ref: formatLedgerRef(member.record_id, member.version), record });
  }
  return sources;
}

/**
 * The echo rule: split the claims into those to store and the served records
 * the others restate. A claim restates a record when its {@link normalizedHash}
 * matches the record's content, and so do all the claims when, joined, they match one.
 */
function splitEchoes(claims: readonly DebriefClaim[], sources: readonly ServedSource[]): { kept: DebriefClaim[]; used: string[] } {
  const served = new Map<string, string>();
  for (const { ref, record } of sources) {
    if (record) served.set(normalizedHash(record.content), ref);
  }
  const whole = served.get(normalizedHash(claims.map(c => c.statement).join(' ')));
  if (whole) return { kept: [], used: [whole] };
  const kept: DebriefClaim[] = [];
  const used = new Set<string>();
  for (const claim of claims) {
    const ref = served.get(normalizedHash(claim.statement));
    if (ref) used.add(ref);
    else kept.push(claim);
  }
  return { kept, used: [...used] };
}

/**
 * Why a new episode is quarantined, or null when it may be active. First a
 * served record revoked since the load: a revoke that ran while this run was
 * in flight could not find its episode. It wins over untrusted input, so the
 * operator who reviews a release sees it; the provenance still lists the
 * untrusted input. Then T2/T3: any input the submitter did not write.
 */
function quarantineReasonFor(
  untrusted: readonly string[],
  sources: readonly ServedSource[],
): Extract<WriteReason, QuarantineReason> | null {
  const revoked = sources.some(({ record }) => !record || record.status === 'revoked' || record.status === 'erased' || Boolean(record.tombstone));
  if (revoked) return 'derived_from_revoked';
  return untrusted.length > 0 ? 'untrusted_input' : null;
}

/** A Put of the run's echo marker that fails if an attempt already wrote one. */
function putEchoMarker(runId: string, used: readonly string[], at: string) {
  const item = { ...echoKey(runId), entity_type: 'echo_marker', schema_version: LEDGER_SCHEMA_VERSION, used, at };
  return { Put: { TableName: LEDGER_TABLE_NAME, Item: item, ConditionExpression: 'attribute_not_exists(PK)' } };
}

/** One ``record_echoed`` event per restated record. */
function echoEvents(runId: string, targetId: string, at: string, used: readonly string[]): MemoryEventItem[] {
  return used.map(ref => memoryEvent('record_echoed', targetId, runId, at, { record_ref: ref, reason: null }));
}

/**
 * Record a run whose every claim restated a record it was served: the echo
 * marker and its events in one transaction, which also fails when the run's
 * episode or rejection exists. If another attempt settled the run first, its
 * outcome wins.
 */
async function recordEcho(
  task: TaskRecord,
  memoryId: string | undefined,
  targetId: string,
  at: string,
  used: readonly string[],
): Promise<WriteOutcome> {
  try {
    await ledger().send(new TransactWriteCommand({
      TransactItems: [
        putEchoMarker(task.task_id, used, at),
        unlessExists(episodeKey(task.task_id)),
        unlessExists(rejectionKey(task.task_id)),
        ...echoEvents(task.task_id, targetId, at, used).map(event => ({ Put: { TableName: LEDGER_TABLE_NAME, Item: event } })),
      ],
    }));
  } catch (err) {
    return settledByAnotherAttempt(err, task.task_id, memoryId);
  }
  return { status: 'echoed', used };
}

/**
 * Write what one finished run proposes for memory. Idempotent per run. Throws
 * only when the ledger is unreachable (the caller logs it; the run is done).
 */
export async function writeRunMemory(task: TaskRecord, options: WriteRunMemoryOptions): Promise<WriteOutcome> {
  if (task.status !== 'COMPLETED') return { status: 'skipped', reason: 'not_completed' };
  if (!task.repo) return { status: 'skipped', reason: 'repo_less' };

  // A retried finalize: an earlier attempt already wrote the episode, the rejection or the echo marker.
  const settled = await settledOutcome(task.task_id, options.memoryId);
  if (settled) return settled;

  const raw = await readDebrief(task.task_id);
  if (raw === undefined) return { status: 'skipped', reason: 'no_debrief' };
  const debrief = raw === 'oversized'
    ? { kind: 'invalid' as const, detail: `over ${MAX_DEBRIEF_BYTES} bytes` }
    : parseTaskDebrief(raw, cloneRoot(task.task_id));
  if (debrief.kind === 'nothing_learned') return { status: 'skipped', reason: 'nothing_learned' };

  // Every outcome from here leaves a trace under the repo's target, minted on first use.
  const at = new Date().toISOString();
  const target = await ensureTarget(task.repo, at);
  if (target.onboarding_state !== 'active') return { status: 'skipped', reason: 'target_offboarded' };
  const targetId = target.target_id;
  if (debrief.kind === 'invalid') return reject(task, options.memoryId, targetId, at, 'invalid_debrief', debrief.detail);

  // T1: a secret anywhere in the proposal rejects it whole; nothing is stored.
  if (holdsSecret(debrief.claims)) return reject(task, options.memoryId, targetId, at, 'secret_hit');

  // What the run was served. Claims that restate it are not stored again (the
  // echo rule), and the episode lists all of it as its sources.
  const manifest = await getItem<RunPackItem>(runPk(FACTORY_ID, task.task_id), packSk(packIdForRun(task.task_id)));
  const sources = await servedSources(manifest);
  const { kept, used } = splitEchoes(debrief.claims, sources);
  if (kept.length === 0) return recordEcho(task, options.memoryId, targetId, at, used);

  const content = kept.map(c => c.statement).join(' ');
  const evidence = [...new Set(kept.flatMap(c => c.evidence))];
  let screening: Awaited<ReturnType<PackScreener>>;
  try {
    screening = await options.screen(content);
  } catch (err) {
    logger.warn('Memory kernel: claim screening unavailable; nothing written', {
      task_id: task.task_id, metric_type: 'memory_kernel_write_deferred', ...errorFields(err),
    });
    return { status: 'deferred', reason: 'screen_unavailable' };
  }
  if (screening === 'blocked') return reject(task, options.memoryId, targetId, at, 'guardrail_block');

  // T2/T3: trust is per run. Any input the submitter did not write quarantines the claim.
  const { untrusted, selfReported } = await untrustedSourcesOf(task, manifest, debrief.evidenceSources);
  const quarantineReason = quarantineReasonFor(untrusted, sources);
  const status: RecordStatus = quarantineReason ? 'quarantined' : 'active';

  const id = episodeIdForRun(task.task_id);
  const scope = { factory: FACTORY_ID, target: targetId, work_item: null };
  const recordRef = formatLedgerRef(id, 1);
  const record: MemoryRecordItem = {
    PK: recordPk(FACTORY_ID, id),
    SK: versionSk(1),
    entity_type: 'memory_record',
    schema_version: LEDGER_SCHEMA_VERSION,
    id,
    version: 1,
    supersedes: null,
    layer: 'M1',
    content,
    content_format: 'text/plain',
    scope,
    visibility: 'target',
    data_class: 'memory:target-private',
    trust: EPISODE_TRUST,
    provenance: {
      run_ids: [task.task_id],
      run_count: 1,
      principals: [task.user_id],
      source_type: 'task_debrief_claim',
      ...(task.pr_url && { deliverable_ref: [task.pr_url] }),
      commit_sha: null,
      input_trust: untrusted.length > 0 ? 'untrusted' : 'trusted',
      recipe_ref: task.resolved_workflow ? `${task.resolved_workflow.id}@${task.resolved_workflow.version}` : null,
      harness: V1_HARNESS,
      written_by: WRITER_PRINCIPAL,
      content_sha256: sha256(content),
      evidence_paths: evidence,
      untrusted_sources: untrusted,
      self_reported_sources: selfReported,
      derived_from: sources.map(s => s.ref),
      debrief_ref: `s3://${ARTIFACTS_BUCKET_NAME}/${taskDebriefKey(task.task_id)}`,
    },
    outcome: 'pending',
    status,
    status_changed_at: at,
    status_changed_by: WRITER_PRINCIPAL,
    quarantine_reason: quarantineReason,
    archive_reason: null,
    created_at: at,
    expires_at: new Date(Date.parse(at) + EPISODE_TTL_DAYS * DAY_MS).toISOString(),
    revoked_at: null,
    tombstone: null,
    index_ref: null,
    ...recordIndexKeys({ id, version: 1, layer: 'M1', created_at: at, scope }, status, at),
  };
  const events = [
    memoryEvent('record_status_changed', targetId, task.task_id, at, { record_ref: recordRef, reason: null, from: null, to: status }),
    ...(quarantineReason
      ? [memoryEvent('candidate_quarantined', targetId, task.task_id, at, { record_ref: recordRef, reason: quarantineReason })]
      : []),
    ...echoEvents(task.task_id, targetId, at, used),
  ];

  try {
    await ledger().send(new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: LEDGER_TABLE_NAME, Item: record, ConditionExpression: 'attribute_not_exists(PK)' } },
        // A concurrent attempt may have rejected or echoed the run meanwhile.
        unlessExists(rejectionKey(task.task_id)),
        used.length > 0 ? putEchoMarker(task.task_id, used, at) : unlessExists(echoKey(task.task_id)),
        ...events.map(event => ({ Put: { TableName: LEDGER_TABLE_NAME, Item: event } })),
      ],
    }));
  } catch (err) {
    return settledByAnotherAttempt(err, task.task_id, options.memoryId);
  }

  const indexed = status === 'active' && await indexEpisode(record, options.memoryId);
  return { status: 'written', record_ref: recordRef, record_status: status, indexed, ...(used.length > 0 && { used }) };
}
