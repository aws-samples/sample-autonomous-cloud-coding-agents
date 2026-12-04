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

import * as fs from 'fs';
import * as path from 'path';
import { ConflictException, ValidationException } from '@aws-sdk/client-agent-registry-control';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handler } from '../../src/handlers/registry-publish';
import { RegistryPublishIncompleteError } from '../../src/handlers/shared/registry/types';

// The handler gets a fake registry client (no AWS), as in registry-handlers.test.ts,
// which holds the authentication, validation and happy-path cases of this handler.
const mockPublish = jest.fn();
jest.mock('../../src/handlers/shared/registry/factory', () => {
  const actual = jest.requireActual('../../src/handlers/shared/registry/factory');
  return { ...actual, makeRegistryClient: () => ({ publish: mockPublish }) };
});
jest.mock('ulid', () => ({ ulid: jest.fn(() => 'REQ-ULID') }));

const validBody = {
  kind: 'mcp_server',
  namespace: 'acme',
  name: 'pdf-tools',
  asset_version: '1.0.0',
  discovery: { name: 'acme/pdf-tools', description: 'd', version: '1.0.0' },
  runtime: { transport: 'http', url: 'https://x' },
};

const publishedRecord = {
  kind: 'mcp_server',
  namespace: 'acme',
  name: 'pdf-tools',
  version: '1.0.0',
  status: 'PENDING_APPROVAL',
  storageMode: 'native',
  discovery: {},
  runtime: {},
};

/** Send `body` to the handler as a member of RegistryPublisher. */
function publish(body: Record<string, unknown>): Promise<APIGatewayProxyResult> {
  return handler({
    body: JSON.stringify(body),
    requestContext: { authorizer: { claims: { 'sub': 'user-1', 'cognito:groups': 'RegistryPublisher' } } },
  } as unknown as APIGatewayProxyEvent);
}

beforeEach(() => mockPublish.mockReset());

