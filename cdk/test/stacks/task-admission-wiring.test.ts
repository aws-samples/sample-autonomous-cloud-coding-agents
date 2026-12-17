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

import * as fs from 'fs';
import * as path from 'path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AgentStack } from '../../src/stacks/agent';

/** createTaskCore answers 503 inside a Lambda function that lacks one of these. */
const ADMISSION_VARIABLES = ['REPO_TABLE_NAME', 'GUARDRAIL_ID', 'GUARDRAIL_VERSION', 'BUDGET_TABLE_NAME'];

/** Each handler that can reach createTaskCore, and the logical id, without its hash, of the function that runs it. */
const TASK_CREATORS: Record<string, string> = {
  'create-task.ts': 'TaskApiCreateTaskFn',
  'webhook-create-task.ts': 'TaskApiWebhookCreateTaskFn',
  'linear-webhook-processor.ts': 'LinearIntegrationWebhookProcessorFn',
  'jira-webhook-processor.ts': 'JiraIntegrationWebhookProcessorFn',
  'slack-command-processor.ts': 'SlackIntegrationCommandProcessorFn',
  'orchestration-reconciler.ts': 'OrchestrationReconcilerReconcilerFn',
  'reconcile-stranded-orchestrations.ts': 'StrandedOrchestrationReconcilerReconcilerFn',
};

describe('AgentStack task admission wiring', () => {
  test('the functions that create tasks, and no others, carry the four admission variables', () => {
    const app = new App({ context: { enableSlack: true, enableLinear: true, enableJira: true } });
    const template = Template.fromStack(new AgentStack(app, 'AdmissionWiringStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    }));

    const carriers = Object.entries(template.findResources('AWS::Lambda::Function'))
      .filter(([, fn]) => ADMISSION_VARIABLES.every(name => name in (fn.Properties.Environment?.Variables ?? {})))
      .map(([id]) => id.replace(/[0-9A-F]{8}$/, ''));

    expect(carriers.sort()).toEqual(Object.values(TASK_CREATORS).sort());
  });

  // A handler that starts to call createTaskCore fails here until it is listed with its function,
  // and the test above then asks that function for the variables.
  test('the handlers that reach createTaskCore are the entry files of those functions', () => {
    const handlersDir = path.join(__dirname, '..', '..', 'src', 'handlers');
    // Imports of values only: `import type` is erased when a handler is bundled.
    const valueImports = (file: string): string[] => [...fs.readFileSync(file, 'utf8')
      .matchAll(/^\s*(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?'(\.{1,2}\/[^']+)'/gm)]
      .filter(([, typeOnly]) => !typeOnly)
      .flatMap(([, , specifier]) => [`${specifier}.ts`, `${specifier}/index.ts`].map(name => path.resolve(path.dirname(file), name)))
      .filter(imported => fs.existsSync(imported));
    const reachesCreateTaskCore = (entry: string): boolean => {
      const seen = new Set([path.join(handlersDir, entry)]);
      // A Set also visits what is added to it during the loop.
      for (const file of seen) valueImports(file).forEach(imported => seen.add(imported));
      return seen.has(path.join(handlersDir, 'shared', 'create-task-core.ts'));
    };
    const entries = fs.readdirSync(handlersDir, { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.ts') && !name.startsWith(`shared${path.sep}`));

    expect(entries.filter(reachesCreateTaskCore).sort()).toEqual(Object.keys(TASK_CREATORS).sort());
  });
});
