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
import * as os from 'os';
import * as path from 'path';
import { adminResetPassword, type CognitoUserSummary, listCognitoUsers } from '../../src/cognito-admin';
import { makeAdminCommand } from '../../src/commands/admin';

// The Cognito layer is replaced: these tests are about what the commands pass to it,
// print and write.
jest.mock('../../src/cognito-admin', () => ({
  ...jest.requireActual('../../src/cognito-admin'),
  resolveCognitoAdminContext: jest.fn().mockResolvedValue({
    region: 'us-east-1',
    userPoolId: 'us-east-1_abc',
    configureBundle: null,
  }),
  adminResetPassword: jest.fn().mockResolvedValue(undefined),
  listCognitoUsers: jest.fn(),
}));

const CONTEXT = { region: 'us-east-1', userPoolId: 'us-east-1_abc', configureBundle: null };

describe('admin reset-password and list-users', () => {
  let configDir: string;
  let consoleSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgagent-admin-users-'));
    process.env.BGAGENT_CONFIG_DIR = configDir;
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    delete process.env.BGAGENT_CONFIG_DIR;
    fs.rmSync(configDir, { recursive: true, force: true });
    consoleSpy.mockRestore();
  });

  /** Runs `bgagent admin <argv>`. A command that does not exist throws, where commander would end the process. */
  const runAdmin = (...argv: string[]) => makeAdminCommand().exitOverride().parseAsync(['node', 'admin', ...argv]);
  const printed = () => consoleSpy.mock.calls.map((args) => args.join(' '));

  test('reset-password sets the given password, writes it to an owner-only file with the password label and the login command, and prints the path', async () => {
    await runAdmin('reset-password', 'teammate@example.com', '--password', 'K9$mPq2nL!vXf3Hb');

    expect(adminResetPassword).toHaveBeenCalledWith(CONTEXT, 'teammate@example.com', 'K9$mPq2nL!vXf3Hb');
    const file = path.join(configDir, 'invites', 'teammate@example.com.txt');
    expect(fs.statSync(file).mode % 0o1000).toBe(0o600);
    expect(fs.readFileSync(file, 'utf-8')).toBe([
      'email:         teammate@example.com',
      'password:      K9$mPq2nL!vXf3Hb',
      '',
      'Run:',
      '  bgagent login --username teammate@example.com',
      '',
    ].join('\n'));
    expect(printed()).toEqual(['', '✓ Reset password for teammate@example.com', `  New password written to: ${file}`]);
  });

  test('reset-password without --password generates one, and writes the one it set', async () => {
    await runAdmin('reset-password', 'teammate@example.com');

    const set = jest.mocked(adminResetPassword).mock.calls[0][2];
    expect(set.length).toBeGreaterThanOrEqual(18);
    const body = fs.readFileSync(path.join(configDir, 'invites', 'teammate@example.com.txt'), 'utf-8');
    expect(body.split('\n')[1]).toBe(`password:      ${set}`);
  });

  test('reset-password refuses what is not an email before anything is set or written', async () => {
    await expect(runAdmin('reset-password', 'teammate')).rejects.toThrow("'teammate' does not look like a valid email.");

    expect(adminResetPassword).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(configDir, 'invites'))).toBe(false);
  });

  describe('list-users', () => {
    const USERS: CognitoUserSummary[] = [
      { username: 'u-1', status: 'CONFIRMED', enabled: true, created_at: '2026-01-02T03:04:05.000Z', email: 'a@example.com' },
      { username: 'u-2', status: 'FORCE_CHANGE_PASSWORD', enabled: false },
    ];

    test('prints the pool and one row per user, with a dash for what a user does not have', async () => {
      jest.mocked(listCognitoUsers).mockResolvedValue(USERS);

      await runAdmin('list-users');

      expect(listCognitoUsers).toHaveBeenCalledWith(CONTEXT);
      expect(printed()).toEqual([
        'User pool: us-east-1_abc',
        `${'EMAIL'.padEnd(36)} ${'USERNAME'.padEnd(36)} ${'STATUS'.padEnd(22)} ${'ENABLED'.padEnd(8)} CREATED`,
        `${'a@example.com'.padEnd(36)} ${'u-1'.padEnd(36)} ${'CONFIRMED'.padEnd(22)} ${'true'.padEnd(8)} 2026-01-02T03:04:05.000Z`,
        `${'-'.padEnd(36)} ${'u-2'.padEnd(36)} ${'FORCE_CHANGE_PASSWORD'.padEnd(22)} ${'false'.padEnd(8)} -`,
      ]);
    });

    test.each([{ users: USERS }, { users: [] }])('prints the pool and its $users.length users as JSON with --output json', async ({ users }) => {
      jest.mocked(listCognitoUsers).mockResolvedValue(users);

      await runAdmin('list-users', '--output', 'json');

      expect(printed().map((line) => JSON.parse(line))).toEqual([{ user_pool_id: 'us-east-1_abc', users }]);
    });

    test('says that the pool has no users', async () => {
      jest.mocked(listCognitoUsers).mockResolvedValue([]);

      await runAdmin('list-users');

      expect(printed()).toEqual(['No users in pool us-east-1_abc.']);
    });
  });
});
