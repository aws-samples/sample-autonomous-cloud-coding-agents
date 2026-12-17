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

import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { revokeAccountLinks } from '../src/account-links';
import { documentClient } from '../src/dynamo-clients';
import { CliError } from '../src/errors';
import { getStackOutputs } from '../src/stack-outputs';

jest.mock('../src/dynamo-clients', () => ({ documentClient: jest.fn() }));
jest.mock('../src/stack-outputs', () => ({ getStackOutputs: jest.fn() }));

const send = jest.fn();
const getStackOutputsMock = jest.mocked(getStackOutputs);

const NOW = '2026-11-28T12:00:00.000Z';

/** The rows that the index of each table returns for the user, in pages. A table that is not named answers without `Items`. */
function answerQueries(pagesByTable: Record<string, Record<string, unknown>[][]>): void {
  send.mockImplementation(async (command: QueryCommand | UpdateCommand) => {
    if (!(command instanceof QueryCommand)) return {};
    const pages = pagesByTable[command.input.TableName!];
    if (!pages) return {};
    const page = Number(command.input.ExclusiveStartKey?.page ?? 0);
    return { Items: pages[page], ...(page + 1 < pages.length && { LastEvaluatedKey: { page: page + 1 } }) };
  });
}

/** What was sent, in order: the command's name and its input. */
function sent(): [string, unknown][] {
  return send.mock.calls.map(([command]) => [command.constructor.name, command.input]);
}

function update(tableName: string, key: Record<string, string>): [string, unknown] {
  return ['UpdateCommand', {
    TableName: tableName,
    Key: key,
    UpdateExpression: 'SET #status = :revoked, revoked_at = :now',
    ConditionExpression: 'platform_user_id = :user AND (attribute_not_exists(#status) OR #status <> :revoked)',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':user': 'user-1', ':revoked': 'revoked', ':now': NOW },
  }];
}

function query(tableName: string, identityAttr: string, startKey?: Record<string, unknown>): [string, unknown] {
  return ['QueryCommand', {
    TableName: tableName,
    IndexName: 'PlatformUserIndex',
    KeyConditionExpression: 'platform_user_id = :user',
    ExpressionAttributeValues: { ':user': 'user-1' },
    ProjectionExpression: identityAttr,
    ExclusiveStartKey: startKey,
  }];
}

