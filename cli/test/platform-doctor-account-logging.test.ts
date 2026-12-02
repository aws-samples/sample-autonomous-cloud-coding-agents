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

// Scope: how doctor turns the account-level logging reads into verdicts (#1085). The reads
// themselves are tested in account-logging.test.ts; only the mapping to pass/warn is pinned here.

const stackOutputsMock = jest.fn();
jest.mock('../src/stack-outputs', () => ({
  getStackOutputs: (...args: unknown[]) => stackOutputsMock(...args),
}));
jest.mock('../src/dynamo-clients', () => ({
  documentClient: () => ({ send: jest.fn().mockResolvedValue({ Items: [] }) }),
}));
jest.mock('@aws-sdk/client-bedrock', () => ({
  BedrockClient: jest.fn(() => ({ send: jest.fn().mockResolvedValue({}) })),
  GetFoundationModelCommand: jest.fn(),
  GetInferenceProfileCommand: jest.fn(),
}));

import type { AccountLoggingState } from '../src/account-logging';
import { runPlatformDoctor, type DoctorCheckResult } from '../src/platform-doctor';

const REGION = 'us-east-1';
const STACK = 'backgroundagent-dev';
const GROUP = '/aws/bedrock/model-invocation-logs/';
const ROLE = 'arn:aws:iam::123456789012:role/CloudWatchRole';

const bedrockOk = (value: Record<string, unknown>) => ({ ok: true as const, value: { configured: true, ...value } });

async function doctor(
  state: Partial<AccountLoggingState> | Error,
  outputs: Record<string, string> = {},
): Promise<{ bedrock: DoctorCheckResult; apiGateway: DoctorCheckResult }> {
  stackOutputsMock.mockResolvedValue(outputs);
  const accountLogging = state instanceof Error
    ? jest.fn().mockRejectedValue(state)
    : jest.fn().mockResolvedValue({
      region: REGION,
      bedrock: bedrockOk({ logGroupName: `${GROUP}${STACK}`, stackName: STACK, logGroupExists: true, stackExists: true }),
      apiGateway: { ok: true, value: { roleArn: ROLE, stackName: STACK, stackExists: true } },
      ...state,
    });
  const checks = await runPlatformDoctor({ region: REGION, stackName: STACK, accountLogging });
  const find = (id: string) => {
    const check = checks.find(c => c.id === id);
    if (!check) throw new Error(`doctor reports no ${id} check`);
    return check;
  };
  return { bedrock: find('bedrock_invocation_logging'), apiGateway: find('apigateway_account_role') };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('doctor verdict for Bedrock model invocation logging', () => {
  test('passes and names this deployment when it owns a delivering configuration', async () => {
    const { bedrock } = await doctor({});
    expect(bedrock.status).toBe('pass');
    expect(bedrock.detail).toContain('This deployment owns it');
  });

  test('passes and names another live deployment that owns it', async () => {
    const { bedrock } = await doctor(
      { bedrock: bedrockOk({ logGroupName: `${GROUP}other`, stackName: 'other', logGroupExists: true, stackExists: true }) },
      { AccountLoggingOwner: 'false' },
    );
    expect(bedrock.status).toBe('pass');
    expect(bedrock.detail).toContain('Deployment other owns it');
  });

  test('says an owner-configured deployment lost the setting to another', async () => {
    const { bedrock } = await doctor(
      { bedrock: bedrockOk({ logGroupName: `${GROUP}other`, stackName: 'other', logGroupExists: true, stackExists: true }) },
    );
    expect(bedrock.status).toBe('pass');
    expect(bedrock.detail).toContain('taken over by other');
  });

  test('warns when the configuration points at a log group that does not exist', async () => {
    const { bedrock } = await doctor({
      bedrock: bedrockOk({ logGroupName: `${GROUP}gone`, stackName: 'gone', logGroupExists: false, stackExists: false }),
    });
    expect(bedrock.status).toBe('warn');
    expect(bedrock.detail).toContain('does not exist');
    expect(bedrock.detail).toContain('gone');
  });

  test('warns when the owning stack no longer exists although its log group does', async () => {
    const { bedrock } = await doctor({
      bedrock: bedrockOk({ logGroupName: `${GROUP}gone`, stackName: 'gone', logGroupExists: true, stackExists: false }),
    });
    expect(bedrock.status).toBe('warn');
    expect(bedrock.detail).toContain('no longer exists');
  });

  test('warns when no deployment owns it because the log group is not an ABCA one', async () => {
    const { bedrock } = await doctor({ bedrock: bedrockOk({ logGroupName: '/custom/logs', logGroupExists: true }) });
    expect(bedrock.status).toBe('warn');
    expect(bedrock.detail).toContain('no deployment owns it');
  });

  test('warns that cost attribution has no input when logging is not configured', async () => {
    const { bedrock } = await doctor({ bedrock: { ok: true, value: { configured: false } } });
    expect(bedrock.status).toBe('warn');
    expect(bedrock.detail).toContain('cost attribution');
  });

  test('warns, without a verdict on the owner, when the read could not complete', async () => {
    const { bedrock } = await doctor({ bedrock: { ok: false, reason: 'AccessDeniedException: not authorized' } });
    expect(bedrock.status).toBe('warn');
    expect(bedrock.detail).toContain('owner is unknown');
  });

  test('warns on both checks when the whole read throws', async () => {
    const { bedrock, apiGateway } = await doctor(new Error('offline'));
    expect([bedrock.status, apiGateway.status]).toEqual(['warn', 'warn']);
  });
});

describe('doctor verdict for the API Gateway CloudWatch role', () => {
  test('passes when a live deployment owns the role', async () => {
    const { apiGateway } = await doctor({});
    expect(apiGateway.status).toBe('pass');
    expect(apiGateway.detail).toContain('This deployment owns');
  });

  test('warns when the account has no role', async () => {
    const { apiGateway } = await doctor({ apiGateway: { ok: true, value: {} } });
    expect(apiGateway.status).toBe('warn');
    expect(apiGateway.detail).toContain('No CloudWatch role');
  });

  test('warns when the role belongs to a deleted deployment', async () => {
    const { apiGateway } = await doctor({
      apiGateway: { ok: true, value: { roleArn: ROLE, stackName: 'gone', stackExists: false } },
    });
    expect(apiGateway.status).toBe('warn');
    expect(apiGateway.detail).toContain('no longer exists');
  });

  test('warns when the role is not one an ABCA deployment created', async () => {
    const { apiGateway } = await doctor({ apiGateway: { ok: true, value: { roleArn: ROLE } } });
    expect(apiGateway.status).toBe('warn');
    expect(apiGateway.detail).toContain('no deployment owns it');
  });

  test('warns, naming the lookup error, when the role owner could not be verified', async () => {
    const { apiGateway } = await doctor({
      apiGateway: { ok: true, value: { roleArn: ROLE, ownerUnverified: 'AccessDenied: no' } },
    });
    expect(apiGateway.status).toBe('warn');
    expect(apiGateway.detail).toContain('is unknown: AccessDenied: no');
    expect(apiGateway.detail).not.toContain('no deployment owns it');
  });

  test('warns when the read could not complete', async () => {
    const { apiGateway } = await doctor({ apiGateway: { ok: false, reason: 'AccessDeniedException: no' } });
    expect(apiGateway.status).toBe('warn');
    expect(apiGateway.detail).toContain('owner is unknown');
  });
});
