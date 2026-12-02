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

import { createHash } from 'node:crypto';
import * as path from 'path';
import * as bedrock from '@aws-cdk/aws-bedrock-alpha';
import { ArnFormat, AspectPriority, Aspects, Stack, StackProps, NestedStack, RemovalPolicy, CfnOutput, CfnResource, Duration, Fn, Lazy } from 'aws-cdk-lib';
import { CfnGuardrail, CfnGuardrailVersion } from 'aws-cdk-lib/aws-bedrock';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as cr from 'aws-cdk-lib/custom-resources';
import { NagSuppressions, type NagPackSuppression } from 'cdk-nag';
import { Construct, IConstruct } from 'constructs';
import { BlueprintDefinition, blueprintEgressDomains, resolveBlueprintDefinitions } from '../blueprints/definitions';
import { AdmissionQueuePickup } from '../constructs/admission-queue-pickup';
import { AgentMemory } from '../constructs/agent-memory';
import { AgentSessionRole } from '../constructs/agent-session-role';
import { AgentNetwork, AgentVpc } from '../constructs/agent-vpc';
import { ApiKeyTable } from '../constructs/api-key-table';
import { ApprovalMetricsPublisherConsumer } from '../constructs/approval-metrics-publisher-consumer';
import { AttachmentsBucket } from '../constructs/attachments-bucket';
import {
  BedrockDefaultProject,
  PLATFORM_DEFAULT_AUX_MODEL_ID,
  PLATFORM_DEFAULT_MODEL_ID,
  inferenceProfileId,
  resolveBedrockGeoRegion,
  resolveBedrockModelIds,
} from '../constructs/bedrock-models';
import { Blueprint } from '../constructs/blueprint';
import { BudgetAlerts } from '../constructs/budget-alerts';
import { BudgetTable } from '../constructs/budget-table';
import { CedarWasmLayer } from '../constructs/cedar-wasm-layer';
import { ConcurrencyReconciler } from '../constructs/concurrency-reconciler';
import { DnsFirewall } from '../constructs/dns-firewall';
import { EcsAgentCluster, resolveEcsTaskSizing } from '../constructs/ecs-agent-cluster';
import { EcsPayloadBucket } from '../constructs/ecs-payload-bucket';
import { FanOutConsumer } from '../constructs/fanout-consumer';
import { GitHubScreenshotIntegration } from '../constructs/github-screenshot-integration';
import { IterationHeartbeat } from '../constructs/iteration-heartbeat';
import { JiraIntegration } from '../constructs/jira-integration';
import {
  LambdaMicrovmCompute,
  createMicrovmExecutionRole,
  isLambdaMicrovmImageConfigured,
  type LambdaMicrovmImageInputs,
  LambdaMicrovmStack,
} from '../constructs/lambda-microvm-compute';
import { LinearIdentityVault } from '../constructs/linear-identity-vault';
import { LinearIntegration } from '../constructs/linear-integration';
import { LinearVaultConsentPageStack } from '../constructs/linear-vault-consent-page';
import { MemoryKernel, type MemoryKernelProps } from '../constructs/memory-kernel';
import { OperationalAlerts } from '../constructs/operational-alerts';
import { OrchestrationReconciler } from '../constructs/orchestration-reconciler';
import { OrchestrationTable } from '../constructs/orchestration-table';
import { PendingUploadCleanup } from '../constructs/pending-upload-cleanup';
import { PrOutcomeSweep } from '../constructs/pr-outcome-sweep';
import { AgentRegistryStack } from '../constructs/registry';
import { RegistryApi } from '../constructs/registry-api';
import { RepoTable } from '../constructs/repo-table';
import { SlackIntegration } from '../constructs/slack-integration';
import { buildAppId } from '../constructs/solution-ua-aspect';
import { StrandedOrchestrationReconciler } from '../constructs/stranded-orchestration-reconciler';
import { StrandedTaskReconciler } from '../constructs/stranded-task-reconciler';
import { LargeBodyWebhookPath, TaskApi } from '../constructs/task-api';
import { TaskApprovalsTable } from '../constructs/task-approvals-table';
import { TaskDashboard } from '../constructs/task-dashboard';
import { TaskEventsTable } from '../constructs/task-events-table';
import { TaskNudgesTable } from '../constructs/task-nudges-table';
import { TaskOrchestrator } from '../constructs/task-orchestrator';
import { TaskTable } from '../constructs/task-table';
import { ToolGateway } from '../constructs/tool-gateway';
import { TraceArtifactsBucket } from '../constructs/trace-artifacts-bucket';
import { UserConcurrencyTable } from '../constructs/user-concurrency-table';
import { WebhookTable } from '../constructs/webhook-table';
import { assertCapabilitiesAvailable } from '../deployment/capabilities';
import { channelOauthSecretPatterns, DeploymentFeatures, enabledFeatures, resolveDeploymentFeatures } from '../deployment/features';
import { resolveComputeBackends } from '../handlers/shared/compute-backend';
import { WEBHOOK_METRIC_NAMESPACE, WEBHOOK_SCREENING_FAILED_METRIC } from '../handlers/shared/webhook-screening-metric';

/** Max length of the Bedrock Guardrail name (CloudFormation constraint). */
const GUARDRAIL_NAME_MAX_LENGTH = 50;

/** Hex digits of the configuration hash that end the construct id of a guardrail version. */
const GUARDRAIL_VERSION_HASH_LENGTH = 16;

/**
 * Publishes a version of the guardrail and returns its number.
 *
 * The construct id ends in a hash of the guardrail's CloudFormation properties and of
 * the description, so a deploy publishes a version when the guardrail changed and only
 * then. `createVersion()` of the alpha library names the version after an unresolved
 * token (aws/aws-cdk#38674), whose text differs from one synthesis to the next: nearly
 * every deploy published a version, until the guardrail reached its version quota (#1079).
 *
 * The properties are rendered here, not at synthesis, and the alpha construct keeps what
 * it rendered: a filter added after this call can be missing from the template. A cached
 * `Lazy` value in a property keeps what it produces here. Call this once the guardrail is
 * fully configured. A validation that this call adds to the guardrail fails the synthesis
 * when the rendered properties, or the JSON text of the filters, tiers and cross-Region
 * configuration that the construct renders them from, are no longer what they were at this
 * call. Tags are left out, because a deploy tag does not change the guardrail.
 */
export function publishGuardrailVersion(guardrail: bedrock.Guardrail, description: string): string {
  const resource = guardrail.node.children.find(child => child instanceof CfnGuardrail)!;
  // What CloudFormation will receive, the defaults of the alpha library included.
  // The CDK names a Lambda version after the same rendering of its function.
  const configuration = (): string => {
    const rendered: { Resources: Record<string, { Properties: Record<string, unknown> }> }
      = Stack.of(guardrail).resolve(resource._toCloudFormation());
    const { Tags: _tags, ...properties } = Object.values(rendered.Resources)[0].Properties;
    return JSON.stringify([properties, description]);
  };
  // What the alpha construct renders the policies and the cross-Region configuration from.
  // It keeps the first rendering of each that is not empty, so once `configuration()` has
  // run, a change of these members can be missing from every later rendering, the template
  // included.
  const sources = (): string => JSON.stringify([
    guardrail.contentFilters, guardrail.deniedTopics, guardrail.piiFilters, guardrail.regexFilters, guardrail.wordFilters,
    guardrail.managedWordListFilters, guardrail.contextualGroundingFilters,
    guardrail.contentFiltersTierConfig, guardrail.topicsTierConfig, guardrail.crossRegionConfig,
  ]);
  const published = configuration();
  const publishedSources = sources();
  const hash = createHash('sha256').update(published).digest('hex');
  const version = new CfnGuardrailVersion(guardrail, `Version${hash.slice(0, GUARDRAIL_VERSION_HASH_LENGTH)}`, {
    guardrailIdentifier: guardrail.guardrailId,
    description,
  });
  // The name is fixed now: a later change of the guardrail would reach the draft at most, and
  // no version. A property that takes a value from another stack renders differently by then,
  // and fails too.
  guardrail.node.addValidation({
    validate: () => configuration() === published && sources() === publishedSources ? [] : [
      'The guardrail does not have the properties its version was named after: it was changed after '
      + 'publishGuardrailVersion(), or one of its properties takes a value from another stack.',
    ],
  });
  // A retained durable Lambda version also pins GUARDRAIL_VERSION. Preserve that
  // immutable dependency when a change of the guardrail publishes a new version.
  version.applyRemovalPolicy(RemovalPolicy.RETAIN);
  return version.attrVersion;
}

/** AgentCore Runtime session lifecycle ceiling (hours) — the AgentCore maximum. */
const RUNTIME_SESSION_TIMEOUT_HOURS = 8;

/** Index of the stage segment in a split API Gateway URL. */
const API_URL_STAGE_SEGMENT_INDEX = 3;

/**
 * Prefix for the AgentCore workload identity backing the Linear OAuth token vault
 * (RFC #249 Phase 1).
 */
const LINEAR_VAULT_WORKLOAD_PREFIX = 'abca_linear_oauth';

/**
 * AgentCore workload identity names are limited to 64 characters, so the
 * stack-derived suffix is truncated to fit under the prefix and separator.
 */
const WORKLOAD_NAME_MAX_LENGTH = 64;

/**
 * Name of the workload identity for THIS stack.
 *
 * Stack-scoped, not a fixed constant, because AgentCore workload identity names
 * are unique per account+region while CloudFormation stacks are not. Two
 * vault-enabled stacks in one account sharing a name is not a no-op: the second
 * `CreateWorkloadIdentity` conflicts, falls back to an update, and that update
 * REPLACES `allowedResourceOauth2ReturnUrls` — silently dropping the first stack's
 * consent page from the allowlist, so its consent starts failing. A `Delete` from
 * either stack then removes the identity both were using. The repo already treats
 * account-level AgentCore name uniqueness as load-bearing for `runtimeName`.
 *
 * `linearVaultWorkloadName` context overrides it, which is what an existing
 * deployment sets to keep its already-consented grants: the grant is bound to
 * (workload identity, user id), so renaming the identity orphans every consent.
 */
function linearVaultWorkloadName(stack: Stack): string {
  const override = stack.node.tryGetContext('linearVaultWorkloadName');
  if (typeof override === 'string' && override.trim()) return override.trim();
  // Only [a-zA-Z0-9_] survives; stack names routinely carry hyphens.
  const suffix = stack.stackName.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const room = WORKLOAD_NAME_MAX_LENGTH - LINEAR_VAULT_WORKLOAD_PREFIX.length - 1;
  return suffix
    ? `${LINEAR_VAULT_WORKLOAD_PREFIX}_${suffix.slice(0, room)}`
    : LINEAR_VAULT_WORKLOAD_PREFIX;
}

const WEBHOOK_SCREENING_ALARM_PERIOD_MINUTES = 5;

/**
 * One drop alarms (#794). The metric gets a datapoint only when a webhook event meets a
 * failing guardrail call, so a rule that waits for several datapoints can miss an outage.
 */
