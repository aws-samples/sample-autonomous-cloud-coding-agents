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

// ---------------------------------------------------------------------------
// Re-check of PR #1113, write and revoke path: finding "a retry after a
// Guardrail rejection stores an active record" and the question on what a run
// reads during the task (the tool-log taint). Blocks named "gap: ..." assert
// the behaviour as it is today; the comment above each says what the intent
// would require.
// ---------------------------------------------------------------------------

const OWN_BRANCH = 'bgagent/task1/since';
const blockScreen: PackScreener = async () => 'blocked';
const SECRET_DEBRIEF = { schema_version: 1, claims: [{ statement: `Deploy with key ${FAKE_KEY} to the test account.` }] };
const REJECTED_KEY = { PK: 'FAC#f-default#RUN#task1', SK: 'WRITE#REJECTED' };

function markers(): string[] {
  return ledger.ofType('write_marker').map(m => m.reason);
}
/** Whether a Bash call with this command, recorded as the agent records it, taints the run. */
function taints(command: string, maxPreview = 200): boolean {
  return shellReadsForeignInput(bash(command, 'Run it', maxPreview).tool_input_preview, OWN_BRANCH);
}
/** Answer the TaskEvents query with ``answer``; every other command goes to the ledger. */
function toolLogAnswers(answer: (cmd: Command) => Promise<Item>): void {
  mockDdbSend.mockImplementation((cmd: Command) => (cmd.input.TableName === 'TaskEvents' ? answer(cmd) : ledger.send(cmd)));
}
const write = (screen: PackScreener = passScreen) => writeRunMemory(completedTask, { memoryId: 'mem-1', screen });

