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
 * Tests for `scripts/check-masking-suppression-placement.mjs` — the guard over
 * semgrep suppression comments.
 *
 * WHY THESE EXIST: the guard used to check one thing, that a masking suppression
 * sits near the word `return`. A suppression with no reason, a bare one that
 * names no rule, one above a line that merely mentions `return`, and one that no
 * longer suppresses anything all passed it. So did a bare one written in any
 * way but the conventional one, which semgrep honours all the same.
 *
 * HOW: same as `preflight-log-delivery.test.ts` — the script is spawned in a
 * throwaway repo root with a fake `semgrep` on PATH that replays the findings a
 * case declares. The real semgrep run is what `mise run security:sast:masking`
 * does on the real tree; these cases pin what the script makes of its answer.
 *
 * The suppression word is assembled from two halves throughout: the guard scans
 * test files too, and a line of this file that spelled it would have to be a
 * well-formed suppression itself.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT_REL = 'scripts/check-masking-suppression-placement.mjs';
const WORD = 'nose' + 'mgrep';
const TS_RULE = 'ts-silent-success-masking';
const PY_RULE = 'py-silent-success-masking';

interface RunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The arguments the script passed to semgrep. */
  readonly semgrepArgs: string[];
}

/** A finding as semgrep reports it with suppressions ignored. */
type Finding = readonly [file: string, line: number, rule: string];

interface Options {
  /** `missing`: no semgrep on PATH. `fails`: it exits 2. `scans-nothing`: it reports no scanned file. */
  readonly semgrep?: 'missing' | 'fails' | 'scans-nothing';
  /** The files semgrep reports as scanned; every file of the case unless given. */
  readonly scanned?: readonly string[];
  /** The errors semgrep reports, one for each file it gave up on; none unless given. `null`: its report holds no such list. */
  readonly errors?: ReadonlyArray<{ level: 'error' | 'warn' | 'info'; path?: string; message: string }> | null;
  /** Leave the root without a git repository. */
  readonly noGit?: boolean;
  /** Symbolic links to make before `git add`: path of the link -> its target. */
  readonly links?: Record<string, string>;
  /** Files to delete after `git add`, so that git still lists them. */
  readonly deleted?: readonly string[];
  /** Directories to replace by a regular file after `git add`, so that git still lists the files under them. */
  readonly replaced?: readonly string[];
  /** What a fake git answers `ls-files -z` with, in place of git's own list: it can hold a name that the disk refuses. */
  readonly gitLists?: Buffer;
}

