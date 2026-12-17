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
import { AdminDisableUserCommand, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { resolveCognitoAdminContext } from '../../src/cognito-admin';
import { decodeBundle, encodeBundle, generateTempPassword, makeAdminCommand } from '../../src/commands/admin';
import { CliError } from '../../src/errors';
import { getStackOutputs } from '../../src/stack-outputs';
import { CliConfig } from '../../src/types';

// Mock the Cognito admin layer so `invite-user` resolves a fixed context and
// performs no AWS calls — the assertion is on the local credentials file the
// command writes, not on Cognito.
jest.mock('../../src/cognito-admin', () => ({
  ...jest.requireActual('../../src/cognito-admin'),
  resolveCognitoAdminContext: jest.fn().mockResolvedValue({
    region: 'us-east-1',
    userPoolId: 'us-east-1_abc',
    configureBundle: null,
  }),
  adminInviteUser: jest.fn().mockResolvedValue(undefined),
}));

// The Cognito client and the DynamoDB client share one `send`, so that a test reads the
// order of all AWS calls of a command from it.
const send = jest.fn();

jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  ...jest.requireActual('@aws-sdk/client-cognito-identity-provider'),
  CognitoIdentityProviderClient: jest.fn(() => ({ send })),
}));
jest.mock('../../src/dynamo-clients', () => ({ documentClient: jest.fn(() => ({ send })) }));
jest.mock('../../src/stack-outputs', () => ({
  ...jest.requireActual('../../src/stack-outputs'),
  getStackOutputs: jest.fn(),
}));

