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

import { integrationSecretNamePatterns } from '../../../src/deployment/integration-secrets';
import {
  claimConflictMessage,
  claimIntegration,
  handOffClaim,
  readClaim,
  releaseClaim,
  scopedSecretName,
} from '../../../src/handlers/shared/integration-ownership';

/** An in-memory Secrets Manager: CreateSecret fails on an existing name, as the real one does. */
function fakeSecrets() {
  const store = new Map<string, string>();
  const calls: string[] = [];
  const sm = {
    send: async (command: { constructor: { name: string }; input: Record<string, string> }) => {
      const kind = command.constructor.name;
      calls.push(kind);
      // Yield so that concurrent callers interleave like separate processes.
      await Promise.resolve();
      if (kind === 'CreateSecretCommand') {
        if (store.has(command.input.Name)) throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
        store.set(command.input.Name, command.input.SecretString);
        return {};
      }
      if (kind === 'GetSecretValueCommand') {
        const value = store.get(command.input.SecretId);
        if (value === undefined) throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
        return { SecretString: value };
      }
      if (kind === 'PutSecretValueCommand') {
        store.set(command.input.SecretId, command.input.SecretString);
        return {};
      }
      if (kind === 'DeleteSecretCommand') {
        if (!store.delete(command.input.SecretId)) throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
        return {};
      }
      throw new Error(`unexpected ${kind}`);
    },
  };
  return { sm: sm as never, store, calls };
}

describe('names', () => {
  test('claim and credential secrets live under different prefixes', async () => {
    const { sm, store } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T123', 'abca', 'us-east-1');
    expect([...store.keys()]).toEqual(['bgagent-claims/slack/T123']);
    expect(scopedSecretName('backgroundagent-dev', 'jira', 'cloud-1')).toBe('bgagent/backgroundagent-dev/jira/cloud-1');
  });

  test('the grant pattern of one deployment never matches the secret of another', () => {
    const [scoped] = integrationSecretNamePatterns('abca', 'slack', false);
    expect(scoped).toBe('bgagent/abca/slack/*');
    const pattern = new RegExp(`^${scoped.replace('*', '.*')}$`);
    expect(pattern.test(scopedSecretName('abca', 'slack', 'T1'))).toBe(true);
    expect(pattern.test(scopedSecretName('abca-b', 'slack', 'T1'))).toBe(false);
    expect(pattern.test(scopedSecretName('abca', 'jira', 'T1'))).toBe(false);
  });

  test.each(['a/b', '', 'a b', '../x', 'x*'])('rejects the unsafe segment %j', async (bad) => {
    const { sm } = fakeSecrets();
    await expect(claimIntegration(sm, 'slack', bad, 'abca', 'us-east-1')).rejects.toThrow(/Invalid installation id/);
    expect(() => scopedSecretName(bad, 'slack', 'T1')).toThrow(/Invalid deployment name/);
  });
});

describe('claimIntegration', () => {
  test('the first deployment claims, and a reconnect is its own', async () => {
    const { sm } = fakeSecrets();
    const first = await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1', () => 't0');
    expect(first).toEqual({ status: 'claimed', claim: { deployment: 'abca-a', region: 'us-east-1', claimed_at: 't0' } });
    const again = await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1', () => 't1');
    expect(again.status).toBe('owned');
    expect(again.claim.claimed_at).toBe('t0');
  });

  test('a second deployment is refused and changes nothing', async () => {
    const { sm, store } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    const before = store.get('bgagent-claims/slack/T1');
    const result = await claimIntegration(sm, 'slack', 'T1', 'abca-b', 'us-east-1');
    expect(result.status).toBe('conflict');
    expect(result.claim.deployment).toBe('abca-a');
    expect(store.get('bgagent-claims/slack/T1')).toBe(before);
    expect(claimConflictMessage('slack', 'T1', result.claim)).toMatch(/already connected to deployment 'abca-a' \(us-east-1\)/);
  });

  test('the same name in another Region is another deployment', async () => {
    const { sm } = fakeSecrets();
    await claimIntegration(sm, 'jira', 'cloud', 'abca', 'us-east-1');
    expect((await claimIntegration(sm, 'jira', 'cloud', 'abca', 'eu-west-1')).status).toBe('conflict');
  });

  test('installations of different providers do not collide', async () => {
    const { sm } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'X', 'abca-a', 'us-east-1');
    expect((await claimIntegration(sm, 'jira', 'X', 'abca-b', 'us-east-1')).status).toBe('claimed');
  });

  test('two deployments racing for one installation: exactly one wins', async () => {
    const { sm } = fakeSecrets();
    // Four fixed callers, not input-dependent.
    // eslint-disable-next-line @cdklabs/promiseall-no-unbounded-parallelism
    const results = await Promise.all([
      claimIntegration(sm, 'slack', 'T9', 'abca-a', 'us-east-1'),
      claimIntegration(sm, 'slack', 'T9', 'abca-b', 'us-east-1'),
      claimIntegration(sm, 'slack', 'T9', 'abca-c', 'us-east-1'),
      claimIntegration(sm, 'slack', 'T9', 'abca-d', 'us-east-1'),
    ]);
    expect(results.filter((r) => r.status === 'claimed')).toHaveLength(1);
    const winner = results.find((r) => r.status === 'claimed')!.claim.deployment;
    expect(results.filter((r) => r.status === 'conflict').every((r) => r.claim.deployment === winner)).toBe(true);
    expect(results.filter((r) => r.status === 'conflict')).toHaveLength(3);
  });

  test('other errors are not swallowed', async () => {
    const sm = { send: async () => { throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); } } as never;
    await expect(claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1')).rejects.toThrow('denied');
  });

  test('a claim record that is not valid is reported, not overwritten', async () => {
    const { sm, store } = fakeSecrets();
    store.set('bgagent-claims/slack/T1', 'not json');
    await expect(claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1')).rejects.toThrow(/not a valid claim record/);
    expect(store.get('bgagent-claims/slack/T1')).toBe('not json');
  });
});

