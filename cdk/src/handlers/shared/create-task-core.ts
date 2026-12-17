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

// HTTP create-task path: validation, persistence, orchestrator invoke. Related: orchestrator.ts, preflight.ts.
// Idempotent replay: same user + same Idempotency-Key → 200 + TaskDetail (no duplicate write, no orchestrator re-invoke).
// Tests: cdk/test/handlers/shared/create-task-core.test.ts, cdk/test/handlers/shared/create-task-core-presign-failure.test.ts,
// cdk/test/handlers/create-task.test.ts

import { BedrockRuntimeClient, ApplyGuardrailCommand } from '@aws-sdk/client-bedrock-runtime';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { PutObjectCommand, DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';
import { PutCommand, QueryCommand, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import type { APIGatewayProxyResult } from 'aws-lambda';
import { ulid } from 'ulid';
import { TaskStatus } from '../../constructs/task-status';
import { isDegeneratePattern, parseApprovalScope } from './approval-scope';
import { screenImage, screenTextFile, AttachmentScreeningError, type ScreeningConfig } from './attachment-screening';
import { checkBudgetAdmission } from './budgets';
import { generateBranchName } from './gateway';
import { estimateImageTokensFromBuffer } from './image-tokens';
import { logger } from './logger';
import { lookupRepo } from './repo-config';
import { ErrorCode, errorResponse, successResponse } from './response';
import { ATTACHMENT_OBJECT_KEY_PREFIX } from './storage-names';
import {
  APPROVAL_GATE_CAP_DEFAULT,
  APPROVAL_GATE_CAP_MAX,
  APPROVAL_GATE_CAP_MIN,
  APPROVAL_TIMEOUT_S_MAX,
  APPROVAL_TIMEOUT_S_MIN,
  type AttachmentRecord,
  type AttachmentUploadInstruction,
  type ChannelSource,
  type CreateTaskRequest,
  type CreateTaskResponse,
  createAttachmentRecord,
  INITIAL_APPROVALS_MAX_ENTRIES,
  MICROVM_SLEEP_AFTER_S_DEFAULT,
  MICROVM_SLEEP_AFTER_S_MAX,
  MICROVM_SLEEP_AFTER_S_MIN,
  type InlineAttachment,
  type PresignedAttachment,
  type TaskRecord,
  toTaskDetail,
} from './types';
import { makeClient, makeDocClient } from './ua';
import { type AttachmentValidationResult, computeTtlEpoch, hasTaskSpec, isValidIdempotencyKey, isValidRepo, isValidTaskDescriptionLength, MAX_ATTACHMENT_SIZE_BYTES, MAX_TASK_DESCRIPTION_LENGTH, MAX_TOTAL_ATTACHMENT_SIZE_BYTES, validateAttachments, validateMaxBudgetUsd, validateMaxTurns, validatePrNumber } from './validation';
import { disallowedWorkflowModel, getWorkflowDescriptor, isValidWorkflowRef, resolveWorkflowRef, resolveWorkflowRefError } from './workflows';

/**
 * Context for task creation — abstracts the auth source (Cognito vs. webhook).
 */
export interface TaskCreationContext {
  readonly userId: string;
  /**
   * Cognito group names used as team IDs for fleet budgets. The direct API
   * supplies these from the authenticated JWT; headless channel adapters omit
   * them and the budget helper resolves current membership from Cognito.
   */
  readonly teamIds?: readonly string[];
  readonly channelSource: ChannelSource;
  readonly channelMetadata: Record<string, string>;
  readonly idempotencyKey?: string;
  /**
   * True when the client chose the key (the Idempotency-Key header of the API and
   * of the webhook route). Such a key is one namespace for all users: a task of
   * another user under it refuses the request with 409. A key the platform builds
   * for a trigger is matched within the caller's own tasks.
   */
  readonly idempotencyKeyFromClient?: boolean;
  /**
   * Task ID to use instead of minting one. Only trusted server-side callers
   * set this — a webhook processor that downloads + screens + uploads
   * attachments to S3 *before* calling createTaskCore needs the task ID up
   * front so the S3 object keys match the eventual task record.
   */
  readonly taskId?: string;
  /**
   * Attachment records the caller has already downloaded, screened (status
   * `passed`), and uploaded to S3 — e.g. Jira `media` file attachments a
   * trusted webhook processor fetched authenticated and ran through the same
   * Bedrock Guardrail pipeline. Merged verbatim into the
   * persisted attachments and NOT re-screened here. Every record MUST be a
   * passed record with storage fields populated; a non-`passed` record is a
   * caller contract violation and fails the request closed.
   *
   * These bypass the wire `Attachment`/`validateAttachments` path (which caps
   * inline at 500 KB and can't authenticate a Jira download), so the caller is
   * responsible for enforcing the per-file / total-size / count limits before
   * upload.
   */
  readonly preScreenedAttachments?: readonly AttachmentRecord[];
}

const ddb = makeDocClient();
const lambdaClient = process.env.ORCHESTRATOR_FUNCTION_ARN ? makeClient(LambdaClient) : undefined;
const bedrockClient = (process.env.GUARDRAIL_ID && process.env.GUARDRAIL_VERSION)
  ? makeClient(BedrockRuntimeClient) : undefined;
if (process.env.GUARDRAIL_ID && !process.env.GUARDRAIL_VERSION) {
  logger.error('GUARDRAIL_ID is set but GUARDRAIL_VERSION is missing — guardrail screening disabled', {
    metric_type: 'guardrail_misconfiguration',
  });
}
const TABLE_NAME = process.env.TASK_TABLE_NAME!;
const EVENTS_TABLE_NAME = process.env.TASK_EVENTS_TABLE_NAME!;
const TASK_RETENTION_DAYS = Number(process.env.TASK_RETENTION_DAYS ?? '90');
const ATTACHMENTS_BUCKET = process.env.ATTACHMENTS_BUCKET_NAME;
const s3Client = ATTACHMENTS_BUCKET ? makeClient(S3Client) : undefined;

/** Human-readable description of a workflow's required-input contract (for 400s). */
function describeRequiredInputs(requiredInputs: { allOf?: readonly string[]; oneOf?: readonly string[] }): string {
  const parts: string[] = [];
  if (requiredInputs.allOf?.length) {
    parts.push(requiredInputs.allOf.join(' and '));
  }
  if (requiredInputs.oneOf?.length) {
    parts.push(`one of ${requiredInputs.oneOf.join(' or ')}`);
  }
  return parts.length > 0 ? parts.join(', plus ') : 'a task specification';
}

/**
 * The tasks that carry an idempotency key, whoever created them.
 * ponytail: one page of the index is read. An entry holds the two keys only, so a page
 * holds thousands; to read more, follow LastEvaluatedKey.
 */
async function taskIdsWithIdempotencyKey(idempotencyKey: string): Promise<string[]> {
  const matches = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    IndexName: 'IdempotencyIndex',
    KeyConditionExpression: 'idempotency_key = :key',
    ExpressionAttributeValues: { ':key': idempotencyKey },
  }));
  return (matches.Items ?? []).map(match => match.task_id as string);
}

