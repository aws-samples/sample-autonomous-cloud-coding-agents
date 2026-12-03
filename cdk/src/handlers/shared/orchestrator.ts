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

import { S3Client } from '@aws-sdk/client-s3';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { TaskStatus, TERMINAL_STATUSES, VALID_TRANSITIONS, type TaskStatusType } from '../../constructs/task-status';
import { evaluateAgentHeartbeat } from './agent-heartbeat';
import { resolveRepositoryBackend } from './compute-backend';
import type { SessionControlOptions, SessionHandle } from './compute-strategy';
import { AttachmentBudgetExceededError, AttachmentConfigurationError, AttachmentResolutionError, hydrateContext, resolveGitHubToken, type HydratedContext, type HydrationResult } from './context-hydration';
import { SessionNotRecordedError } from './error-classifier';
import { logger, type Logger } from './logger';
import { writeMinimalEpisode } from './memory';
import { isMemoryKernelEnabled, writeRunMemoryViaKernel } from './memory-kernel/client';
import type { MemoryUsed } from './memory-kernel/ledger';
import { readMicrovmImageMetadata } from './microvm/image-capability';
import { permanent, type MicrovmSupervisorState } from './microvm/supervisor';
import { coerceNumericOrNull } from './numeric';
import { computePromptVersion } from './prompt-version';
import { makeRegistryClient } from './registry/factory';
import { parseRef } from './registry/ref';
import { RegistryResolutionError, type ResolvedAsset } from './registry/types';
import { loadRepoConfig, type BlueprintConfig, type ComputeType } from './repo-config';
import { resolveUrlAttachments } from './resolve-url-attachments';
import { APPROVAL_GATE_CAP_MAX, APPROVAL_GATE_CAP_MIN, type AgentAttachmentPayload, type AttachmentRecord, type TaskRecord } from './types';
import { makeClient, makeDocClient } from './ua';
import { computeTtlEpoch, DEFAULT_MAX_TURNS } from './validation';

const ddb = makeDocClient();

const TABLE_NAME = process.env.TASK_TABLE_NAME!;
const EVENTS_TABLE_NAME = process.env.TASK_EVENTS_TABLE_NAME!;
const CONCURRENCY_TABLE_NAME = process.env.USER_CONCURRENCY_TABLE_NAME!;
const RUNTIME_ARN = process.env.RUNTIME_ARN!;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_TASKS_PER_USER ?? '3');
const TASK_RETENTION_DAYS = Number(process.env.TASK_RETENTION_DAYS ?? '90');
const MEMORY_ID = process.env.MEMORY_ID;
const ATTACHMENTS_BUCKET_NAME = process.env.ATTACHMENTS_BUCKET_NAME;

/** GitHub caps issue titles at 256 characters; store no more than that. */
export const ISSUE_TITLE_MAX_LENGTH = 256;

/** Conservative fallback token count for images where metadata could not be read. */
const MAX_IMAGE_TOKENS_FALLBACK = 1568;

/**
 * State tracked across waitForCondition poll cycles.
 */
export interface PollState {
  readonly attempts: number;
  readonly lastStatus?: TaskStatusType;
  /** True when the agent stopped sending heartbeats while still RUNNING (likely crash/OOM). */
  readonly sessionUnhealthy?: boolean;
  /** Consecutive ECS poll failures — escalated to error after 3. */
  readonly consecutiveEcsPollFailures?: number;
  /** Consecutive polls where ECS reports completed but DDB is not terminal — escalated after 5. */
  readonly consecutiveEcsCompletedPolls?: number;
  readonly microvmSupervisor?: MicrovmSupervisorState;
  readonly microvmFailureReason?: string;
  readonly microvmFailureMessage?: string;
  /** The task row no longer names this execution's MicroVM; clean up only its own handle. */
  readonly microvmOwnershipLost?: boolean;
}

/**
 * Whether a backend's liveness is (partly) inferred from `agent_heartbeat_at`.
 *
 * The *periodic* writer is `_heartbeat_worker` (`agent/src/server.py`, 45 s
 * cadence), which runs ONLY on substrates that go through the FastAPI server:
 * `/invocations` (AgentCore) and the `/run` hook (MicroVMs) both reach it via
 * `_run_task_background`. `agent/src/pipeline.py` also writes the timestamp ONCE
 * at RUNNING on every substrate, but that single write goes stale by design — so
 * this predicate decides which backends may treat staleness as SIGNAL rather than
 * as an artefact of never being refreshed.
 *
 * - `agentcore` — yes, and it is the ONLY liveness signal there:
 *   `AgentCoreComputeStrategy.pollSession` is an explicit stub that always
 *   reports `running`, so a crashed container is invisible without the heartbeat.
 * - `lambda-microvm` — yes, and it is the SECOND of two complementary signals
 *   (ADR-021 P2). The substrate `GetMicrovm` check catches a VM that DIED; it
 *   cannot catch a VM that is alive and healthy while the in-guest pipeline is
 *   hung, deadlocked, or OOM-killed inside the guest — nothing self-terminates on
 *   this substrate (live-verified: a MicroVM with a broken hook sat in `RUNNING`
 *   indefinitely with no `stateReason`). Without the heartbeat check such a task
 *   would burn the full ~8.5 h poll window, billing an 8-hour MicroVM
 *   reservation, before the safety net fired. So liveness here is substrate state
 *   AND agent heartbeat.
 * - `ecs` — no, and this is a HARD CORRECTNESS CONSTRAINT, not a tuning
 *   preference. The ECS boot command (`ecs-strategy.ts`) invokes
 *   `run_task_from_payload` directly and "bypasses the uvicorn server entirely",
 *   so `_heartbeat_worker` NEVER STARTS and `agent_heartbeat_at` is written
 *   exactly once. Enabling this for `ecs` would fail EVERY ECS task after
 *   ~4 minutes, regardless of container health: that single write makes the
 *   timestamp PRESENT, so the staleness arm below applies (`runningAge > 120 &&
 *   hbAge > 240`), not the never-beat arm (`runningAge > 120 + 240`). The two
 *   thresholds are not additive on this path — `pipeline.py` calls
 *   `write_running` and `write_heartbeat` back to back, so `hbAge ≈ runningAge`
 *   and the 120 s gate is already cleared by the time the 240 s one binds.
 *   `AGENT_HEARTBEAT_STALE_SEC` alone sets the deadline. Separately — and only as
 *   a secondary point — ECS does not need it: `DescribeTasks` reports a real
 *   container exit (including OOM-kill, exit 137) with an exit code, and the ECS
 *   poll block in `orchestrate-task.ts` already interprets it with its own
 *   patience counters.
 *
 * A `switch` rather than a set membership test so a fourth backend cannot be
 * added without making an explicit, compile-checked decision here — the culture
 * ADR-021 sub-decision 1 asks for. The checkable fact that decides a new
 * backend's answer is "does the agent serve HTTP on it?", not taste: if the
 * substrate boots through `server.py` the worker runs, and if it boots the
 * pipeline directly it does not.
 */
function heartbeatLivenessApplies(computeType: ComputeType): boolean {
  switch (computeType) {
    case 'agentcore':
    case 'lambda-microvm':
      return true;
    case 'ecs':
      return false;
    default: {
      const _exhaustive: never = computeType;
      throw new Error(`Unknown compute type for heartbeat liveness: ${String(_exhaustive)}`);
    }
  }
}

/**
 * What to CALL the thing that died, in operator-facing failure copy.
 *
 * The heartbeat-stale message used to hard-code "container", which was true for
 * the only two backends that existed when it was written and became false the
 * moment `lambda-microvm` joined the heartbeat path: a MicroVM has no container,
 * so the message told the operator to go looking for one. Same defect class as
 * the reconcile detail that said "substrate state completed" — copy that names
 * something which did not happen.
 *
 * Deliberately NOT exhaustive-switched: `compute_type` is optional on
 * `TaskRecord` (absent on tasks written before the field existed), and the
 * fallback has to be a true generic rather than a guess. A new backend that
 * forgets to add itself here degrades to "runtime", which is accurate — so this
 * is one of the few places where a `default` is better than a `never` guard.
 */
function substrateNoun(computeType: ComputeType | undefined): string {
  switch (computeType) {
    case 'lambda-microvm':
      return 'the MicroVM';
    case 'ecs':
    case 'agentcore':
      return 'the container';
    default:
      return 'the runtime';
  }
}

/**
 * Load a task record from DynamoDB.
 * @param taskId - the task to load.
 * @returns the task record.
 * @throws Error if the task is not found.
 */
