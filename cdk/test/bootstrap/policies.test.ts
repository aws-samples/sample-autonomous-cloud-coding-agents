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

import { Stack } from 'aws-cdk-lib';
import { allPolicies } from '../../src/bootstrap/policies';
import { applicationPolicy } from '../../src/bootstrap/policies/application';
import { computeAgentcorePolicy } from '../../src/bootstrap/policies/compute-agentcore';
import { computeEcsPolicy } from '../../src/bootstrap/policies/compute-ecs';
import { computeLambdaMicrovmPolicy } from '../../src/bootstrap/policies/compute-lambda-microvm';
import { infrastructurePolicy } from '../../src/bootstrap/policies/infrastructure';
import { observabilityPolicy } from '../../src/bootstrap/policies/observability';

describe('infrastructurePolicy', () => {
  const stack = new Stack();
  const doc = infrastructurePolicy();
  const json = doc.toJSON();
  const rendered = JSON.stringify(json);

  it('produces valid JSON', () => {
    expect(() => JSON.parse(rendered)).not.toThrow();
  });

  it('is under 6144 characters when serialized', () => {
    // AWS managed policy size limit
    expect(rendered.length).toBeLessThan(6144);
  });

  it('contains the expected SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);

    expect(sids).toEqual([
      'CloudFormationSelf',
      'IAMRolesAndPolicies',
      'IAMPassRole',
      'NestedStackPassRole',
      'VPCNetworking',
      'Route53ResolverDNSFirewall',
    ]);
  });

  it('lets the execution role pass ONLY itself, ONLY to CloudFormation (nested stacks)', () => {
    // CloudFormation creates nested stacks as the execution role and passes that
    // role on to each child, which needs iam:PassRole on the role itself. Keep this
    // narrow: it must never become a general PassRole grant.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{
      Sid: string;
      Action: string | string[];
      Resource: string | string[];
      Condition?: { StringEquals?: Record<string, string | string[]> };
    }>;
    const nested = statements.find((st) => st.Sid === 'NestedStackPassRole')!;
    expect(nested.Action).toEqual('iam:PassRole');
    expect(nested.Resource).toEqual('arn:aws:iam::*:role/cdk-*-cfn-exec-role-*');
    expect(nested.Condition?.StringEquals?.['iam:PassedToService']).toEqual('cloudformation.amazonaws.com');
  });

  it('has unique SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);
    const unique = new Set(sids);

    expect(unique.size).toBe(sids.length);
  });

  it('KEEPS the iam:PassedToService allowlist on IAMPassRole', () => {
    // ADR-021 P2r2-F9 added an UNCONDITIONED `iam:PassRole` to the
    // `compute-lambda-microvm` policy, because the Lambda MicroVMs service presents
    // no usable value for this key. That fix must not spread: this statement covers
    // every role in the stack by prefix, so dropping its condition here would
    // relax ~30 roles to fix two. The narrow statement lives in the conditional
    // per-backend policy precisely so this one can stay as it is.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{
      Sid: string;
      Condition?: { StringEquals?: Record<string, string[]> };
    }>;
    const passRole = statements.find((st) => st.Sid === 'IAMPassRole')!;
    const services = passRole.Condition?.StringEquals?.['iam:PassedToService'];
    expect(services).toBeDefined();
    expect(services).toContain('lambda.amazonaws.com');
  });

  it('covers the expected service prefixes', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    const prefixes = new Set(allActions.map((a) => a.split(':')[0]));

    expect(prefixes).toEqual(
      new Set([
        'cloudformation',
        'iam',
        'ec2',
        'route53resolver',
      ]),
    );
  });
});

