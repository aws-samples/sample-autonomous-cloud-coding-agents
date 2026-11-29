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

import {
  CreateSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  ResourceExistsException,
} from '@aws-sdk/client-secrets-manager';
import {
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { ApiClient } from '../../src/api-client';
import {
  makeJiraCommand,
  renderJiraAppTemplate,
  synchronizeJiraWebhookSecrets,
  upsertOauthSecret,
} from '../../src/commands/jira';
import * as config from '../../src/config';

const loadActiveRepoConfigMock = jest.fn();
jest.mock('../../src/repo-lookup', () => ({
  loadActiveRepoConfig: (...args: unknown[]) => loadActiveRepoConfigMock(...args),
}));
import { generateInviteCode, INVITE_CODE_ALPHABET } from '../../src/invite-code';
import type { StoredJiraOauthToken } from '../../src/jira-oauth';

const probeJiraAppActorMock = jest.fn();
jest.mock('../../src/jira-app-actor', () => {
  const actual = jest.requireActual('../../src/jira-app-actor');
  return {
    ...actual,
    probeJiraAppActor: (...args: unknown[]) => probeJiraAppActorMock(...args),
  };
});

// child_process.execFile — `openBrowser` shells out to the OS opener.
const execFileMock = jest.fn();
jest.mock('child_process', () => ({ execFile: (...args: unknown[]) => execFileMock(...args) }));

// Secrets Manager — invite-user reads the per-tenant OAuth bundle.
const smSend = jest.fn();
jest.mock('@aws-sdk/client-secrets-manager', () => {
  const actual = jest.requireActual('@aws-sdk/client-secrets-manager');
  return {
    ...actual,
    SecretsManagerClient: jest.fn(() => ({ send: smSend })),
  };
});

// OAuth callback server — avoid binding a real localhost socket in `setup`.
const awaitOauthCallbackMock = jest.fn();
jest.mock('../../src/oauth-callback-server', () => {
  const actual = jest.requireActual('../../src/oauth-callback-server');
  return {
    ...actual,
    awaitOauthCallback: (...args: unknown[]) => awaitOauthCallbackMock(...args),
  };
});

// ApiClient — the `link` action calls `.jiraLink()`.
const jiraLinkMock = jest.fn();
jest.mock('../../src/api-client', () => ({
  ApiClient: jest.fn(() => ({ jiraLink: jiraLinkMock })),
}));

// Shared prompts — avoid touching real stdin in `setup` and `link`.
const promptSecretMock = jest.fn();
const promptLineMock = jest.fn();
jest.mock('../../src/prompt-secret', () => ({
  promptSecret: (...args: unknown[]) => promptSecretMock(...args),
  promptLine: (...args: unknown[]) => promptLineMock(...args),
}));

// DynamoDB DocumentClient — capture PutCommand inputs from the `map` action.
const ddbSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return {
    ...actual,
    DynamoDBDocumentClient: { from: jest.fn(() => ({ send: ddbSend })) },
  };
});

// CloudFormation — `findStackOutput` reads JiraProjectMappingTableName from here.
const cfnSend = jest.fn();
jest.mock('@aws-sdk/client-cloudformation', () => {
  const actual = jest.requireActual('@aws-sdk/client-cloudformation');
  return {
    ...actual,
    CloudFormationClient: jest.fn(() => ({ send: cfnSend })),
  };
});

function sampleToken(overrides: Partial<StoredJiraOauthToken> = {}): StoredJiraOauthToken {
  return {
    access_token: 'access-xyz',
    refresh_token: 'refresh-xyz',
    expires_at: '2026-06-17T01:00:00.000Z',
    scope: 'read:jira-work write:jira-work read:jira-user',
    client_id: 'client-id',
    client_secret: 'client-secret',
    cloud_id: 'cloud-123',
    site_url: 'https://acme.atlassian.net',
    installed_at: '2026-06-17T00:00:00.000Z',
    updated_at: '2026-06-17T00:00:00.000Z',
    installed_by_platform_user_id: 'sub-abc',
    ...overrides,
  };
}

function fakeIdToken(sub: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub })).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('makeJiraCommand', () => {
  test('registers the expected subcommands', () => {
    const cmd = makeJiraCommand();
    expect(cmd.name()).toBe('jira');
    const names = cmd.commands.map((c) => c.name()).sort();
    expect(names).toEqual(expect.arrayContaining([
      'app-setup',
      'app-template',
      'setup',
      'update-webhook-secret',
      'invite-user',
      'link',
      'map',
    ]));
  });

  test('`map` exposes a --label option defaulting to the trigger label', () => {
    const cmd = makeJiraCommand();
    const map = cmd.commands.find((c) => c.name() === 'map');
    expect(map).toBeDefined();
    const labelOpt = map!.options.find((o) => o.long === '--label');
    expect(labelOpt).toBeDefined();
    // Default is the package-wide trigger label ('bgagent').
    expect(labelOpt!.defaultValue).toBe('bgagent');
    // `--repo` is required on map.
    expect(map!.options.find((o) => o.long === '--repo')?.required).toBe(true);
  });

  test('`map` exposes optional --status-on-start / --status-on-pr flags', () => {
    const cmd = makeJiraCommand();
    const map = cmd.commands.find((c) => c.name() === 'map');
    const startOpt = map!.options.find((o) => o.long === '--status-on-start');
    const prOpt = map!.options.find((o) => o.long === '--status-on-pr');
    expect(startOpt).toBeDefined();
    expect(prOpt).toBeDefined();
    // Optional: not mandatory and no default value (so the agent falls back to
    // its heuristics when unset). `.required` here is Commander's "the option
    // *argument* is required when the flag is present" (from `<name>`), not
    // "the flag is mandatory" — that's `.mandatory`.
    expect(startOpt!.mandatory).toBeFalsy();
    expect(prOpt!.mandatory).toBeFalsy();
    expect(startOpt!.defaultValue).toBeUndefined();
    expect(prOpt!.defaultValue).toBeUndefined();
  });
});

