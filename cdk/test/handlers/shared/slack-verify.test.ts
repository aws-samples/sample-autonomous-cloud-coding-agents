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
import { logger } from '../../../src/handlers/shared/logger';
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

  test('logs a missing secret as an error, or as info when another name follows', async () => {
    const notFound = Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
    const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    try {
      smSendMock.mockRejectedValue(notFound);
      await expect(getSlackSecret(BOT_TOKEN_SECRET)).resolves.toBeNull();
      expect(error).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();

      error.mockClear();
      await expect(getSlackSecret(BOT_TOKEN_SECRET, false, true)).resolves.toBeNull();
      expect(error).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
      info.mockRestore();
    }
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
