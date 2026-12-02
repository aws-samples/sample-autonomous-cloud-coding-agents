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

import { App, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { MemoryLedgerTable } from '../../src/constructs/memory-ledger-table';
import { LEDGER_INDEX } from '../../src/handlers/shared/memory-kernel/ledger';

describe('MemoryLedgerTable', () => {
  let template: Template;

  beforeAll(() => {
    const app = new App();
    const stack = new Stack(app, 'TestStack');
    new MemoryLedgerTable(stack, 'MemoryLedgerTable');
    template = Template.fromStack(stack);
  });

  test('creates one single-table ledger keyed by generic PK (HASH) + SK (RANGE)', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 1);
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
    });
  });

  test('uses PAY_PER_REQUEST billing with point-in-time recovery on', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
  });

  test('retains the table on delete or replacement by default, with a generated name (the audit record)', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'RetainExceptOnCreate',
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({ TableName: Match.absent() }),
    });
  });

  test('has no TTL and no stream (archive is a status change, nothing consumes changes)', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TimeToLiveSpecification: Match.absent(),
      StreamSpecification: Match.absent(),
    });
  });

  test('defines GSI1 (status) and GSI2 (target) with the operator-view INCLUDE projection', () => {
    const projection = {
      ProjectionType: 'INCLUDE',
      NonKeyAttributes: Match.arrayWith(['id', 'version', 'layer', 'status', 'created_at', 'expires_at']),
    };
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'GSI1',
          KeySchema: [
            { AttributeName: 'GSI1PK', KeyType: 'HASH' },
            { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
          ],
          Projection: projection,
        }),
        Match.objectLike({
          IndexName: 'GSI2',
          KeySchema: [
            { AttributeName: 'GSI2PK', KeyType: 'HASH' },
            { AttributeName: 'GSI2SK', KeyType: 'RANGE' },
          ],
          Projection: projection,
        }),
      ]),
    });
  });

  test('defines GSI3 (events and target list) projecting all attributes', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'GSI3',
          KeySchema: [
            { AttributeName: 'GSI3PK', KeyType: 'HASH' },
            { AttributeName: 'GSI3SK', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        }),
      ]),
    });
  });

  test('index names match the kernel module constants', () => {
    expect(MemoryLedgerTable.STATUS_INDEX).toBe(LEDGER_INDEX.status);
    expect(MemoryLedgerTable.TARGET_INDEX).toBe(LEDGER_INDEX.target);
    expect(MemoryLedgerTable.EVENT_INDEX).toBe(LEDGER_INDEX.event);
  });
});

describe('MemoryLedgerTable with custom props', () => {
  test('accepts a custom removal policy, table name and PITR setting', () => {
    const app = new App();
    const stack = new Stack(app, 'TestStack');
    new MemoryLedgerTable(stack, 'MemoryLedgerTable', {
      tableName: 'backgroundagent-dev-memory-ledger',
      removalPolicy: RemovalPolicy.DESTROY,
      pointInTimeRecovery: false,
    });
    const template = Template.fromStack(stack);
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Delete',
      UpdateReplacePolicy: 'Delete',
    });
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'backgroundagent-dev-memory-ledger',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
    });
  });
});
