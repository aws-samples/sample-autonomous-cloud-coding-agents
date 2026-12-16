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
  type JiraAppActorRequest,
  requestJiraAppActor,
  signJiraAppActorRequest,
  validateJiraAppActorProxyUrl,
} from '../../../src/handlers/shared/jira-app-actor';
import { logger } from '../../../src/handlers/shared/logger';

// Shared with agent/tests/test_jira_reactions.py and integrations/jira-forge-app/test/proxy.test.js:
// the two clients and the Forge proxy must agree on what is signed.
const appActorVector = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'contracts', 'jira-app-actor-vectors.json'), 'utf-8'),
) as { secret: string; timestamp: string; request: JiraAppActorRequest; body: string; signature: string };

const CONFIG = {
  proxyUrl: 'https://install.webtrigger.atlassian.app/public/trigger-id',
  sharedSecret: 's'.repeat(64),
};
const REQUEST = {
  version: 1 as const,
  operation: 'comment' as const,
  cloud_id: 'cloud-1',
  issue_key: 'ENG-42',
  body: { type: 'doc', version: 1, content: [] },
};

function response(status: number, body = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  } as Response;
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('validateJiraAppActorProxyUrl', () => {
  test('accepts only Forge v2 installation URLs', () => {
    expect(validateJiraAppActorProxyUrl(CONFIG.proxyUrl)).toBe(CONFIG.proxyUrl);
    expect(validateJiraAppActorProxyUrl('https://attacker.example/public/id')).toBeNull();
    expect(
      validateJiraAppActorProxyUrl(
        'https://install.webtrigger.atlassian.app/public/id?redirect=attacker',
      ),
    ).toBeNull();
  });

  test.each([
    ['a plain http scheme', 'http://install.webtrigger.atlassian.app/public/id'],
    ['the Forge suffix inside another domain', 'https://install.webtrigger.atlassian.app.evil.example/public/id'],
    ['the Forge domain without an installation label', 'https://webtrigger.atlassian.app/public/id'],
    ['a user name', 'https://user@install.webtrigger.atlassian.app/public/id'],
    ['a password', 'https://:pw@install.webtrigger.atlassian.app/public/id'],
    ['a fragment', 'https://install.webtrigger.atlassian.app/public/id#frag'],
    ['a path outside /public/', 'https://install.webtrigger.atlassian.app/private/id'],
    ['text that is not a URL', 'not a url'],
  ])('refuses %s', (_condition, url) => {
    expect(validateJiraAppActorProxyUrl(url)).toBeNull();
  });
});

describe('signJiraAppActorRequest', () => {
  test('signs timestamp dot raw body', () => {
    expect(signJiraAppActorRequest('secret', '123', '{"x":1}')).toBe(
      'sha256=99516ddc38364f90ce28dd6d23c0c4e3d7a0da6fdf60102ebefaf343ec72116d',
    );
  });
});

describe('requestJiraAppActor', () => {
  test('sends a signed request and returns a successful body', async () => {
    const fetchMock = jest.fn().mockResolvedValue(response(201, '{"id":"10001"}'));

    const result = await requestJiraAppActor(
      CONFIG,
      REQUEST,
      fetchMock as unknown as typeof fetch,
    );

    expect(result).toEqual({ ok: true, status: 201, body: '{"id":"10001"}' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(CONFIG.proxyUrl);
    const body = init.body as string;
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Bgagent-Signature']).toBe(
      signJiraAppActorRequest(CONFIG.sharedSecret, headers['X-Bgagent-Timestamp'], body),
    );
    expect(headers.Authorization).toBeUndefined();
  });

  test('signs and sends the request of contracts/jira-app-actor-vectors.json', async () => {
    const { secret, timestamp, request, body, signature } = appActorVector;
    expect(signJiraAppActorRequest(secret, timestamp, body)).toBe(signature);

    jest.spyOn(Date, 'now').mockReturnValue(Number(timestamp) * 1000 + 999);
    const fetchMock = jest.fn().mockResolvedValue(response(200, '{}'));
    await requestJiraAppActor(
      { proxyUrl: CONFIG.proxyUrl, sharedSecret: secret },
      request,
      fetchMock as unknown as typeof fetch,
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(init.body).toBe(body);
    expect(headers['X-Bgagent-Timestamp']).toBe(timestamp);
    expect(headers['X-Bgagent-Signature']).toBe(signature);
  });

  test('rejects invalid local configuration without calling fetch', async () => {
    const fetchMock = jest.fn();
    const error = jest.spyOn(logger, 'error').mockImplementation();

    const result = await requestJiraAppActor(
      { proxyUrl: 'https://attacker.example/public/id', sharedSecret: 'short' },
      REQUEST,
      fetchMock as unknown as typeof fetch,
    );

    expect(result).toEqual({ ok: false, retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error_id: 'JIRA_APP_ACTOR_CONFIG_INVALID' }),
    );
  });

  test('surfaces a permanent proxy error code without logging its body', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation();
    const fetchMock = jest.fn().mockResolvedValue(
      response(401, '{"error":"invalid_signature","detail":"do-not-log"}'),
    );

    const result = await requestJiraAppActor(
      CONFIG,
      REQUEST,
      fetchMock as unknown as typeof fetch,
    );

    expect(result).toEqual({
      ok: false,
      status: 401,
      retryable: false,
      errorCode: 'invalid_signature',
    });
    expect(error).toHaveBeenCalledWith(
      'Jira app-actor proxy rejected request',
      expect.objectContaining({
        error_id: 'JIRA_APP_ACTOR_PROXY_REJECTED',
        proxy_error_code: 'invalid_signature',
      }),
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('do-not-log');
  });

  test('classifies proxy_not_configured as terminal despite HTTP 503', async () => {
    jest.spyOn(logger, 'error').mockImplementation();
    const fetchMock = jest.fn().mockResolvedValue(
      response(503, '{"error":"proxy_not_configured"}'),
    );

    await expect(
      requestJiraAppActor(CONFIG, REQUEST, fetchMock as unknown as typeof fetch),
    ).resolves.toEqual({
      ok: false,
      status: 503,
      retryable: false,
      errorCode: 'proxy_not_configured',
    });
  });

  test.each([
    [429, '{"error":"rate_limited"}', undefined],
    [502, '{"error":"jira_request_failed"}', 'jira_request_failed'],
  ])('classifies HTTP %s as retryable', async (status, body, errorCode) => {
    jest.spyOn(logger, 'warn').mockImplementation();
    const fetchMock = jest.fn().mockResolvedValue(response(status, body));

    await expect(
      requestJiraAppActor(CONFIG, REQUEST, fetchMock as unknown as typeof fetch),
    ).resolves.toEqual({
      ok: false,
      status,
      retryable: true,
      errorCode,
    });
  });

  test('aborts a request after the timeout and classifies it as retryable', async () => {
    jest.useFakeTimers();
    jest.spyOn(logger, 'warn').mockImplementation();
    const fetchMock = jest.fn((_url: string | URL | Request, init?: RequestInit) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })
    ));

    const pending = requestJiraAppActor(
      CONFIG,
      REQUEST,
      fetchMock as unknown as typeof fetch,
    );
    await jest.advanceTimersByTimeAsync(5000);

    await expect(pending).resolves.toEqual({ ok: false, retryable: true });
  });
});
