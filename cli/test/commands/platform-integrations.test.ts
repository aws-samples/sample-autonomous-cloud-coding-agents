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

import { makePlatformCommand } from '../../src/commands/platform';
import { tryLoadConfig } from '../../src/config';
import { DEPLOYMENT_STACK_DESCRIPTION } from '../../src/platform-list';

const cfSend = jest.fn();
const claims = new Map<string, string>();
const smCalls: string[] = [];

jest.mock('@aws-sdk/client-cloudformation', () => {
  const actual = jest.requireActual('@aws-sdk/client-cloudformation');
  return { ...actual, CloudFormationClient: jest.fn(() => ({ send: cfSend })) };
});
jest.mock('@aws-sdk/client-secrets-manager', () => {
  const actual = jest.requireActual('@aws-sdk/client-secrets-manager');
  const send = async (command: { constructor: { name: string }; input: Record<string, string> }) => {
    const kind = command.constructor.name;
    smCalls.push(kind);
    if (kind === 'ListSecretsCommand') return { SecretList: [...claims.keys()].map((Name) => ({ Name })) };
    if (kind === 'GetSecretValueCommand') {
      const value = claims.get(command.input.SecretId);
      if (value === undefined) throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
      return { SecretString: value };
    }
    if (kind === 'PutSecretValueCommand') {
      claims.set(command.input.SecretId, command.input.SecretString);
      return {};
    }
    if (kind === 'DeleteSecretCommand') {
      claims.delete(command.input.SecretId);
      return {};
    }
    throw new Error(`unexpected ${kind}`);
  };
  return { ...actual, SecretsManagerClient: jest.fn(() => ({ send })) };
});
jest.mock('../../src/config', () => {
  const actual = jest.requireActual('../../src/config');
  return { ...actual, tryLoadConfig: jest.fn() };
});

const claim = (deployment: string) => JSON.stringify({ deployment, region: 'us-east-1', claimed_at: '2026-12-01T00:00:00Z' });

async function run(...args: string[]): Promise<string> {
  const lines: string[] = [];
  const log = jest.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
  try {
    await makePlatformCommand().parseAsync(['node', 'platform', 'integrations', ...args, '--region', 'us-east-1']);
  } finally {
    log.mockRestore();
  }
  return lines.join('\n');
}

beforeEach(() => {
  claims.clear();
  smCalls.length = 0;
  cfSend.mockReset().mockResolvedValue({
    StackSummaries: ['abca-a', 'abca-b'].map((StackName) => ({
      StackName, StackStatus: 'UPDATE_COMPLETE', TemplateDescription: DEPLOYMENT_STACK_DESCRIPTION, CreationTime: new Date(),
    })),
  });
  (tryLoadConfig as jest.Mock).mockReturnValue(null);
});

describe('platform integrations list', () => {
  test('lists each claimed installation with its owner', async () => {
    claims.set('bgagent-claims/slack/T1', claim('abca-a'));
    claims.set('bgagent-claims/jira/cloud-1', claim('abca-b'));
    const out = await run('list');
    expect(out).toMatch(/jira\s+cloud-1\s+owned by abca-b/);
    expect(out).toMatch(/slack\s+T1\s+owned by abca-a/);
  });

  test('says so when nothing is claimed', async () => {
    expect(await run('list')).toContain('No claimed installations in us-east-1.');
  });
});

describe('platform integrations handoff', () => {
  test('moves the claim from its owner to a live deployment', async () => {
    claims.set('bgagent-claims/slack/T1', claim('abca-a'));
    const out = await run('handoff', 'slack', 'T1', '--from', 'abca-a', '--to', 'abca-b');
    expect(out).toContain('now owned by abca-b');
    expect(JSON.parse(claims.get('bgagent-claims/slack/T1')!).deployment).toBe('abca-b');
  });

  test('refuses when --from is not the owner, and changes nothing', async () => {
    claims.set('bgagent-claims/slack/T1', claim('abca-a'));
    await expect(run('handoff', 'slack', 'T1', '--from', 'abca-x', '--to', 'abca-b')).rejects.toThrow(/owned by 'abca-a'/);
    expect(smCalls).not.toContain('PutSecretValueCommand');
  });

  test('refuses a target that is not a deployment of the Region', async () => {
    claims.set('bgagent-claims/slack/T1', claim('abca-a'));
    await expect(run('handoff', 'slack', 'T1', '--from', 'abca-a', '--to', 'abca-gone')).rejects.toThrow(/No deployment 'abca-gone'/);
    expect(smCalls).toEqual([]);
  });

  test('refuses an unknown provider', async () => {
    await expect(run('handoff', 'teams', 'T1', '--from', 'abca-a', '--to', 'abca-b')).rejects.toThrow(/Unknown provider/);
  });

  test('a retired owner can be handed over by naming it', async () => {
    claims.set('bgagent-claims/jira/cloud-1', claim('abca-retired'));
    await run('handoff', 'jira', 'cloud-1', '--from', 'abca-retired', '--to', 'abca-a');
    expect(JSON.parse(claims.get('bgagent-claims/jira/cloud-1')!).deployment).toBe('abca-a');
  });
});

describe('platform integrations release', () => {
  test('deletes the claim of the named owner', async () => {
    claims.set('bgagent-claims/slack/T1', claim('abca-retired'));
    const out = await run('release', 'slack', 'T1', '--owner', 'abca-retired');
    expect(out).toContain('Any deployment can connect it now');
    expect(claims.has('bgagent-claims/slack/T1')).toBe(false);
  });

  test('leaves the claim of another deployment alone', async () => {
    claims.set('bgagent-claims/slack/T1', claim('abca-a'));
    await expect(run('release', 'slack', 'T1', '--owner', 'abca-b')).rejects.toThrow(/owned by 'abca-a'/);
    expect(claims.has('bgagent-claims/slack/T1')).toBe(true);
    expect(smCalls).not.toContain('DeleteSecretCommand');
  });

  test('says so when there is no claim', async () => {
    expect(await run('release', 'slack', 'T1', '--owner', 'abca-a')).toContain('has no owner');
  });
});
