/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  this software and associated documentation files (the "Software"), to deal in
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

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeSignature, createProxyHandler } from '../src/proxy.js';

const SECRET = 'a'.repeat(64);
const NOW = 1_800_000_000;
// Shared with cdk/test/handlers/shared/jira-app-actor.test.ts and
// agent/tests/test_jira_reactions.py: the two clients and this proxy must agree
// on what is signed.
const VECTOR = JSON.parse(
  readFileSync(new URL('../../../contracts/jira-app-actor-vectors.json', import.meta.url), 'utf8'),
);

function route(strings, ...values) {
  return strings.reduce(
    (result, part, index) => result + part + (index < values.length ? encodeURIComponent(values[index]) : ''),
    '',
  );
}

function jiraResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

function event(payload, overrides = {}) {
  const body = JSON.stringify(payload);
  return rawEvent(body, overrides);
}

function rawEvent(body, overrides = {}) {
  const timestamp = String(NOW);
  return {
    method: 'POST',
    body,
    headers: {
      'X-Bgagent-Timestamp': [timestamp],
      'X-Bgagent-Signature': [computeSignature(SECRET, timestamp, body)],
    },
    ...overrides,
  };
}

function handler(requestJira) {
  return createProxyHandler({
    requestJira,
    route,
    secretProvider: () => SECRET,
    nowProvider: () => NOW,
  });
}

test('posts comments through Jira as the app actor', async () => {
  const calls = [];
  const invoke = handler(async (...args) => {
    calls.push(args);
    return jiraResponse(201, '{"id":"10001"}');
  });
  const result = await invoke(event({
    version: 1,
    operation: 'comment',
    cloud_id: 'cloud-1',
    issue_key: 'ENG-42',
    body: { type: 'doc', version: 1, content: [] },
  }));

  assert.equal(result.statusCode, 201);
  assert.equal(calls[0][0], '/rest/api/3/issue/ENG-42/comment');
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    body: { type: 'doc', version: 1, content: [] },
  });
});

test('updates an allowlisted Jira comment as the app actor', async () => {
  const calls = [];
  const invoke = handler(async (...args) => {
    calls.push(args);
    return jiraResponse(200, '{"id":"10001"}');
  });
  const body = { type: 'doc', version: 1, content: [] };
  const result = await invoke(event({
    version: 1,
    operation: 'update_comment',
    cloud_id: 'cloud-1',
    issue_key: 'ENG-42',
    comment_id: '10001',
    body,
  }));

  assert.equal(result.statusCode, 200);
  assert.equal(calls[0][0], '/rest/api/3/issue/ENG-42/comment/10001');
  assert.equal(calls[0][1].method, 'PUT');
  assert.deepEqual(JSON.parse(calls[0][1].body), { body });
});

test('reads the transitions of an issue as the app actor and rejects a traversal issue key', async () => {
  const paths = [];
  const invoke = handler(async (path) => {
    paths.push(path);
    return jiraResponse(200, '{"transitions":[{"id":"31"}]}');
  });
  const read = (issueKey) => invoke(event({
    version: 1,
    operation: 'get_transitions',
    cloud_id: 'cloud-1',
    issue_key: issueKey,
  }));

  const result = await read('ENG-42');
  assert.equal(result.statusCode, 200);
  assert.equal(result.body, '{"transitions":[{"id":"31"}]}');
  assert.deepEqual(paths, ['/rest/api/3/issue/ENG-42?fields=status&expand=transitions']);

  const traversal = await read('../../evil-1');
  assert.equal(traversal.statusCode, 400);
  assert.match(traversal.body, /invalid_issue_key/);
  assert.equal(paths.length, 1);
});

test('transitions an issue through Jira as the app actor', async () => {
  const calls = [];
  const invoke = handler(async (...args) => {
    calls.push(args);
    return jiraResponse(204, '');
  });
  const result = await invoke(event({
    version: 1,
    operation: 'transition',
    cloud_id: 'cloud-1',
    issue_key: 'ENG-42',
    transition_id: '31',
  }));

  assert.equal(result.statusCode, 204);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/rest/api/3/issue/ENG-42/transitions');
  assert.equal(calls[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0][1].body), { transition: { id: '31' } });
});

