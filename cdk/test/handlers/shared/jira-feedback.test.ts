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

const resolveJiraOauthTokenMock = jest.fn();
jest.mock('../../../src/handlers/shared/jira-oauth-resolver', () => ({
  resolveJiraOutboundAuth: (...args: unknown[]) => resolveJiraOauthTokenMock(...args),
}));

import {
  buildAdfDocument,
  parseMarkdownBlocks,
  parseMarkdownRuns,
  postIssueComment,
  postIssueCommentAdf,
  reportIssueFailure,
  transitionIssueState,
  updateIssueComment,
  updateIssueCommentAdf,
} from '../../../src/handlers/shared/jira-feedback';

const CTX = { cloudId: 'cloud-uuid-1', registryTableName: 'JiraWorkspaceRegistry' };

// ``fetch`` is the global transport; each test installs its own mock.
const originalFetch = global.fetch;

function mockResponse(status: number, body = '{"id":"10001"}'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({}),
    text: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  resolveJiraOauthTokenMock.mockReset();
  // Default: the resolver hands back a usable token. The `site_url` here is
  // deliberately the raw site host — the helper must NOT use it as the REST
  // base (that audience is api.atlassian.com only). See assertions below.
  resolveJiraOauthTokenMock.mockResolvedValue({
    accessToken: 'jira_oauth_token',
    scope: 'write:jira-work',
    siteUrl: 'https://acme.atlassian.net',
    oauthSecretArn: 'arn:aws:secretsmanager:us-east-1:111:secret:bgagent-jira-oauth-cloud-uuid-1',
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('jira-feedback: postIssueComment', () => {
  test('uses the configured Forge app actor with an HMAC-signed request', async () => {
    resolveJiraOauthTokenMock.mockResolvedValueOnce({
      kind: 'app',
      appActor: {
        proxyUrl: 'https://install.webtrigger.atlassian.app/public/trigger-id',
        sharedSecret: 's'.repeat(64),
      },
      siteUrl: 'https://acme.atlassian.net',
      oauthSecretArn: 'arn:secret:acme',
    });
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(201));
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBe('10001');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://install.webtrigger.atlassian.app/public/trigger-id');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-Bgagent-Signature']).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(headers['X-Bgagent-Timestamp']).toMatch(/^\d+$/);
    expect(JSON.parse(init.body as string)).toMatchObject({
      version: 1,
      operation: 'comment',
      cloud_id: 'cloud-uuid-1',
      issue_key: 'ENG-42',
    });
  });

  test('does not fall back to OAuth when a configured app actor rejects the request', async () => {
    resolveJiraOauthTokenMock.mockResolvedValueOnce({
      kind: 'app',
      appActor: {
        proxyUrl: 'https://install.webtrigger.atlassian.app/public/trigger-id',
        sharedSecret: 's'.repeat(64),
      },
      siteUrl: 'https://acme.atlassian.net',
      oauthSecretArn: 'arn:secret:acme',
    });
    global.fetch = jest.fn().mockResolvedValue(mockResponse(403)) as unknown as typeof fetch;

    await expect(postIssueComment(CTX, 'ENG-42', 'hello')).resolves.toBeNull();
    expect(resolveJiraOauthTokenMock).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('posts to the api.atlassian.com gateway base scoped by cloudId — NOT the site host', async () => {
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(201));
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBe('10001');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];

    // The crux of the bug this test guards: the 3LO token is minted with
    // audience=api.atlassian.com and 401s against `*.atlassian.net`.
    const host = new URL(url as string).host;
    expect(host).toBe('api.atlassian.com');
    expect(url).toBe(
      'https://api.atlassian.com/ex/jira/cloud-uuid-1/rest/api/3/issue/ENG-42/comment',
    );
    expect(url as string).not.toContain('atlassian.net');

    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer jira_oauth_token');
    expect((init as RequestInit).method).toBe('POST');
  });

  test('url-encodes the issue key', async () => {
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(201));
    global.fetch = fetchMock as unknown as typeof fetch;

    await postIssueComment(CTX, 'a/b', 'hi');

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.atlassian.com/ex/jira/cloud-uuid-1/rest/api/3/issue/a%2Fb/comment',
    );
  });

  test('returns false (never throws) when the resolver yields no token', async () => {
    resolveJiraOauthTokenMock.mockResolvedValueOnce(null);
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns false (never throws) when the initial resolve throws an infra error', async () => {
    // The resolver can throw on DDB/SM failure (not just resolve null). The
    // catch in resolveTenantToken must swallow it and no-op.
    resolveJiraOauthTokenMock.mockRejectedValueOnce(new Error('DDB throttle'));
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns false when the forced-refresh resolve throws an infra error after a 401', async () => {
    // First resolve succeeds; the POST 401s; the forced-refresh resolve then
    // throws (SM unavailable). Must swallow and no-op — never throw.
    resolveJiraOauthTokenMock
      .mockResolvedValueOnce({ accessToken: 'stale_token', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockRejectedValueOnce(new Error('SecretsManager unavailable'));
    const fetchMock = jest.fn().mockResolvedValueOnce(mockResponse(401));
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBeNull();
    // Only the first POST happened; the retry never got a token.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolveJiraOauthTokenMock).toHaveBeenCalledTimes(2);
    // The forced-refresh resolve carried forceRefresh: true.
    expect(resolveJiraOauthTokenMock.mock.calls[1][2]).toEqual({ forceRefresh: true });
  });

  test('returns false on a non-auth non-2xx response and does NOT refresh', async () => {
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(500));
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBeNull();
    // 5xx is terminal — no forced-refresh retry, no second POST.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolveJiraOauthTokenMock).toHaveBeenCalledTimes(1);
  });

  test('reportIssueFailure never throws even when fetch rejects', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error('network down')) as unknown as typeof fetch;

    await expect(reportIssueFailure(CTX, 'ENG-42', '❌ nope')).resolves.toBe(false);
  });

  test.each([
    { jira: 'creates the comment', status: 201, body: '{"id":"10001"}', posted: true },
    { jira: 'creates the comment and returns no id', status: 201, body: '{}', posted: true },
    { jira: 'refuses the comment', status: 404, body: '{}', posted: false },
  ])('reportIssueFailure resolves $posted when Jira $jira', async ({ status, body, posted }) => {
    global.fetch = jest.fn().mockResolvedValue(mockResponse(status, body)) as unknown as typeof fetch;

    await expect(reportIssueFailure(CTX, 'ENG-42', '❌ nope')).resolves.toBe(posted);
  });
});

