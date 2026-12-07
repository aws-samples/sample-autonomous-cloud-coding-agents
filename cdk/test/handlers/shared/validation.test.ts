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

import { createAttachmentRecord } from '../../../src/handlers/shared/types';
import {
  boundRepoLimit,
  computeTtlEpoch,
  decodePaginationToken,
  encodePaginationToken,
  hasTaskSpec,
  isAllowedMimeType,
  isValidFilename,
  isValidIdempotencyKey,
  isValidRepo,
  isValidTaskDescriptionLength,
  isValidUlid,
  isValidWebhookName,
  MAX_ATTACHMENTS_PER_TASK,
  MAX_TASK_DESCRIPTION_LENGTH,
  parseBody,
  parseLimit,
  parseStatusFilter,
  EXTENSION_TO_MIME,
  MIME_TO_EXTENSION,
  SUPPORTED_ATTACHMENT_EXTENSIONS_LABEL,
  validateAttachments,
  validateMagicBytes,
  validateMaxBudgetUsd,
  validateMaxTurns,
  validatePrNumber,
} from '../../../src/handlers/shared/validation';
import { isValidWorkflowRef } from '../../../src/handlers/shared/workflows';

describe('parseBody', () => {
  test('parses valid JSON', () => {
    expect(parseBody('{"key":"value"}')).toEqual({ key: 'value' });
  });

  test('returns null for null body', () => {
    expect(parseBody(null)).toBeNull();
  });

  test('returns null for invalid JSON', () => {
    expect(parseBody('not json')).toBeNull();
  });

  test('returns null for empty string', () => {
    expect(parseBody('')).toBeNull();
  });
});

describe('isValidRepo', () => {
  test('accepts valid owner/repo format', () => {
    expect(isValidRepo('org/myapp')).toBe(true);
    expect(isValidRepo('my-org/my-repo')).toBe(true);
    expect(isValidRepo('user123/repo.js')).toBe(true);
    expect(isValidRepo('org/repo_name')).toBe(true);
  });

  test('rejects invalid formats', () => {
    expect(isValidRepo('')).toBe(false);
    expect(isValidRepo('noslash')).toBe(false);
    expect(isValidRepo('too/many/slashes')).toBe(false);
    expect(isValidRepo('/leading-slash')).toBe(false);
    expect(isValidRepo('trailing-slash/')).toBe(false);
    expect(isValidRepo('has spaces/repo')).toBe(false);
  });

  test('rejects pure-dot path segments while keeping dotted names', () => {
    // `owner/..` is a path token, not a repo name — the char class allows
    // dots so the multi-slash rule alone never caught the single-segment
    // traversal shapes. Dotted REAL names (next.js) must keep working.
    expect(isValidRepo('owner/..')).toBe(false);
    expect(isValidRepo('owner/.')).toBe(false);
    expect(isValidRepo('../repo')).toBe(false);
    expect(isValidRepo('./repo')).toBe(false);
    expect(isValidRepo('vercel/next.js')).toBe(true);
    expect(isValidRepo('owner/.github')).toBe(true);
    expect(isValidRepo('owner/repo.')).toBe(true);
  });
});

describe('hasTaskSpec', () => {
  // The coding/new-task-v1 contract: one_of issue_number / task_description.
  const CODING = { oneOf: ['issue_number', 'task_description'] } as const;
  // The pr_* contract: all_of pr_number.
  const PR = { allOf: ['pr_number'] } as const;

  test('returns true when issue_number satisfies one_of', () => {
    expect(hasTaskSpec({ repo: 'org/repo', issue_number: 42 }, CODING)).toBe(true);
  });

  test('returns true when task_description satisfies one_of', () => {
    expect(hasTaskSpec({ repo: 'org/repo', task_description: 'Fix the bug' }, CODING)).toBe(true);
  });

  test('returns true when both are provided', () => {
    expect(hasTaskSpec({ repo: 'org/repo', issue_number: 1, task_description: 'Fix it' }, CODING)).toBe(true);
  });

  test('returns false when neither one_of input is provided', () => {
    expect(hasTaskSpec({ repo: 'org/repo' }, CODING)).toBe(false);
  });

  test('returns false when task_description is empty/whitespace', () => {
    expect(hasTaskSpec({ repo: 'org/repo', task_description: '  ' }, CODING)).toBe(false);
  });

  test('returns true for a pr workflow when pr_number satisfies all_of', () => {
    expect(hasTaskSpec({ repo: 'org/repo', pr_number: 42 }, PR)).toBe(true);
  });

  test('returns false for a pr workflow without pr_number', () => {
    expect(hasTaskSpec({ repo: 'org/repo' }, PR)).toBe(false);
  });

  test('returns true when the workflow declares no input contract', () => {
    expect(hasTaskSpec({ repo: 'org/repo' }, {})).toBe(true);
  });
});