/**
 * True when a task record names a user other than the caller. A record that names
 * no user is not another user's: it is incomplete, whoever asks.
 */
function isTaskOfAnotherUser(record: TaskRecord, callerId: string): boolean {
  return Boolean(record.user_id) && record.user_id !== callerId;
}

/** What admission reads from the environment: the repository table, the guardrail and the budget table. */
const ADMISSION_VARIABLES = ['REPO_TABLE_NAME', 'GUARDRAIL_ID', 'GUARDRAIL_VERSION', 'BUDGET_TABLE_NAME'] as const;

/**
 * Core task creation logic shared by the Cognito create-task handler
 * and the webhook create-task handler.
 * @param body - parsed and type-checked request body.
 * @param context - auth context (user, channel, idempotency).
 * @param requestId - unique request ID for tracing.
 * @returns the API Gateway proxy result.
 */
export async function createTaskCore(
  body: CreateTaskRequest,
  context: TaskCreationContext,
  requestId: string,
): Promise<APIGatewayProxyResult> {
  // Inside a Lambda function (the runtime sets AWS_LAMBDA_FUNCTION_NAME) admission needs every
  // one of its variables: a function that lacks one answers 503 before it reads or writes.
  // Elsewhere, as in the tests, the variables stay optional.
  const missing = process.env.AWS_LAMBDA_FUNCTION_NAME ? ADMISSION_VARIABLES.filter(name => !process.env[name]) : [];
  if (missing.length > 0) {
    logger.error('Task creation refused: admission variables are not set', {
      missing_variables: missing,
      request_id: requestId,
      metric_type: 'admission_misconfiguration',
    });
    return errorResponse(503, ErrorCode.SERVICE_UNAVAILABLE,
      'Task creation is not configured on this deployment. Please contact your administrator.', requestId);
  }
  return validateAndCreateTask(body, context, requestId);
}

