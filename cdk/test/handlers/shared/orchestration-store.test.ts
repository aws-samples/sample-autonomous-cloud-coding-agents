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

import { GetCommand, BatchWriteCommand, PutCommand, UpdateCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { SubIssueNode } from '../../../src/handlers/shared/linear-subissue-fetch';
import { discoverOrchestration } from '../../../src/handlers/shared/orchestration-discovery';
import {
  seedOrchestration,
  setRetryCommentId,
  setStatusCommentHash,
  extendOrchestration,
  deriveOrchestrationId,
  OrchestrationIdCollisionError,
  claimRollup,
  clearRollupClaim,
  claimCommentAck,
  loadOrchestration,
  findOrchestrationChildByBranch,
} from '../../../src/handlers/shared/orchestration-store';

jest.mock('../../../src/handlers/shared/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const child = (id: string, depends_on: string[] = [], extra: Partial<SubIssueNode> = {}): SubIssueNode => ({
  id,
  depends_on,
  ...extra,
});

interface MockDdb {
  send: jest.Mock;
}

function makeDdb(): MockDdb {
  return { send: jest.fn() };
}

const TABLE = 'OrchestrationTable';
const NOW = '2026-06-09T12:00:00.000Z';
const RC = { platform_user_id: 'platform-user-1' };

/** The meta row a seed wrote: the one row it sends in a request of its own. */
const metaRowOf = (ddb: MockDdb): Record<string, unknown> => ddb.send.mock.calls
  .map((c) => c[0])
  .find((cmd) => cmd instanceof PutCommand)!.input.Item!;

describe('deriveOrchestrationId', () => {
  test('is deterministic for the same parent id', () => {
    expect(deriveOrchestrationId('ISSUE-123')).toBe(deriveOrchestrationId('ISSUE-123'));
  });

  test('differs for different parent ids', () => {
    expect(deriveOrchestrationId('A')).not.toBe(deriveOrchestrationId('B'));
  });

  test('is prefixed and fixed-length', () => {
    const id = deriveOrchestrationId('anything');
    expect(id).toMatch(/^orch_[0-9a-f]{32}$/);
  });
});

describe('seedOrchestration — first write', () => {
  test('writes one row per child plus a meta row', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce({ Item: undefined }) // GetCommand: no existing meta
      .mockResolvedValueOnce({}); // BatchWrite

    const result = await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A'), child('B', ['A'])],
      now: NOW,
      releaseContext: RC,
    });

    expect(result.alreadyExisted).toBe(false);
    // 2 children + 1 meta row.
    expect(result.rowsWritten).toBe(3);
    expect(result.orchestrationId).toBe(deriveOrchestrationId('PARENT'));

    // First call is the idempotency GetCommand.
    expect(ddb.send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    // Second is the BatchWrite of the child rows.
    const batch = ddb.send.mock.calls[1][0];
    expect(batch).toBeInstanceOf(BatchWriteCommand);
    const puts = batch.input.RequestItems[TABLE];
    expect(puts).toHaveLength(2);
    // Third, after them and in a request of its own, the meta row.
    const meta = ddb.send.mock.calls[2][0];
    expect(meta).toBeInstanceOf(PutCommand);
    expect(meta.input).toMatchObject({ TableName: TABLE, Item: { sub_issue_id: '#meta', child_count: 2 } });
    expect(ddb.send).toHaveBeenCalledTimes(3);
  });

  test('fails when the meta row cannot be written: the caller must not start an epic that does not exist', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce({ Item: undefined }) // GetCommand: no existing meta
      .mockResolvedValueOnce({}) // BatchWrite: the child rows
      .mockRejectedValueOnce(new Error('ProvisionedThroughputExceededException')); // Put: the meta row

    await expect(seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A'), child('B', ['A'])],
      now: NOW,
      releaseContext: RC,
    })).rejects.toThrow('ProvisionedThroughputExceededException');
  });

  test('roots get child_status=ready, blocked children get blocked', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A'), child('B', ['A'])],
      now: NOW,
      releaseContext: RC,
    });

    const puts = ddb.send.mock.calls[1][0].input.RequestItems[TABLE] as Array<{ PutRequest: { Item: Record<string, unknown> } }>;
    const byId = Object.fromEntries(puts.map((p) => [p.PutRequest.Item.sub_issue_id, p.PutRequest.Item]));
    expect(byId.A.child_status).toBe('ready');
    expect(byId.B.child_status).toBe('blocked');
    expect(byId.B.depends_on).toEqual(['A']);
  });

  test('persists linear_identifier and title when present', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A', [], { identifier: 'ENG-1', title: 'Do thing' })],
      now: NOW,
      releaseContext: RC,
    });

    const puts = ddb.send.mock.calls[1][0].input.RequestItems[TABLE] as Array<{ PutRequest: { Item: Record<string, unknown> } }>;
    const a = puts.find((p) => p.PutRequest.Item.sub_issue_id === 'A')!.PutRequest.Item;
    expect(a.linear_identifier).toBe('ENG-1');
    expect(a.title).toBe('Do thing');
  });

  test('persists the planner description onto the child row (and omits an empty one)', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [
        child('A', [], { title: 'Dashboard', description: 'Create `dashboard.html` at the root.' }),
        child('B', [], { title: 'No scope' }), // no description
      ],
      now: NOW,
      releaseContext: RC,
    });

    const puts = ddb.send.mock.calls[1][0].input.RequestItems[TABLE] as Array<{ PutRequest: { Item: Record<string, unknown> } }>;
    const a = puts.find((p) => p.PutRequest.Item.sub_issue_id === 'A')!.PutRequest.Item;
    const b = puts.find((p) => p.PutRequest.Item.sub_issue_id === 'B')!.PutRequest.Item;
    expect(a.description).toBe('Create `dashboard.html` at the root.');
    expect(b).not.toHaveProperty('description'); // absent, not an empty string
  });

  test('persists adapter-owned channel metadata on the child row', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'ENG-1',
      credentialsRef: 'cloud-1',
      repo: 'o/r',
      children: [child('ENG-2', [], {
        channel_metadata: {
          jira_cloud_id: 'cloud-1',
          jira_issue_key: 'ENG-2',
        },
      })],
      now: NOW,
      releaseContext: { ...RC, channel_source: 'jira' },
    });

    const puts = ddb.send.mock.calls[1][0].input.RequestItems[TABLE] as Array<{ PutRequest: { Item: Record<string, unknown> } }>;
    const row = puts.find((put) => put.PutRequest.Item.sub_issue_id === 'ENG-2')!.PutRequest.Item;
    expect(row.channel_metadata).toEqual({
      jira_cloud_id: 'cloud-1',
      jira_issue_key: 'ENG-2',
    });
  });

  test('chunks BatchWrite into groups of 25', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValue({}); // Get + all batches
    ddb.send.mockResolvedValueOnce({ Item: undefined }); // first call = Get

    // 30 children → 2 batches (25 + 5); the meta row follows on its own.
    const children = Array.from({ length: 30 }, (_, i) => child(`C${i}`));
    const result = await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children,
      now: NOW,
      releaseContext: RC,
    });

    expect(result.rowsWritten).toBe(31);
    // 1 Get + 2 BatchWrite + 1 Put = 4 sends.
    expect(ddb.send.mock.calls.map((c) => c[0].constructor.name)).toEqual([
      'GetCommand', 'BatchWriteCommand', 'BatchWriteCommand', 'PutCommand',
    ]);
    const batches = ddb.send.mock.calls.slice(1, 3).map((c) => c[0].input.RequestItems[TABLE].length);
    expect(batches).toEqual([25, 5]);
  });

  test('includes ttl on rows when provided', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC,
      ttl: 9999999999,
    });

    const puts = ddb.send.mock.calls[1][0].input.RequestItems[TABLE] as Array<{ PutRequest: { Item: Record<string, unknown> } }>;
    expect(puts.every((p) => p.PutRequest.Item.ttl === 9999999999)).toBe(true);
    expect(metaRowOf(ddb).ttl).toBe(9999999999);
  });

  test('persists channel_source on the meta row when supplied (so feedback goes back to the right surface)', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: { platform_user_id: 'u1', channel_source: 'linear' },
    });

    expect(metaRowOf(ddb).channel_source).toBe('linear');
  });

  test('omits channel_source from the meta row when not supplied (back-compat)', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC, // no channel_source
    });

    const meta = metaRowOf(ddb);
    expect(meta.sub_issue_id).toBe('#meta');
    expect(meta.channel_source).toBeUndefined();
  });
});

