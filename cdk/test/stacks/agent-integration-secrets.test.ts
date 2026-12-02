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

function templates(context?: Record<string, unknown>): string {
  const app = new App({ context });
  const stack = new AgentStack(app, 'abca-a', { env: { account: '123456789012', region: 'us-east-1' } });
  const nested = stack.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child));
  return JSON.stringify([Template.fromStack(stack).toJSON(), ...nested.map((n) => Template.fromStack(n).toJSON())]);
}

const LEGACY = [':secret:bgagent/slack/*', ':secret:bgagent-jira-oauth-*', ':secret:bgagent-linear-oauth-*'];
const SCOPED = [':secret:bgagent/abca-a/slack/*', ':secret:bgagent/abca-a/jira/*', ':secret:bgagent/abca-a/linear/*'];

describe('AgentStack integration secret grants', () => {
  test('by default a deployment reads its own secrets and the legacy account-wide ones', () => {
    const json = templates();
    for (const name of [...SCOPED, ...LEGACY]) expect(json).toContain(name);
  });

  test('retiring the legacy grants leaves only the secrets named for the deployment', () => {
    const json = templates({ legacyIntegrationSecretGrants: false });
    for (const name of SCOPED) expect(json).toContain(name);
    for (const name of LEGACY) expect(json).not.toContain(name);
  });

  test('the string "false" retires them too, as `-c` passes it', () => {
    const json = templates({ legacyIntegrationSecretGrants: 'false' });
    for (const name of LEGACY) expect(json).not.toContain(name);
  });
});
