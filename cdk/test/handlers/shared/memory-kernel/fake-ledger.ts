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
 * In-memory memory-kernel ledger for unit tests: the subset of DynamoDB
 * semantics the loader and writer rely on (consistent reads, the conditions
 * they use, transactions, ALL_OLD, GSI2 ordering and Limit). Unsupported
 * commands or conditions throw, so a code change cannot silently outgrow it.
 */

import * as assert from 'node:assert/strict';
import type { RunPackItem } from '../../../../src/handlers/shared/memory-kernel/ledger';

export type Item = Record<string, any>;
export type Command = { _type: string; input: Item };

const STUB_CONDITION = 'attribute_not_exists(PK) OR load_status <> :stub';
const NOT_EXISTS = 'attribute_not_exists(PK)';

function conditionalCheckFailed(): Error {
  return Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
}

const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

/**
 * Throw where the real DocumentClient (default marshall options) would: on a
 * nested undefined, or on a non-plain object such as a Date. Top-level
 * undefined attributes are skipped by lib-dynamodb, so they are allowed.
 */
function assertMarshallable(value: unknown, path: string, topLevel: boolean): void {
  if (value === undefined) {
    if (topLevel) return;
    throw new Error(`FakeLedger: undefined at ${path} (DocumentClient marshalling would throw)`);
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertMarshallable(v, `${path}[${i}]`, false));
    return;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`FakeLedger: non-plain object at ${path} (DocumentClient marshalling would throw)`);
  }
  for (const [k, v] of Object.entries(value)) assertMarshallable(v, `${path}.${k}`, false);
}

function assertItemMarshallable(item: Item): void {
  for (const [k, v] of Object.entries(item)) assertMarshallable(v, k, true);
}

export class FakeLedger {
  private static key(pk: string, sk: string): string {
    return `${pk}|${sk}`;
  }

  readonly items = new Map<string, Item>();
  /** Runs before each command; may throw to simulate a failure or mutate state to simulate a race. */
  before: (cmd: Command) => void = () => {};

  put(item: Item): void {
    this.items.set(FakeLedger.key(item.PK, item.SK), clone(item));
  }

  get(pk: string, sk: string): Item | undefined {
    return this.items.get(FakeLedger.key(pk, sk));
  }

  update(pk: string, sk: string, changes: Item): void {
    this.put({ ...this.get(pk, sk), ...changes });
  }

  /** Whether a Put's condition holds against the current item. */
  private putConditionHolds(input: Item): boolean {
    return this.conditionHolds(input.Item.PK, input.Item.SK, input);
  }

  /** Whether the condition of ``input`` holds against the item at ``pk``/``sk``. */
  private conditionHolds(pk: string, sk: string, input: Item): boolean {
    const old = this.get(pk, sk);
    switch (input.ConditionExpression) {
      case undefined: return true;
      case NOT_EXISTS: return old === undefined;
      case STUB_CONDITION: return !(old && old.load_status === input.ExpressionAttributeValues[':stub']);
      case '#status = :from':
        assert.deepEqual(input.ExpressionAttributeNames, { '#status': 'status' });
        return old !== undefined && old.status === input.ExpressionAttributeValues[':from'];
      default: throw new Error(`FakeLedger: unsupported condition ${input.ConditionExpression}`);
    }
  }

