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
 * Memory kernel PoC: the orchestrator's side of the kernel. The orchestrator
 * holds no ledger or index grant; it may only invoke the kernel Lambda with a
 * run id. Fail-open: any kernel error means the run starts without memory.
 */

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { logger } from '../logger';
import type { MemoryContext } from '../memory';
import { makeClient } from '../ua';
import { MEMORY_KERNEL_TIMEOUT_SECONDS, packIdForRun, type MemoryUsed } from './ledger';

const KERNEL_FUNCTION_NAME = process.env.MEMORY_KERNEL_FUNCTION_NAME;

/**
 * Upper bound on the kernel call: 5 s above the kernel Lambda's own timeout,
 * so the kernel has finished, or been stopped, before the orchestrator gives
 * up on it.
 */
const KERNEL_INVOKE_MARGIN_SECONDS = 5;
const KERNEL_INVOKE_TIMEOUT_MS = (MEMORY_KERNEL_TIMEOUT_SECONDS + KERNEL_INVOKE_MARGIN_SECONDS) * 1000;

export interface RunMemory {
  readonly memoryContext?: MemoryContext;
  readonly memoryUsed: MemoryUsed;
}

let lambda: LambdaClient | undefined;

/** True when the stack deployed the memory kernel; hydration then loads memory only through it. */
export function isMemoryKernelEnabled(): boolean {
  return Boolean(KERNEL_FUNCTION_NAME);
}

function isRunMemoryPayload(value: unknown): value is { memory_context?: MemoryContext; memory_used: MemoryUsed } {
  const body = value as { memory_context?: { past_episodes?: unknown }; memory_used?: { pack_id?: unknown; members?: unknown } };
  return typeof body?.memory_used?.pack_id === 'string'
    && Array.isArray(body.memory_used.members)
    && (body.memory_context === undefined || Array.isArray(body.memory_context.past_episodes));
}

/**
 * One kernel call. One attempt: an SDK retry after a dropped connection would
 * start a second kernel run for this run id while the first still runs, and
 * the two would race on its ledger items. A lost response means no memory.
 */
async function invokeKernel(op: 'load' | 'write', taskId: string): Promise<{ payload: unknown; functionError?: string }> {
  lambda ??= makeClient(LambdaClient, { maxAttempts: 1 });
  const result = await lambda.send(new InvokeCommand({
    FunctionName: KERNEL_FUNCTION_NAME,
    Payload: new TextEncoder().encode(JSON.stringify({ op, task_id: taskId })),
  }), { abortSignal: AbortSignal.timeout(KERNEL_INVOKE_TIMEOUT_MS) });
  const payload: unknown = result.Payload ? JSON.parse(new TextDecoder().decode(result.Payload)) : undefined;
  return { payload, functionError: result.FunctionError };
}

function errorFields(err: unknown): Record<string, unknown> {
  return {
    error: err instanceof Error ? err.message : String(err),
    error_name: err instanceof Error ? err.name : undefined,
  };
}

/** Ask the kernel for this run's memory pack. Never throws. */
export async function loadRunMemoryViaKernel(taskId: string): Promise<RunMemory> {
  const unavailable: RunMemory = {
    memoryUsed: { pack_id: packIdForRun(taskId), load_status: 'loader_unavailable', members: [] },
  };
  try {
    const { payload, functionError } = await invokeKernel('load', taskId);
    if (functionError || !isRunMemoryPayload(payload)) {
      logger.warn('Memory kernel returned an error or malformed response; running without memory', {
        task_id: taskId, metric_type: 'memory_kernel_unavailable', function_error: functionError,
      });
      return unavailable;
    }
    return {
      ...(payload.memory_context && { memoryContext: payload.memory_context }),
      memoryUsed: payload.memory_used,
    };
  } catch (err) {
    logger.warn('Memory kernel unreachable; running without memory', {
      task_id: taskId, metric_type: 'memory_kernel_unavailable', ...errorFields(err),
    });
    return unavailable;
  }
}

/**
 * Ask the kernel to write what this finished run proposed for memory (its
 * debrief). Never throws: memory is never a reason to change a run's outcome.
 */
export async function writeRunMemoryViaKernel(taskId: string): Promise<void> {
  try {
    const { payload, functionError } = await invokeKernel('write', taskId);
    if (functionError) {
      logger.warn('Memory kernel write failed; nothing written for this run', {
        task_id: taskId, metric_type: 'memory_kernel_write_failed', function_error: functionError,
      });
      return;
    }
    const outcome = (payload ?? {}) as { status?: unknown; reason?: unknown; record_ref?: unknown; record_status?: unknown };
    logger.info('Memory kernel write handled', {
      task_id: taskId,
      metric_type: 'memory_kernel_write',
      status: outcome.status,
      reason: outcome.reason,
      record_ref: outcome.record_ref,
      record_status: outcome.record_status,
    });
  } catch (err) {
    logger.warn('Memory kernel unreachable; nothing written for this run', {
      task_id: taskId, metric_type: 'memory_kernel_write_failed', ...errorFields(err),
    });
  }
}
