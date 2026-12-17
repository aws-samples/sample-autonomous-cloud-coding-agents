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

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { DnsFirewall, trackerEgressDomains } from '../../src/constructs/dns-firewall';

function createStack(props?: Partial<ConstructorParameters<typeof DnsFirewall>[2]>, context?: Record<string, unknown>): Template {
  const app = new App({ context });
  const stack = new Stack(app, 'TestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
  });
  const vpc = new ec2.Vpc(stack, 'Vpc');

  new DnsFirewall(stack, 'DnsFirewall', {
    vpc,
    ...props,
  });

  return Template.fromStack(stack);
}

describe('DnsFirewall', () => {
  test('creates 3 firewall domain lists', () => {
    const template = createStack();
    template.resourceCountIs('AWS::Route53Resolver::FirewallDomainList', 3);
  });

  test('creates platform baseline domain list with expected domains', () => {
    const template = createStack();
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'platform-baseline',
      Domains: [
        'github.com',
        'api.github.com',
        '*.githubusercontent.com',
        'registry.npmjs.org',
        '*.npmjs.org',
        'pypi.org',
        '*.pypi.org',
        'files.pythonhosted.org',
        '*.amazonaws.com',
      ],
    });
  });

  test('creates additional domain list with placeholder when no additional domains', () => {
    const template = createStack();
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'blueprint-additional',
      Domains: ['placeholder.invalid'],
    });
  });

  test('uses placeholder when additionalAllowedDomains is empty array', () => {
    const template = createStack({ additionalAllowedDomains: [] });
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'blueprint-additional',
      Domains: ['placeholder.invalid'],
    });
  });

  test('creates additional domain list with provided domains', () => {
    const template = createStack({
      additionalAllowedDomains: ['npm.internal.example.com', '*.private-registry.io'],
    });
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'blueprint-additional',
      Domains: ['npm.internal.example.com', '*.private-registry.io'],
    });
  });

  test('deduplicates additional domains', () => {
    const template = createStack({
      additionalAllowedDomains: ['example.com', 'other.com', 'example.com'],
    });
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'blueprint-additional',
      Domains: ['example.com', 'other.com'],
    });
  });

  test('creates block-all domain list', () => {
    const template = createStack();
    template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', {
      Name: 'block-all',
      Domains: ['*'],
    });
  });

  test('creates a firewall rule group', () => {
    const template = createStack();
    template.resourceCountIs('AWS::Route53Resolver::FirewallRuleGroup', 1);
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      Name: 'agent-egress-policy',
    });
  });

  test('rule group contains 3 rules with correct priorities and domain list references', () => {
    const template = createStack();
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      FirewallRules: [
        Match.objectLike({
          Action: 'ALLOW',
          Priority: 100,
          FirewallDomainListId: Match.objectLike({
            'Fn::GetAtt': Match.arrayWith([Match.stringLikeRegexp('BaselineDomainList')]),
          }),
        }),
        Match.objectLike({
          Action: 'ALLOW',
          Priority: 200,
          FirewallDomainListId: Match.objectLike({
            'Fn::GetAtt': Match.arrayWith([Match.stringLikeRegexp('AdditionalDomainList')]),
          }),
        }),
        Match.objectLike({
          Action: 'ALERT',
          Priority: 300,
          FirewallDomainListId: Match.objectLike({
            'Fn::GetAtt': Match.arrayWith([Match.stringLikeRegexp('BlockAllDomainList')]),
          }),
        }),
      ],
    });
  });

  test('observation mode uses ALERT action without BlockResponse', () => {
    const template = createStack({ observationMode: true });
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      FirewallRules: Match.arrayWith([
        Match.objectLike({
          Action: 'ALERT',
          Priority: 300,
          BlockResponse: Match.absent(),
        }),
      ]),
    });
  });

  test('enforcement mode uses BLOCK action with NODATA response', () => {
    const template = createStack({ observationMode: false });
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      FirewallRules: Match.arrayWith([
        Match.objectLike({ Action: 'BLOCK', Priority: 300, BlockResponse: 'NODATA' }),
      ]),
    });
  });

  test('defaults to observation mode', () => {
    const template = createStack();
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      FirewallRules: Match.arrayWith([
        Match.objectLike({ Action: 'ALERT', Priority: 300 }),
      ]),
    });
  });

  test('associates rule group with the VPC', () => {
    const template = createStack();
    template.resourceCountIs('AWS::Route53Resolver::FirewallRuleGroupAssociation', 1);
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroupAssociation', {
      Priority: 101,
      Name: 'agent-vpc-dns-firewall',
      VpcId: Match.objectLike({ Ref: Match.stringLikeRegexp('Vpc') }),
    });
  });

  test('configures fail-open mode for the VPC via custom resource', () => {
    const template = createStack();
    const customs = template.findResources('Custom::AWS');
    const firewallConfigs = Object.values(customs).filter(r => {
      const create = r.Properties?.Create;
      if (typeof create === 'string') {
        return create.includes('updateFirewallConfig') && create.includes('ENABLED');
      }
      // When VPC ID is a token, Create is an Fn::Join intrinsic
      const joined = JSON.stringify(create);
      return joined.includes('updateFirewallConfig') && joined.includes('ENABLED');
    });
    expect(firewallConfigs.length).toBe(1);
  });

  test('creates DNS query logging config', () => {
    const template = createStack();
    template.resourceCountIs('AWS::Route53Resolver::ResolverQueryLoggingConfig', 1);
    template.hasResourceProperties('AWS::Route53Resolver::ResolverQueryLoggingConfig', {
      Name: 'agent-dns-query-log',
    });
  });

  test('associates query logging with the VPC', () => {
    const template = createStack();
    template.resourceCountIs('AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation', 1);
    template.hasResourceProperties('AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation', {
      ResourceId: Match.objectLike({ Ref: Match.stringLikeRegexp('Vpc') }),
    });
  });

  test('creates a log group for DNS query logs with 30-day retention', () => {
    const template = createStack();
    const logGroups = template.findResources('AWS::Logs::LogGroup', {
      Properties: {
        RetentionInDays: 30,
      },
    });
    expect(Object.keys(logGroups).length).toBeGreaterThanOrEqual(1);
  });
});

