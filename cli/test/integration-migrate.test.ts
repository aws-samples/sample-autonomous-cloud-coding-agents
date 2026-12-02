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

import { CliError } from '../src/errors';
import { migrateIntegration } from '../src/integration-migrate';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test doubles
type Command = { constructor: { name: string }; input: Record<string, any> };

function fakes(secrets: Record<string, string>, rows: Record<string, Record<string, unknown>> = {}) {
  const store = new Map(Object.entries(secrets));
  const smCalls: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test doubles
  const updates: Record<string, any>[] = [];
  const missing = () => Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
  const sm = {
    send: async (c: Command) => {
      const kind = c.constructor.name;
      smCalls.push(`${kind}:${c.input.SecretId ?? c.input.Name}`);
      if (kind === 'GetSecretValueCommand') {
        if (!store.has(c.input.SecretId)) throw missing();
        return { SecretString: store.get(c.input.SecretId) };
      }
      if (kind === 'CreateSecretCommand') {
        if (store.has(c.input.Name)) throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
        store.set(c.input.Name, c.input.SecretString);
        return { ARN: `arn:aws:secretsmanager:us-east-1:1:secret:${c.input.Name}-AbCdEf` };
      }
      if (kind === 'PutSecretValueCommand') {
        store.set(c.input.SecretId, c.input.SecretString);
        return { ARN: `arn:aws:secretsmanager:us-east-1:1:secret:${c.input.SecretId}-AbCdEf` };
      }
      throw new Error(`unexpected ${kind}`);
    },
  };
  const ddb = {
    send: async (c: Command) => {
      const kind = c.constructor.name;
      if (kind === 'GetCommand') return { Item: rows[c.input.Key.jira_cloud_id] };
      if (kind === 'ScanCommand') return { Items: Object.values(rows).filter((r) => r.workspace_slug === c.input.ExpressionAttributeValues[':s']) };
      if (kind === 'UpdateCommand') { updates.push(c.input); return {}; }
      throw new Error(`unexpected ${kind}`);
    },
  };
  return { sm: sm as never, ddb: ddb as never, store, smCalls, updates };
}

const bundle = (expires: string) => JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: expires });
const claimOf = (store: Map<string, string>, key: string) => JSON.parse(store.get(key)!).deployment;

describe('migrateIntegration', () => {
  test('Slack: claims the workspace and copies the bot token, leaving the legacy secret', async () => {
    const f = fakes({ 'bgagent/slack/T1': 'xoxb-1' });
    const result = await migrateIntegration(f.sm, f.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1' });
    expect(result).toEqual({ legacySecret: 'bgagent/slack/T1', scopedSecret: 'bgagent/abca-a/slack/T1', copy: 'copied', rowUpdated: false });
    expect(f.store.get('bgagent/abca-a/slack/T1')).toBe('xoxb-1');
    expect(f.store.get('bgagent/slack/T1')).toBe('xoxb-1');
    expect(claimOf(f.store, 'bgagent-claims/slack/T1')).toBe('abca-a');
  });

  test('Jira: copies the bundle and points the registry row at the copy, conditioned on the old pointer', async () => {
    const f = fakes(
      { 'bgagent-jira-oauth-c1': bundle('2026-12-02T10:00:00Z') },
      { c1: { jira_cloud_id: 'c1', oauth_secret_arn: 'arn:legacy-c1' } },
    );
    const result = await migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'JiraReg' });
    expect(result.copy).toBe('copied');
    expect(result.rowUpdated).toBe(true);
    expect(f.updates).toHaveLength(1);
    expect(f.updates[0]).toMatchObject({
      TableName: 'JiraReg',
      Key: { jira_cloud_id: 'c1' },
      ConditionExpression: 'oauth_secret_arn = :prior',
      ExpressionAttributeValues: { ':scoped': 'arn:aws:secretsmanager:us-east-1:1:secret:bgagent/abca-a/jira/c1-AbCdEf', ':prior': 'arn:legacy-c1' },
    });
  });

  test('a rerun carries over a token refresh that landed on the legacy secret', async () => {
    const f = fakes(
      {
        'bgagent-jira-oauth-c1': bundle('2026-12-02T12:00:00Z'),
        'bgagent/abca-a/jira/c1': bundle('2026-12-02T10:00:00Z'),
      },
      { c1: { jira_cloud_id: 'c1', oauth_secret_arn: 'arn:aws:secretsmanager:us-east-1:1:secret:bgagent/abca-a/jira/c1-AbCdEf' } },
    );
    const result = await migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'JiraReg' });
    expect(result).toMatchObject({ copy: 'updated', rowUpdated: false });
    expect(f.store.get('bgagent/abca-a/jira/c1')).toBe(bundle('2026-12-02T12:00:00Z'));
  });

  test('a rerun never replaces a newer copy with an older legacy value', async () => {
    const f = fakes(
      {
        'bgagent-jira-oauth-c1': bundle('2026-12-02T10:00:00Z'),
        'bgagent/abca-a/jira/c1': bundle('2026-12-02T12:00:00Z'),
      },
      { c1: { jira_cloud_id: 'c1', oauth_secret_arn: 'bgagent/abca-a/jira/c1' } },
    );
    const result = await migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'JiraReg' });
    expect(result.copy).toBe('current');
    expect(f.store.get('bgagent/abca-a/jira/c1')).toBe(bundle('2026-12-02T12:00:00Z'));
  });

  test('Linear: the claim is keyed by the workspace id, the secret by the slug', async () => {
    const f = fakes(
      { 'bgagent-linear-oauth-acme': bundle('2026-12-02T10:00:00Z') },
      { org1: { linear_workspace_id: 'org1', workspace_slug: 'acme', status: 'active', oauth_secret_arn: 'arn:legacy' } },
    );
    await migrateIntegration(f.sm, f.ddb, { provider: 'linear', id: 'acme', deployment: 'abca-a', region: 'us-east-1', registryTable: 'LinReg' });
    expect(claimOf(f.store, 'bgagent-claims/linear/org1')).toBe('abca-a');
    // The slug, which names the Identity vault provider, is claimed too.
    expect(claimOf(f.store, 'bgagent-claims/linear/slug=acme')).toBe('abca-a');
    expect(f.store.has('bgagent/abca-a/linear/acme')).toBe(true);
    expect(f.updates[0].Key).toEqual({ linear_workspace_id: 'org1' });
  });

  test('refuses, writing nothing, an installation another deployment owns', async () => {
    const f = fakes({
      'bgagent/slack/T1': 'xoxb-1',
      'bgagent-claims/slack/T1': JSON.stringify({ deployment: 'abca-b', region: 'us-east-1', claimed_at: 't' }),
    });
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1' }))
      .rejects.toBeInstanceOf(CliError);
    expect(f.store.has('bgagent/abca-a/slack/T1')).toBe(false);
    expect(f.smCalls.some((c) => c.startsWith('PutSecretValueCommand'))).toBe(false);
  });

  test('fails when there is nothing to migrate', async () => {
    const f = fakes({});
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1' }))
      .rejects.toThrow(/Neither/);
  });

  test('needs the registry table for Jira and Linear', async () => {
    const f = fakes({});
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1' }))
      .rejects.toThrow(/registry table/);
  });
});
