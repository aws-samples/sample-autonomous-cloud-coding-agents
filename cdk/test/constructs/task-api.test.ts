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

import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { TaskApi, type TaskApiProps } from '../../src/constructs/task-api';

/** The repo table, the budget table and the guardrail that every TaskApi takes. */
function admissionInputs(stack: Stack): Pick<TaskApiProps, 'repoTable' | 'budgetTable' | 'guardrailId' | 'guardrailVersion'> {
  return {
    repoTable: new dynamodb.Table(stack, 'RepoTable', {
      partitionKey: { name: 'repo', type: dynamodb.AttributeType.STRING },
    }),
    budgetTable: new dynamodb.Table(stack, 'BudgetTable', {
      partitionKey: { name: 'scope_key', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'period', type: dynamodb.AttributeType.STRING },
    }),
    guardrailId: 'gr-abc123',
    guardrailVersion: '1',
  };
}

function createStack(overrides?: Partial<TaskApiProps>, withUploads = false): { stack: Stack; template: Template } {
  const app = new App();
  const stack = new Stack(app, 'TestStack');

  const taskTable = new dynamodb.Table(stack, 'TaskTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
  });

  const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
  });

  new TaskApi(stack, 'TaskApi', {
    ...admissionInputs(stack),
    taskTable,
    taskEventsTable,
    ...(withUploads && {
      attachmentsBucket: new s3.Bucket(stack, 'UploadsBucket'),
      userConcurrencyTable: new dynamodb.Table(stack, 'CapacityTable', {
        partitionKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
      }),
    }),
    ...overrides,
  });

  const template = Template.fromStack(stack);
  return { stack, template };
}

function createStackWithWebhooks(overrides?: Partial<TaskApiProps>, withAttachments = false): { stack: Stack; template: Template } {
  const app = new App();
  const stack = new Stack(app, 'TestStack');

  const taskTable = new dynamodb.Table(stack, 'TaskTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
  });

  const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
  });

  const webhookTable = new dynamodb.Table(stack, 'WebhookTable', {
    partitionKey: { name: 'webhook_id', type: dynamodb.AttributeType.STRING },
  });

  new TaskApi(stack, 'TaskApi', {
    ...admissionInputs(stack),
    taskTable,
    taskEventsTable,
    webhookTable,
    ...(withAttachments && { attachmentsBucket: new s3.Bucket(stack, 'AttachmentsBucket') }),
    ...overrides,
  });

  const template = Template.fromStack(stack);
  return { stack, template };
}

// Presigned-upload flow: the attachments bucket and the user-concurrency table
// together are what make TaskApi create the confirm-uploads Lambda.
function createStackWithAttachments(overrides?: Partial<TaskApiProps>): { stack: Stack; template: Template } {
  const app = new App();
  const stack = new Stack(app, 'TestStack');
  const taskTable = new dynamodb.Table(stack, 'TaskTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
  });
  const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
  });
  const userConcurrencyTable = new dynamodb.Table(stack, 'UserConcurrencyTable', {
    partitionKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
  });
  new TaskApi(stack, 'TaskApi', {
    ...admissionInputs(stack),
    taskTable,
    taskEventsTable,
    attachmentsBucket: new s3.Bucket(stack, 'AttachmentsBucket'),
    userConcurrencyTable,
    ...overrides,
  });
  return { stack, template: Template.fromStack(stack) };
}

// Full surface: webhookTable AND apiKeyTable both provided (all tables in the
// same app/stack — CDK forbids cross-app resource references).
function createStackWithWebhooksAndApiKeys(): { stack: Stack; template: Template } {
  const app = new App();
  const stack = new Stack(app, 'TestStack');

  const taskTable = new dynamodb.Table(stack, 'TaskTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
  });
  const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
  });
  const webhookTable = new dynamodb.Table(stack, 'WebhookTable', {
    partitionKey: { name: 'webhook_id', type: dynamodb.AttributeType.STRING },
  });
  const apiKeyTable = new dynamodb.Table(stack, 'ApiKeyTable', {
    partitionKey: { name: 'key_id', type: dynamodb.AttributeType.STRING },
  });

  new TaskApi(stack, 'TaskApi', {
    ...admissionInputs(stack),
    taskTable,
    taskEventsTable,
    webhookTable,
    apiKeyTable,
  });

  const template = Template.fromStack(stack);
  return { stack, template };
}

