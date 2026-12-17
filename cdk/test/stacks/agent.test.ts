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

import * as fs from 'fs';
import { createHash } from 'node:crypto';
import * as path from 'path';
import * as bedrock from '@aws-cdk/aws-bedrock-alpha';
import { App, AspectPriority, Aspects, NestedStack, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CfnGuardrail } from 'aws-cdk-lib/aws-bedrock';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import {
  BEDROCK_GEO_REGION_CONTEXT_KEY,
  DEFAULT_BEDROCK_GEO_REGION,
  DEFAULT_BEDROCK_MODEL_IDS,
} from '../../src/constructs/bedrock-models';
import * as lambdaMicrovmCompute from '../../src/constructs/lambda-microvm-compute';
import { buildAppId, SolutionUaAspect } from '../../src/constructs/solution-ua-aspect';
import { AgentStack, publishGuardrailVersion } from '../../src/stacks/agent';

/** The actions of the CDK's Memory.grantWrite (the first) and Memory.grantRead. */
const MEMORY_ACTIONS = [
  'CreateEvent', 'GetEvent', 'ListEvents', 'ListActors', 'ListSessions', 'GetMemoryRecord', 'RetrieveMemoryRecords', 'ListMemoryRecords',
].map(action => `bedrock-agentcore:${action}`);

/** Those of MEMORY_ACTIONS that the policies of a role allow, its overflow policies included. */
function memoryActions(template: Template, role: string): string[] {
  const allowed = ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].flatMap(type => Object.entries(template.findResources(type)))
    .filter(([id]) => id.startsWith(role))
    .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement as { Action: string | string[] }[])
    .flatMap(statement => statement.Action);
  return MEMORY_ACTIONS.filter(action => allowed.includes(action));
}