// eslint-disable-next-line complexity -- predates the ceiling (145; 140 when it landed); must not grow
async function validateAndCreateTask(
  body: CreateTaskRequest,
  context: TaskCreationContext,
  requestId: string,
): Promise<APIGatewayProxyResult> {
  // 1. Resolve the workflow first. workflow_ref replaces task_type: an
  // explicit ref resolves to its pinned {id, version}; an absent ref falls back
  // to the platform default. An unknown ref is a 400. The resolved workflow's
  // ``requiresRepo`` then decides whether ``repo`` is mandatory — a repo-less
  // workflow (Phase 3) is submitted with no repo and skips onboarding.
  if (!isValidWorkflowRef(body.workflow_ref)) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid workflow_ref. Expected "<domain>/<name>-vN[@<constraint>]".', requestId);
  }
  // A repo-bound task with no explicit workflow_ref must run the disciplined
  // coding workflow (coding/new-task-v1), not the repo-less default/agent-v1.
  // That decision now lives at each channel's call site (they pin
  // CODING_WORKFLOW_ID explicitly), NOT in a resolver-level hasRepo default —
  // so resolveWorkflowRef takes only the ref here.
  const resolvedWorkflow = resolveWorkflowRef(body.workflow_ref);
  if (resolvedWorkflow === null) {
    // Distinguish an unknown id from an unsatisfiable @version pin so the caller
    // learns which it is — a bad pin no longer silently runs the shipped
    // version.
    const reason = resolveWorkflowRefError(body.workflow_ref);
    const message = reason === 'unsatisfiable_version'
      ? `workflow_ref "${body.workflow_ref}" pins a version that is not available.`
      : `Unknown workflow_ref "${body.workflow_ref}".`;
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, message, requestId);
  }
  const workflow = getWorkflowDescriptor(resolvedWorkflow.id)!;

  // 1a-model. Rule 13 (WORKFLOWS.md §"Model selection"): a workflow that pins a
  // preferred model must pin one on the platform allow-list. An unpermitted id
  // FAILS admission rather than silently downgrading (fail-closed, consistent
  // with the rest of admission). Workflows that declare no model inherit the
  // Blueprint/platform default and are always admitted.
  const badModel = disallowedWorkflowModel(resolvedWorkflow.id);
  if (badModel !== null) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, `The "${resolvedWorkflow.id}" workflow requests model "${badModel}", which is not on the platform allow-list.`, requestId);
  }

  // 1a. Repo validation. ``requiresRepo`` decides whether a repo is *mandatory*;
  // ``requiresRepo: false`` means repo-OPTIONAL (a repo-less workflow may still
  // run against a repo). A repo, when present, must be well-formed regardless.
  if (workflow.requiresRepo && !body.repo) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, `The "${resolvedWorkflow.id}" workflow requires a repo. Expected format: owner/repo.`, requestId);
  }
  if (body.repo && !isValidRepo(body.repo)) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid repo. Expected format: owner/repo.', requestId);
  }

  // 1b. Onboarding gate + Cedar HITL blueprint-cap resolution (§4 step 5,
  //     decision #13) — runs whenever a repo is present (a repo-less submission
  //     has no repo to onboard). A single RepoTable GetItem covers BOTH
  //     (capturing the cap at submit-time means mid-task blueprint edits cannot
  //     shift the cap beneath a running task). A repo-less task takes the
  //     platform default cap.
  let resolvedApprovalGateCap: number = APPROVAL_GATE_CAP_DEFAULT;
  // Whether the cap came from a blueprint (vs the platform default) — surfaced
  // in the "Task created" log. A repo-less submission has no blueprint, so it
  // stays false.
  let capFromBlueprint = false;
  if (body.repo) {
    const { onboarded, config: repoConfig } = await lookupRepo(body.repo);
    if (!onboarded) {
      return errorResponse(422, ErrorCode.REPO_NOT_ONBOARDED, `Repository '${body.repo}' is not onboarded. Register it with 'bgagent repo onboard' or a Blueprint before submitting tasks.`, requestId);
    }
    const blueprintCap = repoConfig?.approval_gate_cap;
    if (blueprintCap !== undefined) {
      if (typeof blueprintCap !== 'number' || !Number.isInteger(blueprintCap)) {
        // Blueprint construct's synth-time validation should have caught
        // this, but a hand-edited RepoConfig row could bypass it. Fail
        // closed rather than persisting junk onto the TaskRecord.
        // 503 (not 500) — the condition is permanent until the blueprint
        // is re-deployed, but from the user's perspective this is "platform
        // can't accept this right now"; 500 would misleadingly suggest a
        // transient internal glitch worth retrying.
        logger.error('Blueprint misconfiguration — approval_gate_cap is not an integer', {
          repo: body.repo,
          blueprint_cap: blueprintCap,
          request_id: requestId,
        });
        return errorResponse(
          503,
          ErrorCode.SERVICE_UNAVAILABLE,
          `Blueprint misconfiguration: approval_gate_cap for '${body.repo}' is not an integer. `
            + 'Ask the platform admin to re-deploy the blueprint with a valid cap.',
          requestId,
        );
      }
      if (blueprintCap < APPROVAL_GATE_CAP_MIN || blueprintCap > APPROVAL_GATE_CAP_MAX) {
        logger.error('Blueprint misconfiguration — approval_gate_cap out of bounds', {
          repo: body.repo,
          blueprint_cap: blueprintCap,
          min: APPROVAL_GATE_CAP_MIN,
          max: APPROVAL_GATE_CAP_MAX,
          request_id: requestId,
        });
        return errorResponse(
          503,
          ErrorCode.SERVICE_UNAVAILABLE,
          `Blueprint misconfiguration: approval_gate_cap for '${body.repo}' is `
            + `${blueprintCap}; must be between ${APPROVAL_GATE_CAP_MIN} and `
            + `${APPROVAL_GATE_CAP_MAX}. Ask the platform admin to re-deploy the blueprint.`,
          requestId,
        );
      }
      resolvedApprovalGateCap = blueprintCap;
      capFromBlueprint = true;
    }
  }

  // A pr_* workflow resolves an existing PR rather than opening a new branch.
  const isPrTask = workflow.requiredInputs.allOf?.includes('pr_number') ?? false;

  // The body is parsed JSON: the checks below read a description as text.
  if (body.task_description != null && typeof body.task_description !== 'string') {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid task_description. Must be a string.', requestId);
  }

  if (!hasTaskSpec(body, workflow.requiredInputs)) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, `The "${resolvedWorkflow.id}" workflow requires ${describeRequiredInputs(workflow.requiredInputs)}.`, requestId);
  }

  // Validate pr_number against the resolved workflow's input contract.
  const prNumberResult = validatePrNumber(body.pr_number);
  if (prNumberResult === null) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid pr_number. Must be a positive integer.', requestId);
  }
  if (isPrTask && prNumberResult === undefined) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, `pr_number is required for the "${resolvedWorkflow.id}" workflow.`, requestId);
  }
  if (!isPrTask && prNumberResult !== undefined) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'pr_number is only allowed for a pull-request workflow (e.g. coding/pr-iteration-v1, coding/pr-review-v1).', requestId);
  }

  // An issue number follows the rule of a pull request number. Hydration puts
  // the stored value into the path of a GitHub request, where a text with dot
  // segments would name another repository.
  const issueNumber = validatePrNumber(body.issue_number);
  if (issueNumber === null) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid issue_number. Must be a positive integer.', requestId);
  }

  if (body.task_description && !isValidTaskDescriptionLength(body.task_description)) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, `task_description exceeds maximum length of ${MAX_TASK_DESCRIPTION_LENGTH} characters.`, requestId);
  }

  const maxTurnsResult = validateMaxTurns(body.max_turns);
  if (maxTurnsResult === null) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid max_turns. Must be an integer between 1 and 500.', requestId);
  }
  // Store only user-explicit max_turns on the task record (undefined when not specified).
  // The effective value is computed at orchestration time using the 3-tier override:
  // platform default < per-repo Blueprint config < per-task user override.
  const userMaxTurns = maxTurnsResult;

  const maxBudgetResult = validateMaxBudgetUsd(body.max_budget_usd);
  if (maxBudgetResult === null) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid max_budget_usd. Must be a number between 0.01 and 100.', requestId);
  }
  const userMaxBudgetUsd = maxBudgetResult;

  // --trace is a strict boolean — reject strings / numbers so a
  // misbehaving client can't accidentally enable it with ``"trace":
  // "false"`` (which would be truthy).
  if (body.trace !== undefined && typeof body.trace !== 'boolean') {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid trace. Must be a boolean.', requestId);
  }
  const userTrace = body.trace === true;

  // Validate attachments
  const attachmentResult = validateAttachmentsOnChannel(body.attachments as unknown[] | undefined, context.channelSource);
  if (!attachmentResult.valid) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR, attachmentResult.error, requestId);
  }
  const validatedAttachments = attachmentResult.parsed;

  // Fail-closed: reject requests with attachments when bucket is not configured
  if (validatedAttachments.length > 0 && (!s3Client || !ATTACHMENTS_BUCKET)) {
    logger.error('Attachments submitted but ATTACHMENTS_BUCKET_NAME is not configured', {
      user_id: context.userId,
      request_id: requestId,
      attachment_count: validatedAttachments.length,
    });
    return errorResponse(503, ErrorCode.INTERNAL_ERROR,
      'Attachment storage is not configured. Please contact your administrator.', requestId);
  }

  // Cedar HITL — validate approval_timeout_s if supplied (§7.3 step 5).
  // maxLifetime-based ceiling clip is applied at orchestrator
  // invocation time; at submit time we only enforce the `[floor, cap]`
  // envelope.
  let approvalTimeoutS: number | undefined;
  if (body.approval_timeout_s !== undefined) {
    if (typeof body.approval_timeout_s !== 'number'
        || !Number.isInteger(body.approval_timeout_s)) {
      return errorResponse(
        400,
        ErrorCode.VALIDATION_ERROR,
        'Invalid approval_timeout_s. Must be an integer.',
        requestId,
      );
    }
    if (body.approval_timeout_s < APPROVAL_TIMEOUT_S_MIN
        || body.approval_timeout_s > APPROVAL_TIMEOUT_S_MAX) {
      return errorResponse(
        400,
        ErrorCode.VALIDATION_ERROR,
        `Invalid approval_timeout_s. Must be between ${APPROVAL_TIMEOUT_S_MIN}s `
          + `and ${APPROVAL_TIMEOUT_S_MAX}s.`,
        requestId,
      );
    }
    approvalTimeoutS = body.approval_timeout_s;
  }

  const microvmSleepAfterS = body.microvm_sleep_after_s === undefined
    ? MICROVM_SLEEP_AFTER_S_DEFAULT : body.microvm_sleep_after_s;
  if (typeof microvmSleepAfterS !== 'number' || !Number.isInteger(microvmSleepAfterS)
    || microvmSleepAfterS < MICROVM_SLEEP_AFTER_S_MIN || microvmSleepAfterS > MICROVM_SLEEP_AFTER_S_MAX) {
    return errorResponse(400, ErrorCode.VALIDATION_ERROR,
      `Invalid microvm_sleep_after_s. Must be an integer between ${MICROVM_SLEEP_AFTER_S_MIN} `
        + `and ${MICROVM_SLEEP_AFTER_S_MAX} seconds (0 disables sleep).`, requestId);
  }

  // Cedar HITL — validate initial_approvals if supplied (§7.3 step 4).
  let initialApprovals: string[] | undefined;
  if (body.initial_approvals !== undefined) {
    if (!Array.isArray(body.initial_approvals)) {
      return errorResponse(
        400,
        ErrorCode.VALIDATION_ERROR,
        'Invalid initial_approvals. Must be an array of scope strings.',
        requestId,
      );
    }
    if (body.initial_approvals.length > INITIAL_APPROVALS_MAX_ENTRIES) {
      return errorResponse(
        400,
        ErrorCode.VALIDATION_ERROR,
        `initial_approvals exceeds ${INITIAL_APPROVALS_MAX_ENTRIES} entries.`,
        requestId,
      );
    }
    const normalized: string[] = [];
    for (const entry of body.initial_approvals) {
      const checked = checkInitialApproval(entry);
      if (!checked.ok) {
        return errorResponse(400, ErrorCode.VALIDATION_ERROR, checked.message, requestId);
      }
      normalized.push(checked.scope);
    }
    initialApprovals = normalized;
  }

  // 2. Check idempotency before budget enforcement or any content-screening
  // spend. A valid replay returns the original task even if its scope has since
  // exhausted a monthly hard stop.
  if (context.idempotencyKey !== undefined && context.idempotencyKey !== null) {
    if (!isValidIdempotencyKey(context.idempotencyKey)) {
      return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Invalid Idempotency-Key format.', requestId);
    }

    // Tasks of several users can carry one key. The caller's own task is replayed;
    // a task of another user refuses the request only when the client chose the key.
    let clientKeyOfAnotherUser = false;
    for (const existingTaskId of await taskIdsWithIdempotencyKey(context.idempotencyKey)) {
      const existingTask = await ddb.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { task_id: existingTaskId },
      }));

      if (existingTask.Item) {
        const existingRecord = existingTask.Item as TaskRecord;
        // The owner is read first: a task of another user is not replayed, so it is
        // passed over whatever else its record lacks. A record that names no user
        // stays with the incomplete ones below (`user_id` is a replay field).
        if (isTaskOfAnotherUser(existingRecord, context.userId)) {
          clientKeyOfAnotherUser = context.idempotencyKeyFromClient === true;
          logger.warn('Idempotency key is carried by a task of another user', {
            idempotency_key: context.idempotencyKey,
            other_task_id: existingRecord.task_id,
            user_id: context.userId,
            key_from_client: clientKeyOfAnotherUser,
            request_id: requestId,
          });
          continue;
        }
        // ``repo`` and ``branch_name`` are intentionally NOT required here: a
        // repo-less workflow persists no repo and an empty
        // ``branch_name`` (it never branches). Both are legitimately falsy on a
        // valid repo-less record, so a falsy check would wrongly reject a valid
        // repo-less replay as "incomplete" (500). Only the true identity/audit
        // fields that every record must carry are required.
        const requiredReplayFields = ['task_id', 'user_id', 'status', 'channel_source', 'created_at', 'updated_at'] as const;
        const missingFields = requiredReplayFields.filter(f => !existingRecord[f]);
        if (missingFields.length > 0) {
          logger.error('Idempotent replay: existing task record is incomplete', {
            task_id: existingRecord.task_id,
            missing_fields: missingFields,
            present_fields: Object.keys(existingTask.Item),
            request_id: requestId,
          });
          return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Failed to retrieve existing task for idempotent replay.', requestId);
        }
        logger.info('Idempotent task submit replay', {
          task_id: existingRecord.task_id,
          user_id: context.userId,
          request_id: requestId,
        });
        return replayResponse(existingRecord, context.channelSource, requestId);
      }
      logger.warn('Idempotency key matched GSI but task record is gone (TTL/deletion race)', {
        idempotency_key: context.idempotencyKey,
        stale_task_id: existingTaskId,
        user_id: context.userId,
        request_id: requestId,
      });
    }
    if (clientKeyOfAnotherUser) {
      return errorResponse(409, ErrorCode.DUPLICATE_TASK, 'A task with this idempotency key already exists.', requestId);
    }
  }

  // 2b. Fleet budget admission runs before Bedrock screening and attachment
  // processing, so an exhausted hard stop bounds rejection-path spend as well
  // as task creation. Headless adapters resolve Cognito groups here; direct API
  // calls pass the token's group claim through TaskCreationContext.
  let budgetAdmission;
  try {
    budgetAdmission = await checkBudgetAdmission(context.userId, context.teamIds);
  } catch (budgetErr) {
    if (
      budgetErr instanceof Error
      && budgetErr.name === 'BudgetScopeLimitError'
    ) {
      logger.warn('Budget admission rejected unsupported team count', {
        user_id: context.userId,
        request_id: requestId,
        error: budgetErr.message,
      });
      return errorResponse(
        400,
        ErrorCode.VALIDATION_ERROR,
        budgetErr.message,
        requestId,
      );
    }
    logger.error('Budget admission check failed closed', {
      user_id: context.userId,
      request_id: requestId,
      error: budgetErr instanceof Error ? budgetErr.message : String(budgetErr),
      metric_type: 'budget_admission_failure',
    });
    return errorResponse(
      503,
      ErrorCode.SERVICE_UNAVAILABLE,
      'Budget admission is temporarily unavailable. Please try again later.',
      requestId,
    );
  }
  if (budgetAdmission.blocked) {
    const blocked = budgetAdmission.blocked;
    logger.warn('Monthly hard-stop budget blocked task admission', {
      user_id: context.userId,
      request_id: requestId,
      scope_type: blocked.scopeType,
      scope_id: blocked.scopeId,
      period: budgetAdmission.period,
      spend_usd: blocked.spendUsd,
      monthly_limit_usd: blocked.monthlyLimitUsd,
      metric_type: 'budget_admission_blocked',
    });
    const owner = blocked.scopeType === 'user'
      ? 'Your monthly budget'
      : `The monthly budget for team '${blocked.scopeId}'`;
    return errorResponse(
      429,
      ErrorCode.BUDGET_EXCEEDED,
      `${owner} is exhausted ($${blocked.spendUsd.toFixed(2)} of `
        + `$${blocked.monthlyLimitUsd.toFixed(2)}). New tasks are disabled until the next UTC month.`,
      requestId,
    );
  }

  // 3. Screen task description with Bedrock Guardrail (fail-closed: unscreened content
  //    must not reach the agent — a Bedrock outage blocks task submissions)
  if (bedrockClient && body.task_description) {
    try {
      const guardrailResult = await bedrockClient.send(new ApplyGuardrailCommand({
        guardrailIdentifier: process.env.GUARDRAIL_ID!,
        guardrailVersion: process.env.GUARDRAIL_VERSION!,
        source: 'INPUT',
        content: [{ text: { text: body.task_description } }],
      }));

      if (guardrailResult.action === 'GUARDRAIL_INTERVENED') {
        logger.warn('Task description blocked by guardrail', { user_id: context.userId, request_id: requestId });
        return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Task description was blocked by content policy.', requestId);
      }
    } catch (guardrailErr) {
      logger.error('Guardrail screening failed (fail-closed)', {
        error: String(guardrailErr),
        user_id: context.userId,
        request_id: requestId,
        metric_type: 'guardrail_screening_failure',
      });
      return errorResponse(503, ErrorCode.INTERNAL_ERROR, 'Content screening is temporarily unavailable. Please try again later.', requestId);
    }
  }

  // Generate task ID early so attachment S3 keys use the correct task ID.
  // A trusted server-side caller (e.g. the Jira webhook processor) may
  // supply the ID so the S3 keys of attachments it uploaded before this call
  // match the eventual task record.
  const taskId = context.taskId ?? ulid();

  // 3b. Process inline attachments: screen (with retry + EXIF strip), upload to S3, build records.
  // Presigned attachments are deferred to confirm-uploads; URL attachments are resolved during hydration.
  const attachmentRecords: AttachmentRecord[] = [];
  const uploadedS3Keys: string[] = [];
  if (validatedAttachments.length > 0 && s3Client && ATTACHMENTS_BUCKET) {
    // Build screening config — fail-closed if guardrail is not configured.
    // Reject inline AND presigned attachments upfront: presigned attachments will
    // need screening in confirm-uploads, so rejecting early prevents the user from
    // wasting time uploading files that can never be screened.
    if (!bedrockClient || !process.env.GUARDRAIL_ID || !process.env.GUARDRAIL_VERSION) {
      const hasScreenable = validatedAttachments.some(a => a.delivery === 'inline' || a.delivery === 'presigned');
      if (hasScreenable) {
        logger.error('Attachment submitted but guardrail is not configured (fail-closed)', {
          request_id: requestId,
          delivery_types: [...new Set(validatedAttachments.map(a => a.delivery))],
        });
        return errorResponse(503, ErrorCode.ATTACHMENT_SCREENING_UNAVAILABLE,
          'Attachment content screening is not configured. Please contact your administrator.', requestId);
      }
    }

    const screeningConfig: ScreeningConfig | undefined = bedrockClient && process.env.GUARDRAIL_ID && process.env.GUARDRAIL_VERSION
      ? { bedrockClient, guardrailId: process.env.GUARDRAIL_ID, guardrailVersion: process.env.GUARDRAIL_VERSION }
      : undefined;

    for (const att of validatedAttachments) {
      if (att.delivery !== 'inline') continue;
      const inlineAtt = att as InlineAttachment;

      // Validate base64 encoding before decode
      if (!isValidBase64(inlineAtt.data)) {
        await cleanupOrphanedAttachments(s3Client, uploadedS3Keys);
        return errorResponse(400, ErrorCode.ATTACHMENT_INVALID_CONTENT,
          `Attachment '${inlineAtt.filename}' has invalid base64 encoding.`, requestId);
      }

      const decoded = Buffer.from(inlineAtt.data, 'base64');
      const attachmentId = ulid();

      // Screen content via Bedrock with retry, EXIF stripping, and format conversion
      let screenResult;
      try {
        const isImage = inlineAtt.type === 'image';
        screenResult = isImage
          ? await screenImage(decoded, inlineAtt.content_type, inlineAtt.filename, screeningConfig!)
          : await screenTextFile(decoded, inlineAtt.content_type, inlineAtt.filename, screeningConfig!);
      } catch (screenErr) {
        await cleanupOrphanedAttachments(s3Client, uploadedS3Keys);
        if (screenErr instanceof AttachmentScreeningError) {
          logger.warn('Attachment screening rejected content', {
            attachment_filename: inlineAtt.filename,
            request_id: requestId,
            error: screenErr.message,
          });
          return errorResponse(400, ErrorCode.ATTACHMENT_INVALID_CONTENT, screenErr.message, requestId);
        }
        logger.error('Attachment screening failed (fail-closed)', {
          error: screenErr instanceof Error ? screenErr.message : String(screenErr),
          attachment_filename: inlineAtt.filename,
          request_id: requestId,
          metric_type: 'attachment_screening_failure',
        });
        return errorResponse(503, ErrorCode.ATTACHMENT_SCREENING_UNAVAILABLE,
          'Attachment content screening is temporarily unavailable. Please try again later.', requestId);
      }

      if (screenResult.screening.status === 'blocked') {
        await cleanupOrphanedAttachments(s3Client, uploadedS3Keys);
        const categories = screenResult.screening.categories.join(', ');
        return errorResponse(400, ErrorCode.ATTACHMENT_BLOCKED,
          `Attachment '${inlineAtt.filename}' was blocked by content policy (${categories}).`, requestId);
      }

      // Upload cleaned content to S3 (images are EXIF-stripped and re-encoded)
      const s3Key = `${ATTACHMENT_OBJECT_KEY_PREFIX}${context.userId}/${taskId}/${attachmentId}/${inlineAtt.filename}`;
      let putResult;
      try {
        putResult = await s3Client.send(new PutObjectCommand({
          Bucket: ATTACHMENTS_BUCKET,
          Key: s3Key,
          Body: screenResult.content,
          ContentType: inlineAtt.content_type,
        }));
      } catch (s3Err) {
        await cleanupOrphanedAttachments(s3Client, uploadedS3Keys);
        logger.error('S3 upload failed for attachment', {
          error: s3Err instanceof Error ? s3Err.message : String(s3Err),
          attachment_filename: inlineAtt.filename,
          s3_key: s3Key,
          request_id: requestId,
          metric_type: 'attachment_upload_failure',
        });
        return errorResponse(500, ErrorCode.INTERNAL_ERROR,
          `Failed to store attachment '${inlineAtt.filename}'. Please try again.`, requestId);
      }

      uploadedS3Keys.push(s3Key);

      // Estimate image token cost (best-effort, non-blocking)
      const tokenEstimate = inlineAtt.type === 'image'
        ? estimateImageTokensFromBuffer(screenResult.content, inlineAtt.content_type)
        : undefined;

      attachmentRecords.push(createAttachmentRecord({
        attachment_id: attachmentId,
        type: inlineAtt.type,
        content_type: inlineAtt.content_type,
        filename: inlineAtt.filename,
        s3_key: s3Key,
        s3_version_id: putResult.VersionId ?? 'unversioned',
        size_bytes: screenResult.content.length,
        screening: { status: 'passed', screened_at: new Date().toISOString() },
        checksum_sha256: screenResult.checksum,
        ...(tokenEstimate !== undefined && { token_estimate: tokenEstimate }),
      }));
    }

    // URL attachments: store as pending records — resolved during hydration
    // (resolveUrlAttachments in orchestrator fetches, screens, and uploads to S3).
    for (const att of validatedAttachments) {
      if (att.delivery !== 'url_fetch') continue;
      attachmentRecords.push(createAttachmentRecord({
        attachment_id: ulid(),
        type: att.type,
        content_type: att.content_type,
        filename: att.filename,
        source_url: att.url,
        screening: { status: 'pending' },
      }));
    }

    // Presigned upload attachments get pending records (confirmed via confirm-uploads endpoint)
    // Generate presigned POST policies so the client can upload directly to S3.
    for (const att of validatedAttachments) {
      if (att.delivery !== 'presigned') continue;
      const presignedAtt = att as PresignedAttachment;
      const attachmentId = ulid();

      attachmentRecords.push(createAttachmentRecord({
        attachment_id: attachmentId,
        type: presignedAtt.type,
        content_type: presignedAtt.content_type,
        filename: presignedAtt.filename,
        screening: { status: 'pending' },
      }));
    }
  }

  // Pre-screened attachments: records a trusted server-side caller already
  // downloaded, screened (passed), and uploaded to S3 — e.g. Jira `media`
  // attachments fetched authenticated by the webhook processor. They
  // bypass the wire `Attachment` path, so they are merged verbatim and never
  // re-screened. Fail closed on a caller contract violation: a non-`passed`
  // record must never reach the agent.
  if (context.preScreenedAttachments && context.preScreenedAttachments.length > 0) {
    for (const rec of context.preScreenedAttachments) {
      if (rec.screening.status !== 'passed') {
        logger.error('Pre-screened attachment is not in passed state (fail-closed)', {
          attachment_filename: rec.filename,
          screening_status: rec.screening.status,
          request_id: requestId,
          metric_type: 'prescreened_attachment_invalid',
        });
        // Roll back any inline uploads this call made (empty on the Jira
        // webhook path, which supplies no wire attachments) before failing.
        if (s3Client) await cleanupOrphanedAttachments(s3Client, uploadedS3Keys);
        return errorResponse(500, ErrorCode.INTERNAL_ERROR,
          'A pre-screened attachment was not in a passed state.', requestId);
      }
    }
    attachmentRecords.push(...context.preScreenedAttachments);
  }

  // Aggregate size ceiling ACROSS sources (review): each source enforces its own
  // subtotal (wire inline, the URL resolver per-URL, the Linear batch's own total),
  // but nothing summed the MERGED set — so N sources could each pass their own
  // check and jointly blow past the task-wide cap (e.g. 5×10 MB public images +
  // 5×10 MB Linear files ≈ 100 MB under a 50 MB limit). Sum every record whose
  // size is known NOW (inline + pre-screened; presigned uploads are still `pending`
  // and are bounded separately at confirm-uploads time) and fail closed.
  const knownTotalBytes = attachmentRecords.reduce(
    (sum, r) => sum + (typeof (r as { size_bytes?: number }).size_bytes === 'number' ? (r as { size_bytes: number }).size_bytes : 0),
    0,
  );
  if (knownTotalBytes > MAX_TOTAL_ATTACHMENT_SIZE_BYTES) {
    logger.warn('Combined attachment size exceeds the task-wide limit (fail-closed)', {
      total_bytes: knownTotalBytes,
      limit_bytes: MAX_TOTAL_ATTACHMENT_SIZE_BYTES,
      attachment_count: attachmentRecords.length,
      request_id: requestId,
      metric_type: 'attachment_total_size_exceeded',
    });
    // Don't orphan any inline uploads this call made before rejecting.
    if (s3Client) await cleanupOrphanedAttachments(s3Client, uploadedS3Keys);
    return errorResponse(
      400, ErrorCode.VALIDATION_ERROR,
      `Combined attachment size exceeds the ${MAX_TOTAL_ATTACHMENT_SIZE_BYTES}-byte task limit.`,
      requestId,
    );
  }

  // 4. Generate identifiers and timestamps
  const now = new Date().toISOString();
  // A task with no repo never clones, branches, or opens a PR (the agent prompt
  // forbids it), so a bgagent/<id>/... branch name is misleading noise. Key off
  // the actual absence of a repo, NOT workflow.requiresRepo — a repo-OPTIONAL
  // workflow that WAS given a repo runs the repo-bound path and still gets a
  // branch. PR tasks resolve their real branch later; other repo-bound tasks
  // get the generated working-branch name.
  const branchName = !body.repo
    ? ''
    : isPrTask
      ? 'pending:pr_resolution'
      : generateBranchName(taskId, body.task_description ?? body.repo);

  // Determine initial status: PENDING_UPLOADS if any presigned attachments need uploading,
  // otherwise SUBMITTED (inline/url/no attachments go straight to the pipeline).
  const hasPresignedAttachments = validatedAttachments.some(a => a.delivery === 'presigned');
  const initialStatus = hasPresignedAttachments ? TaskStatus.PENDING_UPLOADS : TaskStatus.SUBMITTED;

  // 5. Build task record
  const taskRecord: TaskRecord = {
    task_id: taskId,
    user_id: context.userId,
    ...(budgetAdmission.teamIds.length > 0 && { team_ids: budgetAdmission.teamIds }),
    status: initialStatus,
    ...(body.repo ? { repo: body.repo } : {}),
    ...(issueNumber !== undefined && { issue_number: issueNumber }),
    ...(body.workflow_ref !== undefined && { workflow_ref: body.workflow_ref }),
    resolved_workflow: resolvedWorkflow,
    ...(prNumberResult !== undefined && { pr_number: prNumberResult }),
    ...(body.task_description !== undefined && { task_description: body.task_description }),
    branch_name: branchName,
    ...(userMaxTurns !== undefined && { max_turns: userMaxTurns }),
    ...(userMaxBudgetUsd !== undefined && { max_budget_usd: userMaxBudgetUsd }),
    ...(userTrace && { trace: true }),
    ...(context.idempotencyKey && { idempotency_key: context.idempotencyKey }),
    channel_source: context.channelSource,
    channel_metadata: context.channelMetadata,
    // Hoist linear_issue_id to the top level so the sparse
    // LinearIssueIndex GSI can resolve an issue → its newest task + PR (a GSI
    // cannot key off the nested channel_metadata map). Linear-origin only.
    ...(context.channelMetadata?.linear_issue_id && {
      linear_issue_id: context.channelMetadata.linear_issue_id,
    }),
    // DynamoDB GSIs cannot key on nested map values. Hoist the tenant-scoped
    // Jira issue identity so JiraIssueIndex can resolve comment triggers back
    // to the newest PR-producing task.
    ...(context.channelSource === 'jira'
      && context.channelMetadata?.jira_cloud_id
      && context.channelMetadata?.jira_issue_key
      && {
        jira_issue_identity:
          `${context.channelMetadata.jira_cloud_id}#${context.channelMetadata.jira_issue_key}`,
      }),
    ...(attachmentRecords.length > 0 && { attachments: attachmentRecords }),
    status_created_at: `${initialStatus}#${now}`,
    created_at: now,
    updated_at: now,
    // Cedar HITL extensions (§10.2). Only written when the submit
    // payload supplied them; ``approval_timeout_s`` defaults to the
    // engine default at agent runtime when absent here.
    ...(approvalTimeoutS !== undefined && { approval_timeout_s: approvalTimeoutS }),
    // Capture the default so future deployments cannot change this task's preference.
    microvm_sleep_after_s: microvmSleepAfterS,
    ...(initialApprovals !== undefined && { initial_approvals: initialApprovals }),
    // Persisted counter the stranded-approval reconciler + agent
    // counter both read (§13.6). Seeded to 0 at task-create time.
    approval_gate_count: 0,
    // Cedar HITL (§4 step 5, decision #13): per-task cap captured at
    // submit-time. Blueprint override wins when within bounds; otherwise
    // platform default of 50. Persisted so a container restart or a
    // mid-task blueprint edit cannot shift the cap beneath the task.
    approval_gate_cap: resolvedApprovalGateCap,
  };

  // 6. Write task record
  await ddb.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: taskRecord,
    ConditionExpression: 'attribute_not_exists(task_id)',
  }));

  // 7. Write task_created event (best-effort — event loss is acceptable,
  //    task record is the source of truth)
  try {
    await ddb.send(new PutCommand({
      TableName: EVENTS_TABLE_NAME,
      Item: {
        task_id: taskId,
        event_id: ulid(),
        event_type: 'task_created',
        timestamp: now,
        ttl: computeTtlEpoch(TASK_RETENTION_DAYS),
        metadata: {
          repo: body.repo ?? null,
          issue_number: issueNumber ?? null,
          channel_source: context.channelSource,
        },
      },
    }));
  } catch (eventErr) {
    logger.error('Failed to write task_created event — task was created successfully', {
      task_id: taskId,
      error: String(eventErr),
      request_id: requestId,
    });
  }

  logger.info('Task created', {
    task_id: taskId,
    user_id: context.userId,
    repo: body.repo,
    channel_source: context.channelSource,
    request_id: requestId,
    // Chunk 7b: surface the resolved cap + its source so operators can
    // detect a broken blueprint-plumbing deploy (all four fallback
    // layers in the resolution cascade converge here). ``source`` is
    // "blueprint" when the blueprint explicitly configured the value,
    // "platform_default" when it fell through to 50.
    approval_gate_cap: resolvedApprovalGateCap,
    approval_gate_cap_source: capFromBlueprint ? 'blueprint' : 'platform_default',
  });

  // 8. Async-invoke the orchestrator (fire-and-forget).
  // Skip for PENDING_UPLOADS — the orchestrator is invoked from confirm-uploads
  // once all attachments are uploaded and screened.
  if (initialStatus === TaskStatus.SUBMITTED && lambdaClient && process.env.ORCHESTRATOR_FUNCTION_ARN) {
    try {
      await lambdaClient.send(new InvokeCommand({
        FunctionName: process.env.ORCHESTRATOR_FUNCTION_ARN,
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(JSON.stringify({ task_id: taskId })),
      }));
      logger.info('Orchestrator invoked', {
        event: 'task.admitted.orchestrator_invoked',
        task_id: taskId,
        request_id: requestId,
      });
    } catch (orchErr) {
      logger.error('Failed to invoke orchestrator', {
        event: 'task.admitted.orchestrator_invoke_failed',
        error: String(orchErr),
        task_id: taskId,
      });
    }
  }

  // 9. Return created task
  if (hasPresignedAttachments && s3Client && ATTACHMENTS_BUCKET) {
    // Generate presigned POST policies for presigned attachments
    let uploadInstructions: AttachmentUploadInstruction[];
    try {
      uploadInstructions = await generateUploadInstructions(taskRecord, s3Client);
    } catch (presignErr) {
      logger.error('Failed to generate presigned upload instructions — transitioning task to FAILED', {
        task_id: taskId,
        error: presignErr instanceof Error ? presignErr.message : String(presignErr),
        request_id: requestId,
        metric_type: 'presigned_post_generation_failure',
      });
      // Transition task to FAILED so it doesn't remain orphaned in PENDING_UPLOADS
      try {
        const failedAt = new Date().toISOString();
        await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { task_id: taskId },
          UpdateExpression: 'SET #s = :failed, error_message = :err, updated_at = :now, completed_at = :now, status_created_at = :sca, #ttl = :ttl',
          ExpressionAttributeNames: { '#s': 'status', '#ttl': 'ttl' },
          ExpressionAttributeValues: {
            ':failed': TaskStatus.FAILED,
            ':err': 'Failed to generate upload instructions. Please try again.',
            ':now': failedAt,
            ':sca': `${TaskStatus.FAILED}#${failedAt}`,
            ':ttl': computeTtlEpoch(TASK_RETENTION_DAYS),
          },
        }));
      } catch (cleanupErr) {
        logger.error('Failed to transition orphaned task to FAILED', {
          task_id: taskId,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }
      return errorResponse(500, ErrorCode.INTERNAL_ERROR,
        'Failed to generate upload instructions. Please try again.', requestId);
    }
    const taskExpiresAt = new Date(Date.now() + PENDING_UPLOAD_EXPIRY_MINUTES * 60 * 1000).toISOString();
    return successResponse(202, {
      ...toTaskDetail(taskRecord),
      upload_instructions: uploadInstructions,
      task_expires_at: taskExpiresAt,
    } satisfies CreateTaskResponse, requestId);
  }

  return successResponse(201, toTaskDetail(taskRecord), requestId);
}

