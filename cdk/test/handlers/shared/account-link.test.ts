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

interface Sent { readonly _type: 'Get' | 'Put' | 'Delete'; readonly input: Record<string, any> }

const ddbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: ddbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  DeleteCommand: jest.fn((input: unknown) => ({ _type: 'Delete', input })),
}));

const cognitoSend = jest.fn();
jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  CognitoIdentityProviderClient: jest.fn(() => ({ send: cognitoSend })),
  AdminGetUserCommand: jest.fn((input: unknown) => ({ input })),
}));

jest.mock('ulid', () => ({ ulid: jest.fn(() => 'REQ-ULID') }));

process.env.USER_POOL_ID = 'us-east-1_pool';

import { makeLinkHandler, type LinkSpec } from '../../../src/handlers/shared/account-link';
import { logger } from '../../../src/handlers/shared/logger';

// A surface of the suite's own, with a dry run: what the three real surfaces add is in their suites.
const SPEC: LinkSpec = {
  surface: 'Acme',
  tableName: 'AcmeMap',
  identityAttr: 'acme_identity',
  tenantAttr: 'acme_org_id',
  userAttr: 'acme_user_id',
  responseAttrs: ['acme_org_id', 'acme_user_id', 'acme_user_name'],
  mappingExtras: { status: 'active', link_method: 'test' },
  dryRun: true,
  upperCaseCode: false,
};
const handler = makeLinkHandler(SPEC);

const CODE = 'link-3f8b4a2c';
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function pendingRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    acme_identity: `pending#${CODE}`,
    status: 'pending',
    ttl: nowSeconds() + 600,
    acme_org_id: 'org-1',
    acme_user_id: 'member-1',
    acme_user_name: 'Ada Lovelace',
    ...overrides,
  };
}

/** A request as the API's Cognito authorizer hands it over: the claims of the caller's ID token. */
function linkEvent(body: unknown, userId = 'user-a', claims: Record<string, string> = { 'cognito:username': `name-of-${userId}` }): APIGatewayProxyEvent {
  return {
    body: JSON.stringify(body),
    requestContext: { authorizer: { claims: { sub: userId, ...claims } } },
  } as unknown as APIGatewayProxyEvent;
}

/** The error DynamoDB answers with when the condition of a write does not hold. */
function conditionFailed(): Error {
  return Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
}

/** The error Cognito answers with for a user the pool does not hold. */
function userNotFound(): Error {
  return Object.assign(new Error('User does not exist.'), { name: 'UserNotFoundException' });
}

/**
 * Answer the handler from a table that holds `row` under the code: a read sees the row
 * while it is there, the first delete takes it and returns it, a later delete fails its
 * condition, and a put returns `replaced`, the mapping it wrote over.
 */
function tableWith(row: Record<string, unknown> | undefined, replaced?: Record<string, unknown>): void {
  let pending = row;
  ddbSend.mockImplementation(async (command: Sent) => {
    if (command._type === 'Get') return { Item: pending };
    if (command._type === 'Put') return { Attributes: replaced };
    // A delete.
    if (!pending) throw conditionFailed();
    const claimed = pending;
    pending = undefined;
    return { Attributes: claimed };
  });
}

const sent = (type?: Sent['_type']): Sent[] => ddbSend.mock.calls.map(([command]) => command as Sent)
  .filter((command) => !type || command._type === type);

