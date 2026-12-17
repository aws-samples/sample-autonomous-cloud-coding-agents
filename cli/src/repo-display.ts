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
  describeComputeDeployment,
  resolveRepositoryCompute,
  type ComputeDeployment,
  type ComputeDeploymentStatus,
} from './compute-substrate';
import type { GithubTokenSecretSource } from './github-token';
import { geoPrefixOf } from './model-id';
import { redactSecretArn } from './operator-context';
import { RepoCliChange, RepoConfigRow } from './repo-lookup';
import { REPO_SETTINGS } from './repo-settings';

export type FieldSource = 'blueprint' | 'platform';

/** Stack outputs + constants used to resolve platform defaults for display. */
export interface PlatformStackContext {
  readonly deployment: ComputeDeployment;
  readonly runtimeArn: string | null;
  readonly githubTokenSecretArn: string | null;
  /** The stack's `BedrockGeoRegion` output; null on a stack that predates it. */
  readonly bedrockGeoRegion: string | null;
}

/**
 * Platform defaults when a Blueprint field is absent from RepoTable.
 * Keep aligned with ``docs/design/REPO_ONBOARDING.md`` and orchestrator merge logic.
 */
export const PLATFORM_REPO_DEFAULTS = {
  compute_type: 'agentcore',
  /**
   * The model a repo gets when it pins none — the cross-region inference profile
   * the runtime actually invokes (see the agent's ``ANTHROPIC_MODEL`` fallback and
   * the Bedrock grant list it must appear in).
   *
   * Keep these three in step. This is not only what ``repo show`` prints (in the
   * deployment's own geography, see {@link platformDefaultModelId}):
   * ``platform doctor`` derives the model it probes for ACCESS from this value, so
   * if it names a different model than the runtime invokes, doctor can report a
   * healthy stack while every task fails at turn 0 with AccessDenied.
   */
  model_id: 'global.anthropic.claude-opus-5-5',
  /** ``DEFAULT_MAX_TURNS`` of ``cdk/src/handlers/shared/validation.ts``; a test holds the two equal. */
  max_turns: 100,
  /** ``DEFAULT_MEMORY_TOKEN_BUDGET`` of ``cdk/src/handlers/shared/memory.ts``; a test holds the two equal. */
  memory_token_budget: 2_000,
  poll_interval_ms: 30_000,
  approval_gate_cap: 50,
} as const;

/**
 * The stack invokes the platform default through the inference profiles of its own geography,
 * so the geography the stack exports replaces the one in the literal.
 */
function platformDefaultModelId(bedrockGeoRegion: string | null): string {
  const literal = PLATFORM_REPO_DEFAULTS.model_id;
  const deployedGeo = bedrockGeoRegion?.trim();
  const literalGeo = geoPrefixOf(literal);
  if (!deployedGeo || !literalGeo) return literal;
  return `${deployedGeo}.${literal.slice(literalGeo.length + 1)}`;
}

/** How `repo show` resolved the effective GitHub token (subset of the resolver's sources). */
export type GithubTokenSource = Exclude<GithubTokenSecretSource, 'explicit'>;

/** Enriched RepoConfig for operator display (repo show / JSON output). */
export interface RepoConfigDisplay {
  readonly repo: string;
  readonly status: RepoConfigRow['status'];
  readonly onboarded_at?: string;
  readonly updated_at?: string;
  /** The last change made with `repo onboard` or `repo offboard`, as the row holds it. A Blueprint's deploy records none. */
  readonly last_cli_change?: RepoCliChange;
  readonly compute_deployment: ComputeDeploymentStatus;
  readonly compute_available: boolean;
  readonly configuration_error?: string;
  /** Raw RepoTable values (absent when the Blueprint did not override). */
  readonly blueprint_overrides: Record<string, unknown>;
  /** Resolved configuration; dispatch requires compute_available to be true. */
  readonly effective: {
    readonly compute_type: string;
    readonly runtime_arn?: string;
    readonly model_id: string;
    readonly max_turns: number;
    readonly max_budget_usd: string;
    readonly memory_token_budget: number;
    readonly poll_interval_ms: number;
    readonly approval_gate_cap: number;
    readonly github_token_source: GithubTokenSource;
    readonly github_token_secret_arn?: string;
  };
  readonly field_sources: Record<string, FieldSource>;
}

