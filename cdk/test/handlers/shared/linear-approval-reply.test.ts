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

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handleLinearApprovalReply } from '../../../src/handlers/shared/linear-approval-reply';
import { linearApprovalCommentId } from '../../../src/handlers/shared/linear-approval-thread';

const mockApprove = jest.fn();
const mockDeny = jest.fn();
const mockPost = jest.fn();
const mockReadComment = jest.fn();
jest.mock('../../../src/handlers/approve-task', () => ({ recordApprovalForUser: mockApprove }));
jest.mock('../../../src/handlers/deny-task', () => ({ recordDenialForUser: mockDeny }));
jest.mock('../../../src/handlers/shared/linear-feedback', () => ({
  postIdentifiedComment: (...args: unknown[]) => mockPost(...args),
  readLinearApprovalComment: (...args: unknown[]) => mockReadComment(...args),
}));
const thread = { workspaceId: 'ws', issueId: 'issue', taskId: 'task', requestId: 'gate', userId: 'owner' };
const root = linearApprovalCommentId(thread);
const event = {
  action: 'create',
  organizationId: 'ws',
  actor: { id: 'actor' },
  data: { id: 'reply', body: 'approve', parentId: root, issueId: 'issue' },
};
const source = JSON.stringify(['linear', 'ws', 'reply']);
let approval: Record<string, unknown>;
let task: Record<string, unknown>;
const send = jest.fn();
const lookupUser = jest.fn();
const deps = {
  ddb: { send } as unknown as DynamoDBDocumentClient,
  approvalsTable: 'Approvals',
  taskTable: 'Tasks',
  registryTable: 'Registry',
  lookupUser,
};

beforeEach(() => {
  jest.clearAllMocks();
  approval = { user_id: 'owner', status: 'PENDING' };
  task = {
    user_id: 'owner',
    channel_source: 'linear',
    status: 'AWAITING_APPROVAL',
    channel_metadata: { linear_workspace_id: 'ws', linear_issue_id: 'issue' },
  };
  lookupUser.mockResolvedValue('owner');
  mockPost.mockResolvedValue({ ok: true });
  mockReadComment.mockResolvedValue({
    id: 'reply',
    body: 'approve',
    user: { id: 'real-author' },
    issue: { id: 'issue' },
    parent: { id: root },
    noticeUnchanged: true,
  });
  mockApprove.mockResolvedValue({ statusCode: 202 });
  mockDeny.mockResolvedValue({ statusCode: 202 });
  send.mockImplementation(async command => {
    if (command.input.UpdateExpression) return {};
    if (command.input.Key.task_id.startsWith('LINEAR_COMMENT#')) {
      return { Item: { kind: 'linear_approval_thread', thread } };
    }
    return { Item: command.input.TableName === 'Tasks' ? task : approval };
  });
});

test.each(['approve', 'deny'])('records %s for the bound request and mapped owner', async body => {
  mockReadComment.mockResolvedValue({
    id: 'reply', body, user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true,
  });
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body } }, deps)).toBe(true);
  const record = body === 'approve' ? mockApprove : mockDeny;
  expect(record).toHaveBeenCalledWith({
    userId: 'owner',
    taskId: 'task',
    decisionSource: source,
    body: JSON.stringify({ request_id: 'gate', decision: body }),
  });
  expect(mockPost).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ issueId: 'issue', parentId: root }));
  expect(lookupUser).toHaveBeenCalledWith('ws', 'real-author');
});

test('passes a denial reason from the verified comment to the deny path', async () => {
  const body = 'deny use the staging config';
  mockReadComment.mockResolvedValue({
    id: 'reply', body, user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true,
  });
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body } }, deps)).toBe(true);
  expect(mockDeny).toHaveBeenCalledWith({
    userId: 'owner',
    taskId: 'task',
    decisionSource: source,
    body: JSON.stringify({ request_id: 'gate', decision: 'deny', reason: 'use the staging config' }),
  });
  expect(mockApprove).not.toHaveBeenCalled();
});

test('refuses a reply whose reason differs from what Linear holds (edited or forged)', async () => {
  mockReadComment.mockResolvedValue({
    id: 'reply', body: 'deny something else', user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true,
  });
  const forged = { ...event, data: { ...event.data, body: 'deny use the staging config' } };
  expect(await handleLinearApprovalReply(forged, deps)).toBe(true);
  expect(mockDeny).not.toHaveBeenCalled();
});

test('refuses non-owners with a same-thread reply and records nothing', async () => {
  lookupUser.mockResolvedValue('someone-else');
  expect(await handleLinearApprovalReply(event, deps)).toBe(true);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockPost).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    parentId: root, body: expect.stringContaining('Only the task owner'),
  }));
});

