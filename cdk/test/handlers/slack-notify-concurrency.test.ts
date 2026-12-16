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

// Two deliveries of ``dispatchSlackEvent`` at once, against one task row
// that keeps its state and refuses a write whose condition does not hold.
// The conditions the dispatcher sends decide who posts: no test here
// scripts a ``ConditionalCheckFailedException``.

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  UpdateCommand: jest.fn((input: unknown) => ({ _type: 'Update', input })),
}));
jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: jest.fn(() => ({ send: async () => ({ SecretString: 'xoxb-test' }) })),
  GetSecretValueCommand: jest.fn(),
}));

// The task row: a read returns a copy, an update applies only when the
// condition it carries holds.
// ponytail: reads only the expressions the dispatcher sends today:
// ``attribute_not_exists(channel_metadata.<attr>)`` terms, which must all
// hold, and a ``SET`` or ``REMOVE`` of ``channel_metadata.<attr>``. For any
// other expression, run these cases against DynamoDB Local, as the
// ``*-local.test.ts`` suites do.
let row: { [attr: string]: unknown; channel_metadata: Record<string, unknown> };
const ddbSend = jest.fn(async (cmd: any) => {
  if (cmd._type === 'Get') return { Item: structuredClone(row) };
  const meta = row.channel_metadata;
  const guarded = [...(cmd.input.ConditionExpression ?? '').matchAll(/attribute_not_exists\(channel_metadata\.(\w+)\)/g)];
  if (guarded.some(([, attr]) => attr in meta)) {
    throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
  }
  const update: string = cmd.input.UpdateExpression;
  if (update.startsWith('REMOVE ')) {
    delete meta[update.slice('REMOVE channel_metadata.'.length)];
  } else {
    for (const [, attr, value] of update.matchAll(/channel_metadata\.(\w+) = (:\w+)/g)) {
      meta[attr] = cmd.input.ExpressionAttributeValues[value];
    }
  }
  return {};
});

// Slack: every call succeeds. ``posts`` counts the messages it accepted
// and numbers their ts.
let posts: number;
const fetchMock = jest.fn(async (url: string, _init: { body: string }) => {
  const answer = url === 'https://slack.com/api/chat.postMessage' ? { ok: true, ts: `1234.000${++posts}` } : { ok: true };
  return { ok: true, json: () => Promise.resolve(answer) };
});
(global as unknown as { fetch: unknown }).fetch = fetchMock;

process.env.TASK_TABLE_NAME = 'Tasks';

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { dispatchSlackEvent } from '../../src/handlers/slack-notify';

const deliver = (eventType: string) => dispatchSlackEvent(
  { task_id: 't1', event_id: `evt-t1-${eventType}`, event_type: eventType, timestamp: '2026-05-05T00:00:00Z' },
  { send: ddbSend } as unknown as DynamoDBDocumentClient,
);

describe('dispatchSlackEvent, two deliveries at once', () => {
  beforeEach(() => {
    row = {
      task_id: 't1',
      channel_source: 'slack',
      repo: 'org/repo',
      channel_metadata: { slack_team_id: 'T1', slack_channel_id: 'C1', slack_thread_ts: '1111.0001', slack_message_ts: '1111.0001' },
    };
    posts = 0;
  });

  test.each([
    ['task_completed', 'task_completed'],
    ['task_failed', 'task_cancelled'],
  ])('%s and %s post one final message', async (first, second) => {
    // Exactly two deliveries exercise the claim race.
    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism
    await Promise.all([deliver(first), deliver(second)]);

    expect(posts).toBe(1);
    expect(row.channel_metadata.slack_notified_terminal).toBe(true);
  });

  test('a post that fails gives the claim back, and the redelivery posts the message', async () => {
    // The first delivery holds the claim when its post fails. The second
    // has been turned away as a duplicate by then, so only the redelivery
    // of the first can still post.
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    const failing = deliver('task_completed');
    const duplicate = deliver('task_completed');

    await expect(failing).rejects.toThrow('socket hang up');
    await expect(duplicate).resolves.toBeUndefined();
    expect(row.channel_metadata).not.toHaveProperty('slack_notified_terminal');

    await deliver('task_completed');
    expect(posts).toBe(1);
  });

  test.each([
    ['task_created', 'slack_created_msg_ts'],
    ['session_started', 'slack_session_msg_ts'],
  ])('%s twice keeps the message the row records and deletes the other', async (eventType, postedAttr) => {
    // A lifecycle event claims nothing before its post: both deliveries
    // post, and the conditional persist of the ts decides which message stays.
    // Exactly two deliveries exercise the persist race.
    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism
    await Promise.all([deliver(eventType), deliver(eventType)]);

    expect(posts).toBe(2);
    expect(row.channel_metadata[postedAttr]).toBe('1234.0001');
    const deleted = fetchMock.mock.calls
      .filter(([url]) => url === 'https://slack.com/api/chat.delete')
      .map(([, init]) => JSON.parse(init.body));
    expect(deleted).toEqual([{ channel: 'C1', ts: '1234.0002' }]);
  });
});
