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

import { TaskStatus } from '../../constructs/task-status';
import {
  type CreateTaskRequest,
  type AttachmentType,
  type ValidatedAttachment,
  type InlineAttachment,
  type PresignedAttachment,
  type UrlAttachment,
  MAX_BUDGET_USD_MIN,
  MAX_BUDGET_USD_MAX,
} from './types';
import { type WorkflowRequiredInputs } from './workflows';

/** Default maximum agent turns per task. */
export const DEFAULT_MAX_TURNS = 100;
/** Minimum allowed value for max_turns. */
export const MIN_MAX_TURNS = 1;
/** Maximum allowed value for max_turns. */
export const MAX_MAX_TURNS = 500;
/** Maximum allowed length for task_description. */
export const MAX_TASK_DESCRIPTION_LENGTH = 10_000;

// Dots are legal inside segments (`vercel/next.js`) but a segment of ONLY
// dots (`owner/..`, `./repo`) is a path token, not a repo name — the
// lookaheads reject those so URL/key interpolation never sees `.`/`..`.
const REPO_PATTERN = /^(?!\.+\/)[a-zA-Z0-9._-]+\/(?!\.+$)[a-zA-Z0-9._-]+$/;
/** Longest idempotency key createTaskCore accepts; synthesized keys are sliced to fit. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const IDEMPOTENCY_KEY_PATTERN = new RegExp(`^[a-zA-Z0-9_-]{1,${MAX_IDEMPOTENCY_KEY_LENGTH}}$`);
const WEBHOOK_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,62}[a-zA-Z0-9]$/;
// ULID format: 26 chars, Crockford Base32 alphabet (0-9, A-Z excluding I, L, O, U).
// Matches the ``_generate_ulid`` output in ``agent/src/progress_writer.py``.
export const ULID_LENGTH = 26;
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ALL_STATUSES = new Set(Object.values(TaskStatus));

/**
 * Parse a JSON request body. Returns null if the body is missing or not valid JSON.
 * @param body - the raw request body string.
 * @returns the parsed object, or null on failure.
 */
export function parseBody<T>(body: string | null): T | null {
  if (!body) return null;
  try {
    return JSON.parse(body) as T;
  } catch {
    return null; // nosemgrep: ts-silent-success-masking -- parseBody contract: invalid JSON yields null, same as a missing body
  }
}

/**
 * Validate GitHub repository format (`owner/repo`).
 * @param repo - the repository string to validate.
 * @returns true if the format is valid.
 */
export function isValidRepo(repo: string): boolean {
  return REPO_PATTERN.test(repo);
}

/**
 * Whether a single workflow input is satisfied by the request body.
 */
function inputSatisfied(req: CreateTaskRequest, input: string): boolean {
  switch (input) {
    case 'issue_number':
      return req.issue_number !== undefined && req.issue_number !== null;
    case 'pr_number':
      return req.pr_number !== undefined && req.pr_number !== null;
    case 'task_description':
      return req.task_description !== undefined
        && req.task_description !== null
        && req.task_description.trim().length > 0;
    default:
      // Unknown inputs are not CDK-validatable; treat as satisfied so the
      // agent-side validator remains the authority for novel inputs.
      return true;
  }
}

/**
 * Validate that a create task request satisfies the resolved workflow's
 * required-input contract (replaces the former ``task_type``-keyed check).
 * @param req - the parsed create task request.
 * @param requiredInputs - the resolved workflow's ``required_inputs`` (CDK mirror).
 * @returns true if the request supplies the inputs the workflow needs.
 */
export function hasTaskSpec(req: CreateTaskRequest, requiredInputs: WorkflowRequiredInputs): boolean {
  const allOf = requiredInputs.allOf ?? [];
  if (!allOf.every((input) => inputSatisfied(req, input))) {
    return false;
  }
  const oneOf = requiredInputs.oneOf ?? [];
  if (oneOf.length > 0 && !oneOf.some((input) => inputSatisfied(req, input))) {
    return false;
  }
  // A workflow that declares neither all_of nor one_of has no input contract
  // CDK must enforce (the agent-side validator still governs); accept.
  return true;
}

/**
 * Validate an idempotency key format (alphanumeric, dashes, underscores, max 128 chars).
 * @param key - the idempotency key to validate.
 * @returns true if the format is valid.
 */
export function isValidIdempotencyKey(key: string): boolean {
  return IDEMPOTENCY_KEY_PATTERN.test(key);
}

/**
 * Parse and validate a status filter query parameter.
 * Accepts a single status or comma-separated list.
 * @param statusParam - the raw status query parameter.
 * @returns array of valid status strings, or null if any status is invalid.
 */
