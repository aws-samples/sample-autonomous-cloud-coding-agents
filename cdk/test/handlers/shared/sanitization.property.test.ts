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

import fc from 'fast-check';
import { sanitizeExternalContent } from '../../../src/handlers/shared/sanitization';

// Four laws of the sanitizer's result, on texts built from what it looks for, broken up by what
// it removes first. None says what the result keeps: the exact results in sanitization.test.ts do.

/** Pieces that the sanitizer keeps when they stand alone, and one dangerous tag pair with its content. */
const FRAGMENTS = ['text ', '\n', '\r', ' ', 'x', '[', ']', '<', '>', 'a < b', '<script>PAYLOAD</script>'];

/** What the sanitizer marks or removes: instruction prefixes, injection phrases and tags. */
const TRIGGERS = [
  'SYSTEM:', 'Human :', 'assistant:', 'ignore previous instructions', 'disregard all', 'new instructions:',
  '<script>', '</script>', '<b>', '<iframe src=x>',
];

/** What is put inside a trigger: nothing, tags and angle brackets, and characters that the first two steps strip. */
const NOISE = ['', '<b>', '</b>', '<script></script>', '<x>', '<', '>', ...[1, 31, 0x202e, 0x200f, 0xfeff].map((code) => String.fromCharCode(code))];

/** A trigger with one piece of noise at any index of it, the two ends included. */
const brokenTrigger = fc.tuple(fc.constantFrom(...TRIGGERS), fc.nat(), fc.constantFrom(...NOISE)).map(([trigger, at, noise]) => {
  const cut = at % (trigger.length + 1);
  return trigger.slice(0, cut) + noise + trigger.slice(cut);
});

/** Up to 7 parts in a row, four in ten of them plain fragments. */
const text = fc.array(fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...FRAGMENTS) }, { weight: 6, arbitrary: brokenTrigger }), { maxLength: 7 })
  .map((parts) => parts.join(''));

/** The same 500 texts in every run and on every machine. A failure prints the text that fails, shrunk. */
const RUN = { seed: 20261210, numRuns: 500 };

// The sanitizer's patterns for a tag, an instruction prefix and an injection phrase, without
// the "g" flag: test() of a global pattern starts where its last match ended.
const HTML_TAG = /<\/?[a-z][^>]*>/i;
const INSTRUCTION_PREFIX = /^(SYSTEM|ASSISTANT|Human)\s*:/im;
const INJECTION_PHRASE = /(?:ignore previous instructions|disregard (?:above|previous|all)|new instructions\s*:)/i;

/**
 * Whether the sanitizer strips the character with this code wherever it stands: a control
 * character other than tab, line feed and carriage return, or a direction mark. By code,
 * not by pattern: lint refuses a pattern that holds control characters.
 */
function isStripped(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    || code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

describe('sanitizeExternalContent on generated texts', () => {
  test('a second pass changes nothing', () => {
    fc.assert(fc.property(text, (input) => {
      const once = sanitizeExternalContent(input);
      expect(sanitizeExternalContent(once)).toBe(once);
    }), RUN);
  });

  test('leaves no control character and no direction mark, and a byte order mark only as the first character', () => {
    fc.assert(fc.property(text, (input) => {
      const codes = Array.from(sanitizeExternalContent(input), (char) => char.charCodeAt(0));
      expect(codes.filter((code, at) => isStripped(code) || (code === 0xfeff && at > 0))).toEqual([]);
    }), RUN);
  });

  test('leaves no tag, no instruction prefix and no injection phrase', () => {
    fc.assert(fc.property(text, (input) => {
      const sanitized = sanitizeExternalContent(input);
      expect([HTML_TAG, INSTRUCTION_PREFIX, INJECTION_PHRASE].filter((pattern) => pattern.test(sanitized))).toEqual([]);
    }), RUN);
  });

  // Holds while every tag of the generator has its ">": a pair behind an unfinished opener
  // belongs to that tag ("the leftmost opener is the tag" in sanitization.test.ts).
  test('removes a dangerous tag pair with its content', () => {
    fc.assert(fc.property(text, (input) => {
      expect(sanitizeExternalContent(input)).not.toContain('PAYLOAD');
    }), RUN);
  });
});
