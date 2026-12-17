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

import type { APIGatewayProxyEvent } from 'aws-lambda';

const ddbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: ddbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  DeleteCommand: jest.fn((input: unknown) => ({ _type: 'Delete', input })),
}));
// The pool holds every caller as an enabled user. What the handler answers another caller is in the suite of shared/account-link.
jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  CognitoIdentityProviderClient: jest.fn(() => ({ send: jest.fn(async () => ({ Enabled: true })) })),
  AdminGetUserCommand: jest.fn((input: unknown) => ({ input })),
}));

jest.mock('ulid', () => ({ ulid: jest.fn(() => 'REQ-ULID') }));

process.env.JIRA_USER_MAPPING_TABLE_NAME = 'JiraMap';

import { handler } from '../../src/handlers/jira-link';

// The handler refuses a pending row whose ttl has passed, so live fixtures carry a future one.
const FUTURE_TTL = Math.floor(Date.now() / 1000) + 600;

function makeEvent(body: unknown, userId?: string): APIGatewayProxyEvent {
  return {
    body: body === null ? null : JSON.stringify(body),
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/v1/jira/link',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    requestContext: userId
      ? ({ authorizer: { claims: { sub: userId } } } as unknown as APIGatewayProxyEvent['requestContext'])
      : ({} as APIGatewayProxyEvent['requestContext']),
    resource: '',
  };
}

