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
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

/**
 * One owner for each integration installation (RFC #1085, Phase 1).
 *
 * A Slack workspace, a Jira site or a Linear workspace can be connected to one
 * deployment of an AWS account and Region. Secrets Manager is regional, so the
 * claim does not reach across Regions: a deployment in another Region of the
 * same account is not stopped by it. Before a deployment writes the
 * credential of an installation it claims the installation here. The claim is a
 * small Secrets Manager secret, `bgagent-claims/<provider>/<id>`, created with
 * `CreateSecret`, which fails when the name exists, so two deployments racing
 * for one installation cannot both win. The claim holds the name of the owning
 * deployment and no credential. A deployment that already owns the installation
 * may claim it again (a reconnect); a different deployment is refused before it
 * reads or replaces anything.
 *
 * Keep this file identical in `cdk/src/handlers/shared/integration-ownership.ts`
 * and `cli/src/integration-ownership.ts`; a test compares them.
 */

export type IntegrationProvider = 'slack' | 'jira' | 'linear';

/** Prefix of the claim secrets. It is not under any prefix a credential grant covers. */
export const CLAIM_SECRET_PREFIX = 'bgagent-claims/';

/** The claim record stored in the claim secret. */
export interface IntegrationClaim {
  readonly deployment: string;
  readonly region: string;
  readonly claimed_at: string;
}

export type ClaimResult =
  | { readonly status: 'claimed' | 'owned'; readonly claim: IntegrationClaim }
  | { readonly status: 'conflict'; readonly claim: IntegrationClaim };

/**
 * Claim id of a Linear workspace by its slug (#1085). A Linear workspace is claimed
 * by its workspace id, which is known only after the OAuth consent. With the
 * Identity vault, setup registers the AgentCore provider, whose name is per slug and
 * shared by the account, before that consent, so it claims the slug first. `=`
 * cannot appear in a slug or a workspace id, so the two kinds of id never collide.
 */
export function linearSlugClaimId(slug: string): string {
  return `slug=${slug}`;
}

/** Name of the claim secret of an installation. */
export function claimSecretName(provider: IntegrationProvider, installationId: string): string {
  assertSafeSegment('installation id', installationId);
  return `${CLAIM_SECRET_PREFIX}${provider}/${installationId}`;
}

/**
 * Name of the credential secret of an installation owned by `deployment`:
 * `bgagent/<deployment>/<provider>/<id>`. A deployment name cannot contain `/`,
 * so the grant `bgagent/<deployment>/<provider>/*` never matches the secret of
 * another deployment.
 */
export function scopedSecretName(deployment: string, provider: IntegrationProvider, installationId: string): string {
  assertSafeSegment('deployment name', deployment);
  assertSafeSegment('installation id', installationId);
  return `bgagent/${deployment}/${provider}/${installationId}`;
}

/** Resource pattern of every credential secret of `provider` owned by `deployment`. */
export function scopedSecretPattern(deployment: string, provider: IntegrationProvider): string {
  assertSafeSegment('deployment name', deployment);
  return `bgagent/${deployment}/${provider}/*`;
}

function assertSafeSegment(what: string, value: string): void {
  if (!/^[A-Za-z0-9_.@=+-]+$/.test(value)) {
    throw new Error(`Invalid ${what} '${value}': only letters, digits and _ . @ = + - are allowed`);
  }
}

function isErrorNamed(err: unknown, name: string): boolean {
  return (err as { name?: string } | null)?.name === name;
}

function parseClaim(secretString: string | undefined, secretName: string): IntegrationClaim {
  try {
    const value = JSON.parse(secretString ?? '') as Partial<IntegrationClaim>;
    if (typeof value.deployment === 'string' && value.deployment) {
      return {
        deployment: value.deployment,
        region: typeof value.region === 'string' ? value.region : '',
        claimed_at: typeof value.claimed_at === 'string' ? value.claimed_at : '',
      };
    }
  } catch {
    // Fall through to the error below.
  }
  throw new Error(`Claim secret '${secretName}' is not a valid claim record; fix or delete it`);
}

/** The claim on an installation, or `null` when nobody has claimed it. */
export async function readClaim(
  sm: Pick<SecretsManagerClient, 'send'>,
  provider: IntegrationProvider,
  installationId: string,
): Promise<IntegrationClaim | null> {
  const name = claimSecretName(provider, installationId);
  try {
    const res = await sm.send(new GetSecretValueCommand({ SecretId: name }));
    return parseClaim(res.SecretString, name);
  } catch (err) {
    if (isErrorNamed(err, 'ResourceNotFoundException')) return null;
    throw err;
  }
}

