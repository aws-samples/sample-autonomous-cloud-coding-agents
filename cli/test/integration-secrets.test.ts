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

import { CliError } from '../src/errors';
import { CLAIM_DEPLOYMENT_TAG } from '../src/integration-ownership';
import { claimOrRefuse, findExistingSecretId, secretIdCandidates } from '../src/integration-secrets';

type Command = { constructor: { name: string }; input: Record<string, string> };

/** Secrets Manager double: `existing` maps a secret id to its describe result. */
function fakeSm(existing: Record<string, { DeletedDate?: Date }>, claims: Record<string, string> = {}) {
  const calls: Array<[string, Record<string, string>]> = [];
  return {
    calls,
    send: async (command: Command) => {
      const kind = command.constructor.name;
      calls.push([kind, command.input]);
      const notFound = () => Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
      if (kind === 'DescribeSecretCommand') {
        const hit = existing[command.input.SecretId];
        if (!hit) throw notFound();
        return hit;
      }
      if (kind === 'CreateSecretCommand') {
        if (claims[command.input.Name]) throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
        claims[command.input.Name] = command.input.SecretString;
        return {};
      }
      if (kind === 'GetSecretValueCommand') {
        const value = claims[command.input.SecretId];
        if (!value) throw notFound();
        return { SecretString: value };
      }
      throw new Error(`unexpected ${kind}`);
    },
  };
}

describe('secretIdCandidates', () => {
  test('the deployment-scoped name comes before the legacy one', () => {
    expect(secretIdCandidates('abca-a', 'jira', 'cloud-1', 'bgagent-jira-oauth-cloud-1'))
      .toEqual(['bgagent/abca-a/jira/cloud-1', 'bgagent-jira-oauth-cloud-1']);
  });
});

describe('findExistingSecretId', () => {
  const candidates = ['bgagent/abca-a/linear/acme', 'bgagent-linear-oauth-acme'];

  test('prefers the scoped secret when both exist', async () => {
    const sm = fakeSm({ [candidates[0]]: {}, [candidates[1]]: {} });
    await expect(findExistingSecretId(sm as never, candidates)).resolves.toBe(candidates[0]);
  });

  test('finds a connection made before #1085 under its legacy name', async () => {
    const sm = fakeSm({ [candidates[1]]: {} });
    await expect(findExistingSecretId(sm as never, candidates)).resolves.toBe(candidates[1]);
  });

  test('skips a secret scheduled for deletion', async () => {
    const sm = fakeSm({ [candidates[0]]: { DeletedDate: new Date() }, [candidates[1]]: {} });
    await expect(findExistingSecretId(sm as never, candidates)).resolves.toBe(candidates[1]);
  });

  test('is undefined for a new connection', async () => {
    await expect(findExistingSecretId(fakeSm({}) as never, candidates)).resolves.toBeUndefined();
  });

  test('does not swallow access errors', async () => {
    const sm = { send: async () => { throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); } };
    await expect(findExistingSecretId(sm as never, candidates)).rejects.toThrow('denied');
  });
});

describe('claimOrRefuse', () => {
  test('claims a new installation, then lets its owner reconnect', async () => {
    const sm = fakeSm({});
    await expect(claimOrRefuse(sm as never, 'jira', 'cloud-1', 'abca-a', 'us-east-1')).resolves.toBe(true);
    await expect(claimOrRefuse(sm as never, 'jira', 'cloud-1', 'abca-a', 'us-east-1')).resolves.toBe(false);
  });

  test('a claim made from the CLI carries the owner tag the IAM conditions match on', async () => {
    const sm = fakeSm({});
    await claimOrRefuse(sm as never, 'linear', 'org-1', 'abca-a', 'us-east-1');
    const [, input] = sm.calls.find(([kind]) => kind === 'CreateSecretCommand')!;
    expect((input as unknown as { Tags: unknown }).Tags).toEqual([{ Key: CLAIM_DEPLOYMENT_TAG, Value: 'abca-a' }]);
    expect(CLAIM_DEPLOYMENT_TAG).toBe('bgagent:deployment');
  });

  test('refuses an installation another deployment owns, naming the owner', async () => {
    const claims = { 'bgagent-claims/jira/cloud-1': JSON.stringify({ deployment: 'abca-b', region: 'us-east-1', claimed_at: 't' }) };
    const sm = fakeSm({}, claims);
    const attempt = claimOrRefuse(sm as never, 'jira', 'cloud-1', 'abca-a', 'us-east-1');
    await expect(attempt).rejects.toBeInstanceOf(CliError);
    await expect(claimOrRefuse(sm as never, 'jira', 'cloud-1', 'abca-a', 'us-east-1')).rejects.toThrow(/deployment 'abca-b'/);
    // Only the claim was attempted and read: nothing else was written.
    expect(sm.calls.map(([kind]) => kind).every((kind) => kind === 'CreateSecretCommand' || kind === 'GetSecretValueCommand')).toBe(true);
  });
});