describe('jira map action status overrides', () => {
  let loadConfigSpy: jest.SpiedFunction<typeof config.loadConfig>;
  let logSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    ddbSend.mockReset().mockResolvedValue({});
    loadActiveRepoConfigMock.mockReset().mockResolvedValue({ repo: 'org/repo', status: 'active' });
    cfnSend.mockReset().mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraProjectMappingTableName', OutputValue: 'JiraProjectsTable' },
          { OutputKey: 'RepoTableName', OutputValue: 'RepoTable' },
        ],
      }],
    });
    loadConfigSpy = jest.spyOn(config, 'loadConfig').mockReturnValue({ region: 'us-west-2' } as ReturnType<typeof config.loadConfig>);
    logSpy = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    loadConfigSpy.mockRestore();
    logSpy.mockRestore();
  });

  test('persists status_on_start / status_on_pr when both flags are supplied', async () => {
    const program = makeJiraCommand();
    await program.parseAsync([
      'node', 'bgagent', 'map', 'cloud-1', 'ENG',
      '--repo', 'org/repo',
      '--status-on-start', 'Doing',
      '--status-on-pr', 'Code Review',
    ]);

    const putCmd = ddbSend.mock.calls[1][0] as PutCommand;
    expect(putCmd).toBeInstanceOf(PutCommand);
    expect(putCmd.input.Item).toMatchObject({
      jira_project_identity: 'cloud-1#ENG',
      repo: 'org/repo',
      status_on_start: 'Doing',
      status_on_pr: 'Code Review',
    });
    expect(loadActiveRepoConfigMock).toHaveBeenCalledWith(
      'us-west-2',
      'RepoTable',
      'org/repo',
    );
  });

  test('omits status_on_* keys entirely when the flags are not supplied', async () => {
    const program = makeJiraCommand();
    await program.parseAsync([
      'node', 'bgagent', 'map', 'cloud-1', 'ENG', '--repo', 'org/repo',
    ]);

    const putCmd = ddbSend.mock.calls[1][0] as PutCommand;
    expect(putCmd.input.Item).not.toHaveProperty('status_on_start');
    expect(putCmd.input.Item).not.toHaveProperty('status_on_pr');
  });

  test('trims override values before persisting', async () => {
    const program = makeJiraCommand();
    await program.parseAsync([
      'node', 'bgagent', 'map', 'cloud-1', 'ENG', '--repo', 'org/repo',
      '--status-on-start', '  Doing  ',
      '--status-on-pr', '  Code Review  ',
    ]);

    const putCmd = ddbSend.mock.calls[1][0] as PutCommand;
    expect(putCmd.input.Item).toMatchObject({ status_on_start: 'Doing', status_on_pr: 'Code Review' });
  });

  test('treats whitespace-only overrides as unset (not persisted)', async () => {
    // #605: a truthy whitespace value would otherwise persist and permanently
    // no-op at the agent (strip() -> "" matches no status, no fallback).
    const program = makeJiraCommand();
    await program.parseAsync([
      'node', 'bgagent', 'map', 'cloud-1', 'ENG', '--repo', 'org/repo',
      '--status-on-start', '   ',
      '--status-on-pr', '\t',
    ]);

    const putCmd = ddbSend.mock.calls[1][0] as PutCommand;
    expect(putCmd.input.Item).not.toHaveProperty('status_on_start');
    expect(putCmd.input.Item).not.toHaveProperty('status_on_pr');
  });
});

describe('generateInviteCode', () => {
  test('emits "link-" prefix followed by exactly 8 alphabet characters', () => {
    const code = generateInviteCode();
    expect(code).toMatch(/^link-[a-z0-9]{8}$/);
    expect(code).toHaveLength(13);
  });

  test('only uses characters from the unambiguous alphabet', () => {
    for (let i = 0; i < 200; i++) {
      const code = generateInviteCode();
      const chars = code.slice('link-'.length);
      for (const c of chars) {
        expect(INVITE_CODE_ALPHABET).toContain(c);
      }
    }
  });
});

describe('jira app-template action', () => {
  test('prints the rendered template with provided options', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation();
    try {
      const program = makeJiraCommand();
      await program.parseAsync(['node', 'bgagent', 'app-template', '--developer-name', 'Acme']);
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy.mock.calls[0][0]).toContain('bgagent — Acme');
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('jira link action', () => {
  let logSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    jiraLinkMock.mockReset();
    (ApiClient as jest.Mock).mockClear();
    logSpy = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  test('--output json prints the link result and skips the interactive preview', async () => {
    jiraLinkMock.mockResolvedValueOnce({ linked_at: '2026-06-17T01:00:00.000Z' });
    const program = makeJiraCommand();
    await program.parseAsync(['node', 'bgagent', 'link', 'CODE123', '--output', 'json']);
    // Single jiraLink call (no dry-run preview in JSON mode).
    expect(jiraLinkMock).toHaveBeenCalledTimes(1);
    expect(jiraLinkMock).toHaveBeenCalledWith('CODE123');
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes('2026-06-17T01:00:00.000Z'))).toBe(true);
  });

  test('text mode aborts without linking when the user declines', async () => {
    jiraLinkMock.mockResolvedValueOnce({
      jira_account_id: 'acct-1', // no name/email/site → exercises fallback branches
    });
    promptLineMock.mockResolvedValueOnce('n');

    const program = makeJiraCommand();
    await program.parseAsync(['node', 'bgagent', 'link', 'CODE123']);

    // Only the dry-run preview ran; no real link call.
    expect(promptLineMock).toHaveBeenCalledWith('Continue? [Y/n]');
    expect(jiraLinkMock).toHaveBeenCalledTimes(1);
    expect(jiraLinkMock).toHaveBeenCalledWith('CODE123', { dryRun: true });
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes('Aborted'))).toBe(true);
  });

  test('text mode shows a dry-run preview, then confirms and links', async () => {
    // First call = dry-run preview; second = the real link.
    jiraLinkMock
      .mockResolvedValueOnce({
        jira_user_name: 'Maya K',
        jira_user_email: 'maya@example.test',
        jira_site_url: 'https://acme.atlassian.net',
      })
      .mockResolvedValueOnce({ linked_at: '2026-06-17T02:00:00.000Z' });
    promptLineMock.mockResolvedValueOnce('y');

    const program = makeJiraCommand();
    await program.parseAsync(['node', 'bgagent', 'link', 'CODE123']);

    expect(jiraLinkMock).toHaveBeenCalledWith('CODE123', { dryRun: true });
    expect(jiraLinkMock).toHaveBeenCalledWith('CODE123');
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes('Jira account linked'))).toBe(true);
  });

  test('text mode does not link when the confirmation cannot be read', async () => {
    // At the end of the input the shared prompt rejects. The private prompt this command had
    // never answered, and the process ended with exit code 0 as if the link had been made.
    jiraLinkMock.mockResolvedValueOnce({ jira_account_id: 'acct-1' });
    promptLineMock.mockRejectedValueOnce(new Error('No input provided.'));

    const program = makeJiraCommand();
    await expect(program.parseAsync(['node', 'bgagent', 'link', 'CODE123'])).rejects.toThrow('No input provided.');

    expect(jiraLinkMock).toHaveBeenCalledTimes(1);
    expect(jiraLinkMock).toHaveBeenCalledWith('CODE123', { dryRun: true });
  });
});

