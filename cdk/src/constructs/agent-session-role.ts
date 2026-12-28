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

import * as bedrock from '@aws-cdk/aws-bedrock-alpha';
import { AspectPriority, Aspects, Duration, Lazy } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { NagSuppressions } from 'cdk-nag';
import { Construct, IConstruct } from 'constructs';

/** S3 key prefixes the agent writes/reads, scoped per tenant. */
const TRACE_KEY_PREFIX = 'traces';
const ATTACHMENT_KEY_PREFIX = 'attachments';
/** Repo-less deliverable artifacts (#248 Phase 3), scoped per task_id. */
const ARTIFACT_KEY_PREFIX = 'artifacts';

/**
 * Properties for {@link AgentSessionRole}.
 */
export interface AgentSessionRoleProps {
  /**
   * Compute roles (AgentCore Runtime ExecutionRole and/or ECS Fargate task
   * role) permitted to assume this SessionRole and pass session tags. These
   * are the only principals trusted to mint scoped credentials, so they bound
   * the trust surface. Both run the same trusted agent code, which sources the
   * `{user_id, repo, task_id}` tag values from the resolved TaskConfig.
   */
  readonly assumingRoles?: iam.IRole[];
  /** Admit deployed backends with admitComputeRole after constructing this role. */
  readonly deferComputeRoleBinding?: boolean;

  /**
   * The four task-scoped DynamoDB tables, all partitioned by `task_id`. The
   * SessionRole receives item-level access constrained by a
   * `dynamodb:LeadingKeys` condition on `aws:PrincipalTag/task_id`, so a
   * session can only touch its own task's rows. Order is irrelevant.
   */
  readonly taskScopedTables: dynamodb.ITable[];

  /**
   * Approvals table: READ-ONLY for the session (its own task's rows). Workers
   * observe human decisions and use the rows in transaction condition checks,
   * but write requests only through the trusted approval writer
   * (`ApprovalRequestService`). Must not also appear in `taskScopedTables`.
   */
  readonly approvalsTable?: dynamodb.ITable;

  /**
   * Trace-artifacts bucket. The agent writes `traces/<user_id>/<task_id>...`;
   * `s3:PutObject` is scoped to the `traces/${aws:PrincipalTag/user_id}/`
   * prefix.
   */
  readonly traceArtifactsBucket: s3.IBucket;

  /**
   * Attachments bucket. The agent reads `attachments/<user_id>/<task_id>/...`;
   * `s3:GetObject*` is scoped to the `attachments/${aws:PrincipalTag/user_id}/`
   * prefix.
   */
  readonly attachmentsBucket: s3.IBucket;

  /**
   * Bedrock models / cross-region inference profiles the agent may invoke
   * (#215, cost attribution). When provided, each is `grantInvoke`-ed to the
   * SessionRole — the **same** grant the compute role receives, so the
   * permission set (including the all-regions foundation-model ARNs a
   * cross-region profile fans out to) stays in lockstep and a cross-region
   * route can never AccessDenied. Model inference run by the Claude Code
   * subprocess is then attributed per `{user_id, repo}` in CUR 2.0 / Cost
   * Explorer via the session tags this role already carries.
   *
   * The compute role keeps its own Bedrock grant: attribution is a billing
   * control that fails open (the credential helper falls back to compute-role
   * creds if the assume-role fails), so model invocation never depends on this.
   * Omit (e.g. isolated construct tests) to skip the Bedrock grant.
   */
  readonly invokableModels?: bedrock.IBedrockInvokable[];
}

/**
 * Per-task SessionRole assumed by the agent for **tenant-data** access.
 *
 * Each task's agent calls `sts:AssumeRole` against this role with session tags
 * `{user_id, repo, task_id}` and uses the short-lived credentials for its
 * DynamoDB and S3 access. The role's policies self-constrain via
 * `aws:PrincipalTag/*` conditions:
 *
 * - DynamoDB item access on the four `task_id`-partitioned tables is gated by
 *   a `dynamodb:LeadingKeys` condition on `aws:PrincipalTag/task_id` (Scan is
 *   deliberately not granted — it ignores leading-keys).
 * - S3 trace writes and attachment reads are scoped to the
 *   `<prefix>/${aws:PrincipalTag/user_id}/` object prefix.
 *
 * The result: a compromised agent session can reach only its own task's data,
 * not other tenants' — enforced at the IAM layer rather than in application
 * code. Backend-agnostic: the same role serves agents booted under either the
 * AgentCore Runtime execution role or the ECS Fargate task role.
 *
 * CloudWatch Logs remains on the compute role (shared, non-tenant access). The
 * compute role *also* keeps `InvokeModel`; this role adds a parallel, session-
 * tagged Bedrock grant (#215) used by the Claude Code subprocess for cost
 * attribution. Long-task safety on the 1-hour-capped chained session is handled
 * by Claude Code's `awsCredentialExport` refresh, and the helper falls back to
 * the compute role if assume fails — so model invocation never breaks.
 */
