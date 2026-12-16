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

/**
 * The PropelAuth project a stack trusts, from CDK context. A platform that installs ABCA for
 * its own users sets all three, for example through `bgagent setup --context`:
 *
 * - `propelAuthIssuer`: the project's auth URL, `https://<auth host>`.
 * - `propelAuthVerifierKey`: the project's verifier key, a PEM public key, base64-encoded so
 *   that it fits in one `key=value` argument.
 * - `propelAuthOrgId`: the org whose members may call the API.
 *
 * None set: the API takes Cognito alone, as before. Some set: synth fails, so that a stack
 * never comes up trusting half a configuration.
 */

import * as crypto from 'crypto';
import { CfnOutput } from 'aws-cdk-lib';
import type { Construct, Node } from 'constructs';
import type { PropelAuthTrust } from '../constructs/task-api';

export const PROPELAUTH_CONTEXT_KEYS = ['propelAuthIssuer', 'propelAuthVerifierKey', 'propelAuthOrgId'] as const;

/**
 * The trusted project, or undefined when none is configured.
 * @param node - the construct node to read context from.
 * @throws Error when the context is partly set or a value is not usable.
 */
export function propelAuthFromContext(node: Node): PropelAuthTrust | undefined {
  const [issuer, encodedKey, orgId] = PROPELAUTH_CONTEXT_KEYS.map((key) => {
    const value: unknown = node.tryGetContext(key);
    return typeof value === 'string' ? value.trim() : '';
  });
  const set = [issuer, encodedKey, orgId].filter(Boolean).length;
  if (set === 0) return undefined;
  if (set !== PROPELAUTH_CONTEXT_KEYS.length) {
    throw new Error(`PropelAuth needs all of ${PROPELAUTH_CONTEXT_KEYS.join(', ')}, or none.`);
  }

  if (!/^https:\/\/[^/\s?#]+$/.test(issuer)) {
    throw new Error(`propelAuthIssuer must be https://<auth host> with no path or trailing slash, got '${issuer}'.`);
  }

  const verifierKeyPem = Buffer.from(encodedKey, 'base64').toString('utf8');
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey(verifierKeyPem);
  } catch {
    throw new Error('propelAuthVerifierKey must be a base64-encoded PEM public key.');
  }
  if (key.asymmetricKeyType !== 'rsa') {
    throw new Error(`propelAuthVerifierKey must be an RSA key, got ${String(key.asymmetricKeyType)}.`);
  }

  return { issuer, verifierKeyPem, orgId };
}

/** TaskApi props for the trust: none when there is none, so the API is unchanged. */
export function propelAuthProps(trust: PropelAuthTrust | undefined): { propelAuth?: PropelAuthTrust } {
  return trust ? { propelAuth: trust } : {};
}

/**
 * The `PropelAuthOrgId` output, when the stack trusts a project. Tells the platform that installed the
 * stack that its users can call the API, and tells `bgagent setup` not to drop the trust on a rerun.
 */
export function addPropelAuthOutput(scope: Construct, trust: PropelAuthTrust | undefined): void {
  if (!trust) return;
  new CfnOutput(scope, 'PropelAuthOrgId', {
    value: trust.orgId,
    description: 'PropelAuth org whose members the Task API lets in beside Cognito users',
  });
}
