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
 * Tests for `scripts/monthly-pr-metrics.ts`, the monthly report on first-pass acceptance
 * and large pull requests.
 *
 * Same placement rationale as `check-constants-sync.test.ts`: `cdk/test/` is the Jest
 * tree that can reach the repository root. The script is spawned with one set of pull
 * requests on stdin, written as `gh pr view --json` prints them; each test reads its
 * own lines of the report.
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const SCRIPT = resolve(__dirname, '../../../scripts/monthly-pr-metrics.ts');

/** A time of November 2026, as GitHub writes it. */
const at = (day: number, hour: number): string =>
  `2026-11-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00Z`;

const commit = (committedDate: string, login: string, messageHeadline = 'a change', messageBody = '') =>
  ({ committedDate, authors: [{ login }], messageHeadline, messageBody });

const review = (submittedAt: string, login: string, state: string, authorAssociation = 'MEMBER') =>
  ({ submittedAt, author: { login }, state, authorAssociation });

/** `count` source files with `lines` changed lines each, one of them deleted. */
const sources = (count: number, lines: number) =>
  Array.from({ length: count }, (_, index) => ({ path: `cdk/src/file-${index}.ts`, additions: lines - 1, deletions: 1 }));

/** One merged pull request. The totals are those of `files`, unless `rest` gives others. */
function pullRequest(
  number: number,
  login: string,
  title: string,
  mergedAt: string,
  rest: { files: { path: string; additions: number; deletions: number }[]; [field: string]: unknown },
) {
  return {
    number,
    title,
    mergedAt,
    // gh prints the login of a bot as `app/<name>`.
    author: { login, is_bot: login.startsWith('app/') },
    body: '',
    commits: [commit(mergedAt, login)],
    reviews: [],
    additions: rest.files.reduce((sum, file) => sum + file.additions, 0),
    deletions: rest.files.reduce((sum, file) => sum + file.deletions, 0),
    changedFiles: rest.files.length,
    ...rest,
  };
}

const MERGED = [
  // Merged as submitted. The first commit has no login: it is no reviewer's, not even that
  // of the reviewer whose account is gone. The second follows the author's own reply and a
  // code-scanning comment, which are no reviews, and comes at the second of a review, not
  // after it. The reviewer's merge of the base branch is no change. Exactly at the maximum
  // of ADR-001: 600 lines in 12 files.
  pullRequest(1, 'ana', 'feat(api): add the endpoint', at(3, 12), {
    body: 'Adds it.\n\nGenerated with [Claude Code](https://claude.com/claude-code)',
    commits: [
      commit(at(2, 9), ''), // an address that GitHub maps to no account
      commit(at(2, 11), 'ana'),
      commit(at(3, 11), 'rita', "Merge branch 'main' into feat/endpoint"),
    ],
    reviews: [
      review(at(2, 10), 'ana', 'COMMENTED'),
      review(at(2, 10), 'github-advanced-security', 'COMMENTED', 'NONE'),
      review(at(2, 11), '', 'COMMENTED', 'CONTRIBUTOR'), // an account that is gone
      review(at(3, 10), 'rita', 'APPROVED'),
    ],
    files: sources(12, 50),
  }),
  // A change request, answered by one commit: not A, one round. Above the maximum by its
  // files only: 13, the lockfile left out. A person as co-author is no marker. Cites the
  // first twice, 3 days after it, and the third, which was merged after it.
  pullRequest(2, 'ben', 'fix(api): answer an empty request (#90)', at(6, 12), {
    body: 'The endpoint of #1 refused an empty request.\n\nFollows #1, before #3.',
    commits: [commit(at(5, 9), 'ben', 'a change', 'Co-authored-by: Jean-Claude Petit <jc@example.com>'), commit(at(5, 11), 'ben')],
    reviews: [review(at(5, 10), 'rita', 'CHANGES_REQUESTED'), review(at(5, 12), 'rita', 'APPROVED')],
    files: [...sources(13, 10), { path: 'yarn.lock', additions: 9, deletions: 1 }],
  }),
  // A commit by the reviewer: not A. As many commits as gh lists, and more files: the
  // totals stand in. Cites itself, one pull request merged 7 days before and one merged
  // 9 days before. A co-author named in the middle of a line is no marker.
  pullRequest(3, 'ben', 'fix: three defects', at(12, 12), {
    body: 'Second of a stack: #4, then #3. Follows #1. The template no longer says Co-authored-by: Claude.',
    commits: [...Array.from({ length: 99 }, () => commit(at(10, 9), 'ben')), commit(at(11, 10), 'rita')],
    reviews: [review(at(10, 12), 'rita', 'COMMENTED')],
    files: sources(100, 10),
    changedFiles: 130,
    additions: 4000,
    deletions: 1000,
  }),
  // Two commits after the first review, one of them the reviewer's suggestion, which the
  // author committed: A, not B, one round. The merge of the base branch after the second
  // review is no round, and the dismissed review is no change request. Marked by the
  // co-author of a commit.
  pullRequest(4, 'ana', 'feat(cli)!: add a command', at(5, 12), {
    commits: [
      commit(at(4, 9), 'ana', 'a change', 'Why.\n\nCo-Authored-By: Cursor Agent <cursoragent@cursor.com>'),
      commit(at(4, 11), 'ana'),
      { ...commit(at(4, 11), 'ana'), authors: [{ login: 'ana' }, { login: 'rita' }] },
      commit(at(4, 13), 'ana', "Merge branch 'main' into feat/command"),
    ],
    reviews: [review(at(4, 10), 'rita', 'DISMISSED'), review(at(4, 12), 'rita', 'APPROVED')],
    files: sources(3, 300),
  }),
  // A bot's: left out.
  pullRequest(5, 'app/dependabot', 'chore(deps): bump a package', at(10, 12), { files: sources(1, 5) }),
  // The revert of the first, which only its description shows. Merged 6 days after it, and
  // no fix: not listed as a fix that cites it. 700 changed lines, 500 of them in generated files.
  pullRequest(6, 'ben', 'revert: remove the endpoint', at(9, 12), {
    body: 'Reverts aws-samples/sample-autonomous-cloud-coding-agents#1',
    files: [
      { path: 'cdk/src/api.ts', additions: 0, deletions: 200 },
      { path: 'docs/src/content/docs/guides/api.md', additions: 0, deletions: 300 },
      { path: 'yarn.lock', additions: 0, deletions: 50 },
      { path: 'integrations/jira-forge-app/package-lock.json', additions: 0, deletions: 50 },
      { path: 'cdk/bootstrap/policy.json', additions: 0, deletions: 50 },
      { path: 'cdk/test/__snapshots__/api.test.ts.snap', additions: 0, deletions: 50 },
    ],
  }),
  // A revert that only its title shows. The title it quotes is a fix; the revert is not.
  // Marked by a co-author line in the description. Its 70 changed lines are the fewest of
  // the cohort as a number and the middle value as text.
  pullRequest(7, 'ben', 'Revert "fix(deps): bump a package"', at(11, 12), {
    body: 'The bump broke the build.\n\nco-authored-by: Claude <claude@example.com>',
    files: sources(1, 70),
  }),
];

