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
import { Command } from 'commander';
import { applyConfiguredStackName, DEFAULT_STACK_NAME, resolveStackName } from '../src/operator-context';

describe('resolveStackName', () => {
  test('takes --stack-name first', () => {
    expect(resolveStackName('flag-stack', { stack_name: 'configured' })).toEqual({ stackName: 'flag-stack', source: 'flag' });
  });

  test('then the stack the CLI is configured for', () => {
    expect(resolveStackName(undefined, { stack_name: ' backgroundagent-dev-b ' })).toEqual({ stackName: 'backgroundagent-dev-b', source: 'config' });
  });

  test('then the old default', () => {
    expect(resolveStackName(undefined, null)).toEqual({ stackName: DEFAULT_STACK_NAME, source: 'default' });
    expect(resolveStackName(undefined, { stack_name: '  ' })).toEqual({ stackName: DEFAULT_STACK_NAME, source: 'default' });
  });
});

describe('applyConfiguredStackName', () => {
  /** `bgagent <group> <leaf> [args]`, run with the hook the entry point installs; returns the stack the action saw. */
  async function stackSeen(
    args: string[],
    config: { stack_name?: string } | null,
    { group = 'ops', warn = jest.fn() }: { group?: string; warn?: jest.Mock } = {},
  ): Promise<{ stackName: unknown; warn: jest.Mock }> {
    let seen: unknown;
    const program = new Command().exitOverride();
    program.hook('preAction', (_root, action) => applyConfiguredStackName(action, config, warn));
    program.addCommand(new Command(group).addCommand(
      new Command('leaf').option('--stack-name <name>').option('--output <format>', 'text or json', 'text').action((opts) => { seen = opts.stackName; }),
    ));
    await program.parseAsync(['node', 'bgagent', group, 'leaf', ...args]);
    return { stackName: seen, warn };
  }

  test('acts on the configured stack and says that it differs from the old default', async () => {
    const { stackName, warn } = await stackSeen([], { stack_name: 'backgroundagent-dev-b' });
    expect(stackName).toBe('backgroundagent-dev-b');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('\'backgroundagent-dev-b\'');
    expect(warn.mock.calls[0][0]).toContain(`'${DEFAULT_STACK_NAME}'`);
  });

  test('prints no note under --output json, but still uses the configured stack', async () => {
    const { stackName, warn } = await stackSeen(['--output', 'json'], { stack_name: 'backgroundagent-dev-b' });
    expect(stackName).toBe('backgroundagent-dev-b');
    expect(warn).not.toHaveBeenCalled();
  });

  test('keeps the note under --output text', async () => {
    const { warn } = await stackSeen(['--output', 'text'], { stack_name: 'backgroundagent-dev-b' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('keeps an explicit --stack-name, without a note', async () => {
    const { stackName, warn } = await stackSeen(['--stack-name', 'other'], { stack_name: 'backgroundagent-dev-b' });
    expect(stackName).toBe('other');
    expect(warn).not.toHaveBeenCalled();
  });

  test('falls back to the old default, without a note', async () => {
    const { stackName, warn } = await stackSeen([], null);
    expect(stackName).toBe(DEFAULT_STACK_NAME);
    expect(warn).not.toHaveBeenCalled();
  });

  test('says nothing when the configured stack is the old default', async () => {
    const { warn } = await stackSeen([], { stack_name: DEFAULT_STACK_NAME });
    expect(warn).not.toHaveBeenCalled();
  });

  test.each(['setup', 'configure'])('leaves %s alone: an absent --stack-name means something there', async (group) => {
    const { stackName } = await stackSeen([], { stack_name: 'backgroundagent-dev-b' }, { group });
    expect(stackName).toBeUndefined();
  });

  test('a value it filled on an earlier parse of the same program does not count as a flag', async () => {
    let seen: unknown;
    let config: { stack_name?: string } = { stack_name: 'first' };
    const program = new Command().exitOverride();
    program.hook('preAction', (_root, action) => applyConfiguredStackName(action, config, () => {}));
    program.addCommand(new Command('ops').addCommand(
      new Command('leaf').option('--stack-name <name>').action((opts) => { seen = opts.stackName; }),
    ));
    await program.parseAsync(['node', 'bgagent', 'ops', 'leaf']);
    config = { stack_name: 'second' };
    await program.parseAsync(['node', 'bgagent', 'ops', 'leaf']);
    expect(seen).toBe('second');
  });
});

describe('the --stack-name option of every command', () => {
  /** Every command of every `make*Command` in src/commands, with its path. */
  function allCommands(): { path: string; command: Command }[] {
    const dir = path.join(__dirname, '..', 'src', 'commands');
    const found: { path: string; command: Command }[] = [];
    const walk = (command: Command, prefix: string): void => {
      const here = `${prefix} ${command.name()}`.trim();
      found.push({ path: here, command });
      for (const sub of command.commands) walk(sub, here);
    };
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(path.join(dir, file)) as Record<string, unknown>;
      for (const [name, maker] of Object.entries(mod)) {
        if (/^make\w+Command$/.test(name) && typeof maker === 'function' && maker.length === 0) {
          walk((maker as () => Command)(), '');
        }
      }
    }
    return found;
  }

  test('has no fixed default, so the configured stack can fill it', () => {
    const withStackName = allCommands().flatMap(({ path: commandPath, command }) =>
      command.options.filter((option) => option.attributeName() === 'stackName').map((option) => ({ commandPath, option })));
    expect(withStackName.length).toBeGreaterThan(20);
    expect(withStackName.filter(({ option }) => option.defaultValue !== undefined).map(({ commandPath }) => commandPath)).toEqual([]);
  });
});