describe('TaskApi construct', () => {
  let baseTemplate: Template;
  let webhookTemplate: Template;

  beforeAll(() => {
    baseTemplate = createStack().template;
    webhookTemplate = createStackWithWebhooks().template;
  });

  test('creates a Cognito User Pool', () => {
    baseTemplate.resourceCountIs('AWS::Cognito::UserPool', 1);
    baseTemplate.hasResourceProperties('AWS::Cognito::UserPool', {
      Policies: {
        PasswordPolicy: {
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        },
      },
    });
  });

  test('the user pool admits no self sign-up', () => {
    baseTemplate.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
  });

  test('creates a Cognito User Pool Client with correct auth flows', () => {
    baseTemplate.resourceCountIs('AWS::Cognito::UserPoolClient', 1);
    baseTemplate.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ExplicitAuthFlows: Match.arrayWith([
        'ALLOW_USER_PASSWORD_AUTH',
        'ALLOW_USER_SRP_AUTH',
      ]),
      GenerateSecret: false,
    });
  });

  test('lets browsers send the Idempotency-Key header that POST /tasks accepts', () => {
    // The operator console sends it; a preflight that omits it makes the browser drop the POST.
    const options = baseTemplate.findResources('AWS::ApiGateway::Method', { Properties: { HttpMethod: 'OPTIONS' } });
    expect(Object.keys(options).length).toBeGreaterThan(0);
    for (const method of Object.values(options)) {
      const headers = method.Properties.Integration.IntegrationResponses[0].ResponseParameters['method.response.header.Access-Control-Allow-Headers'];
      expect(headers).toContain('Idempotency-Key');
      expect(headers).toContain('Authorization');
    }
  });

  test('creates a REST API with correct stage name', () => {
    baseTemplate.resourceCountIs('AWS::ApiGateway::RestApi', 1);
    baseTemplate.hasResourceProperties('AWS::ApiGateway::RestApi', {
      Name: 'TaskApi',
    });
    baseTemplate.hasResourceProperties('AWS::ApiGateway::Stage', {
      StageName: 'v1',
    });
  });

  test('creates 6 Lambda functions without webhookTable', () => {
    // 6 = create, get, list, cancel, get-events, get-replay (#515).
    baseTemplate.resourceCountIs('AWS::Lambda::Function', 6);
  });

  test('personal budget view reuses ListTasksFn with budget-table read access', () => {
    const functions = baseTemplate.findResources('AWS::Lambda::Function');
    const listTasksFn = Object.entries(functions)
      .find(([id]) => id.startsWith('TaskApiListTasksFn'));
    expect(listTasksFn).toBeDefined();
    expect(listTasksFn![1].Properties.Environment.Variables.BUDGET_TABLE_NAME).toEqual({
      Ref: expect.stringMatching(/^BudgetTable/),
    });

    const policies = baseTemplate.findResources('AWS::IAM::Policy');
    const listTasksPolicy = Object.entries(policies)
      .find(([id]) => id.startsWith('TaskApiListTasksFnServiceRoleDefaultPolicy'));
    expect(listTasksPolicy).toBeDefined();
    const statements = listTasksPolicy![1].Properties.PolicyDocument.Statement as Array<{
      Action: string | string[];
      Resource: unknown;
    }>;
    const budgetRead = statements.find(statement =>
      JSON.stringify(statement.Resource).includes('BudgetTable'));
    expect(budgetRead).toBeDefined();
    expect(budgetRead!.Action).toEqual(expect.arrayContaining([
      'dynamodb:BatchGetItem',
      'dynamodb:GetItem',
    ]));
  });

  test('creates 11 Lambda functions with webhookTable', () => {
    webhookTemplate.resourceCountIs('AWS::Lambda::Function', 11);
  });

  test('Lambda functions use ARM_64 architecture and Node.js 24', () => {
    const functions = baseTemplate.findResources('AWS::Lambda::Function');
    const fnIds = Object.keys(functions);

    expect(fnIds.length).toBe(6);
    for (const fnId of fnIds) {
      expect(functions[fnId].Properties.Runtime).toBe('nodejs24.x');
      expect(functions[fnId].Properties.Architectures).toEqual(['arm64']);
    }
  });

  test('GetTaskReplayFn gets raised timeout/memory, not the 3s/128MB defaults (#523)', () => {
    // Replay is the heaviest read path (GetItem + multi-page Query + full-bundle
    // serialization); inheriting the defaults risks INIT-timeout 502s and OOM.
    const functions = baseTemplate.findResources('AWS::Lambda::Function');
    const replayFn = Object.entries(functions).find(([id]) => id.startsWith('TaskApiGetTaskReplayFn'));
    expect(replayFn).toBeDefined();
    expect(replayFn![1].Properties.Timeout).toBe(15);
    expect(replayFn![1].Properties.MemorySize).toBe(512);
  });

  test('ListTasksFn gets raised timeout/memory, not the 3s/128MB defaults (#51)', () => {
    // A filtered list pages until the page is full (up to 10 Queries).
    const functions = baseTemplate.findResources('AWS::Lambda::Function');
    const listTasksFn = Object.entries(functions).find(([id]) => id.startsWith('TaskApiListTasksFn'));
    expect(listTasksFn).toBeDefined();
    expect(listTasksFn![1].Properties.Timeout).toBe(15);
    expect(listTasksFn![1].Properties.MemorySize).toBe(256);
  });

  test('ListTasksFn may describe the task table: it asks whether the list index is ACTIVE (#51)', () => {
    const policies = baseTemplate.findResources('AWS::IAM::Policy');
    const listTasksPolicy = Object.entries(policies)
      .find(([id]) => id.startsWith('TaskApiListTasksFnServiceRoleDefaultPolicy'));
    const statements = (listTasksPolicy?.[1].Properties.PolicyDocument.Statement ?? []) as { Action: string[]; Resource: unknown }[];
    const taskTableRead = statements.find((statement) => JSON.stringify(statement.Resource).includes('"TaskTable'));
    expect(taskTableRead?.Action).toEqual(expect.arrayContaining(['dynamodb:Query', 'dynamodb:DescribeTable']));
  });

  test('Lambda functions have correct environment variables', () => {
    const functions = baseTemplate.findResources('AWS::Lambda::Function');

    for (const fnId of Object.keys(functions)) {
      const envVars = functions[fnId].Properties.Environment?.Variables ?? {};
      expect(envVars).toHaveProperty('TASK_TABLE_NAME');
      expect(envVars).toHaveProperty('TASK_EVENTS_TABLE_NAME');
      expect(envVars).toHaveProperty('TASK_RETENTION_DAYS', '90');
    }
  });

  test('REST API Lambdas carry the ABCA_COMPONENT=api solution-attribution label (#319)', () => {
    const functions = baseTemplate.findResources('AWS::Lambda::Function');
    const fnIds = Object.keys(functions);
    expect(fnIds.length).toBeGreaterThan(0);
    for (const fnId of fnIds) {
      const envVars = functions[fnId].Properties.Environment?.Variables ?? {};
      expect(envVars).toHaveProperty('ABCA_COMPONENT', 'api');
    }
  });

  test('webhook + api-key Lambdas carry the correct ABCA_COMPONENT label (#319)', () => {
    // Exercise the full surface: both webhookTable AND apiKeyTable set, so the
    // webhook ingest Lambdas (including WebhookCreateTaskFn, which inherits the
    // createTask env) are labeled `webhook`, and the API-key management Lambdas
    // are labeled `api`. The base-template test above never sees these, so it
    // passed vacuously for the webhook/api-key surfaces.
    const { template } = createStackWithWebhooksAndApiKeys();
    const functions = template.findResources('AWS::Lambda::Function');

    // WebhookCreateTaskFn is the trap: same env as createTask (which is `api`),
    // but it is a webhook surface and must be relabeled `webhook`.
    const webhookCreate = Object.entries(functions).find(([id]) => id.includes('WebhookCreateTaskFn'));
    expect(webhookCreate).toBeDefined();
    expect(webhookCreate![1].Properties.Environment?.Variables?.ABCA_COMPONENT).toBe('webhook');

    // API-key management Lambdas (Create/List/Delete + authorizer) are `api`.
    const apiKeyFns = Object.entries(functions).filter(([id]) =>
      id.includes('ApiKey') || id.includes('CreateApiKey') || id.includes('ListApiKeys') || id.includes('DeleteApiKey'),
    );
    expect(apiKeyFns.length).toBeGreaterThan(0);
    for (const [, fn] of apiKeyFns) {
      expect(fn.Properties.Environment?.Variables?.ABCA_COMPONENT).toBe('api');
    }

    // Webhook management Lambdas (Create/List/Delete/Authorizer) are `webhook`.
    const webhookMgmtFns = Object.entries(functions).filter(([id]) =>
      (id.includes('CreateWebhook') || id.includes('ListWebhooks') || id.includes('DeleteWebhook') || id.includes('WebhookAuthorizer')),
    );
    expect(webhookMgmtFns.length).toBeGreaterThan(0);
    for (const [, fn] of webhookMgmtFns) {
      expect(fn.Properties.Environment?.Variables?.ABCA_COMPONENT).toBe('webhook');
    }
  });

  test('creates API resources for /tasks and /tasks/{task_id}', () => {
    baseTemplate.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'tasks',
    });

    baseTemplate.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: '{task_id}',
    });

    baseTemplate.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'events',
    });

    // Replay sub-resource (#515): GET /tasks/{task_id}/replay.
    baseTemplate.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'replay',
    });
  });

  test('creates 6 API methods with Cognito authorization (no webhooks)', () => {
    const methods = baseTemplate.findResources('AWS::ApiGateway::Method');
    const nonOptionsMethods = Object.entries(methods).filter(
      ([_, resource]) => (resource as any).Properties.HttpMethod !== 'OPTIONS',
    );
    // 6 = POST /tasks, GET /tasks, GET+DELETE /tasks/{id}, GET events, GET replay.
    expect(nonOptionsMethods.length).toBe(6);

    for (const [_, resource] of nonOptionsMethods) {
      expect((resource as any).Properties.AuthorizationType).toBe('COGNITO_USER_POOLS');
    }
  });

  test('creates a WAFv2 Web ACL with managed rule groups', () => {
    baseTemplate.resourceCountIs('AWS::WAFv2::WebACL', 1);
    baseTemplate.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL',
      Rules: Match.arrayWith([
        Match.objectLike({ Name: 'AWSManagedRulesCommonRuleSet' }),
        Match.objectLike({ Name: 'AWSManagedRulesKnownBadInputsRuleSet' }),
        Match.objectLike({ Name: 'RateLimitRule' }),
      ]),
    });
  });

  const wafRules = (template: Template): any[] =>
    (Object.values(template.findResources('AWS::WAFv2::WebACL'))[0] as any).Properties.Rules;
  const byteMatchPaths = (statement: any): string[] => (statement.OrStatement?.Statements ?? [statement])
    .map((s: any) => s.ByteMatchStatement.SearchString);

  test('the task-paths rule covers /v1/tasks only and keeps blocking XSS there', () => {
    const rule = wafRules(baseTemplate).find(r => r.Name === 'AWSManagedRulesCommonRuleSet-TaskPaths');
    const group = rule.Statement.ManagedRuleGroupStatement;
    expect(group.ExcludedRules).toEqual([{ Name: 'SizeRestrictions_BODY' }]);
    expect(group.RuleActionOverrides).toBeUndefined();
    expect(group.ScopeDownStatement.ByteMatchStatement).toMatchObject({ PositionalConstraint: 'STARTS_WITH', SearchString: '/v1/tasks' });
  });

  test('signed webhook routes get the common rule set with XSS and body size counted, not blocked (#1063)', () => {
    const rules = wafRules(baseTemplate);
    const rule = rules.find(r => r.Name === 'AWSManagedRulesCommonRuleSet-SignedWebhooks');
    const group = rule.Statement.ManagedRuleGroupStatement;
    // Overrides only: WAF rejects excludedRules alongside ruleActionOverrides.
    expect(group.ExcludedRules).toBeUndefined();
    expect(group.RuleActionOverrides).toEqual([
      { Name: 'SizeRestrictions_BODY', ActionToUse: { Count: {} } },
      { Name: 'CrossSiteScripting_BODY', ActionToUse: { Count: {} } },
    ]);
    expect(byteMatchPaths(group.ScopeDownStatement).sort()).toEqual(['/v1/github/webhook', '/v1/jira/webhook', '/v1/linear/webhook']);
    // The full rule set still excludes the webhook routes, so nothing else changes for them.
    const fullCommon = rules.find(r => r.Name === 'AWSManagedRulesCommonRuleSet');
    expect(JSON.stringify(fullCommon.Statement.ManagedRuleGroupStatement.ScopeDownStatement)).toContain('/v1/linear/webhook');
    // The XSS matches let through are counted under their own metric, and alarmed.
    expect(rules.find(r => r.Name === 'SignedWebhookXssCounted')).toMatchObject({
      Action: { Count: {} },
      Statement: { LabelMatchStatement: { Scope: 'LABEL', Key: 'awswaf:managed:aws:core-rule-set:CrossSiteScripting_Body' } },
      VisibilityConfig: { MetricName: 'SignedWebhookXssCounted' },
    });
    expect(new Set(rules.map(r => r.Priority)).size).toBe(rules.length);
    baseTemplate.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/WAFV2',
      MetricName: 'CountedRequests',
      Dimensions: Match.arrayWith([
        { Name: 'Rule', Value: 'SignedWebhookXssCounted' },
        // The web ACL's name, which WAF uses as the metric dimension (not the
        // visibilityConfig metric name `TaskApiWebAcl`).
        { Name: 'WebACL', Value: { 'Fn::Select': [0, { 'Fn::Split': ['|', { Ref: Match.stringLikeRegexp('WebAcl') }] }] } },
      ]),
      Threshold: 20,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
  });

  test('without webhook routes there is no signed-webhook rule and no alarm', () => {
    const { template } = createStack({ largeBodyWebhookPaths: [] });
    const names = wafRules(template).map(r => r.Name);
    expect(names).not.toContain('AWSManagedRulesCommonRuleSet-SignedWebhooks');
    expect(names).not.toContain('SignedWebhookXssCounted');
    template.resourcePropertiesCountIs('AWS::CloudWatch::Alarm', { MetricName: 'CountedRequests' }, 0);
  });

  test('WAF replaces the two credential headers in the request samples it keeps', () => {
    // WAF keeps the headers of sampled requests for three hours. The L1 types
    // both enumerations as string: these are the values CloudFormation accepts
    // for AWS::WAFv2::WebACL DataProtect.Action and FieldToProtect.FieldType.
    const [webAcl] = Object.values(baseTemplate.findResources('AWS::WAFv2::WebACL'));
    expect(webAcl.Properties.DataProtectionConfig).toEqual({
      DataProtections: [{
        Action: 'SUBSTITUTION',
        Field: { FieldType: 'SINGLE_HEADER', FieldKeys: ['authorization', 'x-api-key'] },
      }],
    });
  });

  test('the web ACL allows by default and blocks an address above 1,000 requests', () => {
    const [webAcl] = Object.values(baseTemplate.findResources('AWS::WAFv2::WebACL'));
    expect(webAcl.Properties.DefaultAction).toEqual({ Allow: {} });
    const rateLimit = wafRules(baseTemplate).find(r => r.Name === 'RateLimitRule');
    expect(rateLimit.Action).toEqual({ Block: {} });
    // Exact: a scope-down statement, or a window shorter than WAF's default of five minutes, would loosen the limit.
    expect(rateLimit.Statement).toEqual({ RateBasedStatement: { AggregateKeyType: 'IP', Limit: 1000 } });
  });

  test('neither request authorizer caches a decision', () => {
    // ponytail: synthesizes this configuration a second time (about 0.1 s); cache it in beforeAll when a third test needs it.
    const authorizers = createStackWithWebhooksAndApiKeys().template
      .findResources('AWS::ApiGateway::Authorizer', { Properties: { Type: 'REQUEST' } });
    expect(Object.values(authorizers).map(a => a.Properties.AuthorizerResultTtlInSeconds)).toEqual([0, 0]);
  });

  test('associates WAF with the API Gateway stage', () => {
    baseTemplate.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
  });

  test('creates a Cognito User Pools authorizer', () => {
    baseTemplate.resourceCountIs('AWS::ApiGateway::Authorizer', 1);
    baseTemplate.hasResourceProperties('AWS::ApiGateway::Authorizer', {
      Type: 'COGNITO_USER_POOLS',
    });
  });

  test('createTask Lambda has ORCHESTRATOR_FUNCTION_ARN when provided', () => {
    const { template } = createStack({
      orchestratorFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:orch:live',
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          ORCHESTRATOR_FUNCTION_ARN: 'arn:aws:lambda:us-east-1:123456789012:function:orch:live',
        }),
      },
    });
  });

  test('createTask Lambda grants invoke on orchestrator when provided', () => {
    const { template } = createStack({
      orchestratorFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:orch:live',
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'lambda:InvokeFunction',
            Effect: 'Allow',
            Resource: 'arn:aws:lambda:us-east-1:123456789012:function:orch:live',
          }),
        ]),
      },
    });
  });

  test('stage has throttle settings', () => {
    baseTemplate.hasResourceProperties('AWS::ApiGateway::Stage', {
      MethodSettings: Match.arrayWith([
        Match.objectLike({
          ThrottlingRateLimit: 60,
          ThrottlingBurstLimit: 100,
        }),
      ]),
    });
  });

  test('createTask Lambda has REPO_TABLE_NAME', () => {
    baseTemplate.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          REPO_TABLE_NAME: Match.anyValue(),
        }),
      },
    });
  });

  test('createTask Lambda has guardrail env vars', () => {
    baseTemplate.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          GUARDRAIL_ID: 'gr-abc123',
          GUARDRAIL_VERSION: '1',
        }),
      },
    });
  });

  test('cancelTask Lambda gets ECS_CLUSTER_ARN env var and ecs:StopTask when ecsClusterArn is set', () => {
    const { template } = createStack({
      ecsClusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/agent-cluster',
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          ECS_CLUSTER_ARN: 'arn:aws:ecs:us-east-1:123456789012:cluster/agent-cluster',
        }),
      },
    });

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'ecs:StopTask',
            Effect: 'Allow',
          }),
        ]),
      },
    });
  });

  test('cancelTask Lambda does not get ECS env vars when ecsClusterArn is not set', () => {
    const functions = baseTemplate.findResources('AWS::Lambda::Function');
    for (const [, fn] of Object.entries(functions)) {
      const vars = (fn as any).Properties?.Environment?.Variables ?? {};
      expect(vars).not.toHaveProperty('ECS_CLUSTER_ARN');
    }
  });

  describe('Lambda MicroVMs cancel wiring (ADR-021)', () => {
    const MICROVM_IMAGE_ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:abca-agent';

    // One synth per configuration, cached (cdk/AGENTS.md): the backend enabled,
    // and — via the outer describe's `baseTemplate` — the backend disabled.
    let microvmTemplate: Template;

    beforeAll(() => {
      microvmTemplate = createStack({ lambdaMicrovmImageArn: MICROVM_IMAGE_ARN }).template;
    });

    /** Every MicroVM-related IAM action granted anywhere in the template. */
    function microvmActions(template: Template): string[] {
      return Object.values(template.findResources('AWS::IAM::Policy'))
        .flatMap((p) => (p as any).Properties.PolicyDocument.Statement as Array<{ Action: string | string[] }>)
        .flatMap((stmt) => (Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action]))
        .filter((action) => action.includes('Microvm'));
    }

    /** MICROVM_* env keys across every Lambda in the template. */
    function microvmEnvKeys(template: Template): string[] {
      return Object.values(template.findResources('AWS::Lambda::Function'))
        .flatMap((fn) => Object.keys(((fn as any).Properties?.Environment?.Variables ?? {}) as Record<string, unknown>))
        .filter((key) => key.startsWith('MICROVM_'));
    }

    test('grants ONLY lambda:TerminateMicrovm when the backend is enabled', () => {
      // cancel-task.ts sends TerminateMicrovmCommand and nothing else — it never
      // reads MicroVM state — so lambda:GetMicrovm would be an unused grant.
      expect(microvmActions(microvmTemplate)).toEqual(['lambda:TerminateMicrovm']);
    });

    test('scopes the grant to the one platform image, never an account wildcard', () => {
      const statement = Object.values(microvmTemplate.findResources('AWS::IAM::Policy'))
        .flatMap((p) => (p as any).Properties.PolicyDocument.Statement as Array<{ Action: string | string[]; Resource: unknown }>)
        .find((stmt) => stmt.Action === 'lambda:TerminateMicrovm')!;

      // Every MicroVM lifecycle action authorizes against the image resource, so
      // the per-session microvmId never appears in IAM and this can be exact.
      expect(statement.Resource).toEqual([MICROVM_IMAGE_ARN, `${MICROVM_IMAGE_ARN}:*`]);
      expect(statement.Resource).not.toBe('*');
      expect(JSON.stringify(statement.Resource)).not.toContain('microvm-image:*');
    });

    test('adds no MicroVM grant when no image is configured', () => {
      expect(microvmActions(baseTemplate)).toEqual([]);
      expect(microvmEnvKeys(baseTemplate)).toEqual([]);
    });

    test('needs no env var — the handler reads microvmId from the task row', () => {
      expect(microvmEnvKeys(microvmTemplate)).toEqual([]);
    });
  });
});

