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

import { ArnFormat, Stack } from 'aws-cdk-lib';
import type { Node, Construct } from 'constructs';
import { deploymentNameOf } from '../constructs/deployment-name';
import { CLAIM_SECRET_PREFIX, type IntegrationProvider } from '../handlers/shared/integration-ownership';

/**
 * Credential secrets of the chat and tracker integrations (RFC #1085, Phase 1).
 *
 * Before #1085 every deployment of an account could read every connection's
 * credential: the IAM grants covered account-wide name prefixes
 * (`bgagent/slack/*`, `bgagent-jira-oauth-*`, `bgagent-linear-oauth-*`). A
 * deployment now reads only the secrets named for it, `bgagent/<deployment>/<provider>/<id>`,
 * which an installation's owner writes (see `integration-ownership.ts`).
 *
 * Connections made before #1085 still sit under the legacy names, so the legacy
 * grants stay until the operator has migrated them and turns them off with the
 * `legacyIntegrationSecretGrants` context switch. The default keeps them, so an
 * upgrade breaks nothing.
 */

/** Context switch that retires the account-wide legacy grants once every connection is migrated. */
const LEGACY_INTEGRATION_SECRET_GRANTS_CONTEXT = 'legacyIntegrationSecretGrants';

/** The account-wide name pattern each provider's credentials used before #1085. */
const LEGACY_SECRET_PATTERNS: Readonly<Record<IntegrationProvider, string>> = {
  slack: 'bgagent/slack/*',
  jira: 'bgagent-jira-oauth-*',
  linear: 'bgagent-linear-oauth-*',
};

/**
 * Whether the account-wide legacy grants stay. The `legacyIntegrationSecretGrants`
 * context switch decides (`false` or `'false'` retires them); absent, they stay.
 */
export function resolveLegacyIntegrationSecretGrants(node: Node, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const value: unknown = node.tryGetContext(LEGACY_INTEGRATION_SECRET_GRANTS_CONTEXT);
  if (value === false || value === 'false') return false;
  return true;
}

/** Name patterns of the credential secrets of `provider` a deployment may read. */
export function integrationSecretNamePatterns(
  deployment: string,
  provider: IntegrationProvider,
  legacy: boolean,
): string[] {
  return [
    `bgagent/${deployment}/${provider}/*`,
    ...(legacy ? [LEGACY_SECRET_PATTERNS[provider]] : []),
  ];
}

/** Secrets Manager ARN of a name pattern in the stack of `scope`. */
export function secretArnForName(scope: Construct, resourceName: string): string {
  return Stack.of(scope).formatArn({
    service: 'secretsmanager',
    resource: 'secret',
    resourceName,
    arnFormat: ArnFormat.COLON_RESOURCE_NAME,
  });
}

/** ARN patterns of the credential secrets of `provider` the deployment of `scope` may read. */
export function integrationSecretArns(
  scope: Construct,
  provider: IntegrationProvider,
  legacy: boolean,
): string[] {
  return integrationSecretNamePatterns(deploymentNameOf(scope), provider, legacy)
    .map((name) => secretArnForName(scope, name));
}

/** Name of the claim secrets of `provider`, for a `secretsmanager:Name` condition and for ARNs. */
export function claimSecretNamePattern(provider: IntegrationProvider): string {
  return `${CLAIM_SECRET_PREFIX}${provider}/*`;
}