export async function loadTask(taskId: string, consistentRead = false): Promise<TaskRecord> {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { task_id: taskId },
    ...(consistentRead && { ConsistentRead: true }),
  }));
  if (!result.Item) {
    throw new Error(`Task ${taskId} not found`);
  }
  return result.Item as TaskRecord;
}

/**
 * Admission control: check user concurrency and increment counter.
 * @param task - the task record.
 * @returns true if admitted, false if concurrency limit reached.
 */
export async function admissionControl(task: TaskRecord): Promise<boolean> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: CONCURRENCY_TABLE_NAME,
      Key: { user_id: task.user_id },
      UpdateExpression: 'SET active_count = if_not_exists(active_count, :zero) + :one, updated_at = :now',
      ConditionExpression: 'attribute_not_exists(active_count) OR active_count < :max',
      ExpressionAttributeValues: {
        ':zero': 0,
        ':one': 1,
        ':max': MAX_CONCURRENT,
        ':now': new Date().toISOString(),
      },
    }));
    return true;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'name' in err && err.name === 'ConditionalCheckFailedException') {
      return false;
    }
    throw err;
  }
}

/**
 * Transition a task's status with a conditional check enforcing valid transitions.
 * @param taskId - the task to update.
 * @param fromStatus - expected current status.
 * @param toStatus - target status.
 * @param extraAttrs - additional attributes to set.
 */
export async function transitionTask(
  taskId: string,
  fromStatus: TaskStatusType,
  toStatus: TaskStatusType,
  extraAttrs?: Record<string, unknown>,
  expectedMicrovmId?: string,
): Promise<void> {
  const validTargets = VALID_TRANSITIONS[fromStatus];
  if (!validTargets.includes(toStatus)) {
    throw new Error(`Invalid transition: ${fromStatus} -> ${toStatus}`);
  }

  const now = new Date().toISOString();
  let updateExpression = 'SET #status = :toStatus, #sca = :sca, #updatedAt = :now';
  const expressionNames: Record<string, string> = {
    '#status': 'status',
    '#sca': 'status_created_at',
    '#updatedAt': 'updated_at',
  };
  const expressionValues: Record<string, unknown> = {
    ':fromStatus': fromStatus,
    ':toStatus': toStatus,
    ':sca': `${toStatus}#${now}`,
    ':now': now,
  };

  if (TERMINAL_STATUSES.includes(toStatus)) {
    updateExpression += ', #ttl = :ttl';
    expressionNames['#ttl'] = 'ttl';
    expressionValues[':ttl'] = computeTtlEpoch(TASK_RETENTION_DAYS);
  }

  if (extraAttrs) {
    for (const [key, value] of Object.entries(extraAttrs)) {
      const namePlaceholder = `#attr_${key}`;
      const valuePlaceholder = `:attr_${key}`;
      updateExpression += `, ${namePlaceholder} = ${valuePlaceholder}`;
      expressionNames[namePlaceholder] = key;
      expressionValues[valuePlaceholder] = value;
    }
  }

  let condition = '#status = :fromStatus';
  if (expectedMicrovmId) {
    // A MicroVM transition applies only while the task still names this worker.
    condition += ' AND compute_type = :microvmType AND session_id = :microvmId AND compute_metadata.microvmId = :microvmId';
    expressionValues[':microvmType'] = 'lambda-microvm';
    expressionValues[':microvmId'] = expectedMicrovmId;
  }
  await ddb.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { task_id: taskId },
    UpdateExpression: updateExpression,
    ConditionExpression: condition,
    ExpressionAttributeNames: expressionNames,
    ExpressionAttributeValues: expressionValues,
  }));
}

/** Statuses an agent can move a task to on its own while its session runs. */
const AGENT_STARTED_STATUSES: readonly TaskStatusType[] = [
  TaskStatus.RUNNING,
  TaskStatus.AWAITING_APPROVAL,
  TaskStatus.FINALIZING,
];

function isConditionalCheckFailed(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && err.name === 'ConditionalCheckFailedException');
}

/** What `recordSessionStart` did with the session it was given. */
export type SessionStartRecord =
  /** Recorded with the HYDRATING → RUNNING transition. */
  | { readonly outcome: 'transitioned' }
  /** Recorded on a task the agent had already moved on. */
  | { readonly outcome: 'agent_started_first' }
  /** Nothing written: the task already names another session (its row is `task`). */
  | { readonly outcome: 'already_recorded'; readonly task: TaskRecord }
  /** Nothing written: the task ended before the session was recorded. */
  | { readonly outcome: 'terminal'; readonly status: TaskStatusType };

/**
 * Both conditional writes of `recordSessionStart` failed, so the row does not
 * name this session. Read the row again to tell which race was lost: another
 * session is recorded, or the task has ended. When that read fails, or the
 * row shows neither, throw a SessionNotRecordedError, so the caller can stop
 * the session it started.
 */
async function settleUnrecordedSession(taskId: string, sessionId: string, err: unknown): Promise<SessionStartRecord> {
  let current: TaskRecord;
  try {
    current = await loadTask(taskId, true);
  } catch (readErr) {
    throw new SessionNotRecordedError(readErr);
  }
  if (TERMINAL_STATUSES.includes(current.status)) return { outcome: 'terminal', status: current.status };
  if (current.session_id && current.session_id !== sessionId) return { outcome: 'already_recorded', task: current };
  throw new SessionNotRecordedError(err); // not started by the agent: the failure stands
}

/**
 * Record a started compute session on the task: HYDRATING → RUNNING with the
 * session attributes.
 *
 * The agent also moves the task to RUNNING itself when it starts
 * (`agent/src/task_state.py` `write_running`). On a warm runtime it can win that
 * race, and the conditional transition here then fails. That is not a session
 * failure: failing the step made the durable function retry it, which started a
 * new AgentCore session on every attempt (duplicate agents on one task) and never
 * reached finalize. So when the transition loses, record the session attributes
 * without touching the status, provided the agent can have moved the task there
 * (RUNNING, AWAITING_APPROVAL or FINALIZING) and the task names no session yet,
 * or this one; `started_at` keeps the agent's value. The agent never writes
 * `session_id`, so a recorded id is always from an earlier start.
 *
 * Otherwise nothing is written: a recorded session is never replaced (cancel
 * stops the session the row names), and a terminal row is left as it is. The
 * row is read again, and the result says which of the two it was, so the
 * caller can stop the session it started. In any other state the original
 * failure stands, and a failed read fails the call too; both throw a
 * SessionNotRecordedError. Any other error is thrown as it is: the first write
 * may have committed with its response lost, and the row then names this
 * session.
 */
export async function recordSessionStart(
  taskId: string,
  attrs: { readonly session_id: string } & Record<string, unknown>,
): Promise<SessionStartRecord> {
  try {
    await transitionTask(taskId, TaskStatus.HYDRATING, TaskStatus.RUNNING, attrs);
    return { outcome: 'transitioned' };
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    const names: Record<string, string> = { '#status': 'status', '#updatedAt': 'updated_at' };
    const values: Record<string, unknown> = { ':now': new Date().toISOString() };
    const sets = ['#updatedAt = :now'];
    for (const [key, value] of Object.entries(attrs)) {
      names[`#attr_${key}`] = key;
      values[`:attr_${key}`] = value;
      sets.push(key === 'started_at'
        ? `#attr_${key} = if_not_exists(#attr_${key}, :attr_${key})`
        : `#attr_${key} = :attr_${key}`);
    }
    const allowed = AGENT_STARTED_STATUSES.map((_, i) => `:started${i}`);
    AGENT_STARTED_STATUSES.forEach((s, i) => { values[`:started${i}`] = s; });
    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { task_id: taskId },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: `#status IN (${allowed.join(', ')})`
          + ' AND (attribute_not_exists(#attr_session_id) OR #attr_session_id = :attr_session_id)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }));
    } catch (recordErr) {
      if (!isConditionalCheckFailed(recordErr)) throw recordErr;
      return settleUnrecordedSession(taskId, attrs.session_id, err);
    }
    logger.info('Agent moved the task to RUNNING first; session recorded without a status change', {
      task_id: taskId,
      metric_type: 'session_start_race',
    });
    return { outcome: 'agent_started_first' };
  }
}

/**
 * The compute session a task row names, as the handle the start-session step
 * returns: the inverse of `buildComputeMetadata`. Undefined when the row names
 * no session, or lacks a field its backend needs.
 */