describe('TaskApi construct with webhooks', () => {
  let template: Template;
  let attachmentsTemplate: Template;

  beforeAll(() => {
    template = createStackWithWebhooks().template;
    attachmentsTemplate = createStackWithWebhooks(undefined, true).template;
  });

  test('creates webhook API resources', () => {
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'webhooks',
    });

    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: '{webhook_id}',
    });
  });

  test('creates both Cognito and REQUEST authorizers', () => {
    template.resourceCountIs('AWS::ApiGateway::Authorizer', 2);
    template.hasResourceProperties('AWS::ApiGateway::Authorizer', {
      Type: 'COGNITO_USER_POOLS',
    });
    template.hasResourceProperties('AWS::ApiGateway::Authorizer', {
      Type: 'REQUEST',
    });
  });

  test('webhook Lambdas have WEBHOOK_TABLE_NAME and WEBHOOK_RETENTION_DAYS env vars', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          WEBHOOK_TABLE_NAME: Match.anyValue(),
          WEBHOOK_RETENTION_DAYS: '30',
        }),
      },
    });
  });

  test('creates 10 non-OPTIONS API methods with webhooks', () => {
    const methods = template.findResources('AWS::ApiGateway::Method');
    const nonOptionsMethods = Object.entries(methods).filter(
      ([_, resource]) => (resource as any).Properties.HttpMethod !== 'OPTIONS',
    );
    // 6 base (incl. GET replay #515) + 4 webhook (POST/GET /webhooks, DELETE /webhooks/{id}, POST /webhooks/tasks)
    expect(nonOptionsMethods.length).toBe(10);
  });

  test('webhook task creation uses CUSTOM authorization', () => {
    const methods = template.findResources('AWS::ApiGateway::Method');
    const customAuthMethods = Object.entries(methods).filter(
      ([_, resource]) => (resource as any).Properties.AuthorizationType === 'CUSTOM',
    );
    expect(customAuthMethods.length).toBe(1);
  });

  test('webhookCreateTask Lambda has Secrets Manager GetSecretValue permission', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'secretsmanager:GetSecretValue',
            Effect: 'Allow',
          }),
        ]),
      },
    });
  });

  test('createWebhook Lambda has Secrets Manager CreateSecret and TagResource permissions', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'secretsmanager:CreateSecret',
            Effect: 'Allow',
          }),
          Match.objectLike({
            Action: 'secretsmanager:TagResource',
            Effect: 'Allow',
          }),
        ]),
      },
    });
  });

  type Statement = { Action: string | string[]; Resource: unknown };
  /** The S3 statements in the policy of a function's role. */
  function s3Statements(stackTemplate: Template, functionName: string): Statement[] {
    const policies = Object.entries(stackTemplate.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.startsWith(`TaskApi${functionName}ServiceRoleDefaultPolicy`));
    expect(policies).toHaveLength(1);
    return (policies[0][1].Properties.PolicyDocument.Statement as Statement[])
      .filter(statement => JSON.stringify(statement.Action).includes('"s3:'));
  }

  test.each(['CreateTaskFn', 'WebhookCreateTaskFn'])('%s may store and delete inline attachments, on the attachment objects of the bucket only', name => {
    expect(s3Statements(attachmentsTemplate, name)).toEqual([{
      Action: ['s3:PutObject', 's3:DeleteObject'],
      Effect: 'Allow',
      Resource: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [expect.stringMatching(/^AttachmentsBucket/), 'Arn'] }, '/attachments/*']] },
    }]);
  });

  test.each(['CreateTaskFn', 'WebhookCreateTaskFn'])('%s gets no S3 grant without an attachments bucket', name => {
    expect(s3Statements(template, name)).toEqual([]);
  });
});

