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

import * as crypto from 'crypto';

const smSendMock = jest.fn();
jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: jest.fn(() => ({ send: smSendMock })),
  GetSecretValueCommand: jest.fn((input) => ({ input })),
}));

// Imported after the mock is registered.
import {
  getSlackSecret,
  invalidateSlackSecretCache,
  verifySlackRequest,
  verifySlackSignature,
} from '../../../src/handlers/shared/slack-verify';

describe('getSlackSecret', () => {
  const BOT_TOKEN_SECRET = 'bgagent/slack/T1';

  beforeEach(() => {
    smSendMock.mockReset();
    invalidateSlackSecretCache(BOT_TOKEN_SECRET);
  });

  test('returns null for a secret that is scheduled for deletion', async () => {
    // A workspace removed the app: its bot token is deleted with a recovery
    // window, and until that ends GetSecretValue answers with this error
    // instead of ResourceNotFoundException.
    smSendMock.mockRejectedValueOnce(Object.assign(
      new Error("You can't perform this operation on the secret because it was marked for deletion."),
      { name: 'InvalidRequestException' },
    ));

    await expect(getSlackSecret(BOT_TOKEN_SECRET)).resolves.toBeNull();
  });

  test('rethrows the same error for a secret that is not a bot token', async () => {
    // The signing secret and the OAuth credentials are read by ARN. Absent
    // means "not populated yet" to their callers, and in that state the
    // events endpoint answers a url_verification without a signature: a
    // signing secret that cannot be read must stay an error.
    smSendMock.mockRejectedValueOnce(Object.assign(
      new Error("You can't perform this operation on the secret because it was marked for deletion."),
      { name: 'InvalidRequestException' },
    ));

    await expect(
      getSlackSecret('arn:aws:secretsmanager:us-east-1:123456789012:secret:SigningSecret-AbCdEf'),
    ).rejects.toThrow('marked for deletion');
  });

  test('rethrows an InvalidRequestException that is not about a pending deletion', async () => {
    smSendMock.mockRejectedValueOnce(Object.assign(
      new Error('The request is not valid for the current state of the secret.'),
      { name: 'InvalidRequestException' },
    ));

    await expect(getSlackSecret(BOT_TOKEN_SECRET)).rejects.toThrow('not valid for the current state');
  });
});

describe('verifySlackSignature', () => {
  const signingSecret = 'test-signing-secret-abc123';

  function makeSignature(timestamp: string, body: string): string {
    const basestring = `v0:${timestamp}:${body}`;
    return 'v0=' + crypto.createHmac('sha256', signingSecret).update(basestring).digest('hex');
  }

  function currentTimestamp(): string {
    return String(Math.floor(Date.now() / 1000));
  }

  afterEach(() => jest.restoreAllMocks());

  test('accepts valid signature with current timestamp', () => {
    const ts = currentTimestamp();
    const body = 'token=abc&command=/bgagent&text=help';
    const sig = makeSignature(ts, body);

    expect(verifySlackSignature(signingSecret, sig, ts, body)).toBe(true);
  });

  test('rejects invalid signature', () => {
    const ts = currentTimestamp();
    const body = 'token=abc&command=/bgagent&text=help';
    const sig = 'v0=0000000000000000000000000000000000000000000000000000000000000000';

    expect(verifySlackSignature(signingSecret, sig, ts, body)).toBe(false);
  });

  test('rejects stale timestamp (older than 5 minutes)', () => {
    const staleTs = String(Math.floor(Date.now() / 1000) - 400);
    const body = 'test-body';
    const sig = makeSignature(staleTs, body);

    expect(verifySlackSignature(signingSecret, sig, staleTs, body)).toBe(false);
  });

  test('rejects non-numeric timestamp', () => {
    expect(verifySlackSignature(signingSecret, 'v0=abc', 'not-a-number', 'body')).toBe(false);
  });

  test('rejects signature with wrong length', () => {
    const ts = currentTimestamp();
    expect(verifySlackSignature(signingSecret, 'v0=short', ts, 'body')).toBe(false);
  });

  test('rejects modified body', () => {
    const ts = currentTimestamp();
    const body = 'original-body';
    const sig = makeSignature(ts, body);

    expect(verifySlackSignature(signingSecret, sig, ts, 'tampered-body')).toBe(false);
  });

  // Empty-secret fail-open guard, mirroring the GitHub/Linear verifiers:
  // HMAC('', input) is computable by anyone — an empty signing secret must
  // never produce an accepted signature.
  test('rejects empty signingSecret even with a matching empty-key HMAC', () => {
    const ts = currentTimestamp();
    const body = 'token=abc&command=/bgagent&text=help';
    const forged = 'v0=' + crypto.createHmac('sha256', '').update(`v0:${ts}:${body}`).digest('hex');

    expect(verifySlackSignature('', forged, ts, body)).toBe(false);
  });

  test('rejects whitespace-only signingSecret', () => {
    const ts = currentTimestamp();
    const body = 'token=abc&command=/bgagent&text=help';
    const forged = 'v0=' + crypto.createHmac('sha256', '   ').update(`v0:${ts}:${body}`).digest('hex');

    expect(verifySlackSignature('   ', forged, ts, body)).toBe(false);
  });

  // The worked example of Slack's "Verifying requests from Slack": the
  // signature is the published one, not one that makeSignature made.
  test("accepts the signature of Slack's published example at its timestamp", () => {
    const publishedSecret = '8f742231b10e8888abcd99yyyzzz85a5';
    const ts = '1531420618';
    const body = [
      'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V',
      '&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=',
      '&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F',
      '397700885554', // gitleaks:allow -- a number of Slack's published example, not an account id
      '%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=',
      '398738663015', // gitleaks:allow -- a number of Slack's published example, not an account id
      '.47445629121.803a0bc887a14d10d2c447fce8b6703c',
    ].join('');
    const sig = 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503';
    jest.spyOn(Date, 'now').mockReturnValue(Number(ts) * 1000);

    expect(verifySlackSignature(publishedSecret, sig, ts, body)).toBe(true);
  });

  test.each([[-300, true], [-301, false], [300, true], [301, false]])(
    'the replay window is 300 s either way: a request stamped %i s from the clock gives %s',
    (offset, accepted) => {
      const now = 1_700_000_000;
      jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
      const ts = String(now + offset);
      const body = 'token=abc&command=/bgagent&text=help';

      expect(verifySlackSignature(signingSecret, makeSignature(ts, body), ts, body)).toBe(accepted);
    },
  );
});

