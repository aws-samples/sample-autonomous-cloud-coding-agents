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
 * Memory kernel PoC: the kernel read path. The /memory/* read API is a kernel
 * read path: it reads the ledger and index with read-only access, and callers
 * get permission on the API, never IAM access to the ledger.
 *
 * A Lambda of its own whose role can only read the ledger and the TaskTable.
 * Operators invoke it (``lambda:InvokeFunction`` is their only memory
 * permission) with ``{path, query, read_content}`` and get back
 * ``{statusCode, body}``; the local viewer turns that into HTTP. This is the
 * read path, not the API: there is no HTTP endpoint, an Invoke carries no
 * verified caller identity, and governance writes stay with the kernel.
 */

import { BatchGetCommand, GetCommand, QueryCommand, ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { logger } from './shared/logger';
import {
  handleMemoryQuery,
  type LedgerCursor,
  type LedgerItem,
  type LedgerQuery,
  type LedgerReader,
  type QueryResponse,
  type RunDirectory,
  type RunInfo,
} from './shared/memory-kernel/query';
import { makeDocClient } from './shared/ua';

const LEDGER_TABLE_NAME = process.env.MEMORY_LEDGER_TABLE_NAME;
const TASK_TABLE_NAME = process.env.TASK_TABLE_NAME;

/** BatchGetItem accepts at most 100 keys per call. */
const BATCH_GET_MAX_KEYS = 100;
/** Attempts per batch before unprocessed keys fail the read (never a silent partial result). */
const BATCH_GET_ATTEMPTS = 3;
/** Pages a ``scanType`` reads at most (demo scale; the route says so). */
const SCAN_MAX_PAGES = 20;

const PATH_PATTERN = /^\/(memory|poc)(\/[A-Za-z0-9_@.-]+){1,4}\/?$/;
const MAX_QUERY_PARAMS = 10;
const MAX_QUERY_VALUE_CHARS = 2048;
const MAX_PRINCIPAL_CHARS = 128;

export interface MemoryReadRequest {
  readonly path: string;
  readonly query?: Record<string, string>;
  /** Ask for record content (memory:read_content). Off unless true. */
  readonly read_content?: boolean;
  /** A label for logs; not verified. */
  readonly principal?: string;
}

const ddb = makeDocClient();

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** BatchGet one table's keys, retrying unprocessed keys; throws if any stay unprocessed. */
async function batchGet(
  doc: DynamoDBDocumentClient,
  table: string,
  keys: ReadonlyArray<Record<string, string>>,
  extra: { ProjectionExpression?: string; ExpressionAttributeNames?: Record<string, string> } = {},
): Promise<LedgerItem[]> {
  const found: LedgerItem[] = [];
  for (const chunk of chunks(keys, BATCH_GET_MAX_KEYS)) {
    let pending: Array<Record<string, unknown>> = chunk;
    for (let attempt = 1; pending.length > 0; attempt += 1) {
      if (attempt > BATCH_GET_ATTEMPTS) throw new Error(`BatchGet left ${pending.length} keys unprocessed`);
      const result = await doc.send(new BatchGetCommand({
        RequestItems: { [table]: { Keys: pending, ConsistentRead: true, ...extra } },
      }));
      found.push(...(result.Responses?.[table] ?? []));
      pending = result.UnprocessedKeys?.[table]?.Keys ?? [];
    }
  }
  return found;
}

/** The ledger through Get, Query, BatchGet and Scan only: no write command is imported. */
function ledgerReader(doc: DynamoDBDocumentClient, table: string): LedgerReader {
  return {
    async get(pk, sk) {
      const result = await doc.send(new GetCommand({ TableName: table, Key: { PK: pk, SK: sk }, ConsistentRead: true }));
      return result.Item;
    },
    async query(q: LedgerQuery) {
      const pkName = q.index ? `${q.index}PK` : 'PK';
      const skName = q.index ? `${q.index}SK` : 'SK';
      let condition = `${pkName} = :pk`;
      const values: Record<string, string> = { ':pk': q.pk };
      if (q.skPrefix !== undefined) {
        condition += ` AND begins_with(${skName}, :sk)`;
        values[':sk'] = q.skPrefix;
      } else if (q.skFrom !== undefined) {
        condition += ` AND ${skName} >= :sk`;
        values[':sk'] = q.skFrom;
      }
      const result = await doc.send(new QueryCommand({
        TableName: table,
        ...(q.index && { IndexName: q.index }),
        KeyConditionExpression: condition,
        ExpressionAttributeValues: values,
        Limit: q.limit,
        ScanIndexForward: !q.newestFirst,
        ...(q.cursor && { ExclusiveStartKey: q.cursor }),
        // GSIs are eventually consistent only; base-table reads are authoritative.
        ...(!q.index && { ConsistentRead: true }),
      }));
      return { items: result.Items ?? [], cursor: result.LastEvaluatedKey as LedgerCursor | undefined };
    },
    async batchGet(keys) {
      const items = await batchGet(doc, table, keys.map(k => ({ PK: k.PK, SK: k.SK })));
      const byKey = new Map(items.map(item => [`${item.PK}|${item.SK}`, item]));
      return keys.map(k => byKey.get(`${k.PK}|${k.SK}`)).filter((item): item is LedgerItem => item !== undefined);
    },
    async scanType(entityType, limit) {
      const items: LedgerItem[] = [];
      let start: Record<string, unknown> | undefined;
      for (let page = 0; page < SCAN_MAX_PAGES && items.length <= limit; page += 1) {
        const result = await doc.send(new ScanCommand({
          TableName: table,
          FilterExpression: 'entity_type = :type',
          ExpressionAttributeValues: { ':type': entityType },
          ...(start && { ExclusiveStartKey: start }),
        }));
        items.push(...(result.Items ?? []));
        start = result.LastEvaluatedKey;
        if (!start) break;
      }
      // Complete only if the scan reached the end of the table and nothing was cut.
      return { items: items.slice(0, limit), complete: !start && items.length <= limit };
    },
  };
}

/** V1 adapter: a Factory Run is a TaskTable row. Reads lifecycle fields only, never the task text. */
function taskRunDirectory(doc: DynamoDBDocumentClient, table: string): RunDirectory {
  return {
    async runs(ids) {
      const rows = await batchGet(doc, table, ids.map(id => ({ task_id: id })), {
        ProjectionExpression: '#id, #status, repo, pr_url, created_at, resolved_workflow',
        ExpressionAttributeNames: { '#id': 'task_id', '#status': 'status' },
      });
      const runs = new Map<string, RunInfo>();
      for (const row of rows) {
        const workflow = row.resolved_workflow as { id?: unknown; version?: unknown } | undefined;
        runs.set(String(row.task_id), {
          run_id: String(row.task_id),
          state: String(row.status),
          target_ref: typeof row.repo === 'string' ? row.repo : null,
          workflow: typeof workflow?.id === 'string' ? `${workflow.id}@${String(workflow.version)}` : null,
          deliverables: typeof row.pr_url === 'string' ? [{ type: 'pull_request', ref: row.pr_url }] : [],
          created_at: typeof row.created_at === 'string' ? row.created_at : null,
        });
      }
      return runs;
    },
  };
}

function requestError(requestId: string, message: string): QueryResponse {
  return { statusCode: 400, body: { error: { code: 'BAD_REQUEST', message, request_id: requestId } } };
}

function validQuery(query: unknown): query is Record<string, string> {
  if (query === undefined) return true;
  if (query === null || typeof query !== 'object' || Array.isArray(query)) return false;
  const entries = Object.entries(query);
  return entries.length <= MAX_QUERY_PARAMS
    && entries.every(([k, v]) => /^[a-z_]{1,32}$/.test(k) && typeof v === 'string' && v.length <= MAX_QUERY_VALUE_CHARS);
}

/** Read Lambda entry point. Returns an envelope for every request; never throws. */
export async function handler(event: MemoryReadRequest, context?: { awsRequestId?: string }): Promise<QueryResponse> {
  const requestId = context?.awsRequestId ?? 'local';
  if (typeof event?.path !== 'string' || !PATH_PATTERN.test(event.path) || !validQuery(event.query)) {
    return requestError(requestId, 'unsupported request');
  }
  const principal = typeof event.principal === 'string' ? event.principal.slice(0, MAX_PRINCIPAL_CHARS) : 'unknown';
  const response = await handleMemoryQuery({ path: event.path, query: event.query }, {
    reader: ledgerReader(ddb, LEDGER_TABLE_NAME ?? ''),
    runs: taskRunDirectory(ddb, TASK_TABLE_NAME ?? ''),
    caller: { principal, wantsContent: event.read_content === true },
    requestId,
    onError: err => logger.error('Memory read: ledger read failed', {
      error: err instanceof Error ? err.message : String(err),
      error_name: err instanceof Error ? err.name : undefined,
      path: event.path,
    }),
  });
  // Path, status and caller label only: never query values or record content.
  logger.info('Memory read served', {
    metric_type: 'memory_read',
    path: event.path,
    status_code: response.statusCode,
    principal,
    content_requested: event.read_content === true,
  });
  return response;
}
