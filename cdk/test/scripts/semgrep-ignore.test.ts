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
 * Test for `.semgrepignore`, which decides what the Semgrep scans (the `security:sast`
 * tasks of `mise.toml`) do not read.
 *
 * git lists the tracked files that its patterns match. It reads them as the patterns
 * of a `.gitignore`, and Semgrep reads them in that syntax too.
 *
 * Same placement rationale as `check-constants-sync.test.ts`: `cdk/test/` is the Jest
 * tree that can reach the repository root.
 */

import { execFileSync } from 'node:child_process';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');

test('.semgrepignore leaves test code out of the Semgrep scans, and no other tracked file', () => {
  // git reads the file in every directory that holds one, as Semgrep does.
  // ponytail: git stands in for Semgrep here, so the test sees a .semgrepignore as git reads it. Once one needs
  // more than git reads, make this check on Semgrep's own list, in the
  // `security:sast:masking` task, which has Semgrep (the CI build job, which runs this suite, has none):
  // `paths.skipped` of `semgrep scan --json --verbose`, reason `semgrepignore_patterns_match`.
  const leftOut = execFileSync('git', ['ls-files', '-z', '--cached', '--ignored', '--exclude-per-directory=.semgrepignore'], { cwd: REPO_ROOT, encoding: 'utf-8' })
    .split('\0')
    .filter(Boolean);

  // git lists nothing when the file is missing, and the second assertion would then pass on an empty list.
  expect(leftOut).not.toHaveLength(0);
  expect(leftOut.filter((file) => !/(^|\/)tests?\//.test(file))).toEqual([]);
});
