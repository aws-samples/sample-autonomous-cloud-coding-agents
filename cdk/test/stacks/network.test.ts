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
import { BlueprintDefinition } from '../../src/blueprints/definitions';
import { resolveNetworkReservedAzs } from '../../src/constructs/agent-vpc';
import { AGENTCORE_AZS_CONTEXT_KEY } from '../../src/constructs/agentcore-azs';
import { buildApp } from '../../src/main';
import { NetworkTopology, resolveNetworkTopology } from '../../src/stacks/network';
import { AssemblyCensus, inspectAssembly } from '../../src/synthesis/assembly';
import { FIXTURE, STRUCTURAL_CONTEXT } from '../../src/synthesis/profiles';

const APP_NAME = 'backgroundagent-dev';
const NETWORK_NAME = `${APP_NAME}-network`;
const BLUEPRINTS: readonly BlueprintDefinition[] = [
  { id: 'AgentPluginsBlueprint', repo: 'example/plugins', networking: { egressAllowlist: ['packages.example.com'] } },
  {
    id: 'ForkBlueprint',
    repo: 'example/fork',
    networking: { egressAllowlist: ['packages.example.com', '*.internal.example.org'] },
  },
];

type TemplateJson = Record<string, any>;
interface Deployment {
  readonly directory: string;
  readonly census: AssemblyCensus;
  readonly application: TemplateJson;
  /** Nested application templates (for example the MicroVM stack), which can import network exports directly. */
  readonly nested: readonly TemplateJson[];
  readonly network?: TemplateJson;
}

function withoutMetadata(resource: TemplateJson): TemplateJson {
  const { Metadata: _metadata, ...definition } = resource;
  return definition;
}

function isNetworkResource(id: string): boolean {
  return id.startsWith('AgentVpc') || id.startsWith('DnsFirewall');
}

/**
 * Inline, the parent passes network references into nested stacks as parameters;
 * split, the nested template imports the network exports itself. Drop those
 * parameters so both topologies compare equal apart from where networking lives.
 */
function withoutNetworkParameters(resource: TemplateJson): TemplateJson {
  if (resource?.Type !== 'AWS::CloudFormation::Stack') return resource;
  const parameters = Object.fromEntries(Object.entries((resource.Properties.Parameters ?? {}) as Record<string, TemplateJson>)
    .filter(([, value]) => !(typeof value?.Ref === 'string' && isNetworkResource(value.Ref))));
  // The nested template differs accordingly, so its content-addressed URL does too.
  const { Parameters: _parameters, TemplateURL: _url, ...properties } = resource.Properties;
  return { ...resource, Properties: Object.keys(parameters).length ? { ...properties, Parameters: parameters } : properties };
}

/** The exports of a network stack: every output but the mode of its DNS firewall. */
function networkExports(template: TemplateJson): TemplateJson[] {
  const { DnsFirewallMode: _mode, ...exported } = template.Outputs as Record<string, TemplateJson>;
  return Object.values(exported);
}

function importedExports(template: TemplateJson | readonly TemplateJson[]): Set<string> {
  const imports = new Set<string>();
  function visit(value: any): void {
    if (!value || typeof value !== 'object') return;
    if (typeof value['Fn::ImportValue'] === 'string') imports.add(value['Fn::ImportValue']);
    for (const child of Object.values(value)) visit(child);
  }
  visit(template);
  return imports;
}

