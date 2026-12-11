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
 * Tests for the two scripts with which a lint, type or dead-code task prints how many
 * files its tool examined, and fails when that is none: `scripts/gate-scope.sh` counts
 * a list of paths, `scripts/knip-scope-reporter.ts` reports knip's own count.
 *
 * Same placement rationale as `check-constants-sync.test.ts`: `cdk/test/` is the Jest
 * tree that can reach the repository root.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('gate-scope.sh', () => {
  const HELPER = path.join(REPO_ROOT, 'scripts/gate-scope.sh');
  const count = (list: string) => spawnSync('sh', [HELPER, 'label'], { input: list, encoding: 'utf-8' });

  test('prints how many paths the list holds, without empty lines and paths under node_modules', () => {
    const result = count('a.ts\n/x/node_modules/y.d.ts\n\nb.ts\n');

    expect(result.stdout).toBe('gate scope: label: 2\n');
    expect(result.status).toBe(0);
  });

  test.each([
    ['is empty', ''],
    ['holds only paths under node_modules', '/x/node_modules/y.d.ts\n'],
  ])('fails when the list %s', (_case, list) => {
    const result = count(list);

    expect(result.stderr).toBe('gate scope: label: 0, so nothing was checked\n');
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
  });

  test('fails closed when the list cannot be counted', () => {
    // No grep on this PATH, so the script gets no count at all. `sh` by its path, for the same reason.
    const result = spawnSync('/bin/sh', [HELPER, 'label'], { input: 'a.ts\n', encoding: 'utf-8', env: { PATH: '/nonexistent' } });

    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
  });
});

describe('knip-scope-reporter.ts', () => {
  jest.setTimeout(60_000);

  /**
   * Run this repository's knip, with the reporter after `symbols`, in a project that holds `files`.
   * knip, not a call of the reporter alone: knip sets the exit code after its reporters have run.
   */
  const knip = (files: Record<string, string>) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-gate-scope-'));
    try {
      // The project is a git root, so knip reads no `.gitignore` of the directories above it: one could match these files.
      fs.mkdirSync(path.join(cwd, '.git'));
      for (const [name, contents] of Object.entries({ 'package.json': '{}', ...files })) {
        fs.writeFileSync(path.join(cwd, name), contents);
      }
      return spawnSync(process.execPath, [
        path.join(REPO_ROOT, 'node_modules/.bin/knip'), '--no-progress',
        '--reporter', 'symbols', '--reporter', path.join(REPO_ROOT, 'scripts/knip-scope-reporter.ts'),
      ], { cwd, encoding: 'utf-8' });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  };

  test('prints how many files knip processed', () => {
    // knip counts the ignored file in its total and does not process it, so the two numbers differ.
    const result = knip({ 'index.js': '', 'ignored.js': '', 'knip.json': '{ "ignore": ["ignored.js"] }' });

    expect(result.stdout).toContain('gate scope: knip: files processed: 1 of 2\n');
    expect(result.status).toBe(0);
  });

  // knip has no finding in a project whose only file is ignored: by itself it exits 0.
  test('makes knip fail when it processed no file', () => {
    const result = knip({ 'ignored.js': '', 'knip.json': '{ "ignore": ["ignored.js"] }' });

    expect(result.stderr).toContain('gate scope: knip: files processed: 0, so nothing was checked\n');
    expect(result.status).toBe(1);
  });
});
