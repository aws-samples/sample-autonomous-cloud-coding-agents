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

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Template } from 'aws-cdk-lib/assertions';
import type { CloudAssembly } from 'aws-cdk-lib/cx-api';
import { AGENTCORE_AZS_CONTEXT_KEY, AUTO_PIN_AZ_COUNT } from '../../src/constructs/agentcore-azs';
import { CAPABILITY_CATALOG } from '../../src/deployment/capabilities';
import { DEPLOYMENT_FEATURES, DeploymentFeature, FEATURE_CONTEXT_KEYS, LEGACY_DEPLOYMENT_FEATURES } from '../../src/deployment/features';
import { ComputeBackend, resolveComputeBackends } from '../../src/handlers/shared/compute-backend';
import { buildApp } from '../../src/main';
import { AssemblyCensus, inspectAssembly } from '../../src/synthesis/assembly';
import { auditProfile, DEFAULT_BUDGETS, WorkerResult } from '../../src/synthesis/audit';
import { FIXTURE, STRUCTURAL_CONTEXT, SynthesisProfile, synthesisProfiles } from '../../src/synthesis/profiles';
import { projectContext } from '../../src/synthesis/workspace';

/** Application-stack outputs and resource-path markers that only exist with a feature. */
const FEATURE_MARKERS: Readonly<Record<DeploymentFeature, { output?: string; path: string }>> = {
  slack: { output: 'SlackAppManifestJson', path: '/SlackIntegration/' },
  linear: { output: 'LinearWebhookSecretArn', path: '/LinearIntegration/' },
  jira: { output: 'JiraWebhookSecretArn', path: '/JiraIntegration/' },
  deployPreviewScreenshots: { output: 'GitHubWebhookUrl', path: '/GitHubScreenshotIntegration/' },
  agentRegistry: { output: 'RegistryApiUrl', path: '/AgentRegistryStack/' },
  // Tool Gateway publishes no output; its resources are the marker.
  toolGateway: { path: '/ToolGateway/' },
};
const APPLICATION_TEMPLATE = 'backgroundagent-dev.template.json';
/** The role each backend's agent runs as: it carries the model grants. */
const COMPUTE_ROLES: Readonly<Record<ComputeBackend, string>> = {
  'agentcore': '/Runtime/ExecutionRole',
  'ecs': '/EcsAgentCluster/TaskRole',
  'lambda-microvm': '/LambdaMicrovmCompute/ExecutionRole',
};
/**
 * Census cell that synthesizes the legacy topology (no profile): what every stack
 * deployed before ADR-024 runs today.
 */
const LEGACY_CELL = 'agentcore-gw0-reg1-vault0-none';
/** Types whose logical-ID change replaces a resource that holds data (mirrors the CLI's data-loss gate). */
const STATE_BEARING_TYPES = new Set([
  'AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable', 'AWS::SecretsManager::Secret', 'AWS::S3::Bucket',
  'AWS::Cognito::UserPool', 'AWS::KMS::Key', 'AWS::Logs::LogGroup', 'AWS::CloudFormation::Stack',
  'AWS::BedrockAgentCore::Memory', 'AWS::EC2::VPC',
]);
/** Root-stack resource counts of the inline feature cells, reused by the footprint check. */
const featureRootResources = new Map<string, number>();
/**
 * Every synthesized type that is not in STATE_BEARING_TYPES: the data-loss gate does not ask
 * about these. A new type goes here when replacing or deleting it loses no data, installation
 * or ownership; otherwise into STATE_BEARING_TYPES and the gate's list (cli/src/setup-diff.ts).
 */