export function parseStatusFilter(statusParam: string | undefined): string[] | null {
  if (!statusParam) return null;
  const statuses = statusParam.split(',').map(s => s.trim()).filter(s => s.length > 0);
  if (statuses.length === 0) return null;
  for (const s of statuses) {
    if (!ALL_STATUSES.has(s as never)) return null;
  }
  return statuses;
}

/**
 * Parse and clamp a pagination limit query parameter.
 * @param limitParam - the raw limit query parameter.
 * @param defaultLimit - the default limit if not specified.
 * @param maxLimit - the maximum allowed limit.
 * @returns the clamped limit value.
 */
export function parseLimit(limitParam: string | undefined, defaultLimit: number, maxLimit: number): number {
  if (!limitParam) return defaultLimit;
  const parsed = parseInt(limitParam, 10);
  if (isNaN(parsed) || parsed < 1) return defaultLimit;
  return Math.min(parsed, maxLimit);
}

/**
 * Decode a base64-encoded pagination token to a DynamoDB ExclusiveStartKey.
 * @param token - the base64 pagination token.
 * @returns the decoded key object, undefined if there is no token, or null if the
 *   token is no cursor (the caller answers 400: taken for no token, a damaged one
 *   would restart the list at its first page).
 */
export function decodePaginationToken(token: string | undefined): Record<string, unknown> | null | undefined {
  if (!token) return undefined;
  try {
    const key: unknown = JSON.parse(Buffer.from(token, 'base64').toString('utf-8'));
    // DynamoDB takes nothing but an object for a start key.
    return typeof key === 'object' && key !== null && !Array.isArray(key) ? key as Record<string, unknown> : null;
  } catch {
    return null; // nosemgrep: ts-silent-success-masking -- null is the answer for a token that cannot be decoded, and every caller refuses it with a 400
  }
}

/**
 * Encode a DynamoDB LastEvaluatedKey as a base64 pagination token.
 * @param lastKey - the DynamoDB LastEvaluatedKey.
 * @returns the encoded token string, or null if there is no next page.
 */
export function encodePaginationToken(lastKey: Record<string, unknown> | undefined): string | null {
  if (!lastKey) return null;
  return Buffer.from(JSON.stringify(lastKey)).toString('base64');
}

/**
 * Validate a ULID string (26-char Crockford Base32, case-insensitive).
 * ULIDs are lexicographically sortable by timestamp prefix, so string comparison
 * on valid ULIDs behaves correctly for "events after this id" queries. The
 * canonical alphabet excludes the letters I, L, O, and U to avoid visual
 * ambiguity — we accept upper- or lower-case callers by uppercasing first.
 * @param value - the candidate ULID string.
 * @returns true if the value matches the ULID shape.
 */
export function isValidUlid(value: string): boolean {
  if (typeof value !== 'string' || value.length !== ULID_LENGTH) return false;
  return ULID_PATTERN.test(value.toUpperCase());
}

/**
 * Validate a webhook name (2-64 characters, alphanumeric, spaces, hyphens, underscores).
 * Must start and end with an alphanumeric character.
 * @param name - the raw value from the request.
 * @returns true if the name is a string and valid.
 */
export function isValidWebhookName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  if (name.length === 1) return /^[a-zA-Z0-9]$/.test(name);
  return WEBHOOK_NAME_PATTERN.test(name);
}

/**
 * Validate a max_turns value from a request body.
 * @param value - the raw value from the request.
 * @returns the valid number, null if invalid (caller should return 400), or undefined if absent (use default).
 */
export function validateMaxTurns(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number') return null;
  if (!Number.isInteger(value)) return null;
  if (value < MIN_MAX_TURNS || value > MAX_MAX_TURNS) return null;
  return value;
}

/**
 * Validate a max_budget_usd value from a request body.
 * @param value - the raw value from the request.
 * @returns the valid number, null if invalid (caller should return 400), or undefined if absent (use default).
 */
export function validateMaxBudgetUsd(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number') return null;
  // NaN passes the typeof check and both range comparisons below are false
  // for it — guard explicitly (JSON.parse can't produce NaN, but non-JSON
  // callers can).
  if (!Number.isFinite(value)) return null;
  if (value < MAX_BUDGET_USD_MIN || value > MAX_BUDGET_USD_MAX) return null;
  return value;
}

/** The most characters of a stored value that a warning carries. */
const STORED_VALUE_LOG_LENGTH = 32;

