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

import * as fs from 'fs';
import * as path from 'path';

/** Strip the license header: the two copies differ only in where they live. */
function body(file: string): string {
  return fs.readFileSync(file, 'utf-8').replace(/^\/\*\*[\s\S]*?\*\/\n/, '');
}

describe('integration-ownership parity', () => {
  test('the CLI copy is identical to the Lambda copy', () => {
    const cli = body(path.join(__dirname, '..', 'src', 'integration-ownership.ts'));
    const cdk = body(path.join(__dirname, '..', '..', 'cdk', 'src', 'handlers', 'shared', 'integration-ownership.ts'));
    expect(cli).toBe(cdk);
  });
});
