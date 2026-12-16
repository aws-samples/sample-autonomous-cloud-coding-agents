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

// Which PropelAuth tokens verifyPropelAuthToken lets in: one test per rule, with tokens signed
// by a key pair made when the test runs.

import * as crypto from 'crypto';
import {
  PropelAuthTokenError,
  unverifiedIssuer,
  verifyPropelAuthToken,
  type PropelAuthConfig,
} from '../../../src/handlers/shared/propelauth-token';
import { signPropelAuthToken, propelAuthKeys } from './propelauth-test-tokens';

const NOW = 1_800_000_000;
const ISSUER = 'https://auth.example.com';
const ORG = 'org-1';

const config: PropelAuthConfig = {
  issuer: ISSUER,
  verifierKeyPem: propelAuthKeys.publicKeyPem,
  orgId: ORG,
};

const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  iat: NOW - 10,
  exp: NOW + 1800,
  user_id: 'user-1',
  email: 'sam@example.com',
  org_id_to_org_member_info: { [ORG]: { org_id: ORG, org_name: 'Acme', user_role: 'Member' } },
  ...extra,
});

function expectRefused(token: string, reason: string): void {
  expect(() => verifyPropelAuthToken(token, config, NOW)).toThrow(new PropelAuthTokenError(reason));
}

describe('verifyPropelAuthToken', () => {
  test('lets in a member of the org, with their user id and email', () => {
    expect(verifyPropelAuthToken(signPropelAuthToken(claims()), config, NOW)).toEqual({
      userId: 'user-1',
      email: 'sam@example.com',
    });
  });

  test('lets in a member whose token names only an active org', () => {
    const token = signPropelAuthToken(claims({
      org_id_to_org_member_info: undefined,
      org_member_info: { org_id: ORG, org_name: 'Acme', user_role: 'Member' },
    }));
    expect(verifyPropelAuthToken(token, config, NOW).userId).toBe('user-1');
  });

  test('refuses a user of another org', () => {
    expectRefused(signPropelAuthToken(claims({
      org_id_to_org_member_info: { 'org-2': { org_id: 'org-2' } },
    })), 'not a member of this org');
  });

  test('refuses an active org that is not this one', () => {
    expectRefused(signPropelAuthToken(claims({
      org_id_to_org_member_info: { [ORG]: { org_id: ORG } },
      org_member_info: { org_id: 'org-2' },
    })), 'not a member of this org');
  });

  test('refuses a user in no org', () => {
    expectRefused(signPropelAuthToken(claims({ org_id_to_org_member_info: undefined })), 'not a member of this org');
  });

  test('refuses a token signed by another key', () => {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expectRefused(signPropelAuthToken(claims(), { key: other }), 'bad signature');
  });

  test('refuses a token whose payload was changed after signing', () => {
    const [header, , signature] = signPropelAuthToken(claims()).split('.');
    const payload = Buffer.from(JSON.stringify(claims({ user_id: 'someone-else' }))).toString('base64url');
    expectRefused(`${header}.${payload}.${signature}`, 'bad signature');
  });

  test('refuses any algorithm but RS256, unsigned tokens included', () => {
    const [, payload] = signPropelAuthToken(claims()).split('.');
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expectRefused(`${none}.${payload}.`, 'unexpected alg none');
    expectRefused(signPropelAuthToken(claims(), { alg: 'RS512' }), 'unexpected alg RS512');
  });

  test('refuses another issuer, a trailing slash included', () => {
    expectRefused(signPropelAuthToken(claims({ iss: 'https://evil.example.com' })), 'unexpected issuer');
    expectRefused(signPropelAuthToken(claims({ iss: `${ISSUER}/` })), 'unexpected issuer');
  });

  test('allows 60 seconds of clock skew on expiry, and no more', () => {
    expect(() => verifyPropelAuthToken(signPropelAuthToken(claims({ exp: NOW - 59 })), config, NOW)).not.toThrow();
    expectRefused(signPropelAuthToken(claims({ exp: NOW - 60 })), 'expired');
    expectRefused(signPropelAuthToken(claims({ exp: undefined })), 'expired');
  });

  test('allows 60 seconds of clock skew on issue time, and no more', () => {
    expect(() => verifyPropelAuthToken(signPropelAuthToken(claims({ iat: NOW + 60 })), config, NOW)).not.toThrow();
    expectRefused(signPropelAuthToken(claims({ iat: NOW + 61 })), 'issued in the future');
  });

  test('refuses a token without a user id', () => {
    expectRefused(signPropelAuthToken(claims({ user_id: undefined })), 'no user_id');
    expectRefused(signPropelAuthToken(claims({ user_id: '' })), 'no user_id');
  });

  test('refuses what is not a JWT', () => {
    expectRefused('not-a-token', 'not a JWT');
    expectRefused('a.b', 'not a JWT');
    expectRefused('%%%.e30.sig', 'malformed token header');
  });
});

describe('unverifiedIssuer', () => {
  test('reads iss without checking anything', () => {
    expect(unverifiedIssuer(signPropelAuthToken(claims()))).toBe(ISSUER);
  });

  test('is undefined for what is not a JWT, or has no iss', () => {
    expect(unverifiedIssuer('not-a-token')).toBeUndefined();
    expect(unverifiedIssuer(signPropelAuthToken(claims({ iss: undefined })))).toBeUndefined();
  });
});
