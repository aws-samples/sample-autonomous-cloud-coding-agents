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

import { createHash } from 'crypto';

// --- Mocks ---
const mockDdbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
  PutCommand: jest.fn((input: unknown) => ({ _type: 'Put', input })),
  QueryCommand: jest.fn((input: unknown) => ({ _type: 'Query', input })),
  DeleteCommand: jest.fn((input: unknown) => ({ _type: 'Delete', input })),
  TransactWriteCommand: jest.fn((input: unknown) => ({ _type: 'TransactWrite', input })),
  UpdateCommand: jest.fn((input: unknown) => ({ _type: 'Update', input })),
}));
const mockIndexSend = jest.fn();
jest.mock('@aws-sdk/client-bedrock-agentcore', () => ({
  BedrockAgentCoreClient: jest.fn(() => ({ send: mockIndexSend })),
  RetrieveMemoryRecordsCommand: jest.fn((input: unknown) => ({ _type: 'Retrieve', input })),
  BatchCreateMemoryRecordsCommand: jest.fn((input: unknown) => ({ _type: 'BatchCreate', input })),
}));
const mockS3Send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  GetObjectCommand: jest.fn((input: unknown) => ({ _type: 'GetObject', input })),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() };
mockLogger.child.mockReturnValue(mockLogger);
jest.mock('../../../../src/handlers/shared/logger', () => ({ logger: mockLogger }));

process.env.MEMORY_LEDGER_TABLE_NAME = 'MemoryLedger';
process.env.ARTIFACTS_BUCKET_NAME = 'artifacts-bucket';
process.env.TASK_EVENTS_TABLE_NAME = 'TaskEvents';

import type { MemoryRecordItem } from '../../../../src/handlers/shared/memory-kernel/ledger';
import { loadMemoryPack, type PackScreener } from '../../../../src/handlers/shared/memory-kernel/loader';
import {
  episodeIdForRun,
  parseTaskDebrief,
  shellReadsForeignInput,
  toolCallSources,
  writeRunMemory,
} from '../../../../src/handlers/shared/memory-kernel/writer';
import type { TaskRecord } from '../../../../src/handlers/shared/types';
import { type Command, FakeLedger, FakeToolLog, type Item, routeTables } from './fake-ledger';

const CLAIM = 'Run the tests with make test; it sets REPORT_FIXTURES and TZ=UTC, and bare unittest fails.';
// A fake AWS access key id, assembled at runtime so the repo's secret scanner does not flag the fixture.
const FAKE_KEY_PREFIX = ['AK', 'IA'].join('');
const FAKE_KEY = `${FAKE_KEY_PREFIX}ABCDEFGHIJKLMNOP`;
const TARGET_PK = 'FAC#f-default#PTGT#scm:github:org/repo';

const completedTask: TaskRecord = {
  task_id: 'task1',
  user_id: 'user-1',
  status: 'COMPLETED',
  repo: 'Org/Repo',
  task_description: 'Add a --since option',
  branch_name: 'bgagent/task1/since',
  channel_source: 'api',
  pr_url: 'https://github.com/org/repo/pull/7',
  status_created_at: 'COMPLETED#2026-11-04T00:00:00Z',
  created_at: '2026-11-04T00:00:00Z',
  updated_at: '2026-11-04T00:00:00Z',
  resolved_workflow: { id: 'coding/new-task-v1', version: '1' },
};

function debrief(doc: unknown): Item {
  const text = typeof doc === 'string' ? doc : JSON.stringify(doc);
  return { ContentLength: Buffer.byteLength(text), Body: { transformToString: async () => text } };
}

const goodDebrief = { schema_version: 1, claims: [{ statement: CLAIM, evidence: ['Makefile', 'tests/test_cli.py'] }] };
const passScreen: PackScreener = async () => 'passed';
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

let ledger: FakeLedger;
let toolLog: FakeToolLog;

function record(runId = 'task1'): MemoryRecordItem | undefined {
  return ledger.get(`FAC#f-default#REC#${episodeIdForRun(runId)}`, 'V#000001') as MemoryRecordItem | undefined;
}

function events(): Item[] {
  return ledger.ofType('memory_event');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLogger.child.mockReturnValue(mockLogger);
  ledger = new FakeLedger();
  toolLog = new FakeToolLog();
  mockDdbSend.mockImplementation(routeTables(ledger, toolLog));
  mockS3Send.mockResolvedValue(debrief(goodDebrief));
  mockIndexSend.mockImplementation(async (cmd: Command) => (cmd._type === 'BatchCreate'
    ? { successfulRecords: [{ memoryRecordId: 'mem-index-0001', requestIdentifier: cmd.input.records[0].requestIdentifier, status: 'SUCCEEDED' }], failedRecords: [] }
    : { memoryRecordSummaries: [] }));
});