describe('isValidIdempotencyKey', () => {
  test('accepts valid keys', () => {
    expect(isValidIdempotencyKey('abc-123')).toBe(true);
    expect(isValidIdempotencyKey('key_with_underscores')).toBe(true);
    expect(isValidIdempotencyKey('a')).toBe(true);
  });

  test('rejects keys longer than 128 chars', () => {
    expect(isValidIdempotencyKey('a'.repeat(129))).toBe(false);
  });

  test('accepts key of exactly 128 chars', () => {
    expect(isValidIdempotencyKey('a'.repeat(128))).toBe(true);
  });

  test('rejects keys with special characters', () => {
    expect(isValidIdempotencyKey('key with spaces')).toBe(false);
    expect(isValidIdempotencyKey('key/slash')).toBe(false);
    expect(isValidIdempotencyKey('')).toBe(false);
  });
});

describe('parseStatusFilter', () => {
  test('parses single valid status', () => {
    expect(parseStatusFilter('RUNNING')).toEqual(['RUNNING']);
  });

  test('parses comma-separated statuses', () => {
    expect(parseStatusFilter('RUNNING,HYDRATING')).toEqual(['RUNNING', 'HYDRATING']);
  });

  test('trims whitespace', () => {
    expect(parseStatusFilter(' RUNNING , HYDRATING ')).toEqual(['RUNNING', 'HYDRATING']);
  });

  test('returns null for undefined', () => {
    expect(parseStatusFilter(undefined)).toBeNull();
  });

  test('returns null for empty string', () => {
    expect(parseStatusFilter('')).toBeNull();
  });

  test('returns null if any status is invalid', () => {
    expect(parseStatusFilter('RUNNING,INVALID')).toBeNull();
    expect(parseStatusFilter('NOT_A_STATUS')).toBeNull();
  });
});

describe('parseLimit', () => {
  test('returns default when param is undefined', () => {
    expect(parseLimit(undefined, 20, 100)).toBe(20);
  });

  test('parses valid limit', () => {
    expect(parseLimit('50', 20, 100)).toBe(50);
  });

  test('clamps to max', () => {
    expect(parseLimit('200', 20, 100)).toBe(100);
  });

  test('returns default for invalid number', () => {
    expect(parseLimit('abc', 20, 100)).toBe(20);
  });

  test('returns default for zero', () => {
    expect(parseLimit('0', 20, 100)).toBe(20);
  });

  test('returns default for negative', () => {
    expect(parseLimit('-5', 20, 100)).toBe(20);
  });
});

describe('isValidWebhookName', () => {
  test('accepts valid names', () => {
    expect(isValidWebhookName('my-webhook')).toBe(true);
    expect(isValidWebhookName('GitHub Actions CI')).toBe(true);
    expect(isValidWebhookName('webhook_1')).toBe(true);
    expect(isValidWebhookName('AB')).toBe(true);
    expect(isValidWebhookName('x')).toBe(true);
  });

  test('rejects empty string', () => {
    expect(isValidWebhookName('')).toBe(false);
  });

  test('rejects names starting with special char', () => {
    expect(isValidWebhookName('-webhook')).toBe(false);
    expect(isValidWebhookName(' webhook')).toBe(false);
  });

  test('rejects names ending with special char', () => {
    expect(isValidWebhookName('webhook-')).toBe(false);
    expect(isValidWebhookName('webhook ')).toBe(false);
  });

  test('rejects names longer than 64 characters', () => {
    expect(isValidWebhookName('a' + 'b'.repeat(63))).toBe(true); // 64 chars OK
    expect(isValidWebhookName('a' + 'b'.repeat(64))).toBe(false); // 65 chars too long
  });

  test('rejects names with invalid characters', () => {
    expect(isValidWebhookName('web@hook')).toBe(false);
    expect(isValidWebhookName('web/hook')).toBe(false);
    expect(isValidWebhookName('web.hook')).toBe(false);
  });

  test('rejects a name that is not a string', () => {
    // The name comes from a parsed JSON body. Each of these reads as a valid
    // name once converted to a string, which the pattern test does on its own.
    expect(isValidWebhookName(42)).toBe(false);
    expect(isValidWebhookName(true)).toBe(false);
    expect(isValidWebhookName(['a'])).toBe(false);
  });
});

describe('isValidTaskDescriptionLength', () => {
  test('accepts descriptions within the limit', () => {
    expect(isValidTaskDescriptionLength('Fix the bug')).toBe(true);
    expect(isValidTaskDescriptionLength('a'.repeat(MAX_TASK_DESCRIPTION_LENGTH))).toBe(true);
  });

  test('rejects descriptions exceeding the limit', () => {
    expect(isValidTaskDescriptionLength('a'.repeat(MAX_TASK_DESCRIPTION_LENGTH + 1))).toBe(false);
  });

  test('accepts empty string', () => {
    expect(isValidTaskDescriptionLength('')).toBe(true);
  });
});