describe('TaskApi construct — confirm-uploads admission cap', () => {
  /** MAX_CONCURRENT_TASKS_PER_USER as the confirm-uploads Lambda receives it. */
  function confirmUploadsCap(template: Template): unknown {
    const confirmUploadsFn = Object.entries(template.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.startsWith('TaskApiConfirmUploadsFn'));
    expect(confirmUploadsFn).toBeDefined();
    return confirmUploadsFn![1].Properties.Environment.Variables.MAX_CONCURRENT_TASKS_PER_USER;
  }

  test('ConfirmUploadsFn gets the per-user cap (default 10), not the handler fallback of 3', () => {
    expect(confirmUploadsCap(createStackWithAttachments().template)).toBe('10');
  });

  test('ConfirmUploadsFn respects custom maxConcurrentTasksPerUser', () => {
    expect(confirmUploadsCap(createStackWithAttachments({ maxConcurrentTasksPerUser: 5 }).template)).toBe('5');
  });
});

describe('TaskApi construct — nudge endpoint (Phase 2)', () => {
  let nudgeTemplate: Template;

  beforeAll(() => {
    const app = new App();
    const stack = new Stack(app, 'NudgeStack');
    const taskTable = new dynamodb.Table(stack, 'TaskTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    });
    const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
    });
    const taskNudgesTable = new dynamodb.Table(stack, 'TaskNudgesTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'nudge_id', type: dynamodb.AttributeType.STRING },
    });
    new TaskApi(stack, 'TaskApi', {
      ...admissionInputs(stack),
      taskTable,
      taskEventsTable,
      taskNudgesTable,
    });
    nudgeTemplate = Template.fromStack(stack);
  });

  test('does NOT create a nudge resource when taskNudgesTable is absent', () => {
    const { template } = createStack();

    const resources = template.findResources('AWS::ApiGateway::Resource');
    const nudgeRes = Object.values(resources).filter(
      r => (r as { Properties?: { PathPart?: string } }).Properties?.PathPart === 'nudge',
    );
    expect(nudgeRes).toHaveLength(0);
  });

  test('creates a /nudge resource when taskNudgesTable is provided', () => {
    nudgeTemplate.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'nudge',
    });
  });

  test('nudge route uses Cognito authorization on POST', () => {
    const methods = nudgeTemplate.findResources('AWS::ApiGateway::Method');
    const nudgePost = Object.values(methods).filter(m => {
      const p = (m as { Properties?: { HttpMethod?: string } }).Properties ?? {};
      return p.HttpMethod === 'POST';
    });
    const cognitoPosts = nudgePost.filter(m =>
      (m as { Properties?: { AuthorizationType?: string } }).Properties?.AuthorizationType === 'COGNITO_USER_POOLS',
    );
    expect(cognitoPosts.length).toBeGreaterThanOrEqual(1);
  });

  test('nudge Lambda has NUDGES_TABLE_NAME and NUDGE_RATE_LIMIT_PER_MINUTE env vars', () => {
    nudgeTemplate.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          NUDGES_TABLE_NAME: Match.anyValue(),
          NUDGE_RATE_LIMIT_PER_MINUTE: '10',
        }),
      },
    });
  });

  test('nudge Lambda has guardrail env vars', () => {
    nudgeTemplate.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          NUDGES_TABLE_NAME: Match.anyValue(),
          GUARDRAIL_ID: 'gr-abc123',
          GUARDRAIL_VERSION: '1',
        }),
      },
    });
  });

  test('nudge Lambda has bedrock:ApplyGuardrail permission', () => {
    nudgeTemplate.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'bedrock:ApplyGuardrail',
            Effect: 'Allow',
          }),
        ]),
      },
    });
  });

  test('respects custom nudgeRateLimitPerMinute', () => {
    const app = new App();
    const stack = new Stack(app, 'CustomNudgeStack');
    const taskTable = new dynamodb.Table(stack, 'TaskTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    });
    const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
    });
    const taskNudgesTable = new dynamodb.Table(stack, 'TaskNudgesTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'nudge_id', type: dynamodb.AttributeType.STRING },
    });
    new TaskApi(stack, 'TaskApi', {
      ...admissionInputs(stack),
      taskTable,
      taskEventsTable,
      taskNudgesTable,
      nudgeRateLimitPerMinute: 25,
    });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          NUDGE_RATE_LIMIT_PER_MINUTE: '25',
        }),
      },
    });
  });
});

