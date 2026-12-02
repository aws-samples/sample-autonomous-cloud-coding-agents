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

import { App, Aspects, CfnResource, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { buildAppId, ComponentUaAspect, DeploymentIdAspect, SolutionUaAspect } from '../../src/constructs/solution-ua-aspect';

describe('buildAppId', () => {
  test('defaults to uksb-wt64nei4u6#{stackName}', () => {
    expect(buildAppId('backgroundagent-dev')).toBe('uksb-wt64nei4u6#backgroundagent-dev');
  });

  test('CloudFormation-legal stack names pass through unsanitized', () => {
    // CFN names are [A-Za-z0-9-]; all already UA-token-safe.
    expect(buildAppId('ABCA-Prod-123')).toBe('uksb-wt64nei4u6#ABCA-Prod-123');
  });

  test('clips to the documented 50-char value cap', () => {
    const appId = buildAppId('a'.repeat(80));
    expect(appId).toBeDefined();
    expect(appId!.length).toBe(50);
    expect(appId!.startsWith('uksb-wt64nei4u6#aaaa')).toBe(true);
  });

  test('explicit override is used verbatim (sanitized)', () => {
    expect(buildAppId('stack', 'custom-value')).toBe('custom-value');
    expect(buildAppId('stack', 'has/slash')).toBe('has-slash');
  });

  test('override preserves the # solution separator (no re-mangling)', () => {
    // Regression: sanitizing the whole override with UA_TOKEN_UNSAFE mangled
    // `#`->`-`, reintroducing the `app-uksb-wt64nei4u6-{stack}` form this
    // design exists to avoid. `#` must survive as the segment boundary.
    expect(buildAppId('stack', 'uksb-wt64nei4u6#my-stack')).toBe('uksb-wt64nei4u6#my-stack');
  });

  test('override sanitizes unsafe chars per #-delimited segment', () => {
    // Multi-`#`: every `#` is preserved; only other unsafe chars become `-`.
    expect(buildAppId('stack', 'uksb-wt64nei4u6#my#stack')).toBe('uksb-wt64nei4u6#my#stack');
    // `#` + slash mix: slashes within a segment sanitize, `#` stays.
    expect(buildAppId('stack', 'uksb-wt64nei4u6#a/b')).toBe('uksb-wt64nei4u6#a-b');
    expect(buildAppId('stack', 'a/b#c/d')).toBe('a-b#c-d');
  });

  test('over-length override clips while preserving an earlier #', () => {
    const appId = buildAppId('stack', `uksb-wt64nei4u6#${'x'.repeat(80)}`);
    expect(appId).toBeDefined();
    expect(appId!.length).toBe(50);
    expect(appId!.startsWith('uksb-wt64nei4u6#xxxx')).toBe(true);
    expect(appId).toContain('#');
  });

  it('does not emit a trailing # when the 50-char clip lands on a separator', () => {
    const first = 'a'.repeat(49);
    const out = buildAppId('stack', `${first}#tail`); // clip at 50 lands right after '#'
    expect(out!.endsWith('#')).toBe(false);
    expect(out!.length).toBeLessThanOrEqual(50);
  });

  test('empty-string override opts out (undefined)', () => {
    expect(buildAppId('stack', '')).toBeUndefined();
    expect(buildAppId('stack', '   ')).toBeUndefined();
  });
});

function envVarsOfFirstFunction(aspects: (stack: Stack) => void): Record<string, string> {
  const app = new App();
  const stack = new Stack(app, 'TestStack');
  new lambda.Function(stack, 'Fn', {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: 'index.handler',
    code: lambda.Code.fromInline('exports.handler = async () => {};'),
  });
  aspects(stack);
  const fns = Template.fromStack(stack).findResources('AWS::Lambda::Function');
  const first = Object.values(fns)[0] as { Properties?: { Environment?: { Variables?: Record<string, string> } } };
  return first.Properties?.Environment?.Variables ?? {};
}

describe('SolutionUaAspect', () => {
  test('sets AWS_SDK_UA_APP_ID on every Lambda', () => {
    const vars = envVarsOfFirstFunction((s) => Aspects.of(s).add(new SolutionUaAspect('uksb-wt64nei4u6#dev')));
    expect(vars.AWS_SDK_UA_APP_ID).toBe('uksb-wt64nei4u6#dev');
  });

  test.each(['uksb-wt64nei4u6#dev', undefined])('handles raw provider functions and opt-out (%p)', appId => {
    const stack = new Stack(new App(), 'RawProvider');
    new lambda.CfnFunction(stack, 'Handler', {
      code: { zipFile: 'exports.handler = async () => {};' },
      handler: 'index.handler',
      runtime: 'nodejs22.x',
      role: 'arn:aws:iam::123456789012:role/provider',
      environment: { variables: { EXISTING: 'preserved' } },
    });
    new CfnResource(stack, 'CoreProvider', {
      type: 'AWS::Lambda::Function',
      properties: {
        Code: { ZipFile: 'exports.handler = async () => {};' },
        Handler: 'index.handler',
        Runtime: 'nodejs22.x',
        Role: 'arn:aws:iam::123456789012:role/provider',
        Environment: { Variables: { EXISTING: 'preserved' } },
      },
    });
    Aspects.of(stack).add(new SolutionUaAspect(appId));
    const template = Template.fromStack(stack);
    template.resourcePropertiesCountIs('AWS::Lambda::Function', {
      Environment: { Variables: { EXISTING: 'preserved', ...(appId ? { AWS_SDK_UA_APP_ID: appId } : {}) } },
    }, 2);
  });

  test('undefined appId (opt-out) sets nothing', () => {
    const vars = envVarsOfFirstFunction((s) => Aspects.of(s).add(new SolutionUaAspect(undefined)));
    expect(vars.AWS_SDK_UA_APP_ID).toBeUndefined();
  });
});

describe('ComponentUaAspect', () => {
  test('sets ABCA_COMPONENT on every Lambda in scope', () => {
    const vars = envVarsOfFirstFunction((s) => Aspects.of(s).add(new ComponentUaAspect('webhook')));
    expect(vars.ABCA_COMPONENT).toBe('webhook');
  });
});

describe('DeploymentIdAspect', () => {
  test('sets ABCA_DEPLOYMENT_ID on every Lambda function in scope', () => {
    const stack = new Stack(new App(), 'S');
    new lambda.Function(stack, 'A', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'i.h', code: lambda.Code.fromInline('x') });
    new lambda.Function(stack, 'B', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'i.h', code: lambda.Code.fromInline('x') });
    Aspects.of(stack).add(new DeploymentIdAspect('backgroundagent-dev-b'));
    const functions = Template.fromStack(stack).findResources('AWS::Lambda::Function');
    expect(Object.keys(functions)).toHaveLength(2);
    for (const fn of Object.values(functions)) {
      expect((fn as any).Properties.Environment.Variables.ABCA_DEPLOYMENT_ID).toBe('backgroundagent-dev-b');
    }
  });

  test('sets ABCA_LEGACY_INTEGRATION_SECRETS=false only once the legacy secret names are retired (#1085)', () => {
    const build = (legacy?: boolean) => {
      const stack = new Stack(new App(), 'S');
      new lambda.Function(stack, 'A', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'i.h', code: lambda.Code.fromInline('x') });
      Aspects.of(stack).add(new DeploymentIdAspect('abca-a', legacy));
      return Object.values(Template.fromStack(stack).findResources('AWS::Lambda::Function'))[0] as any;
    };
    expect(build().Properties.Environment.Variables.ABCA_LEGACY_INTEGRATION_SECRETS).toBeUndefined();
    expect(build(true).Properties.Environment.Variables.ABCA_LEGACY_INTEGRATION_SECRETS).toBeUndefined();
    expect(build(false).Properties.Environment.Variables.ABCA_LEGACY_INTEGRATION_SECRETS).toBe('false');
  });
});
