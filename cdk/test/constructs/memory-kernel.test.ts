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
import { MemoryKernel } from '../../src/constructs/memory-kernel';

const MEMORY_ARN = 'arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/mem-abcdefghij';

function build() {
  const stack = new Stack(new App(), 'TestStack', { env: { account: '123456789012', region: 'us-east-1' } });
  const taskTable = new dynamodb.Table(stack, 'Tasks', { partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING } });
  const taskEventsTable = new dynamodb.Table(stack, 'Events', {
    partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
  });
  const caller = new iam.Role(stack, 'Caller', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
  const artifactsBucket = new s3.Bucket(stack, 'Artifacts');
  const kernel = new MemoryKernel(stack, 'MemoryKernel', {
    taskTable, taskEventsTable, memoryId: 'mem-abcdefghij', memoryArn: MEMORY_ARN, artifactsBucket, guardrailId: 'gr-1', guardrailVersion: '3',
  });
  kernel.grantInvoke(caller);
  return { template: Template.fromStack(stack), stack, kernel };
}

function policyFor(template: Template, idPrefix: string): string {
  const policies = template.findResources('AWS::IAM::Policy');
  return JSON.stringify(Object.entries(policies).filter(([id]) => id.startsWith(idPrefix)).map(([, p]) => p));
}

describe('MemoryKernel', () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = build());
  });

  test('owns the ledger table, the kernel function, the admin function and the read-path function', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 3); // ledger + the test's task and events tables
    template.resourceCountIs('AWS::Lambda::Function', 3);
  });

  test('the admin function runs operator operations only: ledger, task read, index create and delete', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Timeout: 60,
      Environment: {
        Variables: {
          ABCA_COMPONENT: 'memory',
          MEMORY_LEDGER_TABLE_NAME: { Ref: Match.stringLikeRegexp('^MemoryKernelLedger') },
          TASK_TABLE_NAME: { Ref: Match.stringLikeRegexp('^Tasks') },
          MEMORY_ID: 'mem-abcdefghij',
        },
      },
    });
    const adminPolicy = policyFor(template, 'MemoryKernelAdminFn');
    expect(adminPolicy).toContain('MemoryKernelLedger');
    expect(adminPolicy).toContain('bedrock-agentcore:BatchCreateMemoryRecords');
    expect(adminPolicy).toContain('dynamodb:UpdateItem');
    expect(adminPolicy).not.toMatch(/s3:|bedrock:ApplyGuardrail|RetrieveMemoryRecords|DeleteItem|BatchWriteItem|Scan/);
    // Revoke deletes index entries, on the kernel's memory only.
    const deletes = JSON.parse(adminPolicy)
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .filter((st: any) => [st.Action].flat().includes('bedrock-agentcore:BatchDeleteMemoryRecords'));
    expect(deletes.map((st: any) => st.Resource)).toEqual([MEMORY_ARN]);
    // grantInvoke is for the kernel function only: nothing may invoke the admin function.
    expect(policyFor(template, 'CallerDefaultPolicy')).not.toContain('MemoryKernelAdminFn');
  });

  test('configures the kernel function with its tables, index and Guardrail', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      Timeout: 15,
      Environment: {
        Variables: {
          ABCA_COMPONENT: 'memory',
          MEMORY_LEDGER_TABLE_NAME: { Ref: Match.stringLikeRegexp('^MemoryKernelLedger') },
          TASK_TABLE_NAME: { Ref: Match.stringLikeRegexp('^Tasks') },
          TASK_EVENTS_TABLE_NAME: { Ref: Match.stringLikeRegexp('^Events') },
          MEMORY_ID: 'mem-abcdefghij',
          ARTIFACTS_BUCKET_NAME: { Ref: Match.stringLikeRegexp('^Artifacts') },
          GUARDRAIL_ID: 'gr-1',
          GUARDRAIL_VERSION: '3',
        },
      },
    });
  });

  test('grants the kernel ledger read/write, task read-only, index retrieval and ApplyGuardrail', () => {
    const kernelPolicy = policyFor(template, 'MemoryKernelKernelFn');
    expect(kernelPolicy).toContain('MemoryKernelLedger');
    expect(kernelPolicy).toContain('dynamodb:PutItem');
    expect(kernelPolicy).toContain('bedrock-agentcore:RetrieveMemoryRecords');
    expect(kernelPolicy).toContain(MEMORY_ARN);
    expect(kernelPolicy).toContain('bedrock:ApplyGuardrail');
    expect(kernelPolicy).toContain('bedrock-agentcore:BatchCreateMemoryRecords');
    expect(kernelPolicy).not.toMatch(/bedrock-agentcore:(BatchDelete|BatchUpdate|DeleteMemoryRecord|CreateEvent)/);

    // TaskTable is read-only: every statement naming it grants no write action.
    const statements = JSON.parse(kernelPolicy)
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .filter((st: any) => JSON.stringify(st.Resource).includes('Tasks'));
    expect(statements.length).toBeGreaterThan(0);
    for (const st of statements) {
      expect([st.Action].flat().some((a: string) => /PutItem|UpdateItem|DeleteItem|BatchWriteItem/.test(a))).toBe(false);
    }
  });

  test('the kernel alone may Query the run\'s TaskEvents rows, and nothing else on that table', () => {
    const onEvents = (prefix: string) => JSON.parse(policyFor(template, prefix))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .filter((st: any) => JSON.stringify(st.Resource).includes('Events'));
    const kernelStatements = onEvents('MemoryKernelKernelFn');
    expect(kernelStatements.map((st: any) => [st.Action].flat())).toEqual([['dynamodb:Query']]);
    // The table alone: it has no index.
    expect(kernelStatements[0].Resource).toEqual([{ 'Fn::GetAtt': [expect.stringMatching(/^Events/), 'Arn'] }]);
    expect(onEvents('MemoryKernelAdminFn')).toEqual([]);
    expect(onEvents('MemoryKernelReadFn')).toEqual([]);
    expect(onEvents('CallerDefaultPolicy')).toEqual([]);
  });

  test('only the admin function may delete index entries', () => {
    const policies = template.findResources('AWS::IAM::Policy');
    const deleters = Object.entries(policies)
      .filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes('BatchDelete'))
      .map(([id]) => id);
    expect(deleters).toEqual([expect.stringMatching(/^MemoryKernelAdminFn/)]);
  });

  test('grantInvoke gives a caller lambda:InvokeFunction and no memory access', () => {
    const callerPolicy = policyFor(template, 'CallerDefaultPolicy');
    expect(callerPolicy).toContain('lambda:InvokeFunction');
    expect(callerPolicy).not.toMatch(/dynamodb:|bedrock-agentcore:/);
  });

  test.each(['MemoryKernelKernelFn', 'MemoryKernelAdminFn', 'MemoryKernelReadFn'])('%s\'s own execution role trusts only the Lambda service', (prefix) => {
    const fn = Object.entries(template.findResources('AWS::Lambda::Function'))
      .find(([id]) => id.startsWith(prefix))![1];
    const roleId = fn.Properties.Role['Fn::GetAtt'][0];
    expect(roleId).toMatch(new RegExp(`^${prefix}`));
    expect(template.findResources('AWS::IAM::Role')[roleId].Properties.AssumeRolePolicyDocument.Statement).toEqual([
      { Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' } },
    ]);
  });
});