test('rejects invalid and stale signatures before Jira is called', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(200, '{}');
  });
  const invalid = event(
    { version: 1, operation: 'identity', cloud_id: 'cloud-1' },
    { headers: { 'X-Bgagent-Timestamp': [String(NOW)], 'X-Bgagent-Signature': ['sha256=bad'] } },
  );
  assert.equal((await invoke(invalid)).statusCode, 401);

  const stale = event({ version: 1, operation: 'identity', cloud_id: 'cloud-1' });
  stale.headers['X-Bgagent-Timestamp'] = [String(NOW - 301)];
  assert.equal((await invoke(stale)).statusCode, 401);
  assert.equal(calls, 0);
});

test('serves a request stamped up to 300 seconds before or after its clock, and none beyond', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(200, '{}');
  });
  const body = JSON.stringify({ version: 1, operation: 'get_transitions', cloud_id: 'cloud-1', issue_key: 'ENG-42' });
  // Signed for its own timestamp, so that only the window can refuse it.
  const stamped = (at) => rawEvent(body, {
    headers: {
      'X-Bgagent-Timestamp': [String(at)],
      'X-Bgagent-Signature': [computeSignature(SECRET, String(at), body)],
    },
  });

  assert.equal((await invoke(stamped(NOW - 300))).statusCode, 200);
  assert.equal((await invoke(stamped(NOW + 300))).statusCode, 200);
  assert.equal(calls, 2);

  assert.equal((await invoke(stamped(NOW - 301))).statusCode, 401);
  assert.equal((await invoke(stamped(NOW + 301))).statusCode, 401);
  assert.equal(calls, 2);
});

test('rejects missing, malformed, unsafe, and correctly-shaped wrong signatures', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(200, '{}');
  });
  const payload = { version: 1, operation: 'identity', cloud_id: 'cloud-1' };

  const cases = [
    { headers: {} },
    {
      headers: {
        'X-Bgagent-Timestamp': ['not-a-number'],
        'X-Bgagent-Signature': [`sha256=${'0'.repeat(64)}`],
      },
    },
    {
      headers: {
        'X-Bgagent-Timestamp': ['9007199254740992'],
        'X-Bgagent-Signature': [`sha256=${'0'.repeat(64)}`],
      },
    },
    {
      headers: {
        'X-Bgagent-Timestamp': [String(NOW)],
        'X-Bgagent-Signature': [`sha256=${'0'.repeat(64)}`],
      },
    },
  ];

  for (const overrides of cases) {
    assert.equal((await invoke(event(payload, overrides))).statusCode, 401);
  }
  assert.equal(calls, 0);
});

test('serves the signed request of contracts/jira-app-actor-vectors.json, and no other body under its signature', async (t) => {
  // No nowProvider: the proxy's own clock must count in the unit of X-Bgagent-Timestamp.
  t.mock.method(Date, 'now', () => Number(VECTOR.timestamp) * 1000);
  const paths = [];
  const invoke = createProxyHandler({
    requestJira: async (path) => {
      paths.push(path);
      return jiraResponse(200, '{}');
    },
    route,
    secretProvider: () => VECTOR.secret,
  });
  const signed = (body) => ({
    method: 'POST',
    body,
    headers: {
      'X-Bgagent-Timestamp': [VECTOR.timestamp],
      'X-Bgagent-Signature': [VECTOR.signature],
    },
  });

  assert.equal((await invoke(signed(VECTOR.body))).statusCode, 200);
  assert.deepEqual(paths, ['/rest/api/3/issue/KAN-1?fields=status&expand=transitions']);

  assert.equal((await invoke(signed(VECTOR.body.replace('KAN-1', 'KAN-2')))).statusCode, 401);
  assert.equal(paths.length, 1);
});

test('allows only the explicit operation set', async () => {
  const invoke = handler(async () => jiraResponse(200, '{}'));
  const result = await invoke(event({
    version: 1,
    operation: 'arbitrary_rest_call',
    cloud_id: 'cloud-1',
  }));
  assert.equal(result.statusCode, 400);
  assert.match(result.body, /unsupported_operation/);
});

test('rejects traversal issue keys and missing comment bodies', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(200, '{}');
  });
  const traversal = await invoke(event({
    version: 1,
    operation: 'comment',
    cloud_id: 'cloud-1',
    issue_key: '../../evil-1',
    body: { type: 'doc' },
  }));
  const missingBody = await invoke(event({
    version: 1,
    operation: 'comment',
    cloud_id: 'cloud-1',
    issue_key: 'ENG-42',
  }));

  assert.equal(traversal.statusCode, 400);
  assert.match(traversal.body, /invalid_comment_request/);
  assert.equal(missingBody.statusCode, 400);
  assert.match(missingBody.body, /invalid_comment_request/);
  assert.equal(calls, 0);
});