  async send(cmd: Command): Promise<Item> {
    this.before(cmd);
    const { input } = cmd;
    if (cmd._type !== 'TransactWrite') assert.equal(input.TableName, 'MemoryLedger');
    switch (cmd._type) {
      case 'Get':
        // Every ledger read the kernel makes on the base table must be strongly consistent.
        assert.equal(input.ConsistentRead, true);
        return { Item: clone(this.get(input.Key.PK, input.Key.SK)) };
      case 'Put': {
        assertItemMarshallable(input.Item);
        const old = this.get(input.Item.PK, input.Item.SK);
        if (!this.putConditionHolds(input)) throw conditionalCheckFailed();
        this.put(input.Item);
        return input.ReturnValues === 'ALL_OLD' ? { Attributes: clone(old) } : {};
      }
      case 'TransactWrite': {
        // Put and ConditionCheck only; a ConditionCheck writes nothing.
        const ops = input.TransactItems.map((entry: Item) => {
          const op = entry.Put ?? entry.ConditionCheck;
          if (!op || Object.keys(entry).length !== 1) throw new Error('FakeLedger: only Put and ConditionCheck are supported in transactions');
          assert.equal(op.TableName, 'MemoryLedger');
          if (entry.Put) assertItemMarshallable(op.Item);
          else assert.ok(op.ConditionExpression, 'a ConditionCheck needs a condition');
          const { PK, SK } = op.Item ?? op.Key;
          return { pk: PK, sk: SK, op, put: Boolean(entry.Put) };
        });
        // DynamoDB rejects a transaction that names one item twice.
        const keys = new Set(ops.map((o: Item) => FakeLedger.key(o.pk, o.sk)));
        assert.equal(keys.size, ops.length, 'FakeLedger: a transaction names one item twice');
        const codes = ops.map((o: Item) => (this.conditionHolds(o.pk, o.sk, o.op) ? 'None' : 'ConditionalCheckFailed'));
        if (codes.some((code: string) => code !== 'None')) {
          throw Object.assign(new Error('Transaction cancelled'), {
            name: 'TransactionCanceledException',
            CancellationReasons: codes.map((Code: string) => ({ Code })),
          });
        }
        ops.filter((o: Item) => o.put).forEach((o: Item) => this.put(o.op.Item));
        return {};
      }
      case 'Update': {
        // Setting or clearing index_ref, on a version in a given status.
        assert.equal(input.UpdateExpression, 'SET index_ref = :ref');
        const condition = /^#status = (:\w+)$/.exec(input.ConditionExpression);
        if (!condition) throw new Error(`FakeLedger: unsupported update condition ${input.ConditionExpression}`);
        assert.deepEqual(input.ExpressionAttributeNames, { '#status': 'status' });
        assertItemMarshallable(input.ExpressionAttributeValues);
        const current = this.get(input.Key.PK, input.Key.SK);
        if (!current || current.status !== input.ExpressionAttributeValues[condition[1]]) throw conditionalCheckFailed();
        this.update(input.Key.PK, input.Key.SK, { index_ref: input.ExpressionAttributeValues[':ref'] });
        return {};
      }
      case 'Delete':
        this.items.delete(FakeLedger.key(input.Key.PK, input.Key.SK));
        return {};
      case 'Query': {
        // `{PK} = :pk` with an optional `AND begins_with({SK}, :prefixName)`, on the
        // base table (strongly consistent) or a GSI (eventually consistent only).
        const match = /^(\w+) = :pk(?: AND begins_with\((\w+), (:\w+)\))?$/.exec(input.KeyConditionExpression);
        if (!match) throw new Error(`FakeLedger: unsupported key condition ${input.KeyConditionExpression}`);
        const [, pkAttr, skAttr, prefixName] = match;
        const index: string | undefined = input.IndexName;
        if (index) {
          // DynamoDB rejects ConsistentRead on a GSI.
          assert.ok(['GSI1', 'GSI2', 'GSI3'].includes(index), `unexpected index ${index}`);
          assert.equal(input.ConsistentRead, undefined);
          assert.equal(pkAttr, `${index}PK`);
          if (skAttr) assert.equal(skAttr, `${index}SK`);
        } else {
          assert.equal(input.ConsistentRead, true);
          assert.equal(pkAttr, 'PK');
          if (skAttr) assert.equal(skAttr, 'SK');
        }
        const values = input.ExpressionAttributeValues;
        const sortAttr = index ? `${index}SK` : 'SK';
        let rows = [...this.items.values()]
          .filter(i => i[pkAttr] === values[':pk'] && (!skAttr || String(i[skAttr] ?? '').startsWith(values[prefixName])))
          .sort((a, b) => String(a[sortAttr]).localeCompare(String(b[sortAttr])));
        if (input.ScanIndexForward === false) rows.reverse();
        if (input.Limit) rows = rows.slice(0, input.Limit);
        return { Items: clone(rows) };
      }
      default:
        throw new Error(`FakeLedger: unsupported command ${cmd._type}`);
    }
  }

  manifest(runId: string): RunPackItem | undefined {
    return this.get(`FAC#f-default#RUN#${runId}`, `PACK#pk_${runId}`) as RunPackItem | undefined;
  }

  loadItems(runId: string): Item[] {
    return [...this.items.values()].filter(i => i.entity_type === 'load' && i.run_id === runId);
  }

  ofType(entityType: string): Item[] {
    return [...this.items.values()].filter(i => i.entity_type === entityType);
  }
}

/** One ``agent_tool_call`` event's metadata, as the agent writes it. */
export interface ToolCall {
  readonly tool_name: string;
  readonly tool_input_preview: string;
}

/** A harmless call: the tool log of a run with no calls of its own shows it read nothing untrusted. */
const READ_CALL: ToolCall = { tool_name: 'Read', tool_input_preview: "{'file_path': '/workspace/task1/Makefile'}" };

/**
 * The TaskEvents table as the writer reads it: each run's ``agent_tool_call``
 * events, by one strongly consistent Query per page. A run with no entry in
 * ``calls`` made {@link READ_CALL} only. ``pageSize`` splits the events into pages.
 */
export class FakeToolLog {
  readonly calls = new Map<string, ToolCall[]>();
  pageSize = 100;

  async send(cmd: Command): Promise<Item> {
    const { input } = cmd;
    assert.equal(cmd._type, 'Query');
    assert.equal(input.TableName, 'TaskEvents');
    assert.equal(input.KeyConditionExpression, 'task_id = :tid');
    assert.equal(input.FilterExpression, 'event_type = :type');
    assert.equal(input.ExpressionAttributeValues[':type'], 'agent_tool_call');
    assert.equal(input.ConsistentRead, true);
    const taskId: string = input.ExpressionAttributeValues[':tid'];
    const calls = this.calls.get(taskId) ?? [READ_CALL];
    const start = input.ExclusiveStartKey ? Number(input.ExclusiveStartKey.event_id) : 0;
    const end = start + this.pageSize;
    return {
      Items: calls.slice(start, end).map(metadata => ({ metadata: clone(metadata) })),
      ...(end < calls.length && { LastEvaluatedKey: { task_id: taskId, event_id: String(end) } }),
    };
  }
}

/** Route a DocumentClient command to the fake that owns its table. */
export function routeTables(ledger: FakeLedger, toolLog: FakeToolLog): (cmd: Command) => Promise<Item> {
  return cmd => (cmd.input.TableName === 'TaskEvents' ? toolLog.send(cmd) : ledger.send(cmd));
}