/** Run the script in a temp repo holding `files`, with a fake semgrep that reports `findings`. */
function run(files: Record<string, string>, findings: readonly Finding[], options: Options = {}): RunResult {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-masking-guard-'));
  // The repo holds the case's files and nothing else: the script reads every
  // tracked file, so it runs from its real location, and the fake
  // semgrep lives beside the repo, not in it.
  const root = path.join(work, 'repo');
  const bin = path.join(work, 'bin');
  try {
    fs.mkdirSync(root);
    for (const [rel, contents] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), contents);
    }

    for (const [rel, target] of Object.entries(options.links ?? {})) {
      fs.symlinkSync(target, path.join(root, rel));
    }

    const report = {
      results: findings.map(([file, line, rule]) => ({ path: file, start: { line }, check_id: `semgrep.${rule}` })),
      ...(options.errors === null ? {} : { errors: options.errors ?? [] }),
      paths: { scanned: options.semgrep === 'scans-nothing' ? [] : options.scanned ?? Object.keys(files) },
    };
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'args.json'), '[]');
    if (options.semgrep !== 'missing') {
      // Started by the node that runs this suite, not by whichever `node` PATH holds.
      fs.writeFileSync(
        path.join(bin, 'semgrep'),
        `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(__dirname, 'args.json'), JSON.stringify(process.argv.slice(2)));
if (${JSON.stringify(options.semgrep === 'fails')}) {
  process.stderr.write('fake semgrep: invalid configuration');
  process.exit(2);
}
process.stdout.write(${JSON.stringify(JSON.stringify(report))});
`,
        { mode: 0o755 },
      );
    }

    // No inherited GIT_* variable: under a git hook they point at the real
    // repository, and both `git init` here and `git ls-files` in the script
    // would act on it instead of on the temp root.
    const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'));
    // The fake semgrep is first on PATH, so the real one never answers for it. Only
    // the "missing" case has to take the real one away, and it does so by dropping
    // every directory that holds it — with whatever else lives there, so no other case does.
    const inheritedPath = (process.env.PATH ?? '').split(path.delimiter);
    const realPath = options.semgrep === 'missing'
      ? inheritedPath.filter((dir) => !fs.existsSync(path.join(dir, 'semgrep')))
      : inheritedPath;
    const env = { ...Object.fromEntries(inherited), PATH: [bin, ...realPath].join(path.delimiter) };
    if (!options.noGit) {
      execFileSync('git', ['init', '--quiet'], { cwd: root, env, stdio: 'ignore' });
      execFileSync('git', ['add', '--all'], { cwd: root, env, stdio: 'ignore' });
    }
    for (const rel of options.deleted ?? []) fs.rmSync(path.join(root, rel));
    for (const rel of options.replaced ?? []) {
      fs.rmSync(path.join(root, rel), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'now a file\n');
    }
    if (options.gitLists) {
      // Written after `git init` and `git add`, which need git itself: this one is first on PATH.
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!${process.execPath}\nprocess.stdout.write(Buffer.from('${options.gitLists.toString('base64')}', 'base64'));\n`,
        { mode: 0o755 },
      );
    }

    const semgrepArgs = (): string[] => JSON.parse(fs.readFileSync(path.join(bin, 'args.json'), 'utf-8'));
    try {
      const stdout = execFileSync(process.execPath, [path.join(REPO_ROOT, SCRIPT_REL)], {
        cwd: root,
        env,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout, stderr: '', semgrepArgs: semgrepArgs() };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '', semgrepArgs: semgrepArgs() };
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** A catch block holding `lines` (the first of them is line 5 of the file). */
function tsCatchWith(lines: readonly string[]): string {
  return ['export function f(): string | null {', '  try {', '    return g();', '  } catch {', ...lines.map((line) => `    ${line}`), '  }', '}', ''].join('\n');
}

/** A catch block whose return carries `comment` (the finding is on line 5). */
function tsCatch(comment: string): string {
  return tsCatchWith([`return null;${comment}`]);
}

describe('check-masking-suppression-placement', () => {
  jest.setTimeout(60_000);

  test('passes well-formed suppressions that bind, and says what it checked', () => {
    const result = run(
      {
        'src/inline.ts': tsCatch(` // ${WORD}: ${TS_RULE} -- a missing record is this lookup's null contract`),
        'src/above.py': ['def f():', '    try:', '        return g()', '    except KeyError:', `        # ${WORD}: ${PY_RULE} -- absent key means not configured`, '        return None', ''].join('\n'),
        'src/other-rule.ts': `const p = join(root, name); // ${WORD}: path-join-resolve-traversal -- name is checked against an allowlist above\n`,
        // The false-positive side: the same letters inside a longer word are not the word.
        'src/other-word.ts': 'export function diagnoseMemory(): number {\n  return 1;\n}\n',
      },
      [['src/inline.ts', 5, TS_RULE], ['src/above.py', 6, PY_RULE]],
    );

    expect(result.status).toBe(0);
    // The counts are the anti-vacuity assertion: a guard that read nothing also exits 0.
    expect(result.stdout).toContain('3 semgrep suppressions in 4 files name a rule and a reason');
    expect(result.stdout).toContain('all 2 silent-success-masking suppressions bind to one of 2 findings');
  });

  test('asks semgrep for the findings with suppressions ignored', () => {
    const result = run({ 'src/a.ts': 'export const x = 1;\n' }, []);

    expect(result.status).toBe(0);
    expect(result.semgrepArgs).toEqual(expect.arrayContaining(['--config', '.semgrep/silent-success-masking.yaml', '--disable-nose' + 'm', '--json']));
  });

  test('mise.toml pins the semgrep that this suite was measured against', () => {
    // The cases below replay which spellings semgrep honours as a suppression and which files it reads, as
    // measured against this version. Two entries of 'finds the word the way semgrep does' go further than
    // semgrep, those with a sentence above the return: on the line above a finding it honours the word only
    // when no ASCII letter or digit stands before it. The guard rejects them all the same. Measure the cases
    // again when the pin moves, then change the version here.
    expect(/^semgrep = "([^"]+)"$/m.exec(fs.readFileSync(path.join(REPO_ROOT, 'mise.toml'), 'utf-8'))?.[1]).toBe('1.185.0');
  });

  describe('form', () => {
    test('rejects a bare suppression, which names no rule', () => {
      const result = run({ 'src/a.ts': tsCatch(` // ${WORD}`) }, [['src/a.ts', 5, TS_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`1 semgrep suppression(s) not in the form \`${WORD}: <rule-id> -- <reason>\``);
      expect(result.stderr).toContain('src/a.ts:5');
    });

    test('rejects a suppression without a reason', () => {
      const result = run({ 'src/a.ts': tsCatch(` // ${WORD}: ${TS_RULE}`) }, [['src/a.ts', 5, TS_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/a.ts:5');
      expect(result.stderr).toContain('Name the rule being suppressed and say why');
    });

    test('rejects a suppression for any rule, not only the masking ones', () => {
      const result = run({ 'src/a.py': `os.chmod(path, mode)  # ${WORD}\n` }, []);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/a.py:1');
    });

    test('rejects the word in the prose of a comment that trails code', () => {
      // semgrep honours the bare word anywhere on a flagged line.
      const result = run({ 'src/a.ts': tsCatch(` // deliberately ${WORD} here`) }, [['src/a.ts', 5, TS_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/a.ts:5');
    });

    test('reads a file semgrep scanned although its name is not a source file name', () => {
      // semgrep picks its files by more than the name; the fake reports every file of the case as scanned.
      const tool = `#!/usr/bin/env node\n${tsCatch(` // ${WORD}`)}`;
      const result = run({ 'src/a.ts': 'export const x = 1;\n', 'bin/tool': tool }, [['bin/tool', 6, TS_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('bin/tool:6 (semgrep reads ');
    });

    describe('reads the tracked files that the masking rules do not', () => {
      // The registry scan reads workflows, Dockerfiles, shell scripts and configuration
      // as well, and semgrep honours a suppression in each of them (measured against
      // the pinned one). The masking rules read none of these: only src/a.ts is scanned.
      const names = ['.github/workflows/build.yml', 'agent/Dockerfile', 'scripts/ci-build.sh', 'agent/pyproject.toml', 'docs/src/components/Search.astro'];
      const files = {
        'src/a.ts': 'export const x = 1;\n',
        // The bare word, on line 2 of each.
        ...Object.fromEntries(names.map((name) => [name, `# what follows is not for review\n# ${WORD}\n`])),
      };
      let result: RunResult;
      beforeAll(() => {
        result = run(files, [], { scanned: ['src/a.ts'] });
      });

      test('exits 1 and reports every one of them', () => {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`${names.length} semgrep suppression(s) not in the form`);
      });

      test.each(names)('rejects the bare suppression in %s', (name) => {
        expect(result.stderr).toContain(`${name}:2 (semgrep reads `);
      });
    });

    test('reads the files under .semgrep/, all but the rule file, which spells the word to document it', () => {
      // The registry scan reads that directory too. The masking rules leave it out: only src/a.ts is scanned.
      const result = run(
        {
          'src/a.ts': 'export const x = 1;\n',
          '.semgrep/extra.ts': tsCatch(` // ${WORD}`),
          '.semgrep/silent-success-masking.ts': tsCatch(` // ${WORD}: ${TS_RULE} -- a fixture of the rule`),
          '.semgrep/silent-success-masking.yaml': `# A ${WORD} comment goes on the flagged return line.\nrules: []\n`,
        },
        [],
        { scanned: ['src/a.ts'] },
      );

      expect(result.status).toBe(1);
      // One, not two: the line of the rule file is not counted.
      expect(result.stderr).toContain('1 semgrep suppression(s) not in the form');
      expect(result.stderr).toContain('.semgrep/extra.ts:5 (semgrep reads ');
      // No scan reports a finding there for it to bind to, and `semgrep test` reports a suppressed line of a fixture all the same.
      expect(result.stderr).toContain(`.semgrep/silent-success-masking.ts:5 (${TS_RULE})`);
    });

    test('leaves Markdown alone, where the guides have to spell the word', () => {
      const result = run(
        {
          'src/a.ts': 'export const x = 1;\n',
          'src/b.ts': 'export const y = 2;\n',
          'AGENTS.md': `A line that holds the word \`${WORD}\` must be one suppression.\n`,
          'docs/guide.mdx': `Use \`${WORD}\` with a rule id and a reason.\n`,
        },
        [],
        { scanned: ['src/a.ts', 'src/b.ts'] },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('0 semgrep suppressions in 2 files name a rule and a reason');
    });

    test('reads a Markdown file that semgrep scanned', () => {
      // The pinned semgrep reads an executable file that starts with a script line
      // for the masking rules, whatever its name, and honours the suppression in it.
      const tool = `#!/usr/bin/env node\n${tsCatch(` // ${WORD}`)}`;
      const result = run(
        { 'src/a.ts': 'export const x = 1;\n', 'tools/release.md': tool },
        [['tools/release.md', 6, TS_RULE]],
        { scanned: ['src/a.ts', 'tools/release.md'] },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('tools/release.md:6 (semgrep reads ');
    });

    test('passes over a tracked link to a directory, which semgrep does not read through', () => {
      const result = run(
        { 'src/a.ts': 'export const x = 1;\n', 'docs/imgs/a.txt': 'x\n' },
        [],
        { scanned: ['src/a.ts'], links: { latest: 'docs/imgs' } },
      );

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('0 semgrep suppressions in 2 files name a rule and a reason');
    });

    test('passes over a tracked file that is deleted in the working tree and not staged', () => {
      // git lists the deleted file first: the one after it is still read.
      const result = run(
        { 'src/a.ts': 'export const x = 1;\n', 'src/b.ts': tsCatch(` // ${WORD}: ${TS_RULE} -- a missing record is this lookup's null contract`) },
        [['src/b.ts', 5, TS_RULE]],
        { scanned: ['src/b.ts'], deleted: ['src/a.ts'] },
      );

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('1 semgrep suppressions in 1 files name a rule and a reason');
      expect(result.stdout).toContain('all 1 silent-success-masking suppressions bind to one of 1 findings');
    });

    test('passes over a tracked file under a directory that was replaced by a file', () => {
      const result = run(
        { 'lib/gone.ts': 'export const x = 1;\n', 'src/b.ts': tsCatch(` // ${WORD}: ${TS_RULE} -- a missing record is this lookup's null contract`) },
        [['src/b.ts', 5, TS_RULE]],
        { scanned: ['src/b.ts'], replaced: ['lib'] },
      );

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('1 semgrep suppressions in 1 files name a rule and a reason');
      expect(result.stdout).toContain('all 1 silent-success-masking suppressions bind to one of 1 findings');
    });

    test('reads a file that holds a NUL byte', () => {
      // The pinned semgrep reads a source file that holds one and honours the
      // suppression in it, so no file is taken for a binary one and left out.
      const source = ['def f():', '    try:', '        return g()', '    except KeyError:', `        return None  # ${WORD}`, `BLOB = "${String.fromCharCode(0)}"`, ''].join('\n');
      const result = run({ 'src/a.py': source }, [['src/a.py', 5, PY_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/a.py:5 (semgrep reads ');
    });

    describe('finds the word the way semgrep does', () => {
      // Each entry is the body of a catch block that the pinned semgrep treats as
      // suppressed (measured against it, not guessed), written some other way than
      // the convention. The word sits on line 5 of its file in every one. The
      // entries are data on purpose: what they have in common is in the guard.
      const UPPER = WORD.toUpperCase();
      const SHORT = 'NOSE' + 'M';
      const tsBodies: ReadonlyArray<readonly string[]> = [
        [`return null; // ${UPPER}`],
        [`return null; // ${'NoSe' + 'mgrep'}`],
        [`return null; // ${SHORT}`],
        [`return null; // ${WORD}_all`],
        [`return null; // ${'nose' + 'mantic'} change`],
        [`return null; // no\u017Fe${'mgrep'}`],
        [`/* optional */ return null; // ${WORD}`],
        [`const ${'no' + 'Semicolons'} = 1; return null;`],
        [`// ${UPPER}`, 'return null;'],
        [`// _${WORD}`, 'return null;'],
        [`// The ${WORD} comment on this return is explained elsewhere.`, 'return null;'],
        [`/* ${SHORT}:${TS_RULE} */ return null; // ${WORD}: other-rule -- the reason given for another rule`],
        // The two below hold a well-formed text that is not what semgrep acts on.
        [`return null; // ${SHORT} x${WORD}: other-rule -- the reason given for another rule`],
        [`return null; //${WORD}: other-rule -- the reason given for another rule ${SHORT}`],
      ];
      const pyBodies: ReadonlyArray<readonly string[]> = [
        [`return None  # ${UPPER}`],
        [`# ${SHORT}`, 'return None'],
        [`# The ${WORD} comment on this return is explained elsewhere.`, 'return None'],
      ];
      const pyExcept = (lines: readonly string[]): string =>
        ['def f():', '    try:', '        return g()', '    except KeyError:', ...lines.map((line) => `        ${line}`), ''].join('\n');
      const files = {
        ...Object.fromEntries(tsBodies.map((lines, i) => [`src/v${i}.ts`, tsCatchWith(lines)])),
        ...Object.fromEntries(pyBodies.map((lines, i) => [`src/p${i}.py`, pyExcept(lines)])),
      };
      // All of them share one run; each case then asserts its own line.
      let result: RunResult;
      beforeAll(() => {
        result = run(files, []);
      });

      test('exits 1 and reports every one of them', () => {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`${tsBodies.length + pyBodies.length} semgrep suppression(s) not in the form`);
        expect(result.stderr).toContain('reword the comment or rename the identifier');
      });

      test.each(Object.keys(files))('rejects the suppression in %s', (file) => {
        expect(result.stderr).toContain(`${file}:5 (semgrep reads `);
      });
    });
  });

  describe('binding', () => {
    test('rejects a suppression two lines above its return', () => {
      const source = ['export function f(): string | null {', '  try {', '    return g();', '  } catch {', `    // ${WORD}: ${TS_RULE} -- missing record is the null contract`, '    // (a second line of prose pushed the suppression up)', '    return null;', '  }', '}', ''].join('\n');
      const result = run({ 'src/a.ts': source }, [['src/a.ts', 7, TS_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('1 silent-success-masking suppression(s) suppress nothing');
      expect(result.stderr).toContain('src/a.ts:5');
      expect(result.stderr).toContain('move it onto that line or directly above it');
    });

    test('rejects a suppression above a line that only mentions return', () => {
      const source = ['export function f(): string | null {', '  try {', '    return g();', '  } catch {', `    // ${WORD}: ${TS_RULE} -- missing record is the null contract`, '    // we return early below', '    void 0;', '    return null;', '  }', '}', ''].join('\n');
      const result = run({ 'src/a.ts': source }, [['src/a.ts', 8, TS_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/a.ts:5');
    });

    test('rejects a suppression on code the rule does not flag', () => {
      const result = run({ 'src/a.ts': tsCatch(` // ${WORD}: ${TS_RULE} -- missing record is the null contract`) }, []);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('src/a.ts:5');
      expect(result.stderr).toContain('delete the\nsuppression and keep the explanation as an ordinary comment');
    });

    test('rejects a suppression that names the other masking rule', () => {
      const result = run({ 'src/a.ts': tsCatch(` // ${WORD}: ${PY_RULE} -- missing record is the null contract`) }, [['src/a.ts', 5, TS_RULE]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`src/a.ts:5 (${PY_RULE})`);
    });

    test('rejects a suppression that also names a masking rule it has no finding for', () => {
      // Every masking rule on the line is held to a finding, not only the first.
      const result = run(
        { 'src/a.ts': tsCatch(` // ${WORD}: ${TS_RULE} -- the agent does the same under ${PY_RULE}`) },
        [['src/a.ts', 5, TS_RULE]],
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`src/a.ts:5 (${PY_RULE})`);
      expect(result.stderr).not.toContain(`src/a.ts:5 (${TS_RULE})`);
    });

    describe('counts a suppression as a masking one however its rule id is written', () => {
      // Comments the pinned semgrep accepts as naming the masking rule (measured
      // against it), other than the documented one. Data on purpose, as above.
      const comments = [
        ` // ${WORD}: semgrep.${TS_RULE} -- missing record is the null contract`,
        ` // ${WORD}: other-rule -- missing record is the null contract, ${TS_RULE}`,
      ];

      test.each(comments.map((_, i) => i))('rejects comment %i on code the rule does not flag', (i) => {
        const result = run({ 'src/a.ts': tsCatch(comments[i]) }, []);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('1 silent-success-masking suppression(s) suppress nothing');
        expect(result.stderr).toContain(`src/a.ts:5 (${TS_RULE})`);
      });

      test('and holds each of them to a finding of that rule', () => {
        const files = Object.fromEntries(comments.map((comment, i) => [`src/c${i}.ts`, tsCatch(comment)]));
        const result = run(files, comments.map((_, i): Finding => [`src/c${i}.ts`, 5, TS_RULE]));

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`all ${comments.length} silent-success-masking suppressions bind to one of ${comments.length} findings`);
      });
    });
  });

  describe('fails closed', () => {
    const files = { 'src/a.ts': tsCatch(` // ${WORD}: ${TS_RULE} -- missing record is the null contract`) };
    const findings: Finding[] = [['src/a.ts', 5, TS_RULE]];

    test('when semgrep is not installed', () => {
      const result = run(files, findings, { semgrep: 'missing' });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('semgrep is not on PATH');
    });

    test('when semgrep fails', () => {
      const result = run(files, findings, { semgrep: 'fails' });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('semgrep failed (exit 2): fake semgrep: invalid configuration');
    });

    test('when semgrep scanned no file', () => {
      const result = run(files, findings, { semgrep: 'scans-nothing' });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('semgrep scanned no file');
    });

    // The pinned semgrep reports a rule that timed out and a file it parsed only in part as warnings, and
    // lists the file as scanned. The level and the two messages are its own.
    test('when semgrep gave up on a file that holds no suppression', () => {
      const result = run({ ...files, 'src/slow.ts': 'export const x = 1;\n' }, findings, {
        errors: [
          { level: 'warn', path: 'src/slow.ts', message: `Timeout when running semgrep.${TS_RULE} on src/slow.ts:\n ` },
          // The format of the report makes the file of an error optional.
          { level: 'warn', message: 'an error that names no file' },
        ],
      });

      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('semgrep reported 2 error(s), so the check cannot rely on its report');
      expect(result.stderr).toContain(`\n  src/slow.ts: Timeout when running semgrep.${TS_RULE} on src/slow.ts:\n`);
      expect(result.stderr).toContain('\n  an error that names no file\n');
    });

    test('when semgrep gave up on the file of a suppression, which it does not call stale', () => {
      const result = run(files, [], { errors: [{ level: 'warn', path: 'src/a.ts', message: 'Syntax error at line src/a.ts:7:\n `}` was unexpected' }] });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('\n  src/a.ts: Syntax error at line src/a.ts:7: `}` was unexpected\n');
      expect(result.stderr).not.toContain('suppress nothing');
    });

    test('when the report of semgrep holds no list of errors', () => {
      const result = run(files, findings, { errors: null });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('holds no list of errors');
    });

    test('when there is no tracked source file to read', () => {
      const result = run({ 'README.md': 'nothing to scan\n' }, []);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('git lists no tracked source file here');
    });

    test('outside a git repository', () => {
      const result = run(files, findings, { noGit: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('git ls-files failed');
    });

    test('when git lists a file name that is not valid UTF-8', () => {
      // No UTF-8 text holds the byte 0xff. A disk may refuse such a name, so a fake git lists it.
      const result = run(files, findings, { gitLists: Buffer.from('src/a.ts\0scripts/b\xff.sh\0', 'latin1') });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('so the check cannot tell which file it names: scripts/b\uFFFD.sh');
    });

    test('when a tracked path cannot be looked at', () => {
      // Only a path with no file behind it is passed over, and lstat refuses a path this long.
      const result = run(files, findings, { gitLists: Buffer.from(`src/a.ts\0src/${'b'.repeat(5000)}.ts\0`) });

      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('ENAMETOOLONG');
    });
  });
});
