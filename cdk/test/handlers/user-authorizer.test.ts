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

// The user authorizer: a Cognito id token of the pool or a PropelAuth token for the stack's org.
// The real aws-jwt-verify checks the Cognito tokens, signed with a pool key made when the test
// runs; a download of the pool's keys (its only network call) is refused.

import * as crypto from 'crypto';
import type { APIGatewayRequestAuthorizerEvent } from 'aws-lambda';
import { propelAuthKeys, signPropelAuthToken } from './shared/propelauth-test-tokens';

const mockPoolKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const mockKeyId = 'pool-key-1';
const mockDownloadKeys = jest.fn().mockRejectedValue(new Error('this test must not download signing keys'));

jest.mock('aws-jwt-verify', () => {
  const actual = jest.requireActual('aws-jwt-verify');
  const { SimpleJwksCache } = jest.requireActual('aws-jwt-verify/jwk');
  return {
    CognitoJwtVerifier: {
      create: (options: unknown) => {
        const verifier = actual.CognitoJwtVerifier.create(options, {
          jwksCache: new SimpleJwksCache({ fetcher: { fetch: mockDownloadKeys } }),
        });
        verifier.cacheJwks({
          keys: [{ ...mockPoolKeys.publicKey.export({ format: 'jwk' }), kid: mockKeyId, alg: 'RS256', use: 'sig' }],
        });
        return verifier;
      },
    },
  };
});

const ISSUER = 'https://auth.example.com';
const ORG = 'org-1';
process.env.USER_POOL_ID = 'us-east-1_pool';
process.env.PROPELAUTH_ISSUER = ISSUER;
process.env.PROPELAUTH_VERIFIER_KEY_PEM = propelAuthKeys.publicKeyPem;
process.env.PROPELAUTH_ORG_ID = ORG;

// eslint-disable-next-line import-x/order -- loaded after the PROPELAUTH_* variables it reads at load are set
import { handler, stageWildcard } from '../../src/handlers/user-authorizer';

const POOL_ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_pool';
const METHOD_ARN = 'arn:aws:execute-api:us-east-1:123456789012:api-id/v1/GET/tasks/abc';
const now = () => Math.floor(Date.now() / 1000);

function cognitoIdToken(claims: Record<string, unknown> = {}): string {
  const encode = (part: object): string => Buffer.from(JSON.stringify(part)).toString('base64url');
  const signed = [
    encode({ alg: 'RS256', kid: mockKeyId }),
    encode({ iss: POOL_ISSUER, sub: 'cognito-user', aud: 'any-client', token_use: 'id', iat: now(), exp: now() + 3600, ...claims }),
  ].join('.');
  return `${signed}.${crypto.sign('sha256', Buffer.from(signed), mockPoolKeys.privateKey).toString('base64url')}`;
}

function propelAuthToken(claims: Record<string, unknown> = {}): string {
  return signPropelAuthToken({
    iss: ISSUER,
    iat: now(),
    exp: now() + 1800,
    user_id: 'pa-user',
    email: 'sam@example.com',
    org_id_to_org_member_info: { [ORG]: { org_id: ORG } },
    ...claims,
  });
}

function authorize(authorization?: string) {
  return handler({
    type: 'REQUEST',
    methodArn: METHOD_ARN,
    headers: authorization === undefined ? {} : { Authorization: authorization },
  } as unknown as APIGatewayRequestAuthorizerEvent);
}

describe('user-authorizer', () => {
  let stdout: jest.SpyInstance;
  beforeEach(() => {
    stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    stdout.mockRestore();
    expect(mockDownloadKeys).not.toHaveBeenCalled();
  });

  test('lets in a PropelAuth member of the org as propelauth-<user_id>, for every route of the stage', async () => {
    const result = await authorize(`Bearer ${propelAuthToken()}`);
    expect(result).toEqual({
      principalId: 'propelauth-pa-user',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{
          Action: 'execute-api:Invoke',
          Effect: 'Allow',
          Resource: 'arn:aws:execute-api:us-east-1:123456789012:api-id/v1/*',
        }],
      },
      context: { userId: 'propelauth-pa-user', email: 'sam@example.com' },
    });
  });

  test('refuses a PropelAuth user of another org with 401', async () => {
    await expect(authorize(`Bearer ${propelAuthToken({ org_id_to_org_member_info: { 'org-2': {} } })}`))
      .rejects.toThrow('Unauthorized');
    expect(stdout.mock.calls.join('')).toContain('not a member of this org');
  });

  test('refuses a token that claims the PropelAuth issuer but is not signed by its key', async () => {
    const forged = signPropelAuthToken(
      { iss: ISSUER, iat: now(), exp: now() + 60, user_id: 'x', org_id_to_org_member_info: { [ORG]: {} } },
      { key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey },
    );
    await expect(authorize(`Bearer ${forged}`)).rejects.toThrow('Unauthorized');
  });

  test('lets in a Cognito id token from any app client of the pool, with its sub and groups', async () => {
    const result = await authorize(`Bearer ${cognitoIdToken({ 'cognito:groups': ['Platform', 'FinOps'] })}`);
    expect(result.principalId).toBe('cognito-user');
    expect(result.context).toEqual({ userId: 'cognito-user', groups: 'Platform,FinOps' });
    expect(result.policyDocument.Statement[0]).toMatchObject({ Effect: 'Allow' });
  });

  test('refuses a Cognito access token, as the Cognito authorizer did', async () => {
    await expect(authorize(`Bearer ${cognitoIdToken({ token_use: 'access' })}`)).rejects.toThrow('Unauthorized');
  });

  test('refuses a request without a token', async () => {
    await expect(authorize()).rejects.toThrow('Unauthorized');
    await expect(authorize('Bearer ')).rejects.toThrow('Unauthorized');
  });

  test('refuses a token from neither issuer', async () => {
    await expect(authorize(`Bearer ${propelAuthToken({ iss: 'https://evil.example.com' })}`)).rejects.toThrow('Unauthorized');
  });
});

describe('stageWildcard', () => {
  test('names every route of the stage that asked', () => {
    expect(stageWildcard('arn:aws:execute-api:eu-west-1:111122223333:abc123/v1/POST/tasks/x/nudge'))
      .toBe('arn:aws:execute-api:eu-west-1:111122223333:abc123/v1/*');
  });
});
