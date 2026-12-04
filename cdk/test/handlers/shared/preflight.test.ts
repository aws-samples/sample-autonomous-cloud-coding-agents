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

// --- Mocks (before imports) ---
const mockSmSend = jest.fn();
// Stand-in for the SDK's ResourceNotFoundException so the `instanceof` check in
// resolveGitHubToken (#251) has a real constructor to test against.
class MockResourceNotFoundException extends Error {
  constructor(message = 'Secrets Manager can’t find the specified secret.') {
    super(message);
    this.name = 'ResourceNotFoundException';
  }
}
jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: jest.fn(() => ({ send: mockSmSend })),
  GetSecretValueCommand: jest.fn((input: unknown) => ({ _type: 'GetSecretValue', input })),
  ResourceNotFoundException: MockResourceNotFoundException,
}));

jest.mock('../../../src/handlers/shared/memory', () => ({
  loadMemoryContext: jest.fn(),
}));

import { clearTokenCache } from '../../../src/handlers/shared/context-hydration';
import { classifyError } from '../../../src/handlers/shared/error-classifier';
import {
  PreflightFailureReason,
  runPreflightChecks,
} from '../../../src/handlers/shared/preflight';
import type { BlueprintConfig } from '../../../src/handlers/shared/repo-config';

// Mock global fetch
const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const baseBlueprintConfig: BlueprintConfig = {
  compute_type: 'agentcore',
  runtime_arn: 'arn:aws:bedrock:us-east-1:123456789012:agent-runtime/test',
  github_token_secret_arn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:github-token',
};

/** Successful GET /repos/... with a `permissions` object (preflight parses JSON). */
function githubRepoOk(permissions: { push?: boolean; pull?: boolean } = { push: true }) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ permissions }),
  };
}