describe('admin bundle helpers', () => {
  const sampleConfig: CliConfig = {
    api_url: 'https://abc123.execute-api.us-east-1.amazonaws.com/v1',
    region: 'us-east-1',
    user_pool_id: 'us-east-1_AbCdEfGhI',
    client_id: '1a2b3c4d5e6f7g8h9i0j1k2l3m',
  };

  test('encode → decode round-trips a config', () => {
    const bundle = encodeBundle(sampleConfig);
    const decoded = decodeBundle(bundle);
    expect(decoded).toEqual(sampleConfig);
  });

  test('encoded bundle is plain base64 (no whitespace, no padding mangling)', () => {
    const bundle = encodeBundle(sampleConfig);
    expect(bundle).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  test('decode trims surrounding whitespace from a pasted bundle', () => {
    const bundle = encodeBundle(sampleConfig);
    expect(decodeBundle(`  ${bundle}  \n`)).toEqual(sampleConfig);
  });

  test('decode rejects non-base64 input', () => {
    expect(() => decodeBundle('not base64 !!!')).toThrow(CliError);
  });

  test('decode rejects base64 that does not contain JSON', () => {
    const bogus = Buffer.from('not json at all', 'utf-8').toString('base64');
    expect(() => decodeBundle(bogus)).toThrow(/not JSON/);
  });

  test('decode rejects bundle missing required fields', () => {
    const partial = Buffer.from(JSON.stringify({ api_url: 'x', region: 'y' })).toString('base64');
    expect(() => decodeBundle(partial)).toThrow(/missing or empty fields user_pool_id, client_id/);
  });

  test('decode rejects bundle with empty-string fields', () => {
    const empty = Buffer.from(JSON.stringify({
      api_url: '',
      region: 'us-east-1',
      user_pool_id: 'pool',
      client_id: 'client',
    })).toString('base64');
    expect(() => decodeBundle(empty)).toThrow(/missing or empty fields api_url/);
  });
});

describe('generateTempPassword', () => {
  // Cognito's default policy: min 12 chars, with at least one upper, lower,
  // digit, and symbol. The CLI relies on satisfying this by construction —
  // these tests guard against a regression that would silently produce
  // passwords Cognito rejects with "InvalidPasswordException" only at
  // `admin-create-user` time.
  const upper = /[A-Z]/;
  const lower = /[a-z]/;
  const digit = /[0-9]/;
  const symbol = /[!@#$%^&*()\-_=+[\]{}<>?]/;

  test('produces a password ≥ 18 chars', () => {
    const pwd = generateTempPassword();
    expect(pwd.length).toBeGreaterThanOrEqual(18);
  });

  test('contains at least one upper, lower, digit, and symbol', () => {
    // Sample many passwords — the random shuffle should never strip a class.
    for (let i = 0; i < 50; i += 1) {
      const pwd = generateTempPassword();
      expect(pwd).toMatch(upper);
      expect(pwd).toMatch(lower);
      expect(pwd).toMatch(digit);
      expect(pwd).toMatch(symbol);
    }
  });

  test('produces distinct passwords on repeated calls', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      seen.add(generateTempPassword());
    }
    // Allow at most one collision in 20 draws (effectively 0 with crypto rand).
    expect(seen.size).toBeGreaterThanOrEqual(19);
  });
});

describe('admin invite-user credentials file', () => {
  let tmpDir: string;
  let consoleSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgagent-invite-test-'));
    process.env.BGAGENT_CONFIG_DIR = tmpDir;
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    delete process.env.BGAGENT_CONFIG_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    consoleSpy.mockRestore();
  });

  test('writes an aligned block with the temp-password label and first-login note', async () => {
    const admin = makeAdminCommand();
    await admin.parseAsync([
      'node', 'admin',
      'invite-user', 'teammate@example.com',
      '--password', 'K9$mPq2nL!vXf3Hb',
    ]);

    const invitePath = path.join(tmpDir, 'invites', 'teammate@example.com.txt');
    const body = fs.readFileSync(invitePath, 'utf-8');
    const lines = body.split('\n');

    // The file holds a password: owner-only.
    expect(fs.statSync(invitePath).mode % 0o1000).toBe(0o600);

    // The label is "temp password:" (not "password:") for invites.
    const emailLine = lines.find((l) => l.startsWith('email:'))!;
    const pwdLine = lines.find((l) => l.startsWith('temp password:'))!;
    expect(pwdLine).toContain('K9$mPq2nL!vXf3Hb');
    expect(lines.some((l) => l.startsWith('password:'))).toBe(false);

    // All labels pad to the widest ("temp password:" = 14), so the value column
    // lines up: every value begins at offset 15 (label width + one space).
    const VALUE_COLUMN = 'temp password:'.length + 1;
    expect(emailLine.indexOf('teammate@example.com')).toBe(VALUE_COLUMN);
    expect(pwdLine.indexOf('K9$mPq2nL!vXf3Hb')).toBe(VALUE_COLUMN);

    // The trailing first-login guidance the docs promise.
    expect(body).toContain('On first login you will be prompted to set a permanent password.');
  });

  test('the bundle label pads to the same value column as the others', async () => {
    // The bundle line is the one rendered in USER_GUIDE.md's sample, and it is
    // padded independently of email/temp-password — so un-padding ONLY that
    // label would otherwise keep the suite green.
    const bundleConfig: CliConfig = {
      api_url: 'https://abc123.execute-api.us-east-1.amazonaws.com/v1',
      region: 'us-east-1',
      user_pool_id: 'us-east-1_AbCdEfGhI',
      client_id: '1a2b3c4d5e6f7g8h9i0j1k2l3m',
    };
    jest.mocked(resolveCognitoAdminContext).mockResolvedValueOnce({
      region: 'us-east-1',
      userPoolId: 'us-east-1_abc',
      configureBundle: bundleConfig,
    } as Awaited<ReturnType<typeof resolveCognitoAdminContext>>);

    const admin = makeAdminCommand();
    await admin.parseAsync([
      'node', 'admin',
      'invite-user', 'teammate@example.com',
      '--password', 'K9$mPq2nL!vXf3Hb',
    ]);

    const invitePath = path.join(tmpDir, 'invites', 'teammate@example.com.txt');
    const lines = fs.readFileSync(invitePath, 'utf-8').split('\n');
    const bundleLine = lines.find((l) => l.startsWith('bundle:'));
    expect(bundleLine).toBeDefined();
    expect(bundleLine!.indexOf(encodeBundle(bundleConfig))).toBe('temp password:'.length + 1);
  });
});

