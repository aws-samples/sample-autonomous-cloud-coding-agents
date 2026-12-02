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

import { ListSecretsCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/**
 * Which integration credentials more than one deployment can read (RFC #1085, Phase 1).
 *
 * A credential under an account-wide legacy name (`bgagent/slack/<team>`,
 * `bgagent-jira-oauth-<cloudId>`, `bgagent-linear-oauth-<slug>`) is readable by
 * every deployment of the account and Region that still holds the legacy grants.
 * This module lists those secrets by name only, with `ListSecrets`, and never
 * reads a secret value.
 */

/** Name prefixes of the legacy credential secrets, by provider. */
const LEGACY_SECRET_PREFIXES = {
  slack: 'bgagent/slack/',
  jira: 'bgagent-jira-oauth-',
  linear: 'bgagent-linear-oauth-',
} as const;

/** Secrets under the Slack prefix that hold app configuration, not a workspace credential. */
const SLACK_APP_SECRETS = /^bgagent\/slack\/(client_id|client_secret|signing_secret)\b/;

/**
 * Deployment-scoped names are `bgagent/<deployment>/<provider>/<id>`. A deployment named
 * `slack` puts its secrets under the legacy Slack prefix; the provider segment tells them apart.
 */
const SCOPED_UNDER_SLACK_PREFIX = /^bgagent\/slack\/(slack|jira|linear)\//;

/** Names of the legacy credential secrets in the Region; metadata only. */
export async function listLegacyIntegrationSecrets(sm: Pick<SecretsManagerClient, 'send'>): Promise<string[]> {
  const names: string[] = [];
  let nextToken: string | undefined;
  do {
    const page = await sm.send(new ListSecretsCommand({
      Filters: [{ Key: 'name', Values: Object.values(LEGACY_SECRET_PREFIXES) }],
      NextToken: nextToken,
    }));
    for (const entry of page.SecretList ?? []) {
      const name = entry.Name;
      if (!name || entry.DeletedDate) continue;
      if (!Object.values(LEGACY_SECRET_PREFIXES).some((prefix) => name.startsWith(prefix))) continue;
      if (SLACK_APP_SECRETS.test(name)) continue;
      if (SCOPED_UNDER_SLACK_PREFIX.test(name)) continue;
      names.push(name);
    }
    nextToken = page.NextToken;
  } while (nextToken);
  return names.sort();
}

/**
 * Whether a deployment holds the grants to read legacy-named secrets, from its
 * `LegacyIntegrationSecretGrants` output. `unknown` is a stack that predates the output; it
 * holds the grants, so it counts as a reader.
 */
export type LegacyGrantsState = 'held' | 'retired' | 'unknown';

export interface DeploymentGrants {
  readonly stackName: string;
  readonly legacyGrants: LegacyGrantsState;
}

export interface IntegrationExposure {
  /** Deployments of the Region that can read the legacy secrets. */
  readonly readers: readonly string[];
  /** Legacy secrets that exist; each is readable by every reader. */
  readonly secrets: readonly string[];
}

/** The legacy secrets and the deployments that can read them. */
export function integrationExposure(
  deployments: readonly DeploymentGrants[],
  legacySecrets: readonly string[],
): IntegrationExposure {
  return {
    readers: deployments.filter((d) => d.legacyGrants !== 'retired').map((d) => d.stackName).sort(),
    secrets: [...legacySecrets],
  };
}
