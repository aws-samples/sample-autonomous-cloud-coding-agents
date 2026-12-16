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
import { App } from 'aws-cdk-lib';
import { propelAuthFromContext } from '../../src/deployment/propelauth';

const pem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  .publicKey.export({ type: 'spki', format: 'pem' }).toString();
const base64 = (text: string) => Buffer.from(text).toString('base64');

function read(context: Record<string, string>) {
  return propelAuthFromContext(new App({ context }).node);
}

describe('propelAuthFromContext', () => {
  test('none set: no PropelAuth', () => {
    expect(read({})).toBeUndefined();
  });

  test('all set: the issuer, the decoded key and the org', () => {
    expect(read({
      propelAuthIssuer: 'https://auth.example.com',
      propelAuthVerifierKey: base64(pem),
      propelAuthOrgId: 'org-1',
    })).toEqual({ issuer: 'https://auth.example.com', verifierKeyPem: pem, orgId: 'org-1' });
  });

  test('some set: refused, so a stack never trusts half a configuration', () => {
    expect(() => read({ propelAuthIssuer: 'https://auth.example.com', propelAuthOrgId: 'org-1' }))
      .toThrow('PropelAuth needs all of propelAuthIssuer, propelAuthVerifierKey, propelAuthOrgId, or none.');
  });

  test('refuses an issuer that tokens would never carry', () => {
    for (const issuer of ['http://auth.example.com', 'https://auth.example.com/', 'auth.example.com']) {
      expect(() => read({ propelAuthIssuer: issuer, propelAuthVerifierKey: base64(pem), propelAuthOrgId: 'org-1' }))
        .toThrow('propelAuthIssuer must be https://<auth host>');
    }
  });

  test('refuses a key that is not a base64 PEM RSA public key', () => {
    const issuer = 'https://auth.example.com';
    expect(() => read({ propelAuthIssuer: issuer, propelAuthVerifierKey: pem, propelAuthOrgId: 'org-1' }))
      .toThrow('propelAuthVerifierKey must be a base64-encoded PEM public key.');
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => read({ propelAuthIssuer: issuer, propelAuthVerifierKey: base64(ec), propelAuthOrgId: 'org-1' }))
      .toThrow('propelAuthVerifierKey must be an RSA key, got ec.');
  });
});
