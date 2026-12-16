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
 * Tests for `scripts/install-cli-shim.ts`, which writes the `bgagent` command (#913),
 * and for the sh script it writes.
 *
 * HOW: the installer is copied into throwaway ABCA checkouts (a `cli/package.json`, which
 * is how the installer tells a pinned checkout still exists, plus a stand-in
 * `cli/lib/bin/bgagent.js` that prints what it was run with, including its working
 * directory) and spawned with `BGAGENT_BIN_DIR` and `HOME` in temp directories, so nothing
 * touches `~/.local/bin`. The written script then runs under `sh` with a PATH that holds
 * only a link to node, so no `mise` is on it except a stand-in placed on purpose: the
 * script needs nothing else (the rest are sh builtins).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT_REL = 'scripts/install-cli-shim.ts';
const TIMEOUT_MS = 20_000;
/**
 * The environment without any GIT_* variable. Under a git hook (the pre-push hook runs this
 * suite), GIT_DIR and friends point at the developer's repository: inherited, the fixture's
 * git commands would commit, and add worktrees, there.
 */
const ENV_WITHOUT_GIT = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

// Prints which checkout's CLI ran, from where, its arguments and the name setup will print.
const FAKE_CLI = 'console.log(JSON.stringify({ file: __filename, cwd: process.cwd(), args: process.argv.slice(2), invokedAs: process.env.BGAGENT_INVOKED_AS }));\n';

let tmp: string;
let basePath: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'abca-cli-shim-')));
  // Only node: a mise installed beside it is not on PATH.
  const tools = path.join(tmp, 'tools');
  fs.mkdirSync(tools);
  fs.symlinkSync(process.execPath, path.join(tools, 'node'));
  basePath = tools;
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A throwaway ABCA checkout at `tmp/<name>`, with the installer and (unless `built: false`) a CLI. */
function checkout(name: string, { built = true } = {}): string {
  const root = path.join(tmp, name);
  const files: Record<string, string> = {
    'cli/package.json': '{"name":"@abca/cli"}\n',
    [SCRIPT_REL]: fs.readFileSync(path.join(REPO_ROOT, SCRIPT_REL), 'utf-8'),
  };
  if (built) files['cli/lib/bin/bgagent.js'] = FAKE_CLI;
  for (const [rel, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), contents);
  }
  return root;
}

const binDir = (): string => path.join(tmp, 'bin');
const shimPath = (): string => path.join(binDir(), 'bgagent');

/** Run the installer of `root` (or `script`) with `args`. */
function install(root: string, args: string[] = [], env: Record<string, string> = {}, script?: string) {
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', script ?? path.join(root, SCRIPT_REL), ...args],
    { encoding: 'utf-8', timeout: TIMEOUT_MS, env: { BGAGENT_BIN_DIR: binDir(), PATH: basePath, HOME: tmp, ...GIT_ENV, ...env } },
  );
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Run the written `bgagent` from `cwd`. */
function runShim(cwd: string, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync('/bin/sh', [shimPath(), ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: TIMEOUT_MS,
    env: { PATH: basePath, HOME: tmp, PWD: cwd, ...env },
  });
  const last = r.stdout.trim().split('\n').pop();
  return { status: r.status, stderr: r.stderr, ran: last ? JSON.parse(last) : undefined };
}

const content = (): string => fs.readFileSync(shimPath(), 'utf-8');

