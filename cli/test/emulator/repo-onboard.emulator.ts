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
 * What `bgagent repo onboard` and `bgagent repo offboard` do to a row of
 * RepoTable, against an AWS Emulator (ADR-013 Tier 2a).
 *
 * A mocked test sees the update expression the CLI sends. Only DynamoDB says
 * what that expression leaves in the row: the attributes the command does not
 * name, among them one the CLI has no type for, must come back as they were.
 * And only DynamoDB says what an update with a condition does: to a repository
 * that has no row, and to a row that another writer changed after the command
 * read it.
 *
 * The table is declared by hand with the key of `cdk/src/constructs/repo-table.ts`.
 * TTL is not enabled, so `ttl` is an ordinary attribute here.
 *
 * Named `*.emulator.ts`; runs only through `jest.emulator.config.js`
 * (`mise run test:integration`).
 */

import { CreateTableCommand, DeleteTableCommand, waitUntilTableExists } from '@aws-sdk/client-dynamodb';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { documentClient, lowLevelClient } from '../../src/dynamo-clients';
import { RepoNotOnboardedError, type RepoSettings } from '../../src/repo-lookup';
import { offboardRepo, onboardRepo } from '../../src/repo-onboard';
import { makeClient } from '../../src/ua';

const REGION = process.env.AWS_REGION ?? 'us-east-1';
/** The emulator holds a new table in CREATING for 3 s; Jest's default for a hook is 5 s. */
const SETUP_TIMEOUT_MS = 30_000;
/** Shorter than the hook, so a table that never becomes ACTIVE reports itself instead of a bare hook timeout. */
const TABLE_WAIT_SECONDS = 20;

