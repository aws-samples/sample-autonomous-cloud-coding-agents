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

import { randomUUID } from 'crypto';
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  TagResourceCommand,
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

/** Providers an installation can belong to. */
export const INTEGRATION_PROVIDERS = ['slack', 'jira', 'linear'] as const;

export type IntegrationProvider = typeof INTEGRATION_PROVIDERS[number];

/**
 * Tag of a claim secret that names the owning deployment. The claim IAM
 * conditions of a deployment match on it, so it is set when the claim is created
 * and updated on a handoff.
 */
export const CLAIM_DEPLOYMENT_TAG = 'bgagent:deployment';

/** Deployment names that would make `bgagent/<name>/...` overlap a legacy prefix (`bgagent/slack/*`, `bgagent/webhook/*`). */
const RESERVED_DEPLOYMENT_NAMES: readonly string[] = ['slack', 'webhook'];

/** Prefix of the claim secrets. It is not under any prefix a credential grant covers. */
export const CLAIM_SECRET_PREFIX = 'bgagent-claims/';

/**
 * The claim record stored in the claim secret. `region`, `claimed_at` and `nonce`
 * are always written; they are `undefined` only when a record written by an
 * earlier version lacks them, which means unknown.
 */
export interface IntegrationClaim {
  readonly deployment: string;
  readonly region?: string;
  readonly claimed_at?: string;
  /** Random per write, so a read-back can tell its own write from another one made in the same millisecond. */
  readonly nonce?: string;
}

/**
 * `claim` is the stored claim: the one this call created or already owned, or, on
 * `conflict`, the claim of the deployment that owns the installation (its
 * `claim.deployment` is the owner).
 */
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
function claimSecretName(provider: IntegrationProvider, installationId: string): string {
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
  assertSafeSegment('deployment name', deployment, DEPLOYMENT_NAME_RE);
  if (RESERVED_DEPLOYMENT_NAMES.includes(deployment)) {
    throw new Error(`Invalid deployment name '${deployment}': it overlaps the legacy secret prefix bgagent/${deployment}/`);
  }
  assertSafeSegment('installation id', installationId);
  return `bgagent/${deployment}/${provider}/${installationId}`;
}

const DEPLOYMENT_NAME_RE = /^[A-Za-z0-9_-]+$/;
/** Slack team ids, Jira cloud ids (UUIDs) and Linear workspace ids and slugs, with the `slug=` form of a Linear slug claim. */
const INSTALLATION_ID_RE = /^(slug=)?[A-Za-z0-9_-]+$/;

function assertSafeSegment(what: string, value: string, pattern: RegExp = INSTALLATION_ID_RE): void {
  if (!pattern.test(value)) {
    throw new Error(`Invalid ${what} '${value}': only letters, digits, _ and - are allowed${pattern === INSTALLATION_ID_RE ? ' (after an optional slug=)' : ''}`);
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
        region: typeof value.region === 'string' && value.region ? value.region : undefined,
        claimed_at: typeof value.claimed_at === 'string' && value.claimed_at ? value.claimed_at : undefined,
        nonce: typeof value.nonce === 'string' && value.nonce ? value.nonce : undefined,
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
 * conflict. The claim secret is tagged `bgagent:deployment`. A claim covers one
 * AWS account and Region (Secrets Manager is regional), so the Region is
 * recorded for the operator and is not compared. `now` and `newNonce` are
 * injectable for tests.
 */
export async function claimIntegration(
  sm: Pick<SecretsManagerClient, 'send'>,
  provider: IntegrationProvider,
  installationId: string,
  deployment: string,
  region: string,
  now: () => string = () => new Date().toISOString(),
  newNonce: () => string = randomUUID,
): Promise<ClaimResult> {
  const name = claimSecretName(provider, installationId);
  const claim: IntegrationClaim = { deployment, region, claimed_at: now(), nonce: newNonce() };
  // The claim can vanish between the failed create and the read (a release). One
  // retry decides it; a second vanish means the claim is churning, so stop.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await sm.send(new CreateSecretCommand({
        Name: name,
        SecretString: JSON.stringify(claim),
        Description: `Owner of the ${provider} installation ${installationId}`,
        Tags: [{ Key: CLAIM_DEPLOYMENT_TAG, Value: deployment }],
      }));
      return { status: 'claimed', claim };
    } catch (err) {
      if (!isErrorNamed(err, 'ResourceExistsException')) throw err;
    }
    const existing = await readClaim(sm, provider, installationId);
    if (existing !== null) {
      return { status: existing.deployment === deployment ? 'owned' : 'conflict', claim: existing };
    }
  }
  throw new Error(`The claim on the ${provider} installation '${installationId}' keeps changing; try again`);
}

export type HandOffResult = 'moved' | 'not-owner' | 'absent' | 'raced';

/**
 * Hand an installation over from `from` to `to`. It reads the claim and writes
 * the new one, with a fresh random nonce, only when `from` holds it. Secrets
 * Manager has no conditional write, so this is a check followed by a write, not
 * an atomic swap. What holds:
 * - a claim held by anyone but `from` at the read is never written (`not-owner`),
 *   and a missing claim is never created (`absent`, also when it is deleted
 *   before the write);
 * - the write is read back and compared by nonce, so a competing write that
 *   landed before the read-back is reported as `raced`.
 * What does not hold: a claim written by a third deployment between our read and
 * our write is overwritten and is not restored; a competing write after the
 * read-back is not seen. `moved` means the stored claim is ours at the read-back;
 * the `bgagent:deployment` tag is updated after that, and a failure of that call
 * is thrown with the claim already moved.
 */
export async function handOffClaim(
  sm: Pick<SecretsManagerClient, 'send'>,
  provider: IntegrationProvider,
  installationId: string,
  from: string,
  to: string,
  region: string,
  now: () => string = () => new Date().toISOString(),
  newNonce: () => string = randomUUID,
): Promise<HandOffResult> {
  const name = claimSecretName(provider, installationId);
  const existing = await readClaim(sm, provider, installationId);
  if (existing === null) return 'absent';
  if (existing.deployment !== from) return 'not-owner';
  const claim: IntegrationClaim = { deployment: to, region, claimed_at: now(), nonce: newNonce() };
  try {
    await sm.send(new PutSecretValueCommand({ SecretId: name, SecretString: JSON.stringify(claim) }));
  } catch (err) {
    if (isErrorNamed(err, 'ResourceNotFoundException')) return 'absent';
    throw err;
  }
  const stored = await readClaim(sm, provider, installationId);
  if (stored === null || stored.nonce !== claim.nonce) return 'raced';
  await sm.send(new TagResourceCommand({ SecretId: name, Tags: [{ Key: CLAIM_DEPLOYMENT_TAG, Value: to }] }));
  return 'moved';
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