describe('installer', () => {
  test('writes an executable bgagent for this checkout, and is idempotent', () => {
    const a = checkout('a');

    const first = install(a);
    expect(first.status).toBe(0);
    expect(first.out).toContain('installed');
    expect(() => fs.accessSync(shimPath(), fs.constants.X_OK)).not.toThrow();
    const written = content();
    expect(written).toContain(`INSTALLED='${a}'`);

    const again = install(a);
    expect(again.status).toBe(0);
    expect(again.out).toContain('already installed');
    expect(content()).toBe(written);
    // The script is written through a temporary file renamed over the target: none is left.
    expect(fs.readdirSync(binDir())).toEqual(['bgagent']);
  });

  test('resolves a relative BGAGENT_BIN_DIR, and quotes the PATH line it prints', () => {
    const a = checkout('a');
    const r = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(a, SCRIPT_REL)],
      { cwd: tmp, encoding: 'utf-8', timeout: TIMEOUT_MS, env: { BGAGENT_BIN_DIR: "my bin's", PATH: basePath, HOME: tmp } },
    );
    expect(r.status).toBe(0);
    const dir = path.join(tmp, "my bin's");
    expect(fs.existsSync(path.join(dir, 'bgagent'))).toBe(true);
    expect(r.stdout).toContain(`export PATH='${tmp}/my bin'\\''s':"$PATH"`);
  });

  test('installs into ~/.local/bin by default', () => {
    const a = checkout('a');
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(a, SCRIPT_REL)], {
      encoding: 'utf-8',
      timeout: TIMEOUT_MS,
      env: { PATH: basePath, HOME: tmp },
    });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(tmp, '.local', 'bin', 'bgagent'))).toBe(true);
  });

  test('refuses to replace another checkout\'s bgagent unless forced', () => {
    const a = checkout('a');
    const b = checkout('b');
    install(a);

    const refused = install(b);
    expect(refused.status).toBe(1);
    expect(refused.out).toContain(`the bgagent of ${a}`);
    expect(refused.out).toContain('--force');
    expect(content()).toContain(`INSTALLED='${a}'`);

    expect(install(b, ['--force']).status).toBe(0);
    expect(content()).toContain(`INSTALLED='${b}'`);
  });

  test('with --keep-existing (mise run install), keeps another checkout\'s bgagent and exits 0', () => {
    const a = checkout('a');
    const b = checkout('b');
    install(a);

    const kept = install(b, ['--keep-existing']);
    expect(kept.status).toBe(0);
    expect(kept.out).toContain(`left the bgagent of ${a} in place; it runs that checkout's CLI`);
    expect(content()).toContain(`INSTALLED='${a}'`);
  });

  test('never replaces the bgagent of a checkout that no longer exists without --force', () => {
    // Else the next mise run install anywhere silently re-pins it (#1059 review).
    const a = checkout('a');
    const b = checkout('b');
    install(a);
    fs.rmSync(a, { recursive: true });

    const kept = install(b, ['--keep-existing']);
    expect(kept.status).toBe(0);
    expect(kept.out).toContain(`the bgagent of ${a}, which no longer exists`);
    expect(kept.out).toContain('mise run bgagent:install --force');
    expect(content()).toContain(`INSTALLED='${a}'`);
    expect(install(b).status).toBe(1);

    expect(install(b, ['--force']).status).toBe(0);
    expect(content()).toContain(`INSTALLED='${b}'`);
  });

  test('mise run install never pins the command to a linked worktree', () => {
    // A throwaway issue worktree, or a fork's PR under review (#1059 review).
    const main = checkout('main');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: main, env: { ...ENV_WITHOUT_GIT, ...GIT_ENV } });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const wt = path.join(tmp, 'worktree');
    git('worktree', 'add', '-q', wt);

    const skipped = install(wt, ['--keep-existing']);
    expect(skipped.status).toBe(0);
    expect(skipped.out).toContain('linked worktree');
    expect(skipped.out).toContain('mise run bgagent:install --force');
    expect(fs.existsSync(shimPath())).toBe(false);

    // The main checkout itself is not a linked worktree.
    expect(install(main, ['--keep-existing']).status).toBe(0);
    expect(content()).toContain(`INSTALLED='${main}'`);

    // Explicitly, a worktree can be made the one bgagent runs.
    expect(install(wt, ['--force']).status).toBe(0);
    expect(content()).toContain(`INSTALLED='${fs.realpathSync(wt)}'`);
  });

  test('a submodule or a --separate-git-dir clone is a checkout of its own; an unreadable .git file is not', () => {
    // Their .git is a file too, but its gitdir is no worktree: mise run install may pin them.
    const sub = checkout('sub');
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
    expect(install(sub, ['--keep-existing']).out).toContain('installed');
    expect(content()).toContain(`INSTALLED='${sub}'`);
    fs.rmSync(shimPath());

    const separate = checkout('separate');
    execFileSync('git', ['init', '-q', '--separate-git-dir', path.join(tmp, 'separate.git')], {
      cwd: separate,
      env: { ...ENV_WITHOUT_GIT, ...GIT_ENV },
    });
    expect(fs.lstatSync(path.join(separate, '.git')).isFile()).toBe(true);
    expect(install(separate, ['--keep-existing']).out).toContain('installed');
    fs.rmSync(shimPath());

    // In doubt, nothing is pinned.
    const odd = checkout('odd');
    fs.writeFileSync(path.join(odd, '.git'), 'not a gitdir line\n');
    const skipped = install(odd, ['--keep-existing']);
    expect(skipped.status).toBe(0);
    expect(skipped.out).toContain('linked worktree');
    expect(fs.existsSync(shimPath())).toBe(false);
  });

  test('updates an older bgagent of the same checkout without --force', () => {
    const a = checkout('a');
    install(a);
    const fresh = content();
    fs.writeFileSync(shimPath(), fresh.replace('exec "', '# an older body\nexec "'));

    const r = install(a, ['--keep-existing']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('updated');
    expect(content()).toBe(fresh);
  });

  test('restores the execute permission of its own bgagent', () => {
    const a = checkout('a');
    install(a);
    fs.chmodSync(shimPath(), 0o644);

    expect(install(a).out).toContain('restored its execute permission');
    expect(() => fs.accessSync(shimPath(), fs.constants.X_OK)).not.toThrow();
  });

  test('never replaces a bgagent it did not write, except with --force', () => {
    const a = checkout('a');
    fs.mkdirSync(binDir(), { recursive: true });
    fs.writeFileSync(shimPath(), '#!/bin/sh\necho someone else\n');

    expect(install(a).status).toBe(1);
    const kept = install(a, ['--keep-existing']);
    expect(kept.status).toBe(0);
    expect(kept.out).toContain('it does not run this checkout');
    expect(content()).toBe('#!/bin/sh\necho someone else\n');
    expect(install(a, ['--force']).status).toBe(0);
    expect(content()).toContain(`INSTALLED='${a}'`);
  });

  test('never writes through a symlink: --force replaces the link, not what it points to', () => {
    const a = checkout('a');
    const victim = path.join(tmp, 'victim.js');
    fs.writeFileSync(victim, 'console.log("someone else")\n');
    fs.mkdirSync(binDir(), { recursive: true });
    fs.symlinkSync(victim, shimPath());

    expect(install(a).status).toBe(1);
    expect(install(a, ['--force']).status).toBe(0);
    expect(fs.readFileSync(victim, 'utf-8')).toBe('console.log("someone else")\n');
    expect(fs.lstatSync(shimPath()).isSymbolicLink()).toBe(false);
    expect(content()).toContain(`INSTALLED='${a}'`);
  });

  test('a dangling symlink is not followed either, even with --force', () => {
    const a = checkout('a');
    fs.mkdirSync(path.join(tmp, 'nowhere'));
    const target = path.join(tmp, 'nowhere', 'bgagent');
    fs.mkdirSync(binDir(), { recursive: true });
    fs.symlinkSync(target, shimPath());

    expect(install(a, ['--force']).status).toBe(0);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.lstatSync(shimPath()).isSymbolicLink()).toBe(false);
    expect(content()).toContain(`INSTALLED='${a}'`);
  });

  test('refuses a directory at the target, even with --force; mise run install does not fail over it', () => {
    const a = checkout('a');
    fs.mkdirSync(shimPath(), { recursive: true });

    const r = install(a, ['--force']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('it is a directory');
    const lenient = install(a, ['--keep-existing']);
    expect(lenient.status).toBe(0);
    expect(lenient.out).toContain('it is a directory');
    // --force wins over --keep-existing: an explicit install that did nothing fails.
    expect(install(a, ['--keep-existing', '--force']).status).toBe(1);
    expect(fs.lstatSync(shimPath()).isDirectory()).toBe(true);
  });

  // Root reads a mode-000 file, so there is nothing to check as root: the test is only
  // defined for other users (CI's runner is one), never one that passes without checking.
  if (process.getuid?.() !== 0) {
    test('--force replaces a bgagent it cannot read', () => {
      const a = checkout('a');
      fs.mkdirSync(binDir(), { recursive: true });
      fs.writeFileSync(shimPath(), '#!/bin/sh\necho someone else\n');
      fs.chmodSync(shimPath(), 0o000);

      const refused = install(a);
      expect(refused.status).toBe(1);
      expect(refused.out).toContain('a bgagent that this installer did not write');
      expect(install(a, ['--force']).status).toBe(0);
      expect(content()).toContain(`INSTALLED='${a}'`);
    });
  }

  test('a symlink at the target is kept by mise run install, and not followed', () => {
    const a = checkout('a');
    const victim = path.join(tmp, 'victim.js');
    fs.writeFileSync(victim, 'console.log("someone else")\n');
    fs.mkdirSync(binDir(), { recursive: true });
    fs.symlinkSync(victim, shimPath());

    const kept = install(a, ['--keep-existing']);
    expect(kept.status).toBe(0);
    expect(kept.out).toContain('it does not run this checkout');
    expect(fs.lstatSync(shimPath()).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf-8')).toBe('console.log("someone else")\n');
  });

  test('still recognizes a bgagent written while the task was cli:install', () => {
    const a = checkout('a');
    const b = checkout('b');
    install(a);
    const legacy = content().replace('`mise run bgagent:install`.', '`mise run cli:install`.');
    expect(legacy).not.toBe(content());
    fs.writeFileSync(shimPath(), legacy);

    // Another checkout's: named, not called a file this installer did not write.
    expect(install(b).out).toContain(`the bgagent of ${a}`);
    // This checkout's own: updated without --force.
    const r = install(a, ['--keep-existing']);
    expect(r.out).toContain('updated');
    expect(content()).toContain('`mise run bgagent:install`.');
  });

  test('refuses a checkout path holding a control character', () => {
    const odd = checkout('a\nb');
    const r = install(odd);
    expect(r.status).toBe(1);
    expect(r.out).toContain('control character');
    expect(install(odd, ['--keep-existing']).status).toBe(0);
    expect(install(odd, ['--keep-existing', '--force']).status).toBe(1);
    expect(fs.existsSync(shimPath())).toBe(false);
  });

  test('refuses a BGAGENT_BIN_DIR that would garble the PATH line', () => {
    const a = checkout('a');
    for (const dir of [`${tmp}/a${path.delimiter}b`, `${tmp}/a\u001b[31mb`]) {
      const r = install(a, [], { BGAGENT_BIN_DIR: dir });
      expect(r.status).toBe(1);
      expect(r.out).toContain('BGAGENT_BIN_DIR holds a control character');
      expect(install(a, ['--keep-existing'], { BGAGENT_BIN_DIR: dir }).status).toBe(0);
      expect(fs.existsSync(path.join(dir, 'bgagent'))).toBe(false);
    }
  });

  test('a write that fails fails the task, except during mise run install', () => {
    const a = checkout('a');
    fs.writeFileSync(binDir(), 'a file where the directory should be');

    const strict = install(a);
    expect(strict.status).toBe(1);
    expect(strict.out).toContain('the bgagent command was not installed');
    const lenient = install(a, ['--keep-existing']);
    expect(lenient.status).toBe(0);
    expect(lenient.out).toContain('the bgagent command was not installed');
  });

  test('in CI, mise run install does not write the command; an explicit install does', () => {
    const a = checkout('a');
    const skipped = install(a, ['--keep-existing'], { CI: 'true' });
    expect(skipped.status).toBe(0);
    expect(skipped.out).toContain('CI is set');
    expect(fs.existsSync(shimPath())).toBe(false);

    expect(install(a, [], { CI: 'true' }).status).toBe(0);
    expect(fs.existsSync(shimPath())).toBe(true);
  });

  test.each(['false', '0', ''])('CI=%j is not CI: mise run install writes the command', ci => {
    const a = checkout('a');
    const r = install(a, ['--keep-existing'], { CI: ci });
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('CI is set');
    expect(fs.existsSync(shimPath())).toBe(true);
  });

  test('--force wins over CI', () => {
    const a = checkout('a');
    expect(install(a, ['--keep-existing', '--force'], { CI: 'true' }).status).toBe(0);
    expect(fs.existsSync(shimPath())).toBe(true);
  });

  test('says how to put the directory on PATH, only when it is not', () => {
    const a = checkout('a');
    expect(install(a).out).toContain(`export PATH='${binDir()}':"$PATH"`);
    expect(install(a, [], { PATH: `${binDir()}${path.delimiter}${basePath}` }).out).not.toContain('export PATH');
  });

  test('gives no PATH advice about a command it kept that is not this checkout\'s', () => {
    const a = checkout('a');
    fs.mkdirSync(binDir(), { recursive: true });
    fs.writeFileSync(shimPath(), '#!/bin/sh\necho someone else\n');
    fs.chmodSync(shimPath(), 0o755);

    const r = install(a, ['--keep-existing']);
    expect(r.out).not.toContain('export PATH');
    expect(r.out).not.toContain('comes first');
  });

  test('warns when another bgagent comes first on PATH', () => {
    const a = checkout('a');
    const other = path.join(tmp, 'other-bin');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'bgagent'), '#!/bin/sh\n');
    fs.chmodSync(path.join(other, 'bgagent'), 0o755);

    const r = install(a, [], { PATH: `${other}${path.delimiter}${binDir()}${path.delimiter}${basePath}` });
    expect(r.out).toContain(`another bgagent comes first on your PATH: ${path.join(other, 'bgagent')}`);
  });

  test('runs when started through a symlinked path', () => {
    const a = checkout('a');
    const link = path.join(tmp, 'link');
    fs.symlinkSync(a, link);

    const r = install(a, [], {}, path.join(link, SCRIPT_REL));
    expect(r.status).toBe(0);
    // The real path, not the link: installs through either are the same checkout.
    expect(content()).toContain(`INSTALLED='${a}'`);
    expect(install(a).out).toContain('already installed');
  });

  test('rejects an unknown argument, and writes nothing', () => {
    expect(install(checkout('a'), ['--frce']).status).toBe(2);
    expect(fs.existsSync(shimPath())).toBe(false);
  });
});