/**
 * What a row holds where a number is expected, for a warning: its type and the start of its text.
 * A list or a map is written as JSON, with a bigint as its digits.
 */
function describeStored(stored: unknown): { original: string; original_type: string } {
  const text = typeof stored === 'object' && stored !== null
    ? JSON.stringify(stored, (_key, item: unknown) => (typeof item === 'bigint' ? String(item) : item))
    : String(stored);
  return {
    original: text.slice(0, STORED_VALUE_LOG_LENGTH),
    original_type: stored === null ? 'null' : Array.isArray(stored) ? 'array' : typeof stored,
  };
}

/**
 * Bound a repository's stored max_turns or max_budget_usd to the range the API enforces per task.
 * Zero or less counts as not set. A string or a bigint is bounded as the number it spells;
 * any other value that is not a number counts as not set.
 * @param column - the RepoTable attribute the value was read from.
 * @param stored - the stored value.
 * @param log - receives a warning when the value is dropped or clamped.
 * @returns the bounded value, or undefined when the value counts as not set.
 */
export function boundRepoLimit(
  column: 'max_turns' | 'max_budget_usd',
  stored: unknown,
  log: { warn(message: string, meta?: Record<string, unknown>): void },
): number | undefined {
  if (stored === undefined) return undefined;
  // A string counts as the number it spells, and so does the bigint that the DynamoDB client
  // returns from 2^53 on. The clamp warning names that number: the logger cannot serialize a bigint.
  const value = typeof stored === 'number' ? stored
    : typeof stored === 'string' || typeof stored === 'bigint' ? Number(stored) : NaN;
  const [candidate, min, max] = column === 'max_turns'
    ? [Math.floor(value), MIN_MAX_TURNS, MAX_MAX_TURNS]
    : [value, MAX_BUDGET_USD_MIN, MAX_BUDGET_USD_MAX];
  // Not `candidate <= 0`: NaN belongs here too.
  if (!(candidate > 0)) {
    // The turn limit has a platform default, the budget has none.
    const outcome = column === 'max_turns'
      ? 'the platform default applies'
      : 'no budget cap applies unless the task sets its own max_budget_usd';
    log.warn(`${column} is not a positive number; ${outcome}`, describeStored(stored));
    return undefined;
  }
  const clamped = Math.min(Math.max(candidate, min), max);
  if (clamped !== value) {
    log.warn(`${column} clamped to safe range`, { original: value, clamped, min, max });
  }
  return clamped;
}

/**
 * Validate a task_description length.
 * @param description - the task description to validate.
 * @returns true if within the allowed length, false if too long.
 */
export function isValidTaskDescriptionLength(description: string): boolean {
  return description.length <= MAX_TASK_DESCRIPTION_LENGTH;
}

/**
 * Compute a TTL epoch (seconds since Unix epoch) for DynamoDB TTL.
 * @param retentionDays - number of days from now until expiry.
 * @returns the TTL epoch value.
 */
export function computeTtlEpoch(retentionDays: number): number {
  return Math.floor(Date.now() / 1000) + retentionDays * 86400;
}

/**
 * Validate a pr_number or issue_number value from a request body.
 * @param value - the raw value from the request.
 * @returns the valid number, null if invalid (caller should return 400), or undefined if absent.
 */
export function validatePrNumber(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number') return null;
  if (!Number.isInteger(value)) return null;
  if (value < 1) return null;
  return value;
}

// ---------------------------------------------------------------------------
// Attachment validation
// ---------------------------------------------------------------------------

/** Maximum attachments per task. */
export const MAX_ATTACHMENTS_PER_TASK = 10;
/** Maximum decoded size for inline attachments. */
const MAX_INLINE_ATTACHMENT_SIZE_BYTES = 500 * 1024;
/** Maximum total decoded inline size per request (MiB). */
const MAX_TOTAL_INLINE_SIZE_MB = 3;
/** Maximum total decoded inline size per request. */
const MAX_TOTAL_INLINE_SIZE_BYTES = MAX_TOTAL_INLINE_SIZE_MB * 1024 * 1024;
/** Maximum total attachment size per task (MiB). */
const MAX_TOTAL_ATTACHMENT_SIZE_MB = 50;
/** Maximum size per attachment (inline or presigned, decoded). */
export const MAX_ATTACHMENT_SIZE_BYTES = 10 * 1024 * 1024;
/** Maximum total attachment size per task. */
export const MAX_TOTAL_ATTACHMENT_SIZE_BYTES = MAX_TOTAL_ATTACHMENT_SIZE_MB * 1024 * 1024;

