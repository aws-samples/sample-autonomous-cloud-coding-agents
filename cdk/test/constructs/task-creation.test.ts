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
import { Template } from 'aws-cdk-lib/assertions';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { JiraIntegration } from '../../src/constructs/jira-integration';
import { LinearIntegration } from '../../src/constructs/linear-integration';
import { SlackIntegration } from '../../src/constructs/slack-integration';
import { grantTaskCreation, taskCreationEnvironment, TaskCreationInputs } from '../../src/constructs/task-creation';

const tableArn = (name: string) => `arn:aws:dynamodb:us-east-1:123456789012:table/${name}`;
const USER_POOL_ARN = 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_pool';
const ORCHESTRATOR_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:orchestrator:live';
/** The keys under `attachments/` of the bucket, which is itself named `attachments`. */
const ATTACHMENT_OBJECTS_ARN = 'arn:aws:s3:::attachments/attachments/*';

/** The required inputs, as resources from outside the stack: their names and ARNs are literal. */
function minimalInputs(stack: Stack): TaskCreationInputs {
  return {
    taskTable: dynamodb.Table.fromTableArn(stack, 'Tasks', tableArn('Tasks')),
    taskEventsTable: dynamodb.Table.fromTableArn(stack, 'TaskEvents', tableArn('TaskEvents')),
    userPool: cognito.UserPool.fromUserPoolArn(stack, 'UserPool', USER_POOL_ARN),
    repoTable: dynamodb.Table.fromTableArn(stack, 'Repos', tableArn('Repos')),
    budgetTable: dynamodb.Table.fromTableArn(stack, 'Budgets', tableArn('Budgets')),
    guardrailId: 'gr-1',
    guardrailVersion: '3',
  };
}

/** Every input but the bucket, which the Slack construct does not take. */
function inputsWithoutBucket(stack: Stack): TaskCreationInputs {
  return {
    ...minimalInputs(stack),
    orchestratorFunctionArn: ORCHESTRATOR_ARN,
    taskRetentionDays: 30,
  };
}

function allInputs(stack: Stack): TaskCreationInputs {
  return { ...inputsWithoutBucket(stack), attachmentsBucket: s3.Bucket.fromBucketArn(stack, 'Attachments', 'arn:aws:s3:::attachments') };
}

describe('taskCreationEnvironment', () => {
  test('all inputs: the ten variables', () => {
    expect(taskCreationEnvironment(allInputs(new Stack()))).toEqual({
      TASK_TABLE_NAME: 'Tasks',
      TASK_EVENTS_TABLE_NAME: 'TaskEvents',
      TASK_RETENTION_DAYS: '30',
      REPO_TABLE_NAME: 'Repos',
      ORCHESTRATOR_FUNCTION_ARN: ORCHESTRATOR_ARN,
      GUARDRAIL_ID: 'gr-1',
      GUARDRAIL_VERSION: '3',
      ATTACHMENTS_BUCKET_NAME: 'attachments',
      BUDGET_TABLE_NAME: 'Budgets',
      USER_POOL_ID: 'us-east-1_pool',
    });
  });

  test('minimal inputs: a retention of 90 days; the repo table, the guardrail, the budget table and the user pool are always there', () => {
    expect(taskCreationEnvironment(minimalInputs(new Stack()))).toEqual({
      TASK_TABLE_NAME: 'Tasks',
      TASK_EVENTS_TABLE_NAME: 'TaskEvents',
      TASK_RETENTION_DAYS: '90',
      REPO_TABLE_NAME: 'Repos',
      GUARDRAIL_ID: 'gr-1',
      GUARDRAIL_VERSION: '3',
      BUDGET_TABLE_NAME: 'Budgets',
      USER_POOL_ID: 'us-east-1_pool',
    });
  });

  // Held by the type check (`mise //cdk:typecheck`), not by jest, which checks no types: once one of the
  // four can be left out, its directive has no error to expect, and that is an error.
  test('the repo table, the budget table and the guardrail id and version cannot be left out', () => {
    const { repoTable, budgetTable, guardrailId, guardrailVersion, ...others } = minimalInputs(new Stack());
    // @ts-expect-error -- repoTable is missing
    const noRepoTable: TaskCreationInputs = { ...others, budgetTable, guardrailId, guardrailVersion };
    // @ts-expect-error -- budgetTable is missing
    const noBudgetTable: TaskCreationInputs = { ...others, repoTable, guardrailId, guardrailVersion };
    // @ts-expect-error -- guardrailId is missing
    const noGuardrailId: TaskCreationInputs = { ...others, repoTable, budgetTable, guardrailVersion };
    // @ts-expect-error -- guardrailVersion is missing
    const noGuardrailVersion: TaskCreationInputs = { ...others, repoTable, budgetTable, guardrailId };

    // The values are read so that each directive stands on an assignment that is used.
    expect([noRepoTable.repoTable, noBudgetTable.budgetTable, noGuardrailId.guardrailId, noGuardrailVersion.guardrailVersion])
      .toEqual([undefined, undefined, undefined, undefined]);
  });
});

type Statement = { Action: string | string[]; Effect: string; Resource: unknown };

/**
 * The statements that `grantTaskCreation` adds to the policy of a function's role, in the order of
 * the policy. A table grant also renders a statement for the stream of the table: it is left out.
 */
function statementsGranted(inputsIn: (stack: Stack) => TaskCreationInputs): Statement[] {
  const stack = new Stack(new App(), 'TestStack');
  const fn = new lambda.Function(stack, 'Fn', {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: 'index.handler',
    code: lambda.Code.fromInline('exports.handler = async () => undefined;'),
  });
  grantTaskCreation(fn, inputsIn(stack));
  const policies = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Policy'));
  expect(policies).toHaveLength(1);
  const statements: Statement[] = policies[0].Properties.PolicyDocument.Statement;
  return statements.filter(({ Action }) => ![Action].flat().every(action => /^dynamodb:Get(Records|ShardIterator)$/.test(action)));
}

