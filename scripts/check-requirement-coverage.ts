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
 * Requirement coverage (ADR-020): fails when a numbered statement of a decision record
 * is named by no test.
 *
 * A statement is one line of `docs/decisions/ADR-NNN-*.md`: a list item that starts with
 * an ID, `- **ADR-NNN-RNN** `, or contains the word `shall`. A test covers a statement by
 * naming its ID in the title of a `describe`, `test` or `it` call in a suite collected
 * by the cdk, cli or web unit-test runner. Calls marked `skip`, `todo` or `failing`
 * are ignored. A statement that only a reviewer can hold carries `[verified-by: review]`.
 *
 * The script fails on:
 *   - a statement without an ID, in a record that numbers one;
 *   - an ID with the number of another record, or one that two statements carry;
 *   - an ID that no test title names, on a statement that is not left to review;
 *   - a test title that names an ID no record defines;
 *   - no numbered statement at all, which would leave nothing to check.
 *
 * Usage, from the repository root:
 *   node --experimental-strip-types scripts/check-requirement-coverage.ts
 */

import { globSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import thresholds from '../contracts/coverage-thresholds.json' with { type: 'json' };

const fail = (message: string): void => {
  console.error(message);
  process.exitCode = 1;
};

const decisions = 'docs/decisions';
/** Each ID, with the place of its statement and whether the statement is left to review. */
const statements = new Map<string, { at: string; review: boolean }>();
for (const file of readdirSync(decisions).sort()) {
  const record = /^(ADR-\d{3})-.*\.md$/.exec(file)?.[1];
  if (!record) continue;
  const path = `${decisions}/${file}`;
  const found = readFileSync(path, 'utf8').split('\n')
    .map((line, index) => ({ line, at: `${path}:${index + 1}`, id: /^\s*- \*\*(ADR-\d{3}-R\d{2})\*\* /.exec(line)?.[1] }))
    .filter(({ line, id }) => id || /^\s*- .*\bshall\b/.test(line));
  // ponytail: a record enrols itself with its first ID, so a new record that numbers nothing
  // is not checked. Upgrade: enrol every record from a fixed ADR number on, once the records
  // that open pull requests add have merged.
  if (!found.some(({ id }) => id)) continue;
  for (const { line, at, id } of found) {
    if (!id) {
      fail(`${at} is a statement without an ID, in a record that numbers its statements. Start it with - **${record}-RNN**.`);
      continue;
    }
    if (!id.startsWith(`${record}-`)) fail(`${id} (${at}) does not carry the number of its record, ${record}.`);
    const first = statements.get(id);
    if (first) fail(`${id} (${at}) is already used at ${first.at}.`);
    else statements.set(id, { at, review: line.includes('[verified-by: review]') });
  }
}

// Titles are read as text, one line at a time. A title on a later line of its call, as after the table of a `test.each`,
// is not seen (tag the enclosing `describe`), and a call line inside a block comment or a
// template string counts. Upgrade: read the calls with the TypeScript parser, as
// check-types-sync.ts does; for Python, `agent/tests` with a registered `req` marker, when the
// first statement that a Python test covers is numbered.
const named = new Set<string>();
for (const pkg of ['cdk', 'cli', 'web'] as const) {
  // check:coverage-thresholds-sync verifies these collection patterns against Jest and Vitest.
  const patterns = pkg === 'web' ? thresholds.vitest.web.include
    : thresholds.jest[pkg].testMatch.map(pattern => pattern.replace(/^<rootDir>\//, ''));
  // The Jest contract excludes literal directory paths. Flag a future regexp here
  // so the gate cannot silently count files that Jest skips.
  const ignored = pkg === 'web' ? [] : thresholds.jest[pkg].testPathIgnorePatterns;
  for (const pattern of ignored) {
    if (!/^\/(?:[\w-]+\/)+$/.test(pattern)) fail(`${pkg}: unsupported Jest path exclusion ${pattern}`);
  }
  for (const file of globSync(patterns, { cwd: pkg, exclude: ['**/node_modules/**'] }).sort()) {
    const path = `${pkg}/${file}`;
    const absolute = resolve(path);
    if (ignored.some(directory => absolute.includes(directory))) continue;
    for (const [index, line] of readFileSync(path, 'utf8').split('\n').entries()) {
      if (!/^\s*(describe|test|it)\b(?![.\w]*\.(skip|todo|failing)\b)/.test(line)) continue;
      // Any number of digits: a mistyped ID is reported below, not skipped.
      for (const [id] of line.matchAll(/ADR-\d+-R\d+/g)) {
        if (statements.has(id)) named.add(id);
        else fail(`${path}:${index + 1} names ${id}, which no record defines.`);
      }
    }
  }
}

let reviewed = 0;
for (const [id, { at, review }] of statements) {
  if (named.has(id)) continue;
  if (review) reviewed++;
  else fail(`${id} (${at}) has no covering test. Put the ID in the title of a describe, test or it call, or end the statement with [verified-by: review].`);
}
if (statements.size === 0) {
  fail(`Found no numbered statement (- **ADR-NNN-RNN** ...) in ${decisions}, so nothing was checked.`);
} else if (!process.exitCode) {
  console.log(`${statements.size} requirement IDs: ${named.size} named by a test, ${reviewed} verified by review`);
}