describe('registry-publish handler: the coordinates must be strings', () => {
  // RegExp.prototype.test converts its argument to a string, so ['acme'] and 5 used to
  // pass the shape checks. The adapter compares stored coordinates with ===, which no
  // array or number equals, so its immutability check found no existing record.
  test.each([
    ['namespace is an array', { namespace: ['acme'] }],
    ['name is a number', { name: 5 }],
    ['name is an array', { name: ['pdf-tools'] }],
    ['asset_version is an array', { asset_version: ['1.0.0'] }],
  ])('400 when %s, and nothing is published', async (_label, override) => {
    mockPublish.mockResolvedValue(publishedRecord);
    const res = await publish({ ...validBody, ...override });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe('VALIDATION_ERROR');
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

describe('registry-publish handler: what a refused publish tells the publisher', () => {
  test('409 says so when the slot is held by a corrupt record that has to be deleted', async () => {
    // The message the adapter builds when the existing record does not parse.
    mockPublish.mockRejectedValue(new ConflictException({
      message: 'record mcp_server/acme/pdf-tools@1.0.0 already exists but its descriptor is malformed (MALFORMED_DESCRIPTOR); delete it before republishing',
      $metadata: {},
    }));
    const res = await publish(validBody);
    expect(res.statusCode).toBe(409);
    const { error } = JSON.parse(res.body);
    expect(error.code).toBe('REGISTRY_VERSION_EXISTS');
    expect(error.message).toContain('descriptor is malformed (MALFORMED_DESCRIPTOR); delete it before republishing');
  });

  test('400 with the reason when AWS rejects the record as invalid', async () => {
    // AWS validates a record when it is created (a name or version above 255 characters,
    // a descriptor above its size limit, a server.json that does not follow the MCP
    // schema) and answers ValidationException. The wording is modelled on the example
    // in the user guide's troubleshooting page.
    mockPublish.mockRejectedValue(new ValidationException({
      message: "Schema validation failed: content is not in compliance with schema version '2025-12-11' for descriptor type 'mcp'.",
      reason: 'FieldValidationFailed',
      $metadata: {},
    }));
    const res = await publish(validBody);
    expect(res.statusCode).toBe(400);
    const { error } = JSON.parse(res.body);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toContain("not in compliance with schema version '2025-12-11'");
  });

  test('502 with the record id and what to do with it when the publish stops after the record is created', async () => {
    mockPublish.mockRejectedValue(new RegistryPublishIncompleteError(
      'rec-1',
      'record mcp_server/acme/pdf-tools@1.0.0 was created (id rec-1) but could not be driven to a resolvable state; approve or delete it before retrying',
      new Error('record rec-1 did not leave CREATING within 10 polls'),
    ));
    const res = await publish(validBody);
    expect(res.statusCode).toBe(502);
    const { error } = JSON.parse(res.body);
    expect(error.code).toBe('REGISTRY_PUBLISH_INCOMPLETE');
    expect(error.message).toContain('approve or delete it before retrying');
    expect(error.message).toContain('record id: rec-1');
  });
});

describe('registry-publish handler: an mcp_server the agent could not load is refused', () => {
  // The agent writes a pinned server into the session's MCP configuration, where a header
  // value that is not a string, or arguments that are not a list of strings, make the CLI
  // skip the server. The agent fails such a task; the publisher should hear it first.
  test.each([
    ['a header value is a number', { transport: 'http', url: 'https://x', headers: { 'X-Shard': 3 } }, /headers.*string values/],
    ['a header value is null', { transport: 'http', url: 'https://x', headers: { 'X-Shard': null } }, /headers.*string values/],
    ['one of two header values is a number', { transport: 'http', url: 'https://x', headers: { 'Authorization': 'Bearer t', 'X-Shard': 3 } }, /headers.*string values/],
    // The agent reads headers for http and sse and args for stdio only; the endpoint refuses a
    // wrong shape whatever the transport, as its contract type reads.
    ['a header value is a number on a stdio server', { transport: 'stdio', command: 'npx', headers: { 'X-Shard': 3 } }, /headers.*string values/],
    ['args is a string on an http server', { transport: 'http', url: 'https://x', args: 'x' }, /args.*array of strings/],
    ['args is a string', { transport: 'stdio', command: 'npx', args: '-y pkg' }, /args.*array of strings/],
    ['args holds a number', { transport: 'stdio', command: 'npx', args: [1, 'pkg'] }, /args.*array of strings/],
    ['args is null', { transport: 'stdio', command: 'npx', args: null }, /args.*array of strings/],
  ])('400 when %s, and nothing is published', async (_label, runtime, message) => {
    mockPublish.mockResolvedValue(publishedRecord);
    const res = await publish({ ...validBody, runtime });
    expect(res.statusCode).toBe(400);
    const { error } = JSON.parse(res.body);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toMatch(message);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  test.each([
    ['string headers', { transport: 'http', url: 'https://x', headers: { 'X-Shard': '3' } }],
    ['no headers', { transport: 'sse', url: 'https://x' }],
    ['an empty headers object', { transport: 'http', url: 'https://x', headers: {} }],
    ['a list of strings as args', { transport: 'stdio', command: 'npx', args: ['-y', 'pkg'] }],
    ['an empty list of args', { transport: 'stdio', command: 'npx', args: [] }],
  ])('201 with %s', async (_label, runtime) => {
    mockPublish.mockResolvedValue(publishedRecord);
    const res = await publish({ ...validBody, runtime });
    expect(res.statusCode).toBe(201);
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });
});

describe('registry-publish handler: a cedar_policy_module without a statement, or larger than the agent loads, is refused', () => {
  // The agent parses a pinned module when a task starts and fails the task on a text it cannot load.
  // Publishing parses nothing: it looks for the opening of a statement and measures the text.
  const FORBID = 'forbid (principal, action, resource);';
  const publishModule = (cedarText: string): Promise<APIGatewayProxyResult> =>
    publish({ ...validBody, kind: 'cedar_policy_module', name: 'guard', runtime: { cedar_text: cedarText } });

  test.each([
    ['prose', 'This module forbids a push to the main branch and permits everything else.'],
    ['a policy in the JSON form of Cedar', JSON.stringify({ effect: 'forbid', principal: { op: 'All' }, action: { op: 'All' }, resource: { op: 'All' }, conditions: [] })],
    ['a JSON document that holds the statement in a string', JSON.stringify({ cedar_text: FORBID })],
    ['a keyword in upper case', 'FORBID (principal, action, resource);'],
  ])('400 when cedar_text is %s, and nothing is published', async (_label, cedarText) => {
    mockPublish.mockResolvedValue(publishedRecord);
    const res = await publishModule(cedarText);
    expect(res.statusCode).toBe(400);
    const { error } = JSON.parse(res.body);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe('cedar_policy_module runtime.cedar_text holds no permit or forbid statement.');
    expect(mockPublish).not.toHaveBeenCalled();
  });

  test.each([
    ['a forbid statement with a space before the parenthesis', FORBID],
    ['a permit statement without the space', 'permit(principal, action, resource);'],
    ['annotations on the lines in front of the statement', `@tier("hard")\n@rule_id("no_push")\n${FORBID}`],
    ['annotations directly in front of the statement', `@tier("hard")@rule_id("no_push")${FORBID}`],
    ['a statement after a comment line', `// a push to main needs a person\n${FORBID}`],
    ['an indented statement with a line break before the parenthesis', '\tforbid\n\t(principal, action, resource);'],
    // The first statement is not seen, because a comment stands between the word and the parenthesis: the second decides.
    // The agent refuses this text (two statements without annotations): the row holds the pattern only.
    ['a statement directly after the semicolon of the one before it', `permit // everything else\n(principal, action, resource);${FORBID}`],
  ])('201 with %s', async (_label, cedarText) => {
    mockPublish.mockResolvedValue(publishedRecord);
    const res = await publishModule(cedarText);
    expect(res.statusCode).toBe(201);
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  test('201 at the size the agent loads for one task, 400 with both sizes one byte above it', async () => {
    // The agent refuses more operator rules than this for one task, so the handler's copy of the number has to follow it.
    const policy = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'agent', 'src', 'policy.py'), 'utf-8');
    const [, kib, bytesPerKib] = /^POLICIES_MAX_BYTES: int = (\d+) \* (\d+)\b/m.exec(policy) ?? [];
    const limit = Number(kib) * Number(bytesPerKib);
    expect(limit).toBeGreaterThan(0);
    // A statement that its comment pads, two bytes per character: a count of characters would publish both texts.
    const head = `${FORBID} //`;
    const atLimit = head + 'é'.repeat((limit - Buffer.byteLength(head)) / 2);
    expect(Buffer.byteLength(atLimit)).toBe(limit);
    mockPublish.mockResolvedValue(publishedRecord);

    expect((await publishModule(atLimit)).statusCode).toBe(201);

    // The byte above is a final newline: the agent measures the text as it is stored, white space at its ends included.
    const res = await publishModule(`${atLimit}\n`);
    expect(res.statusCode).toBe(400);
    const { error } = JSON.parse(res.body);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe(
      `cedar_policy_module runtime.cedar_text is ${limit + 1} bytes of UTF-8. The agent's policy engine loads at most ${limit} bytes for one task, `
      + "a repository's own rules and its policy modules together.",
    );
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });
});
