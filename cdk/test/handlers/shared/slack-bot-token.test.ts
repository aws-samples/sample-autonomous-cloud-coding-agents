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

const getSlackSecretMock = jest.fn();
jest.mock('../../../src/handlers/shared/slack-verify', () => ({
  SLACK_SECRET_PREFIX: 'bgagent/slack/',
  getSlackSecret: (...a: unknown[]) => getSlackSecretMock(...a),
}));

import {
  getSlackBotToken,
  legacyIntegrationSecretsEnabled,
  slackBotTokenSecretIds,
} from '../../../src/handlers/shared/slack-bot-token';

describe('slackBotTokenSecretIds', () => {
  test('outside a deployment only the legacy name is read, as before', () => {
    expect(slackBotTokenSecretIds('T1', {})).toEqual(['bgagent/slack/T1']);
  });

  test('a deployment reads its own name first, then the legacy one', () => {
    expect(slackBotTokenSecretIds('T1', { ABCA_DEPLOYMENT_ID: 'abca-a' }))
      .toEqual(['bgagent/abca-a/slack/T1', 'bgagent/slack/T1']);
  });

  test('once the legacy names are retired only the scoped name remains', () => {
    const env = { ABCA_DEPLOYMENT_ID: 'abca-a', ABCA_LEGACY_INTEGRATION_SECRETS: 'false' };
    expect(legacyIntegrationSecretsEnabled(env)).toBe(false);
    expect(slackBotTokenSecretIds('T1', env)).toEqual(['bgagent/abca-a/slack/T1']);
  });
});

describe('getSlackBotToken', () => {
  const OLD = process.env;
  beforeEach(() => {
    getSlackSecretMock.mockReset();
    process.env = { ...OLD, ABCA_DEPLOYMENT_ID: 'abca-a' };
    delete process.env.ABCA_LEGACY_INTEGRATION_SECRETS;
  });
  afterAll(() => {
    process.env = OLD;
  });

  test('the scoped secret wins and the legacy one is not read', async () => {
    getSlackSecretMock.mockResolvedValueOnce('scoped');
    await expect(getSlackBotToken('T1')).resolves.toBe('scoped');
    expect(getSlackSecretMock).toHaveBeenCalledTimes(1);
    expect(getSlackSecretMock).toHaveBeenCalledWith('bgagent/abca-a/slack/T1', false, true);
  });

  test('falls back to the legacy secret while it is enabled', async () => {
    getSlackSecretMock.mockResolvedValueOnce(null).mockResolvedValueOnce('legacy');
    await expect(getSlackBotToken('T1')).resolves.toBe('legacy');
    // The scoped miss is quiet because the legacy name follows; the last lookup is not.
    expect(getSlackSecretMock).toHaveBeenNthCalledWith(1, 'bgagent/abca-a/slack/T1', false, true);
    expect(getSlackSecretMock).toHaveBeenNthCalledWith(2, 'bgagent/slack/T1', false, false);
  });

  test('does not fall back once the legacy names are retired', async () => {
    process.env.ABCA_LEGACY_INTEGRATION_SECRETS = 'false';
    getSlackSecretMock.mockResolvedValue(null);
    await expect(getSlackBotToken('T1')).resolves.toBeNull();
    expect(getSlackSecretMock).toHaveBeenCalledTimes(1);
    // Nothing follows, so this miss stays an error.
    expect(getSlackSecretMock).toHaveBeenCalledWith('bgagent/abca-a/slack/T1', false, false);
  });

  test('forwards a forced refresh', async () => {
    getSlackSecretMock.mockResolvedValueOnce('scoped');
    await getSlackBotToken('T1', true);
    expect(getSlackSecretMock).toHaveBeenCalledWith('bgagent/abca-a/slack/T1', true, true);
  });
});
