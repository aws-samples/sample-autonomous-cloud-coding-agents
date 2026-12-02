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
 * Memory kernel PoC: the kernel admin Lambda (operator operations; see
 * shared/memory-kernel/admin.ts). Separate from the kernel Lambda the
 * orchestrator invokes, so no platform component can revoke or release.
 * Operators invoke it directly (``poc/memory-kernel/scripts/memctl.py``).
 */

import { logger } from './shared/logger';
import { parseAdminRequest, runAdminRequest } from './shared/memory-kernel/admin';

/** Throws on a request the operator should fix; the error message says what. */
export async function handler(event: unknown): Promise<Record<string, unknown>> {
  const req = parseAdminRequest(event);
  logger.info('Memory kernel admin request', {
    metric_type: 'memory_kernel_admin',
    op: req.op,
    ...('record_id' in req && { record_id: req.record_id }),
    ...('task_id' in req && { task_id: req.task_id }),
    ...('approver' in req && { approver: req.approver }),
  });
  return runAdminRequest(req);
}