/**
 * Check one entry of initial_approvals (§7.3 step 4).
 * @param entry - the entry as the request body holds it.
 * @returns the parsed scope, or the message of the 400 that refuses the entry.
 */
function checkInitialApproval(entry: unknown): { ok: true; scope: string } | { ok: false; message: string } {
  const parseResult = parseApprovalScope(String(entry));
  if (!parseResult.ok) {
    return { ok: false, message: `Invalid initial_approvals entry "${String(entry)}": ${parseResult.message}.` };
  }
  // These three stand for the call that is waiting for a decision. Before
  // the task starts there is none: the agent cannot seed its allowlist
  // from them, and the task would fail when the agent starts.
  if (['this_call', 'tool_type_session', 'tool_group_session'].includes(parseResult.scope)) {
    return {
      ok: false,
      message: `Invalid initial_approvals entry "${parseResult.scope}": it stands for a call that is `
        + 'waiting for approval, so it cannot be granted in advance. '
        + 'Name the tool or the group, for example "tool_type:Bash".',
    };
  }
  // Degenerate-pattern guard for bash_pattern:/write_path: scopes
  // (§7.4). Rejecting at submit is kinder than silently letting a
  // degenerate pattern through and having it match every tool call.
  if (
    parseResult.scope.startsWith('bash_pattern:')
    || parseResult.scope.startsWith('write_path:')
  ) {
    // Take everything after the first colon — the value itself may
    // contain colons (e.g. ``bash_pattern:git log --format=%h:%s``), so a
    // ``split(':', 2)`` would truncate it and could turn a legitimate
    // pattern into a degenerate-looking fragment, producing a spurious 400.
    const value = parseResult.scope.slice(parseResult.scope.indexOf(':') + 1);
    if (isDegeneratePattern(value)) {
      return {
        ok: false,
        message: `Invalid initial_approvals entry "${parseResult.scope}": `
          + 'pattern is too broad. Use a more specific pattern, or '
          + '"all_session" if you intend to allow everything.',
      };
    }
  }
  return { ok: true, scope: parseResult.scope };
}

