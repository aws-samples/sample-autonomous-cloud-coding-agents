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

import {
  formatLedgerRef,
  githubTargetRef,
  indexNamespace,
  memberLabel,
  parseLedgerRef,
  recordIndexKeys,
  recordPk,
  runPk,
  targetPk,
  versionSk,
} from '../../../../src/handlers/shared/memory-kernel/ledger';

describe('memory kernel ledger keys', () => {
  test('zero-pads version sort keys so all versions of a record sort together', () => {
    expect(versionSk(1)).toBe('V#000001');
    expect(versionSk(42)).toBe('V#000042');
    expect([versionSk(10), versionSk(9)].sort()).toEqual(['V#000009', 'V#000010']);
  });

  test('prefixes every partition key with the factory id', () => {
    expect(recordPk('f-default', 'ep_01')).toBe('FAC#f-default#REC#ep_01');
    expect(runPk('f-default', 'task-1')).toBe('FAC#f-default#RUN#task-1');
    expect(targetPk('f-default', 'scm:github:org/repo')).toBe('FAC#f-default#PTGT#scm:github:org/repo');
  });

  test('builds GSI1 (status) and GSI2 (target, layer, status, time) keys for a status', () => {
    const keys = recordIndexKeys(
      {
        id: 'ep_01',
        version: 2,
        layer: 'M1',
        created_at: '2026-11-01T00:00:00.000Z',
        scope: { factory: 'f-default', target: 't-01', work_item: null },
      },
      'revoked',
      '2026-11-02T00:00:00.000Z',
    );
    expect(keys).toEqual({
      GSI1PK: 'FAC#f-default#STATUS#revoked',
      GSI1SK: 'REVAL#2026-11-02T00:00:00.000Z#ep_01#V#000002',
      GSI2PK: 'FAC#f-default#TGT#t-01',
      GSI2SK: 'L#M1#S#revoked#2026-11-01T00:00:00.000Z#ep_01#V#000002',
    });
  });

  test('lower-cases the GitHub target ref (repo names are case-insensitive)', () => {
    expect(githubTargetRef('AWS-Samples/My.Repo')).toBe('scm:github:aws-samples/my.repo');
  });

  test('builds index namespaces from ledger ids only', () => {
    expect(indexNamespace('f-default', 't-01J6R8', 'M1')).toBe('/f-default/t-01J6R8/m1/');
  });

  test('round-trips {id}@{version} ledger refs and rejects malformed ones', () => {
    expect(parseLedgerRef(formatLedgerRef('ep_01J8F2', 3))).toEqual({ recordId: 'ep_01J8F2', version: 3 });
    for (const bad of ['', 'ep_01', 'ep_01@0', 'ep_01@x', 'mem-0c9d@1', 'ep_01@1@2', 'ep_0#1@1']) {
      expect(parseLedgerRef(bad)).toBeUndefined();
    }
  });

  test('labels members by layer, never by content', () => {
    expect(memberLabel('M1')).toBe('M1 episode');
  });
});
