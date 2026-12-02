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
import { Node } from 'constructs';
import { ComputeBackend, resolveComputeBackend } from '../handlers/shared/compute-backend';
import { integrationSecretNamePatterns } from './integration-secrets';

/** Optional modules selectable per deployment (#836). Core governance is never optional. */
export const DEPLOYMENT_FEATURES = [
  'slack', 'linear', 'jira', 'deployPreviewScreenshots', 'agentRegistry', 'toolGateway',
] as const;
export type DeploymentFeature = typeof DEPLOYMENT_FEATURES[number];
export type DeploymentFeatures = Readonly<Record<DeploymentFeature, boolean>>;

export const DEPLOYMENT_PROFILE_FILE = 'abca.deployment.json';
const DEPLOYMENT_PROFILE_SCHEMA_VERSION = 1;
/** Path to an alternative profile, or `none` to ignore the repository profile. */
export const DEPLOYMENT_PROFILE_CONTEXT = 'deploymentProfile';

/** Per-feature context switches; they take precedence over the profile file. */
export const FEATURE_CONTEXT_KEYS: Readonly<Record<DeploymentFeature, string>> = {
  slack: 'enableSlack',
  linear: 'enableLinear',
  jira: 'enableJira',
  deployPreviewScreenshots: 'enableDeployPreviewScreenshots',
  agentRegistry: 'enableAgentRegistry',
  toolGateway: 'enableToolGateway',
};

/** Topology of deployments that predate profiles; an absent profile must not delete anything. */
export const LEGACY_DEPLOYMENT_FEATURES: DeploymentFeatures = {
  slack: true,
  linear: true,
  jira: true,
  deployPreviewScreenshots: true,
  agentRegistry: true,
  toolGateway: false,
};

/** Recommended for new installations: core CLI + GitHub workflow only. */
export const MINIMAL_DEPLOYMENT_FEATURES: DeploymentFeatures = {
  slack: false,
  linear: false,
  jira: false,
  deployPreviewScreenshots: false,
  agentRegistry: false,
  toolGateway: false,
};

const REPO_ROOT = path.join(__dirname, '..', '..', '..');

/** A parsed `abca.deployment.json`. */
export interface DeploymentProfile {
  readonly features: DeploymentFeatures;
  /**
   * Compute backends, first = repository default. Optional: absent keeps the
   * `compute_types` / `compute_type` context behaviour (AgentCore by default).
   */
  readonly compute?: readonly ComputeBackend[];
  /**
   * Whether this deployment owns the account-level logging settings of its
   * account and Region: Bedrock model invocation logging and the API Gateway
   * CloudWatch role. Optional: absent means true, the behaviour of every
   * deployment that predates the setting (#1085).
   */
  readonly accountLoggingOwner?: boolean;
}

/** Context switch for `accountLoggingOwner`; it takes precedence over the profile. */
const ACCOUNT_LOGGING_OWNER_CONTEXT = 'accountLoggingOwner';

/** Validate a parsed `abca.deployment.json`; unknown keys are rejected so typos fail closed. */
export function parseDeploymentProfile(raw: unknown, source: string): DeploymentProfile {
  const fail = (detail: string): never => {
    throw new Error(`Invalid deployment profile ${source}: ${detail}`);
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
    if (!(DEPLOYMENT_FEATURES as readonly string[]).includes(key)) {
      fail(`unknown feature '${key}' (expected ${DEPLOYMENT_FEATURES.join(', ')})`);
    }
  }
  const result = {} as Record<DeploymentFeature, boolean>;
  for (const feature of DEPLOYMENT_FEATURES) {
    const value = selection[feature];
    // Every feature is explicit: a missing key would otherwise inherit a default
    // that differs between new and legacy installations.
    if (typeof value !== 'boolean') fail(`features.${feature} must be true or false`);
    result[feature] = value as boolean;
  }
  if (record.accountLoggingOwner !== undefined && typeof record.accountLoggingOwner !== 'boolean') {
    fail('accountLoggingOwner must be true or false');
  }
  const owner = record.accountLoggingOwner === undefined ? {} : { accountLoggingOwner: record.accountLoggingOwner as boolean };
  if (record.compute === undefined) return { features: result, ...owner };
  const compute = record.compute;
  if (!Array.isArray(compute) || compute.length === 0) fail('compute must be a non-empty array of agentcore, ecs or lambda-microvm');
  const backends: ComputeBackend[] = [];
  for (const value of compute as unknown[]) {
    try {
      backends.push(resolveComputeBackend(value));
    } catch {
      fail(`unknown compute backend ${JSON.stringify(value)} (expected agentcore, ecs or lambda-microvm)`);
    }
  }
  if (new Set(backends).size !== backends.length) fail('compute lists a backend more than once');
  return { features: result, compute: backends, ...owner };
}