export function recordedSessionHandle(task: TaskRecord): SessionHandle | undefined {
  const sessionId = task.session_id;
  const meta = task.compute_metadata ?? {};
  if (!sessionId) return undefined;
  switch (task.compute_type) {
    case 'agentcore': {
      const runtimeArn = task.agent_runtime_arn ?? meta.runtimeArn;
      return runtimeArn ? { sessionId, strategyType: 'agentcore', runtimeArn } : undefined;
    }
    case 'ecs':
      return meta.clusterArn && meta.taskArn
        ? { sessionId, strategyType: 'ecs', clusterArn: meta.clusterArn, taskArn: meta.taskArn }
        : undefined;
    case 'lambda-microvm':
      return meta.microvmId && meta.endpoint
        ? { sessionId, strategyType: 'lambda-microvm', microvmId: meta.microvmId, endpoint: meta.endpoint, ...readMicrovmImageMetadata(meta) }
        : undefined;
    default:
      return undefined;
  }
}

/** Correlation envelope stamped on orchestrator-plane task events. */
export interface EventCorrelation {
  readonly user_id?: string;
  /** `owner/repo`, or absent for repo-less workflows (those with no target
   *  repository). Matches the source `TaskRecord.repo` (`string | undefined`). */
  readonly repo?: string;
}

/**
 * Build the correlation envelope for a task from its identity fields:
 * a `log` child stamping `{task_id, user_id, repo}` on every line, and the
 * matching `correlation` for `emitTaskEvent`. Single source so the log context
 * and the event envelope can't drift. `repo` is omitted (not null/empty) for
 * repo-less workflows.
 */
export function envelopeFor(
  identity: { task_id: string; user_id: string; repo?: string },
): { log: Logger; correlation: EventCorrelation } {
  const { task_id, user_id, repo } = identity;
  return {
    log: logger.child({ task_id, user_id, ...(repo && { repo }) }),
    correlation: { user_id, repo },
  };
}

/**
 * Emit a task event to the audit log.
 * @param taskId - the task ID.
 * @param eventType - the event type string.
 * @param metadata - optional event metadata; an entry whose value is undefined is left out.
 * @param correlation - optional `{ user_id, repo }` stamped as top-level fields
 *   so the event stream joins to orchestrator logs by the correlation envelope.
 *   `repo` is omitted when null/absent (repo-less workflows).
 */
export async function emitTaskEvent(
  taskId: string,
  eventType: string,
  metadata?: Record<string, unknown>,
  correlation?: EventCorrelation,
  options?: SessionControlOptions,
): Promise<void> {
  options?.abortSignal?.throwIfAborted();
  await ddb.send(new PutCommand({
    TableName: EVENTS_TABLE_NAME,
    Item: {
      task_id: taskId,
      event_id: ulid(),
      event_type: eventType,
      timestamp: new Date().toISOString(),
      ttl: computeTtlEpoch(TASK_RETENTION_DAYS),
      ...(correlation?.user_id && { user_id: correlation.user_id }),
      ...(correlation?.repo && { repo: correlation.repo }),
      // The document client leaves out an undefined attribute of the item itself,
      // but throws on one inside a map, and then the event is not written at all.
      ...(metadata && { metadata: Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined)) }),
    },
  }), options);
}

/** Minimum allowed poll interval (5 seconds). */
const MIN_POLL_INTERVAL_MS = 5_000;
/** Maximum allowed poll interval (5 minutes). */
const MAX_POLL_INTERVAL_MS = 300_000;

/**
 * Build the ``compute_metadata`` map persisted on the task row at session start,
 * so a later handler can act on the right backend without re-deriving anything:
 * ``cancel-task.ts`` reads ``clusterArn``/``taskArn`` from it today, and ADR-021
 * sub-decision 2 has the approve/deny Lambdas read ``microvmId`` from it in P3.
 *
 * Kept as an exhaustive switch (not a ternary + spread) so a fourth backend is a
 * compile error here rather than a silently empty metadata map — the field is
 * load-bearing for compute shutdown, and a missing handle is exactly what
 * ``task_cancel_compute_orphan`` exists to alarm on.
 *
 * DynamoDB stores this as ``Record<string, string>`` (see
 * ``TaskRecord.compute_metadata``), so every value must already be a string.
 */
export function buildComputeMetadata(handle: SessionHandle): Record<string, string> {
  switch (handle.strategyType) {
    case 'ecs':
      return { clusterArn: handle.clusterArn, taskArn: handle.taskArn };
    case 'agentcore':
      return { runtimeArn: handle.runtimeArn };
    case 'lambda-microvm':
      // ADR-021: `microvmId` keys every lifecycle API; `endpoint` is per-session
      // state that becomes load-bearing the day an orchestrator→agent HTTP
      // consumer appears (none exists in P1–P3).
      return { microvmId: handle.microvmId, endpoint: handle.endpoint, ...readMicrovmImageMetadata(handle) };
    default: {
      const _exhaustive: never = handle;
      throw new Error(`Unknown strategyType on session handle: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/**
 * Load blueprint configuration for a task's repository and merge with platform defaults.
 * @param task - the task record (needs task.repo).
 * @returns the merged blueprint config.
 */
export async function loadBlueprintConfig(task: TaskRecord): Promise<BlueprintConfig> {
  // Correlation envelope on this shared function's logs too, matching the
  // orchestrate handler's child logger. `repo` omitted for repo-less workflows.
  const { log } = envelopeFor(task);

  // Repo-less workflows (those with no target repository) have no per-repo
  // Blueprint — use platform defaults directly rather than a RepoTable lookup
  // on a missing repo.
  const repoConfig = task.repo ? await loadRepoConfig(task.repo) : null;

  if (repoConfig) {
    log.info('Loaded per-repo blueprint config', {
      has_runtime_override: !!repoConfig.runtime_arn,
      has_model_override: !!repoConfig.model_id,
      has_prompt_override: !!repoConfig.system_prompt_overrides,
      has_token_override: !!repoConfig.github_token_secret_arn,
    });
  } else {
    log.info('No per-repo config found, using platform defaults');
  }

  // Clamp poll_interval_ms to safe range
  let pollIntervalMs = repoConfig?.poll_interval_ms;
  if (pollIntervalMs !== undefined) {
    const clamped = Math.min(Math.max(pollIntervalMs, MIN_POLL_INTERVAL_MS), MAX_POLL_INTERVAL_MS);
    if (clamped !== pollIntervalMs) {
      log.warn('poll_interval_ms clamped to safe range', {
        original: pollIntervalMs,
        clamped,
        min: MIN_POLL_INTERVAL_MS,
        max: MAX_POLL_INTERVAL_MS,
      });
      pollIntervalMs = clamped;
    }
  }

  // All workflows inherit the deployment backend, including repo-less and read-only tasks.
  // A conflicting repository pin fails before concurrency admission.
  return {
    compute_type: resolveRepositoryBackend(repoConfig?.compute_type, process.env.DEPLOYED_COMPUTE_TYPE),
    runtime_arn: repoConfig?.runtime_arn ?? RUNTIME_ARN,
    model_id: repoConfig?.model_id,
    max_turns: repoConfig?.max_turns,
    max_budget_usd: repoConfig?.max_budget_usd,
    memory_token_budget: repoConfig?.memory_token_budget,
    system_prompt_overrides: repoConfig?.system_prompt_overrides,
    github_token_secret_arn: repoConfig?.github_token_secret_arn ?? process.env.GITHUB_TOKEN_SECRET_ARN,
    poll_interval_ms: pollIntervalMs,
    build_command: repoConfig?.build_command,
    lint_command: repoConfig?.lint_command,
    cedar_policies: repoConfig?.cedar_policies,
    approval_gate_cap: repoConfig?.approval_gate_cap,
    mcp_servers: repoConfig?.mcp_servers,
    cedar_policy_modules: repoConfig?.cedar_policy_modules,
    skills: repoConfig?.skills,
  };
}

/**
 * Resolve the Blueprint's ``registry://`` asset refs (#246) to a bundle the
 * agent can load. Fail-closed: any unresolved ref throws, which the orchestrator
 * turns into a FAILED task rather than running with a missing/substituted asset.
 *
 * Resolution runs here (not at create-task) so only this one Lambda carries the
 * Agent Registry SDK + IAM, mirroring how ``cedar_policies`` already flows from
 * RepoConfig into the payload.
 */
export async function resolveRegistryAssets(
  blueprintConfig: BlueprintConfig | undefined,
  log: Logger,
): Promise<ResolvedAsset[]> {
  const refs = [
    ...(blueprintConfig?.mcp_servers ?? []),
    ...(blueprintConfig?.cedar_policy_modules ?? []),
    ...(blueprintConfig?.skills ?? []),
  ];
  if (refs.length === 0) return [];

  const client = makeRegistryClient();
  const resolved: ResolvedAsset[] = [];
  for (const ref of refs) {
    const parsed = parseRef(ref);
    if (!parsed.ok) {
      throw new RegistryResolutionError(parsed.reason, ref, parsed.message);
    }
    const asset = await client.resolve(parsed.ref);
    if (asset.warnings.length > 0) {
      log.warn('Registry asset resolved with warnings', { ref, warnings: asset.warnings });
    }
    resolved.push(asset);
  }
  log.info('Resolved registry assets', { count: resolved.length });
  return resolved;
}

/**
 * Map passed AttachmentRecords into the payload shape the agent runtime expects.
 * Only includes attachments that passed screening (others are already rejected).
 * Throws AttachmentBudgetExceededError if total image token cost exceeds budget.
 */
function resolveAttachmentPayloads(
  attachments: AttachmentRecord[],
  tokenBudget: number,
): AgentAttachmentPayload[] {
  const payloads: AgentAttachmentPayload[] = [];
  let totalImageTokens = 0;

  for (const att of attachments) {
    if (att.screening.status !== 'passed') continue;
    if (!att.s3_key || !att.s3_version_id || !att.checksum_sha256 || !att.size_bytes) {
      throw new AttachmentResolutionError(
        `Attachment '${att.filename}' (${att.attachment_id}) has passed screening but is missing required ` +
        'storage metadata (s3_key, s3_version_id, checksum_sha256, or size_bytes). ' +
        'This is an internal data integrity error — please re-submit the task.',
      );
    }

    if (att.type === 'image') {
      // Use actual estimate if available, otherwise apply a conservative default
      // to prevent images with unreadable metadata from bypassing the budget check.
      totalImageTokens += att.token_estimate ?? MAX_IMAGE_TOKENS_FALLBACK;
    }

    payloads.push({
      attachment_id: att.attachment_id,
      type: att.type,
      content_type: att.content_type,
      filename: att.filename,
      s3_uri: `s3://${ATTACHMENTS_BUCKET_NAME}/${att.s3_key}`,
      s3_version_id: att.s3_version_id,
      size_bytes: att.size_bytes,
      checksum_sha256: att.checksum_sha256,
      ...(att.source_url && { source_url: att.source_url }),
      ...(att.token_estimate !== undefined && { token_estimate: att.token_estimate }),
    });
  }

  if (totalImageTokens > tokenBudget) {
    throw new AttachmentBudgetExceededError(
      `Image attachments require ~${totalImageTokens} tokens, exceeding the ${tokenBudget}-token budget. ` +
      'Reduce the number or resolution of image attachments.',
    );
  }

  return payloads;
}