describe('jira update-webhook-secret action', () => {
  let loadConfigSpy: jest.SpiedFunction<typeof config.loadConfig>;
  let logSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    ddbSend.mockReset();
    smSend.mockReset();
    promptSecretMock.mockReset().mockResolvedValue('new-signing-secret');
    cfnSend.mockReset().mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'JiraRegistryTable' },
          { OutputKey: 'JiraWebhookSecretArn', OutputValue: 'arn:stack-wide' },
        ],
      }],
    });
    loadConfigSpy = jest.spyOn(config, 'loadConfig').mockReturnValue({
      region: 'us-west-2',
    } as ReturnType<typeof config.loadConfig>);
    logSpy = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    loadConfigSpy.mockRestore();
    logSpy.mockRestore();
  });

  async function runUpdate(cloudId = 'cloud-123'): Promise<void> {
    const program = makeJiraCommand();
    await program.parseAsync(['node', 'bgagent', 'update-webhook-secret', cloudId]);
  }

  test('preserves OAuth fields and synchronizes tenant plus stack-wide secrets', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      .mockResolvedValueOnce({
        Items: [{ jira_cloud_id: 'cloud-123', status: 'active' }],
      });
    smSend
      .mockResolvedValueOnce({
        SecretString: JSON.stringify(sampleToken({
          cloud_id: 'cloud-123',
          webhook_signing_secret: 'old-signing-secret',
        })),
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    await runUpdate();

    expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect((ddbSend.mock.calls[0][0] as GetCommand).input.ConsistentRead).toBe(true);
    expect(ddbSend.mock.calls[1][0]).toBeInstanceOf(ScanCommand);
    expect(smSend.mock.calls[0][0]).toBeInstanceOf(GetSecretValueCommand);

    const tenantWrite = smSend.mock.calls[1][0] as PutSecretValueCommand;
    expect(tenantWrite.input.SecretId).toBe('arn:jira-oauth');
    expect(JSON.parse(tenantWrite.input.SecretString as string)).toMatchObject({
      access_token: 'access-xyz',
      refresh_token: 'refresh-xyz',
      client_secret: 'client-secret',
      webhook_signing_secret: 'new-signing-secret',
    });

    const globalWrite = smSend.mock.calls[2][0] as PutSecretValueCommand;
    expect(globalWrite.input).toEqual({
      SecretId: 'arn:stack-wide',
      SecretString: 'new-signing-secret',
    });
  });

  test('refuses rotation when more than one Jira tenant is active', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      .mockResolvedValueOnce({
        Items: [
          { jira_cloud_id: 'cloud-123', status: 'active' },
          { jira_cloud_id: 'cloud-456', status: 'active' },
        ],
      });

    await expect(runUpdate()).rejects.toThrow(/multiple tenant secrets/);

    expect(promptSecretMock).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });

  test('refuses rotation when the active-tenant scan is empty', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      .mockResolvedValueOnce({ Items: [] });

    await expect(runUpdate()).rejects.toThrow(/Could not confirm a sole active Jira tenant/);

    expect(promptSecretMock).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });

  test('paginates the active-tenant scan before rotating', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      .mockResolvedValueOnce({
        LastEvaluatedKey: { jira_cloud_id: 'cursor' },
      })
      .mockResolvedValueOnce({
        Items: [{ jira_cloud_id: 'cloud-123', status: 'active' }],
      });
    smSend
      .mockResolvedValueOnce({
        SecretString: JSON.stringify(sampleToken({ cloud_id: 'cloud-123' })),
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    await runUpdate();

    expect(ddbSend).toHaveBeenCalledTimes(3);
    const secondScan = ddbSend.mock.calls[2][0] as ScanCommand;
    expect(secondScan.input.ExclusiveStartKey).toEqual({ jira_cloud_id: 'cursor' });
  });

  test('refuses rotation for an inactive or unknown tenant', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: { jira_cloud_id: 'cloud-123', status: 'revoked' },
    });

    await expect(runUpdate()).rejects.toThrow(/not in the registry/);

    expect(ddbSend).toHaveBeenCalledTimes(1);
    expect(smSend).not.toHaveBeenCalled();
  });

  test('reports all missing stack outputs before accessing Jira state', async () => {
    cfnSend.mockResolvedValue({ Stacks: [{ Outputs: [] }] });

    await expect(runUpdate()).rejects.toThrow(
      /JiraWorkspaceRegistryTableName, JiraWebhookSecretArn/,
    );

    expect(ddbSend).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });

  test('refuses rotation when the registry row has no OAuth secret ARN', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: { jira_cloud_id: 'cloud-123', status: 'active' },
    });

    await expect(runUpdate()).rejects.toThrow(/missing oauth_secret_arn/);

    expect(ddbSend).toHaveBeenCalledTimes(1);
    expect(promptSecretMock).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });

  test('refuses a blank replacement signing secret', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      .mockResolvedValueOnce({
        Items: [{ jira_cloud_id: 'cloud-123', status: 'active' }],
      });
    promptSecretMock.mockResolvedValueOnce('   ');

    await expect(runUpdate()).rejects.toThrow(/Webhook signing secret is required/);

    expect(smSend).not.toHaveBeenCalled();
  });
});