const STATELESS_TYPES = new Set([
  'AWS::ApiGateway::Account', 'AWS::ApiGateway::Authorizer', 'AWS::ApiGateway::Deployment', 'AWS::ApiGateway::Method',
  'AWS::ApiGateway::RequestValidator', 'AWS::ApiGateway::Resource', 'AWS::ApiGateway::RestApi', 'AWS::ApiGateway::Stage',
  'AWS::Bedrock::Guardrail', 'AWS::Bedrock::GuardrailVersion',
  'AWS::BedrockAgentCore::Gateway', 'AWS::BedrockAgentCore::GatewayTarget', 'AWS::BedrockAgentCore::Runtime',
  'AWS::CDK::Metadata', 'AWS::CloudFront::Distribution', 'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudWatch::Alarm', 'AWS::CloudWatch::Dashboard', 'AWS::Cognito::UserPoolClient', 'AWS::Cognito::UserPoolGroup',
  'AWS::EC2::EIP', 'AWS::EC2::FlowLog', 'AWS::EC2::InternetGateway', 'AWS::EC2::NatGateway', 'AWS::EC2::Route',
  'AWS::EC2::RouteTable', 'AWS::EC2::SecurityGroup', 'AWS::EC2::Subnet', 'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::VPCEndpoint', 'AWS::EC2::VPCGatewayAttachment', 'AWS::ECS::Cluster', 'AWS::ECS::TaskDefinition',
  'AWS::Events::Rule', 'AWS::IAM::ManagedPolicy', 'AWS::IAM::Policy', 'AWS::IAM::Role',
  'AWS::Lambda::Alias', 'AWS::Lambda::EventInvokeConfig', 'AWS::Lambda::EventSourceMapping', 'AWS::Lambda::Function',
  'AWS::Lambda::LayerVersion', 'AWS::Lambda::MicrovmImage', 'AWS::Lambda::NetworkConnector', 'AWS::Lambda::Permission',
  'AWS::Lambda::Version', 'AWS::Logs::Delivery', 'AWS::Logs::DeliveryDestination', 'AWS::Logs::DeliverySource',
  'AWS::Logs::ResourcePolicy', 'AWS::Route53Resolver::FirewallDomainList', 'AWS::Route53Resolver::FirewallRuleGroup',
  'AWS::Route53Resolver::FirewallRuleGroupAssociation', 'AWS::Route53Resolver::ResolverQueryLoggingConfig',
  'AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation', 'AWS::S3::BucketPolicy',
  'AWS::SNS::Subscription', 'AWS::SNS::Topic', 'AWS::SNS::TopicPolicy', 'AWS::SQS::Queue', 'AWS::SQS::QueuePolicy',
  'AWS::SSM::Parameter', 'AWS::StepFunctions::StateMachine', 'AWS::WAFv2::WebACL', 'AWS::WAFv2::WebACLAssociation',
  'Custom::AWS', 'Custom::AgentRegistry', 'Custom::CDKBucketDeployment', 'Custom::LinearWorkloadIdentity',
  'Custom::S3AutoDeleteObjects', 'Custom::VpcRestrictDefaultSG',
]);

async function synthesizeInto(directory: string, profile: SynthesisProfile) {
  const app = await buildApp({
    account: FIXTURE.account,
    region: FIXTURE.region,
    describeAzs: async () => [...FIXTURE.zones],
    resolveCallerAccount: async () => FIXTURE.account,
    appProps: {
      outdir: directory,
      autoSynth: false,
      context: { ...projectContext(path.resolve(__dirname, '../../..')), ...profile.context },
      postCliContext: STRUCTURAL_CONTEXT,
    },
  });
  const assembly = app.synth();
  const census = inspectAssembly(directory);
  const featureCell = /^features-(.+)-inline$/.exec(profile.name);
  if (featureCell) {
    featureRootResources.set(featureCell[1], census.templates.find(template => template.file === APPLICATION_TEMPLATE)!.resources);
  }
  return { assembly, census };
}

