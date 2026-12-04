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
import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { CliError } from '../../src/errors';
import { RepoNotOnboardedError } from '../../src/repo-lookup';
import { onboardRepo, offboardRepo, REMOVED_REPO_TTL_DAYS } from '../../src/repo-onboard';

const ddbSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({ send: ddbSend })),
    },
  };
});

jest.mock('../../src/repo-lookup', () => {
  const actual = jest.requireActual('../../src/repo-lookup');
  return {
    ...actual,
    loadRepoConfig: jest.fn(async () => ({
      repo: 'acme/a',
      status: 'active',
      onboarded_at: '2026-01-01T00:00:00Z',
    })),
  };
});

describe('repo onboard/offboard', () => {
  beforeEach(() => {
    ddbSend.mockReset();
    ddbSend.mockResolvedValue({});
  });

  test('onboardRepo writes active PutItem', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      computeType: 'agentcore',
      modelId: 'anthropic.claude-sonnet-4-6',
    });

    const put = ddbSend.mock.calls[0][0] as PutCommand;
    expect(put.input.TableName).toBe('RepoTable');
    expect(put.input.Item?.repo).toBe('acme/a');
    expect(put.input.Item?.status).toBe('active');
    expect(put.input.Item?.compute_type).toBe('agentcore');
  });

  test('onboardRepo probes when an existing repo is switched to lambda-microvm', async () => {
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as {
      loadRepoConfig: jest.Mock;
    };
    loadRepoConfig.mockResolvedValueOnce({
      repo: 'acme/a',
      status: 'active',
      compute_type: 'agentcore',
    });
    const microvmSend = jest.fn().mockResolvedValue({ images: [] });

    await onboardRepo(
      'us-east-1',
      'RepoTable',
      'acme/a',
      { computeType: 'lambda-microvm' },
      { lambdaMicrovmClientFactory: () => ({ send: microvmSend }) },
    );

    expect(microvmSend).toHaveBeenCalledTimes(1);
    const put = ddbSend.mock.calls[0][0] as PutCommand;
    expect(put.input.Item?.compute_type).toBe('lambda-microvm');
  });

  test('onboardRepo probes when reactivating an existing lambda-microvm repo without a flag', async () => {
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as {
      loadRepoConfig: jest.Mock;
    };
    loadRepoConfig.mockResolvedValueOnce({
      repo: 'acme/a',
      status: 'removed',
      compute_type: 'lambda-microvm',
    });
    const microvmSend = jest.fn().mockResolvedValue({ images: [] });

    await onboardRepo(
      'us-east-1',
      'RepoTable',
      'acme/a',
      {},
      { lambdaMicrovmClientFactory: () => ({ send: microvmSend }) },
    );

    expect(microvmSend).toHaveBeenCalledTimes(1);
    const put = ddbSend.mock.calls[0][0] as PutCommand;
    expect(put.input.Item?.compute_type).toBe('lambda-microvm');
  });

  test('onboardRepo rejects lambda-microvm when its availability probe fails', async () => {
    const microvmSend = jest.fn().mockRejectedValue(
      Object.assign(new Error('unknown service'), { name: 'UnrecognizedClientException' }),
    );

    await expect(onboardRepo(
      'eu-central-1',
      'RepoTable',
      'acme/a',
      { computeType: 'lambda-microvm' },
      { lambdaMicrovmClientFactory: () => ({ send: microvmSend }) },
    )).rejects.toThrow(
      'Launch regions: us-east-1, us-east-2, us-west-2, eu-west-1, ap-northeast-1. '
      + 'Use --compute-type agentcore or --compute-type ecs',
    );

    expect(ddbSend).not.toHaveBeenCalled();
  });

  test.each(['lambda-microvm', 'lambda-microvm,ecs'])('inherits %s and probes availability without persisting a default pin', async computeTypes => {
    const send = jest.fn().mockResolvedValue({ images: [] });
    const config = await onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      deployment: {
        stackName: 'test',
        computeTypes,
        computeSubstrate: computeTypes,
        computeDeploymentMode: computeTypes.includes(',') ? 'additive' : 'exclusive',
      },
    }, { lambdaMicrovmClientFactory: () => ({ send }) });
    expect(send).toHaveBeenCalledTimes(1);
    expect(config.compute_type).toBeUndefined();
  });

  test('rejects an AgentCore pin when the additive deployment omits AgentCore', async () => {
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as { loadRepoConfig: jest.Mock };
    loadRepoConfig.mockResolvedValueOnce({ repo: 'acme/a', status: 'active', compute_type: 'agentcore' });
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
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as { loadRepoConfig: jest.Mock };
    loadRepoConfig.mockResolvedValueOnce({ repo: 'acme/a', status: 'active', compute_type: 'lambda-microvm' });
    const send = jest.fn();
    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a', {
      deployment: { stackName: 'test', computeSubstrate: 'ecs', computeDeploymentMode: 'exclusive' },
    }, { lambdaMicrovmClientFactory: () => ({ send }) })).rejects.toThrow(/deploys only 'ecs'/);
    expect(send).not.toHaveBeenCalled();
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

  test('onboardRepo preserves existing optional fields', async () => {
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as {
      loadRepoConfig: jest.Mock;
    };
    loadRepoConfig.mockResolvedValueOnce({
      repo: 'acme/a',
      status: 'removed',
      onboarded_at: '2025-01-01T00:00:00Z',
      compute_type: 'agentcore',
      runtime_arn: 'arn:runtime',
      model_id: 'model',
      max_turns: 50,
      github_token_secret_arn: 'arn:secret',
      poll_interval_ms: 1000,
      system_prompt_overrides: 'custom',
      egress_allowlist: ['example.com'],
      cedar_policies: ['policy'],
      approval_gate_cap: 10,
      max_budget_usd: 5,
      memory_token_budget: 4000,
      build_command: 'npm run build',
      lint_command: 'npm run lint',
      mcp_servers: ['registry://mcp/one'],
      skills: ['registry://skill/one'],
      cedar_policy_modules: ['registry://cedar/one'],
    });

    await onboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const put = ddbSend.mock.calls[0][0] as PutCommand;
    expect(put.input.Item?.onboarded_at).toBe('2025-01-01T00:00:00Z');
    expect(put.input.Item?.cedar_policies).toEqual(['policy']);
    // Blueprint-only settings have no flag here: a re-onboard must not drop them.
    expect(put.input.Item).toMatchObject({ approval_gate_cap: 10, max_budget_usd: 5, memory_token_budget: 4000 });
    expect(put.input.Item).toMatchObject({
      build_command: 'npm run build',
      lint_command: 'npm run lint',
      mcp_servers: ['registry://mcp/one'],
      skills: ['registry://skill/one'],
      cedar_policy_modules: ['registry://cedar/one'],
    });
  });

  test('onboardRepo writes no Blueprint-only setting the existing row does not have', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const put = ddbSend.mock.calls[0][0] as PutCommand;
    for (const key of ['approval_gate_cap', 'max_budget_usd', 'memory_token_budget', 'build_command', 'lint_command',
      'mcp_servers', 'skills', 'cedar_policy_modules']) {
      expect(put.input.Item).not.toHaveProperty(key);
    }
  });

  test('every setting the Blueprint writes survives a re-onboard, with or without a flag', async () => {
    // Guard against the next Blueprint field: read the keys from the CDK source, so a new
    // `item.<key> = ...` line that onboard does not carry fails here instead of in production.
    const blueprint = fs.readFileSync(
      path.resolve(__dirname, '../../../cdk/src/constructs/blueprint.ts'), 'utf8',
    );
    const keys = [...blueprint.matchAll(/\bitem\.(\w+) = /g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(10);

    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as {
      loadRepoConfig: jest.Mock;
    };
    const stored = Object.fromEntries(keys.map((key) => [key, `stored-${key}`]));
    loadRepoConfig.mockResolvedValueOnce({ repo: 'acme/a', status: 'active', onboarded_at: '2025-01-01T00:00:00Z', ...stored });

    await onboardRepo('us-east-1', 'RepoTable', 'acme/a');
    let put = ddbSend.mock.calls[0][0] as PutCommand;
    for (const key of keys) {
      expect(put.input.Item?.[key]).toBe(`stored-${key}`);
    }

    // The same re-onboard with --model: the flag wins, and every stored setting still survives.
    loadRepoConfig.mockResolvedValueOnce({ repo: 'acme/a', status: 'active', onboarded_at: '2025-01-01T00:00:00Z', ...stored });
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { modelId: 'new-model' });
    put = ddbSend.mock.calls[1][0] as PutCommand;
    expect(put.input.Item?.model_id).toBe('new-model');
    for (const key of keys.filter((k) => k !== 'model_id')) {
      expect(put.input.Item?.[key]).toBe(`stored-${key}`);
    }
  });

  test('onboardRepo over a removed row does not carry its ttl back, so the reactivated row is not deleted', async () => {
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as {
      loadRepoConfig: jest.Mock;
    };
    loadRepoConfig.mockResolvedValueOnce({
      repo: 'acme/a',
      status: 'removed',
      onboarded_at: '2025-01-01T00:00:00Z',
      ttl: 123,
    });

    await onboardRepo('us-east-1', 'RepoTable', 'acme/a');

    const put = ddbSend.mock.calls[0][0] as PutCommand;
    expect(put.input.Item?.status).toBe('active');
    expect(put.input.Item).not.toHaveProperty('ttl');
  });

  test('onboardRepo persists --poll-interval override', async () => {
    await onboardRepo('us-east-1', 'RepoTable', 'acme/a', { pollIntervalMs: 12345 });

    const put = ddbSend.mock.calls[0][0] as PutCommand;
    expect(put.input.Item?.poll_interval_ms).toBe(12345);
  });

  test('onboardRepo treats a missing row as a fresh onboard', async () => {
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as {
      loadRepoConfig: jest.Mock;
    };
    loadRepoConfig.mockRejectedValueOnce(new RepoNotOnboardedError('acme/a'));

    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a')).resolves.toBeDefined();
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('onboardRepo re-throws non-not-found load errors instead of wiping overrides', async () => {
    const { loadRepoConfig } = jest.requireMock('../../src/repo-lookup') as {
      loadRepoConfig: jest.Mock;
    };
    loadRepoConfig.mockRejectedValueOnce(
      Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }),
    );

    await expect(onboardRepo('us-east-1', 'RepoTable', 'acme/a')).rejects.toThrow('throttled');
    // Must NOT have written a defaults-only row over the existing config.
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('offboardRepo rejects an invalid repo format before any write', async () => {
    await expect(offboardRepo('us-east-1', 'RepoTable', 'not-a-repo'))
      .rejects.toBeInstanceOf(CliError);
    expect(ddbSend).not.toHaveBeenCalled();
  });
});