describe('computeTtlEpoch', () => {
  test('returns epoch seconds in the future', () => {
    const now = Math.floor(Date.now() / 1000);
    const ttl = computeTtlEpoch(90);
    expect(ttl).toBeGreaterThan(now);
    expect(ttl).toBeLessThanOrEqual(now + 90 * 86400 + 1);
  });

  test('adds correct number of seconds for given days', () => {
    const before = Math.floor(Date.now() / 1000);
    const ttl = computeTtlEpoch(30);
    const after = Math.floor(Date.now() / 1000);
    expect(ttl).toBeGreaterThanOrEqual(before + 30 * 86400);
    expect(ttl).toBeLessThanOrEqual(after + 30 * 86400);
  });

  test('returns current epoch for 0 days', () => {
    const now = Math.floor(Date.now() / 1000);
    const ttl = computeTtlEpoch(0);
    expect(ttl).toBeGreaterThanOrEqual(now);
    expect(ttl).toBeLessThanOrEqual(now + 1);
  });
});

describe('validateMaxTurns', () => {
  test('returns undefined when value is undefined', () => {
    expect(validateMaxTurns(undefined)).toBeUndefined();
  });

  test('returns undefined when value is null', () => {
    expect(validateMaxTurns(null)).toBeUndefined();
  });

  test('returns the value for valid integers in range', () => {
    expect(validateMaxTurns(1)).toBe(1);
    expect(validateMaxTurns(50)).toBe(50);
    expect(validateMaxTurns(100)).toBe(100);
    expect(validateMaxTurns(500)).toBe(500);
  });

  test('returns null for values below minimum', () => {
    expect(validateMaxTurns(0)).toBeNull();
    expect(validateMaxTurns(-1)).toBeNull();
  });

  test('returns null for values above maximum', () => {
    expect(validateMaxTurns(501)).toBeNull();
    expect(validateMaxTurns(1000)).toBeNull();
  });

  test('returns null for non-integer numbers', () => {
    expect(validateMaxTurns(1.5)).toBeNull();
    expect(validateMaxTurns(99.9)).toBeNull();
  });

  test('returns null for non-number types', () => {
    expect(validateMaxTurns('100')).toBeNull();
    expect(validateMaxTurns(true)).toBeNull();
    expect(validateMaxTurns({})).toBeNull();
    expect(validateMaxTurns([])).toBeNull();
  });
});

describe('validateMaxBudgetUsd', () => {
  test('returns undefined when value is absent', () => {
    expect(validateMaxBudgetUsd(undefined)).toBeUndefined();
    expect(validateMaxBudgetUsd(null)).toBeUndefined();
  });

  test('returns the value for valid numbers in range', () => {
    expect(validateMaxBudgetUsd(0.01)).toBe(0.01);
    expect(validateMaxBudgetUsd(5)).toBe(5);
    expect(validateMaxBudgetUsd(100)).toBe(100);
  });

  test('returns null for out-of-range values', () => {
    expect(validateMaxBudgetUsd(0)).toBeNull();
    expect(validateMaxBudgetUsd(-1)).toBeNull();
    expect(validateMaxBudgetUsd(100.01)).toBeNull();
  });

  test('returns null for NaN and Infinity (typeof number, but not finite)', () => {
    expect(validateMaxBudgetUsd(NaN)).toBeNull();
    expect(validateMaxBudgetUsd(Infinity)).toBeNull();
    expect(validateMaxBudgetUsd(-Infinity)).toBeNull();
  });

  test('returns null for non-number types', () => {
    expect(validateMaxBudgetUsd('5')).toBeNull();
    expect(validateMaxBudgetUsd(true)).toBeNull();
    expect(validateMaxBudgetUsd({})).toBeNull();
  });
});