/** Stack the shared `abca.deployment.json` belongs to; mirrors `DEFAULT_STACK_NAME` in the CLI. */
const DEFAULT_PROFILE_STACK_NAME = 'backgroundagent-dev';
const STACK_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,127}$/;

/**
 * The profile file for a stack. Additional deployments from one checkout each get
 * `abca.deployment.<stackName>.json`. There is no fallback to the shared file: it
 * belongs to the default stack, and inheriting it would let one deployment's profile
 * delete another's modules (ADR-024 rule 3).
 */
export function deploymentProfileCandidates(stackName: unknown): string[] {
  return typeof stackName === 'string' && stackName !== DEFAULT_PROFILE_STACK_NAME && STACK_NAME_PATTERN.test(stackName)
    ? [`abca.deployment.${stackName}.json`]
    : [DEPLOYMENT_PROFILE_FILE];
}

/** Read the profile named by context, or the stack's repository-root file when present. */
export function readDeploymentProfile(node: Node, repoRoot: string = REPO_ROOT): DeploymentProfile | undefined {
  const configured: unknown = node.tryGetContext(DEPLOYMENT_PROFILE_CONTEXT);
  if (configured === 'none') return undefined;
  if (configured !== undefined && (typeof configured !== 'string' || !configured.trim())) {
    throw new Error(`Context '${DEPLOYMENT_PROFILE_CONTEXT}' must be a file path or 'none'`);
  }
  const names = configured === undefined ? deploymentProfileCandidates(node.tryGetContext('stackName')) : [configured];
  let file = '';
  let text: string | undefined;
  for (const name of names) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the path comes from the operator's own CDK context at synth time (or a validated stack name); reading any file they name is the feature, and no privilege boundary is crossed
    file = path.resolve(repoRoot, name);
    try {
      text = fs.readFileSync(file, 'utf-8');
      break;
    } catch (err) {
      // Only the implicit repository profiles are optional; an explicit path must exist.
      if (configured === undefined && (err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(`Cannot read deployment profile ${file}: ${(err as Error).message}`, { cause: err });
    }
  }
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid deployment profile ${file}: ${(err as Error).message}`, { cause: err });
  }
  return parseDeploymentProfile(parsed, file);
}

function contextBoolean(node: Node, key: string): boolean | undefined {
  const value: unknown = node.tryGetContext(key);
  if (value === undefined) return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`${key} must be true or false, got '${String(value)}'`);
}

/**
 * The one feature selection every construct consumes. Precedence: per-feature
 * context switch, then the profile, then the legacy topology.
 */
export function resolveDeploymentFeatures(node: Node, profile?: DeploymentFeatures): DeploymentFeatures {
  const base = profile ?? LEGACY_DEPLOYMENT_FEATURES;
  const result = {} as Record<DeploymentFeature, boolean>;
  for (const feature of DEPLOYMENT_FEATURES) {
    result[feature] = contextBoolean(node, FEATURE_CONTEXT_KEYS[feature]) ?? base[feature];
  }
  // The vault is a Linear sub-option; accepting it alone would deploy an
  // identity nothing can use.
  // Same lenient reading AgentStack has always applied to this switch.
  const vault: unknown = node.tryGetContext('enableLinearIdentityVault');
  if ((vault === true || vault === 'true') && !result.linear) {
    throw new Error('enableLinearIdentityVault requires the linear feature; enable Linear or drop the vault switch');
  }
  return result;
}

/**
 * Whether this deployment owns the account-level logging settings (#1085).
 * Precedence: the `accountLoggingOwner` context switch, then the profile, then
 * true, so a deployment without the setting behaves as before. `main.ts` passes
 * the result to `AgentStack` as a prop, and an explicit prop beats this whole
 * chain; `AgentStack` only calls this itself (context alone) when no prop is given.
 */
export function resolveAccountLoggingOwner(node: Node, profileValue?: boolean): boolean {
  return contextBoolean(node, ACCOUNT_LOGGING_OWNER_CONTEXT) ?? profileValue ?? true;
}

/** Linear and Jira OAuth bundle names written by `bgagent linear|jira setup`, outside CloudFormation. */
export const CHANNEL_OAUTH_SECRET_PATTERNS: readonly string[] = ['bgagent-linear-oauth-*', 'bgagent-jira-oauth-*'];

/**
 * The OAuth bundles an agent may read: only those of deployed trackers, named
 * for `deployment`, plus the account-wide legacy names while `legacy` is true (#1085).
 */
export function channelOauthSecretPatterns(features: DeploymentFeatures, deployment: string, legacy: boolean): string[] {
  return [
    ...(features.linear ? integrationSecretNamePatterns(deployment, 'linear', legacy) : []),
    ...(features.jira ? integrationSecretNamePatterns(deployment, 'jira', legacy) : []),
  ];
}

/** Features enabled in a selection, in catalog order. */
export function enabledFeatures(features: DeploymentFeatures): DeploymentFeature[] {
  return DEPLOYMENT_FEATURES.filter(feature => features[feature]);
}