describe('admin revoke-links and delete-user', () => {
  let consoleSpy: jest.SpiedFunction<typeof console.log>;

  /** Runs `bgagent admin <args>`. A command that does not exist throws, where commander would end the process. */
  const runAdmin = (...args: string[]): Promise<unknown> =>
    makeAdminCommand().exitOverride().parseAsync(['node', 'admin', ...args, '--region', 'us-east-1']);
  /** The names of the AWS commands sent, in order. */
  const sentCommands = (): string[] => send.mock.calls.map(([command]) => command.constructor.name);
  /** The user id that each query of a user-mapping table asked for. */
  const queriedUsers = (): unknown[] => send.mock.calls
    .filter(([command]) => command instanceof QueryCommand)
    .map(([command]) => command.input.ExpressionAttributeValues[':user']);
  /** One Slack link and two Linear links of the user; a Cognito user whose Username is not its sub. */
  const answer = async (command: unknown): Promise<unknown> => {
    if (command instanceof ListUsersCommand) {
      return { Users: [{ Username: 'username-1', Attributes: [{ Name: 'sub', Value: 'sub-1' }] }] };
    }
    if (command instanceof QueryCommand) {
      return {
        Items: command.input.TableName === 'slack-users'
          ? [{ slack_identity: 'T1#U1' }]
          : [{ linear_identity: 'ws-1#lin-1' }, { linear_identity: 'ws-2#lin-2' }],
      };
    }
    return {};
  };

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    send.mockReset();
    send.mockImplementation(answer);
    // The pool is the one of the mocked admin context above.
    jest.mocked(getStackOutputs).mockResolvedValue({
      UserPoolId: 'us-east-1_abc',
      SlackUserMappingTableName: 'slack-users',
      LinearUserMappingTableName: 'linear-users',
      JiraUserMappingTableName: null,
    });
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  test('revoke-links resolves an email to the sub of the user, ends the links and prints the count of each surface', async () => {
    await runAdmin('revoke-links', 'teammate@example.com', '--stack-name', 'my-stack');

    expect(getStackOutputs).toHaveBeenCalledWith('us-east-1', 'my-stack', expect.any(Array));
    expect(sentCommands()).toEqual([
      'ListUsersCommand',
      'QueryCommand', 'UpdateCommand',
      'QueryCommand', 'UpdateCommand', 'UpdateCommand',
    ]);
    expect(queriedUsers()).toEqual(['sub-1', 'sub-1']);
    expect(consoleSpy.mock.calls).toEqual([
      ['✓ Ended the account links of sub-1: Slack 1, Linear 2, Jira not deployed'],
    ]);
  });

  test('revoke-links takes a value without @ as the user id and asks Cognito nothing', async () => {
    await runAdmin('revoke-links', 'sub-9');

    expect(getStackOutputs).toHaveBeenCalledWith('us-east-1', 'backgroundagent-dev', expect.any(Array));
    expect(sentCommands()).toEqual(['QueryCommand', 'UpdateCommand', 'QueryCommand', 'UpdateCommand', 'UpdateCommand']);
    expect(queriedUsers()).toEqual(['sub-9', 'sub-9']);
    expect(consoleSpy.mock.calls).toEqual([
      ['✓ Ended the account links of sub-9: Slack 1, Linear 2, Jira not deployed'],
    ]);
  });

  test('delete-user disables the user, then ends the links of the user, then deletes the user', async () => {
    await runAdmin('delete-user', 'teammate@example.com', '--stack-name', 'my-stack');

    // The check ahead of the disable and the links step each read the stack that was named.
    expect(jest.mocked(getStackOutputs).mock.calls.map(([region, stack]) => [region, stack]))
      .toEqual([['us-east-1', 'my-stack'], ['us-east-1', 'my-stack']]);
    expect(sentCommands()).toEqual([
      'ListUsersCommand',
      'ListUsersCommand', 'AdminDisableUserCommand',
      'QueryCommand', 'UpdateCommand',
      'QueryCommand', 'UpdateCommand', 'UpdateCommand',
      'ListUsersCommand', 'AdminDeleteUserCommand',
    ]);
    expect(queriedUsers()).toEqual(['sub-1', 'sub-1']);
    // The disable and the delete name the user by its Cognito Username.
    expect(send.mock.calls[2][0].input).toEqual({ UserPoolId: 'us-east-1_abc', Username: 'username-1' });
    expect(send.mock.lastCall![0].input).toEqual({ UserPoolId: 'us-east-1_abc', Username: 'username-1' });
    expect(consoleSpy.mock.calls).toEqual([
      ['✓ Ended the account links of sub-1: Slack 1, Linear 2, Jira not deployed'],
      ['✓ Deleted Cognito user teammate@example.com'],
    ]);
  });

  test('delete-user leaves the user disabled and in place when ending the links fails, and says how to finish', async () => {
    const denied = Object.assign(new Error('not authorized to perform: dynamodb:Query'), { name: 'AccessDeniedException' });
    send.mockImplementation(async (command: unknown) => {
      if (command instanceof QueryCommand) throw denied;
      return answer(command);
    });

    await expect(runAdmin('delete-user', 'teammate@example.com')).rejects.toThrow(new CliError(
      'The account links of teammate@example.com could not be ended: not authorized to perform: dynamodb:Query\n'
      + 'The Cognito user is disabled and was not deleted. Run the command again to end the links and delete the user.',
    ));

    expect(sentCommands()).toEqual(['ListUsersCommand', 'ListUsersCommand', 'AdminDisableUserCommand', 'QueryCommand']);
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  test('delete-user ends no link and deletes no user when the user cannot be disabled', async () => {
    const denied = Object.assign(new Error('not authorized to perform: cognito-idp:AdminDisableUser'), { name: 'AccessDeniedException' });
    send.mockImplementation(async (command: unknown) => {
      if (command instanceof AdminDisableUserCommand) throw denied;
      return answer(command);
    });

    await expect(runAdmin('delete-user', 'teammate@example.com')).rejects.toBe(denied);

    expect(sentCommands()).toEqual(['ListUsersCommand', 'ListUsersCommand', 'AdminDisableUserCommand']);
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  test('both commands refuse a stack that deploys another user pool, and change nothing', async () => {
    jest.mocked(getStackOutputs).mockResolvedValue({
      UserPoolId: 'us-east-1_other',
      SlackUserMappingTableName: 'slack-users',
      LinearUserMappingTableName: 'linear-users',
      JiraUserMappingTableName: null,
    });

    for (const args of [['delete-user', 'teammate@example.com'], ['revoke-links', 'sub-9']]) {
      await expect(runAdmin(...args))
        .rejects.toThrow("Stack 'backgroundagent-dev' is not the deployment of user pool us-east-1_abc");
    }

    // Only delete-user's lookup of the user's id: no user was disabled or deleted, and no table read or written.
    expect(sentCommands()).toEqual(['ListUsersCommand']);
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  test('prints 0 for a surface on which the user has no link, not "not deployed"', async () => {
    send.mockImplementation(async (command: unknown) =>
      (command instanceof QueryCommand && command.input.TableName === 'slack-users' ? { Items: [] } : answer(command)));

    await runAdmin('revoke-links', 'sub-9');

    expect(consoleSpy.mock.calls).toEqual([
      ['✓ Ended the account links of sub-9: Slack 0, Linear 2, Jira not deployed'],
    ]);
  });

  test('both commands stop at an email that is not in the pool, and read no table', async () => {
    send.mockImplementation(async (command: unknown) =>
      (command instanceof ListUsersCommand ? { Users: [] } : answer(command)));

    for (const command of ['delete-user', 'revoke-links']) {
      await expect(runAdmin(command, 'gone@example.com'))
        .rejects.toThrow('User gone@example.com was not found in pool us-east-1_abc.');
    }

    expect(sentCommands()).toEqual(['ListUsersCommand', 'ListUsersCommand']);
    expect(getStackOutputs).not.toHaveBeenCalled();
    expect(consoleSpy).not.toHaveBeenCalled();
  });
});