describe('revokeAccountLinks', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(NOW) });
    send.mockReset();
    jest.mocked(documentClient).mockReturnValue({ send } as never);
    getStackOutputsMock.mockResolvedValue({
      UserPoolId: 'pool-1',
      SlackUserMappingTableName: 'slack-users',
      LinearUserMappingTableName: 'linear-users',
      JiraUserMappingTableName: 'jira-users',
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('marks the link of the user on each surface revoked, sets the time and nothing else, and returns the counts', async () => {
    answerQueries({
      'slack-users': [[{ slack_identity: 'T1#U1' }]],
      'linear-users': [[{ linear_identity: 'ws-1#lin-1' }]],
      'jira-users': [[{ jira_identity: 'cloud-1#acct-1' }]],
    });

    await expect(revokeAccountLinks('us-east-1', 'my-stack', 'pool-1', 'user-1')).resolves.toEqual([
      { surface: 'Slack', revoked: 1 },
      { surface: 'Linear', revoked: 1 },
      { surface: 'Jira', revoked: 1 },
    ]);

    expect(getStackOutputsMock).toHaveBeenCalledWith(
      'us-east-1', 'my-stack', ['UserPoolId', 'SlackUserMappingTableName', 'LinearUserMappingTableName', 'JiraUserMappingTableName'],
    );
    expect(documentClient).toHaveBeenCalledWith('us-east-1');
    expect(sent()).toEqual([
      query('slack-users', 'slack_identity'),
      update('slack-users', { slack_identity: 'T1#U1' }),
      query('linear-users', 'linear_identity'),
      update('linear-users', { linear_identity: 'ws-1#lin-1' }),
      query('jira-users', 'jira_identity'),
      update('jira-users', { jira_identity: 'cloud-1#acct-1' }),
    ]);
  });

  test.each([
    ['another user pool', 'pool-2', 'its UserPoolId output is pool-2'],
    ['no user pool', null, 'its UserPoolId output is absent'],
  ])('refuses a stack that deploys %s, and sends nothing', async (_case, stackPool, said) => {
    getStackOutputsMock.mockResolvedValue({
      UserPoolId: stackPool,
      SlackUserMappingTableName: 'slack-users',
      LinearUserMappingTableName: 'linear-users',
      JiraUserMappingTableName: 'jira-users',
    });

    const refusal = revokeAccountLinks('us-east-1', 'my-stack', 'pool-1', 'user-1');
    await expect(refusal).rejects.toThrow(CliError);
    await expect(refusal).rejects.toThrow(`Stack 'my-stack' is not the deployment of user pool pool-1 (${said}).`);
    expect(send).not.toHaveBeenCalled();
  });

  test('skips a surface whose table the stack does not have, and returns null for it', async () => {
    getStackOutputsMock.mockResolvedValue({
      UserPoolId: 'pool-1',
      SlackUserMappingTableName: null,
      LinearUserMappingTableName: 'linear-users',
      JiraUserMappingTableName: null,
    });
    answerQueries({ 'linear-users': [[{ linear_identity: 'ws-1#lin-1' }]] });

    await expect(revokeAccountLinks('us-east-1', 'my-stack', 'pool-1', 'user-1')).resolves.toEqual([
      { surface: 'Slack', revoked: null },
      { surface: 'Linear', revoked: 1 },
      { surface: 'Jira', revoked: null },
    ]);
    expect(sent()).toEqual([
      query('linear-users', 'linear_identity'),
      update('linear-users', { linear_identity: 'ws-1#lin-1' }),
    ]);
  });

  test('reads every page of the links of a user, and counts none where the user has no link', async () => {
    answerQueries({
      'slack-users': [[{ slack_identity: 'T1#U1' }], [{ slack_identity: 'T2#U2' }]],
      'linear-users': [[]],
    });

    await expect(revokeAccountLinks('us-east-1', 'my-stack', 'pool-1', 'user-1')).resolves.toEqual([
      { surface: 'Slack', revoked: 2 },
      { surface: 'Linear', revoked: 0 },
      { surface: 'Jira', revoked: 0 },
    ]);
    expect(sent()).toEqual([
      query('slack-users', 'slack_identity'),
      update('slack-users', { slack_identity: 'T1#U1' }),
      query('slack-users', 'slack_identity', { page: 1 }),
      update('slack-users', { slack_identity: 'T2#U2' }),
      query('linear-users', 'linear_identity'),
      query('jira-users', 'jira_identity'),
    ]);
  });

  test('does not count a row that the table no longer holds as a live link of the user, and goes on', async () => {
    answerQueries({ 'slack-users': [[{ slack_identity: 'T1#U1' }, { slack_identity: 'T2#U2' }]] });
    const answer = send.getMockImplementation()!;
    send.mockImplementation(async (command: QueryCommand | UpdateCommand) => {
      if (command instanceof UpdateCommand && command.input.Key?.slack_identity === 'T1#U1') {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
      return answer(command);
    });

    await expect(revokeAccountLinks('us-east-1', 'my-stack', 'pool-1', 'user-1')).resolves.toEqual([
      { surface: 'Slack', revoked: 1 },
      { surface: 'Linear', revoked: 0 },
      { surface: 'Jira', revoked: 0 },
    ]);
    expect(sent()).toContainEqual(update('slack-users', { slack_identity: 'T2#U2' }));
  });

  test('stops at a write that fails for another reason', async () => {
    answerQueries({ 'slack-users': [[{ slack_identity: 'T1#U1' }]] });
    const answer = send.getMockImplementation()!;
    const denied = Object.assign(new Error('not authorized to perform: dynamodb:UpdateItem'), { name: 'AccessDeniedException' });
    send.mockImplementation(async (command: QueryCommand | UpdateCommand) => {
      if (command instanceof UpdateCommand) throw denied;
      return answer(command);
    });

    await expect(revokeAccountLinks('us-east-1', 'my-stack', 'pool-1', 'user-1')).rejects.toBe(denied);
    expect(sent().map(([name]) => name)).toEqual(['QueryCommand', 'UpdateCommand']);
  });
});
