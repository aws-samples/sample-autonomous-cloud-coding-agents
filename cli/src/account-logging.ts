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

/**
 * Who owns the account-level logging settings of an account and Region (#1085).
 *
 * Two settings are shared by every deployment in an account and Region, and the
 * last deployment to configure one takes it over:
 *
 * - Bedrock model invocation logging, which per-task cost attribution reads. A
 *   deployment names its log group `/aws/bedrock/model-invocation-logs/<stack>`,
 *   so the group in the configuration names the deployment that set it.
 * - The API Gateway CloudWatch role (`AWS::ApiGateway::Account`), which method
 *   logging of every REST API needs. The role is retained when its stack is
 *   deleted; CloudFormation can say which stack it belongs to while that stack
 *   exists.
 *
 * `bgagent setup` and `bgagent platform doctor` report these through
 * {@link readAccountLogging}.
 */

import { APIGatewayClient, GetAccountCommand } from '@aws-sdk/client-api-gateway';
import { BedrockClient, GetModelInvocationLoggingConfigurationCommand } from '@aws-sdk/client-bedrock';
import { CloudFormationClient, DescribeStackResourcesCommand, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient, DescribeLogGroupsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { makeClient } from './ua';

/** Log group prefix of a deployment's Bedrock invocation logs; the rest is the stack name. */
export const MODEL_INVOCATION_LOG_GROUP_PREFIX = '/aws/bedrock/model-invocation-logs/';

/**
 * Role names CDK generates for the CloudWatch role of an ABCA REST API start with the stack
 * name, then the construct that owns it (the Task API, or the nested stack of the registry API).
 */
const API_GATEWAY_ROLE_STACK_PATTERN = /^(.+?)-(?:TaskApiCloudWatchRole|RegistryApiNestedStack)/;

/** A read that either returned its value or could not be completed (denied, throttled, offline). */
export type AccountLoggingRead<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export interface BedrockInvocationLogging {
  /** False when no CloudWatch destination is configured: nothing is logged. */
  readonly configured: boolean;
  readonly logGroupName?: string;
  readonly roleArn?: string;
  /** Deployment that set it, from the log group name; absent when the group does not follow the convention. */
  readonly stackName?: string;
  /** Undefined when the check could not be completed. */
  readonly logGroupExists?: boolean;
  /** Whether {@link stackName} exists; undefined when absent or the check could not be completed. */
  readonly stackExists?: boolean;
}

export interface ApiGatewayAccountRole {
  /** Undefined when the account has no CloudWatch role set: method logging cannot be enabled. */
  readonly roleArn?: string;
  /** Deployment whose role it is; absent when it is not an ABCA role or the stack is unknown. */
  readonly stackName?: string;
  /** Undefined when {@link stackName} is absent or the check could not be completed. */
  readonly stackExists?: boolean;
  /**
   * Set when the lookup of the owning stack failed for a reason other than a missing stack
   * (denied, throttled, offline). The owner is then unknown, which is not the same as no owner.
   */
  readonly ownerUnverified?: string;
}

export interface AccountLoggingState {
  readonly region: string;
  readonly bedrock: AccountLoggingRead<BedrockInvocationLogging>;
  readonly apiGateway: AccountLoggingRead<ApiGatewayAccountRole>;
}

function describeError(err: unknown): string {
  return `${err instanceof Error ? err.name : 'Error'}: ${err instanceof Error ? err.message : String(err)}`;
}

/** CloudFormation answers a lookup of a deleted or unknown stack with a ValidationError that says so. */
function isStackMissing(err: unknown): boolean {
  return /does not exist/i.test(err instanceof Error ? err.message : String(err));
}

/** Does the stack exist? `undefined` when the answer is unknown (denied, throttled). */
async function stackExists(cfn: CloudFormationClient, stackName: string): Promise<boolean | undefined> {
  try {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackName }));
    return (Stacks ?? []).some(stack => stack.StackStatus !== 'DELETE_COMPLETE');
  } catch (err) {
    return isStackMissing(err) ? false : undefined;
  }
}

async function logGroupExists(region: string, logGroupName: string): Promise<boolean | undefined> {
  const logs = makeClient(CloudWatchLogsClient, { region });
  try {
    const { logGroups } = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: logGroupName }));
    return (logGroups ?? []).some(group => group.logGroupName === logGroupName);
  } catch {
    return undefined;
  }
}

async function readBedrock(region: string, cfn: CloudFormationClient): Promise<AccountLoggingRead<BedrockInvocationLogging>> {
  const bedrock = makeClient(BedrockClient, { region });
  let config;
  try {
    config = (await bedrock.send(new GetModelInvocationLoggingConfigurationCommand({}))).loggingConfig;
  } catch (err) {
    return { ok: false, reason: describeError(err) };
  }
  const cloudWatch = config?.cloudWatchConfig;
  const logGroupName = cloudWatch?.logGroupName;
  if (!logGroupName) return { ok: true, value: { configured: false } };
  const stackName = logGroupName.startsWith(MODEL_INVOCATION_LOG_GROUP_PREFIX)
    ? logGroupName.slice(MODEL_INVOCATION_LOG_GROUP_PREFIX.length) || undefined
    : undefined;
  return {
    ok: true,
    value: {
      configured: true,
      logGroupName,
      roleArn: cloudWatch?.roleArn,
      stackName,
      logGroupExists: await logGroupExists(region, logGroupName),
      stackExists: stackName ? await stackExists(cfn, stackName) : undefined,
    },
  };
}

