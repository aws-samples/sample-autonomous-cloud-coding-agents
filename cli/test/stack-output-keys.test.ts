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

import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.join(__dirname, '..', '..');

/** Every `.ts` file below a directory of the repository: its path from the root, and its text. */
function sources(dir: string): { file: string; text: string }[] {
  return fs.readdirSync(path.join(REPO_ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file: `${dir}/${file}`, text: fs.readFileSync(path.join(REPO_ROOT, dir, file), 'utf8') }));
}

/**
 * The CLI asks CloudFormation for an output by its key, and the key is the id that a stack gives
 * its `CfnOutput`: one string, written in two packages. Both are read here as text, so this suite
 * loads no CDK app.
 *
 * ponytail: sees only a key written as a string in the call of a reader, or as the `output` of a row
 * of a table of outputs. Not seen: a key held in a constant, as `DEPLOYMENT_FEATURES_OUTPUT`, and a
 * key looked up in a map of outputs, as for the configure bundle of `stack-outputs.ts` and in
 * `commands/setup.ts`. To cover them, keep the keys in one exported list that the readers take the
 * type of their parameter from, and compare that list. `BootstrapPolicyVersion` stays out of it: the
 * bootstrap template declares that output.
 */
// Shown red: SlackUserMappingTableName misspelt in SURFACES of account-links.ts (seeded locally on f42acc08, 2026-12-16)
test('every stack output the CLI reads by name is declared by a stack', () => {
  const declared = new Set(sources('cdk/src').flatMap(({ text }) =>
    Array.from(text.matchAll(/new CfnOutput\(\s*this\s*,\s*'(\w+)'/g), (match) => match[1])));

  const read = sources('cli/src').flatMap(({ file, text }) => [...new Set([
    // The last argument of getStackOutput or findStackOutput.
    ...Array.from(text.matchAll(/(?:get|find)StackOutput\((?:[^()']|\([^()]*\))*?'([A-Za-z0-9]+)'\s*,?\s*\)/g), (match) => match[1]),
    // Each string of a list among the arguments of getStackOutputs, or of a reader named like it.
    ...Array.from(text.matchAll(/\w+StackOutputs\((?:[^()[\]]|\([^()]*\))*\[([^\]]*)\]/g))
      .flatMap((call) => Array.from(call[1].matchAll(/'(\w+)'/g), (match) => match[1])),
    // The `output` of each row of a table of stack outputs, as `SURFACES` of account-links.ts.
    ...Array.from(text.matchAll(/\boutput: '(\w+)'/g), (match) => match[1]),
  ])].map((key) => ({ key, file })));

  expect(read.filter(({ key }) => !declared.has(key)).map(({ key, file }) => `${key} (${file})`)).toEqual([]);
  // ponytail: a floor, not the exact count. Raise it when the CLI reads more keys: until then as many as were added can
  // drop out of this test unnoticed, as when a reader is renamed and the patterns above no longer match its calls.
  expect(new Set(read.map(({ key }) => key)).size).toBeGreaterThanOrEqual(33);
});
