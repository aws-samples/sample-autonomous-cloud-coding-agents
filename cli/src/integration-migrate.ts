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

import {
  CreateSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { GetCommand, ScanCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { CliError } from './errors';
import { linearSlugClaimId, scopedSecretName } from './integration-ownership';
import { claimOrRefuse } from './integration-secrets';
import { jiraOauthSecretName } from './jira-oauth';
import { linearOauthSecretName } from './linear-oauth';

/**
 * Move one connection made before #1085 to the secret name of its deployment.
 *
 * The connection is claimed for the deployment, its credential is copied to
 * `bgagent/<deployment>/<provider>/<id>`, and for Jira and Linear the registry
 * row is pointed at the copy. The legacy secret is left in place: Lambdas that
 * cached the old row keep using it for up to a minute, and tasks created before
 * the move carry its ARN. Running the migration again copies a newer legacy
 * value (a token refresh that landed there) over the copy, so it is safe to
 * repeat. Deleting the legacy secret is a separate, manual step once the
 * legacy grants are retired.
 */

interface MigrationTargetBase {
  readonly deployment: string;
  readonly region: string;
}

/** Slack, Jira and Linear each need the provider's registry table to find evidence of the connection. */
export type MigrationTarget = MigrationTargetBase & (
  | { readonly provider: 'slack'; /** Slack team id. */ readonly id: string; /** SlackInstallationTable name. */ readonly registryTable: string }
  | { readonly provider: 'jira'; /** Jira cloud id. */ readonly id: string; readonly registryTable: string }
  | { readonly provider: 'linear'; /** Linear workspace slug. */ readonly slug: string; readonly registryTable: string }
);

export interface MigrationResult {
  readonly legacySecret: string;
  readonly scopedSecret: string;
  /** `copied` on the first run, `updated` when a newer legacy value was copied again, `current` otherwise. */
  readonly copy: 'copied' | 'updated' | 'current';
  /** Whether a registry row was pointed at the scoped secret by this run. */
  readonly rowUpdated: boolean;
}

function isNamed(err: unknown, name: string): boolean {
  return (err as { name?: string } | null)?.name === name;
}

async function readValue(sm: Pick<SecretsManagerClient, 'send'>, id: string): Promise<string | undefined> {
  try {
    return (await sm.send(new GetSecretValueCommand({ SecretId: id }))).SecretString;
  } catch (err) {
    if (isNamed(err, 'ResourceNotFoundException')) return undefined;
    throw err;
  }
}

/** `expires_at` of an OAuth bundle, as a time; 0 when absent or not a bundle. */
function expiresAt(value: string | undefined): number {
  try {
    const parsed = JSON.parse(value ?? '') as { expires_at?: unknown };
    const time = typeof parsed.expires_at === 'string' ? Date.parse(parsed.expires_at) : NaN;
    return Number.isNaN(time) ? 0 : time;
  } catch {
    return 0;
  }
}

/** The id the secret names are built from: team id, cloud id or slug. */
function secretId(target: MigrationTarget): string {
  return target.provider === 'linear' ? target.slug : target.id;
}

function legacyName(target: MigrationTarget): string {
  if (target.provider === 'slack') return `bgagent/slack/${target.id}`;
  return target.provider === 'jira' ? jiraOauthSecretName(target.id) : linearOauthSecretName(target.slug);
}

interface RegistryEntry {
  /** The installation id a claim is keyed by. */
  readonly claimId: string;
  /** Key of the row to repoint; absent for Slack, whose row is only evidence. */
  readonly key?: Record<string, string>;
  readonly row: Record<string, unknown>;
}

/** The active Linear rows of a slug, following pagination. */
async function linearRowsBySlug(ddb: DynamoDBDocumentClient, table: string, slug: string): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new ScanCommand({
      TableName: table,
      FilterExpression: 'workspace_slug = :s AND #status = :active',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':s': slug, ':active': 'active' },
      ExclusiveStartKey: startKey,
    }));
    rows.push(...(res.Items ?? []));
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