describe('MemoryKernel read path', () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = build());
  });

  test('configures the read function with the ledger and TaskTable names only', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'index.handler',
      Timeout: 10,
      MemorySize: 256,
      Environment: {
        Variables: {
          ABCA_COMPONENT: 'memory',
          MEMORY_LEDGER_TABLE_NAME: { Ref: Match.stringLikeRegexp('^MemoryKernelLedger') },
          TASK_TABLE_NAME: { Ref: Match.stringLikeRegexp('^Tasks') },
        },
      },
    });
  });

  test('its role can read the ledger, and task rows by key, and nothing else', () => {
    const statements = JSON.parse(policyFor(template, 'MemoryKernelReadFn'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const actionsOn = (needle: string) => statements
      .filter((st: any) => JSON.stringify(st.Resource).includes(needle))
      .flatMap((st: any) => [st.Action].flat())
      .sort();
    expect(actionsOn('MemoryKernelLedger')).toEqual(['dynamodb:BatchGetItem', 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:Scan']);
    expect(actionsOn('Tasks')).toEqual(['dynamodb:BatchGetItem']);
    for (const st of statements) {
      expect(JSON.stringify(st.Resource)).toMatch(/MemoryKernelLedger|Tasks/);
    }
  });

  test('grantInvoke reaches the kernel only, never the read function', () => {
    const callerPolicy = policyFor(template, 'CallerDefaultPolicy');
    expect(callerPolicy).toContain('MemoryKernelKernelFn');
    expect(callerPolicy).not.toContain('MemoryKernelReadFn');
  });
});

describe('MemoryKernel run-debrief access', () => {
  test('reads run debriefs on the artifacts/ prefix only: GetObject, never the bucket or a write', () => {
    const { template } = build();
    const statements = JSON.parse(policyFor(template, 'MemoryKernelKernelFn'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .filter((st: any) => JSON.stringify(st).includes('Artifacts'));
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe('s3:GetObject');
    expect(JSON.stringify(statements[0].Resource)).toContain('/artifacts/*');
  });
});