describe('TaskApi construct — trace endpoint (design §10.1)', () => {
  let traceTemplate: Template;

  beforeAll(() => {
    const app = new App();
    const stack = new Stack(app, 'TraceStack');
    const taskTable = new dynamodb.Table(stack, 'TaskTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    });
    const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
    });
    const traceBucket = new s3.Bucket(stack, 'TraceBucket');
    new TaskApi(stack, 'TaskApi', {
      ...admissionInputs(stack),
      taskTable,
      taskEventsTable,
      traceArtifactsBucket: traceBucket,
    });
    traceTemplate = Template.fromStack(stack);
  });

  test('does NOT create a trace resource when traceArtifactsBucket is absent', () => {
    const { template } = createStack();

    const resources = template.findResources('AWS::ApiGateway::Resource');
    const pathParts = Object.values(resources).map(r => r.Properties.PathPart);
    expect(pathParts).not.toContain('trace');
  });

  test('creates a GET /tasks/{task_id}/trace resource when traceArtifactsBucket is provided', () => {
    const resources = traceTemplate.findResources('AWS::ApiGateway::Resource');
    const tracePath = Object.values(resources).find(r => r.Properties.PathPart === 'trace');
    expect(tracePath).toBeDefined();

    traceTemplate.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'GET',
      AuthorizationType: 'COGNITO_USER_POOLS',
      ResourceId: Match.anyValue(),
    });
  });

  test('creates the GetTraceUrlFn Lambda with TRACE_ARTIFACTS_BUCKET_NAME env var', () => {
    const functions = traceTemplate.findResources('AWS::Lambda::Function');
    const traceFns = Object.entries(functions).filter(([id]) =>
      id.startsWith('TaskApiGetTraceUrlFn'),
    );
    expect(traceFns).toHaveLength(1);
    const [, resource] = traceFns[0];
    const envVars = resource.Properties.Environment?.Variables;
    expect(envVars).toBeDefined();
    expect(envVars.TRACE_ARTIFACTS_BUCKET_NAME).toBeDefined();
    expect(envVars.TASK_TABLE_NAME).toBeDefined();
  });

  test('grants the handler read-only access to the trace bucket (GetObject, not PutObject)', () => {
    const policies = traceTemplate.findResources('AWS::IAM::Policy');
    const handlerPolicies = Object.entries(policies).filter(([id]) =>
      id.includes('GetTraceUrlFn'),
    );
    expect(handlerPolicies.length).toBeGreaterThan(0);

    const allS3Actions: string[] = [];
    for (const [, resource] of handlerPolicies) {
      const statements = resource.Properties.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actionList = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        for (const a of actionList) {
          if (typeof a === 'string' && a.startsWith('s3:')) {
            allS3Actions.push(a);
          }
        }
      }
    }

    expect(allS3Actions).toContain('s3:GetObject');
    expect(allS3Actions).not.toContain('s3:GetObject*');
    expect(allS3Actions).not.toContain('s3:ListBucket');
    expect(allS3Actions.some(a => a.startsWith('s3:List'))).toBe(false);
    expect(allS3Actions.some(a => a.startsWith('s3:GetBucket'))).toBe(false);
    expect(allS3Actions.some(a => a.startsWith('s3:PutObject'))).toBe(false);
    expect(allS3Actions.some(a => a.startsWith('s3:DeleteObject'))).toBe(false);
    expect(allS3Actions).not.toContain('s3:*');
  });

  test('grants the handler read access to the task table for ownership checks', () => {
    const policies = traceTemplate.findResources('AWS::IAM::Policy');
    const handlerPolicies = Object.entries(policies).filter(([id]) =>
      id.includes('GetTraceUrlFn'),
    );

    const allDdbActions: string[] = [];
    for (const [, resource] of handlerPolicies) {
      const statements = resource.Properties.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actionList = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        for (const a of actionList) {
          if (typeof a === 'string' && a.startsWith('dynamodb:')) {
            allDdbActions.push(a);
          }
        }
      }
    }
    expect(allDdbActions).toContain('dynamodb:GetItem');
    expect(allDdbActions).not.toContain('dynamodb:PutItem');
    expect(allDdbActions).not.toContain('dynamodb:UpdateItem');
  });

  test('trace endpoint uses Cognito authorization (same as other task endpoints)', () => {
    const methods = traceTemplate.findResources('AWS::ApiGateway::Method');
    const traceMethods = Object.values(methods).filter(m =>
      m.Properties.HttpMethod === 'GET',
    );
    const cognitoGetMethods = traceMethods.filter(m => m.Properties.AuthorizationType === 'COGNITO_USER_POOLS');
    expect(cognitoGetMethods.length).toBeGreaterThanOrEqual(4);
  });

  test('GetTraceUrlFn has adequate timeout and memory for SDK cold-start', () => {
    const functions = traceTemplate.findResources('AWS::Lambda::Function');
    const traceFn = Object.values(functions).find(
      f => f.Properties.Environment?.Variables?.TRACE_ARTIFACTS_BUCKET_NAME !== undefined,
    );
    expect(traceFn).toBeDefined();
    expect(traceFn!.Properties.Timeout).toBe(15);
    expect(traceFn!.Properties.MemorySize).toBe(512);
  });
});

