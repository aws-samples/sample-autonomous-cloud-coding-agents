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
  const tags = new Map<string, Record<string, string>>();
  const sm = {
    send: async (command: { constructor: { name: string }; input: Record<string, string> }) => {
      const kind = command.constructor.name;
      calls.push(kind);
      // Yield so that concurrent callers interleave like separate processes.
      await Promise.resolve();
      if (kind === 'CreateSecretCommand') {
        if (store.has(command.input.Name)) throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
        store.set(command.input.Name, command.input.SecretString);
        tags.set(command.input.Name, Object.fromEntries(((command.input as unknown as { Tags?: Array<{ Key: string; Value: string }> }).Tags ?? []).map((t) => [t.Key, t.Value])));
        return {};
      }
      if (kind === 'GetSecretValueCommand') {
        const value = store.get(command.input.SecretId);
        if (value === undefined) throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
        return { SecretString: value };
      }
      if (kind === 'TagResourceCommand') {
        const current = tags.get(command.input.SecretId) ?? {};
        for (const t of (command.input as unknown as { Tags: Array<{ Key: string; Value: string }> }).Tags) current[t.Key] = t.Value;
        tags.set(command.input.SecretId, current);
        return {};
      }
      if (kind === 'PutSecretValueCommand') {
        if (!store.has(command.input.SecretId)) throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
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
  return { sm: sm as never, store, calls, tags };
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

  test.each(['a.b', 'a@b', 'a+b', 'a=b', 'slug=', 'slug=a/b'])('rejects the id %j that is outside the narrowed character set', async (bad) => {
    const { sm } = fakeSecrets();
    await expect(claimIntegration(sm, 'linear', bad, 'abca', 'us-east-1')).rejects.toThrow(/Invalid installation id/);
  });

  test('accepts Slack, Jira, Linear and slug claim ids', async () => {
    const { sm } = fakeSecrets();
    for (const id of ['T01ABC', '3f1c2d4e-0a1b-4c2d-8e3f-123456789abc', 'my-team_1', 'slug=my-team']) {
      expect((await claimIntegration(sm, 'linear', id, 'abca', 'us-east-1')).status).toBe('claimed');
    }
  });

  test.each(['slack', 'webhook'])('rejects the reserved deployment name %j', (name) => {
    expect(() => scopedSecretName(name, 'jira', 'cloud-1')).toThrow(/overlaps the legacy secret prefix/);
  });

  test.each(['a.b', 'a=b'])('rejects the deployment name %j', (name) => {
    expect(() => scopedSecretName(name, 'jira', 'cloud-1')).toThrow(/Invalid deployment name/);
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
    const first = await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1', () => 't0', () => 'n0');
    expect(first).toEqual({ status: 'claimed', claim: { deployment: 'abca-a', region: 'us-east-1', claimed_at: 't0', nonce: 'n0' } });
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

  test('the claim secret is tagged with the owning deployment', async () => {
    const { sm, tags } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    expect(tags.get('bgagent-claims/slack/T1')).toEqual({ 'bgagent:deployment': 'abca-a' });
  });

  test('a claim that vanishes after the failed create is retried once, then reported', async () => {
    const exists = Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
    const missing = Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
    let creates = 0;
    const sm = {
      send: async (c: { constructor: { name: string } }) => {
        if (c.constructor.name === 'CreateSecretCommand') { creates++; throw exists; }
        throw missing;
      },
    } as never;
    await expect(claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1')).rejects.toThrow(/keeps changing/);
    expect(creates).toBe(2);
  });

  test('a claim that vanishes once is won on the retry', async () => {
    const { sm: inner } = fakeSecrets();
    let first = true;
    const sm = {
      send: async (c: { constructor: { name: string } }) => {
        if (first && c.constructor.name === 'CreateSecretCommand') {
          first = false;
          throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
        }
        return (inner as unknown as { send: (x: unknown) => Promise<unknown> }).send(c);
      },
    } as never;
    expect((await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1')).status).toBe('claimed');
  });

  test('a record written before region and claimed_at existed reads them as unknown', async () => {
    const { sm, store } = fakeSecrets();
    store.set('bgagent-claims/slack/T1', JSON.stringify({ deployment: 'abca-a' }));
    const claim = await readClaim(sm, 'slack', 'T1');
    expect(claim).toEqual({ deployment: 'abca-a', region: undefined, claimed_at: undefined, nonce: undefined });
    expect(claimConflictMessage('slack', 'T1', claim!)).not.toContain('(');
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
    const { sm, tags } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    expect(await handOffClaim(sm, 'slack', 'T1', 'abca-x', 'abca-b', 'us-east-1')).toBe('not-owner');
    expect((await readClaim(sm, 'slack', 'T1'))?.deployment).toBe('abca-a');
    expect(await handOffClaim(sm, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1', () => 't2', () => 'n2')).toBe('moved');
    expect(await readClaim(sm, 'slack', 'T1')).toEqual({ deployment: 'abca-b', region: 'us-east-1', claimed_at: 't2', nonce: 'n2' });
    expect(tags.get('bgagent-claims/slack/T1')).toEqual({ 'bgagent:deployment': 'abca-b' });
    expect((await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1')).status).toBe('conflict');
    expect((await claimIntegration(sm, 'slack', 'T1', 'abca-b', 'us-east-1')).status).toBe('owned');
  });

  test('a handoff of an unclaimed installation does nothing', async () => {
    const { sm, calls } = fakeSecrets();
    expect(await handOffClaim(sm, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1')).toBe('absent');
    expect(calls).not.toContain('PutSecretValueCommand');
  });

  test('two handoffs in the same millisecond are told apart by the nonce', async () => {
    const { sm, store } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    const wrapped = {
      send: async (command: { constructor: { name: string } }) => {
        const result = await (sm as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
        if (command.constructor.name === 'PutSecretValueCommand') {
          store.set('bgagent-claims/slack/T1', JSON.stringify({ deployment: 'abca-b', region: 'us-east-1', claimed_at: 't2', nonce: 'other' }));
        }
        return result;
      },
    } as never;
    expect(await handOffClaim(wrapped, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1', () => 't2', () => 'mine')).toBe('raced');
  });
});

describe('handOffClaim races', () => {
  test('a handoff whose claim was replaced meanwhile is raced and tags nothing', async () => {
    const { sm, store, calls } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    const wrapped = {
      send: async (command: { constructor: { name: string } }) => {
        const result = await (sm as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
        if (command.constructor.name === 'PutSecretValueCommand') {
          store.set('bgagent-claims/slack/T1', JSON.stringify({ deployment: 'abca-c', region: 'us-east-1', claimed_at: 'other', nonce: 'x' }));
        }
        return result;
      },
    } as never;
    expect(await handOffClaim(wrapped, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1', () => 't2')).toBe('raced');
    expect((await readClaim(sm, 'slack', 'T1'))?.deployment).toBe('abca-c');
    expect(calls).not.toContain('TagResourceCommand');
  });

  test('a release and a reclaim between the read and the write is raced when the read-back shows it', async () => {
    const { sm, store } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    let reads = 0;
    const wrapped = {
      send: async (command: { constructor: { name: string } }) => {
        const result = await (sm as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
        if (command.constructor.name === 'GetSecretValueCommand' && ++reads === 1) {
          // After our read: abca-a releases and abca-c reclaims.
          store.set('bgagent-claims/slack/T1', JSON.stringify({ deployment: 'abca-c', region: 'us-east-1', claimed_at: 'c', nonce: 'c' }));
        }
        if (command.constructor.name === 'PutSecretValueCommand') {
          store.set('bgagent-claims/slack/T1', JSON.stringify({ deployment: 'abca-c', region: 'us-east-1', claimed_at: 'c2', nonce: 'c2' }));
        }
        return result;
      },
    } as never;
    expect(await handOffClaim(wrapped, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1')).toBe('raced');
    expect((await readClaim(sm, 'slack', 'T1'))?.deployment).toBe('abca-c');
  });

  test('a claim deleted before the write is absent, not recreated', async () => {
    const { sm, store } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    const wrapped = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'PutSecretValueCommand') store.delete('bgagent-claims/slack/T1');
        return (sm as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
      },
    } as never;
    expect(await handOffClaim(wrapped, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1')).toBe('absent');
    expect(store.has('bgagent-claims/slack/T1')).toBe(false);
  });

  test('other write errors are not swallowed', async () => {
    const { sm } = fakeSecrets();
    await claimIntegration(sm, 'slack', 'T1', 'abca-a', 'us-east-1');
    const wrapped = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'PutSecretValueCommand') throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
        return (sm as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
      },
    } as never;
    await expect(handOffClaim(wrapped, 'slack', 'T1', 'abca-a', 'abca-b', 'us-east-1')).rejects.toThrow('denied');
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