/** Compile-time exhaustiveness check for AttachmentType. */
const ATTACHMENT_TYPE_LIST = ['image', 'file', 'url'] as const satisfies readonly AttachmentType[];
type _AssertAttachmentExhaustive = Exclude<AttachmentType, (typeof ATTACHMENT_TYPE_LIST)[number]> extends never ? true : never;
// The ASSIGNMENT is the guard: if AttachmentType gains a member missing from
// ATTACHMENT_TYPE_LIST, _AssertAttachmentExhaustive resolves to `never` and
// assigning `true` is a hard compile error. (A `true as never` assertion would
// NOT error — assertions are permitted whenever either side is assignable — so
// it must stay an assignment.) `void` consumes the binding to satisfy
// tsconfig noUnusedLocals, which — unlike @typescript-eslint/no-unused-vars,
// already exempt via its ^_ varsIgnorePattern — does not honor the _ prefix.
const _attachmentExhaustiveCheck: _AssertAttachmentExhaustive = true;
void _attachmentExhaustiveCheck;
const VALID_ATTACHMENT_TYPES = new Set<string>(ATTACHMENT_TYPE_LIST);

/** Allowed image MIME types (PNG and JPEG only — passed directly to Bedrock). */
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
]);

/** Allowed file MIME types. */
const ALLOWED_FILE_MIME_TYPES = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
  'application/pdf',
  'text/x-log',
]);

/**
 * Magic byte signatures for content type validation.
 * Prevents polyglot files from bypassing screening.
 */
/* eslint-disable @typescript-eslint/no-magic-numbers -- file format magic-byte signatures */
const MAGIC_BYTES: ReadonlyArray<{ readonly mime: string; readonly bytes: readonly number[]; readonly offset?: number }> = [
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] },
  { mime: 'image/jpeg', bytes: [0xFF, 0xD8, 0xFF] },
  { mime: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2D] }, // %PDF-
];
/* eslint-enable @typescript-eslint/no-magic-numbers */

/** Bytes scanned when validating text/JSON content for embedded nulls. */
const TEXT_MAGIC_BYTE_CHECK_BYTES = 8192;

/** First-byte markers that suggest JSON content. */
const JSON_OBJECT_START_BYTE = 0x7B;
const JSON_ARRAY_START_BYTE = 0x5B;

/** Maximum filename length (bytes). */
const MAX_FILENAME_LENGTH = 255;

/**
 * Validate content against declared MIME type using magic bytes.
 * For text types, checks for valid UTF-8 and no null bytes.
 */
export function validateMagicBytes(data: Buffer, contentType: string): boolean {
  // Check against known binary signatures
  const sig = MAGIC_BYTES.find(s => s.mime === contentType);
  if (sig) {
    if (data.length < sig.bytes.length) return false;
    const offset = sig.offset ?? 0;
    return sig.bytes.every((b, i) => data[offset + i] === b);
  }

  // Text types: the WHOLE buffer must be valid, null-free UTF-8 (review #3 — an
  // 8 KB ASCII preamble followed by binary must NOT pass; validate everything, not
  // just a prefix). Attachments are already size-capped (MAX_ATTACHMENT_SIZE_BYTES),
  // and this runs once at admission, so full-buffer decode is affordable.
  //
  // What this does and does NOT guarantee: it proves the bytes are decodable UTF-8
  // text with no embedded NULs — enough to safely feed them to the text guardrail
  // and store them. It does NOT prove the content is "harmless" — a valid-UTF-8
  // SVG or HTML file labeled .txt passes (it IS text), and is then SCREENED AS TEXT
  // by the Bedrock guardrail like any other text attachment. That's the intended
  // contract: text is screened as text; binary (non-UTF-8 / NUL-bearing) is rejected.
  if (contentType.startsWith('text/') || contentType === 'application/json') {
    try {
      // fatal:true throws on any invalid UTF-8 sequence (no U+FFFD substitution).
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
      return false; // not valid UTF-8 end-to-end → not a text attachment
    }
    for (let i = 0; i < data.length; i++) {
      if (data[i] === 0) return false; // embedded NUL → binary, not text
    }
    return true;
  }

  // Unknown type — reject
  return false;
}

