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

import * as fs from 'fs';
import * as path from 'path';
import {
  buildRepoShowLines,
  formatGithubTokenSecretLine,
  formatRepoConfigForDisplay,
  PLATFORM_REPO_DEFAULTS,
} from '../../src/repo-display';

const PLATFORM = {
  deployment: { stackName: 'backgroundagent-dev', computeSubstrate: null },
  runtimeArn: 'arn:aws:bedrock:us-east-1:123456789012:runtime/test',
  githubTokenSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:GitHubTokenSecret-AbCdEf',
  bedrockGeoRegion: null,
};
const CALLER = 'arn:aws:sts::123456789012:assumed-role/Admin/alice';
const BLUEPRINT_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:AcmeRepoToken-XyZ123';
/** The shipped default without its geography (no geography name holds a dot). */
const BARE_DEFAULT_MODEL = PLATFORM_REPO_DEFAULTS.model_id.slice(PLATFORM_REPO_DEFAULTS.model_id.indexOf('.') + 1);

describe('formatRepoConfigForDisplay', () => {
  test('resolves platform defaults when blueprint fields are absent from RepoTable', () => {
    const display = formatRepoConfigForDisplay(
      { repo: 'awslabs/agent-plugins', status: 'active' },
      PLATFORM,
    );

    expect(display.effective.compute_type).toBe(PLATFORM_REPO_DEFAULTS.compute_type);
    expect(display.effective.max_turns).toBe(PLATFORM_REPO_DEFAULTS.max_turns);
    expect(display.effective.model_id).toBe(PLATFORM_REPO_DEFAULTS.model_id);
    expect(display.field_sources.compute_type).toBe('platform');
    expect(Object.keys(display.blueprint_overrides)).toHaveLength(0);
  });

  test.each(['us', 'eu', 'us-gov', 'global'])('shows the default model in the %s geography the stack grants', geo => {
    const display = formatRepoConfigForDisplay(
      { repo: 'acme/default', status: 'active' },
      { ...PLATFORM, bedrockGeoRegion: geo },
    );

    expect(display.effective.model_id).toBe(`${geo}.${BARE_DEFAULT_MODEL}`);
    expect(display.field_sources.model_id).toBe('platform');
    expect(buildRepoShowLines(display).find(line => line.key === 'model_id')?.text)
      .toBe(`(platform default) ${geo}.${BARE_DEFAULT_MODEL}`);
  });

  test.each([null, '', '  '])('keeps the shipped default model when the stack exports no geography (%p)', geo => {
    const display = formatRepoConfigForDisplay(
      { repo: 'acme/default', status: 'active' },
      { ...PLATFORM, bedrockGeoRegion: geo },
    );

    expect(display.effective.model_id).toBe(PLATFORM_REPO_DEFAULTS.model_id);
  });

  test('shows a per-blueprint model as stored, whatever geography the stack grants', () => {
    const display = formatRepoConfigForDisplay(
      { repo: 'acme/pinned', status: 'active', model_id: 'eu.anthropic.claude-haiku-5-5' },
      { ...PLATFORM, bedrockGeoRegion: 'us' },
    );

    expect(display.effective.model_id).toBe('eu.anthropic.claude-haiku-5-5');
    expect(display.field_sources.model_id).toBe('blueprint');
  });

  test.each(['agentcore', 'ecs', 'lambda-microvm'] as const)(
    'checks every repository pin against the exclusive %s deployment',
    backend => {
      const platform = {
        ...PLATFORM,
        deployment: { stackName: 'backgroundagent-dev', computeSubstrate: backend, computeDeploymentMode: 'exclusive' },
      };
      const inherited = formatRepoConfigForDisplay({ repo: 'acme/default', status: 'active' }, platform);
      expect(inherited.effective.compute_type).toBe(backend);
      expect(inherited.compute_available).toBe(true);
      expect(inherited.compute_deployment).toEqual({
        stack_name: 'backgroundagent-dev',
        compute_substrate: backend,
        compute_deployment_mode: 'exclusive',
        compute_types: [backend],
        default_compute_type: backend,
      });

      for (const requested of ['agentcore', 'ecs', 'lambda-microvm'] as const) {
        const display = formatRepoConfigForDisplay({
          repo: 'acme/pinned',
          status: 'active',
          compute_type: requested,
          runtime_arn: 'arn:aws:bedrock-agentcore:us-east-1:123:runtime/custom',
        }, platform);
        expect(display.blueprint_overrides.compute_type).toBe(requested);
        expect(display.compute_available).toBe(requested === backend);
        const lines = buildRepoShowLines(display);
        if (requested === backend) {
          expect(display.configuration_error).toBeUndefined();
          expect(lines.find(line => line.key === 'compute_type')?.text).not.toContain('UNAVAILABLE');
        } else {
          expect(display.configuration_error).toContain(`deploys only '${backend}'`);
          expect(display.effective.runtime_arn).toBeUndefined();
          expect(lines.find(line => line.key === 'compute_type')?.text).toContain('UNAVAILABLE');
          expect(lines.find(line => line.key === 'runtime_arn')?.text).toContain('unavailable');
          expect(lines.find(line => line.key === 'configuration_error')?.text).toBe(display.configuration_error);
        }
      }
    },
  );

  test('marks blueprint override when github_token_secret_arn is set', () => {
    const display = formatRepoConfigForDisplay(
      {
        repo: 'acme/foo',
        status: 'active',
        github_token_secret_arn: BLUEPRINT_ARN,
      },
      PLATFORM,
    );

    expect(display.effective.github_token_source).toBe('blueprint');
    expect(display.effective.github_token_secret_arn).toBe(
      'arn:aws:secretsmanager:us-east-1:123456789012:secret:****-XyZ123',
    );
  });

  test('redacts github_token_secret_arn in blueprint_overrides (JSON output contract)', () => {
    const display = formatRepoConfigForDisplay(
      {
        repo: 'acme/foo',
        status: 'active',
        github_token_secret_arn: BLUEPRINT_ARN,
      },
      PLATFORM,
    );

    // `repo show --output json` serializes blueprint_overrides verbatim, so the
    // raw secret ARN must never appear here.
    expect(display.blueprint_overrides.github_token_secret_arn).toBe(
      'arn:aws:secretsmanager:us-east-1:123456789012:secret:****-XyZ123',
    );
    expect(JSON.stringify(display)).not.toContain(BLUEPRINT_ARN);
  });

  test('carries the last change made with the CLI as the row holds it, and not among the overrides', () => {
    const change = { by: CALLER, at: '2026-11-28T10:00:00.000Z', set: ['max_turns'], unset: ['model_id'] };
    const display = formatRepoConfigForDisplay({ repo: 'acme/foo', status: 'active', max_turns: 150, last_cli_change: change }, PLATFORM);

    // `repo show --output json` prints the display.
    expect(JSON.parse(JSON.stringify(display)).last_cli_change).toEqual(change);
    expect(display.blueprint_overrides).toEqual({ max_turns: 150 });
  });
});