describe('boundRepoLimit', () => {
  const warn = jest.fn();
  // The turn limit has a platform default, the budget has none.
  const NOT_SET = {
    max_turns: 'max_turns is not a positive number; the platform default applies',
    max_budget_usd: 'max_budget_usd is not a positive number; no budget cap applies unless the task sets its own max_budget_usd',
  };

  test.each([
    ['max_turns', 0, '0'],
    ['max_turns', -1, '-1'],
    ['max_turns', NaN, 'NaN'],
    ['max_turns', 0.5, '0.5'],
    ['max_budget_usd', 0, '0'],
    ['max_budget_usd', -5, '-5'],
  ] as const)('%s %p counts as not set', (column, value, text) => {
    expect(boundRepoLimit(column, value, { warn })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(NOT_SET[column], { original: text, original_type: 'number' });
  });

  // The warning names what the row holds, not the NaN it reads as: the type, and the
  // text cut to 32 characters. A list or a map is written as JSON.
  test.each<['max_turns' | 'max_budget_usd', unknown, string, string]>([
    ['max_turns', '0', 'string', '0'],
    ['max_turns', 'fifty', 'string', 'fifty'],
    ['max_turns', true, 'boolean', 'true'],
    ['max_turns', [7], 'array', '[7]'],
    ['max_budget_usd', null, 'null', 'null'],
    ['max_budget_usd', 'five', 'string', 'five'],
    ['max_budget_usd', { N: '5' }, 'object', '{"N":"5"}'],
    ['max_budget_usd', -(2n ** 53n), 'bigint', '-9007199254740992'],
    ['max_budget_usd', [2n ** 53n], 'array', '["9007199254740992"]'],
    ['max_budget_usd', 'x'.repeat(33), 'string', 'x'.repeat(32)],
    ['max_budget_usd', { note: 'y'.repeat(40) }, 'object', `{"note":"${'y'.repeat(23)}`],
  ])('%s %p counts as not set and is logged as the %s %p', (column, stored, type, text) => {
    expect(boundRepoLimit(column, stored, { warn })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(NOT_SET[column], { original: text, original_type: type });
  });

  test.each([
    ['max_turns', 1000, 500, 1, 500],
    ['max_turns', 2.9, 2, 1, 500],
    ['max_budget_usd', 0.001, 0.01, 0.01, 100],
    ['max_budget_usd', 250, 100, 0.01, 100],
  ] as const)('%s %p is held to %p', (column, value, clamped, min, max) => {
    expect(boundRepoLimit(column, value, { warn })).toBe(clamped);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(`${column} clamped to safe range`, { original: value, clamped, min, max });
  });

  test.each<['max_turns' | 'max_budget_usd', unknown]>([
    ['max_turns', 50],
    ['max_turns', undefined],
    ['max_budget_usd', 5],
  ])('%s %p passes unchanged, without a warning', (column, value) => {
    expect(boundRepoLimit(column, value, { warn })).toBe(value);
    expect(warn).not.toHaveBeenCalled();
  });

  // 2 ** 53 is the first number the DynamoDB client returns as a bigint.
  test.each<['max_turns' | 'max_budget_usd', unknown, number, number]>([
    ['max_turns', '50', 50, 50],
    ['max_turns', '100000', 100000, 500],
    ['max_turns', 2n ** 53n, 2 ** 53, 500],
    ['max_budget_usd', '5', 5, 5],
    ['max_budget_usd', 2n ** 53n, 2 ** 53, 100],
  ])('%s %p is bounded as the number %p: %p', (column, stored, value, bounded) => {
    const forTheNumber = jest.fn();
    expect(boundRepoLimit(column, stored, { warn })).toBe(bounded);
    expect(boundRepoLimit(column, value, { warn: forTheNumber })).toBe(bounded);
    // The clamp warning names the number: the logger cannot serialize a bigint.
    expect(warn.mock.calls).toEqual(forTheNumber.mock.calls);
  });
});

describe('pagination token encode/decode', () => {
  test('encode and decode are inverse operations', () => {
    const key = { task_id: { S: 'abc' }, user_id: { S: 'user1' } };
    const token = encodePaginationToken(key);
    expect(token).not.toBeNull();
    const decoded = decodePaginationToken(token!);
    expect(decoded).toEqual(key);
  });

  test('encode returns null for undefined', () => {
    expect(encodePaginationToken(undefined)).toBeNull();
  });

  test('decode returns undefined for undefined', () => {
    expect(decodePaginationToken(undefined)).toBeUndefined();
  });

  test('decode returns null for a token that is no cursor', () => {
    // null and not undefined: a caller has to tell a damaged token from no token.
    expect(decodePaginationToken('not-valid-base64!!!')).toBeNull();
    // A real token that lost its end.
    expect(decodePaginationToken('eyJ0YXNrX2lkIjoiMDFL')).toBeNull();
    // JSON, but no object: DynamoDB takes nothing else for a start key.
    for (const json of ['1', '"a"', '[1]', 'null']) {
      expect(decodePaginationToken(Buffer.from(json).toString('base64'))).toBeNull();
    }
  });
});

describe('isValidWorkflowRef', () => {
  test('returns true for valid workflow refs', () => {
    expect(isValidWorkflowRef('coding/new-task-v1')).toBe(true);
    expect(isValidWorkflowRef('coding/pr-iteration-v1')).toBe(true);
    expect(isValidWorkflowRef('default/agent-v1')).toBe(true);
  });

  test('returns true for a ref with a version constraint', () => {
    expect(isValidWorkflowRef('coding/new-task-v1@1.2.0')).toBe(true);
  });

  test('returns true for undefined/null (resolution fallback)', () => {
    expect(isValidWorkflowRef(undefined)).toBe(true);
    expect(isValidWorkflowRef(null)).toBe(true);
  });

  test('returns false for syntactically invalid refs', () => {
    expect(isValidWorkflowRef('new_task')).toBe(false); // no domain/name-vN shape
    expect(isValidWorkflowRef('coding/new-task')).toBe(false); // missing -vN
    expect(isValidWorkflowRef('')).toBe(false);
    expect(isValidWorkflowRef(42)).toBe(false);
    expect(isValidWorkflowRef(true)).toBe(false);
  });
});

describe('isValidUlid', () => {
  test('accepts a canonical 26-char Crockford Base32 ULID', () => {
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(true);
  });

  test('accepts ULIDs containing every allowed character', () => {
    // timestamp-only characters 0-9 and a spread of allowed letters
    expect(isValidUlid('0123456789ABCDEFGHJKMNPQRS')).toBe(true);
    expect(isValidUlid('TVWXYZ0123456789ABCDEFGHJK')).toBe(true);
  });

  test('accepts lowercase input (case-insensitive)', () => {
    expect(isValidUlid('01arz3ndektsv4rrffq69g5fav')).toBe(true);
  });

  test('rejects wrong length', () => {
    expect(isValidUlid('')).toBe(false);
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FA')).toBe(false); // 25
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAVX')).toBe(false); // 27
  });

  test('rejects Crockford-excluded letters I, L, O, U', () => {
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAI')).toBe(false);
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAL')).toBe(false);
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAO')).toBe(false);
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5FAU')).toBe(false);
  });

  test('rejects non-Base32 punctuation', () => {
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5F!V')).toBe(false);
    expect(isValidUlid('01ARZ3NDEKTSV4RRFFQ69G5F-V')).toBe(false);
  });

  test('rejects non-string input', () => {
    expect(isValidUlid(42 as any)).toBe(false);

    expect(isValidUlid(null as any)).toBe(false);

    expect(isValidUlid(undefined as any)).toBe(false);
  });
});

describe('validatePrNumber', () => {
  test('returns the number for valid positive integers', () => {
    expect(validatePrNumber(1)).toBe(1);
    expect(validatePrNumber(42)).toBe(42);
    expect(validatePrNumber(999)).toBe(999);
  });

  test('returns undefined for absent values', () => {
    expect(validatePrNumber(undefined)).toBeUndefined();
    expect(validatePrNumber(null)).toBeUndefined();
  });

  test('returns null for invalid values', () => {
    expect(validatePrNumber(0)).toBeNull();
    expect(validatePrNumber(-1)).toBeNull();
    expect(validatePrNumber(1.5)).toBeNull();
    expect(validatePrNumber('42')).toBeNull();
    expect(validatePrNumber(true)).toBeNull();
  });
});

describe('validateAttachments', () => {
  // Helper: minimal valid PNG (1x1 pixel)
  const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52]);
  const pngBase64 = PNG_HEADER.toString('base64');

  // Helper: valid JSON content
  const jsonContent = Buffer.from('{"key": "value"}');
  const jsonBase64 = jsonContent.toString('base64');

  test('full-buffer-validates an inline attachment whose type was DETECTED, not declared', () => {
    // The magic-bytes check used to be gated on a DECLARED content_type, leaving
    // the detected path unchecked — the weaker of the two, since a detected type is
    // only a guess from an 8 KB prefix scan. So ~8 KB of clean ASCII followed by
    // binary was guessed `text/plain` and admitted, laundering non-text bytes past
    // the very check that was hardened to catch them.
    const launder = Buffer.concat([
      Buffer.from('A'.repeat(8192)),
      Buffer.from([0x00, 0xFF, 0xFE, 0x00]),
    ]);
    const result = validateAttachments([{ type: 'file', data: launder.toString('base64') }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('does not match declared type');
  });

  test('still admits inline content whose DETECTED type is genuinely correct', () => {
    // The guard above must not cost the detection path its purpose: a real PNG and
    // real JSON with no declared content_type still resolve and pass. Otherwise the
    // fix trades a laundering hole for spurious rejections of valid uploads.
    const detectedPng = validateAttachments([{ type: 'image', data: pngBase64 }]);
    expect(detectedPng.valid).toBe(true);
    const detectedJson = validateAttachments([{ type: 'file', data: jsonBase64 }]);
    expect(detectedJson.valid).toBe(true);
  });

  test('returns valid with empty parsed array for undefined input', () => {
    const result = validateAttachments(undefined);
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.parsed).toEqual([]);
  });

  test('returns valid with empty parsed array for empty array', () => {
    const result = validateAttachments([]);
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.parsed).toEqual([]);
  });

  test('rejects more than MAX_ATTACHMENTS_PER_TASK', () => {
    const tooMany = Array.from({ length: MAX_ATTACHMENTS_PER_TASK + 1 }, () => ({
      type: 'image', data: pngBase64, content_type: 'image/png', filename: 'img.png',
    }));
    const result = validateAttachments(tooMany);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('Maximum');
  });

  test('validates a valid inline image attachment', () => {
    const result = validateAttachments([{
      type: 'image', data: pngBase64, content_type: 'image/png', filename: 'screenshot.png',
    }]);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.parsed).toHaveLength(1);
      expect(result.parsed[0].delivery).toBe('inline');
      expect(result.parsed[0].filename).toBe('screenshot.png');
    }
  });

  test('validates a valid inline file attachment', () => {
    const result = validateAttachments([{
      type: 'file', data: jsonBase64, content_type: 'application/json', filename: 'data.json',
    }]);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.parsed).toHaveLength(1);
      expect(result.parsed[0].delivery).toBe('inline');
      expect(result.parsed[0].type).toBe('file');
    }
  });

  test('validates a valid URL attachment', () => {
    const result = validateAttachments([{
      type: 'url', url: 'https://example.com/image.png', content_type: 'image/png', filename: 'remote.png',
    }]);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.parsed).toHaveLength(1);
      expect(result.parsed[0].delivery).toBe('url_fetch');
    }
  });

  test('validates a valid presigned upload attachment', () => {
    const result = validateAttachments([{
      type: 'image', content_type: 'image/png', filename: 'big.png', expected_size_bytes: 2_000_000,
    }]);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.parsed).toHaveLength(1);
      expect(result.parsed[0].delivery).toBe('presigned');
    }
  });

  test('rejects invalid type', () => {
    const result = validateAttachments([{ type: 'video', data: 'abc' }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('type');
  });

  test('rejects url type without url field', () => {
    const result = validateAttachments([{ type: 'url', content_type: 'image/png', filename: 'x.png' }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('url required');
  });

  test('rejects non-HTTPS URL', () => {
    const result = validateAttachments([{
      type: 'url', url: 'http://example.com/img.png', content_type: 'image/png', filename: 'x.png',
    }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('HTTPS');
  });

  test('rejects data + url together', () => {
    const result = validateAttachments([{
      type: 'image',
      data: pngBase64,
      url: 'https://example.com/x.png',
      content_type: 'image/png',
      filename: 'x.png',
    }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('not both');
  });

  test('rejects attachments that are not a list', () => {
    // One attachment object where a list is expected counted as no attachments:
    // the task was created without it and nothing told the client.
    const result = validateAttachments({ type: 'file', filename: 'log.txt', data: 'aGVsbG8=' } as never);
    expect(result).toEqual({ valid: false, error: 'attachments must be an array' });
  });

  test('takes attachments of null for none', () => {
    expect(validateAttachments(null as never)).toEqual({ valid: true, parsed: [] });
  });

  test('rejects an entry that is null', () => {
    expect(validateAttachments([null])).toEqual({
      valid: false,
      error: "attachments[0].type must be 'image', 'file', or 'url'",
    });
  });

  test.each([
    ['image', 'image/png'],
    ['file', 'text/plain'],
  ])('rejects a url on an attachment of type %s', (type, contentType) => {
    // Only type 'url' is fetched. The entry passed for a presigned upload that
    // declares no size, and the task then waited for an upload nobody would make.
    const result = validateAttachments([{ type, url: 'https://example.com/shot.png', content_type: contentType }]);
    expect(result).toEqual({ valid: false, error: "attachments[0]: url is only allowed for type 'url'" });
  });

  test('rejects data that is not a string', () => {
    // Took the same way: no decoded data, and no declared size asked for.
    const result = validateAttachments([{ type: 'file', data: 123, content_type: 'text/plain' }]);
    expect(result).toEqual({ valid: false, error: 'attachments[0]: data must be a base64 string' });
  });

  test('rejects inline data exceeding 500 KB', () => {
    const bigData = Buffer.alloc(501 * 1024).fill(0x50); // starts with P (text-ish)
    const result = validateAttachments([{
      type: 'file', data: bigData.toString('base64'), content_type: 'text/plain', filename: 'big.txt',
    }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('500 KB');
  });

  /** Inline PNG attachments of exactly these sizes in bytes. */
  function inlinePngs(sizes: number[]): unknown[] {
    return sizes.map((size, i) => ({
      type: 'image',
      content_type: 'image/png',
      filename: `shot${i}.png`,
      data: Buffer.concat([PNG_HEADER, Buffer.alloc(size - PNG_HEADER.length)]).toString('base64'),
    }));
  }

  // Both sides of the two limits on inline data, 500 KB per attachment and 3 MB per request:
  // `bgagent submit` sends files inline up to exactly these sizes. Six attachments of 500 KB
  // and one of 72 KB are 3 MB.
  test.each<[string, number[], string | undefined]>([
    ['takes one attachment of exactly 500 KB', [500 * 1024], undefined],
    ['refuses one attachment of 500 KB and one byte', [500 * 1024 + 1],
      'attachments[0]: inline data exceeds 500 KB limit. Use presigned upload for larger files.'],
    ['takes attachments of exactly 3 MB together', [...Array<number>(6).fill(500 * 1024), 72 * 1024], undefined],
    ['refuses attachments of 3 MB and one byte together', [...Array<number>(6).fill(500 * 1024), 72 * 1024 + 1],
      'Total inline attachment size exceeds 3 MB limit. Use presigned upload for larger files.'],
  ])('inline data: %s', (_what, sizes, error) => {
    const result = validateAttachments(inlinePngs(sizes));
    // Only the error is compared: the result of a taken request carries the data, megabytes of base64.
    expect(result.valid ? undefined : result.error).toBe(error);
  });

  test('rejects presigned upload without expected_size_bytes', () => {
    const result = validateAttachments([{
      type: 'image', content_type: 'image/png', filename: 'big.png',
    }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('expected_size_bytes');
  });

  test('rejects presigned upload exceeding 10 MB', () => {
    const result = validateAttachments([{
      type: 'image',
      content_type: 'image/png',
      filename: 'huge.png',
      expected_size_bytes: 11 * 1024 * 1024,
    }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('10 MB');
  });

  test('rejects disallowed MIME type for image', () => {
    const result = validateAttachments([{
      type: 'image', data: pngBase64, content_type: 'image/svg+xml', filename: 'icon.svg',
    }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('not allowed');
  });

  test('rejects magic bytes mismatch (PNG header with JPEG declared type)', () => {
    const result = validateAttachments([{
      type: 'image', data: pngBase64, content_type: 'image/jpeg', filename: 'fake.jpg',
    }]);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toContain('does not match');
  });

  test('generates filename when not provided', () => {
    const result = validateAttachments([{
      type: 'file', data: jsonBase64, content_type: 'application/json',
    }]);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.parsed[0].filename).toBe('attachment_0.json');
    }
  });
});

describe('isValidFilename', () => {
  test('accepts valid filenames', () => {
    expect(isValidFilename('screenshot.png')).toBe(true);
    expect(isValidFilename('my-file_v2.txt')).toBe(true);
    expect(isValidFilename('a')).toBe(true);
    expect(isValidFilename('a1')).toBe(true);
  });

  test('rejects path traversal', () => {
    expect(isValidFilename('../etc/passwd')).toBe(false);
    expect(isValidFilename('foo/bar.txt')).toBe(false);
    expect(isValidFilename('foo\\bar.txt')).toBe(false);
  });

  test('rejects dotfiles and dash-prefix', () => {
    expect(isValidFilename('.hidden')).toBe(false);
    expect(isValidFilename('-flag')).toBe(false);
  });

  test('rejects null bytes', () => {
    expect(isValidFilename('file\x00.txt')).toBe(false);
  });

  test('rejects empty and too-long filenames', () => {
    expect(isValidFilename('')).toBe(false);
    expect(isValidFilename('a'.repeat(256))).toBe(false);
  });
});

describe('validateMagicBytes', () => {
  test('validates PNG magic bytes', () => {
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]);
    expect(validateMagicBytes(png, 'image/png')).toBe(true);
  });

  test('validates JPEG magic bytes', () => {
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00]);
    expect(validateMagicBytes(jpeg, 'image/jpeg')).toBe(true);
  });

  test('validates text content', () => {
    const text = Buffer.from('Hello, world!');
    expect(validateMagicBytes(text, 'text/plain')).toBe(true);
  });

  test('rejects text with null bytes', () => {
    const binary = Buffer.from([0x48, 0x65, 0x00, 0x6C]);
    expect(validateMagicBytes(binary, 'text/plain')).toBe(false);
  });

  test('rejects a text type whose bytes are not decodable UTF-8', () => {
    // 0xC3 starts a 2-byte sequence but 0x28 is not a valid continuation byte, and
    // 0xFF never appears in UTF-8 at all. Neither carries a NUL, so the null-byte
    // scan below would pass them — only the decode catches this.
    expect(validateMagicBytes(Buffer.from([0x48, 0xC3, 0x28]), 'text/plain')).toBe(false);
    expect(validateMagicBytes(Buffer.from([0xFF, 0xFE, 0x41]), 'application/json')).toBe(false);
    // A lone continuation byte is equally undecodable, and 0xC3 0x28 must fail for
    // a non-text-prefixed type too, not only for text/plain.
    expect(validateMagicBytes(Buffer.from([0xff, 0xfe, 0x80, 0x81]), 'text/plain')).toBe(false);
    expect(validateMagicBytes(Buffer.from([0xc3, 0x28]), 'application/json')).toBe(false);
  });

  test('does not false-reject a multi-byte char that straddles the old 8 KB cutoff', () => {
    // 8191 ASCII bytes + a 3-byte char crossing what used to be the 8192-byte
    // cutoff. Decoding the whole buffer sees the complete character, so it must
    // pass; a prefix-only decode would have cut it in half and rejected it.
    const buf = Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from('本', 'utf-8')]);
    expect(validateMagicBytes(buf, 'text/plain')).toBe(true);
  });

  test('a long ASCII preamble does not launder trailing binary', () => {
    // The check used to look at only the first 8 KB, so a benign preamble longer
    // than that let arbitrary bytes through behind it. Validate the whole buffer.
    const payload = Buffer.concat([
      Buffer.from('A'.repeat(9000)),
      Buffer.from([0xC3, 0x28]),
    ]);
    expect(validateMagicBytes(payload, 'text/plain')).toBe(false);
  });

  test('accepts multi-byte UTF-8 text (not just ASCII)', () => {
    // The decode must not reject legitimate non-ASCII text, in either a text/* or
    // an application/json content type.
    expect(validateMagicBytes(Buffer.from('héllo — 世界 🎉', 'utf8'), 'text/plain')).toBe(true);
    expect(validateMagicBytes(Buffer.from('café — 日本語 ✅', 'utf-8'), 'text/markdown')).toBe(true);
  });

  test('rejects mismatched signatures', () => {
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]);
    expect(validateMagicBytes(jpeg, 'image/png')).toBe(false);
  });
});

describe('isAllowedMimeType', () => {
  test('allows valid image types', () => {
    expect(isAllowedMimeType('image/png', 'image')).toBe(true);
    expect(isAllowedMimeType('image/jpeg', 'image')).toBe(true);
  });

  test('rejects GIF and WebP image types', () => {
    expect(isAllowedMimeType('image/gif', 'image')).toBe(false);
    expect(isAllowedMimeType('image/webp', 'image')).toBe(false);
  });

  test('allows valid file types', () => {
    expect(isAllowedMimeType('text/plain', 'file')).toBe(true);
    expect(isAllowedMimeType('application/json', 'file')).toBe(true);
    expect(isAllowedMimeType('application/pdf', 'file')).toBe(true);
  });

  test('rejects disallowed types', () => {
    expect(isAllowedMimeType('application/javascript', 'file')).toBe(false);
    expect(isAllowedMimeType('image/svg+xml', 'image')).toBe(false);
    expect(isAllowedMimeType('application/zip', 'file')).toBe(false);
  });

  test('url type allows both image and file types', () => {
    expect(isAllowedMimeType('image/png', 'url')).toBe(true);
    expect(isAllowedMimeType('text/plain', 'url')).toBe(true);
  });
});

describe('createAttachmentRecord', () => {
  test('creates a valid record with passed screening', () => {
    const record = createAttachmentRecord({
      attachment_id: 'att-1',
      type: 'file',
      content_type: 'text/plain',
      filename: 'log.txt',
      s3_key: 'attachments/user/task/att/log.txt',
      s3_version_id: 'v1',
      size_bytes: 100,
      screening: { status: 'passed', screened_at: '2026-01-01T00:00:00Z' },
      checksum_sha256: 'a'.repeat(64),
    });
    expect(record.attachment_id).toBe('att-1');
    expect(record.screening.status).toBe('passed');
  });

  test('creates a valid pending record (URL type)', () => {
    const record = createAttachmentRecord({
      attachment_id: 'att-2',
      type: 'url',
      content_type: 'image/png',
      filename: 'remote.png',
      screening: { status: 'pending' },
      source_url: 'https://example.com/img.png',
    });
    expect(record.screening.status).toBe('pending');
  });

  test('throws when passed screening lacks s3_key', () => {
    expect(() => createAttachmentRecord({
      attachment_id: 'att-3',
      type: 'file',
      content_type: 'text/plain',
      filename: 'log.txt',
      screening: { status: 'passed', screened_at: '2026-01-01T00:00:00Z' },
    })).toThrow('s3_key');
  });

  test('accepts image with passed screening without token_estimate (computed during hydration)', () => {
    const record = createAttachmentRecord({
      attachment_id: 'att-4',
      type: 'image',
      content_type: 'image/png',
      filename: 'img.png',
      s3_key: 'attachments/user/task/att/img.png',
      s3_version_id: 'v1',
      size_bytes: 5000,
      screening: { status: 'passed', screened_at: '2026-01-01T00:00:00Z' },
      checksum_sha256: 'b'.repeat(64),
    });
    expect(record.attachment_id).toBe('att-4');
    expect(record.token_estimate).toBeUndefined();
  });
});

describe('attachment type maps (derived, single source of truth)', () => {
  test('EXTENSION_TO_MIME is the reverse of the allowlist + covers the .jpeg alias', () => {
    expect(EXTENSION_TO_MIME.pdf).toBe('application/pdf');
    expect(EXTENSION_TO_MIME.png).toBe('image/png');
    expect(EXTENSION_TO_MIME.jpg).toBe('image/jpeg');
    expect(EXTENSION_TO_MIME.jpeg).toBe('image/jpeg'); // alias
    expect(EXTENSION_TO_MIME.log).toBe('text/x-log');
    // Unsupported extensions resolve to nothing.
    expect(EXTENSION_TO_MIME.docx).toBeUndefined();
    expect(EXTENSION_TO_MIME.zip).toBeUndefined();
  });

  test('SUPPORTED_ATTACHMENT_EXTENSIONS_LABEL is a human list derived from the allowlist (incl. JPEG alias)', () => {
    const label = SUPPORTED_ATTACHMENT_EXTENSIONS_LABEL;
    // JPEG alias is listed (design nit): a user with a .jpeg file sees it's supported.
    for (const ext of ['PNG', 'JPG', 'JPEG', 'TXT', 'CSV', 'MD', 'JSON', 'PDF', 'LOG']) {
      expect(label).toContain(ext);
    }
    // Derived + upper-cased, comma-separated, no unsupported types leak in.
    expect(label).not.toMatch(/docx|zip/i);
  });

  test('every MIME in MIME_TO_EXTENSION is actually allowed by isAllowedMimeType (design concern)', () => {
    // Guards against the allowlist + the extension map drifting: the rejection
    // message (derived from the map) must never advertise a type that
    // isAllowedMimeType still rejects.
    for (const mime of Object.keys(MIME_TO_EXTENSION)) {
      const kind = mime.startsWith('image/') ? 'image' : 'file';
      expect(isAllowedMimeType(mime, kind)).toBe(true);
    }
  });
});