describe('DnsFirewall context key dnsFirewallEnforce', () => {
  function expectCatchAll(template: Template, action: 'ALERT' | 'BLOCK'): void {
    template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
      FirewallRules: Match.arrayWith([
        Match.objectLike({ Action: action, Priority: 300, BlockResponse: action === 'BLOCK' ? 'NODATA' : Match.absent() }),
      ]),
    });
  }

  test.each([true, 'true'])('%p and no prop: a name off the allowlist is blocked with NODATA', value => {
    expectCatchAll(createStack({}, { dnsFirewallEnforce: value }), 'BLOCK');
  });

  test.each([false, 'false'])('%p and no prop: a name off the allowlist is logged', value => {
    expectCatchAll(createStack({}, { dnsFirewallEnforce: value }), 'ALERT');
  });

  test.each(['yes', 'TRUE', '', 1, null])('%p fails synthesis with a message that names the key', value => {
    expect(() => createStack({}, { dnsFirewallEnforce: value }))
      .toThrow(`Context 'dnsFirewallEnforce' must be true or false; got ${JSON.stringify(value)}.`);
  });

  test.each([[true, 'ALERT'], [false, 'BLOCK']] as const)('the prop observationMode=%p wins over the opposite key: %s', (observationMode, action) => {
    expectCatchAll(createStack({ observationMode }, { dnsFirewallEnforce: observationMode }), action);
  });

  // Pinned deliberately: the file holds the mode of every deploy that passes no `-c dnsFirewallEnforce=...`.
  test('the shipped cdk.json holds the key as false', () => {
    const shipped = JSON.parse(readFileSync(path.resolve(__dirname, '../../cdk.json'), 'utf8')) as { context?: Record<string, unknown> };
    // A checkout that sets `true` in the file, to block on every deploy, changes this expectation as well.
    expect(shipped.context?.dnsFirewallEnforce).toBe(false);
  });
});