function webhookScreeningAlarms(scope: Construct, trackerDeployed: boolean): cloudwatch.Alarm[] {
  if (!trackerDeployed) return [];
  return [new cloudwatch.Alarm(scope, 'WebhookScreeningFailedAlarm', {
    // No dimensions: the total that every source adds to.
    metric: new cloudwatch.Metric({
      namespace: WEBHOOK_METRIC_NAMESPACE,
      metricName: WEBHOOK_SCREENING_FAILED_METRIC,
      statistic: 'Sum',
      period: Duration.minutes(WEBHOOK_SCREENING_ALARM_PERIOD_MINUTES),
    }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    alarmDescription:
      'Guardrail screening of Jira or Linear comments, Linear project documents or the session context of a '
      + 'Linear agent session failed, so that content was dropped. '
      + 'A task created from the event runs without it. '
      + 'Search the Jira and Linear webhook processor logs for "screening unavailable" (#794).',
  })];
}

/** Properties for {@link AgentStack}. */
export interface AgentStackProps extends StackProps {
  /**
   * Availability-zone *names* to pin the AgentCore VPC (and therefore the
   * Runtime ENIs) into, so they land only in AgentCore-supported zones.
   *
   * Resolved in `main.ts` via `resolveAgentCoreAzs` — the validated
   * `agentcore:availabilityZones` context override, else auto-selected from the
   * account's supported zones when synth has a concrete account/region. Leave
   * `undefined` (env-agnostic synth, unlisted region) to keep CDK's default
   * `maxAzs` selection.
   *
   * Deliberately NOT named `availabilityZones`: `Stack` already exposes an
   * `availabilityZones` getter returning the *unpinned* set, and two different
   * values under one name in one class is a trap for `Stack.of(x)` callers.
   */
  readonly agentCoreAvailabilityZones?: string[];
  /** Network owned by a separate stack. Omit to preserve the inline topology. */
  readonly network?: AgentNetwork;
  /** Shared plain configuration, resolved before network/application construction. */
  readonly blueprints?: readonly BlueprintDefinition[];
  /**
   * Optional modules to synthesize (#836, ADR-024). `main.ts` resolves the
   * repository profile; omitted, only context switches apply over the legacy
   * topology, so a profile file never leaks into direct construction.
   */
  readonly features?: DeploymentFeatures;
}

/**
 * Per-user nudge rate limit. One value for both entry points that spend the
 * same counter row: `POST /tasks/{id}/nudge` (TaskApi) and a follow-up in a
 * Linear agent session (the Linear webhook processor).
 */
const NUDGE_RATE_LIMIT_PER_MINUTE = 10;

/** `--context enableLinearAgentSessions=true` arrives as a string from the CLI, a boolean from cdk.json. */
function isLinearAgentSessionsContextOn(value: unknown): boolean {
  return value === true || value === 'true';
}

type LinearAgentSessionsProps = NonNullable<ConstructorParameters<typeof LinearIntegration>[2]['agentSessions']>;
type LinearStopComputeKey = keyof NonNullable<LinearAgentSessionsProps['stopCompute']>;

/**
 * `agentSessions` for LinearIntegration: `undefined` with the flag off (the
 * construct then synthesizes unchanged), else the nudges table plus a stop
 * grant for each compute backend this deployment actually runs.
 */
function linearAgentSessionsProps(
  enabled: boolean,
  nudgesTable: LinearAgentSessionsProps['nudgesTable'],
  backends: ReadonlyArray<readonly [deployed: boolean, key: LinearStopComputeKey, arn: string]>,
): LinearAgentSessionsProps | undefined {
  if (!enabled) return undefined;
  return {
    nudgesTable,
    nudgeRateLimitPerMinute: NUDGE_RATE_LIMIT_PER_MINUTE,
    stopCompute: Object.fromEntries(backends.filter(([deployed]) => deployed).map(([, key, arn]) => [key, arn])),
  };
}

/** Memory kernel PoC: ``--context enableMemoryKernel=true`` (or ``'true'``). Off by default. */
function isMemoryKernelContextOn(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * The AgentMemory an agent compute role (AgentCore, ECS, Lambda MicroVM) is granted:
 * none with the memory kernel (PoC), whose agents never read or write memory.
 */
function computeAgentMemory(agentMemory: AgentMemory, memoryKernelEnabled: boolean): AgentMemory | undefined {
  return memoryKernelEnabled ? undefined : agentMemory;
}

/** Grant an agent compute role the memory ``computeAgentMemory`` leaves it, if any. */
function grantComputeMemory(memory: AgentMemory | undefined, grantee: iam.IGrantable): void {
  if (memory) memory.grantReadWrite(grantee);
}

interface OrchestratorMemoryProps extends Omit<MemoryKernelProps, 'memoryId' | 'memoryArn'> {
  readonly memoryKernelEnabled: boolean;
  readonly agentMemory: AgentMemory;
  readonly orchestrator: TaskOrchestrator;
}

/**
 * The orchestrator's memory access. Without the memory kernel, a read+write grant
 * on AgentCore Memory (reads during context hydration, writes for fallback episodes).
 * With it (PoC), the kernel Lambda is the only principal with ledger and index
 * access: the orchestrator may only invoke it with a run id (the env var switches
 * hydration to the kernel) and holds no memory grant. The kernel lives in its own
 * nested stack, so the flag adds one resource (the nested stack) to the root
 * stack's 500-resource quota instead of ten.
 */
function wireOrchestratorMemory(stack: Stack, props: OrchestratorMemoryProps): void {
  const { agentMemory, orchestrator } = props;
  if (!props.memoryKernelEnabled) {
    agentMemory.grantReadWrite(orchestrator.fn);
    return;
  }
  const memoryKernelStack = new NestedStack(stack, 'MemoryKernelStack');
  const memoryKernel = new MemoryKernel(memoryKernelStack, 'MemoryKernel', {
    taskTable: props.taskTable,
    taskEventsTable: props.taskEventsTable,
    memoryId: agentMemory.memory.memoryId,
    memoryArn: agentMemory.memory.memoryArn,
    artifactsBucket: props.artifactsBucket,
    guardrailId: props.guardrailId,
    guardrailVersion: props.guardrailVersion,
  });
  memoryKernel.grantInvoke(orchestrator.fn);
  orchestrator.fn.addEnvironment('MEMORY_KERNEL_FUNCTION_NAME', memoryKernel.fn.functionName);
  new CfnOutput(stack, 'MemoryLedgerTableName', {
    value: memoryKernel.ledger.table.tableName,
    description: 'Name of the DynamoDB memory kernel ledger table (PoC)',
  });
  new CfnOutput(stack, 'MemoryKernelFunctionName', {
    value: memoryKernel.fn.functionName,
    description: 'Name of the memory kernel Lambda (PoC)',
  });
  new CfnOutput(stack, 'MemoryAdminFunctionName', {
    value: memoryKernel.adminFn.functionName,
    description: 'Name of the memory kernel admin Lambda for poc/memory-kernel/scripts/memctl.py (PoC)',
  });
  new CfnOutput(stack, 'MemoryReadFunctionName', {
    value: memoryKernel.readFn.functionName,
    description: 'Name of the memory kernel read-path Lambda for poc/memory-kernel/viz (PoC)',
  });
}

export class AgentStack extends Stack {
  /** The REST API and its Cognito user pool; the operator console stack signs users in against these. */
  public readonly taskApi: TaskApi;
  /** Onboarded repositories; the console's issue picker serves only these. */
  public readonly repoTable: RepoTable;
  /** Platform GitHub token, read server-side by the console's issue picker. */
  public readonly githubTokenSecret: secretsmanager.ISecret;
  /** Linear tables and webhook wiring; the console lists and starts Linear issues through them. */
  /** Undefined when the deployment profile omits Linear (ADR-024). */
  public readonly linearIntegration?: LinearIntegration;
  /** The task table (its Linear-issue index tells the console which issues already have a task). */
  public readonly taskTable: TaskTable;
  /** Set when deployed with the Linear identity vault; the console then mints tokens through it. */
  public readonly linearIdentityVault?: LinearIdentityVault;

  // eslint-disable-next-line complexity -- predates the ceiling (120; 108 when it landed); must not grow
  constructor(scope: Construct, id: string, props: AgentStackProps = {}) {
    super(scope, id, props);

    // The single feature selection every optional module below keys off (ADR-024).
    const features = props.features ?? resolveDeploymentFeatures(this.node);
    assertCapabilitiesAvailable(features, this.region);
    // Epic orchestration feedback is seeded only by Linear and Jira. The
    // orchestration table and live reconciler stay core: the reconciler also
    // owns the per-task budget rollup.
    const issueOrchestrationEnabled = features.linear || features.jira;

    // Build context is repo root (not agent/) so the Dockerfile can COPY
    // sibling trees the agent reads at runtime — currently
    // ``contracts/constants.json`` (S9 cross-language constants — see
    // ``contracts/README.md``). Future shared assets (parity fixtures,
    // schema files) drop into ``contracts/`` without further build-context
    // changes. Pattern lifted from ``merge/akw-integration``.
    const repoRoot = path.join(__dirname, '..', '..', '..');

    const computeTypes = resolveComputeBackends(
      this.node.tryGetContext('compute_types'), this.node.tryGetContext('compute_type'));
    const agentCoreEnabled = computeTypes.includes('agentcore');
    const ecsEnabled = computeTypes.includes('ecs');
    const lambdaMicrovmEnabled = computeTypes.includes('lambda-microvm');

    // Task state persistence
    const taskTable = this.taskTable = new TaskTable(this, 'TaskTable');
    const taskEventsTable = new TaskEventsTable(this, 'TaskEventsTable');
    const taskNudgesTable = new TaskNudgesTable(this, 'TaskNudgesTable');
    // Parent/sub-issue orchestration DAG state.
    const orchestrationTable = new OrchestrationTable(this, 'OrchestrationTable');
    // Cedar HITL approval-gate state (design §10.1). Agent writes PENDING
    // rows + GSI query powers `bgagent pending`; Chunk 5 wires the
    // Approve/Deny Lambdas + fan-out consumer.
    //
    // Construct id is ``TaskApprovalsTableV2`` — the original
    // ``TaskApprovalsTable`` logical id was abandoned mid-development
    // after the first ship of the ``user_id-status-index`` GSI. Adding
    // ``matching_rule_ids`` to the projection required a destructive
    // recreate (DDB rejects in-place ``nonKeyAttributes`` edits), so
    // the construct id changed to force CloudFormation to create the
    // new table under a fresh logical resource while tearing down the
    // old one. Acceptable in dev; in a future prod migration the
    // dual-index pattern is preferred (see §10.1 of the design doc).
    const taskApprovalsTable = new TaskApprovalsTable(this, 'TaskApprovalsTableV2');
    const userConcurrencyTable = new UserConcurrencyTable(this, 'UserConcurrencyTable');
    const budgetTable = new BudgetTable(this, 'BudgetTable');
    const budgetAlerts = new BudgetAlerts(this, 'BudgetAlerts');
    const webhookTable = new WebhookTable(this, 'WebhookTable');
    const apiKeyTable = new ApiKeyTable(this, 'ApiKeyTable');
    const repoTable = this.repoTable = new RepoTable(this, 'RepoTable');
    // Memory kernel PoC (ledger + kernel Lambda, built after the orchestrator
    // below). OFF by default and additive (``--context enableMemoryKernel=true``),
    // so the default synth and the census profiles stay unchanged. With the
    // flag on, the kernel lives in its nested stack ``MemoryKernelStack``,
    // which adds one resource to the root stack on every profile.
    const memoryKernelEnabled = isMemoryKernelContextOn(this.node.tryGetContext('enableMemoryKernel'));

    // Standalone Agent Registry asset registry (#246). Provisioned via a custom
    // resource because CreateRegistry is async and has no CDK L2. Enabled by
    // default without a deployment profile; disabling ``agentRegistry`` omits the
    // registry, its API, permissions, environment variables, and outputs.
    // Registry names allow only alphanumerics + underscores, so sanitize the
    // stack name.
    //
    // Isolated in a NestedStack: the registry + its Provider framework add ~20
    // resources; nesting keeps the root stack under CloudFormation's hard
    // 500-resource limit. registryId/registryArn cross the boundary via CDK's
    // automatic cross-stack export/import.
    const agentRegistry = features.agentRegistry
      ? new AgentRegistryStack(this, 'AgentRegistryStack', {
        registryName: `abca_${this.stackName.replace(/[^a-zA-Z0-9]/g, '_')}`,
        description: 'ABCA agent asset registry (#246)',
      })
      : undefined;

    // Cedar-wasm Lambda layer (§15.2 task 10). Instantiated here so the
    // asset is in the synthed template; Chunk 5 handlers (Approve,
    // Deny, GetPolicies, CreateTask) attach the layer via
    // ``fn.addLayers(cedarWasmLayer.layer)``.
    const cedarWasmLayer = new CedarWasmLayer(this, 'CedarWasmLayer');

    // --trace trajectory storage (design §10.1). Opt-in per task; only
    // written when the submit payload sets ``trace: true``.
    const traceArtifactsBucket = new TraceArtifactsBucket(this, 'TraceArtifactsBucket');

    // Attachment storage — images, files, and URL-fetched content for tasks.
    const attachmentsBucket = new AttachmentsBucket(this, 'AttachmentsBucket');

    NagSuppressions.addResourceSuppressions(attachmentsBucket.bucket, [
      {
        id: 'AwsSolutions-S1',
        reason: 'Task attachments: writes from create-task and orchestrator Lambdas only; reads by agent via IAM role. 90-day lifecycle; versioning + screening prevent TOCTOU. Access logging not justified for this use case.',
      },
    ]);

    // Server access logging intentionally disabled. Rationale:
    //  - uploads: only the per-task SessionRole (``AgentSessionRole``
    //    below), tag-scoped to its own user and task prefixes. No
    //    compute role holds a grant on this bucket.
    //  - reads: only via short-lived presigned URL issued by
    //    ``get-trace-url`` after a Cognito auth check + ownership
    //    check against the TaskRecord.
    //  - 7-day object TTL bounds blast radius.
    //  - adding a log bucket would double S3 footprint for a debug-only
    //    feature users explicitly opt into with ``--trace``.
    // Note: default CloudTrail does NOT capture S3 object-level
    // events (PutObject / GetObject via presigned URL), so there is
    // intentionally no object-level audit trail for this bucket. That
    // is an accepted trade-off for a sample-project debug feature —
    // the cost/complexity of CloudTrail data events or a log bucket
    // is not justified for opt-in ``--trace`` usage. If a future
    // requirement needs audit, the right fix is a CloudTrail data
    // event selector on this bucket, not server access logs.
    NagSuppressions.addResourceSuppressions(traceArtifactsBucket.bucket, [
      {
        id: 'AwsSolutions-S1',
        reason: 'Debug-only artifacts (design §10.1) with 7-day TTL; uploads confined to the per-task SessionRole, tag-scoped to its own user and task prefixes; reads only via short-lived presigned URLs from an authn\'d handler. Object-level audit intentionally omitted — cost/complexity of CloudTrail data events or a log bucket is not justified for opt-in --trace usage.',
      },
    ]);

    // --- Repository onboarding ---
    const blueprintDefinitions = props.blueprints ?? resolveBlueprintDefinitions(this.node);
    for (const { id: blueprintId, ...definition } of blueprintDefinitions) {
      new Blueprint(this, blueprintId, { ...definition, repoTable: repoTable.table });
    }

    // GitHub token stored in Secrets Manager — agent fetches at startup via ARN
    const githubTokenSecret = new secretsmanager.Secret(this, 'GitHubTokenSecret', {
      description: 'GitHub personal access token for the background agent',
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.githubTokenSecret = githubTokenSecret;

    NagSuppressions.addResourceSuppressions(githubTokenSecret, [
      {
        id: 'AwsSolutions-SMG4',
        reason: 'GitHub PAT is managed externally — automatic rotation is not applicable',
      },
    ]);

    // --- MicroVM layout and suspend gates (read early) ---
    // `lambdaMicrovmEnabled` comes from the `compute_types` selection above.
    // Read these HERE, well above the constructs they gate, because TaskApi is
    // instantiated before them (ADR-021 sub-decision 4).
    const microvmNestedContext = this.node.tryGetContext('microvm_nested_stack');
    if (microvmNestedContext !== undefined && ![true, false, 'true', 'false'].includes(microvmNestedContext)) {
      throw new Error('microvm_nested_stack must be true or false');
    }
    // Require an explicit layout until flat-to-nested migration is verified.
    // A synth-time AWS lookup cannot protect deployments of saved assemblies.
    const microvmNested = microvmNestedContext !== false && microvmNestedContext !== 'false';
    if (lambdaMicrovmEnabled && microvmNestedContext === undefined) {
      throw new Error(
        'microvm_nested_stack must be explicitly selected: use --context microvm_nested_stack=true '
        + 'for new or already-nested deployments, or --context microvm_nested_stack=false for existing flat deployments. '
        + 'Changing an existing flat deployment to nested can erase artifacts and pending payloads; '
        + 'setting true does not perform a migration. See docs/verification/645-p3-nested-stack.md.',
      );
    }
    const microvmResourceNamePrefix = this.node.tryGetContext('microvm_resource_name_prefix');
    if (microvmResourceNamePrefix !== undefined) {
      if (typeof microvmResourceNamePrefix !== 'string') {
        throw new Error('microvm_resource_name_prefix must be a string');
      }
      if (!microvmNested) {
        throw new Error('microvm_resource_name_prefix cannot be used with microvm_nested_stack=false');
      }
    }
    const suspendContext = this.node.tryGetContext('microvm_approval_suspend_enabled');
    if (suspendContext !== undefined && ![true, false, 'true', 'false'].includes(suspendContext)) {
      throw new Error('microvm_approval_suspend_enabled must be true or false');
    }
    const microvmApprovalSuspendEnabled = suspendContext === true || suspendContext === 'true';

    // --- Tool-federation Gateway deploy gate (ADR-019 P1) ---
    // Whether to provision the AgentCore Gateway that federates the agent's MCP
    // tools (P1: one read-only Lambda target, ``abca_repo_config``). OFF by
    // default and additive — the resources synthesize only when the
    // ``toolGateway`` feature is selected, so the default synth (and the
    // synth-coverage test that synths with default context) stays byte-for-byte
    // unchanged and introduces no new CFN types into the bootstrap policy set.
    const toolGatewayEnabled = features.toolGateway;

    // RFC #249 Phase 1 (Linear OAuth token vault). Additive + default-off:
    // resolved here (early) so the agent runtime env map + the LinearIdentityVault
    // construct + the token grants all key off one predicate and cannot drift.
    const linearIdentityVaultEnabled = this.node.tryGetContext('enableLinearIdentityVault') === true
      || this.node.tryGetContext('enableLinearIdentityVault') === 'true';
    if (linearIdentityVaultEnabled && !features.linear) {
      throw new Error('enableLinearIdentityVault requires the linear feature; enable Linear or drop the vault switch');
    }
    // Resolved once, next to the gate, for the same anti-drift reason: the construct,
    // the agent runtime env, the platform config and the CLI-facing output must all
    // name the SAME workload identity, and a second copy of the derivation is a
    // second chance to disagree.
    const linearVaultWorkload = linearVaultWorkloadName(this);

    // ADR-018 Phase 2 (Linear native agent sessions, #990). Additive + default-off
    // (ADR-006): the Linear receiver, processor and fan-out consumer key off this
    // one predicate. Flip it together with the Linear app's "Agent session events"
    // webhook category — with the category on and this off, every mention opens a
    // session nothing answers.
    const linearAgentSessionsEnabled = isLinearAgentSessionsContextOn(this.node.tryGetContext('enableLinearAgentSessions'));

    // The operator-supplied MicroVM image inputs, resolved HERE (pure context
    // reads, no construct dependency) rather than at the construct's call site
    // below, because TaskApi — created well before the MicroVM construct — needs
    // to know whether an image will exist in order to decide whether the cancel
    // Lambda gets a `lambda:TerminateMicrovm` grant at all. The same object is
    // handed to the construct, and `isLambdaMicrovmImageConfigured` is the single
    // shared predicate, so the two cannot drift.
    //
    // Base-image ARNs/versions are Region-scoped service data only discoverable
    // through ``aws lambda-microvms list-managed-microvm-images``, and the
    // artifact has to be uploaded to the bucket THIS stack creates — hence
    // context values rather than defaults. See the construct's "three states"
    // table and cdk/scripts/package-microvm-artifact.sh for the bootstrap
    // sequence.
    const microvmImageInputs: LambdaMicrovmImageInputs = {
      baseImageArn: this.node.tryGetContext('microvm_base_image_arn'),
      baseImageVersion: this.node.tryGetContext('microvm_base_image_version'),
      artifactSha256: this.node.tryGetContext('microvm_artifact_sha256'),
      managedImageVersion: this.node.tryGetContext('microvm_managed_image_version'),
      externalImageIdentifier: this.node.tryGetContext('microvm_image_identifier'),
      externalImageVersion: this.node.tryGetContext('microvm_image_version'),
    };
    const microvmImageConfigured = lambdaMicrovmEnabled
      && isLambdaMicrovmImageConfigured(microvmImageInputs);

    // MicroVM image ARN placeholder — the image is created AFTER TaskApi, but the
    // cancel and decision-handler grants must be scoped to it. Same Lazy.string cycle-break as
    // the runtime / orchestrator / SessionRole ARNs below.
    let microvmImageArnHolder: string | undefined;
    const lazyMicrovmImageArn = Lazy.string({
      produce: () => {
        if (!microvmImageArnHolder) {
          throw new Error('MicroVM image ARN was accessed before LambdaMicrovmCompute was created');
        }
        return microvmImageArnHolder;
      },
    });

    // Network isolation — VPC with restricted egress.
    // AgentCore only supports a subset of physical availability zones per
    // region, and AZ *names* are aliased per-account, so the default maxAzs
    // selection can land the Runtime ENIs in an unsupported zone and fail the
    // deploy. `props.agentCoreAvailabilityZones` carries the AZ names resolved in
    // main.ts (`resolveAgentCoreAzs`): the validated `agentcore:availabilityZones`
    // override, else auto-selected from the account's AgentCore-supported zones
    // when synth has a concrete account/region. Left undefined otherwise, so the
    // construct keeps CDK's default AZ selection. See constructs/agentcore-azs.ts.
    const agentVpc = props.network ?? new AgentVpc(this, 'AgentVpc', {
      ...(props.agentCoreAvailabilityZones?.length
        ? { availabilityZones: props.agentCoreAvailabilityZones }
        : {}),
    });

    if (!props.network) {
      // The default topology retains the original ownership and construct paths.
      new DnsFirewall(this, 'DnsFirewall', {
        vpc: agentVpc.vpc,
        additionalAllowedDomains: blueprintEgressDomains(blueprintDefinitions),
        observationMode: true,
      });
    }

    // --- AgentCore Memory (cross-task learning) ---
    const agentMemory = new AgentMemory(this, 'AgentMemory');
    // What the agent compute roles may use: nothing with the memory kernel (PoC).
    const agentComputeMemory = computeAgentMemory(agentMemory, memoryKernelEnabled);

    // --- Bedrock Guardrail for prompt injection detection ---
    // (Declared early so TaskApi — constructed before the runtimes — can reference it.)
    const inputGuardrail = new bedrock.Guardrail(this, 'InputGuardrail', {
      guardrailName: `task-input-guardrail-${this.stackName}`.slice(0, GUARDRAIL_NAME_MAX_LENGTH),
      description: 'Screens task submissions for prompt injection attacks',
      contentFilters: [
        {
          type: bedrock.ContentFilterType.PROMPT_ATTACK,
          // MEDIUM blocks on MEDIUM+HIGH confidence; LOW-confidence
          // detections are ignored. Observed during extended deploy
          // validation: at HIGH (blocks LOW too) the
          // PROMPT_ATTACK classifier is stochastic at the LOW tier and
          // flags ordinary imperative-mood task descriptions and
          // ordinary PR bodies (pr_iteration hydration). MEDIUM matches
          // the Bedrock documentation's default for non-adversarial
          // user input. The previous threshold blocked legitimate
          // natural-language submissions (e.g. "Make no changes, just
          // inspect README.md and finish.", "enumerate every plugin in
          // extreme detail") and legitimate pr_iteration hydrations
          // against PRs containing normal imperative documentation.
          inputStrength: bedrock.ContentFilterStrength.MEDIUM,
          outputStrength: bedrock.ContentFilterStrength.NONE,
        },
      ],
    });

    // The version every consumer pins: `inputGuardrail.guardrailVersion` is the working
    // draft. The guardrail gets its whole configuration in the constructor above: a
    // change made to it after this line would reach no published version. The comment
    // of publishGuardrailVersion() says which changes fail the synthesis.
    const inputGuardrailVersion = publishGuardrailVersion(inputGuardrail, 'Initial version');

    // --- TaskApi is constructed before the orchestrator (which it needs the
    // ARN of) and before the Runtime (which it needs the ARN of, for the
    // cancel-task Lambda's stop-session permission). We break both cycles
    // with Lazy strings that resolve to CloudFormation tokens at synth time.
    let orchestratorArnHolder: string | undefined;
    const lazyOrchestratorArn = Lazy.string({
      produce: () => {
        if (!orchestratorArnHolder) {
          throw new Error('Orchestrator ARN was accessed before the TaskOrchestrator was created');
        }
        return orchestratorArnHolder;
      },
    });

    // Runtime ARN placeholder — the runtime is created AFTER TaskApi so the
    // Lambda handlers can get their env var via a Lazy.string reference.
    let runtimeArnHolder: string | undefined;
    const lazyRuntimeArn = Lazy.string({
      produce: () => {
        if (!runtimeArnHolder) {
          throw new Error('Runtime ARN was accessed before Runtime was created');
        }
        return runtimeArnHolder;
      },
    });

    // SessionRole ARN placeholder — the per-task SessionRole is created
    // AFTER the Runtime (it lists runtime.role as an assuming principal), but
    // its ARN must be injected into the runtime's environment so the agent can
    // assume it. Break the cycle with a Lazy.string, same pattern as above.
    let sessionRoleArnHolder: string | undefined;
    const lazySessionRoleArn = Lazy.string({
      produce: () => {
        if (!sessionRoleArnHolder) {
          throw new Error('SessionRole ARN was accessed before AgentSessionRole was created');
        }
        return sessionRoleArnHolder;
      },
    });

    let ecsClusterArnHolder: string | undefined;
    const lazyEcsClusterArn = Lazy.string({
      produce: () => {
        if (!ecsClusterArnHolder) throw new Error('ECS cluster ARN was accessed before compute was created');
        return ecsClusterArnHolder;
      },
    });

    // Per-user concurrency cap. Declared once, here, for every function that reads
    // MAX_CONCURRENT_TASKS_PER_USER: those of the task API, the orchestrator
    // (admission control), the admission-queue pickup, the Linear and Jira
    // integrations and the orchestration reconcilers (their release throttle).
    // They must never drift: each has to count against the SAME ceiling admission
    // enforces. A construct that is not passed the cap falls back to a default of
    // its own.
    const maxConcurrentTasksPerUser = 10;

    // --- Task API (REST API + Cognito + Lambda handlers) ---
    const taskApi = this.taskApi = new TaskApi(this, 'TaskApi', {
      nudgeRateLimitPerMinute: NUDGE_RATE_LIMIT_PER_MINUTE,
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      taskNudgesTable: taskNudgesTable.table,
      taskApprovalsTable: taskApprovalsTable.table,
      cedarWasmLayer: cedarWasmLayer.layer,
      repoTable: repoTable.table,
      webhookTable: webhookTable.table,
      apiKeyTable: apiKeyTable.table,
      orchestratorFunctionArn: lazyOrchestratorArn,
      guardrailId: inputGuardrail.guardrailId,
      guardrailVersion: inputGuardrailVersion,
      ...(agentCoreEnabled && { agentCoreStopSessionRuntimeArn: lazyRuntimeArn }),
      ...(ecsEnabled && { ecsClusterArn: lazyEcsClusterArn }),
      traceArtifactsBucket: traceArtifactsBucket.bucket,
      attachmentsBucket: attachmentsBucket.bucket,
      userConcurrencyTable: userConcurrencyTable.table,
      maxConcurrentTasksPerUser,
      budgetTable: budgetTable.table,
      // ADR-021: gives the cancel Lambda `lambda:TerminateMicrovm`, scoped to the
      // platform MicroVM image, so cancelling a MicroVM-backed task stops compute
      // immediately. Omitted when no image is configured — there can be no
      // MicroVM-backed task to cancel then.
      ...(microvmImageConfigured && { lambdaMicrovmImageArn: lazyMicrovmImageArn }),
      largeBodyWebhookPaths: ([
        features.linear && '/v1/linear/webhook',
        features.jira && '/v1/jira/webhook',
        features.deployPreviewScreenshots && '/v1/github/webhook',
      ] as const).filter((webhookPath): webhookPath is LargeBodyWebhookPath => webhookPath !== false),
    });

    // Agent asset registry API (#246) in its own NestedStack + RestApi so its
    // ~35 resources don't count against this root stack's 500-resource limit.
    // It authorizes against the SHARED Cognito user pool, so a caller's JWT works
    // on both APIs; the CLI targets its distinct URL (RegistryApiUrl output) for
    // `registry` commands.
    const registryApi = agentRegistry
      ? new RegistryApi(this, 'RegistryApi', {
        agentRegistryId: agentRegistry.registryId,
        userPool: taskApi.userPool,
      })
      : undefined;

    // --- Tool-federation Gateway (ADR-019 P1, CONTEXT-GATED) ---
    // Provisioned only under ``--context enableToolGateway=true`` (gate read
    // above). When on, exposes one read-only Lambda tool (``abca_repo_config``)
    // through an AgentCore Gateway with SigV4 inbound + gateway-role outbound.
    // The agent reaches it via an in-process SigV4-signing MCP bridge that reads
    // ``ABCA_TOOL_GATEWAY_URL`` (wired below on every substrate role).
    const toolGateway = toolGatewayEnabled
      ? new ToolGateway(this, 'ToolGateway', { repoTable: repoTable.table })
      : undefined;

    // --- AgentCore Runtime (IAM-authed orchestrator path) ---
    //
    // One runtime, invoked by OrchestratorFn via SigV4. See
    // `docs/design/INTERACTIVE_AGENTS.md` §3.1 and AD-1.
    // Outbound SDK solution attribution (#319): the same app-id the
    // SolutionUaAspect sets on Lambdas, computed here so the AgentCore runtime
    // and ECS container (which the Lambda-only Aspect can't reach) carry it
    // too. Respects the `-c sdkUaAppId` override / empty-string opt-out.
    const sdkUaAppId = buildAppId(
      this.stackName,
      this.node.tryGetContext('sdkUaAppId') as string | undefined,
    );

    // Cross-Region inference-profile geography (`bedrockGeoRegion`, default
    // `us`). Resolved once and used for BOTH the auxiliary-model env var below
    // and the Bedrock grants further down, so a deployment can never grant one
    // geography's profiles while telling the agent to call another's.
    const bedrockGeoRegion = resolveBedrockGeoRegion(this.node);

    // Keep the AgentCore log groups owned across explicit backend switches,
    // with the existing destroy policy so rollback and same-name reinstall work.
    const applicationLogGroup = new logs.LogGroup(this, 'RuntimeApplicationLogGroup', {
      logGroupName: `/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/${this.stackName}`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const usageLogGroup = new logs.LogGroup(this, 'RuntimeUsageLogGroup', {
      logGroupName: `/aws/vendedlogs/bedrock-agentcore/runtime/USAGE_LOGS/${this.stackName}`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Newer models (the Opus 5.5 default among them) also authorize each call
    // against the account's default Bedrock project: same grantees as the models.
    const defaultBedrockProject = new BedrockDefaultProject(this);

    let runtime: agentcore.Runtime | undefined;
    let agentLogGroup: logs.ILogGroup | undefined;
    if (agentCoreEnabled) {
      // The platform is passed, as for the ECS image below. agent/Dockerfile selects its own
      // binaries by the image's architecture and checks them, so an image built without it is
      // correct too; passing it keeps what BuildKit derives from the platform the build
      // targets, which is the host's when none is passed (TARGETARCH, a `COPY --from` of a
      // registry image), in line with the image (#1112).
      const artifact = agentcore.AgentRuntimeArtifact.fromAsset(repoRoot, {
        file: 'agent/Dockerfile',
        platform: ecr_assets.Platform.LINUX_ARM64,
      });
      const runtimeEnvironmentVariables = {
        GITHUB_TOKEN_SECRET_ARN: githubTokenSecret.secretArn,
        AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
        CLAUDE_CODE_USE_BEDROCK: '1',
        ANTHROPIC_LOG: 'debug',
        // Cross-region inference-profile ids (geo prefix), NOT bare foundation-model
        // ids: Claude 4.x can't be invoked on-demand by bare id (400 "on-demand
        // throughput isn't supported"). Both are derived from `bedrockGeoRegion` rather
        // than hardcoded, so neither can silently split from the granted profiles on a
        // non-default deploy, and the model ids come from the same constants the grant
        // list interpolates.
        //
        // The MAIN model is set here deliberately, and was previously absent: only the
        // auxiliary var was injected, so the main model fell through to a literal in
        // agent/src/config.py that a geography change does not touch. A deploy with a
        // different `bedrockGeoRegion` therefore granted one geography's profiles while
        // the agent asked for another's, and every task with no per-repo override failed
        // at turn 0 with AccessDenied.
        //
        // The lambda-microvm `platform_config` block below derives the same two values
        // from the same geography. runner.py re-sets both at spawn time; a per-repo
        // `model_id` still overrides.
        ANTHROPIC_MODEL: inferenceProfileId(bedrockGeoRegion, PLATFORM_DEFAULT_MODEL_ID),
        ANTHROPIC_DEFAULT_HAIKU_MODEL: inferenceProfileId(bedrockGeoRegion, PLATFORM_DEFAULT_AUX_MODEL_ID),
        TASK_TABLE_NAME: taskTable.table.tableName,
        TASK_EVENTS_TABLE_NAME: taskEventsTable.table.tableName,
        NUDGES_TABLE_NAME: taskNudgesTable.table.tableName,
        // Cedar HITL approval gates (§6.5). Agent's task_state primitives
        // use this to write PENDING rows + transition tasks to
        // AWAITING_APPROVAL; absent → hook fails closed with
        // ``approval_write_failed`` (the `ApprovalTablesUnavailable` path).
        TASK_APPROVALS_TABLE_NAME: taskApprovalsTable.table.tableName,
        // Hint for the hook's remaining-maxLifetime calculation (§6.5
        // pseudocode line 793). Kept in sync with the AgentCore
        // lifecycle configuration below so drift is visible. 8 hours.
        AGENTCORE_MAX_LIFETIME_S: '28800',
        USER_CONCURRENCY_TABLE_NAME: userConcurrencyTable.table.tableName,
        // Per-task SessionRole: the agent assumes this with session tags
        // {user_id, repo, task_id} and uses the scoped creds for tenant-data
        // (DDB/S3) access. Resolved lazily — the role lists runtime.role as an
        // assuming principal, so it is created after the runtime.
        AGENT_SESSION_ROLE_ARN: lazySessionRoleArn,
        // --trace artifact store (§10.1). The agent writes the JSONL
        // trajectory to ``traces/<user_id>/<task_id>.jsonl.gz`` on
        // terminal state when the submit payload enabled ``trace``.
        TRACE_ARTIFACTS_BUCKET_NAME: traceArtifactsBucket.bucket.bucketName,
        // Repo-less deliverable artifacts: a deliver_artifact step
        // uploads its product to ``artifacts/<task_id>/`` in the same bucket.
        ARTIFACTS_BUCKET_NAME: traceArtifactsBucket.bucket.bucketName,
        LOG_GROUP_NAME: applicationLogGroup.logGroupName,
        MEMORY_ID: agentMemory.memory.memoryId,
        MAX_TURNS: '100',
        // Session storage: the S3-backed FUSE mount at /mnt/workspace does NOT
        // support flock(). Only caches whose tools never call flock() go there.
        // Everything else stays on local ephemeral disk.
        //
        // Local disk (tools use flock):
        //   AGENT_WORKSPACE — omitted, defaults to /workspace
        //   MISE_DATA_DIR — mise's pipx backend sets UV_TOOL_DIR inside installs/,
        //     and uv flocks that directory → must be local.
        MISE_DATA_DIR: '/tmp/mise-data',
        UV_CACHE_DIR: '/tmp/uv-cache',
        // Persistent mount (no flock):
        CLAUDE_CONFIG_DIR: '/mnt/workspace/.claude-config',
        npm_config_cache: '/mnt/workspace/.npm-cache',
        // Outbound SDK solution attribution (#319): botocore reads
        // AWS_SDK_UA_APP_ID natively → `app/uksb-wt64nei4u6#{stack}`. The
        // Lambda-only Aspect can't reach this runtime, so set it explicitly.
        ...(sdkUaAppId ? { AWS_SDK_UA_APP_ID: sdkUaAppId } : {}),
        // ADR-019 P1: the federated-tool Gateway URL (context-gated). Present only
        // when ``--context enableToolGateway=true``; the agent's in-process SigV4
        // MCP bridge (gateway_tools.build_gateway_server) reads it to register the
        // ``abca_gateway`` SDK server. Absent → no gateway tool, unchanged.
        ...(toolGateway ? { ABCA_TOOL_GATEWAY_URL: toolGateway.gatewayUrl } : {}),
        // RFC #249 Phase 1 (context-gated `enableLinearIdentityVault`): tell the
        // agent's Linear token resolver to mint via the AgentCore Token Vault when
        // a task carries a provider name. Absent → the agent stays on the
        // Secrets-Manager path. The workload name is the stack-derived value computed
        // above and passed INTO the construct — the construct has no default of its own,
        // and a rename orphans every consent already given.
        ...(linearIdentityVaultEnabled
          ? { LINEAR_VAULT_ENABLED: 'true', LINEAR_WORKLOAD_IDENTITY_NAME: linearVaultWorkload }
          : {}),
      };

      const runtimeNetworkConfig = agentcore.RuntimeNetworkConfiguration.usingVpc(this, {
        vpc: agentVpc.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        securityGroups: [agentVpc.runtimeSecurityGroup],
      });

      // LifecycleConfiguration — both timers set to the AgentCore 8h maximum so
      // long-running tasks (approval waits, heavy builds) are not evicted.
      const lifecycleConfiguration: agentcore.LifecycleConfiguration = {
        idleRuntimeSessionTimeout: Duration.hours(RUNTIME_SESSION_TIMEOUT_HOURS),
        maxLifetime: Duration.hours(RUNTIME_SESSION_TIMEOUT_HOURS),
      };

      // Construct id 'Runtime' is load-bearing — renaming it forces CFN to
      // CREATE the new resource before DELETING the old one, violating
      // AgentCore's account-level runtimeName uniqueness and triggering an
      // UPDATE_ROLLBACK.
      runtime = new agentcore.Runtime(this, 'Runtime', {
        agentRuntimeArtifact: artifact,
        networkConfiguration: runtimeNetworkConfig,
        environmentVariables: runtimeEnvironmentVariables,
        lifecycleConfiguration: lifecycleConfiguration,
        loggingConfigs: [
          {
            logType: agentcore.LogType.APPLICATION_LOGS,
            destination: agentcore.LoggingDestination.cloudWatchLogs(applicationLogGroup),
          },
          {
            logType: agentcore.LogType.USAGE_LOGS,
            destination: agentcore.LoggingDestination.cloudWatchLogs(usageLogGroup),
          },
        ],
      });

      runtimeArnHolder = runtime.agentRuntimeArn;
      agentLogGroup = applicationLogGroup;

      // --- AgentCore log delivery: the library owns these logical ids, not us ---
      //
      // The Runtime above creates a DeliverySource / DeliveryDestination / Delivery
      // trio per loggingConfig, naming them from its own construct path. We
      // deliberately leave those names alone, and that is load-bearing.
      //
      // Renaming any of them is fatal on an existing stack. A DeliverySource is
      // unique per (resource ARN, log type) account-wide and the runtime ARN does not
      // change, so CloudFormation's create-before-delete produces a second source for
      // the same runtime, CloudWatch Logs rejects it as already existing, and the
      // whole update rolls back. Note what that implies: no choice of name avoids the
      // collision, because the conflict is on the ARN they point at rather than on
      // their own names. Only leaving a logical id untouched updates in place.
      //
      // An earlier version overrode them from a table of ids recorded off a live
      // stack, keyed by stack NAME. Stack name is not a proxy for deployed state:
      // two accounts running a stack of the same name had diverged, so the table was
      // correct for one and caused the rename on the other. No set of literals can
      // describe every account, so we hold none and let the library generate them —
      // deterministically, identically in every account, with nothing to keep in sync.
      //
      // The one cost: a stack deployed before a library-side rename, or held on older
      // ids by that table, converges once and needs a one-time operator step first,
      // since the old resources must be gone before the new ones are created. That
      // step, and how to tell whether a stack needs it, are in
      // docs/design/OBSERVABILITY.md ("AgentCore log delivery").

      // --- Session storage (preview) ---
      // The L2 construct does not yet expose filesystemConfigurations; use the
      // CFN escape hatch. /mnt/workspace mount backs the persistent cache
      // shared across tasks in the same repo.
      const cfnRuntime = runtime.node.defaultChild as CfnResource;
      cfnRuntime.addPropertyOverride('FilesystemConfigurations', [
        {
          SessionStorage: {
            MountPath: '/mnt/workspace',
          },
        },
      ]);

      // --- IAM grants ---
      // Per-session IAM scoping: tenant-data access (the four
      // task_id-partitioned tables + the agent's trace/attachment S3 objects)
      // is NOT granted to the runtime ExecutionRole. Instead the agent assumes a
      // per-task SessionRole (created below) with session tags
      // {user_id, repo, task_id}, and that role carries the tenant-data grants
      // constrained by aws:PrincipalTag conditions. The runtime role keeps only
      // non-tenant / shared access:
      //   - UserConcurrencyTable: user-scoped counter (agent path does not write
      //     it today; left here for the reconciler/orchestrator parity).
      //   - GitHub PAT secret: read once at startup, before the agent assumes the
      //     SessionRole.
      //   - CloudWatch Logs + AgentCore Memory: shared/non-tenant.
      userConcurrencyTable.table.grantReadWriteData(runtime);
      githubTokenSecret.grantRead(runtime);
      applicationLogGroup.grantWrite(runtime);
      // Memory kernel PoC: with the kernel, agents never read or write memory
      // (demo step "no agent access"), so the runtime holds no memory grant.
      grantComputeMemory(agentComputeMemory, runtime);
      defaultBedrockProject.grantInvoke(runtime);

      // ADR-019 P1 (context-gated): let the runtime SigV4-invoke the tool Gateway
      // (``bedrock-agentcore:InvokeGateway``). No-op unless the gateway is
      // provisioned. The ECS task role gets the parallel grant via the
      // EcsAgentCluster prop below (substrate parity).
      toolGateway?.grantInvoke(runtime);
    }

    // Grant the runtime invoke on each configured foundation model + its
    // cross-Region inference profile in the configured geography
    // (`bedrockGeoRegion` — `global` in the shipped cdk.json, `us` absent any context). The model set is a single source of
    // truth (constructs/bedrock-models.ts), shared with the ECS task role and
    // overridable via the `bedrockModels` CDK context. Each invokable is also
    // collected so the same set is granted to the SessionRole below (for cost
    // attribution) — the two grants derive from one list and can't drift.
    // Scoping stays per-model (no Resource:'*'); account-level Bedrock access
    // remains the outer gate.
    const invokableBedrockModels: bedrock.IBedrockInvokable[] = [];
    const grantedModelIds = resolveBedrockModelIds(this.node);

    // The platform's OWN defaults must be inside the set this deploy grants.
    //
    // Asserted HERE rather than in `resolveBedrockModelIds` because this stack is where
    // the two facts meet: it builds the grant from that list AND injects
    // `PLATFORM_DEFAULT_MODEL_ID` / `PLATFORM_DEFAULT_AUX_MODEL_ID` as `ANTHROPIC_MODEL`
    // / `ANTHROPIC_DEFAULT_HAIKU_MODEL` on all three substrates. The resolver only
    // validates the list's shape and has no business knowing the defaults.
    //
    // Without this, `-c bedrockModels='["anthropic.claude-sonnet-4-6"]'` — a documented,
    // code-change-free override — synthesizes clean while granting only Sonnet profiles
    // and telling every substrate to invoke Opus 5. Every task with no per-repo pin then
    // fails at turn 0 with AccessDenied naming no cause. Verified before fixing.
    //
    // This is the boundary the PR's other guards missed: a repo naming an ungranted model
    // is rejected by `repo onboard --model`, a workflow naming one by admission — the
    // platform naming one for itself was checked nowhere.
    const ungrantedDefaults = [PLATFORM_DEFAULT_MODEL_ID, PLATFORM_DEFAULT_AUX_MODEL_ID]
      .filter((m) => !grantedModelIds.includes(m));
    if (ungrantedDefaults.length > 0) {
      throw new Error(
        'Context \'bedrockModels\' omits the platform default model(s) '
        + `${ungrantedDefaults.map((m) => `'${m}'`).join(' and ')}. Every substrate is told to `
        + 'invoke them regardless of that list, so tasks with no per-repo model would fail at '
        + 'turn 0 with AccessDenied. Add them to the override, or change the platform default '
        + 'in cdk/src/handlers/shared/bedrock-model-constants.ts alongside it.',
      );
    }

    for (const modelId of grantedModelIds) {
      const foundationModel = new bedrock.BedrockFoundationModel(modelId, {
        supportsAgents: true,
        supportsCrossRegion: true,
      });
      const crossRegionProfile = bedrock.CrossRegionInferenceProfile.fromConfig({
        geoRegion: bedrockGeoRegion,
        model: foundationModel,
      });
      if (runtime) {
        foundationModel.grantInvoke(runtime);
        crossRegionProfile.grantInvoke(runtime);
      }
      invokableBedrockModels.push(foundationModel, crossRegionProfile);
    }
    // The default Bedrock project (declared above the runtime, which is granted it there).
    invokableBedrockModels.push(defaultBedrockProject);

    // --- Per-task SessionRole ---
    // Holds the tenant-data grants (the four task_id-partitioned tables, plus
    // per-user-prefixed trace writes and attachment reads), each constrained
    // by aws:PrincipalTag conditions so a compromised session reaches only its
    // own task's data. The agent assumes this with refreshable credentials
    // (1h role-chaining cap, tasks run to 8h). Trust admits the runtime
    // roles of the deployed backends as assuming principals. ECS and MicroVM
    // admit their role during construction below.
    const agentSessionRole = new AgentSessionRole(this, 'AgentSessionRole', {
      ...(runtime ? { assumingRoles: [runtime.role] } : { deferComputeRoleBinding: true }),
      taskScopedTables: [
        taskTable.table,
        taskEventsTable.table,
        taskApprovalsTable.table,
        taskNudgesTable.table,
      ],
      traceArtifactsBucket: traceArtifactsBucket.bucket,
      attachmentsBucket: attachmentsBucket.bucket,
      // Session-tagged Bedrock grant for cost attribution — the same
      // invokables grantInvoke-ed to the runtime above, so the grants stay in
      // lockstep.
      invokableModels: invokableBedrockModels,
    });
    sessionRoleArnHolder = agentSessionRole.role.roleArn;

    // X-Ray tracing disabled — requires account-level UpdateTraceSegmentDestination
    // which needs CloudWatch Logs resource policy propagation. Re-enable via
    // tracingEnabled: true once resolved.

    if (runtime) {
      NagSuppressions.addResourceSuppressions(runtime, [
        {
          id: 'AwsSolutions-IAM5',
          reason: 'AgentCore runtime requires wildcard permissions for CloudWatch Logs, Bedrock model invocation, and cross-region inference profiles — generated by CDK L2 construct grants',
        },
      ], true);
    }

    // CDK splits large role policies during synth, after constructor-time
    // suppressions have visited the existing children. Apply the documented
    // exceptions to those later policies before cdk-nag inspects them, matching
    // the owning role without relying on a particular OverflowPolicy<N> index.
    const OVERFLOW_SUPPRESSIONS: readonly {
      readonly pathFragment: string;
      readonly reason: string;
      readonly appliesTo?: NagPackSuppression['appliesTo'];
    }[] = [
      {
        pathFragment: '/Runtime/ExecutionRole/OverflowPolicy',
        reason:
          'CDK-generated overflow policy on the runtime ExecutionRole inherits the same wildcard Bedrock / CloudWatch actions suppressed on the base policy. Auto-split triggers when the role exceeds the inline-policy size limit; suppression applies to all overflow policies via an Aspect so future splits are covered.',
      },
      {
        // #812: granting the Linear webhook processor SNS publish on the
        // CMK-encrypted alerts topic pushed its role over the same limit. The
        // wildcard is `kms:GenerateDataKey*`, emitted by SNS Topic.grantPublish for
        // an encrypted topic (the * covers the …WithoutPlaintext variant) and
        // scoped to that one topic key — not a wildcard resource.
        pathFragment: '/LinearIntegration/WebhookProcessorFn/ServiceRole/OverflowPolicy',
        reason:
          'CDK-generated overflow policy on the Linear webhook processor role carries the kms:GenerateDataKey* that SNS Topic.grantPublish emits for the CMK-encrypted operational-alerts topic. Scoped to that single topic key; the wildcard only spans the GenerateDataKey/GenerateDataKeyWithoutPlaintext pair.',
      },
      {
        // Image lifecycle grants can push existing channel secret grants into
        // an overflow policy. Exempt only those resource patterns; other wildcard
        // grants in this role's future overflow documents still require review.
        pathFragment: '/TaskOrchestrator/OrchestratorFn/ServiceRole/OverflowPolicy',
        reason:
          'Channel setup creates workspace-specific OAuth secrets and Linear vault providers after deployment. These grants retain the configured account and Region and match only the Linear/Jira secret prefixes and Linear vault provider/client-secret prefixes. Wide backend selections can also spill the MicroVM lifecycle grant, which is scoped to the single platform image ARN plus its <arn>:* version suffix.',
        appliesTo: [{
          regex: '/^Resource::<[A-Za-z0-9]+\\.ImageArn>:\\*$/',
        }, {
          regex: '/^Resource::arn:.*:secretsmanager:.*:secret:bgagent-jira-oauth-\\*$/',
        }, {
          regex: '/^Resource::arn:.*:secretsmanager:.*:secret:bgagent-linear-oauth-\\*$/',
        }, {
          regex: '/^Resource::arn:.*:bedrock-agentcore:.*:token-vault/default/oauth2credentialprovider/bgagent-linear-oauth-\\*$/',
        }, {
          regex: '/^Resource::arn:.*:secretsmanager:.*:secret:bedrock-agentcore-identity!default/oauth2/bgagent-linear-oauth-\\*$/',
        }],
      },
      {
        pathFragment: '/OrchestrationReconciler/ReconcilerFn/ServiceRole/OverflowPolicy',
        reason:
          'The reconciler mints Linear feedback tokens for workspace providers created during channel setup. The grant matches only Linear vault provider/client-secret prefixes in this account and Region.',
        appliesTo: [{
          regex: '/^Resource::arn:.*:bedrock-agentcore:.*:token-vault/default/oauth2credentialprovider/bgagent-linear-oauth-\\*$/',
        }, {
          regex: '/^Resource::arn:.*:secretsmanager:.*:secret:bedrock-agentcore-identity!default/oauth2/bgagent-linear-oauth-\\*$/',
        }],
      },
    ];
    const overflowSuppressionAspect = {
      visit(node: IConstruct) {
        const nodePath = node.node.path;
        if (!nodePath.endsWith('/Resource')) return;
        for (const { pathFragment, reason, appliesTo } of OVERFLOW_SUPPRESSIONS) {
          if (nodePath.includes(pathFragment)) {
            NagSuppressions.addResourceSuppressions(node, [{ id: 'AwsSolutions-IAM5', reason, appliesTo }]);
            return;
          }
        }
      },
    };
    // MUTATING priority: runs before cdk-nag's READONLY aspect so the
    // suppression is in place when the nag checks visit the overflow
    // policy. Default priority would race with cdk-nag (registered in
    // ``main.ts``) and the suppression would arrive too late.
    Aspects.of(this).add(overflowSuppressionAspect, { priority: AspectPriority.MUTATING });

    if (runtime) {
      new CfnOutput(this, 'RuntimeArn', {
        value: runtime.agentRuntimeArn,
        description: 'ARN of the AgentCore runtime',
      });
    }

    new CfnOutput(this, 'TaskTableName', {
      value: taskTable.table.tableName,
      description: 'Name of the DynamoDB task state table',
    });

    new CfnOutput(this, 'TaskEventsTableName', {
      value: taskEventsTable.table.tableName,
      description: 'Name of the DynamoDB task events audit table',
    });

    new CfnOutput(this, 'BudgetTableName', {
      value: budgetTable.table.tableName,
      description: 'Name of the monthly user/team budget configuration and spend table',
    });

    new CfnOutput(this, 'TaskNudgesTableName', {
      value: taskNudgesTable.table.tableName,
      description: 'Name of the DynamoDB task nudges table (Phase 2)',
    });

    new CfnOutput(this, 'TaskApprovalsTableName', {
      value: taskApprovalsTable.table.tableName,
      description: 'Name of the DynamoDB task approvals table (Cedar HITL)',
    });

    new CfnOutput(this, 'CedarWasmLayerArn', {
      value: cedarWasmLayer.layer.layerVersionArn,
      description: 'ARN of the Cedar-wasm Lambda layer (consumed by Chunk 5 REST handlers)',
    });

    new CfnOutput(this, 'UserConcurrencyTableName', {
      value: userConcurrencyTable.table.tableName,
      description: 'Name of the DynamoDB user concurrency table',
    });

    new CfnOutput(this, 'WebhookTableName', {
      value: webhookTable.table.tableName,
      description: 'Name of the DynamoDB webhook table',
    });

    new CfnOutput(this, 'ApiKeyTableName', {
      value: apiKeyTable.table.tableName,
      description: 'Name of the DynamoDB platform API key table',
    });

    new CfnOutput(this, 'RepoTableName', {
      value: repoTable.table.tableName,
      description: 'Name of the DynamoDB repo config table',
    });

    new CfnOutput(this, 'GitHubTokenSecretArn', {
      value: githubTokenSecret.secretArn,
      description: 'ARN of the Secrets Manager secret for the GitHub token',
    });

    if (agentRegistry) {
      new CfnOutput(this, 'AgentRegistryId', {
        value: agentRegistry.registryId,
        description: 'ID of the standalone Agent Registry asset registry (#246)',
      });

      new CfnOutput(this, 'AgentRegistryArn', {
        value: agentRegistry.registryArn,
        description: 'ARN of the standalone Agent Registry asset registry (#246)',
      });
    }

    new CfnOutput(this, 'TraceArtifactsBucketName', {
      value: traceArtifactsBucket.bucket.bucketName,
      description: 'Name of the S3 bucket storing --trace trajectory artifacts (design §10.1)',
    });

    // --- ECS Fargate compute backend (CONTEXT-GATED) ---
    // AgentCore's fixed microVM envelope OOM-kills heavy CI-parity builds
    // (a ~2800-test suite, for instance). ECS Fargate
    // gives a bigger, tunable task (see EcsAgentCluster for the exact vCPU/memory
    // sizing and the measurements behind it — a 32 GB task was OOM-killed by a
    // fully parallel build, which is why the build tier serialises with MISE_JOBS=1)
    // for repositories selecting ECS. Resources synthesize when `compute_types`
    // includes ecs or the legacy `compute_type=ecs` context is used. Default
    // synthesis remains AgentCore-only. The backend list is resolved near the
    // top of this constructor so TaskApi can apply the same cancellation gates.
    // Ephemeral bucket for ECS task payloads — the orchestrator writes the
    // payload here (it exceeds the 8 KB RunTask containerOverrides limit) and
    // passes only an S3 URI pointer; the container fetches it on boot, the
    // orchestrator deletes it at finalize. Only synthesized under the ecs gate.
    const ecsPayloadBucket = ecsEnabled
      ? new EcsPayloadBucket(this, 'EcsPayloadBucket')
      : undefined;
    if (ecsPayloadBucket) {
      NagSuppressions.addResourceSuppressions(ecsPayloadBucket.bucket, [
        {
          id: 'AwsSolutions-S1',
          reason: 'Ephemeral per-task payloads with a 1-day TTL; writes confined to the orchestrator IAM role by grantPut, reads to the ECS task role by grantRead, both scoped to this bucket. Object deleted at finalize. Object-level audit intentionally omitted — CloudTrail data events / a log bucket are not justified for transient boot payloads.',
        },
      ]);
    }
    // ECS build-task sizing, from deploy context. The construct's defaults are
    // deliberately modest so an adopter who changes nothing does not pay for the
    // Fargate ceiling — but a large monorepo genuinely needs more, so the knobs
    // have to be reachable WITHOUT editing the construct. Same shape as
    // ``compute_types`` above:
    //   cdk deploy -c compute_types=agentcore,ecs -c ecsBuildTaskCpu=16384 \
    //     -c ecsBuildTaskMemoryMiB=122880 -c ecsBuildTaskEphemeralStorageGiB=100
    //   cdk deploy -c ecsExtraBuildEnv='{"MISE_JOBS":"8"}'
    const ecsTaskSizing = resolveEcsTaskSizing(this.node);

    // --- Linear OAuth token vault (RFC #249 Phase 1) ---
    // Additive + default-off (flag resolved above): synthesizes only under
    // `--context enableLinearIdentityVault=true`, so the default synth stays
    // byte-for-byte unchanged (same context-gate shape as the tool gateway /
    // ECS / MicroVM backends). When off, Linear token resolution stays on the
    // per-workspace Secrets-Manager path.
    //
    // Created HERE, before the ECS cluster, because EcsAgentCluster takes it as
    // a prop (the ECS container needs its own env + task-role grant — the
    // AgentCore runtime env does not reach it). Grants are added at each
    // consumer: runtime role below, ECS task role inside EcsAgentCluster,
    // webhook processor inside LinearIntegration.
    let linearIdentityVault: LinearIdentityVault | undefined;
    let linearVaultConsentPage: LinearVaultConsentPageStack | undefined;
    if (linearIdentityVaultEnabled) {
      // Hosted consent landing page, so onboarding works where the browser cannot
      // reach the CLI's localhost (cloud desktop, SSH box, container). Static by
      // design — it only displays the session id; the CLI finalizes with the
      // operator's own credentials rather than exposing a public endpoint that
      // completes OAuth sessions. An explicit context override is still honoured
      // for operators fronting the callback with their own URL.
      const hostedReturnUrlOverride = this.node.tryGetContext('linearVaultHostedReturnUrl') as string | undefined;
      if (!hostedReturnUrlOverride) {
        // Nested so its ~10 resources do not eat the root stack's remaining
        // headroom against CloudFormation's hard 500-per-stack limit.
        linearVaultConsentPage = new LinearVaultConsentPageStack(this, 'LinearVaultConsentPageStack');
      }
      const hostedReturnUrl = hostedReturnUrlOverride ?? linearVaultConsentPage?.consentUrl;

      // Return URLs the 3LO consent flow may bounce back to (spike F9: allowlist
      // enforced; F11: localhost + hosted coexist so either onboarding mode works
      // off one identity). Both are registered: the CLI picks per call.
      linearIdentityVault = this.linearIdentityVault = new LinearIdentityVault(this, 'LinearIdentityVault', {
        workloadName: linearVaultWorkload,
        allowedReturnUrls: [
          'http://localhost:8080/oauth/callback',
          ...(hostedReturnUrl ? [hostedReturnUrl] : []),
        ],
      });

      // Published so `bgagent linear setup` mints the grant under the identity THIS
      // stack actually created. The CLI used to carry its own copy of the name,
      // which was correct only while the name was a global constant — the moment it
      // became stack-scoped, a hardcoded CLI would consent against a different
      // (or nonexistent) identity than the resolvers read from.
      new CfnOutput(this, 'LinearVaultWorkloadName', {
        value: linearVaultWorkload,
        description: 'AgentCore workload identity backing the Linear token vault — read by `bgagent linear setup`',
      });

      if (hostedReturnUrl) {
        new CfnOutput(this, 'LinearVaultConsentUrl', {
          value: hostedReturnUrl,
          description: 'Hosted Linear vault consent landing page — used by `bgagent linear setup`',
        });
      }
    }

    const ecsCluster = ecsEnabled
      ? new EcsAgentCluster(this, 'EcsAgentCluster', {
        ...(ecsTaskSizing !== undefined && { taskSizing: ecsTaskSizing }),
        ...(linearIdentityVault && { linearIdentityVault }),
        channelOauthSecretPatterns: channelOauthSecretPatterns(features),
        vpc: agentVpc.vpc,
        agentImageAsset: new ecr_assets.DockerImageAsset(this, 'AgentImage', {
          directory: repoRoot,
          file: 'agent/Dockerfile',
          platform: ecr_assets.Platform.LINUX_ARM64,
        }),
        taskTable: taskTable.table,
        taskEventsTable: taskEventsTable.table,
        taskApprovalsTable: taskApprovalsTable.table,
        userConcurrencyTable: userConcurrencyTable.table,
        // ECS parity: NUDGES_TABLE_NAME in the container env, without which the
        // agent's nudge reader is off. No task-role grant: the agent reads the
        // table through the SessionRole, which lists it above.
        taskNudgesTable: taskNudgesTable.table,
        githubTokenSecret,
        memoryId: agentMemory.memory.memoryId,
        // ECS parity: pass the Memory construct (not just its id) so the task
        // role gets grantReadWrite — MEMORY_ID alone makes the agent ATTEMPT the
        // write, which fails closed (bedrock-agentcore:CreateEvent AccessDenied)
        // without this grant. The AgentCore runtime gets the equivalent grant
        // where it is created above. Not with the memory kernel (PoC): agents
        // then never write memory, so no compute role holds a memory grant.
        agentMemory: agentComputeMemory,
        // The task role reads bootstrap manifests; a signed URL delivers its payload.
        payloadBucket: ecsPayloadBucket!.bucket,
        // ECS parity: the same bucket the runtime uses for ARTIFACTS_BUCKET_NAME —
        // a repo-bound artifact workflow delivers here. Wires the
        // ARTIFACTS_BUCKET_NAME env only; delivery writes go through the per-task
        // SessionRole (no direct task-role grant — see construct). Without the
        // env, an ecs-repo artifact task fails at delivery.
        artifactsBucket: traceArtifactsBucket.bucket,
        // Per-session IAM scoping: the ECS task role assumes the same
        // SessionRole as the AgentCore runtime for tenant-data access. The
        // construct admits the task role to the trust and injects
        // AGENT_SESSION_ROLE_ARN into the container.
        agentSessionRole,
        // ADR-019 P1: parity — grants the task role InvokeGateway + injects
        // ABCA_TOOL_GATEWAY_URL. Undefined unless --context enableToolGateway=true.
        toolGateway,
      })
      : undefined;

    // --- AWS Lambda MicroVMs compute backend (CONTEXT-GATED) ---
    // ADR-021 P1: a serverless Firecracker sandbox per session — VM-level
    // isolation with no cluster to operate, and (from P3) suspend/resume so a
    // task parked on a HITL approval gate stops billing compute while keeping
    // its cloned repo and warm build caches in memory.
    //
    // Resources synthesize when `compute_types` includes lambda-microvm or the
    // legacy `compute_type=lambda-microvm` context is used. Default synthesis
    // remains AgentCore-only. The construct enforces the ADR's Region gate, so a
    // deploy into a Region without Lambda MicroVMs fails at synth rather than on
    // the first task.
    const microvmProps = {
      vpc: agentVpc.vpc,
      channelOauthSecretPatterns: channelOauthSecretPatterns(features),
      // Per-session IAM scoping (#209): the MicroVM execution role is admitted
      // to the same per-task SessionRole the AgentCore runtime and the Fargate
      // task role use, so tenant-data access is tag-scoped on every substrate.
      agentSessionRole,
      // ADR-021 P2 runtime parity on the MicroVM execution role. Same two props
      // EcsAgentCluster takes, for the same reasons: the PAT is read at startup
      // before the SessionRole is assumed, and MEMORY_ID (already delivered in
      // agent_payload) makes the agent ATTEMPT a memory write that fails closed
      // without the grant. The remaining parity grants (channel OAuth, Bedrock,
      // AZ describe) need no stack input and are wired inside the construct.
      githubTokenSecret,
      // No memory grant with the memory kernel (PoC), as for ECS above.
      agentMemory: agentComputeMemory,
      // Resolved above TaskApi — see `microvmImageInputs`.
      ...microvmImageInputs,
    };
    let lambdaMicrovm: LambdaMicrovmCompute | undefined;
    if (lambdaMicrovmEnabled) {
      if (microvmNested) {
        // Preserve the execution role's original parent path and therefore its
        // logical ID. Moving it with the image creates a SessionRole trust cycle.
        const roleScope = new Construct(this, 'LambdaMicrovmCompute');
        const executionRole = createMicrovmExecutionRole(roleScope, 'ExecutionRole');
        lambdaMicrovm = new LambdaMicrovmStack(this, 'Microvm', {
          ...microvmProps,
          deploymentName: this.stackName,
          resourceNamePrefix: microvmResourceNamePrefix,
          executionRole,
        }).compute;
      } else {
        lambdaMicrovm = new LambdaMicrovmCompute(this, 'LambdaMicrovmCompute', microvmProps);
      }
    }

    // Resolve the image ARN used by TaskApi's cancel and wake grants. The invariant the
    // Lazy's `produce` guards: `microvmImageConfigured` (computed from the same
    // inputs, via the same predicate) is true exactly when the construct sets
    // `imageArn`, so a configured deployment always has an ARN to resolve and an
    // unconfigured one never asks for it.
    microvmImageArnHolder = lambdaMicrovm?.imageArn;

    const computeRoles = [runtime?.role, ecsCluster?.taskDefinition.taskRole, lambdaMicrovm?.executionRole]
      .filter((role): role is iam.IRole => role !== undefined);
    const selectedComputeRole = computeRoles[0];
    ecsClusterArnHolder = ecsCluster?.cluster.clusterArn;
    agentLogGroup ??= ecsCluster?.logGroup ?? lambdaMicrovm?.logGroup;
    if (!selectedComputeRole || !agentLogGroup) throw new Error('Selected compute backend did not provide its role and logs');
    if (lambdaMicrovm) {
      agentLogGroup.grantWrite(lambdaMicrovm.executionRole);
      toolGateway?.grantInvoke(lambdaMicrovm.executionRole);
    }

    // Additive stacks keep the comma-list contract existing CLIs parse; exclusive
    // stacks name their only backend.
    new CfnOutput(this, 'ComputeSubstrate', {
      value: computeTypes.join(','),
      description: 'Deployed compute backends; with ComputeDeploymentMode=exclusive, the only one.',
    });
    new CfnOutput(this, 'ComputeTypes', {
      value: computeTypes.join(','),
      description: 'Every deployed compute backend in order; the first is the repository default.',
    });
    new CfnOutput(this, 'ComputeDeploymentMode', {
      value: computeTypes.length === 1 ? 'exclusive' : 'additive',
      description: 'exclusive: ComputeSubstrate is the only deployed backend. additive: see ComputeTypes.',
    });

    // Both outputs are consumed by `platform doctor` and `repo onboard --model` to
    // reject an ungranted or wrong-geography model before a task reaches turn 0.
    new CfnOutput(this, 'BedrockModelIds', {
      value: resolveBedrockModelIds(this.node).join(','),
      description: 'Comma-separated BARE foundation-model ids this deploy grants. '
        + 'Invoked as `<BedrockGeoRegion>.<modelId>`.',
    });

    new CfnOutput(this, 'BedrockGeoRegion', {
      value: bedrockGeoRegion,
      description: 'Cross-Region inference-profile geography this deploy grants (the '
        + '`bedrockGeoRegion` context key; "global" in the shipped cdk.json, "us" if no '
        + 'context is supplied at all). Model ids are invoked as `<geo>.<modelId>`.',
    });

    if (lambdaMicrovm) {
      // Emitted so the packaging helper (cdk/scripts/package-microvm-artifact.sh)
      // can discover where to upload the zip+Dockerfile and which log group /
      // build role to hand `create-microvm-image` — none of which have
      // predictable physical names.
      new CfnOutput(this, 'MicrovmArtifactBucketName', {
        value: lambdaMicrovm.artifactBucket.bucketName,
        description: 'S3 bucket the Lambda MicroVMs zip+Dockerfile artifact is uploaded to (ADR-021)',
      });
      new CfnOutput(this, 'MicrovmArtifactObjectKey', {
        value: lambdaMicrovm.artifactObjectKey,
        description: 'S3 key the Lambda MicroVMs artifact must be uploaded to (matches the build role\'s s3:GetObject scope)',
      });
      new CfnOutput(this, 'MicrovmArtifactBaseObjectKey', {
        value: lambdaMicrovm.artifactBaseObjectKey,
        description: 'Base artifact key; managed packaging adds the ZIP SHA-256, manual builds use this key',
      });
      new CfnOutput(this, 'MicrovmBuildRoleArn', {
        value: lambdaMicrovm.buildRole.roleArn,
        description: 'IAM role for `aws lambda-microvms create-microvm-image --build-role-arn`',
      });
      new CfnOutput(this, 'MicrovmExecutionRoleArn', {
        value: lambdaMicrovm.executionRole.roleArn,
        description: 'IAM role the running MicroVM assumes (`run-microvm --execution-role-arn`)',
      });
      new CfnOutput(this, 'MicrovmEgressConnectorArns', {
        value: lambdaMicrovm.egressConnectorArns.join(','),
        description: 'Lambda network connector ARNs routing MicroVM egress through the platform VPC',
      });
      new CfnOutput(this, 'MicrovmBuildEgressConnectorArns', {
        value: lambdaMicrovm.buildEgressConnectorArns.join(','),
        description: 'Lambda network connector ARNs for the IMAGE BUILD path (TCP 443 + 80 — '
          + 'agent/Dockerfile runs apt-get over HTTP; pass these to '
          + '`create-microvm-image --egress-network-connectors`, NOT the runtime connectors)',
      });
      new CfnOutput(this, 'MicrovmLogGroupName', {
        value: lambdaMicrovm.logGroup.logGroupName,
        description: 'CloudWatch log group for MicroVM build- and run-time logs',
      });
    }

    // --- Task Orchestrator (durable Lambda function) ---
    const orchestrator = new TaskOrchestrator(this, 'TaskOrchestrator', {
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      userConcurrencyTable: userConcurrencyTable.table,
      maxConcurrentTasksPerUser,
      repoTable: repoTable.table,
      deployedComputeTypes: computeTypes,
      runtimeArn: runtime?.agentRuntimeArn,
      githubTokenSecretArn: githubTokenSecret.secretArn,
      memoryId: agentMemory.memory.memoryId,
      guardrailId: inputGuardrail.guardrailId,
      guardrailVersion: inputGuardrailVersion,
      attachmentsBucket: attachmentsBucket.bucket,
      ...(agentRegistry && { agentRegistryId: agentRegistry.registryId }),
      // ADR-021 P2: non-secret platform identifiers the orchestrator forwards to
      // the in-guest agent as `platform_config` on the MicroVM /run payload — the
      // MicroVM equivalent of the AgentCore runtime env block above and the ECS
      // container env, because a snapshot must not bake configuration in.
      //
      // Sourced from the SAME stack-level values that block uses, deliberately, so
      // an agent behaves identically on all three substrates and a value can only
      // be changed in one place. Wired unconditionally (not under the
      // lambda-microvm gate) so the strategy's required-identifier guard can only
      // ever fire for an environment edited outside CDK.
      //
      // No grant rides along: the orchestrator forwards these names and calls none
      // of the resources they identify.
      agentPlatformConfig: {
        taskApprovalsTableName: taskApprovalsTable.table.tableName,
        nudgesTableName: taskNudgesTable.table.tableName,
        logGroupName: agentLogGroup.logGroupName,
        // INTENTIONAL, not a wiring bug: both keys resolve to the SAME bucket
        // (`traceArtifactsBucket`), exactly as `ARTIFACTS_BUCKET_NAME` and
        // `TRACE_ARTIFACTS_BUCKET_NAME` do in the AgentCore runtime env block above
        // — a live P2 run flagged the coincidence (ADR-021 P2-F8) so it is recorded
        // here rather than re-derived. They stay two keys because the agent reads
        // them from two independent code paths with two different prefixes
        // (`deliver_artifact` → `artifacts/<task_id>/`, `telemetry.py --trace` →
        // `traces/<user_id>/<task_id>.jsonl.gz`), and the per-task SessionRole
        // scopes each prefix separately. Collapsing them to one key would make
        // splitting the buckets later a cross-package contract change; sending one
        // bucket through two keys costs nothing today.
        artifactsBucketName: traceArtifactsBucket.bucket.bucketName,
        traceArtifactsBucketName: traceArtifactsBucket.bucket.bucketName,
        // The SessionRole is created above (before the orchestrator), so this needs
        // no Lazy — it is the same CFN token the runtime env receives.
        agentSessionRoleArn: agentSessionRole.role.roleArn,
        // Same helper, same resolved geography as the AgentCore runtime env
        // above (#764) — the two substrates cannot be told to call different
        // inference profiles.
        anthropicDefaultHaikuModel: inferenceProfileId(bedrockGeoRegion, PLATFORM_DEFAULT_AUX_MODEL_ID),
        anthropicModel: inferenceProfileId(bedrockGeoRegion, PLATFORM_DEFAULT_MODEL_ID),
        ...(toolGateway && { toolGatewayUrl: toolGateway.gatewayUrl }),
      },
      // Route ``compute_type: 'ecs'`` repos to the Fargate cluster above —
      // only when ECS is included in the deployment's backend list.
      ...(ecsCluster && {
        ecsConfig: {
          clusterArn: ecsCluster.cluster.clusterArn,
          taskDefinitionArn: ecsCluster.taskDefinition.taskDefinitionArn,
          // See docs/design/ECS_RIGHTSIZED_PLANNING.md: the smaller read-only planning
          // def, so a read-only task doesn't over-allocate the larger build box.
          planningTaskDefinitionArn: ecsCluster.planningTaskDefinition.taskDefinitionArn,
          subnets: agentVpc.vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds.join(','),
          securityGroup: ecsCluster.securityGroup.securityGroupId,
          containerName: ecsCluster.containerName,
          taskRoleArn: ecsCluster.taskRoleArn,
          executionRoleArn: ecsCluster.executionRoleArn,
        },
      }),
      // Pass the payload bucket so the orchestrator writes/deletes the
      // out-of-band payload and the ECS strategy builds the S3 URI pointer.
      ...(ecsPayloadBucket && { ecsPayloadBucket: ecsPayloadBucket.bucket }),
      // ADR-021: route ``compute_type: 'lambda-microvm'`` repos to the MicroVM
      // substrate. Wired only when an image is actually configured — without one
      // the strategy has nothing to run, and injecting a partial MICROVM_* env
      // block would trade the strategy's precise "deployed without the MicroVM
      // substrate" error for an opaque service-side failure. The construct sets
      // ``imageIdentifier`` and ``imageArn`` together (a bare image name is
      // resolved to its exact ARN), so testing both keeps the all-or-nothing
      // contract compile-checked rather than assumed.
      ...(lambdaMicrovm?.imageIdentifier && lambdaMicrovm.imageArn && {
        microvmConfig: {
          imageIdentifier: lambdaMicrovm.imageIdentifier,
          imageArn: lambdaMicrovm.imageArn,
          imageVersion: lambdaMicrovm.imageVersion,
          approvalsTable: taskApprovalsTable.table,
          approvalSuspendEnabled: microvmApprovalSuspendEnabled,
          executionRoleArn: lambdaMicrovm.executionRole.roleArn,
          egressConnectorArns: lambdaMicrovm.egressConnectorArns,
          // Explicit NO_INGRESS, not an omission: RunMicrovm attaches a PUBLIC
          // HTTP_INGRESS connector (and mints a public endpoint) when the field is
          // absent, so ADR-021's "no inbound exposure" posture is a control the
          // construct has to pass on every launch. Still no JWE tokens minted.
          ingressConnectorArns: lambdaMicrovm.ingressConnectorArns,
          payloadBucket: lambdaMicrovm.payloadBucket,
        },
      }),
    });

    // Now that the orchestrator exists, resolve the Lazy used by TaskApi at synth.
    orchestratorArnHolder = orchestrator.alias.functionArn;

    // Memory access for the orchestrator, or the memory kernel (PoC) in its place.
    wireOrchestratorMemory(this, {
      memoryKernelEnabled,
      agentMemory,
      orchestrator,
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      artifactsBucket: traceArtifactsBucket.bucket,
      guardrailId: inputGuardrail.guardrailId,
      guardrailVersion: inputGuardrailVersion,
    });

    // Stateless scheduled jobs share a nested stack to keep every backend
    // profile inside the root stack's resource budget. Upgrades replace their
    // generated-name functions/schedules; task tables and buckets stay in the parent.
    const concurrencyMaintenance = new NestedStack(this, 'ConcurrencyMaintenance');

    // --- Concurrency counter reconciler (drift correction) ---
    new ConcurrencyReconciler(concurrencyMaintenance, 'ConcurrencyReconciler', {
      taskTable: taskTable.table,
      userConcurrencyTable: userConcurrencyTable.table,
    });

    // --- Admission-queue pickup (#441) ---
    // Drains QUEUED tasks (parked by the orchestrator when the per-user
    // concurrency cap is hit) in FIFO order as slots free up: flips
    // QUEUED -> SUBMITTED and re-invokes the orchestrator, whose atomic
    // admissionControl remains the single writer of the counter.
    new AdmissionQueuePickup(concurrencyMaintenance, 'AdmissionQueuePickup', {
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      userConcurrencyTable: userConcurrencyTable.table,
      maxConcurrentTasksPerUser,
      orchestratorFunctionArn: orchestrator.alias.functionArn,
    });

    // --- Stranded-task reconciler ---
    // Catches SUBMITTED / HYDRATING tasks whose pipeline never started
    // (orchestrator Lambda crash between TaskTable write and InvokeAgentRuntime,
    // container crash during startup, etc.). Transitions to FAILED with a
    // `task_stranded` event.
    new StrandedTaskReconciler(concurrencyMaintenance, 'StrandedTaskReconciler', {
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      userConcurrencyTable: userConcurrencyTable.table,
    });

    // --- Pending-upload cleanup rule ---
    // Auto-cancels PENDING_UPLOADS tasks that were never confirmed within
    // 30 minutes (client crash, abandoned session, network failure).
    // Cleans up orphaned S3 objects under the task's attachment prefix.
    new PendingUploadCleanup(concurrencyMaintenance, 'PendingUploadCleanup', {
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      attachmentsBucket: attachmentsBucket.bucket,
    });

    // --- Pull-request outcomes ---
    // Reads from GitHub, once an hour, what became of each new pull request that
    // ABCA follows, and records it on the task for the factory scoreboard.
    const prOutcomeSweep = new PrOutcomeSweep(concurrencyMaintenance, 'PrOutcomeSweep', {
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      githubTokenSecret,
    });

    // FanOutConsumer is constructed below LinearIntegration so the
    // Linear dispatcher can receive ``linearIntegration.workspaceRegistryTable``.

    // --- Cedar HITL approval metrics publisher (Chunk 8, §11.3 / IMPL-28) ---
    // The second consumer of the TaskEventsTable stream (FanOutConsumer is the first).
    // Reads agent_milestone records for approval events and emits
    // CloudWatch EMF for the dashboard widgets below. See the
    // 2-consumer architectural note in `task-events-table.ts` —
    // adding a third consumer here requires the Kinesis Data Streams
    // for DynamoDB migration.
    const approvalMetricsPublisher = new ApprovalMetricsPublisherConsumer(this, 'ApprovalMetricsPublisherConsumer', {
      taskEventsTable: taskEventsTable.table,
    });

    // --- Operator dashboard ---
    new TaskDashboard(this, 'TaskDashboard', {
      applicationLogGroup: agentLogGroup,
      runtimeArn: runtime?.agentRuntimeArn,
    });

    // --- Slack integration (secrets populated post-deploy) ---
    if (features.slack) {
      const slackIntegration = new SlackIntegration(this, 'SlackIntegration', {
        api: taskApi.api,
        userPool: taskApi.userPool,
        taskTable: taskTable.table,
        taskEventsTable: taskEventsTable.table,
        budgetTable: budgetTable.table,
        repoTable: repoTable.table,
        orchestratorFunctionArn: orchestrator.alias.functionArn,
        guardrailId: inputGuardrail.guardrailId,
        guardrailVersion: inputGuardrailVersion,
      });

      // --- Slack App setup outputs ---
      // Pre-filled manifest URL: opens Slack's "Create New App" page with all
      // URLs, scopes, and events pre-configured. User just clicks Create.
      const apiHost = Fn.select(2, Fn.split('/', taskApi.api.url));
      const apiStage = Fn.select(API_URL_STAGE_SEGMENT_INDEX, Fn.split('/', taskApi.api.url));
      const apiBase = Fn.join('', ['https://', apiHost, '/', apiStage]);

      // Build the YAML manifest as a string using Fn.join (API URL tokens resolve at deploy time).
      // Slack's ?new_app=1&manifest_json= endpoint accepts URL-encoded JSON.
      const manifestJson = Fn.join('', [
        '{"_metadata":{"major_version":1,"minor_version":1},',
        '"display_information":{"name":"Shoof","description":"Submit coding tasks to autonomous background agents","background_color":"#1a1a2e"},',
        '"features":{"app_home":{"messages_tab_enabled":true,"messages_tab_read_only_enabled":false},"bot_user":{"display_name":"Shoof","always_online":true},',
        '"slash_commands":[{"command":"/bgagent","url":"', apiBase, '/slack/commands","description":"Link your account or get help with Shoof","usage_hint":"link | help","should_escape":false}]},',
        '"oauth_config":{"scopes":{"bot":["app_mentions:read","commands","chat:write","chat:write.public","channels:read","groups:read","im:history","im:write","users:read","reactions:write"]},',
        '"redirect_urls":["', apiBase, '/slack/oauth/callback"]},',
        '"settings":{"event_subscriptions":{"request_url":"', apiBase, '/slack/events","bot_events":["app_mention","message.im","app_uninstalled","tokens_revoked"]},',
        '"interactivity":{"is_enabled":true,"request_url":"', apiBase, '/slack/interactions"},',
        '"org_deploy_enabled":false,"socket_mode_enabled":false,"token_rotation_enabled":false}}',
      ]);

      new CfnOutput(this, 'SlackAppManifestJson', {
        value: manifestJson,
        description: 'Slack App manifest JSON — the CLI URL-encodes this into the create URL',
      });

      new CfnOutput(this, 'SlackSigningSecretArn', {
        value: slackIntegration.signingSecret.secretArn,
        description: 'Secrets Manager ARN for the Slack signing secret — populate after creating the Slack App',
      });

      new CfnOutput(this, 'SlackClientSecretArn', {
        value: slackIntegration.clientSecret.secretArn,
        description: 'Secrets Manager ARN for the Slack client secret — populate after creating the Slack App',
      });

      new CfnOutput(this, 'SlackClientIdSecretArn', {
        value: slackIntegration.clientIdSecret.secretArn,
        description: 'Secrets Manager ARN for the Slack client ID — populate after creating the Slack App',
      });

      new CfnOutput(this, 'SlackInstallationTableName', {
        value: slackIntegration.installationTable.tableName,
        description: 'Name of the DynamoDB Slack installation table',
      });

      new CfnOutput(this, 'SlackUserMappingTableName', {
        value: slackIntegration.userMappingTable.tableName,
        description: 'Name of the DynamoDB Slack user mapping table',
      });

      new CfnOutput(this, 'SlackChannelMappingTableName', {
        value: slackIntegration.channelMappingTable.tableName,
        description: 'Name of the DynamoDB Slack channel → default-repo mapping table',
      });
    }

    // --- Linear OAuth token vault (RFC #249 Phase 1) ---
    // Additive + default-off (flag resolved above): the workload identity +
    // token grants synthesize only under `--context enableLinearIdentityVault=
    // true`, so the default synth stays byte-for-byte unchanged (same context-
    // gate shape as the tool gateway / ECS / MicroVM backends). When off, the
    // Linear resolver stays on the per-workspace Secrets-Manager token path.
    // The construct itself is created earlier (it has to exist before the ECS
    // cluster, which takes it as a prop). Here we only add the grant that needs
    // `runtime` to exist: the agent self-mints Linear tokens via boto3
    // (config.py) on the AgentCore substrate using the runtime execution role's
    // ambient credentials. The ECS task-role grant is wired inside
    // EcsAgentCluster, and the webhook-processor grant inside LinearIntegration.
    if (linearIdentityVault) {
      if (runtime) linearIdentityVault.grantMintToken(runtime.role);
      // MicroVM parity: the guest self-mints with its AMBIENT identity, which is the
      // compute's execution role — not the tenant-scoped session role. Without this
      // the platform_config above would tell the agent to use the vault and the call
      // would be denied, which is worse than not offering it at all.
      if (lambdaMicrovm) {
        linearIdentityVault.grantMintToken(lambdaMicrovm.executionRole);
      }
    }

    // --- Linear integration (inbound webhook + agent-side MCP outbound) ---
    const linearIntegration = this.linearIntegration = features.linear ? new LinearIntegration(this, 'LinearIntegration', {
      identityVault: linearIdentityVault,
      api: taskApi.api,
      userPool: taskApi.userPool,
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      budgetTable: budgetTable.table,
      repoTable: repoTable.table,
      // Enables the webhook processor's orchestration path
      // (seed DAG + release roots). Sets ORCHESTRATION_TABLE_NAME.
      orchestrationTable: orchestrationTable.table,
      orchestratorFunctionArn: orchestrator.alias.functionArn,
      guardrailId: inputGuardrail.guardrailId,
      guardrailVersion: inputGuardrailVersion,
      // Throttle the seed-time root release to the free concurrency
      // budget so a wide-root epic doesn't over-release roots admission then
      // hard-fails (an unrecoverable failure — a root has no predecessor for
      // the sweep to re-release from).
      userConcurrencyTable: userConcurrencyTable.table,
      maxConcurrentTasksPerUser,
      // Image attachments extracted from issue descriptions upload here
      // (otherwise createTaskCore 503s "Attachment storage is not configured").
      attachmentsBucket: attachmentsBucket.bucket,
      // A session `stop` shuts compute down like DELETE /tasks/{id} does: same
      // lazy ARNs and same per-backend gating as TaskApi's cancel Lambda.
      agentSessions: linearAgentSessionsProps(linearAgentSessionsEnabled, taskNudgesTable.table, [
        [agentCoreEnabled, 'agentCoreRuntimeArn', lazyRuntimeArn],
        [ecsEnabled, 'ecsClusterArn', lazyEcsClusterArn],
        [microvmImageConfigured, 'lambdaMicrovmImageArn', lazyMicrovmImageArn],
      ]),
    }) : undefined;
    const linearOauthSecretArn = Stack.of(this).formatArn({
      service: 'secretsmanager',
      resource: 'secret',
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      resourceName: 'bgagent-linear-oauth-*',
    });

    // The orchestration reconciler consumes the TaskTable stream and
    // releases dependency-unblocked children as predecessors reach
    // terminal-success. It invokes createTaskCore in-process, so it needs
    // the same task-creation env + invoke permission as the webhook
    // processor.
    const orchestrationReconciler = new OrchestrationReconciler(this, 'OrchestrationReconciler', {
      taskTable: taskTable.table,
      orchestrationTable: orchestrationTable.table,
      taskEventsTable: taskEventsTable.table,
      budgetTable: budgetTable.table,
      orchestratorFunctionArn: orchestrator.alias.functionArn,
    });
    // createTaskCore (run inside the reconciler) screens descriptions with
    // the input guardrail, reads repo onboarding/blueprint config, and
    // async-invokes the orchestrator. Mirror the webhook processor's grants.
    repoTable.table.grantReadData(orchestrationReconciler.fn);
    orchestrationReconciler.fn.addEnvironment('REPO_TABLE_NAME', repoTable.table.tableName);
    orchestrationReconciler.fn.addEnvironment('GUARDRAIL_ID', inputGuardrail.guardrailId);
    orchestrationReconciler.fn.addEnvironment('GUARDRAIL_VERSION', inputGuardrailVersion);
    orchestrationReconciler.fn.addEnvironment(
      'ORCHESTRATOR_FUNCTION_ARN',
      orchestrator.alias.functionArn,
    );
    // The reconciler posts the parent rollup comment on completion —
    // needs the workspace registry to resolve the per-workspace OAuth token.
    if (linearIntegration) {
      linearIntegration.workspaceRegistryTable.grantReadData(orchestrationReconciler.fn);
      orchestrationReconciler.fn.addEnvironment(
        'LINEAR_WORKSPACE_REGISTRY_TABLE_NAME',
        linearIntegration.workspaceRegistryTable.tableName,
      );
    }
    // Read the user concurrency counter so a wide fan-out releases only
    // up to the free budget (the cap throttles, not guillotines, children).
    userConcurrencyTable.table.grantReadData(orchestrationReconciler.fn);
    orchestrationReconciler.fn.addEnvironment(
      'USER_CONCURRENCY_TABLE_NAME',
      userConcurrencyTable.table.tableName,
    );
    orchestrationReconciler.fn.addEnvironment(
      'MAX_CONCURRENT_TASKS_PER_USER',
      String(maxConcurrentTasksPerUser),
    );
    orchestrationReconciler.fn.addEnvironment('USER_POOL_ID', taskApi.userPool.userPoolId);
    orchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:AdminListGroupsForUser'],
      resources: [taskApi.userPool.userPoolArn],
    }));
    orchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['lambda:InvokeFunction'],
      resources: [orchestrator.alias.functionArn],
    }));
    orchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:ApplyGuardrail'],
      resources: [
        Stack.of(this).formatArn({
          service: 'bedrock',
          resource: 'guardrail',
          resourceName: inputGuardrail.guardrailId,
        }),
      ],
    }));
    // Released child tasks attributed to linear workspaces need the
    // per-workspace OAuth secret prefix readable (createTaskCore stashes
    // the ARN; agent reads it). Same prefix grant as the webhook processor.
    if (linearIntegration) {
      orchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [linearOauthSecretArn],
      }));
    }
    // Scheduled backstop that recovers orchestrations whose terminal
    // events were lost while the live reconciler was unavailable. Runs the
    // same createTaskCore release path, so it needs the identical grants
    // (repo config, guardrail, orchestrator invoke, linear-oauth secret).
    // Only Linear and Jira seed orchestrations, so only they need the sweep.
    if (issueOrchestrationEnabled) {
      const strandedOrchestrationReconciler = new StrandedOrchestrationReconciler(
        this, 'StrandedOrchestrationReconciler', {
          orchestrationTable: orchestrationTable.table,
          taskTable: taskTable.table,
          taskEventsTable: taskEventsTable.table,
          orchestratorFunctionArn: orchestrator.alias.functionArn,
        },
      );
      repoTable.table.grantReadData(strandedOrchestrationReconciler.fn);
      strandedOrchestrationReconciler.fn.addEnvironment('REPO_TABLE_NAME', repoTable.table.tableName);
      strandedOrchestrationReconciler.fn.addEnvironment('GUARDRAIL_ID', inputGuardrail.guardrailId);
      strandedOrchestrationReconciler.fn.addEnvironment('GUARDRAIL_VERSION', inputGuardrailVersion);
      strandedOrchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [orchestrator.alias.functionArn],
      }));
      strandedOrchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock:ApplyGuardrail'],
        resources: [
          Stack.of(this).formatArn({
            service: 'bedrock',
            resource: 'guardrail',
            resourceName: inputGuardrail.guardrailId,
          }),
        ],
      }));
      if (linearIntegration) {
        strandedOrchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: [linearOauthSecretArn],
        }));
        // The sweep shares the live reconciler's panel refresh + parent settle
        // (refreshPanelAndSettle), which needs a credentials registry to resolve an
        // outbound token — without it that feedback silently no-ops and a recovered
        // epic's panel stays stale. It already had the matching secret grant above,
        // just not the table, so the feedback half of the sweep never ran.
        linearIntegration.workspaceRegistryTable.grantReadData(strandedOrchestrationReconciler.fn);
        strandedOrchestrationReconciler.fn.addEnvironment(
          'LINEAR_WORKSPACE_REGISTRY_TABLE_NAME',
          linearIntegration.workspaceRegistryTable.tableName,
        );
      }
      // The sweep is the drain path for throttle-deferred children, so it
      // throttles to the same free budget the live reconciler does.
      userConcurrencyTable.table.grantReadData(strandedOrchestrationReconciler.fn);
      strandedOrchestrationReconciler.fn.addEnvironment(
        'USER_CONCURRENCY_TABLE_NAME',
        userConcurrencyTable.table.tableName,
      );
      strandedOrchestrationReconciler.fn.addEnvironment(
        'MAX_CONCURRENT_TASKS_PER_USER',
        String(maxConcurrentTasksPerUser),
      );
      budgetTable.table.grantReadData(strandedOrchestrationReconciler.fn);
      strandedOrchestrationReconciler.fn.addEnvironment('BUDGET_TABLE_NAME', budgetTable.table.tableName);
      strandedOrchestrationReconciler.fn.addEnvironment('USER_POOL_ID', taskApi.userPool.userPoolId);
      strandedOrchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['cognito-idp:AdminListGroupsForUser'],
        resources: [taskApi.userPool.userPoolArn],
      }));
    }

    // Phase 2.0b-O2: agent runtime reads the per-workspace Linear OAuth
    // token directly from Secrets Manager. The CLI (`bgagent linear setup`)
    // creates `bgagent-linear-oauth-<slug>` secrets at install time;
    // the secret JSON contains access_token, refresh_token, expires_at,
    // and the OAuth client_id/client_secret. The orchestrator passes
    // `linear_oauth_secret_arn` to the agent via task.channel_metadata,
    // so the agent looks up the exact ARN — no discovery needed.
    //
    // Agent has GetSecretValue ONLY — no Put. Review item S1: agent
    // runtime executes untrusted repo code, so write access to all
    // workspace tokens is too broad a blast radius (a compromised
    // agent could overwrite any workspace's token). Lambdas (trusted
    // code in this stack) handle the in-place refresh path; the agent
    // proceeds with whatever token Lambdas have most-recently written.
    // For a 24h Linear access-token TTL, the practical impact is that
    // a stale token in the cache forces the agent's next call to fail
    // closed — preferable to a trust gap.
    for (const role of linearIntegration ? computeRoles : []) {
      role.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [linearOauthSecretArn],
      }));
    }

    // Phase 2.0b-O2: pipe the workspace registry table + per-workspace
    // OAuth-secret-prefix grant into the orchestrator so that it can post the
    // queued notice as a Linear comment when a task is queued at the
    // concurrency cap. The orchestrator only resolves a token when
    // `task.channel_source === 'linear'`, but the IAM grant is unconditional
    // (per-workspace secrets are created lazily by `bgagent linear setup`).
    if (linearIntegration) {
      linearIntegration.workspaceRegistryTable.grantReadData(orchestrator.fn);
      orchestrator.fn.addEnvironment(
        'LINEAR_WORKSPACE_REGISTRY_TABLE_NAME',
        linearIntegration.workspaceRegistryTable.tableName,
      );
      orchestrator.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'],
        resources: [linearOauthSecretArn],
      }));
    }

    // Mid-run liveness heartbeat. A scheduled sweep edits the maturing
    // Linear/Jira comment of RUNNING comment-triggered iterations to show elapsed time
    // ("🔄 Working … _8m elapsed_") so a long run isn't a silent black box
    // (observed in practice: a run went 22 minutes with no visible output).
    // Needs each surface registry and scoped OAuth-secret access to resolve
    // outbound credentials (same as the reconciler's reply path). Read-only on
    // the TaskTable. Linear/Jira-only, like the stranded sweep.
    const iterationHeartbeat = issueOrchestrationEnabled
      ? new IterationHeartbeat(this, 'IterationHeartbeat', { taskTable: taskTable.table })
      : undefined;
    if (linearIntegration && iterationHeartbeat) {
      linearIntegration.workspaceRegistryTable.grantReadData(iterationHeartbeat.fn);
      iterationHeartbeat.fn.addEnvironment(
        'LINEAR_WORKSPACE_REGISTRY_TABLE_NAME',
        linearIntegration.workspaceRegistryTable.tableName,
      );
      iterationHeartbeat.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [linearOauthSecretArn],
      }));
    }

    if (linearIntegration) {
      new CfnOutput(this, 'LinearWebhookSecretArn', {
        value: linearIntegration.webhookSecret.secretArn,
        description: 'Secrets Manager ARN for the Linear webhook signing secret — populate via `bgagent linear setup`',
      });

      new CfnOutput(this, 'LinearProjectMappingTableName', {
        value: linearIntegration.projectMappingTable.tableName,
        description: 'Name of the DynamoDB Linear project → repo mapping table',
      });

      new CfnOutput(this, 'LinearUserMappingTableName', {
        value: linearIntegration.userMappingTable.tableName,
        description: 'Name of the DynamoDB Linear user mapping table',
      });

      new CfnOutput(this, 'LinearWorkspaceRegistryTableName', {
        value: linearIntegration.workspaceRegistryTable.tableName,
        description: 'Name of the DynamoDB Linear workspace registry — `bgagent linear setup` writes a row per OAuth-installed workspace',
      });
    }

    // --- Jira Cloud integration (inbound webhook + agent-side REST outbound) ---
    const jiraIntegration = features.jira ? new JiraIntegration(this, 'JiraIntegration', {
      api: taskApi.api,
      userPool: taskApi.userPool,
      taskTable: taskTable.table,
      taskEventsTable: taskEventsTable.table,
      budgetTable: budgetTable.table,
      orchestrationTable: orchestrationTable.table,
      userConcurrencyTable: userConcurrencyTable.table,
      maxConcurrentTasksPerUser: maxConcurrentTasksPerUser,
      repoTable: repoTable.table,
      orchestratorFunctionArn: orchestrator.alias.functionArn,
      guardrailId: inputGuardrail.guardrailId,
      guardrailVersion: inputGuardrailVersion,
      // Lets the processor fetch, screen, and store Jira media attachments at
      // task-admission time. Same bucket the orchestrator hydrates from.
      attachmentsBucket: attachmentsBucket.bucket,
    }) : undefined;
    const jiraOauthSecretArn = Stack.of(this).formatArn({
      service: 'secretsmanager',
      resource: 'secret',
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      resourceName: 'bgagent-jira-oauth-*',
    });

    // Add Jira to the channel-neutral heartbeat sweep. Token resolution can
    // refresh an expiring OAuth bundle, so this trusted Lambda needs scoped
    // Get+Put on the per-tenant secret prefix as well as registry-table read.
    if (jiraIntegration && iterationHeartbeat) {
      jiraIntegration.workspaceRegistryTable.grantReadData(iterationHeartbeat.fn);
      iterationHeartbeat.fn.addEnvironment(
        'JIRA_WORKSPACE_REGISTRY_TABLE_NAME',
        jiraIntegration.workspaceRegistryTable.tableName,
      );
      iterationHeartbeat.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'],
        resources: [jiraOauthSecretArn],
      }));
    }

    if (jiraIntegration) {
      // Agent runtime reads the per-tenant Jira OAuth token directly from
      // Secrets Manager. The CLI (`bgagent jira setup`) creates
      // `bgagent-jira-oauth-<cloudId>` secrets at install time; the secret
      // JSON contains access_token, refresh_token, expires_at, and the
      // OAuth client_id/client_secret. The orchestrator passes
      // `jira_oauth_secret_arn` to the agent via task.channel_metadata,
      // so the agent looks up the exact ARN — no discovery needed.
      //
      // Agent has GetSecretValue ONLY — no Put. Same trust model as the
      // Linear adapter: a compromised agent must not be able to overwrite
      // any tenant's OAuth bundle. Lambdas (trusted code in this stack)
      // own the in-place refresh path; the agent proceeds with whatever
      // token Lambdas have most-recently written.
      for (const role of computeRoles) {
        role.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: [jiraOauthSecretArn],
        }));
      }

      // Pipe the workspace registry table + per-tenant OAuth-secret-prefix
      // grant into the orchestrator so the concurrency-cap queueing path
      // (`notifyJiraOnConcurrencyCap` in orchestrate-task.ts) can post a Jira
      // comment. The orchestrator only resolves a token when
      // `task.channel_source === 'jira'`, but the IAM grant is unconditional
      // (per-tenant secrets are created lazily by setup). Put is needed because
      // resolving an expiring token refreshes it in place (the orchestrator is
      // a trusted Lambda; unlike the agent it owns the rotated-token write-back).
      jiraIntegration.workspaceRegistryTable.grantReadData(orchestrator.fn);
      orchestrator.fn.addEnvironment(
        'JIRA_WORKSPACE_REGISTRY_TABLE_NAME',
        jiraIntegration.workspaceRegistryTable.tableName,
      );
      orchestrator.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'],
        resources: [jiraOauthSecretArn],
      }));

      // The reconciler picks the feedback surface from each orchestration's own
      // recorded channel, so give it the Jira tenant registry too — otherwise a
      // Jira-sourced orchestration would resolve to no adapter and silently skip
      // its panel/reactions. Read + Put for the same reason as the orchestrator
      // above (resolving an expiring token refreshes it in place). Harmless while
      // only Linear seeds orchestrations; required the moment one can be Jira's.
      jiraIntegration.workspaceRegistryTable.grantReadData(orchestrationReconciler.fn);
      orchestrationReconciler.fn.addEnvironment(
        'JIRA_WORKSPACE_REGISTRY_TABLE_NAME',
        jiraIntegration.workspaceRegistryTable.tableName,
      );
      orchestrationReconciler.fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'],
        resources: [jiraOauthSecretArn],
      }));

      new CfnOutput(this, 'JiraWebhookSecretArn', {
        value: jiraIntegration.webhookSecret.secretArn,
        description: 'Secrets Manager ARN for the Jira webhook signing secret — populate via `bgagent jira setup`',
      });

      new CfnOutput(this, 'JiraProjectMappingTableName', {
        value: jiraIntegration.projectMappingTable.tableName,
        description: 'Name of the DynamoDB Jira project → repo mapping table',
      });

      new CfnOutput(this, 'JiraUserMappingTableName', {
        value: jiraIntegration.userMappingTable.tableName,
        description: 'Name of the DynamoDB Jira user mapping table',
      });

      new CfnOutput(this, 'JiraWorkspaceRegistryTableName', {
        value: jiraIntegration.workspaceRegistryTable.tableName,
        description: 'Name of the DynamoDB Jira workspace registry — `bgagent jira setup` writes a row per OAuth-installed tenant',
      });
    }

    // --- Fan-out plane consumer ---
    // Consumes TaskEventsTable DynamoDB Streams and dispatches events to
    // Slack / GitHub / Linear / email per per-channel default filters.
    // GitHub dispatcher edits a single issue comment in place; Slack
    // dispatcher reads per-workspace bot tokens from
    // ``bgagent/slack/*``; Linear dispatcher posts a single
    // deterministic final-status comment with cost/turns/duration.
    // Email remains a log-only stub until SES wires.
    const fanOutConsumer = new FanOutConsumer(this, 'FanOutConsumer', {
      taskEventsTable: taskEventsTable.table,
      taskTable: taskTable.table,
      repoTable: repoTable.table,
      githubTokenSecret,
      // Slack bot-token grant is guarded on this prop — pass the
      // ``bgagent/slack/*`` prefix so the FanOutConsumer can read
      // workspace tokens. Same scope SlackIntegration uses for its
      // own writers. Omitted with Slack so no bot-token grant remains.
      ...(features.slack && {
        slackSecretArnPattern: Stack.of(this).formatArn({
          service: 'secretsmanager',
          resource: 'secret',
          resourceName: 'bgagent/slack/*',
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      }),
      // Linear dispatcher reads workspace registry rows + per-workspace
      // OAuth-secret JSON. Same scope `bgagent-linear-oauth-*` as the
      // orchestrator and webhook processor — Lambdas in this stack share
      // the rotated-token write path; the agent runtime gets read-only.
      ...(linearIntegration && {
        linearWorkspaceRegistryTable: linearIntegration.workspaceRegistryTable,
        linearOauthSecretArnPattern: linearOauthSecretArn,
      }),
      linearAgentSessionsEnabled,
      // Jira dispatcher posts a deterministic final-status comment with
      // cost/turns/duration on Jira-origin terminal tasks. Same scope
      // `bgagent-jira-oauth-*` as the orchestrator and Jira webhook
      // processor — Lambdas in this stack share the rotated-token write
      // path. Both props are optional on the construct, so omitting them
      // silently disables Jira final-status comments rather than failing
      // synth: keep them wired whenever Jira is deployed.
      ...(jiraIntegration && {
        jiraWorkspaceRegistryTable: jiraIntegration.workspaceRegistryTable,
        jiraOauthSecretArnPattern: jiraOauthSecretArn,
      }),
    });

    // --- GitHub deployment-status → screenshot pipeline ---
    // Listens for GitHub deployment_status events from any provider
    // (Vercel, Amplify Hosting, Netlify, GitHub Actions custom CD),
    // screenshots the `deployment.environment_url` via AgentCore
    // Browser, posts the image into a fresh PR comment. When the
    // ``deployPreviewScreenshots`` feature is deployed, any repo whose GitHub
    // webhook is configured is screenshotted on successful preview deploys.
    const githubScreenshot = features.deployPreviewScreenshots
      ? new GitHubScreenshotIntegration(this, 'GitHubScreenshotIntegration', {
        api: taskApi.api,
        githubTokenSecret,
        // When the screenshot lands on a PR linked to a Linear issue
        // (identifier in the PR title/body), also post the screenshot
        // as a comment on that Linear issue. Wired through the existing
        // workspace registry so token resolution reuses the per-workspace
        // OAuth secrets created by `bgagent linear setup`. Each tracker is
        // wired only when both it and screenshots are deployed.
        ...(linearIntegration && { linearWorkspaceRegistryTable: linearIntegration.workspaceRegistryTable }),
        ...(jiraIntegration && { jiraWorkspaceRegistryTable: jiraIntegration.workspaceRegistryTable }),
        // Persist screenshot_url on the deploy task so the
        // orchestration reconciler can embed the integration node's combined
        // preview in the parent epic panel.
        taskTable: taskTable.table,
      })
      : undefined;

    // Every Linear writer needs the vault grant; otherwise its feedback may fail
    // while the coding task succeeds. The webhook processor is wired by
    // LinearIntegration. The coordinator also forwards these identifiers to
    // MicroVM guests in authenticated platform_config.
    if (linearIdentityVault) {
      // A source-graph test includes indirect callers and guards this inventory.
      for (const linearWriter of [
        fanOutConsumer.fn,
        orchestrator.fn,
        githubScreenshot?.webhookProcessorFn,
        orchestrationReconciler.fn,
        iterationHeartbeat?.fn,
      ].filter((fn): fn is NonNullable<typeof fn> => fn !== undefined)) {
        linearWriter.addEnvironment('LINEAR_VAULT_ENABLED', 'true');
        linearWriter.addEnvironment('LINEAR_WORKLOAD_IDENTITY_NAME', linearVaultWorkload);
        linearIdentityVault.grantMintToken(linearWriter);
      }
    }

    // Re-stacking dependents is NOT a GitHub-webhook path. It runs inside the
    // orchestration reconciler (off the TaskTable stream): when a Linear
    // @bgagent comment re-iterates a sub-issue's PR (coding/pr-iteration-v1)
    // and that task completes, the reconciler cascades coding/restack-v1
    // tasks to the changed node's dependents. No inbound pull_request webhook
    // (those are WAF-blocked by the API's managed rule set anyway), so there
    // is no RestackProcessor Lambda to wire here.

    // --- Operational alerts channel (§11.5 follow-up, issue #629) ---
    // A single stack-wide SNS topic that every alarm of this stack publishes
    // to when it goes into ALARM, so a failure pushes a notification
    // instead of sitting silently in the Alarms console. Delivery target
    // is configurable: pass an email via `-c alertEmail=ops@example.com`
    // (AWS sends a confirmation link that must be clicked), or leave it
    // unset and subscribe Slack / PagerDuty manually against the exported
    // topic ARN below.
    const operationalAlerts = new OperationalAlerts(this, 'OperationalAlerts', {
      alertEmail: this.node.tryGetContext('alertEmail') as string | undefined,
    });
    // Every alarm of the stack is listed here (#686). A test in
    // test/stacks/agent.test.ts fails on an alarm that is left out.
    operationalAlerts.addAlarmActions(
      orchestrator.errorAlarm,
      fanOutConsumer.dlqDepthAlarm,
      approvalMetricsPublisher.dlqAlarm,
      ...(githubScreenshot
        ? [githubScreenshot.processorDlqDepthAlarm, githubScreenshot.processorErrorAlarm]
        : []),
      budgetAlerts.warningAlarm,
      budgetAlerts.exceededAlarm,
      budgetAlerts.teamMembershipUnresolvedAlarm,
      // #1063: XSS-shaped bodies counted (not blocked) on the signed webhook routes.
      ...[taskApi.webhookXssCountedAlarm].filter(alarm => alarm !== undefined),
      // Only with Linear or Jira, which emit the metric (#794). In the maintenance stack
      // because the widest inline deployment fills the root stack's resource budget.
      ...webhookScreeningAlarms(concurrencyMaintenance, issueOrchestrationEnabled),
      prOutcomeSweep.errorAlarm,
    );

    // #812: the Linear webhook processor announces a revoked authorization here.
    // SNS is deliberately the channel — the dead credential is Linear's own, so a
    // Linear comment cannot report it. The topic has an independent credential and
    // therefore still works when Linear does not.
    // grantPublish covers the topic AND the minimal CMK actions. Without the key
    // grant the publish fails KMSAccessDenied, and because announcing is
    // best-effort (it must never break token resolution) that failure would be
    // swallowed — a silently mute alarm in place of the dormant feature #812 exists
    // to fix.
    // The IAM5 finding on the wildcard this emits is suppressed by the
    // overflow-policy Aspect above — the grant lands in an OverflowPolicy that does
    // not exist yet at this point in the constructor.
    if (linearIntegration) {
      operationalAlerts.grantPublish(linearIntegration.webhookProcessorFn);
      linearIntegration.webhookProcessorFn.addEnvironment(
        'OPERATIONAL_ALERT_TOPIC_ARN',
        operationalAlerts.topic.topicArn,
      );
    }

    new CfnOutput(this, 'OperationalAlertsTopicArn', {
      value: operationalAlerts.topic.topicArn,
      description: 'SNS topic that every CloudWatch alarm of this stack notifies — subscribe Slack / PagerDuty / email here (#629)',
    });

    if (githubScreenshot) {
      new CfnOutput(this, 'GitHubWebhookUrl', {
        value: `${taskApi.api.url}github/webhook`,
        description: 'URL to configure as the GitHub webhook target on demo repos (deployment_status events)',
      });

      new CfnOutput(this, 'GitHubWebhookSecretArn', {
        value: githubScreenshot.webhookSecret.secretArn,
        description: 'Secrets Manager ARN for the GitHub webhook signing secret — paste GitHub\'s value here after configuring the webhook',
      });

      new CfnOutput(this, 'ScreenshotBucketName', {
        value: githubScreenshot.screenshotBucket.bucket.bucketName,
        description: 'Private S3 bucket hosting preview-deploy screenshots (served via CloudFront)',
      });

      new CfnOutput(this, 'ScreenshotCloudFrontDomain', {
        value: githubScreenshot.screenshotBucket.distribution.domainName,
        description: 'CloudFront domain that serves the screenshot bucket anonymously to GitHub PR / Linear renders',
      });
    }

    // --- Bedrock model invocation logging (account-level) ---
    const invocationLogGroup = new logs.LogGroup(this, 'ModelInvocationLogGroup', {
      logGroupName: `/aws/bedrock/model-invocation-logs/${this.stackName}`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const bedrockLoggingRole = new iam.Role(this, 'BedrockLoggingRole', {
      assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com'),
    });
    invocationLogGroup.grantWrite(bedrockLoggingRole);

    // Bedrock model invocation logging is a non-critical observability feature.
    // ignoreErrorCodesMatching prevents a Bedrock API error from rolling back
    // the entire stack deployment.
    const invocationLogging = new cr.AwsCustomResource(this, 'ModelInvocationLogging', {
      onCreate: {
        service: 'Bedrock',
        action: 'putModelInvocationLoggingConfiguration',
        parameters: {
          loggingConfig: {
            cloudWatchConfig: {
              logGroupName: invocationLogGroup.logGroupName,
              roleArn: bedrockLoggingRole.roleArn,
              // largeDataDeliveryS3Config is OPTIONAL and intentionally omitted:
              // it only governs S3 delivery of oversized payloads, which this
              // stack does not use (text logs go to CloudWatch). Sending it with
              // an empty bucketName fails client-side validation
              // ("valid min length: 3") — and because the errors below are
              // swallowed and onUpdate never re-fires (static props), that
              // failure silently leaves model-invocation logging DISABLED, which
              // in turn means Bedrock records no requestMetadata — the input
              // per-task cost attribution depends on.
            },
            textDataDeliveryEnabled: true,
            imageDataDeliveryEnabled: false,
            embeddingDataDeliveryEnabled: false,
          },
        },
        physicalResourceId: cr.PhysicalResourceId.of('bedrock-invocation-logging'),
        // Scope the ignore to genuine service-side errors (e.g. a concurrent
        // account-level change). Do NOT use '.*' — that also hides client-side
        // ValidationExceptions like the empty-bucket bug above, turning a
        // deploy-time misconfiguration into silently-absent logging.
        ignoreErrorCodesMatching: 'ThrottlingException|ServiceUnavailableException|InternalServerException',
      },
      // onUpdate re-applies the same config to handle drift (e.g., if another
      // stack or manual action changed the account-level logging config).
      onUpdate: {
        service: 'Bedrock',
        action: 'putModelInvocationLoggingConfiguration',
        parameters: {
          loggingConfig: {
            cloudWatchConfig: {
              logGroupName: invocationLogGroup.logGroupName,
              roleArn: bedrockLoggingRole.roleArn,
            },
            textDataDeliveryEnabled: true,
            imageDataDeliveryEnabled: false,
            embeddingDataDeliveryEnabled: false,
          },
        },
        physicalResourceId: cr.PhysicalResourceId.of('bedrock-invocation-logging'),
        ignoreErrorCodesMatching: 'ThrottlingException|ServiceUnavailableException|InternalServerException',
      },
      // onDelete intentionally omitted — model invocation logging is account-level;
      // deleting one stack should not disable logging that another stack relies on.
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: [
            'bedrock:PutModelInvocationLoggingConfiguration',
            'bedrock:DeleteModelInvocationLoggingConfiguration',
          ],
          resources: ['*'],
        }),
        // PutModelInvocationLoggingConfiguration hands bedrockLoggingRole to the
        // Bedrock service (so Bedrock can write to the log group), which requires
        // the caller to hold iam:PassRole on that role. Scoped to the one role —
        // not a wildcard. (Previously masked by the empty-bucket validation error
        // that ignoreErrorCodesMatching: '.*' swallowed; now that the call
        // actually reaches Bedrock, this is required.)
        new iam.PolicyStatement({
          actions: ['iam:PassRole'],
          resources: [bedrockLoggingRole.roleArn],
        }),
      ]),
    });

    // Apply after all consumers exist: with no Blueprint definitions, DNS or
    // model logging creates the shared AwsCustomResource provider instead.
    NagSuppressions.addResourceSuppressionsByPath(this, [
      `${this.stackName}/AWS679f53fac002430cb0da5b7982bd2287/ServiceRole/Resource`,
      `${this.stackName}/AWS679f53fac002430cb0da5b7982bd2287/Resource`,
    ], [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AwsCustomResource singleton Lambda uses AWS managed AWSLambdaBasicExecutionRole — required by CDK custom-resources framework',
      },
      {
        id: 'AwsSolutions-L1',
        reason: 'AwsCustomResource singleton Lambda runtime is managed by the CDK custom-resources framework',
      },
    ]);

    NagSuppressions.addResourceSuppressions(invocationLogging, [
      {
        id: 'AwsSolutions-IAM5',
        reason: 'Bedrock model invocation logging configuration APIs are account-level and do not support resource-level permissions',
      },
    ], true);

    new CfnOutput(this, 'ApiUrl', {
      value: taskApi.api.url,
      description: 'URL of the Task API',
    });

    if (registryApi) {
      new CfnOutput(this, 'RegistryApiUrl', {
        value: registryApi.apiUrl,
        description: 'URL of the agent asset registry API (#246) — the CLI targets this for `bgagent registry` commands',
      });
    }

    // Authoritative record of the optional modules in this stack; `bgagent
    // setup` preselects from it so a rerun never proposes an accidental removal.
    new CfnOutput(this, 'DeploymentFeatures', {
      value: enabledFeatures(features).join(',') || 'none',
      description: 'Optional features deployed in this stack (ADR-024) - read by `bgagent setup`',
    });

    new CfnOutput(this, 'UserPoolId', {
      value: taskApi.userPool.userPoolId,
      description: 'Cognito User Pool ID',
    });

    new CfnOutput(this, 'AppClientId', {
      value: taskApi.appClientId,
      description: 'Cognito App Client ID',
    });
  }
}
