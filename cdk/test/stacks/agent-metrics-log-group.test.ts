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
 * RFC #1085 Phase 1: every Lambda function whose handler writes CloudWatch
 * embedded-metric-format (EMF) lines sends its logs to one log group per
 * deployment, `/abca/<stackName>/metrics`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { App, NestedStack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AgentStack } from '../../src/stacks/agent';

const HANDLERS_DIR = path.join(__dirname, '..', '..', 'src', 'handlers');
const CONSTRUCTS_DIR = path.join(__dirname, '..', '..', 'src', 'constructs');

/**
 * Deployed handler entry -> the logical ID of its Lambda function, without the
 * 8-character hash. A handler that writes EMF lines, directly or through a
 * shared module (createTaskCore reaches the budget metric through
 * checkBudgetAdmission), belongs here.
 */
const EMF_FUNCTIONS: Record<string, string> = {
  'approval-metrics-publisher': 'ApprovalMetricsPublisherConsumerApprovalMetricsPublisherFn',
  'create-task': 'TaskApiCreateTaskFn',
  'webhook-create-task': 'TaskApiWebhookCreateTaskFn',
  'slack-command-processor': 'SlackIntegrationCommandProcessorFn',
  'linear-webhook-processor': 'LinearIntegrationWebhookProcessorFn',
  'jira-webhook-processor': 'JiraIntegrationWebhookProcessorFn',
  'orchestration-reconciler': 'OrchestrationReconcilerReconcilerFn',
  'reconcile-stranded-orchestrations': 'StrandedOrchestrationReconcilerReconcilerFn',
  'sweep-pr-outcomes': 'PrOutcomeSweepSweepFn',
};

/** Reach the EMF writers but are not deployed as a function of their own. */
const IN_PROCESS = new Set(['budget-rollup', 'scoreboard-metrics']);

/** Import an EMF module for something other than writing a metric line. */
const NOT_WRITERS = new Set([
  // Reads the personal budget and the scoreboard; loadPersonalBudgetStatus resolves no team membership.
  'list-tasks',
]);

function sourceFiles(dir: string, prefix = ''): string[] {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sourceFiles(dir, path.posix.join(prefix, entry.name))
    : entry.name.endsWith('.ts') ? [path.posix.join(prefix, entry.name)] : []);
}

/** The handlers that write EMF lines or import (not as a type) a module that does. */
function emfHandlers(): string[] {
  const files = new Map(sourceFiles(HANDLERS_DIR).map(file => [file, fs.readFileSync(path.join(HANDLERS_DIR, file), 'utf8')]));
  const imports = (file: string): string[] => [...files.get(file)!.matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from\s+'(\.[^']+)'/gms)]
    .map(match => path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]!)) + '.ts')
    .filter(target => files.has(target));
  const writers = new Set([...files].filter(([, text]) => text.includes('_aws') && text.includes('CloudWatchMetrics')).map(([file]) => file));
  for (let grew = true; grew;) {
    grew = false;
    for (const file of files.keys()) {
      if (!writers.has(file) && imports(file).some(target => writers.has(target))) {
        writers.add(file);
        grew = true;
      }
    }
  }
  return [...writers].filter(file => !file.includes('/')).map(file => file.replace(/\.ts$/, '')).sort();
}

describe('AgentStack metrics log group (RFC #1085 Phase 1)', () => {
  let root: Template;
  let nested: { template: Template; parameters: Record<string, unknown> }[];
  let metricsLogicalId: string;

  beforeAll(() => {
    const app = new App({ context: { enableSlack: true, enableLinear: true, enableJira: true } });
    const stack = new AgentStack(app, 'TestAgentStack', { env: { account: '123456789012', region: 'us-east-1' } });
    root = Template.fromStack(stack);
    metricsLogicalId = Object.keys(root.findResources('AWS::Logs::LogGroup', {
      Properties: { LogGroupName: '/abca/TestAgentStack/metrics' },
    }))[0]!;
    nested = stack.node.findAll().filter((child): child is NestedStack => NestedStack.isNestedStack(child)).map(child => ({
      template: Template.fromStack(child),
      parameters: root.toJSON().Resources[stack.resolve(child.nestedStackResource!.logicalId)]?.Properties.Parameters ?? {},
    }));
  });

  /** Every Lambda function of the deployment, with the log group its LoggingConfig names (resolved to a root logical ID). */
  function functions(): { id: string; logGroup: string | undefined }[] {
    const rootFns = Object.entries(root.findResources('AWS::Lambda::Function'))
      .map(([id, fn]) => ({ id, logGroup: (fn as any).Properties.LoggingConfig?.LogGroup?.Ref as string | undefined }));
    const nestedFns = nested.flatMap(({ template, parameters }) => Object.entries(template.findResources('AWS::Lambda::Function'))
      .map(([id, fn]) => {
        const parameter = (fn as any).Properties.LoggingConfig?.LogGroup?.Ref as string | undefined;
        return { id, logGroup: parameter === undefined ? undefined : (parameters[parameter] as { Ref?: string } | undefined)?.Ref };
      }));
    return [...rootFns, ...nestedFns];
  }

  test('creates the log group /abca/<stackName>/metrics', () => {
    root.resourcePropertiesCountIs('AWS::Logs::LogGroup', { LogGroupName: '/abca/TestAgentStack/metrics' }, 1);
    root.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/abca/TestAgentStack/metrics',
      RetentionInDays: 90,
    });
    root.hasResource('AWS::Logs::LogGroup', {
      DeletionPolicy: 'Delete',
      Properties: { LogGroupName: '/abca/TestAgentStack/metrics' },
    });
  });

  test('outputs MetricsLogGroupName', () => {
    root.hasOutput('MetricsLogGroupName', { Value: { Ref: metricsLogicalId } });
  });

  test.each(Object.entries(EMF_FUNCTIONS))('%s logs to the metrics log group', (_entry, prefix) => {
    const matches = functions().filter(fn => new RegExp(`^${prefix}[0-9A-F]{8}$`).test(fn.id));
    expect(matches).toHaveLength(1);
    expect(matches[0]!.logGroup).toBe(metricsLogicalId);
  });

  test('no other function logs to the metrics log group', () => {
    const expected = Object.values(EMF_FUNCTIONS).map(prefix => new RegExp(`^${prefix}[0-9A-F]{8}$`));
    const others = functions().filter(fn => !expected.some(pattern => pattern.test(fn.id)));
    expect(others.length).toBeGreaterThan(0);
    expect(others.filter(fn => fn.logGroup === metricsLogicalId)).toEqual([]);
  });

  test('the handlers that write EMF lines are exactly the ones listed here', () => {
    // A handler that starts to write metric lines, or to import a module that does, fails here until
    // it is listed and its construct passes `logGroup: metricsLogGroup`.
    const detected = emfHandlers().filter(handler => !IN_PROCESS.has(handler) && !NOT_WRITERS.has(handler));
    expect(detected).toEqual(Object.keys(EMF_FUNCTIONS).sort());
  });

  test('every listed handler is the entry of a construct', () => {
    const constructs = sourceFiles(CONSTRUCTS_DIR).map(file => fs.readFileSync(path.join(CONSTRUCTS_DIR, file), 'utf8')).join('\n');
    for (const handler of Object.keys(EMF_FUNCTIONS)) {
      expect([handler, constructs.includes(`'${handler}.ts'`)]).toEqual([handler, true]);
    }
  });
});
