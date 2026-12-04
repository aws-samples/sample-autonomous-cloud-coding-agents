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

const mockSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
}));

jest.mock('../../../src/handlers/shared/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

process.env.REPO_TABLE_NAME = 'RepoConfig';

import { loadRepoConfig, lookupRepo } from '../../../src/handlers/shared/repo-config';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('lookupRepo', () => {
  test('onboarded is true for active repos', async () => {
    mockSend.mockResolvedValueOnce({ Item: { status: 'active' } });
    const result = await lookupRepo('org/repo');
    expect(result.onboarded).toBe(true);
  });

  test('onboarded is false for missing repos', async () => {
    mockSend.mockResolvedValueOnce({ Item: undefined });
    const result = await lookupRepo('org/missing');
    expect(result.onboarded).toBe(false);
  });

  test('onboarded is false for removed repos', async () => {
    mockSend.mockResolvedValueOnce({ Item: { status: 'removed' } });
    const result = await lookupRepo('org/removed');
    expect(result.onboarded).toBe(false);
  });

  test('onboarded is true when REPO_TABLE_NAME is not set', async () => {
    const original = process.env.REPO_TABLE_NAME;
    delete process.env.REPO_TABLE_NAME;
    try {
      const result = await lookupRepo('org/any');
      expect(result.onboarded).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      process.env.REPO_TABLE_NAME = original;
    }
  });

  test.each([undefined, ''])('inside a Lambda function, rejects without a read when REPO_TABLE_NAME is %p', async (tableName) => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, AWS_LAMBDA_FUNCTION_NAME: 'orchestrator', REPO_TABLE_NAME: tableName });
    try {
      await expect(lookupRepo('org/any')).rejects.toThrow("Unable to look up repo config for 'org/any': the repo table is not configured");
      expect(mockSend).not.toHaveBeenCalled();
      expect(jest.requireMock('../../../src/handlers/shared/logger').logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ metric_type: 'admission_misconfiguration' }));
    } finally {
      env.restore();
    }
  });

  test('throws on DynamoDB error', async () => {
    mockSend.mockRejectedValueOnce(new Error('DynamoDB throttle'));
    await expect(lookupRepo('org/repo')).rejects.toThrow(
      "Unable to look up repo config for 'org/repo'",
    );
  });
});

describe('loadRepoConfig', () => {
  test('returns full config for existing repos', async () => {
    const config = {
      repo: 'org/repo',
      status: 'active',
      onboarded_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
      compute_type: 'agentcore',
      runtime_arn: 'arn:aws:bedrock-agentcore:us-east-1:123:runtime/custom',
      model_id: 'anthropic.claude-sonnet-4-6',
      max_turns: 50,
      poll_interval_ms: 15000,
    };
    mockSend.mockResolvedValueOnce({ Item: config });

    const result = await loadRepoConfig('org/repo');
    expect(result).toEqual(config);
  });

  test('returns null for missing repos', async () => {
    mockSend.mockResolvedValueOnce({ Item: undefined });
    const result = await loadRepoConfig('org/missing');
    expect(result).toBeNull();
  });

  test('returns null for removed repos', async () => {
    mockSend.mockResolvedValueOnce({
      Item: {
        repo: 'org/removed',
        status: 'removed',
        onboarded_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-06-01T00:00:00Z',
      },
    });
    const result = await loadRepoConfig('org/removed');
    expect(result).toBeNull();
  });

  test('returns null when REPO_TABLE_NAME is not set', async () => {
    const original = process.env.REPO_TABLE_NAME;
    delete process.env.REPO_TABLE_NAME;
    try {
      const result = await loadRepoConfig('org/any');
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      process.env.REPO_TABLE_NAME = original;
    }
  });

  test('returns cedar_policies when present in config', async () => {
    const policies = ['forbid (principal, action, resource) when { resource == Agent::Tool::"Bash" };'];
    const config = {
      repo: 'org/repo',
      status: 'active',
      onboarded_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
      cedar_policies: policies,
    };
    mockSend.mockResolvedValueOnce({ Item: config });

    const result = await loadRepoConfig('org/repo');
    expect(result?.cedar_policies).toEqual(policies);
  });

  // Chunk 7b — approval_gate_cap is surfaced when present
  test('returns approval_gate_cap when present in config', async () => {
    const config = {
      repo: 'org/repo',
      status: 'active',
      onboarded_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
      approval_gate_cap: 200,
    };
    mockSend.mockResolvedValueOnce({ Item: config });

    const result = await loadRepoConfig('org/repo');
    expect(result?.approval_gate_cap).toBe(200);
  });

  test('returns undefined approval_gate_cap when absent (legacy blueprint)', async () => {
    const config = {
      repo: 'org/repo',
      status: 'active',
      onboarded_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    };
    mockSend.mockResolvedValueOnce({ Item: config });

    const result = await loadRepoConfig('org/repo');
    expect(result?.approval_gate_cap).toBeUndefined();
  });

  test('throws on DynamoDB error', async () => {
    mockSend.mockRejectedValueOnce(new Error('AccessDeniedException'));
    await expect(loadRepoConfig('org/repo')).rejects.toThrow(
      "Unable to look up repo config for 'org/repo'",
    );
  });
});
