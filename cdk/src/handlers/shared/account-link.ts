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

import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { GetCommand, PutCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { ulid } from 'ulid';
import { extractUserId } from './gateway';
import { logger } from './logger';
import { ErrorCode, errorResponse, successResponse } from './response';
import { makeClient, makeDocClient } from './ua';
import { parseBody } from './validation';

const ddb = makeDocClient();
const cognito = makeClient(CognitoIdentityProviderClient);

/** Longest code a request may carry. The codes the surfaces issue are much shorter. */
const MAX_CODE_LENGTH = 64;

/** What differs between the account-link handlers of the surfaces. */
export interface LinkSpec {
  /** The surface's name in the log lines and in the success message. */
  readonly surface: string;
  readonly tableName: string;
  /** Partition key of the user-mapping table. */
  readonly identityAttr: string;
  /** Attribute of the workspace, site or team. The mapping's key is `<tenant>#<user>`. */
  readonly tenantAttr: string;
  /** Attribute of the surface's user id. */
  readonly userAttr: string;
  /** Attributes of the pending row that the response returns, in this order. */
  readonly responseAttrs: readonly string[];
  /** Fixed attributes of the mapping row. */
  readonly mappingExtras: Readonly<Record<string, string>>;
  /** Whether `dry_run: true` in the body previews the identity without linking. */
  readonly dryRun: boolean;
  readonly upperCaseCode: boolean;
}

/**
 * The handler of `POST /v1/<surface>/link`: the signed-in user redeems a pending link
 * code. It deletes the pending row and maps the surface identity stored with the code
 * to that user. A code is redeemed once: the delete is conditional, and of several
 * requests with one code only the one whose delete succeeds maps.
 *
 * The caller must be an enabled user of the pool `USER_POOL_ID` when the request
 * arrives: a token that is still valid does not show it, so the handler asks the pool.
 */
export function makeLinkHandler(spec: LinkSpec): (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult> {
  return async (event) => {
    const requestId = ulid();

    try {
      const userId = extractUserId(event);
      if (!userId) {
        return errorResponse(401, ErrorCode.UNAUTHORIZED, 'Authentication required.', requestId);
      }

      const body = parseBody<{ code: string; dry_run?: boolean }>(event.body ?? null);
      if (typeof body?.code !== 'string' || !body.code) {
        return errorResponse(400, ErrorCode.VALIDATION_ERROR, 'Request body must include a "code" field.', requestId);
      }

      const code = spec.upperCaseCode ? body.code.trim().toUpperCase() : body.code.trim();
      if (code.length > MAX_CODE_LENGTH) {
        return errorResponse(400, ErrorCode.VALIDATION_ERROR, `The "code" field must be at most ${MAX_CODE_LENGTH} characters.`, requestId);
      }

      // The token's `cognito:username` is the name the pool holds the user under. Where
      // the request carries none (an authorizer that passes a user id and no claims), the
      // user id stands in: the pool finds its own users by it.
      const tokenUsername = event.requestContext.authorizer?.claims?.['cognito:username'];
      let enabled = false;
      try {
        enabled = (await cognito.send(new AdminGetUserCommand({
          UserPoolId: process.env.USER_POOL_ID,
          Username: typeof tokenUsername === 'string' && tokenUsername ? tokenUsername : userId,
        }))).Enabled === true;
      } catch (err) {
        if ((err as { name?: string })?.name !== 'UserNotFoundException') {
          logger.error(`${spec.surface} link could not read the Cognito user`, {
            platform_user_id: userId,
            error: err instanceof Error ? err.message : String(err),
            request_id: requestId,
          });
          return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Internal server error.', requestId);
        }
      }
      if (!enabled) {
        logger.warn(`${spec.surface} link refused: the Cognito user is disabled or gone`, { platform_user_id: userId, request_id: requestId });
        return errorResponse(403, ErrorCode.FORBIDDEN, 'Your account is not active.', requestId);
      }

      const pendingKey = { [spec.identityAttr]: `pending#${code}` };
      const nowSeconds = Math.floor(Date.now() / 1000);
      const refuse = () => {
        logger.warn(`${spec.surface} link code refused`, { platform_user_id: userId, request_id: requestId });
        return errorResponse(404, ErrorCode.VALIDATION_ERROR, 'Invalid or expired link code.', requestId);
      };

      let pending = (await ddb.send(new GetCommand({ TableName: spec.tableName, Key: pendingKey, ConsistentRead: true }))).Item;

      // DynamoDB TTL deletes lazily, so an expired code can still be in the table.
      if (!pending || pending.status !== 'pending' || typeof pending.ttl !== 'number' || pending.ttl < nowSeconds) {
        return refuse();
      }

      const preview = spec.dryRun && body.dry_run === true;
      if (!preview) {
        // The claim. DynamoDB deletes the row for one request only, under the same test
        // as above, and that request maps the row the delete returns. `status` and `ttl`
        // are reserved words in an expression.
        try {
          pending = (await ddb.send(new DeleteCommand({
            TableName: spec.tableName,
            Key: pendingKey,
            ConditionExpression: '#status = :pending AND #ttl >= :now',
            ExpressionAttributeNames: { '#status': 'status', '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':pending': 'pending', ':now': nowSeconds },
            ReturnValues: 'ALL_OLD',
          }))).Attributes;
        } catch (err) {
          if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') throw err;
          pending = undefined;
        }
        if (!pending) return refuse();
      }

      const tenant = pending[spec.tenantAttr] as string;
      const user = pending[spec.userAttr] as string;
      const fields = Object.fromEntries(spec.responseAttrs.map(
        (attr) => [attr, attr === spec.tenantAttr || attr === spec.userAttr ? pending[attr] : (pending[attr] ?? '')],
      ));

      if (preview) {
        return successResponse(200, { dry_run: true, ...fields }, requestId);
      }

      const now = new Date().toISOString();

      // Linking an identity again replaces its mapping.
      const replaced = (await ddb.send(new PutCommand({
        TableName: spec.tableName,
        Item: {
          [spec.identityAttr]: `${tenant}#${user}`,
          platform_user_id: userId,
          [spec.tenantAttr]: tenant,
          [spec.userAttr]: user,
          linked_at: now,
          ...spec.mappingExtras,
        },
        ReturnValues: 'ALL_OLD',
      }))).Attributes;

      if (replaced?.platform_user_id && replaced.platform_user_id !== userId) {
        logger.warn(`${spec.surface} account link replaced the link of another platform user`, {
          platform_user_id: userId,
          replaced_platform_user_id: replaced.platform_user_id,
          [spec.tenantAttr]: tenant,
          [spec.userAttr]: user,
          request_id: requestId,
        });
      }

      logger.info(`${spec.surface} account linked`, {
        platform_user_id: userId,
        [spec.tenantAttr]: tenant,
        [spec.userAttr]: user,
      });

      return successResponse(200, { message: `${spec.surface} account linked successfully.`, ...fields, linked_at: now }, requestId);
    } catch (err) {
      logger.error(`${spec.surface} link handler failed`, {
        error: err instanceof Error ? err.message : String(err),
        request_id: requestId,
      });
      return errorResponse(500, ErrorCode.INTERNAL_ERROR, 'Internal server error.', requestId);
    }
  };
}
