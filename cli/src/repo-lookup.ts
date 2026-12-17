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

import { GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { documentClient } from './dynamo-clients';
import { CliError } from './errors';

const REPO_PATTERN = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

const REPO_STATUSES = ['active', 'removed'] as const;
export type RepoStatus = (typeof REPO_STATUSES)[number];

/** RepoTable row shape used by operator CLI and github set-token. */
export interface RepoConfigRow {
  readonly repo: string;
  readonly status: RepoStatus;
  readonly onboarded_at?: string;
  readonly updated_at?: string;
  readonly last_cli_change?: RepoCliChange;
  readonly compute_type?: string;
  readonly runtime_arn?: string;
  readonly model_id?: string;
  readonly max_turns?: number;
  readonly max_budget_usd?: number;
  readonly memory_token_budget?: number;
  readonly system_prompt_overrides?: string;
  readonly github_token_secret_arn?: string;
  readonly poll_interval_ms?: number;
  readonly build_command?: string;
  readonly lint_command?: string;
  readonly egress_allowlist?: string[];
  readonly cedar_policies?: string[];
  readonly approval_gate_cap?: number;
  readonly mcp_servers?: string[];
  readonly cedar_policy_modules?: string[];
  readonly skills?: string[];
}

/** The last change that `bgagent repo onboard` or `bgagent repo offboard` made to a row. */
export interface RepoCliChange {
  /** The caller's ARN, from STS GetCallerIdentity. */
  readonly by: string;
  readonly at: string;
  /** The settings the command set and those it removed, by column. */
  readonly set: readonly string[];
  readonly unset: readonly string[];
  /** Present when the command was `repo offboard`, which removes every setting and lists none. */
  readonly offboard?: true;
}

/**
 * The columns a writer may set or remove; the keys are RepoTable attribute names.
 * `egress_allowlist` is not among them: the domains take effect through a deploy, not through the row.
 */
export type RepoSettings = Omit<RepoConfigRow, 'repo' | 'status' | 'onboarded_at' | 'updated_at' | 'last_cli_change' | 'egress_allowlist'>;

/**
 * Thrown when a repo is absent from RepoTable (never registered via Blueprint
 * or operator onboard). Distinguished from infrastructure failures (table
 * missing, AccessDenied, throttling), which a caller must not read as a
 * repository without a record.
 */
export class RepoNotOnboardedError extends CliError {
  readonly repo: string;

  constructor(repo: string) {
    super(
      `Repository '${repo}' is not onboarded. Register it with 'bgagent repo onboard ${repo}' or a Blueprint.`,
    );
    this.name = 'RepoNotOnboardedError';
    this.repo = repo;
  }
}

/** Validate owner/repo format (matches Blueprint construct). */
export function assertRepoFormat(repo: string): void {
  if (!REPO_PATTERN.test(repo)) {
    throw new CliError(`Invalid repo format: '${repo}'. Expected 'owner/repo'.`);
  }
}

/**
 * Narrow a raw DynamoDB item to {@link RepoConfigRow}, validating the fields the
 * CLI branches on. RepoTable is written by CDK-controlled writers, but a schema
 * drift or hand-edited row should fail loudly here rather than flow through the
 * type system as a valid config.
 */
export function parseRepoConfigRow(item: Record<string, unknown>): RepoConfigRow {
  const repo = item.repo;
  if (typeof repo !== 'string') {
    throw new CliError("RepoTable row is missing a string 'repo' key.");
  }
  const status = item.status;
  if (status !== 'active' && status !== 'removed') {
    throw new CliError(
      `RepoTable row for '${repo}' has unexpected status '${typeof status === 'string' ? status : typeof status}' `
      + `(expected one of ${REPO_STATUSES.join(', ')}).`,
    );
  }
  return { ...(item as unknown as RepoConfigRow), repo, status };
}

/** Load a RepoConfig row from RepoTable (any status). */
export async function loadRepoConfig(
  region: string,
  tableName: string,
  repo: string,
): Promise<RepoConfigRow> {
  assertRepoFormat(repo);

  const ddb = documentClient(region);
  const result = await ddb.send(new GetCommand({
    TableName: tableName,
    Key: { repo },
  }));

  if (!result.Item) {
    throw new RepoNotOnboardedError(repo);
  }

  return parseRepoConfigRow(result.Item);
}

/** Load an active RepoConfig row from RepoTable. */
export async function loadActiveRepoConfig(
  region: string,
  tableName: string,
  repo: string,
): Promise<RepoConfigRow> {
  const config = await loadRepoConfig(region, tableName, repo);
  if (config.status !== 'active') {
    throw new CliError(
      `Repository '${repo}' is onboarded but status is '${config.status}'. Only active repos can be targeted.`,
    );
  }
  return config;
}

/**
 * Scan RepoTable and return all repo configs. A row that cannot be read is left out, and `onSkipped`
 * gets a line that names it: by default the line goes to stderr.
 */
export async function listRepoConfigs(
  region: string,
  tableName: string,
  onSkipped: (line: string) => void = (line) => console.warn(`⚠ ${line}`),
): Promise<RepoConfigRow[]> {
  const ddb = documentClient(region);
  const items: RepoConfigRow[] = [];
  let lastEvaluatedKey: Record<string, unknown> | undefined;

  do {
    const result = await ddb.send(new ScanCommand({
      TableName: tableName,
      ExclusiveStartKey: lastEvaluatedKey,
    }));
    for (const item of result.Items ?? []) {
      try {
        items.push(parseRepoConfigRow(item));
      } catch (err) {
        if (!(err instanceof CliError)) throw err;
        // RepoTable's key is a string `repo`, so a scanned item is refused for its `status` only.
        // `repo offboard`, like every other command, takes a key of the form owner/repo only.
        onSkipped(
          `${err.message} Skipping it; the API treats this repository as not onboarded. `
          + (REPO_PATTERN.test(String(item.repo))
            ? `'bgagent repo offboard ${item.repo}' marks the record removed and removes its per-repo settings.`
            : `Its key is not of the form owner/repo, so no bgagent command takes it: delete the item from table '${tableName}'.`),
        );
      }
    }
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return items.sort((a, b) => a.repo.localeCompare(b.repo));
}
