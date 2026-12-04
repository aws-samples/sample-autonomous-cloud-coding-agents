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

import { lstatSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import { Command } from 'commander';
import { ApiClient } from '../api-client';
import { prepareSecretFile } from '../config';
import { ApiError, CliError } from '../errors';

/**
 * Wall-clock timeout for the S3 fetch (L3 item 1). 2 minutes is
 * generous for multi-MB artifacts on slow links and well under the
 * 15-minute presigned-URL TTL. A stalled fetch otherwise wedges the
 * CLI with no recovery signal.
 */
const TRACE_DOWNLOAD_TIMEOUT_MS = 120_000;

const TRACE_MAX_MIB = 64;
const TRACE_MAX_BYTES = TRACE_MAX_MIB * 1024 * 1024;
const TRACE_TOO_LARGE = `Trace artifact is over the ${TRACE_MAX_MIB} MiB limit for --output; nothing was written.`;

/** Detect an ``AbortError`` across Node's fetch (``DOMException``) and
 *  older Error.name='AbortError' conventions. */
function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** Detect a zlib-decode error from ``createGunzip()``. Node's zlib
 *  surfaces these as ``Error`` with ``code`` matching ``Z_*_ERROR`` or
 *  ``errno`` set — match loosely so both Node 20 and 24 flavors catch.
 *  Duck-typed rather than ``instanceof Error`` because Jest's module
 *  isolation can (rarely) load ``Error`` from a different realm, making
 *  ``instanceof`` return false for a perfectly valid error object. */
function isZlibError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && e.code.startsWith('Z_')) return true;
  if (typeof e.message === 'string' &&
      /zlib|gzip|incorrect header check|invalid stored block/i.test(e.message)) {
    return true;
  }
  return false;
}

/**
 * ``bgagent trace download <task-id>`` — fetch the ``--trace``
 * trajectory dump for a task (design §10.1).
 *
 * Output contract:
 *   * Default (stdout):       gunzipped JSONL (pipe-friendly for ``jq -s .``)
 *   * ``-o <file>`` (file):   raw gzipped bytes (preserves the artifact as-is)
 */
export function makeTraceCommand(): Command {
  const trace = new Command('trace').description('--trace artifact commands (design §10.1)');

  trace
    .command('download')
    .description('Download the --trace trajectory dump for a task')
    .argument('<task-id>', 'Task ID')
    .option(
      '-o, --output <file>',
      'Write raw gzipped bytes to <file> instead of gunzipped to stdout. Use --force to overwrite an existing file.',
    )
    .option('-f, --force', 'Overwrite the output file if it already exists')
    .action(async (taskId: string, opts: { output?: string; force?: boolean }) => {
      // L4 item 2: refuse to overwrite an existing ``-o <file>``
      // without an explicit ``--force``. Previously the CLI silently
      // clobbered existing files, which is a footgun when a user
      // re-runs ``bgagent trace download`` and accidentally blows
      // away an earlier artifact they wanted to keep. Check is done
      // BEFORE the presigned-URL fetch so we also skip the S3 round
      // trip on the refusal path.
      if (opts.output && !opts.force && lstatSync(opts.output, { throwIfNoEntry: false })) {
        throw new CliError(
          `Refusing to overwrite existing entry ${opts.output}. Pass --force to overwrite.`,
        );
      }
      const writeOutput = opts.output ? prepareSecretFile(opts.output) : undefined;

      const client = new ApiClient();

      let urlInfo;
      try {
        urlInfo = await client.getTraceUrl(taskId);
      } catch (err) {
        if (err instanceof ApiError && err.statusCode === 404 && err.errorCode === 'TRACE_NOT_AVAILABLE') {
          // Friendlier message than the raw API body — users typically
          // don't know which of "did not run with --trace" vs. "not yet
          // uploaded" applies, and both have the same remedy.
          throw new CliError(
            `No trace artifact for task ${taskId}. Either the task did not run with --trace or the upload has not completed. Re-submit with 'bgagent submit --trace ...' to capture a new trace.`,
          );
        }
        throw err;
      }

      // L3 item 1: fetch timeout + SIGINT abort. A stalled S3 download
      // (TCP dead-peer, NAT reaping, etc.) otherwise wedges the CLI
      // with no recovery signal other than the user killing the shell.
      // 2 minutes is generous for multi-MB artifacts on slow links and
      // well under the 15-minute presigned-URL TTL.
      const ac = new AbortController();
      const timer = setTimeout(
        () => ac.abort(new Error('Trace download timed out after 2 minutes')),
        TRACE_DOWNLOAD_TIMEOUT_MS,
      );
      const onSigint = (): void => ac.abort(new Error('Cancelled by user'));
      process.on('SIGINT', onSigint);

      try {
        let s3Response: Response;
        try {
          s3Response = await fetch(urlInfo.url, { signal: ac.signal });
        } catch (err) {
          // AbortError surfaces as a DOMException with name='AbortError'
          // on Node's fetch (undici). Reason carries our thrown Error.
          if (isAbortError(err)) {
            const reason = ac.signal.reason;
            const reasonMsg = reason instanceof Error ? reason.message : String(reason ?? 'aborted');
            throw new CliError(`Trace download aborted: ${reasonMsg}`);
          }
          throw err;
        }

        if (!s3Response.ok) {
          throw new CliError(
            `S3 download failed: HTTP ${s3Response.status} ${s3Response.statusText}. ` +
              'The presigned URL may have expired (15-minute TTL). Try \'bgagent trace download\' again.',
          );
        }
        if (!s3Response.body) {
          throw new CliError('S3 response had no body.');
        }

        // ``ReadableStream`` from fetch -> Node Readable -> consumer.
        // ``fromWeb`` typing in Node's types expects a WHATWG stream; the
        // fetch response body matches.
        const nodeReadable = Readable.fromWeb(s3Response.body as unknown as WebReadableStream);

        if (writeOutput) {
          // cap
          if (Number(s3Response.headers.get('content-length')) > TRACE_MAX_BYTES) throw new CliError(TRACE_TOO_LARGE);
          const chunks: Uint8Array[] = [];
          let size = 0;
          for await (const chunk of nodeReadable) {
            size += chunk.length;
            if (size > TRACE_MAX_BYTES) throw new CliError(TRACE_TOO_LARGE);
            chunks.push(chunk);
          }

          // write
          clearTimeout(timer);
          process.off('SIGINT', onSigint);
          try {
            writeOutput(Buffer.concat(chunks));
          } catch (err) {
            throw new CliError(`Could not write trace to ${opts.output}: ${(err as Error).message}`);
          }
          console.error(`Wrote ${opts.output}`);
          return;
        }

        // Default: gunzip to stdout so the pipe contract is ``jq -s .``-
        // friendly. A raw ``Z_DATA_ERROR`` stack is actively misleading —
        // it looks like a CLI bug rather than a corrupt artifact. Wrap
        // zlib failures in a ``CliError`` pointing at the real cause
        // (L3 item 1).
        try {
          await pipeline(nodeReadable, createGunzip(), process.stdout);
        } catch (err) {
          if (isZlibError(err)) {
            throw new CliError(
              `Trace artifact is corrupt or not gzipped (${(err as Error).message}). ` +
                `Re-download with 'bgagent trace download ${taskId}' or inspect the raw bytes with '-o <file>'.`,
            );
          }
          throw err;
        }
      } finally {
        clearTimeout(timer);
        process.off('SIGINT', onSigint);
      }
    });

  return trace;
}