/** Auto-cancel window for tasks awaiting presigned uploads (minutes). */
const PENDING_UPLOAD_EXPIRY_MINUTES = 30;

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Base64 encodes 3 bytes into 4 characters — length must be a multiple of this. */
const BASE64_GROUP_SIZE = 4;

/** Validate that a string is well-formed base64. */
function isValidBase64(data: string): boolean {
  if (data.length === 0) return false;
  if (data.length % BASE64_GROUP_SIZE !== 0) return false;
  return BASE64_PATTERN.test(data);
}

/**
 * validateAttachments, for the channel of the request. An upload is confirmed on the
 * API, so the other channels refuse an attachment that the client would upload.
 * The 8 KB of the message is the WAF's: on `/v1/webhooks/tasks` its rule
 * SizeRestrictions_BODY blocks a larger body before this function runs (constructs/task-api.ts).
 */
function validateAttachmentsOnChannel(attachments: unknown[] | undefined, channelSource: ChannelSource): AttachmentValidationResult {
  const result = validateAttachments(attachments);
  if (!result.valid || channelSource === 'api') return result;
  const upload = result.parsed.findIndex(a => a.delivery === 'presigned');
  if (upload === -1) return result;
  return {
    valid: false,
    error: `attachments[${upload}]: presigned upload is available on POST /v1/tasks only. On this channel send the content `
      + "as an attachment of type 'url', or as inline data in a request body of at most 8 KB.",
  };
}

