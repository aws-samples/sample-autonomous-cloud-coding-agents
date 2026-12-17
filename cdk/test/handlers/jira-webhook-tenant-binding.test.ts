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

// Which secret verifies a delivery when the receiver has a tenant registry, which
// deliveries it refuses, and what it tells the processor about the secret that verified.
// A second group holds the tenant part of the dedup key.
//
// A file of its own because the handler reads JIRA_WORKSPACE_REGISTRY_TABLE_NAME when it
// is imported; jira-webhook.test.ts leaves it unset and covers the rest of the key.
import * as crypto from 'crypto';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const ddbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => {
  class ConditionalCheckFailedExceptionMock extends Error {
    constructor(opts: { message: string; $metadata?: unknown }) {
      super(opts.message);
      this.name = 'ConditionalCheckFailedException';
    }
  }
  return {
    DynamoDBClient: jest.fn(() => ({})),
    ConditionalCheckFailedException: ConditionalCheckFailedExceptionMock,
  };
});
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: ddbSend })) },
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  DeleteCommand: jest.fn((input: unknown) => ({ _type: 'Delete', input })),
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  ScanCommand: jest.fn((input: unknown) => ({ _type: 'Scan', input })),
}));

const lambdaSend = jest.fn();
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn(() => ({ send: lambdaSend })),
  InvokeCommand: jest.fn((input: unknown) => ({ _type: 'Invoke', input })),
}));

const smSend = jest.fn();
jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: jest.fn(() => ({ send: smSend })),
  GetSecretValueCommand: jest.fn((input: unknown) => ({ _type: 'GetSecretValue', input })),
}));

const STACK_WIDE_ARN = 'arn:aws:secretsmanager:us-east-1:123:secret:bgagent/jira/webhook-XYZ';
process.env.JIRA_WEBHOOK_SECRET_ARN = STACK_WIDE_ARN;
process.env.JIRA_WEBHOOK_DEDUP_TABLE_NAME = 'JiraDedup';
process.env.JIRA_WEBHOOK_PROCESSOR_FUNCTION_NAME = 'jira-processor';
process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME = 'JiraWorkspaceRegistry';

import { handler } from '../../src/handlers/jira-webhook';
import { _resetCachesForTesting } from '../../src/handlers/shared/jira-oauth-resolver';
import { invalidateJiraSecretCache } from '../../src/handlers/shared/jira-verify';
import { logger } from '../../src/handlers/shared/logger';

const STACK_WIDE_SECRET = 'test-jira-webhook-secret';
const TENANT_SECRET = 'test-jira-tenant-secret';
const TENANT = 'cloud-1';
const SITE_URL = 'https://acme.atlassian.net';
// The tenants of the dedup key's tests, each with a signing secret of its own.
const SECRET_A = 'test-jira-signing-secret-aaa';
const SECRET_B = 'test-jira-signing-secret-bbb';
const TENANT_A = 'cloud-aaa';
const TENANT_B = 'cloud-bbb';

/** The ARN of a tenant's OAuth secret. */
function oauthArn(cloudId: string): string {
  return `arn:aws:secretsmanager:us-east-1:123:secret:bgagent-jira-oauth-${cloudId}`;
}

/** A tenant's OAuth bundle: every field the resolver requires, and the signing secret. */
function oauthBundle(cloudId: string, signingSecret: string): string {
  return JSON.stringify({
    access_token: 'jira_at',
    refresh_token: 'jira_rt',
    expires_at: '2099-01-01T00:00:00.000Z',
    scope: 'read:jira-work',
    client_id: 'cid',
    client_secret: 'csec',
    cloud_id: cloudId,
    site_url: SITE_URL,
    installed_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    installed_by_platform_user_id: 'u-1',
    webhook_signing_secret: signingSecret,
  });
}

