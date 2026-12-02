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

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';
import { cliVersion } from '../src/version';

/**
 * Tests for `cli/scripts/write-build-info.mjs`, which the compile script runs (#913):
 * the script is copied into a throwaway repository with a `cli/` like this one and run
 * there, so the commit it records is one the test made.
 */

const SCRIPT = path.join(__dirname, '..', 'scripts', 'write-build-info.mjs');
const GIT_ENV = {
  // Under a git hook (the pre-push hook runs this suite), GIT_DIR and friends point at the
  // developer's repository: inherited, the fixture's git commands would commit there.
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  // No repository above the temp directory is ever found, whatever encloses it.
  GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

let root: string;
let cliDir: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bgagent-build-info-')));
  cliDir = path.join(root, 'cli');
  fs.mkdirSync(path.join(cliDir, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(cliDir, 'scripts', 'write-build-info.mjs'));
  fs.writeFileSync(path.join(cliDir, 'package.json'), '{"version":"1.2.3"}\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'outside cli/\n');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf-8', env: GIT_ENV }).trim();

function commit(): string {
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return git('rev-parse', '--short=12', 'HEAD');
}

function writeBuildInfo(env: NodeJS.ProcessEnv = GIT_ENV): { info: { version?: string; commit?: string }; out: string } {
  const r = spawnSync(process.execPath, [path.join(cliDir, 'scripts', 'write-build-info.mjs')], {
    encoding: 'utf-8',
    timeout: 20_000,
    env,
  });
  expect(r.status).toBe(0);
  const info = JSON.parse(fs.readFileSync(path.join(cliDir, 'lib', 'build-info.json'), 'utf-8'));
  return { info, out: `${r.stdout}${r.stderr}` };
}

describe('write-build-info.mjs (#913)', () => {
  test('the compile script runs it before tsc, which writes lib/ even when type checking fails', () => {
    // Run after a failing tsc, it would be skipped and leave the previous commit beside new code.
    const { scripts } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
    expect(scripts.compile).toBe('node scripts/write-build-info.mjs && tsc --build tsconfig.json');
  });

  test('records the version and the 12-character commit, and cliVersion reads it back', () => {
    const sha = commit();

    const { info } = writeBuildInfo();
    expect(info).toEqual({ version: '1.2.3', commit: sha });
    // The location version.ts reads, beside the compiled lib/.
    expect(
      cliVersion({ buildInfo: path.join(cliDir, 'lib', 'build-info.json'), packageJson: path.join(cliDir, 'package.json') }),
    ).toBe(`1.2.3 (${sha})`);
  });

  test('a tag never replaces the commit', () => {
    const sha = commit();
    git('tag', '-a', 'v2.0', '-m', 'release');

    expect(writeBuildInfo().info.commit).toBe(sha);
  });

  test('marks uncommitted changes to what is compiled dirty, not changes elsewhere', () => {
    const sha = commit();
    fs.writeFileSync(path.join(root, 'README.md'), 'edited outside cli/\n');
    expect(writeBuildInfo().info.commit).toBe(sha);

    fs.writeFileSync(path.join(cliDir, 'package.json'), '{"version":"1.2.3","x":1}\n');
    expect(writeBuildInfo().info.commit).toBe(`${sha}-dirty`);
  });

  test('a changed tsconfig.json is dirty: it changes what is compiled', () => {
    fs.writeFileSync(path.join(cliDir, 'tsconfig.json'), '{}\n');
    const sha = commit();
    fs.writeFileSync(path.join(cliDir, 'tsconfig.json'), '{"compilerOptions":{}}\n');

    expect(writeBuildInfo().info.commit).toBe(`${sha}-dirty`);
  });

  test('without git on PATH, records the version alone and says why', () => {
    commit();
    const nodeOnly = path.join(root, 'node-only');
    fs.mkdirSync(nodeOnly);
    fs.symlinkSync(process.execPath, path.join(nodeOnly, 'node'));

    const { info, out } = writeBuildInfo({ ...GIT_ENV, PATH: nodeOnly });
    expect(info).toEqual({ version: '1.2.3' });
    expect(out).toContain('write-build-info: no commit recorded (');
  });

  test('writes the file the compiled cliVersion() reads by default', () => {
    // Compiled, version.ts runs from cli/lib/ and reads its default paths from there; a move
    // on either side would silently drop the commit from --version.
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'version.ts'), 'utf-8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true } });
    fs.mkdirSync(path.join(cliDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'lib', 'version.js'), outputText);
    const sha = commit();

    writeBuildInfo();
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- the module the test just compiled
    const compiled = require(path.join(cliDir, 'lib', 'version.js')) as typeof import('../src/version');
    expect(compiled.cliVersion()).toBe(`1.2.3 (${sha})`);
  });

  test('a new, untracked source file is dirty: it gets compiled', () => {
    const sha = commit();
    fs.mkdirSync(path.join(cliDir, 'src'));
    fs.writeFileSync(path.join(cliDir, 'src', 'new.ts'), 'export {};\n');

    expect(writeBuildInfo().info.commit).toBe(`${sha}-dirty`);
  });

  test('an edit under cli/test/ is not dirty: tests are not compiled into the CLI', () => {
    fs.mkdirSync(path.join(cliDir, 'test'));
    fs.writeFileSync(path.join(cliDir, 'test', 'a.test.ts'), 'test("a", () => {});\n');
    const sha = commit();
    fs.writeFileSync(path.join(cliDir, 'test', 'a.test.ts'), 'test("b", () => {});\n');
    fs.writeFileSync(path.join(cliDir, 'test', 'b.test.ts'), 'test("c", () => {});\n');

    expect(writeBuildInfo().info.commit).toBe(sha);
  });

  test('records no commit for a CLI inside another repository: that commit is not the CLI\'s', () => {
    // A CLI extracted from a tarball into some other project's tree.
    const other = path.join(root, 'project');
    fs.mkdirSync(other);
    fs.renameSync(cliDir, path.join(other, 'vendor-cli'));
    cliDir = path.join(other, 'vendor-cli');
    commit();

    const { info, out } = writeBuildInfo();
    expect(info).toEqual({ version: '1.2.3' });
    expect(out).toContain('not its cli/');
  });

  test('outside a git checkout, records the version alone and says why', () => {
    const { info, out } = writeBuildInfo();

    expect(info).toEqual({ version: '1.2.3' });
    expect(out).toContain('write-build-info: no commit recorded');
  });
});