describe('network topology selection', () => {
  test('defaults to the existing inline ownership', () => {
    expect(resolveNetworkTopology(undefined)).toBe('inline');
    expect(resolveNetworkTopology('inline')).toBe('inline');
    expect(resolveNetworkTopology('split')).toBe('split');
  });

  test.each([[undefined, 0], [0, 0], ['0', 0], [1, 1], ['1', 1], [6, 6]])(
    'accepts reserved AZ slots %p as %p',
    (value, expected) => { expect(resolveNetworkReservedAzs(value)).toBe(expected); },
  );

  test.each(['', ' ', 'typo', true, false, null, -1, 0.5, 7, Infinity])(
    'rejects invalid reserved AZ slots %p',
    value => { expect(() => resolveNetworkReservedAzs(value)).toThrow('networkReservedAzs must be an integer from 0 to 6'); },
  );

  test.each(['', 'typo', true, false, null, 1])('rejects invalid topology %p before an AWS lookup', async value => {
    const describeAzs = jest.fn();
    const resolveCallerAccount = jest.fn();
    await expect(buildApp({
      appProps: { context: { networkTopology: value } }, describeAzs, resolveCallerAccount,
    })).rejects.toThrow('networkTopology must be inline or split');
    expect(describeAzs).not.toHaveBeenCalled();
    expect(resolveCallerAccount).not.toHaveBeenCalled();
  });
});

