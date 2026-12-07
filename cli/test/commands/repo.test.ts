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

import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { makeRepoCommand } from '../../src/commands/repo';
import { CliError } from '../../src/errors';
import { PLATFORM_REPO_DEFAULTS } from '../../src/repo-display';
import { listRepoConfigs, parseRepoConfigRow } from '../../src/repo-lookup';
import { offboardRepo, onboardRepo } from '../../src/repo-onboard';
import { getStackOutput, getStackOutputs } from '../../src/stack-outputs';

const ddbSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({ send: ddbSend })),
    },
  };
});

jest.mock('../../src/stack-outputs', () => {
  const actual = jest.requireActual('../../src/stack-outputs');
  const perKey = jest.fn();
  return {
    ...actual,
    getStackOutput: perKey,
    getStackOutputs: jest.fn(async (region: string, stack: string, keys: readonly string[]) => {
      const outputs: Record<string, string | null> = {};
      for (const key of keys) outputs[key] = await perKey(region, stack, key);
      return outputs;
    }),
  };
});
jest.mock('../../src/repo-onboard');

const getStackOutputMock = getStackOutput as jest.Mock;
const getStackOutputsMock = getStackOutputs as jest.Mock;
const onboardRepoMock = onboardRepo as jest.Mock;
const offboardRepoMock = offboardRepo as jest.Mock;

