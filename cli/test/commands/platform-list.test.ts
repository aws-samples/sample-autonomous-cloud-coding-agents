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
import { makePlatformCommand } from '../../src/commands/platform';
import { tryLoadConfig } from '../../src/config';
import { CliError } from '../../src/errors';
import { DEPLOYMENT_STACK_DESCRIPTION, listDeployments } from '../../src/platform-list';

const cfSend = jest.fn();

jest.mock('@aws-sdk/client-cloudformation', () => {
  const actual = jest.requireActual('@aws-sdk/client-cloudformation');
  return { ...actual, CloudFormationClient: jest.fn(() => ({ send: cfSend })) };
});
jest.mock('../../src/config', () => {
  const actual = jest.requireActual('../../src/config');
  return { ...actual, tryLoadConfig: jest.fn() };
});

const tryLoadConfigMock = tryLoadConfig as jest.Mock;

function summary(name: string, extra: Record<string, unknown> = {}) {
  return {
    StackName: name,
    StackStatus: 'UPDATE_COMPLETE',
    TemplateDescription: DEPLOYMENT_STACK_DESCRIPTION,
    CreationTime: new Date('2026-01-01T00:00:00Z'),
    LastUpdatedTime: new Date('2026-02-03T04:05:06Z'),
    ...extra,
  };
}

beforeEach(() => {
  cfSend.mockReset();
  tryLoadConfigMock.mockReset();
  tryLoadConfigMock.mockReturnValue(null);
});

describe('listDeployments', () => {
  test('recognises ABCA stacks by template description and skips other stacks', async () => {
    cfSend.mockResolvedValueOnce({
      StackSummaries: [
        summary('abca-prod'),
        summary('abca-prod-network', { TemplateDescription: 'ABCA network infrastructure (uksb-wt64nei4u6)' }),
        summary('abca-prod-console', { TemplateDescription: 'ABCA operator console (uksb-wt64nei4u6)' }),
        summary('unrelated', { TemplateDescription: undefined }),
      ],
    });
    const result = await listDeployments('us-east-1');
    expect(result.map((d) => d.stack_name)).toEqual(['abca-prod']);
    expect(result[0]).toEqual({
      stack_name: 'abca-prod',
      status: 'UPDATE_COMPLETE',
      last_updated: '2026-02-03T04:05:06.000Z',
      configured: false,
    });
  });

  test('follows NextToken across pages and sorts by name', async () => {
    cfSend
      .mockResolvedValueOnce({ StackSummaries: [summary('zeta')], NextToken: 'page2' })
      .mockResolvedValueOnce({ StackSummaries: [summary('alpha')] });
    const result = await listDeployments('us-east-1');
    expect(result.map((d) => d.stack_name)).toEqual(['alpha', 'zeta']);
    expect(cfSend).toHaveBeenCalledTimes(2);
    expect(cfSend.mock.calls[1][0].input.NextToken).toBe('page2');
  });

  test('excludes nested stacks and asks CloudFormation for live stacks only', async () => {
    cfSend.mockResolvedValueOnce({
      StackSummaries: [
        summary('abca-prod'),
        summary('abca-prod-Nested-ABC', { ParentId: 'arn:parent', RootId: 'arn:root' }),
        summary('abca-root-only', { RootId: 'arn:root' }),
      ],
    });
    const result = await listDeployments('us-east-1');
    expect(result.map((d) => d.stack_name)).toEqual(['abca-prod']);
    const filter = cfSend.mock.calls[0][0].input.StackStatusFilter as string[];
    expect(filter).not.toContain('DELETE_COMPLETE');
    expect(filter).toContain('UPDATE_COMPLETE');
  });

  test('uses the creation time for a stack that was never updated', async () => {
    cfSend.mockResolvedValueOnce({ StackSummaries: [summary('fresh', { LastUpdatedTime: undefined })] });
    const [d] = await listDeployments('us-east-1');
    expect(d.last_updated).toBe('2026-01-01T00:00:00.000Z');
  });

  test('marks the configured stack only in the configured Region', async () => {
    tryLoadConfigMock.mockReturnValue({ stack_name: 'beta', region: 'us-east-1' });
    cfSend.mockResolvedValue({ StackSummaries: [summary('alpha'), summary('beta')] });
    const here = await listDeployments('us-east-1');
    expect(here.map((d) => d.configured)).toEqual([false, true]);
    const elsewhere = await listDeployments('eu-west-1');
    expect(elsewhere.map((d) => d.configured)).toEqual([false, false]);
  });

  test('wraps an AWS error in a CliError', async () => {
    cfSend.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(listDeployments('us-east-1')).rejects.toThrow(CliError);
    cfSend.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(listDeployments('us-east-1')).rejects.toThrow(/Could not list stacks in us-east-1: AccessDenied/);
  });

  test('matches the description AgentStack is deployed with', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'cdk', 'src', 'main.ts'), 'utf8');
    expect(main).toContain(`description: '${DEPLOYMENT_STACK_DESCRIPTION}'`);
  });
});

describe('platform list command', () => {
  let logSpy: jest.SpiedFunction<typeof console.log>;
  beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(); });
  afterEach(() => { logSpy.mockRestore(); });

  const run = (...args: string[]) => makePlatformCommand().parseAsync(['node', 'test', 'list', ...args]);

  test('prints a table and marks the configured deployment', async () => {
    tryLoadConfigMock.mockReturnValue({ stack_name: 'beta', region: 'us-east-1' });
    cfSend.mockResolvedValueOnce({ StackSummaries: [summary('alpha'), summary('beta')] });
    await run('--region', 'us-east-1');
    const out = logSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(out).toContain('ABCA deployments in us-east-1:');
    expect(out).toMatch(/alpha\s+UPDATE_COMPLETE\s+2026-02-03T04:05:06.000Z\n/);
    expect(out).toMatch(/beta\s+UPDATE_COMPLETE\s+2026-02-03T04:05:06.000Z {2}\(configured\)/);
  });

  test('emits the JSON shape', async () => {
    tryLoadConfigMock.mockReturnValue({ stack_name: 'beta', region: 'us-east-1' });
    cfSend.mockResolvedValueOnce({ StackSummaries: [summary('beta')] });
    await run('--region', 'us-east-1', '--output', 'json');
    expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toEqual({
      region: 'us-east-1',
      deployments: [{
        stack_name: 'beta',
        status: 'UPDATE_COMPLETE',
        last_updated: '2026-02-03T04:05:06.000Z',
        configured: true,
      }],
    });
  });

  test('an empty list succeeds: a message in text, an empty array in JSON', async () => {
    cfSend.mockResolvedValue({ StackSummaries: [] });
    await run('--region', 'us-east-1');
    expect(logSpy.mock.calls[0][0]).toBe('No ABCA deployments found in us-east-1.');
    logSpy.mockClear();
    await run('--region', 'us-east-1', '--output', 'json');
    expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toEqual({ region: 'us-east-1', deployments: [] });
  });

  test('an AWS error rejects with a CliError whose exit code is 1', async () => {
    cfSend.mockRejectedValueOnce(new Error('AccessDenied'));
    const err = await run('--region', 'us-east-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(1);
  });

  test('fails without a Region', async () => {
    const saved = { r: process.env.AWS_REGION, d: process.env.AWS_DEFAULT_REGION };
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    try {
      await expect(run()).rejects.toThrow(/region is required/i);
    } finally {
      if (saved.r !== undefined) process.env.AWS_REGION = saved.r;
      if (saved.d !== undefined) process.env.AWS_DEFAULT_REGION = saved.d;
    }
  });
});