describe('rows that DynamoDB hands back unprocessed', () => {
  // A BatchWriteItem that is throttled answers 200 and returns the puts it did
  // not make in UnprocessedItems. Nothing resends them: left unread, the epic
  // was short of child rows while its meta row and the log said "seeded".
  type Put = { PutRequest: { Item: Record<string, unknown> } };
  const puts = (ddb: MockDdb): Put[][] => ddb.send.mock.calls
    .map((c) => c[0])
    .filter((cmd) => cmd instanceof BatchWriteCommand)
    .map((cmd) => cmd.input.RequestItems![TABLE] as Put[]);
  const ids = (batch: Put[]) => batch.map((put) => put.PutRequest.Item.sub_issue_id);
  /** Answers every BatchWrite by handing back the puts that ``keep`` selects. */
  const throttled = (keep: (put: Put) => boolean) => async (cmd: unknown) => {
    if (cmd instanceof GetCommand) return { Item: undefined };
    if (cmd instanceof QueryCommand) {
      return { Items: [{ orchestration_id: deriveOrchestrationId('PARENT'), sub_issue_id: '#meta', repo: 'o/r', platform_user_id: 'u1' }] };
    }
    if (!(cmd instanceof BatchWriteCommand)) return {};
    const unprocessed = (cmd.input.RequestItems![TABLE] as Put[]).filter(keep);
    return unprocessed.length > 0 ? { UnprocessedItems: { [TABLE]: unprocessed } } : {};
  };
  const seed = (ddb: MockDdb, children: SubIssueNode[]) => seedOrchestration({
    ddb: ddb as never,
    tableName: TABLE,
    parentIssueRef: 'PARENT',
    credentialsRef: 'WS',
    repo: 'o/r',
    children,
    now: NOW,
    releaseContext: RC,
  });

  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  test('the seed sends them again, after a pause, and only them', async () => {
    const ddb = makeDdb();
    let answers = 0;
    // The first answer hands A back; the second takes it.
    ddb.send.mockImplementation(throttled((put) => put.PutRequest.Item.sub_issue_id === 'A' && (answers += 1) === 1));

    const seeding = seed(ddb, [child('A'), child('B', ['A'])]);
    await jest.advanceTimersByTimeAsync(99);
    expect(puts(ddb)).toHaveLength(1); // not resent at once: a throttled table needs the pause
    await jest.advanceTimersByTimeAsync(1);

    expect((await seeding).rowsWritten).toBe(3);
    expect(puts(ddb).map(ids)).toEqual([['A', 'B'], ['A']]);
    // The meta row follows once every sub-issue is stored.
    expect(ddb.send.mock.calls.map((c) => c[0].constructor.name)).toEqual([
      'GetCommand', 'BatchWriteCommand', 'BatchWriteCommand', 'PutCommand',
    ]);
  });

  test('an extend sends them again before it counts the new rows on the meta row', async () => {
    const ddb = makeDdb();
    let answers = 0;
    ddb.send.mockImplementation(throttled((put) => put.PutRequest.Item.sub_issue_id === 'B' && (answers += 1) === 1));

    const extending = extendOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      graph: [child('A'), child('B')],
      now: NOW,
    });
    await jest.advanceTimersByTimeAsync(100);

    expect((await extending).addedSubIssueIds).toEqual(['A', 'B']);
    expect(puts(ddb).map(ids)).toEqual([['A', 'B'], ['B']]);
    const sent = ddb.send.mock.calls.map((c) => c[0].constructor.name);
    expect(sent).toEqual(['QueryCommand', 'BatchWriteCommand', 'BatchWriteCommand', 'UpdateCommand']);
  });

  test('rows that stay unprocessed fail the seed after five attempts, before any later row is sent', async () => {
    const ddb = makeDdb();
    // 30 children: two requests. A row of the first one is never taken.
    ddb.send.mockImplementation(throttled((put) => put.PutRequest.Item.sub_issue_id === 'C7'));

    const outcome = seed(ddb, Array.from({ length: 30 }, (_, i) => child(`C${i}`)))
      .then(() => 'seeded', (err: Error) => err.message);
    await jest.advanceTimersByTimeAsync(100 + 200 + 400 + 800);

    // Five attempts at the first request, with growing pauses between them...
    expect(puts(ddb).map((batch) => batch.length)).toEqual([25, 1, 1, 1, 1]);
    // ...and no more, however long one waits.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(puts(ddb)).toHaveLength(5);
    // Nothing after that request was sent, the meta row least of all: a
    // re-applied trigger finds no orchestration and seeds again.
    expect(ddb.send.mock.calls.some((c) => c[0] instanceof PutCommand)).toBe(false);
    expect(await outcome).toBe('1 orchestration row(s) were not written: DynamoDB left them unprocessed 5 times');
  });

  test.each([
    ['a first trigger', undefined, 'Could not persist the orchestration graph. Please re-apply the trigger.'],
    ['a re-trigger that adds a sub-issue', { sub_issue_id: '#meta' }, 'Could not extend the orchestration graph. Please re-apply the trigger.'],
  ])('what the caller of %s is told when rows stay unprocessed', async (_name, existingMeta, message) => {
    // Through discovery, as the webhook processors call it: they post this text
    // on the issue and start nothing.
    const ddb = makeDdb();
    const answer = throttled(() => true);
    ddb.send.mockImplementation(async (cmd: unknown) => (cmd instanceof GetCommand ? { Item: existingMeta } : answer(cmd)));

    const discovering = discoverOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      now: NOW,
      releaseContext: RC,
      graphSource: async () => ({ kind: 'ok', parentIssueId: 'PARENT', children: [child('A')] }),
    });
    await jest.advanceTimersByTimeAsync(60_000);

    expect(await discovering).toEqual({ kind: 'error', message });
    expect(ddb.send.mock.calls.some((c) => c[0] instanceof UpdateCommand)).toBe(false); // no child_count for rows that are not there
  });

  test('a seed that gives up on a sub-issue stores no meta row, and the re-applied trigger seeds again', async () => {
    // A table that keeps what it is sent, except A while it is throttled. One
    // request may be answered with any part of its puts stored: a meta row sent
    // next to the sub-issues was stored while A was handed back, and that row
    // is what says the epic exists.
    const rows = new Map<unknown, Record<string, unknown>>();
    let throttling = true;
    const ddb = makeDdb();
    ddb.send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetCommand) return { Item: rows.get(cmd.input.Key!.sub_issue_id) };
      if (cmd instanceof PutCommand) rows.set(cmd.input.Item!.sub_issue_id, cmd.input.Item!);
      if (!(cmd instanceof BatchWriteCommand)) return {};
      const sent = cmd.input.RequestItems![TABLE] as Put[];
      const unprocessed = sent.filter((put) => throttling && put.PutRequest.Item.sub_issue_id === 'A');
      for (const put of sent) {
        if (!unprocessed.includes(put)) rows.set(put.PutRequest.Item.sub_issue_id, put.PutRequest.Item);
      }
      return unprocessed.length > 0 ? { UnprocessedItems: { [TABLE]: unprocessed } } : {};
    });
    const children = [child('A'), child('B', ['A'])];

    const first = seed(ddb, children).then(() => 'seeded', (err: Error) => err.message);
    await jest.advanceTimersByTimeAsync(60_000);

    expect(await first).toBe('1 orchestration row(s) were not written: DynamoDB left them unprocessed 5 times');
    // B is stored and waits for A, which is not. With no meta row nothing reads
    // these rows as an epic: the sweep starts nothing, and the trigger is not
    // answered "already seeded".
    expect([...rows.keys()]).toEqual(['B']);

    throttling = false;
    expect(await seed(ddb, children)).toMatchObject({ alreadyExisted: false, rowsWritten: 3 });
    expect([...rows.keys()].sort()).toEqual(['#meta', 'A', 'B']);
  });

  test('the pause doubles: the third attempt comes 200 ms after the second', async () => {
    const ddb = makeDdb();
    ddb.send.mockImplementation(throttled((put) => put.PutRequest.Item.sub_issue_id === 'A'));
    const outcome = seed(ddb, [child('A')]).then(() => 'seeded', (err: Error) => err.message);

    await jest.advanceTimersByTimeAsync(100);
    expect(puts(ddb)).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(199);
    expect(puts(ddb)).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(puts(ddb)).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(puts(ddb)).toHaveLength(5);
    expect(await outcome).toMatch(/^1 orchestration row\(s\) were not written/);
  });
});