/** What the script prints for `pullRequests`. */
function run(pullRequests: readonly object[]): string {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', SCRIPT], {
    input: pullRequests.map((pr) => `${JSON.stringify(pr)}\n`).join(''),
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`monthly-pr-metrics.ts exited with ${result.status}: ${result.stderr}`);
  return result.stdout;
}

describe('monthly-pr-metrics', () => {
  let report: string;
  /** The table and list lines under a heading of the report. */
  const section = (heading: string): string[] =>
    report.split(`\n## ${heading}\n`)[1].split('\n## ')[0].split('\n').filter((line) => /^(\||- )/.test(line));

  beforeAll(() => {
    report = run(MERGED);
  });

  test('counts the pull requests of people and leaves out those of bots', () => {
    expect(report).toContain('Pull requests by people: 6, merged 2026-11-03 to 2026-11-12. By bots, left out: 1.');
  });

  test('reports A, B, the rounds and the changed lines without generated files, by cohort', () => {
    expect(section('By cohort')).toEqual([
      '| Cohort | Merged | A | B | Mean rounds | Median changed lines |',
      '|---|---|---|---|---|---|',
      '| tool-marked | 3 | 3 (100.0%) | 2 (66.7%) | 0.33 | 600 |',
      '| no marker | 3 | 1 (33.3%) | 1 (33.3%) | 0.67 | 200 |',
    ]);
  });

  test('reports the share merged as submitted by change type', () => {
    expect(section('By change type')).toEqual([
      '| Type | Merged | B |',
      '|---|---|---|',
      '| fix | 2 | 0 (0.0%) |',
      '| feat | 2 | 1 (50.0%) |',
      '| other | 2 | 2 (100.0%) |',
    ]);
  });

  // Shown red: omitted the template disclosure from the cohort check (seeded locally on 007745f6, 2026-12-16)
  test.each([
    ['a tool and model', '#### AI assistance\r\n\r\nClaude Code with Claude Fable 5.2.\r\n\r\n#### Human owner\r\nAda', 'tool-marked'],
    ['a different tool', '## AI assistance\n\nNew editor and model\n\n## Security', 'tool-marked'],
    ['the untouched template', '#### AI assistance\n<!-- Tool and model that helped with this change, or "none". -->\n\n#### Human owner\nAda', 'no marker'],
    ['a blank section', '#### AI assistance\n\n#### Human owner\nAda', 'no marker'],
    ['an explicit negative', '#### AI assistance\n\nNone.\n\n### Security\nMention of Codex elsewhere.', 'no marker'],
    ['a quoted template example', '```markdown\n#### AI assistance\nCodex\n```', 'no marker'],
    ['a legacy footer beside a blank field', '#### AI assistance\n\n#### Changes\nGenerated with [Claude Code]', 'tool-marked'],
  ])('classifies %s', (_case, body, cohort) => {
    expect(run([{ ...MERGED[0], body, commits: [] }])).toContain(`| ${cohort} | 1 |`);
  });

  test('lists a revert that its description or its title shows, with the pull request it reverts', () => {
    expect(section('Reverts')).toEqual(['- #6 reverts #1', '- #7']);
  });

  test('lists a fix with each pull request it cites that was merged at most 7 days before', () => {
    expect(section('Fixes that cite a pull request merged at most 7 days before')).toEqual([
      '- #2 cites #1, merged 3.0 days before',
      '- #3 cites #4, merged 7.0 days before',
    ]);
  });

  test('lists the pull requests above the maximum of ADR-001, largest first', () => {
    expect(section('Above the maximum of ADR-001')).toEqual([
      '| Pull request | Changed lines | Files | Generated files |',
      '|---|---|---|---|',
      '| #3 | 5,000 | 130 | included |',
      '| #4 | 900 | 3 | left out |',
      '| #2 | 130 | 13 | left out |',
    ]);
  });

  test('names the pull requests with as many commits as gh lists', () => {
    expect(section('Limits').at(-1)).toMatch(/lists at most 100 commits.* That concerns #3\.$/);
  });

  test('says so when no pull request by a person is given', () => {
    expect(run(MERGED.filter((pr) => pr.author.is_bot))).toContain('No merged pull request by a person in the input. By bots, left out: 1.');
  });
});