describe('IaCRole-ABCA-Application', () => {
  const stack = new Stack();
  const doc = applicationPolicy();
  const json = doc.toJSON();
  const rendered = JSON.stringify(json);

  it('produces valid JSON', () => {
    expect(() => JSON.parse(rendered)).not.toThrow();
  });

  it('is under 6144 characters when serialized', () => {
    // AWS managed policy size limit
    expect(rendered.length).toBeLessThan(6144);
  });

  it('contains the expected SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);

    expect(sids).toEqual([
      'DynamoDB',
      'Lambda',
      'LambdaEventSourceMappings',
      'APIGateway',
      'Cognito',
      'CognitoDomainRead',
      'WAFv2',
      'EventBridge',
      'SQS',
      'SNS',
      'StepFunctions',
      'CloudFront',
      'SecretsManager',
      'SecretsManagerAccountLevel',
    ]);
  });

  it('has unique SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);
    const unique = new Set(sids);

    expect(unique.size).toBe(sids.length);
  });

  it('covers the expected service prefixes', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    const prefixes = new Set(allActions.map((a) => a.split(':')[0]));

    expect(prefixes).toEqual(
      new Set([
        'apigateway',
        'cloudfront',
        'cognito-idp',
        'dynamodb',
        'events',
        'lambda',
        'secretsmanager',
        'sns',
        'sqs',
        'states',
        'wafv2',
      ]),
    );
  });

  it('grants Put/Delete provisioned-concurrency, not just Get (#409)', () => {
    // The Slack-events function pins provisioned concurrency on its `live`
    // alias, so the exec role needs Put (create/update) and Delete (removal),
    // not only the Get verb. Get-without-Put rolled the deploy back with
    // AccessDenied on lambda:PutProvisionedConcurrencyConfig.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    expect(allActions).toContain('lambda:PutProvisionedConcurrencyConfig');
    expect(allActions).toContain('lambda:DeleteProvisionedConcurrencyConfig');
  });

  it('LambdaEventSourceMappings grants tagging (CDK event-source constructs tag the mapping)', () => {
    // Regression guard for #407: DynamoDBEventSource (and peers) tag the
    // created event source mapping, so the exec role needs Tag/UntagResource
    // on event-source-mapping:*. The TagResource granted elsewhere is scoped
    // to function:*/layer:* and does not cover mappings, so a fresh deploy
    // rolled back with AccessDenied on lambda:TagResource. Lock the contract.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string; Action?: string | string[] }>;
    const esm = statements.find((s) => s.Sid === 'LambdaEventSourceMappings');
    expect(esm).toBeDefined();

    const actions = Array.isArray(esm!.Action) ? esm!.Action : [esm!.Action];
    expect(actions).toContain('lambda:TagResource');
    expect(actions).toContain('lambda:UntagResource');
  });

  it('SecretsManager statement allow-lists a secret pattern for every integration that creates a secret', () => {
    // Regression guard for #402: each integration construct that creates a
    // Secrets Manager secret (GitHub token, Slack, Linear, Jira, GitHub
    // screenshot) names it after its construct id, so the CFN exec role's
    // scoped CreateSecret allow-list must carry a matching prefix. A missing
    // pattern is invisible to the service-prefix check above (it's still
    // `secretsmanager:`) but fails the deploy with AccessDenied at
    // CreateSecret time. Jira shipped without its pattern; this locks the
    // contract so the next integration can't repeat it.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{
      Sid: string;
      Resource?: string | string[];
    }>;
    const secretsStatement = statements.find((s) => s.Sid === 'SecretsManager');
    expect(secretsStatement).toBeDefined();

    const resources = Array.isArray(secretsStatement!.Resource)
      ? secretsStatement!.Resource
      : [secretsStatement!.Resource];

    for (const prefix of [
      'GitHubTokenSecret',
      'SlackIntegration',
      'LinearIntegration',
      'JiraIntegration',
      'GitHubScreenshot',
    ]) {
      expect(resources).toContain(`arn:aws:secretsmanager:*:*:secret:${prefix}*`);
    }
  });

  it('SNS statement grants the create + subscribe verbs the OperationalAlerts topic needs (#629)', () => {
    // Per-verb guard (mirrors the #409/#407 provisioned-concurrency and
    // event-source-mapping-tagging guards): a missing verb is invisible to
    // the service-prefix check above (still `sns:`) but rolls back a fresh
    // deploy with AccessDenied. CreateTopic creates the topic;
    // Subscribe/GetTopicAttributes are exercised when `-c alertEmail=...`
    // adds an email subscription.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string; Action?: string | string[] }>;
    const sns = statements.find((s) => s.Sid === 'SNS');
    expect(sns).toBeDefined();
    const actions = Array.isArray(sns!.Action) ? sns!.Action : [sns!.Action];
    for (const action of ['sns:CreateTopic', 'sns:Subscribe', 'sns:GetTopicAttributes']) {
      expect(actions).toContain(action);
    }
  });
});

