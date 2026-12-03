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

const mockRunAdminRequest = jest.fn();
jest.mock('../../src/handlers/shared/memory-kernel/admin', () => ({
  ...jest.requireActual('../../src/handlers/shared/memory-kernel/admin'),
  runAdminRequest: mockRunAdminRequest,
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../../src/handlers/shared/logger', () => ({ logger: mockLogger }));

import { handler } from '../../src/handlers/memory-kernel-admin';

beforeEach(() => jest.clearAllMocks());

describe('memory kernel admin handler', () => {
  test('validates the request, logs who asked, and runs it', async () => {
    mockRunAdminRequest.mockResolvedValueOnce({ record_ref: 'ep_a@1', status: 'active', indexed: true });

    const result = await handler({ op: 'release', record_id: 'ep_a', approver: 'dana' });

    expect(mockRunAdminRequest).toHaveBeenCalledWith({ op: 'release', record_id: 'ep_a', approver: 'dana' });
    expect(mockLogger.info).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      metric_type: 'memory_kernel_admin', op: 'release', record_id: 'ep_a', approver: 'dana',
    }));
    expect(result).toEqual({ record_ref: 'ep_a@1', status: 'active', indexed: true });
  });

  test('refuses a malformed request before touching anything', async () => {
    await expect(handler({ op: 'load', task_id: 'TASK01' })).rejects.toThrow('unsupported op');
    expect(mockRunAdminRequest).not.toHaveBeenCalled();
  });
});
