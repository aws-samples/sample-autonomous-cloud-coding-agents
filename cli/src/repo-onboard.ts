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
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { assertComputeSubstrateDeployed, defaultComputeType, type ComputeDeployment } from './compute-substrate';
import { documentClient } from './dynamo-clients';
import { CliError } from './errors';
import {
  LambdaMicrovmProbeClientFactory,
  requireLambdaMicrovmAvailability,
} from './lambda-microvm-availability';
import {
  assertRepoFormat,
  parseRepoConfigRow,
  RepoCliChange,
  RepoConfigRow,
  RepoNotOnboardedError,
  RepoSettings,
} from './repo-lookup';
import { REPO_SETTINGS } from './repo-settings';
import { makeClient } from './ua';

/** TTL (days) for soft-deleted repo rows — matches Blueprint construct. */
export const REMOVED_REPO_TTL_DAYS = 30;

/**
 * Every setting column of a row, for the offboard, which removes them all: the settings that `repo onboard` writes, and
 * `egress_allowlist`, which only a Blueprint writes. The row's type keys the list: a column that is added to the row
 * and is in neither fails the compile.
 */
const SETTING_COLUMNS = Object.keys({
  ...REPO_SETTINGS,
  egress_allowlist: null,
} satisfies Record<Exclude<keyof RepoConfigRow, 'repo' | 'status' | 'onboarded_at' | 'updated_at' | 'last_cli_change'>, unknown>);

export interface OnboardRepoOptions {
  readonly deployment?: ComputeDeployment;
  /** Columns to write; a column whose value is undefined is not written. */
  readonly set?: RepoSettings;
  /** Columns to remove from the row. */
  readonly unset?: readonly (keyof RepoSettings)[];
  /**
   * Let the call drop stored rules and policy modules: those that are not among the ones `set` gives, and every one of a list
   * that `unset` names. Without it such a call is refused.
   */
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
 * The row is read first, for the checks, and the write is conditional on that read: it is refused, and the call throws, when the row's
 * `status` or `updated_at` is no longer the one read, when the row is gone, or when a row exists where none was read.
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

  // A consistent read: the checks below compare against the row as it is stored now, and the condition of the write is taken from it.
  // Only an absent row means "start from scratch". A read that fails (table missing, AccessDenied, throttling) stops the command.
  const { Item } = await ddb.send(new GetCommand({ TableName: tableName, Key: { repo }, ConsistentRead: true }));
  const existing = Item && parseRepoConfigRow(Item);

  if (unset.length > 0 && !existing) {
    throw new RepoNotOnboardedError(repo);
  }

  if (!options.allowDrop) {
    // The same rule: the same text without surrounding whitespace (a Blueprint stores the text as written, the command trims it), CRLF read as LF.
    // The same policy module: the same ref up to the version constraint, so a pin whose constraint moves is not a drop.
    // A list that the command unsets gives none of its entries.
    // An entry is listed on one line, without the control characters of its stored text.
    const given = (column: 'cedar_policies' | 'cedar_policy_modules') => (unset.includes(column) ? [] : set[column]);
    const dropped = [
      ...notAmong(existing?.cedar_policies, given('cedar_policies'), (rule) => rule.trim().replace(/\r\n/g, '\n'))
        .map((rule) => `cedar_policies: ${ruleLine(rule)}`),
      ...notAmong(existing?.cedar_policy_modules, given('cedar_policy_modules'), (ref) => ref.split('@', 1)[0])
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
  const readUpdatedAt = existing?.updated_at;
  const result = await ddb.send(new UpdateCommand({
    TableName: tableName,
    Key: { repo },
    UpdateExpression: 'SET #status = :active, #updated_at = :now, #onboarded_at = if_not_exists(#onboarded_at, :now)'
      + ', #last_cli_change = :last_cli_change'
      + written.map(([column]) => `, #${column} = :${column}`).join('')
      + ' REMOVE #ttl'
      + unset.map((column) => `, #${column}`).join(''),
    // The row's `status` and `updated_at` are still those read; or there is still no row.
    // Both are compared, because the create and the delete of a Blueprint carry the time of one synth and can set the same `updated_at`.
    ConditionExpression: !existing ? 'attribute_not_exists(repo)'
      : `#status = :read_status AND ${readUpdatedAt === undefined ? 'attribute_not_exists(#updated_at)' : '#updated_at = :read_updated_at'}`,
    ExpressionAttributeNames: Object.fromEntries(named.map((column) => [`#${column}`, column])),
    ExpressionAttributeValues: {
      ':active': 'active',
      ':now': now,
      ':last_cli_change': change,
      ...(existing && { ':read_status': existing.status }),
      ...(readUpdatedAt !== undefined && { ':read_updated_at': readUpdatedAt }),
      ...Object.fromEntries(written.map(([column, value]) => [`:${column}`, value])),
    },
    ReturnValues: 'ALL_NEW',
  })).catch((err: unknown) => {
    throw (err as { name?: string })?.name === 'ConditionalCheckFailedException'
      ? new CliError(`The record of '${repo}' changed while this command ran, so the write was refused. Check it with 'bgagent repo show ${repo}', then run the command again.`)
      : err;
  });

  return { config: parseRepoConfigRow(result.Attributes ?? {}), previous: existing };
}

/**
 * Soft-delete a repository (Blueprint delete semantics): the row stays until its `ttl`, marked removed and without its settings,
 * so that a repository that is onboarded or declared again starts from what that write names.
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
    UpdateExpression: 'SET #status = :removed, #updated = :now, #ttl = :ttl, #last_cli_change = :last_cli_change'
      + ` REMOVE ${SETTING_COLUMNS.map((column) => `#${column}`).join(', ')}`,
    // Without the condition the update would create a row for a repository that has none.
    ConditionExpression: 'attribute_exists(repo)',
    ExpressionAttributeNames: {
      '#status': 'status',
      '#updated': 'updated_at',
      '#ttl': 'ttl',
      '#last_cli_change': 'last_cli_change',
      ...Object.fromEntries(SETTING_COLUMNS.map((column) => [`#${column}`, column])),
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
