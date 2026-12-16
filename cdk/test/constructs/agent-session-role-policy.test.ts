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
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { AgentSessionRole } from '../../src/constructs/agent-session-role';

test("grants the agent's item actions on its own task rows and its tenant-scoped object prefixes, and nothing else", () => {
  const stack = new Stack(new App(), 'TestStack');
  const tables = ['TaskTable', 'TaskEventsTable', 'TaskApprovalsTable', 'TaskNudgesTable'].map(id =>
    new dynamodb.Table(stack, id, { partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING } }));
  const traces = new s3.Bucket(stack, 'TraceBucket');
  const attachments = new s3.Bucket(stack, 'AttachmentsBucket');
  new AgentSessionRole(stack, 'AgentSessionRole', {
    assumingRoles: [new iam.Role(stack, 'ComputeRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
    })],
    taskScopedTables: tables,
    traceArtifactsBucket: traces,
    attachmentsBucket: attachments,
  });
  const template = Template.fromStack(stack);

  // One inline policy is all the role has: no managed policy and no second inline policy carries more.
  template.resourceCountIs('AWS::IAM::ManagedPolicy', 0);
  template.resourcePropertiesCountIs('AWS::IAM::Role', { ManagedPolicyArns: Match.anyValue() }, 0);
  template.resourcePropertiesCountIs('AWS::IAM::Role', { Policies: Match.anyValue() }, 0);
  const policies = Object.entries(template.findResources('AWS::IAM::Policy'))
    .filter(([id]) => id.includes('AgentSessionRole'));
  expect(policies).toHaveLength(1);

  expect(policies[0][1].Properties.PolicyDocument.Statement).toEqual([
    ...tables.map(table => ({
      Action: [
        'dynamodb:GetItem',
        'dynamodb:BatchGetItem',
        'dynamodb:Query',
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
        'dynamodb:ConditionCheckItem',
      ],
      Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/task_id}'] } },
      Effect: 'Allow',
      Resource: stack.resolve(table.tableArn),
    })),
    {
      Action: 's3:PutObject',
      Effect: 'Allow',
      Resource: stack.resolve(traces.arnForObjects('traces/${aws:PrincipalTag/user_id}/*')),
    },
    {
      Action: ['s3:GetObject', 's3:GetObjectVersion'],
      Effect: 'Allow',
      Resource: stack.resolve(attachments.arnForObjects('attachments/${aws:PrincipalTag/user_id}/*')),
    },
    {
      Action: 's3:PutObject',
      Effect: 'Allow',
      Resource: stack.resolve(traces.arnForObjects('artifacts/${aws:PrincipalTag/task_id}/*')),
    },
  ]);
});