describe("seedOrchestration — the project's trigger label round-trips", () => {
  test('a supplied trigger_label is persisted on the meta row and read back', async () => {
    // The epic panel's retry hint must name the label that actually FIRES, and
    // that label is per-project configurable. Seed time is the only point where
    // the project mapping is in hand — the reconciler works from this row and has
    // no project id to look one up with — so if it is not persisted here the panel
    // can only ever show the platform default, which is wrong for any project that
    // renamed its label.
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});

    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: { ...RC, trigger_label: 'ship' },
    });

    const meta = metaRowOf(ddb);
    expect(meta.sub_issue_id).toBe('#meta');
    expect(meta.trigger_label).toBe('ship');
  });

  test('an absent trigger_label writes no attribute (older rows load fine)', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});
    await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC,
    });
    const meta = metaRowOf(ddb);
    expect(meta.sub_issue_id).toBe('#meta');
    expect('trigger_label' in meta).toBe(false);
  });
});

describe('seedOrchestration — idempotent replay', () => {
  test('skips writing when a meta row already exists', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Item: { orchestration_id: 'x', sub_issue_id: '#meta' } });

    const result = await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A'), child('B', ['A'])],
      now: NOW,
      releaseContext: RC,
    });

    expect(result.alreadyExisted).toBe(true);
    expect(result.rowsWritten).toBe(0);
    // Only the Get fired — no BatchWrite.
    expect(ddb.send).toHaveBeenCalledTimes(1);
    expect(ddb.send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
  });

  test('a row that records the SAME owner is a replay, not a collision', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Item: {
        orchestration_id: 'x',
        sub_issue_id: '#meta',
        parent_issue_ref: 'PARENT',
        credentials_ref: 'WS',
      },
    });

    const result = await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC,
    });

    expect(result.alreadyExisted).toBe(true);
  });

  test('recognises the owner under the LEGACY attribute names too', async () => {
    // A row written before the neutral names existed still records who owns it.
    // Reading only the new names would see "no owner recorded" and wave a genuine
    // cross-tenant collision through, so this fixture is a legacy row whose owner
    // DIFFERS — the case that distinguishes reading both names from reading one.
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Item: {
        orchestration_id: 'x',
        sub_issue_id: '#meta',
        parent_linear_issue_id: 'PARENT',
        linear_workspace_id: 'OTHER-TENANT',
      },
    });

    await expect(seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC,
    })).rejects.toThrow(OrchestrationIdCollisionError);
  });

  test('a legacy row with MATCHING legacy owner fields still replays', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Item: {
        orchestration_id: 'x',
        sub_issue_id: '#meta',
        parent_linear_issue_id: 'PARENT',
        linear_workspace_id: 'WS',
      },
    });

    const result = await seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC,
    });

    expect(result.alreadyExisted).toBe(true);
  });

  test('REFUSES to adopt an orchestration owned by a different tenant', async () => {
    // The id is derived from the parent ref alone, so a surface whose refs are
    // only project-unique would let two tenants derive the same id — and the
    // replay gate would hand the second one the first one's children, releasing
    // work against the other tenant's repo under the other tenant's credentials.
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Item: {
        orchestration_id: 'x',
        sub_issue_id: '#meta',
        parent_issue_ref: 'PARENT',
        credentials_ref: 'OTHER-TENANT',
      },
    });

    await expect(seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC,
    })).rejects.toThrow(OrchestrationIdCollisionError);

    // Nothing written — refusing must not half-seed.
    expect(ddb.send).toHaveBeenCalledTimes(1);
  });

  test('REFUSES when the id is held by a different parent issue', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Item: {
        orchestration_id: 'x',
        sub_issue_id: '#meta',
        parent_issue_ref: 'SOME-OTHER-EPIC',
        credentials_ref: 'WS',
      },
    });

    await expect(seedOrchestration({
      ddb: ddb as never,
      tableName: TABLE,
      parentIssueRef: 'PARENT',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: RC,
    })).rejects.toThrow(OrchestrationIdCollisionError);
  });
});

describe('claimRollup — exactly-once parent rollup', () => {
  test('first claim wins (conditional write succeeds) → true', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({});
    const won = await claimRollup(ddb as never, TABLE, 'orch_1', NOW);
    expect(won).toBe(true);
    const cmd = ddb.send.mock.calls[0][0] as UpdateCommand;
    expect(cmd).toBeInstanceOf(UpdateCommand);
    expect(cmd.input.ConditionExpression).toContain('attribute_not_exists(rollup_posted_at)');
    expect(cmd.input.Key).toMatchObject({ sub_issue_id: '#meta' });
  });

  test('second claim loses (ConditionalCheckFailed) → false, no throw', async () => {
    const ddb = makeDdb();
    const e = Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    ddb.send.mockRejectedValueOnce(e);
    const won = await claimRollup(ddb as never, TABLE, 'orch_1', NOW);
    expect(won).toBe(false);
  });

  test('non-conditional error propagates', async () => {
    const ddb = makeDdb();
    ddb.send.mockRejectedValueOnce(new Error('throttle'));
    await expect(claimRollup(ddb as never, TABLE, 'orch_1', NOW)).rejects.toThrow('throttle');
  });
});

describe('clearRollupClaim — release the claim so a re-completing epic re-settles', () => {
  test('REMOVEs rollup_posted_at on the meta row (unconditional, idempotent)', async () => {
    const ddb = { send: jest.fn().mockResolvedValueOnce({}) };
    await clearRollupClaim(ddb as never, TABLE, 'orch_1', NOW);
    const cmd = ddb.send.mock.calls[0][0] as UpdateCommand;
    expect(cmd).toBeInstanceOf(UpdateCommand);
    expect(cmd.input.UpdateExpression).toContain('REMOVE rollup_posted_at');
    expect(cmd.input.Key).toMatchObject({ sub_issue_id: '#meta', orchestration_id: 'orch_1' });
    // No conditional — a no-op when already absent.
    expect(cmd.input.ConditionExpression).toBeUndefined();
  });
});

describe('claimCommentAck — exactly-once per comment, so a redelivered webhook is deduped', () => {
  test('first delivery wins → true, conditional create-once on a per-comment SK + TTL', async () => {
    const ddb = { send: jest.fn().mockResolvedValueOnce({}) };
    const won = await claimCommentAck(ddb as never, TABLE, 'orch_1', 'cmt-9', NOW, 1781800000);
    expect(won).toBe(true);
    const cmd = ddb.send.mock.calls[0][0] as UpdateCommand;
    expect(cmd).toBeInstanceOf(UpdateCommand);
    expect(cmd.input.Key).toMatchObject({ orchestration_id: 'orch_1', sub_issue_id: 'ack#cmt-9' });
    expect(cmd.input.ConditionExpression).toContain('attribute_not_exists(orchestration_id)');
    expect(cmd.input.ExpressionAttributeValues).toMatchObject({ ':ttl': 1781800000 });
    // ``ttl`` is a DynamoDB reserved keyword — must be aliased, else the write
    // 400s with ValidationException. Observed in practice: the unaliased form
    // errored out the whole handler, silently dropping the comment.
    expect(cmd.input.ExpressionAttributeNames).toMatchObject({ '#ttl': 'ttl' });
    expect(cmd.input.UpdateExpression).toContain('#ttl');
  });

  test('redelivery of the same comment loses (ConditionalCheckFailed) → false, no throw', async () => {
    const ddb = { send: jest.fn().mockRejectedValueOnce(Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' })) };
    expect(await claimCommentAck(ddb as never, TABLE, 'orch_1', 'cmt-9', NOW, 1781800000)).toBe(false);
  });

  test('non-conditional error propagates', async () => {
    const ddb = { send: jest.fn().mockRejectedValueOnce(new Error('throttle')) };
    await expect(claimCommentAck(ddb as never, TABLE, 'orch_1', 'cmt-9', NOW, 1781800000)).rejects.toThrow('throttle');
  });
});

describe('renamed row attributes stay readable across the rename', () => {
  // Rows already in the table outlive the deploy that renames an attribute, so an
  // epic mid-flight when the rename ships must still load and settle. These pin
  // BOTH spellings, and the fact that a row carrying only the legacy names loads
  // is the actual back-compat guarantee.
  // Named for what it builds — a persisted ROW — to keep it distinct from the
  // file-level `child`, which builds a SubIssueNode (an input, not a row).
  const childRow = (extra: Record<string, unknown>) => ({
    orchestration_id: 'orch_1', sub_issue_id: 'uuid-A', depends_on: [], child_status: 'succeeded', ...extra,
  });

  test('a row written BEFORE the rename (legacy names only) still loads', async () => {
    const ddb = {
      send: jest.fn().mockResolvedValueOnce({
        Items: [
          {
            orchestration_id: 'orch_1',
            sub_issue_id: '#meta',
            repo: 'o/r',
            platform_user_id: 'u1',
            child_count: 1,
            parent_linear_issue_id: 'P-old',
            linear_workspace_id: 'WS-old',
          },
          childRow({ parent_linear_issue_id: 'P-old', linear_workspace_id: 'WS-old', linear_identifier: 'ENG-1' }),
        ],
      }),
    };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap!.meta.parent_issue_ref).toBe('P-old');
    expect(snap!.meta.credentials_ref).toBe('WS-old');
    expect(snap!.children[0].parent_issue_ref).toBe('P-old');
    expect(snap!.children[0].credentials_ref).toBe('WS-old');
    expect(snap!.children[0].display_id).toBe('ENG-1');
  });

  test('a row written AFTER the rename (neutral names only) loads too', async () => {
    const ddb = {
      send: jest.fn().mockResolvedValueOnce({
        Items: [
          {
            orchestration_id: 'orch_1',
            sub_issue_id: '#meta',
            repo: 'o/r',
            platform_user_id: 'u1',
            child_count: 1,
            parent_issue_ref: 'P-new',
            credentials_ref: 'WS-new',
          },
          childRow({ parent_issue_ref: 'P-new', credentials_ref: 'WS-new', display_id: 'ENG-2' }),
        ],
      }),
    };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap!.meta.parent_issue_ref).toBe('P-new');
    expect(snap!.meta.credentials_ref).toBe('WS-new');
    expect(snap!.children[0].parent_issue_ref).toBe('P-new');
    expect(snap!.children[0].credentials_ref).toBe('WS-new');
    expect(snap!.children[0].display_id).toBe('ENG-2');
  });

  test('the neutral name wins when a row carries both', async () => {
    const ddb = {
      send: jest.fn().mockResolvedValueOnce({
        Items: [
          {
            orchestration_id: 'orch_1',
            sub_issue_id: '#meta',
            repo: 'o/r',
            platform_user_id: 'u1',
            child_count: 1,
            parent_issue_ref: 'P-new',
            parent_linear_issue_id: 'P-old',
            credentials_ref: 'WS-new',
            linear_workspace_id: 'WS-old',
          },
          childRow({ parent_issue_ref: 'P-new', parent_linear_issue_id: 'P-old' }),
        ],
      }),
    };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap!.meta.parent_issue_ref).toBe('P-new');
    expect(snap!.meta.credentials_ref).toBe('WS-new');
    expect(snap!.children[0].parent_issue_ref).toBe('P-new');
  });
});

