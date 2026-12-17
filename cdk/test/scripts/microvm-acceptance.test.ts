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

// ponytail: `normal`, `approve` and `expiry` run here, each with one task and one worker state. `cancel` and `declined`
// need a worker whose state changes and `burst` a status list per task: give `Task` those with the first such case.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../../scripts/microvm-acceptance.sh');

/** What the stand-in `date` prints. The script takes it as its run id, which is part of the file names it gives a task. */
const RUN = '20260101000000';
const PR = 'https://github.com/owner/repo/pull/7';

/** What the stand-ins answer about the one task of a run: `task-1`, on the worker `vm-1`. */
interface Task {
  /** Its status at each `status` call in turn; the last one stays. */
  readonly statuses: string[];
  readonly prUrl?: string;
  readonly events?: object[];
  /** The state of its worker. */
  readonly worker?: string;
  /** `submit` exits 1 and prints no task. */
  readonly submitFails?: boolean;
}

// What `bgagent <command> --output json` prints, as far as the script reads it. It reads no flag.
const BGAGENT = `const fs = require('node:fs');
const task = JSON.parse(fs.readFileSync('task.json', 'utf8'));
const [command, id] = process.argv.slice(2);
fs.appendFileSync('calls.log', 'bgagent ' + JSON.stringify(process.argv.slice(2)) + '\\n');
const print = (value) => console.log(JSON.stringify(value, null, 2));
switch (command) {
  case 'submit':
    if (task.submitFails) process.exit(1);
    print({ task_id: 'task-1', status: 'SUBMITTED' });
    break;
  case 'status': {
    // How often the status was asked for, this call included.
    const asked = fs.readFileSync('calls.log', 'utf8').split('\\n').filter((call) => call.startsWith('bgagent ["status"')).length;
    print({ task_id: id, status: task.statuses[Math.min(asked, task.statuses.length) - 1], session_id: 'vm-1', pr_url: task.prUrl ?? null });
    break;
  }
  case 'events':
    print({ data: task.events, pagination: { next_token: null, has_more: false } });
    break;
  case 'pending':
    print({ pending: [{ task_id: 'task-0', request_id: 'req-0' }, { task_id: 'task-1', request_id: 'req-1' }] });
    break;
}
`;

// The part of @aws-sdk/client-lambda-microvms that reads the state of a worker.
const MICROVMS = `const fs = require('node:fs');
exports.GetMicrovmCommand = class GetMicrovmCommand {
  constructor(input) { this.input = input; }
};
exports.LambdaMicrovmsClient = class {
  async send(command) {
    fs.appendFileSync('calls.log', 'microvm ' + command.constructor.name + ' ' + command.input.microvmIdentifier + '\\n');
    return { state: JSON.parse(fs.readFileSync('task.json', 'utf8')).worker };
  }
};
`;

interface Outcome {
  readonly status: number | null;
  readonly stderr: string;
  /** The rows of results.tsv under its heading: scenario, result, task, evidence. */
  readonly rows: string[][];
  /** What the stand-ins were called with, in order. The arguments of `bgagent` are logged as JSON, one string each. */
  readonly calls: string[];
}

