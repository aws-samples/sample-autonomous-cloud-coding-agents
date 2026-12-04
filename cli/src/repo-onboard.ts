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

import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { assertComputeSubstrateDeployed, defaultComputeType, type ComputeDeployment } from './compute-substrate';
import { documentClient } from './dynamo-clients';
import { CliError } from './errors';
import {
  LambdaMicrovmProbeClientFactory,
  requireLambdaMicrovmAvailability,
} from './lambda-microvm-availability';
import {
  assertRepoFormat,
  loadRepoConfig,
  parseRepoConfigRow,
  RepoCliChange,
  RepoConfigRow,
  RepoNotOnboardedError,
  RepoSettings,
} from './repo-lookup';
import { makeClient } from './ua';

/** TTL (days) for soft-deleted repo rows — matches Blueprint construct. */
export const REMOVED_REPO_TTL_DAYS = 30;

export interface OnboardRepoOptions {
  readonly deployment?: ComputeDeployment;
  /** Columns to write; a column whose value is undefined is not written. */
  readonly set?: RepoSettings;
  /** Columns to remove from the row. */
  readonly unset?: readonly (keyof RepoSettings)[];
  /** Let `set` drop the stored rules and policy modules that are not among those it gives. Without it such a call is refused. */
  readonly allowDrop?: boolean;
}

export interface OnboardRepoDependencies {
  /** Override for deterministic/offline tests; production uses the regional AWS client. */
  readonly lambdaMicrovmClientFactory?: LambdaMicrovmProbeClientFactory;
}

/**
 * The stored entries that are not among those given; `key` says which entries are the same one. None when the list is not given.
 * The stored entries are those of a list or of a string set: a task is given the entries of either.
 * Any other stored value, and an entry that is no string, is not compared: the write replaces it.
 */
function notAmong(stored: unknown, given: readonly string[] | undefined, key: (entry: string) => string): string[] {
  if (!given) return [];
  const kept = new Set(given.map(key));
  const entries: unknown[] = Array.isArray(stored) || stored instanceof Set ? [...stored] : [];
  return entries.filter((entry): entry is string => typeof entry === 'string' && !kept.has(key(entry)));
}