/**
 * Detect MIME type from magic bytes (for inline attachments without content_type).
 *
 * This is a DETECTION HEURISTIC, not a validation gate, and it deliberately
 * keeps the cheap 8 KB prefix scan that {@link validateMagicBytes} no longer
 * uses. The two differ on purpose:
 *
 *  - Here the answer is only a GUESS at what the caller probably sent, used to
 *    fill in a missing `content_type`. Guessing `text/plain` grants nothing:
 *    whatever this returns is handed straight to `isAllowedMimeType` and then
 *    to `validateMagicBytes`, which re-checks the WHOLE buffer. A wrong guess
 *    is caught one call later, so scanning more bytes here buys no safety.
 *  - There the answer is an admission decision with nothing downstream to catch
 *    a mistake, so it must hold for every byte.
 *
 * That re-check is what makes this safe, so it is load-bearing rather than
 * incidental: `validateAttachments` deliberately runs `validateMagicBytes` on
 * every inline attachment, DETECTED types included. It used to run only on
 * declared ones, which left this path's 8 KB guess as the final word and let
 * ~8 KB of ASCII followed by binary through as `text/plain`. Do not narrow that
 * call site back to declared types only.
 *
 * Keep this function itself lenient: making it strict would reject attachments
 * validation would have accepted (returning `null` instead of the correct type),
 * turning a detection miss into a spurious rejection.
 */
function detectMimeTypeFromMagicBytes(data: Buffer): string | null {
  for (const sig of MAGIC_BYTES) {
    if (data.length >= sig.bytes.length) {
      const offset = sig.offset ?? 0;
      if (sig.bytes.every((b, i) => data[offset + i] === b)) return sig.mime;
    }
  }
  // Try text detection
  const check = data.subarray(0, TEXT_MAGIC_BYTE_CHECK_BYTES);
  let hasNullByte = false;
  for (let i = 0; i < check.length; i++) {
    if (check[i] === 0) { hasNullByte = true; break; }
  }
  if (!hasNullByte && data.length > 0) {
    // Guess JSON if it starts with { or [
    const first = data[0];
    if (first === JSON_OBJECT_START_BYTE || first === JSON_ARRAY_START_BYTE) return 'application/json';
    return 'text/plain';
  }
  return null;
}

/** Check if a MIME type is in the allowlist for the given attachment type. */
export function isAllowedMimeType(mimeType: string, attachmentType: string): boolean {
  if (attachmentType === 'image') return ALLOWED_IMAGE_MIME_TYPES.has(mimeType);
  if (attachmentType === 'file') return ALLOWED_FILE_MIME_TYPES.has(mimeType);
  if (attachmentType === 'url') {
    return ALLOWED_IMAGE_MIME_TYPES.has(mimeType) || ALLOWED_FILE_MIME_TYPES.has(mimeType);
  }
  return false;
}

/** Validate a URL is HTTPS-only. */
function isValidHttpsUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Reject filenames with path traversal, null bytes, or unusual characters. */
export function isValidFilename(filename: string): boolean {
  if (filename.length === 0 || filename.length > MAX_FILENAME_LENGTH) return false;
  if (filename.includes('/') || filename.includes('\\')) return false;
  if (filename.includes('\0')) return false;
  if (filename.startsWith('.') || filename.startsWith('-')) return false;
  if (filename === '.' || filename === '..') return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9._\- ]{0,253}[a-zA-Z0-9._]$/.test(filename)
    || /^[a-zA-Z0-9][a-zA-Z0-9._]$/.test(filename)
    || /^[a-zA-Z0-9]$/.test(filename);
}

/** Generate a default filename when none was provided. */
function generateFilename(_type: string, contentType: string, index: number): string {
  const ext = MIME_TO_EXTENSION[contentType] ?? 'bin';
  return `attachment_${index}.${ext}`;
}

/** Extract a safe filename from a URL path, falling back to a generated name. */
function filenameFromUrl(url: string, index: number): string {
  try {
    const parsed = new URL(url);
    const lastSegment = parsed.pathname.split('/').filter(Boolean).pop();
    if (lastSegment && lastSegment.includes('.') && lastSegment.length <= MAX_FILENAME_LENGTH) {
      // Decode percent-encoding (e.g., %20 → space) then sanitize
      let decoded: string;
      try {
        decoded = decodeURIComponent(lastSegment);
      } catch {
        decoded = lastSegment;
      }
      const sanitized = decoded.replace(/[^a-zA-Z0-9._-]/g, '_');
      if (isValidFilename(sanitized)) {
        return sanitized;
      }
    }
  } catch {
    // URL parse failure — fall through to default
  }
  return `url_attachment_${index}`;
}

/**
 * Canonical MIME → file-extension map for the platform-allowed attachment types.
 * This is the single source of truth for the type↔extension relationship: other
 * modules that need the reverse (extension → MIME, e.g. to type a generic
 * `application/octet-stream` download) derive it from {@link EXTENSION_TO_MIME}
 * rather than re-listing the types — so adding a supported type is a one-line
 * change here, inherited in both directions. Keep in step with
 * ALLOWED_IMAGE_MIME_TYPES / ALLOWED_FILE_MIME_TYPES.
 */
