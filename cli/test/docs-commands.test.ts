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
import { program } from '../src/bin/bgagent';

const REPO_ROOT = `${__dirname}/../..`;
const read = (file: string): string => fs.readFileSync(`${REPO_ROOT}/${file}`, 'utf8');

/**
 * The documents that tell a reader which commands to run. Not docs/design, docs/decisions and
 * docs/research: they describe designs, also commands and options that were never built.
 */
const DOCUMENTS = [
  'README.md',
  'CONTRIBUTING.md',
  'cli/README.md',
  'web/README.md',
  'agent/README.md',
  'integrations/jira-forge-app/README.md',
  ...['docs/guides', 'docs/abca-plugin', 'docs/verification', '.abca/commands'].flatMap((dir) =>
    fs.readdirSync(`${REPO_ROOT}/${dir}`, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.mdx?$/.test(file))
      .map((file) => `${dir}/${file}`)),
];

/** What commander gives every command without listing it among its commands and options. */
const BUILT_IN = ['help', '--help'];

/**
 * The commands and long options that a document shows and the CLI lacks, each with the line
 * its command starts on.
 *
 * A command is a line of a fenced block that starts with `bgagent `, after a `$ ` prompt or
 * without one. It takes the next line too when it ends in a backslash, or when that line starts
 * with a long option, as in the option lists of cli/README.md.
 *
 * ponytail: a command is split at spaces, not read as a shell reads it, so an option named in a
 * quoted argument, or given to another program after a pipe, counts as the command's own. Strip
 * the quoted text and cut at a pipe outside brackets when a document needs such a line. Short options are not
 * checked, and a command is known by its name only: the CLI has no aliases.
 */
function unknownIn(text: string): string[] {
  const shown: { line: number; command: string }[] = [];
  let fenced = false;
  let open = false; // whether the last command may go on in the next line
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim().replace(/^\$ /, '');
    const last = shown[shown.length - 1];
    if (line.startsWith('```')) {
      fenced = !fenced;
      open = false;
    } else if (open && (last.command.endsWith('\\') || /^--[a-z]/.test(line))) {
      last.command = `${last.command.replace(/\\$/, '')} ${line}`;
    } else {
      open = fenced && line.startsWith('bgagent ');
      if (open) shown.push({ line: index + 1, command: line });
    }
  });

  return shown.flatMap(({ line, command }) => {
    let reached = program;
    const trail = ['bgagent'];
    const options = [...program.options];
    for (const word of command.split(/\s+/).slice(1)) {
      if (word.startsWith('-')) continue;
      const next = reached.commands.find((sub) => sub.name() === word);
      if (!next) {
        // A command with subcommands takes one of them here: a word shaped like a name has to be one.
        if (reached.commands.length === 0 || !/^[a-z][\w-]*$/.test(word) || BUILT_IN.includes(word)) break;
        return [`${line}: unknown command ${trail.join(' ')} ${word}`];
      }
      reached = next;
      trail.push(word);
      options.push(...next.options);
    }
    return [...new Set(command.match(/(?<![\w-])--[a-z][\w-]*/g))]
      .filter((option) => !BUILT_IN.includes(option) && !options.some((known) => known.long === option))
      .map((option) => `${line}: unknown option ${option} of ${trail.join(' ')}`);
  });
}

const block = (...lines: string[]): string => ['```bash', ...lines, '```'].join('\n');

test.each([
  ['reports a command the CLI lacks', block('bgagent run --repo o/r'), ['2: unknown command bgagent run']],
  ['reports a subcommand its group lacks', block('bgagent webhook delete <webhook-id>'), ['2: unknown command bgagent webhook delete']],
  ['reports an option the command lacks', block('bgagent submit --no-such-flag'), ['2: unknown option --no-such-flag of bgagent submit']],
  ['reads the line after a backslash', block('bgagent webhook \\', '  list --no-such-flag'), ['2: unknown option --no-such-flag of bgagent webhook list']],
  [
    'reads a line that starts with an option',
    block('bgagent list', '  --status <s1,s2>   Filter by status', '  --no-such-flag <n>   Not an option'),
    ['2: unknown option --no-such-flag of bgagent list'],
  ],
  ['reads an option in brackets, after a prompt', block('$ bgagent setup [--no-such-flag <dir>]'), ['2: unknown option --no-such-flag of bgagent setup']],
  ['accepts a root option before and after the command', block('bgagent --verbose submit --repo o/r', 'bgagent webhook list --verbose'), []],
  ['accepts a word after a command that has no subcommands', block('bgagent cancel abc'), []],
  ['accepts a placeholder and what commander adds', block('bgagent <command> --help', 'bgagent webhook ...', 'bgagent help submit'), []],
  ['reads no line outside a fenced block', [block('bgagent list \\'), '--no-such-flag', 'bgagent run'].join('\n'), []],
])('%s', (_name, text, expected) => {
  expect(unknownIn(text)).toEqual(expected);
});

test('the documents show no command and no long option that the CLI lacks', () => {
  // ponytail: a floor, not the exact count. Raise it when documents are added: until then a document can leave the list unnoticed.
  expect(DOCUMENTS.length).toBeGreaterThanOrEqual(34);
  expect(DOCUMENTS.flatMap((file) => unknownIn(read(file)).map((entry) => `${file}:${entry}`))).toEqual([]);
});

test('cli/README.md or the user guide names every command', () => {
  const named = Array.from((read('cli/README.md') + read('docs/guides/USER_GUIDE.md')).matchAll(/bgagent ([\w-]+)/g), (match) => match[1]);
  expect(program.commands.map((command) => command.name()).filter((name) => !named.includes(name))).toEqual([]);
});
