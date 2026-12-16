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
 * Tests for `scripts/check-requirement-coverage.ts`, the gate that fails when a numbered
 * statement of a decision record is named by no test.
 *
 * Same placement rationale as `check-constants-sync.test.ts`: `cdk/test/` is the Jest
 * tree that can reach the repository root.
 *
 * The script reads this file as well when it runs over the repository, and would take an
 * ID in one of the titles below for a tag. So no ID is written out here: `id` builds the
 * IDs of the fixtures and `title` the lines that name them.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const script = resolve(__dirname, '../../../scripts/check-requirement-coverage.ts');

const id = (n: number) => `ADR-900-R0${n}`;
const title = (call: string, n: number) => `${call}('answers (${id(n)})', () => {});\n`;

const NUMBERED = 'docs/decisions/ADR-900-numbered.md';
const UNNUMBERED = 'docs/decisions/ADR-901-unnumbered.md';
const CDK = 'cdk/test/handlers/answer.test.ts';
const CLI = 'cli/test/answer.test.ts';
const WEB = 'web/test/answer.test.tsx';

const numbered = [
  `- **${id(1)}** When a request arrives, the handler shall answer.`,
  `- **${id(2)}** If the request is empty, then the handler shall refuse it.`,
  `  - **${id(3)}** While the handler waits, the page shall say so.`,
  `- **${id(4)}** The author of a change shall cite this record. [verified-by: review]`,
  '',
].join('\n');
const unnumbered = '- The reviewer shall request changes.\n';

/** Three statements that a title names, one in each test tree and with each call, and one left to review; beside them a record that numbers nothing. */
const clean = {
  [NUMBERED]: `${numbered}\nIn prose the handler shall follow **${id(1)}** too.\n`, // no list item, so no statement
  [UNNUMBERED]: unnumbered,
  [CDK]: title('describe', 1),
  [CLI]: `  ${title('test', 2)}`,
  [WEB]: `    ${title('it', 3)}`,
};

/** Runs the script in a repository root that holds `files`. */
function run(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'abca-requirements-'));
  try {
    for (const dir of ['docs/decisions', 'cdk/test', 'cli/test', 'web/test']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const [file, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), contents);
    }
    return spawnSync(process.execPath, ['--experimental-strip-types', script], { cwd: root, encoding: 'utf8' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('check-requirement-coverage', () => {
  test('passes when a title names every numbered statement that is not left to review', () => {
    const result = run(clean);

    expect(result.stdout).toBe('4 requirement IDs: 3 named by a test, 1 verified by review\n');
    expect(result.status).toBe(0);
  });

  // Shown red: only TypeScript files under test/ collected (seeded locally on 007745f6, 2026-12-16)
  test('recognizes co-located Jest specs and modules collected under __tests__', () => {
    const result = run({
      ...clean,
      [CDK]: '',
      [CLI]: '',
      'cdk/src/handlers/answer.spec.ts': title('it', 1),
      'cli/test/__tests__/answer.ts': title('test', 2),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('3 named by a test');
  });

  // Shown red: every TypeScript file under test/ counted as a suite (seeded locally on 007745f6, 2026-12-16)
  test.each<[string, Record<string, string>, string]>([
    [
      'a helper that Jest never collects cannot cover a requirement',
      { ...clean, [CDK]: '', 'cdk/test/helper.ts': title('test', 1) },
      `${id(1)} (${NUMBERED}:1) has no covering test.`,
    ],
    [
      'a spec outside the Vitest include pattern cannot cover a requirement',
      { ...clean, [WEB]: '', 'web/test/answer.spec.tsx': title('it', 3) },
      `${id(3)} (${NUMBERED}:3) has no covering test.`,
    ],
    [
      'fails on a statement without an ID in a record that numbers its statements',
      { ...clean, [NUMBERED]: `${numbered}- The handler shall not answer twice.\n` },
      `${NUMBERED}:5 is a statement without an ID`,
    ],
    [
      'fails on an ID with the number of another record',
      { ...clean, 'docs/decisions/ADR-902-other.md': `- **${id(5)}** The handler shall rest. [verified-by: review]\n` },
      `${id(5)} (docs/decisions/ADR-902-other.md:1) does not carry the number of its record, ADR-902.`,
    ],
    [
      'fails on an ID that a second record of the same number uses again',
      { ...clean, 'docs/decisions/ADR-900-second.md': `- **${id(4)}** The handler shall rest. [verified-by: review]\n` },
      `${id(4)} (docs/decisions/ADR-900-second.md:1) is already used at ${NUMBERED}:4.`,
    ],
    [
      'fails on an ID that a test file names only outside a title',
      { ...clean, [CLI]: `// the test of ${id(2)}\nitems.push('${id(2)}');\n` },
      `${id(2)} (${NUMBERED}:2) has no covering test.`,
    ],
    [
      'fails on an ID that only a todo or a test expected to fail names',
      { ...clean, [CLI]: title('test.todo', 2) + title('it.concurrent.failing', 2) },
      `${id(2)} (${NUMBERED}:2) has no covering test.`,
    ],
    [
      'reads a numbered list item that does not say shall',
      { ...clean, [NUMBERED]: `${numbered}- **${id(5)}** The handler answers once.\n` },
      `${id(5)} (${NUMBERED}:5) has no covering test.`,
    ],
    [
      // With a digit too many: the script must report a mistyped ID, not read it as another or skip it.
      'fails on a title that names an ID no record defines',
      { ...clean, [CDK]: title('describe', 1) + title('test', 12) },
      `${CDK}:2 names ${id(12)}, which no record defines.`,
    ],
    [
      'fails when no record numbers a statement',
      { [UNNUMBERED]: unnumbered },
      'Found no numbered statement',
    ],
  ])('%s', (_case, files, message) => {
    const result = run(files);

    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
  });
});
