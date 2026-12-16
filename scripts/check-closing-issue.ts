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
 * Closing-issue check (ADR-003): writes a GitHub Actions warning when a pull request
 * closes no issue of its repository, or closes one that does not carry the `approved`
 * label. A pull request of Dependabot needs no issue.
 *
 * Reads on standard input GitHub's answer to this GraphQL query and calls nothing itself:
 *   repository(owner:, name:) { nameWithOwner pullRequest(number:) {
 *     author { login }
 *     closingIssuesReferences(first: 100) { nodes {
 *       number repository { nameWithOwner } labels(first: 50) { nodes { name } }
 *     } }
 *   } }
 *
 * Usage:
 *   gh api graphql ... | node --experimental-strip-types scripts/check-closing-issue.ts
 *
 * The exit status is always 0.
 */

import { readFileSync } from 'node:fs';

type Issue = { number: number; repository: { nameWithOwner: string }; labels: { nodes: { name: string }[] } };

// ponytail: the check only warns, so a pull request without an approved issue still merges.
// To make it block, once the owner decides (#186): set `process.exitCode = 1` here, take
// `continue-on-error` off the workflow step and run that step in the merge queue too.
const warn = (message: string): void => console.log(`::warning title=ADR-003::${message}`);

try {
  const { nameWithOwner, pullRequest } = JSON.parse(readFileSync(0, 'utf8')).data.repository;
  // The label is given in this repository, so an issue of another one does not count.
  const issues = (pullRequest.closingIssuesReferences.nodes as Issue[])
    .filter((issue) => issue.repository.nameWithOwner === nameWithOwner);
  const unapproved = issues.filter((issue) => !issue.labels.nodes.some((label) => label.name === 'approved'));
  if (pullRequest.author?.login === 'dependabot') {
    console.log("This pull request is Dependabot's: no closing issue is asked of it.");
  } else if (issues.length === 0) {
    warn('This pull request closes no issue of this repository. Add a closing keyword for an approved issue (Closes #N) to its description.');
  } else if (unapproved.length === 0) {
    console.log(`Approved issues this pull request closes: ${issues.map((issue) => `#${issue.number}`).join(', ')}.`);
  } else {
    for (const issue of unapproved) {
      warn(`Issue #${issue.number}, which this pull request closes, does not carry the approved label.`);
    }
  }
} catch {
  // No answer, an error answer or one of another shape: what `gh` prints when the query fails.
  warn('The pull request could not be read, so its closing issue was not checked.');
}