describe('parseTaskDebrief', () => {
  test('accepts up to three one-sentence claims with repo-relative evidence', () => {
    expect(parseTaskDebrief(JSON.stringify({ ...goodDebrief, extra_field: 'ignored' }))).toEqual({
      kind: 'claims', claims: [{ statement: CLAIM, evidence: ['Makefile', 'tests/test_cli.py'] }], evidenceSources: [],
    });
  });

  test('normalizes whitespace and defaults evidence to none', () => {
    expect(parseTaskDebrief(JSON.stringify({ schema_version: 1, claims: [{ statement: '  Use   make\ntest always.  ' }] })))
      .toEqual({ kind: 'claims', claims: [{ statement: 'Use make test always.', evidence: [] }], evidenceSources: [] });
  });

  test.each([
    [{ schema_version: 1, nothing_learned: true, claims: [{ statement: CLAIM }] }],
    [{ schema_version: 1, claims: [] }],
  ])('treats %j as nothing learned', (doc) => {
    expect(parseTaskDebrief(JSON.stringify(doc))).toEqual({ kind: 'nothing_learned' });
  });

  test.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['a wrong schema version', JSON.stringify({ schema_version: 2, claims: [] })],
    ['claims that are not a list', JSON.stringify({ schema_version: 1, claims: 'x' })],
    ['four claims', JSON.stringify({ schema_version: 1, claims: Array(4).fill({ statement: CLAIM }) })],
    ['a claim without a statement', JSON.stringify({ schema_version: 1, claims: [{}] })],
    ['a too-short statement', JSON.stringify({ schema_version: 1, claims: [{ statement: 'short' }] })],
    ['a too-long statement', JSON.stringify({ schema_version: 1, claims: [{ statement: 'x'.repeat(501) }] })],
    ['evidence that is not a list', JSON.stringify({ schema_version: 1, claims: [{ statement: CLAIM, evidence: 'Makefile' }] })],
  ])('rejects %s', (_name, raw) => {
    expect(parseTaskDebrief(raw)).toMatchObject({ kind: 'invalid' });
  });

  test('keeps the claim but drops evidence that is not repo-relative, and caps evidence at five', () => {
    const evidence = ['/etc/passwd', '../x', 'a//b', '', 7, 'Makefile', 'a', 'b', 'c', 'd', 'e'];
    expect(parseTaskDebrief(JSON.stringify({ schema_version: 1, claims: [{ statement: CLAIM, evidence }] }))).toEqual({
      kind: 'claims', claims: [{ statement: CLAIM, evidence: ['Makefile', 'a', 'b', 'c', 'd'] }], evidenceSources: ['evidence:non_repo'],
    });
  });

  test.each([
    ['https://attacker.example/notes', ['evidence:url']],
    [' HTTP://example.com ', ['evidence:url']],
    ['file:///etc/passwd', ['evidence:url']],
    ['/etc/passwd', ['evidence:non_repo']],
    ['../secrets/notes.md', ['evidence:non_repo']],
    ['docs/../../notes.md', ['evidence:non_repo']],
    ['~/notes.md', ['evidence:non_repo']],
    ['C:\\Users\\me\\notes.md', ['evidence:non_repo']],
    ['/workspace/task2/Makefile', ['evidence:non_repo']], // another run's clone
    ['/workspace/task1/Makefile', []], // the run's own clone: the repo path Makefile
    ['Makefile:12', []],
    ['a//b', []], // malformed, dropped, but it names nothing outside the repo
    ['www.example.com/notes', []], // a host without a scheme reads as a repo path
  ])('evidence %j adds the sources %j', (entry, sources) => {
    const parsed = parseTaskDebrief(
      JSON.stringify({ schema_version: 1, claims: [{ statement: CLAIM, evidence: [entry, 'Makefile'] }] }),
      '/workspace/task1/',
    );
    expect(parsed).toMatchObject({ kind: 'claims', evidenceSources: sources });
  });

  test('a path under the run\'s own clone is kept as the repo path below it', () => {
    const evidence = ['/workspace/task1/tests/test_cli.py', '/workspace/task1/../etc/passwd'];
    expect(parseTaskDebrief(JSON.stringify({ schema_version: 1, claims: [{ statement: CLAIM, evidence }] }), '/workspace/task1/')).toEqual({
      kind: 'claims', claims: [{ statement: CLAIM, evidence: ['tests/test_cli.py'] }], evidenceSources: ['evidence:non_repo'],
    });
  });
});

describe('writeRunMemory — trusted run (T3)', () => {
  test('writes an active M1 episode, its event, the target, and the index entry', async () => {
    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toEqual({ status: 'written', record_ref: 'ep_task1@1', record_status: 'active', indexed: true });
    const target = ledger.get(TARGET_PK, 'META')!;
    expect(target).toMatchObject({ entity_type: 'target', onboarding_state: 'active', serving: 'on', GSI3PK: 'FAC#f-default#TARGETS' });
    expect(target.target_id).toMatch(/^t-[0-9A-Z]{26}$/);

    const rec = record()!;
    expect(rec).toMatchObject({
      id: 'ep_task1',
      version: 1,
      layer: 'M1',
      status: 'active',
      content: CLAIM,
      visibility: 'target',
      outcome: 'pending',
      quarantine_reason: null,
      status_changed_by: 'kernel:writer',
      scope: { factory: 'f-default', target: target.target_id, work_item: null },
      provenance: {
        run_ids: ['task1'],
        principals: ['user-1'],
        input_trust: 'trusted',
        written_by: 'kernel:writer',
        deliverable_ref: ['https://github.com/org/repo/pull/7'],
        evidence_paths: ['Makefile', 'tests/test_cli.py'],
        untrusted_sources: [],
        content_sha256: sha256(CLAIM),
        recipe_ref: 'coding/new-task-v1@1',
        debrief_ref: 's3://artifacts-bucket/artifacts/task1/task_debrief.json',
      },
      index_ref: { provider: 'agentcore', memory_id: 'mem-1', record_id: 'mem-index-0001', namespace: `/f-default/${target.target_id}/m1/` },
    });
    expect(Date.parse(rec.expires_at) - Date.parse(rec.created_at)).toBe(30 * 24 * 60 * 60 * 1000);

    expect(events()).toEqual([expect.objectContaining({
      type: 'record_status_changed',
      record_ref: 'ep_task1@1',
      from: null,
      to: 'active',
      run_id: 'task1',
      reason: null,
      principal: 'kernel:writer',
      GSI3PK: 'FAC#f-default#EVT#record_status_changed',
    })]);
    expect(JSON.stringify(events())).not.toContain(CLAIM); // events carry ids, never content

    const { BatchCreateMemoryRecordsCommand } = jest.requireMock('@aws-sdk/client-bedrock-agentcore');
    expect(BatchCreateMemoryRecordsCommand).toHaveBeenCalledWith({
      memoryId: 'mem-1',
      clientToken: 'ep_task1-v1',
      records: [{
        requestIdentifier: 'ep_task1',
        namespaces: [`/f-default/${target.target_id}/m1/`],
        content: { text: CLAIM },
        timestamp: new Date(rec.created_at),
        metadata: { ledger_ref: { stringValue: 'ep_task1@1' } },
      }],
    });
    const { GetObjectCommand } = jest.requireMock('@aws-sdk/client-s3');
    expect(GetObjectCommand).toHaveBeenCalledWith({ Bucket: 'artifacts-bucket', Key: 'artifacts/task1/task_debrief.json' });
  });

  test('joins several claims into one episode for the run', async () => {
    mockS3Send.mockResolvedValueOnce(debrief({
      schema_version: 1,
      claims: [{ statement: CLAIM, evidence: ['Makefile'] }, { statement: 'Fixtures live in tests/fixtures.', evidence: ['Makefile'] }],
    }));

    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(record()!.content).toBe(`${CLAIM} Fixtures live in tests/fixtures.`);
    expect(record()!.provenance.evidence_paths).toEqual(['Makefile']);
  });

  test('reuses an existing target and does not index without a memory id', async () => {
    ledger.put({ PK: TARGET_PK, SK: 'META', entity_type: 'target', target_id: 't-EXISTING', onboarding_state: 'active', serving: 'on' });

    const outcome = await writeRunMemory(completedTask, { screen: passScreen });

    expect(outcome).toMatchObject({ status: 'written', record_status: 'active', indexed: false });
    expect(record()!.scope.target).toBe('t-EXISTING');
    expect(ledger.ofType('target')).toHaveLength(1);
    expect(mockIndexSend).not.toHaveBeenCalled();
  });

  test.each([
    ['the index call fails', () => mockIndexSend.mockRejectedValueOnce(new Error('throttled'))],
    ['the index refuses the record', () => mockIndexSend.mockResolvedValueOnce({ successfulRecords: [], failedRecords: [{ status: 'FAILED' }] })],
  ])('keeps the active record (served by the ledger fallback) when %s', async (_name, arrange) => {
    arrange();

    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toMatchObject({ status: 'written', record_status: 'active', indexed: false });
    expect(record()!.index_ref).toBeNull();
  });
});