describe('jira invite-user action', () => {
  const originalFetch = global.fetch;
  let loadConfigSpy: jest.SpiedFunction<typeof config.loadConfig>;
  let loadCredentialsSpy: jest.SpiedFunction<typeof config.loadCredentials>;
  let logSpy: jest.SpiedFunction<typeof console.log>;
  let writeSpy: jest.SpiedFunction<typeof process.stdout.write>;

  beforeEach(() => {
    ddbSend.mockReset();
    smSend.mockReset();
    cfnSend.mockReset().mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'JiraRegistryTable' },
          { OutputKey: 'JiraUserMappingTableName', OutputValue: 'JiraUsersTable' },
        ],
      }],
    });
    loadConfigSpy = jest.spyOn(config, 'loadConfig').mockReturnValue({ region: 'us-west-2' } as ReturnType<typeof config.loadConfig>);
    loadCredentialsSpy = jest.spyOn(config, 'loadCredentials').mockReturnValue({
      id_token: fakeIdToken('admin-sub'),
    } as ReturnType<typeof config.loadCredentials>);
    logSpy = jest.spyOn(console, 'log').mockImplementation();
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    loadConfigSpy.mockRestore();
    loadCredentialsSpy.mockRestore();
    logSpy.mockRestore();
    writeSpy.mockRestore();
  });

  function mockRegistryAndSecret(overrides: Partial<StoredJiraOauthToken> = {}): void {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          site_url: 'https://acme.atlassian.net',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      // Existing-link lookup: no active mapping for the picked Jira identity.
      .mockResolvedValueOnce({})
      // PutCommand writing the pending# row.
      .mockResolvedValueOnce({});
    smSend.mockResolvedValueOnce({
      SecretString: JSON.stringify(sampleToken({
        cloud_id: 'cloud-123',
        site_url: 'https://acme.atlassian.net',
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        ...overrides,
      })),
    });
  }

  async function runInvite(args: string[]): Promise<void> {
    const program = makeJiraCommand();
    await program.parseAsync(['node', 'bgagent', 'invite-user', ...args]);
  }

  test('writes a pending invite row for a Jira user resolved by email', async () => {
    mockRegistryAndSecret();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ([{
        accountId: 'acct-1',
        displayName: 'Maya K',
        emailAddress: 'maya@example.test',
        active: true,
        accountType: 'atlassian',
      }]),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await runInvite(['cloud-123', 'maya@example.test']);

    const getCmd = ddbSend.mock.calls[0][0] as GetCommand;
    expect(getCmd).toBeInstanceOf(GetCommand);
    expect(getCmd.input).toMatchObject({
      TableName: 'JiraRegistryTable',
      Key: { jira_cloud_id: 'cloud-123' },
      ConsistentRead: true,
    });

    const searchUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(searchUrl.pathname).toBe('/ex/jira/cloud-123/rest/api/3/user/search');
    expect(searchUrl.searchParams.get('query')).toBe('maya@example.test');
    expect(searchUrl.searchParams.get('maxResults')).toBe('10');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer access-xyz' },
    });

    // calls[0] = registry GetCommand, calls[1] = existing-link GetCommand,
    // calls[2] = the pending# PutCommand.
    const putCmd = ddbSend.mock.calls[2][0] as PutCommand;
    expect(putCmd).toBeInstanceOf(PutCommand);
    expect(putCmd.input.TableName).toBe('JiraUsersTable');
    expect(putCmd.input.Item).toMatchObject({
      status: 'pending',
      jira_cloud_id: 'cloud-123',
      jira_site_url: 'https://acme.atlassian.net',
      jira_account_id: 'acct-1',
      jira_user_name: 'Maya K',
      jira_user_email: 'maya@example.test',
      invited_by_platform_user_id: 'admin-sub',
    });
    expect(putCmd.input.Item?.jira_identity).toMatch(/^pending#link-[a-z0-9]{8}$/);
    expect(putCmd.input.Item?.ttl).toBeGreaterThan(Math.floor(Date.now() / 1000) + 23 * 60 * 60);
    expect(logSpy.mock.calls.some((call) => String(call[0]).includes('bgagent jira link link-'))).toBe(true);
  });

  test('resolves a direct Jira accountId without requiring an email search result', async () => {
    mockRegistryAndSecret();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        accountId: 'acct-1',
        displayName: 'Maya K',
        active: true,
        accountType: 'atlassian',
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await runInvite(['cloud-123', 'acct-1']);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const lookupUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(lookupUrl.pathname).toBe('/ex/jira/cloud-123/rest/api/3/user');
    expect(lookupUrl.searchParams.get('accountId')).toBe('acct-1');
    const putCmd = ddbSend.mock.calls[2][0] as PutCommand;
    expect(putCmd.input.Item).toMatchObject({
      jira_account_id: 'acct-1',
      jira_user_name: 'Maya K',
      jira_user_email: '',
    });
  });

  test('refreshes and persists an expired Jira OAuth token before resolving the user', async () => {
    mockRegistryAndSecret({
      expires_at: new Date(Date.now() - 60_000).toISOString(),
      webhook_signing_secret: 'tenant-secret',
    });
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'read:jira-work write:jira-work read:jira-user',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ([{
          accountId: 'acct-1',
          displayName: 'Maya K',
          emailAddress: 'maya@example.test',
          active: true,
          accountType: 'atlassian',
        }]),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    await runInvite(['cloud-123', 'maya@example.test']);

    const putSecret = smSend.mock.calls[1][0] as PutSecretValueCommand;
    expect(putSecret).toBeInstanceOf(PutSecretValueCommand);
    expect(putSecret.input.SecretId).toBe('arn:jira-oauth');
    const persisted = JSON.parse(putSecret.input.SecretString as string) as StoredJiraOauthToken;
    expect(persisted).toMatchObject({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      webhook_signing_secret: 'tenant-secret',
    });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      headers: { Authorization: 'Bearer new-access' },
    });
  });

  test('fails before writing when the admin is not logged in', async () => {
    loadCredentialsSpy.mockReturnValue(null);

    await expect(runInvite(['cloud-123', 'maya@example.test'])).rejects.toThrow(/Not authenticated/);

    expect(ddbSend).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });

  test('fails when the Jira tenant is not active in the registry', async () => {
    ddbSend.mockResolvedValueOnce({ Item: { jira_cloud_id: 'cloud-123', status: 'revoked' } });

    await expect(runInvite(['cloud-123', 'maya@example.test'])).rejects.toThrow(/not in the registry/);

    expect(smSend).not.toHaveBeenCalled();
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('fails when the tenant OAuth secret has no stored value', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: {
        jira_cloud_id: 'cloud-123',
        site_url: 'https://acme.atlassian.net',
        oauth_secret_arn: 'arn:jira-oauth',
        status: 'active',
      },
    });
    smSend.mockResolvedValueOnce({});

    await expect(runInvite(['cloud-123', 'maya@example.test'])).rejects.toThrow(/has no SecretString/);

    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('falls back to Jira user search when a direct accountId lookup returns 404', async () => {
    mockRegistryAndSecret();
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({}),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ([{
          accountId: 'acct-1',
          displayName: 'Maya K',
          active: true,
          accountType: 'atlassian',
        }]),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    await runInvite(['cloud-123', 'acct-1']);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const searchUrl = new URL(String(fetchMock.mock.calls[1][0]));
    expect(searchUrl.pathname).toBe('/ex/jira/cloud-123/rest/api/3/user/search');
    const putCmd = ddbSend.mock.calls[2][0] as PutCommand;
    expect(putCmd.input.Item).toMatchObject({ jira_account_id: 'acct-1' });
  });

  test('rejects an ambiguous Jira user search before writing an invite', async () => {
    mockRegistryAndSecret();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ([
        { accountId: 'acct-1', displayName: 'Maya K', active: true, accountType: 'atlassian' },
        { accountId: 'acct-2', displayName: 'Maya L', active: true, accountType: 'atlassian' },
      ]),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(runInvite(['cloud-123', 'maya@example.test'])).rejects.toThrow(/multiple users/);

    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('fails if Atlassian refreshes an expired token without returning a rotated refresh token', async () => {
    mockRegistryAndSecret({
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const fetchMock = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: 'new-access',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read:jira-work write:jira-work read:jira-user',
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(runInvite(['cloud-123', 'maya@example.test'])).rejects.toThrow(/returned no refresh_token/);

    expect(smSend).toHaveBeenCalledTimes(1);
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('warns (but still writes the invite) when the Jira identity is already linked', async () => {
    // Registry GetCommand → active tenant; existing-link GetCommand → an
    // active mapping for the resolved account; PutCommand → the pending row.
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          site_url: 'https://acme.atlassian.net',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      .mockResolvedValueOnce({ Item: { jira_identity: 'cloud-123#acct-1', status: 'active' } })
      .mockResolvedValueOnce({});
    smSend.mockResolvedValueOnce({
      SecretString: JSON.stringify(sampleToken({
        cloud_id: 'cloud-123',
        site_url: 'https://acme.atlassian.net',
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })),
    });
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ accountId: 'acct-1', displayName: 'Maya K', active: true, accountType: 'atlassian' }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await runInvite(['cloud-123', 'acct-1']);

    // Existing-link lookup keyed on `<cloudId>#<accountId>`.
    const linkLookup = ddbSend.mock.calls[1][0] as GetCommand;
    expect(linkLookup).toBeInstanceOf(GetCommand);
    expect(linkLookup.input.Key).toEqual({ jira_identity: 'cloud-123#acct-1' });
    expect(logSpy.mock.calls.some((call) => String(call[0]).includes('already linked'))).toBe(true);
    // The invite is still written despite the warning.
    expect(ddbSend.mock.calls[2][0]).toBeInstanceOf(PutCommand);
  });

  test('refuses to invite an inactive or app Jira account', async () => {
    mockRegistryAndSecret();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ accountId: 'acct-1', displayName: 'Bot', active: false, accountType: 'app' }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(runInvite(['cloud-123', 'acct-1'])).rejects.toThrow(/inactive or is an app account/);

    // Registry + secret read happened, but no invite row was written.
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('guards the pending row against code collisions with a conditional put', async () => {
    mockRegistryAndSecret();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ accountId: 'acct-1', displayName: 'Maya K', active: true, accountType: 'atlassian' }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await runInvite(['cloud-123', 'acct-1']);

    const putCmd = ddbSend.mock.calls[2][0] as PutCommand;
    expect(putCmd.input.ConditionExpression).toBe('attribute_not_exists(jira_identity)');
  });

  test('surfaces an actionable error when the generated code collides', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Item: {
          jira_cloud_id: 'cloud-123',
          site_url: 'https://acme.atlassian.net',
          oauth_secret_arn: 'arn:jira-oauth',
          status: 'active',
        },
      })
      .mockResolvedValueOnce({}) // existing-link lookup: not linked
      .mockRejectedValueOnce(Object.assign(new Error('conditional check failed'), {
        name: 'ConditionalCheckFailedException',
      }));
    smSend.mockResolvedValueOnce({
      SecretString: JSON.stringify(sampleToken({
        cloud_id: 'cloud-123',
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })),
    });
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ accountId: 'acct-1', displayName: 'Maya K', active: true, accountType: 'atlassian' }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(runInvite(['cloud-123', 'acct-1'])).rejects.toThrow(/collided with an existing invite/);
  });

  test('fails with an actionable error when the OAuth secret is malformed JSON', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: {
        jira_cloud_id: 'cloud-123',
        site_url: 'https://acme.atlassian.net',
        oauth_secret_arn: 'arn:jira-oauth',
        status: 'active',
      },
    });
    smSend.mockResolvedValueOnce({ SecretString: '{not-json' });

    await expect(runInvite(['cloud-123', 'maya@example.test'])).rejects.toThrow(/is not valid JSON/);

    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  test('fails when the registry row is missing oauth_secret_arn', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: {
        jira_cloud_id: 'cloud-123',
        site_url: 'https://acme.atlassian.net',
        status: 'active',
      },
    });

    await expect(runInvite(['cloud-123', 'maya@example.test'])).rejects.toThrow(/missing oauth_secret_arn/);

    expect(smSend).not.toHaveBeenCalled();
  });

  test('throws a clear error when required stack outputs are missing (not deployed)', async () => {
    cfnSend.mockReset().mockResolvedValue({ Stacks: [{ Outputs: [] }] });

    await expect(runInvite(['cloud-123', 'maya@example.test']))
      .rejects.toThrow(/missing outputs .*JiraWorkspaceRegistryTableName.*JiraUserMappingTableName/s);

    expect(ddbSend).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });
});