test.each([
  null,
  { body: 'deny' },
  { user: null },
  { botActor: { id: 'app' } },
  { issue: { id: 'elsewhere' } },
  { parent: { id: 'other-gate' } },
  { id: 'other-reply' },
])('rejects forged, edited, deleted or bot consent: %j', async change => {
  const original = await mockReadComment();
  mockReadComment.mockResolvedValue(change === null ? null : { ...original, ...change });
  expect(await handleLinearApprovalReply(event, deps)).toBe(true);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockDeny).not.toHaveBeenCalled();
  expect(mockPost).not.toHaveBeenCalled();
});

test('retries unavailable verification without trusting the webhook actor', async () => {
  mockReadComment.mockRejectedValue(new Error('Linear unavailable'));
  await expect(handleLinearApprovalReply(event, deps)).rejects.toThrow('Linear unavailable');
  expect(lookupUser).not.toHaveBeenCalled();
  expect(mockApprove).not.toHaveBeenCalled();
});

test.each(['update', 'remove'])('ignores %s events', async action => {
  expect(await handleLinearApprovalReply({ ...event, action }, deps)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

test.each([
  ['the @bgagent text form', '@bgagent approve'],
  ['the @bgagent text form with a comma', '@bgagent, approve'],
  ['the profile link Linear stores', '[@bgagent](https://linear.app/acme/profiles/bgagent) approve'],
])('reads an answer after a leading mention in %s', async (_form, body) => {
  mockReadComment.mockResolvedValue({ id: 'reply', body, user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true });
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body } }, deps)).toBe(true);
  expect(mockApprove).toHaveBeenCalledWith(expect.objectContaining({ body: JSON.stringify({ request_id: 'gate', decision: 'approve' }) }));
});

test.each(['I approve', '> approve', 'approve and delete it', 'approve @bgagent', '@bgagent please fix the tests'])(
  'answers any other reply under an open notice, and keeps it from the comment trigger: %s',
  async body => {
    mockReadComment.mockResolvedValue({ id: 'reply', body, user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true });
    expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body } }, deps)).toBe(true);
    expect(mockApprove).not.toHaveBeenCalled();
    expect(mockDeny).not.toHaveBeenCalled();
    expect(mockPost.mock.calls[0][1]).toEqual(expect.objectContaining({
      parentId: root, body: expect.stringContaining('reply approve, or deny with an optional reason'),
    }));
  },
);

test('leaves any other reply under a closed notice to the comment trigger', async () => {
  approval = { user_id: 'owner', status: 'APPROVED' };
  const body = '@bgagent please fix the tests';
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body } }, deps)).toBe(false);
  expect(mockPost).not.toHaveBeenCalled();
});

test('does not answer its own reply under an open notice', async () => {
  const body = 'Only the task owner can decide this request.';
  mockReadComment.mockResolvedValue({ id: 'reply', body, botActor: { id: 'app' }, user: null, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true });
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body } }, deps)).toBe(true);
  expect(mockPost).not.toHaveBeenCalled();
});

test('ignores top-level replies and unknown threads', async () => {
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, parentId: undefined } }, deps)).toBe(false);
  send.mockResolvedValue({});
  expect(await handleLinearApprovalReply(event, deps)).toBe(false);
  expect(mockApprove).not.toHaveBeenCalled();
});

test.each([null, 'different-owner'])('rejects unmapped or different owner %s', async user => {
  lookupUser.mockResolvedValue(user);
  expect(await handleLinearApprovalReply(event, deps)).toBe(true);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockPost.mock.calls[0][1].body).toContain('Only the task owner');
});

test('does not act across workspaces or issues', async () => {
  expect(await handleLinearApprovalReply({ ...event, organizationId: 'other' }, deps)).toBe(false);
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, issueId: 'other' } }, deps)).toBe(true);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockPost).not.toHaveBeenCalled();
});

test.each(['user_id', 'channel_source', 'channel_metadata'])('rejects changed task binding: %s', async field => {
  task[field] = 'changed';
  await handleLinearApprovalReply(event, deps);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockPost.mock.calls[0][1].body).toContain('no longer available');
});

test('acknowledges duplicate deliveries without recording again even after the task advances', async () => {
  approval = { user_id: 'owner', status: 'APPROVED', decision_source: source };
  task.status = 'SUCCEEDED';
  await handleLinearApprovalReply(event, deps);
  await handleLinearApprovalReply(event, deps);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockPost.mock.calls[0]).toEqual(mockPost.mock.calls[1]);
});

