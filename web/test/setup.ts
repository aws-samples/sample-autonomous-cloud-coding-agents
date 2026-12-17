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

import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { format } from 'node:util';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { resetMockData, server } from './helpers/server';

// findBy*/waitFor give up after 1 s by default, too short on a busy CI runner.
configure({ asyncUtilTimeout: 5_000 });

// A console.error during a test fails it: React reports invalid markup and misuse of its
// API there, MSW a request without a handler, and nothing else reads the log. Registered
// first, so it runs after the cleanup below and sees what unmounting printed too.
// ponytail: a call after the last test of a file is dropped, not reported. Upgrade path:
// the same check in an afterAll.
const consoleErrors: string[] = [];
console.error = (...args: unknown[]) => void consoleErrors.push(format(...args));
afterEach(() => {
  const seen = consoleErrors.splice(0);
  if (seen.length > 0) throw new Error(`console.error was called during this test:\n${seen.join('\n')}`);
});

// Any request without a handler is a test bug, not a pass-through.
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  cleanup();
  server.resetHandlers();
  resetMockData();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterAll(() => server.close());
