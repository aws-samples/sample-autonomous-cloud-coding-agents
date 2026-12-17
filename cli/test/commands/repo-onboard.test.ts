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

import * as fs from 'fs';
import * as path from 'path';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { CliError } from '../../src/errors';
import { RepoNotOnboardedError } from '../../src/repo-lookup';
import { onboardRepo, offboardRepo, REMOVED_REPO_TTL_DAYS } from '../../src/repo-onboard';
import { REPO_SETTINGS } from '../../src/repo-settings';

/** The writes, and apart from them the read of the row that `onboardRepo` makes first: a test counts the writes alone. */
const ddbSend = jest.fn();
const ddbRead = jest.fn();
const stsSend = jest.fn();

jest.mock('@aws-sdk/client-sts', () => ({
  ...jest.requireActual('@aws-sdk/client-sts'),
  STSClient: jest.fn(() => ({ send: stsSend })),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({ send: (command: unknown) => (command instanceof actual.GetCommand ? ddbRead : ddbSend)(command) })),
    },
  };
});

/** The caller as STS names an assumed role; the account is the one of the AWS documentation. */
const CALLER = 'arn:aws:sts::123456789012:assumed-role/Admin/alice';
const BASE_SET = 'SET #status = :active, #updated_at = :now, #onboarded_at = if_not_exists(#onboarded_at, :now), #last_cli_change = :last_cli_change';
const BASE_NAMES = { '#status': 'status', '#updated_at': 'updated_at', '#onboarded_at': 'onboarded_at', '#last_cli_change': 'last_cli_change', '#ttl': 'ttl' };
const BASE_VALUES = { ':active': 'active', ':now': expect.any(String), ':last_cli_change': expect.any(Object) };

