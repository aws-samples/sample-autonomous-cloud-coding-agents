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
 * Tests for `scripts/check-web-dist.ts`, the check of the built operator console.
 *
 * Same placement and method as `check-transitive-pin-sync.test.ts`: the script is spawned
 * against a throwaway repository root. Each case writes the built files and the mock
 * modules it needs, so none depends on a build of the console.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT_REL = 'scripts/check-web-dist.ts';
const INDEX = 'web/dist/index.html';
const SCRIPT_ASSET = 'web/dist/assets/index-AbCd1234.js';
const STYLE_ASSET = 'web/dist/assets/index-AbCd1234.css';
/** The script's limit for one JavaScript file, in bytes. */
const LIMIT = 1_200_000;
/** The strings the script searches the built files for, each under the mock module that holds it. */
const MARKERS = {
  'auth.ts': 'abca-mock-signed-out',
  'browser.ts': '/mock-api/v1',
  'handlers.ts': 'acme/not-onboarded',
  'fixtures.ts': 'acme/payments-api',
};

/** `index.html` with the policy tag as `vite build` writes it (attribute values escaped), or without the tag. */
function page(policy?: string): string {
  const tag = policy === undefined
    ? ''
    : `    <meta http-equiv="Content-Security-Policy" content="${policy.replaceAll("'", '&#39;')}">\n`;
  return `<!doctype html>\n<html lang="en">\n  <head>\n${tag}    <script type="module" crossorigin src="/assets/index-AbCd1234.js"></script>\n  </head>\n</html>\n`;
}

/** A build that passes, and the mock modules with the strings that must stay out of it. */
const clean: Record<string, string> = {
  [INDEX]: page("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'"),
  [SCRIPT_ASSET]: 'export {};\n',
  [STYLE_ASSET]: 'body { margin: 0 }\n',
  ...Object.fromEntries(Object.entries(MARKERS).map(([file, marker]) => [`web/src/mocks/${file}`, `export const value = '${marker}';\n`])),
};

/**
 * Run the script in a temp root holding a copy of it and `files` (path → contents).
 * `--no-warnings`: stderr then holds only what the script writes.
 */
function run(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-web-dist-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.copyFileSync(path.join(REPO_ROOT, SCRIPT_REL), path.join(root, SCRIPT_REL));
    for (const [rel, contents] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), contents);
    }
    return spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(root, SCRIPT_REL)], { encoding: 'utf-8' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('check-web-dist', () => {
  jest.setTimeout(60_000);

  test('passes on a clean build, and says how many files it read', () => {
    const result = run(clean);

    expect(result.stderr).toBe('');
    // The count is the anti-vacuity assertion: a check that read nothing also exits 0.
    expect(result.stdout).toContain('web/dist OK: 3 files read');
    expect(result.status).toBe(0);
  });

  test('allows a JavaScript file of exactly the limit, and measures no other kind of file', () => {
    const result = run({ ...clean, [SCRIPT_ASSET]: 'x'.repeat(LIMIT), [STYLE_ASSET]: 'x'.repeat(LIMIT + 1) });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('fails on a string of each mock module in a built file of any kind, and names the file and the string', () => {
    // A JavaScript file and one that is not: a search that reads only one of the two kinds misses the other.
    const sourceMap = `${SCRIPT_ASSET}.map`;
    const planted = Object.values(MARKERS).join('\n');
    const result = run({ ...clean, [SCRIPT_ASSET]: planted, [sourceMap]: planted });

    for (const marker of Object.values(MARKERS)) {
      expect(result.stderr).toContain(`${SCRIPT_ASSET} contains "${marker}"`);
      expect(result.stderr).toContain(`${sourceMap} contains "${marker}"`);
    }
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
  });

  test.each<[string, Record<string, string>, string]>([
    [
      'fails when web/dist has not been built',
      Object.fromEntries(Object.entries(clean).filter(([file]) => !file.startsWith('web/dist/'))),
      'web/dist/index.html does not exist: run `mise //web:bundle` first.',
    ],
    [
      'fails when index.html has no Content-Security-Policy tag',
      { ...clean, [INDEX]: page() },
      "must hold script-src 'self' and nothing more for scripts; found no such tag.",
    ],
    [
      'fails when the policy has no script-src directive',
      { ...clean, [INDEX]: page("default-src 'self'") },
      'found no script-src directive.',
    ],
    [
      "fails when script-src allows more than 'self'",
      { ...clean, [INDEX]: page("default-src 'self'; script-src 'self' 'unsafe-inline'") },
      "found script-src 'self' 'unsafe-inline'.",
    ],
    [
      'fails on a script-src-elem directive beside script-src, in any letter case',
      { ...clean, [INDEX]: page("script-src 'self'; Script-Src-Elem 'unsafe-inline'") },
      "found script-src 'self'; Script-Src-Elem 'unsafe-inline'.",
    ],
    [
      'fails when a string it searches for is in no mock module any more',
      { ...clean, 'web/src/mocks/auth.ts': 'export const value = 1;\n' },
      '"abca-mock-signed-out" is in no file of web/src/mocks any more',
    ],
    [
      'fails on a JavaScript file one byte above the limit',
      { ...clean, [SCRIPT_ASSET]: `${'x'.repeat(LIMIT - 1)}é` }, // é is two bytes: as many characters as the limit, one byte more
      `${SCRIPT_ASSET} is ${LIMIT + 1} bytes: a JavaScript file may have ${LIMIT} at most.`,
    ],
  ])('%s', (_case, files, message) => {
    const result = run(files);

    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
  });
});
