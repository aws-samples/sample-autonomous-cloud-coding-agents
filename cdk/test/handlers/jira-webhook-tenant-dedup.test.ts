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

/**
 * The tenant part of the receiver's dedup key on a stack with a tenant registry.
 *
 * A file of its own because the handler reads `JIRA_WORKSPACE_REGISTRY_TABLE_NAME`
 * when it is imported. `jira-webhook.test.ts` leaves it unset and covers the rest
 * of the key.
 */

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

const STACK_WIDE_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123:secret:bgagent/jira/webhook-XYZ';
process.env.JIRA_WEBHOOK_SECRET_ARN = STACK_WIDE_SECRET_ARN;
process.env.JIRA_WEBHOOK_DEDUP_TABLE_NAME = 'JiraDedup';
process.env.JIRA_WEBHOOK_PROCESSOR_FUNCTION_NAME = 'jira-processor';
process.env.JIRA_WORKSPACE_REGISTRY_TABLE_NAME = 'JiraWorkspaceRegistry';

import { handler } from '../../src/handlers/jira-webhook';
import { invalidateJiraOauthCache } from '../../src/handlers/shared/jira-oauth-resolver';

const STACK_WIDE_SECRET = 'test-jira-stack-wide-secret';
const SECRET_A = 'test-jira-signing-secret-aaa';
const SECRET_B = 'test-jira-signing-secret-bbb';
const TENANT_A = 'cloud-aaa';
const TENANT_B = 'cloud-bbb';
const TENANTS: Record<string, { readonly secretArn: string; readonly signingSecret: string }> = {
  [TENANT_A]: { secretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:bgagent-jira-oauth-cloud-aaa', signingSecret: SECRET_A },
  [TENANT_B]: { secretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:bgagent-jira-oauth-cloud-bbb', signingSecret: SECRET_B },
};

/** The tenants with an active registry row; each test sets it. */
let registered: string[];
/** The keys claimed in the dedup table, in order. A key is claimed once, as in the table. */
let claimedKeys: string[];

function oauthBundle(cloudId: string, signingSecret: string): string {
  return JSON.stringify({
    access_token: 'jira_oauth_default',
    refresh_token: 'jira_refresh_default',
    expires_at: '2099-01-01T00:00:00.000Z',
    scope: 'read:jira-work write:jira-work offline_access',
    client_id: 'cid',
    client_secret: 'csec',
    cloud_id: cloudId,
    site_url: `https://${cloudId}.atlassian.net`,
    installed_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    installed_by_platform_user_id: 'cog-sub',
    webhook_signing_secret: signingSecret,
  });
}

/** A `comment_created` delivery for ENG-42, comment-1. `cloudId` is left out when not given. */
function commentCreated(cloudId?: string): string {
  return JSON.stringify({
    webhookEvent: 'comment_created',
    timestamp: Date.now(),
    ...(cloudId && { cloudId }),
    issue: { id: '10001', key: 'ENG-42', fields: { project: { id: 'p1', key: 'ENG' } } },
    comment: { id: 'comment-1' },
  });
}

function signedWith(signingSecret: string, body: string): APIGatewayProxyEvent {
  const digest = crypto.createHmac('sha256', signingSecret).update(body).digest('hex');
  return {
    body,
    headers: { 'X-Hub-Signature': `sha256=${digest}` },
    httpMethod: 'POST',
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEvent;
}

describe('jira-webhook handler: the tenant part of the dedup key', () => {
  beforeEach(() => {
    registered = [];
    claimedKeys = [];
    for (const [cloudId, tenant] of Object.entries(TENANTS)) invalidateJiraOauthCache(cloudId, tenant.secretArn);
    lambdaSend.mockReset().mockResolvedValue({});
    smSend.mockReset().mockImplementation(async (cmd: { input: { SecretId: string } }) => {
      if (cmd.input.SecretId === STACK_WIDE_SECRET_ARN) return { SecretString: STACK_WIDE_SECRET };
      const [cloudId, tenant] = Object.entries(TENANTS).find(([, t]) => t.secretArn === cmd.input.SecretId)!;
      return { SecretString: oauthBundle(cloudId, tenant.signingSecret) };
    });
    ddbSend.mockReset().mockImplementation(async (cmd: {
      _type: string;
      input: { Key?: { jira_cloud_id: string }; Item?: { dedup_key: string } };
    }) => {
      if (cmd._type === 'Scan') {
        return { Items: registered.map((cloudId) => ({ jira_cloud_id: cloudId, status: 'active' })) };
      }
      if (cmd._type === 'Get') {
        const cloudId = cmd.input.Key!.jira_cloud_id;
        if (!registered.includes(cloudId)) return {};
        return {
          Item: {
            jira_cloud_id: cloudId,
            site_url: `https://${cloudId}.atlassian.net`,
            oauth_secret_arn: TENANTS[cloudId].secretArn,
            status: 'active',
          },
        };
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
  });

  test('two tenants delivering the same issue key, event and comment id are both dispatched, each under its own key', async () => {
    registered = [TENANT_A, TENANT_B];
    const fromA = commentCreated(TENANT_A);
    const fromB = commentCreated(TENANT_B);

    const first = await handler(signedWith(SECRET_A, fromA));
    const second = await handler(signedWith(SECRET_B, fromB));
    const redelivery = await handler(signedWith(SECRET_A, fromA));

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
    registered = [TENANT_A];
    const body = commentCreated();

    const result = await handler(signedWith(SECRET_A, body));

    expect(JSON.parse(result.body)).toEqual({ ok: true });
    expect(claimedKeys).toEqual(['cloud-aaa#ENG-42#comment_created#comment-1']);
  });

  test('a delivery verified with the stack-wide secret is claimed under the constant, also when its body names a tenant', async () => {
    // The tenant the body names has no registry row, so the stack-wide secret verifies.
    const body = commentCreated(TENANT_A);

    const result = await handler(signedWith(STACK_WIDE_SECRET, body));

    expect(JSON.parse(result.body)).toEqual({ ok: true });
    expect(claimedKeys).toEqual(['stack-wide#ENG-42#comment_created#comment-1']);
  });
});