describe("loadOrchestration — the project's trigger label is hydrated", () => {
  test('a persisted trigger_label reaches release_context so the panel can name it', async () => {
    // Persisting it is only half the job: if the load path drops the attribute the
    // panel still falls back to the platform default and the retry hint still names
    // a label that may not fire.
    const ddb = {
      send: jest.fn().mockResolvedValue({
        Items: [
          {
            orchestration_id: 'orch_1',
            sub_issue_id: '#meta',
            repo: 'o/r',
            platform_user_id: 'u1',
            child_count: 1,
            parent_issue_ref: 'P',
            credentials_ref: 'WS',
            trigger_label: 'ship',
          },
          {
            orchestration_id: 'orch_1',
            sub_issue_id: 'uuid-A',
            depends_on: [],
            child_status: 'succeeded',
            parent_issue_ref: 'P',
            credentials_ref: 'WS',
            repo: 'o/r',
          },
        ],
      }),
    };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap!.meta.release_context.trigger_label).toBe('ship');
  });

  test('an absent trigger_label leaves release_context without one (older rows)', async () => {
    const ddb = {
      send: jest.fn().mockResolvedValue({
        Items: [
          {
            orchestration_id: 'orch_1',
            sub_issue_id: '#meta',
            repo: 'o/r',
            platform_user_id: 'u1',
            child_count: 1,
            parent_issue_ref: 'P',
            credentials_ref: 'WS',
          },
          {
            orchestration_id: 'orch_1',
            sub_issue_id: 'uuid-A',
            depends_on: [],
            child_status: 'succeeded',
            parent_issue_ref: 'P',
            credentials_ref: 'WS',
            repo: 'o/r',
          },
        ],
      }),
    };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap!.meta.release_context.trigger_label).toBeUndefined();
  });
});

describe("loadOrchestration — the meta row's own time stamp", () => {
  // The seed, an extend and every re-open stamp the meta row; no child row is
  // written when a comment re-opens an epic. The reconciler measures how long
  // ago the epic ended from the latest stamp, so this one has to be loaded.
  const metaRow = {
    orchestration_id: 'orch_1',
    sub_issue_id: '#meta',
    repo: 'o/r',
    platform_user_id: 'u1',
    child_count: 0,
    parent_issue_ref: 'P',
    credentials_ref: 'WS',
  };

  test('a meta row carries its updated_at', async () => {
    const ddb = { send: jest.fn().mockResolvedValue({ Items: [{ ...metaRow, updated_at: NOW }] }) };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap!.meta.updated_at).toBe(NOW);
  });

  test('a meta row without the attribute has no such member', async () => {
    const ddb = { send: jest.fn().mockResolvedValue({ Items: [metaRow] }) };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap!.meta).not.toHaveProperty('updated_at');
  });
});

describe('loadOrchestration — dedup marker rows are not children', () => {
  test('excludes ack#<commentId> marker rows from children (only real sub-issues count)', async () => {
    const ddb = {
      send: jest.fn().mockResolvedValueOnce({
        Items: [
          { orchestration_id: 'orch_1', sub_issue_id: '#meta', parent_linear_issue_id: 'P', linear_workspace_id: 'WS', repo: 'o/r', platform_user_id: 'u1', child_count: 2 },
          { orchestration_id: 'orch_1', sub_issue_id: 'uuid-A', depends_on: [], child_status: 'succeeded' },
          { orchestration_id: 'orch_1', sub_issue_id: 'orch_1__integration', depends_on: ['uuid-A'], child_status: 'succeeded' },
          { orchestration_id: 'orch_1', sub_issue_id: 'ack#cmt-9', acked_at: NOW, ttl: 1781800000 }, // marker — must NOT be a child
        ],
      }),
    };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap).not.toBeNull();
    const ids = snap!.children.map((c) => c.sub_issue_id).sort();
    expect(ids).toEqual(['orch_1__integration', 'uuid-A']); // ack# row excluded; integration kept
  });

  test('round-trips pre_screened_attachments through the meta row', async () => {
    const att = {
      attachment_id: 'a1',
      type: 'file',
      content_type: 'application/pdf',
      filename: 'spec.pdf',
      s3_key: 'attachments/u1/epic-P/a1/spec.pdf',
      s3_version_id: 'v1',
      size_bytes: 42,
      screening: { status: 'passed', screened_at: NOW },
      checksum_sha256: 'x'.repeat(64),
    };
    // Seed writes the JSON string onto the meta row.
    const seedDdb = makeDdb();
    seedDdb.send.mockResolvedValueOnce({ Item: undefined }).mockResolvedValueOnce({});
    await seedOrchestration({
      ddb: seedDdb as never,
      tableName: TABLE,
      parentIssueRef: 'P',
      credentialsRef: 'WS',
      repo: 'o/r',
      children: [child('A')],
      now: NOW,
      releaseContext: { platform_user_id: 'u1', pre_screened_attachments: [att as never] },
    });
    const metaPut = metaRowOf(seedDdb);
    expect(metaPut.sub_issue_id).toBe('#meta');
    expect(typeof metaPut.pre_screened_attachments_json).toBe('string');

    // Load parses it back into release_context.pre_screened_attachments.
    const loadDdb = {
      send: jest.fn().mockResolvedValueOnce({
        Items: [
          { orchestration_id: 'orch_1', sub_issue_id: '#meta', parent_linear_issue_id: 'P', linear_workspace_id: 'WS', repo: 'o/r', platform_user_id: 'u1', child_count: 1, pre_screened_attachments_json: JSON.stringify([att]) },
          { orchestration_id: 'orch_1', sub_issue_id: 'uuid-A', depends_on: [], child_status: 'ready' },
        ],
      }),
    };
    const snap = await loadOrchestration(loadDdb as never, TABLE, 'orch_1');
    expect(snap!.meta.release_context.pre_screened_attachments).toHaveLength(1);
    expect(snap!.meta.release_context.pre_screened_attachments![0].s3_key).toBe('attachments/u1/epic-P/a1/spec.pdf');
  });

  test('a malformed pre_screened_attachments_json degrades to no attachments (best-effort)', async () => {
    const loadDdb = {
      send: jest.fn().mockResolvedValueOnce({
        Items: [
          { orchestration_id: 'orch_1', sub_issue_id: '#meta', parent_linear_issue_id: 'P', linear_workspace_id: 'WS', repo: 'o/r', platform_user_id: 'u1', child_count: 1, pre_screened_attachments_json: '{not json' },
          { orchestration_id: 'orch_1', sub_issue_id: 'uuid-A', depends_on: [], child_status: 'ready' },
        ],
      }),
    };
    const snap = await loadOrchestration(loadDdb as never, TABLE, 'orch_1');
    expect(snap).not.toBeNull();
    expect(snap!.meta.release_context.pre_screened_attachments).toBeUndefined();
  });

  test('paginates a multi-page Query so a large epic is NOT truncated to one 1MB page', async () => {
    // A single Query returns at most 1MB; a large epic (many children + ack#
    // markers) would otherwise silently drop children → mis-settle/strand. Two
    // pages: the first returns the meta + child A with a LastEvaluatedKey, the
    // second returns child B and no key. Both children must appear.
    const ddb = {
      send: jest.fn()
        .mockResolvedValueOnce({
          Items: [
            { orchestration_id: 'orch_1', sub_issue_id: '#meta', parent_linear_issue_id: 'P', linear_workspace_id: 'WS', repo: 'o/r', platform_user_id: 'u1', child_count: 2 },
            { orchestration_id: 'orch_1', sub_issue_id: 'uuid-A', depends_on: [], child_status: 'succeeded' },
          ],
          LastEvaluatedKey: { orchestration_id: 'orch_1', sub_issue_id: 'uuid-A' },
        })
        .mockResolvedValueOnce({
          Items: [
            { orchestration_id: 'orch_1', sub_issue_id: 'uuid-B', depends_on: ['uuid-A'], child_status: 'blocked' },
          ],
        }),
    };
    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(ddb.send).toHaveBeenCalledTimes(2); // followed LastEvaluatedKey
    expect(snap).not.toBeNull();
    expect(snap!.children.map((c) => c.sub_issue_id).sort()).toEqual(['uuid-A', 'uuid-B']);
    // 2nd Query carried ExclusiveStartKey from the 1st page's LastEvaluatedKey.
    const secondCall = ddb.send.mock.calls[1][0] as QueryCommand;
    expect((secondCall.input as { ExclusiveStartKey?: unknown }).ExclusiveStartKey).toEqual({
      orchestration_id: 'orch_1', sub_issue_id: 'uuid-A',
    });
  });
});

