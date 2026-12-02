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

import { App, NestedStack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AgentStack } from '../../src/stacks/agent';

// Credentials of the Slack, Jira and Linear connections are readable only under
// the name of their deployment; the account-wide names of before #1085 stay until
// the operator retires them (#1085).

interface Synthesized {
  readonly stack: AgentStack;
  readonly templates: Record<string, unknown>[];
  readonly json: string;
}

function synthesize(context?: Record<string, unknown>): Synthesized {
  const app = new App({ context });
  const stack = new AgentStack(app, 'abca-a', { env: { account: '123456789012', region: 'us-east-1' } });
  const nested = stack.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child));
  const templates = [Template.fromStack(stack).toJSON(), ...nested.map((n) => Template.fromStack(n).toJSON())];
  return { stack, templates, json: JSON.stringify(templates) };
}

const LEGACY = [':secret:bgagent/slack/*', ':secret:bgagent-jira-oauth-*', ':secret:bgagent-linear-oauth-*'];
const SCOPED = [':secret:bgagent/abca-a/slack/*', ':secret:bgagent/abca-a/jira/*', ':secret:bgagent/abca-a/linear/*'];

// One synthesis per variant: a full AgentStack is expensive.
let byDefault: Synthesized;
let retired: Synthesized;
let retiredAsString: Synthesized;

beforeAll(() => {
  byDefault = synthesize();
  retired = synthesize({ legacyIntegrationSecretGrants: false });
  retiredAsString = synthesize({ legacyIntegrationSecretGrants: 'false' });
});

interface Statement {
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}

/** Every IAM policy statement of the synthesized templates that allows `action`. */
function statementsFor(synth: Synthesized, action: string): Statement[] {
  const found: Statement[] = [];
  for (const template of synth.templates) {
    const resources = (template.Resources ?? {}) as Record<string, { Type: string; Properties: { PolicyDocument?: { Statement: Statement[] } } }>;
    for (const resource of Object.values(resources)) {
      if (resource.Type !== 'AWS::IAM::Policy') continue;
      for (const statement of resource.Properties.PolicyDocument?.Statement ?? []) {
        const actions = ([] as string[]).concat(statement.Action ?? []);
        if (actions.includes(action)) found.push(statement);
      }
    }
  }
  return found;
}

const claimStatements = (synth: Synthesized, action: string, provider: string): Statement[] =>
  statementsFor(synth, action).filter((s) => JSON.stringify(s).includes(`bgagent-claims/${provider}/*`));

describe('AgentStack integration secret grants', () => {
  test('by default a deployment reads its own secrets and the legacy account-wide ones', () => {
    for (const name of [...SCOPED, ...LEGACY]) expect(byDefault.json).toContain(name);
  });

  test('retiring the legacy grants leaves only the secrets named for the deployment', () => {
    for (const name of SCOPED) expect(retired.json).toContain(name);
    for (const name of LEGACY) expect(retired.json).not.toContain(name);
  });

  test('the string "false" retires them too, as `-c` passes it', () => {
    for (const name of LEGACY) expect(retiredAsString.json).not.toContain(name);
  });

  test('the stack exposes the resolved switch for the aspect and the console stack', () => {
    expect(byDefault.stack.legacyIntegrationSecretGrants).toBe(true);
    expect(retired.stack.legacyIntegrationSecretGrants).toBe(false);
    expect(retiredAsString.stack.legacyIntegrationSecretGrants).toBe(false);
  });
});

describe('claim secret IAM is scoped to the deployment', () => {
  const requestTag = { StringEquals: { 'aws:RequestTag/bgagent:deployment': 'abca-a' } };
  const resourceTag = { StringEquals: { 'secretsmanager:ResourceTag/bgagent:deployment': 'abca-a' } };

  test('Slack creates a claim only when it tags it with this deployment', () => {
    const creates = claimStatements(byDefault, 'secretsmanager:CreateSecret', 'slack');
    expect(creates).toHaveLength(1);
    expect(creates[0].Condition).toEqual({
      StringLike: { 'secretsmanager:Name': ['bgagent-claims/slack/*'] },
      ...requestTag,
    });
    const tags = claimStatements(byDefault, 'secretsmanager:TagResource', 'slack');
    expect(tags).toHaveLength(1);
    expect(tags[0].Condition).toEqual(requestTag);
  });

  test('bot token creation is not tied to a claim tag', () => {
    const creates = statementsFor(byDefault, 'secretsmanager:CreateSecret')
      .filter((s) => !JSON.stringify(s).includes('bgagent-claims'));
    expect(creates.length).toBeGreaterThan(0);
    for (const create of creates) expect(JSON.stringify(create.Condition)).not.toContain('RequestTag');
  });

  test.each(['slack', 'linear'])('%s deletes only claims tagged with this deployment', (provider) => {
    const deletes = claimStatements(byDefault, 'secretsmanager:DeleteSecret', provider);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].Condition).toEqual(resourceTag);
  });

  test.each(['slack', 'linear'])('%s reads any claim, so a conflict can name the owner', (provider) => {
    const reads = claimStatements(byDefault, 'secretsmanager:GetSecretValue', provider);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read.Condition).toBeUndefined();
  });
});