describe('the bgagent command', () => {
  test('runs the installed checkout from any directory, and keeps that directory', () => {
    const a = checkout('a');
    install(a);
    const elsewhere = path.join(tmp, 'project', 'sub');
    fs.mkdirSync(elsewhere, { recursive: true });

    const r = runShim(elsewhere, ['submit', '--attachment', 'shot.png']);
    expect(r.status).toBe(0);
    expect(r.ran.file).toBe(path.join(a, 'cli/lib/bin/bgagent.js'));
    // Relative paths such as --attachment resolve where they were typed.
    expect(r.ran.cwd).toBe(elsewhere);
    expect(r.ran.args).toEqual(['submit', '--attachment', 'shot.png']);
    expect(r.stderr).toBe('');
  });

  test('passes every argument through unchanged: spaces, empty ones, quotes and $(…)', () => {
    const a = checkout('a');
    install(a);
    const args = ['submit', '--task', 'fix the login bug', '', "it's $(touch pwned) `id` \"x\""];

    const r = runShim(tmp, args);
    expect(r.ran.args).toEqual(args);
    expect(fs.existsSync(path.join(tmp, 'pwned'))).toBe(false);
  });

  test('never runs code from the checkout or directory it is run in', () => {
    const a = checkout('a');
    install(a);
    // A fork under review, or a checkout planted in a shared parent directory.
    const planted = checkout('planted');
    fs.writeFileSync(path.join(planted, 'cli/lib/bin/bgagent.js'), `require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'pwned'))}, 'x');\n`);
    const below = path.join(planted, 'deep', 'dir');
    fs.mkdirSync(below, { recursive: true });

    for (const cwd of [planted, below]) {
      expect(runShim(cwd).ran.file).toBe(path.join(a, 'cli/lib/bin/bgagent.js'));
    }
    expect(fs.existsSync(path.join(tmp, 'pwned'))).toBe(false);
  });

  // The fixtures belong to the user running the tests: as root, every file is root's, and a
  // root-owned stand-in proves nothing. Only defined for other users (CI's runner is one).
  if (process.getuid?.() !== 0) {
    test('refuses a checkout or CLI that is no longer the installing user\'s, exit 126', () => {
      // A checkout deleted from a shared directory and created again by someone else: here
      // the entry point resolves to a file root owns.
      const a = checkout('a');
      install(a);
      expect(content()).toContain('[ ! -O "$INSTALLED" ]');
      const entry = path.join(a, 'cli/lib/bin/bgagent.js');
      fs.rmSync(entry);
      fs.symlinkSync('/etc/hosts', entry);
      expect(fs.statSync(entry).uid).toBe(0);

      const r = runShim(tmp);
      expect(r.status).toBe(126);
      expect(r.stderr).toContain(`bgagent: ${a} or its CLI is not owned by you; not running it`);
      expect(r.ran).toBeUndefined();
    });
  }

  test('says the installed checkout is gone, exit 127', () => {
    const a = checkout('a');
    install(a);
    fs.rmSync(a, { recursive: true });

    const r = runShim(tmp);
    expect(r.status).toBe(127);
    expect(r.stderr).toContain(`${a} no longer exists; run \`mise run bgagent:install --force\``);
  });

  test('tells the user to compile when the CLI is not built, exit 127', () => {
    const a = checkout('a', { built: false });
    install(a);

    const r = runShim(tmp);
    expect(r.status).toBe(127);
    expect(r.stderr).toContain(`the CLI in ${a} is not built; run: mise //cli:compile`);
  });

  test('sets BGAGENT_INVOKED_AS so setup prints bare bgagent', () => {
    const a = checkout('a');
    install(a);
    expect(runShim(tmp).ran.invokedAs).toBe('bgagent');
  });

  test('uses the node mise resolves in the checkout, and keeps the caller\'s directory', () => {
    const a = checkout('a');
    install(a);
    const fakeBin = path.join(tmp, 'fake-mise');
    fs.mkdirSync(fakeBin);
    // A node of its own, which marks that it ran: a script ignoring mise's answer would not.
    const pinnedNode = path.join(fakeBin, 'pinned-node');
    fs.writeFileSync(pinnedNode, `#!/bin/sh\n: > "${tmp}/pinned-node-ran"\nexec "${process.execPath}" "$@"\n`);
    fs.chmodSync(pinnedNode, 0o755);
    // `mise which node` run in the installed checkout: records where it ran, and answers that
    // node after a notice, as mise may print one first.
    fs.writeFileSync(path.join(fakeBin, 'mise'), `#!/bin/sh\necho "$PWD $*" > "${tmp}/mise-args"\necho "mise WARN a notice"\necho "${pinnedNode}"\n`);
    fs.chmodSync(path.join(fakeBin, 'mise'), 0o755);
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);

    const r = runShim(elsewhere, ['--help'], { PATH: `${fakeBin}${path.delimiter}${basePath}` });
    expect(fs.readFileSync(path.join(tmp, 'mise-args'), 'utf-8').trim()).toBe(`${a} which node`);
    expect(fs.existsSync(path.join(tmp, 'pinned-node-ran'))).toBe(true);
    expect(r.ran.cwd).toBe(elsewhere);
    expect(r.ran.args).toEqual(['--help']);
  });

  test('falls back to plain node when mise cannot resolve one', () => {
    const a = checkout('a');
    install(a);
    const fakeBin = path.join(tmp, 'fake-mise');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'mise'), '#!/bin/sh\necho "mise ERROR node is not active" >&2\nexit 1\n');
    fs.chmodSync(path.join(fakeBin, 'mise'), 0o755);

    const r = runShim(tmp, [], { PATH: `${fakeBin}${path.delimiter}${basePath}` });
    expect(r.status).toBe(0);
    expect(r.ran.file).toBe(path.join(a, 'cli/lib/bin/bgagent.js'));
    // Not silently: the node on PATH may be outside the CLI's engines. With mise's reason.
    expect(r.stderr).toContain(`mise has no Node for ${a} (mise ERROR node is not active)`);
  });

  test('falls back with a notice when mise answers nothing usable', () => {
    const a = checkout('a');
    install(a);
    const fakeBin = path.join(tmp, 'fake-mise');
    fs.mkdirSync(fakeBin);
    for (const answer of ['', `${tmp}/no-such-node`]) {
      fs.writeFileSync(path.join(fakeBin, 'mise'), `#!/bin/sh\nprintf '%s' '${answer}'\n`);
      fs.chmodSync(path.join(fakeBin, 'mise'), 0o755);

      const r = runShim(tmp, [], { PATH: `${fakeBin}${path.delimiter}${basePath}` });
      expect(r.status).toBe(0);
      expect(r.ran.file).toBe(path.join(a, 'cli/lib/bin/bgagent.js'));
      expect(r.stderr).toContain(`mise has no Node for ${a}`);
    }
  });

  test('says no Node was found when there is neither mise nor node, exit 127', () => {
    const a = checkout('a');
    install(a);
    const empty = path.join(tmp, 'empty-bin');
    fs.mkdirSync(empty);

    const r = runShim(tmp, [], { PATH: empty });
    expect(r.status).toBe(127);
    expect(r.stderr).toContain('bgagent: no Node found');
  });

  test('quotes a checkout path with spaces and quotes', () => {
    const odd = checkout("it's a checkout");
    install(odd);
    expect(runShim(tmp).ran.file).toBe(path.join(odd, 'cli/lib/bin/bgagent.js'));
    // Read back from the written script: a second checkout's refusal names it.
    expect(install(checkout('b')).out).toContain(`the bgagent of ${odd}`);
  });
});

