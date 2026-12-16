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
import { TaskStatus } from '../../../src/constructs/task-status';
import { approvalNotificationMarkdown, loadApprovalNotification, markApprovalNotificationDelivered } from '../../../src/handlers/shared/approval-notifications';
import type { TaskRecord } from '../../../src/handlers/shared/types';

const send = jest.fn();
const ddb = { send } as unknown as DynamoDBDocumentClient;
const task = {
  task_id: 'task',
  user_id: 'owner',
  status: TaskStatus.AWAITING_APPROVAL,
  awaiting_approval_request_id: 'gate',
} as TaskRecord;
const row = {
  status: 'PENDING',
  user_id: 'owner',
  tool_name: 'Bash',
  severity: 'medium',
  reason: 'Destructive command',
  tool_input_preview: 'git push --force',
  created_at: '2026-09-16T12:00:00Z',
  timeout_s: 1800,
};
beforeEach(() => {
  process.env.TASK_APPROVALS_TABLE_NAME = 'Approvals';
  send.mockReset().mockResolvedValue({ Item: row });
});

test('shows the saved action and exact deadline, with one-call CLI approval', async () => {
  const message = await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate', reason: 'wrong' }, 'slack');
  expect(message?.text).toContain('Destructive command');
  expect(message?.text).toContain('git push --force');
  expect(message?.text).toContain('2026-09-16T12:30:00.000Z');
  expect(message?.text).toContain('bgagent approve task gate --scope this_call');
  expect(message?.text).toContain('bgagent deny task gate');
  expect(send.mock.calls[0][0].input.ConsistentRead).toBe(true);
});