/** Presigned POST policy expiry: 10 minutes. */
const PRESIGNED_POST_EXPIRY_SECONDS = 600;

/**
 * Answer a replayed Idempotency-Key with the task as it is now. A task that still
 * waits for its uploads comes with new upload instructions: the answer to the
 * creating request held the only copy, and a client that sends the request again
 * after a failed upload or confirmation cannot finish the task without them.
 * Only a replay on the API gets them: no other channel takes or confirms an upload.
 */
async function replayResponse(record: TaskRecord, channelSource: ChannelSource, requestId: string): Promise<APIGatewayProxyResult> {
  let detail: CreateTaskResponse = toTaskDetail(record);
  if (record.status === TaskStatus.PENDING_UPLOADS && channelSource === 'api' && s3Client) {
    detail = {
      ...detail,
      upload_instructions: await generateUploadInstructions(record, s3Client),
      // The cleanup counts from the creation of the task, not from this answer.
      task_expires_at: new Date(Date.parse(record.created_at) + PENDING_UPLOAD_EXPIRY_MINUTES * 60 * 1000).toISOString(),
    };
  }
  return successResponse(200, detail, requestId, { 'Idempotent-Replay': 'true' });
}

/**
 * Generate presigned POST upload instructions for the uploads a task waits for:
 * its pending attachment records that are not fetched from a URL.
 */
