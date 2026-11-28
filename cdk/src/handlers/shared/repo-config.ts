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

import { GetCommand } from '@aws-sdk/lib-dynamodb';
import type { ComputeBackend } from './compute-backend';
import { logger } from './logger';
import { makeDocClient } from './ua';

/**
 * Per-repository configuration written by the Blueprint CDK construct
 * and read at runtime by the task API gate and the orchestrator.
 */
export type ComputeType = ComputeBackend;

export interface RepoConfig {
  readonly repo: string;
  readonly status: 'active' | 'removed';
  readonly onboarded_at: string;
  readonly updated_at: string;
  readonly compute_type?: ComputeType;
  readonly runtime_arn?: string;
  readonly model_id?: string;
  readonly max_turns?: number;
  readonly max_budget_usd?: number;
  /**
   * Token budget of the memory context that hydration loads for this repo
   * (#447). Written by the Blueprint construct when ``agent.memoryTokenBudget``
   * is supplied. When absent, hydration applies the platform default.
   */
  readonly memory_token_budget?: number;
  readonly system_prompt_overrides?: string;
  readonly github_token_secret_arn?: string;
  readonly poll_interval_ms?: number;
  /**
   * Per-repo build/lint verification commands (#1 build-gate fix). The agent
   * runs these to gate build/lint regressions before opening a PR; default to
   * ``mise run build`` / ``mise run lint`` when unset. Set for non-mise repos
   * (e.g. ``npm run build``) so build-regression gating actually works.
   */
  readonly build_command?: string;
  readonly lint_command?: string;
  readonly egress_allowlist?: string[];
  readonly cedar_policies?: string[];
  /**
   * Cedar HITL: per-blueprint override for the per-task approval-gate cap
   * (design decision #13, §4 step 5). Written by the Blueprint construct
   * when ``security.approvalGateCap`` is supplied. Read by
   * ``create-task-core`` at submit-time and persisted onto the TaskRecord
   * so mid-task blueprint edits do not shift the cap beneath a running
   * task. Absent when the blueprint did not configure it — the submit
   * path falls back to the platform default of 50.
   */
  readonly approval_gate_cap?: number;
  /**
   * Registry (#246) ``registry://`` refs for MCP servers pinned by the
   * blueprint. Resolved by the orchestrator at task start and merged into the
   * agent's ``.mcp.json``.
   */
  readonly mcp_servers?: string[];
  /** Registry (#246) Cedar policy module refs; resolved cedar_text is merged
   *  into the ``cedar_policies`` payload. */
  readonly cedar_policy_modules?: string[];
  /** Registry (#246) skill refs; resolved prompt fragments append to the
   *  system prompt. */
  readonly skills?: string[];
}

/**
 * Merged blueprint config used by the orchestrator. Combines per-repo
 * settings with platform defaults.
 */
export interface BlueprintConfig {
  readonly compute_type: ComputeType;
  readonly runtime_arn?: string;
  readonly model_id?: string;
  readonly max_turns?: number;
  readonly max_budget_usd?: number;
  /** Per-repo memory token budget (#447) surfaced from RepoConfig; hydration applies the platform default when unset. */
  readonly memory_token_budget?: number;
  readonly system_prompt_overrides?: string;
  readonly github_token_secret_arn?: string;
  readonly poll_interval_ms?: number;
  /** Per-repo build/lint verification commands (#1). Default mise when unset. The orchestrator threads these into the agent payload. */
  readonly build_command?: string;
  readonly lint_command?: string;
  readonly egress_allowlist?: string[];
  readonly cedar_policies?: string[];
  /**
   * Cedar HITL: per-blueprint approval-gate cap override. Surfaced from
   * RepoConfig so downstream consumers (admission, orchestrator payload)
   * can reason about cap-aware dispatching without a second RepoTable
   * GetItem. ``create-task-core`` is the authoritative resolver — this
   * field is informational for the runtime path.
   */
  readonly approval_gate_cap?: number;
  /**
   * Registry (#246) MCP server ``registry://`` refs surfaced from RepoConfig so
   * the orchestrator can resolve + merge them into the agent payload.
   */
  readonly mcp_servers?: string[];
  /** Registry (#246) Cedar policy module refs surfaced from RepoConfig. */
  readonly cedar_policy_modules?: string[];
  /** Registry (#246) skill refs surfaced from RepoConfig. */
  readonly skills?: string[];
}

const ddb = makeDocClient();

/**
 * Combined result of a single RepoTable GetItem used by the submit
 * path. ``onboarded`` is true when a row exists with ``status=active``,
 * false otherwise; ``config`` is the full RepoConfig when onboarded,
 * null otherwise.
 *
 * One ``lookupRepo`` call gives the submit flow both the gate verdict
 * and the blueprint cap; the convenience ``loadRepoConfig`` helper below
 * delegates to it so call sites that only want the config stay readable.
 */
export interface RepoLookupResult {
  readonly onboarded: boolean;
  readonly config: RepoConfig | null;
}

/**
 * Single-GetItem repo lookup used by the task submit path (design
 * §7.3). Returns both the onboarding verdict and the full RepoConfig
 * so create-task-core can gate AND resolve the blueprint
 * approval-gate cap without issuing a second read.
 *
 * Semantics:
 *   - ``REPO_TABLE_NAME`` unset or empty → throws inside a Lambda function (the
 *     runtime sets ``AWS_LAMBDA_FUNCTION_NAME``). Elsewhere, as in tests,
 *     ``{ onboarded: true, config: null }``: the onboarding gate is disabled.
 *   - Row missing → ``{ onboarded: false, config: null }``.
 *   - Row present but ``status != 'active'`` → ``{ onboarded: false, config: null }``.
 *   - Row present with ``status = 'active'`` → ``{ onboarded: true, config }``.
 *
 * @param repo - the "owner/repo" string.
 */
export async function lookupRepo(repo: string): Promise<RepoLookupResult> {
  const tableName = process.env.REPO_TABLE_NAME;
  if (!tableName) {
    if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
      logger.error('REPO_TABLE_NAME not configured: repo lookup refused', { repo, metric_type: 'admission_misconfiguration' });
      throw new Error(`Unable to look up repo config for '${repo}': the repo table is not configured`);
    }
    logger.warn('REPO_TABLE_NAME not configured — onboarding gate disabled, all repos allowed', { repo });
    return { onboarded: true, config: null };
  }

  try {
    const result = await ddb.send(new GetCommand({
      TableName: tableName,
      Key: { repo },
    }));

    if (!result.Item) {
      return { onboarded: false, config: null };
    }

    const config = result.Item as RepoConfig;
    if (config.status !== 'active') {
      logger.info('Repo config found but status is not active, ignoring', { repo, status: config.status });
      return { onboarded: false, config: null };
    }

    return { onboarded: true, config };
  } catch (err) {
    logger.error('Failed to look up repo config', {
      repo,
      table: tableName,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new Error(`Unable to look up repo config for '${repo}': ${String(err)}`);
  }
}

/**
 * Load the full RepoConfig for a repository. Thin wrapper over
 * ``lookupRepo`` for call sites that only need the config (e.g. the
 * orchestrator). Returns null when the repo is not onboarded or, outside
 * a Lambda function, the table is unset; the submit path prefers
 * ``lookupRepo`` directly.
 * @param repo - the "owner/repo" string.
 */
export async function loadRepoConfig(repo: string): Promise<RepoConfig | null> {
  const { config } = await lookupRepo(repo);
  return config;
}
