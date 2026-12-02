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
import * as os from 'os';
import * as path from 'path';
import { App, CfnResource, NestedStack, STACK_RESOURCE_LIMIT_CONTEXT, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import {
  AGENTCORE_AZS_CONTEXT_KEY,
  AvailabilityZoneInfo,
  DescribeAzsFn,
  ResolveCallerAccountFn,
} from '../src/constructs/agentcore-azs';
import { BuildAppOptions, buildApp } from '../src/main';

/**
 * These tests drive the real `main.ts` wiring rather than a re-implementation of
 * it, so that deleting the AZ resolution, failing to thread the prop into
 * `AgentStack`, or annotating a scope CDK does not collect all fail here.
 *
 * `Template.fromStack` / `Annotations.fromStack` read the synthesized **stack
 * artifact** with validation skipped — which is exactly the seam that matters:
 * annotations attached to the `App` node never reach a stack artifact.
 */

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const STACK_NAME = 'backgroundagent-dev';

const ZONES: AvailabilityZoneInfo[] = [
  { zoneName: 'us-east-1a', zoneId: 'use1-az2' }, // supported
  { zoneName: 'us-east-1b', zoneId: 'use1-az4' }, // supported
  { zoneName: 'us-east-1c', zoneId: 'use1-az6' }, // unsupported
  { zoneName: 'us-east-1d', zoneId: 'use1-az1' }, // supported
];

const okZones: DescribeAzsFn = async () => ZONES;
const okAccount: ResolveCallerAccountFn = async () => ACCOUNT;

function app(options: BuildAppOptions = {}): Promise<App> {
  return buildApp({
    account: ACCOUNT,
    region: REGION,
    describeAzs: okZones,
    resolveCallerAccount: okAccount,
    ...options,
  });
}

function stackOf(built: App): Stack {
  return built.node.findChild(STACK_NAME) as Stack;
}

describe('buildApp — AgentCore AZ wiring', () => {
  it('threads auto-pinned zones all the way into the VPC subnets', async () => {
    const template = Template.fromStack(stackOf(await app()));

    // Sorted supported names capped at 2 => us-east-1a + us-east-1b, one public
    // and one private subnet each.
    template.resourceCountIs('AWS::EC2::Subnet', 4);
    template.hasResourceProperties('AWS::EC2::Subnet', { AvailabilityZone: 'us-east-1a' });
    template.hasResourceProperties('AWS::EC2::Subnet', { AvailabilityZone: 'us-east-1b' });
    // The unsupported zone must never appear.
    const subnets = template.findResources('AWS::EC2::Subnet');
    const azs = Object.values(subnets).map(s => s.Properties?.AvailabilityZone);
    expect(azs).not.toContain('us-east-1c');
    expect(new Set(azs)).toEqual(new Set(['us-east-1a', 'us-east-1b']));
  });

  it('pins from the context override on the env-agnostic path', async () => {
    // An assembly synthesized without credentials has no account to read the
    // zone mapping from, so the override is the only mechanism available there.
    const built = await buildApp({
      account: undefined,
      region: undefined,
      appProps: { context: { [AGENTCORE_AZS_CONTEXT_KEY]: ['us-east-1b', 'us-east-1c'] } },
    });
    const template = Template.fromStack(stackOf(built));
    template.hasResourceProperties('AWS::EC2::Subnet', { AvailabilityZone: 'us-east-1b' });
    template.hasResourceProperties('AWS::EC2::Subnet', { AvailabilityZone: 'us-east-1c' });
    Annotations.fromStack(stackOf(built)).hasNoError('*', Match.stringLikeRegexp('AgentCore AZs'));
  });

  it('surfaces a lookup failure as a stack-artifact ERROR (regression: annotations were dropped)', async () => {
    // Previously the resolver annotated the App node, which CDK never collects
    // into a stack artifact — a failed lookup produced a clean, silent synth and
    // then the NotStabilized rollback this feature exists to prevent.
    const built = await app({
      describeAzs: async () => {
        throw new Error('AccessDeniedException');
      },
    });
    Annotations.fromStack(stackOf(built)).hasError(
      '*',
      Match.stringLikeRegexp('Could not resolve AgentCore-supported availability zones'),
    );
  });

  it('records the failure at error level in the assembly (what the CLI fails on)', async () => {
    // In-process `app.synth()` does not throw on error annotations; the CDK CLI
    // is what refuses to continue ("Synthesis finished with errors", exit 1) when
    // a stack artifact carries an error-level message. Verified against the CLI
    // in this tree, so this asserts exactly that condition — every real synth
    // path (mise //cdk:synth, cdk deploy, build.yml) goes through the CLI.
    const built = await app({
      describeAzs: async () => {
        throw new Error('AccessDeniedException');
      },
    });
    const messages = built.synth().getStackByName(STACK_NAME).messages;
    const errors = messages.filter(m => m.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].entry.data).toContain('[AgentCore AZs]');
    expect(errors[0].entry.data).toContain('Could not resolve AgentCore-supported availability zones');
  });

  it('attaches AZ lookup errors to the network stack in the split topology', async () => {
    const built = await app({
      appProps: { context: { networkTopology: 'split' } },
      describeAzs: async () => { throw new Error('AccessDeniedException'); },
    });
    const assembly = built.synth();
    const errors = assembly.getStackByName(`${STACK_NAME}-network`).messages.filter(message => message.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].entry.data).toContain('Could not resolve AgentCore-supported availability zones');
    expect(assembly.getStackByName(STACK_NAME).messages.filter(message => message.level === 'error')).toEqual([]);
  });

  it('surfaces the unpinned env-agnostic case as a stack-artifact WARNING', async () => {
    const built = await buildApp({ account: undefined, region: undefined });
    Annotations.fromStack(stackOf(built)).hasWarning(
      '*',
      Match.stringLikeRegexp('without a bound account/region'),
    );
  });

  it('leaves the VPC unpinned (Fn::GetAZs) when no zones resolve', async () => {
    const built = await buildApp({ account: undefined, region: undefined });
    Template.fromStack(stackOf(built)).hasResourceProperties('AWS::EC2::Subnet', {
      AvailabilityZone: { 'Fn::Select': Match.arrayWith([{ 'Fn::GetAZs': '' }]) },
    });
  });

  it('propagates a malformed override as a synth-time throw', async () => {
    await expect(
      buildApp({
        account: ACCOUNT,
        region: REGION,
        appProps: { context: { [AGENTCORE_AZS_CONTEXT_KEY]: 'us-east-1b' } },
      }),
    ).rejects.toThrow(/must be a JSON array of availability-zone names/);
  });
});

