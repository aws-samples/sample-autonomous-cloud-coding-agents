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
const mockDdbSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn((input: unknown) => ({ _type: 'Get', input })),
}));
const mockBedrockSend = jest.fn();
jest.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: jest.fn(() => ({ send: mockBedrockSend })),
  ApplyGuardrailCommand: jest.fn((input: unknown) => ({ _type: 'ApplyGuardrail', input })),
}));
const mockLoadMemoryPack = jest.fn();
jest.mock('../../src/handlers/shared/memory-kernel/loader', () => ({ loadMemoryPack: mockLoadMemoryPack }));
const mockWriteRunMemory = jest.fn();
jest.mock('../../src/handlers/shared/memory-kernel/writer', () => ({ writeRunMemory: mockWriteRunMemory }));
jest.mock('../../src/handlers/shared/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

process.env.TASK_TABLE_NAME = 'Tasks';
process.env.MEMORY_ID = 'mem-1';
process.env.GUARDRAIL_ID = 'gr-1';
process.env.GUARDRAIL_VERSION = '3';

import { handler } from '../../src/handlers/memory-kernel';

const task = { task_id: 'TASK01', user_id: 'user-1', repo: 'org/repo' };
const used = { pack_id: 'pk_TASK01', load_status: 'ok', members: [{ ref: 'ep_A@1', label: 'M1 episode' }] };
const pack = { repo_knowledge: [], past_episodes: ['[ep_A@1 · M1 episode] Run make test.'] };

beforeEach(() => {
  jest.clearAllMocks();
  mockDdbSend.mockResolvedValue({ Item: task });
});

describe('memory kernel handler — load', () => {
  test('reads the run\'s own task record, then loads its pack', async () => {
    mockLoadMemoryPack.mockResolvedValueOnce({ memoryContext: pack, memoryUsed: used, manifest: {} });

    const result = await handler({ op: 'load', task_id: 'TASK01' });

    expect(mockDdbSend).toHaveBeenCalledWith({
      _type: 'Get', input: { TableName: 'Tasks', Key: { task_id: 'TASK01' }, ConsistentRead: true },
    });
    expect(mockLoadMemoryPack).toHaveBeenCalledWith(task, { memoryId: 'mem-1', screen: expect.any(Function) });
    expect(result).toEqual({ memory_context: pack, memory_used: used });
  });

  test('omits memory_context when nothing is served', async () => {
    mockLoadMemoryPack.mockResolvedValueOnce({ memoryUsed: { ...used, members: [] }, manifest: {} });

    const result = await handler({ op: 'load', task_id: 'TASK01' });

    expect(result).toEqual({ memory_used: { ...used, members: [] } });
  });

  test.each([
    ['an unknown operation', { op: 'revoke', task_id: 'TASK01' }],
    ['a task id that is not a plain id', { op: 'load', task_id: 'TASK01#REC#x' }],
    ['no task id', { op: 'load' }],
  ])('refuses %s without touching the ledger', async (_name, event) => {
    await expect(handler(event as any)).rejects.toThrow('unsupported request');
    expect(mockDdbSend).not.toHaveBeenCalled();
    expect(mockLoadMemoryPack).not.toHaveBeenCalled();
  });

  test('fails when the task does not exist (the caller then runs without memory)', async () => {
    mockDdbSend.mockResolvedValueOnce({});

    await expect(handler({ op: 'load', task_id: 'TASK01' })).rejects.toThrow('not found');
    expect(mockLoadMemoryPack).not.toHaveBeenCalled();
  });
});

describe('memory kernel handler — write', () => {
  test('reads the run\'s own task record, then writes what it proposed with the same screen', async () => {
    const outcome = { status: 'written', record_ref: 'ep_TASK01@1', record_status: 'active', indexed: true };
    mockWriteRunMemory.mockResolvedValueOnce(outcome);

    const result = await handler({ op: 'write', task_id: 'TASK01' });

    expect(mockDdbSend).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ Key: { task_id: 'TASK01' }, ConsistentRead: true }),
    }));
    expect(mockWriteRunMemory).toHaveBeenCalledWith(task, { memoryId: 'mem-1', screen: expect.any(Function) });
    expect(mockLoadMemoryPack).not.toHaveBeenCalled();
    expect(result).toEqual(outcome);
  });

  test('propagates a ledger failure (the caller logs it; the run is already final)', async () => {
    mockWriteRunMemory.mockRejectedValueOnce(new Error('DynamoDB unavailable'));

    await expect(handler({ op: 'write', task_id: 'TASK01' })).rejects.toThrow('DynamoDB unavailable');
  });
});

describe('memory kernel handler — pack screening', () => {
  async function screener(): Promise<(text: string) => Promise<string>> {
    mockLoadMemoryPack.mockResolvedValueOnce({ memoryUsed: used, manifest: {} });
    await handler({ op: 'load', task_id: 'TASK01' });
    return mockLoadMemoryPack.mock.calls[0][1].screen;
  }

  test('screens with the prompt-attack Guardrail and maps its verdict', async () => {
    const screen = await screener();

    mockBedrockSend.mockResolvedValueOnce({ action: 'NONE' });
    await expect(screen('pack text')).resolves.toBe('passed');
    expect(mockBedrockSend).toHaveBeenLastCalledWith({
      _type: 'ApplyGuardrail',
      input: {
        guardrailIdentifier: 'gr-1', guardrailVersion: '3', source: 'INPUT', content: [{ text: { text: 'pack text' } }],
      },
    });

    mockBedrockSend.mockResolvedValueOnce({ action: 'GUARDRAIL_INTERVENED' });
    await expect(screen('pack text')).resolves.toBe('blocked');
  });

  test('throws when the Guardrail is unavailable (the loader then serves no memory)', async () => {
    const screen = await screener();
    mockBedrockSend.mockRejectedValueOnce(new Error('throttled'));

    await expect(screen('pack text')).rejects.toThrow('throttled');
  });

  test('fails closed when no Guardrail is configured (the loader then serves no memory)', async () => {
    await jest.isolateModulesAsync(async () => {
      delete process.env.GUARDRAIL_ID;
      try {
        const isolated = await import('../../src/handlers/memory-kernel');
        mockLoadMemoryPack.mockResolvedValueOnce({ memoryUsed: used, manifest: {} });
        await isolated.handler({ op: 'load', task_id: 'TASK01' });
        const screen = mockLoadMemoryPack.mock.calls[0][1].screen;

        await expect(screen('pack text')).rejects.toThrow('no Guardrail configured');
        expect(mockBedrockSend).not.toHaveBeenCalled();
      } finally {
        process.env.GUARDRAIL_ID = 'gr-1';
      }
    });
  });
});
