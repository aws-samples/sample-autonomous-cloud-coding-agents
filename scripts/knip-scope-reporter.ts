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
 * A knip reporter that prints how many files knip processed, and fails the run when it
 * processed none: knip reports nothing about a configuration that matches no file, and
 * exits 0. The line starts with `gate scope:`, like the one of `scripts/gate-scope.sh`.
 *
 * Usage: knip --reporter symbols --reporter ./scripts/knip-scope-reporter.ts
 * With `./`: knip takes a reporter without it for the name of a package.
 */
export default ({ counters }: { counters: { processed: number; total: number } }): void => {
  if (counters.processed === 0) {
    console.error('gate scope: knip: files processed: 0, so nothing was checked');
    // ponytail: the process ends here, so this has to be the last reporter. `process.exitCode = 1`
    // is not enough, because knip sets the exit code itself once the reporters have run; if
    // another reporter must run after this one, set the code in a `process.once('exit')` listener.
    process.exit(1);
  }
  console.log(`gate scope: knip: files processed: ${counters.processed} of ${counters.total}`);
};
