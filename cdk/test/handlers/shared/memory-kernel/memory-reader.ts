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
 * In-memory {@link LedgerReader} and {@link RunDirectory} with DynamoDB key
 * semantics (partition match, ``begins_with`` / ``>=`` on the sort key,
 * byte-order sort, ``Limit`` and ``LastEvaluatedKey`` cursors). Used by the
 * query golden tests and by the local memory viewer's fixture mode
 * (poc/memory-kernel/viz), so it must not use jest globals.
 */

import type {
  LedgerCursor,
  LedgerItem,
  LedgerQuery,
  LedgerReader,
  RunDirectory,
  RunInfo,
} from '../../../../src/handlers/shared/memory-kernel/query';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class InMemoryLedgerReader implements LedgerReader {
  constructor(readonly items: LedgerItem[]) {}

  /** Called before every read; may throw to simulate an outage. */
  before: (op: string) => void = () => {};

  async get(pk: string, sk: string): Promise<LedgerItem | undefined> {
    this.before('get');
    const item = this.items.find(i => i.PK === pk && i.SK === sk);
    return item && clone(item);
  }

  async query(q: LedgerQuery): Promise<{ items: LedgerItem[]; cursor?: LedgerCursor }> {
    this.before('query');
    const pkName = q.index ? `${q.index}PK` : 'PK';
    const skName = q.index ? `${q.index}SK` : 'SK';
    const sortKey = (i: LedgerItem) => String(i[skName]);
    const rows = this.items
      .filter(i => i[pkName] === q.pk && typeof i[skName] === 'string')
      .filter(i => q.skPrefix === undefined || sortKey(i).startsWith(q.skPrefix))
      .filter(i => q.skFrom === undefined || sortKey(i) >= q.skFrom)
      .sort((a, b) => compare(sortKey(a), sortKey(b)) || compare(`${a.PK}|${a.SK}`, `${b.PK}|${b.SK}`));
    if (q.newestFirst) rows.reverse();
    // Like ExclusiveStartKey: resume strictly after the cursor's position, whether or not that item still exists.
    const position = (i: LedgerItem) => `${sortKey(i)}\u0000${i.PK}|${i.SK}`;
    const at = q.cursor ? position(q.cursor) : undefined;
    const after = (i: LedgerItem) => at === undefined || (q.newestFirst ? position(i) < at : position(i) > at);
    const remaining = rows.filter(after);
    const page = remaining.slice(0, q.limit);
    const last = page[page.length - 1];
    const more = q.limit < remaining.length;
    const cursor = more && last
      ? { PK: String(last.PK), SK: String(last.SK), ...(q.index && { [pkName]: String(last[pkName]), [skName]: String(last[skName]) }) }
      : undefined;
    return { items: clone(page), cursor };
  }

  async batchGet(keys: ReadonlyArray<{ PK: string; SK: string }>): Promise<LedgerItem[]> {
    this.before('batchGet');
    return keys
      .map(k => this.items.find(i => i.PK === k.PK && i.SK === k.SK))
      .filter((i): i is LedgerItem => i !== undefined)
      .map(clone);
  }

  async scanType(entityType: string, limit: number): Promise<{ items: LedgerItem[]; complete: boolean }> {
    this.before('scanType');
    const matches = this.items.filter(i => i.entity_type === entityType);
    return { items: clone(matches.slice(0, limit)), complete: matches.length <= limit };
  }
}

export class InMemoryRunDirectory implements RunDirectory {
  constructor(readonly rows: readonly RunInfo[]) {}

  async runs(ids: readonly string[]): Promise<ReadonlyMap<string, RunInfo>> {
    return new Map(this.rows.filter(r => ids.includes(r.run_id)).map(r => [r.run_id, clone(r)]));
  }
}