describe('bgagent repo onboard and offboard against a RepoTable row', () => {
  const tableName = `bgagent-cli-emulator-repo-${Date.now().toString(36)}`;
  const ddb = lowLevelClient(REGION);
  const rows = documentClient(REGION);
  /** The caller as STS names the credentials of this run: the `by` of every `last_cli_change`. */
  let caller: string | undefined;

  async function storedRow(repo: string): Promise<Record<string, unknown> | undefined> {
    return (await rows.send(new GetCommand({ TableName: tableName, Key: { repo }, ConsistentRead: true }))).Item;
  }

  beforeAll(async () => {
    await ddb.send(new CreateTableCommand({
      TableName: tableName,
      AttributeDefinitions: [{ AttributeName: 'repo', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'repo', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
    }));
    await waitUntilTableExists({ client: ddb, maxWaitTime: TABLE_WAIT_SECONDS, minDelay: 1 }, { TableName: tableName });
    caller = (await makeClient(STSClient, { region: REGION }).send(new GetCallerIdentityCommand({}))).Arn;
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await ddb.send(new DeleteTableCommand({ TableName: tableName }));
    ddb.destroy();
  });

  test('a removed row comes back active with every attribute the command does not name', async () => {
    const kept = {
      repo: 'acme/removed',
      onboarded_at: '2025-01-01T00:00:00.000Z',
      build_command: 'npm run build',
      mcp_servers: ['registry://mcp_server/acme/aws-knowledge@^1.0.0'],
      cedar_policy_modules: ['registry://cedar_policy_module/acme/guard@^1.0.0'],
      written_by_a_later_release: { nested: ['kept'] },
    };
    const removed = {
      ...kept,
      status: 'removed',
      updated_at: '2025-06-01T00:00:00.000Z',
      ttl: Math.floor(Date.now() / 1000) + 86400,
      model_id: 'global.anthropic.claude-opus-5-5',
    };
    await rows.send(new PutCommand({ TableName: tableName, Item: removed }));

    const { config, previous } = await onboardRepo(REGION, tableName, kept.repo, {
      set: { max_turns: 150 },
      unset: ['model_id'],
    });

    const stored = await storedRow(kept.repo);
    // Exactly these attributes: `ttl` and `model_id` are gone.
    expect(stored).toEqual({
      ...kept,
      status: 'active',
      updated_at: expect.any(String),
      max_turns: 150,
      last_cli_change: { by: caller, at: stored?.updated_at, set: ['max_turns'], unset: ['model_id'] },
    });
    expect(stored?.updated_at).not.toBe(removed.updated_at);
    expect(config).toEqual(stored);
    expect(previous).toEqual(removed);
  });

  test('a repository without a row gets an active one', async () => {
    const { config, previous } = await onboardRepo(REGION, tableName, 'acme/new');

    const stored = await storedRow('acme/new');
    expect(stored).toEqual({
      repo: 'acme/new',
      status: 'active',
      onboarded_at: expect.any(String),
      updated_at: stored?.onboarded_at,
      last_cli_change: { by: caller, at: stored?.onboarded_at, set: [], unset: [] },
    });
    expect(config).toEqual(stored);
    expect(previous).toBeUndefined();
  });

  test('a second onboard replaces the record of the last CLI change with its own', async () => {
    expect(caller).toMatch(/^arn:aws:/);

    await onboardRepo(REGION, tableName, 'acme/changed', { set: { max_turns: 150, build_command: 'npm run build' } });
    const first = await storedRow('acme/changed');
    expect(first?.last_cli_change).toEqual({ by: caller, at: first?.updated_at, set: ['max_turns', 'build_command'], unset: [] });

    await onboardRepo(REGION, tableName, 'acme/changed', { set: { lint_command: 'npm run lint' }, unset: ['max_turns'] });
    const second = await storedRow('acme/changed');
    // The whole map is the second command's: no setting of the first is left in it.
    expect(second?.last_cli_change).toEqual({ by: caller, at: second?.updated_at, set: ['lint_command'], unset: ['max_turns'] });
    expect(Date.parse(String(second?.updated_at))).toBeGreaterThanOrEqual(Date.parse(String(first?.updated_at)));
  });

  test('a row without updated_at, as a row written by hand, is changed like any other', async () => {
    const byHand = { repo: 'acme/by-hand', status: 'active', build_command: 'npm run build' };
    await rows.send(new PutCommand({ TableName: tableName, Item: byHand }));

    await onboardRepo(REGION, tableName, byHand.repo, { set: { max_turns: 150 } });

    const stored = await storedRow(byHand.repo);
    expect(stored).toEqual({
      ...byHand,
      onboarded_at: expect.any(String),
      updated_at: stored?.onboarded_at,
      max_turns: 150,
      last_cli_change: { by: caller, at: stored?.updated_at, set: ['max_turns'], unset: [] },
    });
  });

  test.each([
    ['no row', 'acme/raced-absent', undefined],
    ['a row that holds updated_at', 'acme/raced-stamped', { status: 'active', onboarded_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-06-01T00:00:00.000Z' }],
    ['a row without updated_at', 'acme/raced-unstamped', { status: 'active' }],
  ])('a rule that another writer stores between the read of %s and the write stops the command, and the row stays as that writer left it', async (_read, repo, read) => {
    if (read) await rows.send(new PutCommand({ TableName: tableName, Item: { repo, ...read } }));
    // What a deploy of a Blueprint leaves: a rule, and its own `updated_at`.
    const deployed = {
      repo,
      status: 'active',
      onboarded_at: '2025-01-01T00:00:00.000Z',
      updated_at: '2025-07-01T00:00:00.000Z',
      cedar_policies: ['forbid (principal, action, resource);'],
    };
    // The availability probe of the lambda-microvm backend runs between the command's read and its write.
    const between = { send: () => rows.send(new PutCommand({ TableName: tableName, Item: deployed })) };

    await expect(onboardRepo(REGION, tableName, repo, {
      set: { compute_type: 'lambda-microvm', cedar_policies: ['permit (principal, action, resource);'] },
    }, { lambdaMicrovmClientFactory: () => between })).rejects.toThrow(`The record of '${repo}' changed while this command ran`);

    expect(await storedRow(repo)).toEqual(deployed);
  });

  test.each([
    ['the delete of a Blueprint', 'acme/raced-delete', { status: 'active', build_command: 'npm run build' }, { status: 'removed', ttl: 1900000000 }],
    [
      'the create of a Blueprint that declares a rule',
      'acme/raced-create',
      { status: 'removed', ttl: 1900000000 },
      { status: 'active', cedar_policies: ['forbid (principal, action, resource);'] },
    ],
  ])('a write that carries the updated_at the command read (%s) between the read and the write stops the command as well, and the row stays as that write left it', async (_write, repo, read, left) => {
    // The create and the delete of a Blueprint carry the time of one synth: either can write the `updated_at` that the other wrote.
    const stamps = { repo, onboarded_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-06-01T00:00:00.000Z' };
    await rows.send(new PutCommand({ TableName: tableName, Item: { ...stamps, ...read } }));
    const between = { send: () => rows.send(new PutCommand({ TableName: tableName, Item: { ...stamps, ...left } })) };

    await expect(onboardRepo(REGION, tableName, repo, {
      set: { compute_type: 'lambda-microvm', cedar_policies: ['permit (principal, action, resource);'] },
    }, { lambdaMicrovmClientFactory: () => between })).rejects.toThrow(`The record of '${repo}' changed while this command ran`);

    expect(await storedRow(repo)).toEqual({ ...stamps, ...left });
  });

  test.each([
    ['a row that holds updated_at', 'acme/raced-gone-stamped', { status: 'active', updated_at: '2025-06-01T00:00:00.000Z' }],
    ['a row without updated_at', 'acme/raced-gone-unstamped', { status: 'active' }],
  ])('the deletion of %s between the read and the write stops the command, and no row is created', async (_read, repo, read) => {
    await rows.send(new PutCommand({ TableName: tableName, Item: { repo, ...read } }));
    const between = { send: () => rows.send(new DeleteCommand({ TableName: tableName, Key: { repo } })) };

    await expect(onboardRepo(REGION, tableName, repo, { set: { compute_type: 'lambda-microvm' } }, { lambdaMicrovmClientFactory: () => between }))
      .rejects.toThrow(`The record of '${repo}' changed while this command ran`);

    expect(await storedRow(repo)).toBeUndefined();
  });

  test.each([
    ['no status', {}],
    ['a status the CLI does not know', { status: 'paused' }],
  ])('offboard retires a row with %s: its settings go, and an attribute the CLI has no type for stays', async (_shape, status) => {
    const kept = { repo: 'acme/unreadable', written_by_a_later_release: { nested: ['kept'] } };
    await rows.send(new PutCommand({ TableName: tableName, Item: { ...kept, build_command: 'npm run build', ...status } }));

    const config = await offboardRepo(REGION, tableName, kept.repo);

    const stored = await storedRow(kept.repo);
    expect(stored).toEqual({
      ...kept,
      status: 'removed',
      updated_at: expect.any(String),
      ttl: expect.any(Number),
      last_cli_change: { by: caller, at: stored?.updated_at, set: [], unset: [], offboard: true },
    });
    expect(config).toEqual(stored);
  });

  test('offboard removes every setting, and a repository that is onboarded again starts from what that command sets', async () => {
    // Every setting that `repo onboard` writes: one that is added to the row's type fails the compile here until it has a value.
    const settings: Required<RepoSettings> = {
      compute_type: 'agentcore',
      runtime_arn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/custom',
      model_id: 'global.anthropic.claude-opus-5-5',
      github_token_secret_arn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:repo-token',
      max_turns: 150,
      poll_interval_ms: 5000,
      max_budget_usd: 2.5,
      memory_token_budget: 4000,
      approval_gate_cap: 20,
      build_command: 'npm run build',
      lint_command: 'npm run lint',
      system_prompt_overrides: 'Prefer small commits.',
      cedar_policies: ['forbid (principal, action, resource);'],
      mcp_servers: ['registry://mcp_server/acme/aws-knowledge@^1.0.0'],
      cedar_policy_modules: ['registry://cedar_policy_module/acme/guard@^1.0.0'],
      skills: ['registry://skill/acme/readme-helper@^1.0.0'],
    };
    const repo = 'acme/retired';
    await onboardRepo(REGION, tableName, repo, { set: settings });
    // The setting that only a Blueprint writes, and an attribute the CLI has no type for.
    await rows.send(new UpdateCommand({
      TableName: tableName,
      Key: { repo },
      UpdateExpression: 'SET egress_allowlist = :domains, written_by_a_later_release = :later',
      ExpressionAttributeValues: { ':domains': ['example.com'], ':later': { nested: ['kept'] } },
    }));
    const onboarded = await storedRow(repo);
    expect(onboarded).toMatchObject({ ...settings, egress_allowlist: ['example.com'] });

    const config = await offboardRepo(REGION, tableName, repo);

    const retired = await storedRow(repo);
    // Exactly these attributes: no setting is left.
    expect(retired).toEqual({
      repo,
      status: 'removed',
      onboarded_at: onboarded?.onboarded_at,
      updated_at: expect.any(String),
      ttl: expect.any(Number),
      last_cli_change: { by: caller, at: retired?.updated_at, set: [], unset: [], offboard: true },
      written_by_a_later_release: { nested: ['kept'] },
    });
    expect(config).toEqual(retired);

    const { previous } = await onboardRepo(REGION, tableName, repo, { set: { max_turns: 50 } });

    const again = await storedRow(repo);
    expect(again).toEqual({
      repo,
      status: 'active',
      onboarded_at: onboarded?.onboarded_at,
      updated_at: expect.any(String),
      max_turns: 50,
      last_cli_change: { by: caller, at: again?.updated_at, set: ['max_turns'], unset: [] },
      written_by_a_later_release: { nested: ['kept'] },
    });
    expect(previous).toEqual(retired);
  });

  test('offboard of a repository without a row is refused and creates none', async () => {
    await expect(offboardRepo(REGION, tableName, 'acme/absent')).rejects.toBeInstanceOf(RepoNotOnboardedError);

    expect(await storedRow('acme/absent')).toBeUndefined();
  });
});
