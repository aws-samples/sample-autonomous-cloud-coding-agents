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

/**
 * Repository keys: the provider a key names, and its AgentCore Memory identity
 * (ADR-030 §1, §6).
 *
 * - A bare `owner/repo` key means github.com.
 * - Every other key is `<provider>:<host>/<path>`, with `<provider>` from the
 *   ADR-014 `VcsProvider` vocabulary and `<host>` already canonical.
 *
 * The agent (`agent/src/repo_key.py`) and CLI (`cli/src/repo-key.ts`) hold the
 * same two functions. All three pass every case in `contracts/repo-keys.json`.
 */

import { createHash } from 'crypto';
import sharedConstants from '../../../../contracts/constants.json';

/** Every provider id a key may name (ADR-014 `VcsProvider`). */
export const GIT_PROVIDER_VOCABULARY: readonly string[] = sharedConstants.git_providers.vocabulary;
/** Providers the platform can run a task against today. */
export const IMPLEMENTED_GIT_PROVIDERS: readonly string[] = sharedConstants.git_providers.implemented;

/** Longest key that can travel as an STS session tag value. */
const MAX_REPO_KEY_LENGTH = 256;

export type RepoKeyErrorReason =
  | 'empty'
  | 'too_long'
  | 'invalid_bare_key'
  | 'invalid_prefixed_key'
  | 'unknown_provider'
  | 'non_canonical_host'
  | 'github_com_must_be_bare'
  | 'invalid_path';

export type RepoKeyResult =
  | { readonly ok: true; readonly provider: string }
  | { readonly ok: false; readonly reason: RepoKeyErrorReason; readonly message: string };

// Same grammar as `isValidRepo`: no segment is only dots.
const BARE_KEY = /^(?!\.+\/)[a-zA-Z0-9._-]+\/(?!\.+$)[a-zA-Z0-9._-]+$/;
const PREFIXED_KEY = /^([^:/]+):([^/]*)\/(.*)$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const PATH_SEGMENT = /^(?!\.+$)[a-zA-Z0-9._-]+$/;
/** The bare form is the only spelling of a github.com repository. */
const GITHUB_COM_HOSTS: ReadonlySet<string> = new Set(['github.com']);

/**
 * AgentCore Memory `CreateEvent` `actorId` pattern, anchored. The service spells
 * the class `[a-zA-Z0-9-_/]`; the dash is moved last so it cannot read as a range.
 * No period is allowed.
 */
export const ACTOR_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_/-]*(?::[a-zA-Z0-9_/-]+)*[a-zA-Z0-9_/-]*$/;
const ACTOR_HASH_HEX_CHARS = 32;
/** A prefixed key's path has at least an owner (or group) and a repository. */
const MIN_PATH_SEGMENTS = 2;

const fail = (reason: RepoKeyErrorReason, message: string): RepoKeyResult => ({ ok: false, reason, message });

/** True when the key carries a `<provider>:` prefix (any prefix, valid or not). */
export function isPrefixedRepoKey(key: string): boolean {
  return key.includes(':');
}

/**
 * The provider id a key names. Hosts are checked, never normalised: a
 * non-canonical host is an error, so a repository has exactly one spelling.
 */
export function providerOfRepoKey(key: string): RepoKeyResult {
  if (!key) return fail('empty', 'repo key is empty');
  if (key.length > MAX_REPO_KEY_LENGTH) {
    return fail('too_long', `repo key is longer than ${MAX_REPO_KEY_LENGTH} characters`);
  }
  if (!isPrefixedRepoKey(key)) {
    return BARE_KEY.test(key)
      ? { ok: true, provider: 'github' }
      : fail('invalid_bare_key', `repo key '${key}' is not of the form 'owner/repo'`);
  }

  const match = PREFIXED_KEY.exec(key);
  if (!match) {
    return fail('invalid_prefixed_key', `repo key '${key}' is not of the form '<provider>:<host>/<path>'`);
  }
  const [, provider, host, path] = match;
  if (!GIT_PROVIDER_VOCABULARY.includes(provider)) {
    return fail('unknown_provider', `repo key '${key}' names unknown provider '${provider}'`);
  }
  if (!host) return fail('non_canonical_host', `repo key '${key}' has an empty host`);
  // Covers upper case, a trailing dot, an empty label, a port and non-ASCII.
  if (host.startsWith('www.') || !host.split('.').every((label) => HOST_LABEL.test(label))) {
    return fail(
      'non_canonical_host',
      `repo key '${key}' has a host that is not canonical (lower-case ASCII, no port, no trailing dot, no 'www.')`,
    );
  }
  if (provider === 'github' && GITHUB_COM_HOSTS.has(host)) {
    return fail('github_com_must_be_bare', `repo key '${key}' names github.com; use the bare 'owner/repo' form`);
  }
  const segments = path.split('/');
  if (segments.length < MIN_PATH_SEGMENTS || !segments.every((segment) => PATH_SEGMENT.test(segment))) {
    return fail('invalid_path', `repo key '${key}' needs a path of at least two non-empty segments`);
  }
  return { ok: true, provider };
}

/** Thrown by `memoryActorId` for a key that names no provider. */
export class RepoKeyError extends Error {
  constructor(readonly reason: RepoKeyErrorReason, message: string) {
    super(message);
    this.name = 'RepoKeyError';
  }
}

/**
 * Map a repo key to a stable AgentCore Memory `actorId`. A key that already
 * matches the pattern maps to itself, so existing memory stays reachable; any
 * other key maps to `<provider>_<first 32 hex chars of SHA-256(key)>`.
 * @throws RepoKeyError when the key names no provider.
 */
export function memoryActorId(key: string): string {
  const result = providerOfRepoKey(key);
  if (!result.ok) throw new RepoKeyError(result.reason, result.message);
  if (ACTOR_ID_PATTERN.test(key)) return key;
  const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, ACTOR_HASH_HEX_CHARS);
  return `${result.provider}_${digest}`;
}

/**
 * Why the orchestrator cannot admit this key, or `undefined` (ADR-030 §9).
 *
 * Until per-repo SCM credentials ship (ADR-030 Phase 2), every key with a
 * provider prefix is rejected, `github:<host>/...` included: the rules that
 * keep the platform GitHub secret off a second host arrive with them.
 */
export function inadmissibleRepoKeyReason(key: string): string | undefined {
  const result = providerOfRepoKey(key);
  if (!result.ok) return result.message;
  if (isPrefixedRepoKey(key)) {
    return `repo key '${key}' has provider prefix '${key.split(':', 1)[0]}'; `
      + 'provider-prefixed keys are not admitted until per-repo SCM credentials ship (ADR-030 Phase 2)';
  }
  if (!IMPLEMENTED_GIT_PROVIDERS.includes(result.provider)) {
    return `repo key '${key}' names provider '${result.provider}', which is not implemented`;
  }
  return undefined;
}
