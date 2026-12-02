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
import { CAPABILITY_CATALOG } from './deployment-capabilities';
import { CliError } from './errors';
import { DEFAULT_STACK_NAME } from './operator-context';

/** Mirrors ``cdk/src/deployment/features.ts``; parity is enforced by tests. */
export const DEPLOYMENT_FEATURES = [
  'slack', 'linear', 'jira', 'deployPreviewScreenshots', 'agentRegistry', 'toolGateway',
] as const;
export type DeploymentFeature = typeof DEPLOYMENT_FEATURES[number];
export type DeploymentFeatures = Readonly<Record<DeploymentFeature, boolean>>;

export const DEPLOYMENT_PROFILE_FILE = 'abca.deployment.json';
const DEPLOYMENT_PROFILE_SCHEMA_VERSION = 1;
/** Stack output listing deployed features; absent on stacks that predate profiles. */
export const DEPLOYMENT_FEATURES_OUTPUT = 'DeploymentFeatures';
/** Stack output saying whether the deployment owns the account-level logging settings; absent on older stacks. */
export const ACCOUNT_LOGGING_OWNER_OUTPUT = 'AccountLoggingOwner';
/** Context switch that overrides the profile's `accountLoggingOwner`; mirrors `ACCOUNT_LOGGING_OWNER_CONTEXT` in CDK. */
export const ACCOUNT_LOGGING_OWNER_CONTEXT = 'accountLoggingOwner';

/** Mirrors `ComputeBackend` in `cdk/src/handlers/shared/compute-backend.ts`. */
export const COMPUTE_BACKENDS = ['agentcore', 'ecs', 'lambda-microvm'] as const;
export type ComputeBackend = typeof COMPUTE_BACKENDS[number];

/** A parsed `abca.deployment.json`. `compute` is optional; first entry is the repository default. */
export interface DeploymentProfile {
  readonly features: DeploymentFeatures;
  readonly compute?: readonly ComputeBackend[];
  /**
   * Whether the deployment owns the account-level logging settings of its account and
   * Region (Bedrock model invocation logging, the API Gateway CloudWatch role). Absent means true.
   */
  readonly accountLoggingOwner?: boolean;
}

export const MINIMAL_DEPLOYMENT_FEATURES: DeploymentFeatures = {
  slack: false,
  linear: false,
  jira: false,
  deployPreviewScreenshots: false,
  agentRegistry: false,
  toolGateway: false,
};

/** Outputs that identify each feature on stacks deployed before `DeploymentFeatures` existed. */
const LEGACY_FEATURE_OUTPUTS: Readonly<Record<Exclude<DeploymentFeature, 'toolGateway'>, string>> = {
  slack: 'SlackAppManifestJson',
  linear: 'LinearWebhookSecretArn',
  jira: 'JiraWebhookSecretArn',
  deployPreviewScreenshots: 'GitHubWebhookUrl',
  agentRegistry: 'RegistryApiUrl',
};

function isFeature(value: string): value is DeploymentFeature {
  return (DEPLOYMENT_FEATURES as readonly string[]).includes(value);
}

