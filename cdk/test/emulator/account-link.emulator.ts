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
 * Redeeming an account-link code against the AWS Emulator (ADR-013 Tier 2a).
 *
 * The link handler takes a code with a conditional delete that returns the row. The
 * condition names two reserved words, and which of several requests gets the row is
 * DynamoDB's decision, so neither shows with a mocked client. The Slack route stands
 * for the three: they are one handler.
 *
 * The pending rows are seeded here in the shape the Slack command processor writes
 * them: its writer is not exported and answers through Slack.
 *
 * The handler asks the user pool for its caller, so every caller is a user of a pool
 * that this file creates, and a disabled or deleted one is refused by what Cognito
 * answers for it.
 *
 * Runs only through `jest.emulator.config.js` (see ./harness).
 */

import { randomBytes, randomUUID } from 'node:crypto';
import {
  AdminCreateUserCommand, AdminDeleteUserCommand, AdminDisableUserCommand, CognitoIdentityProviderClient,
  CreateUserPoolCommand, DeleteUserPoolCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { RemovalPolicy } from 'aws-cdk-lib';
import type { CfnTable } from 'aws-cdk-lib/aws-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { integrationTable } from '../../src/constructs/integration-parts';

// The handler reads its table at module load, so the environment is set before it is
// imported. The name is unique to this file's run. The id of the user pool is the
// emulator's to give: the handler reads it at each request.
const TABLE = `emu-${randomUUID().slice(0, 8)}-slack-users`;
process.env.SLACK_USER_MAPPING_TABLE_NAME = TABLE;

import { makeClient, makeDocClient } from '../../src/handlers/shared/ua';
import { handler as slackLink } from '../../src/handlers/slack-link';
import { apiEvent, emulatorTables } from './harness';

const TEAM = 'T0EMULATOR';
const CONCURRENT_REQUESTS = 8;
const CODE_BYTES = 5;
const CODE_TTL_S = 600;

const ddb = makeDocClient();
const cognito = makeClient(CognitoIdentityProviderClient);

/** A member no other test has written for, so tests need no cleanup between them. */
const newId = (prefix: string): string => `${prefix}-${randomUUID()}`;

/** A user of the pool, by the two claims of its ID token that the handler reads. */
interface Caller { readonly sub: string; readonly username: string }

/** A new, enabled user of the pool. */
async function newUser(): Promise<Caller> {
  const { User } = await cognito.send(new AdminCreateUserCommand({
    UserPoolId: process.env.USER_POOL_ID,
    Username: `${randomUUID()}@example.com`,
    MessageAction: 'SUPPRESS',
  }));
  return { username: User!.Username!, sub: User!.Attributes!.find((attribute) => attribute.Name === 'sub')!.Value! };
}

/** Write the pending row of a new code for `member`, and return the code. */
async function issueCode(member: string): Promise<string> {
  const code = randomBytes(CODE_BYTES).toString('hex').toUpperCase();
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      slack_identity: `pending#${code}`,
      slack_team_id: TEAM,
      slack_user_id: member,
      link_method: 'slash_command',
      linked_at: new Date().toISOString(),
      status: 'pending',
      ttl: Math.floor(Date.now() / 1000) + CODE_TTL_S,
    },
  }));
  return code;
}

const redeem = (user: Caller, code: string): Promise<APIGatewayProxyResult> => slackLink(apiEvent(user.sub, {
  httpMethod: 'POST',
  path: '/v1/slack/link',
  body: JSON.stringify({ code }),
  requestContext: {
    authorizer: { claims: { 'sub': user.sub, 'cognito:username': user.username } },
  } as unknown as APIGatewayProxyEvent['requestContext'],
}));

async function row(identity: string): Promise<Record<string, unknown> | undefined> {
  return (await ddb.send(new GetCommand({ TableName: TABLE, Key: { slack_identity: identity }, ConsistentRead: true }))).Item;
}