describe('IaCRole-ABCA-Observability', () => {
  const stack = new Stack();
  const doc = observabilityPolicy();
  const json = doc.toJSON();
  const rendered = JSON.stringify(json);

  it('produces valid JSON', () => {
    expect(() => JSON.parse(rendered)).not.toThrow();
  });

  it('is under 6144 characters when serialized', () => {
    // AWS managed policy size limit
    expect(rendered.length).toBeLessThan(6144);
  });

  it('contains the expected SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);

    expect(sids).toEqual([
      'BedrockGuardrailsAndLogging',
      'CloudWatchLogsAndDashboards',
      'S3CDKAssets',
      'S3ApplicationBuckets',
      'KMSForCDKAssets',
      'KMSCustomerManagedKeys',
      'KMSCustomerManagedKeysLifecycle',
      'ECRForDockerAssets',
      'ECRAuthToken',
      'XRay',
      'SSMParameterStoreForCDK',
      'STSForCDK',
    ]);
  });

  it('has unique SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);
    const unique = new Set(sids);

    expect(unique.size).toBe(sids.length);
  });

  it('covers the expected service prefixes', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    const prefixes = new Set(allActions.map((a) => a.split(':')[0]));

    expect(prefixes).toEqual(
      new Set([
        'bedrock',
        'cloudwatch',
        'ecr',
        'kms',
        'logs',
        's3',
        'ssm',
        'sts',
        'xray',
      ]),
    );
  });

  it('S3ApplicationBuckets grants the bucket-feature actions the stack buckets enable', () => {
    // Regression guard for #404: the exec role must hold a CreateBucket-time
    // action for every feature the application buckets turn on, or a fresh
    // deploy rolls back with AccessDenied at that specific configure call.
    // AttachmentsBucket sets `versioned: true`, so PutBucketVersioning (and
    // GetBucketVersioning for the read/drift path) are required — they were
    // missing, which is how this reached main. The service-prefix check above
    // can't catch it (still `s3:`). If a bucket later enables notifications,
    // CORS, etc., add the matching action here and to the policy together.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{
      Sid: string;
      Action?: string | string[];
    }>;
    const s3Buckets = statements.find((s) => s.Sid === 'S3ApplicationBuckets');
    expect(s3Buckets).toBeDefined();

    const actions = Array.isArray(s3Buckets!.Action)
      ? s3Buckets!.Action
      : [s3Buckets!.Action];

    for (const action of [
      's3:CreateBucket',
      's3:PutEncryptionConfiguration',
      's3:PutLifecycleConfiguration',
      's3:PutBucketVersioning',
      's3:GetBucketVersioning',
    ]) {
      expect(actions).toContain(action);
    }
  });

  it('KMSCustomerManagedKeys grants CreateKey + tag on * (the unscopable create path) (#629)', () => {
    // kms:CreateKey and kms:TagResource must be unconditioned on `*`:
    // the key ARN does not exist at create time and TagResource applies
    // the very tag that scopes the lifecycle statement below.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{
      Sid: string;
      Action?: string | string[];
      Condition?: unknown;
    }>;
    const create = statements.find((s) => s.Sid === 'KMSCustomerManagedKeys');
    expect(create).toBeDefined();
    const actions = Array.isArray(create!.Action) ? create!.Action : [create!.Action];
    expect(actions).toContain('kms:CreateKey');
    expect(actions).toContain('kms:TagResource');
    // The create/read statement must NOT carry policy-mutation actions —
    // those belong to the tag-scoped lifecycle statement.
    expect(actions).not.toContain('kms:PutKeyPolicy');
    expect(actions).not.toContain('kms:ScheduleKeyDeletion');
    expect(create!.Condition).toBeUndefined();
  });

  it('KMSCustomerManagedKeysLifecycle gates key-takeover actions on the ABCA resource tag (#629)', () => {
    // PutKeyPolicy / ScheduleKeyDeletion on `*` would let the deploy role
    // take over or delete any CMK in the account. They are confined to
    // keys carrying the `ABCA=operational-alerts` tag the construct stamps.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{
      Sid: string;
      Action?: string | string[];
      Condition?: { StringEquals?: Record<string, string> };
    }>;
    const lifecycle = statements.find((s) => s.Sid === 'KMSCustomerManagedKeysLifecycle');
    expect(lifecycle).toBeDefined();
    const actions = Array.isArray(lifecycle!.Action) ? lifecycle!.Action : [lifecycle!.Action];
    expect(actions).toContain('kms:PutKeyPolicy');
    expect(actions).toContain('kms:ScheduleKeyDeletion');
    expect(lifecycle!.Condition?.StringEquals?.['aws:ResourceTag/ABCA']).toBe('operational-alerts');
  });
});

