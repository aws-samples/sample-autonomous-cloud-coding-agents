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
 * Tests for `emulator.sh run` (`scripts/aws-emulator/`), which starts the emulator-backed tests.
 *
 * Those tests make real AWS SDK calls, and the wrapper decides where they go: it starts nothing
 * unless a healthy emulator answers, and it hands the command the AWS environment of that
 * emulator in place of the caller's. `aws-emulator-guard.test.ts` covers the three guard files
 * behind it.
 *
 * Every case runs the real script in an environment that the case names whole: the shell that
 * starts jest may export a real AWS profile. A stand-in `curl` answers the health check, so
 * neither an emulator nor Docker is needed and nothing depends on what listens on this machine.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const EMULATOR = path.resolve(__dirname, '../../../scripts/aws-emulator');

/** What the caller's shell may hold: the credentials and endpoints of a real account, and tokens of other services. */
const CALLER = Object.fromEntries([
  'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_ENDPOINT_URL_S3', 'AWS_ROLE_ARN',
  'GITHUB_TOKEN', 'GH_TOKEN', 'BGAGENT_API_KEY',
].map((name) => [name, 'from-the-caller']));

describe('emulator.sh run', () => {
  // One `bash` start per test, and one `node` when the command is started.
  jest.setTimeout(60_000);

  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-emulator-wrapper-test-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /**
   * Runs the wrapper for port 1 with a command that prints its environment. `healthy` is what the stand-in `curl`
   * answers to the health check, `credentials` whether the file that a started emulator writes is there. `caller`
   * and the four variables below are the whole environment of the wrapper: nothing else is inherited.
   */
  function run(emulator: { healthy: boolean; credentials: boolean }, caller: Record<string, string> = {}) {
    const files = path.join(root, 'state/.aws/emulator/1');
    fs.mkdirSync(files, { recursive: true });
    if (emulator.credentials) fs.writeFileSync(path.join(files, 'emulator_credentials'), '');
    fs.mkdirSync(path.join(root, 'bin'));
    // 7 is the status of the real curl when nothing listens.
    fs.writeFileSync(path.join(root, 'bin/curl'), `#!/bin/sh\nexit ${emulator.healthy ? 0 : 7}\n`, { mode: 0o755 });
    return spawnSync('bash', [path.join(EMULATOR, 'emulator.sh'), 'run', process.execPath, '-p', 'JSON.stringify(process.env)'], {
      env: {
        ...caller,
        PATH: [path.join(root, 'bin'), process.env.PATH].join(path.delimiter),
        HOME: root,
        ABCA_EMULATOR_HOME: path.join(root, 'state'),
        ABCA_EMULATOR_PORT: '1',
      },
      encoding: 'utf-8',
      timeout: 30_000,
    });
  }

  test.each([
    ['no emulator answers the health check', { healthy: false, credentials: true }],
    ['the health check is answered and the credentials file of the emulator is missing', { healthy: true, credentials: false }],
  ])('starts nothing when %s', (_case, emulator) => {
    const result = run(emulator);

    // The command prints its environment: an empty stdout says that it was not started.
    expect(result).toMatchObject({
      status: 1,
      stdout: '',
      stderr: expect.stringContaining('refusing to run: no healthy emulator on https://127.0.0.1:1'),
    });
  });

  test('hands the command the AWS environment of the emulator, and neither the AWS variables nor the tokens of the caller', () => {
    const result = run({ healthy: true, credentials: true }, { ...CALLER, NODE_OPTIONS: '--trace-warnings', UNRELATED: '1' });

    expect(result).toMatchObject({ status: 0, stderr: '' });
    const environment: Record<string, string> = JSON.parse(result.stdout);
    const files = path.join(root, 'state/.aws/emulator/1');
    expect(Object.fromEntries(Object.entries(environment).filter(([name]) => name.startsWith('AWS_')))).toEqual({
      AWS_ENDPOINT_URL: 'https://127.0.0.1:1',
      AWS_SHARED_CREDENTIALS_FILE: path.join(files, 'emulator_credentials'),
      AWS_CONFIG_FILE: path.join(files, 'config'),
      AWS_CA_BUNDLE: path.join(files, 'ca.pem'),
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_DISABLE_HOST_PREFIX_INJECTION: 'true',
      AWS_REGION: 'us-east-1',
      AWS_DEFAULT_REGION: 'us-east-1',
    });
    expect(Object.keys(environment).filter((name) => name in CALLER)).toEqual([]);
    expect(environment).toMatchObject({
      // Not ~/.bgagent, where the CLI keeps the configuration of a real deployment.
      BGAGENT_CONFIG_DIR: path.join(root, 'state/bgagent'),
      // The loopback-only preload, in front of the caller's own options.
      NODE_OPTIONS: `--require "${path.join(EMULATOR, 'loopback-only.cjs')}" --trace-warnings`,
      // Everything else of the caller's is inherited.
      UNRELATED: '1',
    });
  });
});
