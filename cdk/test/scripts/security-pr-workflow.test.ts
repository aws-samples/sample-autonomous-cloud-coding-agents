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

// The dependency scan of `.github/workflows/security-pr.yml` decides in shell, written in the workflow file, whether a
// change is scanned. A mistake there shows as a required job that passes without a scan.

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

interface Step {
  readonly name?: string;
  readonly env?: Record<string, string>;
  readonly run?: string;
}

const ROOT = path.resolve(__dirname, '../../..');
const WORKFLOW = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/security-pr.yml'), 'utf-8')) as {
  jobs: { 'secrets-deps-actions': { steps: Step[] } };
};
const STEP = WORKFLOW.jobs['secrets-deps-actions'].steps.find((step) => step.name === 'Dependency scan (osv-scanner)');
const IMAGE_STEP = WORKFLOW.jobs['secrets-deps-actions'].steps.find((step) => step.name === 'Build and scan agent image when its inputs changed');

// What the scan reads: each `--lockfile` of the task `security:deps`. The command has to have this one shape: in another
// (`--lockfile=<path>`, `-L <path>`, a directory, a second call) the task could read a lockfile that gets no row below.
const TASK = fs.readFileSync(path.join(ROOT, 'mise.toml'), 'utf-8').split('\n[tasks.').find((table) => table.startsWith('"security:deps"]')) ?? '';
const [, ARGUMENTS = ''] = /^run = ['"]osv-scanner scan((?: --lockfile [^\s'"]+)+)['"]$/m.exec(TASK) ?? [];
const LOCKFILES = ARGUMENTS.split(' --lockfile ').slice(1);
if (LOCKFILES.length === 0) {
  throw new Error('mise.toml: the task security:deps is not one `osv-scanner scan` call with --lockfile <path> arguments only');
}

/** The files of the base commit. */
const BASE = [...LOCKFILES, 'osv-scanner.toml', 'agent/osv-scanner.toml', 'agent/.trivyignore', 'mise.toml', 'cdk/src/main.ts'];

/** The new contents of each file of a change; `null` deletes the file. */
type Change = Record<string, string | null>;

/** A change of nothing the scan reads. The root mise.toml names the scan's task and pins the scanner; no dependency is in it. */
const NO_DEPENDENCY: Change = { 'cdk/src/main.ts': 'head\n', 'mise.toml': 'head\n' };

/** A shell function, so that no `mise` on PATH can start a scan. */
const MISE = 'mise() { echo "$*" >> "$MISE_CALLS"; }';

interface Result {
  readonly status: number | null;
  readonly stdout: string;
  readonly scans: string[];
}

/** Runs the step on a head commit that makes `change` to the base commit. `baseline` is what the range step gives it: by default the base commit. */
function run(change: Change, baseline?: string, step = STEP): Result {
  if (step?.run === undefined) {
    throw new Error('security-pr.yml is missing a scan step in the job secrets-deps-actions');
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-security-pr-workflow-'));
  const root = path.join(work, 'repo');
  const calls = path.join(work, 'mise-calls');
  try {
    // Nothing is inherited but PATH, and git reads no configuration of the machine: under a git hook the GIT_* variables
    // point at the real repository.
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
      MISE_CALLS: calls,
    };
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, env, encoding: 'utf-8' }).trim();
    const commit = (files: Change): string => {
      for (const [file, contents] of Object.entries(files)) {
        if (contents === null) {
          fs.rmSync(path.join(root, file));
        } else {
          fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          fs.writeFileSync(path.join(root, file), contents);
        }
      }
      git('add', '--all');
      git('commit', '--quiet', '--message', 'a commit');
      return git('rev-parse', 'HEAD');
    };
    fs.mkdirSync(root);
    git('init', '--quiet');
    const base = commit(Object.fromEntries(BASE.map((file) => [file, 'base\n'])));
    commit(change);

    // `bash -e` is how Actions runs a step that names no shell. The timeout is spawnSync's own: jest cannot stop a synchronous child.
    const result = spawnSync('bash', ['-e', '-c', `${MISE}\n${step.run}`], {
      cwd: root,
      env: { ...env, DEPS_BASELINE: baseline ?? base, IMAGE_BASELINE: baseline ?? base },
      encoding: 'utf-8',
      timeout: 30_000,
    });
    return {
      status: result.status,
      stdout: result.stdout,
      scans: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf-8').trimEnd().split('\n') : [],
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

describe('the dependency scan of the required pull-request job', () => {
  jest.setTimeout(60_000);

  test('does not scan, and says so, when the change touches a source file and the root mise.toml only', () => {
    const { status, stdout, scans } = run(NO_DEPENDENCY);

    expect(scans).toEqual([]);
    expect(stdout).toContain('skipping the dependency scan');
    expect(status).toBe(0);
  });

  test.each<[string, Change]>([
    ...LOCKFILES.map((file): [string, Change] => [`edits ${file}`, { [file]: 'head\n' }]),
    [`deletes ${LOCKFILES[0]}`, { [LOCKFILES[0]]: null }],
    ['edits osv-scanner.toml', { 'osv-scanner.toml': 'head\n' }],
    ['edits agent/osv-scanner.toml', { 'agent/osv-scanner.toml': 'head\n' }],
    ['adds integrations/x/osv-scanner.toml', { 'integrations/x/osv-scanner.toml': 'head\n' }],
  ])('scans when the change also %s', (_, change) => {
    expect(run({ ...NO_DEPENDENCY, ...change })).toMatchObject({ status: 0, scans: ['run security:deps'] });
  });

  test('scans on a manual dispatch, which has no base commit', () => {
    expect(run(NO_DEPENDENCY, 'HEAD')).toMatchObject({ status: 0, scans: ['run security:deps'] });
  });

  test('fails, without scanning, when git cannot read the base commit', () => {
    const { status, scans } = run(NO_DEPENDENCY, 'deadbeef'.repeat(5));

    expect(scans).toEqual([]);
    expect(status).toBeGreaterThan(0);
  });

  test('takes the base commit from the range step', () => {
    expect(STEP?.env).toEqual({ DEPS_BASELINE: '${{ steps.range.outputs.baseline }}' });
  });
});

describe('the image scan of the required pull-request job', () => {
  // Shown red: agent/.trivyignore removed from the image scan inputs (seeded locally on 007745f6, 2026-12-16)
  test.each([['edit', '# exception removed\n'], ['deletion', null]])('scans a standalone %s of the Trivy exception list', (_change, contents) => {
    expect(IMAGE_STEP?.env).toEqual({ IMAGE_BASELINE: '${{ steps.range.outputs.baseline }}' });
    const result = run({ 'agent/.trivyignore': contents }, undefined, IMAGE_STEP);

    expect(result).toMatchObject({ status: 0, scans: ['//agent:security:image'] });
  });
});
