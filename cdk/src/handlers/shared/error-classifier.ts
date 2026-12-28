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

import { LAMBDA_MICROVM_SUPPORTED_REGIONS } from './microvm-regions';

/**
 * Error categories for runtime task errors.
 */
export const ErrorCategory = {
  AUTH: 'auth',
  NETWORK: 'network',
  CONCURRENCY: 'concurrency',
  COMPUTE: 'compute',
  AGENT: 'agent',
  GUARDRAIL: 'guardrail',
  CONFIG: 'config',
  TIMEOUT: 'timeout',
  // Environmental blocker: agent could not progress for a missing
  // secret, egress denial, unreachable dependency, or fail-closed policy
  // engine error. Distinct from AUTH/CONFIG so operators can spot the
  // typed, self-diagnosed faults the platform names precisely.
  BLOCKED: 'blocked',
  UNKNOWN: 'unknown',
} as const;

export type ErrorCategoryType = (typeof ErrorCategory)[keyof typeof ErrorCategory];

/** A start was sent, but its response does not establish whether AWS created a VM. */
export class MicrovmStartUncertainError extends Error {
  override name = 'MicrovmStartUncertainError';
}

/**
 * WHO should act, and whether retrying the SAME request can help — the axis a
 * channel reader needs to answer "just retry, or tell my admin?". Distinct from
 * ``category`` (which names WHAT broke) and from ``retryable`` (a plain boolean
 * that conflates "self-heals on retry" with "you must change something first"):
 *   - ``transient`` — an infrastructure/service HICCUP that usually clears itself:
 *     a retry of the identical request is the right move (ECS deploy-race, ENI
 *     delay, network blip, Bedrock throttle/5xx, concurrency cap). The platform
 *     may auto-retry these once at session-start; the user just retries otherwise.
 *   - ``service`` — a real PLATFORM/CONFIG fault an operator owns: retrying the
 *     same request won't change the outcome until an admin fixes the setup (bad
 *     token/scopes, model not enabled, quota, blueprint misconfig).
 *   - ``user`` — the REQUEST or the code is the thing to change: the build/tests
 *     failed, content was blocked, the repo/PR wasn't found, max turns/budget hit.
 * Every classification carries exactly one. Guidance copy is derived from this.
 */
export const ErrorClass = {
  TRANSIENT: 'transient',
  SERVICE: 'service',
  USER: 'user',
} as const;

type ErrorClassType = (typeof ErrorClass)[keyof typeof ErrorClass];

/**
 * Structured classification of a task error.
 */
export interface ErrorClassification {
  readonly category: ErrorCategoryType;
  readonly title: string;
  readonly description: string;
  readonly remedy: string;
  readonly retryable: boolean;
  /**
   * transient (self-heals on retry) vs service (admin must fix) vs user (change
   * the request/code). Drives {@link retryGuidance} and the session-start
   * auto-retry. Optional so older/hand-built classifications still type-check;
   * absent ⇒ treated as ``user`` (safest: don't promise a retry works, don't
   * auto-retry). New PATTERNS should always set it.
   */
  readonly errorClass?: ErrorClassType;
}

interface ErrorPattern {
  readonly pattern: RegExp;
  readonly exclude?: RegExp;
  readonly classification: ErrorClassification;
}

/** Stable codes written by the orchestrator; diagnostic text cannot override them. */
const MICROVM_TERMINAL_CLASSIFICATIONS: Readonly<Record<string, ErrorClassification>> = {
  MICROVM_RESUME_HOOK_FAILED: {
    category: ErrorCategory.COMPUTE,
    title: 'The MicroVM could not wake after being paused',
    description:
        'AWS could not complete the worker’s wake hook. An accepted wake request does not mean the worker resumed. The task may already have made changes before it paused.',
    remedy:
        'An ABCA admin should inspect the task ID and MicroVM ID in the coordinator and approval API logs, including the AWS request ID, '
        + 'then check microvm_hook_started, microvm_hook_stage_failed and microvm_hook_finished in /aws/lambda-microvms/<image-name>. '
        + 'A transport error can occur before any guest hook log. The service’s "connection was refused" wording alone does not establish that the listener was closed. '
        + 'Check saved task progress and cleanup before starting a replacement task; retrying alone is not a verified fix.',
    retryable: false,
    errorClass: ErrorClass.SERVICE,
  },
  MICROVM_RUN_HOOK_REJECTED: {
    category: ErrorCategory.CONFIG,
    title: 'The MicroVM rejected its own run payload',
    description:
        'The agent\'s /run hook rejected the request with an HTTP 4xx response before reporting a task result. Common causes are a malformed payload, invalid platform configuration, or mismatched orchestrator and image versions.',
    remedy:
        'Retrying as-is will not help — the guest will reject the identical payload again. '
        + 'Read the agent\'s structured response in the MicroVM log group (/aws/lambda-microvms/<image-name>) for the MICROVM_RUN_* code and any missing environment variables. '
        + 'MICROVM_RUN_PLATFORM_CONFIG_INCOMPLETE means the orchestrator predates the platform_config contract — an admin should redeploy the stack so the orchestrator and image versions match.',
    retryable: false,
    errorClass: ErrorClass.SERVICE,
  },
  MICROVM_SUBSTRATE_TERMINATED: {
    category: ErrorCategory.COMPUTE,
    title: 'The MicroVM stopped before the agent reported a result',
    description:
        'The MicroVM ended before the agent reported a task result. Any explanation supplied by AWS is preserved in the original error message for diagnosis.',
    remedy:
        'This is a compute-substrate fault, not a problem with your request — reply here to try again. '
        + 'If the message names a lifecycle-hook HTTP status, check that named hook in the MicroVM log group for its structured diagnostic code. '
        + 'Otherwise check the MicroVM logs for the session and whether the task is exceeding the 8-hour session cap; '
        + 'a long-running repo may belong on --compute-type ecs.',
    retryable: true,
    errorClass: ErrorClass.TRANSIENT,
  },
};
const MICROVM_TERMINAL_PREFIX = 'MicroVM substrate terminated before the agent wrote a terminal status: ';
const MICROVM_RUN_HOOK_4XX = /^Run lifecycle hook returned HTTP status 4\d{2}(?:\.|$)/i;
const MICROVM_RESUME_HOOK_FAILURE = /^Resume lifecycle hook (?:failed|timed out|connection was refused|returned HTTP status [45]\d{2})(?:\.|$)/i;

function microvmTerminalCode(stateReason?: string): string {
  if (stateReason && MICROVM_RUN_HOOK_4XX.test(stateReason)) return 'MICROVM_RUN_HOOK_REJECTED';
  if (stateReason && MICROVM_RESUME_HOOK_FAILURE.test(stateReason)) return 'MICROVM_RESUME_HOOK_FAILED';
  return 'MICROVM_SUBSTRATE_TERMINATED';
}

