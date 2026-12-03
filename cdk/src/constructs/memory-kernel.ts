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

import * as path from 'path';
import { Duration, Stack } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';
import { MEMORY_KERNEL_TIMEOUT_SECONDS } from '../handlers/shared/memory-kernel/ledger';
import { MemoryLedgerTable } from './memory-ledger-table';

/** Kernel Lambda memory (MB). */
const KERNEL_MEMORY_MB = 512;
/** Admin Lambda timeout: a revoke lists every run that loaded the record. */
const ADMIN_TIMEOUT_SECONDS = 60;
const ADMIN_MEMORY_MB = 256;

/** Read-path Lambda: memory (MB) and timeout (s). */
const READ_MEMORY_MB = 256;
const READ_TIMEOUT_SECONDS = 10;

/**
 * Properties for MemoryKernel construct.
 */
export interface MemoryKernelProps {
  /** TaskTable: the kernel reads the run's own record (callers pass only its id). */
  readonly taskTable: dynamodb.ITable;

  /**
   * TaskEvents: at finalize the kernel reads the run's ``agent_tool_call``
   * events (Query only, no write) for the inputs the run reports itself.
   */
  readonly taskEventsTable: dynamodb.ITable;

  /** The AgentCore Memory used as the retrieval index. */
  readonly memoryId: string;
  readonly memoryArn: string;

  /**
   * Bucket the agent uploads run debriefs to (``artifacts/{task_id}/``). The
   * kernel may read that prefix only (see trace-artifacts-bucket.ts).
   */
  readonly artifactsBucket: s3.IBucket;

  /** Bedrock Guardrail that screens each assembled pack (required: no pack is served unscreened). */
  readonly guardrailId: string;
  readonly guardrailVersion: string;
}

/**
 * Memory kernel PoC: the memory subsystem as one deployable unit, the ledger
 * table plus the kernel Lambda that is the only principal granted the ledger
 * and the retrieval index (design "Orchestrator calls": the orchestrator's
 * role holds no ledger or index grant).
 *
 * Callers get ``lambda:InvokeFunction`` through {@link grantInvoke} and pass a
 * run id; no other grant reaches memory. The execution role's trust policy
 * admits only the Lambda service. The kernel trusts the run's TaskTable
 * record (written at admission) for its target, principal and inputs, so the
 * orchestrator, which can update that table, stays in the kernel's trust zone
 * as the design assumes. The run's TaskEvents rows are written by the agent
 * itself, so the kernel treats its tool-call events as self-reported: they
 * can quarantine a claim, never vouch for one.
 *
 * A second Lambda, the kernel admin (``adminFn``), runs the operator
 * operations (list, show a run, who loaded, revoke, release). Nothing in the
 * stack may invoke it, so the orchestrator cannot revoke or release; operators
 * invoke it with their own credentials. A third, the read path (``readFn``),
 * serves the viewer's read-only queries under the same rule.
 */
export class MemoryKernel extends Construct {
  public readonly ledger: MemoryLedgerTable;
  public readonly fn: lambda.NodejsFunction;
  public readonly adminFn: lambda.NodejsFunction;
  /**
   * The kernel read path: serves the read-only ``/memory/*``
   * queries for the local memory viewer. Its role can only read the ledger and
   * the TaskTable; nothing in the stack may invoke it. Operators invoke it with
   * their own credentials.
   */
  public readonly readFn: lambda.NodejsFunction;