/** The registry row that is evidence of this connection in this deployment. */
async function registryRow(ddb: DynamoDBDocumentClient, target: MigrationTarget): Promise<RegistryEntry> {
  if (!target.registryTable) {
    throw new CliError(`The deployment publishes no ${target.provider} registry table; is the ${target.provider} feature deployed?`);
  }
  if (target.provider === 'slack') {
    const res = await ddb.send(new GetCommand({ TableName: target.registryTable, Key: { team_id: target.id }, ConsistentRead: true }));
    if (!res.Item || res.Item.status !== 'active') {
      throw new CliError(`No active Slack installation '${target.id}' in ${target.registryTable}. Only a workspace installed through this deployment can be migrated to it.`);
    }
    return { claimId: target.id, row: res.Item };
  }
  if (target.provider === 'jira') {
    const res = await ddb.send(new GetCommand({ TableName: target.registryTable, Key: { jira_cloud_id: target.id }, ConsistentRead: true }));
    if (!res.Item) throw new CliError(`No Jira tenant '${target.id}' in ${target.registryTable}.`);
    return { claimId: target.id, key: { jira_cloud_id: target.id }, row: res.Item };
  }
  const rows = await linearRowsBySlug(ddb, target.registryTable, target.slug);
  if (rows.length > 1) {
    throw new CliError(`${rows.length} active Linear rows in ${target.registryTable} carry the slug '${target.slug}'. Resolve the duplicates before migrating.`);
  }
  const row = rows[0];
  const workspaceId = row?.linear_workspace_id;
  if (!row || typeof workspaceId !== 'string') throw new CliError(`No active Linear workspace '${target.slug}' in ${target.registryTable}.`);
  return { claimId: workspaceId, key: { linear_workspace_id: workspaceId }, row };
}

export async function migrateIntegration(
  sm: Pick<SecretsManagerClient, 'send'>,
  ddb: DynamoDBDocumentClient,
  target: MigrationTarget,
): Promise<MigrationResult> {
  const id = secretId(target);
  const legacySecret = legacyName(target);
  const scopedSecret = scopedSecretName(target.deployment, target.provider, id);
  const registry = await registryRow(ddb, target);

  // Check what there is to copy before claiming, so a typo leaves no orphan claim.
  const legacyValue = await readValue(sm, legacySecret);
  let scopedValue = await readValue(sm, scopedSecret);
  if (legacyValue === undefined && scopedValue === undefined) {
    throw new CliError(`Neither '${scopedSecret}' nor '${legacySecret}' exists. Connect the installation with setup instead.`);
  }

  // An installation another deployment owns is refused before any secret is written.
  await claimOrRefuse(sm, target.provider, registry.claimId, target.deployment, target.region);
  // A Linear workspace on the Identity vault (its row names a provider) is also claimed by its slug,
  // which names the vault provider.
  if (target.provider === 'linear' && registry.row.provider_name) {
    await claimOrRefuse(sm, 'linear', linearSlugClaimId(target.slug), target.deployment, target.region);
  }

  let copy: MigrationResult['copy'] = 'current';
  if (scopedValue === undefined) {
    try {
      await sm.send(new CreateSecretCommand({
        Name: scopedSecret,
        SecretString: legacyValue,
        Description: `${target.provider} credential of ${id}, owned by ${target.deployment}`,
      }));
      copy = 'copied';
    } catch (err) {
      if (!isNamed(err, 'ResourceExistsException')) throw err;
      // Created by a concurrent run: compare against it like any existing copy.
      scopedValue = await readValue(sm, scopedSecret);
    }
  }
  if (scopedValue !== undefined && legacyValue !== undefined && legacyValue !== scopedValue
    && target.provider !== 'slack' && expiresAt(legacyValue) > expiresAt(scopedValue)) {
    // A token refresh landed on the legacy secret after the copy: carry it over,
    // or the copy would hold a refresh token the provider has already rotated away.
    await sm.send(new PutSecretValueCommand({ SecretId: scopedSecret, SecretString: legacyValue }));
    copy = 'updated';
  }

  let rowUpdated = false;
  if (registry.key) {
    const pointer = registry.row.oauth_secret_arn;
    const pointsAtScoped = typeof pointer === 'string' && (pointer === scopedSecret || pointer.includes(`:secret:${scopedSecret}-`));
    if (!pointsAtScoped) {
      const described = await sm.send(new DescribeSecretCommand({ SecretId: scopedSecret }));
      await ddb.send(new UpdateCommand({
        TableName: target.registryTable,
        Key: registry.key,
        UpdateExpression: 'SET oauth_secret_arn = :scoped, updated_at = :now',
        // Only from the pointer read above: a concurrent change is not overwritten.
        ConditionExpression: pointer === undefined ? 'attribute_not_exists(oauth_secret_arn)' : 'oauth_secret_arn = :prior',
        ExpressionAttributeValues: {
          ':scoped': described.ARN ?? scopedSecret,
          ':now': new Date().toISOString(),
          ...(pointer === undefined ? {} : { ':prior': pointer }),
        },
      }));
      rowUpdated = true;
    }
  }
  return { legacySecret, scopedSecret, copy, rowUpdated };
}