describe('DnsFirewall stack output DnsFirewallMode', () => {
  test.each([
    ['without the key', 'ALERT', {}],
    ['with false', 'ALERT', { dnsFirewallEnforce: false }],
    ['with "false"', 'ALERT', { dnsFirewallEnforce: 'false' }],
    ['with true', 'BLOCK', { dnsFirewallEnforce: true }],
    ['with "true"', 'BLOCK', { dnsFirewallEnforce: 'true' }],
  ])('%s it is %s', (_case, mode, context) => {
    createStack({}, context).hasOutput('DnsFirewallMode', { Value: mode });
  });

  test.each([[true, 'ALERT'], [false, 'BLOCK']] as const)('it follows the rule when the prop observationMode=%p decides over the opposite key: %s', (observationMode, mode) => {
    createStack({ observationMode }, { dnsFirewallEnforce: observationMode }).hasOutput('DnsFirewallMode', { Value: mode });
  });

  test('it is the only output of the stack, under a key without a hash, and its description names the context key', () => {
    expect(createStack().toJSON().Outputs).toEqual({
      DnsFirewallMode: { Value: 'ALERT', Description: expect.stringContaining('`dnsFirewallEnforce`') },
    });
  });
});

describe('trackerEgressDomains', () => {
  test.each([
    [{ linear: false, jira: false }, []],
    [{ linear: true, jira: false }, ['api.linear.app']],
    [{ linear: false, jira: true }, ['api.atlassian.com', '*.webtrigger.atlassian.app']],
    [{ linear: true, jira: true }, ['api.linear.app', 'api.atlassian.com', '*.webtrigger.atlassian.app']],
  ])('%j gives %j', (features, hosts) => {
    expect(trackerEgressDomains(features)).toEqual(hosts);
  });

  // The agent names these hosts in its own source. With `dnsFirewallEnforce=true` the lookup of a host that is off the list is answered with no data.
  // Shown red: the constant's host changed in the agent's file (seeded locally on 5d81b278, 2026-12-16)
  test.each([
    ['linear', 'linear_reactions.py', 'LINEAR_GRAPHQL_URL'],
    ['jira', 'jira_reactions.py', 'JIRA_API_BASE'],
  ] as const)('with %s deployed the list names the host of the API the agent calls (%s, %s)', (tracker, file, constant) => {
    const source = readFileSync(path.resolve(__dirname, '../../../agent/src', file), 'utf8');
    const url = new RegExp(`^${constant} = "(https://[^"]+)"$`, 'm').exec(source)?.[1];
    // A constant that moved or changed its form fails here, not as a host that is missing.
    expect(url).toBeDefined();
    expect(trackerEgressDomains({ linear: tracker === 'linear', jira: tracker === 'jira' })).toContain(new URL(url!).host);
  });
});

describe('DnsFirewall validation', () => {
  test('rejects invalid additional domain', () => {
    const app = new App();
    const stack = new Stack(app, 'TestStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    const vpc = new ec2.Vpc(stack, 'Vpc');

    new DnsFirewall(stack, 'DnsFirewall', {
      vpc,
      additionalAllowedDomains: ['INVALID_DOMAIN'],
    });

    expect(() => app.synth()).toThrow(/Invalid additional domain/);
  });

  test('accepts valid additional domains', () => {
    const app = new App();
    const stack = new Stack(app, 'TestStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    const vpc = new ec2.Vpc(stack, 'Vpc');

    new DnsFirewall(stack, 'DnsFirewall', {
      vpc,
      additionalAllowedDomains: ['example.com', '*.internal.example.com'],
    });

    expect(() => app.synth()).not.toThrow();
  });
});