describe('verifySlackRequest', () => {
  const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123:secret:bgagent/slack/signing-XYZ';

  function signWith(secret: string, timestamp: string, body: string): string {
    return 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
  }

  beforeEach(() => {
    smSendMock.mockReset();
    invalidateSlackSecretCache(SECRET_ARN);
  });

  test('verifies with cached secret on first call', async () => {
    const secret = 'cached-secret';
    smSendMock.mockResolvedValueOnce({ SecretString: secret });

    const ts = String(Math.floor(Date.now() / 1000));
    const body = 'token=abc';
    const sig = signWith(secret, ts, body);

    expect(await verifySlackRequest(SECRET_ARN, sig, ts, body)).toBe(true);
    expect(smSendMock).toHaveBeenCalledTimes(1);
  });

  test('refetches and verifies when cached secret was rotated out', async () => {
    // First fetch: stale secret (will fail verification).
    // Second fetch (forced refresh): rotated secret (succeeds).
    smSendMock
      .mockResolvedValueOnce({ SecretString: 'stale-secret' })
      .mockResolvedValueOnce({ SecretString: 'rotated-secret' });

    const ts = String(Math.floor(Date.now() / 1000));
    const body = 'token=abc';
    const sig = signWith('rotated-secret', ts, body);

    expect(await verifySlackRequest(SECRET_ARN, sig, ts, body)).toBe(true);
    expect(smSendMock).toHaveBeenCalledTimes(2);
  });

  test('does not re-verify when refreshed secret is identical to cached one', async () => {
    const secret = 'same-secret';
    smSendMock
      .mockResolvedValueOnce({ SecretString: secret })
      .mockResolvedValueOnce({ SecretString: secret });

    const ts = String(Math.floor(Date.now() / 1000));
    const body = 'token=abc';
    const sig = 'v0=deadbeef';

    expect(await verifySlackRequest(SECRET_ARN, sig, ts, body)).toBe(false);
    expect(smSendMock).toHaveBeenCalledTimes(2);
  });

  test('returns false when secret cannot be fetched', async () => {
    smSendMock.mockRejectedValue(Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' }));

    const ts = String(Math.floor(Date.now() / 1000));
    expect(await verifySlackRequest(SECRET_ARN, 'v0=whatever', ts, 'body')).toBe(false);
  });
});
