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

// --- Mocks ---
const mockLambdaSend = jest.fn();
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
  InvokeCommand: jest.fn((input: unknown) => ({ _type: 'Invoke', input })),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../../../../src/handlers/shared/logger', () => ({ logger: mockLogger }));

process.env.MEMORY_KERNEL_FUNCTION_NAME = 'MemoryKernelFn';

import {
  isMemoryKernelEnabled,
  loadRunMemoryViaKernel,
  writeRunMemoryViaKernel,
} from '../../../../src/handlers/shared/memory-kernel/client';
import { MEMORY_KERNEL_TIMEOUT_SECONDS } from '../../../../src/handlers/shared/memory-kernel/ledger';

const used = { pack_id: 'pk_TASK01', load_status: 'ok', members: [{ ref: 'ep_A@1', label: 'M1 episode' }] };
const pack = { repo_knowledge: [], past_episodes: ['[ep_A@1 · M1 episode] Run make test.'] };
const unavailable = { memoryUsed: { pack_id: 'pk_TASK01', load_status: 'loader_unavailable', members: [] } };

function reply(body: unknown, functionError?: string): Record<string, unknown> {
  return { Payload: new TextEncoder().encode(JSON.stringify(body)), ...(functionError && { FunctionError: functionError }) };
}

beforeEach(() => jest.clearAllMocks());

describe('memory kernel client', () => {
  test('is enabled when the stack sets the kernel function name', () => {
    expect(isMemoryKernelEnabled()).toBe(true);
  });

  test('invokes the kernel once, with the run id only, bounded above the kernel timeout', async () => {
    mockLambdaSend.mockResolvedValueOnce(reply({ memory_context: pack, memory_used: used }));
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');

    let result;
    try {
      result = await loadRunMemoryViaKernel('TASK01');
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      expect(timeoutSpy.mock.calls[0][0]).toBeGreaterThan(MEMORY_KERNEL_TIMEOUT_SECONDS * 1000);
    } finally {
      timeoutSpy.mockRestore();
    }
    // No SDK retry: a second attempt would start a second kernel run for the same run id.
    const { LambdaClient } = jest.requireMock('@aws-sdk/client-lambda');
    expect(LambdaClient).toHaveBeenCalledWith(expect.objectContaining({ maxAttempts: 1 }));

    const [command, options] = mockLambdaSend.mock.calls[0];
    expect(command.input.FunctionName).toBe('MemoryKernelFn');
    expect(JSON.parse(new TextDecoder().decode(command.input.Payload))).toEqual({ op: 'load', task_id: 'TASK01' });
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({ memoryContext: pack, memoryUsed: used });
  });

  test('returns memory_used without memory_context when nothing is served', async () => {
    mockLambdaSend.mockResolvedValueOnce(reply({ memory_used: { ...used, members: [] } }));

    expect(await loadRunMemoryViaKernel('TASK01')).toEqual({ memoryUsed: { ...used, members: [] } });
  });

  test.each([
    ['the kernel raised', reply({ errorMessage: 'boom' }, 'Unhandled')],
    ['the response is malformed', reply({ memory_used: { members: 'x' } })],
    ['memory_context has the wrong shape', reply({ memory_context: { past_episodes: 'x' }, memory_used: used })],
    ['the response has no payload', {}],
  ])('runs without memory when %s', async (_name, response) => {
    mockLambdaSend.mockResolvedValueOnce(response);

    expect(await loadRunMemoryViaKernel('TASK01')).toEqual(unavailable);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      metric_type: 'memory_kernel_unavailable',
    }));
  });

  test('runs without memory and never throws when the kernel is unreachable', async () => {
    mockLambdaSend.mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'AbortError' }));

    expect(await loadRunMemoryViaKernel('TASK01')).toEqual(unavailable);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      metric_type: 'memory_kernel_unavailable', error_name: 'AbortError',
    }));
  });
});

describe('memory kernel client — write', () => {
  test('invokes the kernel write for the run and logs its outcome', async () => {
    mockLambdaSend.mockResolvedValueOnce(reply({ status: 'written', record_ref: 'ep_TASK01@1', record_status: 'quarantined', indexed: false }));

    await writeRunMemoryViaKernel('TASK01');

    const [command] = mockLambdaSend.mock.calls[0];
    expect(JSON.parse(new TextDecoder().decode(command.input.Payload))).toEqual({ op: 'write', task_id: 'TASK01' });
    expect(mockLogger.info).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      metric_type: 'memory_kernel_write', status: 'written', record_ref: 'ep_TASK01@1', record_status: 'quarantined',
    }));
  });

  test.each([
    ['the kernel raised', () => mockLambdaSend.mockResolvedValueOnce(reply({ errorMessage: 'boom' }, 'Unhandled'))],
    ['the kernel is unreachable', () => mockLambdaSend.mockRejectedValueOnce(new Error('timed out'))],
  ])('never throws when %s', async (_name, arrange) => {
    arrange();

    await expect(writeRunMemoryViaKernel('TASK01')).resolves.toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      metric_type: 'memory_kernel_write_failed',
    }));
  });
});
