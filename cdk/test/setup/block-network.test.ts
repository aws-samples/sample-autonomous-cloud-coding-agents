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

import * as http from 'http';
import type { LookupFunction } from 'net';

// The unit run loads the cli's network guard (cli/test/setup/block-network.ts,
// which has its own tests) through `setupFiles` in package.json. When this test
// fails, that entry no longer loads the guard: restore it. The name is resolved
// by a `lookup` that fails, so the test sends nothing even then.
describe('network guard', () => {
  test('refuses a connection that leaves the machine, before the name is resolved', () => {
    const lookup = jest.fn<void, Parameters<LookupFunction>>((_hostname, _options, callback) => {
      callback(new Error('no name resolution in tests'), '', 4);
    });

    // The listener swallows the asynchronous error the attempt ends in when the guard is missing.
    expect(() => http.get({ host: 'outside.invalid', lookup }).on('error', () => undefined))
      .toThrow(/Unit tests must not open network connections, and this one tried to reach outside\.invalid\./);
    expect(lookup).not.toHaveBeenCalled();
  });
});