describe('jira-feedback: transitionIssueState', () => {
  test('moves a To Do parent to the configured start status', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({
        ...mockResponse(200),
        text: async () => JSON.stringify({
          fields: {
            status: {
              name: 'To Do',
              statusCategory: { key: 'new' },
            },
          },
          transitions: [
            {
              id: '31',
              hasScreen: false,
              to: {
                name: 'Doing',
                statusCategory: { key: 'indeterminate' },
              },
            },
          ],
        }),
      })
      .mockResolvedValueOnce(mockResponse(204));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(transitionIssueState(
      CTX,
      'ENG-1',
      'started',
      { started: 'Doing' },
    )).resolves.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string))
      .toEqual({ transition: { id: '31' } });
  });

  test('permits the explicit same-category review-to-progress reopen', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({
        ...mockResponse(200),
        text: async () => JSON.stringify({
          fields: {
            status: {
              name: 'In Review',
              statusCategory: { key: 'indeterminate' },
            },
          },
          transitions: [
            {
              id: '11',
              hasScreen: false,
              to: {
                name: 'In Progress',
                statusCategory: { key: 'indeterminate' },
              },
            },
          ],
        }),
      })
      .mockResolvedValueOnce(mockResponse(204));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(transitionIssueState(
      CTX,
      'ENG-1',
      'started',
      {},
      { allowRegression: true },
    )).resolves.toBe(true);
  });

  /** The issue read: a status of the in-progress band and the statuses it can move to. */
  function snapshotResponse(current: string, destinations: Record<string, string>): Response {
    return {
      ...mockResponse(200),
      text: async () => JSON.stringify({
        fields: { status: { name: current, statusCategory: { key: 'indeterminate' } } },
        transitions: Object.entries(destinations).map(([id, name]) => ({
          id,
          hasScreen: false,
          to: { name, statusCategory: { key: name === 'Done' ? 'done' : 'indeterminate' } },
        })),
      }),
    } as Response;
  }

  test('leaves an issue that is already In Review there instead of taking the rework transition', async () => {
    // From In Review the workflow offers In Progress (rework) and Done. The
    // last rung of the review ladder is 'in progress': taking it moves the card back.
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(snapshotResponse('In Review', { 11: 'In Progress', 41: 'Done' }))
      .mockResolvedValue(mockResponse(204));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(transitionIssueState(CTX, 'ENG-7', 'in_review')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the read, no transition
  });

  test('leaves an epic that is already In Progress there when it is re-opened', async () => {
    // 'in progress' is not offered from In Progress, and the category fallback
    // would take the first other status of the band: In Review.
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(snapshotResponse('In Progress', { 21: 'In Review', 41: 'Done' }))
      .mockResolvedValue(mockResponse(204));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(transitionIssueState(CTX, 'ENG-1', 'started', {}, { allowRegression: true }))
      .resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('moves an In Progress issue up the ladder to In Review', async () => {
    // On Hold is offered first; the review status is taken by its name.
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(snapshotResponse('In Progress', { 11: 'On Hold', 21: 'In Review', 41: 'Done' }))
      .mockResolvedValue(mockResponse(204));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(transitionIssueState(CTX, 'ENG-7', 'in_review')).resolves.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string))
      .toEqual({ transition: { id: '21' } });
  });

  test('leaves an In Progress issue there when the board has no review status', async () => {
    // Without a review status the category fallback would take On Hold.
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(snapshotResponse('In Progress', { 31: 'On Hold', 41: 'Done' }))
      .mockResolvedValue(mockResponse(204));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(transitionIssueState(CTX, 'ENG-7', 'in_review')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const jiraStatus = (name: string, key: 'new' | 'indeterminate' | 'done') => ({ name, statusCategory: { key } });
  type JiraStatus = ReturnType<typeof jiraStatus>;

  /**
   * Installs a fetch that answers the issue read as given, then a transition with 204.
   * `snapshotResponse` fixes the categories and the screen flag, which these cases vary.
   */
  function mockIssue(current: JiraStatus, transitions: Array<{ id: string; hasScreen: boolean; to: JiraStatus }>): jest.Mock {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({
        ...mockResponse(200),
        text: async () => JSON.stringify({ fields: { status: current }, transitions }),
      })
      .mockResolvedValue(mockResponse(204));
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  test('leaves an issue where it is when the only transition offered opens a screen', async () => {
    const fetchMock = mockIssue(jiraStatus('To Do', 'new'), [
      { id: '31', hasScreen: true, to: jiraStatus('In Progress', 'indeterminate') },
    ]);

    await expect(transitionIssueState(CTX, 'ENG-1', 'started')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('completes an issue to the status named Done, else to one of the done category, and leaves a completed issue alone', async () => {
    const inProgress = jiraStatus('In Progress', 'indeterminate');
    // Rejected is offered first: the name decides before the category does.
    let fetchMock = mockIssue(inProgress, [
      { id: '91', hasScreen: false, to: jiraStatus('Rejected', 'done') },
      { id: '41', hasScreen: false, to: jiraStatus('Done', 'done') },
    ]);
    await expect(transitionIssueState(CTX, 'ENG-1', 'completed')).resolves.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ transition: { id: '41' } });

    fetchMock = mockIssue(inProgress, [{ id: '51', hasScreen: false, to: jiraStatus('Shipped', 'done') }]);
    await expect(transitionIssueState(CTX, 'ENG-1', 'completed')).resolves.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ transition: { id: '51' } });

    // Shipped is no rung of the name ladder: only its category keeps the issue there.
    fetchMock = mockIssue(jiraStatus('Shipped', 'done'), [{ id: '61', hasScreen: false, to: jiraStatus('Closed', 'done') }]);
    await expect(transitionIssueState(CTX, 'ENG-1', 'completed')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['started', {}],
    ['started', { allowRegression: true }],
    ['in_review', {}],
  ] as const)('never moves a Done issue back (%s, %j)', async (intent, options) => {
    const fetchMock = mockIssue(jiraStatus('Done', 'done'), [
      { id: '11', hasScreen: false, to: jiraStatus('In Progress', 'indeterminate') },
      { id: '21', hasScreen: false, to: jiraStatus('In Review', 'indeterminate') },
    ]);

    await expect(transitionIssueState(CTX, 'ENG-1', intent, {}, options)).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('leaves an In Review issue there on started when no regression is allowed', async () => {
    // From In Review the name ladder would take In Progress: only the missing allowRegression refuses the move.
    const fetchMock = mockIssue(jiraStatus('In Review', 'indeterminate'), [
      { id: '11', hasScreen: false, to: jiraStatus('In Progress', 'indeterminate') },
    ]);

    await expect(transitionIssueState(CTX, 'ENG-1', 'started')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('does not fall back to a status named Blocked', async () => {
    const blocked = { id: '71', hasScreen: false, to: jiraStatus('Blocked', 'indeterminate') };
    // Blocked is offered first, and no offer has a name of the ladder: the category decides.
    let fetchMock = mockIssue(jiraStatus('To Do', 'new'), [
      blocked,
      { id: '21', hasScreen: false, to: jiraStatus('Doing', 'indeterminate') },
    ]);
    await expect(transitionIssueState(CTX, 'ENG-1', 'started')).resolves.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ transition: { id: '21' } });

    fetchMock = mockIssue(jiraStatus('To Do', 'new'), [blocked]);
    await expect(transitionIssueState(CTX, 'ENG-1', 'started')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('jira-feedback: 401 → forced refresh → retry (issue #370)', () => {
  test('refreshes the token and retries once on 401, succeeding the second time', async () => {
    // First resolve hands back a (stale) token; the forced-refresh resolve
    // hands back a different, freshly-minted token.
    resolveJiraOauthTokenMock
      .mockResolvedValueOnce({
        accessToken: 'stale_token',
        scope: 'write:jira-work',
        siteUrl: 'https://acme.atlassian.net',
        oauthSecretArn: 'arn:aws:secretsmanager:us-east-1:111:secret:x',
      })
      .mockResolvedValueOnce({
        accessToken: 'fresh_token',
        scope: 'write:jira-work',
        siteUrl: 'https://acme.atlassian.net',
        oauthSecretArn: 'arn:aws:secretsmanager:us-east-1:111:secret:x',
      });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(mockResponse(401)) // first POST: stale token rejected
      .mockResolvedValueOnce(mockResponse(201)); // retry: fresh token accepted
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBe('10001');
    // Two POSTs, and the second carried the refreshed bearer token.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const secondHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBe('Bearer stale_token');
    expect(secondHeaders.Authorization).toBe('Bearer fresh_token');
    // The forced-refresh resolve must pass forceRefresh: true.
    expect(resolveJiraOauthTokenMock).toHaveBeenCalledTimes(2);
    expect(resolveJiraOauthTokenMock.mock.calls[0][2]).toEqual({ forceRefresh: false });
    expect(resolveJiraOauthTokenMock.mock.calls[1][2]).toEqual({ forceRefresh: true });
  });

  test('also retries on 403 (insufficient-permission style auth rejection)', async () => {
    resolveJiraOauthTokenMock
      .mockResolvedValueOnce({ accessToken: 'stale_token', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce({ accessToken: 'fresh_token', scope: '', siteUrl: '', oauthSecretArn: 'x' });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(mockResponse(403))
      .mockResolvedValueOnce(mockResponse(201));
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBe('10001');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('returns false without a second POST when the refresh yields the same token', async () => {
    // Both resolves return the identical access token (e.g. refresh-token
    // revoked, so the resolver couldn't rotate). Retrying would only 401
    // again, so we skip it.
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(401));
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1); // no retry with an unchanged token
    expect(resolveJiraOauthTokenMock).toHaveBeenCalledTimes(2);
  });

  test('returns false when the forced refresh cannot resolve a token', async () => {
    resolveJiraOauthTokenMock
      .mockResolvedValueOnce({ accessToken: 'stale_token', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce(null); // refresh-token revoked → resolver gives up
    const fetchMock = jest.fn().mockResolvedValueOnce(mockResponse(401));
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('does not retry a second time if the refreshed token is also rejected', async () => {
    resolveJiraOauthTokenMock
      .mockResolvedValueOnce({ accessToken: 'stale_token', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce({ accessToken: 'fresh_token', scope: '', siteUrl: '', oauthSecretArn: 'x' });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(mockResponse(401)) // stale rejected
      .mockResolvedValueOnce(mockResponse(401)); // fresh also rejected → give up
    global.fetch = fetchMock as unknown as typeof fetch;

    const commentId = await postIssueComment(CTX, 'ENG-42', 'hello');

    expect(commentId).toBeNull();
    // Exactly two POSTs — the retry is bounded at one attempt.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(resolveJiraOauthTokenMock).toHaveBeenCalledTimes(2);
  });
});

describe('jira-feedback: buildAdfDocument (multi-paragraph ADF, #573)', () => {
  test('parses generated bold, code, and PR links into ADF marks', () => {
    expect(parseMarkdownRuns(
      '- ✅ **TG-5** — succeeded — [PR](https://github.com/acme/repo/pull/26) `task-1`',
    )).toEqual([
      { text: '- ✅ ' },
      { text: 'TG-5', strong: true },
      { text: ' — succeeded — ' },
      { text: 'PR', href: 'https://github.com/acme/repo/pull/26' },
      { text: ' ' },
      { text: 'task-1', code: true },
    ]);
  });

  test('renders a whole-line italic as emphasis instead of literal underscores', () => {
    // The liveness line of the iteration heartbeat and the footer of the epic panel.
    expect(parseMarkdownRuns('_3m elapsed · running build_')).toEqual([
      { text: '3m elapsed · running build', em: true },
    ]);
    expect(parseMarkdownRuns(
      '_One live panel — updates in place as the epic progresses; no comment stream._',
    )).toEqual([
      { text: 'One live panel — updates in place as the epic progresses; no comment stream.', em: true },
    ]);
  });

  test('keeps a code run inside an italic line free of emphasis (ADF allows code only with a link)', () => {
    expect(parseMarkdownRuns('_3m elapsed · running `mise run build`_')).toEqual([
      { text: '3m elapsed · running ', em: true },
      { text: 'mise run build', code: true },
    ]);
  });

  test('keeps a code run inside a bold run free of the strong mark (ADF allows code only with a link)', () => {
    // A text node that is both code and bold is not valid ADF, and one such
    // node makes the whole comment invalid. The agent's own text writes this.
    expect(parseMarkdownRuns('**Run `npm test` first**')).toEqual([
      { text: 'Run ', strong: true },
      { text: 'npm test', code: true },
      { text: ' first', strong: true },
    ]);
    expect(parseMarkdownRuns('_**`npm test`** fails_')).toEqual([
      { text: 'npm test', code: true },
      { text: ' fails', em: true },
    ]);
  });

  test.each([
    // The agent quotes code outside backticks: an operator, not emphasis.
    'x ** 2 + y ** 2 is the squared distance.',
    'Pass **kwargs and **options through to the constructor.',
    'Call f(**a) and then g(**b).',
    'The delay is 2**(attempt-1) seconds, at most 2**(max-1).',
    // A pair with white space behind it, beside one that has none.
    'Use ** as the power operator, as in 2**n.',
    // A run of asterisks is a masked value, not an empty bold span.
    'Set DB_PASSWORD=******** in .env and restart.',
    'NPM_TOKEN=*** and GH_TOKEN=*** are masked in the log.',
  ])('leaves as typed the asterisk pairs that Markdown does not read as bold: %s', (line) => {
    expect(parseMarkdownRuns(line)).toEqual([{ text: line }]);
  });

  test('keeps bold at both ends of a line, beside punctuation, inside a word and beside another script', () => {
    expect(parseMarkdownRuns('**Note:** the queue (**already**) retries **twice**')).toEqual([
      { text: 'Note:', strong: true },
      { text: ' the queue (' },
      { text: 'already', strong: true },
      { text: ') retries ' },
      { text: 'twice', strong: true },
    ]);
    // Three pairs: the first two are bold, the third has nothing to close it.
    expect(parseMarkdownRuns('**a**b and **c')).toEqual([{ text: 'a', strong: true }, { text: 'b and **c' }]);
    // Inside a word: a word on the outer side of a pair does not make it an operator.
    expect(parseMarkdownRuns('a**b**c')).toEqual([{ text: 'a' }, { text: 'b', strong: true }, { text: 'c' }]);
    // A letter that is not ASCII is not punctuation: a word may follow the pair.
    expect(parseMarkdownRuns('**変更**3件')).toEqual([{ text: '変更', strong: true }, { text: '3件' }]);
  });

  test('leaves underscores that do not wrap the whole line alone', () => {
    expect(parseMarkdownRuns('fix user_id and task_id')).toEqual([{ text: 'fix user_id and task_id' }]);
    expect(parseMarkdownRuns('_private stays as typed')).toEqual([{ text: '_private stays as typed' }]);
    expect(parseMarkdownRuns('__')).toEqual([{ text: '__' }]);
  });

  test('maps each paragraph to an ADF paragraph node, preserving order', () => {
    const doc = buildAdfDocument([
      [{ text: 'header', strong: true }],
      [{ text: 'metrics line' }],
      [{ text: 'task t-1', em: true }],
    ]);
    expect(doc.type).toBe('doc');
    expect(doc.version).toBe(1);
    const content = doc.content as Array<{ type: string; content: Array<Record<string, unknown>> }>;
    expect(content).toHaveLength(3);
    expect(content.every((p) => p.type === 'paragraph')).toBe(true);
    expect(content[1].content[0]).toEqual({ type: 'text', text: 'metrics line' });
  });

  test('emits strong / em marks only when the run flags them', () => {
    const doc = buildAdfDocument([[
      { text: 'bold', strong: true },
      { text: 'italic', em: true },
      { text: 'both', strong: true, em: true },
      { text: 'plain' },
    ]]);
    const runs = (doc.content as Array<{ content: Array<Record<string, unknown>> }>)[0].content;
    expect(runs[0]).toEqual({ type: 'text', text: 'bold', marks: [{ type: 'strong' }] });
    expect(runs[1]).toEqual({ type: 'text', text: 'italic', marks: [{ type: 'em' }] });
    expect(runs[2]).toEqual({ type: 'text', text: 'both', marks: [{ type: 'strong' }, { type: 'em' }] });
    // A plain run carries no marks key at all.
    expect(runs[3]).toEqual({ type: 'text', text: 'plain' });
  });

  test('an empty run list yields an empty paragraph (blank-line spacing)', () => {
    const doc = buildAdfDocument([[]]);
    const content = doc.content as Array<{ type: string; content: unknown[] }>;
    expect(content[0]).toEqual({ type: 'paragraph', content: [] });
  });

  test('an href run emits an ADF link mark (bare URLs are not auto-linked)', () => {
    const doc = buildAdfDocument([[
      { text: 'PR: ' },
      { text: 'https://github.com/o/r/pull/7', href: 'https://github.com/o/r/pull/7' },
    ]]);
    const runs = (doc.content as Array<{ content: Array<Record<string, unknown>> }>)[0].content;
    expect(runs[0]).toEqual({ type: 'text', text: 'PR: ' });
    expect(runs[1]).toEqual({
      type: 'text',
      text: 'https://github.com/o/r/pull/7',
      marks: [{ type: 'link', attrs: { href: 'https://github.com/o/r/pull/7' } }],
    });
  });

  test('href composes with strong/em marks on the same run', () => {
    const doc = buildAdfDocument([[
      { text: 'link', strong: true, href: 'https://x.example/pull/1' },
    ]]);
    const runs = (doc.content as Array<{ content: Array<Record<string, unknown>> }>)[0].content;
    expect(runs[0]).toEqual({
      type: 'text',
      text: 'link',
      marks: [{ type: 'strong' }, { type: 'link', attrs: { href: 'https://x.example/pull/1' } }],
    });
  });

  test('a code block becomes one codeBlock node: its text keeps the line breaks and carries no marks', () => {
    const doc = buildAdfDocument([[{ text: 'Run:' }], { code: 'npm ci\n  npm test' }]);
    expect(doc.content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'Run:' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'npm ci\n  npm test' }] },
    ]);
  });
});

describe('jira-feedback: parseMarkdownBlocks (Markdown the agent wrote)', () => {
  test('turns the lines between two fences into one code block and every other line into a paragraph', () => {
    expect(parseMarkdownBlocks(
      'Run **this**:\r\n```bash\r\nnpm ci\r\n\r\n  npm test\r\n```\r\n\r\nThen `push`.',
    )).toEqual([
      [{ text: 'Run ' }, { text: 'this', strong: true }, { text: ':' }],
      // Inside the block nothing is Markdown, and a blank line stays a line.
      { code: 'npm ci\n\n  npm test' },
      [],
      [{ text: 'Then ' }, { text: 'push', code: true }, { text: '.' }],
    ]);
  });

  test('a fence that never closes runs to the end of the text', () => {
    // The agent's text is cut at a length limit, which can fall inside a block.
    expect(parseMarkdownBlocks('See:\n```\nconst a = 1;\n**not bold**')).toEqual([
      [{ text: 'See:' }],
      { code: 'const a = 1;\n**not bold**' },
    ]);
  });

  test('leaves out a block without text: an ADF text node cannot be empty', () => {
    expect(parseMarkdownBlocks('before\n```\n```\nafter\n```')).toEqual([
      [{ text: 'before' }],
      [{ text: 'after' }],
    ]);
  });

  test('reads a line with more backticks after its fence as inline code, not as a fence', () => {
    // As a fence it would open a block and swallow the rest of the answer.
    expect(parseMarkdownBlocks('```npm test```\nand more')).toEqual([
      [{ text: 'npm test', code: true }],
      [{ text: 'and more' }],
    ]);
  });

  test('leaves a link or an image as typed, also inside bold and in an italic line', () => {
    // parseMarkdownRuns makes Jira links of these: that is for ABCA's own text.
    expect(parseMarkdownBlocks([
      'See [the runbook](https://example.com/runbook) and ![shot](https://example.com/s.png).',
      '**[docs](https://example.com/a)**',
      '_see [docs](https://example.com/a)_',
    ].join('\n'))).toEqual([
      [{ text: 'See [the runbook](https://example.com/runbook) and ![shot](https://example.com/s.png).' }],
      [{ text: '[docs](https://example.com/a)', strong: true }],
      [{ text: 'see [docs](https://example.com/a)', em: true }],
    ]);
  });
});

describe('jira-feedback: postIssueCommentAdf (classified result, #573)', () => {
  const ADF = { type: 'doc', version: 1, content: [] };

  test('returns { ok: true } on 201 and posts the supplied ADF document verbatim', async () => {
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(201));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);

    expect(result).toEqual({ ok: true, commentId: '10001' });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ body: ADF });
  });

  test('classifies 5xx as retryable', async () => {
    global.fetch = jest.fn().mockResolvedValue(mockResponse(503)) as unknown as typeof fetch;
    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);
    expect(result).toEqual({ ok: false, retryable: true });
  });

  test('classifies 429 as retryable', async () => {
    global.fetch = jest.fn().mockResolvedValue(mockResponse(429)) as unknown as typeof fetch;
    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);
    expect(result).toEqual({ ok: false, retryable: true });
  });

  test('classifies a 400 as terminal (non-retryable)', async () => {
    global.fetch = jest.fn().mockResolvedValue(mockResponse(400)) as unknown as typeof fetch;
    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);
    expect(result).toEqual({ ok: false, retryable: false });
  });

  test('classifies a network rejection as retryable', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNRESET')) as unknown as typeof fetch;
    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);
    expect(result).toEqual({ ok: false, retryable: true });
  });

  test('token resolution failure is terminal (never retryable)', async () => {
    resolveJiraOauthTokenMock.mockReset().mockResolvedValueOnce(null);
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);

    expect(result).toEqual({ ok: false, retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('401 → forced refresh → retry succeeds returns { ok: true }', async () => {
    resolveJiraOauthTokenMock
      .mockReset()
      .mockResolvedValueOnce({ accessToken: 'stale', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce({ accessToken: 'fresh', scope: '', siteUrl: '', oauthSecretArn: 'x' });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(mockResponse(401))
      .mockResolvedValueOnce(mockResponse(201));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);

    expect(result).toEqual({ ok: true, commentId: '10001' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a second auth rejection after refresh is terminal', async () => {
    resolveJiraOauthTokenMock
      .mockReset()
      .mockResolvedValueOnce({ accessToken: 'stale', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce({ accessToken: 'fresh', scope: '', siteUrl: '', oauthSecretArn: 'x' });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(mockResponse(401))
      .mockResolvedValueOnce(mockResponse(403));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);

    expect(result).toEqual({ ok: false, retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a transient error on the post-refresh retry stays retryable', async () => {
    resolveJiraOauthTokenMock
      .mockReset()
      .mockResolvedValueOnce({ accessToken: 'stale', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce({ accessToken: 'fresh', scope: '', siteUrl: '', oauthSecretArn: 'x' });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(mockResponse(401))
      .mockResolvedValueOnce(mockResponse(500));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await postIssueCommentAdf(CTX, 'ENG-42', ADF);

    expect(result).toEqual({ ok: false, retryable: true });
  });
});

describe('jira-feedback: updateIssueComment', () => {
  test('updates the requested comment with ADF via OAuth', async () => {
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(updateIssueComment(CTX, 'ENG-42', '10001', 'working')).resolves.toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api.atlassian.com/ex/jira/cloud-uuid-1/rest/api/3/issue/ENG-42/comment/10001',
    );
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({
      body: {
        type: 'doc',
        version: 1,
        content: [{
          type: 'paragraph',
          content: [{ type: 'text', text: 'working' }],
        }],
      },
    });
  });

  test('uses the Forge update_comment operation when app auth is configured', async () => {
    resolveJiraOauthTokenMock.mockResolvedValueOnce({
      kind: 'app',
      appActor: {
        proxyUrl: 'https://install.webtrigger.atlassian.app/public/trigger-id',
        sharedSecret: 's'.repeat(64),
      },
      siteUrl: 'https://acme.atlassian.net',
      oauthSecretArn: 'arn:secret:acme',
    });
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(updateIssueComment(CTX, 'ENG-42', '10001', 'done')).resolves.toBe(true);

    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
      operation: 'update_comment',
      issue_key: 'ENG-42',
      comment_id: '10001',
    });
  });

  test('forces one OAuth refresh on 401 and retries the PUT', async () => {
    resolveJiraOauthTokenMock
      .mockReset()
      .mockResolvedValueOnce({ accessToken: 'stale', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce({ accessToken: 'fresh', scope: '', siteUrl: '', oauthSecretArn: 'x' });
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(mockResponse(401))
      .mockResolvedValueOnce(mockResponse(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(updateIssueComment(CTX, 'ENG-42', '10001', 'done')).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0][1].headers as Record<string, string>).Authorization)
      .toBe('Bearer stale');
    expect((fetchMock.mock.calls[1][1].headers as Record<string, string>).Authorization)
      .toBe('Bearer fresh');
    expect(resolveJiraOauthTokenMock.mock.calls[1][2]).toEqual({ forceRefresh: true });
  });

  test('the retry after a forced refresh is still an update of the same comment', async () => {
    resolveJiraOauthTokenMock
      .mockReset()
      .mockResolvedValueOnce({ accessToken: 'stale', scope: '', siteUrl: '', oauthSecretArn: 'x' })
      .mockResolvedValueOnce({ accessToken: 'fresh', scope: '', siteUrl: '', oauthSecretArn: 'x' });
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(mockResponse(401))
      .mockResolvedValueOnce(mockResponse(200));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(updateIssueCommentAdf(CTX, 'ENG-42', '10001', buildAdfDocument([])))
      .resolves.toEqual({ ok: true });

    const commentUrl = 'https://api.atlassian.com/ex/jira/cloud-uuid-1/rest/api/3/issue/ENG-42/comment/10001';
    expect(fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method])).toEqual([
      [commentUrl, 'PUT'],
      [commentUrl, 'PUT'],
    ]);
  });

  test('an update whose forced refresh returns the same token gives up after one PUT', async () => {
    // The default resolver mock hands back the same token for the forced refresh.
    const fetchMock = jest.fn().mockResolvedValue(mockResponse(401));
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(updateIssueCommentAdf(CTX, 'ENG-42', '10001', buildAdfDocument([])))
      .resolves.toEqual({ ok: false, retryable: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolveJiraOauthTokenMock).toHaveBeenCalledTimes(2);
  });

  test('returns false for a missing comment and never throws on a resolver failure', async () => {
    global.fetch = jest.fn().mockResolvedValue(mockResponse(404)) as unknown as typeof fetch;
    await expect(updateIssueComment(CTX, 'ENG-42', '99999', 'done')).resolves.toBe(false);

    resolveJiraOauthTokenMock.mockReset().mockRejectedValueOnce(new Error('registry down'));
    await expect(updateIssueComment(CTX, 'ENG-42', '10001', 'done')).resolves.toBe(false);
  });

  test('treats a create response without an id as a successful, non-editable post', async () => {
    global.fetch = jest.fn().mockResolvedValue(mockResponse(201, '{}')) as unknown as typeof fetch;
    await expect(postIssueComment(CTX, 'ENG-42', 'hello')).resolves.toBe('');
  });

  test('coerces a numeric Jira comment id to a usable string', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse(201, '{"id":10002}'),
    ) as unknown as typeof fetch;
    await expect(postIssueComment(CTX, 'ENG-42', 'hello')).resolves.toBe('10002');
  });

  test('Forge app comment creation returns its comment id end to end', async () => {
    resolveJiraOauthTokenMock.mockResolvedValueOnce({
      kind: 'app',
      appActor: {
        proxyUrl: 'https://install.webtrigger.atlassian.app/public/trigger-id',
        sharedSecret: 's'.repeat(64),
      },
      siteUrl: 'https://acme.atlassian.net',
      oauthSecretArn: 'arn:secret:acme',
    });
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse(201, '{"id":"10003"}'),
    ) as unknown as typeof fetch;

    await expect(postIssueComment(CTX, 'ENG-42', 'hello')).resolves.toBe('10003');
  });

  test('rejects a non-numeric update comment id before resolving credentials', async () => {
    await expect(updateIssueComment(
      CTX,
      'ENG-42',
      '../comments/1',
      'hello',
    )).resolves.toBe(false);
    expect(resolveJiraOauthTokenMock).not.toHaveBeenCalled();
  });
});

describe('preview Markdown to Jira ADF fallback links', () => {
  test.each([
    '[![combined preview](https://cdn.example.com/a.png)](https://preview.example.com/a%29)',
    '![preview](https://cdn.example.com/a.png)',
  ])('renders supported links for %s', (markdown) => {
    const runs = parseMarkdownRuns(markdown);
    expect(runs[0]).toEqual({ text: 'Open screenshot', href: 'https://cdn.example.com/a.png' });
    if (markdown.startsWith('[')) {
      expect(runs[2]).toEqual({ text: 'Open live preview', href: 'https://preview.example.com/a%29' });
    }
  });
});

describe('preview deadline cancellation', () => {
  test.each(['post', 'update'])('a deadline during auth prevents a later %s', async (operation) => {
    const controller = new AbortController();
    resolveJiraOauthTokenMock.mockImplementationOnce(async () => {
      controller.abort();
      return { accessToken: 'late-token' };
    });
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    const ctx = { ...CTX, signal: controller.signal };
    const body = buildAdfDocument([[{ text: 'preview' }]]);
    const result = operation === 'post'
      ? await postIssueCommentAdf(ctx, 'ENG-42', body)
      : await updateIssueCommentAdf(ctx, 'ENG-42', '123', body);
    expect(result).toEqual({ ok: false, retryable: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(['oauth', 'app'])('cancels an in-flight %s comment transport', async (kind) => {
    if (kind === 'app') {
      resolveJiraOauthTokenMock.mockResolvedValueOnce({
        kind: 'app',
        appActor: {
          proxyUrl: 'https://install.webtrigger.atlassian.app/public/trigger-id',
          sharedSecret: 's'.repeat(64),
        },
      });
    }
    const controller = new AbortController();
    global.fetch = jest.fn(async (_url, options) => {
      const signal = options!.signal!;
      controller.abort();
      expect(signal.aborted).toBe(true);
      throw new Error('aborted');
    }) as typeof fetch;
    await expect(postIssueCommentAdf({ ...CTX, signal: controller.signal }, 'ENG-42', buildAdfDocument([])))
      .resolves.toEqual({ ok: false, retryable: true });
  });
});