describe('loadOrchestration — "rows but no meta" is only alarming with a real child', () => {
  const loggerMock = jest.requireMock('../../../src/handlers/shared/logger').logger as {
    info: jest.Mock; warn: jest.Mock; error: jest.Mock;
  };
  beforeEach(() => { loggerMock.info.mockClear(); loggerMock.warn.mockClear(); });

  // A plain issue still accumulates dedup MARKER rows (`ack#…`) under the
  // same derived id, so this state is NORMAL for it — a plain `@bgagent` on any such
  // issue reaches it. Warning there cried wolf on a healthy path.
  test('marker rows only → info, not warn', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Items: [{ orchestration_id: 'orch_1', sub_issue_id: 'ack#help', acked_at: NOW }],
    });

    expect(await loadOrchestration(ddb as never, TABLE, 'orch_1')).toBeNull();
    expect(loggerMock.info).toHaveBeenCalledWith(
      expect.stringContaining('only dedup markers'), expect.anything(),
    );
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  test('a REAL child row with no meta is the genuinely inconsistent case → warn', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Items: [
        { orchestration_id: 'orch_1', sub_issue_id: 'ack#help', acked_at: NOW },
        { orchestration_id: 'orch_1', sub_issue_id: 'uuid-A', child_status: 'ready', depends_on: [] },
      ],
    });

    expect(await loadOrchestration(ddb as never, TABLE, 'orch_1')).toBeNull();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('meta row is missing'), expect.anything(),
    );
  });
});

describe('setRetryCommentId — remember the retry comment awaiting an outcome', () => {
  test('records the comment id on the meta row', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({});

    await setRetryCommentId(ddb as never, TABLE, 'orch_1', 'retry-cmt-1');

    const cmd = ddb.send.mock.calls[0][0] as { input: Record<string, unknown> };
    expect(cmd.input.Key).toEqual({ orchestration_id: 'orch_1', sub_issue_id: '#meta' });
    expect(cmd.input.UpdateExpression).toBe('SET retry_comment_id = :cid');
    expect(cmd.input.ExpressionAttributeValues).toEqual({ ':cid': 'retry-cmt-1' });
  });

  test('clearing REMOVEs it, so a later settle cannot re-answer an answered comment', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({});

    await setRetryCommentId(ddb as never, TABLE, 'orch_1', undefined);

    const cmd = ddb.send.mock.calls[0][0] as { input: Record<string, unknown> };
    expect(cmd.input.UpdateExpression).toBe('REMOVE retry_comment_id');
    // No stray value binding on a REMOVE — DynamoDB rejects unused ones.
    expect(cmd.input.ExpressionAttributeValues).toBeUndefined();
  });

  test('loadOrchestration surfaces it on the meta snapshot', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Items: [{
        orchestration_id: 'orch_1',
        sub_issue_id: '#meta',
        parent_issue_ref: 'PARENT',
        credentials_ref: 'WS',
        repo: 'o/r',
        child_count: 1,
        platform_user_id: 'u1',
        retry_comment_id: 'retry-cmt-1',
      }],
    });

    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap?.meta.retry_comment_id).toBe('retry-cmt-1');
  });
});

describe('setStatusCommentHash — what the last settle wrote to the status comment', () => {
  const conflict = () => Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
  const sent = (ddb: MockDdb, call: number) => (ddb.send.mock.calls[call][0] as UpdateCommand).input;
  /** The record that write number ``call`` sets. */
  const record = (ddb: MockDdb, call: number) => String(sent(ddb, call).ExpressionAttributeValues?.[':record']);
  const TOKEN = '[0-9a-f-]{36}';

  test('writes the hash and a token on the meta row, and nothing else', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({});

    await setStatusCommentHash(ddb as never, TABLE, 'orch_1', 'hash-2', 'hash-1.token-1');

    expect(ddb.send).toHaveBeenCalledTimes(1);
    expect(ddb.send.mock.calls[0][0]).toBeInstanceOf(UpdateCommand);
    expect(sent(ddb, 0).TableName).toBe(TABLE);
    expect(sent(ddb, 0).Key).toEqual({ orchestration_id: 'orch_1', sub_issue_id: '#meta' });
    expect(sent(ddb, 0).UpdateExpression).toBe('SET status_comment_hash = :record');
    expect(record(ddb, 0)).toMatch(new RegExp(`^hash-2\\.${TOKEN}$`));
  });

  test('a settle that read a record writes over that one, or over one of its own hash', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({});

    await setStatusCommentHash(ddb as never, TABLE, 'orch_1', 'hash-2', 'hash-1.token-1');

    expect(sent(ddb, 0).ConditionExpression).toBe('status_comment_hash = :seen OR begins_with(status_comment_hash, :same)');
    expect(sent(ddb, 0).ExpressionAttributeValues).toEqual({ ':record': record(ddb, 0), ':same': 'hash-2.', ':seen': 'hash-1.token-1' });
  });

  test('a settle that read none writes where there is none, or over one of its own hash', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({});

    await setStatusCommentHash(ddb as never, TABLE, 'orch_1', 'hash-1', undefined);

    expect(sent(ddb, 0).ConditionExpression).toBe('attribute_not_exists(status_comment_hash) OR begins_with(status_comment_hash, :same)');
    // No stray value binding: DynamoDB rejects unused ones.
    expect(sent(ddb, 0).ExpressionAttributeValues).toEqual({ ':record': record(ddb, 0), ':same': 'hash-1.' });
  });

  test('a record that another settle has written since is voided: no hash, and not removed', async () => {
    // Two settles wrote the comment at the same time. Whose edit it shows is not
    // known, so neither hash may stand: the next settle has to write it again.
    // A removed record would read as "none recorded" to a third settle that is
    // still on its way.
    const ddb = makeDdb();
    ddb.send.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({});

    await setStatusCommentHash(ddb as never, TABLE, 'orch_1', 'hash-2', 'hash-1.token-1');

    expect(ddb.send).toHaveBeenCalledTimes(2);
    expect(sent(ddb, 1).Key).toEqual({ orchestration_id: 'orch_1', sub_issue_id: '#meta' });
    expect(sent(ddb, 1).UpdateExpression).toBe('SET status_comment_hash = :record');
    expect(sent(ddb, 1).ConditionExpression).toBeUndefined();
    expect(sent(ddb, 1).ExpressionAttributeValues).toEqual({ ':record': record(ddb, 1) });
    expect(record(ddb, 1)).toMatch(new RegExp(`^\\.${TOKEN}$`));
  });

  test('no two writes leave the same value: not for one hash, not for two voided records', async () => {
    // A settle writes over the record it read. Were a value written twice, a
    // settle would take a record written since its read for the one it read.
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conflict()).mockResolvedValueOnce({})
      .mockRejectedValueOnce(conflict()).mockResolvedValueOnce({});
    const write = () => setStatusCommentHash(ddb as never, TABLE, 'orch_1', 'hash-1', undefined);

    await write();
    await write();
    await write();
    await write();

    const left = [0, 1, 3, 5].map((call) => record(ddb, call));
    expect(left.map((value) => value.split('.')[0])).toEqual(['hash-1', 'hash-1', '', '']);
    expect(new Set(left).size).toBe(left.length);
  });

  test('any other failure of the write propagates, and nothing else is written', async () => {
    const ddb = makeDdb();
    ddb.send.mockRejectedValueOnce(new Error('throttle'));

    await expect(setStatusCommentHash(ddb as never, TABLE, 'orch_1', 'hash-2', 'hash-1.token-1')).rejects.toThrow('throttle');
    expect(ddb.send).toHaveBeenCalledTimes(1);
  });

  const metaRow = {
    orchestration_id: 'orch_1',
    sub_issue_id: '#meta',
    parent_issue_ref: 'PARENT',
    credentials_ref: 'WS',
    repo: 'o/r',
    child_count: 1,
    platform_user_id: 'u1',
  };

  test('loadOrchestration surfaces it on the meta snapshot', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Items: [{ ...metaRow, status_comment_hash: 'hash-1.token-1' }] });

    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap?.meta.status_comment_hash).toBe('hash-1.token-1');
  });

  test('a meta row without the attribute has no such member', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Items: [metaRow] });

    const snap = await loadOrchestration(ddb as never, TABLE, 'orch_1');
    expect(snap?.meta).not.toHaveProperty('status_comment_hash');
  });
});

