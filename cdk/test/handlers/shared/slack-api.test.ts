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

import { slackFetch } from '../../../src/handlers/shared/slack-api';

const originalFetch = global.fetch;

/** Installs a `fetch` that answers with this HTTP status and JSON body. */
function mockSlack(status: number, body: unknown): { fetchMock: jest.Mock; json: jest.Mock } {
  const json = jest.fn().mockResolvedValue(body);
  const fetchMock = jest.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json });
  global.fetch = fetchMock as unknown as typeof fetch;
  return { fetchMock, json };
}

afterEach(() => {
  global.fetch = originalFetch;
});

describe('slackFetch', () => {
  test('posts the JSON body to the Slack method, with the bot token as bearer', async () => {
    const { fetchMock } = mockSlack(200, { ok: true });
    const body = { channel: 'C1', timestamp: '1700000000.000100', name: 'eyes' };

    await expect(slackFetch('xoxb-bot', 'reactions.add', body)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://slack.com/api/reactions.add');
    expect(init).toMatchObject({
      method: 'POST',
      // Slack reads the body as JSON only under this content type.
      headers: { 'Content-Type': expect.stringContaining('application/json'), 'Authorization': 'Bearer xoxb-bot' },
    });
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  test('a non-2xx answer is a failure whatever its body says, and the body is not read', async () => {
    const { json } = mockSlack(500, { ok: true });

    await expect(slackFetch('xoxb-bot', 'reactions.add', {})).resolves.toBe(false);
    expect(json).not.toHaveBeenCalled();
  });

  test.each([
    ['reactions.add', 'already_reacted'],
    ['reactions.remove', 'no_reaction'],
  ])('%s answered with the error %s counts as success', async (method, error) => {
    mockSlack(200, { ok: false, error });

    await expect(slackFetch('xoxb-bot', method, {})).resolves.toBe(true);
  });

  test('any other Slack error is a failure', async () => {
    mockSlack(200, { ok: false, error: 'channel_not_found' });

    await expect(slackFetch('xoxb-bot', 'reactions.add', {})).resolves.toBe(false);
  });

  test('a fetch that rejects is a failure, not a throw', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as unknown as typeof fetch;

    await expect(slackFetch('xoxb-bot', 'reactions.add', {})).resolves.toBe(false);
  });
});