describe('jira setup action', () => {
  let loadConfigSpy: jest.SpiedFunction<typeof config.loadConfig>;

  beforeEach(() => {
    ddbSend.mockReset();
    smSend.mockReset();
    promptSecretMock.mockReset();
    awaitOauthCallbackMock.mockReset();
    execFileMock.mockReset();
    cfnSend.mockReset();
    loadConfigSpy = jest.spyOn(config, 'loadConfig').mockReturnValue({ region: 'us-west-2' } as ReturnType<typeof config.loadConfig>);
  });

  afterEach(() => loadConfigSpy.mockRestore());

  test('throws a clear error when required stack outputs are missing (not deployed)', async () => {
    // No outputs → findStackOutput returns null for both → setup aborts early.
    cfnSend.mockResolvedValue({ Stacks: [{ Outputs: [] }] });
    const program = makeJiraCommand();
    program.exitOverride();
    await expect(
      program.parseAsync(['node', 'bgagent', 'setup']),
    ).rejects.toThrow(/missing outputs .*JiraWorkspaceRegistryTableName.*JiraWebhookSecretArn/s);
  });

  test.each([
    ['a first install', []],
    ['a same-tenant setup rerun', [{ jira_cloud_id: 'cloud-123', status: 'active' }]],
  ])('completes OAuth setup and synchronizes webhook secrets for %s', async (_case, activeTenants) => {
    cfnSend.mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'RegTable' },
          { OutputKey: 'JiraWebhookSecretArn', OutputValue: 'arn:webhook' },
        ],
      }],
    });
    loadConfigSpy.mockReturnValue({
      region: 'us-west-2',
      api_url: 'https://api.example.test/v1/',
    } as ReturnType<typeof config.loadConfig>);
    const credsSpy = jest.spyOn(config, 'loadCredentials').mockReturnValue({
      id_token: fakeIdToken('cognito-sub-123'),
    } as ReturnType<typeof config.loadCredentials>);
    const logSpy = jest.spyOn(console, 'log').mockImplementation();
    const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const fetchSpy = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read:jira-work write:jira-work read:jira-user',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: 'cloud-123',
        name: 'Acme',
        url: 'https://acme.atlassian.net',
        scopes: ['read:jira-work'],
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    let completeOauth!: (value: {
      kind: 'direct-oauth';
      code: string;
      state: string;
    }) => void;
    awaitOauthCallbackMock.mockReturnValueOnce(new Promise((resolve) => {
      completeOauth = resolve;
    }));
    execFileMock.mockImplementationOnce(
      (_command: string, args: string[], callback: (err: Error | null) => void) => {
        const state = new URL(args[0]).searchParams.get('state');
        completeOauth({ kind: 'direct-oauth', code: 'auth-code', state: state! });
        callback(null);
      },
    );
    promptSecretMock.mockResolvedValueOnce('client-secret').mockResolvedValueOnce('new-signing-secret');
    ddbSend.mockImplementation((command: unknown) => {
      if (command instanceof ScanCommand) {
        return Promise.resolve({
          Items: activeTenants,
        });
      }
      return Promise.resolve({});
    });
    smSend
      .mockResolvedValueOnce({ ARN: 'arn:jira-oauth' })
      .mockResolvedValueOnce({
        SecretString: JSON.stringify(sampleToken({
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          cloud_id: 'cloud-123',
        })),
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    try {
      const program = makeJiraCommand();
      await program.parseAsync([
        'node',
        'bgagent',
        'setup',
        '--client-id',
        'client-id',
      ]);

      expect(promptSecretMock.mock.calls).toEqual([['Atlassian Client Secret: '], ['Webhook signing secret: ']]);
      expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(ScanCommand);
      expect(ddbSend.mock.calls[1][0]).toBeInstanceOf(UpdateCommand);
      expect(smSend.mock.calls[0][0]).toBeInstanceOf(CreateSecretCommand);
      // The bundle holds the Client Secret typed at the prompt.
      expect(JSON.parse((smSend.mock.calls[0][0] as CreateSecretCommand).input.SecretString as string))
        .toMatchObject({ client_id: 'client-id', client_secret: 'client-secret' });
      expect(smSend.mock.calls[1][0]).toBeInstanceOf(GetSecretValueCommand);

      const tenantWrite = smSend.mock.calls[2][0] as PutSecretValueCommand;
      expect(tenantWrite.input.SecretId).toBe('arn:jira-oauth');
      expect(JSON.parse(tenantWrite.input.SecretString as string)).toMatchObject({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        webhook_signing_secret: 'new-signing-secret',
      });
      const stackWideWrite = smSend.mock.calls[3][0] as PutSecretValueCommand;
      expect(stackWideWrite.input).toEqual({
        SecretId: 'arn:webhook',
        SecretString: 'new-signing-secret',
      });
    } finally {
      credsSpy.mockRestore();
      logSpy.mockRestore();
      writeSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  test('refuses a second active tenant before writing OAuth or registry state', async () => {
    cfnSend.mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'RegTable' },
          { OutputKey: 'JiraWebhookSecretArn', OutputValue: 'arn:webhook' },
        ],
      }],
    });
    const credsSpy = jest.spyOn(config, 'loadCredentials').mockReturnValue({
      id_token: fakeIdToken('cognito-sub-123'),
    } as ReturnType<typeof config.loadCredentials>);
    const logSpy = jest.spyOn(console, 'log').mockImplementation();
    const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const fetchSpy = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read:jira-work write:jira-work read:jira-user',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: 'cloud-123',
        name: 'Acme',
        url: 'https://acme.atlassian.net',
        scopes: ['read:jira-work'],
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    let completeOauth!: (value: {
      kind: 'direct-oauth';
      code: string;
      state: string;
    }) => void;
    awaitOauthCallbackMock.mockReturnValueOnce(new Promise((resolve) => {
      completeOauth = resolve;
    }));
    execFileMock.mockImplementationOnce(
      (_command: string, args: string[], callback: (err: Error | null) => void) => {
        const state = new URL(args[0]).searchParams.get('state');
        completeOauth({ kind: 'direct-oauth', code: 'auth-code', state: state! });
        callback(null);
      },
    );
    ddbSend.mockResolvedValueOnce({
      Items: [{ jira_cloud_id: 'cloud-456', status: 'active' }],
    });
    promptSecretMock.mockResolvedValueOnce('client-secret');

    try {
      const program = makeJiraCommand();
      await expect(program.parseAsync([
        'node',
        'bgagent',
        'setup',
        '--client-id',
        'client-id',
      ])).rejects.toThrow(/multiple tenant secrets/);

      expect(ddbSend).toHaveBeenCalledTimes(1);
      expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(ScanCommand);
      expect(
        ddbSend.mock.calls.some(([command]) => command instanceof UpdateCommand),
      ).toBe(false);
      expect(smSend).not.toHaveBeenCalled();
      // The Client Secret alone: the run ends before it asks for the signing secret.
      expect(promptSecretMock.mock.calls).toEqual([['Atlassian Client Secret: ']]);
    } finally {
      credsSpy.mockRestore();
      logSpy.mockRestore();
      writeSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  test('aborts on OAuth state mismatch after generating PKCE/state (covers randomState)', async () => {
    cfnSend.mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'RegTable' },
          { OutputKey: 'JiraWebhookSecretArn', OutputValue: 'arn:webhook' },
        ],
      }],
    });
    const payload = Buffer.from(JSON.stringify({ sub: 'cognito-sub-123' })).toString('base64url');
    const credsSpy = jest.spyOn(config, 'loadCredentials').mockReturnValue({
      id_token: `header.${payload}.sig`,
    } as ReturnType<typeof config.loadCredentials>);
    const logSpy = jest.spyOn(console, 'log').mockImplementation();
    const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    execFileMock.mockImplementation((_c: string, _a: string[], cb: (e: Error | null) => void) => cb(null));
    // Callback returns a direct-oauth result with a state that can't match the
    // freshly generated one → setup throws right after randomState()/PKCE.
    awaitOauthCallbackMock.mockResolvedValue({ kind: 'direct-oauth', code: 'auth-code', state: 'definitely-not-the-state' });
    promptSecretMock.mockResolvedValueOnce('csecret');
    try {
      const program = makeJiraCommand();
      await expect(
        program.parseAsync(['node', 'bgagent', 'setup', '--client-id', 'cid', '--no-browser']),
      ).rejects.toThrow(/OAuth state mismatch/);
    } finally {
      credsSpy.mockRestore();
      logSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });

  test('fails fast when the caller is not authenticated (no id_token)', async () => {
    cfnSend.mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'RegTable' },
          { OutputKey: 'JiraWebhookSecretArn', OutputValue: 'arn:webhook' },
        ],
      }],
    });
    const credsSpy = jest.spyOn(config, 'loadCredentials').mockReturnValue(null);
    try {
      const program = makeJiraCommand();
      await expect(program.parseAsync(['node', 'bgagent', 'setup'])).rejects.toThrow(/Not authenticated/);
    } finally {
      credsSpy.mockRestore();
    }
  });

  test('fails with a clear error when the cached id_token is malformed (cognitoSubFromSession branch)', async () => {
    cfnSend.mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'RegTable' },
          { OutputKey: 'JiraWebhookSecretArn', OutputValue: 'arn:webhook' },
        ],
      }],
    });
    // id_token present but not a 3-segment JWT → cognitoSubFromSession throws.
    const credsSpy = jest.spyOn(config, 'loadCredentials').mockReturnValue({
      id_token: 'not-a-jwt',
    } as ReturnType<typeof config.loadCredentials>);
    try {
      const program = makeJiraCommand();
      await expect(program.parseAsync(['node', 'bgagent', 'setup'])).rejects.toThrow(
        'Credentials file is corrupt. Run `bgagent login` to re-authenticate.',
      );
    } finally {
      credsSpy.mockRestore();
    }
  });

  test('resolves caller identity then prompts for the Client ID (covers cognitoSubFromSession + promptSecret)', async () => {
    // Outputs present so setup proceeds past the deploy gate.
    cfnSend.mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'RegTable' },
          { OutputKey: 'JiraWebhookSecretArn', OutputValue: 'arn:webhook' },
        ],
      }],
    });
    // A well-formed id_token with a `sub` claim so cognitoSubFromSession succeeds.
    const payload = Buffer.from(JSON.stringify({ sub: 'cognito-sub-123' })).toString('base64url');
    const credsSpy = jest.spyOn(config, 'loadCredentials').mockReturnValue({
      id_token: `header.${payload}.sig`,
    } as ReturnType<typeof config.loadCredentials>);
    const logSpy = jest.spyOn(console, 'log').mockImplementation();
    // promptSecret returns '' so setup throws "Client ID is required" right
    // after the prompt (before the OAuth flow).
    promptSecretMock.mockReset().mockResolvedValue('');
    try {
      const program = makeJiraCommand();
      await expect(
        program.parseAsync(['node', 'bgagent', 'setup']),
      ).rejects.toThrow(/Client ID is required/);
    } finally {
      credsSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

describe('jira app-setup action', () => {
  let loadConfigSpy: jest.SpiedFunction<typeof config.loadConfig>;
  let logSpy: jest.SpiedFunction<typeof console.log>;
  let writeSpy: jest.SpiedFunction<typeof process.stdout.write>;

  beforeEach(() => {
    loadConfigSpy = jest.spyOn(config, 'loadConfig').mockReturnValue({
      region: 'us-west-2',
    } as ReturnType<typeof config.loadConfig>);
    logSpy = jest.spyOn(console, 'log').mockImplementation();
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    cfnSend.mockReset().mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraWorkspaceRegistryTableName', OutputValue: 'JiraRegistry' },
        ],
      }],
    });
    ddbSend.mockReset().mockImplementation((command: unknown) => {
      if (command instanceof GetCommand) {
        return {
          Item: {
            jira_cloud_id: 'cloud-123',
            status: 'active',
            oauth_secret_arn: 'arn:jira-oauth',
          },
        };
      }
      return {};
    });
    smSend.mockReset().mockImplementation((command: unknown) => {
      if (command instanceof GetSecretValueCommand) {
        return { SecretString: JSON.stringify(sampleToken()) };
      }
      return {};
    });
    probeJiraAppActorMock.mockReset().mockResolvedValue({
      account_id: 'app-account-1',
      account_type: 'app',
      display_name: 'bgagent',
      site_url: 'https://acme.atlassian.net',
    });
    // What the operator pastes at the masked prompt.
    promptSecretMock.mockReset().mockResolvedValue('s'.repeat(64));
  });

  afterEach(() => {
    loadConfigSpy.mockRestore();
    logSpy.mockRestore();
    writeSpy.mockRestore();
  });

  test('verifies and stores the app actor without replacing the OAuth bundle', async () => {
    const program = makeJiraCommand();
    await program.parseAsync([
      'node',
      'bgagent',
      'app-setup',
      'cloud-123',
      '--proxy-url',
      'https://install.webtrigger.atlassian.app/public/trigger',
    ]);

    expect(promptSecretMock.mock.calls).toEqual([['Forge BGAGENT_PROXY_SECRET: ']]);
    expect(probeJiraAppActorMock).toHaveBeenCalledWith({
      proxyUrl: 'https://install.webtrigger.atlassian.app/public/trigger',
      sharedSecret: 's'.repeat(64),
      cloudId: 'cloud-123',
      siteUrl: 'https://acme.atlassian.net',
    });
    const registryGet = ddbSend.mock.calls
      .map((call) => call[0])
      .find((command) => command instanceof GetCommand) as GetCommand;
    expect(registryGet.input.ConsistentRead).toBe(true);
    const put = smSend.mock.calls
      .map((call) => call[0])
      .find((command) => command instanceof PutSecretValueCommand) as PutSecretValueCommand;
    const stored = JSON.parse(put.input.SecretString!);
    expect(stored).toMatchObject({
      access_token: 'access-xyz',
      app_actor_proxy_url: 'https://install.webtrigger.atlassian.app/public/trigger',
      app_actor_shared_secret: 's'.repeat(64),
      app_actor_account_id: 'app-account-1',
      app_actor_display_name: 'bgagent',
    });
    const update = ddbSend.mock.calls
      .map((call) => call[0])
      .find((command) => command instanceof UpdateCommand) as UpdateCommand;
    expect(update.input.ExpressionAttributeValues).toMatchObject({
      ':identity': 'app',
      ':account': 'app-account-1',
      ':display': 'bgagent',
    });
  });

  test('does not store configuration when the identity probe fails', async () => {
    probeJiraAppActorMock.mockRejectedValueOnce(new Error('not an app'));
    const program = makeJiraCommand();

    await expect(program.parseAsync([
      'node',
      'bgagent',
      'app-setup',
      'cloud-123',
      '--proxy-url',
      'https://install.webtrigger.atlassian.app/public/trigger',
    ])).rejects.toThrow('not an app');

    expect(smSend.mock.calls.some((call) => call[0] instanceof PutSecretValueCommand)).toBe(false);
    expect(ddbSend.mock.calls.some((call) => call[0] instanceof UpdateCommand)).toBe(false);
  });
});

