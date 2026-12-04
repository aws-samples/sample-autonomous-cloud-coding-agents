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
 * Runs only through `jest.emulator.config.js` (see ./harness).
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { RemovalPolicy } from 'aws-cdk-lib';
import type { CfnTable } from 'aws-cdk-lib/aws-dynamodb';
import type { APIGatewayProxyResult } from 'aws-lambda';
import { integrationTable } from '../../src/constructs/integration-parts';

// The handler reads its configuration at module load, so the environment is set
// before it is imported. The name is unique to this file's run.
const TABLE = `emu-${randomUUID().slice(0, 8)}-slack-users`;
process.env.SLACK_USER_MAPPING_TABLE_NAME = TABLE;

import { makeDocClient } from '../../src/handlers/shared/ua';
import { handler as slackLink } from '../../src/handlers/slack-link';
import { apiEvent, emulatorTables } from './harness';

const TEAM = 'T0EMULATOR';
const CONCURRENT_REQUESTS = 8;
const CODE_BYTES = 5;
const CODE_TTL_S = 600;

const ddb = makeDocClient();

/** A user or member no other test has written for, so tests need no cleanup between them. */
const newId = (prefix: string): string => `${prefix}-${randomUUID()}`;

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

const redeem = (user: string, code: string): Promise<APIGatewayProxyResult> =>
  slackLink(apiEvent(user, { httpMethod: 'POST', path: '/v1/slack/link', body: JSON.stringify({ code }) }));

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
  afterAll(() => ddb.destroy());

  test('a code maps its identity to the caller once, and its row is gone', async () => {
    const member = newId('U');
    const user = newId('user');
    const code = await issueCode(member);

    const result = await redeem(user, code);

    expect(result.statusCode).toBe(200);
    expect(await row(`${TEAM}#${member}`)).toMatchObject({ platform_user_id: user, slack_team_id: TEAM, slack_user_id: member, status: 'active' });
    expect(await row(`pending#${code}`)).toBeUndefined();

    const again = await redeem(newId('user'), code);

    expect(again.statusCode).toBe(404);
    expect(await row(`${TEAM}#${member}`)).toMatchObject({ platform_user_id: user });
  });

  test('of several requests with one code at once, one maps', async () => {
    const member = newId('U');
    const users = Array.from({ length: CONCURRENT_REQUESTS }, () => newId('user'));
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
    expect(await row(`${TEAM}#${member}`)).toMatchObject({ platform_user_id: linked[0] });
    expect(await row(`pending#${code}`)).toBeUndefined();
  });
});