describe('IaCRole-ABCA-Compute-AgentCore', () => {
  const stack = new Stack();
  const doc = computeAgentcorePolicy();
  const json = doc.toJSON();
  const rendered = JSON.stringify(json);

  it('produces valid JSON', () => {
    expect(() => JSON.parse(rendered)).not.toThrow();
  });

  it('is under 6144 characters when serialized', () => {
    // AWS managed policy size limit
    expect(rendered.length).toBeLessThan(6144);
  });

  it('contains the expected SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);

    expect(sids).toEqual(['BedrockAgentCore']);
  });

  it('has unique SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);
    const unique = new Set(sids);

    expect(unique.size).toBe(sids.length);
  });

  it('covers the expected service prefixes', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    const prefixes = new Set(allActions.map((a) => a.split(':')[0]));

    expect(prefixes).toEqual(new Set(['bedrock-agentcore']));
  });
});

describe('IaCRole-ABCA-Compute-ECS', () => {
  const stack = new Stack();
  const doc = computeEcsPolicy();
  const json = doc.toJSON();
  const rendered = JSON.stringify(json);

  it('produces valid JSON', () => {
    expect(() => JSON.parse(rendered)).not.toThrow();
  });

  it('is under 6144 characters when serialized', () => {
    // AWS managed policy size limit
    expect(rendered.length).toBeLessThan(6144);
  });

  it('contains the expected SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);

    expect(sids).toEqual(['ECS']);
  });

  it('has unique SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;
    const sids = statements.map((s) => s.Sid);
    const unique = new Set(sids);

    expect(unique.size).toBe(sids.length);
  });

  it('covers the expected service prefixes', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    const prefixes = new Set(allActions.map((a) => a.split(':')[0]));

    expect(prefixes).toEqual(new Set(['ecs']));
  });
});