describe('readClaim and handOffClaim', () => {
  test('readClaim is null for an unclaimed installation', async () => {
    const { sm } = fakeSecrets();
    expect(await readClaim(sm, 'slack', 'T1')).toBeNull();
  });

  test('a handoff moves the claim only from its current owner', async () => {
    const { sm } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    expect(await handOffClaim(sm, 'slack', 'T1', 'abca-x', 'abca-b', 'us-east-1')).toBeNull();
    expect((await readClaim(sm, 'slack', 'T1'))?.deployment).toBe('abca-a');
    const moved = await handOffClaim(sm, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1', () => 't2');
    expect(moved).toEqual({ deployment: 'abca-b', region: 'us-east-1', claimed_at: 't2' });
    expect((await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1')).status).toBe('conflict');
    expect((await claimIntegration(sm, 'slack', 'T1', 'abca-b', 'us-east-1')).status).toBe('owned');
  });

  test('a handoff of an unclaimed installation does nothing', async () => {
    const { sm, calls } = fakeSecrets();
    expect(await handOffClaim(sm, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1')).toBeNull();
    expect(calls).not.toContain('PutSecretValueCommand');
  });
});

describe('handOffClaim read-back', () => {
  test('a handoff whose claim was replaced meanwhile returns null', async () => {
    const { sm, store } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    // Another operator's handoff lands between our write and our read-back.
    const wrapped = {
      send: async (command: { constructor: { name: string }; input: Record<string, string> }) => {
        const result = await (sm as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
        if (command.constructor.name === 'PutSecretValueCommand') {
          store.set('bgagent-claims/slack/T1', JSON.stringify({ deployment: 'abca-c', region: 'us-east-1', claimed_at: 'other' }));
        }
        return result;
      },
    } as never;
    expect(await handOffClaim(wrapped, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1', () => 't2')).toBeNull();
    expect((await readClaim(sm, 'slack', 'T1'))?.deployment).toBe('abca-c');
  });
});

describe('releaseClaim', () => {
  test('the owner releases, and another deployment can then claim', async () => {
    const { sm } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    expect((await claimIntegration(sm, 'slack', 'T1', 'abca-b', 'us-east-1')).status).toBe('conflict');
    expect(await releaseClaim(sm, 'slack', 'T1', 'abca-a')).toBe('released');
    expect((await claimIntegration(sm, 'slack', 'T1', 'abca-b', 'us-east-1')).status).toBe('claimed');
  });

  test('another deployment cannot release the claim', async () => {
    const { sm, calls } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    expect(await releaseClaim(sm, 'slack', 'T1', 'abca-b')).toBe('not-owner');
    expect(calls).not.toContain('DeleteSecretCommand');
    expect((await readClaim(sm, 'slack', 'T1'))?.deployment).toBe('abca-a');
  });

  test('releasing an unclaimed installation does nothing', async () => {
    const { sm, calls } = fakeSecrets();
    expect(await releaseClaim(sm, 'slack', 'T1', 'abca-a')).toBe('absent');
    expect(calls).not.toContain('DeleteSecretCommand');
  });
});
