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

// Run: npx tsx --test poc/memory-kernel/viz/server.test.ts

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fixtureBackend, HOST, lambdaBackend, startViewer, type Backend } from './server';

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(port: number, urlPath: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: urlPath, method: opts.method ?? 'GET', headers: opts.headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function viewer(backend: Backend, content = false): Promise<{ server: http.Server; port: number }> {
  const server = await startViewer({ backend, source: 'fixture', readPath: 'test', content, port: 0 });
  return { server, port: (server.address() as AddressInfo).port };
}

const close = (server: http.Server) => new Promise<void>(resolve => server.close(() => resolve()));

describe('memory viewer server', () => {
  let server: http.Server;
  let port: number;

  before(async () => {
    ({ server, port } = await viewer(fixtureBackend()));
  });
  after(() => close(server));

  test('listens on loopback only', () => {
    assert.equal((server.address() as AddressInfo).address, '127.0.0.1');
  });

  test('serves the page with a fresh CSP nonce that matches its script and style', async () => {
    const first = await request(port, '/');
    const second = await request(port, '/');
    assert.equal(first.status, 200);
    const csp = String(first.headers['content-security-policy']);
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    assert.ok(nonce, csp);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(first.body.includes(`<script nonce="${nonce}">`));
    assert.ok(first.body.includes(`<style nonce="${nonce}">`));
    assert.ok(!first.body.includes('__CSP_NONCE__'));
    assert.notEqual(String(second.headers['content-security-policy']), csp);
    for (const reply of [first, await request(port, '/memory/targets')]) {
      assert.equal(reply.headers['x-content-type-options'], 'nosniff');
      assert.equal(reply.headers['cache-control'], 'no-store');
      assert.equal(reply.headers['access-control-allow-origin'], undefined);
    }
  });

  test('refuses a foreign Host header (DNS rebinding)', async () => {
    const reply = await request(port, '/memory/targets', { headers: { Host: `evil.example:${port}` } });
    assert.equal(reply.status, 421);
  });

  test('accepts localhost as the Host', async () => {
    assert.equal((await request(port, '/memory/targets', { headers: { Host: `localhost:${port}` } })).status, 200);
  });

  test('is read-only: anything but GET and HEAD is refused', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const reply = await request(port, '/memory/targets', { method });
      assert.equal(reply.status, 405, method);
      assert.equal(reply.headers.allow, 'GET, HEAD');
    }
  });

  test('refuses cross-site requests', async () => {
    assert.equal((await request(port, '/memory/targets', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  });

  test('refuses repeated query parameters', async () => {
    assert.equal((await request(port, '/memory/records?status=active&status=revoked')).status, 400);
  });

  test('forwards /memory/* to the read path and hides content by default', async () => {
    const reply = await request(port, '/memory/targets/t-01JDEMOTARGET00000000000000/records');
    assert.equal(reply.status, 200);
    const rows = JSON.parse(reply.body).data;
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r: any) => r.content === null && r.redacted === true));
  });

  test('reports the source and content mode on /poc/meta', async () => {
    assert.deepEqual(JSON.parse((await request(port, '/poc/meta')).body).data, { source: 'fixture', read_path: 'test', content: false });
  });

  test('unknown pages are a 404', async () => {
    assert.equal((await request(port, '/admin')).status, 404);
  });

  test('a request target the URL parser rejects ("GET //") is a 400, and the server keeps serving', async () => {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, HOST, () => socket.end(`GET // HTTP/1.1\r\nHost: ${HOST}:${port}\r\nConnection: close\r\n\r\n`));
      let out = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => { out += chunk; });
      socket.on('end', () => resolve(out));
      socket.on('error', reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.equal((await request(port, '/memory/targets')).status, 200);
  });
});

describe('memory viewer with --content on', () => {
  test('returns record content to the page', async () => {
    const { server, port } = await viewer(fixtureBackend(), true);
    try {
      const reply = await request(port, '/memory/records/ep_01JDEMO0000000000000000003');
      const version = JSON.parse(reply.body).data.versions[0];
      assert.equal(version.redacted, false);
      assert.ok(version.content.includes('<img src=x onerror=alert(1)>'));
    } finally {
      await close(server);
    }
  });
});

describe('lambda backend', () => {
  const req = { path: '/memory/targets', query: { limit: '5' }, readContent: true };

  test('sends the path, query and content flag, and returns the Lambda\'s envelope', async () => {
    let sent = '';
    const backend = lambdaBackend(async payload => {
      sent = payload;
      return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: { data: [] } })) };
    });
    assert.deepEqual(await backend(req), { statusCode: 200, body: { data: [] } });
    assert.deepEqual(JSON.parse(sent), { path: '/memory/targets', query: { limit: '5' }, read_content: true, principal: 'memory-viewer' });
  });

  test('an invoke error (credentials, permission, network) is a 502 naming the error type only', async () => {
    const backend = lambdaBackend(async () => { throw Object.assign(new Error('User: arn:aws:sts::123 is not authorized'), { name: 'AccessDeniedException' }); });
    const original = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const response = await backend(req);
      assert.equal(response.statusCode, 502);
      assert.deepEqual((response.body as any).error.code, 'READ_PATH_UNAVAILABLE');
      assert.ok(!JSON.stringify(response.body).includes('arn:aws'));
    } finally {
      process.stderr.write = original;
    }
  });

  test('a function error or a malformed payload is a 502', async () => {
    for (const result of [
      { FunctionError: 'Unhandled', Payload: Buffer.from('{}') },
      { Payload: Buffer.from('not json') },
      { Payload: Buffer.from(JSON.stringify({ body: {} })) },
      { Payload: Buffer.from(JSON.stringify({ statusCode: 0, body: {} })) },
      { Payload: Buffer.from(JSON.stringify({ statusCode: 200.5, body: {} })) },
    ]) {
      const response = await lambdaBackend(async () => result)(req);
      assert.equal(response.statusCode, 502);
      assert.equal((response.body as any).error.code, 'READ_PATH_FAILED');
    }
  });
});

describe('page source', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  // The text of the page's inline script, read only to assert on it.
  const script = /<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/i.exec(html)?.[1] ?? '';

  test('has an inline script to check', () => {
    assert.ok(script.length > 0);
  });

  test('never parses API values as HTML', () => {
    assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  });

  test('loads nothing from another origin', () => {
    assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|@import|url\(\s*['"]?https?:/);
    assert.doesNotMatch(script, /fetch\(\s*['"`]https?:/);
  });

  test('links out only to GitHub pull requests, opened without an opener', () => {
    assert.match(script, /const PR_URL = \/\^https:\\\/\\\/github\\\.com/);
    assert.match(script, /rel: 'noopener noreferrer'/);
  });
});
