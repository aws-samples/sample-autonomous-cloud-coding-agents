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
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { GetCommand, ScanCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { CliError } from './errors';
import { linearSlugClaimId, scopedSecretName, type IntegrationProvider } from './integration-ownership';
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

export interface MigrationTarget {
  readonly provider: IntegrationProvider;
  /** Slack team id, Jira cloud id, or Linear workspace slug. */
  readonly id: string;
  readonly deployment: string;
  readonly region: string;
  /** Registry table of the provider (Jira and Linear only). */
  readonly registryTable?: string;
}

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

function legacyName(provider: IntegrationProvider, id: string): string {
  if (provider === 'slack') return `bgagent/slack/${id}`;
  return provider === 'jira' ? jiraOauthSecretName(id) : linearOauthSecretName(id);
}

/** The installation id a claim is keyed by, and the registry row to repoint. */
async function registryRow(
  ddb: DynamoDBDocumentClient,
  target: MigrationTarget,
): Promise<{ claimId: string; key: Record<string, string>; row: Record<string, unknown> } | undefined> {
  if (target.provider === 'slack') return undefined;
  if (!target.registryTable) {
    throw new CliError(`The deployment publishes no ${target.provider} registry table; is the ${target.provider} feature deployed?`);
  }
  if (target.provider === 'jira') {
    const res = await ddb.send(new GetCommand({ TableName: target.registryTable, Key: { jira_cloud_id: target.id }, ConsistentRead: true }));
    if (!res.Item) throw new CliError(`No Jira tenant '${target.id}' in ${target.registryTable}.`);
    return { claimId: target.id, key: { jira_cloud_id: target.id }, row: res.Item };
  }
  const res = await ddb.send(new ScanCommand({
    TableName: target.registryTable,
    FilterExpression: 'workspace_slug = :s AND #status = :active',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':s': target.id, ':active': 'active' },
  }));
  const row = (res.Items ?? [])[0];
  const workspaceId = row?.linear_workspace_id;
  if (!row || typeof workspaceId !== 'string') throw new CliError(`No active Linear workspace '${target.id}' in ${target.registryTable}.`);
  return { claimId: workspaceId, key: { linear_workspace_id: workspaceId }, row };
}

export async function migrateIntegration(
  sm: Pick<SecretsManagerClient, 'send'>,
  ddb: DynamoDBDocumentClient,
  target: MigrationTarget,
): Promise<MigrationResult> {
  const legacySecret = legacyName(target.provider, target.id);
  const scopedSecret = scopedSecretName(target.deployment, target.provider, target.id);
  const registry = await registryRow(ddb, target);

  // Claim first: an installation another deployment owns is refused before anything is written.
  await claimOrRefuse(sm, target.provider, registry?.claimId ?? target.id, target.deployment, target.region);
  // A Linear workspace is also claimed by its slug, which names its Identity vault provider.
  if (target.provider === 'linear') {
    await claimOrRefuse(sm, 'linear', linearSlugClaimId(target.id), target.deployment, target.region);
  }

  const legacyValue = await readValue(sm, legacySecret);
  const scopedValue = await readValue(sm, scopedSecret);
  if (legacyValue === undefined && scopedValue === undefined) {
    throw new CliError(`Neither '${scopedSecret}' nor '${legacySecret}' exists. Connect the installation with setup instead.`);
  }

  let copy: MigrationResult['copy'] = 'current';
  let scopedArn: string | undefined;
  if (scopedValue === undefined) {
    const created = await sm.send(new CreateSecretCommand({
      Name: scopedSecret,
      SecretString: legacyValue,
      Description: `${target.provider} credential of ${target.id}, owned by ${target.deployment}`,
    }));
    scopedArn = created.ARN;
    copy = 'copied';
  } else if (legacyValue !== undefined && legacyValue !== scopedValue
    && target.provider !== 'slack' && expiresAt(legacyValue) > expiresAt(scopedValue)) {
    // A token refresh landed on the legacy secret after the copy: carry it over,
    // or the copy would hold a refresh token the provider has already rotated away.
    const put = await sm.send(new PutSecretValueCommand({ SecretId: scopedSecret, SecretString: legacyValue }));
    scopedArn = put.ARN;
    copy = 'updated';
  }

  let rowUpdated = false;
  if (registry) {
    const pointer = registry.row.oauth_secret_arn;
    const pointsAtScoped = typeof pointer === 'string' && (pointer === scopedSecret || pointer.includes(`:secret:${scopedSecret}-`));
    if (!pointsAtScoped) {
      const arn = scopedArn ?? (await sm.send(new PutSecretValueCommand({
        SecretId: scopedSecret,
        SecretString: scopedValue ?? legacyValue,
      }))).ARN ?? scopedSecret;
      await ddb.send(new UpdateCommand({
        TableName: target.registryTable,
        Key: registry.key,
        UpdateExpression: 'SET oauth_secret_arn = :scoped, updated_at = :now',
        // Only from the pointer read above: a concurrent change is not overwritten.
        ConditionExpression: pointer === undefined ? 'attribute_not_exists(oauth_secret_arn)' : 'oauth_secret_arn = :prior',
        ExpressionAttributeValues: {
          ':scoped': arn,
          ':now': new Date().toISOString(),
          ...(pointer === undefined ? {} : { ':prior': pointer }),
        },
      }));
      rowUpdated = true;
    }
  }
  return { legacySecret, scopedSecret, copy, rowUpdated };
}
