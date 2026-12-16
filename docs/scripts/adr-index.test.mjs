/**
 * Tests for the headers of the decision records in `docs/decisions` and for the index of
 * the records in the README of that directory.
 *
 * The first test reads the real directory. The second writes one record per fault to a temp
 * dir. Nothing of this repository is changed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const NO_STATUS = 'no "**Status:**" line with proposed, accepted, superseded or deprecated before the first "## " heading';
const NO_DATE = 'no "**Date:** YYYY-MM-DD" line before the first "## " heading';

/**
 * One line per fault in the decision records of `dir` and in the index of its README.md.
 * A record is every Markdown file of `dir` but the README, and its header is what stands
 * before its first `## ` heading. An index row is a table row of the README whose first cell
 * links a file; its third cell is the status.
 */
function problems(dir) {
  const rows = new Map();
  for (const line of fs.readFileSync(path.join(dir, 'README.md'), 'utf8').split('\n')) {
    // ponytail: every `|` ends a cell, so a title with an escaped pipe would be reported as a
    // row with another status. Split on unescaped pipes when a title needs one.
    const [, link, , status] = line.split('|').map((cell) => cell.trim());
    const file = link?.match(/^\[[^\]]+\]\((?:\.\/)?([^)#]+)\)$/)?.[1];
    if (file) {
      rows.set(file, status);
    }
  }
  const faults = [];
  const records = fs.readdirSync(dir).filter((file) => file.endsWith('.md') && file !== 'README.md');
  for (const file of records.sort()) {
    const header = fs.readFileSync(path.join(dir, file), 'utf8').split(/^## /m)[0];
    const status = header.match(/^\*\*Status:\*\* (proposed|accepted|superseded|deprecated)\b/m)?.[1];
    if (!status) {
      faults.push(`${file}: ${NO_STATUS}`);
    }
    if (!/^\*\*Date:\*\* \d{4}-\d{2}-\d{2}\b/m.test(header)) {
      faults.push(`${file}: ${NO_DATE}`);
    }
    if (!rows.has(file)) {
      faults.push(`${file}: no row in the index of README.md`);
    } else if (status && rows.get(file) !== status) {
      faults.push(`${file}: the index says ${rows.get(file)}, the record says ${status}`);
    }
  }
  for (const file of rows.keys()) {
    if (!fs.existsSync(path.join(dir, file))) {
      faults.push(`${file}: the index has a row for it, but the file does not exist`);
    }
  }
  return faults;
}

test('every decision record has a status, a date and an index row with its status', () => {
  assert.deepEqual(problems(path.resolve(import.meta.dirname, '..', 'decisions')), []);
});

test('each fault of a record or of the index is reported with its file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = (header) => `# A decision\n\n${header}\n\n## Context\n`;
  const files = {
    // No fault: the status follows a note and has text behind the word, the date has a remark.
    'ADR-001-fine.md': record(
      '> A note.\n\n**Status:** accepted (phase 2 behind a flag)\n**Date:** 2026-01-02 (revised 2026-03-04)',
    ),
    'ADR-002-status.md': record('**Status:** draft\n**Date:** 2026-01-02'),
    'ADR-003-date.md': record('**Status:** proposed\n**Date:** YYYY-MM-DD'),
    // Both lines are there, but below the first `## ` heading.
    'ADR-004-late.md': '# A decision\n\n## Context\n\n**Status:** proposed\n**Date:** 2026-01-02\n',
    'ADR-006-other-status.md': record('**Status:** accepted\n**Date:** 2026-01-02'),
    // Not named ADR-NNN-title.md: every Markdown file but the README is a record.
    'unlisted.md': record('**Status:** proposed\n**Date:** 2026-01-02'),
    'README.md': [
      '# Records',
      '',
      '| ADR | Decision | Status | Enforced by |',
      '|-----|----------|--------|-------------|',
      '| [ADR-001](./ADR-001-fine.md) | Fine | accepted | review only |',
      '| [ADR-002](./ADR-002-status.md) | Status | draft | review only |',
      '| [ADR-003](./ADR-003-date.md) | Date | proposed | review only |',
      '| [ADR-004](./ADR-004-late.md) | Late | proposed | review only |',
      '| [ADR-006](./ADR-006-other-status.md) | Other status | proposed | review only |',
      '| [ADR-007](./ADR-007-gone.md) | Gone | accepted | review only |',
      '',
    ].join('\n'),
  };
  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), text);
  }

  assert.deepEqual(problems(dir), [
    `ADR-002-status.md: ${NO_STATUS}`,
    `ADR-003-date.md: ${NO_DATE}`,
    `ADR-004-late.md: ${NO_STATUS}`,
    `ADR-004-late.md: ${NO_DATE}`,
    'ADR-006-other-status.md: the index says proposed, the record says accepted',
    'unlisted.md: no row in the index of README.md',
    'ADR-007-gone.md: the index has a row for it, but the file does not exist',
  ]);
});