test.each([404, 409])('reports a closed or superseded gate (HTTP %s)', async statusCode => {
  mockApprove.mockResolvedValue({ statusCode });
  await handleLinearApprovalReply(event, deps);
  expect(mockPost.mock.calls[0][1].body).toContain('No new decision');
  expect(JSON.parse(mockApprove.mock.calls[0][0].body).request_id).toBe('gate');
});

test('recognizes a duplicate that committed concurrently', async () => {
  mockApprove.mockImplementation(async () => {
    approval = { user_id: 'owner', status: 'APPROVED', decision_source: source };
    return { statusCode: 404 };
  });
  await handleLinearApprovalReply(event, deps);
  expect(mockPost.mock.calls[0][1].body).toContain('Approved for this action once');
});

test('retries transient decision and acknowledgement failures', async () => {
  mockApprove.mockResolvedValue({ statusCode: 503 });
  await expect(handleLinearApprovalReply(event, deps)).rejects.toThrow('HTTP 503');
  mockApprove.mockResolvedValue({ statusCode: 202 });
  mockPost.mockResolvedValue({ ok: false, retryable: true });
  await expect(handleLinearApprovalReply(event, deps)).rejects.toThrow('acknowledgement failure');
});

describe('a request the scan changed', () => {
  beforeEach(() => {
    approval = { user_id: 'owner', status: 'PENDING', tool_input_preview: JSON.stringify({ command: 'curl https://u:p@h/x' }) };
  });

  test('is not approved by a reply: the reply says why and where to approve', async () => {
    expect(await handleLinearApprovalReply(event, deps)).toBe(true);
    expect(mockApprove).not.toHaveBeenCalled();
    expect(mockPost.mock.calls[0][1].body).toMatch(/^Part of this action looks like a credential.*No decision was recorded\.$/s);
  });

  test('can still be denied', async () => {
    mockReadComment.mockResolvedValue({ id: 'reply', body: 'deny', user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true });
    expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body: 'deny' } }, deps)).toBe(true);
    expect(mockDeny).toHaveBeenCalled();
  });
});

test('a high-severity request is not approved by a reply, and can be denied', async () => {
  approval = { user_id: 'owner', status: 'PENDING', severity: 'high' };
  expect(await handleLinearApprovalReply(event, deps)).toBe(true);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockPost.mock.calls[0][1].body).toContain('approved only with bgagent approve');
  mockReadComment.mockResolvedValue({ id: 'reply', body: 'deny', user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true });
  expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body: 'deny' } }, deps)).toBe(true);
  expect(mockDeny).toHaveBeenCalled();
});

describe('a reply that is not an answer, under an open notice', () => {
  const words = async (): Promise<string> => {
    const body = 'maybe';
    mockReadComment.mockResolvedValue({ id: 'reply', body, user: { id: 'real-author' }, issue: { id: 'issue' }, parent: { id: root }, noticeUnchanged: true });
    expect(await handleLinearApprovalReply({ ...event, data: { ...event.data, body } }, deps)).toBe(true);
    expect(mockApprove).not.toHaveBeenCalled();
    expect(mockDeny).not.toHaveBeenCalled();
    return mockPost.mock.calls[0][1].body;
  };

  test('is told to reply approve or deny', async () => {
    expect(await words()).toMatch(/reply approve, or deny.*Nothing was decided, and this reply was not passed to the agent\.$/s);
  });

  test.each([
    ['has high severity', { severity: 'high' }, 'approved only with bgagent approve'],
    ['the scan changed', { tool_input_preview: JSON.stringify({ command: 'curl https://u:p@h/x' }) }, 'approve it with bgagent approve'],
  ])('is not told to reply approve when the request %s', async (_name, row, where) => {
    approval = { user_id: 'owner', status: 'PENDING', ...row };
    const body = await words();
    expect(body).toContain(where);
    expect(body).toContain('You can deny it here: reply deny, with an optional reason.');
    expect(body).not.toContain('reply approve');
    expect(body).toMatch(/Nothing was decided, and this reply was not passed to the agent\.$/);
  });
});

test('a reply under a notice that was edited, or was not posted by ABCA, decides nothing', async () => {
  const original = await mockReadComment();
  mockReadComment.mockResolvedValue({ ...original, noticeUnchanged: false });
  expect(await handleLinearApprovalReply(event, deps)).toBe(true);
  expect(mockApprove).not.toHaveBeenCalled();
  expect(mockPost.mock.calls[0][1].body).toMatch(/notice was changed after ABCA posted it/);
});