describe('makeLinkHandler', () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    ddbSend.mockReset();
    // The pool holds every caller as an enabled user, unless a test says otherwise.
    cognitoSend.mockReset().mockResolvedValue({ Enabled: true });
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  test('asks the pool for the user that the token names, before it reads the code', async () => {
    tableWith(pendingRow());

    const result = await handler(linkEvent({ code: CODE }, 'user-a'));

    expect(result.statusCode).toBe(200);
    expect(cognitoSend.mock.calls.map(([command]) => command.input)).toEqual([{ UserPoolId: 'us-east-1_pool', Username: 'name-of-user-a' }]);
    expect(cognitoSend.mock.invocationCallOrder[0]).toBeLessThan(ddbSend.mock.invocationCallOrder[0]);
  });

  test('asks the pool for the user id when the request carries no cognito:username', async () => {
    tableWith(pendingRow());

    const result = await handler(linkEvent({ code: CODE }, 'user-a', {}));

    expect(result.statusCode).toBe(200);
    expect(cognitoSend.mock.calls.map(([command]) => command.input)).toEqual([{ UserPoolId: 'us-east-1_pool', Username: 'user-a' }]);
  });

  test.each<[string, () => void, Record<string, unknown>]>([
    ['a disabled user', () => cognitoSend.mockResolvedValue({ Enabled: false }), {}],
    ['a disabled user in a dry run', () => cognitoSend.mockResolvedValue({ Enabled: false }), { dry_run: true }],
    ['a user the pool does not hold', () => cognitoSend.mockRejectedValue(userNotFound()), {}],
    ['a user the pool does not hold, in a dry run', () => cognitoSend.mockRejectedValue(userNotFound()), { dry_run: true }],
    ['a user whose record does not say that it is enabled', () => cognitoSend.mockResolvedValue({}), {}],
  ])('answers 403 to %s, with a warn line, and neither reads nor redeems the code', async (_case, arrange, extra) => {
    tableWith(pendingRow());
    arrange();

    const result = await handler(linkEvent({ code: CODE, ...extra }, 'user-a'));

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body).error).toMatchObject({ code: 'FORBIDDEN', message: 'Your account is not active.' });
    expect(sent()).toEqual([]);
    expect(warn.mock.calls).toEqual([['Acme link refused: the Cognito user is disabled or gone', { platform_user_id: 'user-a', request_id: 'REQ-ULID' }]]);
    expect(error).not.toHaveBeenCalled();
  });

  test.each([{}, { dry_run: true }])('answers 500, with an error line of its own, and neither reads nor redeems the code when the pool cannot be asked (%j)', async (extra) => {
    tableWith(pendingRow());
    cognitoSend.mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }));

    const result = await handler(linkEvent({ code: CODE, ...extra }, 'user-a'));

    expect(result.statusCode).toBe(500);
    expect(sent()).toEqual([]);
    expect(error.mock.calls).toEqual([['Acme link could not read the Cognito user', {
      platform_user_id: 'user-a',
      error: 'Rate exceeded',
      request_id: 'REQ-ULID',
    }]]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('deletes the pending row, on the condition that it is pending and not expired, before it writes the mapping', async () => {
    tableWith(pendingRow());
    const before = nowSeconds();

    const result = await handler(linkEvent({ code: CODE }));

    expect(result.statusCode).toBe(200);
    expect(sent().map((command) => command._type)).toEqual(['Get', 'Delete', 'Put']);
    const [{ input }] = sent('Delete');
    expect(input).toEqual({
      TableName: 'AcmeMap',
      Key: { acme_identity: `pending#${CODE}` },
      ConditionExpression: '#status = :pending AND #ttl >= :now',
      ExpressionAttributeNames: { '#status': 'status', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':pending': 'pending', ':now': expect.any(Number) },
      ReturnValues: 'ALL_OLD',
    });
    expect(input.ExpressionAttributeValues[':now']).toBeGreaterThanOrEqual(before);
    expect(input.ExpressionAttributeValues[':now']).toBeLessThanOrEqual(nowSeconds());
    expect(sent('Put')[0].input.Item).toEqual({
      acme_identity: 'org-1#member-1',
      platform_user_id: 'user-a',
      acme_org_id: 'org-1',
      acme_user_id: 'member-1',
      linked_at: expect.any(String),
      status: 'active',
      link_method: 'test',
    });
    expect(JSON.parse(result.body).data).toEqual({
      message: 'Acme account linked successfully.',
      acme_org_id: 'org-1',
      acme_user_id: 'member-1',
      acme_user_name: 'Ada Lovelace',
      linked_at: sent('Put')[0].input.Item.linked_at,
    });
  });

  test('maps the row that the delete returns', async () => {
    ddbSend
      .mockResolvedValueOnce({ Item: pendingRow() })
      .mockResolvedValueOnce({ Attributes: pendingRow({ acme_org_id: 'org-2', acme_user_id: 'member-2', acme_user_name: 'Grace Hopper' }) })
      .mockResolvedValueOnce({});

    const result = await handler(linkEvent({ code: CODE }));

    expect(result.statusCode).toBe(200);
    expect(sent('Put')[0].input.Item).toMatchObject({ acme_identity: 'org-2#member-2', acme_org_id: 'org-2', acme_user_id: 'member-2' });
    expect(JSON.parse(result.body).data).toMatchObject({ acme_org_id: 'org-2', acme_user_id: 'member-2', acme_user_name: 'Grace Hopper' });
  });

  test('answers 404 and writes no mapping when DynamoDB refuses the delete', async () => {
    ddbSend.mockResolvedValueOnce({ Item: pendingRow() }).mockRejectedValueOnce(conditionFailed());

    const result = await handler(linkEvent({ code: CODE }));

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body).error.message).toBe('Invalid or expired link code.');
    expect(sent().map((command) => command._type)).toEqual(['Get', 'Delete']);
  });

  test('answers 500 and writes no mapping when the delete fails', async () => {
    ddbSend.mockResolvedValueOnce({ Item: pendingRow() }).mockRejectedValueOnce(new Error('Internal server error'));

    const result = await handler(linkEvent({ code: CODE }));

    expect(result.statusCode).toBe(500);
    expect(sent().map((command) => command._type)).toEqual(['Get', 'Delete']);
  });

  test('answers 500 when the mapping cannot be written, and sends nothing after that', async () => {
    ddbSend
      .mockResolvedValueOnce({ Item: pendingRow() })
      .mockResolvedValueOnce({ Attributes: pendingRow() })
      .mockRejectedValueOnce(new Error('Internal server error'));

    const result = await handler(linkEvent({ code: CODE }));

    expect(result.statusCode).toBe(500);
    expect(sent().map((command) => command._type)).toEqual(['Get', 'Delete', 'Put']);
  });

  test('of two requests with one code, one maps', async () => {
    tableWith(pendingRow());

    const first = handler(linkEvent({ code: CODE }, 'user-a'));
    const second = handler(linkEvent({ code: CODE }, 'user-b'));
    const results = [await first, await second];

    // Both requests read the row and went on to the delete, so the delete is what decided.
    expect(sent('Delete')).toHaveLength(2);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 404]);
    const winner = results[0].statusCode === 200 ? 'user-a' : 'user-b';
    expect(sent('Put').map((command) => command.input.Item.platform_user_id)).toEqual([winner]);
  });

  test.each<[string, () => void, Record<string, unknown>]>([
    ['an unknown code', () => tableWith(undefined), {}],
    ['an unknown code in a dry run', () => tableWith(undefined), { dry_run: true }],
    ['a code past its ttl', () => tableWith(pendingRow({ ttl: nowSeconds() - 1 })), {}],
    ['a code that another request deleted first', () => {
      ddbSend.mockResolvedValueOnce({ Item: pendingRow() }).mockRejectedValueOnce(conditionFailed());
    }, {}],
    ['a code whose delete returned no row', () => {
      ddbSend.mockResolvedValueOnce({ Item: pendingRow() }).mockResolvedValueOnce({});
    }, {}],
  ])('writes a warn line with the caller, and without the code, when it refuses %s', async (_case, arrange, extra) => {
    arrange();

    const result = await handler(linkEvent({ code: CODE, ...extra }, 'user-a'));

    expect(result.statusCode).toBe(404);
    expect(warn.mock.calls).toEqual([['Acme link code refused', { platform_user_id: 'user-a', request_id: 'REQ-ULID' }]]);
    expect(sent('Put')).toHaveLength(0);
  });

  test('answers 400 for a code of 65 characters, without a DynamoDB call', async () => {
    const result = await handler(linkEvent({ code: 'a'.repeat(65) }));

    expect(result.statusCode).toBe(400);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('looks up a code of 64 characters, counted after the trim', async () => {
    tableWith(undefined);

    const result = await handler(linkEvent({ code: `  ${'a'.repeat(64)}  ` }));

    expect(result.statusCode).toBe(404);
    expect(sent('Get')[0].input.Key).toEqual({ acme_identity: `pending#${'a'.repeat(64)}` });
  });

  test('a dry run returns the identity and deletes nothing', async () => {
    tableWith(pendingRow());

    const result = await handler(linkEvent({ code: CODE, dry_run: true }));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data).toEqual({ dry_run: true, acme_org_id: 'org-1', acme_user_id: 'member-1', acme_user_name: 'Ada Lovelace' });
    expect(sent().map((command) => command._type)).toEqual(['Get']);
  });

  test('a surface without a dry run links when the body asks for one', async () => {
    tableWith(pendingRow());

    const result = await makeLinkHandler({ ...SPEC, dryRun: false })(linkEvent({ code: CODE, dry_run: true }));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data.dry_run).toBeUndefined();
    expect(sent().map((command) => command._type)).toEqual(['Get', 'Delete', 'Put']);
  });

  test('writes a warn line when the mapping it replaces belonged to another platform user', async () => {
    tableWith(pendingRow(), { acme_identity: 'org-1#member-1', platform_user_id: 'user-before', status: 'active' });

    const result = await handler(linkEvent({ code: CODE }, 'user-a'));

    expect(result.statusCode).toBe(200);
    expect(sent('Put')[0].input.ReturnValues).toBe('ALL_OLD');
    expect(warn.mock.calls).toEqual([['Acme account link replaced the link of another platform user', {
      platform_user_id: 'user-a',
      replaced_platform_user_id: 'user-before',
      acme_org_id: 'org-1',
      acme_user_id: 'member-1',
      request_id: 'REQ-ULID',
    }]]);
  });

  test.each([
    ['there was none', undefined],
    ["it was the caller's own", { acme_identity: 'org-1#member-1', platform_user_id: 'user-a', status: 'active' }],
  ])('writes no warn line for the mapping it replaces when %s', async (_case, replaced) => {
    tableWith(pendingRow(), replaced);

    const result = await handler(linkEvent({ code: CODE }, 'user-a'));

    expect(result.statusCode).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  });
});
