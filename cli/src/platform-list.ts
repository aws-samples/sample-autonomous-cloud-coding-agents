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
  CloudFormationClient,
  ListStacksCommand,
  type StackStatus,
  type StackSummary,
} from '@aws-sdk/client-cloudformation';
import { tryLoadConfig } from './config';
import { CliError } from './errors';
import { makeClient } from './ua';

/**
 * Template description of the stack that is an ABCA deployment (`AgentStack`, cdk/src/main.ts).
 * The network and console stacks of a split topology carry their own descriptions, so they are
 * not deployments: the deployment is named by the stack that has this one.
 */
export const DEPLOYMENT_STACK_DESCRIPTION = 'ABCA Development Stack (uksb-wt64nei4u6)';

/** Every status but DELETE_COMPLETE: ListStacks otherwise returns deleted stacks for 90 days. */
const LIVE_STACK_STATUSES: StackStatus[] = [
  'CREATE_IN_PROGRESS', 'CREATE_FAILED', 'CREATE_COMPLETE',
  'ROLLBACK_IN_PROGRESS', 'ROLLBACK_FAILED', 'ROLLBACK_COMPLETE',
  'DELETE_IN_PROGRESS', 'DELETE_FAILED',
  'UPDATE_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_COMPLETE',
  'UPDATE_FAILED', 'UPDATE_ROLLBACK_IN_PROGRESS', 'UPDATE_ROLLBACK_FAILED',
  'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_ROLLBACK_COMPLETE',
  'REVIEW_IN_PROGRESS', 'IMPORT_IN_PROGRESS', 'IMPORT_COMPLETE',
  'IMPORT_ROLLBACK_IN_PROGRESS', 'IMPORT_ROLLBACK_FAILED', 'IMPORT_ROLLBACK_COMPLETE',
];

export interface DeploymentEntry {
  readonly stack_name: string;
  readonly status: string;
  /** ISO 8601 time of the last update, else of creation for a stack never updated. */
  readonly last_updated: string | null;
  /** True for the deployment `~/.bgagent/config.json` points the CLI at. */
  readonly configured: boolean;
}

function isDeployment(summary: StackSummary): boolean {
  // ParentId is set on a nested stack; its template is not the deployment's.
  return !summary.ParentId
    && !summary.RootId
    && summary.TemplateDescription === DEPLOYMENT_STACK_DESCRIPTION;
}

/**
 * List the ABCA deployments in a Region: live, top-level stacks whose template carries
 * {@link DEPLOYMENT_STACK_DESCRIPTION}. Read-only (`cloudformation:ListStacks`). Sorted by name.
 * `configured` marks the stack the CLI is configured for in that Region.
 */
export async function listDeployments(region: string): Promise<DeploymentEntry[]> {
  const cf = makeClient(CloudFormationClient, { region });
  const config = tryLoadConfig();
  const configuredName = config?.stack_name?.trim();
  const configuredHere = !config?.region || config.region === region;
  const found: StackSummary[] = [];
  try {
    let nextToken: string | undefined;
    do {
      const page = await cf.send(new ListStacksCommand({
        StackStatusFilter: LIVE_STACK_STATUSES,
        NextToken: nextToken,
      }));
      found.push(...(page.StackSummaries ?? []).filter(isDeployment));
      nextToken = page.NextToken;
    } while (nextToken);
  } catch (err) {
    throw new CliError(
      `Could not list stacks in ${region}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return found
    .filter((s): s is StackSummary & { StackName: string } => Boolean(s.StackName))
    .map((s) => ({
      stack_name: s.StackName,
      status: s.StackStatus ?? 'UNKNOWN',
      last_updated: (s.LastUpdatedTime ?? s.CreationTime)?.toISOString() ?? null,
      configured: configuredHere && s.StackName === configuredName,
    }))
    .sort((a, b) => a.stack_name.localeCompare(b.stack_name));
}