const SECRETS: Record<string, string> = {
  [STACK_WIDE_ARN]: STACK_WIDE_SECRET,
  [oauthArn(TENANT)]: oauthBundle(TENANT, TENANT_SECRET),
  [oauthArn(TENANT_A)]: oauthBundle(TENANT_A, SECRET_A),
  [oauthArn(TENANT_B)]: oauthBundle(TENANT_B, SECRET_B),
};

/** The keys claimed in the dedup table, in order. */
let claimedKeys: string[];

/**
 * A registry with a row of `status` for each of `tenants`, TENANT alone unless they are
 * given. `Put`, the dedup claim, succeeds once per key, as in the table.
 */
function withTenant(status: 'active' | 'revoked', tenants: readonly string[] = [TENANT]): void {
  const rows = tenants.map((cloudId) => ({ jira_cloud_id: cloudId, status }));
  ddbSend.mockImplementation(async (cmd: { _type: string; input: { Key?: { jira_cloud_id: string }; Item?: { dedup_key: string } } }) => {
    if (cmd._type === 'Scan') return { Items: rows };
    const row = rows.find((r) => r.jira_cloud_id === cmd.input.Key?.jira_cloud_id);
    if (cmd._type === 'Get' && row) {
      return { Item: { ...row, site_url: SITE_URL, oauth_secret_arn: oauthArn(row.jira_cloud_id) } };
    }
    if (cmd._type === 'Put') {
      const key = cmd.input.Item!.dedup_key;
      if (claimedKeys.includes(key)) {
        throw new ConditionalCheckFailedException({ $metadata: {}, message: 'The conditional request failed' });
      }
      claimedKeys.push(key);
    }
    return {};
  });
}

/**
 * A `jira:issue_created` delivery for ENG-42, signed with `secret` the way Atlassian
 * signs; with `commentId`, a `comment_created` delivery for that comment. Without
 * `cloudId` the body names no tenant: JSON.stringify drops the key.
 */
