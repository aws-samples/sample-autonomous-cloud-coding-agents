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

import { App, NestedStack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AgentStack } from '../../src/stacks/agent';

const ENV = { account: '123456789012', region: 'us-east-1' };

function synth(context: Record<string, unknown> = {}): Template {
  const app = new App({ context });
  return Template.fromStack(new AgentStack(app, 'MemoryKernelStack', { env: ENV }));
}

/** The root template and the kernel's nested-stack template (flag on). */
function synthWithKernel(): { root: Template; kernel: Template } {
  const app = new App({ context: { enableMemoryKernel: 'true' } });
  const stack = new AgentStack(app, 'MemoryKernelStack', { env: ENV });
  const nested = stack.node.findChild('MemoryKernelStack') as NestedStack;
  return { root: Template.fromStack(stack), kernel: Template.fromStack(nested) };
}

/** Logical id of the kernel's nested-stack resource in the root template. */
function nestedStackId(root: Template): string {
  const [id] = Object.keys(root.findResources('AWS::CloudFormation::Stack')).filter(k => k.startsWith('MemoryKernelStack'));
  return id;
}

/**
 * How the root template reads a value the nested stack exports: the
 * ``Fn::GetAtt`` on the nested-stack resource for the output whose value is
 * ``{ Ref: logicalId }`` (or its ``Arn`` when ``attribute`` is given).
 */
function rootRefTo(root: Template, kernel: Template, logicalId: string, attribute?: string): unknown {
  const value = attribute ? { 'Fn::GetAtt': [logicalId, attribute] } : { Ref: logicalId };
  const outputs = kernel.toJSON().Outputs ?? {};
  const [name] = Object.keys(outputs).filter(k => JSON.stringify(outputs[k].Value) === JSON.stringify(value));
  return { 'Fn::GetAtt': [nestedStackId(root), `Outputs.${name}`] };
}

function ledgerLogicalIds(template: Template): string[] {
  return Object.keys(template.findResources('AWS::DynamoDB::Table')).filter(id => id.startsWith('MemoryKernelLedger'));
}

function kernelFnId(template: Template): string | undefined {
  return Object.keys(template.findResources('AWS::Lambda::Function')).find(id => id.startsWith('MemoryKernelKernelFn'));
}

function adminFnId(template: Template): string | undefined {
  return Object.keys(template.findResources('AWS::Lambda::Function')).find(id => id.startsWith('MemoryKernelAdminFn'));
}

function readFnId(template: Template): string | undefined {
  return Object.keys(template.findResources('AWS::Lambda::Function')).find(id => id.startsWith('MemoryKernelReadFn'));
}

/**
 * The kernel-zone functions: the kernel (orchestrator-invoked), the admin and
 * the read path (both operators only).
 */
const KERNEL_ZONE = /^MemoryKernel(KernelFn|AdminFn|ReadFn)/;

/** Logical ids of every IAM policy whose document mentions ``needle``. */
function policiesMentioning(template: Template, needle: string): string[] {
  const policies = { ...template.findResources('AWS::IAM::Policy'), ...template.findResources('AWS::IAM::ManagedPolicy') };
  return Object.entries(policies)
    .filter(([, policy]) => JSON.stringify(policy.Properties.PolicyDocument).includes(needle))
    .map(([id]) => id);
}

/** Every statement of every IAM policy, with its policy's logical id. */
function statements(template: Template): { id: string; actions: string[]; resources: unknown[] }[] {
  const policies = { ...template.findResources('AWS::IAM::Policy'), ...template.findResources('AWS::IAM::ManagedPolicy') };
  return Object.entries(policies).flatMap(([id, policy]) =>
    (policy.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource?: unknown }[]).map(st => ({
      id,
      actions: ([] as string[]).concat(st.Action),
      resources: ([] as unknown[]).concat(st.Resource ?? []),
    })));
}

/** Any AgentCore Memory action, including wildcards such as ``bedrock-agentcore:*`` or ``Retrieve*``. */
const MEMORY_ACTION = /^bedrock-agentcore:(\*|[A-Za-z*]*(Memor|Event|Retrieve)[A-Za-z*]*)$/;

