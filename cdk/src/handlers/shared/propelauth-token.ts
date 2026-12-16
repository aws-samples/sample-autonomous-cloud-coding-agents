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
 * Verifies a PropelAuth access token, the sign-in of the platform that installed this stack.
 *
 * The rules are those of PropelAuth's own backend libraries: an RS256 JWT, signed by the
 * project's verifier key, whose `iss` is the project's auth URL, checked with 60 seconds of
 * clock leeway; `aud` is not checked. PropelAuth publishes no JWKS: the verifier key is a
 * public key that the platform reads from PropelAuth with its API key and passes in at deploy.
 *
 * The token names the user's orgs in `org_id_to_org_member_info`, or one active org in
 * `org_member_info`. A token passes only for a member of the one org this stack belongs to.
 */

import * as crypto from 'crypto';

/** Clock leeway, as PropelAuth's libraries allow. */
const LEEWAY_SECONDS = 60;

/** A JWT is header, payload and signature. */
const JWT_PARTS = 3;

export interface PropelAuthConfig {
  /** The project's auth URL, which tokens carry as `iss`: `https://<auth host>`, no trailing slash. */
  readonly issuer: string;
  /** The project's verifier key, PEM (SPKI). */
  readonly verifierKeyPem: string;
  /** The PropelAuth org this stack belongs to. */
  readonly orgId: string;
}

export interface PropelAuthPrincipal {
  readonly userId: string;
  readonly email?: string;
}

/** Why a token was refused, for the log. Never shown to the caller. */
export class PropelAuthTokenError extends Error {}

function decodeSegment(segment: string, what: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // reported below
  }
  throw new PropelAuthTokenError(`malformed token ${what}`);
}

/** The token's `iss`, unverified: only to choose which verifier to run. */
export function unverifiedIssuer(token: string): string | undefined {
  const parts = token.split('.');
  if (parts.length !== JWT_PARTS) return undefined;
  try {
    const iss = decodeSegment(parts[1], 'payload').iss;
    return typeof iss === 'string' ? iss : undefined;
  } catch {
    return undefined; // nosemgrep: ts-silent-success-masking -- an unreadable token is no PropelAuth token: the authorizer hands it to the Cognito verifier, which refuses it, so this never lets a request in
  }
}

function isMember(payload: Record<string, unknown>, orgId: string): boolean {
  const active = payload.org_member_info;
  if (active && typeof active === 'object') {
    return (active as Record<string, unknown>).org_id === orgId;
  }
  const orgs = payload.org_id_to_org_member_info;
  return Boolean(orgs && typeof orgs === 'object' && Object.prototype.hasOwnProperty.call(orgs, orgId));
}

/**
 * The token's user, or a PropelAuthTokenError saying why it is refused.
 * @param token - the bearer token, without `Bearer `.
 * @param config - the project and org this stack trusts.
 * @param nowSeconds - the current time, in seconds since the epoch.
 */
export function verifyPropelAuthToken(
  token: string,
  config: PropelAuthConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): PropelAuthPrincipal {
  const parts = token.split('.');
  if (parts.length !== JWT_PARTS) throw new PropelAuthTokenError('not a JWT');
  const [headerPart, payloadPart, signaturePart] = parts;

  const header = decodeSegment(headerPart, 'header');
  if (header.alg !== 'RS256') throw new PropelAuthTokenError(`unexpected alg ${String(header.alg)}`);

  const signed = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerPart}.${payloadPart}`),
    config.verifierKeyPem,
    Buffer.from(signaturePart, 'base64url'),
  );
  if (!signed) throw new PropelAuthTokenError('bad signature');

  const payload = decodeSegment(payloadPart, 'payload');
  if (payload.iss !== config.issuer) throw new PropelAuthTokenError('unexpected issuer');
  if (typeof payload.exp !== 'number' || payload.exp + LEEWAY_SECONDS <= nowSeconds) {
    throw new PropelAuthTokenError('expired');
  }
  if (typeof payload.iat !== 'number' || payload.iat - LEEWAY_SECONDS > nowSeconds) {
    throw new PropelAuthTokenError('issued in the future');
  }
  if (typeof payload.user_id !== 'string' || payload.user_id === '') {
    throw new PropelAuthTokenError('no user_id');
  }
  if (!isMember(payload, config.orgId)) throw new PropelAuthTokenError('not a member of this org');

  return {
    userId: payload.user_id,
    ...(typeof payload.email === 'string' && { email: payload.email }),
  };
}
