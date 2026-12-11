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

import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Loads the console's modules before the tests start: the first load takes seconds, which a test's time limit would otherwise count.
import '../src/app/App';

const VALID = {
  apiBaseUrl: 'https://abc123.execute-api.us-east-1.amazonaws.com/v1',
  region: 'us-east-1',
  auth: {
    mode: 'cognito',
    userPoolId: 'us-east-1_AbCdEf',
    userPoolClientId: 'client123',
    domain: 'https://factory.auth.us-east-1.amazoncognito.com',
  },
};

/** Loads src/main.tsx as the page does: a fresh module, an empty #root, and `/config.json` answered by `config`. */
async function start(config: Response): Promise<void> {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal('fetch', vi.fn(async () => config));
  vi.resetModules();
  await import('../src/main');
}

describe('console start-up', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('says why when the configuration cannot be loaded, and shows no sign-in', async () => {
    await start(new Response('missing', { status: 404 }));
    expect(await screen.findByText('The console could not start')).toBeInTheDocument();
    expect(screen.getByText('could not load /config.json (HTTP 404)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument();
  });

  it('offers sign-in once the configuration of the deployment is read', async () => {
    await start(Response.json(VALID));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByText('The console could not start')).not.toBeInTheDocument();
  });
});