/**
 * Put the attachment records on the task once its URL attachments are fetched,
 * screened and uploaded. Until then such a record is `pending` and has no size,
 * object version or checksum, and without this write it would stay so for good.
 * Best-effort: a failure is logged and hydration goes on, because the agent gets
 * its attachments from the payload, not from the record.
 */
async function storeAttachmentRecords(taskId: string, attachments: AttachmentRecord[], log: Logger): Promise<void> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { task_id: taskId },
      UpdateExpression: 'SET #at = :at, #ua = :now',
      ExpressionAttributeNames: { '#at': 'attachments', '#ua': 'updated_at' },
      ExpressionAttributeValues: { ':at': attachments, ':now': new Date().toISOString() },
    }));
  } catch (err) {
    log.warn('Failed to store resolved URL attachments on task record', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Structural guard on the TaskRecord's persisted ``approval_gate_cap`` (the
 * human-in-the-loop approval limit) before we thread it into the agent payload.
 * The submit path bounds-checks the blueprint value before writing it
 * (``create-task-core.ts``), so under a clean flow this guard is
 * tautologically satisfied. It exists to catch hand-edited DDB rows /
 * schema drift — a corrupted value would otherwise crash the agent's
 * ``PolicyEngine.__init__`` at container start, which is much worse UX
 * than "silently fall through to the engine default of 50 and warn."
 */
function isValidApprovalGateCap(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isInteger(value)
    && value >= APPROVAL_GATE_CAP_MIN
    && value <= APPROVAL_GATE_CAP_MAX
  );
}

/**
 * The payload's ``hydrated_context`` and, in memory kernel mode (PoC), its own
 * ``memory_used`` key. ``memory_used`` stays out of ``hydrated_context``: an agent
 * image that predates the kernel ignores an unknown payload key, but its
 * ``HydratedContext`` forbids unknown keys and would fail the task.
 */
function agentContextFields(hydration: HydrationResult): { hydrated_context: HydratedContext; memory_used?: MemoryUsed } {
  const { memory_used: memoryUsed, ...hydratedContext } = hydration;
  return memoryUsed ? { hydrated_context: hydratedContext, memory_used: memoryUsed } : { hydrated_context: hydratedContext };
}

/**
 * Transition task to HYDRATING and assemble the invocation payload.
 * @param task - the task record.
 * @param blueprintConfig - optional per-repo blueprint config.
 * @returns the assembled payload for the agent runtime.
 */