test('rejects unsafe or missing update-comment fields', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(200, '{}');
  });
  const cases = [
    {
      version: 1,
      operation: 'update_comment',
      cloud_id: 'cloud-1',
      issue_key: '../../evil-1',
      comment_id: '10001',
      body: { type: 'doc' },
    },
    {
      version: 1,
      operation: 'update_comment',
      cloud_id: 'cloud-1',
      issue_key: 'ENG-42',
      comment_id: '../10001',
      body: { type: 'doc' },
    },
    {
      version: 1,
      operation: 'update_comment',
      cloud_id: 'cloud-1',
      issue_key: 'ENG-42',
      comment_id: '10001',
    },
  ];

  for (const payload of cases) {
    const result = await invoke(event(payload));
    assert.equal(result.statusCode, 400);
    assert.match(result.body, /invalid_update_comment_request/);
  }
  assert.equal(calls, 0);
});

test('rejects unsafe or missing transition fields', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(204, '');
  });
  const cases = [
    { issue_key: '../../evil-1', transition_id: '31' },
    { issue_key: 'ENG-42', transition_id: '../31' },
    { issue_key: 'ENG-42' },
    { issue_key: 'ENG-42', transition_id: '1'.repeat(129) },
  ];

  for (const fields of cases) {
    const result = await invoke(event({ version: 1, operation: 'transition', cloud_id: 'cloud-1', ...fields }));
    assert.equal(result.statusCode, 400);
    assert.match(result.body, /invalid_transition_request/);
  }
  assert.equal(calls, 0);
});

test('rejects oversized bodies before signature verification', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(200, '{}');
  });
  const result = await invoke({
    method: 'POST',
    body: 'x'.repeat((256 * 1024) + 1),
    headers: {},
  });

  assert.equal(result.statusCode, 413);
  assert.match(result.body, /payload_too_large/);
  assert.equal(calls, 0);
});

test('returns explicit status codes for missing config and Jira request failures', async () => {
  const notConfigured = createProxyHandler({
    requestJira: async () => jiraResponse(200, '{}'),
    route,
    secretProvider: () => 'short',
    nowProvider: () => NOW,
  });
  const configResult = await notConfigured(event({
    version: 1,
    operation: 'identity',
    cloud_id: 'cloud-1',
  }));
  assert.equal(configResult.statusCode, 503);
  assert.match(configResult.body, /proxy_not_configured/);

  const failed = handler(async () => {
    throw new Error('Jira unavailable');
  });
  const jiraResult = await failed(event({
    version: 1,
    operation: 'identity',
    cloud_id: 'cloud-1',
  }));
  assert.equal(jiraResult.statusCode, 502);
  assert.match(jiraResult.body, /jira_request_failed/);
});

test('rejects unsupported methods and malformed JSON without calling Jira', async () => {
  let calls = 0;
  const invoke = handler(async () => {
    calls += 1;
    return jiraResponse(200, '{}');
  });
  const wrongMethod = event(
    { version: 1, operation: 'identity', cloud_id: 'cloud-1' },
    { method: 'GET' },
  );
  const malformed = rawEvent('{');

  assert.equal((await invoke(wrongMethod)).statusCode, 405);
  assert.equal((await invoke(malformed)).statusCode, 400);
  assert.equal(calls, 0);
});

test('returns the app identity used by api.asApp', async () => {
  const calls = [];
  const invoke = handler(async (path) => {
    calls.push(path);
    if (path === '/rest/api/3/myself') {
      return jiraResponse(200, JSON.stringify({
        accountId: 'app-account-1',
        accountType: 'app',
        displayName: 'bgagent',
      }));
    }
    return jiraResponse(200, JSON.stringify({
      baseUrl: 'https://acme.atlassian.net',
    }));
  });
  const result = await invoke(event({
    version: 1,
    operation: 'identity',
    cloud_id: 'cloud-1',
  }));
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), {
    account_id: 'app-account-1',
    account_type: 'app',
    display_name: 'bgagent',
    site_url: 'https://acme.atlassian.net',
  });
  assert.deepEqual(calls.sort(), ['/rest/api/3/myself', '/rest/api/3/serverInfo'].sort());
});
