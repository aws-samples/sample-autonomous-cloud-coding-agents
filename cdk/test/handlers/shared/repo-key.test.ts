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

import sharedConstants from '../../../../contracts/constants.json';
import corpus from '../../../../contracts/repo-keys.json';
import {
  ACTOR_ID_PATTERN,
  inadmissibleRepoKeyReason,
  GIT_PROVIDER_VOCABULARY,
  IMPLEMENTED_GIT_PROVIDERS,
  isPrefixedRepoKey,
  memoryActorId,
  providerOfRepoKey,
  RepoKeyError,
} from '../../../src/handlers/shared/repo-key';

interface Case { key: string; note: string; provider?: string; memory_actor_id?: string; error?: string }
const cases = corpus.cases as Case[];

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
  test('implemented is a subset of the vocabulary', () => {
    expect(GIT_PROVIDER_VOCABULARY).toEqual(sharedConstants.git_providers.vocabulary);
    for (const id of IMPLEMENTED_GIT_PROVIDERS) expect(GIT_PROVIDER_VOCABULARY).toContain(id);
    expect(IMPLEMENTED_GIT_PROVIDERS).toEqual(['github']);
  });

  test('isPrefixedRepoKey', () => {
    expect(isPrefixedRepoKey('acme/web')).toBe(false);
    expect(isPrefixedRepoKey('gitlab:gitlab.com/g/p')).toBe(true);
  });
});

describe('inadmissibleRepoKeyReason (ADR-030 §9, before Phase 2)', () => {
  test('admits a bare GitHub key', () => {
    expect(inadmissibleRepoKeyReason('acme/web')).toBeUndefined();
    expect(inadmissibleRepoKeyReason('acme/site.js')).toBeUndefined();
  });

  test.each(cases.filter((c) => c.provider && c.key.includes(':')).map((c) => [c.key] as const))(
    'rejects every valid prefixed key: %s', (key) => {
      expect(inadmissibleRepoKeyReason(key)).toContain(`provider prefix '${key.split(':')[0]}'`);
    });

  test('rejects an invalid key with the parse message', () => {
    expect(inadmissibleRepoKeyReason('github:github.com/acme/app')).toContain('use the bare');
  });
});