describe('findOrchestrationChildByBranch — map a PR branch back to its child row', () => {
  test('queries the ChildBranchIndex GSI by branch and returns the child row', async () => {
    const ddb = makeDdb();
    const row = { orchestration_id: 'orch_1', sub_issue_id: 'SUB-A', child_branch_name: 'bgagent/01T/abca-1-x' };
    ddb.send.mockResolvedValueOnce({ Items: [row] });

    const result = await findOrchestrationChildByBranch(
      ddb as never, TABLE, 'ChildBranchIndex', 'bgagent/01T/abca-1-x',
    );

    // Marshalled, so the neutral refs are always present (empty when the row
    // carried neither naming, as this minimal fixture does).
    expect(result).toEqual({ ...row, parent_issue_ref: '', credentials_ref: '' });
    const cmd = ddb.send.mock.calls[0][0] as QueryCommand;
    expect(cmd).toBeInstanceOf(QueryCommand);
    expect(cmd.input.IndexName).toBe('ChildBranchIndex');
    expect(cmd.input.KeyConditionExpression).toBe('child_branch_name = :b');
    expect(cmd.input.ExpressionAttributeValues).toEqual({ ':b': 'bgagent/01T/abca-1-x' });
    expect(cmd.input.Limit).toBe(1);
  });

  test('marshals the row, so a pre-rename row still yields its parent + credentials refs', async () => {
    // A raw cast type-checked while leaving the renamed attributes unread, which
    // would hand the caller a row with empty refs rather than failing visibly.
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({
      Items: [{
        orchestration_id: 'orch_1',
        sub_issue_id: 'SUB-A',
        child_branch_name: 'bgagent/01T/abca-1-x',
        parent_linear_issue_id: 'parent-uuid-1',
        linear_workspace_id: 'ws-uuid-1',
        linear_identifier: 'ABCA-1',
      }],
    });

    const result = await findOrchestrationChildByBranch(
      ddb as never, TABLE, 'ChildBranchIndex', 'bgagent/01T/abca-1-x',
    );

    expect(result).toMatchObject({
      parent_issue_ref: 'parent-uuid-1',
      credentials_ref: 'ws-uuid-1',
      display_id: 'ABCA-1',
    });
  });

  test('returns null when no released child owns the branch (non-orchestration PR)', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Items: [] });
    const result = await findOrchestrationChildByBranch(
      ddb as never, TABLE, 'ChildBranchIndex', 'feature/some-human-branch',
    );
    expect(result).toBeNull();
  });
});

