#!/usr/bin/env -S node --experimental-strip-types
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
 * Writes the `bgagent` command (#913): a small sh script in `~/.local/bin` that runs
 * the CLI of this checkout. The CLI is not published to npm, and should not be: it is
 * tied to the checkout the stack was deployed from (bootstrap version, the
 * DeploymentFeatures output, API shapes shared with the handlers).
 *
 * The script always runs the checkout that installed it, and never CLI code from the
 * directory it is run in (`bgagent setup` then deploys the checkout it runs in, see
 * cli/README.md): a fork's PR checked out for review, or a directory another
 * user planted in a shared parent, must not run with the operator's credentials. To
 * use another checkout or worktree, run `mise run bgagent:install --force` from its repo
 * root. It finds that checkout's Node with `mise which node`, run in a subshell that
 * changes to the checkout (no install, no trust prompt), so the caller's working
 * directory is kept and relative paths such as `--attachment` resolve where the user
 * typed them.
 *
 *   mise run bgagent:install          compile the CLI, then write the command
 *   mise run bgagent:install --force  replace another checkout's bgagent, or a file
 *                                     this installer did not write
 *   (mise run install)                runs this with --keep-existing: writes the command
 *                                     only when there is none or it is this checkout's
 *                                     own (then updates it), never from a linked worktree
 *                                     or when CI is set, and never fails the install
 *
 * The task is not called `cli:install`: from inside `cli/`, mise resolves that name to
 * `//cli:install`, a forced `yarn install` that writes no command.
 *
 * `BGAGENT_BIN_DIR` overrides the directory (default `~/.local/bin`).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** A line every script this installer writes contains; how one is recognized. */
const SHIM_MARKER = '# bgagent: written by `mise run bgagent:install`.';
/** The marker of scripts written while the task was still `cli:install`: still this installer's. */
const LEGACY_SHIM_MARKER = '# bgagent: written by `mise run cli:install`.';

/** Quote a value for sh: single quotes, with an embedded quote closed, escaped, reopened. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `bgagent` script for a checkout installed at `checkout`. With `checkOwner` (the
 * installing user owned the checkout), it refuses to run a checkout or CLI entry point that
 * user no longer owns: a checkout deleted from a shared directory such as `/tmp` and created
 * again there by another user would otherwise run their code with this user's credentials.
 * Without it (a checkout another user owns, as in a root container on a bind mount, or no
 * uids on this platform) the script does not check.
 */
function renderShim(checkout: string, { checkOwner }: { readonly checkOwner: boolean }): string {
  const ownerCheck = checkOwner
    ? `# Installed from a checkout you owned: never run one that is not yours now (deleted and created
# again by another user, under a shared directory such as /tmp).
if [ ! -O "$INSTALLED" ] || [ ! -O "$INSTALLED/cli/lib/bin/bgagent.js" ]; then
  echo "bgagent: $INSTALLED or its CLI is not owned by you; not running it. Run \\\`mise run bgagent:install --force\\\` from the repo root of your checkout" >&2
  exit 126
fi
`
    : '';
  return `#!/bin/sh
${SHIM_MARKER} \`mise run bgagent:install --force\` from another checkout makes it run that one.
INSTALLED=${shQuote(checkout)}
# Always this checkout, never one found from the working directory: no code from where you are runs.
if [ ! -d "$INSTALLED" ]; then
  echo "bgagent: $INSTALLED no longer exists; run \\\`mise run bgagent:install --force\\\` from the repo root of a checkout" >&2
  exit 127
fi
if [ ! -f "$INSTALLED/cli/lib/bin/bgagent.js" ]; then
  echo "bgagent: the CLI in $INSTALLED is not built; run: mise //cli:compile (in $INSTALLED)" >&2
  exit 127
fi
${ownerCheck}# setup prints its next steps the way the CLI was launched (cliInvocation).
BGAGENT_INVOKED_AS=bgagent
export BGAGENT_INVOKED_AS
# The Node that checkout pins, found in a subshell: the caller's working directory stays,
# so relative paths resolve where they were typed. Without mise, plain node; with mise but
# without a usable answer, plain node too, and a line saying why (it may be outside engines).
nl='
'
node_bin=
if command -v mise >/dev/null 2>&1; then
  if out=$(cd "$INSTALLED" && mise which node 2>&1); then
    # The path is the last line: mise may print a notice before it.
    node_bin=\${out##*"$nl"}
  fi
  if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
    echo "bgagent: mise has no Node for $INSTALLED (\${out%%"$nl"*}); run: mise install, in $INSTALLED. Using node from PATH" >&2
    node_bin=
  fi
fi
if [ -z "$node_bin" ] && ! command -v node >/dev/null 2>&1; then
  echo "bgagent: no Node found: install mise and run: mise install, in $INSTALLED (or put Node on PATH)" >&2
  exit 127
fi
exec "\${node_bin:-node}" "$INSTALLED/cli/lib/bin/bgagent.js" "$@"
`;
}

/** The checkout a script written by this installer runs; undefined for any other file. */
function installedCheckout(content: string): string | undefined {
  if (!content.includes(SHIM_MARKER) && !content.includes(LEGACY_SHIM_MARKER)) return undefined;
  const line = content.split('\n').find(l => l.startsWith('INSTALLED='));
  if (!line) return undefined;
  const quoted = line.slice('INSTALLED='.length);
  if (!quoted.startsWith("'") || !quoted.endsWith("'")) return undefined;
  return quoted.slice(1, -1).replace(/'\\''/g, "'");
}

/** A directory at the target path: never replaced, even with --force. */
const DIRECTORY = Symbol('directory');

/**
 * What is at the target path: undefined for nothing (write without --force), DIRECTORY,
 * null for something that is not a readable regular file (needs --force), else the content.
 * Compare with `=== undefined` / `=== null`: an empty file's content is falsy too.
 */
type Existing = string | null | typeof DIRECTORY | undefined;

/**
 * What is at the target path: undefined when nothing is, DIRECTORY for a directory, null
 * when it is not a regular file (a symlink, even a dangling one) or cannot be read, else its
 * content. lstat, so a symlink is never followed: writing through one would overwrite what
 * it points to. An unreadable file is not this installer's (it writes 0755), and the rename
 * of --force replaces it all the same.
 */
function readExisting(target: string): Existing {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (stat.isDirectory()) return DIRECTORY;
  if (!stat.isFile()) return null;
  try {
    return fs.readFileSync(target, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return null;
    throw err;
  }
}

/** `ours` on a kept command: it is this checkout's own, current one (PATH advice applies to it). */
type Plan =
  | { readonly action: 'write'; readonly reason: string }
  | { readonly action: 'keep'; readonly ours: boolean; readonly reason: string }
  | { readonly action: 'refuse'; readonly reason: string };

/** True only when the checkout is not there: one that cannot be read (EACCES) is not called gone. */
function isGone(checkout: string): boolean {
  try {
    fs.statSync(path.join(checkout, 'cli', 'package.json'));
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/** What to do with what is already at the target path. `force` wins over `keepExisting`. */
function planInstall(
  existing: Existing,
  checkout: string,
  shim: string,
  options: { readonly force: boolean; readonly keepExisting: boolean; readonly executable: boolean },
): Plan {
  if (existing === undefined) return { action: 'write', reason: 'installed' };
  if (existing === DIRECTORY) return { action: 'refuse', reason: 'it is a directory; remove it first' };
  if (existing === shim) {
    return options.executable
      ? { action: 'keep', ours: true, reason: 'already installed' }
      : { action: 'write', reason: 'restored its execute permission' };
  }
  const other = existing === null ? undefined : installedCheckout(existing);
  if (other === checkout) return { action: 'write', reason: 'updated' };
  const gone = other !== undefined && isGone(other);
  const what =
    other === undefined
      ? 'a bgagent that this installer did not write'
      : `the bgagent of ${other}${gone ? ', which no longer exists' : ''}`;
  const hint = 'Run `mise run bgagent:install --force` from the repo root of this checkout to replace it';
  if (options.force) return { action: 'write', reason: `replaced ${what}` };
  if (options.keepExisting) {
    const runs =
      other === undefined ? 'it does not run this checkout' : gone ? 'it does not run' : 'it runs that checkout\'s CLI';
    return { action: 'keep', ours: false, reason: `left ${what} in place; ${runs}. ${hint}` };
  }
  return { action: 'refuse', reason: `it holds ${what}. ${hint}` };
}

/** Write `content` to `target` through a new file renamed over it: atomic, and it replaces a symlink, never what it points to. */
function writeAtomic(binDir: string, target: string, content: string): void {
  const tmp = path.join(binDir, `.bgagent.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmp, flags, 0o700);
  try {
    try {
      // writeFileSync on a descriptor loops until all is written; writeSync may write less.
      fs.writeFileSync(fd, content);
      fs.fchmodSync(fd, 0o755);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    // Never leave an executable temporary file behind, and report the first error, not this one's.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The original error says what went wrong.
    }
    throw err;
  }
}

/** The first executable `bgagent` on a PATH value, if any. */
function firstOnPath(pathValue: string | undefined): string | undefined {
  for (const dir of (pathValue ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, 'bgagent');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not there or not executable: look in the next directory.
    }
  }
  return undefined;
}

function sameFile(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * True when `checkout` is a linked worktree. `mise run install` runs in every new worktree,
 * often a throwaway issue worktree or a fork's PR under review: the command must not get
 * pinned to one of those. Read from the file system, so a missing or broken git cannot make
 * a worktree look like a main checkout:
 * - `.git` a directory (a main checkout), or none (a tarball): false.
 * - `.git` a file whose `gitdir:` is `<common dir>/worktrees/<name>`: true.
 * - `.git` a file with another `gitdir:` (a submodule's `.git/modules/<name>`, a clone made
 *   with --separate-git-dir): false, a checkout of its own.
 * - `.git` a file that cannot be read or holds no `gitdir:`: true, so in doubt nothing is pinned.
 */
function isLinkedWorktree(checkout: string): boolean {
  const dotGit = path.join(checkout, '.git');
  if (!fs.existsSync(dotGit) || !fs.lstatSync(dotGit).isFile()) return false;
  let content: string;
  try {
    content = fs.readFileSync(dotGit, 'utf-8');
  } catch {
    return true;
  }
  const gitdir = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(content)?.[1];
  return gitdir === undefined || /[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(gitdir);
}

function hasControlCharacter(value: string): boolean {
  return [...value].some(c => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
}

function main(argv: readonly string[], env: NodeJS.ProcessEnv): number {
  const force = argv.includes('--force');
  const keepExisting = argv.includes('--keep-existing');
  const unknown = argv.filter(a => a !== '--force' && a !== '--keep-existing');
  if (unknown.length > 0) {
    console.error(`install-cli-shim: unknown argument ${unknown.join(' ')} (use --force or --keep-existing)`);
    return 2;
  }
  // `mise run install`: lenient (exit 0 over anything but a bug in this script) and cautious.
  // --force wins over --keep-existing, here and at every exit below.
  const automatic = keepExisting && !force;
  const failed = automatic ? 0 : 1;
  if (automatic && env.CI && env.CI !== 'false' && env.CI !== '0') {
    console.log('bgagent: CI is set; not writing the bgagent command (run `mise run bgagent:install` to write it).');
    return 0;
  }
  const checkout = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  // A control character (a newline, say) would break reading the path back from the script.
  if (hasControlCharacter(checkout)) {
    console.error('bgagent: the checkout path contains a control character; move the checkout and run this again.');
    return failed;
  }
  if (automatic && isLinkedWorktree(checkout)) {
    console.log(
      'bgagent: this is a linked worktree; not writing the bgagent command. Run ' +
        '`mise run bgagent:install --force` from its repo root to make bgagent run this worktree.',
    );
    return 0;
  }
  if (env.BGAGENT_BIN_DIR && (hasControlCharacter(env.BGAGENT_BIN_DIR) || env.BGAGENT_BIN_DIR.includes(path.delimiter))) {
    // Either would garble the PATH line printed below.
    console.error(`bgagent: BGAGENT_BIN_DIR holds a control character or a '${path.delimiter}'; set it to a plain directory.`);
    return failed;
  }

  let binDir: string;
  let target: string;
  try {
    // Absolute: a relative directory would be written relative to wherever mise ran this,
    // and would make a PATH entry that changes meaning with the working directory. Inside
    // the try: without HOME, os.homedir() reads the passwd entry, and throws without one.
    binDir = path.resolve(env.BGAGENT_BIN_DIR || path.join(os.homedir(), '.local', 'bin'));
    target = path.join(binDir, 'bgagent');
    const existing = readExisting(target);
    const executable = (() => {
      try {
        fs.accessSync(target, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    })();
    const uid = process.getuid?.();
    const shim = renderShim(checkout, { checkOwner: uid !== undefined && fs.statSync(checkout).uid === uid });
    const plan = planInstall(existing, checkout, shim, { force, keepExisting, executable });
    if (plan.action === 'refuse') {
      console.error(`bgagent: not writing ${target}: ${plan.reason}.`);
      // During `mise run install` a missing command is not worth failing the install over.
      return failed;
    }
    if (plan.action === 'write') {
      fs.mkdirSync(binDir, { recursive: true });
      writeAtomic(binDir, target, shim);
    }
    console.log(`bgagent: ${target}: ${plan.reason}.`);
    // A kept command is another checkout's or not this installer's: no PATH advice for it.
    if (plan.action === 'keep' && !plan.ours) return 0;
  } catch (err) {
    // Only file-system errors: anything else is a bug in this script and must fail loudly.
    if (!(err instanceof Error && 'code' in err && 'syscall' in err)) throw err;
    console.error(
      `bgagent: the bgagent command was not installed: ${err.message}. Fix that and run ` +
        '`mise run bgagent:install` from the repo root, or run `node cli/lib/bin/bgagent.js` there.',
    );
    // During `mise run install` a missing command is not worth failing the install over.
    return failed;
  }
  const first = firstOnPath(env.PATH);
  if (first === undefined) {
    console.log(`bgagent: ${binDir} is not on your PATH. Add this line to your shell profile:`);
    console.log(`  export PATH=${shQuote(binDir)}:"$PATH"`);
  } else if (!sameFile(first, target)) {
    console.log(`bgagent: another bgagent comes first on your PATH: ${first}. Remove it, or put ${binDir} before it.`);
  }
  return 0;
}

// Compared through realpath: run by a path that goes through a symlink, argv[1] is not
// the resolved path import.meta.url carries, and main() would silently not run.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