describe('jira setup and app-setup, with a secret given as an option', () => {
  test.each([
    ['setup', '--client-secret', ' ', ['--client-id', 'client-id']],
    ['setup', '--client-secret', '=', ['--client-id', 'client-id']],
    ['app-setup', '--shared-secret', ' ', ['cloud-123', '--proxy-url', 'https://install.webtrigger.atlassian.app/public/trigger']],
    ['app-setup', '--shared-secret', '=', ['cloud-123', '--proxy-url', 'https://install.webtrigger.atlassian.app/public/trigger']],
  ])('`%s %s%s<value>` ends on an error that names the option alone, before it reads, asks or writes anything', async (command, option, separator, argv) => {
    // The secret is asked for at the masked prompt: neither command takes it as an option.
    const jira = makeJiraCommand();
    const written: string[] = [];
    jira.commands.find((c) => c.name() === command)!.exitOverride().configureOutput({ writeErr: (text) => { written.push(text); } });
    const value = 's'.repeat(64);

    await expect(jira.parseAsync(['node', 'bgagent', command, ...argv, ...(separator === '=' ? [`${option}=${value}`] : [option, value])]))
      .rejects.toMatchObject({ code: 'commander.unknownOption' });
    expect(written).toEqual([`error: unknown option '${option}'\n`]);
    for (const call of [cfnSend, ddbSend, smSend, promptSecretMock]) {
      expect(call).not.toHaveBeenCalled();
    }
  });
});