// Exercise the same full gate product as the offline census in the normal build.
// Each configuration is synthesized once, including real CDK metadata and
// parent/nested templates for all quota checks.
describe.each(synthesisProfiles())('$name deployment', profile => {
  let directory: string;
  let census: AssemblyCensus;
  let assembly: CloudAssembly;
  let result: WorkerResult;
  let apiPermissions: readonly { id: string; sourceArn: string }[];
  let subnetZones: string[];
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'deployment-profile-'));
    try {
      ({ assembly, census } = await synthesizeInto(directory, profile));
      result = { kind: 'synthesized', census };
      const templates = census.templates.map(({ file }) => ({
        file, template: Template.fromJSON(JSON.parse(readFileSync(path.join(directory, file), 'utf8'))),
      }));
      apiPermissions = templates.flatMap(({ file, template }) => Object.entries(template.findResources('AWS::Lambda::Permission'))
        .filter(([, resource]) => resource.Properties?.Principal === 'apigateway.amazonaws.com')
        .map(([logicalId, resource]) => ({
          id: `${file}/${logicalId}`,
          sourceArn: JSON.stringify(resource.Properties?.SourceArn ?? null),
        })));
      subnetZones = templates.flatMap(({ template }) => Object.values(template.findResources('AWS::EC2::Subnet'))
        .map(resource => resource.Properties.AvailabilityZone as string));
    } catch (error) {
      if (!profile.expectedError) throw error;
      result = { kind: 'rejected', error: error instanceof Error ? error.message : String(error) };
    }
  }, 60_000);
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

  test(profile.expectedError ? 'rejects the over-budget configuration at production synthesis'
    : 'keeps every template within budget', () => {
    const audit = auditProfile(profile, directory, DEFAULT_BUDGETS, false, () => result);
    expect(audit.failures).toEqual([]);
  });

  // A deliberate rejection has no assembly to inspect. The audit above verifies
  // the exact guard and also fails if the configuration unexpectedly synthesizes.
  if (profile.expectedError) return;

  if (profile.context.bedrockModels) {
    test('exercises the model grants after CDK splits the policy of the SessionRole and of each compute role', () => {
      const overflow = census.templates.flatMap(template => template.inventory)
        .filter(resource => resource.type === 'AWS::IAM::ManagedPolicy')
        .map(resource => resource.constructPath ?? '');
      const backends = resolveComputeBackends(profile.context.compute_types, profile.context.compute_type);
      for (const role of ['/AgentSessionRole/Role', ...backends.map(backend => COMPUTE_ROLES[backend])]) {
        expect([role, overflow.some(constructPath => constructPath.includes(`${role}/OverflowPolicy`))]).toEqual([role, true]);
      }
    });
  }

  test('keeps auto-pin at two zones and honors every explicitly pinned zone', () => {
    const override = profile.context[AGENTCORE_AZS_CONTEXT_KEY];
    const expected = Array.isArray(override) ? override
      : FIXTURE.zones.slice(0, AUTO_PIN_AZ_COUNT).map(zone => zone.zoneName);
    expect(subnetZones.sort()).toEqual(expected.flatMap(zone => [zone, zone]).sort());
  });

  test('emits no CDK template-size warnings, including nested stacks', () => {
    const warnings = assembly.stacks.flatMap(stack => stack.messages
      .filter(message => message.level === 'warning' && String(message.entry.data).includes('Template size'))
      .map(message => `${stack.stackName}/${message.id}: ${String(message.entry.data)}`));
    expect(warnings).toEqual([]);
  });

  test('emits no warning for a custom resource on the latest-SDK default or a rule that cdk-nag could not evaluate', () => {
    const warnings = assembly.stacks.flatMap(stack => stack.messages
      .filter(message => message.level === 'warning'
        && /installLatestAwsSdk|CdkNagValidationFailure/.test(String(message.entry.data)))
      .map(message => `${stack.stackName}/${message.id}: ${String(message.entry.data)}`));
    expect(warnings).toEqual([]);
  });

  test('keeps API Gateway Lambda permissions method-scoped without console test-invoke grants', () => {
    expect(apiPermissions.length).toBeGreaterThan(0);
    const offenders = apiPermissions.filter(({ sourceArn }) => {
      const methodScoped = /\/(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\//.test(sourceArn);
      const specificAuthorizer = sourceArn.includes('/authorizers/') && !sourceArn.includes('/authorizers/*');
      return sourceArn.includes('test-invoke-stage') || (!methodScoped && !specificAuthorizer);
    });
    expect(offenders).toEqual([]);
  });

  test('gives every CloudWatch alarm of every template an action (#686)', () => {
    const silent = census.templates.flatMap(({ file }) => {
      const resources = JSON.parse(readFileSync(path.join(directory, file), 'utf8')).Resources ?? {};
      return Object.entries(resources as Record<string, { Type: string; Properties?: { AlarmActions?: unknown[] } }>)
        .filter(([, resource]) => resource.Type === 'AWS::CloudWatch::Alarm' && !resource.Properties?.AlarmActions?.length)
        .map(([logicalId]) => `${file}/${logicalId}`);
    });
    expect(silent).toEqual([]);
  });

  test('keeps stack dependencies one-way for the selected topology', () => {
    const application = 'backgroundagent-dev.template.json';
    const network = 'backgroundagent-dev-network.template.json';
    expect(census.stackDependencies).toEqual(profile.context.networkTopology === 'split'
      ? { [application]: [network], [network]: [] }
      : { [application]: [] });
  });

  /** How the assembly builds each image of agent/Dockerfile. */
  const agentImageSources = () => readdirSync(directory).filter(file => file.endsWith('.assets.json')).flatMap(file => Object.values(
    (JSON.parse(readFileSync(path.join(directory, file), 'utf8')) as {
      dockerImages?: Record<string, { source: { dockerFile?: string; platform?: string; dockerBuildArgs?: Record<string, string> } }>;
    }).dockerImages ?? {},
  )).map(image => image.source).filter(source => source.dockerFile === 'agent/Dockerfile');

  test('builds every image of agent/Dockerfile for linux/arm64 (#1112)', () => {
    // A second layer: the Dockerfile selects its own binaries by the image's architecture.
    const sources = agentImageSources();
    const backends = resolveComputeBackends(profile.context.compute_types, profile.context.compute_type);
    expect(sources.length > 0).toBe(backends.includes('agentcore') || backends.includes('ecs'));
    for (const source of sources) expect(source.platform).toBe('linux/arm64');
  });

  test('classifies every synthesized resource type', () => {
    const types = [...new Set(census.templates.flatMap(template => Object.keys(template.types)))];
    // In neither list, or in both.
    expect(types.filter(type => STATE_BEARING_TYPES.has(type) === STATELESS_TYPES.has(type))).toEqual([]);
  });

  // Shown red: passed APT_REFRESH only to the image scan (seeded locally on af15a956, 2026-12-16)
  test('builds agent/Dockerfile with the build arguments of the image scan, so the scan reads what a deploy ships (#1143)', () => {
    // An argument that one of the two builds passes and the other does not gives two images:
    // the scan then passes on packages a deploy does not have, or fails on ones it does not
    // ship. TARGETPLATFORM and CACHE_BUST are left out of the comparison. They change no
    // content: the asset passes the platform itself, and CACHE_BUST only repeats the copy of
    // the agent's sources.
    const repoRoot = path.join(__dirname, '..', '..', '..');
    // The pull-request job runs this same mise task (security-pr-workflow.test.ts exercises the step).
    const builds = readFileSync(path.join(repoRoot, 'agent', 'mise.toml'), 'utf8').split('\n')
      .filter(line => /docker build .*-t bgagent-local:latest/.test(line));
    expect(builds).toHaveLength(1);
    const scan = [...builds[0].matchAll(/--build-arg ([A-Za-z_]+)=/g)].map(match => match[1])
      .filter(name => name !== 'TARGETPLATFORM' && name !== 'CACHE_BUST').sort();
    for (const source of agentImageSources()) expect(Object.keys(source.dockerBuildArgs ?? {}).sort()).toEqual(scan);
  });

  test('provisions only the selected compute backends across the assembly', () => {
    const resources = census.templates.flatMap(template => template.inventory);
    const count = (type: string): number => resources.filter(resource => resource.type === type).length;
    const backends = resolveComputeBackends(profile.context.compute_types, profile.context.compute_type);
    expect(count('AWS::BedrockAgentCore::Runtime')).toBe(backends.includes('agentcore') ? 1 : 0);
    expect(count('AWS::ECS::Cluster')).toBe(backends.includes('ecs') ? 1 : 0);
    expect(count('AWS::Lambda::NetworkConnector')).toBe(backends.includes('lambda-microvm') ? 2 : 0);
    expect(count('AWS::CDK::Metadata')).toBeGreaterThan(0);
  });

  // Generated from main before ADR-024 (legacy-state-ids.json). A refactor that moves a
  // construct changes its logical ID, and CloudFormation would replace the table or secret
  // in every existing stack. Regenerate only for an intentional, documented migration.
  if (profile.name === LEGACY_CELL) {
    test('keeps the logical IDs of every state-bearing resource of pre-profile stacks', () => {
      const ids = census.templates.flatMap(template => template.inventory
        .filter(resource => STATE_BEARING_TYPES.has(resource.type))
        .map(resource => ({ template: template.file, logicalId: resource.logicalId, type: resource.type })))
        .sort((a, b) => `${a.template}/${a.logicalId}`.localeCompare(`${b.template}/${b.logicalId}`));
      expect(ids).toEqual(JSON.parse(readFileSync(path.join(__dirname, 'legacy-state-ids.json'), 'utf8')));
    });
  }

  test('publishes the deployed features, which bgagent setup preselects from', () => {
    const outputs = JSON.parse(readFileSync(path.join(directory, APPLICATION_TEMPLATE), 'utf8')).Outputs;
    const expected = DEPLOYMENT_FEATURES.filter(feature => {
      const value = profile.context[FEATURE_CONTEXT_KEYS[feature]];
      return typeof value === 'boolean' ? value : LEGACY_DEPLOYMENT_FEATURES[feature];
    });
    expect(outputs.DeploymentFeatures.Value).toBe(expected.join(',') || 'none');
  });

  if (!profile.name.startsWith('features-')) return;

  test('synthesizes exactly the selected optional features', () => {
    const outputs = Object.keys(JSON.parse(readFileSync(path.join(directory, APPLICATION_TEMPLATE), 'utf8')).Outputs ?? {});
    const paths = census.templates.flatMap(template => template.inventory).map(resource => resource.constructPath ?? '');
    for (const feature of DEPLOYMENT_FEATURES) {
      const enabled = profile.context[FEATURE_CONTEXT_KEYS[feature]] === true;
      const marker = FEATURE_MARKERS[feature];
      if (marker.output) expect([feature, outputs.includes(marker.output)]).toEqual([feature, enabled]);
      expect([feature, paths.some(constructPath => constructPath.includes(marker.path))]).toEqual([feature, enabled]);
    }
    const trackers = profile.context.enableLinear === true || profile.context.enableJira === true;
    for (const shared of ['/IterationHeartbeat/', '/StrandedOrchestrationReconciler/', '/WebhookScreeningFailedAlarm/']) {
      expect([shared, paths.some(constructPath => constructPath.includes(shared))]).toEqual([shared, trackers]);
    }
  });

  test('leaves no IAM grant on an omitted tracker\'s secrets or task-table index', () => {
    // Policy documents only: descriptions and nag reasons may name the prefixes.
    const policies = census.templates.flatMap(({ file }) => {
      const resources = JSON.parse(readFileSync(path.join(directory, file), 'utf8')).Resources ?? {};
      return Object.values(resources as Record<string, { Type: string; Properties?: Record<string, unknown> }>)
        .filter(resource => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy', 'AWS::IAM::Role'].includes(resource.Type))
        .map(resource => JSON.stringify([resource.Properties?.PolicyDocument, resource.Properties?.Policies]));
    }).join('\n');
    const markers: ReadonlyArray<readonly [string, string]> = [
      ['enableLinear', 'bgagent-linear-oauth-'],
      ['enableLinear', '/index/LinearIssueIndex'],
      ['enableJira', 'bgagent-jira-oauth-'],
      ['enableJira', '/index/JiraIssueIndex'],
      ['enableSlack', 'bgagent/slack/'],
    ];
    for (const [key, marker] of markers) {
      if (profile.context[key] !== true) expect([marker, policies.includes(marker)]).toEqual([marker, false]);
    }
    // Each enabled tracker's agents can still read its OAuth bundles.
    if (profile.context.enableLinear === true) expect(policies).toContain('bgagent-linear-oauth-');
    if (profile.context.enableJira === true) expect(policies).toContain('bgagent-jira-oauth-');
  });

  test('routes and Lambda permissions exist only for selected integrations', () => {
    const routes: Readonly<Record<string, string>> = {
      enableSlack: '/slack/', enableLinear: '/linear/', enableJira: '/jira/', enableDeployPreviewScreenshots: '/github/',
    };
    for (const [key, segment] of Object.entries(routes)) {
      const present = apiPermissions.some(({ sourceArn }) => sourceArn.includes(segment));
      expect([key, present]).toEqual([key, profile.context[key] === true]);
    }
  });
});

