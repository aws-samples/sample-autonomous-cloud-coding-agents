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
 * Memory kernel PoC: local memory viewer.
 *
 * Serves one HTML page and forwards its read-only ``/memory/*`` requests to
 * the kernel read path:
 * - ``--source aws``: invokes the deployed read Lambda (stack output
 *   ``MemoryReadFunctionName``) with the operator's own AWS credentials. The
 *   only permission needed is ``lambda:InvokeFunction`` on that function
 *   (plus ``cloudformation:DescribeStacks`` unless ``--function`` is given);
 *   the viewer never touches the ledger itself.
 * - ``--source fixture`` (default): runs the same route code in process over
 *   the demo storyline fixture. No AWS access.
 *
 * Loopback only: the bind address is a literal, with no flag or env override.
 * For a browser on another machine use an SSH tunnel
 * (``ssh -L 8765:127.0.0.1:8765 <host>``), never a wider bind.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { parseArgs } from 'util';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { applyDefaultAppId, makeClient } from '../../../cli/src/ua';
import { handleMemoryQuery, type QueryResponse } from '../../../cdk/src/handlers/shared/memory-kernel/query';
import { InMemoryLedgerReader, InMemoryRunDirectory } from '../../../cdk/test/handlers/shared/memory-kernel/memory-reader';
import { storylineLedger, storylineRuns } from '../../../cdk/test/handlers/shared/memory-kernel/storyline-fixture';

/** Loopback only, by design. Not configurable. */
export const HOST = '127.0.0.1';
export const DEFAULT_PORT = 8765;
const DEFAULT_STACK = 'backgroundagent-dev';
const READ_FUNCTION_OUTPUT = 'MemoryReadFunctionName';
const MAX_QUERY_PARAMS = 10;
const INDEX_HTML = path.join(__dirname, 'index.html');

export interface ReadRequest {
  readonly path: string;
  readonly query: Record<string, string>;
  readonly readContent: boolean;
}

/** Where reads go: the deployed read Lambda, or the in-process fixture. Never throws. */
export type Backend = (req: ReadRequest) => Promise<QueryResponse>;

export interface ViewerOptions {
  readonly backend: Backend;
  readonly source: 'fixture' | 'aws';
  /** What the page shows as the read path (e.g. the function name). */
  readonly readPath: string;
  /** Ask the read path for record content (memory:read_content). */
  readonly content: boolean;
  /** 0 picks a free port (tests). */
  readonly port: number;
}

function errorResponse(statusCode: number, code: string, message: string): QueryResponse {
  return { statusCode, body: { error: { code, message, request_id: 'viewer' } } };
}

/** The demo storyline, served by the same route code the read Lambda runs. */
export function fixtureBackend(): Backend {
  const reader = new InMemoryLedgerReader(storylineLedger());
  const runs = new InMemoryRunDirectory(storylineRuns());
  return req => handleMemoryQuery({ path: req.path, query: req.query }, {
    reader,
    runs,
    caller: { principal: 'operator:fixture', wantsContent: req.readContent },
    requestId: 'fixture',
  });
}

/** What a Lambda Invoke returns, reduced to what the viewer reads. */
export interface InvokeResult {
  readonly FunctionError?: string;
  readonly Payload?: Uint8Array;
}

/** Forward reads to the deployed read Lambda through ``invoke``. */
export function lambdaBackend(invoke: (payload: string) => Promise<InvokeResult>): Backend {
  return async (req) => {
    let result: InvokeResult;
    try {
      result = await invoke(JSON.stringify({ path: req.path, query: req.query, read_content: req.readContent, principal: 'memory-viewer' }));
    } catch (err) {
      // Credentials, permissions or network: the read path was not reached.
      const name = err instanceof Error ? err.name : 'Error';
      process.stderr.write(`memory viewer: invoke failed: ${name}: ${err instanceof Error ? err.message : String(err)}\n`);
      return errorResponse(502, 'READ_PATH_UNAVAILABLE', `could not invoke the read path (${name})`);
    }
    if (result.FunctionError) return errorResponse(502, 'READ_PATH_FAILED', 'the read path failed');
    try {
      const parsed = JSON.parse(Buffer.from(result.Payload ?? new Uint8Array()).toString('utf8'));
      const status = parsed?.statusCode;
      if (!Number.isInteger(status) || status < 100 || status > 599 || typeof parsed.body !== 'object' || parsed.body === null) {
        throw new Error('shape');
      }
      return { statusCode: parsed.statusCode, body: parsed.body };
    } catch {
      return errorResponse(502, 'READ_PATH_FAILED', 'the read path returned an unexpected response');
    }
  };
}