describe('MicroVM approval wake wiring', () => {
  const IMAGE_ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:agent';
  let configured: Template;
  let unconfigured: Template;
  function fixture(imageArn?: string): Template {
    const stack = new Stack(new App(), 'ApiTest');
    const table = (id: string, sortKey?: string) => new dynamodb.Table(stack, id, {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      ...(sortKey && { sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING } }),
    });
    new TaskApi(stack, 'Api', {
      ...admissionInputs(stack),
      taskTable: table('Tasks'),
      taskEventsTable: table('Events', 'event_id'),
      taskApprovalsTable: table('Approvals', 'request_id'),
      lambdaMicrovmImageArn: imageArn,
    });
    return Template.fromStack(stack);
  }
  type Statement = { Action: string | string[]; Resource: unknown };
  function grants(template: Template, functionName: string): Statement[] {
    return Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.includes(functionName))
      .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement as Statement[])
      .filter(statement => JSON.stringify(statement.Action).includes('Microvm'));
  }
  beforeAll(() => {
    configured = fixture(IMAGE_ARN);
    unconfigured = fixture();
  });

  test.each(['ApproveTaskFn', 'DenyTaskFn'])('%s gets only Get/Resume against this image', name => {
    expect(grants(configured, name)).toEqual([expect.objectContaining({
      Action: ['lambda:GetMicrovm', 'lambda:ResumeMicrovm'],
      Resource: [IMAGE_ARN, `${IMAGE_ARN}:*`],
    })]);
  });

  test('cancel keeps only Terminate against the same image', () => {
    expect(grants(configured, 'CancelTaskFn')).toEqual([expect.objectContaining({
      Action: 'lambda:TerminateMicrovm', Resource: [IMAGE_ARN, `${IMAGE_ARN}:*`],
    })]);
  });

  test.each(['ApproveTaskFn', 'DenyTaskFn', 'CancelTaskFn'])('%s gets no lifecycle grant without an image', name => {
    expect(grants(unconfigured, name)).toEqual([]);
  });

  test('the decision APIs keep their15s Lambda budget and read worker IDs from saved task metadata', () => {
    const functions = Object.entries(configured.findResources('AWS::Lambda::Function'))
      .filter(([id]) => id.includes('ApproveTaskFn') || id.includes('DenyTaskFn'));
    expect(functions).toHaveLength(2);
    for (const [, resource] of functions) {
      expect(resource.Properties.Timeout).toBe(15);
      expect(resource.Properties.Environment.Variables.MICROVM_IMAGE_IDENTIFIER).toBeUndefined();
    }
  });
});