async function generateUploadInstructions(
  taskRecord: TaskRecord,
  client: S3Client,
): Promise<AttachmentUploadInstruction[]> {
  const instructions: AttachmentUploadInstruction[] = [];
  const presignedRecords = taskRecord.attachments?.filter(a => a.screening.status === 'pending' && !a.source_url) ?? [];

  for (const record of presignedRecords) {
    const s3Key = `${ATTACHMENT_OBJECT_KEY_PREFIX}${taskRecord.user_id}/${taskRecord.task_id}/${record.attachment_id}/${record.filename}`;
    // Type assertion: @aws-sdk/s3-presigned-post bundles a nested @aws-sdk/client-s3
    // with divergent @smithy/types declarations. The runtime is compatible; only the
    // type declarations conflict. Cast to `any` at the boundary.
    const { url, fields } = await createPresignedPost(client as any, {
      Bucket: ATTACHMENTS_BUCKET!,
      Key: s3Key,
      Conditions: [
        ['content-length-range', 1, MAX_ATTACHMENT_SIZE_BYTES],
        ['eq', '$Content-Type', record.content_type],
      ],
      Fields: {
        'Content-Type': record.content_type,
      },
      Expires: PRESIGNED_POST_EXPIRY_SECONDS,
    });

    const expiresAt = new Date(Date.now() + PRESIGNED_POST_EXPIRY_SECONDS * 1000).toISOString();
    instructions.push({
      attachment_id: record.attachment_id,
      filename: record.filename,
      upload_url: url,
      upload_fields: fields,
      upload_expires_at: expiresAt,
    });
  }

  return instructions;
}

/**
 * Clean up S3 objects from a partially-failed inline upload.
 * Best-effort — the 90-day lifecycle is the safety net if cleanup fails.
 */
async function cleanupOrphanedAttachments(client: S3Client, keys: string[]): Promise<void> {
  if (keys.length === 0 || !ATTACHMENTS_BUCKET) return;
  try {
    const result = await client.send(new DeleteObjectsCommand({
      Bucket: ATTACHMENTS_BUCKET,
      Delete: { Objects: keys.map(Key => ({ Key })) },
    }));
    if (result.Errors && result.Errors.length > 0) {
      logger.error('Partial cleanup failure — some orphaned objects remain', {
        failedKeys: result.Errors.map(e => e.Key),
        errorCodes: result.Errors.map(e => e.Code),
      });
    }
  } catch (err) {
    logger.error('Cleanup failed entirely — all objects orphaned (90-day lifecycle is safety net)', {
      keys,
      error: String(err),
    });
  }
}