describe('recheck: the first verdict of a run is final', () => {
  test('blocked, then a retry that would pass: the recorded rejection, no S3 read, no screen, no record', async () => {
    expect(await write(blockScreen)).toEqual({ status: 'rejected', reason: 'guardrail_block' });
    mockS3Send.mockClear();
    const screen = jest.fn(passScreen);

    expect(await write(screen)).toEqual({ status: 'rejected', reason: 'guardrail_block' });

    expect(record()).toBeUndefined();
    expect(markers()).toEqual(['guardrail_block']);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
    expect(mockIndexSend).not.toHaveBeenCalled();
  });

  test('secret_hit, then a clean debrief: still rejected, nothing stored', async () => {
    mockS3Send.mockResolvedValueOnce(debrief(SECRET_DEBRIEF));
    expect(await write()).toEqual({ status: 'rejected', reason: 'secret_hit' });
    mockS3Send.mockClear();
    const screen = jest.fn(passScreen);

    expect(await write(screen)).toEqual({ status: 'rejected', reason: 'secret_hit' });

    expect(record()).toBeUndefined();
    expect(markers()).toEqual(['secret_hit']);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

  test.each([
    ['would be blocked', () => {}, blockScreen],
    ['finds a secret in a rewritten debrief', () => { mockS3Send.mockResolvedValue(debrief(SECRET_DEBRIEF)); }, passScreen],
  ])('written, then a retry that %s: the record stays, no rejection marker', async (_name, arrange, retryScreen) => {
    expect(await write()).toMatchObject({ status: 'written', record_status: 'active' });
    arrange();
    mockS3Send.mockClear();
    const screen = jest.fn(retryScreen);

    expect(await write(screen)).toEqual({ status: 'exists', record_ref: 'ep_task1@1', record_status: 'active', indexed: true });

    expect(record()).toMatchObject({ status: 'active' });
    expect(markers()).toEqual([]);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

  test.each([
    ['pass and block, at once', passScreen, 0, blockScreen, 0],
    ['pass (slow) and block', passScreen, 5, blockScreen, 0],
    ['pass and block (slow)', passScreen, 0, blockScreen, 5],
    ['block and pass, at once', blockScreen, 0, passScreen, 0],
    ['block (slow) and pass', blockScreen, 5, passScreen, 0],
    ['block and pass (slow)', blockScreen, 0, passScreen, 5],
  ])('two concurrent finalize calls with different verdicts (%s) end in one outcome that both report', async (_name, s0, d0, s1, d1) => {
    const after = (screen: PackScreener, ms: number): PackScreener => async (text) => {
      await new Promise(resolve => setTimeout(resolve, ms));
      return screen(text);
    };

    const first = write(after(s0, d0));
    const second = write(after(s1, d1));
    const outcomes = [await first, await second];

    const stored = record();
    expect((stored ? 1 : 0) + markers().length).toBe(1);
    if (stored) {
      expect(outcomes.map(o => o.status).sort()).toEqual(['exists', 'written']);
      expect(events().map(e => e.type)).toEqual(['record_status_changed']);
    } else {
      expect(outcomes).toEqual([{ status: 'rejected', reason: 'guardrail_block' }, { status: 'rejected', reason: 'guardrail_block' }]);
      expect(events().map(e => e.type)).toEqual(['write_rejected']);
    }
  });

  test('a rejection that commits just before the record transaction wins: no record, no index entry', async () => {
    let armed = true;
    ledger.before = (cmd) => {
      if (armed && cmd._type === 'TransactWrite') {
        armed = false;
        ledger.put({ ...REJECTED_KEY, entity_type: 'write_marker', reason: 'guardrail_block', at: '2026-11-04T00:00:00Z' });
      }
    };

    expect(await write()).toEqual({ status: 'rejected', reason: 'guardrail_block' });

    expect(record()).toBeUndefined();
    expect(mockIndexSend).not.toHaveBeenCalled();
  });

  test('a record that commits just before the reject transaction wins: no rejection marker', async () => {
    let inner: unknown;
    let armed = true;
    const racing: PackScreener = async () => {
      if (armed) {
        armed = false;
        inner = await write();
      }
      return 'blocked';
    };

    const outer = await write(racing);

    expect(inner).toMatchObject({ status: 'written', record_status: 'active' });
    expect(outer).toMatchObject({ status: 'exists', record_status: 'active' });
    expect(markers()).toEqual([]);
  });

  test('a transaction cancelled by a conflict, with no outcome recorded, is rethrown and stores nothing', async () => {
    ledger.before = (cmd) => {
      if (cmd._type === 'TransactWrite') {
        throw Object.assign(new Error('Transaction cancelled'), {
          name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'TransactionConflict' }],
        });
      }
    };

    await expect(write()).rejects.toThrow('Transaction cancelled');

    expect(record()).toBeUndefined();
    expect(markers()).toEqual([]);
  });

  test.each([
    ['no reason', { entity_type: 'write_marker' }],
    ['its keys only', {}],
    ['an object for a reason', { reason: { x: 1 } }],
    ['an unknown reason', { reason: 'bogus' }],
  ])('a malformed rejection marker (%s) still closes the run: rejected, no S3 read, no screen, no record', async (_name, fields) => {
    ledger.put({ ...REJECTED_KEY, ...fields });
    mockS3Send.mockClear();
    const screen = jest.fn(passScreen);

    expect(await write(screen)).toMatchObject({ status: 'rejected' });

    expect(record()).toBeUndefined();
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

  test('a record quarantined because the tool log was unavailable stays quarantined on a retry that could read it', async () => {
    toolLog.calls.set('task1', []);
    expect(await write()).toMatchObject({ status: 'written', record_status: 'quarantined' });
    toolLog.calls.delete('task1');

    expect(await write()).toMatchObject({ status: 'exists', record_status: 'quarantined', indexed: false });

    expect(record()!.provenance.untrusted_sources).toEqual(['tool_log_unavailable']);
  });

  test('deferred (screen unavailable) is not a verdict; the block that follows is, and a later pass does not undo it', async () => {
    expect(await write(async () => { throw new Error('down'); })).toEqual({ status: 'deferred', reason: 'screen_unavailable' });
    expect(await write(blockScreen)).toEqual({ status: 'rejected', reason: 'guardrail_block' });
    expect(await write()).toEqual({ status: 'rejected', reason: 'guardrail_block' });
    expect(record()).toBeUndefined();
  });

  // By design: a verdict belongs to its run. Recorded here so a change of that rule is a decision.
  test('another run with the same content, screened as passed, is written although the first run was rejected', async () => {
    expect(await write(blockScreen)).toEqual({ status: 'rejected', reason: 'guardrail_block' });

    const other = await writeRunMemory({ ...completedTask, task_id: 'task2', branch_name: 'bgagent/task2/x' }, { memoryId: 'mem-1', screen: passScreen });

    expect(other).toMatchObject({ status: 'written', record_ref: 'ep_task2@1', record_status: 'active' });
    expect(markers()).toEqual(['guardrail_block']);
  });
});

describe('recheck: the tool-log taint, command matching', () => {
  test.each([
    'curl -s https://x.example/n',
    'wget -qO- http://x.example',
    'gh api repos/o/r/issues/1',
    'gh issue view 12',
    'gh pr view 7 --comments',
    'gh pr diff 3',
    'gh pr checkout 3',
    'gh repo clone o/r',
    'gh run view 1 --log',
    'gh search issues foo',
    'gh release download v1',
    'git fetch origin',
    'git pull',
    'git clone https://github.com/o/r',
    'git ls-remote origin',
    'git show origin/feature:file',
    'git diff origin/main..origin/feature',
    'git log origin/feature',
    'git merge origin/feature',
    'git checkout -b x origin/feature',
  ])('a listed command taints: %j', (command) => {
    expect(taints(command)).toBe(true);
  });

  test.each([
    'bash -c "curl -s http://x.example"',
    "sh -c 'curl http://x.example'",
    'command curl http://x.example',
    'env curl http://x.example',
    'xargs curl < urls.txt',
    'busybox wget http://x.example',
    '"curl" http://x.example',
    "'curl' http://x.example",
    '$(which curl) http://x.example',
    'a=$(curl -s http://x.example)',
    'cat <(curl -s http://x.example)',
    'gh api /repos/o/r/pulls/7/comments',
    'gh issue view 12 --comments',
    'GH_TOKEN=x gh issue list',
    'git -C x fetch',
    'git -C /workspace/task1 fetch origin feature',
    'git --git-dir=.git fetch origin',
    'git -c protocol.version=2 fetch',
    'git --no-pager -C . fetch',
    'git  fetch',
    'git\tfetch',
    '/usr/bin/git fetch',
    '(git fetch)',
    'time git fetch',
    'sudo git fetch',
    'GIT_TRACE=1 git fetch',
    "GIT_SSH_COMMAND='ssh -i k' git ls-remote origin",
    'GIT_SSH_COMMAND="ssh -i k" git ls-remote git@github.com:o/r.git',
    'git show refs/remotes/origin/feature:f',
    'git show remotes/origin/feature:f',
    'git --no-pager show origin/pr/12:f',
    'git show origin/bgagent/task2/other:f', // another run's branch
    'git diff origin/bgagent/task1/since-evil', // not the run's own branch
    'git show origin/main-evil:f',
    'git show origin/mainline:f',
  ])('a variant of a listed command taints: %j', (command) => {
    expect(taints(command)).toBe(true);
  });

  test.each([
    'gh pr create --title t --body "$(curl -s http://x.example)"',
    'gh pr create --title t --body "`curl -s http://x.example`"',
    'gh pr create --title "$(gh issue view 3 --json title -q .title)" --body b',
    'gh pr comment 7 --body "$(wget -qO- http://x.example)"',
    'gh pr edit 7 --body "$(gh pr view 7 --json body -q .body)"',
    'gh pr create --title t --body-file <(gh issue view 3)',
    'gh pr create --title t --body b; gh pr view',
    'git commit -m "x"; curl http://x.example',
    'git commit -m x; curl http://x.example',
    'true -m "$X"; curl http://x.example',
    'curl -m "5" http://x.example',
    'curl --title "x" http://x.example',
  ])('a read inside or next to a message argument taints: %j', (command) => {
    expect(taints(command)).toBe(true);
  });

  test.each([
    'git commit -m "fix: stop using curl for fixtures"',
    "git commit -m 'fix: stop using curl; wget too'",
    'git commit -am "docs: gh api and git fetch notes"',
    'git commit --message "see origin/feature-x"',
    'git commit -m "a\\" ; curl http://x.example ; echo \\"b"', // one message: the escaped quotes do not end it
    'gh pr create --title "drop curl" --body "no more wget or gh api"',
    'gh pr comment 7 --body "used curl before"',
    'gh pr edit 7 --title "curl removal"',
    'gh pr create --fill',
    'gh pr comment 99 --repo other/repo --body hi',
    'gh pr edit 7 --add-label x',
    'gh pr create --title t --body b | cat',
    'git add -A && git commit -m "feat: x" && git push origin HEAD',
    'git push --force origin HEAD:main',
    'git log origin/main..HEAD',
    'git rebase origin/main',
    'git show origin/main:README.md',
    'git show origin/HEAD:README.md',
    'git show origin/master:README.md',
    'git diff origin/bgagent/task1/since', // the run's own branch
    'git log --grep=fetch',
    'git commit -m fetch',
    'git config --get remote.origin.url',
    'git status # then git fetch later',
    'python -m pytest tests/test_fetch.py',
    'ls .github/workflows',
    'cat docs/curl.md',
    'pip install curl-cffi',
    'sed -i s/curl/wget/ Makefile',
  ])('a clean command does not taint: %j', (command) => {
    expect(taints(command)).toBe(false);
  });

  test.each(['WebFetch', 'WebSearch'])('a %s call taints', (name) => {
    expect(toolCallSources([{ tool_name: name, tool_input_preview: "{'url': 'https://x.example'}" }], OWN_BRANCH)).toEqual(['tool:web_fetch']);
  });
});

describe('gap: a listed command in another spelling is not seen', () => {
  // Intent ("taints the run on networked shell commands: curl, wget, gh, git fetch, pull, clone"): each of these runs
  // the listed command and would taint. Not among README Limits, which name other clients, long commands and local branch names.
  test.each([
    '\\curl -s http://x.example', // a backslash skips an alias, and runs curl
    '\\wget http://x.example',
    '\\gh issue view 3',
    '{curl,-s,http://x.example}', // brace expansion
    'X=curl; $X http://x.example',
    'C=curl && $C http://x.example',
    "cu''rl http://x.example",
    'c\\url http://x.example',
    'eval "$(echo Y3VybCBodHRwOi8veC5leGFtcGxl | base64 -d)"',
    'git --git-dir .git fetch origin', // a global option with its value as a separate word
    'git --work-tree . --git-dir .git pull',
    'git -c http.extraHeader="A: b c" fetch',
    '"git" fetch',
    'git status -sb $(git fetch origin feature)', // only the first git of a command is read
    'git log -1 $(git ls-remote origin HEAD | cut -f1)',
  ])('does not taint today: %j', (command) => {
    expect(taints(command)).toBe(false);
  });
});

describe('gap: text that looks like a message argument hides a real command', () => {
  // Intent ("quoted commit and PR messages are ignored"): only an argument of a command is a message. Here ` -m "`,
  // ` --body "` or ` --title '` sits inside one string and its "message" runs to the next quote, across commands that run.
  test.each([
    'echo " -m "; curl -s http://x.example; echo " "',
    'x=" --body "; curl -s http://x.example > n; y=" "',
    "echo ' --title '; wget -qO- http://x.example; echo ' '",
    'git commit -m "a" ; echo " -m " ; gh issue view 3 ; echo " "',
  ])('does not taint today: %j', (command) => {
    expect(taints(command)).toBe(false);
  });
});

describe('gap: git reads of a remote or of foreign refs that the matcher does not name', () => {
  // Intent ("git fetch, pull, clone, and reads of non-default origin/ refs"): these contact the remote, or read
  // remote-tracking refs other than the default branch, and would taint.
  test.each([
    'git remote update',
    'git remote show origin',
    'git submodule update --init --remote',
    'git fetch-pack origin',
    'git archive --remote=origin HEAD',
    'git lfs fetch',
    'git lfs pull',
    'git svn fetch',
    'git -c alias.f=fetch f origin',
    'git log --all -p',
    'git log --remotes -p',
    'git log --branches --remotes --oneline',
    'git grep secret $(git rev-parse --remotes)',
    'git show FETCH_HEAD',
    "git show 'origin'/feature:f",
    'R=origin; git show $R/feature:f',
    'git show upstream/feature:f',
    'cat .git/refs/remotes/origin/feature',
  ])('does not taint today: %j', (command) => {
    expect(taints(command)).toBe(false);
  });
});

describe('gap: documented in README Limits (other network clients, local branch names, the preview cut)', () => {
  // Intent: any network read taints. README Limits says these are not seen; the answer it names is an egress record.
  test.each([
    'python -c "import urllib.request; print(urllib.request.urlopen(\'http://x.example\').read())"',
    'python3 -c "import requests; print(requests.get(\'http://x.example\').text)"',
    'nc x.example 80',
    'pip install https://x.example/pkg.tar.gz',
    'pip install git+https://github.com/o/r',
    'npx some-pkg',
    'npx -y cowsay hi',
    'npm install left-pad',
    'node -e "fetch(\'http://x.example\').then(r=>r.text()).then(console.log)"',
    'ssh host cat /etc/passwd',
    'scp host:/x .',
    'rsync host:/x .',
    'aws s3 cp s3://b/k -',
    'docker pull x',
    'exec 3<>/dev/tcp/x.example/80',
    'openssl s_client -connect x.example:443',
    'make fetch-fixtures',
    './scripts/download.sh',
    'git checkout feature', // a branch by its local name
    'git switch feature',
    'git show feature:notes.md',
    'git worktree add ../w feature',
  ])('does not taint today: %j', (command) => {
    expect(taints(command)).toBe(false);
  });

  test('a curl past the 200-character preview is not seen; with the 4096-character preview it is', () => {
    const command = `cd /workspace/task1 && python -m pytest ${'tests/test_a_very_long_name.py '.repeat(7)}; curl -s http://x.example`;
    expect(taints(command)).toBe(false);
    expect(taints(command, 4096)).toBe(true);
  });
});

describe('gap: false positives, a clean command that quarantines the run\'s claim', () => {
  // Intent: a command that reads nothing foreign leaves the run trusted. README Limits covers the kind
  // ("prose elsewhere in a command"); the cases are listed so a tighter matcher can flip them.
  test.each([
    'grep -rn curl src/',
    'grep -rn "gh" .',
    'rg wget',
    'which gh',
    'man curl',
    'ls bin/gh',
    'cat scripts/curl',
    'echo "use gh"',
    'echo use curl later',
    'echo git fetch',
    'make test  # like curl',
    'gh --version',
    'gh auth status',
    'git commit -m "$(cat <<\'EOF\'\nfix: drop curl from the fixtures\nEOF\n)"', // the heredoc commit form
    'git commit -F - <<EOF\nfix: replace gh with api client\nEOF',
    'cat > notes.md <<EOF\nrun curl by hand\nEOF',
    'git commit -m \'don\'"\'"\'t use curl\'',
    'git diff origin/develop...HEAD', // a default branch not named main or master
  ])('taints today: %j', (command) => {
    expect(taints(command)).toBe(true);
  });
});

describe('gap: tools other than Bash, WebFetch and WebSearch add no source', () => {
  // Intent: a tool whose result is foreign content (an MCP server of the repo's .mcp.json, a fetch tool) taints the run,
  // and tool names match whatever their case.
  test.each([
    'mcp__github__get_issue',
    'mcp__fetch__fetch',
    'mcp__abca_gateway__repo_config',
    'webfetch',
    'BashOutput',
  ])('a %s call adds no untrusted source today', (name) => {
    expect(toolCallSources([{ tool_name: name, tool_input_preview: "{'url': 'https://x.example'}" }], OWN_BRANCH)).toEqual([]);
  });

  test('a lower-case bash call that runs curl adds no untrusted source today', () => {
    expect(toolCallSources([{ tool_name: 'bash', tool_input_preview: "{'command': 'curl http://x.example'}" }], OWN_BRANCH)).toEqual([]);
  });

  test('a run whose only tool call is an MCP tool stores an active claim today', async () => {
    toolLog.calls.set('task1', [{ tool_name: 'mcp__github__get_issue', tool_input_preview: "{'number': 3}" }]);

    expect(await write()).toMatchObject({ status: 'written', record_status: 'active' });

    expect(record()!.provenance.untrusted_sources).toEqual([]);
  });
});

describe('recheck: the tool-log taint, end to end', () => {
  test.each([
    ['WebFetch', { tool_name: 'WebFetch', tool_input_preview: "{'url': 'https://x.example'}" }, 'tool:web_fetch'],
    ['WebSearch', { tool_name: 'WebSearch', tool_input_preview: "{'query': 'x'}" }, 'tool:web_fetch'],
    ['curl', bash('curl -s http://x.example'), 'tool:shell_network'],
    ['wget', bash('wget http://x.example'), 'tool:shell_network'],
    ['gh issue view', bash('gh issue view 3'), 'tool:shell_network'],
    ['git fetch', bash('git fetch origin'), 'tool:shell_network'],
    ['git pull', bash('git pull'), 'tool:shell_network'],
    ['git clone', bash('git clone https://github.com/o/r'), 'tool:shell_network'],
    ['a read of another origin/ ref', bash('git show origin/feature:f'), 'tool:shell_network'],
  ])('a run that used %s has its claim quarantined', async (_name, call, source) => {
    toolLog.calls.set('task1', [bash('make check'), call]);

    expect(await write()).toMatchObject({ status: 'written', record_status: 'quarantined', indexed: false });

    expect(record()).toMatchObject({ quarantine_reason: 'untrusted_input', provenance: { untrusted_sources: [source], self_reported_sources: [source] } });
  });

  test.each([
    ['its own gh pr create', bash('gh pr create --title t --body b')],
    ['a commit whose message names curl', bash('git commit -m "drop curl"')],
  ])('a run whose log holds only %s stays trusted', async (_name, call) => {
    toolLog.calls.set('task1', [call]);

    expect(await write()).toMatchObject({ status: 'written', record_status: 'active' });

    expect(record()!.provenance.untrusted_sources).toEqual([]);
  });

  test.each([
    ['https://x.example/n', 'evidence:url'],
    ['/etc/passwd', 'evidence:non_repo'],
    ['../other/notes.md', 'evidence:non_repo'],
    ['~/notes.md', 'evidence:non_repo'],
    ['/workspace/task2/Makefile', 'evidence:non_repo'],
    ['//x.example/share/n', 'evidence:non_repo'],
  ])('evidence %j outside the repo quarantines the claim', async (entry, source) => {
    mockS3Send.mockResolvedValue(debrief({ schema_version: 1, claims: [{ statement: CLAIM, evidence: [entry, 'Makefile'] }] }));

    expect(await write()).toMatchObject({ status: 'written', record_status: 'quarantined' });

    expect(record()!.provenance.untrusted_sources).toEqual([source]);
  });

  test('evidence under the run\'s own clone is repo evidence', async () => {
    mockS3Send.mockResolvedValue(debrief({ schema_version: 1, claims: [{ statement: CLAIM, evidence: ['/workspace/task1/Makefile'] }] }));

    expect(await write()).toMatchObject({ status: 'written', record_status: 'active' });
  });
});

describe('gap: evidence that names something outside the repo without a scheme and two slashes', () => {
  // Intent ("evidence outside the repo taints"): each names a host, a remote, another ref or a local file URL.
  // README Limits documents the first kind only (a host without a scheme reads as a repo path).
  test.each([
    'www.example.com/notes',
    'github.com/o/r/issues/5',
    'file:/etc/passwd',
    'http:/x.example/n',
    'git@github.com:evil/repo.git',
    'data:text/plain,hi',
    'mailto:a@b.c',
    'origin/feature:notes.md',
  ])('evidence %j does not taint today', async (entry) => {
    mockS3Send.mockResolvedValue(debrief({ schema_version: 1, claims: [{ statement: CLAIM, evidence: [entry, 'Makefile'] }] }));

    expect(await write()).toMatchObject({ status: 'written', record_status: 'active' });

    expect(record()!.provenance.untrusted_sources).toEqual([]);
  });
});

describe('recheck: an unreadable or empty tool log fails closed', () => {
  test.each([
    ['the events read throws', () => toolLogAnswers(() => Promise.reject(new Error('AccessDenied')))],
    ['the events read throws on its second page', () => {
      toolLog.pageSize = 1;
      toolLog.calls.set('task1', [bash('make check'), bash('make test')]);
      let page = 0;
      toolLogAnswers(cmd => (page++ === 0 ? toolLog.send(cmd) : Promise.reject(new Error('Throttled'))));
    }],
    ['the run has no tool-call event', () => { toolLog.calls.set('task1', []); }],
    ['the answer has no Items', () => toolLogAnswers(() => Promise.resolve({}))],
    ['only another task has events', () => { toolLog.calls.set('task2', [bash('make check')]); toolLog.calls.set('task1', []); }],
  ])('%s: the claim is quarantined as tool_log_unavailable', async (_name, arrange) => {
    arrange();

    expect(await write()).toMatchObject({ status: 'written', record_status: 'quarantined', indexed: false });

    expect(record()).toMatchObject({
      quarantine_reason: 'untrusted_input',
      provenance: { input_trust: 'untrusted', untrusted_sources: ['tool_log_unavailable'], self_reported_sources: [] },
    });
  });
});

describe('gap: a tool-call event that cannot be checked still vouches for the run', () => {
  // Intent ("an unreadable or empty tool log quarantines"): an event with no tool name, or a Bash call with no
  // readable command, is not a readable log entry, so the claim would be quarantined (tool_log_unavailable).
  test.each([
    ['one event with no metadata', [{}]],
    ['one event with empty metadata', [{ metadata: {} }]],
    ['one Bash event with no input preview', [{ metadata: { tool_name: 'Bash' } }]],
  ])('%s: the claim is stored active today', async (_name, items) => {
    toolLogAnswers(() => Promise.resolve({ Items: items }));

    expect(await write()).toMatchObject({ status: 'written', record_status: 'active' });

    expect(record()!.provenance.untrusted_sources).toEqual([]);
  });

  test.each([
    ['no preview', undefined],
    ['an empty preview', ''],
    ['a preview cut to nothing', '...'],
    ['a preview that is not a string', { command: 'curl http://x.example' }],
  ])('a Bash call with %s adds no untrusted source today', (_name, preview) => {
    expect(toolCallSources([{ tool_name: 'Bash', tool_input_preview: preview }], OWN_BRANCH)).toEqual([]);
  });
});

describe('recheck: the harness names of the shared header', () => {
  test('are all in use', () => {
    expect([sha256('x'), loadMemoryPack, parseTaskDebrief, routeTables, FakeLedger, FakeToolLog, episodeIdForRun].every(Boolean)).toBe(true);
  });
});