/** Same validation as CDK synthesis, so the CLI never writes a profile synthesis rejects. */
export function parseDeploymentProfile(raw: unknown, source: string): DeploymentProfile {
  const fail = (detail: string): never => {
    throw new CliError(`Invalid deployment profile ${source}: ${detail}`);
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('expected a JSON object');
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'schemaVersion' && key !== 'features' && key !== 'compute' && key !== 'accountLoggingOwner') fail(`unknown top-level key '${key}'`);
  }
  if (typeof record.schemaVersion === 'number' && record.schemaVersion > DEPLOYMENT_PROFILE_SCHEMA_VERSION) {
    fail(`schemaVersion ${record.schemaVersion} was written by a newer ABCA; upgrade this checkout`);
  }
  if (record.schemaVersion !== DEPLOYMENT_PROFILE_SCHEMA_VERSION) {
    fail(`schemaVersion must be ${DEPLOYMENT_PROFILE_SCHEMA_VERSION}, got ${JSON.stringify(record.schemaVersion)}`);
  }
  const features = record.features;
  if (typeof features !== 'object' || features === null || Array.isArray(features)) fail('features must be an object');
  const selection = features as Record<string, unknown>;
  for (const key of Object.keys(selection)) {
    if (!isFeature(key)) fail(`unknown feature '${key}' (expected ${DEPLOYMENT_FEATURES.join(', ')})`);
  }
  const result = {} as Record<DeploymentFeature, boolean>;
  for (const feature of DEPLOYMENT_FEATURES) {
    const value = selection[feature];
    if (typeof value !== 'boolean') fail(`features.${feature} must be true or false`);
    result[feature] = value as boolean;
  }
  if (record.accountLoggingOwner !== undefined && typeof record.accountLoggingOwner !== 'boolean') {
    fail('accountLoggingOwner must be true or false');
  }
  const owner = record.accountLoggingOwner === undefined ? {} : { accountLoggingOwner: record.accountLoggingOwner as boolean };
  if (record.compute === undefined) return { features: result, ...owner };
  if (!Array.isArray(record.compute) || record.compute.length === 0) {
    fail('compute must be a non-empty array of agentcore, ecs or lambda-microvm');
  }
  const compute = record.compute as unknown[];
  for (const value of compute) {
    if (!(COMPUTE_BACKENDS as readonly unknown[]).includes(value)) {
      fail(`unknown compute backend ${JSON.stringify(value)} (expected agentcore, ecs or lambda-microvm)`);
    }
  }
  if (new Set(compute).size !== compute.length) fail('compute lists a backend more than once');
  return { features: result, compute: compute as ComputeBackend[], ...owner };
}

export function serializeDeploymentProfile(profile: DeploymentProfile): string {
  const ordered = Object.fromEntries(DEPLOYMENT_FEATURES.map(feature => [feature, profile.features[feature]]));
  return `${JSON.stringify({
    schemaVersion: DEPLOYMENT_PROFILE_SCHEMA_VERSION,
    features: ordered,
    ...(profile.compute ? { compute: profile.compute } : {}),
    ...(profile.accountLoggingOwner === undefined ? {} : { accountLoggingOwner: profile.accountLoggingOwner }),
  }, null, 2)}\n`;
}

/** Parse `--compute agentcore,ecs` (or a `ComputeTypes` stack output). */
export function parseComputeList(value: string): ComputeBackend[] {
  const names = value.split(',').map(name => name.trim()).filter(Boolean);
  if (names.length === 0) throw new CliError('--compute must list agentcore, ecs or lambda-microvm.');
  for (const name of names) {
    if (!(COMPUTE_BACKENDS as readonly string[]).includes(name)) {
      throw new CliError(`Unknown compute backend '${name}'. Valid values: ${COMPUTE_BACKENDS.join(', ')}.`);
    }
  }
  if (new Set(names).size !== names.length) throw new CliError('--compute lists a backend more than once.');
  return names as ComputeBackend[];
}

/** The profile inside an operator-chosen checkout; the file name is a literal. */
function profilePath(repoRoot: string, fileName: string = DEPLOYMENT_PROFILE_FILE): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- repoRoot is the operator's own checkout (cwd or --repo-root) and the file name is a literal or built from a validated stack name; no privilege boundary is crossed
  return path.join(repoRoot, fileName);
}

/** Stack that owns the shared `abca.deployment.json`; mirrors `DEFAULT_PROFILE_STACK_NAME` in CDK. */
const DEFAULT_PROFILE_STACK_NAME = DEFAULT_STACK_NAME;
const STACK_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,127}$/;

/**
 * The profile file for a stack (same rule as CDK synthesis): extra deployments from
 * one checkout get `abca.deployment.<stack>.json`, with no fallback to the shared file.
 */
export function deploymentProfileCandidates(stackName: string): string[] {
  return stackName !== DEFAULT_PROFILE_STACK_NAME && STACK_NAME_PATTERN.test(stackName)
    ? [`abca.deployment.${stackName}.json`]
    : [DEPLOYMENT_PROFILE_FILE];
}

export function readDeploymentProfile(repoRoot: string, stackName: string = DEFAULT_PROFILE_STACK_NAME): DeploymentProfile | undefined {
  let file = '';
  let text: string | undefined;
  for (const name of deploymentProfileCandidates(stackName)) {
    file = profilePath(repoRoot, name);
    try {
      text = fs.readFileSync(file, 'utf-8');
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new CliError(`Cannot read ${file}: ${(err as Error).message}`);
    }
  }
  if (text === undefined) return undefined;
  try {
    return parseDeploymentProfile(JSON.parse(text), file);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`Invalid deployment profile ${file}: ${(err as Error).message}`);
  }
}