describe('jira-link handler', () => {
  beforeEach(() => {
    ddbSend.mockReset();
  });

  test('401s without a Cognito JWT', async () => {
    const result = await handler(makeEvent({ code: 'ABC123' }));
    expect(result.statusCode).toBe(401);
  });

  test('400s without a code in the body', async () => {
    const result = await handler(makeEvent({}, 'cognito-user-1'));
    expect(result.statusCode).toBe(400);
  });

  test('400s when the code is not a string', async () => {
    const result = await handler(makeEvent({ code: 123 }, 'cognito-user-1'));
    expect(result.statusCode).toBe(400);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('404s when code is not found', async () => {
    ddbSend.mockResolvedValueOnce({ Item: undefined });
    const result = await handler(makeEvent({ code: 'XYZ123' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
  });

  test('404s when code exists but status is not pending', async () => {
    ddbSend.mockResolvedValueOnce({ Item: { jira_identity: 'pending#XYZ', status: 'consumed', ttl: FUTURE_TTL } });
    const result = await handler(makeEvent({ code: 'XYZ123' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
  });

  test.each([false, true])('404s when the code is past its ttl (dry_run: %s)', async (dryRun) => {
    ddbSend.mockResolvedValueOnce({
      Item: {
        jira_identity: 'pending#link-3f8b4a2c',
        status: 'pending',
        ttl: Math.floor(Date.now() / 1000) - 1,
        jira_cloud_id: 'cloud-1',
        jira_account_id: 'acc-1',
      },
    });
    const result = await handler(makeEvent({ code: 'link-3f8b4a2c', dry_run: dryRun }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
    expect(ddbSend).toHaveBeenCalledTimes(1); // the Get only: nothing written or deleted
  });

  test.each([['absent', undefined], ['a string', String(FUTURE_TTL)]])('404s when the pending row has no numeric ttl (%s)', async (_shape, ttl) => {
    ddbSend.mockResolvedValueOnce({
      Item: {
        jira_identity: 'pending#link-3f8b4a2c',
        status: 'pending',
        ttl,
        jira_cloud_id: 'cloud-1',
        jira_account_id: 'acc-1',
      },
    });
    const result = await handler(makeEvent({ code: 'link-3f8b4a2c' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  // Shown red: 'jira_account_id' left out of `responseAttrs`, the table name read from another variable, `link_method: 'slash_command'`, each alone in jira-link.ts (seeded locally on 5d81b278, 2026-12-16)
  test('writes confirmed mapping and deletes pending record on success', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_identity: 'pending#link-3f8b4a2c',
          status: 'pending',
          ttl: FUTURE_TTL,
          jira_cloud_id: 'cloud-1',
          jira_account_id: 'acc-1',
        },
      })
      .mockResolvedValueOnce({ Attributes: { jira_cloud_id: 'cloud-1', jira_account_id: 'acc-1' } }) // Delete (pending): returns the row
      .mockResolvedValueOnce({}); // Put (confirmed mapping)

    const result = await handler(makeEvent({ code: 'link-3f8b4a2c' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(200);
    const getCall = ddbSend.mock.calls.find(([cmd]) => cmd._type === 'Get');
    expect(getCall![0].input.ConsistentRead).toBe(true);
    const putCall = ddbSend.mock.calls.find(([cmd]) => cmd._type === 'Put');
    expect(putCall).toBeTruthy();
    expect(putCall![0].input.Item.jira_identity).toBe('cloud-1#acc-1');
    expect(putCall![0].input.Item.platform_user_id).toBe('cognito-user-1');
    expect(putCall![0].input.Item.status).toBe('active');

    const deleteCall = ddbSend.mock.calls.find(([cmd]) => cmd._type === 'Delete');
    expect(deleteCall).toBeTruthy();
    expect(deleteCall![0].input.Key.jira_identity).toBe('pending#link-3f8b4a2c');

    expect(ddbSend.mock.calls.map(([cmd]) => cmd.input.TableName)).toEqual(['JiraMap', 'JiraMap', 'JiraMap']);
    expect(putCall![0].input.Item.link_method).toBe('cli');
    // What `bgagent jira link --output json` prints. The row above has no site URL, name or e-mail address, so they are ''.
    expect(JSON.parse(result.body).data).toEqual({
      message: 'Jira account linked successfully.',
      jira_cloud_id: 'cloud-1',
      jira_site_url: '',
      jira_account_id: 'acc-1',
      jira_user_name: '',
      jira_user_email: '',
      linked_at: putCall![0].input.Item.linked_at,
    });
  });

  test('dry_run returns the linked identity without writing or deleting', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: {
        jira_identity: 'pending#link-3f8b4a2c',
        status: 'pending',
        ttl: FUTURE_TTL,
        jira_cloud_id: 'cloud-1',
        jira_site_url: 'https://acme.atlassian.net',
        jira_account_id: 'acc-1',
        jira_user_name: 'Ada Lovelace',
        jira_user_email: 'ada@example.com',
      },
    });

    const result = await handler(makeEvent({ code: 'link-3f8b4a2c', dry_run: true }, 'cognito-user-1'));

    expect(result.statusCode).toBe(200);
    const parsed = JSON.parse(result.body) as {
      data: {
        dry_run: boolean;
        jira_user_email: string;
        jira_user_name: string;
        jira_site_url: string;
      };
    };
    expect(parsed.data.dry_run).toBe(true);
    expect(parsed.data.jira_user_email).toBe('ada@example.com');
    expect(parsed.data.jira_user_name).toBe('Ada Lovelace');
    expect(parsed.data.jira_site_url).toBe('https://acme.atlassian.net');

    // Critical: the dry-run path must not write or delete.
    expect(ddbSend.mock.calls.filter(([cmd]) => cmd._type === 'Put')).toHaveLength(0);
    expect(ddbSend.mock.calls.filter(([cmd]) => cmd._type === 'Delete')).toHaveLength(0);
  });

  test('dry_run still 404s when the code is invalid (preview must not leak existence)', async () => {
    ddbSend.mockResolvedValueOnce({ Item: undefined });
    const result = await handler(makeEvent({ code: 'link-deadbeef', dry_run: true }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
    expect(ddbSend.mock.calls.filter(([cmd]) => cmd._type === 'Put')).toHaveLength(0);
  });

  test('preserves code case and trims whitespace (codes are case-sensitive)', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_identity: 'pending#link-3f8b4a2c',
          status: 'pending',
          ttl: FUTURE_TTL,
          jira_cloud_id: 'c',
          jira_account_id: 'a',
        },
      })
      .mockResolvedValueOnce({ Attributes: { jira_cloud_id: 'c', jira_account_id: 'a' } })
      .mockResolvedValueOnce({});

    await handler(makeEvent({ code: '  link-3f8b4a2c  ' }, 'cognito-user-1'));
    const getCall = ddbSend.mock.calls.find(([cmd]) => cmd._type === 'Get');
    expect(getCall![0].input.Key.jira_identity).toBe('pending#link-3f8b4a2c');
  });
});
