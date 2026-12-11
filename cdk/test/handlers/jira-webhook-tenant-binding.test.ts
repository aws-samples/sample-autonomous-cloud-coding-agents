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
//
// A file of its own because the handler reads JIRA_WORKSPACE_REGISTRY_TABLE_NAME when it
// is imported; jira-webhook.test.ts leaves it unset.
import * as crypto from 'crypto';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const ddbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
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
const TENANT_ARN = 'arn:aws:secretsmanager:us-east-1:123:secret:bgagent-jira-oauth-cloud-1';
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

const SECRETS: Record<string, string> = {
  [STACK_WIDE_ARN]: STACK_WIDE_SECRET,
  // The tenant's OAuth bundle: every field the resolver requires, and the signing secret.
  [TENANT_ARN]: JSON.stringify({
    access_token: 'jira_at',
    refresh_token: 'jira_rt',
    expires_at: '2099-01-01T00:00:00.000Z',
    scope: 'read:jira-work',
    client_id: 'cid',
    client_secret: 'csec',
    cloud_id: TENANT,
    site_url: SITE_URL,
    installed_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    installed_by_platform_user_id: 'u-1',
    webhook_signing_secret: TENANT_SECRET,
  }),
};

/** A registry whose only row is TENANT, with `status`. `Put`, the dedup claim, succeeds. */
function withTenant(status: 'active' | 'revoked'): void {
  ddbSend.mockImplementation(async (cmd: { _type: string; input: { Key?: { jira_cloud_id: string } } }) => {
    const row = { jira_cloud_id: TENANT, status };
    if (cmd._type === 'Scan') return { Items: [row] };
    if (cmd._type === 'Get' && cmd.input.Key?.jira_cloud_id === TENANT) {
      return { Item: { ...row, site_url: SITE_URL, oauth_secret_arn: TENANT_ARN } };
    }
    return {};
  });
}

/**
 * A `jira:issue_created` delivery for ENG-42, signed with `secret` the way Atlassian
 * signs. Without `cloudId` the body names no tenant: JSON.stringify drops the key.
 */
function delivery(secret: string, cloudId?: string): APIGatewayProxyEvent {
  const body = JSON.stringify({
    webhookEvent: 'jira:issue_created',
    timestamp: Date.now(),
    cloudId,
    issue: { id: '10001', key: 'ENG-42' },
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

describe('jira-webhook handler with a tenant registry', () => {
  beforeEach(() => {
    // Both caches outlive a test: a cached registry row keeps an earlier test's status, and a
    // cached stack-wide secret is read without the Secrets Manager call a test looks for.
    _resetCachesForTesting();
    invalidateJiraSecretCache(STACK_WIDE_ARN);
    smSend.mockImplementation(async (cmd: { input: { SecretId: string } }) => ({ SecretString: SECRETS[cmd.input.SecretId] }));
    lambdaSend.mockResolvedValue({});
  });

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