/** Resolve the read function from the stack outputs, and build an attributed Lambda invoker. */
async function awsInvoker(options: { stack: string; region?: string; functionName?: string }) {
  // Attributed clients (#319), created only in aws mode: fixture mode makes no AWS call.
  applyDefaultAppId();
  const cfg = options.region ? { region: options.region } : {};
  let functionName = options.functionName;
  if (!functionName) {
    const cfn = makeClient(CloudFormationClient, cfg);
    const out = await cfn.send(new DescribeStacksCommand({ StackName: options.stack }));
    functionName = out.Stacks?.[0]?.Outputs?.find(o => o.OutputKey === READ_FUNCTION_OUTPUT)?.OutputValue;
    if (!functionName) {
      throw new Error(`stack ${options.stack} has no ${READ_FUNCTION_OUTPUT} output (deploy with --context enableMemoryKernel=true)`);
    }
  }
  const lambda = makeClient(LambdaClient, cfg);
  const name = functionName;
  const invoke = (payload: string) => lambda.send(new InvokeCommand({ FunctionName: name, Payload: Buffer.from(payload, 'utf8') }));
  return { functionName: name, invoke };
}

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function send(res: http.ServerResponse, statusCode: number, headers: Record<string, string>, body: string, head: boolean): void {
  res.writeHead(statusCode, { ...BASE_HEADERS, ...headers, 'Content-Length': String(Buffer.byteLength(body)) });
  res.end(head ? undefined : body);
}

function sendJson(res: http.ServerResponse, response: QueryResponse, head: boolean): void {
  send(res, response.statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  }, JSON.stringify(response.body), head);
}

/** Start the viewer on 127.0.0.1. Resolves once it is listening. */
export function startViewer(options: ViewerOptions): Promise<http.Server> {
  const template = fs.readFileSync(INDEX_HTML, 'utf8');
  const server = http.createServer();
  let allowedHosts: ReadonlySet<string> = new Set();

  server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    const head = req.method === 'HEAD';
    // DNS rebinding: a page on another origin that resolves to 127.0.0.1 still sends its own Host.
    if (!allowedHosts.has(String(req.headers.host ?? ''))) {
      sendJson(res, errorResponse(421, 'MISDIRECTED', 'unexpected Host header'), head);
      return;
    }
    if (req.method !== 'GET' && !head) {
      res.setHeader('Allow', 'GET, HEAD');
      sendJson(res, errorResponse(405, 'METHOD_NOT_ALLOWED', 'read-only viewer'), head);
      return;
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      sendJson(res, errorResponse(403, 'CROSS_SITE', 'cross-site requests are refused'), head);
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${HOST}`);
    } catch {
      // e.g. "GET //": the WHATWG parser rejects it; never let it reach the process.
      sendJson(res, errorResponse(400, 'BAD_REQUEST', 'invalid request target'), head);
      return;
    }
    if (url.pathname === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      send(res, 200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': [
          "default-src 'none'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`, "connect-src 'self'",
          "img-src 'self' data:", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
        ].join('; '),
      }, template.replaceAll('__CSP_NONCE__', nonce), head);
      return;
    }
    if (url.pathname === '/poc/meta') {
      sendJson(res, { statusCode: 200, body: { data: { source: options.source, read_path: options.readPath, content: options.content } } }, head);
      return;
    }
    if (url.pathname.startsWith('/memory/') || url.pathname === '/poc/runs') {
      const keys = [...url.searchParams.keys()];
      if (keys.length > MAX_QUERY_PARAMS || new Set(keys).size !== keys.length) {
        sendJson(res, errorResponse(400, 'BAD_REQUEST', 'too many or repeated query parameters'), head);
        return;
      }
      void options.backend({ path: url.pathname, query: Object.fromEntries(url.searchParams), readContent: options.content })
        .catch(() => errorResponse(502, 'READ_PATH_FAILED', 'the read path failed'))
        .then(response => {
          // Path and status only: never query values or bodies.
          process.stdout.write(`${new Date().toISOString()} GET ${url.pathname} ${response.statusCode}\n`);
          sendJson(res, response, head);
        })
        .catch(() => res.destroy());
      return;
    }
    sendJson(res, errorResponse(404, 'NOT_FOUND', 'no such page'), head);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, HOST, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : options.port;
      allowedHosts = new Set([`${HOST}:${port}`, `localhost:${port}`]);
      resolve(server);
    });
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'source': { type: 'string', default: 'fixture' },
      'stack': { type: 'string', default: DEFAULT_STACK },
      'region': { type: 'string' },
      'function': { type: 'string' },
      'port': { type: 'string', default: String(DEFAULT_PORT) },
      'content': { type: 'string', default: 'off' },
    },
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be 1024-65535');
  if (values.content !== 'on' && values.content !== 'off') throw new Error('--content must be on or off');
  if (values.source !== 'fixture' && values.source !== 'aws') throw new Error('--source must be fixture or aws');

  let backend: Backend;
  let readPath: string;
  if (values.source === 'aws') {
    const { functionName, invoke } = await awsInvoker({ stack: values.stack!, region: values.region, functionName: values.function });
    backend = lambdaBackend(invoke);
    readPath = `lambda:${functionName}`;
  } else {
    backend = fixtureBackend();
    readPath = 'in-process fixture';
  }

  const server = await startViewer({ backend, source: values.source, readPath, content: values.content === 'on', port });
  process.stdout.write([
    `Memory viewer (${values.source}, content ${values.content}) on http://${HOST}:${port}/`,
    `Read path: ${readPath}`,
    `Loopback only. From another machine: ssh -L ${port}:${HOST}:${port} <this-host>`,
    '',
  ].join('\n'));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) {
  main().catch(err => {
    process.stderr.write(`memory viewer: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
