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
 * The RepoTable row a Blueprint writes, against the AWS Emulator (ADR-013 Tier 2a).
 *
 * A Blueprint's custom resource makes one UpdateItem call for the create and the
 * update event, and another for the delete event. The test stands in for the
 * AwsCustomResource provider only: it reads a call from the synthesized template
 * and sends its parameters.
 *
 * Runs only through `jest.emulator.config.js` (see ./harness).
 */

import { randomUUID } from 'node:crypto';
import { type AttributeValue, DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Table } from 'aws-cdk-lib/aws-dynamodb';
import { Blueprint, type BlueprintProps } from '../../src/constructs/blueprint';
import { RepoTable } from '../../src/constructs/repo-table';
import { makeClient } from '../../src/handlers/shared/ua';
import { emulatorTables } from './harness';

// The table name is unique to this file's run.
const TABLE_NAME = `emu-${randomUUID().slice(0, 8)}-repos`;

const ddb = makeClient(DynamoDBClient);

/** A repository no other test has written, so tests need no cleanup between them. */
const newRepo = (): string => `acme/${randomUUID()}`;

/**
 * Send the call that a Blueprint for `repo` makes on create and on update.
 * @param repo - the repository the Blueprint registers.
 * @param props - what the Blueprint declares.
 * @returns the timestamp the call carries.
 */
async function write(repo: string, props: Partial<BlueprintProps> = {}): Promise<AttributeValue> {
  const stack = new Stack(new App(), 'Blueprints');
  new Blueprint(stack, 'Blueprint', { repo, repoTable: Table.fromTableName(stack, 'RepoTable', TABLE_NAME), ...props });
  // With a literal table name the property is a JSON string, not an Fn::Join.
  const { parameters } = JSON.parse(Object.values(Template.fromStack(stack).findResources('Custom::AWS'))[0].Properties.Update);
  await ddb.send(new UpdateItemCommand(parameters));
  return parameters.ExpressionAttributeValues[':now'];
}

/**
 * Send the call that the Blueprint for `repo` makes when it is deleted.
 * @param repo - the repository the Blueprint registered.
 * @returns the parameters of the call.
 */
async function remove(repo: string): Promise<{
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, AttributeValue>;
}> {
  const stack = new Stack(new App(), 'Blueprints');
  new Blueprint(stack, 'Blueprint', { repo, repoTable: Table.fromTableName(stack, 'RepoTable', TABLE_NAME) });
  const { parameters } = JSON.parse(Object.values(Template.fromStack(stack).findResources('Custom::AWS'))[0].Properties.Delete);
  await ddb.send(new UpdateItemCommand(parameters));
  return parameters;
}

/**
 * Read a repository's row.
 * @param repo - the repository.
 * @returns the stored attributes, or undefined when there is no row.
 */
async function row(repo: string): Promise<Record<string, AttributeValue> | undefined> {
  const { Item } = await ddb.send(new GetItemCommand({ TableName: TABLE_NAME, Key: { repo: { S: repo } }, ConsistentRead: true }));
  return Item;
}