export const MIME_TO_EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/markdown': 'md',
  'application/json': 'json',
  'application/pdf': 'pdf',
  'text/x-log': 'log',
};

/**
 * Reverse of {@link MIME_TO_EXTENSION}: file-extension → MIME, for typing a
 * download whose HTTP content-type is generic. Derived (not hand-listed) so it
 * can never drift from the canonical map. `jpg` → `image/jpeg` covers the common
 * `.jpeg` alias too via the extra entry below.
 */
export const EXTENSION_TO_MIME: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(Object.entries(MIME_TO_EXTENSION).map(([mime, ext]) => [ext, mime])),
  jpeg: 'image/jpeg', // `.jpeg` is a common alias MIME_TO_EXTENSION collapses to `jpg`
});

/**
 * Human-friendly list of supported attachment file extensions, derived from
 * {@link EXTENSION_TO_MIME}'s KEYS (deduped, upper-cased) — e.g. "PNG, JPG, JPEG,
 * TXT, CSV, MD, JSON, PDF, LOG". Keyed off EXTENSION_TO_MIME (not MIME_TO_EXTENSION)
 * so the accepted `.jpeg` alias is listed too — the label is exactly the set of
 * extensions the type-inference will actually accept. For user-facing
 * "unsupported file type" messages, so the list can never drift from the allowlist.
 */
export const SUPPORTED_ATTACHMENT_EXTENSIONS_LABEL: string =
  [...new Set(Object.keys(EXTENSION_TO_MIME))].map((e) => e.toUpperCase()).join(', ');

export type AttachmentValidationResult =
  | { readonly valid: true; readonly parsed: ValidatedAttachment[] }
  | { readonly valid: false; readonly error: string };

/**
 * Synchronous attachment validation. Checks schema, limits, magic bytes,
 * MIME types, and filename safety. Returns a discriminated union of
 * validated attachments on success.
 */