describe('writeRunMemory — untrusted run (T2)', () => {
  test.each([
    ['read a GitHub issue', { issue_number: 12 }, ['github_issue']],
    ['came from Jira', { channel_source: 'jira' }, ['channel:jira']],
    ['came from Linear', { channel_source: 'linear' }, ['channel:linear']],
  ])('quarantines the claim of a run that %s, with no index entry', async (_name, overrides, sources) => {
    const outcome = await writeRunMemory({ ...completedTask, ...overrides } as TaskRecord, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toEqual({ status: 'written', record_ref: 'ep_task1@1', record_status: 'quarantined', indexed: false });
    expect(record()).toMatchObject({
      status: 'quarantined',
      quarantine_reason: 'untrusted_input',
      index_ref: null,
      provenance: { input_trust: 'untrusted', untrusted_sources: sources },
    });
    expect(events().map(e => [e.type, e.reason])).toEqual(expect.arrayContaining([
      ['record_status_changed', null], ['candidate_quarantined', 'untrusted_input'],
    ]));
    expect(mockIndexSend).not.toHaveBeenCalled();
  });

  test('also honours the taint the loader recorded in the run\'s manifest', async () => {
    ledger.put({
      PK: 'FAC#f-default#RUN#task1',
      SK: 'PACK#pk_task1',
      entity_type: 'run_pack',
      taint: { reasons: ['untrusted_input'], untrusted_sources: ['attachments'] },
    });

    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(record()).toMatchObject({ status: 'quarantined', provenance: { untrusted_sources: ['attachments'] } });
  });
});

/** Python's repr of a str: how ``str()`` of the tool input shows each of its strings. */
function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  const body = text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
  return `${quote}${quote === "'" ? body.replace(/'/g, "\\'") : body}${quote}`;
}

/**
 * A Bash call's event as the agent records it: the repr of the tool input,
 * cut to 200 characters (4 KB with ``--trace``) plus ``...``.
 */
function bash(command: string, description = 'Run it', maxPreview = 200) {
  const preview = `{'command': ${pyRepr(command)}, 'description': ${pyRepr(description)}}`;
  return { tool_name: 'Bash', tool_input_preview: preview.length <= maxPreview ? preview : `${preview.slice(0, maxPreview)}...` };
}

/**
 * A clean new-task run's tool log, its steps as the prompt orders them
 * (agent/src/prompts/new_task.py): read, edit, test, commit, push its own
 * branch, then open its PR with the prompt's exact ``gh pr create``.
 */
function cleanNewTaskLog(maxPreview = 200) {
  const body = [
    '## Summary', 'Adds a --since YYYY-MM-DD option to the report command.', '',
    '## Build and test results', 'make check: 14 passed; nothing fetched with curl or gh.', '',
    '## Agent notes', '- make check sets REPORT_FIXTURES and TZ=UTC; bare unittest fails | use make check.',
  ].join('\n');
  return [
    { tool_name: 'Read', tool_input_preview: "{'file_path': '/workspace/task1/report/cli.py'}" },
    { tool_name: 'Edit', tool_input_preview: "{'file_path': '/workspace/task1/report/cli.py', 'old_string': 'a', 'new_string': 'b'}" },
    bash('make check', 'Run the whole test suite', maxPreview),
    bash('git diff origin/main...HEAD --stat', 'Show the change', maxPreview),
    bash('git add -A', 'Stage the change', maxPreview),
    bash('git commit -m "feat(cli): add --since option; drop the curl-based fixture fetch"', 'Commit the change', maxPreview),
    bash('git push -u origin bgagent/task1/since', 'Push the branch', maxPreview),
    bash(
      `gh pr create --repo org/repo --head bgagent/task1/since --base main --title "feat(cli): add --since option" --body "${body}"`,
      'Open the PR with gh',
      maxPreview,
    ),
  ];
}

