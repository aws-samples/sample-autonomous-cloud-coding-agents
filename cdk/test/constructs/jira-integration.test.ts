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
import * as s3 from 'aws-cdk-lib/aws-s3';
import { JiraIntegration } from '../../src/constructs/jira-integration';

describe('JiraIntegration construct', () => {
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
    });
    const orchestrationTable = new dynamodb.Table(stack, 'OrchestrationTable', {
      partitionKey: { name: 'orchestration_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sub_issue_id', type: dynamodb.AttributeType.STRING },
    });
    const userConcurrencyTable = new dynamodb.Table(stack, 'UserConcurrencyTable', {
      partitionKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
    });

    new JiraIntegration(stack, 'JiraIntegration', {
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
      orchestrationTable,
      userConcurrencyTable,
      maxConcurrentTasksPerUser: 7,
      attachmentsBucket: new s3.Bucket(stack, 'AttachmentsBucket'),
    });

    template = Template.fromStack(stack);
  });

  // The logical IDs of a deployed stack: under another ID or key the table is replaced and its rows are lost.
  test.each<[string, string, string | undefined, string[]]>([
    ['JiraIntegrationProjectMappingTable2A2BCC03', 'jira_project_identity', undefined, []],
    ['JiraIntegrationUserMappingTable50D682D2', 'jira_identity', 'ttl', ['PlatformUserIndex']],
    ['JiraIntegrationWorkspaceRegistryTableFF87F094', 'jira_cloud_id', undefined, []],
    ['JiraIntegrationWebhookDedupTable06C09AAB', 'dedup_key', 'ttl', []],
  ])('table %s: partition key %s, TTL attribute %s, indexes %j, DeletionPolicy Delete', (logicalId, partitionKey, ttlAttribute, indexNames) => {
    const table = template.toJSON().Resources[logicalId];
    expect(table).toMatchObject({ Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Delete' });
    expect(table.Properties.KeySchema).toEqual([{ AttributeName: partitionKey, KeyType: 'HASH' }]);
    expect(table.Properties.TimeToLiveSpecification?.AttributeName).toBe(ttlAttribute);
    expect((table.Properties.GlobalSecondaryIndexes ?? []).map((index: { IndexName: string }) => index.IndexName)).toEqual(indexNames);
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
      .filter(([logicalId]) => logicalId.startsWith('JiraIntegrationLinkFn')).map(([, resource]) => resource);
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

  test('creates one Secrets Manager secret (webhook signing) — OAuth tokens are CLI-created at runtime', () => {
    template.resourceCountIs('AWS::SecretsManager::Secret', 1);
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Description: Match.stringLikeRegexp('Jira webhook signing secret'),
    });
  });

  // A structured initial value avoids seeding a bare signing-key-shaped
  // secret. Setup unconditionally replaces the complete value; no runtime
  // code interprets the marker key.
  test('webhook secret seeds a non-signing JSON placeholder', () => {
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      GenerateSecretString: Match.objectLike({
        // secretStringTemplate pins the non-operational initial JSON shape.
        SecretStringTemplate: Match.stringLikeRegexp('abca_jira_webhook_placeholder'),
        GenerateStringKey: 'value',
      }),
    });
  });

  test('every Lambda carries ABCA_COMPONENT=webhook via ComponentUaAspect (#319)', () => {
    // The Jira integration was the one integration missing ComponentUaAspect,
    // so its Lambdas fell back to the `api` label. Match slack/linear/github.
    const functions = template.findResources('AWS::Lambda::Function');
    const fnIds = Object.keys(functions);
    expect(fnIds.length).toBeGreaterThan(0);
    for (const fnId of fnIds) {
      const envVars = functions[fnId].Properties.Environment?.Variables ?? {};
      expect(envVars).toHaveProperty('ABCA_COMPONENT', 'webhook');
    }
  });

  test('wires the shared orchestration table into the webhook processor', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          ORCHESTRATION_TABLE_NAME: Match.anyValue(),
        }),
      },
    });
  });

  test('wires the user concurrency budget into the webhook processor', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          USER_CONCURRENCY_TABLE_NAME: Match.anyValue(),
          MAX_CONCURRENT_TASKS_PER_USER: '7',
        }),
      },
    });
  });

  test('the webhook processor may put and delete attachment objects and holds no other S3 access', () => {
    const statements = Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([logicalId]) => logicalId.startsWith('JiraIntegrationWebhookProcessorFn'))
      .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement as Array<{ Action: string | string[]; Resource: unknown }>);
    const onTheBucket = statements.filter(statement => JSON.stringify(statement.Resource).includes('AttachmentsBucket'));
    expect(onTheBucket).toEqual([{
      Action: ['s3:PutObject', 's3:DeleteObject'],
      Effect: 'Allow',
      Resource: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [expect.stringMatching(/^AttachmentsBucket/), 'Arn'] }, '/attachments/*']] },
    }]);
    expect(statements.flatMap(statement => statement.Action).filter(action => action.startsWith('s3:'))).toEqual(['s3:PutObject', 's3:DeleteObject']);
  });
});