const allow = (Action: unknown, Resource: unknown) => ({ Action, Effect: 'Allow', Resource });
const readWrite = (table: string) => allow(expect.arrayContaining(['dynamodb:GetItem', 'dynamodb:PutItem']), [tableArn(table)]);
const read = (table: string) => allow(expect.arrayContaining(['dynamodb:GetItem']), [tableArn(table)]);
const applyGuardrail = allow('bedrock:ApplyGuardrail', {
  'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':bedrock:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':guardrail/gr-1']],
});

describe('grantTaskCreation', () => {
  test('all inputs: the tables, the group lookup, the orchestrator, the guardrail, then the bucket', () => {
    const statements = statementsGranted(allInputs);

    expect(statements).toEqual([
      readWrite('Tasks'),
      readWrite('TaskEvents'),
      read('Repos'),
      read('Budgets'),
      allow('cognito-idp:AdminListGroupsForUser', USER_POOL_ARN),
      allow('lambda:InvokeFunction', ORCHESTRATOR_ARN),
      applyGuardrail,
      allow(['s3:PutObject', 's3:DeleteObject'], ATTACHMENT_OBJECTS_ARN),
    ]);
    // Read means read only.
    const actionsOn = (arnFragment: string) => statements
      .filter(statement => JSON.stringify(statement.Resource).includes(arnFragment))
      .flatMap(statement => statement.Action);
    expect([...actionsOn('table/Repos'), ...actionsOn('table/Budgets')].filter(action => /Put|Update|Delete|Write|\*/.test(action))).toEqual([]);
  });

  test('minimal inputs: the tables, the group lookup and the guardrail, nothing else', () => {
    expect(statementsGranted(minimalInputs)).toEqual([
      readWrite('Tasks'),
      readWrite('TaskEvents'),
      read('Repos'),
      read('Budgets'),
      allow('cognito-idp:AdminListGroupsForUser', USER_POOL_ARN),
      applyGuardrail,
    ]);
  });
});

// The constructs that create tasks: each hands its processor, and every input its props declare, to both functions.
test.each([
  ['LinearIntegration', 'WebhookProcessorFn', LinearIntegration, []],
  ['JiraIntegration', 'WebhookProcessorFn', JiraIntegration, []],
  // The OAuth callback creates the workspace's secret: on every resource, under a condition on the name.
  ['SlackIntegration', 'CommandProcessorFn', SlackIntegration, ['secretsmanager:CreateSecret']],
] as const)('%s gives its %s the environment and the access of task creation; each of its roles holds one managed policy and, but for the listed actions, no statement for every action or resource', (id, processor, Integration, onEveryResource) => {
  const stack = new Stack(new App(), 'TestStack');
  const inputs = inputsWithoutBucket(stack);
  const linkAuthorizer = new apigw.CognitoUserPoolsAuthorizer(stack, 'Authorizer', { cognitoUserPools: [inputs.userPool] });
  new Integration(stack, id, { api: new apigw.RestApi(stack, 'Api'), linkAuthorizer, ...inputs });
  const template = Template.fromStack(stack);
  const ofProcessor = (type: string) => {
    const found = Object.entries(template.findResources(type)).filter(([logicalId]) => logicalId.startsWith(id + processor));
    expect(found).toHaveLength(1);
    return found[0][1].Properties;
  };

  expect(ofProcessor('AWS::Lambda::Function').Environment.Variables).toMatchObject(taskCreationEnvironment(inputs));
  expect(ofProcessor('AWS::IAM::Policy').PolicyDocument.Statement).toEqual(expect.arrayContaining(statementsGranted(inputsWithoutBucket)));
  // Every function of the construct has its own role, whose only managed policy is the basic execution one (the stack defines none).
  const ofConstruct = (type: string) => Object.entries(template.findResources(type)).filter(([logicalId]) => logicalId.startsWith(id)).map(([, resource]) => resource.Properties);
  expect(ofConstruct('AWS::IAM::Role').map(role => role.ManagedPolicyArns)).toEqual(ofConstruct('AWS::Lambda::Function').map(() => [
    { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::aws:policy/service-role/AWSLambdaBasicExecutionRole']] },
  ]));
  expect(template.findResources('AWS::IAM::ManagedPolicy')).toEqual({});
  // The statements of the construct's policies that are for every action or for every resource, by their action.
  const onEveryActionOrResource = ofConstruct('AWS::IAM::Policy').flatMap(policy => policy.PolicyDocument.Statement as Statement[])
    .filter(({ Action, Resource }) => [Action, Resource].flat().includes('*'));
  expect(onEveryActionOrResource.map(({ Action }) => Action)).toEqual(onEveryResource);
});

test('SlackIntegration hands on no bucket, whatever its props object carries', () => {
  const stack = new Stack(new App(), 'TestStack');
  const inputs = allInputs(stack);
  const linkAuthorizer = new apigw.CognitoUserPoolsAuthorizer(stack, 'Authorizer', { cognitoUserPools: [inputs.userPool] });
  new SlackIntegration(stack, 'SlackIntegration', { api: new apigw.RestApi(stack, 'Api'), linkAuthorizer, ...inputs });
  const template = JSON.stringify(Template.fromStack(stack).toJSON());

  expect(template).not.toContain('ATTACHMENTS_BUCKET_NAME');
  expect(template).not.toContain('s3:');
});