describe('AgentStack', () => {
  let template: Template;
  let concurrencyMaintenance: Template;
  /** The nested stacks, each with the values the root template passes for its parameters (none below a nested stack). */
  let nestedStacks: { path: string; template: Template; parameters: Record<string, unknown> }[];

  beforeAll(() => {
    const app = new App();
    const stack = new AgentStack(app, 'TestAgentStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
    concurrencyMaintenance = Template.fromStack(stack.node.findChild('ConcurrencyMaintenance') as NestedStack);
    nestedStacks = stack.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child)).map(child => ({
      path: child.node.path,
      template: Template.fromStack(child),
      parameters: template.toJSON().Resources[stack.resolve(child.nestedStackResource!.logicalId)]?.Properties.Parameters ?? {},
    }));
  });

  test('synthesizes without errors', () => {
    expect(template).toBeDefined();
  });

  test('nests scheduled maintenance while retaining its data in the parent', () => {
    const parentFunctions = Object.keys(template.findResources('AWS::Lambda::Function'));
    for (const prefix of ['ConcurrencyReconciler', 'AdmissionQueuePickup', 'StrandedTaskReconciler', 'PendingUploadCleanup', 'PrOutcomeSweep']) {
      expect(parentFunctions.some(id => id.startsWith(prefix))).toBe(false);
      expect(Object.keys(concurrencyMaintenance.findResources('AWS::Lambda::Function'))
        .filter(id => id.startsWith(prefix))).toHaveLength(1);
    }
    concurrencyMaintenance.resourceCountIs('AWS::Lambda::Function', 5);
    concurrencyMaintenance.resourceCountIs('AWS::Events::Rule', 5);
    concurrencyMaintenance.resourceCountIs('AWS::S3::Bucket', 0);
    concurrencyMaintenance.resourceCountIs('AWS::DynamoDB::Table', 0);
    concurrencyMaintenance.resourceCountIs('AWS::SecretsManager::Secret', 0);
    concurrencyMaintenance.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(15 minutes)',
    });
    const fn = Object.entries(concurrencyMaintenance.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.startsWith('ConcurrencyReconciler'))![1];
    const variables = fn.Properties.Environment.Variables;
    const nested = Object.entries(template.findResources('AWS::CloudFormation::Stack'))
      .find(([id]) => id.startsWith('ConcurrencyMaintenanceNestedStack'))![1];
    expect(nested.Properties.Parameters[variables.TASK_TABLE_NAME.Ref])
      .toEqual({ Ref: expect.stringMatching(/^TaskTable/) });
    expect(nested.Properties.Parameters[variables.USER_CONCURRENCY_TABLE_NAME.Ref])
      .toEqual({ Ref: expect.stringMatching(/^UserConcurrencyTable/) });
  });

  test('the pull-request sweep works on the stack\'s own tables, reads GitHub with its token secret, and is granted that secret only', () => {
    const sweep = Object.entries(concurrencyMaintenance.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.startsWith('PrOutcomeSweep'))![1];
    const variables = sweep.Properties.Environment.Variables;
    const nested = Object.entries(template.findResources('AWS::CloudFormation::Stack'))
      .find(([id]) => id.startsWith('ConcurrencyMaintenanceNestedStack'))![1];
    expect(nested.Properties.Parameters[variables.GITHUB_TOKEN_SECRET_ARN.Ref])
      .toEqual({ Ref: expect.stringMatching(/^GitHubTokenSecret/) });
    expect(nested.Properties.Parameters[variables.TASK_TABLE_NAME.Ref])
      .toEqual({ Ref: expect.stringMatching(/^TaskTable/) });
    expect(nested.Properties.Parameters[variables.TASK_EVENTS_TABLE_NAME.Ref])
      .toEqual({ Ref: expect.stringMatching(/^TaskEventsTable/) });

    // The secret its role may read is the one its environment names.
    const secretStatements = Object.entries(concurrencyMaintenance.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.startsWith('PrOutcomeSweep'))
      .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[])
      .filter((statement) => JSON.stringify(statement.Action).includes('secretsmanager:'));
    expect(secretStatements).toEqual([{
      Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
      Effect: 'Allow',
      Resource: variables.GITHUB_TOKEN_SECRET_ARN,
    }]);

    const sweepAlarms = Object.entries(concurrencyMaintenance.findResources('AWS::CloudWatch::Alarm'))
      .filter(([id]) => id.startsWith('PrOutcomeSweep'))
      .map(([, alarm]) => alarm);
    expect(sweepAlarms).toHaveLength(1);
    expect(JSON.stringify((sweepAlarms[0] as { Properties: unknown }).Properties)).toContain('OperationalAlerts');
  });

  test('creates exactly 22 DynamoDB tables', () => {
    // task, task-events, repo, user-concurrency, budget, webhook, task-nudges,
    // task-approvals (Cedar HITL V2),
    // api-key (platform API keys for headless webhook management),
    // slack-installation, slack-user-mapping,
    // slack-channel-mapping (channel → default-repo onboarding),
    // linear-project-mapping, linear-user-mapping, linear-webhook-dedup,
    // linear-workspace-registry (added in Phase 2.0b for OAuth bookkeeping),
    // github-webhook-dedup (added by GitHubScreenshotIntegration),
    // jira-project-mapping, jira-user-mapping, jira-workspace-registry,
    // jira-webhook-dedup (added for the Jira Cloud integration on main),
    // orchestration (parent/sub-issue DAG state).
    // = 17 shared/base + 4 Jira + 1 orchestration = 22.
    template.resourceCountIs('AWS::DynamoDB::Table', 22);
  });

  test('creates TaskApprovalsTable with user_id-status-index GSI', () => {
    const tables = template.findResources('AWS::DynamoDB::Table');
    const approvalTables = Object.values(tables).filter((t) => {
      const ks = (t as { Properties?: { KeySchema?: Array<{ AttributeName: string }> } })
        .Properties?.KeySchema ?? [];
      return (
        ks.length === 2 && ks[0]!.AttributeName === 'task_id' && ks[1]!.AttributeName === 'request_id'
      );
    });
    expect(approvalTables).toHaveLength(1);
    const gsis = ((approvalTables[0] as { Properties?: { GlobalSecondaryIndexes?: Array<{ IndexName: string }> } })
      .Properties?.GlobalSecondaryIndexes ?? []) as Array<{ IndexName: string }>;
    expect(gsis.map((g) => g.IndexName)).toContain('user_id-status-index');
  });

  test('outputs TaskApprovalsTableName', () => {
    template.hasOutput('TaskApprovalsTableName', {
      Description: 'Name of the DynamoDB task approvals table (Cedar HITL)',
    });
  });

  test('outputs BudgetTableName', () => {
    template.hasOutput('BudgetTableName', {
      Description: 'Name of the monthly user/team budget configuration and spend table',
    });
  });

  test('the orchestrator carries the platform_config transport env on EVERY compute type', () => {
    // Wired unconditionally rather than under the lambda-microvm gate: the strategy
    // fails a session start when a required identifier is missing, and that guard
    // must only ever fire for a hand-edited Lambda environment — never because a
    // deploy-time gate and a per-repo `compute_type` disagreed. These are the
    // MicroVM's substitute for the AgentCore runtime env block / ECS container env,
    // since a snapshot must not bake configuration in (ADR-021 sub-decision 3).
    const [, orchestrator] = Object.entries(template.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.includes('TaskOrchestratorOrchestratorFn'))!;
    const env = orchestrator.Properties.Environment.Variables as Record<string, unknown>;

    for (const key of [
      'TASK_APPROVALS_TABLE_NAME',
      'NUDGES_TABLE_NAME',
      'LOG_GROUP_NAME',
      'ARTIFACTS_BUCKET_NAME',
      'TRACE_ARTIFACTS_BUCKET_NAME',
      'AGENT_SESSION_ROLE_ARN',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      // Added with the main model's injection: this parity guard is exactly what a
      // declared-but-never-read prop slips past — every synth assertion passed while
      // `anthropicModel` went nowhere (see task-orchestrator.ts).
      'ANTHROPIC_MODEL',
    ]) {
      expect(env[key]).toBeDefined();
    }
    // Plus the three the orchestrator already carried for its own work — together
    // these cover all four identifiers the MicroVM strategy treats as required.
    expect(env.TASK_TABLE_NAME).toBeDefined();
    expect(env.TASK_EVENTS_TABLE_NAME).toBeDefined();
    expect(env.GITHUB_TOKEN_SECRET_ARN).toBeDefined();
  });

  test('the forwarded identifiers are the SAME stack values the AgentCore runtime gets', () => {
    // One stack value, one env-var name, three backends — so an agent behaves
    // identically on every substrate and a value can only be changed in one place.
    // A drift here would mean a MicroVM agent writing approvals to a different
    // table than an AgentCore agent on the same deployment.
    const [, orchestrator] = Object.entries(template.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.includes('TaskOrchestratorOrchestratorFn'))!;
    const orchestratorEnv = orchestrator.Properties.Environment.Variables as Record<string, unknown>;

    const runtimes = template.findResources('AWS::BedrockAgentCore::Runtime');
    const runtimeEnv = Object.values(runtimes)[0]!.Properties.EnvironmentVariables as Record<string, unknown>;

    for (const key of [
      'TASK_APPROVALS_TABLE_NAME',
      'NUDGES_TABLE_NAME',
      'LOG_GROUP_NAME',
      'ARTIFACTS_BUCKET_NAME',
      'TRACE_ARTIFACTS_BUCKET_NAME',
      'AGENT_SESSION_ROLE_ARN',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      // Added with the main model's injection: this parity guard is exactly what a
      // declared-but-never-read prop slips past — every synth assertion passed while
      // `anthropicModel` went nowhere (see task-orchestrator.ts).
      'ANTHROPIC_MODEL',
      'TASK_TABLE_NAME',
      'TASK_EVENTS_TABLE_NAME',
      'GITHUB_TOKEN_SECRET_ARN',
    ]) {
      expect(JSON.stringify(orchestratorEnv[key])).toEqual(JSON.stringify(runtimeEnv[key]));
    }
  });

  // Inside a Lambda function the repository lookup throws without the table, and the guardrail screen
  // without the guardrail: the orchestrator would fail every task that names a repository, and every
  // task whose issue or pull request it screens.
  // Shown red: no repoTable on the TaskOrchestrator of AgentStack (seeded locally on 5d81b278, 2026-12-16)
  test('the orchestrator carries the repo table and the guardrail that its lookups need', () => {
    const [, orchestrator] = Object.entries(template.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.includes('TaskOrchestratorOrchestratorFn'))!;

    expect(orchestrator.Properties.Environment.Variables).toMatchObject({
      REPO_TABLE_NAME: { Ref: expect.stringMatching(/^RepoTable/) },
      GUARDRAIL_ID: { 'Fn::GetAtt': [expect.stringMatching(/^InputGuardrail/), 'GuardrailId'] },
      GUARDRAIL_VERSION: { 'Fn::GetAtt': [expect.stringMatching(/^InputGuardrailVersion/), 'Version'] },
    });
  });

  test('outputs ComputeSubstrate=agentcore on the default (no-gate) deploy', () => {
    // The CLI reads this to refuse onboarding a repo as compute_type=ecs on a
    // stack that never provisioned the ECS substrate.
    template.hasOutput('ComputeSubstrate', { Value: 'agentcore' });
  });

  test('outputs BedrockGeoRegion so a client can check the profile it will invoke', () => {
    // `platform doctor` reads this. Without it, its Bedrock check can only ask "is
    // this model published in this Region", which passes on a stack granted
    // profiles the account cannot invoke — the failure then lands at turn 0 as
    // AccessDenied. Defaults to `us`; the test app passes no context.
    template.hasOutput('BedrockGeoRegion', { Value: 'us' });
  });

  test('outputs BedrockModelIds — the linchpin both new consumers read', () => {
    // Asserted on the PRODUCER side because two independent consumers depend on this
    // output and BOTH degrade SILENTLY without it: `repo onboard --model`'s grant
    // check and doctor's `checkGrantedModelProfiles` each skip themselves when the
    // output is absent (deliberately, so an older stack is not blocked). A refactor
    // that dropped or renamed it would therefore turn two guards into no-ops with
    // nothing failing anywhere — every consumer-side test would still pass.
    //
    // Value asserted, not just presence: the consumers parse it as a comma-separated
    // list of BARE ids, so a formatting change (JSON array, geo-prefixed entries)
    // breaks them just as thoroughly as a missing output.
    template.hasOutput('BedrockModelIds', { Value: DEFAULT_BEDROCK_MODEL_IDS.join(',') });
  });

  test('enables Agent Registry by default', () => {
    template.hasOutput('AgentRegistryId', {});
    template.hasOutput('AgentRegistryArn', {});
    template.hasOutput('RegistryApiUrl', {});
  });

  test('runtime receives TASK_APPROVALS_TABLE_NAME env var', () => {
    // Hook contract: absent → task_state raises ApprovalTablesUnavailable
    // → hook fails closed. Test pins the env var is wired so the
    // deploy activates the approval path.
    const runtimes = template.findResources('AWS::BedrockAgentCore::Runtime');
    const runtimeList = Object.values(runtimes);
    expect(runtimeList).toHaveLength(1);
    const envVars = (runtimeList[0] as {
      Properties?: { EnvironmentVariables?: Record<string, unknown> };
    }).Properties?.EnvironmentVariables ?? {};
    expect(envVars).toHaveProperty('TASK_APPROVALS_TABLE_NAME');
  });

  test('runtime receives AGENTCORE_MAX_LIFETIME_S matching the lifecycle config', () => {
    // Drift guard: hook's _remaining_maxlifetime_s reads this env var;
    // if it falls out of sync with `lifecycleConfiguration.maxLifetime`
    // the hook's clipping logic becomes wrong (too tight or too loose).
    const runtimes = template.findResources('AWS::BedrockAgentCore::Runtime');
    const envVars = (Object.values(runtimes)[0] as {
      Properties?: { EnvironmentVariables?: Record<string, unknown> };
    }).Properties?.EnvironmentVariables ?? {};
    expect(envVars.AGENTCORE_MAX_LIFETIME_S).toBe('28800');
  });

  test('outputs TaskNudgesTableName', () => {
    template.hasOutput('TaskNudgesTableName', {
      Description: 'Name of the DynamoDB task nudges table (Phase 2)',
    });
  });

  test('creates TaskNudgesTable with task_id PK and nudge_id SK and no stream', () => {
    const tables = template.findResources('AWS::DynamoDB::Table');
    const nudgeTables = Object.values(tables).filter(t => {
      const ks = (t as { Properties?: { KeySchema?: Array<{ AttributeName: string }> } }).Properties?.KeySchema ?? [];
      return ks.length === 2 && ks[0]!.AttributeName === 'task_id' && ks[1]!.AttributeName === 'nudge_id';
    });
    expect(nudgeTables).toHaveLength(1);
    const props = (nudgeTables[0] as { Properties?: { StreamSpecification?: unknown } }).Properties ?? {};
    // No DynamoDB stream on nudges (poll-consumed).
    expect(props.StreamSpecification).toBeUndefined();
  });

  test('runtime receives NUDGES_TABLE_NAME env var', () => {
    const runtimes = template.findResources('AWS::BedrockAgentCore::Runtime');
    const runtimeList = Object.values(runtimes);
    expect(runtimeList).toHaveLength(1);
    for (const rt of runtimeList) {
      const envVars = (rt as { Properties?: { EnvironmentVariables?: Record<string, unknown> } })
        .Properties?.EnvironmentVariables ?? {};
      expect(envVars).toHaveProperty('NUDGES_TABLE_NAME');
    }
  });

  test('default Haiku model env var is the cross-region inference profile, not the bare model id', () => {
    // Claude 4.x on Bedrock cannot be invoked on-demand by bare foundation-model
    // id (400 "on-demand throughput isn't supported"); WebFetch's Haiku sub-calls
    // hit this. The env var must be the granted inference profile.
    //
    // The expectation is DERIVED from the default geography rather than hardcoded
    // `us.` (#746): the prefix is now a function of `bedrockGeoRegion`, so a
    // hardcoded literal here would assert the default's value twice and go stale
    // the moment the default moves — while the thing worth guarding (main and
    // auxiliary models routing through the SAME geography) went unchecked.
    const runtimes = template.findResources('AWS::BedrockAgentCore::Runtime');
    for (const rt of Object.values(runtimes)) {
      const envVars = (rt as { Properties?: { EnvironmentVariables?: Record<string, unknown> } })
        .Properties?.EnvironmentVariables ?? {};
      expect(envVars.ANTHROPIC_DEFAULT_HAIKU_MODEL)
        .toBe(`${DEFAULT_BEDROCK_GEO_REGION}.anthropic.claude-haiku-5-5`);
    }
  });

  test('outputs TaskTableName', () => {
    template.hasOutput('TaskTableName', {
      Description: 'Name of the DynamoDB task state table',
    });
  });

  test('outputs TaskEventsTableName', () => {
    template.hasOutput('TaskEventsTableName', {
      Description: 'Name of the DynamoDB task events audit table',
    });
  });

  test('outputs UserConcurrencyTableName', () => {
    template.hasOutput('UserConcurrencyTableName', {
      Description: 'Name of the DynamoDB user concurrency table',
    });
  });

  test('outputs WebhookTableName', () => {
    template.hasOutput('WebhookTableName', {
      Description: 'Name of the DynamoDB webhook table',
    });
  });

  test('outputs RepoTableName', () => {
    template.hasOutput('RepoTableName', {
      Description: 'Name of the DynamoDB repo config table',
    });
  });

  test('outputs RuntimeArn', () => {
    template.hasOutput('RuntimeArn', {});
  });

  test('creates exactly one AgentCore Runtime', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::Runtime', 1);
  });

  test('runtime execution role carries ECR pull permissions', () => {
    const policies = template.findResources('AWS::IAM::Policy');

    const rolesWithEcrPull = Object.values(policies).filter(policy => {
      const statements = policy.Properties?.PolicyDocument?.Statement ?? [];
      return statements.some((s: { Action?: unknown }) => {
        const action = s.Action;
        const actions = Array.isArray(action) ? action : [action];
        return actions.includes('ecr:BatchGetImage')
          && actions.includes('ecr:GetDownloadUrlForLayer')
          && actions.includes('ecr:BatchCheckLayerAvailability');
      });
    });

    expect(rolesWithEcrPull.length).toBeGreaterThanOrEqual(1);
  });

  test('runtime has 8-hour lifecycle limits (idle + max)', () => {
    const runtimes = template.findResources('AWS::BedrockAgentCore::Runtime');
    const runtimeList = Object.values(runtimes);
    expect(runtimeList).toHaveLength(1);
    for (const rt of runtimeList) {
      expect(rt.Properties?.LifecycleConfiguration).toEqual({
        IdleRuntimeSessionTimeout: 28800,
        MaxLifetime: 28800,
      });
    }
  });

  test('TaskEventsTable has DynamoDB Streams enabled with NEW_IMAGE', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [
        { AttributeName: 'task_id', KeyType: 'HASH' },
        { AttributeName: 'event_id', KeyType: 'RANGE' },
      ],
      StreamSpecification: {
        StreamViewType: 'NEW_IMAGE',
      },
    });
  });

  test('orchestrator IAM policy grants InvokeAgentRuntime on the runtime', () => {
    // Find the orchestrator's IAM policy that contains InvokeAgentRuntime.
    const policies = template.findResources('AWS::IAM::Policy');
    const invokePolicies = Object.values(policies).filter(p => {
      const statements = p.Properties?.PolicyDocument?.Statement ?? [];
      return statements.some((s: { Action?: string | string[] }) => {
        const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
        return actions.includes('bedrock-agentcore:InvokeAgentRuntime');
      });
    });
    expect(invokePolicies.length).toBeGreaterThanOrEqual(1);

    // The policy must reference the runtime's ARN (via Fn::GetAtt on the
    // Runtime* logical id).
    const serialized = JSON.stringify(invokePolicies);
    expect(serialized).toMatch(/"Fn::GetAtt":\["Runtime[0-9A-F]+","AgentRuntimeArn"\]/);
  });

  test('runtime is granted the default Bedrock model set', () => {
    // Default (no bedrockModels context): the runtime execution role must hold
    // bedrock:InvokeModel on every default foundation model + its US
    // inference profile, scoped (never Resource: '*').
    //
    // The `us.` literals below are deliberate, not stale (#746): this test pins
    // the DEFAULT deploy, and the default geography is still `us`. The
    // geo-parameterized behaviour is covered separately; template identity under
    // default context is covered by the exact-set test further down.
    const serialized = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    expect(serialized).toContain('foundation-model/anthropic.claude-sonnet-4-6');
    expect(serialized).toContain('inference-profile/us.anthropic.claude-sonnet-4-6');
    expect(serialized).toContain('anthropic.claude-opus-4-8');
    expect(serialized).toContain('anthropic.claude-haiku-4-5-20251001-v1:0');
    // Claude Opus 5 (#744). Granted ahead of any default flip: the bare id is
    // not on-demand invocable (Bedrock returns ValidationException), so the
    // `us.`-prefixed inference profile is the one actually called — both ARNs
    // must be present or the agent gets AccessDenied at turn 0.
    expect(serialized).toContain('foundation-model/anthropic.claude-opus-5');
    expect(serialized).toContain('inference-profile/us.anthropic.claude-opus-5');
    // Claude 5.5 family (#953) — the platform default (Opus 5.5) and auxiliary
    // default (Haiku 5.5). Both ARNs each: the bare id is not on-demand invocable,
    // so the `us.`-prefixed inference profile is the one actually called.
    expect(serialized).toContain('foundation-model/anthropic.claude-opus-5-5');
    expect(serialized).toContain('inference-profile/us.anthropic.claude-opus-5-5');
    expect(serialized).toContain('foundation-model/anthropic.claude-haiku-5-5');
    expect(serialized).toContain('inference-profile/us.anthropic.claude-haiku-5-5');
    // REGRESSION (#744, #953): previous defaults stay granted after a bump.
    // Blueprints may pin any of them per-repo; dropping one would fail those repos
    // at turn 0. Retiring a model is a separate, announced change.
    expect(serialized).toContain('foundation-model/anthropic.claude-opus-4-8');
    expect(serialized).toContain('inference-profile/us.anthropic.claude-opus-4-8');
  });

  test('bedrockModels context override propagates to the runtime execution role', () => {
    // The runtime-role half of the override contract (the ECS side is covered in
    // ecs-agent-cluster.test.ts): a context override must replace the runtime's
    // granted models too — overridden model present, defaults absent, still scoped.
    // The override ADDS opus-4-8 and DROPS sonnet-4-6, while keeping the two models the
    // stack injects as `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_HAIKU_MODEL`. Dropping
    // those became a synth error in this change: the stack tells every substrate to
    // invoke them regardless of this list, so an override without them grants one set and
    // calls another. Sonnet's absence below is what still proves replace-not-append.
    const app = new App({
      context: {
        bedrockModels: [
          'anthropic.claude-opus-4-8',
          'anthropic.claude-opus-5-5',
          'anthropic.claude-haiku-5-5',
        ],
      },
    });
    const stack = new AgentStack(app, 'OverrideAgentStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    const overridden = Template.fromStack(stack);

    // Collect every bedrock:InvokeModel statement's Resource across the IAM
    // policies the ``bedrockModels`` override GOVERNS: the runtime execution role
    // and the per-task session role (the coding agent's task-model grants). The
    // override replaces the model set for the WORKLOAD; these are its surfaces.
    //
    // The prefix filter, not a blanket scan, is what this test asserts against.
    // On main those two roles are in fact the ONLY policies in the stack holding
    // a bedrock:InvokeModel statement — the Linear webhook processor deliberately
    // has none (`linear-integration.ts`: "No bedrock:InvokeModel grant: this
    // processor never calls a model directly"; its only Bedrock action is
    // ApplyGuardrail). So the filter is currently a no-op belt-and-braces guard
    // that keeps this assertion honest if a future construct adds an
    // InvokeModel grant that the ``bedrockModels`` override is not meant to
    // govern — e.g. a cheap fixed-model classification call, which you would not
    // want running on whatever heavyweight coding model an operator selected.
    //
    // (An earlier revision of this comment cited a fixed-model revise grant via a
    // `DEFAULT_REVISE_MODEL_ID` constant. That constant and its
    // orchestration-plan-revise-interpret module exist only on the unmerged
    // #299 branch and never landed on main, so the reference was dangling — see
    // #742. Corrected rather than deleted to record that the exclusion describes
    // a hypothetical, not a live grant.)
    const OVERRIDE_GOVERNED_POLICY_PREFIXES = ['RuntimeExecutionRole', 'AgentSessionRole'];
    const policies = overridden.findResources('AWS::IAM::Policy');
    const bedrockResources: unknown[] = [];
    for (const [logicalId, p] of Object.entries(policies)) {
      if (!OVERRIDE_GOVERNED_POLICY_PREFIXES.some((prefix) => logicalId.startsWith(prefix))) continue;
      for (const s of (p.Properties?.PolicyDocument?.Statement ?? []) as Array<{ Action?: string | string[]; Resource?: unknown }>) {
        const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
        if (actions.some((a) => typeof a === 'string' && a.startsWith('bedrock:InvokeModel'))) {
          bedrockResources.push(s.Resource);
        }
      }
    }
    const serialized = JSON.stringify(bedrockResources);
    expect(bedrockResources.length).toBeGreaterThan(0);
    // Overridden model is granted...
    expect(serialized).toContain('foundation-model/anthropic.claude-opus-4-8');
    expect(serialized).toContain('inference-profile/us.anthropic.claude-opus-4-8');
    // ...a non-overridden model is NOT (override replaces, not appends). Sonnet carries
    // this assertion now; haiku cannot, because it is a platform default the override is
    // required to keep.
    expect(serialized).not.toContain('claude-sonnet-4-6');
    // ...and the grant is never a bare wildcard.
    expect(serialized).not.toContain('"*"');
  });

  /**
   * TEMPLATE IDENTITY (#746). Making the inference-profile geography
   * configurable must not MOVE it: the default is still `us`, so a stack
   * deployed before this change and re-synthesized after it must produce the
   * same Bedrock IAM resources. That is the whole safety argument for shipping
   * the refactor on its own, ahead of the geo flip (#747) — so it is asserted,
   * not asserted-in-a-PR-description.
   *
   * The expected set below is the literal, exhaustive list captured from a
   * pre-change `origin/main` synth of this same stack (`fb1e007b`, before the
   * `bedrockGeoRegion` key existed) — every `foundation-model/…` and
   * `inference-profile/…` resource name appearing in any `bedrock:` IAM
   * statement of the default-context template. Asserted as EXACT set equality,
   * so the refactor can neither add, drop, nor re-prefix a grant unnoticed. A
   * `toContain`-style check would pass on a template that also granted
   * something new.
   *
   * (The full 25k-line template was also diffed pre/post out-of-band and is
   * identical modulo CDK's own local synth non-determinism — asset hashes,
   * custom-resource timestamps and, at the time, the InputGuardrail version
   * logical id (stable since #1079) — which differ between two synths of the
   * SAME tree and so cannot be asserted here.
   * The Bedrock resources are the change's entire blast radius.)
   */
  test('default-context Bedrock grants are the exact expected set, nothing wider', () => {
    // `anthropic.claude-opus-4-20250514-v1:0` was REMOVED from this baseline
    // deliberately: it has no cross-Region inference profile in any geography, so
    // the pair of ARNs it contributed granted a profile that cannot exist while
    // making the model pass every admission check that reads the grant list. This
    // exact-set assertion is what makes that removal reviewable — a grant cannot be
    // added, dropped, or re-prefixed without failing here.
    const EXPECTED_BEDROCK_RESOURCE_NAMES = [
      'foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0',
      'foundation-model/anthropic.claude-haiku-5-5',
      'foundation-model/anthropic.claude-opus-4-8',
      'foundation-model/anthropic.claude-opus-5',
      'foundation-model/anthropic.claude-opus-5-5',
      'foundation-model/anthropic.claude-sonnet-4-6',
      'inference-profile/us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'inference-profile/us.anthropic.claude-haiku-5-5',
      'inference-profile/us.anthropic.claude-opus-4-8',
      'inference-profile/us.anthropic.claude-opus-5',
      'inference-profile/us.anthropic.claude-opus-5-5',
      'inference-profile/us.anthropic.claude-sonnet-4-6',
    ];

    // Audit actual policy documents, including overflow, rather than cdk-nag
    // metadata whose finding patterns also name foundation-model resources.
    const policies = {
      ...template.findResources('AWS::IAM::Policy'),
      ...template.findResources('AWS::IAM::ManagedPolicy'),
    };
    const serialized = JSON.stringify(Object.values(policies).map(policy => policy.Properties.PolicyDocument));
    const found = [...new Set(
      serialized.match(/(?:foundation-model|inference-profile)\/[^"]+/g) ?? [],
    )].sort();
    expect(found).toEqual(EXPECTED_BEDROCK_RESOURCE_NAMES);

    // Sanity: the set is derived from the shared model list, so a model added to
    // DEFAULT_BEDROCK_MODEL_IDS without updating this baseline fails loudly here
    // rather than silently widening the "identical" claim.
    expect(found).toHaveLength(DEFAULT_BEDROCK_MODEL_IDS.length * 2);

    // And the auxiliary-model env var is still the `us.` profile it always was.
    const runtimes = template.findResources('AWS::BedrockAgentCore::Runtime');
    const envVars = (Object.values(runtimes)[0] as {
      Properties?: { EnvironmentVariables?: Record<string, unknown> };
    }).Properties?.EnvironmentVariables ?? {};
    expect(envVars.ANTHROPIC_DEFAULT_HAIKU_MODEL)
      .toBe('us.anthropic.claude-haiku-5-5');
    expect(DEFAULT_BEDROCK_GEO_REGION).toBe('us');
  });

  /**
   * The point of the key: a non-`us` deploy must be reachable from context
   * alone, with no construct edit. Parameterized over the geographies with a
   * distinct ARN shape from the default, `global` included — `global.` was the
   * specific case verified live (its profile ARN is regional + account-qualified,
   * identical in shape to `us.`), and is what #747 will flip the default to.
   */
  describe.each(['global', 'eu', 'apac'])('bedrockGeoRegion=%s', (geo) => {
    let geoTemplate: Template;

    beforeAll(() => {
      const app = new App({ context: { [BEDROCK_GEO_REGION_CONTEXT_KEY]: geo } });
      const stack = new AgentStack(app, `GeoAgentStack${geo.replace('-', '')}`, {
        env: { account: '123456789012', region: 'us-east-1' },
      });
      geoTemplate = Template.fromStack(stack);
    });

    test('injects BOTH models into the runtime env at this geography', () => {
      // The headline fix, and it had no guard: deleting the ANTHROPIC_MODEL line from
      // the runtime env survived the whole suite. The stack previously injected only
      // the auxiliary model, so the main one fell through to a Python literal a
      // geography change does not touch — grants moved, the agent did not, and every
      // task with no per-repo override failed at turn 0 with AccessDenied.
      //
      // Asserted per geography rather than once, because the failure only appears
      // when the two disagree.
      const runtimes = geoTemplate.findResources('AWS::BedrockAgentCore::Runtime');
      const envs = Object.values(runtimes).map(
        (r) => (r as { Properties?: { EnvironmentVariables?: Record<string, string> } })
          .Properties?.EnvironmentVariables ?? {},
      );
      expect(envs.length).toBeGreaterThan(0);
      for (const env of envs) {
        expect(env.ANTHROPIC_MODEL).toBe(`${geo}.anthropic.claude-opus-5-5`);
        expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL)
          .toBe(`${geo}.anthropic.claude-haiku-5-5`);
      }
    });

    test('re-prefixes every inference-profile ARN and drops the us. ones', () => {
      const serialized = JSON.stringify(geoTemplate.findResources('AWS::IAM::Policy'));
      for (const modelId of DEFAULT_BEDROCK_MODEL_IDS) {
        expect(serialized).toContain(`inference-profile/${geo}.${modelId}`);
        // The default geography must be GONE, not merely joined — a grant left
        // on `us.` while the agent calls `global.` is an AccessDenied at turn 0.
        expect(serialized).not.toContain(`inference-profile/us.${modelId}`);
        // The foundation-model half is already geo-agnostic (region: '*'), so it
        // is unchanged — and must NOT pick up a geo prefix.
        expect(serialized).toContain(`foundation-model/${modelId}`);
        expect(serialized).not.toContain(`foundation-model/${geo}.${modelId}`);
      }
      // Still per-model scoped; the geo knob must never become a wildcard.
      // Scoped to the bedrock:InvokeModel* statements — the stack legitimately
      // holds Resource:'*' elsewhere (ec2/route53resolver describes have no
      // resource-level scoping), so a blanket scan would assert nothing here.
      const bedrockStatements: unknown[] = [];
      for (const p of Object.values(geoTemplate.findResources('AWS::IAM::Policy'))) {
        for (const s of (p.Properties?.PolicyDocument?.Statement ?? []) as Array<{ Action?: unknown; Resource?: unknown }>) {
          const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
          if (actions.some((a) => typeof a === 'string' && a.startsWith('bedrock:InvokeModel'))) {
            bedrockStatements.push(s.Resource);
          }
        }
      }
      expect(bedrockStatements.length).toBeGreaterThan(0);
      expect(bedrockStatements).not.toContain('*');
      expect(JSON.stringify(bedrockStatements)).not.toContain('"*"');
    });

    test('derives the auxiliary Haiku model prefix from the same key', () => {
      // Without this the main model routes through `geo` while WebFetch's Haiku
      // sub-calls still ask for `us.` — a grant/env split that only shows up as a
      // mid-task failure on the auxiliary path.
      const runtimes = geoTemplate.findResources('AWS::BedrockAgentCore::Runtime');
      for (const rt of Object.values(runtimes)) {
        const envVars = (rt as { Properties?: { EnvironmentVariables?: Record<string, unknown> } })
          .Properties?.EnvironmentVariables ?? {};
        expect(envVars.ANTHROPIC_DEFAULT_HAIKU_MODEL)
          .toBe(`${geo}.anthropic.claude-haiku-5-5`);
      }
    });
  });

  test('an unknown bedrockGeoRegion fails at synth, not at turn 0', () => {
    // Synth-time because the value feeds grantInvoke's ARN construction: a
    // CloudFormation parameter would resolve after synth and force the grant back
    // to Resource: '*'. A typo must therefore fail here, loudly.
    const app = new App({ context: { [BEDROCK_GEO_REGION_CONTEXT_KEY]: 'usa' } });
    expect(() => new AgentStack(app, 'BadGeoAgentStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    })).toThrow(/must be one of/);
  });

  test('outputs ApiUrl', () => {
    template.hasOutput('ApiUrl', {
      Description: 'URL of the Task API',
    });
  });

  test('outputs UserPoolId', () => {
    template.hasOutput('UserPoolId', {
      Description: 'Cognito User Pool ID',
    });
  });

  test('outputs AppClientId', () => {
    template.hasOutput('AppClientId', {
      Description: 'Cognito App Client ID',
    });
  });

  test('creates REST API', () => {
    template.resourceCountIs('AWS::ApiGateway::RestApi', 1);
  });

  test('creates Cognito User Pool', () => {
    template.resourceCountIs('AWS::Cognito::UserPool', 1);
  });

  test('the Cognito routes of Slack, Linear and Jira are behind the authorizer of TaskApi, the only Cognito authorizer of the root stack', () => {
    const authorizers = Object.keys(template.findResources('AWS::ApiGateway::Authorizer', { Properties: { Type: 'COGNITO_USER_POOLS' } }));
    expect(authorizers).toEqual([expect.stringMatching(/^TaskApiAuthorizer/)]);
    const routes = Object.entries(template.findResources('AWS::ApiGateway::Method'))
      .filter(([logicalId]) => /^TaskApi(slacklinkPOST|linearlinkPOST|linearworkspacesslugDELETE|jiralinkPOST)/.test(logicalId));
    expect(routes).toHaveLength(4);
    for (const [, route] of routes) expect(route.Properties.AuthorizerId).toEqual({ Ref: authorizers[0] });
  });

  test('sets 90-day retention on runtime log groups', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: Match.stringLikeRegexp('APPLICATION_LOGS'),
      RetentionInDays: 90,
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: Match.stringLikeRegexp('USAGE_LOGS'),
      RetentionInDays: 90,
    });
  });

  test('creates a VPC for the agent runtime', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
  });

  test('creates a VPC flow log', () => {
    template.hasResourceProperties('AWS::EC2::FlowLog', {
      TrafficType: 'ALL',
    });
  });

  test('creates DNS Firewall domain lists', () => {
    template.resourceCountIs('AWS::Route53Resolver::FirewallDomainList', 3);
  });

  test('creates DNS Firewall rule group', () => {
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      Name: 'agent-egress-policy',
    });
  });

  test('DNS Firewall logs a name off the allowlist, and the allowlist names the hosts of the deployed trackers', () => {
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      FirewallRules: Match.arrayWith([Match.objectLike({ Action: 'ALERT', Priority: 300, BlockResponse: Match.absent() })]),
    });
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'blueprint-additional',
      Domains: ['api.linear.app', 'api.atlassian.com', '*.webtrigger.atlassian.app'],
    });
  });

  test('creates DNS Firewall rule group association', () => {
    template.resourceCountIs('AWS::Route53Resolver::FirewallRuleGroupAssociation', 1);
  });

  test('creates DNS query logging config', () => {
    template.resourceCountIs('AWS::Route53Resolver::ResolverQueryLoggingConfig', 1);
  });

  test('configures DNS Firewall fail-open via custom resource', () => {
    const customs = template.findResources('Custom::AWS');
    const firewallConfigs = Object.values(customs).filter(r => {
      const create = r.Properties?.Create;
      const joined = JSON.stringify(create);
      return joined.includes('updateFirewallConfig') && joined.includes('ENABLED');
    });
    expect(firewallConfigs.length).toBe(1);
  });

  test('creates WAFv2 Web ACL for the API', () => {
    template.resourceCountIs('AWS::WAFv2::WebACL', 1);
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL',
    });
  });

  test('associates WAF with the API Gateway stage', () => {
    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
  });

  test('creates Bedrock model invocation logging via custom resource', () => {
    const customs = template.findResources('Custom::AWS');
    const loggingConfigs = Object.values(customs).filter(r => {
      const create = r.Properties?.Create;
      const joined = JSON.stringify(create);
      return joined.includes('putModelInvocationLoggingConfiguration');
    });
    expect(loggingConfigs.length).toBe(1);
  });

  test('model invocation logging does NOT send an empty largeDataDeliveryS3Config', () => {
    // Regression guard: sending largeDataDeliveryS3Config with an empty
    // bucketName fails client-side validation ("valid min length: 3"), and with
    // a catch-all ignoreErrorCodesMatching that failure silently leaves logging
    // DISABLED — so Bedrock records no requestMetadata. The field is optional;
    // omit it entirely. Assert it never reappears with an empty bucket.
    const customs = template.findResources('Custom::AWS');
    const logging = Object.values(customs).find(r =>
      JSON.stringify(r.Properties?.Create).includes('putModelInvocationLoggingConfiguration'),
    );
    expect(logging).toBeDefined();
    for (const phase of ['Create', 'Update'] as const) {
      const body = JSON.stringify(logging!.Properties?.[phase] ?? '');
      // Either absent, or — if ever re-added — must carry a real bucket name.
      expect(body).not.toContain('largeDataDeliveryS3Config');
    }
  });

  test('model invocation logging ignores only transient errors, not client-side validation', () => {
    // A catch-all '.*' would also swallow the empty-bucket ValidationException
    // above, hiding a deploy-time misconfiguration as silently-absent logging.
    const customs = template.findResources('Custom::AWS');
    const logging = Object.values(customs).find(r =>
      JSON.stringify(r.Properties?.Create).includes('putModelInvocationLoggingConfiguration'),
    );
    const create = JSON.stringify(logging!.Properties?.Create ?? '');
    expect(create).not.toContain('".*"');
    expect(create).toContain('ThrottlingException');
  });

  test('model invocation logging custom resource can iam:PassRole the logging role', () => {
    // PutModelInvocationLoggingConfiguration passes BedrockLoggingRole to the
    // Bedrock service, so the custom resource's role needs iam:PassRole on it.
    // Without this the API call fails at deploy (was previously masked by the
    // empty-bucket validation error). Assert the policy grants PassRole.
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'iam:PassRole',
            Effect: 'Allow',
          }),
        ]),
      },
    });
  });

  test('enables session storage with persistent filesystem', () => {
    template.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      FilesystemConfigurations: [
        {
          SessionStorage: {
            MountPath: '/mnt/workspace',
          },
        },
      ],
    });
  });

  test('sets cache env vars on runtime (persistent mount + local for flock)', () => {
    template.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      EnvironmentVariables: Match.objectLike({
        // Local disk — tools use flock()
        MISE_DATA_DIR: '/tmp/mise-data',
        UV_CACHE_DIR: '/tmp/uv-cache',
        // Persistent mount — no flock()
        CLAUDE_CONFIG_DIR: '/mnt/workspace/.claude-config',
        npm_config_cache: '/mnt/workspace/.npm-cache',
      }),
    });
  });

  test('creates AgentCore Memory resource', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::Memory', 1);
  });

  test('the orchestration reconciler can reach BOTH surfaces\' credentials registries', () => {
    // It picks the feedback surface from each orchestration's own recorded
    // channel, so a registry it can't read means that surface's orchestrations
    // silently lose their panel + reactions.
    const fns = template.findResources('AWS::Lambda::Function');
    const reconciler = Object.entries(fns).find(([id]) => id.startsWith('OrchestrationReconciler'));
    expect(reconciler).toBeDefined();
    const vars = (reconciler![1] as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } })
      .Properties?.Environment?.Variables ?? {};
    expect(vars.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();
    expect(vars.JIRA_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();
  });

  test('the iteration heartbeat can reach BOTH surfaces and refresh Jira OAuth', () => {
    const fns = template.findResources('AWS::Lambda::Function');
    const heartbeat = Object.entries(fns).find(([id]) => id.startsWith('IterationHeartbeat'));
    expect(heartbeat).toBeDefined();
    const vars = (heartbeat![1] as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } })
      .Properties?.Environment?.Variables ?? {};
    expect(vars.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();
    expect(vars.JIRA_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();

    const policies = template.findResources('AWS::IAM::Policy');
    const heartbeatPolicies = Object.entries(policies)
      .filter(([logicalId]) => logicalId.startsWith('IterationHeartbeat'));
    const asJson = JSON.stringify(heartbeatPolicies.map(([, policy]) => policy));
    expect(asJson).toContain('bgagent-jira-oauth-*');
    expect(asJson).toContain('secretsmanager:GetSecretValue');
    expect(asJson).toContain('secretsmanager:PutSecretValue');
  });

  test('the orchestration reconciler cannot read S3 objects at all', () => {
    // The trace/artifacts bucket holds full agent trajectories under
    // traces/<user_id>/ — tool input and output, authorized per-user by the presign
    // handler. The reconciler works entirely from task records and the orchestration
    // table, so it needs no object read anywhere; asserting the absence keeps a
    // component that handles no user identity out of that blast radius, and makes a
    // future grant a deliberate, visible choice.
    //
    // Absence rather than a scoped grant is the stronger claim, and the safer one:
    // S3 does not normalize keys, so `artifacts/../traces/u/x` is a literal key that
    // an `artifacts/*` resource matches by string prefix.
    const policies = template.findResources('AWS::IAM::Policy');
    const reconciler = Object.entries(policies).filter(([id]) => id.startsWith('OrchestrationReconciler'));
    // The reconciler DOES have policies (table + invoke + guardrail grants), so an
    // empty set here would mean the id filter broke, not that the grant is gone.
    expect(reconciler.length).toBeGreaterThan(0);

    const objectStatements: string[] = [];
    for (const [, policy] of reconciler) {
      const doc = (policy as { Properties: { PolicyDocument: { Statement: Array<Record<string, unknown>> } } })
        .Properties.PolicyDocument.Statement;
      for (const stmt of doc) {
        const actions = JSON.stringify(stmt.Action ?? '');
        if (!/s3:(Get|Put|Delete)Object/.test(actions)) continue;
        objectStatements.push(JSON.stringify(stmt));
      }
    }
    expect(objectStatements).toEqual([]);
  });

  test('only the per-task SessionRole can write the trace bucket, and its access-logging exception says so', () => {
    // The AwsSolutions-S1 exception on this bucket argues from who can write it. cdk-nag copies the reason into the
    // template and the NagReport, where a reviewer reads it as evidence. It has to name the role that holds the grant.
    const [, bucket] = Object.entries(template.findResources('AWS::S3::Bucket'))
      .find(([id]) => id.startsWith('TraceArtifactsBucket'))!;
    // In the root template a statement names the bucket by its logical id, in a
    // nested one by the parameter that passes it in. Both contain the construct id.
    const reaches = (resource: unknown) => resource === '*' || JSON.stringify(resource).includes('TraceArtifactsBucket');
    // Nested stacks have roles of their own, and CDK moves the statements of a large role into a managed policy.
    // The bucket policy admits one more principal, CDK's auto-delete provider (see trace-artifacts-bucket.ts).
    const writers = ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy']
      .flatMap(type => [template, ...nestedStacks.map(nested => nested.template)].flatMap(t => Object.entries(t.findResources(type))))
      .filter(([, policy]) => (policy.Properties.PolicyDocument.Statement as Array<{ Effect: string; Action: string | string[]; Resource: unknown }>)
        .some(stmt => stmt.Effect === 'Allow' && /"s3:(Put|Delete|\*)/.test(JSON.stringify(stmt.Action)) && reaches(stmt.Resource)))
      .map(([policyId]) => policyId);
    expect(writers).toEqual([expect.stringMatching(/^AgentSessionRole/)]);

    const s1 = (bucket.Metadata.cdk_nag.rules_to_suppress as Array<{ id: string; reason: string; is_reason_encoded?: boolean }>)
      .find(rule => rule.id === 'AwsSolutions-S1')!;
    // cdk-nag stores a reason base64-encoded when it holds a character above
    // U+00FF (here the em dash).
    const reason = s1.is_reason_encoded ? Buffer.from(s1.reason, 'base64').toString('utf8') : s1.reason;
    expect(reason).toContain('SessionRole');
  });

  test('no hard-coded log-delivery logical ids or names anywhere in the stack', () => {
    // The template must not carry values recorded from one account's live stack.
    //
    // These resources are created and named by the AgentCore Runtime. An earlier
    // version overrode their logical ids from a table keyed by STACK NAME, holding
    // ids read off one deployed stack — but stack name is not a proxy for deployed
    // state. Two accounts running a stack of the same name had diverged, so the
    // table was right for one and actively caused the rename on the other, which is
    // fatal: a DeliverySource is unique per (resource ARN, log type) account-wide,
    // the runtime ARN survives a rename, so CloudFormation's create-before-delete
    // collides with the live source and the whole update rolls back.
    //
    // There is no set of literals that serves every account, so the fix is to hold
    // none. Asserted on the source because the failure mode is a value being
    // reintroduced, not a synth-visible shape.
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../src/stacks/agent.ts'), 'utf8',
    );

    // No table, no lookup, no per-stack keying, and no flag to gate any of it.
    expect(src).not.toContain('PINNED_LOG_DELIVERY_BY_STACK');
    expect(src).not.toContain('pinnedLogDeliveryStack');
    expect(src).not.toContain('overrideLogicalId');

    // No captured logical id or account-unique Name, in any of their shapes.
    expect(src).not.toMatch(/RuntimeCDKSource/);
    expect(src).not.toMatch(/cdk-(application|usage)logs-source-/);
    expect(src).not.toMatch(/cdk-cwl-Dest/);
  });

  test('log delivery is left to the library, so every account synthesizes the same ids', () => {
    // The point of holding no ids: what lands in the template comes from the
    // library, so the same code produces the same ids in every account. A stack
    // already on the library's naming sees no change at all.
    const sources = template.findResources('AWS::Logs::DeliverySource');
    const ids = Object.keys(sources);
    expect(ids).toHaveLength(2);

    for (const id of ids) {
      // Library-generated, not ours: no self-chosen prefix and no stack name baked
      // in. A stack name in a logical id is the signature of the old table.
      expect(id).not.toContain('backgroundagentdev');
      expect(id).not.toContain('AgentRuntimeApplication');
      // Deliberately the library's CURRENT id shape, so this assertion doubles as a
      // canary: the next time the AgentCore library renames these resources, this
      // fails here rather than in a deploy. Read the failure as an operational
      // warning, not a string mismatch — every already-deployed stack will try to
      // rename its DeliverySource on the next update, and a renamed source collides
      // with the live one on the unchanged runtime ARN and rolls the stack back.
      // Update the regex, and add the new shape to the migration note in
      // docs/design/OBSERVABILITY.md ("AgentCore log delivery") so operators can
      // tell which side of the rename their stack is on.
      expect(id).toMatch(/^Runtime(Application|Usage)LogsDeliverySource[0-9A-F]{8}$/);
    }

    // Both log types are wired, so "no pin" cannot mean "no delivery".
    const logTypes = Object.values(sources)
      .map((r) => (r as { Properties?: { LogType?: string } }).Properties?.LogType)
      .sort();
    expect(logTypes).toEqual(['APPLICATION_LOGS', 'USAGE_LOGS']);
  });

  test('the fan-out consumer can reach BOTH surfaces\' credentials registries', () => {
    // The construct takes any list of trackers, so dropping one
    // from the stack wiring disables that surface's final-status comment with no
    // synth error and no test failure elsewhere — a silent capability loss. Pin
    // both env vars so the omission fails here instead.
    const fns = template.findResources('AWS::Lambda::Function');
    const fanout = Object.entries(fns).find(([id]) => id.startsWith('FanOutConsumer'));
    expect(fanout).toBeDefined();
    const vars = (fanout![1] as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } })
      .Properties?.Environment?.Variables ?? {};
    expect(vars.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();
    expect(vars.JIRA_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();
  });

  test('the fan-out consumer is granted read on BOTH surfaces\' OAuth secret prefixes', () => {
    // The registry table alone is not enough to post a comment — the dispatcher
    // also needs the per-workspace OAuth secret.
    //
    // Scoped to the FanOutConsumer's OWN policy, deliberately. Grepping every
    // synthesized policy for these ARN patterns passes even when the fan-out's
    // grant is dropped, because the orchestrator and the webhook processors hold
    // the same prefixes — the assertion then proves nothing about this consumer.
    const policies = template.findResources('AWS::IAM::Policy');
    const fanoutPolicies = Object.entries(policies)
      .filter(([logicalId]) => logicalId.startsWith('FanOutConsumer'));
    expect(fanoutPolicies.length).toBeGreaterThan(0);
    const asJson = JSON.stringify(fanoutPolicies.map(([, p]) => p));
    expect(asJson).toContain('bgagent-linear-oauth-*');
    expect(asJson).toContain('bgagent-jira-oauth-*');
  });

  test('the orchestrator and the screenshot processor can reach BOTH surfaces\' credentials registries', () => {
    // Neither wiring fails synthesis when it is dropped: the orchestrator then loses the
    // queued notice on that surface, the screenshot processor the preview on its issues.
    const fns = Object.entries(template.findResources('AWS::Lambda::Function'));
    for (const prefix of ['TaskOrchestratorOrchestratorFn', 'GitHubScreenshotIntegrationWebhookProcessorFn']) {
      const vars = fns.find(([id]) => id.startsWith(prefix))?.[1].Properties.Environment.Variables ?? {};
      expect([prefix, vars.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME, vars.JIRA_WORKSPACE_REGISTRY_TABLE_NAME])
        .toEqual([prefix, expect.anything(), expect.anything()]);
    }
    // The processor finds the reply of an iteration through each tracker's task-table index.
    const processorPolicies = JSON.stringify(Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.startsWith('GitHubScreenshotIntegrationWebhookProcessorFn')));
    expect(processorPolicies).toContain('/index/LinearIssueIndex');
    expect(processorPolicies).toContain('/index/JiraIssueIndex');
  });

  test('only these functions can store a rotated OAuth token of a tracker', () => {
    // The write on a tracker's OAuth secrets is one argument of grantFeedback: a function that
    // gains or loses it shows here.
    const writers = (secrets: string) => [...new Set(
      ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy']
        .flatMap(type => [template, ...nestedStacks.map(nested => nested.template)].flatMap(each => Object.entries(each.findResources(type))))
        .filter(([, policy]) => policy.Properties.PolicyDocument.Statement.some((statement: { Action: string | string[]; Resource: unknown }) =>
          [statement.Action].flat().includes('secretsmanager:PutSecretValue') && JSON.stringify(statement.Resource).includes(secrets)))
        .map(([id]) => id.replace(/ServiceRole(DefaultPolicy|OverflowPolicy\d+)[0-9A-F]{8}$/, '')),
    )].sort();

    expect(writers(':secret:bgagent-linear-oauth-*')).toEqual([
      'FanOutConsumerFanOutFn', 'GitHubScreenshotIntegrationWebhookProcessorFn', 'LinearIntegrationWebhookProcessorFn',
      'TaskOrchestratorOrchestratorFn',
    ]);
    expect(writers(':secret:bgagent-jira-oauth-*')).toEqual([
      'FanOutConsumerFanOutFn', 'GitHubScreenshotIntegrationWebhookProcessorFn', 'IterationHeartbeatSweepFn',
      'JiraIntegrationWebhookProcessorFn', 'OrchestrationReconcilerReconcilerFn', 'StrandedOrchestrationReconcilerReconcilerFn',
      'TaskOrchestratorOrchestratorFn',
    ]);
  });

  test('only the functions that resolve a Linear token without the write on its secret are told not to refresh it', () => {
    // grantFeedback sets the variable where it leaves the write out, and Linear's resolver reads it:
    // none of the four holders of the write in the test above is among these.
    const told = Object.fromEntries([template, ...nestedStacks.map(nested => nested.template)]
      .flatMap(each => Object.entries(each.findResources('AWS::Lambda::Function')))
      .map(([id, fn]) => [id.replace(/[0-9A-F]{8}$/, ''), fn.Properties.Environment?.Variables?.LINEAR_OAUTH_REFRESH])
      .filter(([, refresh]) => refresh !== undefined));

    expect(told).toEqual({
      IterationHeartbeatSweepFn: 'off', OrchestrationReconcilerReconcilerFn: 'off', StrandedOrchestrationReconcilerReconcilerFn: 'off',
    });
  });

  test('the stranded-orchestration sweep gets the registries its panel refresh needs', () => {
    // It shares refreshPanelAndSettle with the live reconciler; without a
    // registry that feedback no-ops and a recovered epic's panel stays stale.
    const fns = template.findResources('AWS::Lambda::Function');
    const sweep = Object.entries(fns).find(([id]) => id.startsWith('StrandedOrchestrationReconciler'));
    expect(sweep).toBeDefined();
    const vars = (sweep![1] as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } })
      .Properties?.Environment?.Variables ?? {};
    expect(vars.LINEAR_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();
    expect(vars.JIRA_WORKSPACE_REGISTRY_TABLE_NAME).toBeDefined();
  });

  test('every function that reads the per-user concurrency cap gets the one the orchestrator admits against', () => {
    // The stack declares the cap once. A construct it does not pass the cap to falls
    // back to a default of its own, and that shows only on the day the stack's value
    // changes: the orchestrator then admits against one number while the admission-queue
    // pickup and the task API count against another.
    // The scheduled jobs, the pickup among them, are in a nested stack with a template of its own.
    const functions = {
      ...template.findResources('AWS::Lambda::Function'),
      ...concurrencyMaintenance.findResources('AWS::Lambda::Function'),
    };
    const caps = Object.entries(functions)
      .map(([id, fn]) => [id, fn.Properties.Environment?.Variables?.MAX_CONCURRENT_TASKS_PER_USER] as const)
      .filter(([, cap]) => cap !== undefined);
    const admissionCap = caps.find(([id]) => id.startsWith('TaskOrchestratorOrchestratorFn'))?.[1];

    expect(admissionCap).toBeDefined();
    expect(caps.filter(([, cap]) => cap !== admissionCap)).toEqual([]);
    // The functions this is here for. One that stops carrying the variable, or that
    // moves into another nested stack (whose template then has to be read here as
    // well), would otherwise drop out of the comparison above without being noticed.
    expect(caps.map(([id]) => id)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^TaskApiGetTaskFn/),
      expect.stringMatching(/^TaskApiConfirmUploadsFn/),
      expect.stringMatching(/^AdmissionQueuePickupPickupFn/),
    ]));
  });

  test('creates a log group for model invocation logs', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/aws/bedrock/model-invocation-logs/TestAgentStack',
      RetentionInDays: 90,
    });
  });

  test('creates an IAM role for Bedrock logging', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Principal: Match.objectLike({
              Service: 'bedrock.amazonaws.com',
            }),
          }),
        ]),
      }),
    });
  });

  test('grants orchestrator Lambda memory read and write permissions', () => {
    // The orchestrator needs RetrieveMemoryRecords (read during hydration)
    // and CreateEvent (write fallback episodes during finalization)
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith([
              'bedrock-agentcore:RetrieveMemoryRecords',
            ]),
            Effect: 'Allow',
          }),
        ]),
      },
      Roles: Match.arrayWith([
        Match.objectLike({
          Ref: Match.stringLikeRegexp('TaskOrchestrator'),
        }),
      ]),
    });
  });

  test('the runtime role may write AgentCore Memory events and holds none of the memory\'s read actions', () => {
    // The agent records events; the orchestrator, above, is the reader.
    expect(memoryActions(template, 'RuntimeExecutionRole')).toEqual(['bedrock-agentcore:CreateEvent']);
  });

  test('provisions a single OperationalAlerts SNS topic + CMK and exports its ARN (#629)', () => {
    // One stack-wide topic, not per-consumer — every DLQ-depth alarm
    // shares one subscription surface.
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasResourceProperties('AWS::SNS::Topic', {
      KmsMasterKeyId: Match.anyValue(),
    });
    template.hasOutput('OperationalAlertsTopicArn', {
      Description: Match.stringLikeRegexp('#629'),
    });
  });

  test('allows regional CloudWatch alarms to publish to the exported alerts topic (#925)', () => {
    const topicRef = template.toJSON().Outputs.OperationalAlertsTopicArn.Value;
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      Topics: [topicRef],
      PolicyDocument: {
        Statement: Match.arrayWith([{
          Sid: 'AllowCloudWatchAlarmsPublish',
          Effect: 'Allow',
          Principal: { Service: 'cloudwatch.amazonaws.com' },
          Action: 'sns:Publish',
          Resource: topicRef,
          Condition: {
            StringEquals: { 'aws:SourceAccount': '123456789012' },
            ArnLike: {
              'aws:SourceArn': {
                'Fn::Join': ['', [
                  'arn:', { Ref: 'AWS::Partition' },
                  ':cloudwatch:us-east-1:123456789012:alarm:*',
                ]],
              },
            },
          },
        }]),
      },
    });
  });

  test('wires all four DLQ-depth alarms to the alerts topic (#629)', () => {
    // FanOut, ApprovalMetricsPublisher, screenshot processor and orchestration reconciler DLQ alarms
    // must each carry an AlarmActions entry — otherwise a
    // poison-pill pile-up stays silent (the whole point of #629).
    const alarms = [template, ...nestedStacks.map(nested => nested.template)]
      .flatMap(t => Object.values(t.findResources('AWS::CloudWatch::Alarm')));
    const dlqAlarmsWithActions = alarms.filter((r: any) => {
      const dims: Array<{ Name: string }> = r.Properties?.Dimensions ?? [];
      const isSqsDepth =
        r.Properties?.Namespace === 'AWS/SQS' &&
        r.Properties?.MetricName === 'ApproximateNumberOfMessagesVisible' &&
        dims.some((d) => d.Name === 'QueueName');
      const hasActions =
        Array.isArray(r.Properties?.AlarmActions) && r.Properties.AlarmActions.length > 0;
      return isSqsDepth && hasActions;
    });
    expect(dlqAlarmsWithActions).toHaveLength(4);
    // Each action must reference the operational-alerts topic.
    for (const alarm of dlqAlarmsWithActions) {
      expect(JSON.stringify((alarm as any).Properties.AlarmActions)).toContain('OperationalAlerts');
    }

    // The reconciler's alarm is in the maintenance stack, so its queue is the value that the
    // root passes for the parameter the dimension names.
    const queueDepth = { Namespace: 'AWS/SQS', MetricName: 'ApproximateNumberOfMessagesVisible' };
    concurrencyMaintenance.hasResourceProperties('AWS::CloudWatch::Alarm', {
      ...queueDepth,
      Dimensions: [{ Name: 'QueueName' }],
      Statistic: 'Maximum',
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
    const [reconcilerAlarm] = Object.values(concurrencyMaintenance.findResources('AWS::CloudWatch::Alarm', { Properties: queueDepth }));
    const { parameters } = nestedStacks.find(nested => nested.path === 'TestAgentStack/ConcurrencyMaintenance')!;
    expect(parameters[reconcilerAlarm.Properties.Dimensions[0].Value.Ref])
      .toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^OrchestrationReconcilerReconcilerDlq/), 'QueueName'] });
  });

  test('wires the 80/100 budget alarms to the alerts topic (#471)', () => {
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    const budgetAlarms = Object.values(alarms).filter((r: any) =>
      r.Properties?.Namespace === 'ABCA/Budgets'
      && r.Properties?.MetricName === 'BudgetThresholdCrossed');
    expect(budgetAlarms).toHaveLength(2);
    for (const alarm of budgetAlarms) {
      expect(JSON.stringify((alarm as any).Properties.AlarmActions)).toContain('OperationalAlerts');
    }
  });

  test('alarms on the first failed webhook screening call and notifies the alerts topic (#794)', () => {
    const screeningFailed = { Namespace: 'ABCA/Webhooks', MetricName: 'WebhookScreeningFailed' };
    // In the maintenance stack, not the root stack: the widest inline deployment
    // has no root-stack resource to spare under the 490-resource budget.
    template.resourcePropertiesCountIs('AWS::CloudWatch::Alarm', screeningFailed, 0);
    concurrencyMaintenance.resourcePropertiesCountIs('AWS::CloudWatch::Alarm', screeningFailed, 1);
    concurrencyMaintenance.hasResourceProperties('AWS::CloudWatch::Alarm', {
      ...screeningFailed,
      // The total is the metric without dimensions; with one, the alarm would read a per-source metric.
      Dimensions: Match.absent(),
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
    const [alarm] = Object.values(concurrencyMaintenance.findResources('AWS::CloudWatch::Alarm', { Properties: screeningFailed }));
    expect(alarm.Properties.AlarmActions).toHaveLength(1);
    const nested = Object.entries(template.findResources('AWS::CloudFormation::Stack'))
      .find(([id]) => id.startsWith('ConcurrencyMaintenanceNestedStack'))![1];
    expect(nested.Properties.Parameters[alarm.Properties.AlarmActions[0].Ref])
      .toEqual(template.toJSON().Outputs.OperationalAlertsTopicArn.Value);
  });

  test('notifies the alerts topic from every CloudWatch alarm of the root stack and of each nested stack (#686)', () => {
    const topicRef = template.toJSON().Outputs.OperationalAlertsTopicArn.Value;
    const alarms = (t: Template, toRootValue = (action: { Ref: string }): unknown => action) =>
      Object.entries(t.findResources('AWS::CloudWatch::Alarm'))
        .map(([id, alarm]) => ({ id, actions: (alarm.Properties.AlarmActions ?? []).map(toRootValue) }));
    const notifiesTopic = expect.objectContaining({ actions: expect.arrayContaining([topicRef]) });
    expect({
      root: alarms(template),
      // A nested template refers to the topic by a stack parameter, so its actions are read as the values the root passes.
      ...Object.fromEntries(nestedStacks.map(nested =>
        [nested.path, alarms(nested.template, action => nested.parameters[action.Ref])])),
    }).toEqual({
      'root': Array(9).fill(notifiesTopic),
      'TestAgentStack/AgentRegistryStack': [],
      'TestAgentStack/RegistryApi': [],
      'TestAgentStack/ConcurrencyMaintenance': Array(3).fill(notifiesTopic),
    });
  });

  test('does NOT subscribe an email when no alertEmail context is set (#629)', () => {
    // The default deploy ships the topic with no confirmed target;
    // operators subscribe Slack / PagerDuty / email themselves.
    template.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  test('every GUARDRAIL_VERSION is the one published version of the input guardrail, which is retained (#1079)', () => {
    const versions = template.findResources('AWS::Bedrock::GuardrailVersion');
    expect(Object.values(versions)).toEqual([expect.objectContaining({ DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' })]);
    const published = { 'Fn::GetAtt': [Object.keys(versions)[0], 'Version'] };
    // A nested template would name the version by a stack parameter: read the value the root passes.
    const pinned = [{ template, parameters: {} as Record<string, unknown> }, ...nestedStacks].flatMap(stack =>
      Object.values(stack.template.findResources('AWS::Lambda::Function'))
        .map(fn => fn.Properties.Environment?.Variables?.GUARDRAIL_VERSION)
        .filter(value => value !== undefined)
        .map(value => stack.parameters[value.Ref] ?? value));
    expect(pinned.length).toBeGreaterThan(0);
    // The guardrail's own Version attribute is DRAFT, which follows every edit instead of pinning one.
    expect(pinned).toEqual(pinned.map(() => published));

    // The version is named after the guardrail as CloudFormation receives it. The tests of
    // publishGuardrailVersion() cover a guardrail that is changed after its version was
    // published; this pins the name itself.
    const [guardrail] = Object.values(template.findResources('AWS::Bedrock::Guardrail'));
    const { Tags: _tags, ...properties } = guardrail.Properties;
    const [[versionId, version]] = Object.entries(versions);
    const hash = createHash('sha256').update(JSON.stringify([properties, version.Properties.Description])).digest('hex');
    // The whole id: the guardrail's construct id, the hash, and the eight characters the CDK appends.
    expect(versionId).toMatch(new RegExp(`^InputGuardrailVersion${hash.slice(0, 16)}[0-9A-F]{8}$`));
  });
});

describe('publishGuardrailVersion (#1079)', () => {
  interface Change { inFront?: boolean; tag?: boolean; inputStrength?: bedrock.ContentFilterStrength; description?: string }

  // TEST-CONVENTION EXEMPTION (cdk/AGENTS.md "synth once in beforeAll"): each case
  // compares two syntheses, and the stack holds one guardrail.
  /** Logical id of the version published for a guardrail in a new stack. */
  function versionId(change: Change = {}): string {
    const stack = new Stack(new App(), 'Stack');
    if (change.inFront) new sqs.Queue(stack, 'InFront');
    const guardrail = new bedrock.Guardrail(stack, 'InputGuardrail', {
      guardrailName: 'input',
      contentFilters: [{
        type: bedrock.ContentFilterType.PROMPT_ATTACK,
        inputStrength: change.inputStrength ?? bedrock.ContentFilterStrength.MEDIUM,
        outputStrength: bedrock.ContentFilterStrength.NONE,
      }],
    });
    // Tags.of() would set the tag at synthesis, after the version got its name: set it on the resource now.
    if (change.tag) guardrail.node.children.find(child => child instanceof CfnGuardrail)!.cdkTagManager.setTag('github:sha', 'abc');
    publishGuardrailVersion(guardrail, change.description ?? 'Initial version');
    const ids = Object.keys(Template.fromStack(stack).findResources('AWS::Bedrock::GuardrailVersion'));
    expect(ids).toHaveLength(1);
    return ids[0];
  }

  // Two syntheses in one process differ in their token numbers, as two deploys do.
  test.each<[string, Change]>([
    ['in a second synthesis of the same tree', {}],
    ['with a construct in front of the guardrail', { inFront: true }],
    ['with a tag on the guardrail', { tag: true }],
  ])('names the version the same %s', (_case, change) => {
    expect(versionId(change)).toBe(versionId());
  });

  test.each<[string, Change]>([
    ['the configuration of the guardrail', { inputStrength: bedrock.ContentFilterStrength.HIGH }],
    ['the description of the version', { description: 'Second version' }],
  ])('names the version anew when %s changes', (_case, change) => {
    expect(versionId(change)).not.toBe(versionId());
  });

  test('fails the synthesis when the guardrail changes after its version was published', () => {
    const stack = new Stack(new App(), 'Stack');
    const guardrail = new bedrock.Guardrail(stack, 'InputGuardrail', { guardrailName: 'input' });
    publishGuardrailVersion(guardrail, 'Initial version');
    guardrail.addContentFilter({
      type: bedrock.ContentFilterType.PROMPT_ATTACK,
      inputStrength: bedrock.ContentFilterStrength.MEDIUM,
      outputStrength: bedrock.ContentFilterStrength.NONE,
    });
    expect(() => Template.fromStack(stack)).toThrow('it was changed after publishGuardrailVersion()');
  });

  const contentFilter = (type: bedrock.ContentFilterType): bedrock.ContentFilter => ({
    type,
    inputStrength: bedrock.ContentFilterStrength.MEDIUM,
    outputStrength: bedrock.ContentFilterStrength.NONE,
  });
  const topic = (name: string) => bedrock.Topic.custom({ name, definition: `Advice on ${name}.`, examples: [`What should I do about ${name}?`] });
  const piiFilter = (type: bedrock.PIIType): bedrock.PIIFilter => ({ type, action: bedrock.GuardrailAction.BLOCK });
  const regexFilter = (name: string): bedrock.RegexFilter => ({ name, pattern: `${name}-[0-9]+`, action: bedrock.GuardrailAction.BLOCK });
  const groundingFilter = (type: bedrock.ContextualGroundingFilterType): bedrock.ContextualGroundingFilter => ({ type, threshold: 0.5 });
  const guardrailProfile = (geography: string) => `arn:aws:bedrock:us-east-1:123456789012:guardrail-profile/${geography}.guardrail.v1:0`;

  // The alpha construct keeps its first rendering of a policy that is not empty, and the
  // function renders the guardrail at the call. Of the changes below, only the first two
  // still show in the rendered properties after that: the function finds the others in the
  // members that the construct renders those properties from.
  test.each<[string, Omit<bedrock.GuardrailProps, 'guardrailName'>, (guardrail: bedrock.Guardrail) => unknown]>([
    [
      'has a property of its resource overridden',
      {},
      guardrail => guardrail.node.children.find(child => child instanceof CfnGuardrail)!.addPropertyOverride('BlockedInputMessaging', 'No.'),
    ],
    [
      'gets a second content filter',
      { contentFilters: [contentFilter(bedrock.ContentFilterType.PROMPT_ATTACK)] },
      guardrail => guardrail.addContentFilter(contentFilter(bedrock.ContentFilterType.HATE)),
    ],
    [
      'gets a second denied topic',
      { deniedTopics: [topic('investments')] },
      guardrail => guardrail.addDeniedTopicFilter(topic('medication')),
    ],
    [
      'gets a second PII filter',
      { piiFilters: [piiFilter(bedrock.GeneralPIIType.ADDRESS)] },
      guardrail => guardrail.addPIIFilter(piiFilter(bedrock.GeneralPIIType.EMAIL)),
    ],
    [
      'gets a second regex filter',
      { regexFilters: [regexFilter('ticket')] },
      guardrail => guardrail.addRegexFilter(regexFilter('invoice')),
    ],
    [
      'gets a second word filter',
      { wordFilters: [{ text: 'first' }] },
      guardrail => guardrail.addWordFilter({ text: 'second' }),
    ],
    [
      // The library has one managed word list, and accepts it twice.
      'gets a second managed word list',
      { managedWordListFilters: [{ type: bedrock.ManagedWordFilterType.PROFANITY }] },
      guardrail => guardrail.addManagedWordListFilter({ type: bedrock.ManagedWordFilterType.PROFANITY }),
    ],
    [
      'gets a second contextual grounding filter',
      { contextualGroundingFilters: [groundingFilter(bedrock.ContextualGroundingFilterType.GROUNDING)] },
      guardrail => guardrail.addContextualGroundingFilter(groundingFilter(bedrock.ContextualGroundingFilterType.RELEVANCE)),
    ],
    // Words and managed word lists share a policy, as regex and PII filters do. Once the
    // policy is rendered, the empty list of the pair is kept as well.
    [
      'gets its first word filter beside a managed word list',
      { managedWordListFilters: [{ type: bedrock.ManagedWordFilterType.PROFANITY }] },
      guardrail => guardrail.addWordFilter({ text: 'first' }),
    ],
    [
      'gets its first managed word list beside a word filter',
      { wordFilters: [{ text: 'first' }] },
      guardrail => guardrail.addManagedWordListFilter({ type: bedrock.ManagedWordFilterType.PROFANITY }),
    ],
    [
      'gets its first regex filter beside a PII filter',
      { piiFilters: [piiFilter(bedrock.GeneralPIIType.ADDRESS)] },
      guardrail => guardrail.addRegexFilter(regexFilter('ticket')),
    ],
    [
      'gets its first PII filter beside a regex filter',
      { regexFilters: [regexFilter('ticket')] },
      guardrail => guardrail.addPIIFilter(piiFilter(bedrock.GeneralPIIType.ADDRESS)),
    ],
    // No method of the construct makes the changes below: they are written to the object
    // that the caller passed in, or to a member that TypeScript declares readonly.
    [
      'has one of its filters changed in place',
      { wordFilters: [{ text: 'first' }] },
      guardrail => Object.assign(guardrail.wordFilters[0], { text: 'other' }),
    ],
    [
      'has the type of its PII filter changed in place',
      { piiFilters: [piiFilter(bedrock.GeneralPIIType.ADDRESS)] },
      guardrail => Object.assign(guardrail.piiFilters[0], { type: bedrock.GeneralPIIType.EMAIL }),
    ],
    [
      'has its cross-Region profile changed in place',
      { crossRegionConfig: { guardrailProfileArn: guardrailProfile('us') } },
      guardrail => Object.assign(guardrail.crossRegionConfig!, { guardrailProfileArn: guardrailProfile('eu') }),
    ],
    [
      'has its list of content filters replaced',
      { contentFilters: [contentFilter(bedrock.ContentFilterType.PROMPT_ATTACK)] },
      guardrail => Object.assign(guardrail, { contentFilters: [contentFilter(bedrock.ContentFilterType.HATE)] }),
    ],
    [
      'has the tier of its content filters changed',
      { contentFilters: [contentFilter(bedrock.ContentFilterType.PROMPT_ATTACK)] },
      guardrail => Object.assign(guardrail, { contentFiltersTierConfig: bedrock.TierConfig.STANDARD }),
    ],
    [
      'has the tier of its denied topics changed',
      { deniedTopics: [topic('investments')] },
      guardrail => Object.assign(guardrail, { topicsTierConfig: bedrock.TierConfig.STANDARD }),
    ],
  ])('fails the synthesis when the guardrail %s after its version was published', (_case, configured, change) => {
    const stack = new Stack(new App(), 'Stack');
    const guardrail = new bedrock.Guardrail(stack, 'InputGuardrail', { guardrailName: 'input', ...configured });
    publishGuardrailVersion(guardrail, 'Initial version');
    change(guardrail);
    expect(() => Template.fromStack(stack)).toThrow('it was changed after publishGuardrailVersion()');
  });

  // The function compares the ten members that the alpha library renders the guardrail's
  // properties from. A later version of the library that renders from one more can keep its
  // first rendering of that one as well, and no test above would fail. This one fails when
  // the new member is a list, or is read by a `generateCfn...` method as these ten are: name
  // it in `sources` of the function, give it a row in the table above, and add it here.
  test('knows the members that the alpha construct renders the properties from', () => {
    const guardrail = new bedrock.Guardrail(new Stack(new App(), 'Stack'), 'InputGuardrail', { guardrailName: 'input' });
    const members = new Set<string>();
    // What its `generateCfn...` methods read. The exported class is the one that its decorator
    // returns, so the methods are further up. In their text, `this.generateCfn...` is a call
    // of another of them, and no member.
    for (let proto = Object.getPrototypeOf(guardrail); proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const method of Object.getOwnPropertyNames(proto).filter(name => name.startsWith('generateCfn'))) {
        for (const [, member] of String(proto[method]).matchAll(/\bthis\.(?!generateCfn)(\w+)/g)) members.add(member);
      }
    }
    // And every list that the construct holds, whichever way a later version renders it.
    for (const [member, value] of Object.entries(guardrail)) if (Array.isArray(value)) members.add(member);
    expect([...members].sort()).toEqual([
      'contentFilters', 'contentFiltersTierConfig', 'contextualGroundingFilters', 'crossRegionConfig', 'deniedTopics',
      'managedWordListFilters', 'piiFilters', 'regexFilters', 'topicsTierConfig', 'wordFilters',
    ]);
  });
});

/**
 * The platform naming a model for ITSELF that the deploy does not grant.
 *
 * Every other boundary is guarded — `repo onboard --model` rejects an ungranted per-repo
 * pin, workflow admission rejects an ungranted pinned workflow model — but the stack
 * injects `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_HAIKU_MODEL` from constants that are
 * independent of `bedrockModels`, so a narrowing override made the two disagree with
 * nothing to catch it. Verified before fixing: `-c
 * bedrockModels='["anthropic.claude-sonnet-4-6"]'` synthesized clean while granting only
 * Sonnet and injecting `global.anthropic.claude-opus-5-5`.
 */
describe('AgentStack platform-default / grant-list coherence', () => {
  const synth = (bedrockModels?: string[]) => () => {
    const app = new App({ context: bedrockModels ? { bedrockModels } : {} });
    const stack = new AgentStack(app, 'TestAgentStackDefaults', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    Template.fromStack(stack);
  };

  test('fails at synth when the override omits the main platform default', () => {
    const t = synth(['anthropic.claude-sonnet-4-6']);
    expect(t).toThrow(/omits the platform default model/);
    // Names every missing default, not just the first one found.
    expect(t).toThrow(/anthropic\.claude-opus-5-5/);
    expect(t).toThrow(/claude-haiku-5-5/);
    // And says WHY, because the override looks self-consistent on its own.
    expect(t).toThrow(/told to invoke them regardless/);
  });

  test('fails when only the AUXILIARY default is omitted', () => {
    // The easy one to miss: adding a model while dropping Haiku breaks only the
    // auxiliary path (WebFetch summarisation), which no task-level failure names.
    expect(synth(['anthropic.claude-opus-5-5', 'anthropic.claude-sonnet-4-6']))
      .toThrow(/claude-haiku-5-5/);
  });

  test('accepts an override that keeps both defaults', () => {
    expect(synth([
      'anthropic.claude-opus-5-5',
      'anthropic.claude-haiku-5-5',
      'anthropic.claude-sonnet-4-6',
    ])).not.toThrow();
  });

  test('accepts the default path, which passes no override at all', () => {
    expect(synth()).not.toThrow();
  });
});

describe('AgentStack with the ECS substrate gate (--context compute_type=ecs)', () => {
  let template: Template;

  beforeAll(() => {
    // Selecting ECS provisions the Fargate backend and emits ComputeSubstrate=ecs.
    const app = new App({ context: { compute_types: 'ecs' } });
    const stack = new AgentStack(app, 'TestAgentStackEcs', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
  });

  test('provisions an ECS cluster + both Fargate task definitions (build + planning)', () => {
    template.resourceCountIs('AWS::ECS::Cluster', 1);
    // Two task defs — the 16 GB build def and the 8 GB read-only planning def
    // (a read-only workflow runs on the smaller one). See
    // docs/design/ECS_RIGHTSIZED_PLANNING.md.
    template.resourceCountIs('AWS::ECS::TaskDefinition', 2);
  });

  test('outputs ComputeSubstrate=ecs so the CLI allows compute_type=ecs onboarding', () => {
    template.hasOutput('ComputeSubstrate', { Value: 'ecs' });
  });

  test('both ECS task definitions receive the same approval table as AgentCore', () => {
    const approvalId = Object.keys(template.findResources('AWS::DynamoDB::Table'))
      .find(id => id.startsWith('TaskApprovalsTable'));
    expect(approvalId).toBeDefined();
    const approvalTable = { Ref: approvalId };
    const definitions = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
    expect(definitions).toHaveLength(2);
    for (const definition of definitions) {
      expect(definition.Properties.ContainerDefinitions[0].Environment).toContainEqual({
        Name: 'TASK_APPROVALS_TABLE_NAME',
        Value: approvalTable,
      });
    }
  });

  test('the orchestrator gets the PLANNING task-def ARN, not just the build one', () => {
    // Without this env var the ECS strategy's `readOnly &&
    // ECS_PLANNING_TASK_DEFINITION_ARN` guard is always falsy, so the planning
    // def would be synthesized, billed for, and never receive a workflow — the
    // feature inert while looking present in the template.
    //
    // This has to be asserted at the STACK level. The strategy's own unit tests
    // set the env var by hand to exercise the routing branch, so they pass
    // whether or not anything in the stack actually supplies it; only synth can
    // tell us the wiring exists. Both ARNs are asserted together because the bug
    // this pins is one being present without the other.
    const envs = Object.values(
      template.findResources('AWS::Lambda::Function'),
    ).map(fn => fn.Properties?.Environment?.Variables ?? {});
    const orchestrator = envs.filter(e => 'ECS_TASK_DEFINITION_ARN' in e);
    expect(orchestrator).toHaveLength(1);
    expect(orchestrator[0]).toHaveProperty('ECS_PLANNING_TASK_DEFINITION_ARN');
    // ...and the two must be DIFFERENT task defs, or read-only workflows are
    // silently running on the build box anyway.
    expect(orchestrator[0].ECS_PLANNING_TASK_DEFINITION_ARN)
      .not.toEqual(orchestrator[0].ECS_TASK_DEFINITION_ARN);
  });

  test('build-task sizing is reachable from deploy context, not only from the construct', () => {
    // The construct's default is deliberately modest so an adopter who changes
    // nothing does not pay for the Fargate ceiling. That is only defensible if a
    // heavy monorepo can RAISE it without editing the construct — and `taskSizing`
    // had no caller at all, so the ceiling was unreachable by any supported route.
    // This asserts the whole path: context -> resolver -> construct -> template.
    const app = new App({
      context: {
        compute_types: 'ecs',
        ecsBuildTaskCpu: '16384',
        ecsBuildTaskMemoryMiB: '122880',
        ecsBuildTaskEphemeralStorageGiB: '100',
      },
    });
    const sized = Template.fromStack(new AgentStack(app, 'SizedEcsStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
    sized.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '16384',
      Memory: '122880',
      EphemeralStorage: { SizeInGiB: 100 },
    });
  });

  test('the DEFAULT ECS build task stays modest', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '4096',
      Memory: '16384',
    });
  });

  test('both ECS task definitions name the nudges table, so a nudge reaches an ECS agent', () => {
    // Without NUDGES_TABLE_NAME the agent's nudge reader switches itself off:
    // `bgagent nudge` answers 202, the row is written, and nothing reads it.
    const nudgesTable = Object.keys(template.findResources('AWS::DynamoDB::Table'))
      .find(id => id.startsWith('TaskNudgesTable'));
    expect(nudgesTable).toBeDefined();
    const definitions = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
    expect(definitions).toHaveLength(2);
    for (const definition of definitions) {
      expect(definition.Properties.ContainerDefinitions[0].Environment).toContainEqual({
        Name: 'NUDGES_TABLE_NAME',
        Value: { Ref: nudgesTable },
      });
    }
    // The agent reads the table with the per-task SessionRole, as it does the
    // other task tables: the task role itself gets no statement on it.
    const rolesGrantedTheTable = Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([, policy]) => JSON.stringify(policy).includes(nudgesTable!))
      .map(([id]) => id.replace(/DefaultPolicy.*$/, ''));
    expect(rolesGrantedTheTable).toContain('AgentSessionRole');
    expect(rolesGrantedTheTable).not.toContain('EcsAgentClusterTaskRole');
  });

  test('the ECS task role may write AgentCore Memory events and holds none of the memory\'s read actions', () => {
    expect(memoryActions(template, 'EcsAgentClusterTaskRole')).toEqual(['bedrock-agentcore:CreateEvent']);
  });
});

describe('AgentStack with the Lambda MicroVMs substrate gate (--context compute_type=lambda-microvm)', () => {
  const BASE_IMAGE_ARN = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1';

  let template: Template;
  let childTemplate: Template;

  function expectChildReference(value: unknown, resourceType: string, attribute: string, prefix = ''): void {
    const [stackId, outputPath] = (value as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'];
    expect(stackId).toMatch(/^MicrovmNestedStack/);
    expect(outputPath).toMatch(/^Outputs\./);
    const childOutput = childTemplate.toJSON().Outputs[outputPath.slice('Outputs.'.length)];
    const ids = Object.keys(childTemplate.findResources(resourceType)).filter(id => id.startsWith(prefix));
    expect(ids.length).toBeGreaterThan(0);
    expect(childOutput.Value).toEqual({ 'Fn::GetAtt': [expect.stringMatching(new RegExp(`^(${ids.join('|')})$`)), attribute] });
  }

  function orchestratorEnvironment(): Record<string, unknown> {
    return Object.entries(template.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.includes('TaskOrchestratorOrchestratorFn'))![1]
      .Properties.Environment.Variables;
  }

  function imageResources(): unknown[] {
    const arn = orchestratorEnvironment().MICROVM_IMAGE_IDENTIFIER;
    return [arn, { 'Fn::Join': ['', [arn, ':*']] }];
  }

  beforeAll(() => {
    // Gate ON *and* an image configured — the steady state. The intermediate
    // "gate on, no image yet" state is covered in the construct test; here the
    // point is the stack-level wiring (env vars + IAM + outputs) that only
    // exists once an image identifier is available.
    const app = new App({
      context: {
        compute_types: 'lambda-microvm',
        microvm_nested_stack: true,
        microvm_base_image_arn: BASE_IMAGE_ARN,
        microvm_base_image_version: '1',
        microvm_artifact_sha256: 'a'.repeat(64),
        microvm_managed_image_version: '7.0',
      },
    });
    const stack = new AgentStack(app, 'TestAgentStackMicrovm', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
    childTemplate = Template.fromStack(stack.node.findChild('Microvm') as lambdaMicrovmCompute.LambdaMicrovmStack);
  });

  test('defaults to a child stack for the MicroVM image and both egress network connectors', () => {
    template.resourceCountIs('AWS::Lambda::MicrovmImage', 0);
    template.resourceCountIs('AWS::Lambda::NetworkConnector', 0);
    childTemplate.resourceCountIs('AWS::Lambda::MicrovmImage', 1);
    // Runtime (443) + build-time (443 + 80, for apt-get) — see ADR-021's
    // build-time-egress security-table row.
    childTemplate.resourceCountIs('AWS::Lambda::NetworkConnector', 2);
  });

  test('creates no CloudWatch alarm in the child stack, which the test of the alerts topic does not read (#686)', () => {
    // An alarm added there has to be passed to operationalAlerts.addAlarmActions in stacks/agent.ts, and its action checked here.
    childTemplate.resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  test('does NOT provision the ECS substrate (the gates are mutually exclusive)', () => {
    template.resourceCountIs('AWS::ECS::Cluster', 0);
    template.resourceCountIs('AWS::ECS::TaskDefinition', 0);
  });

  test('outputs ComputeSubstrate=lambda-microvm so the CLI allows that onboarding', () => {
    template.hasOutput('ComputeSubstrate', { Value: 'lambda-microvm' });
  });

  test('outputs everything the packaging script needs to find (no predictable physical names)', () => {
    for (const output of [
      'MicrovmArtifactBucketName',
      'MicrovmArtifactObjectKey',
      'MicrovmArtifactBaseObjectKey',
      'MicrovmBuildRoleArn',
      'MicrovmExecutionRoleArn',
      'MicrovmEgressConnectorArns',
      // The script passes THIS one to create-microvm-image: the runtime
      // connector is 443-only and the Dockerfile's apt-get needs port 80.
      'MicrovmBuildEgressConnectorArns',
      'MicrovmLogGroupName',
    ]) {
      template.hasOutput(output, {});
    }
  });

  test('forwards the uploaded artifact digest into the image URI and outputs', () => {
    const key = `microvm-images/agent-artifact-${'a'.repeat(64)}.zip`;
    template.hasOutput('MicrovmArtifactObjectKey', { Value: key });
    template.hasOutput('MicrovmArtifactBaseObjectKey', { Value: 'microvm-images/agent-artifact.zip' });
    const image = Object.values(childTemplate.findResources('AWS::Lambda::MicrovmImage'))[0]!;
    expect(JSON.stringify(image.Properties.CodeArtifact.Uri)).toContain(key);
  });

  test('the build and runtime egress connector outputs are DIFFERENT connectors', () => {
    const outputs = template.toJSON().Outputs as Record<string, { Value: unknown }>;
    expect(JSON.stringify(outputs.MicrovmEgressConnectorArns.Value))
      .not.toEqual(JSON.stringify(outputs.MicrovmBuildEgressConnectorArns.Value));
  });

  test('injects the MICROVM_* env vars the strategy reads, including explicit NO_INGRESS', () => {
    const fns = template.findResources('AWS::Lambda::Function');
    const [, orchestrator] = Object.entries(fns)
      .find(([id]) => id.includes('TaskOrchestratorOrchestratorFn'))!;
    const env = orchestrator.Properties.Environment.Variables as Record<string, unknown>;

    expect(Object.keys(env).filter(k => k.startsWith('MICROVM_')).sort()).toEqual([
      'MICROVM_APPROVAL_SUSPEND_ENABLED',
      'MICROVM_APPROVAL_SUSPEND_PARAMETER_NAME',
      'MICROVM_EGRESS_CONNECTOR_ARNS',
      'MICROVM_EXECUTION_ROLE_ARN',
      'MICROVM_IMAGE_IDENTIFIER',
      'MICROVM_IMAGE_VERSION',
      'MICROVM_INGRESS_CONNECTOR_ARNS',
      'MICROVM_PAYLOAD_BUCKET',
    ]);
    // A runtime pin leaves the child-owned managed image in place.
    expect(env.MICROVM_IMAGE_VERSION).toBe('7.0');
    expect(env.MICROVM_APPROVAL_SUSPEND_ENABLED).toBe('false');
    // Ingress is NOT empty and NOT omitted: RunMicrovm attaches a PUBLIC
    // HTTP_INGRESS connector (with a public endpoint) when the field is absent,
    // so "no inbound" is an explicit control on every launch.
    expect(JSON.stringify(env.MICROVM_INGRESS_CONNECTOR_ARNS)).toContain('NO_INGRESS');
    expect(JSON.stringify(env.MICROVM_INGRESS_CONNECTOR_ARNS)).not.toContain('HTTP_INGRESS');
  });

  test('MICROVM_IMAGE_IDENTIFIER is the image ARN, not a bare name', () => {
    // RunMicrovm rejects a bare name ("Malformed ARN - doesn't start with
    // 'arn:'"), so the identifier the orchestrator receives must be the same ARN
    // the lifecycle IAM grant is scoped to.
    const fns = template.findResources('AWS::Lambda::Function');
    const [, orchestrator] = Object.entries(fns)
      .find(([id]) => id.includes('TaskOrchestratorOrchestratorFn'))!;
    const env = orchestrator.Properties.Environment.Variables as Record<string, unknown>;
    expectChildReference(env.MICROVM_IMAGE_IDENTIFIER, 'AWS::Lambda::MicrovmImage', 'ImageArn');
  });

  test('grants the orchestrator its launch, state, cleanup and image-capability actions, image-scoped', () => {
    const policies = Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.includes('TaskOrchestrator'));
    const statements = policies.flatMap(([, p]) => p.Properties.PolicyDocument.Statement as Array<{
      Sid?: string;
      Action: string | string[];
      Resource: unknown;
    }>);

    const lifecycle = statements.find(s => s.Sid === 'MicrovmLifecycle')!;
    expect(lifecycle.Action).toEqual([
      'lambda:RunMicrovm',
      'lambda:GetMicrovm',
      'lambda:GetMicrovmImageVersion',
      'lambda:TerminateMicrovm',
      'lambda:SuspendMicrovm',
      'lambda:ResumeMicrovm',
    ]);
    // Every MicroVM lifecycle action authorizes against the *image* resource,
    // which is why "scoped to platform-created images" is achievable at all.
    expect(lifecycle.Resource).toEqual(imageResources());

    // PassNetworkConnector supports no resource-level permissions.
    const pass = statements.find(s => s.Sid === 'MicrovmPassNetworkConnector')!;
    expect(pass.Action).toBe('lambda:PassNetworkConnector');
    expect(pass.Resource).toBe('*');

    // iam:PassRole for the execution role hand-off is scoped to the exact role.
    const passRole = statements.find(s => s.Sid === 'MicrovmPassExecutionRole')!;
    expect(passRole.Action).toBe('iam:PassRole');
  });

  test('grants supervisor sleep/wake without auth-token minting or shell access', () => {
    const rendered = JSON.stringify(template.toJSON());
    expect(rendered).toContain('lambda:SuspendMicrovm');
    expect(rendered).toContain('lambda:ResumeMicrovm');
    expect(rendered).not.toContain('lambda:CreateMicrovmAuthToken');
    expect(rendered).not.toContain('lambda:CreateMicrovmShellAuthToken');
    expect(rendered).not.toContain('lambda:ConnectMicrovm');
  });

  test('orchestrator may upload payloads and delete them at finalize, never read them', () => {
    const policies = Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.includes('TaskOrchestrator'));
    const statements = policies.flatMap(([, p]) => p.Properties.PolicyDocument.Statement as Array<{
      Action: string | string[];
      Resource: unknown;
    }>);
    const payloadStatements = statements.filter(s =>
      JSON.stringify(s.Resource).includes('ComputePayloadBucket'));
    const actions = payloadStatements.flatMap(s => Array.isArray(s.Action) ? s.Action : [s.Action]);
    expect(actions).toContain('s3:PutObject');
    expect(actions.some(action => action.startsWith('s3:DeleteObject'))).toBe(true);
    expect(actions.some(action => action.startsWith('s3:GetObject'))).toBe(false);
  });

  test('cancel Lambda may terminate a MicroVM (and only terminate), image-scoped', () => {
    const policies = Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.includes('CancelTaskFn'));
    const statements = policies.flatMap(([, p]) => p.Properties.PolicyDocument.Statement as Array<{
      Action: string | string[];
      Resource: unknown;
    }>);
    const microvmStatements = statements.filter(s =>
      JSON.stringify(s.Action).includes('Microvm'));

    expect(microvmStatements).toHaveLength(1);
    expect(microvmStatements[0]!.Action).toBe('lambda:TerminateMicrovm');
    // Resolved through the stack's Lazy.string to the actual image resource
    // (TaskApi is built before the MicroVM construct), so the grant names ONE
    // image instead of an account/Region-wide `microvm-image:*`.
    const rendered = JSON.stringify(microvmStatements[0]!.Resource);
    expect(microvmStatements[0]!.Resource).toEqual(imageResources());
    expect(rendered).not.toContain('microvm-image:*');
  });

  test('wires the P2 runtime-parity grants onto the MicroVM execution role', () => {
    // Construct-level scoping is asserted in test/constructs/lambda-microvm-compute
    // test; what only the STACK can get wrong is passing the props at all — a
    // missing `githubTokenSecret` or `agentMemory` here synthesizes cleanly and
    // fails at run time (no clone / silently-dropped memory writes).
    const policies = JSON.stringify(
      Object.entries(template.findResources('AWS::IAM::Policy'))
        .filter(([id]) => id.includes('LambdaMicrovmComputeExecutionRole')),
    );
    // The platform GitHub PAT secret, by reference to the real stack secret.
    expect(policies).toContain('secretsmanager:GetSecretValue');
    expect(policies).toContain('GitHubTokenSecret');
    // AgentCore Memory, write only, so cross-task learning persists on this substrate.
    expect(memoryActions(template, 'LambdaMicrovmComputeExecutionRole')).toEqual(['bedrock-agentcore:CreateEvent']);
    // Bedrock, scoped to the shared model list rather than a wildcard.
    expect(policies).toContain('bedrock:InvokeModel');
    expect(policies).toContain('inference-profile/us.anthropic.claude-opus-4-8');
    // Tenant data stays on the SessionRole: no direct DynamoDB, ever.
    expect(policies).not.toContain('dynamodb:');
    expect(policies).toContain('sts:TagSession');
  });

  test('grants the MicroVM execution role writes on the SAME log group platform_config names', () => {
    // ADR-021 P2-F4, and a stack-level property by construction: the construct can
    // only grant against the log group the stack hands it, and the orchestrator can
    // only deliver the name the stack puts in `agentPlatformConfig`. If those two
    // ever came from different objects the deploy would still succeed and every
    // per-task log line would AccessDenied — which is exactly what the live P2 run
    // hit. So this asserts they are the SAME logical resource.
    const policies = JSON.stringify(
      Object.entries(template.findResources('AWS::IAM::Policy'))
        .filter(([id]) => id.includes('LambdaMicrovmComputeExecutionRole')),
    );
    expect(policies).toContain('logs:CreateLogStream');
    expect(policies).toMatch(/MicrovmComputeMicrovmLogGroup/);

    // ...and the orchestrator delivers that group's NAME as LOG_GROUP_NAME.
    const orchestrator = Object.entries(template.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.includes('TaskOrchestratorOrchestratorFn'))!;
    const logGroupEnv = JSON.stringify(
      orchestrator[1].Properties.Environment.Variables.LOG_GROUP_NAME,
    );
    expect(logGroupEnv).toMatch(/MicrovmComputeMicrovmLogGroup/);
  });

  test('MicroVM resources carry the backend cost-allocation tag', () => {
    childTemplate.hasResourceProperties('AWS::Lambda::MicrovmImage', {
      Tags: Match.arrayWith([{ Key: 'abca:compute-backend', Value: 'lambda-microvm' }]),
    });
    childTemplate.hasResourceProperties('AWS::Lambda::NetworkConnector', {
      Tags: Match.arrayWith([{ Key: 'abca:compute-backend', Value: 'lambda-microvm' }]),
    });
  });

  describe('Region gate', () => {
    // TEST-CONVENTION EXEMPTION (cdk/AGENTS.md "synth once in beforeAll"): the
    // failure case asserts the STACK CONSTRUCTOR throws, so there is no template
    // to cache. It is also cheap — the gate runs inside the MicroVM construct
    // before any resource is created, and no `Template.fromStack()` is called.
    // The success case (escape hatch) does need a template, so it is cached here.
    let overriddenTemplate: Template;

    beforeAll(() => {
      const app = new App({
        context: {
          compute_types: 'lambda-microvm',
          microvm_nested_stack: true,
          microvm_region_override: true,
          // eu-central-1 has no AWS Agent Registry; the deployment-profile
          // check would otherwise reject the legacy default first (ADR-024).
          enableAgentRegistry: false,
          microvm_base_image_arn: BASE_IMAGE_ARN,
          microvm_base_image_version: '1',
          microvm_artifact_sha256: 'a'.repeat(64),
        },
      });
      const stack = new AgentStack(app, 'TestAgentStackMicrovmOverride', {
        env: { account: '123456789012', region: 'eu-central-1' },
      });
      Template.fromStack(stack);
      overriddenTemplate = Template.fromStack(stack.node.findChild('Microvm') as lambdaMicrovmCompute.LambdaMicrovmStack);
    });

    test('fails synth when the stack Region has no Lambda MicroVMs', () => {
      const app = new App({ context: { compute_types: 'lambda-microvm', microvm_nested_stack: true, enableAgentRegistry: false } });
      expect(() => new AgentStack(app, 'TestAgentStackMicrovmBadRegion', {
        env: { account: '123456789012', region: 'eu-central-1' },
      })).toThrow(/AWS Lambda MicroVMs are not available in eu-central-1/);
    });

    test('the microvm_region_override context flag unblocks an unsupported Region', () => {
      overriddenTemplate.resourceCountIs('AWS::Lambda::MicrovmImage', 1);
    });
  });
});

describe('AgentStack default (agentcore) deploy — MicroVM substrate absent', () => {
  let template: Template;

  beforeAll(() => {
    const app = new App();
    const stack = new AgentStack(app, 'TestAgentStackNoMicrovm', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
  });

  test('synthesizes no MicroVM resources', () => {
    template.resourceCountIs('AWS::Lambda::MicrovmImage', 0);
    template.resourceCountIs('AWS::Lambda::NetworkConnector', 0);
  });

  test('injects no MICROVM_* env vars', () => {
    const fns = Object.values(template.findResources('AWS::Lambda::Function'));
    for (const fn of fns) {
      const env = (fn.Properties.Environment?.Variables ?? {}) as Record<string, unknown>;
      expect(Object.keys(env).filter(k => k.startsWith('MICROVM_'))).toEqual([]);
    }
  });

  test('grants no MicroVM IAM actions anywhere', () => {
    // Scoped to policy documents rather than the whole template: cdk-nag
    // suppression *reasons* legitimately mention the actions in prose.
    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap(p => p.Properties.PolicyDocument.Statement as Array<{ Action: string | string[] }>);
    const actions = statements.flatMap(s => Array.isArray(s.Action) ? s.Action : [s.Action]);
    expect(actions.filter(a => a.includes('Microvm'))).toEqual([]);
  });
});

describe('AgentStack with the MicroVM gate on but no image configured (first deploy)', () => {
  let template: Template;
  let childTemplate: Template;

  beforeAll(() => {
    // The bootstrap state: substrate provisioned so the artifact bucket exists,
    // but no image yet. Exercises the false branch of the shared
    // `isLambdaMicrovmImageConfigured` predicate that gates BOTH the
    // orchestrator's MICROVM_* wiring and the cancel Lambda's grant.
    const app = new App({ context: { compute_types: 'lambda-microvm', microvm_nested_stack: true } });
    const stack = new AgentStack(app, 'TestAgentStackMicrovmNoImage', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
    childTemplate = Template.fromStack(stack.node.findChild('Microvm') as lambdaMicrovmCompute.LambdaMicrovmStack);
  });

  test('provisions the substrate (buckets, roles, both connectors) but no image', () => {
    template.resourceCountIs('AWS::Lambda::NetworkConnector', 0);
    childTemplate.resourceCountIs('AWS::Lambda::NetworkConnector', 2);
    childTemplate.resourceCountIs('AWS::Lambda::MicrovmImage', 0);
    template.resourceCountIs('AWS::Lambda::MicrovmImage', 0);
    template.hasOutput('MicrovmArtifactBucketName', {});
    // The build-time connector output is what the packaging script reads next, so
    // it must exist in exactly this pre-image state.
    template.hasOutput('MicrovmBuildEgressConnectorArns', {});
  });

  test('grants no MicroVM IAM actions at all — nothing to run or cancel yet', () => {
    // Notably this also proves the stack never resolves the image-ARN Lazy in
    // this state: doing so would throw "accessed before LambdaMicrovmCompute was
    // created"-class errors rather than synthesize.
    const actions = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap(p => p.Properties.PolicyDocument.Statement as Array<{ Action: string | string[] }>)
      .flatMap(s => Array.isArray(s.Action) ? s.Action : [s.Action]);
    expect(actions.filter(a => a.includes('Microvm'))).toEqual([]);
  });

  test('injects no MICROVM_* env vars (the strategy fails fast with its own remedy)', () => {
    const fns = Object.values(template.findResources('AWS::Lambda::Function'));
    const keys = fns.flatMap(fn =>
      Object.keys((fn.Properties.Environment?.Variables ?? {}) as Record<string, unknown>));
    expect(keys.filter(k => k.startsWith('MICROVM_'))).toEqual([]);
  });
});

describe.each([false, 'false'])('AgentStack MicroVM flat-layout escape hatch (%s)', microvmNested => {
  let template: Template;

  beforeAll(() => {
    const app = new App({
      context: {
        compute_type: 'lambda-microvm',
        microvm_nested_stack: microvmNested,
        microvm_base_image_arn: 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1',
        microvm_base_image_version: '1',
        microvm_artifact_sha256: 'a'.repeat(64),
      },
    });
    template = Template.fromStack(new AgentStack(app, 'FlatMicrovmStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
  });

  test('preserves flat resource identities when nesting is explicitly disabled', () => {
    template.resourceCountIs('AWS::Lambda::MicrovmImage', 1);
    template.resourceCountIs('AWS::Lambda::NetworkConnector', 2);
    expect(Object.keys(template.findResources('AWS::Lambda::MicrovmImage'))[0])
      .toMatch(/^LambdaMicrovmComputeImage/);
    expect(Object.keys(template.findResources('AWS::CloudFormation::Stack')))
      .not.toEqual(expect.arrayContaining([expect.stringMatching(/^MicrovmNestedStack/)]));
    const roles = Object.entries(template.findResources('AWS::IAM::Role'))
      .filter(([id]) => id.startsWith('LambdaMicrovmCompute'));
    expect(roles).toHaveLength(3);
    for (const [, role] of roles) expect(role.Properties.RoleName).toBeUndefined();
  });
});

describe('AgentStack MicroVM image ARN invariant', () => {
  let synthError: unknown;

  beforeAll(() => {
    // Force the stack-side gate true while the real construct remains in its
    // no-image bootstrap state. This is the only way to exercise the Lazy's
    // defensive invariant without changing production behavior.
    const configuredSpy = jest.spyOn(lambdaMicrovmCompute, 'isLambdaMicrovmImageConfigured')
      .mockReturnValue(true);
    try {
      const app = new App({ context: { compute_types: 'lambda-microvm', microvm_nested_stack: true } });
      const stack = new AgentStack(app, 'TestAgentStackMicrovmInvariant', {
        env: { account: '123456789012', region: 'us-east-1' },
      });
      Template.fromStack(stack);
    } catch (err) {
      synthError = err;
    } finally {
      configuredSpy.mockRestore();
    }
  });

  test('fails synth if a configured deployment has no image ARN', () => {
    expect(synthError).toEqual(expect.objectContaining({
      message: expect.stringContaining(
        'MicroVM image ARN was accessed before LambdaMicrovmCompute was created',
      ),
    }));
  });
});

describe('AgentStack solution attribution (#319): AWS_SDK_UA_APP_ID via stack-level aspect', () => {
  let templates: Template[];

  beforeAll(() => {
    const app = new App();
    const stack = new AgentStack(app, 'UaAgentStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    // Mirror main.ts: the SolutionUaAspect is applied at the stack scope, not
    // inside AgentStack. It must reach every Lambda in the tree — including the
    // ones nested several construct levels deep (integrations, orchestrator),
    // not just functions declared directly under the stack.
    Aspects.of(stack).add(new SolutionUaAspect(buildAppId('UaAgentStack')), {
      priority: AspectPriority.MUTATING,
    });
    templates = [
      Template.fromStack(stack),
      ...stack.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child))
        .map(child => Template.fromStack(child)),
    ];
  });

  // CDK synthesizes its own framework-owned Lambdas that are NOT part of the
  // ABCA solution surface: the S3 auto-delete and VPC default-SG-restriction
  // custom-resource provider handlers (CfnResource-backed, so the aspect's
  // `instanceof lambda.Function` guard cannot visit them), plus the
  // `AWS679f53fac002430cb0da5b7982bd2287…` `cr.AwsCustomResource` singleton
  // (which CDK happens to give the env var today, but whose attribution we do
  // not want to depend on across CDK upgrades). Every framework-owned id is
  // enumerated explicitly, including the registry Provider's framework handlers,
  // so the coverage assertion below cannot silently
  // stop covering an ABCA Lambda by relabelling it as "framework".
  const FRAMEWORK_LAMBDA_ID =
    /^(CustomResourceProviderHandler|CustomS3AutoDeleteObjects|CustomVpcRestrictDefaultSG|AWS679f53fac002430cb0da5b7982bd2287|AgentRegistryProviderframework)/;

  test('every solution Lambda carries AWS_SDK_UA_APP_ID (traverses nested scope)', () => {
    const functions = templates.flatMap(template => Object.entries(template.findResources('AWS::Lambda::Function')));
    const abcaLambdas = functions.filter(
      ([id]) => !FRAMEWORK_LAMBDA_ID.test(id),
    );
    // exact count — update when adding/removing a Lambda construct (#319).
    // A loose `toBeGreaterThan` let a whole integration construct disappear
    // unnoticed; the exact count fails if a Lambda is dropped OR if a new one
    // is added without being attributed below.
    // 47 existing handlers (5 scheduled maintenance jobs nested) + 2 registry
    // provisioning handlers + 4 registry API handlers in nested stacks.
    expect(abcaLambdas.length).toBe(53);
    // Every ABCA-authored Lambda must carry the canonical `#` app-id. Collect
    // any offenders so a failure names the exact logical id(s) that are naked.
    const unattributed = abcaLambdas
      .filter(
        ([, fn]) =>
          fn.Properties?.Environment?.Variables?.AWS_SDK_UA_APP_ID !==
          'uksb-wt64nei4u6#UaAgentStack',
      )
      .map(([id]) => id);
    expect(unattributed).toEqual([]);
  });

  test('nested integration Lambdas (Jira/Slack/Linear) inherit the app-id', () => {
    // The trap: these functions live inside integration constructs several
    // scopes below the stack. The env-var still resolves the canonical `#`
    // form (not the mangled `-` variant).
    const functions = templates.flatMap(template => Object.entries(template.findResources('AWS::Lambda::Function')));
    const nested = functions.filter(([id]) =>
      /Jira|Slack|Linear/.test(id),
    );
    expect(nested.length).toBeGreaterThan(0);
    for (const [, fn] of nested) {
      expect(fn.Properties.Environment?.Variables?.AWS_SDK_UA_APP_ID).toBe('uksb-wt64nei4u6#UaAgentStack');
    }
  });
});

describe('AgentStack tool-gateway gate (ADR-019 P1)', () => {
  test('default (no-gate) synth provisions NO Gateway — synth stays byte-unchanged', () => {
    // The whole ToolGateway construct is context-gated; without the flag the
    // template must contain zero Gateway/GatewayTarget resources so the default
    // deploy is untouched and no new CFN type enters the bootstrap coverage set.
    const app = new App();
    const stack = new AgentStack(app, 'NoGatewayStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::BedrockAgentCore::Gateway', 0);
    template.resourceCountIs('AWS::BedrockAgentCore::GatewayTarget', 0);
  });

  describe('with --context enableToolGateway=true', () => {
    let template: Template;

    beforeAll(() => {
      const app = new App({ context: { enableToolGateway: true } });
      const stack = new AgentStack(app, 'GatewayStack', {
        env: { account: '123456789012', region: 'us-east-1' },
      });
      template = Template.fromStack(stack);
    });

    test('provisions exactly one AWS_IAM Gateway + one Lambda target', () => {
      template.resourceCountIs('AWS::BedrockAgentCore::Gateway', 1);
      template.hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
        AuthorizerType: 'AWS_IAM',
      });
      template.resourceCountIs('AWS::BedrockAgentCore::GatewayTarget', 1);
    });

    test('the AgentCore runtime carries ABCA_TOOL_GATEWAY_URL', () => {
      template.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
        EnvironmentVariables: Match.objectLike({
          ABCA_TOOL_GATEWAY_URL: Match.anyValue(),
        }),
      });
    });
  });

  describe('substrate parity: with BOTH --context enableToolGateway=true AND compute_type=ecs', () => {
    // #641 requires the federated tool to work on BOTH substrates. The
    // AgentCore-runtime wiring is asserted above; without these two the ECS
    // task could ship with no gateway URL and no InvokeGateway grant — the tool
    // silently absent on Fargate while looking present in the AgentCore path.
    // This is the both-substrates acceptance bar the ADR-019 review called out.
    let template: Template;

    beforeAll(() => {
      const app = new App({
        context: { enableToolGateway: true, compute_types: 'ecs' },
      });
      const stack = new AgentStack(app, 'GatewayEcsStack', {
        env: { account: '123456789012', region: 'us-east-1' },
      });
      template = Template.fromStack(stack);
    });

    test('every ECS task definition container carries ABCA_TOOL_GATEWAY_URL', () => {
      // Both the build and planning task defs share the base container env, so
      // each must carry the gateway URL — assert on all of them, not just one.
      const taskDefs = Object.values(
        template.findResources('AWS::ECS::TaskDefinition'),
      );
      expect(taskDefs.length).toBeGreaterThan(0);
      for (const taskDef of taskDefs) {
        const containers = taskDef.Properties?.ContainerDefinitions ?? [];
        const withGatewayUrl = containers.filter(
          (c: { Environment?: { Name: string }[] }) =>
            (c.Environment ?? []).some((e) => e.Name === 'ABCA_TOOL_GATEWAY_URL'),
        );
        expect(withGatewayUrl.length).toBeGreaterThan(0);
      }
    });

    test('the ECS task role is granted bedrock-agentcore:InvokeGateway', () => {
      // Scope the assertion to the ECS TASK role. The AgentCore runtime role is
      // granted the same InvokeGateway action in this very template, so an
      // unscoped `hasResourceProperties` would stay green even if the ECS
      // grant (ecs-agent-cluster.ts:554) were deleted — precisely the
      // cross-substrate regression this test exists to catch. Pin the policy to
      // the EcsAgentCluster TaskRole via its `Roles` attachment.
      template.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: 'bedrock-agentcore:InvokeGateway',
              Effect: 'Allow',
            }),
          ]),
        }),
        Roles: Match.arrayWith([
          Match.objectLike({
            Ref: Match.stringLikeRegexp('EcsAgentClusterTaskRole'),
          }),
        ]),
      });
    });
  });
});