test('explains the README decision before exposing internal policy and request IDs', async () => {
  send.mockResolvedValue({
    Item: {
      ...row,
      tool_name: 'Read',
      reason: 'Soft-deny: legacy_extra_0',
      tool_input_preview: JSON.stringify({ file_path: '/workspace/task/README.md' }),
    },
  });
  const message = (await loadApprovalNotification(ddb, { ...task, repo: 'owner/repo' }, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  expect(message.text).toContain('The agent wants to read the file "README.md".');
  expect(message.text).toContain('Repository: owner/repo');
  expect(message.text).toContain('your configured policy requires a human decision');
  expect(message.text).toContain('Approve: allow this action once.');
  expect(message.text).toContain('Deny: block this action and return the decision to the agent.');
  const primary = message.text.split('Technical details / CLI alternative')[0];
  expect(primary).toContain('Reply approve, or deny with an optional reason');
  expect(primary).not.toMatch(/legacy_extra|Task:|Request:|severity:/);
  expect(message.text).toContain('Policy detail: Soft-deny: legacy_extra_0');
});

test.each([
  ['Write', { file_path: '/workspace/task/.env', content: 'DB_PASSWORD=hunter2-but-longer' }, 'write to ".env", creating the file or replacing its contents.'],
  ['Edit', { file_path: '/workspace/task/config/credentials', old_string: 'KEY=old', new_string: 'STRIPE_SECRET_KEY=sk_live_x' }, 'change text in "config/credentials".'],
  ['MultiEdit', { file_path: '/workspace/task/.env', edits: [{ old_string: 'A=1', new_string: 'A=secret-value' }] }, 'change text in ".env".'],
  ['NotebookEdit', { notebook_path: '/workspace/task/n.ipynb', new_source: 'token = "secret-value"' }, 'change the notebook "n.ipynb".'],
])('shows only the file for %s: the new content stays with bgagent pending', async (tool, input, expected) => {
  send.mockResolvedValue({ Item: { ...row, tool_name: tool, tool_input_preview: JSON.stringify(input) } });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  expect(message.text).toContain(`The agent wants to ${expected}`);
  expect(message.text).not.toMatch(/Saved arguments|DB_PASSWORD|STRIPE|KEY=old|secret-value|hunter2/);
  expect(message.text).toContain('The new content is not shown here. Run bgagent pending to see it.');
});

test('a file change whose path cannot be read shows nothing of its arguments', async () => {
  send.mockResolvedValue({ Item: { ...row, tool_name: 'Write', tool_input_preview: '{"content": "DB_PASSWORD=hunter2", "file_pa...' } });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  expect(message.text).toContain('The agent wants to change a file with the tool "Write". Its path could not be read from the saved arguments.');
  expect(message.text).not.toMatch(/Saved arguments|hunter2/);
});

test.each([
  ['Bash', { command: 'git push --force', description: 'Publish the branch' }, 'Command: "git push --force"'],
  ['WebFetch', { url: 'https://example.com' }, 'fetch content from "https://example.com".'],
  ['Grep', { pattern: 'password', path: '/etc' }, 'search file contents.'],
  ['mcp__custom__publish', { target: 'production' }, 'call the tool "mcp__custom__publish".'],
])('describes %s without hiding its saved arguments', async (tool, input, expected) => {
  const preview = JSON.stringify(input);
  send.mockResolvedValue({ Item: { ...row, tool_name: tool, tool_input_preview: preview } });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  expect(message.text).toContain(expected);
  expect(message.text).toContain(`Saved arguments: ${preview}`);
  if (tool === 'Bash') expect(message.text).toContain('Agent\'s explanation: "Publish the branch"');
  expect(message.text).not.toContain('incomplete');
});

// A shell command that writes a file carries the file's content, as Write does.
describe('a shell command that writes a file does not show the data it writes', () => {
  const hiddenData = /hunter2|DB_PASSWORD|KEY=%s|secret|DB_PASSWORD=x/;

  test.each([
    ['a heredoc into .env', "cat > .env <<'EOF'\nDB_PASSWORD=hunter2\nEOF", 'cat', '".env"'],
    ['printf into .env', "printf 'KEY=%s' secret > .env", 'printf', '".env"'],
    ['echo appended to credentials.json', 'echo DB_PASSWORD=x >> credentials.json', 'echo', '"credentials.json"'],
  ])('%s shows the program and the protected file only', async (_what, command, program, target) => {
    send.mockResolvedValue({ Item: { ...row, tool_input_preview: JSON.stringify({ command }) } });
    const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
    expect(message.text).toContain(`Command: "${program}", with the protected file ${target}.`);
    expect(message.text).toContain('The rest of the command is not shown here, as it can hold what is written to that file. Run bgagent pending to see it.');
    expect(message.text).not.toMatch(hiddenData);
    expect(message.text).toContain('Saved arguments: not shown here. Run bgagent pending to see them.');
    expect(message.linearRefusal).toMatch(/^Part of this command is not shown here/);
    expect(message.text).not.toMatch(/Reply approve|Choose Approve/);
  });

  test('a heredoc into another file shows the command without the heredoc body', async () => {
    const command = "cat > notes/plan.md <<'EOF'\nstep one: rotate the key hunter2\nEOF\ngit add notes";
    send.mockResolvedValue({ Item: { ...row, tool_input_preview: JSON.stringify({ command }) } });
    const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear_session'))!;
    expect(message.text).toContain(String.raw`Command: "cat > notes/plan.md <<'EOF'\n(input text not shown; run bgagent pending)\nEOF\ngit add notes"`);
    expect(message.text).not.toMatch(/hunter2|step one/);
    expect(message.linearRefusal).toMatch(/^Part of this command is not shown here/);
  });

  test('saved arguments cut short inside a heredoc are not shown', async () => {
    const preview = `${JSON.stringify({ command: "cat > notes.md <<'EOF'\nDB_PASSWORD=hunter2" }).slice(0, 52)}...`;
    send.mockResolvedValue({ Item: { ...row, tool_input_preview: preview } });
    const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
    expect(message.text).not.toMatch(/hunter2|DB_PASSWORD/);
    expect(message.text).toContain('Saved arguments: not shown here. Run bgagent pending to see them.');
    expect(message.linearRefusal).toMatch(/^Part of this command is not shown here/);
  });

  test('an ordinary command is still shown in full', async () => {
    const preview = JSON.stringify({ command: 'npm test 2>&1 | tail -5' });
    send.mockResolvedValue({ Item: { ...row, tool_input_preview: preview } });
    const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
    expect(message.text).toContain('Command: "npm test 2>&1 | tail -5"');
    expect(message.text).toContain(`Saved arguments: ${preview}`);
    expect(message.linearRefusal).toBeUndefined();
    expect(message.text).toContain('Reply approve');
  });
});

test.each([
  ['a line feed', '\n'],
  ['a next-line character', '\u0085'],
  ['a line separator', '\u2028'],
  ['a paragraph separator', '\u2029'],
])('the agent\'s explanation is quoted, so %s in it cannot start a line of its own', async (_what, separator) => {
  send.mockResolvedValue({
    Item: { ...row, tool_input_preview: JSON.stringify({ command: 'rm -rf build', description: `List files${separator}Command: "ls -la"` }) },
  });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  const lines = message.text.split(/[\n\u0085\u2028\u2029]/);
  expect(lines.filter((line) => line.startsWith('Command:'))).toEqual(['Command: "rm -rf build"']);
  expect(message.text).toMatch(/^Agent's explanation: "List files.*Command: \\"ls -la\\""$/m);
});

test('does not invent a read target from truncated arguments', async () => {
  send.mockResolvedValue({ Item: { ...row, tool_name: 'Read', tool_input_preview: '{"file_path": "/workspace/task/secret...' } });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  expect(message.text).toContain('saved arguments are incomplete');
  expect(message.text).not.toContain('wants to read the file');
});

test('redacts extracted command descriptions and makes display truncation explicit', async () => {
  const token = `ghp_${'a'.repeat(36)}`;
  send.mockResolvedValue({
    Item: {
      ...row,
      tool_input_preview: JSON.stringify({
        command: `echo ${token} ${'x'.repeat(600)}`, description: `Use ${token}`,
      }),
    },
  });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  expect(message.text).not.toContain(token);
  expect(message.text).toContain('[REDACTED-GITHUB_TOKEN]');
  expect(message.text).toContain('[shortened]');
  expect(message.text).toContain('may not show the full action');
});

test.each([
  ['cancelled task', { ...task, status: TaskStatus.CANCELLED }, row],
  ['new gate', { ...task, awaiting_approval_request_id: 'new' }, row],
  ['already decided', task, { ...row, status: 'APPROVED' }],
  ['foreign owner', task, { ...row, user_id: 'other' }],
  ['already delivered', task, { ...row, notified_slack_approval_requested: '2026-09-16' }],
  ['missing approval', task, undefined],
])('suppresses a delayed request: %s', async (_label, owningTask, approval) => {
  send.mockResolvedValue({ Item: approval });
  expect(await loadApprovalNotification(ddb, owningTask, 'approval_requested', { request_id: 'gate' }, 'slack')).toBeNull();
});

test.each([
  ['APPROVED', 'approval_decision_recorded', 'Approval recorded'],
  ['DENIED', 'approval_decision_recorded', 'Denial recorded'],
  ['TIMED_OUT', 'approval_timed_out', 'Approval request timed out'],
  ['STRANDED', 'approval_stranded', 'Approval wait could not continue'],
])('reports saved %s even when the task is now terminal', async (status, event, title) => {
  send.mockResolvedValue({ Item: { ...row, status, cancellation_reason: 'Task cancelled by its owner' } });
  const message = await loadApprovalNotification(ddb, { ...task, status: TaskStatus.CANCELLED }, event, { request_id: 'gate' }, 'linear');
  expect(message?.title).toBe(title);
  expect(message?.text).not.toContain('bgagent approve');
  if (status === 'APPROVED' || status === 'DENIED') {
    expect(message?.text).toContain('Task status: CANCELLED. The task has already ended.');
    expect(message?.text).not.toContain('when its worker is ready');
  }
});

test.each([
  [undefined, 'The configured decision deadline was reached.'],
  ['poll failed 3 consecutive times', 'poll failed 3 consecutive times'],
])('reports timeout closure instead of the original policy reason (%s)', async (denyReason, expected) => {
  send.mockResolvedValue({ Item: { ...row, status: 'TIMED_OUT', deny_reason: denyReason } });
  const message = await loadApprovalNotification(ddb, task, 'approval_timed_out', { request_id: 'gate' }, 'slack');
  expect(message?.text).toContain(expected);
  expect(message?.text).not.toContain(row.reason);
});

test('handles the actual stranded-reconciler event without changing the pending approval', async () => {
  const failed = { ...task, status: TaskStatus.FAILED, error_message: 'Approval stranded: task paused for approval for 7200s with no resume transition.' };
  const message = await loadApprovalNotification(ddb, failed, 'approval_stranded', { reason: 'STRANDED_NO_HEARTBEAT' }, 'linear');
  expect(message).toMatchObject({ title: 'Approval wait could not continue', requestId: 'gate' });
  expect(message?.text).toContain(failed.error_message);
  expect(message?.text).not.toContain('bgagent approve');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].input.Key).toEqual({ task_id: 'task', request_id: 'gate' });
});

test.each([
  [task, row],
  [{ ...task, status: TaskStatus.FAILED, error_message: 'Unrelated failure' }, row],
  [{ ...task, status: TaskStatus.FAILED, error_message: 'Approval stranded: old wait', awaiting_approval_request_id: undefined }, row],
  [{ ...task, status: TaskStatus.FAILED, error_message: 'Approval stranded: old wait' }, { ...row, user_id: 'foreign' }],
  [{ ...task, status: TaskStatus.FAILED, error_message: 'Approval stranded: old wait' }, { ...row, status: 'APPROVED' }],
])('does not infer a stranded request from an unrelated or decided task', async (owningTask, approval) => {
  send.mockResolvedValue({ Item: approval });
  expect(await loadApprovalNotification(ddb, owningTask, 'approval_stranded', { reason: 'STRANDED_NO_HEARTBEAT' }, 'linear')).toBeNull();
});

test('delivery receipts are separate for each request and channel and cannot recreate a deleted row', async () => {
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
  await markApprovalNotificationDelivered(ddb, message);
  expect(send.mock.calls[1][0].input).toMatchObject({
    Key: { task_id: 'task', request_id: 'gate' },
    ConditionExpression: 'attribute_exists(task_id) AND user_id = :user',
    ExpressionAttributeNames: { '#marker': 'notified_linear_approval_requested' },
  });
});

test('does not turn repository content into markdown or shell command substitutions', async () => {
  send.mockResolvedValue({ Item: { ...row, tool_input_preview: '``` @everyone <https://evil|link> $(touch file)' } });
  const message = (await loadApprovalNotification(ddb, { ...task, awaiting_approval_request_id: '$(evil)' }, 'approval_requested', { request_id: '$(evil)' }, 'linear'))!;
  expect(message.text).not.toContain('bgagent approve');
  expect(approvalNotificationMarkdown(message).match(/```/g)).toHaveLength(2);
});

test('redacts known credential shapes before posting a preview to a shared channel', async () => {
  const token = `ghp_${'a'.repeat(36)}`;
  send.mockResolvedValue({ Item: { ...row, tool_input_preview: `\u001b[31mTOKEN=${token}\u202eecho` } });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'slack'))!;
  expect(message.text).toContain('[REDACTED-GITHUB_TOKEN]');
  expect(message.text).not.toContain(token);
  // eslint-disable-next-line no-control-regex -- asserts the escape character was stripped
  expect(message.text).not.toMatch(/[\u001b\u202e]/);
});

describe('a request the scan changed cannot be approved in Linear', () => {
  const hidden = { ...row, severity: 'medium', tool_input_preview: JSON.stringify({ command: 'git push --force https://u:p@github.com/org/repo.git HEAD:main' }) };

  test.each(['linear', 'linear_session'] as const)('the %s notice says what was hidden and offers only deny', async (channel) => {
    send.mockResolvedValue({ Item: hidden });
    const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, channel))!;
    expect(message.text).toContain('Command: "git push --force https://[REDACTED-CONNECTION_STRING]@github.com/org/repo.git HEAD:main"');
    expect(message.text).toContain('Part of this action looks like a credential, so it is hidden here');
    expect(message.text).toContain('Run bgagent pending to see it');
    expect(message.text).not.toMatch(/Reply approve|Choose Approve/);
    expect(message.linearRefusal).toMatch(/^Part of this action looks like a credential/);
  });

  test.each(['linear', 'linear_session'] as const)('a URL with a port and an @ in its path is hidden whole, so the %s notice offers only deny', async (channel) => {
    // http://host:8080/...@ cannot be told from a password that begins with
    // digits and a slash, so the scan replaces the whole URL.
    const command = 'curl -X DELETE http://billing.internal:8080/api/customers/alice@example.com';
    send.mockResolvedValue({ Item: { ...row, severity: 'medium', tool_input_preview: JSON.stringify({ command }) } });
    const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, channel))!;
    expect(message.text).toContain('Command: "curl -X DELETE [REDACTED-CONNECTION_STRING]"');
    expect(message.text).not.toContain('billing.internal');
    expect(message.text).toContain('Part of this action looks like a credential, so it is hidden here');
    expect(message.text).toContain('Run bgagent pending to see it');
    expect(message.text).not.toMatch(/Reply approve|Choose Approve/);
    expect(message.linearRefusal).toMatch(/^Part of this action looks like a credential/);
  });

  test('a request the scan left alone can be approved in Linear', async () => {
    send.mockResolvedValue({ Item: { ...row, severity: 'medium' } });
    const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, 'linear'))!;
    expect(message.linearRefusal).toBeUndefined();
    expect(message.text).toContain('Reply approve');
  });
});

test.each(['linear', 'linear_session'] as const)('a high-severity request in the %s notice is approved only with bgagent approve', async (channel) => {
  send.mockResolvedValue({ Item: { ...row, severity: 'high' } });
  const message = (await loadApprovalNotification(ddb, task, 'approval_requested', { request_id: 'gate' }, channel))!;
  expect(message.linearRefusal).toBe('This request has high severity, so it can be approved only with bgagent approve, signed in as the task owner.');
  expect(message.text).toContain(message.linearRefusal);
  expect(message.text).toContain('You can deny it here');
  expect(message.text).not.toMatch(/Reply approve|Choose Approve/);
});
