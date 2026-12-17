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
 * First-pass acceptance of merged pull requests, and the pull requests above the maximum
 * size of ADR-001, as Markdown. Written for the monthly metrics workflow.
 *
 * Reads JSON Lines on stdin, one merged pull request per line, as
 *   gh pr view <n> --json number,title,author,body,additions,deletions,changedFiles,files,mergedAt,commits,reviews
 * prints it, and writes the report to stdout. It takes no option and reads nothing else.
 *
 * Pull requests of bots are counted and left out. For the others:
 *   - cohort `tool-marked`: the PR declares AI assistance in the template, has a tool
 *     co-author trailer in the description or a commit, or has the Claude Code footer;
 *   - change type: `fix` or `feat` from the title, otherwise `other`;
 *   - a review counts when someone other than the author wrote it and has an association
 *     with the repository (a code-scanning comment has none);
 *   - a commit counts unless its headline starts with `Merge `;
 *   - rounds: how many times a commit followed a review;
 *   - A: no review requests changes, and no commit is by an account that reviewed;
 *   - B, merged as submitted: A and no round;
 *   - size: changed lines and files, generated files left out.
 *
 * The report holds numbers only: no text of a pull request reaches it.
 *
 * Usage:
 *   node --experimental-strip-types scripts/monthly-pr-metrics.ts < merged.jsonl > first_pass.md
 */

import { readFileSync } from 'node:fs';

/** One line of the input: the fields this script reads. */
interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: { readonly login: string; readonly is_bot: boolean };
  readonly mergedAt: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly files: readonly { readonly path: string; readonly additions: number; readonly deletions: number }[];
  readonly commits: readonly {
    readonly authors: readonly { readonly login: string }[];
    readonly committedDate: string;
    readonly messageHeadline: string;
    readonly messageBody: string;
  }[];
  readonly reviews: readonly {
    readonly author: { readonly login: string } | null;
    readonly authorAssociation: string;
    readonly state: string;
    readonly submittedAt: string;
  }[];
}

/** The maximum of ADR-001 ("Size guidelines"). */
const MAX_LINES = 600;
const MAX_FILES = 12;
/** How many commits, and how many files, `gh pr view` lists of one pull request. */
const GH_LIST_MAX = 100;
const DAY_MS = 86_400_000;
const TOOL_CO_AUTHOR = /^[ \t]*co-authored-by:([ \t]*claude|.*(anthropic|cursor|codex|openai))/im;
/** The docs mirror, the bootstrap policies, lockfiles and Jest snapshots. */
const GENERATED = /^(docs\/src\/content\/docs|cdk\/bootstrap)\/|\.(lock|snap)$|(^|\/)package-lock\.json$/;

