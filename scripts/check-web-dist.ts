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
 * Check of the built operator console. Reads `web/dist`, which `vite build` writes, and
 * fails when
 *   - `index.html` has no Content-Security-Policy tag, or what the tag says about scripts
 *     is anything but `script-src 'self'`;
 *   - a built file holds one of `MOCK_MARKERS`, the strings of `web/src/mocks`: mock sign-in
 *     and mock data are for local development only;
 *   - one of those strings is in no file of `web/src/mocks` any more, which would leave
 *     nothing to find;
 *   - a JavaScript file is larger than `MAX_JS_BYTES`.
 *
 * Usage, once `mise //web:bundle` has written `web/dist`:
 *   node --experimental-strip-types scripts/check-web-dist.ts
 *
 * Exit 0 on success, 1 on a problem.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(REPO_ROOT, 'web/dist');
const MOCKS = path.join(REPO_ROOT, 'web/src/mocks');

// ponytail: one string literal of each module under web/src/mocks stands for its module (in
// this order: auth, browser, handlers, fixtures). A bundle that takes a part of a module
// without the statement that holds the string passes, and so does a new module that has no
// string here. Upgrade: a Vite plugin that fails in `generateBundle` on a rendered module
// under src/mocks, which reads the module graph instead of the text.
const MOCK_MARKERS = ['abca-mock-signed-out', '/mock-api/v1', 'acme/not-onboarded', 'acme/payments-api'];

/** `chunkSizeWarningLimit` of web/vite.config.ts (1200, in kB), in bytes. `vite build` warns of a larger chunk and succeeds. */
const MAX_JS_BYTES = 1_200_000;

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

function main(): number {
  const indexHtml = path.join(DIST, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    console.error('web/dist/index.html does not exist: run `mise //web:bundle` first.');
    return 1;
  }
  const problems: string[] = [];

  // Vite escapes the attribute values of the tag: a single quote is written `&#39;`.
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/
    .exec(fs.readFileSync(indexHtml, 'utf-8'))?.[1].replaceAll('&#39;', "'");
  // The whole script-src family: script-src-elem and script-src-attr replace script-src where they apply.
  const scriptSrc = policy?.split(';').map((directive) => directive.trim())
    .filter((directive) => /^script-src/i.test(directive)).join('; ');
  if (scriptSrc !== "script-src 'self'") {
    problems.push(
      "web/dist/index.html: the Content-Security-Policy meta tag must hold script-src 'self' and nothing more for scripts; " +
        `found ${policy === undefined ? 'no such tag' : scriptSrc || 'no script-src directive'}.`,
    );
  }

  const mockSources = filesUnder(MOCKS).map((file) => fs.readFileSync(file, 'utf-8'));
  for (const marker of MOCK_MARKERS) {
    if (!mockSources.some((source) => source.includes(marker))) {
      problems.push(
        `"${marker}" is in no file of web/src/mocks any more, so searching web/dist for it proves nothing: ` +
          'name a string that is, in MOCK_MARKERS of scripts/check-web-dist.ts.',
      );
    }
  }

  const files = filesUnder(DIST);
  for (const file of files) {
    const name = path.relative(REPO_ROOT, file);
    const contents = fs.readFileSync(file);
    for (const marker of MOCK_MARKERS) {
      if (contents.includes(marker)) {
        problems.push(`${name} contains "${marker}": code of web/src/mocks must not reach the production bundle.`);
      }
    }
    if (name.endsWith('.js') && contents.length > MAX_JS_BYTES) {
      problems.push(`${name} is ${contents.length} bytes: a JavaScript file may have ${MAX_JS_BYTES} at most.`);
    }
  }

  if (problems.length > 0) {
    console.error(problems.join('\n'));
    return 1;
  }
  console.log(
    `web/dist OK: ${files.length} files read; the Content-Security-Policy tag holds script-src 'self', ` +
      `no file holds one of the ${MOCK_MARKERS.length} strings of web/src/mocks, no JavaScript file is above ${MAX_JS_BYTES} bytes.`,
  );
  return 0;
}

process.exitCode = main();