/**
 * Preserve the service reason for diagnosis, independently of the persisted code.
 * GetMicrovm exposes hook status only in stateReason. Recognize observed service
 * message shapes at this boundary; unknown wording stays a generic terminal failure.
 * The strategy itself continues to report state without applying health policy.
 */
export function formatMicrovmTerminalFailure(detail: string, stateReason?: string): string {
  const code = microvmTerminalCode(stateReason);
  const reason = stateReason ? ` (${stateReason})` : '';
  return `${code}: ${MICROVM_TERMINAL_PREFIX}${detail}${reason}`;
}

/** Classify persisted MicroVM terminal failures, including records without a code. */
export function classifyMicrovmTerminalFailure(errorMessage?: string | null): ErrorClassification | null {
  if (!errorMessage) return null;
  const code = /^(MICROVM_RUN_HOOK_REJECTED|MICROVM_RESUME_HOOK_FAILED|MICROVM_SUBSTRATE_TERMINATED): /.exec(errorMessage)?.[1];
  if (code) return MICROVM_TERMINAL_CLASSIFICATIONS[code];
  if (MICROVM_RUN_HOOK_4XX.test(errorMessage)) return MICROVM_TERMINAL_CLASSIFICATIONS.MICROVM_RUN_HOOK_REJECTED;
  if (MICROVM_RESUME_HOOK_FAILURE.test(errorMessage)) return MICROVM_TERMINAL_CLASSIFICATIONS.MICROVM_RESUME_HOOK_FAILED;

  // Old records have only the descriptive prefix. Do not let other words in
  // their service reason override the known terminal failure.
  if (errorMessage.startsWith(MICROVM_TERMINAL_PREFIX)) {
    const reason = errorMessage.slice(errorMessage.indexOf(' (') + 2).replace(/\)$/, '');
    return MICROVM_TERMINAL_CLASSIFICATIONS[microvmTerminalCode(reason)];
  }
  return null;
}