/** The root stack a stack id belongs to: itself, or the top of its nesting. Throws when the lookup fails. */
async function rootStackName(cfn: CloudFormationClient, stackId: string): Promise<string | undefined> {
  const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackId }));
  const arn = Stacks?.[0]?.RootId ?? Stacks?.[0]?.StackId ?? stackId;
  // arn:aws:cloudformation:<region>:<account>:stack/<name>/<uuid>
  return /:stack\/([^/]+)\//.exec(arn)?.[1];
}

/** The deployment a retained API Gateway role belongs to, and whether that deployment is still there. */
async function apiGatewayRoleStack(
  cfn: CloudFormationClient,
  roleName: string,
): Promise<Pick<ApiGatewayAccountRole, 'stackName' | 'stackExists' | 'ownerUnverified'>> {
  try {
    const { StackResources } = await cfn.send(new DescribeStackResourcesCommand({ PhysicalResourceId: roleName }));
    const stackId = StackResources?.[0]?.StackId;
    const stackName = stackId ? await rootStackName(cfn, stackId) : undefined;
    return stackName ? { stackName, stackExists: true } : {};
  } catch (err) {
    if (!isStackMissing(err)) return { ownerUnverified: describeError(err) };
    // The role was retained when its stack was deleted: the name still says whose it was.
    const stackName = API_GATEWAY_ROLE_STACK_PATTERN.exec(roleName)?.[1];
    return stackName ? { stackName, stackExists: false } : {};
  }
}

async function readApiGateway(region: string, cfn: CloudFormationClient): Promise<AccountLoggingRead<ApiGatewayAccountRole>> {
  const apiGateway = makeClient(APIGatewayClient, { region });
  let roleArn: string | undefined;
  try {
    roleArn = (await apiGateway.send(new GetAccountCommand({}))).cloudwatchRoleArn;
  } catch (err) {
    return { ok: false, reason: describeError(err) };
  }
  if (!roleArn) return { ok: true, value: {} };
  const roleName = roleArn.slice(roleArn.lastIndexOf('/') + 1);
  return { ok: true, value: { roleArn, ...await apiGatewayRoleStack(cfn, roleName) } };
}

/** Read both settings of the account and Region the credentials resolve to. */
export async function readAccountLogging(region: string): Promise<AccountLoggingState> {
  const cfn = makeClient(CloudFormationClient, { region });
  const [bedrock, apiGateway] = await Promise.all([readBedrock(region, cfn), readApiGateway(region, cfn)]);
  return { region, bedrock, apiGateway };
}

/**
 * The deployment that owns a setting while it still exists, other than `stackName`. A new
 * deployment next to such an owner should not take the setting over.
 */
export function otherLiveOwner(state: AccountLoggingState, stackName: string): string | undefined {
  // An owner that could not be verified is unknown, not absent: see accountLoggingUnknown.
  const owners = [
    state.bedrock.ok && state.bedrock.value.stackExists ? state.bedrock.value.stackName : undefined,
    state.apiGateway.ok && state.apiGateway.value.stackExists ? state.apiGateway.value.stackName : undefined,
  ];
  return owners.find((owner): owner is string => owner !== undefined && owner !== stackName);
}

/**
 * Why the owners of the settings cannot be told, or undefined when they can. A read that
 * failed, a stack lookup that failed, or an owning stack whose existence could not be
 * checked all leave the owner unknown; deciding "nobody owns it" from them takes a setting
 * over from a deployment that may still depend on it.
 */
export function accountLoggingUnknown(state: AccountLoggingState): string | undefined {
  const { bedrock, apiGateway } = state;
  if (!bedrock.ok) return `Bedrock invocation logging: ${bedrock.reason}`;
  if (!apiGateway.ok) return `API Gateway logging role: ${apiGateway.reason}`;
  if (apiGateway.value.ownerUnverified) return `API Gateway logging role: ${apiGateway.value.ownerUnverified}`;
  if (bedrock.value.stackName && bedrock.value.stackExists === undefined) {
    return `Bedrock invocation logging: could not check whether ${bedrock.value.stackName} exists`;
  }
  return undefined;
}

/** One-line report of an owner for `bgagent setup`. */
export function describeBedrockOwner(read: AccountLoggingRead<BedrockInvocationLogging>): string {
  if (!read.ok) return `unknown (${read.reason})`;
  const { value } = read;
  if (!value.configured) return 'not configured; no model invocations are logged';
  if (!value.stackName) return `${value.logGroupName} (not an ABCA deployment's log group)`;
  return `${value.stackName}${value.stackExists === false ? ' (stack no longer exists)' : ''}`;
}

export function describeApiGatewayOwner(read: AccountLoggingRead<ApiGatewayAccountRole>): string {
  if (!read.ok) return `unknown (${read.reason})`;
  const { value } = read;
  if (!value.roleArn) return 'no CloudWatch role set; API method logging cannot be enabled';
  if (value.ownerUnverified) return `${value.roleArn} (owner unknown: ${value.ownerUnverified})`;
  if (!value.stackName) return `${value.roleArn} (not an ABCA deployment's role)`;
  return `${value.stackName}${value.stackExists === false ? ' (stack no longer exists)' : ''}`;
}