export class AgentSessionRole extends Construct {
  /** The agent's item reads and writes on its task's rows. No Scan (it ignores leading keys), no DeleteItem, no BatchWriteItem (the agent calls neither). */
  private static readonly DDB_ITEM_ACTIONS = [
    'dynamodb:GetItem',
    'dynamodb:BatchGetItem',
    'dynamodb:Query',
    'dynamodb:PutItem',
    'dynamodb:UpdateItem',
    'dynamodb:ConditionCheckItem',
  ];

  /** The SessionRole. Assumed by the agent at task startup. */
  public readonly role: iam.Role;
  private readonly admittedRoles = new Set<iam.IRole>();

  constructor(scope: Construct, id: string, props: AgentSessionRoleProps) {
    super(scope, id);

    if (!props.assumingRoles?.length && !props.deferComputeRoleBinding) {
      // A SessionRole no principal can assume is dead weight and would
      // synthesize an empty/invalid trust policy. Fail at synth instead.
      throw new Error(
        'AgentSessionRole requires at least one assuming role (the compute role[s] that mint scoped credentials)',
      );
    }

    if (props.assumingRoles?.length && props.deferComputeRoleBinding) {
      throw new Error('Specify assumingRoles or deferComputeRoleBinding, not both');
    }
    this.node.addValidation({ validate: () => this.admittedRoles.size ? [] : ['AgentSessionRole requires an admitted compute role before synthesis'] });
    const firstAssumingRoleArn = props.assumingRoles?.[0]?.roleArn ?? Lazy.string({
      produce: () => {
        const first = this.admittedRoles.values().next().value;
        if (!first) throw new Error('AgentSessionRole requires an admitted compute role before synthesis');
        return first.roleArn;
      },
    });

    // CDK requires assumedBy; additional principals are admitted via
    // admitComputeRole so trust + grant always wire together.
    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ArnPrincipal(firstAssumingRoleArn),
      description:
        'Per-task scoped credentials for ABCA agent tenant-data access '
        + '(DynamoDB task rows + S3 trace/attachment objects), constrained by '
        + 'session tags {user_id, repo, task_id}.',
      // Role chaining (agent assumes this from the compute role) hard-caps the
      // session at 1 hour regardless of this value; set it explicitly so the
      // intent is documented and synth-visible.
      maxSessionDuration: Duration.hours(1),
    });

    // --- DynamoDB: item access gated by task_id leading-key ---
    // One statement per table keeps the resource ARNs explicit. The condition
    // requires the request's partition key (task_id) to equal the session's
    // task_id tag. ForAllValues is required by DynamoDB for LeadingKeys.
    if (props.approvalsTable
      && props.taskScopedTables.some((table) => table.tableArn === props.approvalsTable!.tableArn)) {
      throw new Error('approvalsTable must not appear in taskScopedTables: workers may only read approval records');
    }
    if (props.approvalsTable) {
      this.role.addToPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:ConditionCheckItem'],
        resources: [props.approvalsTable.tableArn],
        conditions: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/task_id}'] },
        },
      }));
    }
    for (const table of props.taskScopedTables) {
      this.role.addToPolicy(
        new iam.PolicyStatement({
          actions: AgentSessionRole.DDB_ITEM_ACTIONS,
          resources: [table.tableArn],
          conditions: {
            'ForAllValues:StringEquals': {
              'dynamodb:LeadingKeys': ['${aws:PrincipalTag/task_id}'],
            },
          },
        }),
      );
    }

    // --- S3 trace writes: scoped to traces/<user_id>/ ---
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [
          props.traceArtifactsBucket.arnForObjects(
            `${TRACE_KEY_PREFIX}/\${aws:PrincipalTag/user_id}/*`,
          ),
        ],
      }),
    );

    // --- S3 attachment reads: scoped to attachments/<user_id>/ ---
    // grantRead-equivalent action set, including version reads (the agent uses
    // GetObjectVersion); scoped by the per-user prefix.
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [
          props.attachmentsBucket.arnForObjects(
            `${ATTACHMENT_KEY_PREFIX}/\${aws:PrincipalTag/user_id}/*`,
          ),
        ],
      }),
    );

    // --- S3 artifact writes: scoped to artifacts/<task_id>/ (#248 Phase 3) ---
    // A repo-less workflow's deliver_artifact step uploads its product here. The
    // key is task_id-scoped (per ADR-014 addendum) — same PrincipalTag the
    // DynamoDB LeadingKeys condition uses — sharing the trace-artifacts bucket.
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [
          props.traceArtifactsBucket.arnForObjects(
            `${ARTIFACT_KEY_PREFIX}/\${aws:PrincipalTag/task_id}/*`,
          ),
        ],
      }),
    );

    // --- Bedrock model invocation: tagged for cost attribution (#215) ---
    // Reuse grantInvoke so this role's Bedrock permissions exactly mirror the
    // compute role's (cross-region profiles fan out to the foundation model in
    // every routed region — replicating that by hand would risk an AccessDenied
    // on a cross-region route). Claude Code assumes this role (via its
    // awsCredentialExport helper) so InvokeModel rides the session's
    // {user_id, repo, task_id} tags, surfacing per-user/repo Bedrock spend in
    // CUR 2.0 / Cost Explorer. No PrincipalTag condition: the tags are for
    // billing attribution, not access scoping, so a condition would add no
    // isolation and only risk breakage.
    for (const invokable of props.invokableModels ?? []) {
      invokable.grantInvoke(this.role);
    }

    // Model-list overrides can spill these grants into managed policies created
    // during synthesis. Visit every policy before cdk-nag, including that late
    // overflow, and allow only the wildcard shapes this construct requires.
    Aspects.of(this.role).add({
      visit(node: IConstruct): void {
        if (!(node instanceof iam.CfnRole || node instanceof iam.CfnPolicy || node instanceof iam.CfnManagedPolicy)) return;
        NagSuppressions.addResourceSuppressions(node, [{
          id: 'AwsSolutions-IAM5',
          reason:
            'Resource wildcards are the per-object suffix under a tenant-scoped '
            + 'prefix (traces/${aws:PrincipalTag/user_id}/*, '
            + 'attachments/${aws:PrincipalTag/user_id}/*, '
            + 'artifacts/${aws:PrincipalTag/task_id}/*). Bedrock grantInvoke uses '
            + 'InvokeModel* for synchronous/streaming invocation and a region '
            + 'wildcard for each literal foundation-model ID routed by a '
            + 'cross-region inference profile, matching the compute role (#215).',
          appliesTo: [
            // cdk-nag renders policy variables as <name> in finding IDs.
            { regex: '/^Resource::[^*?]+/(traces|attachments)/<aws:PrincipalTag/user_id>/\\*$/' },
            { regex: '/^Resource::[^*?]+/artifacts/<aws:PrincipalTag/task_id>/\\*$/' },
            'Action::bedrock:InvokeModel*',
            { regex: '/^Resource::arn:[^*?]+:bedrock:\\*::foundation-model/[^*?]+$/' },
          ],
        }]);
      },
    }, { priority: AspectPriority.MUTATING });

    for (const computeRole of props.assumingRoles ?? []) {
      this.admitComputeRole(computeRole);
    }
  }

  /**
   * Admit a compute role to assume this SessionRole with session tags. Wires
   * both halves AssumeRole requires: trust on this SessionRole and
   * `sts:AssumeRole`/`sts:TagSession` on the compute role's identity policy.
   */
  public admitComputeRole(computeRole: iam.IRole): void {
    if (this.admittedRoles.has(computeRole)) return;
    this.admittedRoles.add(computeRole);
    this.addTrustForComputeRole(computeRole);
    this.grantAssumeToComputeRole(computeRole);
  }

  /** Add bundled AssumeRole + TagSession trust for one compute principal. */
  private addTrustForComputeRole(computeRole: iam.IRole): void {
    this.role.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        principals: [new iam.ArnPrincipal(computeRole.roleArn)],
      }),
    );
  }

  /**
   * Grant a compute role permission to assume this SessionRole and pass
   * session tags. Adds `sts:AssumeRole` + `sts:TagSession` to the grantee's
   * policy (a separate IAM::Policy resource, so no dependency cycle with this
   * role's trust policy).
   */
  private grantAssumeToComputeRole(computeRole: iam.IRole): void {
    computeRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        resources: [this.role.roleArn],
      }),
    );
  }
}