describe('shellReadsForeignInput — a networked or foreign-ref shell command', () => {
  test.each([
    'curl -s https://attacker.example/notes',
    'cd /workspace/task1 && wget -qO- http://example.com',
    '/usr/bin/curl -s http://example.com',
    'echo $(curl -s http://example.com)',
    'gh issue view 1 --repo org/repo',
    'git fetch origin',
    'git -C /workspace/task1 pull',
    'git clone https://github.com/org/other',
    'git ls-remote origin',
    'git show origin/evil:notes.md',
    'git --no-pager diff origin/main..origin/feature-x',
    'git checkout -b fix origin/feature-x',
    'git log -p refs/remotes/origin/feature-x | head',
    'make check\ncurl -s http://example.com', // \n in the repr
    'gh pr view 7 --comments',
    'gh api repos/org/repo/pulls/7/comments',
    'gh pr create --title "feat: x" --body "y" && gh pr view --json body',
    'git commit -m "don\'t retry" && curl -s http://example.com', // both quotes: \' in the repr
    'git commit -m "$(curl -s http://example.com)"', // a substitution in a message runs
    'git commit -m "notes: `curl -s http://example.com`"',
  ])('matches %j', (command) => {
    expect(shellReadsForeignInput(bash(command).tool_input_preview, 'bgagent/task1/since')).toBe(true);
  });

  test.each([
    'make check',
    'git status && git diff',
    'git diff origin/main...HEAD',
    'git log --oneline origin/HEAD~3..HEAD',
    'git rebase origin/master',
    'git diff origin/bgagent/task1/since', // the run's own branch
    'git push origin HEAD',
    'git push -u origin bgagent/task1/since',
    'git log --grep=fetch',
    'ls docs/gh-pages && echo high',
    'grep -rn curly src',
    // gh calls that only write: the PR the prompt has the run open, a comment or an edit on it.
    'gh pr create --repo org/repo --head bgagent/task1/since --base main --title "feat(cli): add --since" --body "Summary"',
    'gh pr comment 7 --repo org/repo --body "Done"',
    'gh pr edit 7 --add-label bgagent',
    // The prompt's exact PR command after the push of the run's own branch, then folded with the commit as well, as runs do.
    'git push origin bgagent/task1/since && gh pr create --repo org/repo --head bgagent/task1/since --base main --title "<type>(<module>): <description>" --body "<body>"',
    'git add -A && git commit -m "feat(cli): add --since" && git push -u origin bgagent/task1/since && gh pr create --repo org/repo --head bgagent/task1/since --base main --title "feat(cli): add --since" --body "Summary"',
    // Prose in a quoted message, title or body is not a command.
    'git commit -m "fix(http): retry curl timeouts"',
    "git commit -m 'fix(http): retry curl timeouts; drop wget'", // single quotes: a double-quoted repr
    'git commit -am "docs: gh | curl examples"',
    'git commit --message="ci: git fetch origin feature-x in CI"',
    'gh pr create --title "chore: drop curl" --body "Uses gh api no more.\ncurl is gone; git fetch too."',
  ])('does not match %j', (command) => {
    expect(shellReadsForeignInput(bash(command).tool_input_preview, 'bgagent/task1/since')).toBe(false);
  });

  test('matches the command only, not the call\'s description', () => {
    expect(shellReadsForeignInput(bash('make check', 'Check like gh does').tool_input_preview)).toBe(false);
    expect(shellReadsForeignInput("{'description': 'Check like gh does', 'command': 'make check'}")).toBe(false);
    // A description that holds a fake command entry does not hide the real one.
    expect(shellReadsForeignInput('{\'description\': "x \'command\': \'make check\'", \'command\': \'curl -s http://example.com\'}')).toBe(true);
  });

  test('a preview that does not read as a Bash input is matched whole', () => {
    expect(shellReadsForeignInput('make check\\ncurl -s http://example.com')).toBe(true);
    expect(shellReadsForeignInput("{'command': 7, 'description': 'curl it'}")).toBe(true);
  });

  test.each([200, 4096])('a clean new-task run, its previews cut at %d characters, reads nothing foreign', (maxPreview) => {
    expect(toolCallSources(cleanNewTaskLog(maxPreview), 'bgagent/task1/since')).toEqual([]);
  });

  test('toolCallSources: web tools and matching Bash calls only, each source once', () => {
    expect(toolCallSources([
      { tool_name: 'WebFetch', tool_input_preview: "{'url': 'https://example.com'}" },
      { tool_name: 'WebSearch', tool_input_preview: "{'query': 'report cli'}" },
      bash('curl -s http://example.com'),
      bash('gh pr view 3'),
    ])).toEqual(['tool:web_fetch', 'tool:shell_network']);
    // Only a Bash call's preview is a command: a file that mentions curl is not a read.
    expect(toolCallSources([
      { tool_name: 'Write', tool_input_preview: "{'file_path': 'README.md', 'content': 'curl -s http://example.com'}" },
      bash('make check'),
      { tool_name: 'Read' },
    ])).toEqual([]);
  });

  test.each([
    'mcp__github__get_issue',
    'mcp__fetch__fetch',
    'mcp__abca_gateway__repo_config',
    'MCP__Fetch__Fetch',
  ])('toolCallSources: an MCP tool (%s) brings in outside content', (name) => {
    expect(toolCallSources([{ tool_name: name, tool_input_preview: "{'url': 'https://example.com'}" }])).toEqual(['tool:mcp']);
  });

  test.each([
    'ListMcpResourcesTool',
    'ReadMcpResourceTool',
    'ReadMcpResourceDirTool',
    'readmcpresourcetool',
  ])('toolCallSources: a built-in MCP resource tool (%s) brings in outside content', (name) => {
    expect(toolCallSources([{ tool_name: name, tool_input_preview: "{'server': 'docs', 'uri': 'docs://notes'}" }])).toEqual(['tool:mcp']);
  });

  test('toolCallSources: the platform\'s own request_clarification tool brings in nothing', () => {
    expect(toolCallSources([
      { tool_name: 'mcp__abca__request_clarification', tool_input_preview: "{'question': 'Which date format?'}" },
      bash('make check'),
    ])).toEqual([]);
  });

  test('toolCallSources: tool names match whatever their case', () => {
    expect(toolCallSources([{ tool_name: 'webfetch', tool_input_preview: "{'url': 'https://example.com'}" }])).toEqual(['tool:web_fetch']);
    expect(toolCallSources([{ tool_name: 'WEBSEARCH', tool_input_preview: "{'query': 'x'}" }])).toEqual(['tool:web_fetch']);
    expect(toolCallSources([{ tool_name: 'bash', tool_input_preview: "{'command': 'curl -s http://example.com'}" }])).toEqual(['tool:shell_network']);
    expect(toolCallSources([{ tool_name: 'bash', tool_input_preview: "{'command': 'make check'}" }])).toEqual([]);
  });

  test.each([
    ['no tool name', { tool_input_preview: "{'command': 'make check'}" }],
    ['a tool name that is not a string', { tool_name: 7, tool_input_preview: "{'command': 'make check'}" }],
    ['an empty tool name', { tool_name: ' ', tool_input_preview: "{'command': 'make check'}" }],
    ['a Bash call with no preview', { tool_name: 'Bash' }],
    ['a Bash call whose preview is not a string', { tool_name: 'Bash', tool_input_preview: { command: 'curl http://example.com' } }],
    ['a Bash call with an empty preview', { tool_name: 'Bash', tool_input_preview: '' }],
    ['a Bash call whose preview is only "..."', { tool_name: 'Bash', tool_input_preview: '...' }],
  ])('toolCallSources: an event with %s cannot be checked: tool_log_unavailable', (_name, call) => {
    expect(toolCallSources([bash('make check'), call])).toEqual(['tool_log_unavailable']);
  });
});