// eslint-disable-next-line complexity -- predates the ceiling (44 when it landed); must not grow
export function validateAttachments(
  attachments: unknown[] | undefined,
): AttachmentValidationResult {
  if (!attachments) {
    return { valid: true, parsed: [] };
  }
  if (!Array.isArray(attachments)) {
    return { valid: false, error: 'attachments must be an array' };
  }
  if (attachments.length > MAX_ATTACHMENTS_PER_TASK) {
    return { valid: false, error: `Maximum ${MAX_ATTACHMENTS_PER_TASK} attachments per task` };
  }

  let totalInlineSize = 0;
  let totalDeclaredSize = 0;
  const parsed: ValidatedAttachment[] = [];

  for (const [i, att] of (attachments as Record<string, unknown>[]).entries()) {
    // Type validation (an entry of null has no type either)
    if (!att || !att.type || typeof att.type !== 'string' || !VALID_ATTACHMENT_TYPES.has(att.type)) {
      return { valid: false, error: `attachments[${i}].type must be 'image', 'file', or 'url'` };
    }

    const attType = att.type as AttachmentType;

    // Mutual exclusivity: data vs url
    if (attType === 'url') {
      if (!att.url || typeof att.url !== 'string') {
        return { valid: false, error: `attachments[${i}]: url required for type 'url'` };
      }
      if (att.data) {
        return { valid: false, error: `attachments[${i}]: data not allowed for type 'url'` };
      }
      if (!isValidHttpsUrl(att.url)) {
        return { valid: false, error: `attachments[${i}]: must be a valid HTTPS URL` };
      }
    } else if (att.url) {
      // Only type 'url' is fetched. Without this, an image or a file with a url and
      // no data passed for a presigned upload that declares no size.
      const reason = att.data ? 'provide data or url, not both' : "url is only allowed for type 'url'";
      return { valid: false, error: `attachments[${i}]: ${reason}` };
    }

    // Decode inline data
    let decoded: Buffer | undefined;

    if (att.data) {
      // Data of another JSON type passed for a presigned upload in the same way.
      if (typeof att.data !== 'string') {
        return { valid: false, error: `attachments[${i}]: data must be a base64 string` };
      }
      decoded = Buffer.from(att.data, 'base64');
      if (decoded.length > MAX_INLINE_ATTACHMENT_SIZE_BYTES) {
        return { valid: false, error: `attachments[${i}]: inline data exceeds 500 KB limit. Use presigned upload for larger files.` };
      }
      totalInlineSize += decoded.length;
    }

    // Declared size validation (for presigned uploads)
    if (!att.data && !att.url && attType !== 'url') {
      if (typeof att.expected_size_bytes !== 'number' || att.expected_size_bytes <= 0) {
        return { valid: false, error: `attachments[${i}]: expected_size_bytes required for presigned uploads` };
      }
      if (att.expected_size_bytes > MAX_ATTACHMENT_SIZE_BYTES) {
        return { valid: false, error: `attachments[${i}]: expected size exceeds 10 MB limit` };
      }
      totalDeclaredSize += att.expected_size_bytes;
    }

    // MIME type resolution and validation
    let resolvedContentType: string;
    if (att.content_type && typeof att.content_type === 'string') {
      if (!isAllowedMimeType(att.content_type, attType)) {
        return { valid: false, error: `attachments[${i}]: content_type '${att.content_type}' not allowed for type '${attType}'` };
      }
      resolvedContentType = att.content_type;
    } else if (decoded) {
      // Magic bytes validation before detection
      const detected = detectMimeTypeFromMagicBytes(decoded);
      if (!detected) {
        return { valid: false, error: `attachments[${i}]: could not determine file type. Please provide content_type explicitly.` };
      }
      if (!isAllowedMimeType(detected, attType)) {
        return { valid: false, error: `attachments[${i}]: detected content_type '${detected}' not allowed for type '${attType}'` };
      }
      resolvedContentType = detected;
    } else if (attType === 'url') {
      // URL attachments: content_type is determined at fetch time during hydration.
      // Use a placeholder — resolve-url-attachments.ts validates after download.
      resolvedContentType = 'application/octet-stream';
    } else {
      return { valid: false, error: `attachments[${i}]: content_type is required for presigned uploads` };
    }

    // Magic-bytes check for ALL inline data, whether the type was DECLARED or
    // DETECTED. Gating this on `att.content_type` left the detected path
    // unvalidated, which is the weaker of the two: `detectMimeTypeFromMagicBytes`
    // only scans an 8 KB prefix for NULs, so ~8 KB of clean ASCII followed by
    // binary was guessed `text/plain` and admitted with no whole-buffer check —
    // exactly the laundering `validateMagicBytes` was hardened to stop. A
    // detected type is a GUESS and needs verifying more than a declared one does.
    if (decoded) {
      if (!validateMagicBytes(decoded, resolvedContentType)) {
        return { valid: false, error: `attachments[${i}]: content does not match declared type` };
      }
    }

    // Filename resolution
    let resolvedFilename: string;
    if (att.filename && typeof att.filename === 'string') {
      resolvedFilename = att.filename;
    } else if (attType === 'url' && att.url && typeof att.url === 'string') {
      resolvedFilename = filenameFromUrl(att.url as string, i);
    } else {
      resolvedFilename = generateFilename(attType, resolvedContentType, i);
    }
    if (!isValidFilename(resolvedFilename)) {
      return { valid: false, error: `attachments[${i}]: invalid filename` };
    }

    // Construct validated variant
    if (attType === 'url') {
      parsed.push({
        delivery: 'url_fetch',
        type: 'url',
        url: att.url as string,
        filename: resolvedFilename,
        content_type: resolvedContentType,
      } satisfies UrlAttachment);
    } else if (decoded) {
      parsed.push({
        delivery: 'inline',
        type: attType,
        data: att.data as string,
        filename: resolvedFilename,
        content_type: resolvedContentType,
        decoded_size_bytes: decoded.length,
      } satisfies InlineAttachment);
    } else {
      parsed.push({
        delivery: 'presigned',
        type: attType,
        filename: resolvedFilename,
        content_type: resolvedContentType,
        expected_size_bytes: att.expected_size_bytes as number,
      } satisfies PresignedAttachment);
    }
  }

  // Total inline size check
  if (totalInlineSize > MAX_TOTAL_INLINE_SIZE_BYTES) {
    return { valid: false, error: 'Total inline attachment size exceeds 3 MB limit. Use presigned upload for larger files.' };
  }

  // Total declared size check (inline + presigned)
  if (totalInlineSize + totalDeclaredSize > MAX_TOTAL_ATTACHMENT_SIZE_BYTES) {
    return { valid: false, error: 'Total attachment size exceeds 50 MB limit' };
  }

  return { valid: true, parsed };
}

// ---------------------------------------------------------------------------
// Private and reserved addresses (SSRF guard of the attachment downloads)
// ---------------------------------------------------------------------------