describe('AgentStack Linear identity vault gate (#809)', () => {
  test('default synth omits the vault: no workload identity, no token grant, no agent env', () => {
    const app = new App();
    const stack = new AgentStack(app, 'LinearVaultOffStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    const rendered = JSON.stringify(Template.fromStack(stack).toJSON());
    expect(rendered).not.toContain('Custom::LinearWorkloadIdentity');
    expect(rendered).not.toContain('GetResourceOauth2Token');
    expect(rendered).not.toContain('LINEAR_WORKLOAD_IDENTITY_NAME');
    // The hosted consent page is part of the same gate.
    expect(rendered).not.toContain('LinearVaultConsentPage');
    expect(rendered).not.toContain('LinearVaultConsentUrl');
  });

  test('flag on: agent runtime role gets the token data-plane grant + the agent env is set', () => {
    const app = new App({ context: { enableLinearIdentityVault: true } });
    const stack = new AgentStack(app, 'LinearVaultOnStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    const template = Template.fromStack(stack);
    // The workload identity is provisioned.
    template.resourceCountIs('Custom::LinearWorkloadIdentity', 1);
    // Some role is granted the two token data-plane actions. Asserted on the
    // rendered policies rather than a fixed Action shape: the two actions live in
    // separate statements (they authorize against different resources), and CDK
    // renders a single-action statement as a string, not a one-element array.
    const policyJson = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    expect(policyJson).toContain('bedrock-agentcore:GetWorkloadAccessTokenForUserId');
    expect(policyJson).toContain('bedrock-agentcore:GetResourceOauth2Token');
    // NOT asserted here: that the mint grant covers the workload-identity DIRECTORY,
    // the resource whose omission caused a live AccessDenied. At this level the claim
    // is unfalsifiable — the AgentCore Runtime L2 grants its own role
    // `GetWorkloadAccessToken*` on `workload-identity-directory/default` for reasons
    // unrelated to Linear, so the assertion passes with `grantMintToken`'s directory
    // resource deleted. Verified by deleting it. The falsifiable, per-resource guard
    // lives in linear-identity-vault.test.ts, scoped to one grantee's own policy.
    // The agent runtime carries the vault env so config.py takes the vault path.
    const rendered = JSON.stringify(template.toJSON());
    expect(rendered).toContain('LINEAR_WORKLOAD_IDENTITY_NAME');
    expect(rendered).toContain('abca_linear_oauth');

    // Hosted consent page ships with the gate, and its URL is published so
    // `bgagent linear setup` can read it from the stack. Without the output the CLI
    // has no return URL to register and falls back to the localhost loopback, which
    // is exactly what the hosted page exists to avoid.
    const outputs = template.toJSON().Outputs as Record<string, unknown>;
    expect(Object.keys(outputs)).toContain('LinearVaultConsentUrl');
    // The page ships in a NESTED stack so its ~13 resources do not eat the root's
    // headroom against the 500-per-stack ceiling; the root therefore pays only a
    // single AWS::CloudFormation::Stack for it.
    expect(rendered).not.toContain('Custom::CDKBucketDeployment');
    expect(rendered).toContain('LinearVaultConsentPageStack');
    // The test of the alerts topic (#686) does not read this nested stack. An alarm added there has to be passed to
    // operationalAlerts.addAlarmActions in stacks/agent.ts, and its action checked here.
    Template.fromStack(stack.node.findChild('LinearVaultConsentPageStack') as NestedStack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  test('the workload identity name is STACK-scoped, so two stacks cannot share one', () => {
    // AgentCore workload identity names are unique per account+region; stacks are not.
    // Sharing one is not a benign no-op: the second stack's CreateWorkloadIdentity
    // conflicts, falls back to an update, and that update REPLACES
    // allowedResourceOauth2ReturnUrls — dropping the first stack's consent page from
    // the allowlist, so its consent begins failing. A Delete from either then removes
    // the identity both were using.
    const nameFor = (id: string): string => {
      const app = new App({ context: { enableLinearIdentityVault: true } });
      const rendered = JSON.stringify(Template.fromStack(
        new AgentStack(app, id, { env: { account: '123456789012', region: 'us-east-1' } }),
      ).toJSON());
      const match = /"(abca_linear_oauth[A-Za-z0-9_]*)"/.exec(rendered);
      return match![1];
    };
    const first = nameFor('AlphaAgentStack');
    const second = nameFor('BetaAgentStack');
    expect(first).not.toBe(second);
    expect(first).toContain('AlphaAgentStack');
    // 64 characters is the AgentCore limit; a long stack name must be truncated to
    // fit rather than rejected at deploy time.
    const long = nameFor('AgentStackWithAVeryLongDeliberatelyExcessiveNameForTruncation');
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.startsWith('abca_linear_oauth_')).toBe(true);
  });

  test('the workload identity name can be pinned by context, for an existing deployment', () => {
    // A grant is bound to (workload identity, user id), so renaming the identity
    // orphans every consent already given. An operator already running the vault
    // pins the old name instead of re-consenting every workspace.
    const app = new App({
      context: { enableLinearIdentityVault: true, linearVaultWorkloadName: 'abca_linear_oauth' },
    });
    const template = Template.fromStack(
      new AgentStack(app, 'PinnedNameStack', { env: { account: '123456789012', region: 'us-east-1' } }),
    );
    const outputs = template.toJSON().Outputs as Record<string, { Value: unknown }>;
    // Published so `bgagent linear setup` consents against the identity this stack
    // actually created, instead of carrying its own copy of the name.
    expect(outputs.LinearVaultWorkloadName.Value).toBe('abca_linear_oauth');
    const fns = template.findResources('AWS::Lambda::Function');
    const withEnv = Object.values(fns).filter((f) => (f as {
      Properties?: { Environment?: { Variables?: Record<string, unknown> } };
    }).Properties?.Environment?.Variables?.LINEAR_WORKLOAD_IDENTITY_NAME === 'abca_linear_oauth');
    expect(withEnv.length).toBeGreaterThan(0);
  });

  test('EVERY Lambda that can mint a Linear token has the vault env + grant', () => {
    // Pinned as a SET, and cross-checked against the source graph below. The earlier
    // version asserted a hardcoded count of 4, derived by grepping handlers that
    // import a Linear module DIRECTLY — which silently omitted the two that reach a
    // minting resolver two hops away, through orchestration-channel-factory. A guard
    // built from an incomplete inventory just encodes the incompleteness.
    const app = new App({ context: { enableLinearIdentityVault: true } });
    const template = Template.fromStack(
      new AgentStack(app, 'LinearVaultWritersStack', {
        env: { account: '123456789012', region: 'us-east-1' },
      }),
    );
    const fns = template.findResources('AWS::Lambda::Function');
    const withVaultEnv = Object.entries(fns)
      .filter(([, f]) => {
        const vars = (f as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } })
          .Properties?.Environment?.Variables ?? {};
        return vars.LINEAR_VAULT_ENABLED === 'true';
      })
      .map(([id]) => id);

    // The logical IDs without their hash: a function that gains or loses the wiring shows here.
    expect(withVaultEnv.map((id) => id.replace(/[0-9A-F]{8}$/, '')).sort()).toEqual([
      'FanOutConsumerFanOutFn', 'GitHubScreenshotIntegrationWebhookProcessorFn', 'IterationHeartbeatSweepFn',
      'LinearIntegrationWebhookProcessorFn', 'OrchestrationReconcilerReconcilerFn', 'StrandedOrchestrationReconcilerReconcilerFn',
      'TaskOrchestratorOrchestratorFn',
    ]);
    // The grant, one statement of grantMintToken at a time: those seven and the role the agent runs under hold it, nobody else.
    // Nested stacks have roles of their own, so their templates are read too.
    const templates = [template, ...app.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child)).map(child => Template.fromStack(child))];
    const holders = (action: string, resource: string) => [...new Set(
      ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].flatMap(type => templates.flatMap(each => Object.entries(each.findResources(type))))
        .filter(([, policy]) => policy.Properties.PolicyDocument.Statement.some((statement: { Action: string | string[]; Resource: unknown }) =>
          [statement.Action].flat().includes(action) && JSON.stringify(statement.Resource).includes(resource)))
        .map(([id]) => id.replace(/(ServiceRole)?(DefaultPolicy|OverflowPolicy\d+)[0-9A-F]{8}$/, '')),
    )].sort();
    const minters = [...withVaultEnv.map((id) => id.replace(/[0-9A-F]{8}$/, '')), 'RuntimeExecutionRole'].sort();
    for (const [action, resource] of [
      ['bedrock-agentcore:GetWorkloadAccessTokenForUserId', '/workload-identity/abca_linear_oauth_LinearVaultWritersStack'],
      ['bedrock-agentcore:GetResourceOauth2Token', '/oauth2credentialprovider/bgagent-linear-oauth-*'],
      ['secretsmanager:GetSecretValue', ':secret:bedrock-agentcore-identity!default/oauth2/bgagent-linear-oauth-*'],
    ]) {
      expect([action, holders(action, resource)]).toEqual([action, minters]);
    }
    // Every one also carries the workload name, or the env is inert — and they all
    // carry the SAME one. Two Lambdas naming different identities is a partial
    // outage that no single-Lambda assertion would catch: one mints, one 404s.
    const workloadNames = new Set(withVaultEnv.map((id) => (fns[id] as {
      Properties: { Environment: { Variables: Record<string, unknown> } };
    }).Properties.Environment.Variables.LINEAR_WORKLOAD_IDENTITY_NAME));
    expect([...workloadNames]).toEqual(['abca_linear_oauth_LinearVaultWritersStack']);
  });

  test('MicroVM + vault fits with only the MicroVM compute backend deployed', () => {
    const app = new App({ context: { enableLinearIdentityVault: true, compute_types: 'lambda-microvm', microvm_nested_stack: true } });
    const template = Template.fromStack(new AgentStack(app, 'LinearVaultMicrovmStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
    template.resourceCountIs('AWS::BedrockAgentCore::Runtime', 0);
    const policy = JSON.stringify(Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.includes('LambdaMicrovmComputeExecutionRole')));
    expect(policy).toContain('bedrock-agentcore:GetResourceOauth2Token');
    expect(Object.keys(template.toJSON().Resources).length).toBeLessThanOrEqual(500);
  });

  test('the source graph names no Linear-minting handler that is unwired', () => {
    // The completeness half. Recomputes, from the handler sources, which Lambdas can
    // reach `resolveLinearOauthToken` at runtime — following VALUE imports only,
    // since `import type` is erased — and fails if that set grows beyond the handlers
    // known to be wired. Adding an import is then a test failure rather than a
    // production 401 on a vault-managed workspace.
    const handlersDir = path.join(__dirname, '..', '..', 'src', 'handlers');
    const sharedDir = path.join(handlersDir, 'shared');
    const valueImports = (file: string): Set<string> => {
      const src = fs.readFileSync(file, 'utf8');
      const found = new Set<string>();
      const re = /import\s+(type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+'(?:\.\/)?((?:shared\/)?[a-z0-9-]+)'/gs;
      for (let m = re.exec(src); m !== null; m = re.exec(src)) {
        if (!m[1]) found.add(m[2]!);
      }
      return found;
    };
    const sharedFiles = fs.readdirSync(sharedDir).filter((f) => f.endsWith('.ts'));
    // Seed: shared modules that CALL the resolver (not merely import its file — the
    // signature-verification helpers import a different export and never mint).
    const minters = new Set<string>(
      sharedFiles
        .filter((f) => /\bresolveLinearOauthToken\s*\(/.test(fs.readFileSync(path.join(sharedDir, f), 'utf8')))
        .map((f) => f.replace(/\.ts$/, '')),
    );
    for (let grew = true; grew;) {
      grew = false;
      for (const f of sharedFiles) {
        const name = f.replace(/\.ts$/, '');
        if (minters.has(name)) continue;
        for (const dep of valueImports(path.join(sharedDir, f))) {
          if (minters.has(dep)) { minters.add(name); grew = true; break; }
        }
      }
    }
    const handlerFiles = fs.readdirSync(handlersDir).filter((f) => f.endsWith('.ts'));
    const reaching = new Set(handlerFiles
      .filter((f) => [...valueImports(path.join(handlersDir, f))].some((d) => minters.has(d.replace(/^shared\//, '')))));
    // A handler that value-imports a reaching handler ('./<name>') runs its code, so it is reaching too.
    for (let grew = true; grew;) {
      grew = false;
      for (const f of handlerFiles) {
        if (reaching.has(f)) continue;
        if ([...valueImports(path.join(handlersDir, f))].some((d) => reaching.has(`${d}.ts`))) { reaching.add(f); grew = true; }
      }
    }

    // linear-webhook is the RECEIVER: it imports the resolver file for
    // getOauthSecretStrict (signature verification) and never mints, so it needs no
    // grant. Everything else here must be wired above, except console-linear, which runs
    // in the operator console stack and is wired there (test/stacks/console.test.ts,
    // "mints Linear tokens through the identity vault when the platform has one").
    expect([...reaching].sort()).toEqual([
      'console-linear.ts',
      'fanout-task-events.ts',
      'github-webhook-processor.ts',
      'iteration-heartbeat-sweep.ts',
      'linear-webhook-processor.ts',
      'linear-webhook.ts',
      'orchestrate-task.ts',
      'orchestration-reconciler.ts',
      'reconcile-stranded-orchestrations.ts',
    ]);
  });
});

describe('AgentStack Agent Registry gate', () => {
  test.each([undefined, true, 'true'])(
    'enableAgentRegistry=%p includes the registry by default or explicit enablement',
    (enableAgentRegistry) => {
      const context = enableAgentRegistry === undefined ? {} : { enableAgentRegistry };
      const app = new App({ context });
      const stack = new AgentStack(app, `AgentRegistryStack${String(enableAgentRegistry)}`, {
        env: { account: '123456789012', region: 'us-east-1' },
      });
      const nestedStackIds = Object.keys(
        Template.fromStack(stack).findResources('AWS::CloudFormation::Stack'),
      );

      expect(nestedStackIds.some(id => id.includes('AgentRegistryStack'))).toBe(true);
    },
  );

  test.each([false, 'false'])(
    'enableAgentRegistry=%p omits registry resources, wiring, and outputs',
    (enableAgentRegistry) => {
      const app = new App({ context: { enableAgentRegistry } });
      const stack = new AgentStack(app, `NoAgentRegistryStack${typeof enableAgentRegistry}`, {
        env: { account: '123456789012', region: 'us-east-1' },
      });
      const template = Template.fromStack(stack);
      const rendered = template.toJSON();
      const nestedStackIds = Object.keys(template.findResources('AWS::CloudFormation::Stack'));
      const outputs = rendered.Outputs ?? {};

      expect(nestedStackIds.some(id => id.includes('AgentRegistryStack'))).toBe(false);
      expect(nestedStackIds.some(id => id.includes('RegistryApi'))).toBe(false);
      expect(outputs).not.toHaveProperty('AgentRegistryId');
      expect(outputs).not.toHaveProperty('AgentRegistryArn');
      expect(outputs).not.toHaveProperty('RegistryApiUrl');

      for (const fn of Object.values(template.findResources('AWS::Lambda::Function'))) {
        expect(fn.Properties?.Environment?.Variables ?? {}).not.toHaveProperty('AGENT_REGISTRY_ID');
      }

      for (const policy of Object.values(template.findResources('AWS::IAM::Policy'))) {
        const statements = policy.Properties?.PolicyDocument?.Statement ?? [];
        for (const statement of statements) {
          expect(JSON.stringify(statement.Action)).not.toContain('agent-registry:');
        }
      }
    },
  );

  test('rejects malformed enableAgentRegistry context values', () => {
    const app = new App({ context: { enableAgentRegistry: 'fasle' } });

    expect(() => new AgentStack(app, 'InvalidAgentRegistryContext', {
      env: { account: '123456789012', region: 'us-east-1' },
    })).toThrow("enableAgentRegistry must be true or false, got 'fasle'");
  });
});

describe('AgentStack DNS firewall with --context dnsFirewallEnforce=true and Jira not deployed', () => {
  let template: Template;

  beforeAll(() => {
    const app = new App({ context: { dnsFirewallEnforce: true, enableJira: false } });
    template = Template.fromStack(new AgentStack(app, 'DnsEnforceStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
  });

  test('the key reaches the rule group: a name off the allowlist is blocked with NODATA', () => {
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      FirewallRules: Match.arrayWith([Match.objectLike({ Action: 'BLOCK', Priority: 300, BlockResponse: 'NODATA' })]),
    });
  });

  test('the allowlist names the Linear host and no Atlassian host', () => {
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'blueprint-additional',
      Domains: ['api.linear.app'],
    });
  });
});

describe('AgentStack — Linear agent sessions gate (ADR-018 Phase 2, #990)', () => {
  const envVarsWith = (template: Template, marker: string): Array<Record<string, unknown>> =>
    Object.values(template.findResources('AWS::Lambda::Function'))
      .map((fn) => (fn.Properties as { Environment?: { Variables?: Record<string, unknown> } }).Environment?.Variables ?? {})
      .filter((vars) => vars.LINEAR_AGENT_SESSIONS_ENABLED === marker);

  test('flag on: receiver, processor and fan-out consumer carry the gate; the processor can forward nudges', () => {
    const template = Template.fromStack(new AgentStack(new App({ context: { enableLinearAgentSessions: 'true' } }), 'LinearSessionsOn', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
    const gated = envVarsWith(template, 'true');
    expect(gated).toHaveLength(3);
    expect(gated.some((vars) => 'NUDGES_TABLE_NAME' in vars && 'LINEAR_PROJECT_MAPPING_TABLE_NAME' in vars)).toBe(true);
  });

  test('flag on: the processor can stop the default backend\'s compute on a session stop', () => {
    const template = Template.fromStack(new AgentStack(new App({ context: { enableLinearAgentSessions: 'true' } }), 'LinearSessionsStop', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
    const processor = envVarsWith(template, 'true').find((vars) => 'LINEAR_PROJECT_MAPPING_TABLE_NAME' in vars)!;
    // AgentCore is the default compute: its runtime ARN is the stop fallback.
    expect(processor.RUNTIME_ARN).toBeDefined();
  });

  test('flag on: the nudge API and the session path are given the same rate limit', () => {
    const template = Template.fromStack(new AgentStack(new App({ context: { enableLinearAgentSessions: 'true' } }), 'LinearSessionsRate', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
    const limits = Object.values(template.findResources('AWS::Lambda::Function'))
      .map((fn) => (fn.Properties as { Environment?: { Variables?: Record<string, unknown> } }).Environment?.Variables ?? {})
      .filter((vars) => 'NUDGE_RATE_LIMIT_PER_MINUTE' in vars)
      .map((vars) => vars.NUDGE_RATE_LIMIT_PER_MINUTE);
    // The nudge Lambda and the Linear processor spend one counter row.
    expect(limits).toHaveLength(2);
    expect(new Set(limits).size).toBe(1);
  });

  test('flag off (default): no Lambda carries the gate', () => {
    const template = Template.fromStack(new AgentStack(new App(), 'LinearSessionsOff', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));
    expect(envVarsWith(template, 'true')).toHaveLength(0);
  });
});