describe.each(['agentcore', 'ecs', 'lambda-microvm'] as const)('%s network extraction', compute => {
  const directories: string[] = [];
  let inline: Deployment;
  let split: Deployment;
  let threeZones: Deployment;
  let reducedZones: Deployment;
  let network: TemplateJson;

  async function synthesize(topology: NetworkTopology, zones?: readonly string[], reservedAzs = '0'): Promise<Deployment> {
    const directory = mkdtempSync(path.join(tmpdir(), 'network-extraction-'));
    directories.push(directory);
    const app = await buildApp({
      account: FIXTURE.account,
      region: FIXTURE.region,
      describeAzs: async () => [...FIXTURE.zones],
      resolveCallerAccount: async () => FIXTURE.account,
      blueprints: BLUEPRINTS,
      appProps: {
        outdir: directory,
        autoSynth: false,
        context: {
          'stackName': APP_NAME,
          'networkTopology': topology,
          'networkReservedAzs': reservedAzs,
          'compute_types': compute,
          'microvm_nested_stack': true,
          'bedrockGeoRegion': 'global',
          'enableToolGateway': true,
          'enableAgentRegistry': true,
          'enableLinearIdentityVault': true,
          'github:sha': 'fixture-revision',
          ...(zones ? { [AGENTCORE_AZS_CONTEXT_KEY]: zones } : {}),
          ...(compute === 'lambda-microvm' ? {
            microvm_image_identifier: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:fixture-image',
            microvm_image_version: '1',
          } : {}),
        },
        postCliContext: STRUCTURAL_CONTEXT,
      },
    });
    const assembly = app.synth();
    return {
      directory,
      census: inspectAssembly(directory),
      application: assembly.getStackByName(APP_NAME).template,
      nested: readdirSync(directory).filter(file => file.endsWith('.nested.template.json'))
        .map(file => JSON.parse(readFileSync(path.join(directory, file), 'utf8'))),
      ...(topology === 'split' ? { network: assembly.getStackByName(NETWORK_NAME).template } : {}),
    };
  }

  beforeAll(async () => {
    // Blueprint timestamps are intentionally unchanged from main. Fix the clock
    // only for this comparison so it isolates the network ownership change.
    jest.useFakeTimers({ now: new Date('2026-10-02T00:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    inline = await synthesize('inline');
    split = await synthesize('split');
    threeZones = await synthesize('split', FIXTURE.zones.map(zone => zone.zoneName));
    reducedZones = await synthesize('split', FIXTURE.zones.slice(0, 2).map(zone => zone.zoneName), '1');
    network = split.network!;
  }, 60_000);

  afterAll(() => {
    jest.useRealTimers();
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  });

  test('synthesizes two stacks with only application-to-network dependencies and no nag errors', () => {
    expect(inline.census.stackDependencies).toEqual({ [`${APP_NAME}.template.json`]: [] });
    expect(split.census.stackDependencies).toEqual({
      [`${APP_NAME}.template.json`]: [`${NETWORK_NAME}.template.json`],
      [`${NETWORK_NAME}.template.json`]: [],
    });
    expect(inline.census.errors).toEqual([]);
    expect(split.census.errors).toEqual([]);
    expect(JSON.stringify(network)).not.toContain('Fn::ImportValue');
    expect(JSON.stringify([split.application, ...split.nested])).toContain('Fn::ImportValue');
    expect(Object.keys(split.application.Resources).length).toBeLessThan(Object.keys(inline.application.Resources).length - 45);
  });

  test('exports the complete network interface even when this backend leaves a value unused', () => {
    const resources = Object.entries(network.Resources as Record<string, TemplateJson>);
    const vpc = resources.find(([, resource]) => resource.Type === 'AWS::EC2::VPC')!;
    const runtimeGroup = resources.find(([, resource]) => resource.Type === 'AWS::EC2::SecurityGroup'
      && resource.Properties.GroupDescription === 'AgentCore Runtime - egress TCP 443 only')!;
    const privateSubnets = resources.filter(([, resource]) => resource.Type === 'AWS::EC2::Subnet'
      && resource.Properties.Tags.some((tag: { Key: string; Value: string }) => tag.Key === 'aws-cdk:subnet-type' && tag.Value === 'Private'));
    expect(privateSubnets).toHaveLength(2);
    const expected = [
      { Ref: vpc[0] },
      { 'Fn::GetAtt': [runtimeGroup[0], 'GroupId'] },
      ...privateSubnets.map(([id]) => ({ Ref: id })),
    ];
    const outputs = networkExports(network);
    expect(outputs.map(output => JSON.stringify(output.Value)).sort()).toEqual(expected.map(value => JSON.stringify(value)).sort());
    for (const output of outputs) expect(output.Export.Name).toMatch(`${NETWORK_NAME}:ExportsOutput`);
  });

  test('can release the third subnet export by deploying only the two-zone application first', () => {
    const oldExports = new Map(networkExports(threeZones.network!)
      .map(output => [output.Export.Name, output.Value]));
    const reducedNetwork = reducedZones.network!;
    const newExports = new Map(networkExports(reducedNetwork)
      .map(output => [output.Export.Name, output.Value]));
    const removed = [...oldExports.keys()].filter(name => !newExports.has(name));
    expect(removed).toHaveLength(1);
    expect(importedExports([threeZones.application, ...threeZones.nested]).has(removed[0])).toBe(true);

    // Stage one: every import in the target application still resolves in the
    // deployed three-zone network. --exclusively keeps that network unchanged.
    const targetImports = importedExports([reducedZones.application, ...reducedZones.nested]);
    expect(targetImports.has(removed[0])).toBe(false);
    for (const name of targetImports) expect(oldExports.get(name)).toEqual(newExports.get(name));

    // Stage two: the network can drop the unused export and subnet. Remaining
    // exported resources keep their identities and service properties.
    const removedSubnetId = oldExports.get(removed[0]).Ref;
    expect(threeZones.network!.Resources[removedSubnetId].Type).toBe('AWS::EC2::Subnet');
    expect(reducedNetwork.Resources).not.toHaveProperty(removedSubnetId);
    for (const [name, reference] of newExports) {
      expect(oldExports.get(name)).toEqual(reference);
      const resourceId = reference.Ref ?? reference['Fn::GetAtt'][0];
      expect(withoutMetadata(reducedNetwork.Resources[resourceId]))
        .toEqual(withoutMetadata(threeZones.network!.Resources[resourceId]));
    }
    const subnets = Object.entries(reducedNetwork.Resources as Record<string, TemplateJson>)
      .filter(([, resource]) => resource.Type === 'AWS::EC2::Subnet');
    expect(subnets).toHaveLength(4);
    for (const [id, subnet] of subnets) {
      expect(subnet.Properties).toEqual(threeZones.network!.Resources[id].Properties);
    }
    expect(reducedZones.census.errors).toEqual([]);
  });

  test('moves the VPC and DNS definitions with the same logical IDs and service properties', () => {
    const moved = Object.entries(inline.application.Resources).filter(([id]) => isNetworkResource(id));
    expect(moved.length).toBeGreaterThan(45);
    for (const [id, original] of moved) {
      expect(split.application.Resources).not.toHaveProperty(id);
      expect({ [id]: withoutMetadata(network.Resources[id]) }).toEqual({ [id]: withoutMetadata(original as TemplateJson) });
    }
  });

  test('preserves every application data resource and its lifecycle policies', () => {
    const data = Object.entries(inline.application.Resources as Record<string, TemplateJson>)
      .filter(([id, resource]) => ['AWS::DynamoDB::Table', 'AWS::S3::Bucket', 'AWS::SecretsManager::Secret',
        'AWS::Cognito::UserPool', 'AWS::KMS::Key', 'AWS::Logs::LogGroup', 'AWS::BedrockAgentCore::Memory']
        .includes(resource.Type) && !isNetworkResource(id));
    expect(data.length).toBeGreaterThan(20);
    for (const [id, original] of data) {
      expect({ [id]: split.application.Resources[id] }).toEqual({ [id]: original });
    }
    const logs = Object.values(network.Resources as Record<string, TemplateJson>).filter(resource => resource.Type === 'AWS::Logs::LogGroup');
    expect(logs).toHaveLength(2);
    for (const resource of logs) expect(resource).toMatchObject({ DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete' });
  });

  test('keeps shared API routes, CORS, authorizers, permissions and deployment dependencies in the application', () => {
    const apiResources = (template: TemplateJson): TemplateJson => Object.fromEntries(
      Object.entries(template.Resources as Record<string, TemplateJson>)
        .filter(([, resource]) => resource.Type.startsWith('AWS::ApiGateway::') || resource.Type === 'AWS::Lambda::Permission'),
    );
    expect(apiResources(split.application)).toEqual(apiResources(inline.application));
    expect(apiResources(network)).toEqual({});
    // The mode of the DNS firewall is an output of the stack that holds the firewall.
    const { DnsFirewallMode: mode, ...shared } = inline.application.Outputs;
    expect(split.application.Outputs).toEqual(shared);
    expect(network.Outputs.DnsFirewallMode).toEqual(mode);
  });

  test('resolves network imports to the same references without changing application service properties', () => {
    const exports = new Map(networkExports(network)
      .map(output => [JSON.stringify(output.Export.Name), output.Value]));
    const imports = new Set<string>();
    const versionOf = (template: TemplateJson): [string, TemplateJson] => {
      const versions = Object.entries(template.Resources as Record<string, TemplateJson>)
        .filter(([id, resource]) => resource.Type === 'AWS::Lambda::Version' && id.startsWith('TaskOrchestratorOrchestratorFnCurrentVersion'));
      expect(versions).toHaveLength(1);
      return versions[0];
    };
    const [beforeVersionId, beforeVersion] = versionOf(inline.application);
    const [afterVersionId, afterVersion] = versionOf(split.application);
    expect(withoutMetadata(afterVersion)).toEqual(withoutMetadata(beforeVersion));
    // The ECS orchestrator's environment names the private subnets: by reference
    // inline, by import in the split topology. The logical ID of its version hashes
    // that, so map this one immutable version ID there. On the other backends, and
    // for the guardrail version on every backend, both templates must have the same ID.
    const originalId = (id: string): string => compute === 'ecs' && id === afterVersionId ? beforeVersionId : id;
    function normalize(value: any): any {
      if (Array.isArray(value)) return value.map(normalize);
      if (value && typeof value === 'object') {
        if (Object.hasOwn(value, 'Fn::ImportValue')) {
          const name = JSON.stringify(value['Fn::ImportValue']);
          expect(exports.has(name)).toBe(true);
          imports.add(name);
          return exports.get(name);
        }
        return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'Metadata')
          .map(([key, child]) => [key, normalize(child)]));
      }
      return typeof value === 'string' ? originalId(value) : value;
    }
    for (const [id, resource] of Object.entries(split.application.Resources as Record<string, TemplateJson>)
      .filter(([, value]) => value.Type !== 'AWS::CDK::Metadata')) {
      const key = originalId(id);
      expect({ [key]: normalize(withoutNetworkParameters(resource)) })
        .toEqual({ [key]: normalize(withoutNetworkParameters(inline.application.Resources[key])) });
    }
    // Nested application stacks (MicroVM) import their network references directly.
    for (const name of importedExports(split.nested)) {
      expect(exports.has(JSON.stringify(name))).toBe(true);
      imports.add(JSON.stringify(name));
    }
    expect(imports.size).toBeGreaterThan(0);
    expect(imports.size).toBeLessThanOrEqual(exports.size);
    const applicationIds = new Set(Object.keys(split.application.Resources).map(originalId));
    for (const [id, resource] of Object.entries(inline.application.Resources as Record<string, TemplateJson>)
      .filter(([key]) => !applicationIds.has(key))) {
      expect({ [id]: withoutMetadata(network.Resources[id]) }).toEqual({ [id]: withoutMetadata(resource) });
    }
  });

  test('feeds the same Blueprint domain configuration into DNS and repository provisioning', () => {
    const additional = Object.values(network.Resources as Record<string, TemplateJson>)
      .find(resource => resource.Type === 'AWS::Route53Resolver::FirewallDomainList' && resource.Properties.Name === 'blueprint-additional');
    // This deployment has Linear and Jira: their hosts follow the Blueprint domains.
    expect(additional!.Properties.Domains).toEqual([
      'packages.example.com', '*.internal.example.org', 'api.linear.app', 'api.atlassian.com', '*.webtrigger.atlassian.app',
    ]);
    const repositories = Object.entries(split.application.Resources as Record<string, TemplateJson>)
      .filter(([id, resource]) => resource.Type === 'Custom::AWS'
        && BLUEPRINTS.some(blueprint => id.startsWith(`${blueprint.id}RepoConfigCR`)))
      .map(([, resource]) => {
        const create = resource.Properties.Create;
        const serialized = typeof create === 'string' ? create
          : create['Fn::Join'][1].map((part: unknown) => typeof part === 'string' ? part : 'table-name').join('');
        return JSON.parse(serialized).parameters;
      });
    expect(repositories).toHaveLength(2);
    for (const blueprint of BLUEPRINTS) {
      const write = repositories.find(parameters => parameters.Key.repo.S === blueprint.repo)!;
      expect(write.ExpressionAttributeValues[':egress_allowlist']).toEqual({
        L: blueprint.networking!.egressAllowlist!.map(S => ({ S })),
      });
    }
  });

  test('keeps deployment attribution on both stacks without tagging replacement-sensitive DNS logging resources', () => {
    for (const template of [split.application, network]) {
      const functions = Object.entries(template.Resources as Record<string, TemplateJson>)
        .filter(([, resource]) => resource.Type === 'AWS::Lambda::Function');
      for (const [id, fn] of functions) {
        expect(fn.Properties.Environment?.Variables?.AWS_SDK_UA_APP_ID).toBe(`uksb-wt64nei4u6#${APP_NAME}`);
        // Core CDK providers use generic CfnResource without a TagManager;
        // require parity with their existing tags as well as attributed SDK calls.
        expect(fn.Properties.Tags).toEqual(inline.application.Resources[id].Properties.Tags);
      }
      const tagged = functions.filter(([, fn]) => fn.Properties.Tags);
      expect(tagged.length).toBeGreaterThan(0);
      for (const [, fn] of tagged) {
        expect(fn.Properties.Tags).toEqual(expect.arrayContaining([
          { Key: 'github:sha', Value: 'fixture-revision' },
          { Key: 'compute_type', Value: compute },
        ]));
      }
    }
    for (const resource of Object.values(network.Resources as Record<string, TemplateJson>)
      .filter(candidate => ['AWS::Route53Resolver::ResolverQueryLoggingConfig',
        'AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation'].includes(candidate.Type))) {
      expect(resource.Properties).not.toHaveProperty('Tags');
    }
  });

  test('emits compact JSON for both top-level stacks and every nested template', () => {
    for (const template of split.census.templates) {
      expect(readFileSync(path.join(split.directory, template.file), 'utf8')).not.toContain('\n  ');
    }
  });
});

describe('DNS firewall settings in the split topology', () => {
  test('dnsFirewallEnforce reaches the rule group of the network stack, and without Linear and Jira no tracker host is listed', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'network-dns-'));
    try {
      const app = await buildApp({
        account: FIXTURE.account,
        region: FIXTURE.region,
        describeAzs: async () => [...FIXTURE.zones],
        resolveCallerAccount: async () => FIXTURE.account,
        blueprints: BLUEPRINTS,
        appProps: {
          outdir: directory,
          autoSynth: false,
          context: { networkTopology: 'split', dnsFirewallEnforce: 'true', enableLinear: false, enableJira: false },
          postCliContext: STRUCTURAL_CONTEXT,
        },
      });
      const resources = Object.values(app.synth().getStackByName(NETWORK_NAME).template.Resources as Record<string, TemplateJson>);

      const ruleGroup = resources.find(resource => resource.Type === 'AWS::Route53Resolver::FirewallRuleGroup')!;
      expect(ruleGroup.Properties.FirewallRules.map((rule: TemplateJson) => [rule.Priority, rule.Action, rule.BlockResponse]))
        .toEqual([[100, 'ALLOW', undefined], [200, 'ALLOW', undefined], [300, 'BLOCK', 'NODATA']]);
      const additional = resources.find(resource => resource.Properties?.Name === 'blueprint-additional')!;
      expect(additional.Properties.Domains).toEqual(['packages.example.com', '*.internal.example.org']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('DNS firewall mode output', () => {
  test.each([
    ['inline', 'without the key', 'ALERT', {}],
    ['inline', 'with false, as cdk.json holds it', 'ALERT', { dnsFirewallEnforce: false }],
    ['inline', 'with "true", as -c passes it', 'BLOCK', { dnsFirewallEnforce: 'true' }],
    ['split', 'without the key', 'ALERT', {}],
    ['split', 'with false, as cdk.json holds it', 'ALERT', { dnsFirewallEnforce: false }],
    ['split', 'with "true", as -c passes it', 'BLOCK', { dnsFirewallEnforce: 'true' }],
  ] as const)('%s topology, %s: %s on the stack that holds the rule group, and on no other template', async (networkTopology, _case, mode, context) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'network-dns-mode-'));
    try {
      const app = await buildApp({
        account: FIXTURE.account,
        region: FIXTURE.region,
        describeAzs: async () => [...FIXTURE.zones],
        resolveCallerAccount: async () => FIXTURE.account,
        appProps: {
          outdir: directory,
          autoSynth: false,
          context: { networkTopology, ...context },
          postCliContext: STRUCTURAL_CONTEXT,
        },
      });
      app.synth();
      // Every template of the assembly, nested ones included: [file, holds the rule group, the output's value].
      const templates = readdirSync(directory).filter(file => file.endsWith('.template.json')).map(file => {
        const template: TemplateJson = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
        const holdsRuleGroup = Object.values((template.Resources ?? {}) as Record<string, TemplateJson>)
          .some(resource => resource.Type === 'AWS::Route53Resolver::FirewallRuleGroup');
        return [file, holdsRuleGroup, template.Outputs?.DnsFirewallMode?.Value];
      });
      expect(templates.length).toBeGreaterThan(1);
      expect(templates.filter(([, holdsRuleGroup, value]) => holdsRuleGroup || value !== undefined))
        .toEqual([[`${networkTopology === 'split' ? NETWORK_NAME : APP_NAME}.template.json`, true, mode]]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