describe('computeLambdaMicrovmPolicy', () => {
  const stack = new Stack();
  const doc = computeLambdaMicrovmPolicy();
  const json = doc.toJSON();
  const rendered = JSON.stringify(json);

  it('produces valid JSON', () => {
    expect(() => JSON.parse(rendered)).not.toThrow();
  });

  it('is under 6144 characters when serialized', () => {
    // AWS managed policy size limit
    expect(rendered.length).toBeLessThan(6144);
  });

  it('contains the expected SIDs', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Sid: string }>;

    expect(statements.map((s) => s.Sid)).toEqual(['LambdaMicrovms', 'MicrovmPassRoles', 'MicrovmSuspendConfiguration']);
  });

  it('covers the expected service prefixes', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    const prefixes = new Set(allActions.map((a) => a.split(':')[0]));

    expect(prefixes).toEqual(new Set(['lambda', 'iam', 'ssm']));
  });

  it('limits parameter lifecycle and tagging to the ABCA MicroVM suspension switch', () => {
    const statement = stack.resolve(doc).Statement.find((s: { Sid: string }) => s.Sid === 'MicrovmSuspendConfiguration');
    expect(statement.Resource).toBe('arn:aws:ssm:*:*:parameter/backgroundagent-*/microvm-approval-suspend-enabled');
    expect(statement.Action).toEqual([
      'ssm:GetParameters', 'ssm:PutParameter', 'ssm:DeleteParameter',
      'ssm:AddTagsToResource', 'ssm:RemoveTagsFromResource', 'ssm:ListTagsForResource',
    ]);
  });

  describe('MicrovmPassRoles (ADR-021 P2r2-F9)', () => {
    function passRoleStatement() {
      const resolvedDoc = stack.resolve(doc);
      const statements = resolvedDoc.Statement as Array<{
        Sid: string;
        Action: string | string[];
        Resource: string | string[];
        Condition?: unknown;
      }>;
      return statements.find((st) => st.Sid === 'MicrovmPassRoles')!;
    }

    it('carries NO iam:PassedToService condition — the service presents no usable value', () => {
      // The whole point of the statement. `infrastructure`'s IAMPassRole already
      // matches these roles by prefix, but its `iam:PassedToService` allowlist is
      // DENIED on this path: live 2026-08-07, CloudFormation could not pass the
      // build role to CreateMicrovmImage ("...is not authorized to perform:
      // iam:PassRole ... (Service: LambdaMicrovms, Status Code: 403)") while the
      // out-of-band create-image call passed the SAME role successfully with
      // unconditioned operator credentials. Re-adding a condition here re-breaks
      // the CDK-managed image path.
      expect(passRoleStatement().Condition).toBeUndefined();
    });

    it('grants only iam:PassRole', () => {
      expect(passRoleStatement().Action).toBe('iam:PassRole');
    });

    it('is scoped to the build + connector-operator role prefixes only', () => {
      const resources = passRoleStatement().Resource as string[];
      expect(resources).toEqual([
        'arn:aws:iam::*:role/backgroundagent-dev-LambdaMicrovmComputeBuild*',
        'arn:aws:iam::*:role/backgroundagent-dev-LambdaMicrovmComputeConnector*',
        'arn:aws:iam::*:role/backgroundagent-dev-MicrovmBuildRole',
        'arn:aws:iam::*:role/backgroundagent-dev-*-MicrovmBuildRole',
        'arn:aws:iam::*:role/backgroundagent-dev-MicrovmConnectorRole',
        'arn:aws:iam::*:role/backgroundagent-dev-*-MicrovmConnectorRole',
      ]);
      // NOT the stack-wide role prefix the conditioned statement uses: an
      // unconditioned pass on `backgroundagent-dev-*` would drop the
      // iam:PassedToService constraint for every role in the stack to fix two.
      expect(resources).not.toContain('arn:aws:iam::*:role/backgroundagent-dev-*');
    });

    it('does NOT cover the MicroVM execution role', () => {
      // CloudFormation never passes it — the orchestrator does, at RunMicrovm,
      // under its own exact-ARN grant (task-orchestrator.ts). Including it here
      // would extend an unconditioned pass to the role that runs untrusted repo
      // code, for no deploy-time reason. The live physical name is
      // `backgroundagent-dev-LambdaMicrovmComputeExecutionRo-<suffix>`.
      const resources = passRoleStatement().Resource as string[];
      const executionRoleArn =
        'arn:aws:iam::123456789012:role/backgroundagent-dev-LambdaMicrovmComputeExecutionRo-abc123';
      const matches = resources.some((pattern) => {
        const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
        return re.test(executionRoleArn);
      });
      expect(matches).toBe(false);
    });

    it('matches the live physical names CloudFormation generated for both roles', () => {
      // Regression guard on the truncation window: CFN truncates the logical id to
      // fit 64 chars before appending a random suffix, so a pattern that reaches
      // past the cut silently matches nothing. The ROLE-NAME segments below are
      // verbatim from the live run (the build role's is the one in the
      // AccessDenied above) — that is the part the assertion exercises. The
      // account id is the repo's standard placeholder, not the live one: the glob
      // match depends only on the role-name segment, and this is a public sample
      // repo.
      const resources = passRoleStatement().Resource as string[];
      const live = [
        'arn:aws:iam::123456789012:role/backgroundagent-dev-LambdaMicrovmComputeBuildRoleF0-9FxjQbiJC3px',
        'arn:aws:iam::123456789012:role/backgroundagent-dev-LambdaMicrovmComputeConnectorOp-Ab12Cd34Ef56',
      ];
      for (const arn of live) {
        const matched = resources.some((pattern) => {
          const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
          return re.test(arn);
        });
        expect(matched).toBe(true);
      }
    });

    it('limits nested PassRole to the build and operator names of the default or a suffixed stack', () => {
      const resources = passRoleStatement().Resource as string[];
      const matches = (name: string) => resources.some(pattern =>
        new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
          .test(`arn:aws:iam::123456789012:role/${name}`));
      expect(matches('backgroundagent-dev-MicrovmBuildRole')).toBe(true);
      expect(matches('backgroundagent-dev-MicrovmConnectorRole')).toBe(true);
      // A supported stack name such as `backgroundagent-dev-team-b` (#904 review).
      expect(matches('backgroundagent-dev-team-b-MicrovmBuildRole')).toBe(true);
      expect(matches('backgroundagent-dev-team-b-MicrovmConnectorRole')).toBe(true);
      // Role names carry the Region so one stack name can deploy to several Regions (#1085).
      expect(matches('backgroundagent-dev-us-east-1-MicrovmBuildRole')).toBe(true);
      expect(matches('backgroundagent-dev-us-west-2-MicrovmConnectorRole')).toBe(true);
      expect(matches('backgroundagent-dev-team-b-eu-west-1-MicrovmBuildRole')).toBe(true);
      expect(matches('backgroundagent-dev-us-east-1-MicrovmExecutionRole')).toBe(false);
      for (const name of [
        'backgroundagent-dev-MicrovmExecutionRole',
        'backgroundagent-dev-team-b-MicrovmExecutionRole',
        'other-stack-MicrovmBuildRole',
        'backgroundagent-dev-MicrovmBuildRoleOther',
        'backgroundagent-dev-OtherBuildRole',
      ]) {
        expect(matches(name)).toBe(false);
      }
    });
  });

  it('covers both CFN resource types the construct synthesizes', () => {
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );

    // AWS::Lambda::MicrovmImage + AWS::Lambda::NetworkConnector, plus the
    // documented dependent of CreateMicrovmImage.
    expect(allActions).toContain('lambda:CreateMicrovmImage');
    expect(allActions).toContain('lambda:CreateNetworkConnector');
    expect(allActions).toContain('lambda:PassNetworkConnector');
  });

  it('grants NO runtime session lifecycle actions (those belong to the orchestrator role)', () => {
    // A deploy role that can start, suspend, or mint tokens for MicroVMs is a
    // privilege escalation — the orchestrator gets those, per-deployment.
    // Compared as exact actions, not substrings: `lambda:GetMicrovmImage` (which
    // the deploy role legitimately needs) contains `lambda:GetMicrovm`.
    const resolvedDoc = stack.resolve(doc);
    const statements = resolvedDoc.Statement as Array<{ Action: string | string[] }>;
    const allActions = new Set(statements.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    ));

    for (const action of [
      'lambda:RunMicrovm',
      'lambda:GetMicrovm',
      'lambda:TerminateMicrovm',
      'lambda:SuspendMicrovm',
      'lambda:ResumeMicrovm',
      'lambda:CreateMicrovmAuthToken',
      'lambda:CreateMicrovmShellAuthToken',
      'lambda:ConnectMicrovm',
    ]) {
      expect(allActions.has(action)).toBe(false);
    }
  });
});

describe('Cross-policy validation', () => {
  const stack = new Stack();
  const policies = allPolicies();

  it('all SIDs are globally unique across all policies', () => {
    const allSids: string[] = [];

    for (const policy of policies) {
      const resolved = stack.resolve(policy);
      const statements = resolved.Statement as Array<{ Sid: string }>;
      allSids.push(...statements.map((s) => s.Sid));
    }

    const unique = new Set(allSids);
    expect(unique.size).toBe(allSids.length);
  });

  it('returns exactly 6 policies', () => {
    // infrastructure, application, observability, compute-agentcore,
    // compute-ecs, compute-lambda-microvm (ADR-021).
    expect(policies).toHaveLength(6);
  });

  it('every policy is under 6144 character limit', () => {
    for (const policy of policies) {
      const rendered = JSON.stringify(policy.toJSON());
      expect(rendered.length).toBeLessThan(6144);
    }
  });
});