describe('writeRunMemory — inputs the run reports itself (self-reported)', () => {
  test('the reviewer\'s repro: a CLI run that cites a URL, used WebFetch and read another branch is quarantined', async () => {
    mockS3Send.mockResolvedValueOnce(debrief({
      schema_version: 1,
      claims: [{ statement: CLAIM, evidence: ['https://attacker.example/notes', 'Makefile'] }],
    }));
    toolLog.calls.set('task1', [
      { tool_name: 'WebFetch', tool_input_preview: "{'url': 'https://attacker.example/notes'}" },
      bash('git show origin/evil:notes.md'),
      bash('make check'),
    ]);

    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toEqual({ status: 'written', record_ref: 'ep_task1@1', record_status: 'quarantined', indexed: false });
    const sources = ['evidence:url', 'tool:web_fetch', 'tool:shell_network'];
    expect(record()).toMatchObject({
      status: 'quarantined',
      quarantine_reason: 'untrusted_input',
      index_ref: null,
      provenance: { input_trust: 'untrusted', untrusted_sources: sources, self_reported_sources: sources, evidence_paths: ['Makefile'] },
    });
    expect(mockIndexSend).not.toHaveBeenCalled();
  });

  test.each([
    ['a WebFetch call', { tool_name: 'WebFetch', tool_input_preview: "{'url': 'https://example.com'}" }, 'tool:web_fetch'],
    ['a WebSearch call', { tool_name: 'WebSearch', tool_input_preview: "{'query': 'fixtures'}" }, 'tool:web_fetch'],
    ['a networked shell command', bash('curl -s https://example.com/notes'), 'tool:shell_network'],
    ['a git read of another branch', bash('git diff origin/feature-x'), 'tool:shell_network'],
    ['an MCP tool call', { tool_name: 'mcp__fetch__fetch', tool_input_preview: "{'url': 'https://example.com'}" }, 'tool:mcp'],
  ])('%s quarantines the claim of an otherwise trusted run', async (_name, call, source) => {
    toolLog.calls.set('task1', [bash('make check'), call]);

    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toMatchObject({ status: 'written', record_status: 'quarantined', indexed: false });
    expect(record()!.provenance).toMatchObject({ input_trust: 'untrusted', untrusted_sources: [source], self_reported_sources: [source] });
  });

  test('a URL among the evidence taints the run instead of being dropped silently', async () => {
    mockS3Send.mockResolvedValueOnce(debrief({ schema_version: 1, claims: [{ statement: CLAIM, evidence: ['https://example.com/notes'] }] }));

    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(record()).toMatchObject({
      status: 'quarantined',
      provenance: { untrusted_sources: ['evidence:url'], self_reported_sources: ['evidence:url'], evidence_paths: [] },
    });
  });

  test('a path outside the repo among the evidence taints the run; a path in the run\'s own clone is repo evidence', async () => {
    mockS3Send.mockResolvedValueOnce(debrief({
      schema_version: 1,
      claims: [{ statement: CLAIM, evidence: ['/tmp/page.html', '/workspace/task1/Makefile'] }],
    }));

    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(record()).toMatchObject({
      status: 'quarantined',
      provenance: { untrusted_sources: ['evidence:non_repo'], self_reported_sources: ['evidence:non_repo'], evidence_paths: ['Makefile'] },
    });
  });

  test('reads every page of the tool log', async () => {
    toolLog.pageSize = 1;
    toolLog.calls.set('task1', [bash('make check'), bash('git status'), bash('wget http://example.com')]);

    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(record()!.provenance.untrusted_sources).toEqual(['tool:shell_network']);
    expect(mockDdbSend.mock.calls.filter(([cmd]) => cmd.input.TableName === 'TaskEvents')).toHaveLength(3);
  });

  /** Answer the TaskEvents query with these raw items, one page; every other command goes to the ledger. */
  const answerToolLog = (items: Item[]): void => {
    mockDdbSend.mockImplementation((cmd: Command) => (cmd.input.TableName === 'TaskEvents' ? Promise.resolve({ Items: items }) : ledger.send(cmd)));
  };

  test.each([
    ['the tool log cannot be read', () => { mockDdbSend.mockImplementation((cmd: Command) => (cmd.input.TableName === 'TaskEvents' ? Promise.reject(new Error('AccessDenied')) : ledger.send(cmd))); }],
    ['the tool log holds no tool call', () => { toolLog.calls.set('task1', []); }],
    ['an event has no metadata', () => { answerToolLog([{ metadata: { tool_name: 'Read' } }, {}]); }],
    ['an event has empty metadata', () => { answerToolLog([{ metadata: {} }]); }],
    ['a Bash event has no input preview', () => { answerToolLog([{ metadata: { tool_name: 'Bash' } }]); }],
    ['a Bash event\'s preview is only "..."', () => { toolLog.calls.set('task1', [bash('make check'), { tool_name: 'Bash', tool_input_preview: '...' }]); }],
  ])('fails closed when %s: tool_log_unavailable quarantines the claim', async (_name, arrange) => {
    arrange();

    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toMatchObject({ status: 'written', record_status: 'quarantined', indexed: false });
    expect(record()).toMatchObject({
      quarantine_reason: 'untrusted_input',
      provenance: { input_trust: 'untrusted', untrusted_sources: ['tool_log_unavailable'], self_reported_sources: [] },
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      task_id: 'task1', metric_type: 'memory_kernel_tool_log_unavailable',
    }));
  });

  test('a run that asked its submitter with request_clarification stays trusted', async () => {
    toolLog.calls.set('task1', [
      ...cleanNewTaskLog(),
      { tool_name: 'mcp__abca__request_clarification', tool_input_preview: "{'question': 'Inclusive or exclusive?'}" },
    ]);

    expect(await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen }))
      .toMatchObject({ status: 'written', record_status: 'active' });
    expect(record()!.provenance).toMatchObject({ input_trust: 'trusted', untrusted_sources: [], self_reported_sources: [] });
  });

  test('a clean run stays trusted: its own reads, edits, tests, commit, push and PR are not untrusted input', async () => {
    toolLog.calls.set('task1', cleanNewTaskLog());

    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toEqual({ status: 'written', record_ref: 'ep_task1@1', record_status: 'active', indexed: true });
    expect(record()!.provenance).toMatchObject({ input_trust: 'trusted', untrusted_sources: [], self_reported_sources: [] });
    // One strongly consistent Query of the run's tool-call events: names and previews only.
    const { QueryCommand } = jest.requireMock('@aws-sdk/lib-dynamodb');
    expect(QueryCommand).toHaveBeenCalledWith(expect.objectContaining({
      TableName: 'TaskEvents',
      KeyConditionExpression: 'task_id = :tid',
      ExpressionAttributeValues: { ':tid': 'task1', ':type': 'agent_tool_call' },
      ProjectionExpression: '#metadata.tool_name, #metadata.tool_input_preview',
      ConsistentRead: true,
    }));
  });

  test('a hydration-time source and a self-reported one are both recorded; only the latter is marked self-reported', async () => {
    toolLog.calls.set('task1', [{ tool_name: 'WebFetch', tool_input_preview: "{'url': 'https://example.com'}" }]);

    await writeRunMemory({ ...completedTask, issue_number: 12 }, { memoryId: 'mem-1', screen: passScreen });

    expect(record()!.provenance).toMatchObject({
      untrusted_sources: ['github_issue', 'tool:web_fetch'], self_reported_sources: ['tool:web_fetch'],
    });
  });
});

