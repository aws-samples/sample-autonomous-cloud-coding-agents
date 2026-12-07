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

// --- Mocks ---
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockSend })) },
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
}));

const mockLambdaSend = jest.fn();
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
  InvokeCommand: jest.fn((input: unknown) => ({ _type: 'Invoke', input })),
}));

const mockBedrockSend = jest.fn();
jest.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: jest.fn(() => ({ send: mockBedrockSend })),
  ApplyGuardrailCommand: jest.fn((input: unknown) => ({ _type: 'ApplyGuardrail', input })),
}));

// create-task-core collapsed the prior checkRepoOnboarded +
// loadRepoConfig pair into a single ``lookupRepo`` call (see
// ``cdk/src/handlers/shared/repo-config.ts::lookupRepo``). The mock
// exposes the one function the submit path now calls; the
// convenience wrapper loadRepoConfig is still exported on the real module but
// create-task-core doesn't reach for it, so leaving it off the
// mock keeps test failures load-bearing if the import surface
// drifts.
const mockLookupRepo = jest.fn();
jest.mock('../../../src/handlers/shared/repo-config', () => ({
  lookupRepo: mockLookupRepo,
}));

const mockCheckBudgetAdmission = jest.fn();
jest.mock('../../../src/handlers/shared/budgets', () => ({
  checkBudgetAdmission: (...args: unknown[]) => mockCheckBudgetAdmission(...args),
}));

// Partial-mock the workflows module: keep every real resolver/descriptor, but
// make ``disallowedWorkflowModel`` controllable so the rule-13 admission path
// can be exercised without shipping a workflow that pins a bad model. Defaults
// to the real implementation (null for all shipped workflows) via beforeEach.
const mockDisallowedWorkflowModel = jest.fn();
jest.mock('../../../src/handlers/shared/workflows', () => {
  const actual = jest.requireActual('../../../src/handlers/shared/workflows');
  return { ...actual, disallowedWorkflowModel: mockDisallowedWorkflowModel };
});

let ulidCounter = 0;
jest.mock('ulid', () => ({ ulid: jest.fn(() => `ULID${ulidCounter++}`) }));

process.env.TASK_TABLE_NAME = 'Tasks';
process.env.TASK_EVENTS_TABLE_NAME = 'TaskEvents';
process.env.TASK_RETENTION_DAYS = '90';
process.env.ORCHESTRATOR_FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:orchestrator:live';
process.env.GUARDRAIL_ID = 'test-guardrail-id';
process.env.GUARDRAIL_VERSION = '1';
process.env.REPO_TABLE_NAME = 'RepoConfig';

import { createTaskCore, type TaskCreationContext } from '../../../src/handlers/shared/create-task-core';
import { logger } from '../../../src/handlers/shared/logger';
import { MICROVM_SLEEP_AFTER_S_DEFAULT } from '../../../src/handlers/shared/types';

function makeContext(overrides: Partial<TaskCreationContext> = {}): TaskCreationContext {
  return {
    userId: 'user-123',
    channelSource: 'api',
    channelMetadata: { source_ip: '1.2.3.4' },
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  ulidCounter = 0;
  mockSend.mockResolvedValue({});
  mockLambdaSend.mockResolvedValue({});
  mockBedrockSend.mockResolvedValue({ action: 'NONE' });
  // Default: repo is onboarded, no blueprint config (submit path
  // resolves to the platform-default approval_gate_cap of 50).
  mockLookupRepo.mockResolvedValue({ onboarded: true, config: null });
  // Default: the resolved workflow's model is permitted (matches the real
  // implementation for every shipped workflow). Rule-13 tests override this.
  mockDisallowedWorkflowModel.mockReturnValue(null);
  mockCheckBudgetAdmission.mockImplementation(
    (_userId: string, teamIds?: readonly string[]) => Promise.resolve({
      teamIds: teamIds ?? [],
      period: '2026-08',
      blocked: null,
    }),
  );
});

