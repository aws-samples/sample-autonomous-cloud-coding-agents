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

function fakes(
  secrets: Record<string, string>,
  rows: Record<string, Record<string, unknown>> = {},
  opts: { pageSize?: number } = {},
) {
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
      if (kind === 'DescribeSecretCommand') return { ARN: `arn:aws:secretsmanager:us-east-1:1:secret:${c.input.SecretId}-AbCdEf` };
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
      if (kind === 'GetCommand') return { Item: rows[c.input.Key.jira_cloud_id ?? c.input.Key.team_id] };
      if (kind === 'ScanCommand') {
        const all = Object.values(rows).filter((r) => r.workspace_slug === c.input.ExpressionAttributeValues[':s']);
        const size = opts.pageSize ?? all.length;
        const from = Number(c.input.ExclusiveStartKey?.from ?? 0);
        const next = from + size;
        return { Items: all.slice(from, next), ...(next < all.length ? { LastEvaluatedKey: { from: next } } : {}) };
      }
      if (kind === 'UpdateCommand') { updates.push(c.input); return {}; }
      throw new Error(`unexpected ${kind}`);
    },
  };
  return { sm: sm as never, ddb: ddb as never, store, smCalls, updates };
}

const linearTarget = { provider: 'linear', slug: 'acme', deployment: 'abca-a', region: 'us-east-1', registryTable: 'LinReg' } as const;
const SLACK_ROW = { T1: { team_id: 'T1', status: 'active' } };
const bundle = (expires: string) => JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: expires });
const claimOf = (store: Map<string, string>, key: string) => JSON.parse(store.get(key)!).deployment;