export interface RepoShowLine {
  readonly key: string;
  readonly text: string;
}

/**
 * Build operator-facing repo config with explicit platform-default resolution.
 *
 * Blueprint constructs only write optional fields to RepoTable when configured in
 * CDK. Absence does not mean "disabled" — the orchestrator merges platform defaults.
 */
export function formatRepoConfigForDisplay(
  config: RepoConfigRow,
  platform: PlatformStackContext,
): RepoConfigDisplay {
  const usesBlueprintToken = Boolean(config.github_token_secret_arn);
  const effectiveTokenArn = usesBlueprintToken
    ? config.github_token_secret_arn
    : platform.githubTokenSecretArn ?? undefined;

  const fieldSources: Record<string, FieldSource> = {};
  const mark = (key: string, overridden: boolean) => {
    fieldSources[key] = overridden ? 'blueprint' : 'platform';
  };

  mark('compute_type', config.compute_type !== undefined);
  mark('runtime_arn', config.runtime_arn !== undefined);
  mark('model_id', config.model_id !== undefined);
  mark('max_turns', config.max_turns !== undefined);
  mark('max_budget_usd', config.max_budget_usd !== undefined);
  mark('memory_token_budget', config.memory_token_budget !== undefined);
  mark('poll_interval_ms', config.poll_interval_ms !== undefined);
  mark('approval_gate_cap', config.approval_gate_cap !== undefined);
  fieldSources.github_token_secret_arn = usesBlueprintToken ? 'blueprint' : 'platform';

  const blueprintOverrides: Record<string, unknown> = {};
  for (const key of [...Object.keys(REPO_SETTINGS), 'egress_allowlist'] as (keyof RepoConfigRow)[]) {
    // The document client reads a string set as a Set, which JSON prints as {}: its entries are shown as those of a list.
    const stored: unknown = config[key];
    const value = stored instanceof Set ? [...stored] : stored;
    if (value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0)) {
      // `repo show` (text and JSON) must never echo a raw secret ARN — redact
      // here so the JSON branch, which serializes blueprint_overrides wholesale,
      // honors the command's "secret ARNs redacted" contract.
      blueprintOverrides[key] = key === 'github_token_secret_arn'
        ? redactSecretArn(String(value))
        : value;
    }
  }

  const compute = resolveRepositoryCompute(platform.deployment, config.compute_type);
  return {
    repo: config.repo,
    status: config.status,
    onboarded_at: config.onboarded_at,
    updated_at: config.updated_at,
    last_cli_change: config.last_cli_change,
    compute_deployment: describeComputeDeployment(platform.deployment),
    compute_available: compute.compute_available,
    configuration_error: compute.configuration_error,
    blueprint_overrides: blueprintOverrides,
    effective: {
      compute_type: compute.compute_type,
      runtime_arn: compute.compute_available && compute.compute_type === 'agentcore'
        ? config.runtime_arn ?? platform.runtimeArn ?? undefined : undefined,
      model_id: config.model_id ?? platformDefaultModelId(platform.bedrockGeoRegion),
      max_turns: config.max_turns ?? PLATFORM_REPO_DEFAULTS.max_turns,
      max_budget_usd: config.max_budget_usd !== undefined
        ? String(config.max_budget_usd)
        : 'unlimited',
      memory_token_budget: config.memory_token_budget ?? PLATFORM_REPO_DEFAULTS.memory_token_budget,
      poll_interval_ms: config.poll_interval_ms ?? PLATFORM_REPO_DEFAULTS.poll_interval_ms,
      approval_gate_cap: config.approval_gate_cap ?? PLATFORM_REPO_DEFAULTS.approval_gate_cap,
      github_token_source: usesBlueprintToken ? 'blueprint' : 'platform',
      github_token_secret_arn: effectiveTokenArn
        ? redactSecretArn(effectiveTokenArn)
        : undefined,
    },
    field_sources: fieldSources,
  };
}

function formatSourcedValue(value: string, source: FieldSource): string {
  if (source === 'blueprint') {
    return `${value} (per-blueprint override)`;
  }
  return `(platform default) ${value}`;
}

