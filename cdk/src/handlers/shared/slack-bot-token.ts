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

import { deploymentId } from './deployment-id';
import { scopedSecretName } from './integration-ownership';
import { getSlackSecret, SLACK_SECRET_PREFIX } from './slack-verify';

/**
 * Environment variable of the stack that turns the legacy integration secret
 * names off (#1085): `false` once every connection has moved to a
 * deployment-scoped name and the account-wide grants are gone. Absent or any
 * other value keeps the legacy names readable, as before.
 */
const LEGACY_INTEGRATION_SECRETS_ENV = 'ABCA_LEGACY_INTEGRATION_SECRETS';

/** Whether secrets under the account-wide legacy names (`bgagent/slack/*`) may still be read. */
export function legacyIntegrationSecretsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return deploymentId(env) === undefined || env[LEGACY_INTEGRATION_SECRETS_ENV] !== 'false';
}

/**
 * Secret ids to try for the bot credential of a workspace, in order: the name
 * scoped to this deployment, then the legacy account-wide name while it is enabled.
 */
export function slackBotTokenSecretIds(teamId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const deployment = deploymentId(env);
  return [
    ...(deployment === undefined ? [] : [scopedSecretName(deployment, 'slack', teamId)]),
    ...(legacyIntegrationSecretsEnabled(env) ? [`${SLACK_SECRET_PREFIX}${teamId}`] : []),
  ];
}

/** The bot credential of a workspace of this deployment, or null when none is readable. */
export async function getSlackBotToken(teamId: string, forceRefresh = false): Promise<string | null> {
  const ids = slackBotTokenSecretIds(teamId);
  for (const [i, id] of ids.entries()) {
    // A miss is expected while another name follows (a workspace still on the
    // legacy name misses the scoped one every time), so only the last miss is an error.
    const quietMiss = i < ids.length - 1;
    const value = await getSlackSecret(id, forceRefresh, quietMiss);
    if (value) return value;
  }
  return null;
}