test('names the same state-bearing types as the data-loss gate of bgagent setup', () => {
  const source = readFileSync(path.resolve(__dirname, '../../../cli/src/setup-diff.ts'), 'utf8');
  const gate = /const STATE_BEARING_TYPES.*?\n\]\);/s.exec(source)?.[0] ?? '';
  // ponytail: every single-quoted type name in the text of the map counts as a key, also inside a comment, and a key
  // written any other way is not read. Upgrade path: read the map's keys with the TypeScript compiler API.
  expect([...gate.matchAll(/'(\w+::[^']+)'/g)].map(match => match[1]).sort()).toEqual([...STATE_BEARING_TYPES].sort());
});

describe('deployment-profile footprints', () => {
  // Reuses the cells above when they ran; synthesizes any that were filtered out,
  // so this check does not depend on test order or on the cells passing.
  beforeAll(async () => {
    for (const label of ['minimal', ...DEPLOYMENT_FEATURES]) {
      if (featureRootResources.has(label)) continue;
      const cell = synthesisProfiles().find(candidate => candidate.name === `features-${label}-inline`)!;
      const directory = mkdtempSync(path.join(tmpdir(), 'deployment-footprint-'));
      try {
        await synthesizeInto(directory, cell);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }, 300_000);

  // The wizard shows these numbers; keep the catalog within reach of synthesis.
  test.each(DEPLOYMENT_FEATURES)('catalogs the root-stack footprint of %s', feature => {
    const minimal = featureRootResources.get('minimal');
    const single = featureRootResources.get(feature);
    expect(minimal).toBeDefined();
    expect(single).toBeDefined();
    const delta = single! - minimal!;
    const catalogued = CAPABILITY_CATALOG.features[feature].approximateResources;
    expect(Math.abs(delta - catalogued)).toBeLessThanOrEqual(Math.max(3, Math.ceil(catalogued * 0.15)));
  });
});