describe('migrateIntegration', () => {
  test('Slack: claims the workspace and copies the bot token, leaving the legacy secret', async () => {
    const f = fakes({ 'bgagent/slack/T1': 'xoxb-1' }, SLACK_ROW);
    const result = await migrateIntegration(f.sm, f.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'SlackReg' });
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
    await migrateIntegration(f.sm, f.ddb, { provider: 'linear', slug: 'acme', deployment: 'abca-a', region: 'us-east-1', registryTable: 'LinReg' });
    expect(claimOf(f.store, 'bgagent-claims/linear/org1')).toBe('abca-a');
    // Not on the Identity vault (no provider_name): the slug is not claimed.
    expect(f.store.has('bgagent-claims/linear/slug=acme')).toBe(false);
    expect(f.store.has('bgagent/abca-a/linear/acme')).toBe(true);
    expect(f.updates[0].Key).toEqual({ linear_workspace_id: 'org1' });
  });

  test('Linear on the Identity vault: the slug is claimed too', async () => {
    const f = fakes(
      { 'bgagent-linear-oauth-acme': bundle('2026-12-02T10:00:00Z') },
      { org1: { linear_workspace_id: 'org1', workspace_slug: 'acme', status: 'active', provider_name: 'p', oauth_secret_arn: 'arn:legacy' } },
    );
    await migrateIntegration(f.sm, f.ddb, linearTarget);
    expect(claimOf(f.store, 'bgagent-claims/linear/slug=acme')).toBe('abca-a');
  });

  test('Linear: follows scan pagination to find the row', async () => {
    const f = fakes(
      { 'bgagent-linear-oauth-acme': bundle('2026-12-02T10:00:00Z') },
      {
        other: { linear_workspace_id: 'other', workspace_slug: 'zzz', status: 'active' },
        org1: { linear_workspace_id: 'org1', workspace_slug: 'acme', status: 'active', oauth_secret_arn: 'arn:legacy' },
      },
      { pageSize: 1 },
    );
    await migrateIntegration(f.sm, f.ddb, linearTarget);
    expect(f.store.has('bgagent-claims/linear/org1')).toBe(true);
  });

  test('Linear: refuses when several active rows carry the slug, claiming nothing', async () => {
    const f = fakes(
      { 'bgagent-linear-oauth-acme': bundle('2026-12-02T10:00:00Z') },
      {
        a: { linear_workspace_id: 'a', workspace_slug: 'acme', status: 'active' },
        b: { linear_workspace_id: 'b', workspace_slug: 'acme', status: 'active' },
      },
      { pageSize: 1 },
    );
    await expect(migrateIntegration(f.sm, f.ddb, linearTarget)).rejects.toThrow(/2 active Linear rows/);
    expect([...f.store.keys()].some((k) => k.startsWith('bgagent-claims/'))).toBe(false);
  });

  test('Slack: refuses a workspace with no active row in this deployment, claiming nothing', async () => {
    const f = fakes({ 'bgagent/slack/T1': 'xoxb-1' });
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'SlackReg' }))
      .rejects.toThrow(/No active Slack installation/);
    const inactive = fakes({ 'bgagent/slack/T1': 'xoxb-1' }, { T1: { team_id: 'T1', status: 'revoked' } });
    await expect(migrateIntegration(inactive.sm, inactive.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'SlackReg' }))
      .rejects.toThrow(/No active Slack installation/);
    expect(f.store.size + inactive.store.size).toBe(2);
  });

  test('a typo leaves no orphan claim when no secret exists', async () => {
    const f = fakes({}, { c1: { jira_cloud_id: 'c1' } });
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'JiraReg' }))
      .rejects.toThrow(/Neither/);
    expect(f.store.size).toBe(0);
  });

  test('the registry row is pointed at the copy by DescribeSecret, not by writing a value', async () => {
    const f = fakes(
      { 'bgagent-jira-oauth-c1': bundle('2026-12-02T10:00:00Z'), 'bgagent/abca-a/jira/c1': bundle('2026-12-02T10:00:00Z') },
      { c1: { jira_cloud_id: 'c1', oauth_secret_arn: 'arn:legacy-c1' } },
    );
    await migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'JiraReg' });
    expect(f.smCalls.some((c) => c.startsWith('PutSecretValueCommand'))).toBe(false);
    expect(f.smCalls).toContain('DescribeSecretCommand:bgagent/abca-a/jira/c1');
    expect(f.updates).toHaveLength(1);
  });

  test('a CreateSecret race re-enters the update path and carries a newer legacy value', async () => {
    const f = fakes(
      { 'bgagent-jira-oauth-c1': bundle('2026-12-02T12:00:00Z') },
      { c1: { jira_cloud_id: 'c1', oauth_secret_arn: 'arn:legacy-c1' } },
    );
    // The concurrent run wrote an older bundle.
    const send = f.sm as unknown as { send: (c: Command) => Promise<unknown> };
    const orig = send.send;
    send.send = async (c) => {
      if (c.constructor.name === 'CreateSecretCommand' && c.input.Name === 'bgagent/abca-a/jira/c1') {
        f.store.set(c.input.Name, bundle('2026-12-02T10:00:00Z'));
        throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
      }
      return orig(c);
    };
    const result = await migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'JiraReg' });
    expect(result.copy).toBe('updated');
    expect(f.store.get('bgagent/abca-a/jira/c1')).toBe(bundle('2026-12-02T12:00:00Z'));
  });

  test('refuses, writing nothing, an installation another deployment owns', async () => {
    const f = fakes({
      'bgagent/slack/T1': 'xoxb-1',
      'bgagent-claims/slack/T1': JSON.stringify({ deployment: 'abca-b', region: 'us-east-1', claimed_at: 't' }),
    }, SLACK_ROW);
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'SlackReg' }))
      .rejects.toBeInstanceOf(CliError);
    expect(f.store.has('bgagent/abca-a/slack/T1')).toBe(false);
    expect(f.smCalls.some((c) => c.startsWith('PutSecretValueCommand'))).toBe(false);
  });

  test('fails when there is nothing to migrate', async () => {
    const f = fakes({}, SLACK_ROW);
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'slack', id: 'T1', deployment: 'abca-a', region: 'us-east-1', registryTable: 'SlackReg' }))
      .rejects.toThrow(/Neither/);
  });

  test('needs the registry table for Jira and Linear', async () => {
    const f = fakes({});
    await expect(migrateIntegration(f.sm, f.ddb, { provider: 'jira', id: 'c1', deployment: 'abca-a', region: 'us-east-1', registryTable: '' }))
      .rejects.toThrow(/registry table/);
  });
});