describe('Blueprint row against the AWS Emulator', () => {
  emulatorTables((stack) => {
    new RepoTable(stack, 'Repos', { tableName: TABLE_NAME });
  });
  afterAll(() => ddb.destroy());

  test('a repository with no row gets an active one', async () => {
    const repo = newRepo();

    const now = await write(repo);

    expect(await row(repo)).toEqual({ repo: { S: repo }, status: { S: 'active' }, onboarded_at: now, updated_at: now });
  });

  test('a deleted Blueprint leaves a removed row with no setting, and a Blueprint that declares the repository again writes only what it declares', async () => {
    const repo = newRepo();
    const onboarded = await write(repo, {
      compute: { type: 'agentcore', runtimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/custom' },
      agent: {
        modelId: 'us.anthropic.claude-sonnet-4-6',
        maxTurns: 150,
        maxBudgetUsd: 25,
        memoryTokenBudget: 4000,
        systemPromptOverrides: 'Always use TypeScript.',
      },
      credentials: { githubTokenSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:token' },
      pipeline: { pollIntervalMs: 15000, buildCommand: 'npm run build', lintCommand: 'npm run lint' },
      networking: { egressAllowlist: ['registry.example.com'] },
      security: { cedarPolicies: ['permit (principal, action, resource);'], approvalGateCap: 25 },
      assets: {
        mcpServers: ['registry://mcp_server/acme/pdf-tools@^1.4.1'],
        cedarPolicyModules: ['registry://cedar_policy_module/acme/force-push@~2.0.0'],
        skills: ['registry://skill/acme/research@1.0.0'],
      },
    });
    // The CLI's record of its last change, which no call of a Blueprint names.
    const lastCliChange = {
      M: { by: { S: 'arn:aws:iam::123456789012:user/operator' }, at: { S: '2024-06-01T00:00:00.000Z' }, set: { L: [{ S: 'model_id' }] }, unset: { L: [] } },
    };
    await ddb.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { repo: { S: repo } },
      UpdateExpression: 'SET last_cli_change = :change',
      ExpressionAttributeValues: { ':change': lastCliChange },
    }));
    const kept = { repo: { S: repo }, onboarded_at: onboarded, last_cli_change: lastCliChange };
    const before = await row(repo);

    const { ExpressionAttributeNames, ExpressionAttributeValues } = await remove(repo);

    expect(await row(repo)).toEqual({ ...kept, status: { S: 'removed' }, updated_at: ExpressionAttributeValues[':now'], ttl: ExpressionAttributeValues[':ttl'] });
    // The row held every attribute that the delete names but ttl, so the line above shows each setting gone.
    const named = Object.values(ExpressionAttributeNames).filter(name => name !== 'ttl');
    expect(Object.keys(before ?? {}).sort()).toEqual([...Object.keys(kept), ...named].sort());

    const now = await write(repo, { agent: { maxTurns: 50 } });

    expect(await row(repo)).toEqual({ ...kept, status: { S: 'active' }, updated_at: now, max_turns: { N: '50' } });
  });

  // A row that was removed before the delete removed the settings holds them until it expires.
  test('a removed row that still holds settings becomes active again, loses ttl and keeps those settings and onboarded_at', async () => {
    const repo = newRepo();
    const kept = {
      repo: { S: repo },
      model_id: { S: 'us.anthropic.claude-sonnet-4-6' },
      max_turns: { N: '150' },
      onboarded_at: { S: '2024-01-01T00:00:00.000Z' },
    };
    await ddb.send(new PutItemCommand({
      TableName: TABLE_NAME,
      Item: {
        ...kept,
        status: { S: 'removed' },
        updated_at: { S: '2024-06-01T00:00:00.000Z' },
        ttl: { N: String(Math.floor(Date.now() / 1000) + 86400) },
      },
    }));

    const now = await write(repo);

    expect(await row(repo)).toEqual({ ...kept, status: { S: 'active' }, updated_at: now });
  });

  test('the settings a Blueprint declares are written', async () => {
    const repo = newRepo();

    await write(repo, { agent: { maxTurns: 50 }, pipeline: { buildCommand: 'npm run build' } });

    expect(await row(repo)).toMatchObject({ max_turns: { N: '50' }, build_command: { S: 'npm run build' } });
  });

  test('a Blueprint that declares no asset list removes the stored MCP servers and skills and keeps the stored policy modules, and one that declares the modules as [] removes them', async () => {
    const repo = newRepo();
    const modules = { L: [{ S: 'registry://cedar_policy_module/acme/force-push@~2.0.0' }] };
    await ddb.send(new PutItemCommand({
      TableName: TABLE_NAME,
      Item: {
        repo: { S: repo },
        status: { S: 'active' },
        mcp_servers: { L: [{ S: 'registry://mcp_server/acme/pdf-tools@^1.4.1' }] },
        cedar_policy_modules: modules,
        skills: { L: [{ S: 'registry://skill/acme/research@1.0.0' }] },
      },
    }));

    const now = await write(repo);
    expect(await row(repo)).toEqual({ repo: { S: repo }, status: { S: 'active' }, onboarded_at: now, updated_at: now, cedar_policy_modules: modules });

    await write(repo, { assets: { cedarPolicyModules: [] } });
    expect(await row(repo)).not.toHaveProperty('cedar_policy_modules');
  });
});
