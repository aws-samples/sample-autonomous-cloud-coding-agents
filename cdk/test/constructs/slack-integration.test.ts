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

import { App, Stack } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { SlackIntegration } from '../../src/constructs/slack-integration';

describe('SlackIntegration construct', () => {
  let template: Template;

  beforeAll(() => {
    const app = new App();
    const stack = new Stack(app, 'TestStack');

    const api = new apigw.RestApi(stack, 'TestApi');
    const userPool = new cognito.UserPool(stack, 'TestUserPool');
    const taskTable = new dynamodb.Table(stack, 'TaskTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    });
    const taskEventsTable = new dynamodb.Table(stack, 'TaskEventsTable', {
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
      stream: dynamodb.StreamViewType.NEW_IMAGE,
    });

    new SlackIntegration(stack, 'SlackIntegration', {
      api,
      userPool,
      linkAuthorizer: new apigw.CognitoUserPoolsAuthorizer(stack, 'TestAuthorizer', { cognitoUserPools: [userPool] }),
      taskTable,
      taskEventsTable,
      // The repo and budget tables are outside the stack.
      repoTable: dynamodb.Table.fromTableName(stack, 'RepoTable', 'Repos'),
      budgetTable: dynamodb.Table.fromTableName(stack, 'BudgetTable', 'Budgets'),
      guardrailId: 'gr-abc123',
      guardrailVersion: '1',
    });

    template = Template.fromStack(stack);
  });

  test('creates three Slack DynamoDB tables (installation + user mapping + channel mapping)', () => {
    // TaskTable + TaskEventsTable + SlackInstallation + SlackUserMapping + SlackChannelMapping = 5
    template.resourceCountIs('AWS::DynamoDB::Table', 5);
  });

  // The logical IDs of a deployed stack: under another ID or key the table is replaced and its rows are lost.
  test.each<[string, string, string | undefined, string[]]>([
    ['SlackIntegrationInstallationTableFEA78EC1', 'team_id', 'ttl', []],
    ['SlackIntegrationUserMappingTable72394219', 'slack_identity', 'ttl', ['PlatformUserIndex']],
    ['SlackIntegrationChannelMappingTable498891AF', 'channel_id', undefined, []],
  ])('table %s: partition key %s, TTL attribute %s, indexes %j, DeletionPolicy Delete', (logicalId, partitionKey, ttlAttribute, indexNames) => {
    const table = template.toJSON().Resources[logicalId];
    expect(table).toMatchObject({ Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Delete' });
    expect(table.Properties.KeySchema).toEqual([{ AttributeName: partitionKey, KeyType: 'HASH' }]);
    expect(table.Properties.TimeToLiveSpecification?.AttributeName).toBe(ttlAttribute);
    expect((table.Properties.GlobalSecondaryIndexes ?? []).map((index: { IndexName: string }) => index.IndexName)).toEqual(indexNames);
  });

  test('command processor receives the channel-mapping table env var', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          SLACK_CHANNEL_MAPPING_TABLE_NAME: Match.anyValue(),
        }),
      },
    });
  });

  test('creates 6 Lambda functions', () => {
    // oauth-callback, events, commands, command-processor, link, interactions
    // (outbound notify runs on FanOutConsumer as a dispatcher, not its own fn)
    template.resourceCountIs('AWS::Lambda::Function', 6);
  });

  test('creates API Gateway resources under /slack', () => {
    // Verify /slack/* routes exist
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'slack',
    });
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'commands',
    });
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'events',
    });
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'link',
    });
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'interactions',
    });
  });

  test('POST on link is behind the authorizer handed to the construct, the only one in the stack', () => {
    const authorizers = Object.keys(template.findResources('AWS::ApiGateway::Authorizer'));
    expect(authorizers).toEqual([expect.stringMatching(/^TestAuthorizer/)]);
    const resources = Object.keys(template.findResources('AWS::ApiGateway::Resource', { Properties: { PathPart: 'link' } }));
    expect(resources).toHaveLength(1);
    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'POST',
      ResourceId: { Ref: resources[0] },
      AuthorizationType: 'COGNITO_USER_POOLS',
      AuthorizerId: { Ref: authorizers[0] },
    });
  });

  test('the link function gets the id of the user pool and may read a user of that pool, its only Cognito action', () => {
    const ofLinkFn = (type: string) => Object.entries(template.findResources(type))
      .filter(([logicalId]) => logicalId.startsWith('SlackIntegrationSlackLinkFn')).map(([, resource]) => resource);
    const functions = ofLinkFn('AWS::Lambda::Function');
    expect(functions).toHaveLength(1);
    expect(functions[0].Properties.Environment.Variables.USER_POOL_ID).toEqual({ Ref: expect.stringMatching(/^TestUserPool/) });
    const statements = ofLinkFn('AWS::IAM::Policy')
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement as Array<{ Action: string | string[] }>);
    expect(statements.filter((statement) => [statement.Action].flat().some((action) => action.startsWith('cognito-idp:')))).toEqual([{
      Action: 'cognito-idp:AdminGetUser',
      Effect: 'Allow',
      Resource: { 'Fn::GetAtt': [expect.stringMatching(/^TestUserPool/), 'Arn'] },
    }]);
  });

  test('slash command handler has 3-second timeout', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Timeout: 3,
      Environment: {
        Variables: Match.objectLike({
          SLACK_SIGNING_SECRET_ARN: Match.anyValue(),
          SLACK_COMMAND_PROCESSOR_FUNCTION_NAME: Match.anyValue(),
        }),
      },
    });
  });

  test('construct no longer owns a TaskEventsTable stream consumer', () => {
    // This construct used to own ``SlackNotifyFn`` plus its
    // own ``DynamoEventSource`` on ``TaskEventsTable``. Outbound Slack
    // delivery now runs through ``FanOutConsumer`` as a per-channel
    // dispatcher so ``TaskEventsTable`` stays within the DynamoDB
    // one-reader-per-shard practical limit. The assertion pins that the
    // migration did not regress: this construct must not create any
    // ``AWS::Lambda::EventSourceMapping`` at all.
    template.resourceCountIs('AWS::Lambda::EventSourceMapping', 0);
  });

  test('creates 3 Secrets Manager secrets for Slack App credentials', () => {
    template.resourceCountIs('AWS::SecretsManager::Secret', 3);
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Description: Match.stringLikeRegexp('signing secret'),
    });
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Description: Match.stringLikeRegexp('client secret'),
    });
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Description: Match.stringLikeRegexp('client ID'),
    });
  });

  test('OAuth callback has Secrets Manager permissions', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'secretsmanager:CreateSecret',
            Effect: 'Allow',
            Condition: {
              StringLike: { 'secretsmanager:Name': 'bgagent/slack/*' },
            },
          }),
        ]),
      },
    });
  });
});