/** RFC 1918 172.16.0.0/12 — second-octet bounds (inclusive). */
const RFC1918_172_SECOND_OCTET_MIN = 16;
const RFC1918_172_SECOND_OCTET_MAX = 31;

/** RFC 6598 100.64.0.0/10 (CGN) — second-octet bounds (inclusive). */
const RFC6598_CGN_SECOND_OCTET_MIN = 64;
const RFC6598_CGN_SECOND_OCTET_MAX = 127;

/** RFC 1918 + link-local + loopback + CGN + IPv6 equivalents + IPv4-mapped IPv6. */
const PRIVATE_IP_RANGES = [
  // IPv4
  { prefix: '10.', mask: null },
  {
    prefix: '172.',
    mask: (ip: string) => {
      const second = parseInt(ip.split('.')[1], 10);
      return second >= RFC1918_172_SECOND_OCTET_MIN && second <= RFC1918_172_SECOND_OCTET_MAX;
    },
  },
  { prefix: '192.168.', mask: null },
  { prefix: '169.254.', mask: null },
  { prefix: '127.', mask: null },
  { prefix: '0.', mask: null },
  { prefix: '192.0.0.', mask: null }, // 192.0.0.0/24 (IETF protocol assignments, RFC 6890)
  { prefix: '198.18.', mask: null }, // 198.18.0.0/15 (benchmarking, RFC 2544)
  { prefix: '198.19.', mask: null },
  {
    prefix: '100.',
    mask: (ip: string) => {
      const second = parseInt(ip.split('.')[1], 10);
      return second >= RFC6598_CGN_SECOND_OCTET_MIN && second <= RFC6598_CGN_SECOND_OCTET_MAX; // 100.64.0.0/10 (RFC 6598)
    },
  },
  // IPv6
  { prefix: '::1', mask: null },
  { prefix: '::', mask: (ip: string) => ip === '::' }, // Unspecified address (could route to localhost)
  { prefix: 'fc', mask: null },
  { prefix: 'fd', mask: null },
  // Link-local is the whole of fe80::/10: a first group from fe80 to febf.
  { prefix: 'fe8', mask: null },
  { prefix: 'fe9', mask: null },
  { prefix: 'fea', mask: null },
  { prefix: 'feb', mask: null },
  // IPv4-mapped IPv6 (e.g. ::ffff:169.254.169.254) — prevents SSRF bypass
  // by attackers returning mapped addresses from DNS that embed private IPv4.
  { prefix: '::ffff:', mask: null },
  { prefix: '0:0:0:0:0:ffff:', mask: null },
  // ponytail: NAT64 (64:ff9b::/32) and 6to4 (2002::/16) are refused whole,
  // whatever IPv4 address they embed. Ceiling: a public host on a 6to4 address
  // is refused, and so is every IPv4-only host in an IPv6-only network with
  // DNS64, where it resolves into 64:ff9b::/96. To serve them, decode the
  // embedded address and judge it by the IPv4 rules.
  { prefix: '64:ff9b:', mask: null },
  { prefix: '2002:', mask: null },
] as const;

/** 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved) — lowest first octet (inclusive). */
const IPV4_MULTICAST_FIRST_OCTET_MIN = 224;

/**
 * Check if an IP address belongs to a private/internal range.
 * Returns a reason string if private, undefined if public.
 */
export function isPrivateIp(ip: string): string | undefined {
  const normalized = ip.toLowerCase();

  // An IPv6 address written with an IPv4 address inside (::ffff:10.0.0.1,
  // ::10.0.0.1, 64:ff9b::10.0.0.1) is refused whatever it embeds. A resolver
  // writes only the mapped and the deprecated compatible form this way, and
  // neither is the address of a public host.
  if (normalized.includes(':') && normalized.includes('.')) {
    return `IP ${ip} is in private/reserved range`;
  }

  // IPv4 only: the first group of an IPv6 address (2001:...) parses as a number too.
  if (!normalized.includes(':') && parseInt(normalized, 10) >= IPV4_MULTICAST_FIRST_OCTET_MIN) {
    return `IP ${ip} is in private/reserved range`;
  }

  for (const range of PRIVATE_IP_RANGES) {
    if (typeof range.mask === 'function') {
      if (normalized.startsWith(range.prefix) && range.mask(normalized)) {
        return `IP ${ip} is in private range (${range.prefix}x)`;
      }
    } else if (normalized.startsWith(range.prefix) || normalized === range.prefix) {
      return `IP ${ip} is in private/reserved range`;
    }
  }

  return undefined;
}