/** Successful GET /repos/.../pulls/{n}: an open pull request from a branch of `owner/repo` itself. */
function githubOpenPrOk() {
  return {
    ok: true,
    status: 200,
    json: async () => ({ state: 'open', head: { repo: { full_name: 'owner/repo' } }, base: { repo: { full_name: 'owner/repo' } } }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  clearTokenCache();
  delete process.env.PREFLIGHT_CHECK_RUNTIME;
});

// ---------------------------------------------------------------------------
// runPreflightChecks
// ---------------------------------------------------------------------------

describe('runPreflightChecks', () => {
  test('all checks pass when token configured and both GitHub calls return 200', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(true);
    expect(result.checks).toHaveLength(2);
    expect(result.checks[0].check).toBe('github_reachability');
    expect(result.checks[0].passed).toBe(true);
    expect(result.checks[1].check).toBe('repo_access');
    expect(result.checks[1].passed).toBe(true);
    expect(result.failureReason).toBeUndefined();
  });

  test('skips GitHub checks when no token configured — passes with no fetch/SM calls', async () => {
    const config: BlueprintConfig = {
      ...baseBlueprintConfig,
      github_token_secret_arn: undefined,
    };

    const result = await runPreflightChecks('owner/repo', config);

    expect(result.passed).toBe(true);
    expect(result.checks).toHaveLength(0);
    expect(mockSmSend).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('passes with runtime check enabled (placeholder always passes)', async () => {
    process.env.PREFLIGHT_CHECK_RUNTIME = 'true';
    const config: BlueprintConfig = {
      ...baseBlueprintConfig,
      github_token_secret_arn: undefined,
    };

    const result = await runPreflightChecks('owner/repo', config);

    expect(result.passed).toBe(true);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0].check).toBe('runtime_availability');
    expect(result.checks[0].passed).toBe(true);
  });

  test('fails GITHUB_UNREACHABLE on rate_limit 5xx', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('500');
  });

  test('fails GITHUB_UNREACHABLE on rate_limit 401 (revoked token)', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_revoked' });
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('401');
  });

  test('fails GITHUB_UNREACHABLE on network timeout', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockRejectedValueOnce(new Error('The operation was aborted'))
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('aborted');
  });

  test('fails GITHUB_UNREACHABLE on DNS/network error', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND api.github.com'))
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('ENOTFOUND');
  });

  test('fails REPO_NOT_FOUND_OR_NO_ACCESS on repo 404', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 404 });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.REPO_NOT_FOUND_OR_NO_ACCESS);
    expect(result.failureDetail).toContain('404');
    expect(result.failureDetail).toContain('owner/repo');
  });

  test('fails REPO_NOT_FOUND_OR_NO_ACCESS on repo 403', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '4999' }) });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.REPO_NOT_FOUND_OR_NO_ACCESS);
    expect(result.failureDetail).toContain('403');
  });

  // GitHub answers 403 to a rate-limited token as well, and /rate_limit keeps answering 200.
  test.each([
    ['primary limit: x-ratelimit-remaining is 0', { 'x-ratelimit-remaining': '0' }],
    ['secondary limit: retry-after is present', { 'x-ratelimit-remaining': '4200', 'retry-after': '60' }],
  ])('fails GITHUB_UNREACHABLE on a rate-limited repo 403 (%s)', async (_form, headers) => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 403, headers: new Headers(headers) });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toBe('GitHub API returned HTTP 403 for owner/repo (rate limited)');
  });

  test('reports GITHUB_UNREACHABLE as primary reason when both checks fail', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: false, status: 404 });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.checks).toHaveLength(2);
    const failedChecks = result.checks.filter(c => !c.passed);
    expect(failedChecks).toHaveLength(2);
  });

  test('fails GITHUB_TOKEN_SECRET_UNREADABLE when Secrets Manager is unavailable', async () => {
    mockSmSend.mockRejectedValueOnce(new Error('Service unavailable'));

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    // #251 review fix: an unreadable token secret is a misconfiguration, not
    // GitHub being unreachable — the failureReason now reflects that, and the
    // detail carries the canonical auth_failure reason (raw SM error on .cause).
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_TOKEN_SECRET_UNREADABLE);
    expect(result.failureDetail).toContain('BLOCKED[auth_failure]');
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0].check).toBe('github_token_resolution');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('fails GITHUB_TOKEN_SECRET_MISSING when token secret is empty', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: undefined });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    // #251 review fix: empty/absent secret → missing, distinct from unreachable.
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_TOKEN_SECRET_MISSING);
    expect(result.failureDetail).toContain('BLOCKED[missing_secret]');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('measures durationMs on each check (>= 0)', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    for (const check of result.checks) {
      expect(check.durationMs).toBeGreaterThanOrEqual(0);
      expect(typeof check.durationMs).toBe('number');
    }
  });

  test('skips runtime check when env var not set', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(true);
    const runtimeCheck = result.checks.find(c => c.check === 'runtime_availability');
    expect(runtimeCheck).toBeUndefined();
  });

  test('fails GITHUB_UNREACHABLE on repo 5xx', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 502 });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('502');
    expect(result.failureDetail).toContain('owner/repo');
  });

  test('fails GITHUB_UNREACHABLE on repo network error', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockRejectedValueOnce(new Error('socket hang up'));

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('socket hang up');
  });

  test('handles Promise.allSettled unexpected rejection fail-closed', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    // Both promises reject — inner functions should catch, but test defensive path
    mockFetch
      .mockImplementationOnce(() => { throw new Error('sync throw in reachability'); })
      .mockImplementationOnce(() => { throw new Error('sync throw in repo access'); });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.checks.length).toBeGreaterThanOrEqual(1);
    // At least one check should be failed
    const failedChecks = result.checks.filter(c => !c.passed);
    expect(failedChecks.length).toBeGreaterThanOrEqual(1);
  });

  test('repo-less workflow (requiresRepo=false) short-circuits to passed (#248 Phase 3)', async () => {
    // No repo to pre-flight: returns passed with no checks and no GitHub calls.
    const result = await runPreflightChecks(undefined, baseBlueprintConfig, undefined, false, false);

    expect(result.passed).toBe(true);
    expect(result.checks).toHaveLength(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('repo-bound workflow with no repo fails closed (internal invariant) (#248 Phase 3)', async () => {
    // requiresRepo=true but repo undefined should never happen (admission
    // enforces it); if it does, the guard fails closed and loud, not crash/pass.
    const result = await runPreflightChecks(undefined, baseBlueprintConfig, undefined, false, true);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('invariant');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('passes when prNumber is provided and PR is open', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 }) // reachability
      .mockResolvedValueOnce(githubRepoOk()) // repo access
      .mockResolvedValueOnce(githubOpenPrOk()); // PR

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 42);

    expect(result.passed).toBe(true);
    expect(result.checks).toHaveLength(3);
    expect(result.checks[2].check).toBe('pr_accessible');
    expect(result.checks[2].passed).toBe(true);
  });

  test('fails when PR returns 404', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk())
      .mockResolvedValueOnce({ ok: false, status: 404 });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 42);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.PR_NOT_FOUND_OR_CLOSED);
  });

  test('fails PR_NOT_FOUND_OR_CLOSED when PR returns 403', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk())
      .mockResolvedValueOnce({ ok: false, status: 403 });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 42);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.PR_NOT_FOUND_OR_CLOSED);
  });

  test('fails GITHUB_UNREACHABLE on PR 5xx', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk())
      .mockResolvedValueOnce({ ok: false, status: 502 });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 42);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('502');
    expect(result.failureDetail).toContain('PR #42');
  });

  test('fails when PR is closed', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk())
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ state: 'closed' }) });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 42);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.PR_NOT_FOUND_OR_CLOSED);
  });

  // The agent fetches the branch of the pull request by its name from the task's
  // repository, and an iteration pushes to it there. The branch of a pull request
  // from a fork is in the fork. GET /repos/{repo}/pulls/{n} says so: `head.repo`
  // is another repository than `base.repo`, or null once the fork is deleted.
  test.each([
    ['comes from a fork', { repo: { full_name: 'contributor/repo' } }],
    ['comes from a fork that was deleted since', { repo: null }],
    ['has no head repository in the answer of GitHub', undefined],
  ])('fails PR_FROM_FORK when the pull request %s', async (_what, head) => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk())
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ state: 'open', head, base: { repo: { full_name: 'owner/repo' } } }),
      });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 42);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.PR_FROM_FORK);
    expect(result.failureDetail).toBe(
      'PR #42 in owner/repo comes from another repository (a fork): its branch is not in owner/repo, so it cannot be checked out or pushed to',
    );
    // The error classifier finds the reason in the task's error message.
    expect(classifyError(`Pre-flight check failed: ${result.failureReason} — ${result.failureDetail}`)?.title).toBe('Pull request from a fork');
  });

  test('passes a pull request of the repository itself when the task spells the repository in another letter case', async () => {
    // GitHub answers to any spelling of a name and reports its own: the head is
    // compared with the base of the answer, not with the spelling of the task.
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_test123' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk())
      .mockResolvedValueOnce(githubOpenPrOk());

    const result = await runPreflightChecks('Owner/Repo', baseBlueprintConfig, 42);

    expect(result.passed).toBe(true);
  });

  test('uses per-repo github_token_secret_arn from blueprint config', async () => {
    const perRepoArn = 'arn:aws:secretsmanager:us-east-1:123:secret:per-repo-token';
    const config: BlueprintConfig = {
      ...baseBlueprintConfig,
      github_token_secret_arn: perRepoArn,
    };
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_per_repo' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk());

    const result = await runPreflightChecks('owner/repo', config);

    expect(result.passed).toBe(true);
    const smCall = mockSmSend.mock.calls[0][0];
    expect(smCall.input.SecretId).toBe(perRepoArn);
  });

  test('fails INSUFFICIENT_GITHUB_REPO_PERMISSIONS when token is read-only (GraphQL viewer READ)', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_readonly' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk({ push: false, pull: true }))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { repository: { viewerPermission: 'READ' } } }),
      });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.INSUFFICIENT_GITHUB_REPO_PERMISSIONS);
    expect(result.failureDetail).toMatch(/push|Contents write/i);
  });

  test('passes new_task when REST omits push but GraphQL reports WRITE', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_fine_grained' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk({}))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { repository: { viewerPermission: 'WRITE' } } }),
      });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(true);
    expect(result.checks.filter(c => c.check === 'repo_access' && c.passed)).toHaveLength(1);
  });

  test('fails GITHUB_UNREACHABLE, not a permission failure, when the GraphQL permission lookup times out', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_fine_grained' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk({}))
      .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain('timeout');
  });

  test.each([502, 429])('fails GITHUB_UNREACHABLE when the GraphQL permission lookup answers HTTP %i', async (status) => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_fine_grained' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk({}))
      .mockResolvedValueOnce({ ok: false, status });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_UNREACHABLE);
    expect(result.failureDetail).toContain(`GraphQL API returned HTTP ${status}`);
  });

  test('passes pr_review when token has TRIAGE but not push (GraphQL)', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_triage' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk({ push: false, pull: true }))
      .mockResolvedValueOnce(githubOpenPrOk())
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { repository: { viewerPermission: 'TRIAGE' } } }),
      });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 7, true);

    expect(result.passed).toBe(true);
  });

  test('fails pr_review when viewerPermission is READ-only', async () => {
    mockSmSend.mockResolvedValueOnce({ SecretString: 'ghp_readonly' });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(githubRepoOk({ push: false, pull: true }))
      .mockResolvedValueOnce(githubOpenPrOk())
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { repository: { viewerPermission: 'READ' } } }),
      });

    const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 7, true);

    expect(result.passed).toBe(false);
    expect(result.failureReason).toBe(PreflightFailureReason.INSUFFICIENT_GITHUB_REPO_PERMISSIONS);
  });

  // The token secret that a repository's record names serves the platform's own calls
  // for it. The agent clones and pushes with the platform's token; an AgentCore runtime
  // of the repository's own may hold another, which the platform does not know.
  describe('a repository whose record names a token secret', () => {
    const { github_token_secret_arn: platformSecret, runtime_arn: platformRuntime } = baseBlueprintConfig;
    const ownSecret = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:own-token';
    const ownRuntime = 'arn:aws:bedrock:us-east-1:123456789012:agent-runtime/own';
    const ownSecretConfig: BlueprintConfig = { ...baseBlueprintConfig, github_token_secret_arn: ownSecret };

    /** GitHub as each token sees owner/repo: a token in `reaching` may push to it, any other gets a 404 for it. */
    function githubSeenBy(...reaching: string[]): void {
      mockFetch.mockImplementation(async (url: string, init: { headers: { Authorization: string } }) => {
        if (url.endsWith('/rate_limit')) return { ok: true, status: 200 };
        if (!reaching.includes(init.headers.Authorization)) return { ok: false, status: 404 };
        return url.includes('/pulls/') ? githubOpenPrOk() : githubRepoOk();
      });
    }

    /** The Authorization header of each request to GitHub, by the path it went to. */
    function tokenByPath(): Record<string, string> {
      return Object.fromEntries(mockFetch.mock.calls.map(([url, init]) => [new URL(url).pathname, init.headers.Authorization]));
    }

    beforeEach(() => {
      process.env.GITHUB_TOKEN_SECRET_ARN = platformSecret;
      process.env.RUNTIME_ARN = platformRuntime;
      mockSmSend.mockImplementation(async (command: { input: { SecretId: string } }) => (
        { SecretString: command.input.SecretId === ownSecret ? 'ghp_own' : 'ghp_platform' }
      ));
    });

    afterEach(() => {
      delete process.env.GITHUB_TOKEN_SECRET_ARN;
      delete process.env.RUNTIME_ARN;
      mockSmSend.mockReset();
      mockFetch.mockReset();
    });

    test.each<[string, Partial<BlueprintConfig>]>([
      ['the AgentCore runtime of the platform', {}],
      ['ECS, where a runtime that its record names does not apply', { compute_type: 'ecs', runtime_arn: ownRuntime }],
      ['Lambda MicroVM, where a runtime that its record names does not apply', { compute_type: 'lambda-microvm', runtime_arn: ownRuntime }],
    ])('checks access with the token of the platform and the rest with the token of its record, on %s', async (_where, compute) => {
      githubSeenBy('token ghp_own', 'token ghp_platform');

      const result = await runPreflightChecks('owner/repo', { ...ownSecretConfig, ...compute }, 42);

      expect(result.passed).toBe(true);
      expect(result.checks.map(c => c.detail)).toEqual([undefined, undefined, undefined]);
      expect(tokenByPath()).toEqual({
        '/rate_limit': 'token ghp_own',
        '/repos/owner/repo': 'token ghp_platform',
        '/repos/owner/repo/pulls/42': 'token ghp_own',
      });
    });

    test('fails with a detail that names the token of the platform when only the token of its record reaches it', async () => {
      githubSeenBy('token ghp_own');

      const result = await runPreflightChecks('owner/repo', ownSecretConfig, 42);

      expect(result.passed).toBe(false);
      expect(result.checks.filter(c => !c.passed).map(c => c.check)).toEqual(['repo_access']);
      expect(result.failureReason).toBe(PreflightFailureReason.REPO_NOT_FOUND_OR_NO_ACCESS);
      expect(result.failureDetail).toBe(
        "The platform's GitHub token, which the agent uses, cannot reach or push to owner/repo: GitHub API returned HTTP 404 for owner/repo",
      );
      expect(classifyError(`Pre-flight check failed: ${result.failureReason} — ${result.failureDetail}`)?.title).toBe('Repository not found or inaccessible');
    });

    // What GitHub answers the token of the platform for owner/repo; the token of the record may push.
    test.each<[string, object, string, string, Record<string, string>]>([
      ['is rejected by GitHub', { ok: false, status: 401 }, 'GITHUB_UNREACHABLE', 'GitHub API returned HTTP 401 for owner/repo', {}],
      [
        'may read the repository and not push',
        githubRepoOk({ push: false }),
        'INSUFFICIENT_GITHUB_REPO_PERMISSIONS',
        'Token cannot push to owner/repo.',
        { '/graphql': 'Bearer ghp_platform' },
      ],
    ])('names the token of the platform in the failure when that token %s', async (_what, answer, reason, text, permissionLookup) => {
      mockFetch.mockImplementation(async (url: string, init: { headers: { Authorization: string } }) => {
        if (url.endsWith('/rate_limit')) return { ok: true, status: 200 };
        if (url.endsWith('/graphql')) return { ok: true, status: 200, json: async () => ({ data: { repository: { viewerPermission: 'READ' } } }) };
        if (url.includes('/pulls/')) return githubOpenPrOk();
        return init.headers.Authorization === 'token ghp_platform' ? answer : githubRepoOk();
      });

      const result = await runPreflightChecks('owner/repo', ownSecretConfig, 42);

      expect(result.checks.filter(c => !c.passed).map(c => c.check)).toEqual(['repo_access']);
      expect(result.failureReason).toBe(reason);
      expect(result.failureDetail).toContain(`The platform's GitHub token, which the agent uses, cannot reach or push to owner/repo: ${text}`);
      expect(tokenByPath()).toEqual({
        '/rate_limit': 'token ghp_own',
        '/repos/owner/repo': 'token ghp_platform',
        '/repos/owner/repo/pulls/42': 'token ghp_own',
        ...permissionLookup,
      });
    });

    test('fails GITHUB_TOKEN_SECRET_UNREADABLE, naming the secret, when the secret of the platform cannot be read', async () => {
      mockSmSend.mockImplementation(async (command: { input: { SecretId: string } }) => {
        if (command.input.SecretId !== ownSecret) throw new Error('AccessDeniedException');
        return { SecretString: 'ghp_own' };
      });

      const result = await runPreflightChecks('owner/repo', ownSecretConfig);

      expect(result.passed).toBe(false);
      expect(result.failureReason).toBe(PreflightFailureReason.GITHUB_TOKEN_SECRET_UNREADABLE);
      expect(result.failureDetail).toContain(`(resource: ${platformSecret})`);
      expect(result.checks.map(c => c.check)).toEqual(['github_token_resolution']);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test.each<[string, Partial<BlueprintConfig>, NodeJS.ProcessEnv]>([
      ['on an AgentCore runtime of its own', { runtime_arn: ownRuntime }, {}],
      ['when the platform has no token secret', {}, { GITHUB_TOKEN_SECRET_ARN: '' }],
    ])('reads one secret and sends every check with the token of its record %s', async (_when, compute, env) => {
      Object.assign(process.env, env);
      githubSeenBy('token ghp_own');

      const result = await runPreflightChecks('owner/repo', { ...ownSecretConfig, ...compute }, 42);

      expect(result.passed).toBe(true);
      expect(mockSmSend).toHaveBeenCalledTimes(1);
      expect(tokenByPath()).toEqual({
        '/rate_limit': 'token ghp_own',
        '/repos/owner/repo': 'token ghp_own',
        '/repos/owner/repo/pulls/42': 'token ghp_own',
      });
    });

    test('reads one secret and names no token in a failure when its record names the secret of the platform', async () => {
      githubSeenBy();

      const result = await runPreflightChecks('owner/repo', baseBlueprintConfig, 42);

      expect(mockSmSend).toHaveBeenCalledTimes(1);
      expect(result.failureReason).toBe(PreflightFailureReason.REPO_NOT_FOUND_OR_NO_ACCESS);
      expect(result.failureDetail).toBe('GitHub API returned HTTP 404 for owner/repo');
      expect(tokenByPath()).toEqual({
        '/rate_limit': 'token ghp_platform',
        '/repos/owner/repo': 'token ghp_platform',
        '/repos/owner/repo/pulls/42': 'token ghp_platform',
      });
    });
  });
});