/** A stored rule as the refusal lists it: its first line, then the rule ids that its text names. */
function ruleLine(rule: string): string {
  const ids = [...rule.matchAll(/@rule_id\s*\(\s*"([\w-]+)"/g)].map((match) => match[1]);
  return `${rule.trim().split(/\r?\n/, 1)[0]}${ids.length > 0 ? ` (rule_id: ${ids.join(', ')})` : ''}`;
}

/** The ARN the AWS credentials resolve to: the `by` of `last_cli_change`. */
async function callerArn(region: string): Promise<string> {
  const { Arn } = await makeClient(STSClient, { region }).send(new GetCallerIdentityCommand({}));
  if (!Arn) throw new CliError('STS GetCallerIdentity returned no ARN.');
  return Arn;
}

/**
 * Register a repository in RepoTable, or change or re-activate its row (operator path).
 * The write names `status`, the two timestamps, `last_cli_change`, `ttl` and the columns of `set` and `unset`; no other attribute changes.
 * `last_cli_change` is the CLI's own record of its last change; a Blueprint's deploy does not name it, so it stays.
 */
export async function onboardRepo(
  region: string,
  tableName: string,
  repo: string,
  options: OnboardRepoOptions = {},
  dependencies: OnboardRepoDependencies = {},
): Promise<{ config: RepoConfigRow; previous?: RepoConfigRow }> {
  assertRepoFormat(repo);
  const set = options.set ?? {};
  // DynamoDB refuses an expression that names one attribute twice.
  const unset = [...new Set(options.unset)];
  for (const column of unset) {
    if (set[column] !== undefined) {
      throw new CliError(`'${column}' cannot be set and unset in one command.`);
    }
  }
  const now = new Date().toISOString();
  const ddb = documentClient(region);

  let existing: RepoConfigRow | undefined;
  try {
    existing = await loadRepoConfig(region, tableName, repo);
  } catch (err) {
    // Only a genuinely absent row means "start from scratch". Any other failure
    // (table missing, AccessDenied, throttling) must propagate: the checks below
    // read the stored row, and the caller reports the change from it.
    if (!(err instanceof RepoNotOnboardedError)) {
      throw err;
    }
    existing = undefined;
  }

  if (unset.length > 0 && !existing) {
    throw new RepoNotOnboardedError(repo);
  }

  if (!options.allowDrop) {
    // The same rule: the same text without surrounding whitespace (a Blueprint stores the text as written, the command trims it), CRLF read as LF.
    // The same policy module: the same ref up to the version constraint, so a pin whose constraint moves is not a drop.
    // An entry is listed on one line, without the control characters of its stored text.
    const dropped = [
      ...notAmong(existing?.cedar_policies, set.cedar_policies, (rule) => rule.trim().replace(/\r\n/g, '\n'))
        .map((rule) => `cedar_policies: ${ruleLine(rule)}`),
      ...notAmong(existing?.cedar_policy_modules, set.cedar_policy_modules, (ref) => ref.split('@', 1)[0])
        .map((ref) => `cedar_policy_modules: ${ref}`),
    ].map((line) => `  ${line.replace(/\p{Cc}/gu, '')}`);
    if (dropped.length > 0) {
      throw new CliError(
        `This command would drop stored entries of '${repo}' that are not among those given:\n${dropped.join('\n')}\n`
        + `Pass them as well to keep them, or add --allow-drop to drop them. 'bgagent repo show ${repo} --output json' prints the stored entries in full.`,
      );
    }
  }

  const stored = unset.includes('compute_type') ? undefined : existing?.compute_type;
  const effectiveComputeType = set.compute_type ?? stored
    ?? (options.deployment ? defaultComputeType(options.deployment) : 'agentcore');
  if (options.deployment) {
    assertComputeSubstrateDeployed({ ...options.deployment, computeType: effectiveComputeType });
  }
  if (set.runtime_arn && effectiveComputeType !== 'agentcore') {
    throw new CliError('--runtime-arn applies only to the agentcore backend');
  }
  if (effectiveComputeType === 'lambda-microvm') {
    await requireLambdaMicrovmAvailability(region, dependencies.lambdaMicrovmClientFactory);
  }

  const written = Object.entries(set).filter(([, value]) => value !== undefined);
  const change: RepoCliChange = { by: await callerArn(region), at: now, set: written.map(([column]) => column), unset };
  const named = ['status', 'updated_at', 'onboarded_at', 'last_cli_change', 'ttl', ...written.map(([column]) => column), ...unset];
  const result = await ddb.send(new UpdateCommand({
    TableName: tableName,
    Key: { repo },
    UpdateExpression: 'SET #status = :active, #updated_at = :now, #onboarded_at = if_not_exists(#onboarded_at, :now)'
      + ', #last_cli_change = :last_cli_change'
      + written.map(([column]) => `, #${column} = :${column}`).join('')
      + ' REMOVE #ttl'
      + unset.map((column) => `, #${column}`).join(''),
    ExpressionAttributeNames: Object.fromEntries(named.map((column) => [`#${column}`, column])),
    ExpressionAttributeValues: {
      ':active': 'active',
      ':now': now,
      ':last_cli_change': change,
      ...Object.fromEntries(written.map(([column, value]) => [`:${column}`, value])),
    },
    ReturnValues: 'ALL_NEW',
  }));

  return { config: parseRepoConfigRow(result.Attributes ?? {}), previous: existing };
}

/**
 * Soft-delete a repository (Blueprint delete semantics).
 * The row is not read first, so one whose `status` the CLI cannot read is retired as well.
 */
export async function offboardRepo(
  region: string,
  tableName: string,
  repo: string,
): Promise<RepoConfigRow> {
  assertRepoFormat(repo);

  const now = new Date().toISOString();
  const ttl = Math.floor(Date.now() / 1000) + REMOVED_REPO_TTL_DAYS * 86400;
  const ddb = documentClient(region);
  const change: RepoCliChange = { by: await callerArn(region), at: now, set: [], unset: [], offboard: true };

  const result = await ddb.send(new UpdateCommand({
    TableName: tableName,
    Key: { repo },
    UpdateExpression: 'SET #status = :removed, #updated = :now, #ttl = :ttl, #last_cli_change = :last_cli_change',
    // Without the condition the update would create a row for a repository that has none.
    ConditionExpression: 'attribute_exists(repo)',
    ExpressionAttributeNames: {
      '#status': 'status',
      '#updated': 'updated_at',
      '#ttl': 'ttl',
      '#last_cli_change': 'last_cli_change',
    },
    ExpressionAttributeValues: {
      ':removed': 'removed',
      ':now': now,
      ':ttl': ttl,
      ':last_cli_change': change,
    },
    ReturnValues: 'ALL_NEW',
  })).catch((err: unknown) => {
    throw (err as { name?: string })?.name === 'ConditionalCheckFailedException' ? new RepoNotOnboardedError(repo) : err;
  });

  return parseRepoConfigRow(result.Attributes ?? {});
}