/** When, by whom and with which command the CLI last changed the row, and the settings that command set and unset. */
function formatCliChange(change: RepoCliChange): string {
  // A map of another shape (a hand edit, a later CLI) is printed as the row holds it.
  if (!Array.isArray(change.set) || !Array.isArray(change.unset)) return JSON.stringify(change);
  const settings = [
    ...(change.set.length > 0 ? [`set ${change.set.join(', ')}`] : []),
    ...(change.unset.length > 0 ? [`unset ${change.unset.join(', ')}`] : []),
  ].join('; ');
  return `${change.at} by ${change.by} (repo ${change.offboard ? 'offboard' : 'onboard'}${settings && `: ${settings}`})`;
}

/** Text lines for ``repo show`` — omits unset optional customization fields. */
export function buildRepoShowLines(display: RepoConfigDisplay): RepoShowLine[] {
  const lines: RepoShowLine[] = [
    { key: 'status', text: display.status },
    { key: 'onboarded_at', text: display.onboarded_at ?? '-' },
    { key: 'updated_at', text: display.updated_at ?? '-' },
    ...(display.last_cli_change ? [{ key: 'last_cli_change', text: formatCliChange(display.last_cli_change) }] : []),
    {
      key: 'deployed_compute_types',
      text: display.compute_deployment.compute_types?.join(', ') ?? '(legacy additive deployment)',
    },
    {
      key: 'compute_type',
      text: `${display.compute_available ? '' : 'UNAVAILABLE — '}${formatSourcedValue(display.effective.compute_type, display.field_sources.compute_type)}`,
    },
    {
      key: 'runtime_arn',
      text: !display.compute_available
        ? '(unavailable — repository compute configuration is incompatible)'
        : display.effective.runtime_arn
          ? formatSourcedValue(display.effective.runtime_arn, display.field_sources.runtime_arn)
          : display.effective.compute_type === 'agentcore'
            ? '(platform default — RuntimeArn stack output not found)'
            : `(not applicable — ${display.effective.compute_type} uses platform compute)`,
    },
    {
      key: 'model_id',
      text: formatSourcedValue(display.effective.model_id, display.field_sources.model_id),
    },
    {
      key: 'max_turns',
      text: formatSourcedValue(String(display.effective.max_turns), display.field_sources.max_turns),
    },
    {
      key: 'max_budget_usd',
      text: display.field_sources.max_budget_usd === 'blueprint'
        ? `${display.effective.max_budget_usd} (per-blueprint override)`
        : '(platform default) unlimited',
    },
    {
      key: 'memory_token_budget',
      text: formatSourcedValue(
        String(display.effective.memory_token_budget),
        display.field_sources.memory_token_budget,
      ),
    },
    {
      key: 'poll_interval_ms',
      text: formatSourcedValue(
        String(display.effective.poll_interval_ms),
        display.field_sources.poll_interval_ms,
      ),
    },
    {
      key: 'approval_gate_cap',
      text: formatSourcedValue(
        String(display.effective.approval_gate_cap),
        display.field_sources.approval_gate_cap,
      ),
    },
  ];

  if (display.configuration_error) {
    lines.push({ key: 'configuration_error', text: display.configuration_error });
  }

  // The other settings have no platform default: each gets a line only when the row holds it.
  for (const [key, value] of Object.entries(display.blueprint_overrides)) {
    if (key === 'github_token_secret_arn' || lines.some((line) => line.key === key)) continue;
    const text = !Array.isArray(value) ? String(value)
      : key === 'cedar_policies' ? `${value.length} policy/policies` : value.join(', ');
    lines.push({ key, text: `${text} (per-blueprint override)` });
  }

  lines.push({
    key: 'github_token_secret_arn',
    text: formatGithubTokenSecretLine(display),
  });

  return lines;
}

/** Text-mode label for GitHub PAT resolution. */
export function formatGithubTokenSecretLine(display: RepoConfigDisplay): string {
  if (display.effective.github_token_source === 'blueprint') {
    return `${display.effective.github_token_secret_arn} (per-blueprint override)`;
  }
  if (!display.effective.github_token_secret_arn) {
    return '(platform default — GitHubTokenSecretArn stack output not found)';
  }
  return `(platform default) ${display.effective.github_token_secret_arn}`;
}