describe('TaskApi construct — pending approvals', () => {
  test('GetPendingFn may query the approvals table and update its rate-limit rows there, nothing else', () => {
    const stack = new Stack(new App(), 'PendingStack');
    const table = (id: string, sortKey?: string) => new dynamodb.Table(stack, id, {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      ...(sortKey && { sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING } }),
    });
    new TaskApi(stack, 'TaskApi', {
      ...admissionInputs(stack),
      taskTable: table('TaskTable'),
      taskEventsTable: table('TaskEventsTable', 'event_id'),
      taskApprovalsTable: table('ApprovalsTable', 'request_id'),
    });
    const policies = Object.entries(Template.fromStack(stack).findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.startsWith('TaskApiGetPendingFnServiceRoleDefaultPolicy'));
    expect(policies).toHaveLength(1);
    const approvalsTableArn = { 'Fn::GetAtt': [expect.stringMatching(/^ApprovalsTable/), 'Arn'] };
    expect(policies[0][1].Properties.PolicyDocument.Statement).toEqual([
      { Action: 'dynamodb:Query', Effect: 'Allow', Resource: [approvalsTableArn, { 'Fn::Join': ['', [approvalsTableArn, '/index/*']] }] },
      {
        Action: 'dynamodb:UpdateItem',
        Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['RATE#*#PENDING'] } },
        Effect: 'Allow',
        Resource: approvalsTableArn,
      },
    ]);
  });
});