/** Read the PR template's disclosure, ignoring its HTML instructions and sample headings inside code fences. */
function declaresAiAssistance(body: string): boolean {
  let sectionLevel = 0;
  let fence = '';
  const answer: string[] = [];
  // `[!]`, not a bare `!`: both match the same text, and with the bare form
  // `mise run security:sast:masking` stops on this file.
  for (const line of body.replace(/<[!]--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/)) {
    const heading = !fence && /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(line);
    if (heading && sectionLevel && heading[1].length <= sectionLevel) break;
    if (heading && /^AI assistance(?:[ \t]+#+)?$/i.test(heading[2])) {
      sectionLevel = heading[1].length;
      continue;
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter && (!fence || (delimiter[1].startsWith(fence) && !delimiter[2].trim()))) {
      fence = fence ? '' : delimiter[1];
    } else if (sectionLevel) {
      answer.push(line);
    }
  }
  const disclosure = answer.join('\n').trim();
  return disclosure !== '' && !/^[*`_]*(?:none|n\/a)\.?[*`_]*\.?$/i.test(disclosure);
}

/** What the report counts of one pull request. */
function measure(pr: PullRequest) {
  const reviews = pr.reviews.filter((review) => review.authorAssociation !== 'NONE' && review.author?.login !== pr.author.login);
  // ponytail: the input does not say how many parents a commit has, so the headline stands
  // in for them: a change whose headline starts with `Merge ` is not counted. Upgrade: read
  // `parents` through the API.
  const commits = pr.commits.filter((commit) => !commit.messageHeadline.startsWith('Merge '));

  // ponytail: a commit date stands in for the push, so a rebase after a review reads as a
  // change. Upgrade: the force pushes in the pull request's timeline, which the API lists.
  // The sort is stable: at the same second the commit comes first and does not follow the review.
  const events = [
    ...commits.map((commit) => ({ at: Date.parse(commit.committedDate), review: false })),
    ...reviews.map((review) => ({ at: Date.parse(review.submittedAt), review: true })),
  ].sort((a, b) => a.at - b.at);
  let rounds = 0;
  let unanswered = false;
  for (const event of events) {
    if (event.review) {
      unanswered = true;
    } else if (unanswered) {
      rounds++;
      unanswered = false;
    }
  }

  // ponytail: a dismissed review reads DISMISSED whatever it said before, so a change request
  // that was dismissed is not counted. Upgrade: `previousReviewState` of the timeline's
  // ReviewDismissedEvent.
  // ponytail: a commit whose author has no GitHub login matches no reviewer. Upgrade:
  // compare e-mail addresses.
  // The first author of a commit made it. A reviewer whose suggestion the author committed
  // comes after, as co-author, and did not commit.
  const reviewers = new Set(reviews.map((review) => review.author?.login).filter(Boolean));
  const a = !reviews.some((review) => review.state === 'CHANGES_REQUESTED')
    && !commits.some((commit) => reviewers.has(commit.authors[0]?.login));

  // ponytail: of a pull request with more files than gh lists (GH_LIST_MAX), only the totals
  // are known: they stand in, generated files included, and the row says so. Upgrade: page
  // the files through the API.
  const whole = pr.changedFiles > pr.files.length;
  const written = pr.files.filter((file) => !GENERATED.test(file.path));
  return {
    pr,
    cohort: declaresAiAssistance(pr.body) || TOOL_CO_AUTHOR.test(pr.body) || pr.body.includes('Generated with [Claude Code]')
      || pr.commits.some((commit) => TOOL_CO_AUTHOR.test(commit.messageBody)) ? 'tool-marked' : 'no marker',
    type: /^(fix|feat)(\(.*?\))?!?:/.exec(pr.title)?.[1] ?? 'other',
    a,
    b: a && rounds === 0,
    rounds,
    whole,
    lines: whole ? pr.additions + pr.deletions : written.reduce((sum, file) => sum + file.additions + file.deletions, 0),
    files: whole ? pr.changedFiles : written.length,
  };
}
type Row = ReturnType<typeof measure>;

const share = (rows: readonly Row[], pick: (row: Row) => boolean): string => {
  const count = rows.filter(pick).length;
  return `${count} (${(100 * count / rows.length).toFixed(1)}%)`;
};
const median = (values: number[]): number => {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
};
const orNone = (lines: string[]): string[] => (lines.length > 0 ? lines : ['None.']);

function report(input: readonly PullRequest[]): string[] {
  const rows = input.filter((pr) => !pr.author.is_bot).map(measure);
  const bots = `By bots, left out: ${input.length - rows.length}.`;
  const out = ['# First-pass acceptance of merged pull requests', ''];
  if (rows.length === 0) return [...out, `No merged pull request by a person in the input. ${bots}`];

  const dates = rows.map(({ pr }) => pr.mergedAt.slice(0, 10)).sort();
  out.push(
    `Pull requests by people: ${rows.length}, merged ${dates[0]} to ${dates.at(-1)}. ${bots}`,
    '',
    '- **tool-marked** includes a disclosure in the PR template’s “AI assistance” field, a tool’s `Co-authored-by:` trailer in the description or a commit, or a `Generated with [Claude Code]` footer. **no marker** means the report found none of these.',
    '- **A**: no reviewer requested changes, and no reviewer committed to the branch.',
    '- **B**, merged as submitted: A, and no commit after the first review.',
    '- **Rounds**: how many times a commit followed a review.',
    '- **Changed lines** leave out generated files (the docs mirror, the bootstrap policies, lockfiles, snapshots).',
    '',
    'A review counts when someone other than the author wrote it and has an association with the repository (code-scanning comments have none). A commit whose headline starts with `Merge ` does not count, and a suggestion that the author committed is the author\'s commit.',
    '',
    '## By cohort',
    '',
    '| Cohort | Merged | A | B | Mean rounds | Median changed lines |',
    '|---|---|---|---|---|---|',
  );
  for (const cohort of ['tool-marked', 'no marker']) {
    const group = rows.filter((row) => row.cohort === cohort);
    if (group.length === 0) continue;
    const rounds = group.reduce((sum, row) => sum + row.rounds, 0) / group.length;
    const lines = median(group.map((row) => row.lines)).toLocaleString('en-US');
    out.push(`| ${cohort} | ${group.length} | ${share(group, (row) => row.a)} | ${share(group, (row) => row.b)} | ${rounds.toFixed(2)} | ${lines} |`);
  }
  out.push('', '## By change type', '', '| Type | Merged | B |', '|---|---|---|');
  for (const type of ['fix', 'feat', 'other']) {
    const group = rows.filter((row) => row.type === type);
    if (group.length > 0) out.push(`| ${type} | ${group.length} | ${share(group, (row) => row.b)} |`);
  }

  const reverts = rows.flatMap(({ pr }) => {
    const reverted = /\bReverts \S*#(\d+)/.exec(pr.body)?.[1];
    return reverted || pr.title.startsWith('Revert "') ? [`- #${pr.number}${reverted ? ` reverts #${reverted}` : ''}`] : [];
  });
  out.push('', '## Reverts', '', ...orNone(reverts));

  // ponytail: only the input is looked up, so a fix that cites a pull request merged before
  // the period is missed. Upgrade: feed the seven days before the period as well, with a way
  // to tell them from the period.
  const mergedAt = new Map(input.map((pr) => [pr.number, Date.parse(pr.mergedAt)]));
  const citing = rows.filter((row) => row.type === 'fix').flatMap(({ pr }) =>
    [...new Set([...`${pr.title}\n${pr.body}`.matchAll(/#(\d+)/g)].map(([, cited]) => Number(cited)))].flatMap((cited) => {
      const days = (Date.parse(pr.mergedAt) - (mergedAt.get(cited) ?? NaN)) / DAY_MS;
      return cited !== pr.number && days >= 0 && days <= 7 ? [`- #${pr.number} cites #${cited}, merged ${days.toFixed(1)} days before`] : [];
    }));
  out.push(
    '',
    '## Fixes that cite a pull request merged at most 7 days before',
    '',
    'To be read, not a verdict: a citation is not always a correction. Only the pull requests of this report are looked up.',
    '',
    ...orNone(citing),
  );

  const large = rows.filter((row) => row.lines > MAX_LINES || row.files > MAX_FILES).sort((a, b) => b.lines - a.lines);
  out.push(
    '',
    '## Above the maximum of ADR-001',
    '',
    `Over ${MAX_LINES} changed lines or ${MAX_FILES} files, largest first. Above ${GH_LIST_MAX} files only the totals are known, generated files included.`,
    '',
    ...(large.length === 0 ? ['None.'] : ['| Pull request | Changed lines | Files | Generated files |', '|---|---|---|---|']),
    ...large.map((row) => `| #${row.pr.number} | ${row.lines.toLocaleString('en-US')} | ${row.files} | ${row.whole ? 'included' : 'left out'} |`),
  );

  // ponytail: gh lists the first commits of a pull request, GH_LIST_MAX at most. What comes
  // after them is not read (a marker, a change after a review); the report names the pull
  // requests that reach the number. Upgrade: page the commits through the API.
  const cut = rows.filter(({ pr }) => pr.commits.length >= GH_LIST_MAX).map(({ pr }) => `#${pr.number}`);
  out.push(
    '',
    '## Limits',
    '',
    '- A dismissed review hides its earlier state, so a change request that was dismissed is not counted.',
    '- A commit date stands in for the push, so a rebase after a review reads as a change.',
    '- A commit without a GitHub login matches no reviewer.',
    ...(cut.length > 0
      ? [`- \`gh pr view\` lists at most ${GH_LIST_MAX} commits of a pull request. Where it lists that many, later commits are not read: a marker in them is missed, and A, B and the rounds may read better than they were. That concerns ${cut.join(', ')}.`]
      : []),
  );
  return out;
}

const pullRequests = readFileSync(0, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
console.log(report(pullRequests).join('\n'));
