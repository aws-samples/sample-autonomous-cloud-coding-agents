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

// Bedrock model invocation logging and the API Gateway CloudWatch role are
// account-level settings: one per account and Region. Exactly one deployment owns
// them (#1085); the others must neither create them nor take them over.

interface Synthesized {
  readonly root: Template;
  readonly registry: Template;
}

function synthesize(props: { accountLoggingOwner?: boolean }, context?: Record<string, unknown>): Synthesized {
  const app = new App({ context });
  const stack = new AgentStack(app, 'TestAgentStack', { env: { account: '123456789012', region: 'us-east-1' }, ...props });
  const nested = stack.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child));
  const registry = nested.find(child => child.node.id === 'RegistryApi');
  if (!registry) throw new Error('the legacy topology deploys the registry API');
  return { root: Template.fromStack(stack), registry: Template.fromStack(registry) };
}

function apiGatewayAccounts(template: Template): number {
  return Object.keys(template.findResources('AWS::ApiGateway::Account')).length;
}

/** Roles API Gateway assumes to write to CloudWatch Logs (not Lambda permissions, which name the same principal). */
function apiGatewayRoles(template: Template): Array<{ DeletionPolicy?: string }> {
  return Object.values(template.findResources('AWS::IAM::Role')).filter(role =>
    JSON.stringify(role.Properties.AssumeRolePolicyDocument).includes('apigateway.amazonaws.com'));
}

function loggingCalls(template: Template): number {
  return Object.values(template.findResources('Custom::AWS')).filter(resource =>
    JSON.stringify(resource.Properties).includes('putModelInvocationLoggingConfiguration')).length;
}

describe('AgentStack account-level logging', () => {
  let owner: Synthesized;
  let nonOwner: Synthesized;
  let viaContext: Synthesized;
  let contextVersusProp: Synthesized;

  beforeAll(() => {
    owner = synthesize({});
    nonOwner = synthesize({ accountLoggingOwner: false });
    viaContext = synthesize({}, { accountLoggingOwner: 'false' });
    contextVersusProp = synthesize({ accountLoggingOwner: true }, { accountLoggingOwner: 'false' });
  });

  describe('owner (the default)', () => {
    test('creates the log group, role and configuration call', () => {
      owner.root.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/aws/bedrock/model-invocation-logs/TestAgentStack',
      });
      owner.root.hasResourceProperties('AWS::IAM::Role', {
        AssumeRolePolicyDocument: { Statement: [{ Principal: { Service: 'bedrock.amazonaws.com' } }] },
      });
      expect(loggingCalls(owner.root)).toBe(1);
    });

    test('keeps the API Gateway account role of both REST APIs, which survive deletion of the stack', () => {
      expect(apiGatewayAccounts(owner.root)).toBe(1);
      expect(apiGatewayAccounts(owner.registry)).toBe(1);
      for (const template of [owner.root, owner.registry]) {
        const [account] = Object.values(template.findResources('AWS::ApiGateway::Account'));
        expect(account.DeletionPolicy).toBe('Retain');
        expect(apiGatewayRoles(template)).toHaveLength(1);
        for (const role of apiGatewayRoles(template)) expect(role.DeletionPolicy).toBe('Retain');
      }
    });

    test('publishes the setting', () => {
      expect(owner.root.toJSON().Outputs.AccountLoggingOwner.Value).toBe('true');
    });
  });

  describe.each([
    ['accountLoggingOwner=false', () => nonOwner],
    ['the accountLoggingOwner context switch', () => viaContext],
  ])('not owner, set by %s', (_name, get) => {
    test('creates no Bedrock logging resources', () => {
      const { root } = get();
      expect(loggingCalls(root)).toBe(0);
      root.resourceCountIs('AWS::Logs::LogGroup', Object.keys(owner.root.findResources('AWS::Logs::LogGroup')).length - 1);
      expect(JSON.stringify(root.toJSON())).not.toContain('model-invocation-logs');
      expect(JSON.stringify(root.toJSON())).not.toContain('bedrock.amazonaws.com');
    });

    test('creates no API Gateway account setting or role, so the owner\'s stays in place', () => {
      const { root, registry } = get();
      for (const template of [root, registry]) {
        expect(apiGatewayAccounts(template)).toBe(0);
        expect(apiGatewayRoles(template)).toHaveLength(0);
      }
    });

    test('still logs API methods and publishes the setting', () => {
      const { root, registry } = get();
      root.hasResourceProperties('AWS::ApiGateway::Stage', { MethodSettings: [{ LoggingLevel: 'INFO' }] });
      registry.hasResourceProperties('AWS::ApiGateway::Stage', { MethodSettings: [{ LoggingLevel: 'INFO' }] });
      expect(root.toJSON().Outputs.AccountLoggingOwner.Value).toBe('false');
    });
  });

  test('the context switch beats the construct default but not an explicit prop', () => {
    expect(contextVersusProp.root.toJSON().Outputs.AccountLoggingOwner.Value).toBe('true');
  });
});