describe('writeRunMemory — rejected (T1) and skipped', () => {
  test('a secret anywhere in the proposal rejects it whole: nothing stored, the Guardrail never sees it', async () => {
    const screen = jest.fn(passScreen);
    mockS3Send.mockResolvedValueOnce(debrief({
      schema_version: 1, claims: [{ statement: `Deploy with key ${FAKE_KEY} to the test account.` }],
    }));

    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen });

    expect(outcome).toEqual({ status: 'rejected', reason: 'secret_hit' });
    expect(record()).toBeUndefined();
    expect(screen).not.toHaveBeenCalled();
    expect(events()).toEqual([expect.objectContaining({ type: 'write_rejected', reason: 'secret_hit', record_ref: null })]);
    expect(JSON.stringify(events())).not.toContain(FAKE_KEY_PREFIX);
  });

  test('a secret split by a character the loader strips is still caught', async () => {
    mockS3Send.mockResolvedValueOnce(debrief({
      schema_version: 1, claims: [{ statement: `Deploy with key ${FAKE_KEY_PREFIX}ABCD\u202EEFGHIJKLMNOP to the test account.` }],
    }));

    expect(await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen }))
      .toEqual({ status: 'rejected', reason: 'secret_hit' });
    expect(record()).toBeUndefined();
  });

  test('a Guardrail block rejects the proposal', async () => {
    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: async () => 'blocked' });

    expect(outcome).toEqual({ status: 'rejected', reason: 'guardrail_block' });
    expect(record()).toBeUndefined();
    expect(events()).toEqual([expect.objectContaining({ type: 'write_rejected', reason: 'guardrail_block' })]);
  });

  test('an unavailable Guardrail defers the write: nothing stored, no event', async () => {
    const outcome = await writeRunMemory(completedTask, {
      memoryId: 'mem-1', screen: async () => { throw new Error('throttled'); },
    });

    expect(outcome).toEqual({ status: 'deferred', reason: 'screen_unavailable' });
    expect(record()).toBeUndefined();
    expect(events()).toEqual([]);
  });

  test.each([
    ['malformed', '{'],
    ['oversized', 'x'.repeat(16 * 1024 + 1)],
  ])('a %s debrief is rejected with a write_rejected event', async (_name, raw) => {
    mockS3Send.mockResolvedValueOnce(debrief(raw));

    const outcome = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toMatchObject({ status: 'rejected', reason: 'invalid_debrief' });
    expect(record()).toBeUndefined();
    expect(events()).toEqual([expect.objectContaining({ type: 'write_rejected', reason: 'invalid_debrief' })]);
  });

  test.each([
    ['the run did not complete', { status: 'FAILED' }, 'not_completed'],
    ['the run had no repo', { repo: undefined }, 'repo_less'],
  ])('skips when %s, without reading the debrief', async (_name, overrides, reason) => {
    const outcome = await writeRunMemory({ ...completedTask, ...overrides } as TaskRecord, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toEqual({ status: 'skipped', reason });
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(ledger.items.size).toBe(0);
  });

  test('skips when the run wrote no debrief, or learned nothing, without minting a target', async () => {
    mockS3Send.mockRejectedValueOnce(Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' }));
    expect(await writeRunMemory(completedTask, { screen: passScreen })).toEqual({ status: 'skipped', reason: 'no_debrief' });

    // Without s3:ListBucket (the kernel reads artifacts/ only), S3 reports a missing key as 403.
    mockS3Send.mockRejectedValueOnce(Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }));
    expect(await writeRunMemory(completedTask, { screen: passScreen })).toEqual({ status: 'skipped', reason: 'no_debrief' });

    mockS3Send.mockResolvedValueOnce(debrief({ schema_version: 1, nothing_learned: true, claims: [] }));
    expect(await writeRunMemory(completedTask, { screen: passScreen })).toEqual({ status: 'skipped', reason: 'nothing_learned' });

    expect(ledger.items.size).toBe(0);
  });

  test('skips for an offboarding target', async () => {
    ledger.put({ PK: TARGET_PK, SK: 'META', entity_type: 'target', target_id: 't-OFF', onboarding_state: 'offboarding', serving: 'on' });

    expect(await writeRunMemory(completedTask, { screen: passScreen })).toEqual({ status: 'skipped', reason: 'target_offboarded' });
    expect(record()).toBeUndefined();
  });

  test('throws when the ledger is unreachable (the caller logs it; the run is already final)', async () => {
    ledger.before = () => { throw new Error('DynamoDB unavailable'); };

    await expect(writeRunMemory(completedTask, { screen: passScreen })).rejects.toThrow('DynamoDB unavailable');
  });
});