describe('jira map action', () => {
  let loadConfigSpy: jest.SpiedFunction<typeof config.loadConfig>;
  let consoleLogSpy: jest.SpiedFunction<typeof console.log>;
  let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;
  let exitSpy: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    ddbSend.mockReset().mockResolvedValue({});
    loadActiveRepoConfigMock.mockReset().mockResolvedValue({ repo: 'owner/repo', status: 'active' });
    cfnSend.mockReset().mockResolvedValue({
      Stacks: [{
        Outputs: [
          { OutputKey: 'JiraProjectMappingTableName', OutputValue: 'ProjMapTable' },
          { OutputKey: 'RepoTableName', OutputValue: 'RepoTable' },
        ],
      }],
    });
    loadConfigSpy = jest.spyOn(config, 'loadConfig').mockReturnValue({ region: 'us-west-2' } as ReturnType<typeof config.loadConfig>);
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
    // `process.exit` throws so we can assert it was reached without killing Jest.
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
  });

  afterEach(() => {
    loadConfigSpy.mockRestore();
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  async function runMap(args: string[]): Promise<void> {
    const program = makeJiraCommand();
    await program.parseAsync(['node', 'bgagent', 'map', ...args]);
  }

  test('writes an active mapping row with the resolved label on the happy path', async () => {
    await runMap(['cloud-123', 'ENG', '--repo', 'owner/repo', '--label', 'agentme']);
    // One read of the row that the put replaces, then the put.
    expect(ddbSend).toHaveBeenCalledTimes(2);
    expect(ddbSend.mock.calls[0][0].input).toEqual({
      TableName: 'ProjMapTable',
      Key: { jira_project_identity: 'cloud-123#ENG' },
      ConsistentRead: true,
    });
    const putInput = ddbSend.mock.calls[1][0].input;
    expect(putInput.TableName).toBe('ProjMapTable');
    expect(putInput.Item).toMatchObject({
      jira_project_identity: 'cloud-123#ENG',
      cloud_id: 'cloud-123',
      project_key: 'ENG',
      repo: 'owner/repo',
      label_filter: 'agentme',
      status: 'active',
    });
  });

  test('defaults the trigger label to bgagent when --label is omitted', async () => {
    await runMap(['cloud-123', 'ENG', '--repo', 'owner/repo']);
    expect(ddbSend.mock.calls[1][0].input.Item.label_filter).toBe('bgagent');
  });

  test('a second map keeps the first onboarded_at and moves updated_at', async () => {
    // The mapping table, one row of it: a put stores the item, a get returns it.
    let row: Record<string, unknown> | undefined;
    ddbSend.mockImplementation(async (command: unknown) => {
      if (command instanceof PutCommand) {
        row = command.input.Item;
        return {};
      }
      return { Item: row };
    });
    // Only the clock is faked, so that the two runs are a month apart.
    jest.useFakeTimers({
      now: new Date('2026-01-02T03:04:05.000Z'),
      doNotFake: [
        'nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout',
        'setInterval', 'clearInterval', 'hrtime', 'performance',
      ],
    });
    try {
      await runMap(['cloud-123', 'ENG', '--repo', 'owner/repo']);
      expect(row).toMatchObject({
        onboarded_at: '2026-01-02T03:04:05.000Z',
        updated_at: '2026-01-02T03:04:05.000Z',
      });

      jest.setSystemTime(new Date('2026-02-03T04:05:06.000Z'));
      await runMap(['cloud-123', 'ENG', '--repo', 'owner/repo', '--status-on-pr', 'Code Review']);
    } finally {
      jest.useRealTimers();
    }

    expect(row).toMatchObject({
      jira_project_identity: 'cloud-123#ENG',
      status_on_pr: 'Code Review',
      onboarded_at: '2026-01-02T03:04:05.000Z',
      updated_at: '2026-02-03T04:05:06.000Z',
    });
  });

  test('stops with the AWS error, before writing, when the mapping row cannot be read', async () => {
    // Not a reason to take the row for new: the put would date the mapping from today.
    ddbSend.mockRejectedValueOnce(Object.assign(
      new Error('User is not authorized to perform: dynamodb:GetItem'),
      { name: 'AccessDeniedException' },
    ));

    await expect(runMap(['cloud-123', 'ENG', '--repo', 'owner/repo']))
      .rejects.toThrow('not authorized to perform: dynamodb:GetItem');

    expect(ddbSend).toHaveBeenCalledTimes(1);
    expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(GetCommand);
  });

  test('rejects a repository that is not actively onboarded before writing', async () => {
    loadActiveRepoConfigMock.mockRejectedValueOnce(new Error('Repository is not onboarded'));
    await expect(runMap(['cloud-123', 'ENG', '--repo', 'owner/missing']))
      .rejects.toThrow('Repository is not onboarded');
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('rejects an invalid --repo value before writing', async () => {
    await expect(runMap(['cloud-123', 'ENG', '--repo', 'not-a-repo'])).rejects.toThrow('process.exit:1');
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('rejects an invalid project key before writing', async () => {
    await expect(runMap(['cloud-123', 'bad-key', '--repo', 'owner/repo'])).rejects.toThrow('process.exit:1');
    expect(ddbSend).not.toHaveBeenCalled();
  });

  test('exits when the stack output is missing (stack not deployed)', async () => {
    cfnSend.mockResolvedValue({ Stacks: [{ Outputs: [] }] });
    await expect(runMap(['cloud-123', 'ENG', '--repo', 'owner/repo'])).rejects.toThrow('process.exit:1');
    expect(ddbSend).not.toHaveBeenCalled();
  });
});

describe('renderJiraAppTemplate', () => {
  test('uses defaults and includes the three required Jira scopes', () => {
    const out = renderJiraAppTemplate();
    expect(out).toContain('bgagent — ABCA');
    expect(out).toContain('read:jira-work, write:jira-work, read:jira-user');
    expect(out).toContain('Dedicated outbound app identity (Forge)');
    expect(out).toContain('forge-cli-api-token');
    expect(out).toContain('--environment production');
    expect(out).toContain('--stack-name <stack-name>');
    expect(out).toContain('api.asApp().requestJira');
  });

  test('honors developerName / description / callbackUrl overrides', () => {
    const out = renderJiraAppTemplate({
      developerName: 'Acme',
      description: 'custom desc',
      callbackUrl: 'http://localhost:9999/callback',
    });
    expect(out).toContain('bgagent — Acme');
    expect(out).toContain('custom desc');
    expect(out).toContain('http://localhost:9999/callback');
  });
});

describe('upsertOauthSecret', () => {
  const mockSend = jest.fn();
  const mockClient = { send: mockSend } as unknown as Parameters<typeof upsertOauthSecret>[0];

  beforeEach(() => {
    mockSend.mockReset();
  });

  test('creates the secret and returns its ARN on first install', async () => {
    mockSend.mockResolvedValueOnce({ ARN: 'arn:new' });
    const arn = await upsertOauthSecret(mockClient, 'bgagent-jira-oauth-cloud-123', sampleToken(), 'cloud-123');
    expect(arn).toBe('arn:new');
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(CreateSecretCommand);
  });

  test('falls back to PutSecretValue when the secret already exists', async () => {
    mockSend
      .mockRejectedValueOnce(new ResourceExistsException({ message: 'exists', $metadata: {} }))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ ARN: 'arn:existing' });
    const arn = await upsertOauthSecret(mockClient, 'bgagent-jira-oauth-cloud-123', sampleToken(), 'cloud-123');
    expect(arn).toBe('arn:existing');
    expect(mockSend.mock.calls[1][0]).toBeInstanceOf(GetSecretValueCommand);
    expect(mockSend.mock.calls[2][0]).toBeInstanceOf(PutSecretValueCommand);
  });

  test('preserves app actor fields when OAuth setup is re-run', async () => {
    mockSend
      .mockRejectedValueOnce(new ResourceExistsException({ message: 'exists', $metadata: {} }))
      .mockResolvedValueOnce({
        SecretString: JSON.stringify(sampleToken({
          app_actor_proxy_url: 'https://install.webtrigger.atlassian.app/public/trigger',
          app_actor_shared_secret: 's'.repeat(64),
          app_actor_account_id: 'app-account-1',
          app_actor_display_name: 'bgagent',
          app_actor_configured_at: '2026-07-23T00:00:00.000Z',
        })),
      })
      .mockResolvedValueOnce({ ARN: 'arn:existing' });

    await upsertOauthSecret(
      mockClient,
      'bgagent-jira-oauth-cloud-123',
      sampleToken({ access_token: 'new-oauth-token' }),
      'cloud-123',
    );

    const put = mockSend.mock.calls[2][0] as PutSecretValueCommand;
    expect(JSON.parse(put.input.SecretString!)).toMatchObject({
      access_token: 'new-oauth-token',
      app_actor_proxy_url: 'https://install.webtrigger.atlassian.app/public/trigger',
      app_actor_shared_secret: 's'.repeat(64),
      app_actor_account_id: 'app-account-1',
    });
  });

  test('rethrows non-ResourceExists errors', async () => {
    const err = new Error('kms denied');
    err.name = 'AccessDeniedException';
    mockSend.mockRejectedValueOnce(err);
    await expect(
      upsertOauthSecret(mockClient, 'bgagent-jira-oauth-cloud-123', sampleToken(), 'cloud-123'),
    ).rejects.toThrow('kms denied');
  });

  test('throws when CreateSecret returns no ARN', async () => {
    mockSend.mockResolvedValueOnce({});
    await expect(
      upsertOauthSecret(mockClient, 'bgagent-jira-oauth-cloud-123', sampleToken(), 'cloud-123'),
    ).rejects.toThrow(/CreateSecret returned no ARN/);
  });

  test('throws when PutSecretValue (existing-secret path) returns no ARN', async () => {
    mockSend
      .mockRejectedValueOnce(new ResourceExistsException({ message: 'exists', $metadata: {} }))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    await expect(
      upsertOauthSecret(mockClient, 'bgagent-jira-oauth-cloud-123', sampleToken(), 'cloud-123'),
    ).rejects.toThrow(/PutSecretValue returned no ARN/);
  });
});

describe('synchronizeJiraWebhookSecrets', () => {
  const mockSend = jest.fn();
  const mockClient = { send: mockSend } as unknown as Parameters<
    typeof synchronizeJiraWebhookSecrets
  >[0];

  beforeEach(() => {
    mockSend.mockReset();
  });

  test('preserves Forge app actor fields while rotating both signing-secret copies', async () => {
    const stored = sampleToken({
      webhook_signing_secret: 'old-secret',
      app_actor_proxy_url: 'https://install.webtrigger.atlassian.app/public/trigger',
      app_actor_shared_secret: 's'.repeat(64),
      app_actor_account_id: 'app-account-1',
      app_actor_display_name: 'bgagent',
      app_actor_configured_at: '2026-07-23T00:00:00.000Z',
    });
    mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});

    const updated = await synchronizeJiraWebhookSecrets(
      mockClient,
      'arn:tenant',
      'arn:global',
      stored,
      'new-secret',
    );

    expect(updated).toMatchObject({
      webhook_signing_secret: 'new-secret',
      app_actor_proxy_url: stored.app_actor_proxy_url,
      app_actor_shared_secret: stored.app_actor_shared_secret,
      app_actor_account_id: stored.app_actor_account_id,
      app_actor_display_name: stored.app_actor_display_name,
      app_actor_configured_at: stored.app_actor_configured_at,
    });
    const tenantWrite = mockSend.mock.calls[0][0] as PutSecretValueCommand;
    expect(JSON.parse(tenantWrite.input.SecretString as string)).toMatchObject(updated);
  });

  test('rolls the tenant bundle back when the stack-wide write fails', async () => {
    const stored = sampleToken({ webhook_signing_secret: 'old-secret' });
    mockSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('stack-wide write failed'))
      .mockResolvedValueOnce({});

    await expect(synchronizeJiraWebhookSecrets(
      mockClient,
      'arn:tenant',
      'arn:global',
      stored,
      'new-secret',
    )).rejects.toMatchObject({
      name: 'CliError',
      message: expect.stringMatching(
        /restored the tenant bundle.*Both secrets were restored to their prior values.*safely retried/s,
      ),
    });

    expect(mockSend).toHaveBeenCalledTimes(3);
    const rollback = mockSend.mock.calls[2][0] as PutSecretValueCommand;
    expect(rollback.input.SecretId).toBe('arn:tenant');
    expect(JSON.parse(rollback.input.SecretString as string)).toEqual(stored);
  });

  test('reports both failures when updating global and restoring the tenant both fail', async () => {
    mockSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('global failed'))
      .mockRejectedValueOnce(new Error('rollback failed'));

    await expect(synchronizeJiraWebhookSecrets(
      mockClient,
      'arn:tenant',
      'arn:global',
      sampleToken(),
      'new-secret',
    )).rejects.toThrow(/global failed; rollback: rollback failed/);
  });
});
