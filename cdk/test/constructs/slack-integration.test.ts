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
      taskTable,
      taskEventsTable,
    });

    template = Template.fromStack(stack);
  });

  test('creates three Slack DynamoDB tables (installation + user mapping + channel mapping)', () => {
    // TaskTable + TaskEventsTable + SlackInstallation + SlackUserMapping + SlackChannelMapping = 5
    template.resourceCountIs('AWS::DynamoDB::Table', 5);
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
              StringLike: {
                'secretsmanager:Name': ['bgagent/TestStack/slack/*', 'bgagent/slack/*'],
              },
            },
          }),
          Match.objectLike({
            Action: 'secretsmanager:CreateSecret',
            Effect: 'Allow',
            Condition: {
              StringLike: { 'secretsmanager:Name': ['bgagent-claims/slack/*'] },
              StringEquals: { 'aws:RequestTag/bgagent:deployment': 'TestStack' },
            },
          }),
        ]),
      },
    });
  });
});

describe('SlackIntegration secret grants (#1085)', () => {
  function build(legacySecretGrants?: boolean, stackName = 'abca-a'): string {
    const stack = new Stack(new App(), stackName);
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
      taskTable,
      taskEventsTable,
      ...(legacySecretGrants === undefined ? {} : { legacySecretGrants }),
    });
    return JSON.stringify(Template.fromStack(stack).toJSON());
  }

  test('bot tokens are readable under the deployment name, and the account-wide name stays by default', () => {
    const json = build();
    expect(json).toContain(':secret:bgagent/abca-a/slack/*');
    expect(json).toContain(':secret:bgagent/slack/*');
  });

  test('retiring the legacy grants leaves only the deployment name and the claim secrets', () => {
    const json = build(false);
    expect(json).toContain(':secret:bgagent/abca-a/slack/*');
    expect(json).not.toContain(':secret:bgagent/slack/*');
    expect(json).not.toMatch(/"bgagent\/slack\/\*"/);
    // The ownership claim stays readable and creatable by the OAuth callback.
    expect(json).toContain(':secret:bgagent-claims/slack/*');
    expect(json).toContain('bgagent-claims/slack/*');
  });

  test('with the legacy grants retired, a second deployment holds no grant on the first one\'s bot tokens', () => {
    const loser = build(false, 'abca-b');
    expect(loser).toContain(':secret:bgagent/abca-b/slack/*');
    expect(loser).not.toContain('bgagent/abca-a/');
    expect(loser).not.toContain(':secret:bgagent/slack/*');
  });

  test('the events function can read and delete the workspace claim, to release it on uninstall', () => {
    const stack = new Stack(new App(), 'abca-a');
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
    new SlackIntegration(stack, 'SlackIntegration', { api, userPool, taskTable, taskEventsTable, legacySecretGrants: false });
    const policies = Template.fromStack(stack).findResources('AWS::IAM::Policy');
    const statements = Object.values(policies).flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: unknown[] } } }).Properties.PolicyDocument.Statement) as Array<{ Action: string | string[]; Resource: unknown; Condition?: unknown }>;
    const release = statements.filter((st) => {
      const actions = ([] as string[]).concat(st.Action);
      return actions.includes('secretsmanager:DeleteSecret') && JSON.stringify(st.Resource).includes('bgagent-claims/slack/*');
    });
    // Deleting needs the claim to be tagged with this deployment; reading any claim is unconditioned.
    expect(release).toHaveLength(1);
    expect(release[0].Action).toBe('secretsmanager:DeleteSecret');
    expect(release[0].Condition).toEqual({ StringEquals: { 'secretsmanager:ResourceTag/bgagent:deployment': 'abca-a' } });
    const read = statements.filter((st) => st.Action === 'secretsmanager:GetSecretValue' && JSON.stringify(st.Resource).includes('bgagent-claims/slack/*'));
    expect(read.length).toBeGreaterThan(0);
    for (const st of read) expect(st.Condition).toBeUndefined();
  });
});
