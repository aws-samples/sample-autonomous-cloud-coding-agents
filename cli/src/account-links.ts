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

import { type DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { documentClient } from './dynamo-clients';
import { CliError } from './errors';
import { getStackOutputs } from './stack-outputs';

/** The user-mapping table of each surface: the stack output that names it, and its partition key. */
const SURFACES = [
  { surface: 'Slack', output: 'SlackUserMappingTableName', identityAttr: 'slack_identity' },
  { surface: 'Linear', output: 'LinearUserMappingTableName', identityAttr: 'linear_identity' },
  { surface: 'Jira', output: 'JiraUserMappingTableName', identityAttr: 'jira_identity' },
] as const;

/**
 * The user-mapping tables of a stack, by the stack output that names each: null where the stack
 * has no such table. The links of a user are in the tables of the stack that deploys the user's
 * pool, so a stack whose `UserPoolId` output is not `userPoolId` is refused.
 */
export async function linkTablesOfPool(
  region: string,
  stackName: string,
  userPoolId: string,
): Promise<Record<'UserPoolId' | typeof SURFACES[number]['output'], string | null>> {
  const outputs = await getStackOutputs(region, stackName, ['UserPoolId', ...SURFACES.map((s) => s.output)]);
  if (outputs.UserPoolId !== userPoolId) {
    throw new CliError(
      `Stack '${stackName}' is not the deployment of user pool ${userPoolId} (its UserPoolId output is ${outputs.UserPoolId ?? 'absent'}). `
      + "Pass the --stack-name of that pool's deployment, or configure the CLI for this stack.",
    );
  }
  return outputs;
}

/**
 * Ends the Slack, Linear and Jira account links of a platform user. Each of the user's rows in
 * a user-mapping table gets the status `revoked` and stays in the table; linking the identity
 * again writes its row anew.
 *
 * The tables are those of {@link linkTablesOfPool}: for a stack of another pool nothing is
 * written.
 *
 * Returns, for each surface, the number of links this call ended. A link that was ended before
 * is not counted and keeps its time. The number is null where the stack has no such table: the
 * integration is not deployed.
 */
export async function revokeAccountLinks(
  region: string,
  stackName: string,
  userPoolId: string,
  platformUserId: string,
): Promise<{ surface: string; revoked: number | null }[]> {
  const outputs = await linkTablesOfPool(region, stackName, userPoolId);
  const ddb = documentClient(region);
  const revokedAt = new Date().toISOString();
  const counts: { surface: string; revoked: number | null }[] = [];
  for (const { surface, output, identityAttr } of SURFACES) {
    const tableName = outputs[output];
    counts.push({
      surface,
      revoked: tableName ? await revokeRows(ddb, tableName, identityAttr, platformUserId, revokedAt) : null,
    });
  }
  return counts;
}

/** Marks the user's rows of one table revoked, and returns how many it marked. */
async function revokeRows(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  identityAttr: string,
  platformUserId: string,
  revokedAt: string,
): Promise<number> {
  let revoked = 0;
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: tableName,
      IndexName: 'PlatformUserIndex',
      KeyConditionExpression: 'platform_user_id = :user',
      ExpressionAttributeValues: { ':user': platformUserId },
      ProjectionExpression: identityAttr,
      ExclusiveStartKey: startKey,
    }));
    for (const row of page.Items ?? []) {
      try {
        await ddb.send(new UpdateCommand({
          TableName: tableName,
          Key: { [identityAttr]: row[identityAttr] },
          UpdateExpression: 'SET #status = :revoked, revoked_at = :now',
          // The index follows the table with a delay, so the table decides: the write applies
          // only to a row that is still this user's link and has not been ended.
          ConditionExpression: 'platform_user_id = :user AND (attribute_not_exists(#status) OR #status <> :revoked)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':user': platformUserId, ':revoked': 'revoked', ':now': revokedAt },
        }));
        revoked += 1;
      } catch (err) {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      }
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return revoked;
}