describe('TaskApi construct — stub of the removed GET /repos/{repo_id}/policies', () => {
  // The logical ids the route had while a function served it. Under them, a stack that has
  // the route keeps its three resources and updates the method in place.
  const REPOS = 'TaskApireposF78E1190';
  const REPO_BY_ID = 'TaskApireposrepoidCEF5F92B';
  const POLICIES = 'TaskApireposrepoidpoliciesE6ACDB5F';
  const GET_POLICIES = 'TaskApireposrepoidpoliciesGET57C1D032';
  let template: Template;
  const method = () => template.findResources('AWS::ApiGateway::Method')[GET_POLICIES].Properties;

  beforeAll(() => {
    const stack = new Stack(new App(), 'StubStack');
    const table = (id: string, sortKey?: string) => new dynamodb.Table(stack, id, {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      ...(sortKey && { sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING } }),
    });
    new TaskApi(stack, 'TaskApi', {
      ...admissionInputs(stack),
      taskTable: table('TaskTable'),
      taskEventsTable: table('TaskEventsTable', 'event_id'),
      taskApprovalsTable: table('ApprovalsTable', 'request_id'),
    });
    template = Template.fromStack(stack);
  });

  test('the three resources and the method keep their logical ids', () => {
    const resources = template.findResources('AWS::ApiGateway::Resource');
    expect(Object.keys(resources)).toEqual(expect.arrayContaining([REPOS, REPO_BY_ID, POLICIES]));
    expect(Object.keys(template.findResources('AWS::ApiGateway::Method'))).toContain(GET_POLICIES);
    expect(resources[REPOS].Properties).toMatchObject({
      PathPart: 'repos',
      ParentId: { 'Fn::GetAtt': [expect.stringMatching(/^TaskApi/), 'RootResourceId'] },
    });
    expect(resources[REPO_BY_ID].Properties).toMatchObject({ PathPart: '{repo_id}', ParentId: { Ref: REPOS } });
    expect(resources[POLICIES].Properties).toMatchObject({ PathPart: 'policies', ParentId: { Ref: REPO_BY_ID } });
    expect(method()).toMatchObject({ HttpMethod: 'GET', ResourceId: { Ref: POLICIES } });
  });

  test('API Gateway answers 410 itself, behind the Cognito authorizer, with no function', () => {
    const headers = ['Access-Control-Allow-Origin', 'X-Request-Id'].map(name => `method.response.header.${name}`);
    expect(method()).toMatchObject({
      AuthorizationType: 'COGNITO_USER_POOLS',
      AuthorizerId: { Ref: expect.stringMatching(/^TaskApiAuthorizer/) },
      RequestValidatorId: { Ref: expect.stringMatching(/^TaskApiRequestValidator/) },
      MethodResponses: [{ StatusCode: '410', ResponseParameters: { [headers[0]]: true, [headers[1]]: true } }],
    });
    // toEqual, not toMatchObject: an integration with a function behind it has a Uri.
    expect(method().Integration).toEqual({
      Type: 'MOCK',
      PassthroughBehavior: 'NEVER',
      RequestTemplates: { 'application/json': '{"statusCode": 410}' },
      IntegrationResponses: [{
        StatusCode: '410',
        ResponseTemplates: { 'application/json': expect.any(String) },
        ResponseParameters: { [headers[0]]: "'*'", [headers[1]]: 'context.requestId' },
      }],
    });
  });

  test('the 410 has the body of an error response and names what replaces the listing', () => {
    const body: string = method().Integration.IntegrationResponses[0].ResponseTemplates['application/json'];
    // API Gateway reads `$` and `#` in the template as its own syntax: the request id is the only use.
    expect(body.match(/[$#]/g)).toEqual(['$']);
    expect(JSON.parse(body.replace('$context.requestId', 'request-1'))).toEqual({
      error: {
        code: 'ENDPOINT_REMOVED',
        message: expect.stringMatching(/removed.*user guide.*bgagent pending, or GET \/v1\/pending.*bgagent repo show <owner\/repo> --output json/),
        request_id: 'request-1',
      },
    });
  });
});

describe('TaskApi construct — repo table, budget table and guardrail of each function', () => {
  type Statement = { Action: string | string[]; Effect: string; Resource: unknown };
  let template: Template;

  beforeAll(() => {
    const stack = new Stack(new App(), 'WiringStack');
    const table = (id: string, partitionKey: string, sortKey?: string) => new dynamodb.Table(stack, id, {
      partitionKey: { name: partitionKey, type: dynamodb.AttributeType.STRING },
      ...(sortKey && { sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING } }),
    });
    // Webhooks, presigned uploads and nudges together: all four functions that screen input.
    new TaskApi(stack, 'TaskApi', {
      ...admissionInputs(stack),
      taskTable: table('TaskTable', 'task_id'),
      taskEventsTable: table('TaskEventsTable', 'task_id', 'event_id'),
      webhookTable: table('WebhookTable', 'webhook_id'),
      taskNudgesTable: table('TaskNudgesTable', 'task_id', 'nudge_id'),
      attachmentsBucket: new s3.Bucket(stack, 'AttachmentsBucket'),
      userConcurrencyTable: table('UserConcurrencyTable', 'user_id'),
    });
    template = Template.fromStack(stack);
  });

  /** Properties of the one resource of a type whose logical id starts with the prefix. */
  function resourceOf(type: string, idPrefix: string): Record<string, any> {
    const found = Object.entries(template.findResources(type)).filter(([id]) => id.startsWith(`TaskApi${idPrefix}`));
    expect(found).toHaveLength(1);
    return found[0][1].Properties;
  }
  const environment = (name: string): Record<string, unknown> => resourceOf('AWS::Lambda::Function', name).Environment.Variables;
  const statements = (name: string): Statement[] => resourceOf('AWS::IAM::Policy', `${name}ServiceRoleDefaultPolicy`).PolicyDocument.Statement;

  test.each(['CreateTaskFn', 'WebhookCreateTaskFn', 'ConfirmUploadsFn', 'NudgeTaskFn'])('%s gets the guardrail and may apply it', name => {
    expect(environment(name)).toMatchObject({ GUARDRAIL_ID: 'gr-abc123', GUARDRAIL_VERSION: '1' });
    const applied = statements(name).filter(statement => statement.Action === 'bedrock:ApplyGuardrail');
    expect(applied.map(statement => JSON.stringify(statement.Resource))).toEqual([expect.stringContaining(':guardrail/gr-abc123')]);
    expect(applied.map(statement => statement.Effect)).toEqual(['Allow']);
  });

  test.each(['CreateTaskFn', 'WebhookCreateTaskFn'])('%s gets the repo table and may read it', name => {
    expect(environment(name).REPO_TABLE_NAME).toEqual({ Ref: expect.stringMatching(/^RepoTable/) });
    const read = statements(name).filter(statement => JSON.stringify(statement.Resource).includes('"RepoTable'));
    expect(read.flatMap(statement => statement.Action)).toEqual(expect.arrayContaining(['dynamodb:GetItem']));
  });

  test.each(['CreateTaskFn', 'WebhookCreateTaskFn'])('%s gets the budget table and may read it', name => {
    expect(environment(name).BUDGET_TABLE_NAME).toEqual({ Ref: expect.stringMatching(/^BudgetTable/) });
    const read = statements(name).filter(statement => JSON.stringify(statement.Resource).includes('"BudgetTable'));
    expect(read.flatMap(statement => statement.Action)).toEqual(expect.arrayContaining(['dynamodb:GetItem']));
  });

  // Held by the type check (`mise //cdk:typecheck`), not by jest, which checks no types: once the budget
  // table can be left out, the directive has no error to expect, and that is an error.
  test('the budget table cannot be left out', () => {
    const { budgetTable, ...others } = admissionInputs(new Stack());
    // @ts-expect-error -- budgetTable is missing
    const withoutBudgetTable: ReturnType<typeof admissionInputs> = others;

    expect(Object.keys(withoutBudgetTable)).toEqual(['repoTable', 'guardrailId', 'guardrailVersion']);
  });
});