describe('createTaskCore', () => {
  test('creates task successfully', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.task_id).toBeDefined();
    expect(body.data.status).toBe('SUBMITTED');
    expect(body.data.repo).toBe('org/repo');
    expect(mockSend).toHaveBeenCalledTimes(2); // task + event
    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
  });

  test('persists the Cognito teams captured by budget admission', async () => {
    mockCheckBudgetAdmission.mockResolvedValue({
      teamIds: ['Developers', 'Platform'],
      period: '2026-08',
      blocked: null,
    });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext({ teamIds: ['Platform', 'Developers'] }),
      'req-budget-teams',
    );

    expect(result.statusCode).toBe(201);
    expect(mockCheckBudgetAdmission).toHaveBeenCalledWith(
      'user-123',
      ['Platform', 'Developers'],
    );
    const taskPut = mockSend.mock.calls.find(
      ([command]) => command._type === 'Put' && command.input.TableName === 'Tasks',
    );
    expect(taskPut![0].input.Item.team_ids).toEqual(['Developers', 'Platform']);
  });

  test('returns 429 without creating a task when a hard-stop budget is exhausted', async () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    mockCheckBudgetAdmission.mockResolvedValue({
      teamIds: ['Platform'],
      period: '2026-08',
      blocked: {
        scopeType: 'team',
        scopeId: 'Platform',
        spendUsd: 101.25,
        monthlyLimitUsd: 100,
      },
    });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-budget-blocked',
    );

    expect(result.statusCode).toBe(429);
    expect(JSON.parse(result.body).error).toMatchObject({
      code: 'BUDGET_EXCEEDED',
      message: expect.stringContaining("team 'Platform'"),
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'Monthly hard-stop budget blocked task admission',
      expect.objectContaining({
        request_id: 'req-budget-blocked',
        scope_type: 'team',
        scope_id: 'Platform',
        metric_type: 'budget_admission_blocked',
      }),
    );
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(mockBedrockSend).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  test('fails closed when monthly budget admission is unavailable', async () => {
    mockCheckBudgetAdmission.mockRejectedValue(new Error('budget table unavailable'));

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-budget-unavailable',
    );

    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body).error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: expect.stringContaining('Budget admission'),
    });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(mockBedrockSend).not.toHaveBeenCalled();
  });

  test('returns 400 when team membership exceeds the rollup transaction limit', async () => {
    const error = new Error(
      'The user this task is billed to belongs to 99 teams; budget rollup supports at most 98.',
    );
    error.name = 'BudgetScopeLimitError';
    mockCheckBudgetAdmission.mockRejectedValue(error);

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-budget-scope-limit',
    );

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('belongs to 99 teams'),
    });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('hoists tenant-scoped Jira issue identity for the sparse lookup index', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the Jira issue' },
      makeContext({
        channelSource: 'jira',
        channelMetadata: {
          jira_cloud_id: 'cloud-1',
          jira_issue_key: 'ENG-42',
        },
      }),
      'req-jira-identity',
    );

    expect(result.statusCode).toBe(201);
    const taskPut = mockSend.mock.calls.find(
      ([command]) => command._type === 'Put' && command.input.TableName === 'Tasks',
    );
    expect(taskPut![0].input.Item.jira_issue_identity).toBe('cloud-1#ENG-42');
  });

  test('does not hoist Jira issue identity for incomplete or non-Jira metadata', async () => {
    await createTaskCore(
      { repo: 'org/repo', task_description: 'Regular task' },
      makeContext({
        channelSource: 'api',
        channelMetadata: {
          jira_cloud_id: 'cloud-1',
          jira_issue_key: 'ENG-42',
        },
      }),
      'req-no-jira-identity',
    );

    const taskPut = mockSend.mock.calls.find(
      ([command]) => command._type === 'Put' && command.input.TableName === 'Tasks',
    );
    expect(taskPut![0].input.Item).not.toHaveProperty('jira_issue_identity');
  });

  test('accepts an initial_approvals pattern whose value contains a colon', async () => {
    // Regression: the degenerate-pattern guard used split(':', 2)[1], which
    // truncated the value at the next colon. For "ab:cdefgh" that yields the
    // 2-char fragment "ab", which isDegeneratePattern flags as degenerate —
    // a spurious 400. The full value "ab:cdefgh" is not degenerate, so the
    // scope must be accepted.
    const result = await createTaskCore(
      {
        repo: 'org/repo',
        task_description: 'Fix the bug',
        initial_approvals: ['bash_pattern:ab:cdefgh'],
      } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  test('still rejects a genuinely degenerate initial_approvals pattern', async () => {
    const result = await createTaskCore(
      {
        repo: 'org/repo',
        task_description: 'Fix the bug',
        initial_approvals: ['bash_pattern:*'],
      } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.code).toBe('VALIDATION_ERROR');
  });

  test.each(['this_call', 'tool_type_session', 'tool_group_session'])(
    'rejects the pre-approval %s, which stands for a call that is waiting for approval',
    async (scope) => {
      // The agent cannot seed its allowlist from these: the task would be
      // accepted and then fail when the agent starts.
      const result = await createTaskCore(
        { repo: 'org/repo', task_description: 'Fix the bug', initial_approvals: [scope] } as any,
        makeContext(),
        'req-1',
      );
      expect(result.statusCode).toBe(400);
      const error = JSON.parse(result.body).error;
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.message).toContain(`"${scope}"`);
      expect(mockSend).not.toHaveBeenCalled();
    },
  );

  test('accepts the pre-approval all_session, which needs no waiting call', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug', initial_approvals: ['all_session'] } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  // One row for each way a single entry is refused, with the whole message.
  test.each([
    ['is no scope', 42, 'Invalid initial_approvals entry "42": missing prefix.'],
    [
      'stands for a waiting call',
      ' this_call ',
      'Invalid initial_approvals entry "this_call": it stands for a call that is waiting for approval, '
        + 'so it cannot be granted in advance. Name the tool or the group, for example "tool_type:Bash".',
    ],
    [
      'is a pattern that matches everything',
      'write_path: ** ',
      'Invalid initial_approvals entry "write_path:**": pattern is too broad. '
        + 'Use a more specific pattern, or "all_session" if you intend to allow everything.',
    ],
  ])('refuses an initial_approvals entry that %s and says why', async (_what, entry, message) => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug', initial_approvals: ['tool_type:Bash', entry] } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatchObject({ code: 'VALIDATION_ERROR', message });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('stores each initial_approvals entry as the scope it was parsed to', async () => {
    const result = await createTaskCore(
      {
        repo: 'org/repo',
        task_description: 'Fix the bug',
        initial_approvals: [' tool_type:Bash ', 'bash_pattern: git status', 'all_session', 'rule:force_push_any'],
      } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const taskPut = mockSend.mock.calls.find(
      ([command]) => command._type === 'Put' && command.input.TableName === 'Tasks',
    );
    expect(taskPut![0].input.Item.initial_approvals).toEqual(
      ['tool_type:Bash', 'bash_pattern:git status', 'all_session', 'rule:force_push_any'],
    );
  });

  test('returns 400 for invalid repo', async () => {
    const result = await createTaskCore({ repo: 'invalid' } as any, makeContext(), 'req-1');
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.code).toBe('VALIDATION_ERROR');
  });

  test('accepts a repo-less submission', async () => {
    // No repo + the repo-optional default workflow ⇒ 201, no onboarding lookup,
    // no repo persisted on the record.
    const result = await createTaskCore(
      { workflow_ref: 'default/agent-v1', task_description: 'Summarise these papers' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.status).toBe('SUBMITTED');
    expect(body.data.repo).toBeNull();
    // Repo-less ⇒ no branch is created (the agent never clones/branches/PRs), so
    // branch_name is empty rather than a misleading bgagent/<id>/... slug.
    expect(body.data.branch_name).toBe('');
    // Repo-less ⇒ the onboarding/blueprint RepoTable lookup is skipped entirely.
    expect(mockLookupRepo).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(2); // task + event
  });

  test('returns 400 for an unsatisfiable @version pin', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it', workflow_ref: 'coding/new-task-v1@2.0.0' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('not available');
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('returns 400 when a repo-bound workflow is missing its repo', async () => {
    const result = await createTaskCore(
      { workflow_ref: 'coding/new-task-v1', task_description: 'Fix it' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('repo');
  });

  test('rejects a malformed repo on a repo-bound workflow', async () => {
    // The repo-present-but-malformed branch: a repo-bound workflow with a
    // bad-format repo is a 400 with the new "Invalid repo." message.
    const result = await createTaskCore(
      { workflow_ref: 'coding/new-task-v1', repo: 'not-a-repo', task_description: 'Fix it' } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('Invalid repo');
  });

  test('repo-OPTIONAL workflow given a valid repo runs the repo-bound path', async () => {
    // default/agent-v1 is repo-optional; when a repo IS supplied it must still
    // be onboarded-checked and persisted (requires_repo:false means optional,
    // not forbidden).
    const result = await createTaskCore(
      { workflow_ref: 'default/agent-v1', repo: 'org/repo', task_description: 'Do it' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.repo).toBe('org/repo');
    // Repo present ⇒ the onboarding/blueprint lookup DID run.
    expect(mockLookupRepo).toHaveBeenCalledWith('org/repo');
  });

  test('returns 400 when the resolved workflow pins a disallowed model (rule 13)', async () => {
    // WORKFLOWS.md rule 13: a workflow whose agent_config.model.id is not on the
    // platform allow-list FAILS admission (no silent downgrade).
    mockDisallowedWorkflowModel.mockReturnValue('anthropic.some-unapproved-model');
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('not on the platform allow-list');
    // Rejected at admission — no task/event writes, no orchestrator invoke.
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('admits a task when the resolved workflow model is permitted (rule 13 pass)', async () => {
    mockDisallowedWorkflowModel.mockReturnValue(null);
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  test('returns 400 when no task spec', async () => {
    const result = await createTaskCore({ repo: 'org/repo' }, makeContext(), 'req-1');
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.code).toBe('VALIDATION_ERROR');
  });

  // The body is parsed JSON, so the field can hold any JSON type.
  const NOT_A_STRING: [string, unknown][] = [
    ['a number', 42],
    ['an object', { text: 'Fix the bug' }],
    ['a list', ['Fix the bug']],
  ];

  test.each(NOT_A_STRING)('returns 400 for a task_description that is %s', async (_what, description) => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: description } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Invalid task_description. Must be a string.',
    });
    expect(mockSend).not.toHaveBeenCalled();
  });

  // With an issue number the workflow's inputs are satisfied without reading the description.
  test.each(NOT_A_STRING)('returns 400 for a task_description that is %s beside an issue number', async (_what, description) => {
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/new-task-v1', issue_number: 7, task_description: description } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Invalid task_description. Must be a string.',
    });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('returns 400 for attachments that are not a list, instead of creating the task without them', async () => {
    const result = await createTaskCore(
      {
        repo: 'org/repo',
        task_description: 'see the attached log',
        attachments: { type: 'file', filename: 'log.txt', data: 'aGVsbG8=' },
      } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'attachments must be an array',
    });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('takes a task_description of null for an absent one', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/new-task-v1', issue_number: 7, task_description: null } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  test('returns 400 when guardrail blocks description', async () => {
    mockBedrockSend.mockResolvedValueOnce({ action: 'GUARDRAIL_INTERVENED' });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'bad content' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('content policy');
  });

  test('returns 503 when guardrail service fails (fail-closed)', async () => {
    mockBedrockSend.mockRejectedValueOnce(new Error('Bedrock service unavailable'));
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body).error.message).toContain('Content screening is temporarily unavailable');
  });

  test('returns 200 with existing task for same-user idempotency replay', async () => {
    const existingItem = {
      task_id: 'existing',
      user_id: 'user-123',
      status: 'SUBMITTED',
      repo: 'org/repo',
      resolved_workflow: { id: 'coding/new-task-v1', version: '1.0.0' },
      task_description: 'Original work',
      branch_name: 'bgagent/existing/slug',
      channel_source: 'api',
      channel_metadata: { source_ip: '1.2.3.4' },
      status_created_at: 'SUBMITTED#2020-01-01T00:00:00.000Z',
      created_at: '2020-01-01T00:00:00.000Z',
      updated_at: '2020-01-01T00:00:00.000Z',
      idempotency_key: 'my-key',
    };
    mockSend
      .mockResolvedValueOnce({ Items: [{ task_id: 'existing' }] })
      .mockResolvedValueOnce({ Item: existingItem });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key' }),
      'req-1',
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers?.['Idempotent-Replay']).toBe('true');
    const body = JSON.parse(result.body);
    expect(body.data.task_id).toBe('existing');
    expect(body.data.task_description).toBe('Original work');
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(mockCheckBudgetAdmission).not.toHaveBeenCalled();
    expect(mockBedrockSend).not.toHaveBeenCalled();
  });

  test('returns 200 for a repo-less idempotency replay despite empty branch_name', async () => {
    // Regression: a repo-less record legitimately persists branch_name='' (and
    // no repo). The replay completeness check must not treat those falsy fields
    // as "missing" and 500 — only true identity/audit fields are required.
    const existingItem = {
      task_id: 'existing-repoless',
      user_id: 'user-123',
      status: 'SUBMITTED',
      resolved_workflow: { id: 'knowledge/web-research-v1', version: '1.0.0' },
      task_description: 'Summarise these papers',
      branch_name: '',
      channel_source: 'api',
      status_created_at: 'SUBMITTED#2020-01-01T00:00:00.000Z',
      created_at: '2020-01-01T00:00:00.000Z',
      updated_at: '2020-01-01T00:00:00.000Z',
      idempotency_key: 'rl-key',
    };
    mockSend
      .mockResolvedValueOnce({ Items: [{ task_id: 'existing-repoless' }] })
      .mockResolvedValueOnce({ Item: existingItem });

    const result = await createTaskCore(
      { workflow_ref: 'knowledge/web-research-v1', task_description: 'Summarise these papers' },
      makeContext({ idempotencyKey: 'rl-key' }),
      'req-1',
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers?.['Idempotent-Replay']).toBe('true');
    expect(JSON.parse(result.body).data.task_id).toBe('existing-repoless');
  });

  test('returns 409 when a key the client chose belongs to another user', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ task_id: 'existing' }] })
      .mockResolvedValueOnce({
        Item: {
          task_id: 'existing',
          user_id: 'other-user',
          status: 'SUBMITTED',
          repo: 'org/repo',
          resolved_workflow: { id: 'coding/new-task-v1', version: '1.0.0' },
          branch_name: 'bgagent/existing/slug',
          channel_source: 'api',
          status_created_at: 'SUBMITTED#2020-01-01T00:00:00.000Z',
          created_at: '2020-01-01T00:00:00.000Z',
          updated_at: '2020-01-01T00:00:00.000Z',
        },
      });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key', idempotencyKeyFromClient: true }),
      'req-1',
    );
    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).error.code).toBe('DUPLICATE_TASK');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  /**
   * The index lists these tasks under the key 'my-key': task id -> its user, each a
   * complete record, or undefined for an index entry whose task is gone. A task named
   * in `withoutReplayFields` has a record of its keys and its user only. A read is
   * answered by task id, not by its place in a queue of answers, so a test that
   * fails leaves nothing behind for the next one.
   */
  function tasksUnderMyKey(userOfTask: Record<string, string | undefined>, withoutReplayFields: readonly string[] = []): void {
    mockSend.mockImplementation((command: { _type: string; input: { Key: { task_id: string } } }) => {
      if (command._type === 'Query') {
        return Promise.resolve({ Items: Object.keys(userOfTask).map(task_id => ({ task_id })) });
      }
      if (command._type !== 'Get') {
        return Promise.resolve({});
      }
      const taskId = command.input.Key.task_id;
      if (!userOfTask[taskId]) {
        return Promise.resolve({});
      }
      if (withoutReplayFields.includes(taskId)) {
        return Promise.resolve({ Item: { task_id: taskId, user_id: userOfTask[taskId], idempotency_key: 'my-key' } });
      }
      return Promise.resolve({
        Item: {
          task_id: taskId,
          user_id: userOfTask[taskId],
          status: 'SUBMITTED',
          repo: 'org/repo',
          resolved_workflow: { id: 'coding/new-task-v1', version: '1.0.0' },
          branch_name: `bgagent/${taskId}/slug`,
          channel_source: 'api',
          status_created_at: 'SUBMITTED#2020-01-01T00:00:00.000Z',
          created_at: '2020-01-01T00:00:00.000Z',
          updated_at: '2020-01-01T00:00:00.000Z',
          idempotency_key: 'my-key',
        },
      });
    });
  }

  test('creates a task under a key the platform built when only another user holds that key', async () => {
    const warnSpy = jest.spyOn(logger, 'warn');
    tasksUnderMyKey({ theirs: 'other-user' });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ channelSource: 'linear', idempotencyKey: 'my-key' }),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const taskPut = mockSend.mock.calls.find(
      ([command]) => command._type === 'Put' && command.input.TableName === 'Tasks',
    );
    expect(taskPut![0].input.Item).toMatchObject({ user_id: 'user-123', idempotency_key: 'my-key' });
    expect(JSON.parse(result.body).data.task_id).toBe(taskPut![0].input.Item.task_id);
    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'Idempotency key is carried by a task of another user',
      expect.objectContaining({ idempotency_key: 'my-key', other_task_id: 'theirs', key_from_client: false }),
    );
    warnSpy.mockRestore();
  });

  test.each([
    ['the platform built', {}],
    ['the client chose', { idempotencyKeyFromClient: true }],
  ])('replays the caller\'s own task under a key %s when another user holds that key as well', async (_whose, whose) => {
    tasksUnderMyKey({ theirs: 'other-user', mine: 'user-123' });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key', ...whose }),
      'req-1',
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers?.['Idempotent-Replay']).toBe('true');
    expect(JSON.parse(result.body).data.task_id).toBe('mine');
    // Every task under the key is read, and nothing is written.
    expect(mockSend.mock.calls.map(([command]) => command._type)).toEqual(['Query', 'Get', 'Get']);
    expect(mockSend.mock.calls[0][0].input).not.toHaveProperty('Limit');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('reads past an index entry whose task is gone and replays the caller\'s own task', async () => {
    tasksUnderMyKey({ gone: undefined, mine: 'user-123' });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key' }),
      'req-1',
    );
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data.task_id).toBe('mine');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('returns 409 for a key the client chose when the index lists a gone task after another user\'s', async () => {
    tasksUnderMyKey({ theirs: 'other-user', gone: undefined });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key', idempotencyKeyFromClient: true }),
      'req-1',
    );
    expect(result.statusCode).toBe(409);
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  // The record of another user's task is read for its owner only: the replay
  // fields it lacks do not fail the caller.
  test('creates a task under a key the platform built when the record of another user\'s task lacks its replay fields', async () => {
    const errorSpy = jest.spyOn(logger, 'error');
    tasksUnderMyKey({ theirs: 'other-user' }, ['theirs']);

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ channelSource: 'linear', idempotencyKey: 'my-key' }),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const taskPut = mockSend.mock.calls.find(
      ([command]) => command._type === 'Put' && command.input.TableName === 'Tasks',
    );
    expect(taskPut![0].input.Item).toMatchObject({ user_id: 'user-123', idempotency_key: 'my-key' });
    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test.each([
    ['the platform built', {}],
    ['the client chose', { idempotencyKeyFromClient: true }],
  ])('replays the caller\'s own task under a key %s when the record of another user\'s task lacks its replay fields', async (_whose, whose) => {
    tasksUnderMyKey({ theirs: 'other-user', mine: 'user-123' }, ['theirs']);

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key', ...whose }),
      'req-1',
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers?.['Idempotent-Replay']).toBe('true');
    expect(JSON.parse(result.body).data.task_id).toBe('mine');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('returns 409 for a key the client chose when the record of another user\'s task lacks its replay fields', async () => {
    tasksUnderMyKey({ theirs: 'other-user' }, ['theirs']);

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key', idempotencyKeyFromClient: true }),
      'req-1',
    );
    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).error.code).toBe('DUPLICATE_TASK');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('returns 500 when idempotent replay record is incomplete', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ task_id: 'existing' }] })
      .mockResolvedValueOnce({
        Item: {
          task_id: 'existing',
          user_id: 'user-123',
          // missing status, repo, branch_name, channel_source, created_at, updated_at
        },
      });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key' }),
      'req-1',
    );
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error.code).toBe('INTERNAL_ERROR');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('returns 500 when idempotent replay record has no user_id (fail-closed)', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ task_id: 'existing' }] })
      .mockResolvedValueOnce({
        Item: {
          task_id: 'existing',
          // user_id missing entirely — must deny, not match
          status: 'SUBMITTED',
          repo: 'org/repo',
          branch_name: 'bgagent/existing/slug',
          channel_source: 'api',
          created_at: '2020-01-01T00:00:00.000Z',
          updated_at: '2020-01-01T00:00:00.000Z',
        },
      });

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key' }),
      'req-1',
    );
    // Missing user_id → incomplete record → 500 (fail-closed)
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error.code).toBe('INTERNAL_ERROR');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  test('creates new task when GSI matches but base-table item is gone (TTL race)', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ task_id: 'gone-task' }] })
      .mockResolvedValueOnce({ Item: undefined }) // GetCommand returns nothing
      .mockResolvedValueOnce({}) // PutCommand for new task
      .mockResolvedValueOnce({}); // PutCommand for event

    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'my-key' }),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.task_id).toBeDefined();
    expect(body.data.task_id).not.toBe('gone-task');
    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
  });

  test('returns 400 for invalid idempotency key', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ idempotencyKey: 'key with spaces!' }),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
  });

  test('sets channelSource to webhook when specified', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext({ channelSource: 'webhook', channelMetadata: { webhook_id: 'wh-1' } }),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    // The event metadata should include channel_source: 'webhook'
    const putCalls = mockSend.mock.calls;
    const eventPut = putCalls[1][0];
    expect(eventPut.input.Item.metadata.channel_source).toBe('webhook');
  });

  test('includes ttl on task_created event', async () => {
    await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-1',
    );
    const putCalls = mockSend.mock.calls;
    const eventPut = putCalls[1][0]; // second DDB call is the event
    expect(eventPut.input.Item.ttl).toBeDefined();
    expect(typeof eventPut.input.Item.ttl).toBe('number');
    expect(eventPut.input.Item.ttl).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  test('returns 201 even when orchestrator fails', async () => {
    mockLambdaSend.mockRejectedValueOnce(new Error('Lambda error'));
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  test('returns 201 even when event write fails', async () => {
    // First call succeeds (task record), second call fails (event write)
    mockSend
      .mockResolvedValueOnce({}) // PutCommand for task record
      .mockRejectedValueOnce(new Error('Event write error'));
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  test('omits max_turns from record when not specified (computed at orchestration time)', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.max_turns).toBeNull();
  });

  test('includes user-specified max_turns', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug', max_turns: 50 },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.max_turns).toBe(50);
  });

  test('returns 400 for max_turns of 0', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it', max_turns: 0 } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('max_turns');
  });

  test('returns 400 for max_turns of 501', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it', max_turns: 501 } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('max_turns');
  });

  test('returns 400 for non-integer max_turns', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it', max_turns: 1.5 } as any,
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('max_turns');
  });

  test('returns 400 when task_description exceeds length limit', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'a'.repeat(10_001) },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('exceeds maximum length');
  });

  test('accepts task_description at exactly the length limit', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'a'.repeat(10_000) },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  test('returns 422 when repo is not onboarded', async () => {
    mockLookupRepo.mockResolvedValueOnce({ onboarded: false, config: null });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(422);
    expect(JSON.parse(result.body).error.code).toBe('REPO_NOT_ONBOARDED');
    expect(JSON.parse(result.body).error.message).toBe("Repository 'org/repo' is not onboarded. Register it with 'bgagent repo onboard' or a Blueprint before submitting tasks.");
  });

  test('creates task successfully when repo is onboarded', async () => {
    mockLookupRepo.mockResolvedValueOnce({ onboarded: true, config: null });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-1',
    );
    expect(result.statusCode).toBe(201);
  });

  test('resolves the platform default when workflow_ref is omitted (repo present)', async () => {
    // createTaskCore does NOT infer the coding workflow from the mere presence
    // of a repo — that "repo task ⇒ coding workflow" decision is pinned by each
    // CHANNEL processor at its call site (Linear/Jira/Slack pass
    // workflow_ref: CODING_WORKFLOW_ID; see those processors' tests). A raw
    // createTaskCore call with no ref falls through the resolution ladder to the
    // repo-less platform default, whether or not a repo is attached.
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-default',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.resolved_workflow).toEqual({ id: 'default/agent-v1', version: '1.0.0' });
  });

  test('resolves the platform default when workflow_ref is omitted AND no repo (symmetric)', async () => {
    // §6 symmetric coverage: the repo-less path through the real caller. Guards
    // against a future fallback-branch inversion that a repo-pinned test would
    // miss (the repo-less default must stay default/agent-v1).
    const result = await createTaskCore(
      { task_description: 'Do some research' },
      makeContext(),
      'req-default-norepo',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.resolved_workflow).toEqual({ id: 'default/agent-v1', version: '1.0.0' });
  });

  test('creates a pr-iteration workflow task with pr_number', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/pr-iteration-v1', pr_number: 42 },
      makeContext(),
      'req-pr-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.resolved_workflow).toEqual({ id: 'coding/pr-iteration-v1', version: '1.0.0' });
    expect(body.data.pr_number).toBe(42);
    expect(body.data.branch_name).toBe('pending:pr_resolution');
  });

  test('returns 400 for a pr workflow without pr_number', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/pr-iteration-v1', task_description: 'Fix it' },
      makeContext(),
      'req-pr-2',
    );
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('pr_number');
  });

  test('returns 400 for pr_number on a non-pr workflow', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it', pr_number: 42 } as any,
      makeContext(),
      'req-pr-3',
    );
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('pr_number is only allowed');
  });

  test.each([0, -1, 1.5, '12', '../../../other-org/private-repo/issues/7'])(
    'returns 400 for issue_number %j',
    async (issueNumber) => {
      // Hydration requests /repos/<repo>/issues/<issue_number> with the
      // repository's token: a text with dot segments names another repository.
      const result = await createTaskCore(
        { repo: 'org/repo', workflow_ref: 'coding/new-task-v1', issue_number: issueNumber } as any,
        makeContext(),
        'req-issue-invalid',
      );
      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body).error).toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Invalid issue_number. Must be a positive integer.',
      });
      expect(mockSend).not.toHaveBeenCalled();
    },
  );

  test('stores a valid issue_number on the task and on its task_created event', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/new-task-v1', issue_number: 42 },
      makeContext(),
      'req-issue-valid',
    );
    expect(result.statusCode).toBe(201);
    expect(JSON.parse(result.body).data.issue_number).toBe(42);
    expect(getPersistedTaskRecord().issue_number).toBe(42);
    expect(mockSend.mock.calls[1][0].input.Item.metadata.issue_number).toBe(42);
  });

  test('takes an issue_number of null for an absent one', async () => {
    // What a typed client sends for an optional field it leaves out.
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/new-task-v1', task_description: 'fix the typo', issue_number: null } as any,
      makeContext(),
      'req-issue-null',
    );
    expect(result.statusCode).toBe(201);
    expect(getPersistedTaskRecord()).not.toHaveProperty('issue_number');
    expect(mockSend.mock.calls[1][0].input.Item.metadata.issue_number).toBeNull();
  });

  test('returns 400 for an unknown workflow_ref', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it', workflow_ref: 'coding/does-not-exist-v1' },
      makeContext(),
      'req-pr-4',
    );
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('Unknown workflow_ref');
  });

  test('returns 400 for a malformed workflow_ref', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix it', workflow_ref: 'not-a-valid-ref' },
      makeContext(),
      'req-pr-4b',
    );
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('Invalid workflow_ref');
  });

  test('creates a pr-review workflow task with pr_number', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/pr-review-v1', pr_number: 99 },
      makeContext(),
      'req-review-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.resolved_workflow).toEqual({ id: 'coding/pr-review-v1', version: '1.0.0' });
    expect(body.data.pr_number).toBe(99);
    expect(body.data.branch_name).toBe('pending:pr_resolution');
  });

  test('returns 400 for a pr-review workflow without pr_number', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', workflow_ref: 'coding/pr-review-v1', task_description: 'Review it' },
      makeContext(),
      'req-review-2',
    );
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain('pr_number');
  });

  test.each([undefined, 0, 1, 600, 3600])('persists and returns the resolved MicroVM sleep delay %s', async value => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'wait preference', ...(value !== undefined && { microvm_sleep_after_s: value }) },
      makeContext(), 'req-sleep',
    );
    expect(result.statusCode).toBe(201);
    expect(getPersistedTaskRecord().microvm_sleep_after_s).toBe(value ?? MICROVM_SLEEP_AFTER_S_DEFAULT);
    expect(JSON.parse(result.body).data.microvm_sleep_after_s).toBe(value ?? MICROVM_SLEEP_AFTER_S_DEFAULT);
  });

  test.each([-1, 3601, 0.5, '600', null, false, {}, []])('rejects invalid MicroVM sleep delay %j before creating a task', async value => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'invalid delay', microvm_sleep_after_s: value } as any,
      makeContext(), 'req-sleep-invalid',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('microvm_sleep_after_s');
    expect(mockSend.mock.calls.some(([command]) => command._type === 'Put')).toBe(false);
  });

  // -- trace flag (design §10.1) --------------------------------------

  test('trace: true persists on the task record and surfaces in the response', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'deep debug', trace: true },
      makeContext(),
      'req-trace-1',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.trace).toBe(true);

    // Verify the PutCommand carried trace on the record.
    const putCall = mockSend.mock.calls.find(
      c => (c[0] as { _type?: string; input?: { Item?: { trace?: unknown } } })._type === 'Put'
        && (c[0] as { input?: { Item?: unknown } }).input?.Item !== undefined,
    );
    expect(putCall).toBeDefined();
    const item = (putCall![0] as { input: { Item: Record<string, unknown> } }).input.Item;
    expect(item.trace).toBe(true);
  });

  test('trace omitted or false does NOT persist a trace field (slim wire payload)', async () => {
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'normal' },
      makeContext(),
      'req-trace-2',
    );
    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.data.trace).toBe(false);

    const putCall = mockSend.mock.calls.find(
      c => (c[0] as { _type?: string })._type === 'Put'
        && (c[0] as { input?: { Item?: unknown } }).input?.Item !== undefined,
    );
    const item = (putCall![0] as { input: { Item: Record<string, unknown> } }).input.Item;
    expect(item).not.toHaveProperty('trace');
  });

  test('trace with non-boolean type returns 400 (strict boolean validation)', async () => {
    // Prevents a misbehaving client from accidentally enabling trace
    // with ``"trace": "false"`` (truthy string).
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x', trace: 'true' } as any,
      makeContext(),
      'req-trace-3',
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('trace');
  });

  test.each([
    ['"false"', 'false'],
    ['numeric 0', 0],
    ['numeric 1', 1],
    ['null', null],
    ['empty object', {}],
  ])('trace as %s is rejected with 400', async (_label, value) => {
    // Adversarial inputs: the strict ``typeof === 'boolean'`` check
    // must reject every non-boolean shape, not just the obvious string
    // case. A future refactor that switches to a truthy test would
    // pass the single "'true'" test above but break on these.
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x', trace: value } as any,
      makeContext(),
      `req-trace-adv-${String(value)}`,
    );
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error.message).toContain('trace');
  });

  // --- approval_gate_cap resolution ---

  function getPersistedTaskRecord() {
    const putCall = mockSend.mock.calls.find(
      (c: any) => c[0]?._type === 'Put' && c[0]?.input?.TableName === 'Tasks',
    );
    return putCall?.[0]?.input?.Item;
  }

  // Wrap the ``lookupRepo`` mock for the "onboarded + config" case
  // used by every blueprint-cap test below. Keeps each test focused
  // on the cap value under test rather than repeating the full
  // RepoConfig shape.
  function mockOnboardedWithConfig(config: Record<string, unknown>): void {
    mockLookupRepo.mockResolvedValueOnce({
      onboarded: true,
      config: {
        repo: 'org/repo',
        status: 'active',
        onboarded_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
        ...config,
      },
    });
  }

  test('persists default approval_gate_cap of 50 when blueprint omits the override', async () => {
    mockLookupRepo.mockResolvedValueOnce({ onboarded: true, config: null });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x' },
      makeContext(),
      'req-cap-default',
    );
    expect(result.statusCode).toBe(201);
    const record = getPersistedTaskRecord();
    expect(record.approval_gate_cap).toBe(50);
  });

  test('persists default-50 when RepoConfig exists but lacks approval_gate_cap', async () => {
    // Legacy blueprint predating Chunk 7b: cedar_policies set, cap unset.
    mockOnboardedWithConfig({
      cedar_policies: ['permit (principal, action, resource);'],
    });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x' },
      makeContext(),
      'req-cap-legacy',
    );
    expect(result.statusCode).toBe(201);
    const record = getPersistedTaskRecord();
    expect(record.approval_gate_cap).toBe(50);
  });

  test('persists blueprint-configured approval_gate_cap when within bounds', async () => {
    mockOnboardedWithConfig({ approval_gate_cap: 150 });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x' },
      makeContext(),
      'req-cap-override',
    );
    expect(result.statusCode).toBe(201);
    const record = getPersistedTaskRecord();
    expect(record.approval_gate_cap).toBe(150);
  });

  test.each([
    ['min (1)', 1],
    ['max (500)', 500],
  ])('accepts blueprint approval_gate_cap at boundary %s', async (_label, cap) => {
    mockOnboardedWithConfig({ approval_gate_cap: cap });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x' },
      makeContext(),
      `req-cap-boundary-${cap}`,
    );
    expect(result.statusCode).toBe(201);
    expect(getPersistedTaskRecord().approval_gate_cap).toBe(cap);
  });

  test.each([
    ['zero', 0],
    ['negative', -1],
    ['exceeds max', 501],
    ['exceeds max big', 10000],
  ])('returns 503 when blueprint approval_gate_cap is %s (out-of-bounds)', async (_label, cap) => {
    // Blueprint synth validation should catch these, but a hand-edited
    // RepoConfig row could bypass it. Fail closed so we never persist
    // a bad cap onto a TaskRecord. 503 SERVICE_UNAVAILABLE (not 500)
    // because the condition is permanent platform misconfiguration,
    // not a transient internal error — 500 would misleadingly suggest
    // retry-will-fix.
    mockOnboardedWithConfig({ approval_gate_cap: cap });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x' },
      makeContext(),
      `req-cap-bad-${cap}`,
    );
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body).error.code).toBe('SERVICE_UNAVAILABLE');
    expect(JSON.parse(result.body).error.message).toContain('approval_gate_cap');
  });

  test.each([
    ['string', '50'],
    ['float', 3.14],
    ['object', {}],
  ])('returns 503 when blueprint approval_gate_cap is non-integer (%s)', async (_label, cap) => {
    mockOnboardedWithConfig({ approval_gate_cap: cap });
    const result = await createTaskCore(
      { repo: 'org/repo', task_description: 'x' },
      makeContext(),
      'req-cap-non-int',
    );
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body).error.code).toBe('SERVICE_UNAVAILABLE');
    expect(JSON.parse(result.body).error.message).toContain('not an integer');
  });

  test('only performs one RepoTable GetItem on the submit path', async () => {
    // Regression guard: the submit path previously issued two
    // back-to-back GetItems on the same key (onboarding gate +
    // blueprint cap). ``lookupRepo`` collapses them into one.
    await createTaskCore(
      { repo: 'org/repo', task_description: 'Fix the bug' },
      makeContext(),
      'req-single-get',
    );
    expect(mockLookupRepo).toHaveBeenCalledTimes(1);
    expect(mockLookupRepo).toHaveBeenCalledWith('org/repo');
  });

  // --- pre-screened attachments + caller-supplied taskId ---

  describe('preScreenedAttachments and taskId', () => {
    function persistedTaskItem() {
      const putCall = mockSend.mock.calls.find(
        (c: any) => c[0]?._type === 'Put' && c[0]?.input?.TableName === 'Tasks',
      );
      return putCall?.[0]?.input?.Item;
    }

    const passedRecord = {
      attachment_id: 'att-jira-1',
      type: 'file' as const,
      content_type: 'text/plain',
      filename: 'error.log',
      s3_key: 'attachments/user-123/T-577/att-jira-1/error.log',
      s3_version_id: 'v1',
      size_bytes: 128,
      checksum_sha256: 'sum',
      screening: { status: 'passed' as const, screened_at: '2026-07-14T00:00:00Z' },
    };

    test('merges pre-screened records onto the task without re-screening', async () => {
      const result = await createTaskCore(
        { repo: 'org/repo', task_description: 'Fix', workflow_ref: 'coding/new-task-v1' },
        makeContext({ preScreenedAttachments: [passedRecord] }),
        'req-577-a',
      );

      expect(result.statusCode).toBe(201);
      const item = persistedTaskItem();
      expect(item.attachments).toHaveLength(1);
      expect(item.attachments[0].attachment_id).toBe('att-jira-1');
      expect(item.attachments[0].screening.status).toBe('passed');
      // The pre-screened path must NOT re-run the guardrail on the attachment
      // bytes. createTaskCore still screens the task DESCRIPTION text, so the
      // guardrail may be called — but only with the description, never with any
      // attachment content (the record carries no bytes to screen).
      const guardrailContents = mockBedrockSend.mock.calls.map(
        (c: any) => JSON.stringify(c[0]?.input?.content ?? []),
      );
      for (const content of guardrailContents) {
        expect(content).not.toContain('error.log');
        expect(content).toContain('Fix'); // only the description was screened
      }
    });

    test('honors a caller-supplied taskId', async () => {
      const result = await createTaskCore(
        { repo: 'org/repo', task_description: 'Fix' },
        makeContext({ taskId: 'T-explicit-577' }),
        'req-577-b',
      );

      expect(result.statusCode).toBe(201);
      expect(persistedTaskItem().task_id).toBe('T-explicit-577');
      expect(JSON.parse(result.body).data.task_id).toBe('T-explicit-577');
    });

    test('fails closed if a pre-screened record is not in passed state', async () => {
      const badRecord = {
        ...passedRecord,
        screening: { status: 'pending' as const },
      };
      const result = await createTaskCore(
        { repo: 'org/repo', task_description: 'Fix' },
        // Cast: this is a contract violation we deliberately construct to prove
        // the fail-closed guard rejects it rather than persisting it.
        makeContext({ preScreenedAttachments: [badRecord as never] }),
        'req-577-c',
      );

      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body).error.code).toBe('INTERNAL_ERROR');
      // No task persisted.
      expect(persistedTaskItem()).toBeUndefined();
    });

    test('rejects when COMBINED attachment size exceeds the task-wide limit (aggregate check)', async () => {
      // Review: each source's own subtotal can pass while the merged set blows
      // past the 50 MB task cap. Simulate that with several large passed records
      // (the shape both Linear-hosted files and resolved public images arrive as
      // by the time they reach createTaskCore). 6 × 10 MB = 60 MB > 50 MB.
      const tenMB = 10 * 1024 * 1024;
      const big = Array.from({ length: 6 }, (_, i) => ({
        ...passedRecord,
        attachment_id: `att-big-${i}`,
        filename: `big-${i}.bin`,
        s3_key: `attachments/user-123/T/att-big-${i}/big-${i}.bin`,
        size_bytes: tenMB,
      }));
      const result = await createTaskCore(
        { repo: 'org/repo', task_description: 'Fix', workflow_ref: 'coding/new-task-v1' },
        makeContext({ preScreenedAttachments: big }),
        'req-577-agg',
      );
      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body).error.message).toMatch(/Combined attachment size exceeds/i);
      expect(persistedTaskItem()).toBeUndefined();
    });

    test('allows a combined size within the task-wide limit', async () => {
      const fiveMB = 5 * 1024 * 1024;
      const ok = Array.from({ length: 4 }, (_, i) => ({
        ...passedRecord,
        attachment_id: `att-ok-${i}`,
        filename: `ok-${i}.bin`,
        s3_key: `attachments/user-123/T/att-ok-${i}/ok-${i}.bin`,
        size_bytes: fiveMB, // 4 × 5 MB = 20 MB < 50 MB
      }));
      const result = await createTaskCore(
        { repo: 'org/repo', task_description: 'Fix', workflow_ref: 'coding/new-task-v1' },
        makeContext({ preScreenedAttachments: ok }),
        'req-577-agg-ok',
      );
      expect(result.statusCode).toBe(201);
      expect(persistedTaskItem().attachments).toHaveLength(4);
    });
  });
});

