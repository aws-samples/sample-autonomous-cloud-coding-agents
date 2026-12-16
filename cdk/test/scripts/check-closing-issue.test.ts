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
 * Tests for `scripts/check-closing-issue.ts`, which warns when a pull request closes no
 * approved issue (ADR-003).
 *
 * Same placement rationale as `check-constants-sync.test.ts`: `cdk/test/` is the Jest
 * tree that can reach the repository root. The script gets GitHub's answer on standard
 * input, so nothing here calls GitHub.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as yaml from 'js-yaml';

const script = resolve(__dirname, '../../../scripts/check-closing-issue.ts');

const WARNING = '::warning title=ADR-003::';
const REPOSITORY = 'octo-org/octo-repo';

/**
 * GitHub's answer for a pull request of `login` (null: the answer names no author) in
 * `REPOSITORY` that closes `issues` (number → labels), all issues of the repository `issuesOf`.
 */
function answer(login: string | null, issues: Record<number, string[]> = {}, issuesOf = REPOSITORY): string {
  const nodes = Object.entries(issues).map(([number, labels]) => ({
    number: Number(number),
    repository: { nameWithOwner: issuesOf },
    labels: { nodes: labels.map((name) => ({ name })) },
  }));
  return JSON.stringify({
    data: {
      repository: { nameWithOwner: REPOSITORY, pullRequest: { author: login && { login }, closingIssuesReferences: { nodes } } },
    },
  });
}

function run(input: string) {
  return spawnSync(process.execPath, ['--experimental-strip-types', script], { input, encoding: 'utf8' });
}

/** Nested field names, of a GraphQL query or of an answer to it. */
type Fields = { [name: string]: Fields };

// ponytail: the fields of a GraphQL query, read as words and braces once every comment and every `(...)` is dropped.
// An operation name, an alias, a fragment, a directive, or a `)` or a `#` inside an argument would be misread: use a
// GraphQL parser once the step's query has one of them. Of the syntax, only the balance of the braces is checked.
function fieldsOf(query: string): Fields {
  const root: Fields = {};
  const open = [root];
  let last = root;
  for (const token of query.replace(/#.*/g, '').replace(/\([^)]*\)/g, '').match(/[{}]|\w+/g) ?? []) {
    if (token === '{') {
      open.push(last);
    } else if (token === '}') {
      open.pop();
    } else {
      last = {};
      open[open.length - 1][token] = last;
    }
  }
  if (open.length !== 1 || open[0] !== root) {
    throw new Error('the braces of the query do not balance');
  }
  return root;
}

/** The fields of a JSON value. A list counts as its first element. */
function keysOf(value: unknown): Fields {
  if (Array.isArray(value)) {
    return keysOf(value[0]);
  }
  const entries = typeof value === 'object' && value !== null ? Object.entries(value) : [];
  return Object.fromEntries(entries.map(([key, inner]) => [key, keysOf(inner)]));
}

describe('check-closing-issue', () => {
  // Each case that runs the script starts a Node process, which is slow while the whole suite runs beside it.
  jest.setTimeout(60_000);

  test.each([
    ['nothing', ''],
    ['an answer without the pull request', `{"data":{"repository":{"nameWithOwner":"${REPOSITORY}","pullRequest":null}},"errors":[{"type":"NOT_FOUND"}]}`],
    ['an error answer', '{"message":"Bad credentials","status":"401"}'],
  ])('warns that the pull request could not be read, given %s', (_case, input) => {
    const result = run(input);

    expect(result.stdout).toBe(`${WARNING}The pull request could not be read, so its closing issue was not checked.\n`);
    expect(result.status).toBe(0);
  });

  test("asks no issue of Dependabot's pull request", () => {
    const result = run(answer('dependabot'));

    expect(result.stdout).toBe("This pull request is Dependabot's: no closing issue is asked of it.\n");
    expect(result.status).toBe(0);
  });

  test.each([
    ['closes no issue', answer('dependabot-x')],
    ['closes no issue and the answer names no author', answer(null)],
    ['closes only an issue of another repository, approved there', answer('octocat', { 12: ['approved'] }, 'octocat/elsewhere')],
  ])('warns when the pull request %s', (_case, input) => {
    const result = run(input);

    expect(result.stdout).toBe(
      `${WARNING}This pull request closes no issue of this repository. Add a closing keyword for an approved issue (Closes #N) to its description.\n`,
    );
    expect(result.status).toBe(0);
  });

  test('warns for each closing issue without the approved label, and for no other', () => {
    const result = run(answer('octocat', { 12: ['bug', 'approved'], 13: ['unapproved'], 14: [] }));

    expect(result.stdout).toBe(
      `${WARNING}Issue #13, which this pull request closes, does not carry the approved label.\n` +
        `${WARNING}Issue #14, which this pull request closes, does not carry the approved label.\n`,
    );
    expect(result.status).toBe(0);
  });

  test('names the closing issues, without a warning, when each carries the approved label', () => {
    const result = run(answer('octocat', { 12: ['bug', 'approved'], 13: ['approved'] }));

    expect(result.stdout).toBe('Approved issues this pull request closes: #12, #13.\n');
    expect(result.status).toBe(0);
  });

  test('the query of the workflow step asks for the fields of these answers', () => {
    const name = 'Closing issue (ADR-003, warning only)';
    const workflow = yaml.load(readFileSync(resolve(__dirname, '../../../.github/workflows/security-pr.yml'), 'utf8')) as {
      jobs: { 'secrets-deps-actions'?: { steps: { name?: string; run?: string }[] } };
    };
    const command = workflow.jobs['secrets-deps-actions']?.steps.find((step) => step.name === name)?.run;
    if (command === undefined) {
      throw new Error(`security-pr.yml has no step named "${name}" with a run script in the job secrets-deps-actions`);
    }
    const [, query = ''] = /-f query='([^']*)'/.exec(command) ?? [];

    expect(command).toMatch(/-f query='[^']*' \| [^|;&\n]*scripts\/check-closing-issue\.ts/);
    expect(fieldsOf(query)).toEqual({ query: keysOf(JSON.parse(answer('octocat', { 12: ['approved'] })).data) });
  });
});