/** DynamoDB refuses a placeholder that is used and not declared, and one that is declared and not used, in either expression. */
function expectDeclaredPlaceholders(command: unknown): void {
  expect(command).toBeInstanceOf(UpdateCommand);
  const { UpdateExpression, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues } = (command as UpdateCommand).input;
  const used = (placeholder: RegExp) => [...new Set([UpdateExpression, ConditionExpression].join(' ').match(placeholder))].sort();
  expect(used(/#\w+/g)).toEqual(Object.keys(ExpressionAttributeNames ?? {}).sort());
  expect(used(/:\w+/g)).toEqual(Object.keys(ExpressionAttributeValues ?? {}).sort());
}

describe('repo onboard/offboard', () => {
  beforeEach(() => {
    ddbSend.mockReset();
    ddbSend.mockResolvedValue({ Attributes: { repo: 'acme/a', status: 'active' } });
    ddbRead.mockReset();
    ddbRead.mockResolvedValue({ Item: { repo: 'acme/a', status: 'active', onboarded_at: '2026-01-01T00:00:00Z' } });
    stsSend.mockReset();
    stsSend.mockResolvedValue({ Arn: CALLER });
  });

  afterEach(() => {
    for (const [command] of ddbSend.mock.calls) expectDeclaredPlaceholders(command);
  });

  test('onboardRepo writes active UpdateItem', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      set: { compute_type: 'agentcore', model_id: 'anthropic.claude-sonnet-4-6' },
    });

    expect(ddbSend).toHaveBeenCalledTimes(1);
    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.TableName).toBe('RepoTable');
    expect(update.input.Key).toEqual({ repo: 'acme/a' });
    expect(update.input.ExpressionAttributeValues?.[':active']).toBe('active');
    expect(update.input.ExpressionAttributeValues?.[':compute_type']).toBe('agentcore');
    expect(update.input.ReturnValues).toBe('ALL_NEW');
  });

  test('onboardRepo probes when an existing repo is switched to lambda-microvm', async () => {
    ddbRead.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active', compute_type: 'agentcore' } });
    const microvmSend = jest.fn().mockResolvedValue({ images: [] });

    await onboardRepo(
      'us-east-1',
      'RepoTable',
      'acme/a',
      { set: { compute_type: 'lambda-microvm' } },
      { lambdaMicrovmClientFactory: () => ({ send: microvmSend }) },
    );

    expect(microvmSend).toHaveBeenCalledTimes(1);
    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.ExpressionAttributeValues?.[':compute_type']).toBe('lambda-microvm');
  });

  test('onboardRepo probes when reactivating an existing lambda-microvm repo without a flag', async () => {
    ddbRead.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'removed', compute_type: 'lambda-microvm' } });
    const microvmSend = jest.fn().mockResolvedValue({ images: [] });

    await onboardRepo(
      'us-east-1',
      'RepoTable',
      'acme/a',
      {},
      { lambdaMicrovmClientFactory: () => ({ send: microvmSend }) },
    );

    expect(microvmSend).toHaveBeenCalledTimes(1);
    // The stored pin stays because the write does not name it.
    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.ExpressionAttributeNames).not.toHaveProperty('#compute_type');
  });

  test('onboardRepo rejects lambda-microvm when its availability probe fails', async () => {
    const microvmSend = jest.fn().mockRejectedValue(
      Object.assign(new Error('unknown service'), { name: 'UnrecognizedClientException' }),
    );

    await expect(onboardRepo(
      'eu-central-1',
      'RepoTable',
      'acme/a',
      { set: { compute_type: 'lambda-microvm' } },
      { lambdaMicrovmClientFactory: () => ({ send: microvmSend }) },
    )).rejects.toThrow(
      'Launch regions: us-east-1, us-east-2, us-west-2, eu-west-1, ap-northeast-1. '
      + 'Use --compute-type agentcore or --compute-type ecs',
    );

    expect(ddbSend).not.toHaveBeenCalled();
    expect(stsSend).not.toHaveBeenCalled();
  });

  test.each(['lambda-microvm', 'lambda-microvm,ecs'])('inherits %s and probes availability without persisting a default pin', async computeTypes => {
    const send = jest.fn().mockResolvedValue({ images: [] });
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      deployment: {
        stackName: 'test',
        computeTypes,
        computeSubstrate: computeTypes,
        computeDeploymentMode: computeTypes.includes(',') ? 'additive' : 'exclusive',
      },
    }, { lambdaMicrovmClientFactory: () => ({ send }) });
    expect(send).toHaveBeenCalledTimes(1);
    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.ExpressionAttributeNames).not.toHaveProperty('#compute_type');
  });

  test('rejects an AgentCore pin when the additive deployment omits AgentCore', async () => {
    ddbRead.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active', compute_type: 'agentcore' } });
    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      deployment: {
        stackName: 'test',
        computeTypes: 'ecs,lambda-microvm',
        computeSubstrate: 'ecs,lambda-microvm',
        computeDeploymentMode: 'additive',
      },
    })).rejects.toThrow(/deploys only 'ecs, lambda-microvm'/);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('rejects stale stored overrides before a probe or write', async () => {
    ddbRead.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active', compute_type: 'lambda-microvm' } });
    const send = jest.fn();
    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      deployment: { stackName: 'test', computeSubstrate: 'ecs', computeDeploymentMode: 'exclusive' },
    }, { lambdaMicrovmClientFactory: () => ({ send }) })).rejects.toThrow(/deploys only 'ecs'/);
    expect(send).not.toHaveBeenCalled();
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('does not check a stored compute type that the same command unsets', async () => {
    ddbRead.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active', compute_type: 'lambda-microvm' } });
    const send = jest.fn();
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      deployment: { stackName: 'test', computeSubstrate: 'ecs', computeDeploymentMode: 'exclusive' },
      unset: ['compute_type'],
    }, { lambdaMicrovmClientFactory: () => ({ send }) });
    expect(send).not.toHaveBeenCalled();
    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.UpdateExpression).toBe(`${BASE_SET} REMOVE #ttl, #compute_type`);
  });

  test('refuses a runtime ARN for a repository on another backend', async () => {
    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      set: { compute_type: 'ecs', runtime_arn: 'arn:runtime' },
    })).rejects.toThrow('--runtime-arn applies only to the agentcore backend');
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('offboardRepo sets removed status and TTL', async () => {
    await offboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.Key).toEqual({ repo: 'acme/a' });
    expect(update.input.ExpressionAttributeValues?.[':removed']).toBe('removed');
    const ttl = update.input.ExpressionAttributeValues?.[':ttl'] as number;
    expect(ttl).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(ttl).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + REMOVED_REPO_TTL_DAYS * 86400 + 5);
  });

  test('onboardRepo with no option names only status, updated_at, onboarded_at, last_cli_change and ttl', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.UpdateExpression).toBe(`${BASE_SET} REMOVE #ttl`);
    expect(update.input.ExpressionAttributeNames).toEqual(BASE_NAMES);
    expect(update.input.ExpressionAttributeValues).toEqual({ ...BASE_VALUES, ':read_status': 'active' });
    expect(update.input.ExpressionAttributeValues?.[':last_cli_change']).toStrictEqual({
      by: CALLER, at: update.input.ExpressionAttributeValues?.[':now'], set: [], unset: [],
    });
  });

  test('onboardRepo records the caller, the time of the write and exactly the settings it set and unset as last_cli_change', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      set: { max_turns: 150, model_id: undefined, cedar_policies: ['policy'] },
      unset: ['build_command', 'mcp_servers', 'build_command'],
    });

    const values = (ddbSend.mock.calls[0][0] as UpdateCommand).input.ExpressionAttributeValues;
    expect(values?.[':last_cli_change']).toStrictEqual({
      by: CALLER, at: values?.[':now'], set: ['max_turns', 'cedar_policies'], unset: ['build_command', 'mcp_servers'],
    });
    // One call, through the client that carries the solution's user agent, in the region of the table.
    expect(STSClient).toHaveBeenCalledWith({ region: 'us-east-1', customUserAgent: [['md/uksb-wt64nei4u6', 'cli']] });
    expect(stsSend.mock.calls).toEqual([[expect.any(GetCallerIdentityCommand)]]);
  });

  test('offboardRepo records the caller, the time of the write and that it was an offboard as last_cli_change', async () => {
    await offboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.UpdateExpression).toMatch(/^SET #status = :removed, #updated = :now, #ttl = :ttl, #last_cli_change = :last_cli_change REMOVE /);
    expect(update.input.ExpressionAttributeNames?.['#last_cli_change']).toBe('last_cli_change');
    expect(update.input.ExpressionAttributeValues?.[':last_cli_change']).toStrictEqual({
      by: CALLER, at: update.input.ExpressionAttributeValues?.[':now'], set: [], unset: [], offboard: true,
    });
    expect(stsSend.mock.calls).toEqual([[expect.any(GetCallerIdentityCommand)]]);
  });

  test.each([
    ['onboardRepo', 'STS fails', () => stsSend.mockRejectedValue(new Error('ExpiredToken')), 'ExpiredToken'],
    ['onboardRepo', 'STS answers without an ARN', () => stsSend.mockResolvedValue({}), 'STS GetCallerIdentity returned no ARN.'],
    ['offboardRepo', 'STS fails', () => stsSend.mockRejectedValue(new Error('ExpiredToken')), 'ExpiredToken'],
    ['offboardRepo', 'STS answers without an ARN', () => stsSend.mockResolvedValue({}), 'STS GetCallerIdentity returned no ARN.'],
  ])('%s writes nothing when %s', async (name, _case, arrange, message) => {
    arrange();

    await expect((name === 'onboardRepo' ? onboardRepo : offboardRepo)('us-east-1', 'RepoTable', 'acme/a')).rejects.toThrow(message);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('onboardRepo sets exactly the columns of set that have a value', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      set: { max_turns: 150, model_id: undefined, cedar_policies: ['policy'], poll_interval_ms: 0 },
    });

    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.UpdateExpression)
      .toBe(`${BASE_SET}, #max_turns = :max_turns, #cedar_policies = :cedar_policies, #poll_interval_ms = :poll_interval_ms REMOVE #ttl`);
    expect(update.input.ExpressionAttributeNames)
      .toEqual({ ...BASE_NAMES, '#max_turns': 'max_turns', '#cedar_policies': 'cedar_policies', '#poll_interval_ms': 'poll_interval_ms' });
    expect(update.input.ExpressionAttributeValues)
      .toEqual({ ...BASE_VALUES, ':read_status': 'active', ':max_turns': 150, ':cedar_policies': ['policy'], ':poll_interval_ms': 0 });
  });

  test('onboardRepo removes each column of unset once', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      set: { model_id: undefined },
      unset: ['model_id', 'mcp_servers', 'model_id'],
    });

    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.UpdateExpression).toBe(`${BASE_SET} REMOVE #ttl, #model_id, #mcp_servers`);
    expect(update.input.ExpressionAttributeNames)
      .toEqual({ ...BASE_NAMES, '#model_id': 'model_id', '#mcp_servers': 'mcp_servers' });
    expect(update.input.ExpressionAttributeValues).toEqual({ ...BASE_VALUES, ':read_status': 'active' });
  });

  test('onboardRepo refuses a column that is both set and unset before any send', async () => {
    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      set: { model_id: 'model' },
      unset: ['model_id'],
    })).rejects.toMatchObject({ name: 'CliError', message: "'model_id' cannot be set and unset in one command." });
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('onboardRepo refuses unset for a repository without a row before any write', async () => {
    ddbRead.mockResolvedValueOnce({});

    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { unset: ['model_id'] }))
      .rejects.toBeInstanceOf(RepoNotOnboardedError);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('onboardRepo returns the row as stored after the write and the row it read before', async () => {
    const stored = { repo: 'acme/a', status: 'removed', onboarded_at: '2025-01-01T00:00:00Z', build_command: 'make' };
    ddbRead.mockResolvedValueOnce({ Item: stored });
    ddbSend.mockResolvedValue({ Attributes: { ...stored, status: 'active', max_turns: 150 } });

    const result = await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { max_turns: 150 } });

    expect(result.previous).toEqual(stored);
    expect(result.config).toEqual({ ...stored, status: 'active', max_turns: 150 });
  });

  test('onboardRepo persists --poll-interval override', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { poll_interval_ms: 12345 } });

    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.ExpressionAttributeValues?.[':poll_interval_ms']).toBe(12345);
  });

  test('onboardRepo treats a missing row as a fresh onboard', async () => {
    ddbRead.mockResolvedValueOnce({});

    const { previous } = await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { unset: [] });
    expect(previous).toBeUndefined();
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('onboardRepo passes on a failure of the read without writing', async () => {
    ddbRead.mockRejectedValueOnce(
      Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }),
    );

    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a')).rejects.toThrow('throttled');
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('onboardRepo refuses a row whose status it cannot read, without writing', async () => {
    ddbRead.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'paused', cedar_policies: ['policy'] } });

    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: ['other'] }, allowDrop: true }))
      .rejects.toThrow("RepoTable row for 'acme/a' has unexpected status 'paused' (expected one of active, removed).");
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('onboardRepo reads the row once, with a consistent read, before it writes', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: ['policy'] } });

    expect(ddbRead.mock.calls).toEqual([[expect.any(GetCommand)]]);
    expect((ddbRead.mock.calls[0][0] as GetCommand).input).toEqual({ TableName: 'RepoTable', Key: { repo: 'acme/a' }, ConsistentRead: true });
    expect(ddbRead.mock.invocationCallOrder[0]).toBeLessThan(ddbSend.mock.invocationCallOrder[0]);
  });

  test.each([
    [
      'a row that holds updated_at',
      { repo: 'acme/a', status: 'active', updated_at: '2026-11-30T10:00:00.000Z' },
      '#status = :read_status AND #updated_at = :read_updated_at',
      { ':read_status': 'active', ':read_updated_at': '2026-11-30T10:00:00.000Z' },
    ],
    [
      'a row without updated_at',
      { repo: 'acme/a', status: 'removed' },
      '#status = :read_status AND attribute_not_exists(#updated_at)',
      { ':read_status': 'removed' },
    ],
    ['no row', undefined, 'attribute_not_exists(repo)', {}],
  ])('onboardRepo over %s sends its update with a condition on what it read', async (_read, Item, condition, values) => {
    ddbRead.mockResolvedValueOnce({ Item });

    await onboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.ConditionExpression).toBe(condition);
    expect(update.input.ExpressionAttributeNames).toEqual(BASE_NAMES);
    expect(update.input.ExpressionAttributeValues).toEqual({ ...BASE_VALUES, ...values });
  });

  test('onboardRepo stops when the row changed between its read and its write: the one update is refused, and the error says to check the record and run the command again', async () => {
    ddbSend.mockRejectedValue(Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' }));

    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: ['policy'] } })).rejects.toMatchObject({
      name: 'CliError',
      exitCode: 1,
      message: "The record of 'acme/a' changed while this command ran, so the write was refused. Check it with 'bgagent repo show acme/a', then run the command again.",
    });
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('onboardRepo passes on any other failure of the update', async () => {
    const throttled = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
    ddbSend.mockRejectedValue(throttled);

    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a')).rejects.toBe(throttled);
  });

  test('offboardRepo rejects an invalid repo format before any write', async () => {
    await expect(offboardRepo('us-east-1', 'RepoTable', 'not-a-repo'))
      .rejects.toBeInstanceOf(CliError);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('offboardRepo does not read the row first: it sends one update on the condition that the row exists and returns the row as stored', async () => {
    const retired = { repo: 'acme/a', status: 'removed', updated_at: '2026-11-28T00:00:00.000Z', ttl: 1800000000, onboarded_at: '2026-01-01T00:00:00.000Z' };
    ddbSend.mockResolvedValue({ Attributes: retired });

    await expect(offboardRepo('us-east-1', 'RepoTable', 'acme/a')).resolves.toEqual(retired);

    expect(ddbRead).not.toHaveBeenCalled();
    expect(ddbSend).toHaveBeenCalledTimes(1);
    const update = ddbSend.mock.calls[0][0] as UpdateCommand;
    expect(update.input.ConditionExpression).toBe('attribute_exists(repo)');
    expect(update.input.ReturnValues).toBe('ALL_NEW');
  });

  test('offboardRepo removes every setting of the row and no other attribute', async () => {
    await offboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const { UpdateExpression, ExpressionAttributeNames } = (ddbSend.mock.calls[0][0] as UpdateCommand).input;
    const removed = UpdateExpression?.split(' REMOVE ')[1].split(', ').map((placeholder) => ExpressionAttributeNames?.[placeholder]) ?? [];
    expect([...removed].sort()).toEqual([
      'approval_gate_cap', 'build_command', 'cedar_policies', 'cedar_policy_modules', 'compute_type', 'egress_allowlist',
      'github_token_secret_arn', 'lint_command', 'max_budget_usd', 'max_turns', 'mcp_servers', 'memory_token_budget', 'model_id',
      'poll_interval_ms', 'runtime_arn', 'skills', 'system_prompt_overrides',
    ]);
    // A setting that `repo onboard` learns to write has to be removed here as well.
    expect(removed).toEqual(expect.arrayContaining(Object.keys(REPO_SETTINGS)));
  });

  // Shown red: skills removed from SETTING_COLUMNS of cdk/src/constructs/blueprint.ts (seeded locally on 704d9d10, 2026-12-16)
  test("offboardRepo removes the columns that a Blueprint's delete removes", async () => {
    await offboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const { UpdateExpression, ExpressionAttributeNames } = (ddbSend.mock.calls[0][0] as UpdateCommand).input;
    const removed = UpdateExpression?.split(' REMOVE ')[1].split(', ').map((placeholder) => ExpressionAttributeNames?.[placeholder]) ?? [];
    // Each list is checked against the record type of its own package only: a setting that one of the two does not know would stay on a removed record.
    const blueprint = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'cdk', 'src', 'constructs', 'blueprint.ts'), 'utf-8');
    const [, entries = ''] = /const SETTING_COLUMNS = Object\.keys\(\{([^}]*)\}/.exec(blueprint) ?? [];
    const ofBlueprint = [...entries.matchAll(/^\s*(\w+): true,$/gm)].map((match) => match[1]);
    expect([...removed].sort()).toEqual(ofBlueprint.sort());
  });

  test('offboardRepo of a repository without a row throws RepoNotOnboardedError', async () => {
    ddbSend.mockRejectedValue(Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' }));

    await expect(offboardRepo('us-east-1', 'RepoTable', 'acme/a')).rejects.toMatchObject({
      name: 'RepoNotOnboardedError',
      message: "Repository 'acme/a' is not onboarded. Register it with 'bgagent repo onboard acme/a' or a Blueprint.",
    });
  });

  test('offboardRepo passes on any other failure of the update', async () => {
    const throttled = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
    ddbSend.mockRejectedValue(throttled);

    await expect(offboardRepo('us-east-1', 'RepoTable', 'acme/a')).rejects.toBe(throttled);
  });

  describe('stored rules and policy modules that a list given would drop', () => {
    const NO_DESTROY = '// Terraform state is not destroyed.\n@tier("hard")\n@rule_id("no_terraform_destroy")\n'
      + 'forbid (principal, action == Agent::Action::"execute_bash", resource)\nwhen { context.command like "*terraform destroy*" };';
    const ASK_PUBLISH = '@tier("soft")\n@rule_id("ask_before_publish")\n'
      + 'forbid (principal, action == Agent::Action::"execute_bash", resource)\nwhen { context.command like "*npm publish*" };';
    const ASK_DEPLOY = '@tier("soft")\n@rule_id("ask_before_deploy")\n'
      + 'forbid (principal, action == Agent::Action::"execute_bash", resource)\nwhen { context.command like "*cdk deploy*" };';
    const GUARD = 'registry://cedar_policy_module/acme/guard';
    const AUDIT = 'registry://cedar_policy_module/acme/audit';
    const DOCS = 'registry://mcp_server/acme/docs@1.0.0';
    const README = 'registry://skill/acme/readme-helper@1.0.0';

    const storing = (row: Record<string, unknown>): void => {
      ddbRead.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active', ...row } });
    };
    const written = (): Record<string, unknown> | undefined => (ddbSend.mock.calls[0][0] as UpdateCommand).input.ExpressionAttributeValues;

    test('refuses, before any write, a rule file given alone and lists each stored rule it would drop by its first line and its rule id', async () => {
      // The second rule as a Blueprint stores it: with the whitespace of its template literal.
      storing({ cedar_policies: [NO_DESTROY, `\n        ${ASK_PUBLISH}\n      `] });

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: [ASK_DEPLOY] } })).rejects.toMatchObject({
        name: 'CliError',
        message: "This command would drop stored entries of 'acme/a' that are not among those given:\n"
          + '  cedar_policies: // Terraform state is not destroyed. (rule_id: no_terraform_destroy)\n'
          + '  cedar_policies: @tier("soft") (rule_id: ask_before_publish)\n'
          + "Pass them as well to keep them, or add --allow-drop to drop them. 'bgagent repo show acme/a --output json' prints the stored entries in full.",
      });
      expect(ddbSend).not.toHaveBeenCalled();
    });

    test('writes when every stored rule is given again beside a new one', async () => {
      storing({ cedar_policies: [NO_DESTROY, ASK_PUBLISH] });

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: [NO_DESTROY, ASK_PUBLISH, ASK_DEPLOY] } });

      expect(written()?.[':cedar_policies']).toEqual([NO_DESTROY, ASK_PUBLISH, ASK_DEPLOY]);
    });

    test('writes a list that drops stored rules and modules when allowDrop is set', async () => {
      storing({ cedar_policies: [NO_DESTROY, ASK_PUBLISH], cedar_policy_modules: [`${GUARD}@^1.0.0`, `${AUDIT}@1.2.3`] });

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
        set: { cedar_policies: [ASK_DEPLOY], cedar_policy_modules: [`${GUARD}@^1.0.0`] },
        allowDrop: true,
      });

      expect(written()).toMatchObject({ ':cedar_policies': [ASK_DEPLOY], ':cedar_policy_modules': [`${GUARD}@^1.0.0`] });
    });

    test('a rule that differs from a given one only in surrounding whitespace is the same rule', async () => {
      storing({ cedar_policies: [`\n  ${NO_DESTROY}\n`, ASK_PUBLISH] });

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: [NO_DESTROY, `${ASK_PUBLISH}\n`] } });

      expect(ddbSend).toHaveBeenCalledTimes(1);
    });

    test('a policy module whose version constraint moved is the same module', async () => {
      storing({ cedar_policy_modules: [`${GUARD}@^1.0.0`, `${AUDIT}@1.2.3`] });

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policy_modules: [`${AUDIT}@1.2.3`, `${GUARD}@^2.0.0`] } });

      expect(written()?.[':cedar_policy_modules']).toEqual([`${AUDIT}@1.2.3`, `${GUARD}@^2.0.0`]);
    });

    test('refuses, before any write, to drop a policy module whose name is not given and lists it by its ref, after the rules', async () => {
      storing({ cedar_policies: [ASK_PUBLISH], cedar_policy_modules: [`${GUARD}@^1.0.0`, `${AUDIT}@1.2.3`] });

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
        set: { cedar_policies: [ASK_DEPLOY], cedar_policy_modules: [`${GUARD}@^2.0.0`] },
      })).rejects.toMatchObject({
        name: 'CliError',
        message: "This command would drop stored entries of 'acme/a' that are not among those given:\n"
          + '  cedar_policies: @tier("soft") (rule_id: ask_before_publish)\n'
          + `  cedar_policy_modules: ${AUDIT}@1.2.3\n`
          + "Pass them as well to keep them, or add --allow-drop to drop them. 'bgagent repo show acme/a --output json' prints the stored entries in full.",
      });
      expect(ddbSend).not.toHaveBeenCalled();
    });

    test('replaces the MCP servers and the skills without a confirmation, and leaves the lists that are not given', async () => {
      storing({ cedar_policies: [NO_DESTROY], cedar_policy_modules: [`${AUDIT}@1.2.3`], mcp_servers: [DOCS], skills: [README] });

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
        set: { mcp_servers: ['registry://mcp_server/acme/search@1.0.0'], skills: ['registry://skill/acme/changelog@1.0.0'] },
      });

      expect((ddbSend.mock.calls[0][0] as UpdateCommand).input.UpdateExpression).toBe(`${BASE_SET}, #mcp_servers = :mcp_servers, #skills = :skills REMOVE #ttl`);
    });

    test.each([
      [
        'cedar_policies' as const,
        '  cedar_policies: // Terraform state is not destroyed. (rule_id: no_terraform_destroy)\n  cedar_policies: @tier("soft") (rule_id: ask_before_publish)\n',
      ],
      ['cedar_policy_modules' as const, `  cedar_policy_modules: ${GUARD}@^1.0.0\n  cedar_policy_modules: ${AUDIT}@1.2.3\n`],
    ])('refuses, before any write, to unset %s over stored entries and lists every one of them, and none of the other list; with allowDrop it removes the column', async (column, listed) => {
      const row = { cedar_policies: [NO_DESTROY, ASK_PUBLISH], cedar_policy_modules: [`${GUARD}@^1.0.0`, `${AUDIT}@1.2.3`] };
      storing(row);

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { unset: [column] })).rejects.toMatchObject({
        name: 'CliError',
        message: `This command would drop stored entries of 'acme/a' that are not among those given:\n${listed}`
          + "Pass them as well to keep them, or add --allow-drop to drop them. 'bgagent repo show acme/a --output json' prints the stored entries in full.",
      });
      expect(ddbSend).not.toHaveBeenCalled();

      storing(row);
      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { unset: [column], allowDrop: true });

      expect((ddbSend.mock.calls[0][0] as UpdateCommand).input.UpdateExpression).toBe(`${BASE_SET} REMOVE #ttl, #${column}`);
    });

    test.each([
      [
        'the MCP servers and the skills, beside stored rules and policy modules',
        { cedar_policies: [NO_DESTROY], cedar_policy_modules: [`${AUDIT}@1.2.3`], mcp_servers: [DOCS], skills: [README] },
        ['mcp_servers', 'skills'] as const,
      ],
      [
        'a rule list that holds no entry and a list of policy modules that is not stored',
        { cedar_policies: [] },
        ['cedar_policies', 'cedar_policy_modules'] as const,
      ],
    ])('unsets %s without a confirmation', async (_lists, row, unset) => {
      storing(row);

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { unset });

      expect((ddbSend.mock.calls[0][0] as UpdateCommand).input.UpdateExpression)
        .toBe(`${BASE_SET} REMOVE #ttl, ${unset.map((column) => `#${column}`).join(', ')}`);
    });

    test('names each rule id of an entry behind its first line, and none for a rule without one or for a value that is no identifier', async () => {
      storing({
        cedar_policies: [
          'forbid (principal, action, resource);',
          // The second rule id in kebab case, with white space around its parenthesis.
          `${ASK_PUBLISH}\n\n${ASK_DEPLOY.replace('@rule_id("ask_before_deploy")', '@rule_id ( "ask-before-deploy" )')}`,
          '// Releases wait for a person.\n@tier("soft")\n@rule_id("ask before release")\nforbid (principal, action, resource);',
        ],
      });

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: [NO_DESTROY] } })).rejects.toThrow(
        ':\n  cedar_policies: forbid (principal, action, resource);\n'
        + '  cedar_policies: @tier("soft") (rule_id: ask_before_publish, ask-before-deploy)\n'
        + '  cedar_policies: // Releases wait for a person.\nPass them',
      );
    });

    test('refuses to drop the rules of a removed row, which the command would re-activate', async () => {
      storing({ status: 'removed', cedar_policies: [NO_DESTROY] });

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: [ASK_DEPLOY] } }))
        .rejects.toThrow('  cedar_policies: // Terraform state is not destroyed. (rule_id: no_terraform_destroy)\n');
      expect(ddbSend).not.toHaveBeenCalled();
    });

    test('a policy module whose name only begins like a given one is not that module', async () => {
      storing({ cedar_policy_modules: [`${GUARD}@^1.0.0`] });

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policy_modules: [`${GUARD}-strict@^1.0.0`] } }))
        .rejects.toThrow(`  cedar_policy_modules: ${GUARD}@^1.0.0\n`);
      expect(ddbSend).not.toHaveBeenCalled();
    });

    test('a rule given with CRLF line ends is the stored rule with LF line ends', async () => {
      storing({ cedar_policies: [NO_DESTROY] });

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: [NO_DESTROY.replace(/\n/g, '\r\n')] } });

      expect(ddbSend).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['one string, which is no list of rules', NO_DESTROY, [ASK_DEPLOY]],
      ['a list with an entry that is no string, beside a rule that is given again', [7, NO_DESTROY], [NO_DESTROY]],
    ])('writes over stored cedar_policies that are %s', async (_shape, stored, given) => {
      storing({ cedar_policies: stored });

      await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: given } });

      expect(written()?.[':cedar_policies']).toEqual(given);
    });

    test.each([
      ['a list that also holds an entry that is no string', [7, NO_DESTROY, ASK_PUBLISH]],
      // A task is given the entries of a string set as it is given those of a list.
      ['a string set', new Set([NO_DESTROY, ASK_PUBLISH])],
    ])('lists the rules of %s that are not among those given', async (_shape, stored) => {
      storing({ cedar_policies: stored });

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', { set: { cedar_policies: [ASK_PUBLISH] } }))
        .rejects.toThrow(':\n  cedar_policies: // Terraform state is not destroyed. (rule_id: no_terraform_destroy)\nPass them');
      expect(ddbSend).not.toHaveBeenCalled();
    });

    test('lists a stored entry on one line, without its control characters', async () => {
      // An escape sequence and a tab in the first line of a rule with CRLF line ends, and a line break inside a stored ref.
      const escape = String.fromCharCode(27);
      storing({
        cedar_policies: [`// Nothing under prod/${escape}[2K is\twritten.\r\n${NO_DESTROY.replace(/\n/g, '\r\n')}`],
        cedar_policy_modules: [`${AUDIT}\n@1.2.3`],
      });

      await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
        set: { cedar_policies: [ASK_DEPLOY], cedar_policy_modules: [`${GUARD}@^1.0.0`] },
      })).rejects.toThrow(
        ':\n  cedar_policies: // Nothing under prod/[2K iswritten. (rule_id: no_terraform_destroy)\n'
        + `  cedar_policy_modules: ${AUDIT}@1.2.3\nPass them`,
      );
    });
  });
});
