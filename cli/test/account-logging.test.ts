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

const bedrockSend = jest.fn();
const apiGatewaySend = jest.fn();
const cfnSend = jest.fn();
const logsSend = jest.fn();

jest.mock('@aws-sdk/client-bedrock', () => ({
  BedrockClient: jest.fn(() => ({ send: (...args: unknown[]) => bedrockSend(...args) })),
  GetModelInvocationLoggingConfigurationCommand: jest.fn((input: unknown) => ({ _type: 'GetLogging', input })),
}));
jest.mock('@aws-sdk/client-api-gateway', () => ({
  APIGatewayClient: jest.fn(() => ({ send: (...args: unknown[]) => apiGatewaySend(...args) })),
  GetAccountCommand: jest.fn((input: unknown) => ({ _type: 'GetAccount', input })),
}));
jest.mock('@aws-sdk/client-cloudformation', () => ({
  CloudFormationClient: jest.fn(() => ({ send: (...args: unknown[]) => cfnSend(...args) })),
  DescribeStacksCommand: jest.fn((input: unknown) => ({ _type: 'DescribeStacks', input })),
  DescribeStackResourcesCommand: jest.fn((input: unknown) => ({ _type: 'DescribeStackResources', input })),
}));
jest.mock('@aws-sdk/client-cloudwatch-logs', () => ({
  CloudWatchLogsClient: jest.fn(() => ({ send: (...args: unknown[]) => logsSend(...args) })),
  DescribeLogGroupsCommand: jest.fn((input: unknown) => ({ _type: 'DescribeLogGroups', input })),
}));

import {
  accountLoggingUnknown,
  describeApiGatewayOwner,
  describeBedrockOwner,
  MODEL_INVOCATION_LOG_GROUP_PREFIX,
  otherLiveOwner,
  readAccountLogging,
  type AccountLoggingState,
} from '../src/account-logging';