function delivery(secret: string, cloudId?: string, commentId?: string): APIGatewayProxyEvent {
  const body = JSON.stringify({
    webhookEvent: 'jira:issue_created',
    timestamp: Date.now(),
    cloudId,
    issue: { id: '10001', key: 'ENG-42' },
    ...(commentId && { webhookEvent: 'comment_created', comment: { id: commentId } }),
  });
  const digest = crypto.createHmac('sha256', secret).update(body).digest('hex');
  return {
    body,
    headers: { 'X-Hub-Signature': `sha256=${digest}` },
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEvent;
}

/** What the receiver handed to the processor. */
function forwarded(): Record<string, unknown> {
  const invoked = lambdaSend.mock.calls[0][0] as { input: { Payload: Uint8Array } };
  return JSON.parse(new TextDecoder().decode(invoked.input.Payload)) as Record<string, unknown>;
}

beforeEach(() => {
  // Both caches outlive a test: a cached registry row keeps an earlier test's status, and a
  // cached stack-wide secret is read without the Secrets Manager call a test looks for.
  _resetCachesForTesting();
  invalidateJiraSecretCache(STACK_WIDE_ARN);
  smSend.mockImplementation(async (cmd: { input: { SecretId: string } }) => ({ SecretString: SECRETS[cmd.input.SecretId] }));
  lambdaSend.mockResolvedValue({});
  claimedKeys = [];
});

describe('jira-webhook handler with a tenant registry', () => {
  test('a delivery signed with the secret of the tenant it names is dispatched, and the processor is told the stack-wide secret did not verify it', async () => {
    withTenant('active');

    const res = await handler(delivery(TENANT_SECRET, TENANT));

    expect(res.statusCode).toBe(200);
    expect(lambdaSend).toHaveBeenCalledTimes(1);
    expect(forwarded().verified_via_stack_wide).toBe(false);
  });

  test('a delivery signed with the stack-wide secret for a registered tenant is refused', async () => {
    withTenant('active');

    const res = await handler(delivery(STACK_WIDE_SECRET, TENANT));

    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).error).toBe('Invalid signature');
    expect(lambdaSend).not.toHaveBeenCalled();
    expect(ddbSend.mock.calls.map(([cmd]) => cmd._type)).not.toContain('Put');
    expect(smSend.mock.calls.map(([cmd]) => cmd.input.SecretId)).not.toContain(STACK_WIDE_ARN);
  });

  test.each([
    ['its own secret', TENANT_SECRET],
    ['the stack-wide secret', STACK_WIDE_SECRET],
  ])('a delivery for a revoked tenant, signed with %s, is refused with the 401 body of a signature mismatch; the log line has the reason', async (_signer, secret) => {
    withTenant('revoked');
    const warn = jest.spyOn(logger, 'warn');

    const res = await handler(delivery(secret, TENANT));

    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Invalid signature' });
    expect(warn).toHaveBeenCalledWith(
      'Jira webhook from revoked tenant — rejecting without stack-wide verification',
      { jira_cloud_id: TENANT, verified_jira_cloud_id: TENANT },
    );
    expect(lambdaSend).not.toHaveBeenCalled();
    expect(smSend.mock.calls.map(([cmd]) => cmd.input.SecretId)).not.toContain(STACK_WIDE_ARN);
  });

  test('a delivery that names no tenant is verified against the secret of the only active tenant: signed with the stack-wide secret, it is refused', async () => {
    withTenant('active');

    const res = await handler(delivery(STACK_WIDE_SECRET));

    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).error).toBe('Invalid signature');
    expect(lambdaSend).not.toHaveBeenCalled();
  });

  test('a delivery that names a tenant without a registry row is dispatched on the stack-wide secret, and the processor is told so', async () => {
    withTenant('active');

    const res = await handler(delivery(STACK_WIDE_SECRET, 'cloud-9'));

    expect(res.statusCode).toBe(200);
    expect(lambdaSend).toHaveBeenCalledTimes(1);
    expect(forwarded().verified_via_stack_wide).toBe(true);
  });
});

describe('jira-webhook handler: the tenant part of the dedup key', () => {
  test('two tenants delivering the same issue key, event and comment id are both dispatched, each under its own key', async () => {
    withTenant('active', [TENANT_A, TENANT_B]);
    const fromA = delivery(SECRET_A, TENANT_A, 'comment-1');
    const fromB = delivery(SECRET_B, TENANT_B, 'comment-1');

    const first = await handler(fromA);
    const second = await handler(fromB);
    const redelivery = await handler(fromA);

    expect([first, second, redelivery].map((result) => JSON.parse(result.body))).toEqual([
      { ok: true },
      { ok: true },
      { ok: true, deduped: true },
    ]);
    expect(claimedKeys).toEqual([
      'cloud-aaa#ENG-42#comment_created#comment-1',
      'cloud-bbb#ENG-42#comment_created#comment-1',
    ]);
    expect(lambdaSend).toHaveBeenCalledTimes(2);
  });

  test('a delivery that names no tenant is claimed under the sole active tenant, whose secret verified it', async () => {
    withTenant('active', [TENANT_A]);

    const result = await handler(delivery(SECRET_A, undefined, 'comment-1'));

    expect(JSON.parse(result.body)).toEqual({ ok: true });
    expect(claimedKeys).toEqual(['cloud-aaa#ENG-42#comment_created#comment-1']);
  });

  test('a delivery verified with the stack-wide secret is claimed under the constant, also when its body names a tenant', async () => {
    // The tenant the body names has no registry row, so the stack-wide secret verifies.
    withTenant('active', []);

    const result = await handler(delivery(STACK_WIDE_SECRET, TENANT_A, 'comment-1'));

    expect(JSON.parse(result.body)).toEqual({ ok: true });
    expect(claimedKeys).toEqual(['stack-wide#ENG-42#comment_created#comment-1']);
  });
});
