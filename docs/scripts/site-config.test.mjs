/**
 * Tests for the site configuration `docs/astro.config.mjs`: the sidebar and the link validator.
 *
 * The configuration is read as text, comments included, and a page is a file under
 * `docs/src/content/docs`. The site is not built. Nothing of this repository is changed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CONFIG = fs.readFileSync(path.resolve(import.meta.dirname, '../astro.config.mjs'), 'utf8');

/**
 * The slugs of the pages under `dir` that no `slug: '...'` of `config` names. Two kinds of
 * page need none: the home page `index`, which is written by hand, and the pages under
 * `decisions/`, a sidebar group that Starlight fills from the directory.
 */
function unlisted(dir, config) {
  const listed = Array.from(config.matchAll(/slug: '([^']+)'/g), (match) => match[1]);
  // ponytail: the slug is the lower-case path, which holds for every file name that sync
  // writes. Astro also drops a trailing `/index` and reads a `slug` from front matter: do the
  // same here when a page needs either.
  return fs
    .readdirSync(dir, { recursive: true })
    .filter((file) => /\.mdx?$/.test(file))
    .map((file) => file.replace(/\.mdx?$/, '').toLowerCase())
    .filter((slug) => slug !== 'index' && !slug.startsWith('decisions/') && !listed.includes(slug))
    .sort();
}

/** The lines of `config` that call the link validator, without their indentation. */
function validatorCalls(config) {
  return config.split('\n').filter((line) => line.includes('starlightLinksValidator(')).map((line) => line.trim());
}

test('a page without a sidebar entry is reported by its slug', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ['index.md', 'a/One.md', 'a/Two.mdx', 'a/Three.md', 'decisions/Adr-001-x.md']) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), '');
  }
  assert.deepEqual(unlisted(dir, "sidebar: [{ label: 'One', slug: 'a/one' }]"), ['a/three', 'a/two']);
});

test('every generated page of the site has a sidebar entry', () => {
  assert.deepEqual(unlisted(path.resolve(import.meta.dirname, '../src/content/docs'), CONFIG), []);
});

test('the link validator is called once, as a plugin and without options', () => {
  assert.deepEqual(validatorCalls(CONFIG), ['plugins: [starlightLinksValidator()],']);
  const withOptions = CONFIG.replace('starlightLinksValidator()', "starlightLinksValidator({ exclude: ['/x'] })");
  assert.deepEqual(validatorCalls(withOptions), ["plugins: [starlightLinksValidator({ exclude: ['/x'] })],"]);
});