// The script looks for the CLI and the MicroVM client from its own place in the checkout. A copy of it therefore runs in a
// directory that holds a stand-in of each: no task is submitted and AWS is not called.
function accept(scenario: string, task: Task): Outcome {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-microvm-acceptance-test-'));
  try {
    const write = (file: string, text: string, mode?: number) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text, { mode });
    };
    write('scripts/microvm-acceptance.sh', fs.readFileSync(SCRIPT, 'utf-8'));
    write('cli/lib/bin/bgagent.js', BGAGENT);
    write('cdk/node_modules/@aws-sdk/client-lambda-microvms/index.js', MICROVMS);
    write('task.json', JSON.stringify(task));
    write('calls.log', '');
    // No wait between two polls, no table at the end, and a run id that the events of a task can name.
    write('bin/sleep', '#!/bin/sh\n', 0o755);
    write('bin/column', '#!/bin/sh\n', 0o755);
    write('bin/date', `#!/bin/sh\necho ${RUN}\n`, 0o755);
    const result = spawnSync('bash', [path.join(root, 'scripts/microvm-acceptance.sh'), scenario], {
      // The stand-ins read task.json and write calls.log here. Inside the checkout, `node -e` would also find the real
      // client before the one that NODE_PATH names.
      cwd: root,
      env: {
        PATH: [path.join(root, 'bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        ABCA_ACCEPT_REPO: 'owner/repo',
        ABCA_ACCEPT_OUT: path.join(root, 'out'),
      },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    const lines = (file: string) => fs.readFileSync(path.join(root, file), 'utf-8').split('\n').filter(Boolean);
    return {
      status: result.status,
      stderr: result.stderr,
      rows: lines('out/results.tsv').slice(1).map((row) => row.split('\t')),
      calls: lines('calls.log'),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The script needs jq, which this repository does not install. Where bash cannot run jq the suite is skipped, except in CI.
// jq is tried in the temp directory, where the script will run: a version manager's shim runs in some directories only.
const jq = spawnSync('bash', ['-c', 'jq --version'], { cwd: os.tmpdir() }).status === 0;
if (process.env.CI === 'true' && !jq) {
  throw new Error('CI requires jq on PATH; the suite of scripts/microvm-acceptance.sh must not skip');
}
const suite = jq ? describe : describe.skip;

suite('microvm-acceptance.sh', () => {
  jest.setTimeout(90_000);

  test.each<[string, string[], string, string]>([
    ['passes a task that completed with a pull request and whose worker is terminated',
      ['RUNNING', 'COMPLETED'], 'PASS', `completed, PR ${PR}, worker TERMINATED`],
    ['fails a task that failed', ['FAILED'], 'FAIL', 'status FAILED, worker TERMINATED'],
  ])('normal %s', (_case, statuses, verdict, evidence) => {
    // Both tasks opened a pull request and left a terminated worker: the status alone decides.
    const result = accept('normal', { statuses, prUrl: PR, worker: 'TERMINATED' });

    expect(result.rows).toEqual([['normal', verdict, 'task-1', evidence]]);
    expect(result.status).toBe(verdict === 'PASS' ? 0 : 1);
    expect(result.calls).toContain('microvm GetMicrovmCommand vm-1');
  });

  test('approve submits its task with the sleep delay and approves the pending request of that task', () => {
    const result = accept('approve', { statuses: ['AWAITING_APPROVAL', 'COMPLETED'], prUrl: PR, worker: 'SUSPENDED' });

    expect(result.rows).toEqual([['approve', 'PASS', 'task-1', `slept, woke on approve, completed, PR ${PR}`]]);
    expect(result.status).toBe(0);
    expect(result.calls[0]).toContain(',"--microvm-sleep-after","60",');
    expect(result.calls).toContain('microvm GetMicrovmCommand vm-1');
    // `pending` lists the request of another task first.
    expect(result.calls).toContain('bgagent ["approve","task-1","req-1"]');
  });

  const timedOut = { event_type: 'agent_milestone', metadata: { milestone: 'approval_timed_out' } };
  const toolResult = (preview: string) => ({ event_type: 'agent_tool_result', metadata: { tool_name: 'Write', content_preview: preview } });
  const deniedEnv = toolResult(`Approval timed out, nothing written: docs/accept-${RUN}-expiry.env`);
  const wroteEnv = toolResult(`File created successfully at: docs/accept-${RUN}-expiry.env`);
  const wroteExample = toolResult(`File created successfully at: docs/accept-${RUN}-expiry.example`);

  test.each<[string, object[], string, string]>([
    ['passes when the gate timed out and the gated file was not written',
      [timedOut, deniedEnv, wroteExample], 'PASS', 'gate timed out while asleep, gated .env write never ran, task TIMED_OUT'],
    ['fails when the gated file was written', [timedOut, wroteEnv], 'FAIL', 'status TIMED_OUT, timeout events 1, .env writes 1'],
    ['fails when no event tells of a timeout', [deniedEnv, wroteExample], 'FAIL', 'status TIMED_OUT, timeout events 0, .env writes 0'],
  ])('expiry %s', (_case, events, verdict, evidence) => {
    const result = accept('expiry', { statuses: ['AWAITING_APPROVAL', 'TIMED_OUT'], worker: 'SUSPENDED', events });

    expect(result.rows).toEqual([['expiry', verdict, 'task-1', evidence]]);
    expect(result.status).toBe(verdict === 'PASS' ? 0 : 1);
    // Its task gets no sleep delay of its own, so that the platform default applies, and no empty argument in its place.
    expect(result.calls[0]).not.toMatch(/--microvm-sleep-after|,"",/);
    expect(result.calls).toContain('microvm GetMicrovmCommand vm-1');
  });

  test('fails when a scenario recorded no result', () => {
    const result = accept('normal', { statuses: [], submitFails: true });

    expect(result.rows).toEqual([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('only 0 of 1 scenarios recorded a result');
  });
});