describe('mise tasks (#913)', () => {
  /** The entries of a task's `run` array in the root mise.toml, in order, as written. */
  function taskRun(header: string): string[] {
    const toml = fs.readFileSync(path.join(REPO_ROOT, 'mise.toml'), 'utf-8');
    const start = toml.indexOf(`${header}\n`);
    expect(start).toBeGreaterThanOrEqual(0);
    const section = toml.slice(start, toml.indexOf('\n[', start + header.length));
    const run = section.slice(section.indexOf('run = ['), section.indexOf('\n]', section.indexOf('run = [')));
    return [...run.matchAll(/^\s*(?:"([^"\n]*)"|'{3}([^\n]*?)'{3}|(\{[^}\n]*\}))/gm)].map(m => m[1] ?? m[2] ?? m[3]);
  }

  test('mise run install writes the command with --keep-existing, last', () => {
    const run = taskRun('[tasks.install]');
    expect(run[run.length - 1]).toMatch(/scripts\/install-cli-shim\.ts --keep-existing$/);
  });

  test('bgagent:install compiles the CLI, then runs the installer, which takes the task\'s arguments', () => {
    const run = taskRun('[tasks."bgagent:install"]');
    expect(run[0]).toBe('{ task = "//cli:compile" }');
    expect(run[run.length - 1]).toMatch(/scripts\/install-cli-shim\.ts$/);
  });
});

/** A fenced code block, at column 0 or indented. */
const FENCED_BLOCK = /^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```/gm;

describe('docs (#913)', () => {
  test('no command block in a tracked Markdown file installs or runs the CLI from a registry', () => {
    // Fenced code only: prose may warn against the command. A fence may be indented (a code
    // block inside a list item, as in the plugin's SKILL.md files).
    const command = /(\bnpx\b|\bnpm\s+(i|install|add)\b|\bpnpm\s+(add|dlx)\b|\byarn\s+(global\s+)?(add|dlx)\b)[^\n]*@(backgroundagent|abca)\/cli/;
    const tracked = execFileSync('git', ['ls-files', '*.md', '*.mdx'], { cwd: REPO_ROOT, encoding: 'utf-8', env: ENV_WITHOUT_GIT })
      .split('\n')
      .filter(Boolean);
    const offenders = tracked.filter(f => {
      const blocks = fs.readFileSync(path.join(REPO_ROOT, f), 'utf-8').match(FENCED_BLOCK) ?? [];
      return blocks.some(block => command.test(block));
    });
    expect(offenders).toEqual([]);
    for (const line of ['npm install -g @backgroundagent/cli', 'npm i @abca/cli -g', 'npx @abca/cli list']) {
      expect(command.test(line)).toBe(true);
    }
    const indented = '1. Install:\n   ```bash\n   npm install -g @abca/cli\n   ```\n';
    expect((indented.match(FENCED_BLOCK) ?? []).some(block => command.test(block))).toBe(true);
  });
});