/** Write atomically so an interrupted run never leaves a half-written profile for CI to synthesize. */
/** Writes the stack's own profile file (the shared one for the default stack). */
export function writeDeploymentProfile(
  repoRoot: string,
  profile: DeploymentProfile,
  stackName: string = DEFAULT_PROFILE_STACK_NAME,
): string {
  const file = profilePath(repoRoot, deploymentProfileCandidates(stackName)[0]);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, serializeDeploymentProfile(profile), { encoding: 'utf-8', mode: 0o644 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return file;
}

/** The ABCA checkout `bgagent setup` deploys from: the nearest ancestor with `cdk/cdk.json`. */
export function findRepoRoot(start: string): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- start is the operator's cwd or --repo-root; this walk only probes for marker files
  const origin = path.resolve(start);
  let dir = origin;
  for (;;) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- literal segments under a directory the operator chose
    if (fs.existsSync(path.join(dir, 'cdk', 'cdk.json')) && fs.existsSync(path.join(dir, 'mise.toml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new CliError(
        `No ABCA repository found at or above ${origin}. `
        + 'Run `bgagent setup` from your ABCA checkout or pass --repo-root.',
      );
    }
    dir = parent;
  }
}

/** Parse `--features slack,jira` or `--features none`; unknown names fail rather than being dropped. */
export function parseFeatureList(value: string): DeploymentFeatures {
  const names = value.split(',').map(name => name.trim()).filter(Boolean);
  if (names.length === 1 && names[0] === 'none') return MINIMAL_DEPLOYMENT_FEATURES;
  if (names.length === 0) throw new CliError('--features must list features or be `none`.');
  const result: Record<DeploymentFeature, boolean> = { ...MINIMAL_DEPLOYMENT_FEATURES };
  for (const name of names) {
    if (!isFeature(name)) {
      throw new CliError(`Unknown feature '${name}'. Valid features: ${DEPLOYMENT_FEATURES.join(', ')}, or none.`);
    }
    result[name] = true;
  }
  return result;
}

export interface DeployedFeatureSet {
  readonly features: DeploymentFeatures;
  /** `output` when read from `DeploymentFeatures`; `inferred` for stacks that predate it. */
  readonly source: 'output' | 'inferred';
}

/**
 * Features present in an existing stack. `hasToolGateway` is consulted only for
 * stacks that predate the `DeploymentFeatures` output, which have no gateway output.
 */
export function detectDeployedFeatures(
  outputs: ReadonlyMap<string, string>,
  hasToolGateway: () => boolean,
): DeployedFeatureSet {
  const published = outputs.get(DEPLOYMENT_FEATURES_OUTPUT);
  if (published !== undefined) {
    const unknown = publishedFeatureNames(published).filter(name => !isFeature(name));
    if (unknown.length > 0) {
      // Never let an older CLI rewrite a profile it cannot fully represent.
      throw new CliError(
        `The stack deploys features this bgagent does not know (${unknown.join(', ')}). Upgrade the CLI before running setup.`,
      );
    }
    return { features: parseFeatureList(published), source: 'output' };
  }
  const result: Record<DeploymentFeature, boolean> = { ...MINIMAL_DEPLOYMENT_FEATURES };
  for (const [feature, output] of Object.entries(LEGACY_FEATURE_OUTPUTS)) {
    result[feature as DeploymentFeature] = outputs.has(output);
  }
  result.toolGateway = hasToolGateway();
  return { features: result, source: 'inferred' };
}

/** Names in a `DeploymentFeatures` output value, without validating them. */
export function publishedFeatureNames(value: string): string[] {
  return value.split(',').map(name => name.trim()).filter(name => name && name !== 'none');
}

export function enabledFeatures(features: DeploymentFeatures): DeploymentFeature[] {
  return DEPLOYMENT_FEATURES.filter(feature => features[feature]);
}

/** Actionable error for commands whose module the stack omits. */
export function featureNotDeployedError(feature: DeploymentFeature, stackName: string): CliError {
  const { label } = CAPABILITY_CATALOG.features[feature];
  return new CliError(
    `${label} is not deployed in stack '${stackName}'. Run \`bgagent setup\`, enable ${label} `
    + `(feature '${feature}'), and deploy before retrying.`,
  );
}