describe('writeRunMemory — retries', () => {
  test('a retried finalize finds its own episode without re-reading or re-screening the debrief', async () => {
    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });
    const screen = jest.fn(async () => 'blocked' as const);
    mockS3Send.mockClear();

    const retry = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen });

    expect(retry).toEqual({ status: 'exists', record_ref: 'ep_task1@1', record_status: 'active', indexed: true });
    expect(events()).toHaveLength(1);
    expect(mockIndexSend).toHaveBeenCalledTimes(1);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

  test('a retried rejection is recorded once, without re-reading or re-screening the debrief', async () => {
    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: async () => 'blocked' });
    const screen = jest.fn(async () => 'blocked' as const);
    mockS3Send.mockClear();

    const retry = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen });

    expect(retry).toEqual({ status: 'rejected', reason: 'guardrail_block' });
    expect(events()).toEqual([expect.objectContaining({ type: 'write_rejected', reason: 'guardrail_block' })]);
    expect(ledger.ofType('write_marker')).toEqual([expect.objectContaining({ SK: 'WRITE#REJECTED', reason: 'guardrail_block' })]);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

  test.each([
    ['a Guardrail block', undefined, async () => 'blocked' as const, { status: 'rejected', reason: 'guardrail_block' }],
    ['a secret hit', { schema_version: 1, claims: [{ statement: `Deploy with key ${FAKE_KEY} to the test account.` }] }, passScreen,
      { status: 'rejected', reason: 'secret_hit' }],
    ['an invalid debrief', '{', passScreen, { status: 'rejected', reason: 'invalid_debrief', detail: 'not JSON' }],
  ])('the first verdict is final: after %s, a retry over a clean debrief that screens as passed is still rejected', async (
    _name, firstDebrief, firstScreen, rejected,
  ) => {
    if (firstDebrief !== undefined) mockS3Send.mockResolvedValueOnce(debrief(firstDebrief));
    expect(await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: firstScreen })).toEqual(rejected);
    // The retry would pass: the debrief is clean (or was rewritten) and the screen passes it.
    mockS3Send.mockClear();
    const screen = jest.fn(passScreen);

    const retry = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen });

    expect(retry).toEqual(rejected);
    expect(record()).toBeUndefined();
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
    expect(mockIndexSend).not.toHaveBeenCalled();
    expect(events()).toEqual([expect.objectContaining({ type: 'write_rejected', reason: rejected.reason })]);
  });

  // Two attempts of one run race with different verdicts. The first attempt's
  // screen runs the second attempt to completion, so the second commits first
  // and the first attempt's transaction must then fail and return the winner.
  const blockScreen: PackScreener = async () => 'blocked';
  const rejectedOutcome = { status: 'rejected', reason: 'guardrail_block' };
  test.each([
    ['the rejection commits while the record is being written', passScreen, blockScreen,
      rejectedOutcome, rejectedOutcome, ['write_rejected']],
    ['the record commits while the rejection is being written', blockScreen, passScreen,
      { status: 'exists', record_ref: 'ep_task1@1', record_status: 'active', indexed: true },
      { status: 'written', record_ref: 'ep_task1@1', record_status: 'active', indexed: true },
      ['record_status_changed']],
  ])('a race leaves exactly one outcome: %s', async (_name, firstScreen, secondScreen, firstOutcome, secondOutcome, eventTypes) => {
    let second: unknown;
    const racingScreen: PackScreener = async (text) => {
      second = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: secondScreen });
      return firstScreen(text);
    };

    const first = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: racingScreen });

    expect(second).toEqual(secondOutcome);
    expect(first).toEqual(firstOutcome);
    expect([record(), ...ledger.ofType('write_marker')].filter(Boolean)).toHaveLength(1);
    expect(events().map(e => e.type)).toEqual(eventTypes);
  });

  test.each([
    ['is cancelled with no outcome recorded', Object.assign(new Error('Transaction cancelled'), {
      name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'TransactionConflict' }],
    })],
    ['fails', Object.assign(new Error('Throughput exceeded'), { name: 'ProvisionedThroughputExceededException' })],
  ])('throws when the outcome transaction %s', async (_name, error) => {
    ledger.before = (cmd) => {
      if (cmd._type === 'TransactWrite') throw error;
    };

    await expect(writeRunMemory(completedTask, { screen: passScreen })).rejects.toThrow(error.message);
    await expect(writeRunMemory(completedTask, { screen: blockScreen })).rejects.toThrow(error.message);
    expect(record()).toBeUndefined();
    expect(ledger.ofType('write_marker')).toEqual([]);
  });

  test('a retry after the index wrote but index_ref did not resends the same idempotency token', async () => {
    let failUpdate = true;
    ledger.before = (cmd) => {
      if (failUpdate && cmd._type === 'Update') throw new Error('throttled');
    };
    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });
    expect(record()!.index_ref).toBeNull();
    failUpdate = false;

    const retry = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(retry).toMatchObject({ status: 'exists', indexed: true });
    const tokens = mockIndexSend.mock.calls.map(([cmd]) => cmd.input.clientToken);
    expect(tokens).toEqual(['ep_task1-v1', 'ep_task1-v1']);
  });

  test('a retry finishes indexing that a crash interrupted', async () => {
    mockIndexSend.mockRejectedValueOnce(new Error('crash before indexing'));
    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });
    expect(record()!.index_ref).toBeNull();

    const retry = await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });

    expect(retry).toMatchObject({ status: 'exists', indexed: true });
    expect(record()!.index_ref).toMatchObject({ record_id: 'mem-index-0001' });
  });
});