describe('extendOrchestration — add nodes to an already-seeded epic', () => {
  const PARENT = 'parent-issue-1';
  const ORCH = deriveOrchestrationId(PARENT);

  /** A loadOrchestration Query response: meta + existing child rows. */
  function existing(children: Array<{ id: string; deps?: string[]; status: string; title?: string; description?: string }>) {
    const meta = {
      orchestration_id: ORCH,
      sub_issue_id: '#meta',
      parent_linear_issue_id: PARENT,
      linear_workspace_id: 'WS',
      repo: 'o/r',
      child_count: children.length,
      platform_user_id: 'u1',
      created_at: NOW,
      updated_at: NOW,
    };
    const rows = children.map((c) => ({
      orchestration_id: ORCH,
      sub_issue_id: c.id,
      parent_linear_issue_id: PARENT,
      linear_workspace_id: 'WS',
      repo: 'o/r',
      depends_on: c.deps ?? [],
      child_status: c.status,
      ...(c.title !== undefined && { title: c.title }),
      ...(c.description !== undefined && { description: c.description }),
      created_at: NOW,
      updated_at: NOW,
    }));
    return { Items: [meta, ...rows] };
  }

  function extendParams(graph: SubIssueNode[]) {
    return {
      tableName: TABLE,
      parentIssueRef: PARENT,
      credentialsRef: 'WS',
      repo: 'o/r',
      graph,
      now: NOW,
    };
  }

  test('adds a NEW node blocked-by a finished node → releasable immediately', async () => {
    const ddb = makeDdb();
    // load (Query) → existing A succeeded; then BatchWrite (new rows) + Update (meta).
    ddb.send
      .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }]))
      .mockResolvedValueOnce({}) // BatchWrite
      .mockResolvedValueOnce({}); // Update meta
    // Graph now has A (existing) + B (new, depends on the finished A).
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B', ['A'], { title: 'UI' })]),
    });
    expect(result.addedSubIssueIds).toEqual(['B']);
    expect(result.releasableSubIssueIds).toEqual(['B']); // A already succeeded
    // The new row was written as 'ready' (deps satisfied).
    const bw = ddb.send.mock.calls.find((c) => c[0] instanceof BatchWriteCommand)![0];
    const written = (bw.input.RequestItems[TABLE] as Array<{ PutRequest: { Item: { sub_issue_id: string; child_status: string } } }>)[0].PutRequest.Item;
    expect(written.sub_issue_id).toBe('B');
    expect(written.child_status).toBe('ready');
  });

  test('persists adapter metadata on a newly-added node', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([
        child('A'),
        child('B', ['A'], {
          channel_metadata: {
            jira_cloud_id: 'cloud-1',
            jira_issue_key: 'ENG-2',
          },
        }),
      ]),
    });

    const bw = ddb.send.mock.calls.find((call) => call[0] instanceof BatchWriteCommand)![0];
    const written = (bw.input.RequestItems[TABLE] as Array<{
      PutRequest: { Item: Record<string, unknown> };
    }>)[0].PutRequest.Item;
    expect(written.channel_metadata).toEqual({
      jira_cloud_id: 'cloud-1',
      jira_issue_key: 'ENG-2',
    });
  });

  test('adds a NEW node whose predecessor is NOT yet done → blocked, not releasable', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([{ id: 'A', status: 'released' }])) // A still running
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B', ['A'])]),
    });
    expect(result.addedSubIssueIds).toEqual(['B']);
    expect(result.releasableSubIssueIds).toEqual([]); // A not succeeded → B blocked
  });

  // A new node with NO declared dependency stacks on the epic TIP (the leaf
  // frontier of the existing nodes), not on the bare default branch.
  test('new UNCONSTRAINED node → implicit depends_on = epic tip (linear chain → its leaf)', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([
        { id: 'A', status: 'succeeded' },
        { id: 'B', deps: ['A'], status: 'succeeded' }, // B is the leaf / tip
      ]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    // New node C declares NO dependency.
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B', ['A']), child('C', [], { title: 'New step' })]),
    });
    expect(result.addedSubIssueIds).toEqual(['C']);
    const bw = ddb.send.mock.calls.find((c) => c[0] instanceof BatchWriteCommand)![0];
    const written = (bw.input.RequestItems[TABLE] as Array<{ PutRequest: { Item: { sub_issue_id: string; depends_on: string[]; child_status: string } } }>)[0].PutRequest.Item;
    expect(written.sub_issue_id).toBe('C');
    // Stacked on the tip B (not []), and B succeeded so C is releasable.
    expect(written.depends_on).toEqual(['B']);
    expect(written.child_status).toBe('ready');
    expect(result.releasableSubIssueIds).toEqual(['C']);
  });

  test('new unconstrained node, tip NOT done → blocked on the tip (stacks, waits)', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([{ id: 'A', status: 'released' }])) // tip A still running
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B', [])]),
    });
    const bw = ddb.send.mock.calls.find((c) => c[0] instanceof BatchWriteCommand)![0];
    const written = (bw.input.RequestItems[TABLE] as Array<{ PutRequest: { Item: { depends_on: string[]; child_status: string } } }>)[0].PutRequest.Item;
    expect(written.depends_on).toEqual(['A']); // stacked on the tip
    expect(written.child_status).toBe('blocked');
    expect(result.releasableSubIssueIds).toEqual([]);
  });

  test('new unconstrained node after a failure → stacks on the work that succeeded and starts', async () => {
    // A failed, so the integration node over A and B was skipped. It is the only
    // node nothing depends on, but a node stacked on it would be skipped too.
    const INTEGRATION = `${ORCH}__integration`;
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([
        { id: 'A', status: 'failed' },
        { id: 'B', status: 'succeeded' },
        { id: INTEGRATION, deps: ['A', 'B'], status: 'skipped' },
      ]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B'), child('C'), child(INTEGRATION, ['A', 'B', 'C'])]),
    });
    const bw = ddb.send.mock.calls.find((c) => c[0] instanceof BatchWriteCommand)![0];
    const written = (bw.input.RequestItems[TABLE] as Array<{ PutRequest: { Item: { sub_issue_id: string; depends_on: string[]; child_status: string } } }>)
      .map((request) => request.PutRequest.Item);
    expect(written.map((row) => [row.sub_issue_id, row.depends_on, row.child_status])).toEqual([['C', ['B'], 'ready']]);
    expect(result.releasableSubIssueIds).toEqual(['C']);
  });

  test('new unconstrained node on a fan-out epic → diamond implicit deps (all leaves)', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([
        { id: 'R', status: 'succeeded' },
        { id: 'B', deps: ['R'], status: 'succeeded' },
        { id: 'C', deps: ['R'], status: 'succeeded' }, // B and C are both leaves
      ]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('R'), child('B', ['R']), child('C', ['R']), child('D', [])]),
    });
    const bw = ddb.send.mock.calls.find((c) => c[0] instanceof BatchWriteCommand)![0];
    const written = (bw.input.RequestItems[TABLE] as Array<{ PutRequest: { Item: { sub_issue_id: string; depends_on: string[] } } }>)[0].PutRequest.Item;
    expect(written.depends_on).toEqual(['B', 'C']); // diamond over both leaves
    expect(result.releasableSubIssueIds).toEqual(['D']); // both succeeded
  });

  test('new node WITH an explicit dependency keeps it (user intent wins over the tip)', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([
        { id: 'A', status: 'succeeded' },
        { id: 'B', deps: ['A'], status: 'succeeded' }, // tip would be B
      ]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    // New node C explicitly depends on A (not the tip B).
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B', ['A']), child('C', ['A'])]),
    });
    const bw = ddb.send.mock.calls.find((c) => c[0] instanceof BatchWriteCommand)![0];
    const written = (bw.input.RequestItems[TABLE] as Array<{ PutRequest: { Item: { depends_on: string[] } } }>)[0].PutRequest.Item;
    expect(written.depends_on).toEqual(['A']); // explicit edge preserved, NOT overridden to ['B']
    expect(result.addedSubIssueIds).toEqual(['C']);
  });

  test('no new nodes (graph unchanged) → no-op, no writes', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }]));
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A')]),
    });
    expect(result.addedSubIssueIds).toEqual([]);
    // Only the load Query ran — no BatchWrite/Update.
    expect(ddb.send.mock.calls.filter((c) => c[0] instanceof BatchWriteCommand)).toHaveLength(0);
    expect(ddb.send.mock.calls.filter((c) => c[0] instanceof UpdateCommand)).toHaveLength(0);
  });

  test('a new edge that introduces a CYCLE → rejected, nothing written', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce(existing([
      { id: 'A', status: 'succeeded' }, { id: 'B', deps: ['A'], status: 'succeeded' },
    ]));
    // New node C depends on B, but the augmented graph also makes A depend on C → cycle.
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A', ['C']), child('B', ['A']), child('C', ['B'])]),
    });
    expect(result.rejected?.reason).toBe('cycle');
    expect(result.addedSubIssueIds).toEqual([]);
    expect(ddb.send.mock.calls.filter((c) => c[0] instanceof BatchWriteCommand)).toHaveLength(0);
  });

  test('no existing orchestration (load returns nothing) → empty result', async () => {
    const ddb = makeDdb();
    ddb.send.mockResolvedValueOnce({ Items: [] }); // loadOrchestration → null
    const result = await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A')]),
    });
    expect(result.addedSubIssueIds).toEqual([]);
  });

  test('bumps meta child_count by the number of added nodes', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }, { id: 'B', deps: ['A'], status: 'succeeded' }]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B', ['A']), child('C', ['A']), child('D', ['B'])]),
    });
    const upd = ddb.send.mock.calls.find((c) => c[0] instanceof UpdateCommand)![0];
    // 2 existing + 2 new (C, D) = 4.
    expect(upd.input.ExpressionAttributeValues[':n']).toBe(4);
  });

  test('clears rollup_posted_at so an epic extended after completion can roll up again', async () => {
    const ddb = makeDdb();
    ddb.send
      .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    await extendOrchestration({
      ddb: ddb as never,
      ...extendParams([child('A'), child('B', [])]),
    });
    const upd = ddb.send.mock.calls.find((c) => c[0] instanceof UpdateCommand)![0];
    // The meta update REMOVEs rollup_posted_at so the reconciler can re-claim
    // and re-settle the parent state when the added node finishes.
    expect(upd.input.UpdateExpression).toContain('REMOVE rollup_posted_at');
  });

  describe('the integration node of an extend follows the edges as they are stored', () => {
    // Discovery computes the integration node from the edges the issues DECLARE.
    // There a node that stacks on the epic tip (it declares no dependency) looks
    // like one more leaf, next to the tip.
    const INTEGRATION = `${ORCH}__integration`;
    const written = (ddb: MockDdb) => ddb.send.mock.calls
      .map((c) => c[0])
      .filter((cmd) => cmd instanceof BatchWriteCommand)
      .flatMap((cmd) => (cmd.input.RequestItems![TABLE] as Array<{ PutRequest: { Item: Record<string, unknown> } }>)
        .map((request) => request.PutRequest.Item));

    test('one step added to a finished chain adds one row: it IS the combined result', async () => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }, { id: 'B', deps: ['A'], status: 'succeeded' }]))
        .mockResolvedValue({});
      const result = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A'), child('B', ['A']), child('C'), child(INTEGRATION, ['B', 'C'])]),
      });

      // C is stacked on B, so the chain still has one leaf: nothing to combine.
      expect(result.addedSubIssueIds).toEqual(['C']);
      expect(result.releasableSubIssueIds).toEqual(['C']);
      expect(written(ddb).map((row) => [row.sub_issue_id, row.depends_on])).toEqual([['C', ['B']]]);
      const meta = ddb.send.mock.calls.find((c) => c[0] instanceof UpdateCommand)![0];
      expect(meta.input.ExpressionAttributeValues[':n']).toBe(3);
    });

    test('two steps added side by side are combined, and the tip they stack on is not merged again', async () => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }, { id: 'B', deps: ['A'], status: 'succeeded' }]))
        .mockResolvedValue({});
      const result = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A'), child('B', ['A']), child('C'), child('D'), child(INTEGRATION, ['B', 'C', 'D'])]),
      });

      expect(result.addedSubIssueIds).toEqual(['C', 'D', INTEGRATION]);
      expect(result.releasableSubIssueIds).toEqual(['C', 'D']);
      expect(written(ddb).map((row) => [row.sub_issue_id, row.depends_on, row.child_status])).toEqual([
        ['C', ['B'], 'ready'],
        ['D', ['B'], 'ready'],
        [INTEGRATION, ['C', 'D'], 'blocked'],
      ]);
    });

    test('a later re-trigger of the extended chain adds nothing', async () => {
      // C is stored with the edge to B that the first extend gave it. The issue
      // itself still declares none, so discovery proposes the integration node
      // again, on every re-trigger.
      const ddb = makeDdb();
      ddb.send.mockResolvedValueOnce(existing([
        { id: 'A', status: 'succeeded' },
        { id: 'B', deps: ['A'], status: 'succeeded' },
        { id: 'C', deps: ['B'], status: 'released' },
      ]));
      const result = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A'), child('B', ['A']), child('C'), child(INTEGRATION, ['B', 'C'])]),
      });

      expect(result).toEqual({ orchestrationId: ORCH, addedSubIssueIds: [], releasableSubIssueIds: [] });
      expect(ddb.send).toHaveBeenCalledTimes(1); // the load: no row, and the epic is not re-opened
    });

    test('a step added to a chain whose last step failed builds on the step in front of it, and is combined later', async () => {
      // B failed, so C builds on A and starts. That makes it a second leaf beside
      // B: the integration node over both is stored; the sweep skips it while B stays
      // failed, and a retry of B makes it wait again.
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }, { id: 'B', deps: ['A'], status: 'failed' }]))
        .mockResolvedValue({});
      const result = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A'), child('B', ['A']), child('C'), child(INTEGRATION, ['B', 'C'])]),
      });

      expect(result.releasableSubIssueIds).toEqual(['C']);
      expect(written(ddb).map((row) => [row.sub_issue_id, row.depends_on, row.child_status])).toEqual([
        ['C', ['A'], 'ready'],
        [INTEGRATION, ['B', 'C'], 'blocked'],
      ]);
    });

    test('a new node that declares its own edge and makes a second leaf gets the integration node', async () => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status: 'succeeded' }, { id: 'B', deps: ['A'], status: 'succeeded' }]))
        .mockResolvedValue({});
      const result = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A'), child('B', ['A']), child('C', ['A']), child(INTEGRATION, ['B', 'C'])]),
      });

      expect(result.addedSubIssueIds).toEqual(['C', INTEGRATION]);
      expect(written(ddb).map((row) => [row.sub_issue_id, row.depends_on])).toEqual([
        ['C', ['A']],
        [INTEGRATION, ['B', 'C']],
      ]);
    });
  });

  describe('the text of a sub-issue that has not started is read again', () => {
    // A child is started with the title and description stored on its row. They
    // were written once, at the first seed, so a sub-issue that was reworded
    // after a refusal (content policy, validation) was sent again as it was.
    const textUpdates = (ddb: MockDdb) => ddb.send.mock.calls
      .map((c) => c[0])
      .filter((cmd): cmd is UpdateCommand => cmd instanceof UpdateCommand && cmd.input.Key?.sub_issue_id !== '#meta');

    test('a reworded sub-issue that failed is stored with its new title and description', async () => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([
          { id: 'A', status: 'succeeded', title: 'First step', description: 'as it ran' },
          { id: 'B', deps: ['A'], status: 'failed', title: 'old title', description: 'old text' },
        ]))
        .mockResolvedValueOnce({}); // the text update of B
      const result = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([
          child('A', [], { title: 'First step, renamed', description: 'changed after it ran' }),
          child('B', ['A'], { title: 'new title', description: 'new text' }),
        ]),
      });

      // No node was added: the caller goes on to retry, and reads the rows again.
      expect(result.addedSubIssueIds).toEqual([]);
      const updates = textUpdates(ddb);
      expect(updates).toHaveLength(1); // A succeeded: it keeps the text it ran with
      expect(updates[0].input).toEqual({
        TableName: TABLE,
        Key: { orchestration_id: ORCH, sub_issue_id: 'B' },
        // updated_at is not written: it is the stamp of the row's last status change.
        UpdateExpression: 'SET #title = :title, #description = :description',
        ConditionExpression: 'child_status IN (:blocked, :ready, :failed, :skipped)',
        ExpressionAttributeNames: { '#title': 'title', '#description': 'description' },
        ExpressionAttributeValues: {
          ':title': 'new title',
          ':description': 'new text',
          ':blocked': 'blocked',
          ':ready': 'ready',
          ':failed': 'failed',
          ':skipped': 'skipped',
        },
      });
    });

    test.each(['blocked', 'ready', 'skipped'])('a %s sub-issue is refreshed as well', async (status) => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status, title: 'old title' }]))
        .mockResolvedValueOnce({});
      await extendOrchestration({ ddb: ddb as never, ...extendParams([child('A', [], { title: 'new title' })]) });
      expect(textUpdates(ddb).map((u) => u.input.ExpressionAttributeValues![':title'])).toEqual(['new title']);
    });

    test.each(['releasing', 'released', 'succeeded'])('a %s sub-issue keeps the text its task was started with', async (status) => {
      const ddb = makeDdb();
      ddb.send.mockResolvedValueOnce(existing([{ id: 'A', status, title: 'old title', description: 'old text' }]));
      await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A', [], { title: 'new title', description: 'new text' })]),
      });
      expect(ddb.send).toHaveBeenCalledTimes(1); // the load, and no write
    });

    test('a description that was deleted is removed from the row', async () => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status: 'failed', title: 'Same title', description: 'old text' }]))
        .mockResolvedValueOnce({});
      // The graph sources report a missing description as absent or as ''.
      await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A', [], { title: 'Same title', description: '' })]),
      });
      const [update] = textUpdates(ddb);
      expect(update.input.UpdateExpression).toBe('SET #title = :title REMOVE #description');
      expect(update.input.ExpressionAttributeValues).not.toHaveProperty(':description');
    });

    test('text that did not change is not written', async () => {
      const ddb = makeDdb();
      ddb.send.mockResolvedValueOnce(existing([
        { id: 'A', status: 'failed', title: 'Same title', description: 'same text' },
        { id: 'B', status: 'blocked', title: 'No description' },
      ]));
      await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([
          child('A', [], { title: 'Same title', description: 'same text' }),
          child('B', [], { title: 'No description', description: '' }),
        ]),
      });
      expect(ddb.send).toHaveBeenCalledTimes(1);
    });

    test('a sub-issue that was started while the graph was read is left as it is', async () => {
      // The other order of the two writers: a releaser claimed the row between
      // this extend's read and its write. The store refuses the write, and the
      // row keeps the text of the task that is starting.
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([
          { id: 'A', status: 'ready', title: 'old title' },
          { id: 'B', status: 'failed', title: 'old title' },
        ]))
        .mockRejectedValueOnce(Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' }))
        .mockResolvedValueOnce({});
      const result = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A', [], { title: 'new title' }), child('B', [], { title: 'new title' })]),
      });
      expect(result.addedSubIssueIds).toEqual([]);
      // B is still refreshed: one refusal does not end the pass.
      expect(textUpdates(ddb).map((u) => u.input.Key!.sub_issue_id)).toEqual(['A', 'B']);
    });

    test('a write that fails for another reason fails the extend, so the caller does not retry on old text', async () => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status: 'failed', title: 'old title' }]))
        .mockRejectedValueOnce(new Error('throttled'));
      await expect(extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A', [], { title: 'new title' })]),
      })).rejects.toThrow('throttled');
    });

    test('an extend that adds a node refreshes the others too, and a rejected one writes nothing', async () => {
      const ddb = makeDdb();
      ddb.send
        .mockResolvedValueOnce(existing([{ id: 'A', status: 'failed', title: 'old title' }]))
        .mockResolvedValue({});
      const added = await extendOrchestration({
        ddb: ddb as never,
        ...extendParams([child('A', [], { title: 'new title' }), child('B', ['A'])]),
      });
      expect(added.addedSubIssueIds).toEqual(['B']);
      expect(textUpdates(ddb).map((u) => u.input.Key!.sub_issue_id)).toEqual(['A']);

      // A new edge that closes a cycle: rejected before anything is written.
      const rejecting = makeDdb();
      rejecting.send.mockResolvedValueOnce(existing([{ id: 'A', status: 'failed', title: 'old title' }]));
      const rejected = await extendOrchestration({
        ddb: rejecting as never,
        ...extendParams([child('A', ['B'], { title: 'new title' }), child('B', ['A'])]),
      });
      expect(rejected.rejected?.reason).toBe('cycle');
      expect(rejecting.send).toHaveBeenCalledTimes(1);
    });
  });
});