describe('listRepoConfigs', () => {
  beforeEach(() => {
    ddbSend.mockReset();
  });

  test('returns sorted repo rows from RepoTable scan', async () => {
    ddbSend.mockResolvedValueOnce({
      Items: [
        { repo: 'zebra/z', status: 'active' },
        { repo: 'acme/a', status: 'removed' },
      ],
    });

    const repos = await listRepoConfigs('us-east-1', 'RepoTable-dev');
    expect(repos.map((r) => r.repo)).toEqual(['acme/a', 'zebra/z']);
    const scanCmd = ddbSend.mock.calls[0][0] as ScanCommand;
    expect(scanCmd.input.TableName).toBe('RepoTable-dev');
  });

  test('paginates scan results', async () => {
    ddbSend
      .mockResolvedValueOnce({
        Items: [{ repo: 'acme/a', status: 'active' }],
        LastEvaluatedKey: { repo: 'acme/a' },
      })
      .mockResolvedValueOnce({
        Items: [{ repo: 'acme/b', status: 'active' }],
      });

    const repos = await listRepoConfigs('us-east-1', 'RepoTable-dev');
    expect(repos).toHaveLength(2);
    expect(ddbSend).toHaveBeenCalledTimes(2);
  });

  test('leaves out a scanned row it cannot read; its line on stderr names the row, the reason and the command that retires it, and nothing else of the row', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    try {
      ddbSend.mockResolvedValueOnce({
        Items: [
          { repo: 'acme/no-status', build_command: 'make release', cedar_policies: ['forbid (principal, action, resource);'] },
          { repo: 'acme/a', status: 'active' },
        ],
      });

      await expect(listRepoConfigs('us-east-1', 'RepoTable-dev')).resolves.toEqual([
        { repo: 'acme/a', status: 'active' },
      ]);
      expect(warnSpy.mock.calls).toEqual([[
        "⚠ RepoTable row for 'acme/no-status' has unexpected status 'undefined' (expected one of active, removed). "
        + "Skipping it; the API treats this repository as not onboarded. 'bgagent repo offboard acme/no-status' marks the record removed and removes its per-repo settings.",
      ]]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // Without a slash, with two, and with a character that a repository name cannot hold.
  test.each(['acme-typo', 'acme/team/repo', 'acme/my repo'])(
    "the line for a row it leaves out whose key is not of the form owner/repo ('%s') names the table to delete the item from, and no command",
    async (key) => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      try {
        ddbSend.mockResolvedValueOnce({ Items: [{ repo: key, build_command: 'make release' }] });

        await expect(listRepoConfigs('us-east-1', 'RepoTable-dev')).resolves.toEqual([]);
        expect(warnSpy.mock.calls).toEqual([[
          `⚠ RepoTable row for '${key}' has unexpected status 'undefined' (expected one of active, removed). `
          + 'Skipping it; the API treats this repository as not onboarded. '
          + "Its key is not of the form owner/repo, so no bgagent command takes it: delete the item from table 'RepoTable-dev'.",
        ]]);
      } finally {
        warnSpy.mockRestore();
      }
    },
  );
});

describe('repo command JSON output', () => {
  let consoleSpy: jest.SpiedFunction<typeof console.log>;
  const RAW_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:acme-token-AbCdEf';

  beforeEach(() => {
    ddbSend.mockReset();
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    getStackOutputMock.mockReset().mockImplementation(async (_r: string, _s: string, key: string) =>
      key === 'RepoTableName' ? 'RepoTable-dev' : null);
    onboardRepoMock.mockReset();
    offboardRepoMock.mockReset();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  test('repo list --output json renders rows and redacts the per-repo secret ARN', async () => {
    ddbSend.mockResolvedValueOnce({
      Items: [{ repo: 'acme/a', status: 'active', github_token_secret_arn: RAW_ARN }],
    });

    const cmd = makeRepoCommand();
    await cmd.parseAsync(['node', 'test', 'list', '--region', 'us-east-1', '--output', 'json']);

    const out = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(out).not.toContain(RAW_ARN);
    const payload = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(payload.repos[0].repo).toBe('acme/a');
    expect(payload.repos[0].github_token_secret_arn).toContain('****');
  });

  test('repo list text mode prints a header row and the repo', async () => {
    ddbSend.mockResolvedValueOnce({
      Items: [{ repo: 'acme/a', status: 'active', compute_type: 'agentcore' }],
    });

    const cmd = makeRepoCommand();
    await cmd.parseAsync(['node', 'test', 'list', '--region', 'us-east-1']);

    const out = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(out).toContain('REPO');
    expect(out).toContain('acme/a');
    expect(out).toContain('agentcore');
  });

  test('repo show --output json redacts the secret ARN (via display object)', async () => {
    ddbSend.mockResolvedValueOnce({
      Item: { repo: 'acme/a', status: 'active', github_token_secret_arn: RAW_ARN },
    });

    const cmd = makeRepoCommand();
    await cmd.parseAsync(['node', 'test', 'show', 'acme/a', '--region', 'us-east-1', '--output', 'json']);

    const out = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(out).not.toContain(RAW_ARN);
    expect(out).toContain('****');
  });

  test.each(['text', 'json'])('repo show reports an incompatible pin on an exclusive stack in %s', async format => {
    getStackOutputMock.mockImplementation(async (_r: string, _s: string, key: string) => ({
      RepoTableName: 'RepoTable-dev',
      ComputeSubstrate: 'ecs',
      ComputeDeploymentMode: 'exclusive',
    } as Record<string, string>)[key] ?? null);
    ddbSend.mockResolvedValueOnce({
      Item: { repo: 'acme/a', status: 'active', compute_type: 'lambda-microvm' },
    });
    await makeRepoCommand().parseAsync(['node', 'test', 'show', 'acme/a', '--region', 'us-east-1', '--output', format]);
    if (format === 'json') {
      const display = JSON.parse(consoleSpy.mock.calls[0][0] as string);
      expect(display.compute_available).toBe(false);
      expect(display.configuration_error).toContain("deploys only 'ecs'");
      expect(display.compute_deployment).toMatchObject({
        compute_substrate: 'ecs', compute_deployment_mode: 'exclusive', default_compute_type: 'ecs',
      });
    } else {
      const output = consoleSpy.mock.calls.map(call => call[0]).join('\n');
      expect(output).toContain('UNAVAILABLE');
      expect(output).toContain("deploys only 'ecs'");
      expect(output).not.toContain('lambda-microvm uses platform compute');
    }
  });

  test('repo onboard --output json redacts the per-repo secret ARN', async () => {
    onboardRepoMock.mockResolvedValue({
      config: { repo: 'acme/a', status: 'active', github_token_secret_arn: RAW_ARN },
    });

    const cmd = makeRepoCommand();
    await cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a',
      '--region', 'us-east-1', '--token-secret-arn', RAW_ARN, '--output', 'json',
    ]);

    const out = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(out).not.toContain(RAW_ARN);
    const payload = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(payload.repo.github_token_secret_arn).toContain('****');
  });

  test('repo show reads ComputeTypes and inherits a non-AgentCore additive default', async () => {
    getStackOutputMock.mockImplementation(async (_r: string, _s: string, key: string) => ({
      RepoTableName: 'RepoTable-dev',
      ComputeSubstrate: 'ecs,lambda-microvm',
      ComputeTypes: 'ecs,lambda-microvm',
      ComputeDeploymentMode: 'additive',
    } as Record<string, string>)[key] ?? null);
    ddbSend.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active' } });
    await makeRepoCommand().parseAsync(['node', 'test', 'show', 'acme/a', '--region', 'us-east-1', '--output', 'json']);
    const payload = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(payload.effective.compute_type).toBe('ecs');
    expect(payload.compute_available).toBe(true);
    expect(payload.compute_deployment.compute_types).toEqual(['ecs', 'lambda-microvm']);
  });

  test('repo show reports the platform runtime and token from the outputs of the same name', async () => {
    getStackOutputMock.mockImplementation(async (_r: string, _s: string, key: string) => ({
      RepoTableName: 'RepoTable-dev',
      GitHubTokenSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:PlatformToken-AbCdEf',
      RuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/platform',
    } as Record<string, string>)[key] ?? null);
    ddbSend.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active' } });

    await makeRepoCommand().parseAsync(['node', 'test', 'show', 'acme/a', '--region', 'us-east-1', '--output', 'json']);

    const payload = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(payload.effective.runtime_arn).toBe('arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/platform');
    expect(payload.effective.github_token_secret_arn)
      .toBe('arn:aws:secretsmanager:us-east-1:123456789012:secret:****-AbCdEf');
  });

  test.each(['text', 'json'])('repo show reports the default model in the geography the stack grants in %s', async format => {
    getStackOutputMock.mockImplementation(async (_r: string, _s: string, key: string) => ({
      RepoTableName: 'RepoTable-dev',
      BedrockGeoRegion: 'us',
    } as Record<string, string>)[key] ?? null);
    ddbSend.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active' } });
    const deployedDefault = PLATFORM_REPO_DEFAULTS.model_id.replace(/^[^.]+/, 'us');

    await makeRepoCommand().parseAsync(['node', 'test', 'show', 'acme/a', '--region', 'us-east-1', '--output', format]);

    if (format === 'json') {
      const payload = JSON.parse(consoleSpy.mock.calls[0][0] as string);
      expect(payload.effective.model_id).toBe(deployedDefault);
      expect(payload.field_sources.model_id).toBe('platform');
    } else {
      const output = consoleSpy.mock.calls.map(call => call[0]).join('\n');
      expect(output).toContain(`(platform default) ${deployedDefault}`);
      expect(output).not.toContain(PLATFORM_REPO_DEFAULTS.model_id);
    }
  });

  test.each(['text', 'json'])('repo show prints the last change made with the CLI in %s', async format => {
    const change = { by: 'arn:aws:sts::123456789012:assumed-role/Admin/alice', at: '2026-11-28T10:00:00.000Z', set: ['max_turns'], unset: ['model_id'] };
    ddbSend.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active', max_turns: 150, last_cli_change: change } });

    await makeRepoCommand().parseAsync(['node', 'test', 'show', 'acme/a', '--region', 'us-east-1', '--output', format]);

    if (format === 'json') {
      expect(JSON.parse(consoleSpy.mock.calls[0][0] as string).last_cli_change).toEqual(change);
    } else {
      expect(consoleSpy.mock.calls.map(call => call[0])).toContain(
        `last_cli_change              ${change.at} by ${change.by} (repo onboard: set max_turns; unset model_id)`,
      );
    }
  });

  test.each(['show', 'onboard'])('repo %s reads all its stack outputs with one stack read', async action => {
    ddbSend.mockResolvedValueOnce({ Item: { repo: 'acme/a', status: 'active' } });
    onboardRepoMock.mockResolvedValue({ config: { repo: 'acme/a', status: 'active' } });

    await makeRepoCommand().parseAsync(['node', 'test', action, 'acme/a', '--region', 'us-east-1']);

    expect(getStackOutputsMock).toHaveBeenCalledTimes(1);
    // Every per-key answer came from that one batch: no output was read on its own.
    expect(getStackOutputMock).toHaveBeenCalledTimes(getStackOutputsMock.mock.calls[0][2].length);
  });

  test('onboard reads ComputeTypes before writing and refuses an omitted AgentCore backend', async () => {
    // No ComputeSubstrate in this table: the backends are taken from it when ComputeTypes is
    // missing, so with both set the same refusal comes out whether or not ComputeTypes is read.
    getStackOutputMock.mockImplementation(async (_r: string, _s: string, key: string) => ({
      RepoTableName: 'RepoTable-dev',
      ComputeTypes: 'ecs,lambda-microvm',
      ComputeDeploymentMode: 'additive',
    } as Record<string, string>)[key] ?? null);
    await expect(makeRepoCommand().parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'agentcore',
    ])).rejects.toThrow(/deploys only 'ecs, lambda-microvm'/);
    expect(onboardRepoMock).not.toHaveBeenCalled();
  });

  test('onboard --compute-type ecs is REFUSED when the stack has no ECS substrate', async () => {
    // Per-key outputs: RepoTableName present, ComputeSubstrate=agentcore (deployed
    // without --context compute_type=ecs).
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'agentcore' : key === 'RepoTableName' ? 'RepoTable-dev' : null));

    const cmd = makeRepoCommand();
    await expect(cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'ecs',
    ])).rejects.toThrow(/without the ECS substrate|compute_type=ecs/i);
    // Must NOT write the repo row when it would be dead-on-arrival.
    expect(onboardRepoMock).not.toHaveBeenCalled();
  });

  test('onboard --compute-type ecs is ALLOWED when the stack provisioned ECS', async () => {
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'ecs' : key === 'RepoTableName' ? 'RepoTable-dev' : null));
    onboardRepoMock.mockResolvedValue({ config: { repo: 'acme/a', status: 'active', compute_type: 'ecs' } });

    const cmd = makeRepoCommand();
    await cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'ecs',
    ]);
    expect(onboardRepoMock).toHaveBeenCalledWith(
      'us-east-1', 'RepoTable-dev', 'acme/a',
      expect.objectContaining({ set: expect.objectContaining({ compute_type: 'ecs' }) }));
  });

  test('onboard --compute-type ecs proceeds against an OLDER stack lacking ComputeSubstrate (null → unknown)', async () => {
    // Back-compat: pre-output stacks return null for ComputeSubstrate; don't hard-block
    // (the runtime error is the backstop there).
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? null : key === 'RepoTableName' ? 'RepoTable-dev' : null));
    onboardRepoMock.mockResolvedValue({ config: { repo: 'acme/a', status: 'active', compute_type: 'ecs' } });

    const cmd = makeRepoCommand();
    await cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'ecs',
    ]);
    expect(onboardRepoMock).toHaveBeenCalled();
  });

  test('onboard --compute-type agentcore is unaffected by ComputeSubstrate', async () => {
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'agentcore' : key === 'RepoTableName' ? 'RepoTable-dev' : null));
    onboardRepoMock.mockResolvedValue({ config: { repo: 'acme/a', status: 'active', compute_type: 'agentcore' } });

    const cmd = makeRepoCommand();
    await cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'agentcore',
    ]);
    expect(onboardRepoMock).toHaveBeenCalled();
  });

  // --- lambda-microvm substrate gate (parity with the ECS gate above) ---------
  //
  // Before this gate existed, `--compute-type lambda-microvm` only ran the live
  // regional availability probe, so a row could be written against an
  // agentcore-only stack and every task on it would die at session start.

  test('onboard --compute-type lambda-microvm is REFUSED when the stack has no MicroVM substrate', async () => {
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'agentcore' : key === 'RepoTableName' ? 'RepoTable-dev' : null));

    const cmd = makeRepoCommand();
    await expect(cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'lambda-microvm',
    ])).rejects.toThrow(/without the Lambda MicroVMs substrate/i);
    // Must NOT write the repo row when it would be dead-on-arrival...
    expect(onboardRepoMock).not.toHaveBeenCalled();
  });

  test('the substrate gate refuses BEFORE the live availability probe runs', async () => {
    // ORDERING assertion (documented in repo.ts): the substrate gate is cheaper
    // (reuses an already-fetched stack output) and more specific, so it must fire
    // first. `onboardRepo` owns the ListManagedMicrovmImages probe, so "the probe
    // did not run" is exactly "onboardRepo was never called".
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'agentcore' : key === 'RepoTableName' ? 'RepoTable-dev' : null));
    onboardRepoMock.mockReset();

    const cmd = makeRepoCommand();
    await expect(cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'lambda-microvm',
    ])).rejects.toThrow(CliError);
    expect(onboardRepoMock).not.toHaveBeenCalled();
  });

  test('onboard --compute-type lambda-microvm is ALLOWED when the stack provisioned it', async () => {
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'lambda-microvm' : key === 'RepoTableName' ? 'RepoTable-dev' : null));
    onboardRepoMock.mockResolvedValue({
      config: { repo: 'acme/a', status: 'active', compute_type: 'lambda-microvm' },
    });

    const cmd = makeRepoCommand();
    await cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'lambda-microvm',
    ]);
    // ...and the gate must then hand off to onboardRepo, which runs the live
    // regional availability probe as the SECOND layer.
    expect(onboardRepoMock).toHaveBeenCalledWith(
      'us-east-1', 'RepoTable-dev', 'acme/a',
      expect.objectContaining({ set: expect.objectContaining({ compute_type: 'lambda-microvm' }) }));
  });

  test('onboard --compute-type lambda-microvm is REFUSED on an ECS-only stack', async () => {
    // The two optional backends are mutually exclusive today, so an ecs stack is
    // a real (not hypothetical) way to get this wrong.
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'ecs' : key === 'RepoTableName' ? 'RepoTable-dev' : null));

    const cmd = makeRepoCommand();
    await expect(cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'lambda-microvm',
    ])).rejects.toThrow(/ComputeSubstrate=ecs/);
    expect(onboardRepoMock).not.toHaveBeenCalled();
  });

  test('onboard --compute-type lambda-microvm proceeds against an OLDER stack lacking ComputeSubstrate', async () => {
    // Same back-compat posture as the ECS gate: null → "unknown", not "none".
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? null : key === 'RepoTableName' ? 'RepoTable-dev' : null));
    onboardRepoMock.mockResolvedValue({
      config: { repo: 'acme/a', status: 'active', compute_type: 'lambda-microvm' },
    });

    const cmd = makeRepoCommand();
    await cmd.parseAsync([
      'node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1', '--compute-type', 'lambda-microvm',
    ]);
    expect(onboardRepoMock).toHaveBeenCalled();
  });

  test('onboard with NO --compute-type is never gated (inherits/defaults elsewhere)', async () => {
    // The effective compute type may come from the existing row, which the gate
    // cannot see — `onboardRepo` resolves that and runs its own probe.
    getStackOutputMock.mockReset().mockImplementation((_r: string, _s: string, key: string) =>
      Promise.resolve(key === 'ComputeSubstrate' ? 'agentcore' : key === 'RepoTableName' ? 'RepoTable-dev' : null));
    onboardRepoMock.mockResolvedValue({ config: { repo: 'acme/a', status: 'active' } });

    const cmd = makeRepoCommand();
    await cmd.parseAsync(['node', 'test', 'onboard', 'acme/a', '--region', 'us-east-1']);
    expect(onboardRepoMock).toHaveBeenCalled();
  });

  test('repo offboard --output json redacts the per-repo secret ARN', async () => {
    offboardRepoMock.mockResolvedValue({
      repo: 'acme/a',
      status: 'removed',
      github_token_secret_arn: RAW_ARN,
    });

    const cmd = makeRepoCommand();
    await cmd.parseAsync([
      'node', 'test', 'offboard', 'acme/a', '--region', 'us-east-1', '--output', 'json',
    ]);

    const out = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(out).not.toContain(RAW_ARN);
    const payload = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(payload.repo.github_token_secret_arn).toContain('****');
  });
});

describe('parseRepoConfigRow', () => {
  test('accepts a valid row', () => {
    const row = parseRepoConfigRow({ repo: 'acme/a', status: 'active', max_turns: 10 });
    expect(row.repo).toBe('acme/a');
    expect(row.status).toBe('active');
  });

  test('throws on a non-string repo, with an error that prints nothing of the row', () => {
    const parse = () => parseRepoConfigRow({ status: 'active', build_command: 'make release' });
    expect(parse).toThrow(CliError);
    expect(parse).toThrow(/^RepoTable row is missing a string 'repo' key\.$/);
  });

  test('throws on an out-of-union status', () => {
    expect(() => parseRepoConfigRow({ repo: 'acme/a', status: 'paused' }))
      .toThrow(/unexpected status 'paused'/);
  });

  test('throws a CliError that names the row on a status that cannot be converted to text', () => {
    const parse = () => parseRepoConfigRow({ repo: 'acme/a', status: { toString: 'x' } });
    expect(parse).toThrow(CliError);
    expect(parse).toThrow(/'acme\/a'/);
  });
});
