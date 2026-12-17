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

process.env.SLACK_USER_MAPPING_TABLE_NAME = 'SlackMap';

import { handler } from '../../src/handlers/slack-link';

// The handler refuses a pending row whose ttl has passed, so live fixtures carry a future one.
const FUTURE_TTL = Math.floor(Date.now() / 1000) + 600;

function makeEvent(body: unknown, userId?: string): APIGatewayProxyEvent {
  return {
    body: body === null ? null : JSON.stringify(body),
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/v1/slack/link',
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

describe('slack-link handler', () => {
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
    const result = await handler(makeEvent({ code: 12345 }, 'cognito-user-1'));
    expect(result.statusCode).toBe(400);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('404s when code is not found', async () => {
    ddbSend.mockResolvedValueOnce({ Item: undefined });
    const result = await handler(makeEvent({ code: 'XYZ123' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
  });

  test('404s when code exists but status is not pending', async () => {
    ddbSend.mockResolvedValueOnce({ Item: { slack_identity: 'pending#XYZ', status: 'consumed', ttl: FUTURE_TTL } });
    const result = await handler(makeEvent({ code: 'XYZ123' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
  });

  test('404s when the code is past its ttl', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: {
        slack_identity: 'pending#ABC123',
        status: 'pending',
        ttl: Math.floor(Date.now() / 1000) - 1,
        slack_team_id: 'T1',
        slack_user_id: 'U_slack',
      },
    });
    const result = await handler(makeEvent({ code: 'ABC123' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
    expect(ddbSend).toHaveBeenCalledTimes(1); // the Get only: nothing written or deleted
  });

  test.each([['absent', undefined], ['a string', String(FUTURE_TTL)]])('404s when the pending row has no numeric ttl (%s)', async (_shape, ttl) => {
    ddbSend.mockResolvedValueOnce({
      Item: { slack_identity: 'pending#ABC123', status: 'pending', ttl, slack_team_id: 'T1', slack_user_id: 'U_slack' },
    });
    const result = await handler(makeEvent({ code: 'ABC123' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(404);
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  // Shown red: `responseAttrs: []`, the table name read from another variable, `link_method: 'cli'`, each alone in slack-link.ts (seeded locally on 5d81b278, 2026-12-16)
  test('writes confirmed mapping and deletes pending record on success', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          slack_identity: 'pending#ABC123',
          status: 'pending',
          ttl: FUTURE_TTL,
          slack_team_id: 'T1',
          slack_user_id: 'U_slack',
        },
      })
      .mockResolvedValueOnce({ Attributes: { slack_team_id: 'T1', slack_user_id: 'U_slack' } }) // Delete (pending): returns the row
      .mockResolvedValueOnce({}); // Put (confirmed mapping)

    const result = await handler(makeEvent({ code: 'abc123' }, 'cognito-user-1'));
    expect(result.statusCode).toBe(200);
    const putCall = ddbSend.mock.calls.find(([cmd]) => cmd._type === 'Put');
    expect(putCall).toBeTruthy();
    expect(putCall![0].input.Item.slack_identity).toBe('T1#U_slack');
    expect(putCall![0].input.Item.platform_user_id).toBe('cognito-user-1');
    expect(putCall![0].input.Item.status).toBe('active');

    const deleteCall = ddbSend.mock.calls.find(([cmd]) => cmd._type === 'Delete');
    expect(deleteCall).toBeTruthy();
    expect(deleteCall![0].input.Key.slack_identity).toBe('pending#ABC123');

    expect(ddbSend.mock.calls.map(([cmd]) => cmd.input.TableName)).toEqual(['SlackMap', 'SlackMap', 'SlackMap']);
    expect(putCall![0].input.Item.link_method).toBe('slash_command');
    // What `bgagent slack link` prints.
    expect(JSON.parse(result.body).data).toEqual({
      message: 'Slack account linked successfully.',
      slack_team_id: 'T1',
      slack_user_id: 'U_slack',
      linked_at: putCall![0].input.Item.linked_at,
    });
  });

  // Shown red: `dryRun: true` in slack-link.ts (seeded locally on 5d81b278, 2026-12-16)
  test('links when the body asks for a dry run: the Slack route has none', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: { slack_identity: 'pending#ABC123', status: 'pending', ttl: FUTURE_TTL, slack_team_id: 'T1', slack_user_id: 'U1' },
      })
      .mockResolvedValueOnce({ Attributes: { slack_team_id: 'T1', slack_user_id: 'U1' } })
      .mockResolvedValueOnce({});

    const result = await handler(makeEvent({ code: 'ABC123', dry_run: true }, 'cognito-user-1'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data.dry_run).toBeUndefined();
    expect(ddbSend.mock.calls.map(([cmd]) => cmd._type)).toEqual(['Get', 'Delete', 'Put']);
  });

  test('normalizes the code (uppercase, trimmed)', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: { slack_identity: 'pending#ABC123', status: 'pending', ttl: FUTURE_TTL, slack_team_id: 'T1', slack_user_id: 'U1' },
      })
      .mockResolvedValueOnce({ Attributes: { slack_team_id: 'T1', slack_user_id: 'U1' } })
      .mockResolvedValueOnce({});

    await handler(makeEvent({ code: '  abc123  ' }, 'cognito-user-1'));
    const getCall = ddbSend.mock.calls.find(([cmd]) => cmd._type === 'Get');
    expect(getCall![0].input.Key.slack_identity).toBe('pending#ABC123');
  });
});
