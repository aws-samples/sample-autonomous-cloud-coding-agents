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
 * Lambda REQUEST authorizer for the user routes when the stack trusts a PropelAuth project
 * (`propelAuth*` context): it lets in EITHER a Cognito id token, as the Cognito authorizer it
 * replaces did, OR a PropelAuth access token for a member of the stack's org.
 *
 * Both answer with `context.userId`, which handlers read through `extractUserId`, so no handler
 * changes. A Cognito user keeps their `sub` as user id and their groups in `context.groups`
 * (`extractUserGroups`). A PropelAuth user is `propelauth-<user_id>`, which cannot be a Cognito
 * `sub`, and has no groups.
 *
 * API Gateway does not cache its answers (a cached Allow would outlive the token). An Allow still
 * names the whole stage, not only the method that asked, so caching can be turned back on safely.
 */

import { CognitoJwtVerifier } from 'aws-jwt-verify';
import type { APIGatewayAuthorizerResult, APIGatewayRequestAuthorizerEvent } from 'aws-lambda';
import { getHeader } from './shared/gateway';
import { logger } from './shared/logger';
import {
  PropelAuthTokenError,
  unverifiedIssuer,
  verifyPropelAuthToken,
  type PropelAuthConfig,
} from './shared/propelauth-token';

/** The prefix of a PropelAuth user's platform user id. */
export const PROPELAUTH_USER_PREFIX = 'propelauth-';

const propelAuth: PropelAuthConfig = {
  issuer: process.env.PROPELAUTH_ISSUER!,
  verifierKeyPem: process.env.PROPELAUTH_VERIFIER_KEY_PEM!,
  orgId: process.env.PROPELAUTH_ORG_ID!,
};

// Any app client of the pool, as the Cognito authorizer allowed: the CLI's and the operator
// console's. Created once per container, so the pool's JWKS is cached across warm invocations.
const cognitoVerifier = CognitoJwtVerifier.create({
  userPoolId: process.env.USER_POOL_ID!,
  tokenUse: 'id',
  clientId: null,
});

/** `arn:aws:execute-api:<region>:<account>:<api>/<stage>/*`: every route of the stage that asked. */
export function stageWildcard(methodArn: string): string {
  const [arnPrefix, path] = methodArn.split(/:(?=[^:]*$)/);
  const [apiId, stage] = path.split('/');
  return `${arnPrefix}:${apiId}/${stage}/*`;
}

function allow(principalId: string, methodArn: string, context: Record<string, string>): APIGatewayAuthorizerResult {
  return {
    principalId,
    policyDocument: {
      Version: '2012-10-17',
      Statement: [{ Action: 'execute-api:Invoke', Effect: 'Allow', Resource: stageWildcard(methodArn) }],
    },
    context,
  };
}

/** Thrown to make API Gateway answer 401, as the Cognito authorizer does for a bad token. */
const UNAUTHORIZED = 'Unauthorized';

export async function handler(event: APIGatewayRequestAuthorizerEvent): Promise<APIGatewayAuthorizerResult> {
  const token = (getHeader(event.headers, 'Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    logger.warn('No Authorization token');
    throw new Error(UNAUTHORIZED);
  }

  if (unverifiedIssuer(token) === propelAuth.issuer) {
    try {
      const principal = verifyPropelAuthToken(token, propelAuth);
      const userId = `${PROPELAUTH_USER_PREFIX}${principal.userId}`;
      return allow(userId, event.methodArn, { userId, ...(principal.email && { email: principal.email }) });
    } catch (err) {
      if (!(err instanceof PropelAuthTokenError)) logger.error('PropelAuth verification error', { error: String(err) });
      else logger.warn('PropelAuth token refused', { reason: err.message });
      throw new Error(UNAUTHORIZED, { cause: err });
    }
  }

  try {
    const payload = await cognitoVerifier.verify(token);
    const groups = payload['cognito:groups'];
    return allow(payload.sub, event.methodArn, {
      userId: payload.sub,
      ...(Array.isArray(groups) && groups.length > 0 && { groups: groups.join(',') }),
    });
  } catch (err) {
    logger.warn('Cognito token refused', { error: String(err) });
    throw new Error(UNAUTHORIZED, { cause: err });
  }
}