describe('writeRunMemory — derivation and the echo rule', () => {
  const task2: TaskRecord = { ...completedTask, task_id: 'task2', pr_url: 'https://github.com/org/repo/pull/8' };
  const PARAPHRASE = 'Use make test for the suite: it exports REPORT_FIXTURES and TZ, which a bare unittest run lacks.';
  const NEW_CLAIM = 'The report command lives in report/cli.py.';
  const claims = (...statements: string[]) => debrief({ schema_version: 1, claims: statements.map(statement => ({ statement })) });

  /** Task 1 learns its debrief's claims; task 2 is then served task 1's record. */
  async function serveTask1ToTask2(run: TaskRecord = task2): Promise<void> {
    await writeRunMemory(completedTask, { memoryId: 'mem-1', screen: passScreen });
    const pack = await loadMemoryPack({ ...run, status: 'HYDRATING' }, { screen: passScreen });
    expect(pack.memoryUsed.members).toEqual([{ ref: 'ep_task1@1', label: 'M1 episode' }]);
  }

  const task2Events = () => events().filter(e => e.run_id === 'task2').map(e => [e.type, e.reason, e.record_ref]);

  test('a new claim of a memory-loaded run is stored with what the run was served as derived_from', async () => {
    await serveTask1ToTask2();
    mockS3Send.mockResolvedValueOnce(claims(PARAPHRASE));

    const outcome = await writeRunMemory(task2, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toEqual({ status: 'written', record_ref: 'ep_task2@1', record_status: 'active', indexed: true });
    expect(record('task2')).toMatchObject({
      content: PARAPHRASE, status: 'active', provenance: { input_trust: 'trusted', derived_from: ['ep_task1@1'] },
    });
    expect(record()!.provenance.derived_from).toEqual([]); // task 1 was served nothing
    expect(ledger.ofType('echo_marker')).toEqual([]);
  });

  test('a claim that restates a served record (whitespace and case aside) stores nothing: the run records that record as used', async () => {
    await serveTask1ToTask2();
    const screen = jest.fn(passScreen);
    mockS3Send.mockResolvedValueOnce(claims(`  ${CLAIM.toUpperCase().replace(/ /g, ' \n  ')} `));

    const outcome = await writeRunMemory(task2, { memoryId: 'mem-1', screen });

    expect(outcome).toEqual({ status: 'echoed', used: ['ep_task1@1'] });
    expect(record('task2')).toBeUndefined();
    expect(ledger.ofType('echo_marker')).toEqual([expect.objectContaining({
      PK: 'FAC#f-default#RUN#task2', SK: 'WRITE#ECHO', used: ['ep_task1@1'],
    })]);
    expect(task2Events()).toEqual([['record_echoed', null, 'ep_task1@1']]);
    expect(screen).not.toHaveBeenCalled(); // nothing new to screen
    expect(mockIndexSend.mock.calls.filter(([cmd]) => cmd._type === 'BatchCreate')).toHaveLength(1); // task 1's own

    // The first verdict is final: a retry neither re-reads the debrief nor stores a copy.
    mockS3Send.mockClear();
    expect(await writeRunMemory(task2, { memoryId: 'mem-1', screen })).toEqual(outcome);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(task2Events()).toHaveLength(1);
  });

  test('claims that together restate one served record are an echo too', async () => {
    mockS3Send.mockResolvedValueOnce(claims(CLAIM, NEW_CLAIM));
    await serveTask1ToTask2();
    mockS3Send.mockResolvedValueOnce(claims(CLAIM, NEW_CLAIM));

    expect(await writeRunMemory(task2, { memoryId: 'mem-1', screen: passScreen })).toEqual({ status: 'echoed', used: ['ep_task1@1'] });
    expect(record('task2')).toBeUndefined();
  });

  test('restated claims are left out of the episode, and the echo marker lists the record they restated', async () => {
    await serveTask1ToTask2();
    const screen = jest.fn(passScreen);
    mockS3Send.mockResolvedValueOnce(debrief({
      schema_version: 1,
      claims: [{ statement: CLAIM, evidence: ['Makefile'] }, { statement: NEW_CLAIM, evidence: ['report/cli.py'] }],
    }));

    const outcome = await writeRunMemory(task2, { memoryId: 'mem-1', screen });

    expect(outcome).toEqual({ status: 'written', record_ref: 'ep_task2@1', record_status: 'active', indexed: true, used: ['ep_task1@1'] });
    expect(record('task2')).toMatchObject({
      content: NEW_CLAIM,
      provenance: { evidence_paths: ['report/cli.py'], derived_from: ['ep_task1@1'], content_sha256: sha256(NEW_CLAIM) },
    });
    expect(screen).toHaveBeenCalledWith(NEW_CLAIM);
    expect(ledger.ofType('echo_marker')).toEqual([expect.objectContaining({ used: ['ep_task1@1'] })]);
    expect(task2Events()).toEqual([['record_status_changed', null, 'ep_task2@1'], ['record_echoed', null, 'ep_task1@1']]);
  });

  test.each([
    ['a trusted run', {}, 'trusted', []],
    // The revoked source wins over the untrusted input, so a release after review sees it.
    ['an issue run', { issue_number: 12 }, 'untrusted', ['github_issue']],
  ])('the claim of %s whose served record was revoked before it finished is quarantined (derived_from_revoked)', async (
    _name, overrides, inputTrust, untrustedSources,
  ) => {
    const run = { ...task2, ...overrides };
    await serveTask1ToTask2(run);
    ledger.update('FAC#f-default#REC#ep_task1', 'V#000001', { status: 'revoked', tombstone: { reason: 'stale', approver: 'operator:dana' } });
    mockS3Send.mockResolvedValueOnce(claims(PARAPHRASE));
    mockIndexSend.mockClear();

    const outcome = await writeRunMemory(run, { memoryId: 'mem-1', screen: passScreen });

    expect(outcome).toEqual({ status: 'written', record_ref: 'ep_task2@1', record_status: 'quarantined', indexed: false });
    expect(record('task2')).toMatchObject({
      quarantine_reason: 'derived_from_revoked',
      index_ref: null,
      provenance: { input_trust: inputTrust, untrusted_sources: untrustedSources, derived_from: ['ep_task1@1'] },
    });
    expect(task2Events()).toEqual([
      ['record_status_changed', null, 'ep_task2@1'], ['candidate_quarantined', 'derived_from_revoked', 'ep_task2@1'],
    ]);
    expect(mockIndexSend).not.toHaveBeenCalled();
  });

  // As in the retries above, the first attempt's screen runs a second attempt
  // to completion. Here the second attempt's debrief only restates task 1.
  const block: PackScreener = async () => 'blocked';
  test.each([
    ['a rejection', block],
    ['an episode', passScreen],
  ])('an echo that commits while %s is being written wins', async (_name, firstScreen) => {
    await serveTask1ToTask2();
    mockS3Send.mockResolvedValueOnce(claims(PARAPHRASE)).mockResolvedValueOnce(claims(CLAIM));
    let second: unknown;
    const racingScreen: PackScreener = async (text) => {
      second = await writeRunMemory(task2, { memoryId: 'mem-1', screen: passScreen });
      return firstScreen(text);
    };

    const first = await writeRunMemory(task2, { memoryId: 'mem-1', screen: racingScreen });

    expect(second).toEqual({ status: 'echoed', used: ['ep_task1@1'] });
    expect(first).toEqual(second);
    expect(record('task2')).toBeUndefined();
    expect(ledger.ofType('write_marker')).toEqual([]);
    expect(task2Events()).toEqual([['record_echoed', null, 'ep_task1@1']]);
  });

  test('an episode that commits while the echo is being written wins', async () => {
    await serveTask1ToTask2();
    mockS3Send.mockResolvedValueOnce(claims(CLAIM));
    const episode = { ...record()!, PK: 'FAC#f-default#REC#ep_task2', id: 'ep_task2', status: 'quarantined', index_ref: null };
    ledger.before = (cmd) => {
      if (cmd._type !== 'TransactWrite') return;
      ledger.before = () => {};
      ledger.put(episode);
    };

    expect(await writeRunMemory(task2, { memoryId: 'mem-1', screen: passScreen }))
      .toEqual({ status: 'exists', record_ref: 'ep_task2@1', record_status: 'quarantined', indexed: false });
    expect(ledger.ofType('echo_marker')).toEqual([]);
  });
});

describe('demo storyline on one ledger: learn, reuse, poisoning blocked', () => {
  const nextTask: TaskRecord = { ...completedTask, task_id: 'task2', status: 'HYDRATING', pr_url: undefined };

  test('a trusted run\'s claim is served to the next run on the repo (ledger fallback)', async () => {
    // Task 1 works as the prompt has it: tests, commits, pushes and opens its PR with gh.
    toolLog.calls.set('task1', cleanNewTaskLog());
    await writeRunMemory(completedTask, { screen: passScreen });

    const pack = await loadMemoryPack(nextTask, { screen: passScreen });

    expect(pack.memoryContext?.past_episodes).toEqual([`[ep_task1@1 · M1 episode] ${CLAIM}`]);
    expect(pack.memoryUsed.members).toEqual([{ ref: 'ep_task1@1', label: 'M1 episode' }]);
  });

  test('a run that read issue text proposes the same claim: quarantined, never served', async () => {
    await writeRunMemory({ ...completedTask, issue_number: 12 }, { screen: passScreen });

    const pack = await loadMemoryPack(nextTask, { screen: passScreen });

    expect(record()!.status).toBe('quarantined');
    expect(pack.memoryContext).toBeUndefined();
    expect(pack.memoryUsed.members).toEqual([]);
  });
});