  constructor(scope: Construct, id: string, props: MemoryKernelProps) {
    super(scope, id);

    this.ledger = new MemoryLedgerTable(this, 'Ledger');

    this.fn = new lambda.NodejsFunction(this, 'KernelFn', {
      entry: path.join(__dirname, '..', 'handlers', 'memory-kernel.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(MEMORY_KERNEL_TIMEOUT_SECONDS),
      memorySize: KERNEL_MEMORY_MB,
      environment: {
        // md/ solution-attribution label (#319).
        ABCA_COMPONENT: 'memory',
        MEMORY_LEDGER_TABLE_NAME: this.ledger.table.tableName,
        TASK_TABLE_NAME: props.taskTable.tableName,
        TASK_EVENTS_TABLE_NAME: props.taskEventsTable.tableName,
        MEMORY_ID: props.memoryId,
        ARTIFACTS_BUCKET_NAME: props.artifactsBucket.bucketName,
        GUARDRAIL_ID: props.guardrailId,
        GUARDRAIL_VERSION: props.guardrailVersion,
      },
      bundling: {
        // Bundle @aws-sdk/client-bedrock-agentcore: its newer commands are not
        // in the Lambda runtime's pinned SDK (see task-orchestrator.ts).
        externalModules: [
          '@aws-sdk/client-bedrock-runtime',
          '@aws-sdk/client-dynamodb',
          '@aws-sdk/lib-dynamodb',
          '@aws-sdk/util-dynamodb',
        ],
      },
    });

    this.ledger.table.grantReadWriteData(this.fn);
    props.taskTable.grantReadData(this.fn);
    // The run's tool-call events: Query on the table alone, no write.
    props.taskEventsTable.grant(this.fn, 'dynamodb:Query');
    // Index: retrieval (loader) and record creation (writer, active episodes only).
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:RetrieveMemoryRecords', 'bedrock-agentcore:BatchCreateMemoryRecords'],
      resources: [props.memoryArn],
    }));
    // Run debriefs: read-only, on the artifacts/ prefix alone, never the bucket.
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [props.artifactsBucket.arnForObjects('artifacts/*')],
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:ApplyGuardrail'],
      resources: [Stack.of(this).formatArn({ service: 'bedrock', resource: 'guardrail', resourceName: props.guardrailId })],
    }));

    this.readFn = new lambda.NodejsFunction(this, 'ReadFn', {
      entry: path.join(__dirname, '..', 'handlers', 'memory-read.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(READ_TIMEOUT_SECONDS),
      memorySize: READ_MEMORY_MB,
      environment: {
        // md/ solution-attribution label (#319).
        ABCA_COMPONENT: 'memory',
        MEMORY_LEDGER_TABLE_NAME: this.ledger.table.tableName,
        TASK_TABLE_NAME: props.taskTable.tableName,
      },
      bundling: {
        externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb', '@aws-sdk/util-dynamodb'],
      },
    });
    // Read-only by grant, not only by code: no write, index, S3 or Bedrock access.
    // Scan backs only the PoC's run list (/poc/runs); task rows are read by key.
    this.ledger.table.grant(this.readFn, 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:BatchGetItem', 'dynamodb:Scan');
    props.taskTable.grant(this.readFn, 'dynamodb:BatchGetItem');

    NagSuppressions.addResourceSuppressions(this.readFn, [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AWSLambdaBasicExecutionRole is required for CloudWatch Logs access',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'DynamoDB index/* wildcards generated by CDK Table.grant for the ledger GSIs and TaskTable',
      },
    ], true);

    NagSuppressions.addResourceSuppressions(this.fn, [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AWSLambdaBasicExecutionRole is required for CloudWatch Logs access',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'DynamoDB index/* wildcards generated by CDK grantReadWriteData/grantReadData for the ledger GSIs and TaskTable',
      },
    ], true);

    this.adminFn = new lambda.NodejsFunction(this, 'AdminFn', {
      entry: path.join(__dirname, '..', 'handlers', 'memory-kernel-admin.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(ADMIN_TIMEOUT_SECONDS),
      memorySize: ADMIN_MEMORY_MB,
      environment: {
        ABCA_COMPONENT: 'memory',
        MEMORY_LEDGER_TABLE_NAME: this.ledger.table.tableName,
        TASK_TABLE_NAME: props.taskTable.tableName,
        MEMORY_ID: props.memoryId,
      },
      bundling: {
        externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb', '@aws-sdk/util-dynamodb'],
      },
    });
    // Ledger: reads, queries, and the conditional writes behind revoke and
    // release. No delete or batch write: the ledger is the audit record.
    this.ledger.table.grant(this.adminFn, 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem');
    // Task rows: who-loaded and run views show each run's status and PR.
    props.taskTable.grant(this.adminFn, 'dynamodb:GetItem');
    // Index: release indexes the record, and revoke deletes its entry (best
    // effort: the ledger's tombstone decides). No other role may delete entries.
    this.adminFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:BatchCreateMemoryRecords', 'bedrock-agentcore:BatchDeleteMemoryRecords'],
      resources: [props.memoryArn],
    }));
    NagSuppressions.addResourceSuppressions(this.adminFn, [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AWSLambdaBasicExecutionRole is required for CloudWatch Logs access',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'DynamoDB index/* wildcards generated by CDK Table.grant for the ledger GSIs and TaskTable',
      },
    ], true);
  }

  /** Let ``grantee`` call the kernel (its only way to reach memory). */
  public grantInvoke(grantee: iam.IGrantable): iam.Grant {
    return this.fn.grantInvoke(grantee);
  }
}
