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
 * Memory kernel PoC: the kernel Lambda, the only principal with ledger and
 * index access. Callers (the orchestrator, operator scripts) invoke it with a
 * run id only, and the kernel reads that run's task record itself (design
 * "Orchestrator calls": the orchestrator names only the run). The record's
 * identity fields (user, repo, channel, inputs) are written at admission; the
 * orchestrator only updates lifecycle fields and sits in the kernel's trust
 * zone, so the kernel trusts the record rather than the caller.
 *
 * Operations: ``load`` (hydrate-context) and ``write`` (finalize). The
 * operator operations (revoke, release) are added by a later slice.
 */

import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { logger } from './shared/logger';
import type { MemoryContext } from './shared/memory';
import type { MemoryUsed } from './shared/memory-kernel/ledger';
import { loadMemoryPack, type PackScreener } from './shared/memory-kernel/loader';
import { writeRunMemory, type WriteOutcome } from './shared/memory-kernel/writer';
import type { TaskRecord } from './shared/types';
import { makeClient, makeDocClient } from './shared/ua';

const TASK_TABLE_NAME = process.env.TASK_TABLE_NAME;
const MEMORY_ID = process.env.MEMORY_ID;
const GUARDRAIL_ID = process.env.GUARDRAIL_ID;
const GUARDRAIL_VERSION = process.env.GUARDRAIL_VERSION;

/** Task ids are ULIDs; anything else is refused before it reaches a key. */
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface KernelRequest {
  readonly op: 'load' | 'write';
  readonly task_id: string;
}

export interface KernelLoadResponse {
  /** What the run is served; absent when nothing is served. */
  readonly memory_context?: MemoryContext;
  readonly memory_used: MemoryUsed;
}

const ddb = makeDocClient();
let bedrock: BedrockRuntimeClient | undefined;

/**
 * Screen text (an assembled pack, or a run's proposed claims) with the
 * prompt-attack Guardrail. Throws when screening is unavailable or not
 * configured, so nothing unscreened is served or stored.
 */
const screenPack: PackScreener = async (text) => {
  if (!GUARDRAIL_ID || !GUARDRAIL_VERSION) throw new Error('Memory kernel: no Guardrail configured for pack screening');
  bedrock ??= makeClient(BedrockRuntimeClient);
  const result = await bedrock.send(new ApplyGuardrailCommand({
    guardrailIdentifier: GUARDRAIL_ID,
    guardrailVersion: GUARDRAIL_VERSION,
    source: 'INPUT',
    content: [{ text: { text } }],
  }));
  return result.action === 'GUARDRAIL_INTERVENED' ? 'blocked' : 'passed';
};

async function loadTask(taskId: string): Promise<TaskRecord> {
  const result = await ddb.send(new GetCommand({
    TableName: TASK_TABLE_NAME,
    Key: { task_id: taskId },
    ConsistentRead: true,
  }));
  const task = result.Item as TaskRecord | undefined;
  if (!task) throw new Error(`Memory kernel: task ${taskId} not found`);
  return task;
}

/**
 * Kernel entry point. Throws on a malformed request or an unknown task; the
 * caller treats any error as "kernel unavailable": a run then gets no memory,
 * or proposes none.
 */
export async function handler(event: KernelRequest): Promise<KernelLoadResponse | WriteOutcome> {
  const op = event?.op;
  if ((op !== 'load' && op !== 'write') || typeof event.task_id !== 'string' || !TASK_ID_PATTERN.test(event.task_id)) {
    throw new Error('Memory kernel: unsupported request');
  }
  const task = await loadTask(event.task_id);

  if (op === 'write') {
    const outcome = await writeRunMemory(task, { memoryId: MEMORY_ID, screen: screenPack });
    logger.info('Memory kernel: write handled', { task_id: task.task_id, metric_type: 'memory_kernel_write', ...outcome });
    return outcome;
  }

  const pack = await loadMemoryPack(task, { memoryId: MEMORY_ID, screen: screenPack });
  logger.info('Memory kernel: load served', {
    task_id: task.task_id,
    metric_type: 'memory_kernel_load_served',
    members: pack.memoryUsed.members.length,
    load_status: pack.memoryUsed.load_status,
  });
  return {
    ...(pack.memoryContext && { memory_context: pack.memoryContext }),
    memory_used: pack.memoryUsed,
  };
}