describe('createTaskCore inside a Lambda function', () => {
  const ADMISSION = { REPO_TABLE_NAME: 'RepoConfig', GUARDRAIL_ID: 'test-guardrail-id', GUARDRAIL_VERSION: '1', BUDGET_TABLE_NAME: 'Budgets' };
  const missingOrEmpty: Array<[string, string | undefined]> = Object.keys(ADMISSION).flatMap(name => [[name, undefined], [name, '']]);

  /** The environment of a Lambda function that holds the four admission variables, but for `changed`. */
  function inLambda(changed: Record<string, string | undefined> = {}): void {
    jest.replaceProperty(process, 'env', { ...process.env, AWS_LAMBDA_FUNCTION_NAME: 'create-task', ...ADMISSION, ...changed });
  }
  const submit = () => createTaskCore({ repo: 'org/repo', task_description: 'Fix the bug' }, makeContext(), 'req-lambda');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('creates the task when the four admission variables are set', async () => {
    inLambda();

    expect((await submit()).statusCode).toBe(201);
  });

  test.each(missingOrEmpty)('answers 503 and reads or writes nothing when %s is %p', async (name, value) => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    inLambda({ [name]: value });

    const result = await submit();

    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body).error.code).toBe('SERVICE_UNAVAILABLE');
    expect(result.body).not.toContain(name);
    expect(errorSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      missing_variables: [name],
      metric_type: 'admission_misconfiguration',
    }));
    for (const call of [mockLookupRepo, mockCheckBudgetAdmission, mockSend, mockBedrockSend, mockLambdaSend]) {
      expect(call).not.toHaveBeenCalled();
    }
  });
});