/**
 * Claim an installation for `deployment`. Returns `claimed` when this call
 * created the claim, `owned` when `deployment` already held it, and `conflict`
 * (with the owner) when another deployment holds it. Nothing is changed on a
 * conflict. `now` is injectable for tests.
 */
export async function claimIntegration(
  sm: Pick<SecretsManagerClient, 'send'>,
  provider: IntegrationProvider,
  installationId: string,
  deployment: string,
  region: string,
  now: () => string = () => new Date().toISOString(),
): Promise<ClaimResult> {
  const name = claimSecretName(provider, installationId);
  const claim: IntegrationClaim = { deployment, region, claimed_at: now() };
  try {
    await sm.send(new CreateSecretCommand({
      Name: name,
      SecretString: JSON.stringify(claim),
      Description: `Owner of the ${provider} installation ${installationId}`,
    }));
    return { status: 'claimed', claim };
  } catch (err) {
    if (!isErrorNamed(err, 'ResourceExistsException')) throw err;
  }
  const existing = await readClaim(sm, provider, installationId);
  if (existing === null) {
    // Deleted between the two calls: the next attempt decides.
    return claimIntegration(sm, provider, installationId, deployment, region, now);
  }
  return existing.deployment === deployment && (existing.region === '' || existing.region === region)
    ? { status: 'owned', claim: existing }
    : { status: 'conflict', claim: existing };
}

/**
 * Hand an installation over from `from` to `to`. It reads the claim and writes
 * the new one only when `from` holds it. Secrets Manager has no conditional
 * write, so two handoffs of one installation at the same moment can both pass
 * the check. The write is therefore read back: a handoff whose claim was
 * replaced meanwhile returns `null` and changes nothing it can see. Returns
 * the new claim, or `null` when `from` is not the owner.
 */
export async function handOffClaim(
  sm: Pick<SecretsManagerClient, 'send'>,
  provider: IntegrationProvider,
  installationId: string,
  from: string,
  to: string,
  region: string,
  now: () => string = () => new Date().toISOString(),
): Promise<IntegrationClaim | null> {
  const existing = await readClaim(sm, provider, installationId);
  if (existing === null || existing.deployment !== from) return null;
  const claim: IntegrationClaim = { deployment: to, region, claimed_at: now() };
  await sm.send(new PutSecretValueCommand({
    SecretId: claimSecretName(provider, installationId),
    SecretString: JSON.stringify(claim),
  }));
  const stored = await readClaim(sm, provider, installationId);
  return stored !== null && stored.deployment === to && stored.claimed_at === claim.claimed_at ? claim : null;
}

export type ReleaseResult = 'released' | 'absent' | 'not-owner';

/**
 * Give an installation up, so that any deployment can claim it again. Only the
 * owner can release: another deployment's claim is left alone (`not-owner`).
 * The claim holds no credential, so it is deleted without a recovery window and
 * the name is free at once.
 */
export async function releaseClaim(
  sm: Pick<SecretsManagerClient, 'send'>,
  provider: IntegrationProvider,
  installationId: string,
  deployment: string,
): Promise<ReleaseResult> {
  const existing = await readClaim(sm, provider, installationId);
  if (existing === null) return 'absent';
  if (existing.deployment !== deployment) return 'not-owner';
  try {
    await sm.send(new DeleteSecretCommand({
      SecretId: claimSecretName(provider, installationId),
      ForceDeleteWithoutRecovery: true,
    }));
  } catch (err) {
    if (!isErrorNamed(err, 'ResourceNotFoundException')) throw err;
    return 'absent';
  }
  return 'released';
}

/** The message that refuses an install for an installation another deployment owns. */
export function claimConflictMessage(
  provider: IntegrationProvider,
  installationId: string,
  owner: IntegrationClaim,
): string {
  return `The ${provider} installation '${installationId}' is already connected to deployment `
    + `'${owner.deployment}'${owner.region ? ` (${owner.region})` : ''}. Nothing was changed. `
    + 'Reconnect it from that deployment, or hand it over with `bgagent platform integrations handoff`. '
    + 'A claim covers one AWS account and Region.';
}