describe('buildRepoShowLines', () => {
  test('shows platform defaults instead of dash for unset blueprint fields', () => {
    const display = formatRepoConfigForDisplay(
      { repo: 'awslabs/agent-plugins', status: 'active' },
      PLATFORM,
    );
    const lines = buildRepoShowLines(display);
    const compute = lines.find((l) => l.key === 'compute_type');
    const maxTurns = lines.find((l) => l.key === 'max_turns');
    const cedar = lines.find((l) => l.key === 'cedar_policies');

    expect(compute?.text).toBe('(platform default) agentcore');
    // Assert against the constant, not a literal: the point of the line is "it
    // shows the platform default", and hardcoding the number here is what let the
    // constant drift out of step with the runtime unnoticed.
    expect(maxTurns?.text).toBe(`(platform default) ${PLATFORM_REPO_DEFAULTS.max_turns}`);
    expect(cedar).toBeUndefined();
  });

  test('the advertised default model matches the one the agent actually falls back to', () => {
    // Drift guard. This constant is not display-only: `platform doctor` derives the
    // model it probes for ACCESS from it, so if it names a different model than the
    // runtime invokes, doctor can report a healthy stack while every task fails at
    // turn 0 with AccessDenied. Read the agent's own fallback rather than trusting
    // a second copy of the string.
    const configPy = fs.readFileSync(
      path.resolve(__dirname, '../../../agent/src/config.py'), 'utf8',
    );
    const match = configPy.match(/"ANTHROPIC_MODEL",\s*"([^"]+)"/);
    expect(match).not.toBeNull();
    expect(PLATFORM_REPO_DEFAULTS.model_id).toBe(match![1]);
  });

  test('shows the memory token budget in effect and where it comes from', () => {
    const inherited = formatRepoConfigForDisplay({ repo: 'acme/foo', status: 'active' }, PLATFORM);
    expect(inherited.effective.memory_token_budget).toBe(PLATFORM_REPO_DEFAULTS.memory_token_budget);
    expect(inherited.field_sources.memory_token_budget).toBe('platform');
    expect(inherited.blueprint_overrides).not.toHaveProperty('memory_token_budget');
    expect(buildRepoShowLines(inherited).find((l) => l.key === 'memory_token_budget')?.text)
      .toBe(`(platform default) ${PLATFORM_REPO_DEFAULTS.memory_token_budget}`);

    const pinned = formatRepoConfigForDisplay(
      { repo: 'acme/foo', status: 'active', memory_token_budget: 4000 },
      PLATFORM,
    );
    expect(pinned.effective.memory_token_budget).toBe(4000);
    expect(pinned.field_sources.memory_token_budget).toBe('blueprint');
    expect(pinned.blueprint_overrides.memory_token_budget).toBe(4000);
    expect(buildRepoShowLines(pinned).find((l) => l.key === 'memory_token_budget')?.text)
      .toBe('4000 (per-blueprint override)');
  });

  test('the advertised default memory token budget matches the one hydration applies', () => {
    // The CLI cannot import the orchestrator's constant, so read it from the source.
    const memoryTs = fs.readFileSync(
      path.resolve(__dirname, '../../../cdk/src/handlers/shared/memory.ts'), 'utf8',
    );
    const match = memoryTs.match(/const DEFAULT_MEMORY_TOKEN_BUDGET = ([\d_]+);/);
    expect(match).not.toBeNull();
    expect(PLATFORM_REPO_DEFAULTS.memory_token_budget).toBe(Number(match![1].replace(/_/g, '')));
  });

  test('the advertised default max turns matches the one the orchestrator applies', () => {
    const validationTs = fs.readFileSync(
      path.resolve(__dirname, '../../../cdk/src/handlers/shared/validation.ts'), 'utf8',
    );
    const match = validationTs.match(/export const DEFAULT_MAX_TURNS = (\d+);/);
    expect(match).not.toBeNull();
    expect(PLATFORM_REPO_DEFAULTS.max_turns).toBe(Number(match![1]));
  });

  test('explains platform default github token in text output', () => {
    const display = formatRepoConfigForDisplay(
      { repo: 'awslabs/agent-plugins', status: 'active' },
      PLATFORM,
    );

    expect(formatGithubTokenSecretLine(display))
      .toBe('(platform default) arn:aws:secretsmanager:us-east-1:123456789012:secret:****-AbCdEf');
  });

  test('shows per-blueprint override when field is set in RepoTable', () => {
    const display = formatRepoConfigForDisplay(
      {
        repo: 'acme/foo',
        status: 'active',
        compute_type: 'ecs',
        max_turns: 200,
      },
      PLATFORM,
    );
    const lines = buildRepoShowLines(display);

    expect(lines.find((l) => l.key === 'compute_type')?.text).toBe('ecs (per-blueprint override)');
    expect(lines.find((l) => l.key === 'max_turns')?.text).toBe('200 (per-blueprint override)');
  });

  test('includes optional blueprint-only fields when set', () => {
    const display = formatRepoConfigForDisplay(
      {
        repo: 'acme/foo',
        status: 'active',
        max_budget_usd: 5,
        cedar_policies: ['forbid(principal, action, resource);'],
      },
      PLATFORM,
    );
    const lines = buildRepoShowLines(display);

    expect(lines.find((l) => l.key === 'max_budget_usd')?.text).toBe('5 (per-blueprint override)');
    expect(lines.find((l) => l.key === 'cedar_policies')?.text)
      .toBe('1 policy/policies (per-blueprint override)');
  });

  test('shows each stored setting that has no platform default, and no setting twice', () => {
    const stored = {
      max_turns: 50,
      build_command: 'npm run build',
      system_prompt_overrides: 'Prefer small commits.',
      mcp_servers: ['registry://mcp_server/acme/a@^1.0.0', 'registry://mcp_server/acme/b@^2.0.0'],
      egress_allowlist: ['example.com'],
    };
    const display = formatRepoConfigForDisplay(
      { repo: 'acme/foo', status: 'active', ...stored, skills: [], github_token_secret_arn: BLUEPRINT_ARN },
      PLATFORM,
    );
    const lines = buildRepoShowLines(display);
    const text = (key: string) => lines.find((l) => l.key === key)?.text;

    expect(display.blueprint_overrides).toEqual({
      ...stored,
      github_token_secret_arn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:****-XyZ123',
    });
    expect(text('build_command')).toBe('npm run build (per-blueprint override)');
    expect(text('system_prompt_overrides')).toBe('Prefer small commits. (per-blueprint override)');
    expect(text('mcp_servers'))
      .toBe('registry://mcp_server/acme/a@^1.0.0, registry://mcp_server/acme/b@^2.0.0 (per-blueprint override)');
    expect(text('egress_allowlist')).toBe('example.com (per-blueprint override)');
    expect(text('skills')).toBeUndefined();
    const keys = lines.map((l) => l.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // Shown red: the stored value was copied as the document client returned it (seeded locally on 84cef3a6, 2026-12-16)
  test('shows the entries of a setting stored as a string set as those of a list', () => {
    const rule = 'forbid(principal, action, resource);';
    const ref = 'registry://mcp_server/acme/a@^1.0.0';
    // The document client reads a string set as a Set.
    const display = formatRepoConfigForDisplay(
      { repo: 'acme/foo', status: 'active', cedar_policies: new Set([rule]) as never, mcp_servers: new Set([ref]) as never },
      PLATFORM,
    );
    const lines = buildRepoShowLines(display);

    // `repo show --output json` prints the display.
    expect(JSON.parse(JSON.stringify(display)).blueprint_overrides).toEqual({ cedar_policies: [rule], mcp_servers: [ref] });
    expect(lines.find((l) => l.key === 'cedar_policies')?.text).toBe('1 policy/policies (per-blueprint override)');
    expect(lines.find((l) => l.key === 'mcp_servers')?.text).toBe(`${ref} (per-blueprint override)`);
  });

  test.each([
    ['an onboard that set and unset settings', { set: ['max_turns', 'cedar_policies'], unset: ['model_id'] }, '(repo onboard: set max_turns, cedar_policies; unset model_id)'],
    ['an onboard that only unset a setting', { set: [], unset: ['model_id'] }, '(repo onboard: unset model_id)'],
    ['an onboard that named no setting', { set: [], unset: [] }, '(repo onboard)'],
    ['an offboard', { set: [], unset: [], offboard: true as const }, '(repo offboard)'],
  ])('shows %s as the last change made with the CLI: when, by whom, the command and its settings', (_change, named, what) => {
    const display = formatRepoConfigForDisplay(
      { repo: 'acme/foo', status: 'active', last_cli_change: { by: CALLER, at: '2026-11-28T10:00:00.000Z', ...named } },
      PLATFORM,
    );
    const lines = buildRepoShowLines(display);
    const index = lines.findIndex((l) => l.key === 'last_cli_change');

    expect(lines[index].text).toBe(`2026-11-28T10:00:00.000Z by ${CALLER} ${what}`);
    expect(lines[index - 1].key).toBe('updated_at');
  });

  test('has no line and no JSON key for the last change made with the CLI when the row records none', () => {
    const display = formatRepoConfigForDisplay({ repo: 'acme/foo', status: 'active' }, PLATFORM);

    expect(buildRepoShowLines(display).map((l) => l.key)).not.toContain('last_cli_change');
    expect(JSON.parse(JSON.stringify(display))).not.toHaveProperty('last_cli_change');
  });

  // Shown red: formatCliChange read set and unset without a check (seeded locally on 84cef3a6, 2026-12-16)
  test('shows a last change made with the CLI whose map has another shape as the row holds it', () => {
    // A hand edit, or a later CLI: the row is read without a check of this map.
    const stored = { by: CALLER, at: '2026-11-28T10:00:00.000Z' };
    const display = formatRepoConfigForDisplay({ repo: 'acme/foo', status: 'active', last_cli_change: stored as never }, PLATFORM);

    expect(buildRepoShowLines(display).find((l) => l.key === 'last_cli_change')?.text).toBe(JSON.stringify(stored));
  });

  test('warns when platform stack output is missing', () => {
    const display = formatRepoConfigForDisplay(
      { repo: 'awslabs/agent-plugins', status: 'active' },
      { ...PLATFORM, runtimeArn: null, githubTokenSecretArn: null },
    );

    expect(formatGithubTokenSecretLine(display))
      .toBe('(platform default — GitHubTokenSecretArn stack output not found)');
    const runtime = buildRepoShowLines(display).find((l) => l.key === 'runtime_arn');
    expect(runtime?.text).toBe('(platform default — RuntimeArn stack output not found)');
  });
});
