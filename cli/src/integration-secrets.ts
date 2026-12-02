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

import { DescribeSecretCommand, ListSecretsCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { CliError } from './errors';
import {
  CLAIM_SECRET_PREFIX,
  claimConflictMessage,
  claimIntegration,
  readClaim,
  scopedSecretName,
  type IntegrationClaim,
  type IntegrationProvider,
} from './integration-ownership';

/**
 * Where the credential of an installation lives (RFC #1085, Phase 1).
 *
 * A connection made by this CLI version is stored under a name scoped to its
 * deployment, `bgagent/<deployment>/<provider>/<id>`. A connection made before
 * #1085 sits under the account-wide legacy name. Setup writes the scoped name;
 * the commands that read or rewrite an existing connection look for the scoped
 * name first and then the legacy one, so nothing needs migrating before it works.
 */

/** Secret ids an installation may live under, the deployment's own first. */
export function secretIdCandidates(
  deployment: string,
  provider: IntegrationProvider,
  installationId: string,
  legacyName: string,
): string[] {
  return [scopedSecretName(deployment, provider, installationId), legacyName];
}

/**
 * The first of the candidates that exists, or `undefined` when none does.
 * A secret scheduled for deletion counts as missing.
 */
export async function findExistingSecretId(
  sm: Pick<SecretsManagerClient, 'send'>,
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const id of candidates) {
    try {
      const res = await sm.send(new DescribeSecretCommand({ SecretId: id }));
      if (!res.DeletedDate) return id;
    } catch (err) {
      if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
    }
  }
  return undefined;
}

/**
 * Claim an installation for the deployment before anything of it is written.
 * Returns true when this call made the claim, false when the deployment already
 * owned it. Throws a {@link CliError}, with nothing changed, when another
 * deployment owns the installation.
 */
export async function claimOrRefuse(
  sm: Pick<SecretsManagerClient, 'send'>,
  provider: IntegrationProvider,
  installationId: string,
  deployment: string,
  region: string,
): Promise<boolean> {
  const result = await claimIntegration(sm, provider, installationId, deployment, region);
  if (result.status === 'conflict') {
    throw new CliError(claimConflictMessage(provider, installationId, result.claim));
  }
  return result.status === 'claimed';
}

/** Providers an installation can belong to. */
export const INTEGRATION_PROVIDERS: readonly IntegrationProvider[] = ['slack', 'jira', 'linear'];

export function parseProvider(value: string): IntegrationProvider {
  const provider = INTEGRATION_PROVIDERS.find((p) => p === value);
  if (!provider) throw new CliError(`Unknown provider '${value}'. Use one of: ${INTEGRATION_PROVIDERS.join(', ')}.`);
  return provider;
}

export interface ClaimedInstallation extends IntegrationClaim {
  readonly provider: IntegrationProvider;
  readonly installation_id: string;
}

/**
 * Every claimed installation of the account and Region. The claim secrets hold the
 * owner's name only, so reading them reads no credential.
 */
export async function listClaims(sm: Pick<SecretsManagerClient, 'send'>): Promise<ClaimedInstallation[]> {
  const keys: Array<{ provider: IntegrationProvider; id: string }> = [];
  let nextToken: string | undefined;
  do {
    const page = await sm.send(new ListSecretsCommand({
      Filters: [{ Key: 'name', Values: [CLAIM_SECRET_PREFIX] }],
      NextToken: nextToken,
    }));
    for (const entry of page.SecretList ?? []) {
      if (!entry.Name?.startsWith(CLAIM_SECRET_PREFIX) || entry.DeletedDate) continue;
      const [provider, id] = entry.Name.slice(CLAIM_SECRET_PREFIX.length).split('/');
      const known = INTEGRATION_PROVIDERS.find((p) => p === provider);
      if (known && id) keys.push({ provider: known, id });
    }
    nextToken = page.NextToken;
  } while (nextToken);
  const claims: ClaimedInstallation[] = [];
  for (const { provider, id } of keys) {
    const claim = await readClaim(sm, provider, id);
    if (claim) claims.push({ provider, installation_id: id, ...claim });
  }
  return claims.sort((a, b) => `${a.provider}/${a.installation_id}`.localeCompare(`${b.provider}/${b.installation_id}`));
}
