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
import * as os from 'os';
import * as path from 'path';
import { ApiClient } from '../../src/api-client';
import { makeRegistryCommand } from '../../src/commands/registry';
import { CliError } from '../../src/errors';
import type {
  RegistryListEntry,
  RegistryPublishRequest,
  RegistryRecordResponse,
  RegistryResolveResponse,
  RegistryShowResponse,
} from '../../src/types';

jest.mock('../../src/api-client');

describe('registry command', () => {
  let consoleSpy: jest.SpiedFunction<typeof console.log>;
  const registryPublish = jest.fn();
  const registryResolve = jest.fn();
  const registryList = jest.fn();
  const registryShow = jest.fn();

  beforeEach(() => {
    jest.resetAllMocks();
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    (ApiClient as jest.MockedClass<typeof ApiClient>).mockImplementation(() => ({
      registryPublish, registryResolve, registryList, registryShow,
    }) as unknown as ApiClient);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  const run = (...argv: string[]) => makeRegistryCommand().exitOverride().parseAsync(['node', 'registry', ...argv]);
  const printed = () => consoleSpy.mock.calls.map(args => args.join(' '));

  describe('publish', () => {
    const REQUEST: RegistryPublishRequest = {
      kind: 'skill',
      namespace: 'acme',
      name: 'review',
      asset_version: '1.4.1',
      discovery: { description: 'Reviews a change' },
      runtime: { prompt_fragment: 'Review the change.' },
      custom: false,
      auto_approve: false,
    };
    const RECORD: RegistryRecordResponse = {
      kind: 'skill', namespace: 'acme', name: 'review', version: '1.4.1', status: 'PENDING_APPROVAL', storage_mode: 'native',
    };
    let dir: string;
    let discovery: string;
    let runtime: string;
    const publish = (...flags: string[]) => run(
      'publish', '--kind', 'skill', '--namespace', 'acme', '--name', 'review', '--asset-version', '1.4.1',
      '--discovery', discovery, '--runtime', runtime, ...flags,
    );

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgagent-registry-'));
      discovery = path.join(dir, 'discovery.json');
      runtime = path.join(dir, 'runtime.json');
      fs.writeFileSync(discovery, '{"description": "Reviews a change"}');
      fs.writeFileSync(runtime, '{"prompt_fragment": "Review the change."}');
      registryPublish.mockResolvedValue(RECORD);
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('sends the flags and the content of both files, and says what was published', async () => {
      await publish();

      expect(registryPublish).toHaveBeenCalledWith(REQUEST);
      expect(printed()).toEqual(['Published skill/acme/review@1.4.1 (status: PENDING_APPROVAL, storage: native)']);
    });

    test('asks for a verbatim record with --custom and for approval with --auto-approve, and prints the answer as JSON with --output json', async () => {
      const verbatim: RegistryRecordResponse = { ...RECORD, storage_mode: 'custom' };
      const approved: RegistryRecordResponse = { ...RECORD, status: 'APPROVED' };
      const both: RegistryRecordResponse = { ...RECORD, status: 'APPROVED', storage_mode: 'custom' };
      registryPublish.mockResolvedValueOnce(verbatim).mockResolvedValueOnce(approved).mockResolvedValueOnce(both);

      await publish('--custom');
      await publish('--auto-approve');
      await publish('--custom', '--auto-approve', '--output', 'json');

      expect(registryPublish.mock.calls).toEqual([
        [{ ...REQUEST, custom: true }],
        [{ ...REQUEST, auto_approve: true }],
        [{ ...REQUEST, custom: true, auto_approve: true }],
      ]);
      expect(printed()).toEqual([
        'Published skill/acme/review@1.4.1 (status: PENDING_APPROVAL, storage: custom)',
        'Published skill/acme/review@1.4.1 (status: APPROVED, storage: native)',
        JSON.stringify(both, null, 2),
      ]);
    });

    test('refuses a discovery file that cannot be read, and publishes nothing', async () => {
      fs.rmSync(discovery);

      await expect(publish()).rejects.toThrow(new CliError(`Cannot read discovery file: ${discovery}`));
      expect(registryPublish).not.toHaveBeenCalled();
    });

    test('refuses a runtime file that is not JSON, and publishes nothing', async () => {
      fs.writeFileSync(runtime, '{');

      await expect(publish()).rejects.toThrow(new CliError(`runtime file is not valid JSON: ${runtime}`));
      expect(registryPublish).not.toHaveBeenCalled();
    });
  });

  describe('resolve', () => {
    const REF = 'registry://skill/acme/review@^1.4.0';
    const ASSET: RegistryResolveResponse = {
      kind: 'skill', namespace: 'acme', name: 'review', version: '1.4.1', runtime: { prompt_fragment: 'Review the change.' }, warnings: [],
    };

    test('prints the asset the ref resolves to, and its warnings only when it has any', async () => {
      // DEPRECATED is the one advisory the API has today: the second is here for the separator.
      registryResolve.mockResolvedValueOnce(ASSET).mockResolvedValueOnce({ ...ASSET, warnings: ['DEPRECATED', 'UNMAINTAINED'] });

      await run('resolve', REF);
      await run('resolve', REF);

      expect(registryResolve).toHaveBeenCalledWith(REF);
      expect(printed()).toEqual([
        'skill/acme/review@1.4.1',
        '  runtime: {"prompt_fragment":"Review the change."}',
        'skill/acme/review@1.4.1',
        '  warnings: DEPRECATED, UNMAINTAINED',
        '  runtime: {"prompt_fragment":"Review the change."}',
      ]);
    });

    test('prints the answer as JSON with --output json', async () => {
      registryResolve.mockResolvedValue(ASSET);

      await run('resolve', REF, '--output', 'json');

      expect(printed()).toEqual([JSON.stringify(ASSET, null, 2)]);
    });
  });

  describe('list', () => {
    const ASSETS: RegistryListEntry[] = [
      { kind: 'skill', namespace: 'acme', name: 'review', latest_version: '1.4.1', status: 'APPROVED' },
      { kind: 'skill', namespace: 'acme', name: 'triage', latest_version: null, status: 'DRAFT' },
    ];

    test('passes the filters and prints one row per asset, with a dash for no version', async () => {
      registryList.mockResolvedValue(ASSETS);

      await run('list', '--kind', 'skill', '--namespace', 'acme');

      expect(registryList).toHaveBeenCalledWith({ kind: 'skill', namespace: 'acme' });
      expect(printed()).toEqual([
        `${'KIND'.padEnd(20)} ${'NAMESPACE'.padEnd(16)} ${'NAME'.padEnd(24)} ${'LATEST'.padEnd(12)} STATUS`,
        `${'skill'.padEnd(20)} ${'acme'.padEnd(16)} ${'review'.padEnd(24)} ${'1.4.1'.padEnd(12)} APPROVED`,
        `${'skill'.padEnd(20)} ${'acme'.padEnd(16)} ${'triage'.padEnd(24)} ${'-'.padEnd(12)} DRAFT`,
      ]);
    });

    test('says that nothing was found, and prints an empty list as JSON', async () => {
      registryList.mockResolvedValue([]);

      await run('list');
      await run('list', '--output', 'json');

      expect(registryList).toHaveBeenCalledWith({ kind: undefined, namespace: undefined });
      expect(printed()).toEqual(['No assets found.', JSON.stringify({ assets: [] }, null, 2)]);
    });
  });

  describe('show', () => {
    const SHOWN: RegistryShowResponse = {
      kind: 'skill',
      namespace: 'acme',
      name: 'review',
      versions: [
        { version: '1.4.1', status: 'APPROVED', created_at: '2026-01-02T03:04:05.000Z', publisher: 'u-1' },
        { version: '1.4.0', status: 'DEPRECATED', created_at: null, publisher: null },
        { version: '1.3.0', status: 'APPROVED', created_at: null, publisher: null, malformed: true },
      ],
    };

    test('prints one row per version, with a dash for no date, and marks a version whose descriptor cannot be read', async () => {
      registryShow.mockResolvedValue(SHOWN);

      await run('show', 'skill', 'acme', 'review');

      expect(registryShow).toHaveBeenCalledWith('skill', 'acme', 'review');
      expect(printed()).toEqual([
        'skill/acme/review',
        `${'VERSION'.padEnd(12)} ${'STATUS'.padEnd(16)} CREATED`,
        `${'1.4.1'.padEnd(12)} ${'APPROVED'.padEnd(16)} 2026-01-02T03:04:05.000Z`,
        `${'1.4.0'.padEnd(12)} ${'DEPRECATED'.padEnd(16)} -`,
        `${'1.3.0'.padEnd(12)} ${'APPROVED'.padEnd(16)} MALFORMED (descriptor unparseable)`,
      ]);
    });

    test('prints the answer as JSON with --output json', async () => {
      registryShow.mockResolvedValue(SHOWN);

      await run('show', 'skill', 'acme', 'review', '--output', 'json');

      expect(printed()).toEqual([JSON.stringify(SHOWN, null, 2)]);
    });
  });
});
