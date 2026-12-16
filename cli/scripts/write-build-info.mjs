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

// Records what is compiled, for `bgagent --version` (#913): lib/build-info.json holds the
// package version and the commit of the checkout (at least 12 characters of its SHA, never
// a tag name), with `-dirty` when what is compiled (cli/src, package.json, tsconfig.json) had
// uncommitted changes or new files. Runs before `tsc` in the compile script: tsc writes lib/
// even when type checking fails (noEmitOnError is off) and then exits non-zero, so a writer
// run after it would be skipped and leave the previous build's commit beside the new code. When no commit
// can be read (not a git checkout, git missing, a repository git refuses), or this cli/ is
// not the cli/ of the repository git finds (a CLI extracted inside another repository),
// the version alone is recorded and the reason printed.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf-8'));

const git = (...args) => execFileSync('git', args, { cwd: cliDir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Raised when this cli/ is not the cli/ of the repository git finds. */
class NotThisRepository extends Error {}

let commit;
try {
  // Else the commit would be that of whatever repository encloses this directory.
  const prefix = git('rev-parse', '--show-prefix');
  if (prefix !== 'cli/') {
    throw new NotThisRepository(`this cli/ is ${prefix ? `${prefix} in` : 'the root of'} the repository git finds, not its cli/`);
  }
  const sha = git('rev-parse', '--short=12', 'HEAD');
  // Only what is compiled, untracked files included: a new source file is compiled too, and an
  // edit to a test or a doc does not change the CLI.
  const dirty = git('status', '--porcelain', '--', 'src', 'package.json', 'tsconfig.json') !== '';
  commit = `${sha}${dirty ? '-dirty' : ''}`;
} catch (err) {
  // Only git failing (a non-zero exit, or no git at all) or this check: a bug in this script
  // must fail the compile, not silently drop the commit from every build.
  const gitFailed = err.status !== undefined || err.code === 'ENOENT';
  if (!gitFailed && !(err instanceof NotThisRepository)) throw err;
  // git can print warnings before the line that says why; prefer that line.
  const lines = String(err.stderr || err.message).split('\n').map(l => l.trim()).filter(Boolean);
  const reason = lines.find(l => l.startsWith('fatal:')) ?? lines[lines.length - 1];
  console.error(`write-build-info: no commit recorded (${reason}); bgagent --version prints the version alone`);
}

mkdirSync(join(cliDir, 'lib'), { recursive: true });
writeFileSync(join(cliDir, 'lib', 'build-info.json'), `${JSON.stringify({ version, commit })}\n`);
