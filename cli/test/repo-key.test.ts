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
import {
  ACTOR_ID_PATTERN,
  GIT_PROVIDER_VOCABULARY,
  IMPLEMENTED_GIT_PROVIDERS,
  isPrefixedRepoKey,
  memoryActorId,
  providerOfRepoKey,
  RepoKeyError,
} from '../src/repo-key';

interface Case { key: string; note: string; provider?: string; memory_actor_id?: string; error?: string }
const readContract = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'contracts', name), 'utf-8'));
const cases = readContract('repo-keys.json').cases as Case[];
const sharedConstants = readContract('constants.json');

describe('repo key corpus (ADR-030 §9)', () => {
  test.each(cases.map((c) => [c.note, c] as const))('%s', (_note, c) => {
    const result = providerOfRepoKey(c.key);
    if (c.error) {
      expect(result).toMatchObject({ ok: false, reason: c.error });
      expect(() => memoryActorId(c.key)).toThrow(RepoKeyError);
    } else {
      expect(result).toEqual({ ok: true, provider: c.provider });
      expect(memoryActorId(c.key)).toBe(c.memory_actor_id);
    }
  });

  test('every memory_actor_id matches the AgentCore actorId pattern', () => {
    for (const c of cases.filter((x) => x.memory_actor_id)) {
      expect(c.memory_actor_id).toMatch(ACTOR_ID_PATTERN);
    }
  });
});

describe('git provider constants', () => {
  // The CLI holds literal copies; this is its parity check with the contract.
  test('literals match the contract, and implemented is a subset of the vocabulary', () => {
    expect(GIT_PROVIDER_VOCABULARY).toEqual(sharedConstants.git_providers.vocabulary);
    expect(IMPLEMENTED_GIT_PROVIDERS).toEqual(sharedConstants.git_providers.implemented);
    for (const id of IMPLEMENTED_GIT_PROVIDERS) expect(GIT_PROVIDER_VOCABULARY).toContain(id);
    expect(IMPLEMENTED_GIT_PROVIDERS).toEqual(['github']);
  });

  test('isPrefixedRepoKey', () => {
    expect(isPrefixedRepoKey('acme/web')).toBe(false);
    expect(isPrefixedRepoKey('gitlab:gitlab.com/g/p')).toBe(true);
  });
});