const ACCOUNT = '123456789012';
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/backgroundagent-dev-TaskApiCloudWatchRole1A2B3C4D-AbCdEf`;
const stackArn = (name: string) => `arn:aws:cloudformation:us-east-1:${ACCOUNT}:stack/${name}/11111111-2222-3333-4444-5555555555ab`;

function missingStack(name: string): Error {
  return Object.assign(new Error(`Stack with id ${name} does not exist`), { name: 'ValidationError' });
}

/** Stacks that exist, by name; DescribeStacks of any other name is CloudFormation's "does not exist". */
function stacks(live: Record<string, { rootId?: string }>) {
  cfnSend.mockImplementation(async (command: { _type: string; input: Record<string, string> }) => {
    if (command._type === 'DescribeStacks') {
      const name = command.input.StackName.startsWith('arn:') ? /stack\/([^/]+)\//.exec(command.input.StackName)![1] : command.input.StackName;
      if (!live[name]) throw missingStack(name);
      return { Stacks: [{ StackName: name, StackId: stackArn(name), StackStatus: 'CREATE_COMPLETE', RootId: live[name].rootId }] };
    }
    throw new Error(`unexpected ${command._type}`);
  });
}

beforeEach(() => {
  for (const send of [bedrockSend, apiGatewaySend, cfnSend, logsSend]) send.mockReset();
  logsSend.mockResolvedValue({ logGroups: [] });
  apiGatewaySend.mockResolvedValue({});
  bedrockSend.mockResolvedValue({});
});

describe('readAccountLogging: Bedrock model invocation logging', () => {
  test('names the deployment from the log group and checks both the group and the stack', async () => {
    const logGroupName = `${MODEL_INVOCATION_LOG_GROUP_PREFIX}backgroundagent-dev`;
    bedrockSend.mockResolvedValue({ loggingConfig: { cloudWatchConfig: { logGroupName, roleArn: 'arn:role' } } });
    logsSend.mockResolvedValue({ logGroups: [{ logGroupName: `${logGroupName}-other` }, { logGroupName }] });
    stacks({ 'backgroundagent-dev': {} });

    const { bedrock } = await readAccountLogging('us-east-1');

    expect(bedrock).toEqual({
      ok: true,
      value: { configured: true, logGroupName, roleArn: 'arn:role', stackName: 'backgroundagent-dev', logGroupExists: true, stackExists: true },
    });
  });

  test('requires the log group name to match exactly, not by prefix', async () => {
    const logGroupName = `${MODEL_INVOCATION_LOG_GROUP_PREFIX}backgroundagent`;
    bedrockSend.mockResolvedValue({ loggingConfig: { cloudWatchConfig: { logGroupName } } });
    logsSend.mockResolvedValue({ logGroups: [{ logGroupName: `${logGroupName}-dev` }] });
    stacks({});

    const { bedrock } = await readAccountLogging('us-east-1');

    expect(bedrock.ok && bedrock.value).toMatchObject({ logGroupExists: false, stackExists: false, stackName: 'backgroundagent' });
  });

  test('reports a stack that no longer exists', async () => {
    const logGroupName = `${MODEL_INVOCATION_LOG_GROUP_PREFIX}retired`;
    bedrockSend.mockResolvedValue({ loggingConfig: { cloudWatchConfig: { logGroupName } } });
    stacks({});

    const { bedrock } = await readAccountLogging('us-east-1');

    expect(bedrock.ok && bedrock.value.stackExists).toBe(false);
  });

  test('leaves the stack unnamed when the log group does not follow the convention', async () => {
    bedrockSend.mockResolvedValue({ loggingConfig: { cloudWatchConfig: { logGroupName: '/custom/group' } } });
    stacks({});

    const { bedrock } = await readAccountLogging('us-east-1');

    expect(bedrock.ok && bedrock.value).toMatchObject({ configured: true, stackName: undefined, stackExists: undefined });
  });

  test('is not configured without a CloudWatch destination', async () => {
    bedrockSend.mockResolvedValue({ loggingConfig: { textDataDeliveryEnabled: true } });

    const { bedrock } = await readAccountLogging('us-east-1');

    expect(bedrock).toEqual({ ok: true, value: { configured: false } });
  });

  test('keeps the failure as the reason when the read is denied', async () => {
    bedrockSend.mockRejectedValue(Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }));

    const { bedrock } = await readAccountLogging('us-east-1');

    expect(bedrock).toEqual({ ok: false, reason: 'AccessDeniedException: not authorized' });
  });

  test('does not claim a stack is missing when CloudFormation cannot answer', async () => {
    bedrockSend.mockResolvedValue({ loggingConfig: { cloudWatchConfig: { logGroupName: `${MODEL_INVOCATION_LOG_GROUP_PREFIX}x` } } });
    cfnSend.mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }));
    logsSend.mockRejectedValue(new Error('denied'));

    const { bedrock } = await readAccountLogging('us-east-1');

    expect(bedrock.ok && bedrock.value).toMatchObject({ stackExists: undefined, logGroupExists: undefined });
  });
});

describe('readAccountLogging: API Gateway CloudWatch role', () => {
  test('names the live deployment that holds the role, and the root of a nested stack', async () => {
    apiGatewaySend.mockResolvedValue({ cloudwatchRoleArn: ROLE_ARN });
    cfnSend.mockImplementation(async (command: { _type: string; input: Record<string, string> }) => {
      if (command._type === 'DescribeStackResources') {
        expect(command.input.PhysicalResourceId).toBe('backgroundagent-dev-TaskApiCloudWatchRole1A2B3C4D-AbCdEf');
        return { StackResources: [{ StackId: stackArn('backgroundagent-dev-RegistryApiNestedStack-ABC') }] };
      }
      return { Stacks: [{ StackId: stackArn('nested'), RootId: stackArn('backgroundagent-dev') }] };
    });

    const { apiGateway } = await readAccountLogging('us-east-1');

    expect(apiGateway).toEqual({ ok: true, value: { roleArn: ROLE_ARN, stackName: 'backgroundagent-dev', stackExists: true } });
  });

  test('infers the deployment from the role name once its stack is gone', async () => {
    apiGatewaySend.mockResolvedValue({ cloudwatchRoleArn: ROLE_ARN });
    cfnSend.mockRejectedValue(missingStack('role'));

    const { apiGateway } = await readAccountLogging('us-east-1');

    expect(apiGateway).toEqual({ ok: true, value: { roleArn: ROLE_ARN, stackName: 'backgroundagent-dev', stackExists: false } });
  });

  test('infers the deployment of a registry role from the nested stack name', async () => {
    const roleArn = `arn:aws:iam::${ACCOUNT}:role/retired-RegistryApiNestedStackRegistryApiNestedStackResou-ApiCloudWatchRole-X`;
    apiGatewaySend.mockResolvedValue({ cloudwatchRoleArn: roleArn });
    cfnSend.mockRejectedValue(missingStack('role'));

    const { apiGateway } = await readAccountLogging('us-east-1');

    expect(apiGateway.ok && apiGateway.value).toMatchObject({ stackName: 'retired', stackExists: false });
  });

  test('names no deployment for a role ABCA did not create', async () => {
    apiGatewaySend.mockResolvedValue({ cloudwatchRoleArn: `arn:aws:iam::${ACCOUNT}:role/MyGatewayRole` });
    cfnSend.mockRejectedValue(missingStack('role'));

    const { apiGateway } = await readAccountLogging('us-east-1');

    expect(apiGateway.ok && apiGateway.value.stackName).toBeUndefined();
  });

  test('reports the owner as unverified when the stack lookup is denied', async () => {
    apiGatewaySend.mockResolvedValue({ cloudwatchRoleArn: ROLE_ARN });
    cfnSend.mockRejectedValue(Object.assign(new Error('not allowed'), { name: 'AccessDenied' }));

    const { apiGateway } = await readAccountLogging('us-east-1');

    expect(apiGateway).toEqual({ ok: true, value: { roleArn: ROLE_ARN, ownerUnverified: 'AccessDenied: not allowed' } });
    expect(describeApiGatewayOwner(apiGateway)).toContain('owner unknown: AccessDenied');
  });

  test('reports the owner as unverified when only the root stack lookup fails', async () => {
    apiGatewaySend.mockResolvedValue({ cloudwatchRoleArn: ROLE_ARN });
    cfnSend.mockImplementation(async (command: { _type: string }) => {
      if (command._type === 'DescribeStackResources') return { StackResources: [{ StackId: stackArn('backgroundagent-dev') }] };
      throw Object.assign(new Error('slow down'), { name: 'Throttling' });
    });

    const { apiGateway } = await readAccountLogging('us-east-1');

    expect(apiGateway.ok && apiGateway.value.ownerUnverified).toBe('Throttling: slow down');
    expect(apiGateway.ok && apiGateway.value.stackName).toBeUndefined();
  });

  test('reports an account without a role', async () => {
    const { apiGateway } = await readAccountLogging('us-east-1');
    expect(apiGateway).toEqual({ ok: true, value: {} });
  });

  test('keeps the failure as the reason when the read is denied', async () => {
    apiGatewaySend.mockRejectedValue(Object.assign(new Error('no'), { name: 'AccessDeniedException' }));
    const { apiGateway } = await readAccountLogging('us-east-1');
    expect(apiGateway).toEqual({ ok: false, reason: 'AccessDeniedException: no' });
  });
});

describe('accountLoggingUnknown', () => {
  const ok = { ok: true as const, value: { configured: false } };
  const gw = { ok: true as const, value: {} };
  test('is undefined when both settings are known', () => {
    expect(accountLoggingUnknown({ region: 'r', bedrock: ok, apiGateway: gw })).toBeUndefined();
  });
  test('names a failed read, an unverified role owner and an unchecked stack', () => {
    expect(accountLoggingUnknown({ region: 'r', bedrock: { ok: false, reason: 'denied' }, apiGateway: gw })).toContain('denied');
    expect(accountLoggingUnknown({ region: 'r', bedrock: ok, apiGateway: { ok: false, reason: 'slow' } })).toContain('slow');
    expect(accountLoggingUnknown({ region: 'r', bedrock: ok, apiGateway: { ok: true, value: { ownerUnverified: 'x' } } })).toContain('x');
    expect(accountLoggingUnknown({
      region: 'r', apiGateway: gw, bedrock: { ok: true, value: { configured: true, stackName: 'a' } },
    })).toContain('whether a exists');
  });
});

describe('otherLiveOwner and the one-line reports', () => {
  const state = (bedrock: AccountLoggingState['bedrock'], apiGateway: AccountLoggingState['apiGateway']): AccountLoggingState =>
    ({ region: 'us-east-1', bedrock, apiGateway });
  const live = (name: string) => ({ ok: true as const, value: { configured: true, stackName: name, stackExists: true } });

  test('finds a live owner other than the deployment itself', () => {
    expect(otherLiveOwner(state(live('a'), { ok: true, value: {} }), 'b')).toBe('a');
    expect(otherLiveOwner(state(live('a'), { ok: true, value: {} }), 'a')).toBeUndefined();
    expect(otherLiveOwner(state(live('a'), { ok: true, value: { stackName: 'c', stackExists: true } }), 'a')).toBe('c');
  });

  test('ignores owners that are gone, unverified or unreadable', () => {
    const gone = { ok: true as const, value: { configured: true, stackName: 'a', stackExists: false } };
    expect(otherLiveOwner(state(gone, { ok: false, reason: 'x' }), 'b')).toBeUndefined();
    expect(otherLiveOwner(state({ ok: true, value: { configured: false } }, { ok: true, value: {} }), 'b')).toBeUndefined();
  });

  test('describes each state of the Bedrock owner', () => {
    expect(describeBedrockOwner({ ok: false, reason: 'denied' })).toBe('unknown (denied)');
    expect(describeBedrockOwner({ ok: true, value: { configured: false } })).toContain('not configured');
    expect(describeBedrockOwner({ ok: true, value: { configured: true, logGroupName: '/x' } })).toContain('/x');
    expect(describeBedrockOwner(live('a'))).toBe('a');
    expect(describeBedrockOwner({ ok: true, value: { configured: true, stackName: 'a', stackExists: false } })).toBe('a (stack no longer exists)');
  });

  test('describes each state of the API Gateway owner', () => {
    expect(describeApiGatewayOwner({ ok: false, reason: 'denied' })).toBe('unknown (denied)');
    expect(describeApiGatewayOwner({ ok: true, value: {} })).toContain('no CloudWatch role');
    expect(describeApiGatewayOwner({ ok: true, value: { roleArn: 'arn:r' } })).toContain('arn:r');
    expect(describeApiGatewayOwner({ ok: true, value: { roleArn: 'arn:r', stackName: 'a', stackExists: true } })).toBe('a');
    expect(describeApiGatewayOwner({ ok: true, value: { roleArn: 'arn:r', stackName: 'a', stackExists: false } })).toBe('a (stack no longer exists)');
  });
});
