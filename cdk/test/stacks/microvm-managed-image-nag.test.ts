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

import { ManagedPolicy, PolicyStatement, Role } from 'aws-cdk-lib/aws-iam';
import { AGENTCORE_AZS_CONTEXT_KEY } from '../../src/constructs/agentcore-azs';
import { OrchestrationReconciler } from '../../src/constructs/orchestration-reconciler';
import { TaskOrchestrator } from '../../src/constructs/task-orchestrator';
import { buildApp } from '../../src/main';

const configurations = [false, true].flatMap(enableLinearIdentityVault =>
  [false, true].flatMap(extraWildcard =>
    [false, true].map(microvmNested => ({ enableLinearIdentityVault, extraWildcard, microvmNested }))));

/** The secret and vault prefixes the stack exempts on an overflow policy of each of the two roles, as it grants them. */
const EXEMPT = {
  orchestrator: [
    'arn:aws:secretsmanager:us-west-2:123456789012:secret:bgagent-jira-oauth-*',
    'arn:aws:secretsmanager:us-west-2:123456789012:secret:bgagent-linear-oauth-*',
    'arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/oauth2credentialprovider/bgagent-linear-oauth-*',
    'arn:aws:secretsmanager:us-west-2:123456789012:secret:bedrock-agentcore-identity!default/oauth2/bgagent-linear-oauth-*',
  ],
  reconciler: [
    'arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/oauth2credentialprovider/bgagent-linear-oauth-*',
    'arn:aws:secretsmanager:us-west-2:123456789012:secret:bedrock-agentcore-identity!default/oauth2/bgagent-linear-oauth-*',
  ],
};
/** The same grant in any partition, in any Region and in any account, and with a `?` (in IAM, any one character) in the partition and in the Region. */
const widened = (arn: string) => [
  arn.replace('arn:aws:', 'arn:*:'), arn.replace(':us-west-2:', ':*:'), arn.replace(':123456789012:', ':*:'),
  arn.replace('arn:aws:', 'arn:aw?:'), arn.replace(':us-west-2:', ':us-west-?:'),
];

describe.each(configurations)('managed MicroVM security checks (vault=$enableLinearIdentityVault, extra wildcard=$extraWildcard, nested=$microvmNested)', ({ enableLinearIdentityVault, extraWildcard, microvmNested }) => {
  let errors: string[];

  beforeAll(async () => {
    const app = await buildApp({
      account: '123456789012',
      region: 'us-west-2',
      // A concrete region verifies even explicit AZ overrides. Keep this
      // template-security test independent of credentials and live EC2.
      describeAzs: async () => [
        { zoneName: 'us-west-2a', zoneId: 'usw2-az1' },
        { zoneName: 'us-west-2b', zoneId: 'usw2-az2' },
      ],
      appProps: {
        context: {
          compute_type: 'lambda-microvm',
          microvm_nested_stack: microvmNested,
          enableLinearIdentityVault,
          enableToolGateway: true,
          microvm_base_image_arn: 'arn:aws:lambda:us-west-2:aws:microvm-image:al2023-1',
          microvm_base_image_version: '1',
          microvm_artifact_sha256: 'a'.repeat(64),
          [AGENTCORE_AZS_CONTEXT_KEY]: ['us-west-2a', 'us-west-2b'],
        },
      },
    });
    const stack = app.node.findChild('backgroundagent-dev');
    const orchestrator = stack.node.findChild('TaskOrchestrator') as TaskOrchestrator;
    const reconciler = stack.node.findChild('OrchestrationReconciler') as OrchestrationReconciler;
    if (enableLinearIdentityVault) {
      // Bundled policies can overflow at different boundaries from unit-test
      // policies. Exercise the documented exceptions on both owning roles.
      for (const role of [orchestrator.fn.role, reconciler.fn.role]) {
        new ManagedPolicy(role as Role, 'OverflowPolicyVaultProbe', {
          statements: [
            new PolicyStatement({
              actions: ['bedrock-agentcore:GetResourceOauth2Token'],
              resources: ['arn:aws:bedrock-agentcore:us-west-2:123456789012:token-vault/default/oauth2credentialprovider/bgagent-linear-oauth-*'],
            }),
            new PolicyStatement({
              actions: ['secretsmanager:GetSecretValue'],
              resources: ['arn:aws:secretsmanager:us-west-2:123456789012:secret:bedrock-agentcore-identity!default/oauth2/bgagent-linear-oauth-*'],
            }),
          ],
        });
      }
    }
    if (extraWildcard) {
      // Model a future overflow document without relying on the policy
      // splitter placing an extra statement in a particular document. Each
      // role's document also holds its exempted grants, as made and widened.
      new ManagedPolicy(orchestrator.fn.role as Role, 'OverflowPolicy999', {
        statements: [new PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: ['arn:aws:ssm:us-west-2:123456789012:parameter/unrelated-*'],
        }), new PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: EXEMPT.orchestrator.flatMap(arn => [arn, ...widened(arn)]),
        })],
      });
      new ManagedPolicy(reconciler.fn.role as Role, 'OverflowPolicy999', {
        statements: [new PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: EXEMPT.reconciler.flatMap(arn => [arn, ...widened(arn)]),
        })],
      });
    }
    // The real entry point installs cdk-nag. The CLI fails on these assembly
    // annotations even though in-process synth itself does not throw.
    const artifact = app.synth().getStackByName('backgroundagent-dev');
    errors = artifact.messages.filter(message => message.level === 'error')
      .map(message => String(message.entry.data));
  }, 60_000);

  test('accepts the documented prefixes where the partition, Region and account carry no wildcard, and reports every other wildcard grant', () => {
    const reported = extraWildcard
      ? ['arn:aws:ssm:us-west-2:123456789012:parameter/unrelated-*', ...[...EXEMPT.orchestrator, ...EXEMPT.reconciler].flatMap(widened)]
      : [];
    // One error per finding; its text starts with the rule and the resource.
    expect(errors.map(error => error.replace(/\]: .*$/s, ']')).sort())
      .toEqual(reported.map(resource => `AwsSolutions-IAM5[Resource::${resource}]`).sort());
  });
});