describe('buildApp — deferred migration settings', () => {
  test.each([
    { blueprintProvisioning: 'legacy' },
    { blueprintProvisioning: 'prepare' },
    { blueprintProvisioning: 'adopt' },
    { blueprintProvisioning: 'managed' },
    { guardrailVersionMigration: { logicalId: 'ExistingVersion', configurationHash: 'a'.repeat(64) } },
  ])('refuses to ignore experimental context %j before resolving AWS inputs', async context => {
    const lookup = jest.fn(okZones);
    await expect(app({ describeAzs: lookup, appProps: { context } }))
      .rejects.toThrow('needs a separate recovery plan; do not drop this setting and deploy over it');
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('buildApp — compact template output', () => {
  // Read the emitted artifact: parsing with Template.fromStack loses indentation.
  // synthesis/deployment.test.ts owns byte budgets across the full profile product.
  let templateText: string;

  beforeAll(async () => {
    const built = await app();
    templateText = fs.readFileSync(
      built.synth().getStackByName(STACK_NAME).templateFullPath,
      'utf8',
    );
  });

  it('emits the template without pretty-print indentation', () => {
    // Assert the shape, not the saving, so the test does
    // not need re-baselining every time a resource is added.
    expect(templateText).not.toContain('\n  ');
  });
});

describe('buildApp — production resource ceiling', () => {
  describe.each(['parent', 'nested'] as const)('%s template', kind => {
    test.each([490, 491])('enforces the boundary at %i resources without the census', async count => {
      const built = await app();
      const parent = new Stack(built, 'BudgetProbe', { analyticsReporting: false });
      const scope = kind === 'nested' ? new NestedStack(parent, 'Child') : parent;
      for (let i = 0; i < count; i++) {
        new CfnResource(scope, `Handle${i}`, { type: 'AWS::CloudFormation::WaitConditionHandle' });
      }
      if (count === 490) {
        expect(() => built.synth()).not.toThrow();
      } else {
        expect(() => built.synth()).toThrow(/491 is greater than allowed maximum of 490:/);
      }
    });
  });

  test.each([480, '480'])('honors a stricter numeric or CLI-string ceiling: %s', async limit => {
    const built = await app({ appProps: { context: { [STACK_RESOURCE_LIMIT_CONTEXT]: limit } } });
    const probe = new Stack(built, 'BudgetProbe', { analyticsReporting: false });
    for (let i = 0; i < 481; i++) {
      new CfnResource(probe, `Handle${i}`, { type: 'AWS::CloudFormation::WaitConditionHandle' });
    }
    expect(() => built.synth()).toThrow(/481 is greater than allowed maximum of 480:/);
  });

  test.each([500, '500', 0, -1, 490.5, null, true, 'invalid', ''])(
    'rejects an invalid or weakened resource ceiling before resolving AWS inputs: %s',
    async limit => {
      const lookup = jest.fn(okZones);
      await expect(app({
        describeAzs: lookup,
        appProps: { context: { [STACK_RESOURCE_LIMIT_CONTEXT]: limit } },
      })).rejects.toThrow(`Context '${STACK_RESOURCE_LIMIT_CONTEXT}' must be an integer from 1 to 490`);
      expect(lookup).not.toHaveBeenCalled();
    },
  );
});

describe('buildApp — custom resource SDK', () => {
  it('has every AwsCustomResource call AWS with the SDK of the Lambda runtime', async () => {
    const customs = Object.values(Template.fromStack(stackOf(await app())).findResources('Custom::AWS'));
    expect(customs.length).toBeGreaterThan(0);
    expect(customs.map(custom => custom.Properties.InstallLatestAwsSdk)).toEqual(customs.map(() => false));
  });
});

describe('buildApp — account-level logging owner (#1085)', () => {
  const MINIMAL = { slack: false, linear: false, jira: false, deployPreviewScreenshots: false, agentRegistry: false, toolGateway: false };
  let profileRoot: string;
  beforeEach(() => { profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-main-profile-')); });
  afterEach(() => { fs.rmSync(profileRoot, { recursive: true, force: true }); });

  const outputs = async (options: BuildAppOptions = {}) =>
    Template.fromStack(stackOf(await app({ profileRoot, ...options }))).toJSON().Outputs;

  it('reads the setting from the profile: a non-owner creates no account-level logging', async () => {
    fs.writeFileSync(path.join(profileRoot, 'abca.deployment.json'), JSON.stringify({ schemaVersion: 1, features: MINIMAL, accountLoggingOwner: false }));
    const built = await app({ profileRoot });
    const template = Template.fromStack(stackOf(built));
    expect(template.toJSON().Outputs.AccountLoggingOwner.Value).toBe('false');
    expect(Object.keys(template.findResources('AWS::ApiGateway::Account'))).toEqual([]);
    expect(JSON.stringify(template.toJSON())).not.toContain('putModelInvocationLoggingConfiguration');
  });

  it('owns the settings without a profile, as every deployment did before', async () => {
    expect((await outputs()).AccountLoggingOwner.Value).toBe('true');
  });

  it('lets context override the profile', async () => {
    fs.writeFileSync(path.join(profileRoot, 'abca.deployment.json'), JSON.stringify({ schemaVersion: 1, features: MINIMAL, accountLoggingOwner: false }));
    const built = await app({ profileRoot, appProps: { context: { accountLoggingOwner: 'true' } } });
    expect(Template.fromStack(stackOf(built)).toJSON().Outputs.AccountLoggingOwner.Value).toBe('true');
  });
});

describe('buildApp — deployment identity (#1085)', () => {
  /**
   * Every AWS::Lambda::Function of the stack and its nested stacks, keyed by logical id.
   * The functions of CDK's own custom-resource providers (`Custom...ProviderHandler...`:
   * S3 auto-delete, default security group restriction) are left out: they are not ABCA
   * handlers, write no metric lines, and the aspect only covers `lambda.Function` constructs.
   */
  const lambdasOf = (stack: Stack): Array<[string, { Properties?: { Environment?: { Variables?: Record<string, unknown> } } }]> => {
    const nested = stack.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child));
    return [stack, ...nested]
      .flatMap(s => Object.entries(Template.fromStack(s).findResources('AWS::Lambda::Function')))
      .filter(([id]) => !/^Custom\w+ProviderHandler/.test(id));
  };

  it('names the deployment on every Lambda function of the default stack', async () => {
    const functions = lambdasOf(stackOf(await app()));
    expect(functions.length).toBeGreaterThan(10);
    const missing = functions
      .filter(([, fn]) => fn.Properties?.Environment?.Variables?.ABCA_DEPLOYMENT_ID !== STACK_NAME)
      .map(([id]) => id);
    expect(missing).toEqual([]);
  });

  it('sets ABCA_LEGACY_INTEGRATION_SECRETS=false only when the legacy grants are retired', async () => {
    const flag = async (context: Record<string, unknown>) => lambdasOf(stackOf(await app({ appProps: { context } })))
      .map(([, fn]) => fn.Properties?.Environment?.Variables?.ABCA_LEGACY_INTEGRATION_SECRETS);
    expect(new Set(await flag({}))).toEqual(new Set([undefined]));
    const retired = await flag({ legacyIntegrationSecretGrants: false });
    expect(retired.every(value => value === 'false')).toBe(true);
  });

  it.each(['slack', 'webhook'])('rejects the reserved stack name %s', async name => {
    await expect(app({ appProps: { context: { stackName: name } } }))
      .rejects.toThrow(`Stack name '${name}' is reserved`);
  });
});