describe('redeeming an account-link code against the AWS Emulator', () => {
  emulatorTables((stack) => {
    // As SlackIntegration declares it. `integrationTable` takes no table name, so the name goes on the resource.
    const table = integrationTable(stack, 'UserMappingTable', {
      partitionKey: 'slack_identity', ttl: true, platformUserIndex: true, removalPolicy: RemovalPolicy.DESTROY,
    });
    (table.node.defaultChild as CfnTable).tableName = TABLE;
  });
  beforeAll(async () => {
    // E-mail address as the username, as TaskApi declares its pool.
    const { UserPool } = await cognito.send(new CreateUserPoolCommand({ PoolName: `emu-${randomUUID().slice(0, 8)}-users`, UsernameAttributes: ['email'] }));
    process.env.USER_POOL_ID = UserPool!.Id!;
  });
  afterAll(async () => {
    if (process.env.USER_POOL_ID) await cognito.send(new DeleteUserPoolCommand({ UserPoolId: process.env.USER_POOL_ID }));
    cognito.destroy();
    ddb.destroy();
  });

  test('a code maps its identity to the caller once, and its row is gone', async () => {
    const member = newId('U');
    const user = await newUser();
    const code = await issueCode(member);

    const result = await redeem(user, code);

    expect(result.statusCode).toBe(200);
    expect(await row(`${TEAM}#${member}`)).toMatchObject({ platform_user_id: user.sub, slack_team_id: TEAM, slack_user_id: member, status: 'active' });
    expect(await row(`pending#${code}`)).toBeUndefined();

    const again = await redeem(await newUser(), code);

    expect(again.statusCode).toBe(404);
    expect(await row(`${TEAM}#${member}`)).toMatchObject({ platform_user_id: user.sub });
  });

  test('a disabled user and a deleted user redeem nothing, and the code stays for another user', async () => {
    const member = newId('U');
    const leaver = await newUser();
    const code = await issueCode(member);

    await cognito.send(new AdminDisableUserCommand({ UserPoolId: process.env.USER_POOL_ID, Username: leaver.username }));
    const disabled = await redeem(leaver, code);
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: process.env.USER_POOL_ID, Username: leaver.username }));
    const deleted = await redeem(leaver, code);

    expect([disabled.statusCode, deleted.statusCode]).toEqual([403, 403]);
    expect(await row(`${TEAM}#${member}`)).toBeUndefined();
    expect(await row(`pending#${code}`)).toMatchObject({ status: 'pending' });

    const user = await newUser();

    expect((await redeem(user, code)).statusCode).toBe(200);
    expect(await row(`${TEAM}#${member}`)).toMatchObject({ platform_user_id: user.sub });
  });

  test('of several requests with one code at once, one maps', async () => {
    const member = newId('U');
    const users: Caller[] = [];
    for (let i = 0; i < CONCURRENT_REQUESTS; i += 1) users.push(await newUser());
    const code = await issueCode(member);

    // A first round, with a code nobody issued, leaves an open connection for every request. Without
    // it one request goes out on the connection the test above left open, and the others, which wait
    // for a connection of their own, read after that request has deleted the row: their read refuses
    // them, and the delete decides nothing.
    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism -- fixed-size fixture, not input-derived
    await Promise.all(users.map((user) => redeem(user, 'NOSUCHCODE')));
    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism -- fixed-size fixture, not input-derived
    const results = await Promise.all(users.map((user) => redeem(user, code)));

    const linked = users.filter((_, i) => results[i].statusCode === 200);
    expect(linked).toHaveLength(1);
    expect(results.filter((result) => result.statusCode === 404)).toHaveLength(CONCURRENT_REQUESTS - 1);
    expect(await row(`${TEAM}#${member}`)).toMatchObject({ platform_user_id: linked[0].sub });
    expect(await row(`pending#${code}`)).toBeUndefined();
  });
});