const PATTERNS: readonly ErrorPattern[] = [
  {
    // The supervisor persists this reason for a permanent read failure or after
    // exhausting its bounded retry count. Neither outcome establishes whether
    // the retained worker was healthy or whether cleanup has completed.
    pattern: /^MicroVM supervisor: substrate-read-failed(?:-repeatedly)?$/,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'The MicroVM status could not be checked',
      description: 'ABCA ended the task after its required worker-state checks failed.',
      remedy:
        'An ABCA admin should find microvm_supervisor_request_failed in the coordinator logs using the task ID and MicroVM ID. '
        + 'Check stage, error_type and any AWS request ID. Confirm worker termination and review saved task progress before starting a replacement task.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    pattern: /MICROVM_START_(?:OUTCOME_UNKNOWN|INPUT_CHANGED|STATE_INVALID|TASK_CLOSED|RECEIPT_SAVE_FAILED):/,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'The MicroVM start requires reconciliation',
      description: 'The platform cannot safely issue another start for this task.',
      remedy: 'An admin should inspect the task\'s saved MicroVM start receipt and any recorded computer ID before submitting another task. An unknown start may still have created a MicroVM; do not assume that a missing response means it failed.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  // --- Auth ---
  {
    pattern: /INSUFFICIENT_GITHUB_REPO_PERMISSIONS/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'Insufficient GitHub permissions',
      description: 'The GitHub token does not have the required permissions for this repository.',
      remedy: 'Verify the PAT has Contents (Read and write), Pull requests (Read and write), and Issues (Read) scopes for this repo. See the developer guide.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    pattern: /REPO_NOT_FOUND_OR_NO_ACCESS/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'Repository not found or inaccessible',
      description: 'The GitHub token cannot access the target repository. It may not exist or the token lacks visibility.',
      remedy: 'Check that the repository name is correct and the configured PAT has access to it.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    pattern: /PR_NOT_FOUND_OR_CLOSED/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'Pull request not found or closed',
      description: 'The specified pull request does not exist or has already been closed.',
      remedy: 'Verify the PR number is correct and the PR is still open.',
      retryable: false,
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /PR_FROM_FORK/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'Pull request from a fork',
      description: 'The pull request comes from a fork: its branch is in another repository, where the agent cannot check it out or push to it.',
      remedy: 'Open the pull request from a branch of the repository itself (push the branch there first), then submit the task for that pull request.',
      retryable: false,
      errorClass: ErrorClass.USER,
    },
  },
  {
    // The agent's push preflight (agent/src/repo.py): SAML SSO or an IP allow list
    // blocks the token, which scopes would not fix.
    pattern: /GitHub organization policy blocks pushes to/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'GitHub organization policy blocks the token',
      description: 'The organization that owns the repository enforces SAML single sign-on or an IP allow list, and the GitHub token does not satisfy it.',
      remedy: 'Do what the error detail names: authorize the token for the organization\'s SAML single sign-on, or add the agent\'s egress IP addresses to the organization\'s IP allow list. Then resubmit.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    // The agent's push preflight: no token change makes an archived repository writable.
    pattern: /is archived on GitHub, so it is read-only/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'Repository is archived',
      description: 'The repository is archived on GitHub, so nothing can be pushed to it.',
      remedy: 'Unarchive the repository on GitHub, or submit the task against another repository.',
      retryable: false,
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /Token cannot (push to|interact with pull requests on)/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'Insufficient GitHub token scopes',
      description: 'The GitHub token is missing required scopes for the requested operation.',
      remedy: 'Update the PAT with Contents (Read and write), Pull requests (Read and write), and Issues (Read) scopes.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    // GitHub was reached and refused the credential: the stored token is
    // invalid, expired or revoked.
    //
    // ORDERING: this entry MUST stay ABOVE `GITHUB_UNREACHABLE`. Pre-flight
    // files every non-2xx answer of its reachability probe under that reason, so
    // the 401 arrives in the same message and would read as a network outage
    // that a retry clears.
    pattern: /GitHub API returned HTTP 401/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'GitHub token rejected',
      description: 'GitHub answered 401 during pre-flight checks: the configured token is invalid, expired or revoked.',
      remedy: 'Store a valid token (bgagent github set-token, with --repo <owner/repo> when the repository has its own token secret), then resubmit the task.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },

  // --- Network ---
  {
    pattern: /GITHUB_UNREACHABLE/i,
    classification: {
      category: ErrorCategory.NETWORK,
      title: 'GitHub API unreachable',
      description: 'Could not reach the GitHub API during pre-flight checks.',
      remedy: 'Check network connectivity and DNS Firewall rules. GitHub may be experiencing an outage.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /GitHub API returned HTTP [45]\d{2}/i,
    classification: {
      category: ErrorCategory.NETWORK,
      title: 'GitHub API error',
      description: 'The GitHub API returned an error response during pre-flight checks.',
      remedy: 'Check the HTTP status code in the error detail. Retry if transient (5xx), or fix credentials if 401/403.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    // The agent resumed its session with backoff (agent/src/model_retry.py) and the
    // model API still failed, or a raw Bedrock 5xx / overload surfaced on its own
    // ("API Error: The system encountered an unexpected error during processing").
    pattern: /Temporary model API error|unexpected error during processing|ModelStreamErrorException|API Error: 5\d\d|\boverloaded(?:_error)?\b/i,
    classification: {
      category: ErrorCategory.NETWORK,
      title: 'Temporary model error',
      description: 'The model API kept returning a temporary error, even after the agent retried with backoff. Work committed so far is kept on the task branch.',
      remedy: 'Retry the task; this usually clears within minutes.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },

  // --- Concurrency ---
  {
    pattern: /concurrency limit/i,
    classification: {
      category: ErrorCategory.CONCURRENCY,
      title: 'Concurrency limit reached',
      description: 'The maximum number of concurrent tasks for this user has been reached.',
      remedy: 'Wait for an active task to complete, cancel a running task, or ask an admin to increase the limit.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },

  // --- Compute ---
  {
    // A task dispatched against a task-def revision that was deregistered by a
    // concurrent deploy. Transient + self-clearing on retry; dispatching against
    // the task-definition FAMILY (rather than a pinned revision) prevents it going
    // forward, but keep a precise classification so any historical/edge occurrence
    // reads as "temporary, just retry", not a scary compute-health alarm.
    pattern: /TaskDefinition is inactive/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Couldn\'t start — the compute environment was mid-update',
      description: 'The task was dispatched against an ECS task definition revision that a concurrent deployment had just replaced.',
      remedy: 'This is a transient deploy-timing race, not a problem with your request. Retry the task; it will pick up the current task definition. If it persists, an admin should check for a stuck/failed deployment.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    // The repository is on a compute backend this stack cannot run it on. Either
    // the pin is refused when the blueprint loads (`resolveRepositoryBackend` in
    // compute-backend.ts), or the stack selects the backend but its strategy has
    // nothing to start a session with (the "deployed without the … substrate"
    // throw of the ECS and MicroVM strategies; for lambda-microvm that is the
    // state between the first deploy and the one that adds the image).
    //
    // ORDERING: this entry MUST stay ABOVE the generic `Session start failed` and
    // `Blueprint config load failed` entries. The messages are persisted under
    // those two prefixes, and both entries offer a retry that cannot work.
    pattern: /compute_type '[\w-]+' is not deployed|deployed without the (?:ECS|Lambda MicroVMs) substrate/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'The repository\'s compute backend is not deployed in this stack',
      description: 'The repository is configured for a compute backend that this deployment does not provide, or provides without what a session needs (for lambda-microvm: its image).',
      remedy:
        'Retrying will not help. An admin either redeploys the stack with that backend in compute_types (for lambda-microvm, with its image configured), '
        + 'or moves the repository to a backend the stack deploys (bgagent repo onboard <repo> --compute-type <backend>).',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    // ADR-021 sub-decision 4, "Regional availability enforcement" (defense in
    // depth): Lambda MicroVMs launched in 5 Regions, so a stack deployed
    // elsewhere gets an endpoint-resolution failure from the SDK rather than a
    // typed service error. Classify it as CONFIG + non-retryable so the task
    // reply names the cause and the supported Regions instead of "temporary
    // infrastructure issue — reply to retry" (which would loop forever).
    //
    // ORDERING: this entry MUST stay ABOVE the generic `Session start failed`
    // pattern below, which would otherwise win on the persisted (wrapped)
    // error_message and hand the user a retry remedy. Both alternatives are
    // anchored on a `lambda`/`microvm` marker precisely so an AgentCore or ECS
    // endpoint failure cannot be hijacked into MicroVM copy — their endpoint
    // hosts are `bedrock-agentcore.*` / `ecs.*`.
    pattern: /(?:UnknownEndpoint|Inaccessible host|Could not resolve endpoint).{0,120}lambda|(?:lambda[- ]?microvms?|microvms?)\s+(?:service\s+)?(?:(?:is|are)\s+)?(?:not available|not supported|unavailable)\s+in\s+[^.\n]{0,50}\bregion\b/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'Lambda MicroVMs is not available in this Region',
      description:
        'The task\'s Blueprint selects the `lambda-microvm` compute backend, but the AWS Lambda MicroVMs service could not be reached in this stack\'s Region — the regional endpoint does not resolve.',
      remedy:
        'Lambda MicroVMs is available in: '
        + LAMBDA_MICROVM_SUPPORTED_REGIONS.join(', ')
        + '. Either redeploy the platform in a supported Region, or move this repo to a backend that is available here '
        + '(bgagent repo onboard <repo> --compute-type agentcore, or --compute-type ecs for large repos). '
        + 'If AWS has since launched MicroVMs in this Region, update the supported-Region list in '
        + 'contracts/deployment-capabilities.json. Retrying as-is will not help.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  // --- Lambda MicroVMs (ADR-021) ---
  //
  // SCOPING: the SDK-exception entries below are anchored on the
  // ``MicroVM <operation> failed`` marker that
  // ``lambda-microvm-strategy.wrapMicrovmError`` puts on every error it lets
  // escape (see ``MICROVM_ERROR_MARKER``). The anchor is mandatory, not
  // decorative: ``ThrottlingException``, ``ServiceQuotaExceededException`` and
  // ``ResourceNotFoundException`` are generic AWS exception names that AgentCore,
  // ECS, DynamoDB and Secrets Manager all throw too. Matching them unscoped
  // would retroactively re-classify every other backend's throttle — changing
  // its ``errorClass`` and therefore whether ``startSessionWithRetry``
  // auto-retries it. Unmarked occurrences must keep falling through to whatever
  // classified them before this section existed (a precise earlier pattern, or
  // UNKNOWN).
  //
  // ``[\s\S]`` rather than ``.`` because SDK messages can span lines. The older
  // quota/throttle/not-found patterns also accept the reverse wrapper order.
  //
  // ORDERING: this section sits immediately ABOVE the generic
  // `Session start failed` catch-all. That is only safe BECAUSE of the marker:
  // an unmarked `Session start failed: ThrottlingException` from AgentCore or ECS
  // cannot match here and still reaches the generic entry with its original
  // copy, while a MicroVM failure gets the precise remedy (quota-increase path,
  // the MICROVM_* env vars to check) instead of "Check AgentCore Runtime or ECS
  // cluster health" — advice that names the wrong substrate entirely. If the
  // marker anchor is ever dropped, these MUST move back below the catch-all.
  {
    // A `platform_config` block the orchestrator could not even assemble: a
    // REQUIRED key is absent from the orchestrator Lambda's own environment, so
    // `buildMicrovmPlatformConfig` refuses to start the session (ADR-021
    // sub-decision 3 forbids baking these into the snapshot, so the /run payload
    // is the only channel and an incomplete one cannot be sent).
    //
    // Distinct entry rather than letting it reach the generic `Session start
    // failed` catch-all, which would call it TRANSIENT and tell the operator to
    // check AgentCore/ECS health — the wrong substrate for a fault that lives in
    // this backend's own wiring, and one that no retry can fix. Placed above the
    // catch-all for the same marker-anchored reason as the SDK entries below.
    pattern: /MicroVM platform config failed/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'The orchestrator is missing MicroVM platform configuration',
      description:
        'Starting a lambda-microvm session requires the orchestrator to forward deployment identifiers (task/event table names, the GitHub token secret ARN, the per-task session role ARN) in the /run payload, because a MicroVM snapshot must not bake them in. At least one of those values is absent from the orchestrator function\'s environment.',
      remedy:
        'Retrying won\'t help — the value is missing, not unavailable. The message names each missing key and the environment variable it comes from. '
        + 'TaskOrchestrator injects all of them from stack-level values, so this means the function\'s environment was edited outside CDK: an admin should redeploy the stack to restore it.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    // Account-level capacity may become available as other sessions terminate.
    // Suspended-session quota accounting still needs live verification; do not
    // promise that suspending a session frees capacity.
    pattern: /MicroVM [\w ]+failed[\s\S]*ServiceQuotaExceededException|ServiceQuotaExceededException[\s\S]*MicroVM [\w ]+failed/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Couldn\'t start — the MicroVM compute quota is currently exhausted',
      description: 'Starting the MicroVM was rejected because the account\'s Lambda MicroVMs compute quota is fully consumed.',
      remedy:
        'Wait for in-flight tasks to finish and retry — the quota frees as MicroVMs terminate. '
        + 'If the platform hits this routinely, request a Lambda MicroVMs quota increase in Service Quotas, '
        + 'or lower the per-user concurrency cap so admission stops accepting tasks the substrate cannot start.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /MicroVM [\w ]+failed[\s\S]*(?:ThrottlingException|TooManyRequestsException)|(?:ThrottlingException|TooManyRequestsException)[\s\S]*MicroVM [\w ]+failed/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Couldn\'t start — the MicroVM control plane throttled the request',
      description: 'The Lambda MicroVMs control plane returned a throttling error for this session\'s lifecycle call.',
      remedy: 'This is a rate limit, not a problem with your request — reply here to try again. If it is constant, an admin should check the account\'s Lambda MicroVMs request-rate quotas.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    // A named resource the strategy was handed does not exist: a MicroVM image
    // identifier/version, an execution role, or a network connector ARN. Always
    // a deploy/config fault — retrying with the same ARNs cannot succeed.
    //
    // NOTE: `pollSession` maps a ResourceNotFoundException from `GetMicrovm` to
    // `completed` (a reaped MicroVM) and never lets it reach here, so this entry
    // only ever sees start-time resource faults.
    pattern: /MicroVM [\w ]+failed[\s\S]*ResourceNotFoundException|ResourceNotFoundException[\s\S]*MicroVM [\w ]+failed/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'A MicroVM resource referenced by this deployment does not exist',
      description: 'The Lambda MicroVMs control plane rejected the session because a resource it was pointed at — MicroVM image, execution role, or network connector — could not be found.',
      remedy:
        'Retrying won\'t help: an admin needs to re-deploy the MicroVM substrate so the image, execution role, and network connector ARNs wired into the orchestrator actually exist. '
        + 'Check the MICROVM_IMAGE_IDENTIFIER / MICROVM_EXECUTION_ROLE_ARN / MICROVM_*_CONNECTOR_ARNS values on the orchestrator function against the deployed resources.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },

  {
    pattern: /MicroVM [\w ]+failed[\s\S]*(?:AccessDeniedException|UnauthorizedException)/i,
    classification: {
      category: ErrorCategory.AUTH,
      title: 'The platform is not authorized to run this MicroVM',
      description: 'AWS denied the MicroVM lifecycle request with the current permissions.',
      remedy: 'An admin should check the orchestrator role, iam:PassRole, and the MicroVM execution role against the deployed bootstrap bundle and stack. Correct the permissions before retrying.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    pattern: /MicroVM [\w ]+failed[\s\S]*(?:ValidationException|InvalidParameterValueException)/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'The MicroVM request contains invalid configuration',
      description: 'AWS rejected a value in the MicroVM request.',
      remedy: 'An admin should check the image identifier/version, connector ARNs, execution role and hook payload against the service contract, then redeploy the corrected configuration.',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    pattern: /MicroVM[\s\S]*(?:host|capacity)[\s\S]*(?:unavailable|not available)|MicroVM[\s\S]*InsufficientCapacityException/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'The MicroVM host or capacity is temporarily unavailable',
      description: 'AWS could not provide the host or capacity needed for this MicroVM.',
      remedy: 'Retry the task. If the failure persists, an admin should check AWS service health and the available MicroVM capacity.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /MicroVM [\w ]+failed[\s\S]*(?:TimeoutError|RequestTimeout|ECONNRESET|ETIMEDOUT|InternalServerException|ServiceException)/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'The MicroVM service response was interrupted',
      description: 'The request timed out, the connection failed, or AWS returned a server error. The request may already have succeeded.',
      remedy: 'The platform retries the same saved start request within its recovery window. If recovery fails, an admin should inspect the saved start receipt before creating a new task.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /Session start failed/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Agent session failed to start',
      description: 'The compute backend could not start an agent session.',
      remedy: 'Check AgentCore Runtime or ECS cluster health. The runtime ARN may be invalid or the service quota may be exhausted.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /ECS container failed/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'ECS container failed',
      description: 'The ECS Fargate container exited with an error.',
      remedy: 'Check the container logs in CloudWatch for the specific failure reason (OOM, image pull failure, etc.).',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /ECS task exited successfully but agent never wrote terminal status/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Agent exited without reporting status',
      description: 'The ECS container exited successfully but the agent never wrote a terminal status to DynamoDB.',
      remedy: 'Check agent logs for crashes after the main pipeline completed. This may indicate a bug in the agent finalization code.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /ECS poll failed .* consecutive times/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'ECS polling failure',
      description: 'Repeated failures polling the ECS task status.',
      remedy: 'Check ECS cluster health and IAM permissions for DescribeTasks.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /Session never started/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Agent session never started',
      description: 'The task remained in HYDRATING state — the agent container never transitioned to RUNNING.',
      remedy: 'Check if the container image pulled successfully and the runtime is available. Review CloudWatch logs for the session.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    // The two messages of the stranded-task reconciler
    // (`reconcile-stranded-tasks.ts`): a task that nothing was driving any more.
    // For a task still HYDRATING it is the condition the orchestrator reports as
    // `Session never started` above, found by the sweep because the orchestrator
    // was gone. Without this entry they read "Unexpected error", not retryable.
    pattern: /Stranded: (?:SUBMITTED|HYDRATING) for \d+s|Approval stranded:/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'The platform lost track of this task',
      description: 'The task was waiting to start, or paused for an approval, past the stranded-task timeout: its orchestrator or its agent container most likely stopped unexpectedly.',
      remedy: 'Retry the task. If it repeats, an admin should check the orchestrator and stranded-task reconciler logs for the task id.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    pattern: /Agent session lost.*heartbeat/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Agent session lost',
      description: 'The agent stopped sending heartbeats. The compute substrate running it may have crashed, been OOM-killed, or stopped unexpectedly — the message above names the substrate when the task record identifies it ("the container" for ECS/AgentCore, "the MicroVM" for lambda-microvm, or the generic "the runtime" on a record written before `compute_type` existed).',
      remedy: 'Check CloudWatch logs for the agent session. If OOM, consider a less memory-intensive task or more memory for the substrate (a larger container, or a higher MicroVM memory baseline).',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    // The `claude` CLI on the agent image couldn't be exec'd: either the OS
    // refused the binary (`OSError: [Errno 8] Exec format error: 'claude'`) or
    // the claude-code shim reports its platform-native binary was never placed
    // ("claude native binary not installed" — its postinstall silently fell
    // back at image-build time). Observed in practice: three consecutive ECS runs
    // all died at the run_agent step this way on a freshly rebuilt image, while the
    // native binary was present but unwired. This is an IMAGE/infra fault, NOT a
    // problem with the user's request — a fresh attempt usually lands on a host
    // that materializes the image cleanly; a persistent one is a bad build an
    // admin must rebuild. Without this bucket it fell through to a bare
    // "Unexpected error" with no guidance (the anti-pattern the error-feedback
    // work set out to kill). Matched before AGENT/UNKNOWN so the precise,
    // retry-oriented copy wins.
    pattern: /Exec format error.*claude|claude.*Exec format error|claude native binary not installed/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Couldn\'t start the coding agent (environment issue)',
      description: 'The agent runtime couldn\'t launch the `claude` CLI on the compute image — an infrastructure/image problem, not a problem with your request or code.',
      remedy: 'This is usually a transient image/compute hiccup. Reply here to try again — a fresh attempt typically clears it. If every attempt fails the same way, the agent image needs a rebuild: contact your ABCA admin with the task id above.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },

  // --- Agent ---
  {
    pattern: /Agent SDK stream ended without a ResultMessage/i,
    classification: {
      category: ErrorCategory.AGENT,
      title: 'Agent SDK stream ended unexpectedly',
      description: 'The Claude Agent SDK stream closed without returning a result. This may indicate a network interruption, SDK bug, or protocol mismatch.',
      remedy: 'Retry the task. If persistent, check the agent container logs and SDK version compatibility.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  // Specific agent_status classifiers — ordered BEFORE the generic
  // ``Task did not succeed.*agent_status=`` catch-all so the concrete
  // cap / runtime-error signals surface to users rather than the
  // opaque "Agent task did not succeed" title. Each matches the
  // status literal under BOTH wrappers the agent emits:
  //   - ``agent_status=error_max_turns`` — ``agent/src/pipeline.py``
  //     (``_resolve_overall_task_status``); and
  //   - ``Agent session error (subtype='error_max_turns')`` —
  //     ``agent/src/runner.py:515`` (the terminal-error path).
  // Keying on only ``agent_status=`` missed the ``subtype=`` wrapper, so a
  // real max-turns failure fell through to UNKNOWN → "Unexpected error"
  // (observed in practice: a task hit the 100-turn cap but the reply
  // said "Unexpected error"). Match either ``agent_status=``/``subtype=``.
  {
    // A max-turns cap is a correct, self-explanatory classification. When the
    // stuck-guard observed the last several tool calls repeating the SAME failure
    // it is appended to the reason as a neutral OBSERVATION ("last tool calls
    // repeated: `<cmd>` → <err>") — we surface WHAT was on screen but deliberately
    // make NO causal claim about whether more turns would have helped: the
    // trailing window (last 6 calls) can't distinguish a hard blocker from a long
    // task that hit a recoverable snag only at the tail, so re-framing the whole
    // run as "retrying a failing step" would misrepresent the latter. The reader
    // sees the observed detail and the neutral remedy and decides.
    pattern: /(?:agent_status|subtype)=['"]?error_max_turns['"]?/i,
    classification: {
      category: ErrorCategory.TIMEOUT,
      title: 'Exceeded max turns',
      description: 'The agent reached the configured ``max_turns`` limit before completing. If a repeated tool failure was observed near the end, it is shown in the detail below.',
      remedy: 'Look at the detail below to see what the agent was doing when it ran out. Raise ``--max-turns`` on the submit call, simplify the task, or break it into smaller sub-tasks — and if the detail shows an environment/tooling blocker (auth, credentials, permission, network, disk), fix that first, then reply here to retry.',
      retryable: true,
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /(?:agent_status|subtype)=['"]?error_max_budget_usd['"]?/i,
    classification: {
      category: ErrorCategory.TIMEOUT,
      title: 'Exceeded max budget',
      description: 'The agent reached the configured ``max_budget_usd`` limit before completing.',
      remedy: 'Raise ``--max-budget`` on the submit call, simplify the task, or break it into smaller sub-tasks.',
      retryable: true,
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /(?:agent_status|subtype)=['"]?error_during_execution['"]?/i,
    classification: {
      category: ErrorCategory.AGENT,
      title: 'Agent errored during execution',
      description: 'The agent raised an uncaught error mid-turn. The Claude Agent SDK reported the task as failed before a clean terminal.',
      remedy: 'Retry the task. If persistent, check the agent container logs and the PR branch for partial state.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    // The build gate was KILLED by an environment fault (out of
    // disk / OOM) — the code was never verified. The agent tags the verdict
    // ``build_ok=infra`` so this reads as a retryable INFRA fault, not "your
    // build failed" and not a bogus ✅ (a build also killed before the agent
    // would otherwise look "already red → not a regression → success"). Matched
    // before the generic ``Task did not succeed.*agent_status=`` catch-all.
    pattern: /Task did not succeed.*build_ok=infra/i,
    classification: {
      category: ErrorCategory.COMPUTE,
      title: 'Build couldn\'t finish — the build machine ran out of resources',
      description: 'The build/verify step was stopped because the build environment ran out of disk or memory, so your changes were never actually verified — this is an infrastructure limit, not a problem with your code.',
      remedy: 'Reply here to try again — a fresh run usually clears a transient resource crunch (e.g. several builds sharing a box at once). If it keeps happening on this repo, its build needs more capacity: contact your ABCA admin to raise the build task\'s disk/memory.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  {
    // ``_apply_delivery_gate`` (``agent/src/pipeline.py``) cannot tell lost changes
    // from a run that correctly changed nothing (#751), so the copy names both.
    // Retryable, because a fresh run usually lands lost work.
    // Ordered before the generic ``agent_status=`` catch-all so it wins.
    pattern: /deliverable=lost/i,
    classification: {
      category: ErrorCategory.AGENT,
      title: 'No change was delivered',
      description: 'The agent finished and reported success, but no commit reached the branch and no pull request was opened. Either the agent found nothing to change (for example, the repository already has what the request asked for), or it made changes that were lost before they reached the branch. The platform cannot tell the two apart.',
      remedy: 'Check whether the repository already has what you asked for: if it does, nothing more is needed, and a retry would end the same way. If a change was expected, reply here to try again; if it keeps happening on this repo, share the task ID with your ABCA admin to check the agent workspace setup.',
      retryable: true,
      // USER on purpose. TRANSIENT makes ``retryGuidance`` ask for a plain retry, which
      // cannot help a run that correctly changed nothing.
      errorClass: ErrorClass.USER,
    },
  },
  {
    // The sibling of the work-lost case: a commit DID land on the branch but
    // the PR never opened (e.g. ``gh pr create`` failed after the push). The
    // code is safe on the branch; the only missing step is opening the PR — so
    // a retry (or an operator opening it by hand) recovers it. Distinct copy
    // from the work-lost case so the reader knows the change is NOT gone.
    pattern: /deliverable=no_pr/i,
    classification: {
      category: ErrorCategory.AGENT,
      title: 'Change saved, but the pull request did not open',
      description: 'The agent committed its changes to the branch, but the pull request could not be created (the push succeeded; opening the PR did not). Your work is safe on the branch.',
      remedy: 'Reply here to try again — it will find the existing commit and open the PR. If it persists, an admin can open a PR from the task branch manually, or check the GitHub token\'s Pull requests (Read and write) scope.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },
  // The agent finished cleanly and the post-agent build gate is what stopped
  // the task (``agent/src/pipeline.py`` ``_resolve_overall_task_status``): the
  // verify command ran past its time limit (``build_ok=timeout``) or failed
  // (``build_ok=False``). ``failure-reply.ts`` tells the two apart for the
  // replies it renders; without these entries every other reader got the generic
  // catch-all below, "the agent reported a non-success status", not retryable.
  {
    pattern: /agent_status=['"]?(?:success|end_turn)['"]?.*build_ok=timeout/i,
    classification: {
      category: ErrorCategory.TIMEOUT,
      title: 'Build/tests didn\'t finish in time (timed out)',
      description: 'The agent finished its change, but the configured build/verify command was still running when it hit the time limit and was stopped — it did not fail, it ran too long.',
      remedy: 'This is usually a slow build, not broken code — retry, since a one-off may just have been slow. If a repo\'s build is legitimately long, its build environment likely needs more time or capacity; contact your ABCA admin.',
      retryable: true,
      // Intentionally USER (no auto-retry): re-running an unchanged slow build
      // just times out again, so this must NOT be TRANSIENT — a human decides
      // whether to retry or right-size the build. Do not "fix" this to TRANSIENT.
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /agent_status=['"]?(?:success|end_turn)['"]?.*build_ok=False/i,
    classification: {
      category: ErrorCategory.AGENT,
      title: 'Build or tests did not pass',
      description: 'The agent finished its change, but the repository\'s build or verify command failed on the result.',
      remedy: 'Read the build log in CloudWatch for the task id, then retry with guidance on what to fix.',
      retryable: true,
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /Task did not succeed.*agent_status=/i,
    classification: {
      category: ErrorCategory.AGENT,
      title: 'Agent task did not succeed',
      description: 'The agent completed but reported a non-success status.',
      remedy: 'Check the agent logs and PR (if created) for details on what went wrong during execution.',
      retryable: false,
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /receive_response\(\) failed/i,
    classification: {
      category: ErrorCategory.AGENT,
      title: 'Agent communication failure',
      description: 'The agent runner failed to receive a response from the Claude Agent SDK.',
      remedy: 'Retry the task. If persistent, check Bedrock model availability and agent container connectivity.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },

  // --- Guardrail ---
  {
    pattern: /Guardrail blocked/i,
    classification: {
      category: ErrorCategory.GUARDRAIL,
      title: 'Content blocked by guardrail',
      description: 'Bedrock Guardrails blocked the task content during hydration.',
      remedy: 'Review the task description, issue body, or PR content for policy violations. Rephrase and resubmit.',
      retryable: false,
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /content policy/i,
    classification: {
      category: ErrorCategory.GUARDRAIL,
      title: 'Content policy violation',
      description: 'The task description was blocked by the content screening policy.',
      remedy: 'Rephrase the task description to comply with content policy guidelines.',
      retryable: false,
      errorClass: ErrorClass.USER,
    },
  },

  // --- Config ---
  {
    pattern: /not available on your bedrock|not available.*bedrock deployment/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'Bedrock model not available in this account or Region',
      description:
        'The requested model or inference profile cannot be invoked. This is distinct from IAM deny errors: the account may still need Marketplace subscription flow for the model, Anthropic first-time use (use case) submission, or the model may not be supported in this Region.',
      remedy:
        'Complete model access prerequisites in Amazon Bedrock (Anthropic first-time use via the console model catalog or PutUseCaseForModelAccess; AWS Marketplace Subscribe/ViewSubscriptions for first-time serverless model enablement where required; valid payment method for Marketplace-backed models). Grant bedrock:InvokeModel* on the inference profile and foundation model. For InvokeModel, use a supported inference profile ID in modelId where on-demand requires it. See https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html and https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-use.html',
      retryable: false,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    pattern: /Blueprint config load failed/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'Blueprint configuration error',
      description: 'Failed to load the per-repo Blueprint configuration from DynamoDB.',
      remedy: 'Verify the Blueprint construct is deployed correctly for this repository. Check the RepoTable in DynamoDB.',
      retryable: true,
      errorClass: ErrorClass.SERVICE,
    },
  },
  {
    pattern: /Hydration failed/i,
    exclude: /Guardrail blocked/i,
    classification: {
      category: ErrorCategory.CONFIG,
      title: 'Context hydration failed',
      description: 'Failed to assemble the task context (issue content, PR data, memory).',
      remedy: 'Check GitHub API accessibility, token permissions, and Bedrock Guardrails availability.',
      retryable: true,
      errorClass: ErrorClass.TRANSIENT,
    },
  },

  // --- Timeout ---
  {
    // An ``agent/`` subprocess (``run_cmd``) hit its wall-clock cap and Python
    // raised an uncaught ``TimeoutExpired … timed out after N seconds``, which
    // otherwise surfaces as a bare "Unexpected error". This is NOT a code
    // failure — the command didn't fail, it ran too long — so name it precisely
    // and point at "slow, retry", not the diff. NOTE: this matches only
    // UNCAUGHT ``run_cmd`` timeouts, and the build and lint commands catch their
    // own: a timed-out build gate arrives as ``build_ok=timeout`` (Agent block
    // above). What reaches this entry is a command around the agent's work —
    // clone, fetch, ``mise install``, push — so the copy must not name the build.
    pattern: /TimeoutExpired.*timed out after \d+(?:\.\d+)? ?s(econds)?|Command .*build.* timed out/i,
    classification: {
      category: ErrorCategory.TIMEOUT,
      title: 'A setup or git command timed out',
      description: 'A command the agent runs around its work (cloning the repository, fetching a branch, installing tools, pushing) was still running when it hit its time limit and was stopped — it did not fail, it ran too long.',
      remedy: 'Usually a slow network or a very large repository — retry. If it keeps happening on this repo, contact your ABCA admin with the task id.',
      retryable: true,
      // USER, not TRANSIENT: a clone or install that needs more than its time
      // limit hits it again, so the next step is a deliberate retry.
      errorClass: ErrorClass.USER,
    },
  },
  {
    pattern: /poll timeout exceeded/i,
    classification: {
      category: ErrorCategory.TIMEOUT,
      title: 'Task timed out',
      description: 'The orchestrator polling window expired before the agent completed.',
      remedy: 'The task may be too large for the configured turn/budget limits. Consider breaking it into smaller tasks or increasing max_turns.',
      retryable: false,
      errorClass: ErrorClass.USER,
    },
  },

];

/**
 * The agent's push preflight refusal (``PushCapabilityError`` in agent/src/repo.py):
 * ``Token cannot push to <repo>: GitHub refused the <token type> write access (<git
 * line>). To fix it, <fix>. The task stopped before the agent ran …``. The fix
 * depends on the token type (scope for a classic PAT, repository access and
 * Contents for a fine-grained one, installation for a GitHub App), so the
 * classification carries the agent's own fix rather than the generic remedy of
 * the ``Token cannot push`` pattern, which the orchestrator's preflight shares.
 * The fix is matched up to the sentence that follows it, so a period inside it (a
 * repository named ``a.b``) does not cut it short.
 */
const AGENT_PUSH_REFUSAL = /Token cannot push to (\S+): GitHub refused the (.+?) write access \(.*?\)\. To fix it, (.+?)\. The task stopped before the agent ran/;

function agentPushRefusalClassification(repo: string, tokenType: string, fix: string): ErrorClassification {
  return {
    category: ErrorCategory.AUTH,
    title: 'Insufficient GitHub token scopes',
    description: `GitHub refused the ${tokenType} write access to ${repo}.`,
    remedy: `${fix.charAt(0).toUpperCase()}${fix.slice(1)}. Then resubmit. The permissions each token type needs are in agent/README.md, GitHub PAT — Minimal Permissions.`,
    retryable: false,
    errorClass: ErrorClass.SERVICE,
  };
}

/**
 * Canonical blocker-reason contract. Matches ``BLOCKED[<kind>]`` and,
 * separately, the optional `` (resource: <resource>)``
 * segment ``format_blocker_reason`` appends. This is the SINGLE source of truth
 * on the CDK side and must stay in lockstep with ``format_blocker_reason`` in
 * ``agent/src/progress_writer.py`` and the taxonomy table in
 * ``docs/design/CEDAR_HITL_GATES.md`` §13.
 *
 * The two parts are matched independently (not one ``$``-anchored regex)
 * because ``failTask`` persists ``TaskResult.error`` verbatim and it may be
 * wrapped with trailing text or a stack trace after the reason — anchoring the
 * resource group to end-of-string would silently drop the host/secret name in
 * exactly that case. ``kind`` is matched case-insensitively and lowercased
 * before dispatch so a mixed-case producer still routes to the right remedy.
 */
const BLOCKED_KIND = /BLOCKED\[([a-z_]+)\]/i;
const BLOCKED_RESOURCE = /\(resource:\s*([^)]+)\)/i;

/** Closed blocker-kind set — mirrors ``BLOCKER_KINDS`` in agent/src/progress_writer.py. */
export type BlockerKind =
  | 'missing_secret'
  | 'egress_denied'
  | 'dependency_unreachable'
  | 'policy_fail_closed'
  | 'auth_failure'
  | 'unknown_environmental';

/**
 * Build the canonical terminal-reason string for an orchestration-side blocker —
 * the TypeScript twin of ``format_blocker_reason`` in
 * ``agent/src/progress_writer.py``. Produces ``BLOCKED[<kind>]: <detail>`` with
 * `` (resource: <resource>)`` appended when ``resource`` is set, so the same
 * ``classifyError`` regex that handles agent-carried reasons also classifies
 * reasons written directly by the orchestrator (e.g. a missing secret detected
 * during hydration).
 */
const BLOCKER_KINDS: ReadonlySet<string> = new Set<BlockerKind>([
  'missing_secret',
  'egress_denied',
  'dependency_unreachable',
  'policy_fail_closed',
  'auth_failure',
  'unknown_environmental',
]);

export function formatBlockerReason(kind: BlockerKind, detail: string, resource?: string): string {
  // Normalise an out-of-set kind to unknown_environmental — matches the Python
  // format_blocker_reason fallback so a value cast via `as BlockerKind` (or a
  // future non-literal caller) can never emit a reason the classifier's closed
  // taxonomy won't recognise.
  const safeKind = BLOCKER_KINDS.has(kind) ? kind : 'unknown_environmental';
  const base = `BLOCKED[${safeKind}]: ${detail}`;
  return resource ? `${base} (resource: ${resource})` : base;
}

/** Per-kind blocker remedy builder. ``resource`` is the extracted name (secret, host, …). */
function blockerClassification(kind: string, resource: string | undefined): ErrorClassification {
  const res = resource?.trim();
  switch (kind) {
    case 'missing_secret':
      return {
        category: ErrorCategory.BLOCKED,
        title: 'Blocked: missing secret',
        description: `A required secret${res ? ` (\`${res}\`)` : ''} was never wired into the blueprint, so the agent could not proceed.`,
        remedy: `Wire the secret${res ? ` \`${res}\`` : ''} into this repo's blueprint (Secrets Manager) and resubmit. The agent never acquires secrets itself.`,
        retryable: false,
      };
    case 'egress_denied':
      return {
        category: ErrorCategory.BLOCKED,
        title: 'Blocked: egress denied',
        description: `The agent's connection to a non-allowlisted host${res ? ` (\`${res}\`)` : ''} was blocked by the DNS Firewall.`,
        remedy: `Allowlist the domain${res ? ` \`${res}\`` : ''} in the DNS Firewall rule group if it is a legitimate dependency, then resubmit. The agent never widens egress itself.`,
        retryable: false,
      };
    case 'dependency_unreachable':
      return {
        category: ErrorCategory.BLOCKED,
        title: 'Blocked: dependency unreachable',
        description: `A dependency or registry${res ? ` (\`${res}\`)` : ''} could not be reached after bounded retries.`,
        remedy: 'Check whether the registry is up and reachable from the agent VPC. This is often transient — retry the task.',
        retryable: true,
      };
    case 'policy_fail_closed':
      return {
        category: ErrorCategory.BLOCKED,
        title: 'Blocked: policy engine fail-closed',
        description: 'The Cedar policy engine errored or was unavailable, so the tool call was denied fail-closed. This is a misconfiguration signal, not an intentional hard-deny.',
        remedy: 'Check the agent policy-engine logs (cedarpy load / policy compilation). Fix the policy bundle or engine availability, then resubmit.',
        retryable: false,
      };
    case 'auth_failure': {
      // A Secrets Manager ARN resource means the secret exists but couldn't be
      // read (AccessDenied / throttling) — the fix is IAM on the task role or
      // blueprint wiring, NOT PAT scopes. A non-ARN resource is a
      // runtime credential rejection where scope/validity is the right advice.
      const isSecretArn = res?.startsWith('arn:aws:secretsmanager:') ?? false;
      return {
        category: ErrorCategory.BLOCKED,
        title: 'Blocked: authentication rejected',
        description: isSecretArn
          ? `The GitHub token secret${res ? ` (\`${res}\`)` : ''} exists but could not be read (access denied or throttled).`
          : `A credential was present but rejected${res ? ` for \`${res}\`` : ''}.`,
        remedy: isSecretArn
          ? 'Grant the task role `secretsmanager:GetSecretValue` on this secret (check the secret resource policy and the blueprint wiring), then resubmit.'
          : 'Verify the credential is valid and has the required scopes, then resubmit.',
        retryable: false,
      };
    }
    default:
      // unknown_environmental + any future/mis-typed kind
      return {
        category: ErrorCategory.BLOCKED,
        title: 'Blocked: environmental fault',
        description: `The agent was blocked by an environmental fault${res ? ` involving \`${res}\`` : ''} that could not be classified further.`,
        remedy: 'Check the agent logs for the blocker detail. This is an environmental issue, not a code problem.',
        retryable: false,
      };
  }
}

const UNKNOWN_CLASSIFICATION: ErrorClassification = {
  category: ErrorCategory.UNKNOWN,
  title: 'Unexpected error',
  description: 'An unrecognized error occurred during task execution.',
  remedy: 'Check the full error message and agent logs for details. If the issue persists, report it.',
  retryable: false,
  // Unknown = don't over-promise: a retry MIGHT clear a one-off, but we can't
  // assert it, so treat like 'user' (surface + suggest escalation) rather than
  // auto-retrying an error we don't understand.
  errorClass: ErrorClass.USER,
};

/**
 * Bounds what is classified: the agent stores at most 1,000 characters, and the
 * platform's own reasons carry their marker at the front.
 */
const CLASSIFIED_MESSAGE_CHARS = 1000;

/**
 * Classify an error message into a structured category with user-facing guidance.
 * Returns null if the error message is empty or undefined. A value that is not
 * text has no classification.
 *
 * @param errorMessage - the raw error_message string from a task record; its first
 *   {@link CLASSIFIED_MESSAGE_CHARS} characters are what is classified.
 * @returns the classification, or null if there is no error to classify.
 */
export function classifyError(errorMessage: string | undefined | null): ErrorClassification | null {
  if (typeof errorMessage !== 'string' || errorMessage === '') return null;
  const message = errorMessage.slice(0, CLASSIFIED_MESSAGE_CHARS);

  // Read the orchestrator's code before scanning any appended service text.
  const microvmFailure = classifyMicrovmTerminalFailure(message);
  if (microvmFailure) return microvmFailure;

  // Environmental blockers carry a canonical ``BLOCKED[<kind>]`` prefix
  // and an extractable resource — check them first so the remedy can name the
  // exact secret / host rather than falling through to a generic pattern.
  const kindMatch = BLOCKED_KIND.exec(message);
  if (kindMatch) {
    const resource = BLOCKED_RESOURCE.exec(message)?.[1];
    return blockerClassification(kindMatch[1].toLowerCase(), resource);
  }

  const pushRefusal = AGENT_PUSH_REFUSAL.exec(message);
  if (pushRefusal) {
    return agentPushRefusalClassification(pushRefusal[1], pushRefusal[2], pushRefusal[3]);
  }

  for (const { pattern, exclude, classification } of PATTERNS) {
    if (pattern.test(message) && (!exclude || !exclude.test(message))) {
      return classification;
    }
  }

  return UNKNOWN_CLASSIFICATION;
}

/**
 * True when the error is a transient infrastructure/service HICCUP that a plain
 * retry usually clears (see {@link ErrorClass}). Used to gate the session-start
 * auto-retry AND to tune the guidance copy. Absent errorClass ⇒ NOT transient
 * (conservative: never auto-retry an error we didn't explicitly mark).
 */
export function isTransientError(classification: ErrorClassification | null | undefined): boolean {
  return classification?.errorClass === ErrorClass.TRANSIENT;
}

/**
 * One short, user-facing NEXT-STEP line for a classified failure — the answer to
 * "should I just retry this, or tell my admin?" that a channel reader (Linear/
 * Slack) can act on WITHOUT reading CloudWatch. Derived from the classification's
 * ``errorClass`` (transient / service / user — never the raw error), so it stays
 * safe to show and consistent with the CLI's structured display.
 *
 * The three-way split (which the ``retryable`` boolean alone couldn't express):
 *   - **transient** — infra/service hiccup, request is fine, a retry clears it
 *     (ECS deploy-race, ENI delay, network blip, throttle, concurrency cap). If
 *     ``autoRetried`` is set, say we ALREADY retried once and it still failed.
 *   - **service** — a real platform/config fault an operator owns; retrying the
 *     same request won't change the outcome until an admin fixes the setup.
 *   - **user** — the request or the code is the thing to change (build/test
 *     failed, content blocked, wrong PR, max turns) — a plain reply-to-retry with
 *     guidance, except guardrail which needs an edit.
 * Returned WITHOUT a trailing space; callers add their own separator.
 *
 * @param autoRetried set when the platform already auto-retried a transient
 *   failure once (session-start) — the copy then reflects "tried again, still
 *   failed" instead of "reply to retry".
 */
export function retryGuidance(
  classification: ErrorClassification,
  autoRetried = false,
): string {
  const cls = classification.errorClass ?? ErrorClass.USER;

  if (cls === ErrorClass.TRANSIENT) {
    return autoRetried
      ? 'This looks like a temporary infrastructure issue — I automatically tried again and it still failed. '
        + 'Reply here to retry, or if it keeps happening, contact your ABCA admin.'
      : 'This is usually a temporary infrastructure issue, not a problem with your request — '
        + 'reply here to try again. If it keeps happening, contact your ABCA admin.';
  }
  if (cls === ErrorClass.SERVICE) {
    // Platform/config fault — a plain retry won't change the outcome; an admin owns it.
    return 'Retrying as-is won\'t fix this — it needs your ABCA admin to correct the access or configuration, then re-apply the label.';
  }
  // user: the request/code is the thing to change.
  if (classification.category === ErrorCategory.GUARDRAIL) {
    return 'Retrying the same text won\'t help — edit the request to remove the flagged content, then re-apply the label.';
  }
  if (classification.retryable) {
    // build/test failed, max-turns, transient agent crash → a fresh attempt (or guidance) can clear it.
    return 'Reply here with any extra guidance and I\'ll try again.';
  }
  // not-retryable user/unknown (e.g. agent reported non-success) — don't promise a retry works.
  return 'A retry may not resolve this on its own — if it repeats, contact your ABCA admin with the task id above.';
}
