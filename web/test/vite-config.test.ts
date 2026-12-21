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

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import config from '../vite.config';

const WEB = dirname(dirname(fileURLToPath(import.meta.url)));

// ponytail: the hosts are read from what the config file returns, and `--host` is looked for as
// text in the two files that start a server. A host set by a plugin's `config` hook, a command
// that loads another config file and a command in another file are not seen, and a comment that
// names the flag fails the test. Upgrade when the console needs one of these: resolve the config
// with Vite's `resolveConfig`, and read every command that runs vite.
describe('the dev and preview servers', () => {
  // The mode of each script that starts a server: `vite`, `vite --mode mock`, `vite preview`.
  it.each(['development', 'mock', 'production'])('bind to loopback in %s mode', (mode) => {
    const { server, preview } = config({ command: 'serve', mode });
    expect(server?.host).toBe('127.0.0.1');
    expect(preview?.host).toBe('127.0.0.1');
  });

  // On the command line the flag replaces the host of the config file.
  it.each(['package.json', 'mise.toml'])('get no --host flag from %s', (file) => {
    expect(readFileSync(join(WEB, file), 'utf8')).not.toContain('--host');
  });
});