/** Whether an IAM action pattern, wildcards included, covers ``action`` (IAM matches actions case-insensitively). */
function actionCovers(pattern: string, action: string): boolean {
  const escaped = pattern.replace(/[.+^$(){}|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(action);
}

function orchestratorPolicy(template: Template): string {
  const policies = { ...template.findResources('AWS::IAM::Policy'), ...template.findResources('AWS::IAM::ManagedPolicy') };
  return JSON.stringify(Object.entries(policies).filter(([id]) => id.startsWith('TaskOrchestrator')).map(([, p]) => p));
}

describe('AgentStack memory kernel gate (PoC)', () => {
  test('default synth provisions no kernel, ledger or outputs; the orchestrator keeps V1 memory', () => {
    const template = synth();

    expect(ledgerLogicalIds(template)).toEqual([]);
    expect(kernelFnId(template)).toBeUndefined();
    template.resourceCountIs('AWS::DynamoDB::Table', 22);
    expect(Object.keys(template.findOutputs('MemoryLedgerTableName'))).toEqual([]);
    expect(Object.keys(template.findOutputs('MemoryKernelFunctionName'))).toEqual([]);
    expect(Object.keys(template.findOutputs('MemoryReadFunctionName'))).toEqual([]);
    expect(JSON.stringify(template.findResources('AWS::Lambda::Function'))).not.toContain('MEMORY_KERNEL_FUNCTION_NAME');
    expect(orchestratorPolicy(template)).toContain('bedrock-agentcore:RetrieveMemoryRecords');
    // V1 memory: the AgentCore runtime keeps its memory grant.
    const runtimePolicies = Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.startsWith('Runtime'));
    expect(JSON.stringify(runtimePolicies)).toContain('bedrock-agentcore:CreateEvent');
  });

  test('every policy that grants model invocation also covers the default Bedrock project', () => {
    const template = synth();
    const policies = { ...template.findResources('AWS::IAM::Policy'), ...template.findResources('AWS::IAM::ManagedPolicy') };
    const invoking = Object.entries(policies).filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes('bedrock:InvokeModel'));

    expect(invoking.map(([id]) => id)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Runtime/), expect.stringMatching(/^AgentSessionRole/),
    ]));
    for (const [id, p] of invoking) {
      expect([id, JSON.stringify(p.Properties.PolicyDocument).includes(':project/default')]).toEqual([id, true]);
    }
  });

  test('only an explicit true enables the kernel (a typo leaves it off)', () => {
    expect(kernelFnId(synth({ enableMemoryKernel: 'yes' }))).toBeUndefined();
  });

  describe('with --context enableMemoryKernel=true', () => {
    let root: Template;
    let kernel: Template;
    let ledgerId: string;
    let fnId: string;
    let readId: string;
    let adminId: string;

    beforeAll(() => {
      ({ root, kernel } = synthWithKernel());
      [ledgerId] = ledgerLogicalIds(kernel);
      fnId = kernelFnId(kernel)!;
      readId = readFnId(kernel)!;
      adminId = adminFnId(kernel)!;
    });

    test('puts the ledger and the three kernel functions in a nested stack: one resource in the root', () => {
      expect(ledgerLogicalIds(kernel)).toHaveLength(1);
      expect([fnId, readId, adminId].every(Boolean)).toBe(true);
      kernel.resourceCountIs('AWS::DynamoDB::Table', 1);
      kernel.resourceCountIs('AWS::Lambda::Function', 3);
      // The root keeps its own tables and gains only the nested stack.
      root.resourceCountIs('AWS::DynamoDB::Table', 22);
      expect(nestedStackId(root)).toBeDefined();
      expect(ledgerLogicalIds(root)).toEqual([]);
      expect(kernelFnId(root)).toBeUndefined();
    });

    test('retains the ledger on delete or replacement and keeps its generated name', () => {
      // A flag-off deploy deletes the nested stack, and with it every resource
      // whose own policy is Delete: the ledger's policy keeps it.
      const ledger = kernel.findResources('AWS::DynamoDB::Table')[ledgerId];
      expect(ledger.DeletionPolicy).toBe('RetainExceptOnCreate');
      expect(ledger.UpdateReplacePolicy).toBe('Retain');
      expect(ledger.Properties.TableName).toBeUndefined();
    });

    test('the kernel screens with the published guardrail version every other consumer pins, not the draft', () => {
      const param = kernel.findResources('AWS::Lambda::Function')[fnId].Properties.Environment.Variables.GUARDRAIL_VERSION.Ref;
      const kernelVersion = root.findResources('AWS::CloudFormation::Stack')[nestedStackId(root)].Properties.Parameters[param];
      const rootVersions = Object.entries(root.findResources('AWS::Lambda::Function'))
        .filter(([, fn]) => fn.Properties?.Environment?.Variables?.GUARDRAIL_VERSION)
        .map(([id, fn]) => [id, fn.Properties.Environment.Variables.GUARDRAIL_VERSION]);
      const [, orchestratorVersion] = rootVersions.find(([id]) => id.startsWith('TaskOrchestrator'))!;

      expect(kernelVersion).toEqual(orchestratorVersion);
      expect(kernelVersion).toEqual({ 'Fn::GetAtt': [expect.any(String), 'Version'] });
      expect(Object.keys(root.findResources('AWS::Bedrock::GuardrailVersion'))).toContain(kernelVersion['Fn::GetAtt'][0]);
      expect([...new Set(rootVersions.map(([, v]) => JSON.stringify(v)))]).toEqual([JSON.stringify(kernelVersion)]);
    });

    test('points the orchestrator at the kernel function, not at the ledger', () => {
      const fns = root.findResources('AWS::Lambda::Function');
      const withKernel = Object.entries(fns)
        .filter(([, fn]) => fn.Properties?.Environment?.Variables?.MEMORY_KERNEL_FUNCTION_NAME)
        .map(([id, fn]) => [id, fn.Properties.Environment.Variables.MEMORY_KERNEL_FUNCTION_NAME]);
      expect(withKernel).toHaveLength(1);
      expect(withKernel[0][0]).toMatch(/^TaskOrchestrator/);
      expect(withKernel[0][1]).toEqual(rootRefTo(root, kernel, fnId));
      expect(JSON.stringify(fns)).not.toContain('MEMORY_LEDGER_TABLE_NAME');
      const withLedger = Object.entries(kernel.findResources('AWS::Lambda::Function'))
        .filter(([, fn]) => fn.Properties?.Environment?.Variables?.MEMORY_LEDGER_TABLE_NAME);
      expect(withLedger.map(([id]) => id).sort()).toEqual([adminId, fnId, readId].sort());
    });

    test('grants ledger access to the kernel-zone roles only: not the orchestrator, not any compute role', () => {
      const grantees = policiesMentioning(kernel, ledgerId);
      expect(grantees.length).toBeGreaterThan(0);
      expect(grantees.every(id => KERNEL_ZONE.test(id))).toBe(true);
      // The read path never writes: only the kernel and the admin hold write actions.
      const writers = grantees.filter(id => /dynamodb:(PutItem|UpdateItem|DeleteItem|BatchWriteItem)/.test(
        JSON.stringify(kernel.findResources('AWS::IAM::Policy')[id]?.Properties.PolicyDocument),
      ));
      expect(writers.length).toBeGreaterThan(0);
      expect(writers.filter(id => id.startsWith('MemoryKernelReadFn'))).toEqual([]);
      // In the root, the nested stack appears only in the orchestrator's invoke grant.
      expect(policiesMentioning(root, nestedStackId(root)).every(id => id.startsWith('TaskOrchestrator'))).toBe(true);
    });

    test('nothing in either stack may invoke the read path (operators use their own credentials)', () => {
      expect(policiesMentioning(kernel, readId)).toEqual([]);
      expect(JSON.stringify(kernel.findResources('AWS::Lambda::Permission'))).not.toContain(readId);
      expect(JSON.stringify(Object.values(root.findResources('AWS::IAM::Policy'))))
        .not.toContain(JSON.stringify(rootRefTo(root, kernel, readId, 'Arn')).slice(1, -1));
    });

    test('the orchestrator may only invoke the kernel and holds no AgentCore Memory grant', () => {
      const policy = orchestratorPolicy(root);
      expect(policy).toContain('lambda:InvokeFunction');
      expect(policy).toContain(JSON.stringify(rootRefTo(root, kernel, fnId, 'Arn')).slice(1, -1));
      expect(policy).not.toMatch(/bedrock-agentcore:(RetrieveMemoryRecords|CreateEvent|ListMemoryRecords|GetMemoryRecord)/);
    });

    test('the kernel reads run debriefs from the trace-artifacts bucket\'s artifacts/ prefix', () => {
      const kernelPolicies = { ...kernel.findResources('AWS::IAM::Policy') };
      const kernelFnPolicies = JSON.stringify(Object.entries(kernelPolicies).filter(([id]) => id.startsWith('MemoryKernelKernelFn')));
      expect(kernelFnPolicies).toContain('s3:GetObject');
      expect(kernelFnPolicies).toContain('/artifacts/*');
      expect(kernelFnPolicies).toContain('bedrock-agentcore:BatchCreateMemoryRecords');
      // The bucket stays in the root; the nested stack receives its name as a parameter.
      const bucketParam = kernel.findResources('AWS::Lambda::Function')[fnId].Properties.Environment.Variables.ARTIFACTS_BUCKET_NAME.Ref;
      const parameters = root.findResources('AWS::CloudFormation::Stack')[nestedStackId(root)].Properties.Parameters;
      expect(parameters[bucketParam]).toEqual({ Ref: expect.stringMatching(/^TraceArtifactsBucket/) });
    });

    test('of the kernel zone, only the kernel role gains TaskEvents access: Query, and no write', () => {
      // The table stays in the root; the nested stack receives its ARN and name as parameters.
      const parameters = root.findResources('AWS::CloudFormation::Stack')[nestedStackId(root)].Properties.Parameters;
      const eventsParams = Object.keys(parameters).filter(name => JSON.stringify(parameters[name]).includes('"TaskEventsTable'));
      expect(eventsParams.length).toBeGreaterThan(0);
      const onEvents = statements(kernel).filter(st => eventsParams.some(name => JSON.stringify(st.resources).includes(`"${name}"`)));
      expect(onEvents.map(st => st.actions)).toEqual([['dynamodb:Query']]);
      expect(onEvents[0].id).toMatch(/^MemoryKernelKernelFn/);
      const envParam = kernel.findResources('AWS::Lambda::Function')[fnId].Properties.Environment.Variables.TASK_EVENTS_TABLE_NAME.Ref;
      expect(parameters[envParam]).toEqual({ Ref: expect.stringMatching(/^TaskEventsTable/) });
    });

    test('no root role gains TaskEvents access with the kernel', () => {
      const onEvents = (template: Template) => statements(template)
        .filter(st => JSON.stringify(st.resources).includes('"TaskEventsTable'))
        .map(st => JSON.stringify([st.id, [...st.actions].sort()]))
        .sort();
      expect(onEvents(root).length).toBeGreaterThan(0);
      expect(onEvents(root)).toEqual(onEvents(synth()));
    });

    test('only the orchestrator may invoke the kernel', () => {
      expect(policiesMentioning(kernel, fnId).filter(id => !id.startsWith('MemoryKernelKernelFn'))).toEqual([]);
      const kernelArn = JSON.stringify(rootRefTo(root, kernel, fnId, 'Arn')).slice(1, -1);
      const invokers = Object.entries(root.findResources('AWS::IAM::Policy'))
        .filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes(kernelArn))
        .map(([id]) => id);
      expect(invokers.length).toBeGreaterThan(0);
      expect(invokers.every(id => id.startsWith('TaskOrchestrator'))).toBe(true);
    });

    test('exports the ledger table and the kernel, admin and read function names for the demo scripts and viewer', () => {
      root.hasOutput('MemoryLedgerTableName', { Value: rootRefTo(root, kernel, ledgerId) });
      root.hasOutput('MemoryKernelFunctionName', { Value: rootRefTo(root, kernel, fnId) });
      root.hasOutput('MemoryAdminFunctionName', { Value: rootRefTo(root, kernel, adminId) });
      root.hasOutput('MemoryReadFunctionName', { Value: rootRefTo(root, kernel, readId) });
    });

    test('nothing in either stack may invoke the admin function (operators use their own credentials)', () => {
      expect(policiesMentioning(kernel, adminId)).toEqual([]);
      // Nor through a resource policy, or an invoke grant on every function.
      expect(JSON.stringify(kernel.findResources('AWS::Lambda::Permission'))).not.toContain(adminId);
      expect(JSON.stringify(Object.values(root.findResources('AWS::IAM::Policy'))))
        .not.toContain(JSON.stringify(rootRefTo(root, kernel, adminId, 'Arn')).slice(1, -1));
      const invokeAll = [...statements(root), ...statements(kernel)].filter(st =>
        st.actions.some(a => /^(lambda:(InvokeFunction|Invoke\*|\*)|\*)$/.test(a))
        && st.resources.some(r => r === '*' || (typeof r === 'string' && r.endsWith(':function:*'))));
      expect(invokeAll).toEqual([]);
    });

    test('only the admin role may delete index entries (revoke), in either stack', () => {
      const deleters = (template: Template) => [...new Set(statements(template)
        .filter(st => st.actions.some(a => actionCovers(a, 'bedrock-agentcore:BatchDeleteMemoryRecords')))
        .map(st => st.id))];
      expect(deleters(root)).toEqual([]);
      expect(deleters(kernel)).toEqual([expect.stringMatching(/^MemoryKernelAdminFn/)]);
    });

    test('no role but the kernel\'s holds an AgentCore Memory grant: agents have no memory access', () => {
      const memoryGrantees = (template: Template) => [...new Set(statements(template)
        .filter(st => st.actions.some(a => MEMORY_ACTION.test(a)))
        .map(st => st.id))];
      expect(memoryGrantees(root)).toEqual([]);
      expect(memoryGrantees(kernel).length).toBeGreaterThan(0);
      expect(memoryGrantees(kernel).filter(id => !KERNEL_ZONE.test(id))).toEqual([]);
    });
  });
});
