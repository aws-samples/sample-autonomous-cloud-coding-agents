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

import { integrationExposure, listLegacyIntegrationSecrets } from '../src/integration-exposure';
import { checkIntegrationExposure } from '../src/platform-doctor';

describe('listLegacyIntegrationSecrets', () => {
  test('lists credential secrets by name across pages, never reading a value', async () => {
    const commands: string[] = [];
    const pages = [
      {
        SecretList: [
          { Name: 'bgagent/slack/T1' },
          { Name: 'bgagent/slack/signing_secret-AbC' },
          { Name: 'bgagent/slack/client_id' },
          { Name: 'bgagent-jira-oauth-cloud-1', DeletedDate: new Date() },
          { Name: 'bgagent/slack/jira/cloud-9' },
          { Name: 'bgagent/slack/slack/T9' },
          { Name: 'unrelated' },
        ],
        NextToken: 'n',
      },
      { SecretList: [{ Name: 'bgagent-linear-oauth-acme' }, { Name: 'bgagent-jira-oauth-cloud-2' }] },
    ];
    const sm = {
      send: async (command: { constructor: { name: string } }) => {
        commands.push(command.constructor.name);
        return pages.shift();
      },
    };
    await expect(listLegacyIntegrationSecrets(sm as never)).resolves.toEqual([
      'bgagent-jira-oauth-cloud-2', 'bgagent-linear-oauth-acme', 'bgagent/slack/T1',
    ]);
    expect(commands).toEqual(['ListSecretsCommand', 'ListSecretsCommand']);
  });
});

describe('integrationExposure', () => {
  test('a stack without the output still holds the legacy grants', () => {
    expect(integrationExposure([
      { stackName: 'b', legacyGrants: 'unknown' },
      { stackName: 'a', legacyGrants: 'held' },
      { stackName: 'c', legacyGrants: 'retired' },
    ], ['bgagent/slack/T1']).readers).toEqual(['a', 'b']);
  });
});

describe('checkIntegrationExposure', () => {
  const run = (readers: string[], secrets: string[]) =>
    checkIntegrationExposure(async () => ({ readers, secrets }), 'us-east-1', 'abca-a');

  test('passes when no credential uses an account-wide name', async () => {
    expect((await run(['abca-a', 'abca-b'], [])).status).toBe('pass');
  });

  test('passes, with a note, when only one deployment can read them', async () => {
    const result = await run(['abca-a'], ['bgagent/slack/T1']);
    expect(result.status).toBe('pass');
    expect(result.detail).toMatch(/only deployment abca-a/);
  });

  test('warns, naming the secrets and deployments, when several can read them', async () => {
    const result = await run(['abca-a', 'abca-b'], ['bgagent/slack/T1', 'bgagent-jira-oauth-c']);
    expect(result.status).toBe('warn');
    expect(result.detail).toContain('bgagent/slack/T1');
    expect(result.detail).toContain('abca-a, abca-b');
    expect(result.detail).toContain('legacyIntegrationSecretGrants=false');
  });

  test('warns when secrets exist and no deployment holds the grants', async () => {
    const result = await run([], ['bgagent/slack/T1']);
    expect(result.status).toBe('warn');
    expect(result.detail).toContain('bgagent/slack/T1');
    expect(result.detail).toMatch(/no deployment holds the grants/);
  });

  test('passes with no readers when there is nothing to read', async () => {
    expect((await run([], [])).status).toBe('pass');
  });

  test('summarizes a long list', async () => {
    const secrets = Array.from({ length: 8 }, (_, i) => `bgagent/slack/T${i}`);
    expect((await run(['abca-a', 'abca-b'], secrets)).detail).toContain('and 3 more');
  });

  test('a read that fails is a warning, not a verdict', async () => {
    const result = await checkIntegrationExposure(async () => { throw new Error('AccessDenied'); }, 'us-east-1', 'abca-a');
    expect(result.status).toBe('warn');
    expect(result.detail).toMatch(/did not complete/);
  });
});