// eslint-disable-next-line complexity -- predates the ceiling (81 when it landed); must not grow
export async function hydrateAndTransition(task: TaskRecord, blueprintConfig?: BlueprintConfig): Promise<Record<string, unknown>> {
  const { log, correlation } = envelopeFor(task);
  await transitionTask(task.task_id, TaskStatus.SUBMITTED, TaskStatus.HYDRATING);
  await emitTaskEvent(task.task_id, 'hydration_started', undefined, correlation);

  // One GitHub token for all that hydration fetches, the URL attachments included:
  // the repository's own where its blueprint sets one, else the platform's
  // (loadBlueprintConfig has merged the two).
  const { github_token_secret_arn: githubTokenSecretArn, memory_token_budget: memoryTokenBudget } = blueprintConfig ?? {};
  const hydratedContext = await hydrateContext(task, {
    githubTokenSecretArn,
    memoryId: MEMORY_ID,
    memoryTokenBudget,
  });

  // If guardrail screening blocked the hydrated context, emit audit event and throw
  // to trigger task failure (the caller in orchestrate-task.ts catches and transitions to FAILED)
  if (hydratedContext.guardrail_blocked) {
    try {
      await emitTaskEvent(task.task_id, 'guardrail_blocked', {
        reason: hydratedContext.guardrail_blocked,
        resolved_workflow: task.resolved_workflow?.id,
        pr_number: task.pr_number,
        sources: hydratedContext.sources,
        token_estimate: hydratedContext.token_estimate,
        ...(hydratedContext.content_trust && { content_trust: hydratedContext.content_trust }),
      }, correlation);
    } catch (eventErr) {
      log.error('Failed to emit guardrail_blocked event', {
        error: eventErr instanceof Error ? eventErr.message : String(eventErr),
      });
    }
    throw new Error(`Guardrail blocked: ${hydratedContext.guardrail_blocked}`);
  }

  // For PR iteration: resolve actual branch name from PR head_ref
  if (hydratedContext.resolved_branch_name) {
    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { task_id: task.task_id },
        UpdateExpression: 'SET #bn = :bn, #ua = :now',
        ExpressionAttributeNames: { '#bn': 'branch_name', '#ua': 'updated_at' },
        ExpressionAttributeValues: { ':bn': hydratedContext.resolved_branch_name, ':now': new Date().toISOString() },
      }));
    } catch (err) {
      log.error('Failed to update branch_name from PR head_ref — task record will show stale placeholder', {
        resolved_branch: hydratedContext.resolved_branch_name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Keep the issue title on the record so task lists can name the task.
  const issueTitle = hydratedContext.issue?.title.trim().slice(0, ISSUE_TITLE_MAX_LENGTH);
  if (issueTitle) {
    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { task_id: task.task_id },
        UpdateExpression: 'SET #it = :it, #ua = :now',
        ExpressionAttributeNames: { '#it': 'issue_title', '#ua': 'updated_at' },
        ExpressionAttributeValues: { ':it': issueTitle, ':now': new Date().toISOString() },
      }));
    } catch (err) {
      log.warn('Failed to store issue_title on task record', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Compute prompt version from the system prompt template + overrides
  // (deterministic parts only — excludes memory context which varies per invocation)
  const promptVersionInput = blueprintConfig?.system_prompt_overrides ?? '';
  const promptVersion = computePromptVersion('system_prompt_v1', promptVersionInput ? { overrides: promptVersionInput } : undefined);

  // Store prompt version on the task record
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { task_id: task.task_id },
      UpdateExpression: 'SET #pv = :pv, #ua = :now',
      ExpressionAttributeNames: { '#pv': 'prompt_version', '#ua': 'updated_at' },
      ExpressionAttributeValues: { ':pv': promptVersion, ':now': new Date().toISOString() },
    }));
  } catch (err) {
    log.warn('Failed to store prompt_version on task record', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // max_budget_usd uses 2-tier override (no platform default — absent means unlimited).
  const effectiveBudget = task.max_budget_usd ?? blueprintConfig?.max_budget_usd;

  // Warn if a persisted approval_gate_cap is present but not a valid integer
  // in [APPROVAL_GATE_CAP_MIN, APPROVAL_GATE_CAP_MAX].
  // The payload block below silently omits invalid values (rather than
  // crashing container start on PolicyEngine.__init__), but the only
  // way to reach this branch is schema drift or a hand-edited DDB row,
  // so it's worth an operator-visible signal — otherwise a corrupted
  // record would quietly revert the task to the engine default-50.
  if (
    task.approval_gate_cap !== undefined
    && !isValidApprovalGateCap(task.approval_gate_cap)
  ) {
    log.warn('TaskRecord.approval_gate_cap is not a valid integer in bounds; omitting from agent payload', {
      approval_gate_cap: task.approval_gate_cap,
      min: APPROVAL_GATE_CAP_MIN,
      max: APPROVAL_GATE_CAP_MAX,
    });
  }

  // Resolve URL attachments: fetch (SSRF-safe), screen, upload to S3.
  // This step handles type: 'url' attachments that are still pending.
  // Throws AttachmentResolutionError on failure (propagates to fail the task).
  let resolvedAttachments = task.attachments ?? [];
  if (resolvedAttachments.some(a => a.type === 'url' && a.screening.status === 'pending') && ATTACHMENTS_BUCKET_NAME) {
    const { BedrockRuntimeClient } = await import('@aws-sdk/client-bedrock-runtime');
    const screeningConfig = process.env.GUARDRAIL_ID && process.env.GUARDRAIL_VERSION
      ? {
        guardrailId: process.env.GUARDRAIL_ID,
        guardrailVersion: process.env.GUARDRAIL_VERSION,
        bedrockClient: makeClient(BedrockRuntimeClient),
      }
      : undefined;

    if (!screeningConfig) {
      throw new AttachmentConfigurationError(
        'URL attachments require content screening (Bedrock Guardrail) but screening is not configured. ' +
        'Set GUARDRAIL_ID and GUARDRAIL_VERSION environment variables.',
      );
    }

    // Resolve the GitHub token for URL fetches that target GitHub domains
    let githubToken: string | undefined;
    if (githubTokenSecretArn) {
      try {
        githubToken = await resolveGitHubToken(githubTokenSecretArn);
      } catch (err) {
        // Check if any pending URL attachments target GitHub — if so, fail clearly
        // rather than proceeding to get an opaque 401/403 on fetch.
        const githubHosts = ['github.com', 'raw.githubusercontent.com', 'api.github.com'];
        const pendingUrlAtts = resolvedAttachments.filter(a => a.type === 'url' && a.screening.status === 'pending');
        const hasGitHubUrl = pendingUrlAtts.some(a => {
          try {
            const hostname = new URL(a.source_url ?? '').hostname.toLowerCase();
            return githubHosts.some(h => hostname === h || hostname.endsWith(`.${h}`));
          } catch { return false; }
        });

        if (hasGitHubUrl) {
          throw new AttachmentResolutionError(
            'Failed to retrieve GitHub credentials needed to fetch URL attachment(s). ' +
            `Ensure the GitHub token secret (${githubTokenSecretArn}) is accessible. ` +
            `Underlying error: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }

        log.warn('Failed to resolve GitHub token for URL attachment fetch (no GitHub URLs in batch — proceeding)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    resolvedAttachments = await resolveUrlAttachments(
      resolvedAttachments,
      task.task_id,
      task.user_id,
      {
        s3Client: makeClient(S3Client),
        bucketName: ATTACHMENTS_BUCKET_NAME,
        screeningConfig,
        githubToken,
        githubInstallationDomain: process.env.GITHUB_INSTALLATION_DOMAIN,
      },
    );
    await storeAttachmentRecords(task.task_id, resolvedAttachments, log);
  }

  // Resolve attachment payloads for the agent (only passed-screening attachments).
  // Token budget check is applied here — throws AttachmentBudgetExceededError if
  // image tokens exceed the configured prompt token budget.
  const attachmentPayloads = resolvedAttachments.length > 0 && ATTACHMENTS_BUCKET_NAME
    ? resolveAttachmentPayloads(resolvedAttachments, Number(process.env.USER_PROMPT_TOKEN_BUDGET ?? '100000'))
    : [];

  // Resolve registry assets (#246). Fail-closed: an unresolved ref throws here
  // and the orchestrator transitions the task to FAILED. The audit triple is
  // stamped on the TaskRecord; the runtime bundle rides in the payload.
  const resolvedAssets = await resolveRegistryAssets(blueprintConfig, log);
  if (resolvedAssets.length > 0) {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { task_id: task.task_id },
      UpdateExpression: 'SET #ra = :ra, #ua = :now',
      ExpressionAttributeNames: { '#ra': 'resolved_assets', '#ua': 'updated_at' },
      ExpressionAttributeValues: {
        // Persist warnings (e.g. ["DEPRECATED"]) alongside the audit triple so a
        // user inspecting the task record can see a deprecated asset ran — ADR-022
        // sub-decision 4 promises this, and a Lambda log alone isn't durable (#246).
        ':ra': resolvedAssets.map((a) => ({
          kind: a.kind,
          id: `${a.namespace}/${a.name}`,
          version: a.version,
          ...(a.warnings.length > 0 && { warnings: [...a.warnings] }),
        })),
        ':now': new Date().toISOString(),
      },
    }));

    // Emit a durable TaskEvent per warned asset (deprecation is the main case),
    // so the warning surfaces in the task's event stream, not just Lambda logs.
    for (const a of resolvedAssets) {
      if (a.warnings.length > 0) {
        await emitTaskEvent(task.task_id, 'registry_asset_warning', {
          kind: a.kind,
          id: `${a.namespace}/${a.name}`,
          version: a.version,
          warnings: [...a.warnings],
        }, correlation);
      }
    }
  }

  // Registry cedar_policy_module assets (#246, PR 3) reach the agent through the
  // SAME cedar_policies payload field as inline blueprint policies, so they are
  // byte-identical from the PolicyEngine's view (the cedar-parity contract holds
  // by construction). Inline blueprint policies come first, then resolved modules.
  //
  // Fail-closed: a pinned module whose cedar_text is empty/whitespace must fail
  // the task, not be silently dropped — a dropped policy is usually a *deny* rule,
  // so silently omitting it would WIDEN what the agent may do while the audit
  // record still claims the module was applied (#246 review).
  const resolvedCedar = resolvedAssets
    .filter((a) => a.kind === 'cedar_policy_module')
    .map((a) => {
      const text = (a.runtime as { cedar_text?: string }).cedar_text;
      if (typeof text !== 'string' || text.trim().length === 0) {
        throw new RegistryResolutionError(
          'REMOVED',
          `registry://cedar_policy_module/${a.namespace}/${a.name}@${a.version}`,
          `resolved cedar_policy_module ${a.namespace}/${a.name}@${a.version} has empty cedar_text`,
        );
      }
      return text;
    });
  const cedarText = [
    ...(blueprintConfig?.cedar_policies ?? []),
    ...resolvedCedar,
  ];

  const payload: Record<string, unknown> = {
    repo_url: task.repo,
    task_id: task.task_id,
    // user_id is required by the agent ONLY when ``trace`` is true —
    // the agent writes the trajectory to
    // ``traces/<user_id>/<task_id>.jsonl.gz`` and the handler's
    // per-caller-prefix guard relies on the agent landing under the
    // submitter's prefix. Threaded unconditionally so scripts that
    // inspect the payload can always see it; costs one
    // Cognito-sub-sized string in the JSON.
    user_id: task.user_id,
    branch_name: hydratedContext.resolved_branch_name ?? task.branch_name,
    ...(task.issue_number !== undefined && { issue_number: String(task.issue_number) }),
    resolved_workflow: task.resolved_workflow ?? { id: 'coding/new-task-v1', version: '1.0.0' },
    ...(task.pr_number !== undefined && { pr_number: task.pr_number }),
    ...(hydratedContext.resolved_base_branch && { base_branch: hydratedContext.resolved_base_branch }),
    // Orchestration children carry their stacked base branch + (diamond
    // dependency case) predecessor branches to merge in, via channel_metadata.
    // The PR-task ``resolved_base_branch`` path above wins if both are set
    // (a task is never both a PR-iteration and an orchestration child).
    ...(!hydratedContext.resolved_base_branch
      && task.channel_metadata?.orchestration_base_branch
      && { base_branch: task.channel_metadata.orchestration_base_branch }),
    ...(task.channel_metadata?.orchestration_merge_branches
      && { merge_branches: parseMergeBranches(task.channel_metadata.orchestration_merge_branches) }),
    ...(task.task_description && { prompt: task.task_description }),
    max_turns: task.max_turns ?? blueprintConfig?.max_turns ?? DEFAULT_MAX_TURNS,
    ...(effectiveBudget !== undefined && { max_budget_usd: effectiveBudget }),
    // Only include when true so the agent's ``inp.get("trace", False)``
    // default semantics remain the no-op path. Keeps the wire payload
    // slim for the common non-trace case.
    ...(task.trace === true && { trace: true }),
    ...(blueprintConfig?.model_id && { model_id: blueprintConfig.model_id }),
    ...(blueprintConfig?.system_prompt_overrides && { system_prompt_overrides: blueprintConfig.system_prompt_overrides }),
    // Per-repo build/lint verification commands. Absent → agent defaults
    // to ``mise run build`` / ``mise run lint``. Set for non-mise repos so
    // build-regression gating actually runs the repo's real command.
    ...(blueprintConfig?.build_command && { build_command: blueprintConfig.build_command }),
    ...(blueprintConfig?.lint_command && { lint_command: blueprintConfig.lint_command }),
    // cedarText is inline blueprint policies ++ resolved registry
    // cedar_policy_module text (#246), so it supersedes the raw
    // blueprintConfig.cedar_policies — byte-identical to inline when no
    // registry cedar is pinned.
    ...(cedarText.length > 0 && { cedar_policies: cedarText }),
    // Registry (#246): the resolved runtime bundle the agent's loaders apply
    // (MCP servers merged into .mcp.json; cedar/skills applied downstream).
    ...(resolvedAssets.length > 0 && {
      resolved_assets: resolvedAssets.map((a) => ({
        kind: a.kind, namespace: a.namespace, name: a.name, version: a.version, runtime: a.runtime,
      })),
    }),
    // The agent's PreToolUse hook uses this to compute the maxLifetime
    // ceiling on per-gate human-in-the-loop approval timeouts.
    // Stamped at HYDRATING → RUNNING transition time so the clock
    // only starts when the container is alive. Format is ISO 8601
    // UTC to match the rest of the TaskRecord timestamp fields.
    task_started_at: new Date().toISOString(),
    // Human-in-the-loop pre-approval data. Threaded so the agent's
    // PolicyEngine can seed ApprovalAllowlist + set
    // task_default_timeout_s without a second DDB round-trip.
    ...(task.approval_timeout_s !== undefined && { approval_timeout_s: task.approval_timeout_s }),
    ...(task.initial_approvals && task.initial_approvals.length > 0 && { initial_approvals: task.initial_approvals }),
    // Seed the engine's per-task approval-gate counter from the
    // TaskTable-persisted value so a container restart mid-task resumes
    // the cumulative gate budget instead of resetting to 0. Only
    // forwarded when non-zero so the agent's default (0) path remains
    // unchanged for fresh tasks; the TaskRecord is already loaded above,
    // so no extra DDB read.
    ...(typeof task.approval_gate_count === 'number' && task.approval_gate_count > 0 && {
      initial_approval_gate_count: task.approval_gate_count,
    }),
    // Thread the TaskRecord-persisted approval-gate cap so the agent's
    // PolicyEngine adopts the blueprint-configured value (or the platform
    // default of 50 frozen at submit-time) instead of its compile-time
    // fallback. Older task records that predate this field omit it — the
    // agent then falls back to its own default of 50. Extra guards past
    // ``typeof`` because a hand-edited DDB row could carry NaN, Infinity,
    // a float, or an out-of-bounds value — all would crash
    // PolicyEngine.__init__ downstream; omitting here keeps the container
    // starting cleanly with the engine default and leaves an
    // operator-visible warning.
    ...(isValidApprovalGateCap(task.approval_gate_cap)
      && { approval_gate_cap: task.approval_gate_cap }),
    prompt_version: promptVersion,
    ...(MEMORY_ID && { memory_id: MEMORY_ID }),
    ...agentContextFields(hydratedContext),
    channel_source: task.channel_source,
    ...(task.channel_metadata && Object.keys(task.channel_metadata).length > 0 && { channel_metadata: task.channel_metadata }),
    ...(attachmentPayloads.length > 0 && { attachments: attachmentPayloads }),
  };

  if (hydratedContext.fallback_error) {
    log.warn('Context hydration fell back to minimal payload', {
      fallback_error: hydratedContext.fallback_error,
    });
  }

  await emitTaskEvent(task.task_id, 'hydration_complete', {
    sources: hydratedContext.sources,
    token_estimate: hydratedContext.token_estimate,
    truncated: hydratedContext.truncated,
    prompt_version: promptVersion,
    has_memory_context: !!hydratedContext.memory_context,
    ...(hydratedContext.content_trust && { content_trust: hydratedContext.content_trust }),
    ...(hydratedContext.fallback_error && { fallback_error: hydratedContext.fallback_error }),
  }, correlation);
  return payload;
}

/**
 * Poll the task record in DynamoDB to check if the agent wrote a terminal status.
 * Returns the updated PollState; the waitStrategy decides whether to continue.
 *
 * Heartbeat staleness is evaluated for the backends
 * {@link heartbeatLivenessApplies} names — `agentcore` (its only liveness signal)
 * and `lambda-microvm` (the in-guest half of "substrate state AND agent
 * heartbeat"). Thresholds are shared across both on purpose: the timestamp is
 * written by the same pipeline code at the same cadence regardless of substrate,
 * so a backend-specific grace window would encode a difference that does not
 * exist.
 *
 * @param taskId - the task to poll.
 * @param state - current poll state.
 * @param computeType - the compute backend for this task (controls heartbeat checks).
 * @returns updated poll state with the latest task status; when the read fails
 *   with an error that can clear, the state it was given with one more attempt.
 * @throws the read error when it cannot clear ({@link permanent}).
 */
export async function pollTaskStatus(
  taskId: string,
  state: PollState,
  computeType: ComputeType,
): Promise<PollState> {
  let item: Record<string, unknown> | undefined;
  try {
    const result = await ddb.send(new GetCommand({
      TableName: TABLE_NAME,
      Key: { task_id: taskId },
      ProjectionExpression: '#st, session_id, started_at, agent_heartbeat_at',
      ExpressionAttributeNames: { '#st': 'status' },
    }));
    item = result.Item;
  } catch (err) {
    // A read that is refused (denied, malformed, credentials not accepted) is
    // not expected to clear. Counted as missed polls it would keep the
    // orchestration waiting until the poll window closes, on a row that
    // finalization has to read as well. Thrown from here it ends the
    // orchestration at this poll. The MicroVM supervisor applies the same rule
    // to its read of this row.
    if (permanent(err)) {
      logger.error('Task status read refused, ending the orchestration', { task_id: taskId, error: String(err) });
      throw err;
    }
    // Any other failed read (a throttle, a 5xx, a timeout) is one missed poll,
    // not the end of the orchestration: an error thrown from the
    // waitForCondition check fails the durable execution, and then nothing
    // finalizes the task. The attempt counts, so the poll window still closes.
    logger.warn('Task status read failed, counting it as a missed poll', {
      task_id: taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...state, attempts: state.attempts + 1 };
  }

  const currentStatus = item?.status as TaskStatusType | undefined;

  let sessionUnhealthy = false;
  if (
    heartbeatLivenessApplies(computeType)
    && currentStatus === TaskStatus.RUNNING
    && item?.session_id
    && typeof item.started_at === 'string'
  ) {
    const now = Date.now();
    const startedMs = Date.parse(item.started_at);
    const heartbeatMs = typeof item.agent_heartbeat_at === 'string' ? Date.parse(item.agent_heartbeat_at) : undefined;
    const health = evaluateAgentHeartbeat(startedMs, heartbeatMs, now);
    sessionUnhealthy = health !== undefined;
    if (health === 'stale') {
      logger.warn('Agent heartbeat stale while task RUNNING', {
        task_id: taskId,
        compute_type: computeType,
        agent_heartbeat_at: item.agent_heartbeat_at,
        heartbeat_age_sec: Math.round((now - heartbeatMs!) / 1000),
      });
    } else if (health === 'missing') {
      logger.warn('Agent never sent heartbeat while task RUNNING past grace period', {
        task_id: taskId,
        compute_type: computeType,
        running_age_sec: Math.round((now - startedMs) / 1000),
      });
    }
  }

  return {
    attempts: state.attempts + 1,
    lastStatus: currentStatus,
    sessionUnhealthy,
  };
}

/**
 * Memory kernel PoC: the kernel writes what a completed run proposed (its
 * debrief). Called on every finalize path that ends with the task COMPLETED,
 * before the terminal event. Only with the kernel on and only for
 * COMPLETED: the writer stores nothing for any other outcome, so invoking it
 * would only delay the event and the slot. Never throws; the run's outcome is
 * already final.
 */
async function writeKernelIfCompleted(taskId: string, status: TaskStatusType): Promise<void> {
  if (isMemoryKernelEnabled() && status === TaskStatus.COMPLETED) await writeRunMemoryViaKernel(taskId);
}

/**
 * The kernel write after finalize lost its transition to another writer, for a
 * path that does not read the row again: the agent may have completed the task
 * first. Reads the row only with the kernel on. Never throws.
 */
async function writeKernelIfWinnerCompleted(taskId: string): Promise<void> {
  if (!isMemoryKernelEnabled()) return;
  try {
    await writeKernelIfCompleted(taskId, (await loadTask(taskId, true)).status);
  } catch (err) {
    logger.warn('Could not read the task for its memory kernel write; nothing written', {
      task_id: taskId, metric_type: 'memory_kernel_write_failed', error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Finalize a task: write terminal status, emit events, release concurrency.
 * @param taskId - the task ID.
 * @param pollState - the final poll state.
 * @param userId - the user who owns the task.
 */
export async function finalizeTask(
  taskId: string,
  pollState: PollState,
  userId: string,
): Promise<boolean> {
  // Strong read: finalization can immediately follow a committed start
  // failure or cancellation, and a stale active state emits the wrong event.
  const task = await loadTask(taskId, true);
  const expectedId = pollState.microvmSupervisor?.microvmId;
  if (expectedId && (task.user_id !== userId || task.compute_type !== 'lambda-microvm'
    || task.session_id !== expectedId || task.compute_metadata?.microvmId !== expectedId)) {
    logger.warn('MicroVM finalization skipped after worker ownership changed', { task_id: taskId, microvm_id: expectedId });
    return false;
  }
  await finalizeTaskOutcome(taskId, pollState, userId, task);
  return true;
}

/**
 * The MicroVM supervisor gave up on a live worker: end the task as FAILED, or
 * TIMED_OUT at the session deadline, unless another writer already ended it.
 */
async function finalizeMicrovmSupervisorFailure(
  taskId: string,
  pollState: PollState,
  userId: string,
  currentStatus: TaskStatusType,
  correlation: ReturnType<typeof envelopeFor>['correlation'],
): Promise<void> {
  const reason = pollState.microvmFailureReason!;
  // Approval/HYDRATING permit FAILED, not TIMED_OUT. This is infrastructure
  // failure and must not invent a TIMED_OUT decision on the approval row.
  const timeout = reason === 'session-deadline'
    && (currentStatus === TaskStatus.RUNNING || currentStatus === TaskStatus.FINALIZING);
  const terminal = timeout ? TaskStatus.TIMED_OUT : TaskStatus.FAILED;
  try {
    await transitionTask(taskId, currentStatus, terminal, {
      completed_at: new Date().toISOString(),
      error_message: pollState.microvmFailureMessage ?? `MicroVM supervisor: ${reason}`,
    }, pollState.microvmSupervisor?.microvmId);
  } catch (error) {
    const winner = await loadTask(taskId, true);
    if (!TERMINAL_STATUSES.includes(winner.status)) throw error;
    await writeKernelIfCompleted(taskId, winner.status);
    await emitTaskEvent(taskId, `task_${winner.status.toLowerCase()}`, {
      final_status: winner.status, poll_attempts: pollState.attempts,
    }, correlation);
    await decrementConcurrency(userId);
    return;
  }
  await emitTaskEvent(taskId, timeout ? 'task_timed_out' : 'task_failed', {
    reason: 'microvm_supervisor',
    detail: reason,
    microvm_id: pollState.microvmSupervisor?.microvmId,
    poll_attempts: pollState.attempts,
  }, correlation);
  await decrementConcurrency(userId);
}

async function finalizeTaskOutcome(taskId: string, pollState: PollState, userId: string, task: TaskRecord): Promise<void> {
  const currentStatus = task.status;
  // Correlation envelope on this function's own log lines too, not just the
  // events it emits — admission→terminal logs must join by {user_id, repo}.
  const { log, correlation } = envelopeFor(task);

  if (pollState.microvmFailureReason && !TERMINAL_STATUSES.includes(currentStatus)) {
    await finalizeMicrovmSupervisorFailure(taskId, pollState, userId, currentStatus, correlation);
    return;
  }

  // Lost session: RUNNING but agent heartbeats stopped (crash/OOM) — fail fast.
  //
  // FINALIZING is in the guard DEFENSIVELY, and is currently unreachable: the
  // only writer of `sessionUnhealthy` is `pollTaskStatus`, which computes it
  // under `currentStatus === TaskStatus.RUNNING`, so a FINALIZING task can never
  // arrive here with the flag set. It is kept rather than removed because the
  // reachability depends on a predicate in ANOTHER function: the day
  // `pollTaskStatus` widens its own status gate (P3's suspend policy already has
  // to revisit that block), a heartbeat-stale FINALIZING task must fail rather
  // than fall through to the normal terminal path and be reported as a success.
  // Dropping the arm would make that a silent behaviour change instead of a
  // no-op. Do NOT "simplify" it away without also pinning `pollTaskStatus`'s
  // RUNNING-only gate with a test.
  if (
    pollState.sessionUnhealthy
    && (currentStatus === TaskStatus.RUNNING || currentStatus === TaskStatus.FINALIZING)
  ) {
    let transitioned = false;
    try {
      await transitionTask(taskId, currentStatus, TaskStatus.FAILED, {
        completed_at: new Date().toISOString(),
        error_message:
          'Agent session lost: no recent heartbeat from the agent '
          + `(${substrateNoun(task.compute_type)} may have crashed, been OOM-killed, or stopped)`,
      }, pollState.microvmSupervisor?.microvmId);
      transitioned = true;
    } catch (err) {
      // Task may have transitioned concurrently (e.g. agent wrote terminal status).
      // Re-read to avoid double-decrement or contradictory events.
      log.warn('Finalization transition to FAILED (heartbeat) failed, task may have transitioned concurrently', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (transitioned) {
      await emitTaskEvent(taskId, 'task_failed', {
        reason: 'agent_heartbeat_stale',
        poll_attempts: pollState.attempts,
      }, correlation);
      await decrementConcurrency(userId);
    } else {
      // Transition failed — re-read task to determine actual state.
      // If already terminal the block below will handle TTL + concurrency.
      const reread = await loadTask(taskId, true);
      if (TERMINAL_STATUSES.includes(reread.status)) {
        log.info('Heartbeat path: task already terminal after failed transition', { status: reread.status });
        await writeKernelIfCompleted(taskId, reread.status);
        await emitTaskEvent(taskId, `task_${reread.status.toLowerCase()}`, {
          final_status: reread.status,
          poll_attempts: pollState.attempts,
        }, correlation);
        await decrementConcurrency(userId);
      } else {
        log.warn('Heartbeat path: task in unexpected state after failed transition, releasing concurrency', { status: reread.status });
        await decrementConcurrency(userId);
      }
    }
    return;
  }

  // If the agent already wrote a terminal status, just finalize
  if (TERMINAL_STATUSES.includes(currentStatus)) {
    log.info('Task already in terminal state', { status: currentStatus });

    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { task_id: taskId },
        UpdateExpression: 'SET #ttl = :ttl',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':ttl': computeTtlEpoch(TASK_RETENTION_DAYS) },
      }));
    } catch (err) {
      log.warn('Failed to stamp TTL on terminal task', { error: err instanceof Error ? err.message : String(err) });
    }

    // Memory fallback: if the agent did not write memory, write a minimal episode.
    // Not with the memory kernel (PoC): the orchestrator then holds no memory
    // grant, and kernel runs never read V1 episodes.
    if (MEMORY_ID && !task.memory_written && !isMemoryKernelEnabled()) {
      log.info('Agent did not write memory — writing fallback episode');
      try {
        // Coerce at the shared helper rather than ``Number(...)`` so a
        // corrupt ``cost_usd`` (the agent stores it as a string)
        // collapses to ``undefined`` (and logs a warn) rather than
        // rendering ``Cost: $NaN.`` into the episode text — see
        // ``memory.ts::writeMinimalEpisode`` line 325 which calls
        // ``.toFixed(4)`` on the value.
        const durationS = coerceNumericOrNull(
          task.duration_s,
          { field: 'duration_s', task_id: taskId },
          logger,
        );
        const costUsd = coerceNumericOrNull(
          task.cost_usd,
          { field: 'cost_usd', task_id: taskId },
          logger,
        );
        // Memory actorId: repo for coding tasks, user:{user_id} for repo-less
        // workflows (those with no target repository).
        const actorNamespace = task.repo ?? `user:${task.user_id}`;
        const written = await writeMinimalEpisode(
          MEMORY_ID,
          actorNamespace,
          taskId,
          currentStatus,
          durationS ?? undefined,
          costUsd ?? undefined,
        );
        if (!written) {
          log.warn('Fallback episode write returned false');
        }
      } catch (err) {
        log.warn('Fallback episode write threw unexpectedly (fail-open)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await writeKernelIfCompleted(taskId, currentStatus);

    await emitTaskEvent(taskId, `task_${currentStatus.toLowerCase()}`, {
      final_status: currentStatus,
      poll_attempts: pollState.attempts,
    }, correlation);
    await decrementConcurrency(userId);
    return;
  }

  // If still RUNNING / FINALIZING / AWAITING_APPROVAL after the poll
  // window closes, terminate the task through an allowed transition: approval
  // waits permit FAILED, not TIMED_OUT, and reaching the execution limit is not
  // a human denial. The stranded-approval reconciler remains a secondary
  // safety net for tasks the orchestrator already lost track of.
  if (
    currentStatus === TaskStatus.RUNNING
    || currentStatus === TaskStatus.FINALIZING
    || currentStatus === TaskStatus.AWAITING_APPROVAL
  ) {
    const terminalStatus = currentStatus === TaskStatus.AWAITING_APPROVAL ? TaskStatus.FAILED : TaskStatus.TIMED_OUT;
    try {
      await transitionTask(taskId, currentStatus, terminalStatus, {
        completed_at: new Date().toISOString(),
        error_message: currentStatus === TaskStatus.AWAITING_APPROVAL
          ? 'Task execution limit reached while waiting for approval. '
            + 'The task has closed; submit a new task to continue.'
          : 'Orchestrator poll timeout exceeded',
      });
    } catch (err) {
      // Task may have transitioned concurrently — re-read and accept
      log.warn('Finalization transition failed, task may have transitioned concurrently', { error: err instanceof Error ? err.message : String(err) });
      await writeKernelIfWinnerCompleted(taskId);
    }
    await emitTaskEvent(taskId, terminalStatus === TaskStatus.FAILED ? 'task_failed' : 'task_timed_out', {
      reason: currentStatus === TaskStatus.AWAITING_APPROVAL
        ? 'approval_poll_timeout'
        : 'poll_timeout',
      poll_attempts: pollState.attempts,
    }, correlation);
    await decrementConcurrency(userId);
    return;
  }

  // If still HYDRATING after poll timeout, the session never started (e.g. container crash).
  // Transition to FAILED so the task doesn't stay stuck forever.
  if (currentStatus === TaskStatus.HYDRATING) {
    try {
      await transitionTask(taskId, currentStatus, TaskStatus.FAILED, {
        completed_at: new Date().toISOString(),
        error_message: 'Session never started — poll timeout exceeded while still HYDRATING',
      });
    } catch (err) {
      log.warn('Finalization transition from HYDRATING failed, task may have transitioned concurrently', { error: err instanceof Error ? err.message : String(err) });
      await writeKernelIfWinnerCompleted(taskId);
    }
    await emitTaskEvent(taskId, 'task_failed', {
      reason: 'session_never_started',
      poll_attempts: pollState.attempts,
    }, correlation);
    await decrementConcurrency(userId);
    return;
  }

  // Unexpected state — log and release concurrency
  log.error('Unexpected task state during finalization', { status: currentStatus });
  await decrementConcurrency(userId);
}

/**
 * Queue a task that hit the per-user admission cap (#441). Transitions
 * SUBMITTED -> QUEUED and stamps queue bookkeeping; the admission-queue
 * pickup Lambda later re-attempts admission in FIFO order (by
 * ``created_at``) as slots free up.
 *
 * ``queued_at`` is written only on the FIRST queue entry — a re-queue
 * after a lost admission race preserves the original timestamp.
 * ``admission_attempts`` increments on every pass through admission so
 * repeatedly-losing tasks are visible to operators.
 *
 * No concurrency slot is held while QUEUED (admission explicitly did
 * not acquire one), so there is nothing to release here.
 *
 * @param task - the task record (status must be SUBMITTED).
 * @returns true if the task was queued; false if a concurrent
 *   transition (e.g. user cancel) won the conditional check.
 */
export async function queueTask(task: TaskRecord): Promise<boolean> {
  try {
    await transitionTask(task.task_id, TaskStatus.SUBMITTED, TaskStatus.QUEUED, {
      ...(task.queued_at === undefined && { queued_at: new Date().toISOString() }),
      admission_attempts: (typeof task.admission_attempts === 'number' ? task.admission_attempts : 0) + 1,
    });
  } catch (err) {
    // A concurrent transition (user cancel between our status read and
    // this write) wins; the task is no longer SUBMITTED so it must not
    // be queued. Anything else is unexpected — rethrow so the durable
    // step retries.
    if (err && typeof err === 'object' && 'name' in err && err.name === 'ConditionalCheckFailedException') {
      logger.info('Queue transition lost to a concurrent status change — skipping', { task_id: task.task_id });
      return false;
    }
    throw err;
  }
  await emitTaskEvent(task.task_id, 'admission_queued', {
    reason: 'concurrency_limit',
    admission_attempts: (typeof task.admission_attempts === 'number' ? task.admission_attempts : 0) + 1,
  });
  logger.info('Task queued on admission cap', {
    task_id: task.task_id,
    user_id: task.user_id,
    prior_attempts: task.admission_attempts ?? 0,
  });
  return true;
}

/**
 * Fail a task and release concurrency. Used when admission or hydration fails.
 * @param taskId - the task ID.
 * @param fromStatus - the current status.
 * @param errorMessage - the error reason.
 * @param userId - the user who owns the task.
 * @param releaseConcurrency - whether to decrement the concurrency counter.
 * @param repo - optional target repo (`owner/repo`) for the correlation
 *   envelope; omit for repo-less workflows.
 */
export async function failTask(
  taskId: string,
  fromStatus: TaskStatusType,
  errorMessage: string,
  userId: string,
  releaseConcurrency: boolean,
  repo?: string,
): Promise<void> {
  let transitioned = false;
  try {
    await transitionTask(taskId, fromStatus, TaskStatus.FAILED, {
      completed_at: new Date().toISOString(),
      error_message: errorMessage,
    });
    transitioned = true;
  } catch (err) {
    const { log } = envelopeFor({ task_id: taskId, user_id: userId, repo });
    log.warn('Failed to transition task to FAILED', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Only emit / release concurrency after a successful transition. Callers such as
  // orchestrate-task rethrow after failTask; Durable Execution retries the step and
  // would otherwise re-run emit + decrement while the task is already FAILED.
  if (transitioned) {
    await emitTaskEvent(taskId, 'task_failed', { error_message: errorMessage }, { user_id: userId, repo });
    if (releaseConcurrency) {
      await decrementConcurrency(userId);
    }
  }
}

/**
 * Decrement the user's concurrency counter (best-effort).
 * @param userId - the user ID.
 */
async function decrementConcurrency(userId: string): Promise<void> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: CONCURRENCY_TABLE_NAME,
      Key: { user_id: userId },
      UpdateExpression: 'SET active_count = active_count - :one, updated_at = :now',
      ConditionExpression: 'active_count > :zero',
      ExpressionAttributeValues: {
        ':one': 1,
        ':zero': 0,
        ':now': new Date().toISOString(),
      },
    }));
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'name' in err && err.name === 'ConditionalCheckFailedException') {
      logger.info('Concurrency counter already at zero, nothing to decrement', { user_id: userId });
    } else {
      logger.warn('Failed to decrement concurrency counter', { user_id: userId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/**
 * Parse the JSON-encoded predecessor merge-branch list that the
 * orchestration release path stashes in
 * ``channel_metadata.orchestration_merge_branches`` (the diamond-dependency
 * case, where a child depends on more than one predecessor). Best-effort: a
 * malformed value yields an empty list rather than failing the orchestration —
 * the child still branches off its base, it just won't have the predecessor
 * code merged in (surfaced as a normal build failure if it actually needed it,
 * never a silent crash here).
 */
function parseMergeBranches(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.every((b) => typeof b === 'string')) {
      return parsed as string[];
    }
  } catch {
    // fall through
  }
  logger.warn('Ignoring malformed orchestration_merge_branches', { raw });
  return [];
}
