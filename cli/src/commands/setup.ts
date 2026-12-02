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

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import {
  CloudFormationClient,
  DescribeStacksCommand,
  paginateDescribeStacks,
  paginateListStackResources,
  UpdateStackCommand,
  waitUntilStackUpdateComplete,
} from '@aws-sdk/client-cloudformation';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { Command } from 'commander';
import {
  AccountLoggingState,
  accountLoggingUnknown,
  describeApiGatewayOwner,
  describeBedrockOwner,
  otherLiveOwner,
  readAccountLogging,
} from '../account-logging';
import { clearCredentials, getConfigDir, saveConfig, tryLoadConfig } from '../config';
import { debug } from '../debug';
import { Capability, CAPABILITY_CATALOG, isAvailableIn } from '../deployment-capabilities';
import {
  ACCOUNT_LOGGING_OWNER_CONTEXT,
  ACCOUNT_LOGGING_OWNER_OUTPUT,
  ComputeBackend,
  DEPLOYMENT_FEATURES,
  DEPLOYMENT_PROFILE_FILE,
  DeploymentFeature,
  DeploymentFeatures,
  DeploymentProfile,
  detectDeployedFeatures,
  enabledFeatures,
  findRepoRoot,
  MINIMAL_DEPLOYMENT_FEATURES,
  parseComputeList,
  parseFeatureList,
  readDeploymentProfile,
  serializeDeploymentProfile,
  writeDeploymentProfile,
} from '../deployment-profile';
import { CliError } from '../errors';
import { DEFAULT_STACK_NAME } from '../operator-context';
import { AccountPreparation, bootstrapNameProblem, planAccountPreparation, REQUIRED_BOOTSTRAP_VERSION } from '../setup-account';
import { describeDataLoss, parseStateBearingChanges } from '../setup-diff';
import {
  DeployProgress,
  formatDuration,
  Screen,
  Step,
  stripAnsi,
  Style,
  summarizeDiff,
} from '../setup-ui';
import { fetchConfigureBundleFromStack } from '../stack-outputs';
import { CliConfig } from '../types';
import { makeClient } from '../ua';

/** Context switches that override the profile; a stale one in cdk.json would silently contradict the wizard. */
const FEATURE_CONTEXT_KEYS: Readonly<Record<DeploymentFeature, string>> = {
  slack: 'enableSlack',
  linear: 'enableLinear',
  jira: 'enableJira',
  deployPreviewScreenshots: 'enableDeployPreviewScreenshots',
  agentRegistry: 'enableAgentRegistry',
  toolGateway: 'enableToolGateway',
};

/** Context the wizard owns; `--context` must not set it. */
const RESERVED_CONTEXT_KEYS = new Set([
  'stackName', 'deploymentProfile', 'compute_types', 'compute_type', ACCOUNT_LOGGING_OWNER_CONTEXT,
  ...Object.values(FEATURE_CONTEXT_KEYS),
]);

/** Lifts the Lambda MicroVMs Region check at synthesis. */
const MICROVM_REGION_OVERRIDE_CONTEXT = 'microvm_region_override';

/** CDK's bootstrap stack; ABCA's least-privilege variant publishes `BootstrapPolicyVersion`. */
const BOOTSTRAP_STACK = 'CDKToolkit';

const STACK_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,127}$/;
const REGION_PATTERN = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const CONTEXT_PATTERN = /^([A-Za-z][\w:.-]*)=(.*)$/s;
/** Upper bound for the bootstrap parameter update (IAM policy changes only). */
const BOOTSTRAP_UPDATE_TIMEOUT_S = 900;
/** Exit code for a cancelled setup, like a shell interrupt. */
export const SETUP_CANCELLED_EXIT_CODE = 130;
/** Failures listed on the result screen; the log has the rest. */
const MAX_FAILURES_SHOWN = 3;
/** The line mise ends a failed task with (`[//cdk:deploy] ERROR task failed`): it names the task, not the cause. */
const MISE_TASK_FAILED = /^\[[^\]]+\] ERROR task failed$/;
/** Width of the header's label column (`Account` plus a gap). */
const FIELD_LABEL_WIDTH = 9;
/** Width of the deployment picker's name column. */
const DEPLOYMENT_NAME_WIDTH = 28;
/** Width of the compute menu's label column. */
const COMPUTE_LABEL_WIDTH = 20;
/** Width of the review screen's label column. */
const REVIEW_LABEL_WIDTH = 30;

export interface ExistingStack {
  readonly outputs: ReadonlyMap<string, string>;
  readonly parameters: ReadonlyMap<string, string>;
  readonly status: string;
  readonly account: string;
}

export interface CallerIdentity {
  readonly account: string;
  readonly arn: string;
}

export interface DeploymentSummary {
  readonly name: string;
  readonly status: string;
  /** `DeploymentFeatures` output; absent on stacks that predate profiles. */
  readonly features?: string;
}

export interface RunResult {
  readonly code: number;
  readonly output: string;
}

/** Injectable side effects so the wizard is testable without AWS, a TTY or a deploy. */
export interface SetupDeps {
  readonly cwd: string;
  readonly interactive: boolean;
  /** Where text and live progress are drawn; `tty` enables in-place redraws and colour. */
  readonly screen: Screen;
  /** `null` when the stack does not exist; other failures throw. */
  readonly describeStack: (region: string, stackName: string) => Promise<ExistingStack | null>;
  readonly hasToolGateway: (region: string, stackName: string) => Promise<boolean>;
  /** The identity the AWS credentials resolve to (STS GetCallerIdentity); throws when they are invalid. */
  readonly callerIdentity: (region: string) => Promise<CallerIdentity>;
  /**
   * Who owns Bedrock model invocation logging and the API Gateway CloudWatch role in this account
   * and Region (#1085). Absent: setup does not look. A rejection is reported, not fatal.
   */
  readonly accountLogging?: (region: string) => Promise<AccountLoggingState>;
  /** ABCA application stacks in the Region (root stacks with the Task API outputs). */
  readonly listDeployments: (region: string) => Promise<DeploymentSummary[]>;
  /** Rejects with a cancellation CliError when input closes (EOF, Ctrl-C). */
  readonly ask: (question: string) => Promise<string>;
  /** Runs `mise <args>` without a terminal: output goes to `logFile` and, line by line, to `onLine`. */
  readonly run: (args: readonly string[], options: {
    cwd: string; env: NodeJS.ProcessEnv; logFile: string; onLine?: (line: string) => void;
  }) => Promise<RunResult>;
  readonly configureFromStack: (region: string, stackName: string) => Promise<CliConfig>;
  /**
   * The container engine CDK should build the agent image with: `CDK_DOCKER`
   * when set, else Docker, else Finch; `undefined` when none is running.
   */
  readonly containerEngine: () => Promise<string | undefined>;
  /** Set the bootstrap stack's `ComputeTypes` parameter, keeping every other value; waits for completion. */
  readonly setBootstrapComputeTypes: (region: string, computeTypes: readonly ComputeBackend[]) => Promise<void>;
  /** Monotonic clock for durations. */
  readonly now: () => number;
  /**
   * How to invoke this CLI in printed commands: `bgagent` when installed on PATH,
   * otherwise `node <path to bgagent.js>` exactly as the operator launched it.
   */
  readonly cliCommand?: string;
}

export interface SetupOptions {
  readonly region?: string;
  readonly stackName?: string;
  readonly features?: string;
  readonly compute?: string;
  readonly context?: readonly string[];
  readonly yes?: boolean;
  readonly deploy?: boolean;
  readonly acceptDataLoss?: boolean;
  readonly repoRoot?: string;
  /** `true` or `false`: whether this deployment owns the account-level logging settings (#1085). */
  readonly accountLoggingOwner?: string;
}

export function setupCancelled(): CliError {
  return new CliError('Setup cancelled; nothing was written or deployed.', SETUP_CANCELLED_EXIT_CODE);
}

function repoCdkDir(repoRoot: string): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- repoRoot is the operator's own checkout (cwd or --repo-root), validated by findRepoRoot; the joined segment is a literal
  return path.join(repoRoot, 'cdk');
}

/** Persistent CDK context sources, lowest precedence first: where two set a key, CDK uses the later one. */
function persistentContext(repoRoot: string): Array<{ source: string; context: Record<string, unknown> }> {
  const cdkDir = repoCdkDir(repoRoot);
  const sources = [
    { source: '~/.cdk.json', file: `${os.homedir()}${path.sep}.cdk.json`, nested: true },
    { source: 'cdk/cdk.context.json', file: `${cdkDir}${path.sep}cdk.context.json`, nested: false },
    { source: 'cdk/cdk.json', file: `${cdkDir}${path.sep}cdk.json`, nested: true },
  ];
  const result: Array<{ source: string; context: Record<string, unknown> }> = [];
  for (const { source, file, nested } of sources) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      result.push({ source, context: (nested ? parsed.context as Record<string, unknown> | undefined : parsed) ?? {} });
    } catch (err) {
      throw new CliError(`Cannot parse ${file}: ${(err as Error).message}`);
    }
  }
  return result;
}

/** Reject feature switches in persistent CDK context that would override the confirmed selection. */
export function conflictingContextOverrides(
  repoRoot: string,
  selection: DeploymentFeatures,
  compute?: readonly ComputeBackend[],
  accountLoggingOwner?: boolean,
): string[] {
  const conflicts: string[] = [];
  for (const { source, context } of persistentContext(repoRoot)) {
    const ownerContext = context[ACCOUNT_LOGGING_OWNER_CONTEXT];
    if (accountLoggingOwner !== undefined && ownerContext !== undefined && String(ownerContext) !== String(accountLoggingOwner)) {
      conflicts.push(`${source} sets ${ACCOUNT_LOGGING_OWNER_CONTEXT}=${String(ownerContext)}`);
    }
    // Context beats the profile at synth, so a stale compute selection would win silently.
    const configured = context.compute_types ?? context.compute_type;
    if (compute && configured !== undefined
      && (Array.isArray(configured) ? configured.join(',') : String(configured)) !== compute.join(',')) {
      conflicts.push(`${source} sets compute_types=${String(configured)}`);
    }
    if (context.deploymentProfile !== undefined) {
      conflicts.push(`${source} sets deploymentProfile=${String(context.deploymentProfile)}`);
    }
    for (const feature of DEPLOYMENT_FEATURES) {
      const value = context[FEATURE_CONTEXT_KEYS[feature]];
      if (value !== undefined && String(value) !== String(selection[feature])) {
        conflicts.push(`${source} sets ${FEATURE_CONTEXT_KEYS[feature]}=${String(value)}`);
      }
    }
  }
  return conflicts;
}

/** Validate `--context key=value` pass-through (topology, compute, etc.). */
export function parseContextArgs(values: readonly string[]): Map<string, string> {
  const context = new Map<string, string>();
  for (const value of values) {
    const match = CONTEXT_PATTERN.exec(value);
    if (!match) throw new CliError(`--context must be key=value, got '${value}'.`);
    if (RESERVED_CONTEXT_KEYS.has(match[1])) {
      throw new CliError(`--context ${match[1]} is managed by setup; use --stack-name or --features instead.`);
    }
    context.set(match[1], match[2]);
  }
  return context;
}

/**
 * Operator context the stack was deployed with but this run would drop. A
 * dropped `networkTopology` would rebuild the VPC, which is not a feature
 * change and must not ride along with one. (Compute is read from the stack.)
 */
async function missingDeploymentContext(
  deps: SetupDeps,
  region: string,
  stackName: string,
  context: ReadonlyMap<string, string>,
  repoRoot: string,
): Promise<string[]> {
  const persistent = new Map(persistentContext(repoRoot).flatMap(({ context: values }) => Object.entries(values)));
  const has = (key: string) => context.has(key) || persistent.has(key);
  const missing: string[] = [];
  if (!has('networkTopology') && (await deps.describeStack(region, `${stackName}-network`))) {
    missing.push('--context networkTopology=split');
  }
  return missing;
}

async function confirm(deps: SetupDeps, question: string, defaultYes: boolean): Promise<boolean> {
  const answer = (await deps.ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

function unavailableMessage(capability: Capability, name: string, region: string): string {
  return `${capability.label} ('${name}') is unavailable in ${region} (supported: ${capability.regions?.join(', ')}). ${capability.remediation}`;
}

function unavailableIn(region: string, selection: DeploymentFeatures): string[] {
  return enabledFeatures(selection)
    .filter(feature => !isAvailableIn(CAPABILITY_CATALOG.features[feature], region))
    .map(feature => unavailableMessage(CAPABILITY_CATALOG.features[feature], feature, region));
}

/**
 * The override context lifts the Lambda MicroVMs check at synthesis (ADR-021), so it lifts it
 * here. `--context` wins over the persistent sources.
 */
function assertComputeAvailable(
  region: string,
  compute: readonly ComputeBackend[],
  context: ReadonlyMap<string, string>,
  repoRoot: string,
): void {
  const effective = new Map<string, unknown>([
    ...persistentContext(repoRoot).flatMap(({ context: values }) => Object.entries(values)),
    ...context,
  ]);
  const overridden = Boolean(effective.get(MICROVM_REGION_OVERRIDE_CONTEXT));
  const unavailable = compute
    .filter(backend => !isAvailableIn(CAPABILITY_CATALOG.compute[backend], region))
    .filter(backend => !(overridden && backend === 'lambda-microvm'));
  if (unavailable.length > 0) {
    throw new CliError(unavailable.map(backend => unavailableMessage(CAPABILITY_CATALOG.compute[backend], backend, region)).join('\n'));
  }
}

/** Writes text lines and styles them consistently. */
class Ui {
  readonly style: Style;
  constructor(private readonly deps: SetupDeps) {
    this.style = new Style(deps.screen.tty && !process.env.NO_COLOR);
  }
  line(text = ''): void {
    this.deps.screen.write(`${text}\n`);
  }
  title(text: string): void {
    this.line();
    this.line(`  ${this.style.bold(text)}`);
    this.line(`  ${this.style.dim('─'.repeat(text.length))}`);
  }
  field(label: string, value: string): void {
    this.line(`  ${this.style.dim(label.padEnd(FIELD_LABEL_WIDTH))}${value}`);
  }
}

async function chooseCompute(deps: SetupDeps, ui: Ui, defaults: readonly ComputeBackend[]): Promise<ComputeBackend[]> {
  const options: Array<{ label: string; detail: string; compute: ComputeBackend[] }> = [
    { label: 'AgentCore Runtime', detail: 'recommended — managed, starts in seconds', compute: ['agentcore'] },
    { label: 'ECS Fargate', detail: 'containers — larger builds, slower start', compute: ['ecs'] },
    { label: 'Both', detail: 'AgentCore by default; repositories can opt into ECS', compute: ['agentcore', 'ecs'] },
  ];
  const preselected = Math.max(0, options.findIndex(option => option.compute.join(',') === defaults.join(',')));
  ui.title('Where should agents run?');
  options.forEach((option, index) => {
    ui.line(`  ${index + 1}) ${option.label.padEnd(COMPUTE_LABEL_WIDTH)}${ui.style.dim(option.detail)}`);
  });
  for (;;) {
    const answer = (await deps.ask(`  Choose [${preselected + 1}]: `)).trim();
    if (!answer) return options[preselected].compute;
    const choice = Number.parseInt(answer, 10);
    if (choice >= 1 && choice <= options.length) return options[choice - 1].compute;
    ui.line(`  ${ui.style.yellow(`Enter a number from 1 to ${options.length}.`)}`);
  }
}

/** `arn:aws:sts::123:assumed-role/Admin/me` → `Admin (assumed role)`. */
export function identityLabel(arn: string): string {
  const assumed = /:assumed-role\/([^/]+)\//.exec(arn);
  if (assumed) return `${assumed[1]} (assumed role)`;
  const user = /:user\/(.+)$/.exec(arn);
  if (user) return `${user[1]} (IAM user)`;
  return arn.endsWith(':root') ? 'account root' : arn;
}

function suggestStackName(taken: ReadonlySet<string>): string {
  if (!taken.has(DEFAULT_STACK_NAME)) return DEFAULT_STACK_NAME;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${DEFAULT_STACK_NAME}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

async function askNewStackName(
  deps: SetupDeps,
  ui: Ui,
  region: string,
  taken: ReadonlySet<string>,
  abcaBootstrap: boolean,
): Promise<string> {
  const suggestion = suggestStackName(taken);
  for (;;) {
    const answer = (await deps.ask(`  Name for the new deployment [${suggestion}]: `)).trim() || suggestion;
    if (!STACK_NAME_PATTERN.test(answer)) {
      ui.line(`  ${ui.style.yellow('Use letters, numbers and hyphens, starting with a letter.')}`);
      continue;
    }
    if (taken.has(answer)) {
      ui.line(`  ${ui.style.yellow(`'${answer}' already exists; pick it from the list to update it, or choose another name.`)}`);
      continue;
    }
    // A stack the picker leaves out (no Task API outputs), e.g. a failed first create.
    const unlisted = await deps.describeStack(region, answer);
    const nameProblem = abcaBootstrap ? bootstrapNameProblem(answer) : undefined;
    if (unlisted) {
      ui.line(`  ${ui.style.yellow(`'${answer}' exists (${unlisted.status}) but is not a working ABCA deployment; delete it, or rerun with --stack-name ${answer}.`)}`);
    } else if (nameProblem) {
      ui.line(`  ${ui.style.yellow(nameProblem)}`);
    } else {
      return answer;
    }
  }
}

/** Update an existing deployment, or name a new one in the same account. */
async function chooseDeployment(
  deps: SetupDeps,
  ui: Ui,
  region: string,
  deployments: readonly DeploymentSummary[],
  abcaBootstrap: boolean,
): Promise<{ stackName: string; additional: boolean }> {
  const taken = new Set(deployments.map(deployment => deployment.name));
  if (deployments.length === 0) {
    return { stackName: await askNewStackName(deps, ui, region, taken, abcaBootstrap), additional: false };
  }
  ui.title('Existing deployments in this account');
  // Long stack names widen the column so the status never runs into the name.
  const nameWidth = Math.max(DEPLOYMENT_NAME_WIDTH, ...deployments.map(deployment => deployment.name.length + 2));
  deployments.forEach((deployment, index) => {
    const features = deployment.features === undefined ? 'features not recorded'
      : deployment.features === 'none' ? 'core only'
        : deployment.features.split(',').map(f => CAPABILITY_CATALOG.features[f as DeploymentFeature]?.label ?? f).join(', ');
    ui.line(`  ${index + 1}) ${deployment.name.padEnd(nameWidth)}${ui.style.dim(`${deployment.status} · ${features}`)}`);
  });
  const createIndex = deployments.length + 1;
  ui.line(`  ${createIndex}) ${ui.style.bold('Create a new deployment')}`);
  for (;;) {
    const answer = (await deps.ask('  Update an existing deployment or create a new one? [1]: ')).trim() || '1';
    const choice = Number.parseInt(answer, 10);
    if (choice >= 1 && choice <= deployments.length) return { stackName: deployments[choice - 1].name, additional: false };
    if (choice === createIndex) return { stackName: await askNewStackName(deps, ui, region, taken, abcaBootstrap), additional: true };
    ui.line(`  ${ui.style.yellow(`Enter a number from 1 to ${createIndex}.`)}`);
  }
}

function computeLabel(compute: readonly ComputeBackend[]): string {
  return compute.map(backend => CAPABILITY_CATALOG.compute[backend].label).join(' + ');
}

async function chooseInteractively(
  deps: SetupDeps,
  ui: Ui,
  region: string,
  defaults: DeploymentFeatures,
): Promise<DeploymentFeatures> {
  const result: Record<DeploymentFeature, boolean> = { ...MINIMAL_DEPLOYMENT_FEATURES };
  ui.title('Choose optional features');
  ui.line(`  ${ui.style.dim('The core platform (Task API, agent runtime, Cedar approvals, GitHub PRs) is always deployed.')}`);
  for (const feature of DEPLOYMENT_FEATURES) {
    const capability = CAPABILITY_CATALOG.features[feature];
    ui.line();
    if (!isAvailableIn(capability, region)) {
      ui.line(`  ${ui.style.dim(`✗ ${capability.label} — not available in ${region}`)}`);
      continue;
    }
    const tag = capability.maturity === 'experimental' ? ` ${ui.style.yellow('(experimental)')}` : '';
    ui.line(`  ${ui.style.bold(capability.label)}${tag}`);
    // Design-record references mean nothing to an operator choosing features.
    ui.line(`  ${ui.style.dim(capability.description.replace(/\s*\(ADR-[^)]*\)/g, ''))}`);
    result[feature] = await confirm(deps, `  Enable ${capability.label}?`, defaults[feature]);
  }
  return result;
}

const PREPARATION_LABELS: Readonly<Record<AccountPreparation, string>> = {
  bootstrap: 'Install the CDK bootstrap (one-time, least-privilege deploy roles)',
  rebootstrap: `Update the CDK bootstrap to version ${REQUIRED_BOOTSTRAP_VERSION}`,
  computeTypes: 'Allow the selected compute in the CDK bootstrap',
};

function printReview(
  ui: Ui,
  selection: DeploymentFeatures,
  removed: readonly DeploymentFeature[],
  compute: { readonly backends: readonly ComputeBackend[]; readonly deployed?: readonly ComputeBackend[] },
  preparation: readonly AccountPreparation[],
): void {
  const { style } = ui;
  ui.title('Review');
  const added = compute.deployed ? compute.backends.filter(backend => !compute.deployed!.includes(backend)) : [];
  const computeNote = !compute.deployed ? '' : added.length > 0 ? ` (adding ${computeLabel(added)})` : ' (deployed)';
  ui.line(`  ${style.dim('Compute'.padEnd(REVIEW_LABEL_WIDTH + 2))}${computeLabel(compute.backends)}${style.dim(computeNote)}`);
  ui.line();
  ui.line(`  ${style.green('✓')} ${'Core platform'.padEnd(REVIEW_LABEL_WIDTH)}${style.dim('always included')}`);
  ui.line(`    ${style.dim('Task API & sign-in · agent runtime & network controls · Cedar approvals')}`);
  ui.line(`    ${style.dim('task history & budgets · GitHub task/PR workflow · monitoring')}`);
  for (const feature of DEPLOYMENT_FEATURES) {
    const { label } = CAPABILITY_CATALOG.features[feature];
    if (removed.includes(feature)) {
      ui.line(`  ${style.red('✗')} ${label.padEnd(REVIEW_LABEL_WIDTH)}${style.red('will be removed')}`);
    } else if (selection[feature]) {
      ui.line(`  ${style.green('✓')} ${label}`);
    } else {
      ui.line(`  ${style.dim(`✗ ${label.padEnd(REVIEW_LABEL_WIDTH)}not included`)}`);
    }
  }
  if (preparation.length > 0) {
    ui.line();
    ui.line(`  ${style.bold('Account preparation')}`);
    for (const step of preparation) ui.line(`  ${style.cyan('•')} ${PREPARATION_LABELS[step]}`);
  }
}

/** Commands that finish wiring a feature after its resources are deployed. */
const FEATURE_SETUP_STEPS: Partial<Record<DeploymentFeature, readonly [string, string]>> = {
  slack: ['Connect Slack', 'bgagent slack setup'],
  linear: ['Connect a Linear workspace', 'bgagent linear setup <workspace-slug>'],
  jira: ['Connect Jira', 'bgagent jira setup'],
};

function printNextSteps(
  ui: Ui,
  cli: string,
  region: string,
  stackName: string,
  update: { readonly existing: boolean; readonly added: readonly DeploymentFeature[] },
): void {
  const { style } = ui;
  const flags = `--region ${region}${stackName === DEFAULT_STACK_NAME ? '' : ` --stack-name ${stackName}`}`;
  // A new installation needs the full path to a first task; an update only the features it added.
  const steps: Array<readonly [string, string]> = update.existing ? [] : [
    ['Store a GitHub token for the agent', `${cli} github set-token ${flags}`],
    ['Create your user', `${cli} admin invite-user you@example.com ${flags}`],
    ['Sign in', `${cli} login --username you@example.com`],
    ['Onboard a repository', `${cli} repo onboard owner/repo ${flags}`],
  ];
  for (const feature of update.added) {
    const step = FEATURE_SETUP_STEPS[feature];
    if (step) steps.push([step[0], `${step[1].replace(/^bgagent/, cli)} ${flags}`]);
  }
  if (steps.length === 0) return;
  ui.title('Next steps');
  steps.forEach(([label, command], index) => {
    ui.line(`  ${index + 1}. ${label}`);
    ui.line(`     ${style.cyan(command)}`);
  });
}

/** `~/.bgagent/logs/x` rather than a long absolute path. */
function displayLogPath(file: string): string {
  const home = os.homedir();
  return file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
}

/** The most useful lines of raw output when CloudFormation reported no reason. */
function errorLines(output: string | readonly string[]): string[] {
  const lines = (typeof output === 'string' ? stripAnsi(output).split('\n') : [...output])
    .map(line => line.trim()).filter(line => line !== '' && !MISE_TASK_FAILED.test(line));
  // `fail` also matches the `FAIL:` of the bootstrap preflight and the `fail:` of CDK's asset build and publish.
  const errors = lines.filter(line => /error|fail|❌|denied|not authorized|exception/i.test(line));
  return (errors.length > 0 ? errors : lines).slice(-MAX_FAILURES_SHOWN);
}

/** Stronger gate for data loss: type the stack name, or `--yes --accept-data-loss`. */
async function confirmDataLoss(deps: SetupDeps, opts: SetupOptions, stackName: string, interactive: boolean): Promise<boolean> {
  if (opts.yes || !interactive) {
    if (!opts.acceptDataLoss) {
      throw new CliError('Refusing to remove state-bearing resources non-interactively. Add --accept-data-loss to proceed.');
    }
    return true;
  }
  return (await deps.ask(`  Type the stack name (${stackName}) to confirm: `)).trim() === stackName;
}

/** `--account-logging-owner true|false`; anything else fails rather than being read as false. */
function parseAccountLoggingOwnerOption(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === 'true' || value === 'false') return value === 'true';
  throw new CliError(`--account-logging-owner must be true or false, got '${value}'.`);
}

/**
 * An unreadable state is not "nobody owns it": defaulting to owner would take the settings over
 * from a deployment that may be using them. Refuse and ask for an explicit choice; a guessed
 * `false` would be written into the profile and could leave nothing owning them.
 */
function assertOwnersKnown(region: string, state: AccountLoggingState | undefined, unread: string | undefined): void {
  const unknown = state ? accountLoggingUnknown(state) : unread ?? 'the read failed';
  if (unknown === undefined) return;
  throw new CliError(
    `Cannot tell who owns the account-level logging settings in ${region} (${unknown}). Re-run with credentials that can read them, `
    + 'or choose explicitly with --account-logging-owner true (take them over) or --account-logging-owner false (leave them to another deployment).',
  );
}

/** Does this deployment hold the settings now: its stack says so, or it is the live owner of either one. */
function holdsSettings(stackName: string, deployed: boolean | undefined, state: AccountLoggingState | undefined): boolean {
  if (deployed === true) return true;
  const bedrock = state?.bedrock.ok ? state.bedrock.value : undefined;
  const apiGateway = state?.apiGateway.ok ? state.apiGateway.value : undefined;
  return (bedrock?.stackName === stackName && bedrock.stackExists === true)
    || (apiGateway?.stackName === stackName && apiGateway.stackExists === true);
}

/**
 * Decide, and report, whether this deployment owns the account-level logging settings of its
 * account and Region: Bedrock model invocation logging and the API Gateway CloudWatch role (#1085).
 *
 * Precedence: the flag, then the deployment's profile, then what the deployed stack publishes
 * (a stack from before the setting owns them), then, for a new deployment, whether another live
 * deployment already owns them: a second owner would take the settings over and break the first
 * when it is retired. A deployment that does not own them needs the account's API Gateway role
 * to exist, or its deploy fails when API Gateway enables method logging.
 */
async function chooseAccountLogging(
  deps: SetupDeps,
  opts: SetupOptions,
  ui: Ui,
  region: string,
  stackName: string,
  existing: ExistingStack | null,
  profile: DeploymentProfile | undefined,
  deploying: boolean,
): Promise<boolean> {
  const { style } = ui;
  const requested = parseAccountLoggingOwnerOption(opts.accountLoggingOwner);
  let state: AccountLoggingState | undefined;
  let unread: string | undefined;
  if (deps.accountLogging) {
    try {
      state = await deps.accountLogging(region);
    } catch (err) {
      unread = err instanceof Error ? err.message : String(err);
    }
  }
  const deployed = existing ? existing.outputs.get(ACCOUNT_LOGGING_OWNER_OUTPUT) !== 'false' : undefined;
  const other = state ? otherLiveOwner(state, stackName) : undefined;
  const decided = requested ?? profile?.accountLoggingOwner ?? deployed;
  if (deps.accountLogging && decided === undefined) assertOwnersKnown(region, state, unread);
  const owner = decided ?? other === undefined;
  if (deploying && !owner && !opts.acceptDataLoss && other === undefined && holdsSettings(stackName, deployed, state)) {
    throw new CliError(
      `${stackName} owns the account-level logging settings, and no other live deployment does. Deploying it with accountLoggingOwner=false `
      + 'deletes the log group and role that Bedrock and API Gateway still use. Deploy the successor with --account-logging-owner true first, '
      + 'or pass --accept-data-loss to proceed anyway.',
    );
  }

  ui.line();
  ui.line(`  ${style.bold('Account-level logging')} ${style.dim(`(shared by every deployment in this account and ${region})`)}`);
  if (state) {
    ui.line(`  ${style.dim('Bedrock invocation logging  ')}${describeBedrockOwner(state.bedrock)}`);
    ui.line(`  ${style.dim('API Gateway logging role    ')}${describeApiGatewayOwner(state.apiGateway)}`);
  } else if (unread) {
    ui.line(`  ${style.dim(`Could not read the current owners (${unread}).`)}`);
  }
  if (owner) {
    ui.line(`  ${style.green('✓')} This deployment owns them${other ? ` ${style.yellow(`and takes them over from ${other}`)}` : ''}.`);
    if (other) {
      ui.line(`  ${style.dim(`${other} keeps running, but its Bedrock invocation logs stop and its API Gateway logging uses this deployment's role.`)}`);
      ui.line(`  ${style.dim('If that is not intended, pass --account-logging-owner false.')}`);
    }
  } else {
    ui.line(`  ${style.green('✓')} This deployment leaves them alone (accountLoggingOwner=false)${other ? `: ${other} owns them` : ''}.`);
    if (other && requested === undefined && profile?.accountLoggingOwner === undefined && deployed === undefined) {
      ui.line(`  ${style.dim('Pass --account-logging-owner true to take them over instead.')}`);
    }
    if (!other) {
      ui.line(`  ${style.yellow('⚠')} No live deployment owns them, so nothing keeps them configured.`);
    }
    if (deployed === true) {
      ui.line(`  ${style.yellow('⚠')} This deployment owned them. Hand them to another deployment first, or Bedrock logging points at a deleted log group.`);
    }
    if (state?.apiGateway.ok && !state.apiGateway.value.roleArn) {
      const message = 'No API Gateway CloudWatch role is set in this account and Region, and this deployment does not create one, '
        + 'so API Gateway cannot enable method logging and the deploy fails. Deploy the owner first, or pass --account-logging-owner true.';
      if (deploying) throw new CliError(message);
      ui.line(`  ${style.yellow('⚠')} ${message}`);
    }
  }
  return owner;
}

/**
 * The profile setup writes. It names `accountLoggingOwner` only when the value departs from the
 * default or the file already named it, so profiles of existing deployments do not change.
 */
function profileToWrite(
  features: DeploymentFeatures,
  compute: readonly ComputeBackend[],
  accountLoggingOwner: boolean,
  current: DeploymentProfile | undefined,
): DeploymentProfile {
  const named = !accountLoggingOwner || current?.accountLoggingOwner !== undefined;
  return { features, compute, ...(named ? { accountLoggingOwner } : {}) };
}

/** Interactive or scripted `bgagent setup` (ADR-024). */
// eslint-disable-next-line complexity -- predates the ceiling (132 when it landed); must not grow
export async function runSetup(opts: SetupOptions, deps: SetupDeps): Promise<void> {
  const ui = new Ui(deps);
  const { style } = ui;
  const repoRoot = findRepoRoot(opts.repoRoot ?? deps.cwd);
  const cli = deps.cliCommand ?? 'bgagent';
  if (opts.stackName !== undefined && !STACK_NAME_PATTERN.test(opts.stackName)) {
    throw new CliError(`Invalid stack name '${opts.stackName}'.`);
  }
  const prompting = deps.interactive && !opts.yes;
  const deploying = opts.deploy !== false;
  if (!deps.interactive && opts.features === undefined && !opts.yes) {
    throw new CliError('No terminal detected. Pass --features <list|none> (and --yes to deploy) for non-interactive setup.');
  }
  // Fail before a long diff rather than block on a prompt nobody can answer.
  if (!deps.interactive && deploying && !opts.yes) {
    throw new CliError('Non-interactive deploys require --yes (or pass --no-deploy to only write the profile).');
  }
  const extraContext = parseContextArgs(opts.context ?? []);

  // 1. Region first: availability decides what may be offered.
  let region = opts.region ?? tryLoadConfig()?.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!region && deps.interactive && !opts.yes && opts.features === undefined) {
    region = (await deps.ask('  AWS Region to deploy ABCA into: ')).trim();
  }
  if (!region) throw new CliError('AWS region is required. Pass --region or set AWS_REGION.');
  if (!REGION_PATTERN.test(region)) throw new CliError(`Invalid AWS Region '${region}'.`);
  const { core } = CAPABILITY_CATALOG;
  if (!isAvailableIn(core, region)) {
    throw new CliError(
      `ABCA cannot be deployed to ${region}: ${core.requiredServices.join(' and ')} are required `
      + `(supported: ${core.regions?.join(', ')}). ${core.remediation}`,
    );
  }

  // 2. Confirm the account before anything reads or writes it.
  let identity: CallerIdentity;
  try {
    identity = await deps.callerIdentity(region);
  } catch (err) {
    throw new CliError(
      `Your AWS credentials could not be verified (${err instanceof Error ? err.message : String(err)}). `
      + 'Sign in (for example `aws sso login` or set AWS_PROFILE) and run bgagent setup again.',
    );
  }
  const account = identity.account;
  ui.title('ABCA setup');
  ui.field('Account', `${account}  ${style.dim(identityLabel(identity.arn))}`);
  ui.field('Region', region);
  if (prompting && !(await confirm(deps, `  Deploy into AWS account ${account}?`, true))) {
    ui.line(`  ${style.dim('Switch credentials (for example AWS_PROFILE=<profile>) and run bgagent setup again.')}`);
    throw setupCancelled();
  }

  // ABCA's own bootstrap (installed by this run, or publishing BootstrapPolicyVersion) only
  // deploys the stack names its policies cover; a standard admin bootstrap deploys any name.
  const bootstrap = await deps.describeStack(region, BOOTSTRAP_STACK);
  const abcaBootstrap = !bootstrap || bootstrap.outputs.has('BootstrapPolicyVersion');

  // 3. Which deployment: an explicit --stack-name, the picker, or the default.
  let stackName = opts.stackName ?? DEFAULT_STACK_NAME;
  let additional = false;
  if (opts.stackName === undefined && prompting) {
    const deployments = await deps.listDeployments(region);
    ({ stackName, additional } = await chooseDeployment(deps, ui, region, deployments, abcaBootstrap));
  }

  // 4. Existing deployment: preselect what is there so a rerun never proposes deletion.
  const existing = await deps.describeStack(region, stackName);
  if (existing && existing.status.endsWith('_IN_PROGRESS')) {
    throw new CliError(`Stack '${stackName}' is ${existing.status}; wait for it to finish before running setup.`);
  }
  const deployed = existing ? detectDeployedFeatures(existing.outputs, () => false) : undefined;
  const deployedFeatures = deployed?.source === 'inferred'
    ? { ...deployed.features, toolGateway: await deps.hasToolGateway(region, stackName) }
    : deployed?.features;
  // Rejected before any prompt or diff: a create the bootstrap cannot complete ends in ROLLBACK_FAILED.
  const nameProblem = !existing && abcaBootstrap ? bootstrapNameProblem(stackName) : undefined;
  if (nameProblem) throw new CliError(`Cannot create '${stackName}': ${nameProblem}`);
  const profile = readDeploymentProfile(repoRoot, stackName);
  const defaults = deployedFeatures ?? profile?.features ?? MINIMAL_DEPLOYMENT_FEATURES;
  // Every stack since #912 publishes ComputeTypes; older stacks publish only ComputeSubstrate.
  const substrate = existing?.outputs.get('ComputeSubstrate');
  if (existing && !existing.outputs.has('ComputeTypes') && substrate && substrate !== 'agentcore' && opts.compute === undefined) {
    throw new CliError(`Stack '${stackName}' predates the ComputeTypes output and reports ComputeSubstrate=${substrate}. `
      + `Pass --compute (for example --compute agentcore,${substrate}) so setup does not remove that backend.`);
  }
  const deployedCompute = existing ? parseComputeList(existing.outputs.get('ComputeTypes') ?? substrate ?? 'agentcore') : undefined;

  ui.line();
  ui.field('Stack', `${stackName} ${style.dim(existing ? `(existing · ${existing.status})` : '(new installation)')}`);
  if (additional) {
    ui.line(`  ${style.dim('This adds a separate deployment alongside the existing one(s); they share only the CDK bootstrap.')}`);
    ui.line(`  ${style.dim('Account-level logging (Bedrock invocation logs, API Gateway role) has one owner per account and Region; see below.')}`);
  }
  if (extraContext.size > 0) ui.field('Context', [...extraContext].map(([key, value]) => `${key}=${value}`).join(' '));
  if (deployedFeatures) {
    const names = enabledFeatures(deployedFeatures).map(f => CAPABILITY_CATALOG.features[f].label);
    ui.field('Deployed', `${names.join(', ') || 'core only'}${deployed?.source === 'inferred' ? style.dim(' (detected)') : ''}`);
  } else if (!profile) {
    ui.line(`  ${style.dim('New installation: every optional feature defaults to off (the governed minimal profile).')}`);
  }

  for (const feature of enabledFeatures(deployedFeatures ?? MINIMAL_DEPLOYMENT_FEATURES)) {
    if (!isAvailableIn(CAPABILITY_CATALOG.features[feature], region)) {
      throw new CliError(
        `Stack '${stackName}' already deploys ${CAPABILITY_CATALOG.features[feature].label}, which the capability catalog `
        + `lists as unavailable in ${region}. The catalog (verified ${CAPABILITY_CATALOG.lastVerified}) may be stale; `
        + 'update contracts/deployment-capabilities.json rather than letting setup remove it.',
      );
    }
  }
  if (existing) {
    const missing = await missingDeploymentContext(deps, region, stackName, extraContext, repoRoot);
    if (missing.length > 0) {
      throw new CliError(
        `Stack '${stackName}' was deployed with context this run would drop. Rerun with ${missing.join(' ')} `
        + '(or set it in cdk/cdk.json) so only feature changes are applied.',
      );
    }
  }

  // 5. Compute: chosen once, at installation. An existing stack keeps its backends;
  // adding one is allowed, removing one is a migration (docs/design/COMPUTE.md).
  let compute: ComputeBackend[];
  if (opts.compute !== undefined) {
    compute = parseComputeList(opts.compute);
    const dropped = (deployedCompute ?? []).filter(backend => !compute.includes(backend));
    if (dropped.length > 0) {
      throw new CliError(
        `Stack '${stackName}' runs on ${computeLabel(deployedCompute!)}; setup will not remove ${computeLabel(dropped)}. `
        + 'Follow the backend transition procedure in docs/design/COMPUTE.md instead.',
      );
    }
    // The first backend is the repository default; reordering moves every repository without an explicit one.
    if (deployedCompute && compute[0] !== deployedCompute[0]) {
      ui.line(`  ${style.yellow('⚠')} The repository default changes from ${CAPABILITY_CATALOG.compute[deployedCompute[0]].label} to ${CAPABILITY_CATALOG.compute[compute[0]].label}.`);
      if (prompting && !(await confirm(deps, '  Change the default backend?', false))) throw setupCancelled();
    }
  } else if (deployedCompute) {
    compute = deployedCompute;
  } else if (prompting) {
    compute = await chooseCompute(deps, ui, profile?.compute ?? ['agentcore']);
  } else {
    compute = [...(profile?.compute ?? ['agentcore'])];
  }
  assertComputeAvailable(region, compute, extraContext, repoRoot);
  const accountLoggingOwner = await chooseAccountLogging(deps, opts, ui, region, stackName, existing, profile, deploying);

  // 6. Features, validated against the Region whatever their source.
  let selection: DeploymentFeatures;
  if (opts.features !== undefined) {
    selection = parseFeatureList(opts.features);
  } else if (deps.interactive && !opts.yes) {
    selection = await chooseInteractively(deps, ui, region, defaults);
  } else {
    selection = defaults;
  }
  const unavailable = unavailableIn(region, selection);
  if (unavailable.length > 0) throw new CliError(unavailable.join('\n'));

  const removed = enabledFeatures(deployedFeatures ?? MINIMAL_DEPLOYMENT_FEATURES).filter(f => !selection[f]);
  const chosen = profileToWrite(selection, compute, accountLoggingOwner, profile);
  const preparation = deploying ? planAccountPreparation(bootstrap, compute) : { steps: [], computeTypes: [], standardBootstrap: false };
  printReview(ui, selection, removed, { backends: compute, deployed: deployedCompute }, preparation.steps);
  if (preparation.standardBootstrap) {
    ui.line();
    ui.line(`  ${style.dim('This account uses the standard CDK bootstrap; setup deploys with it, leaves it unchanged')}`);
    ui.line(`  ${style.dim('and skips the deploy\'s least-privilege bootstrap check (ABCA_SKIP_BOOTSTRAP_PREFLIGHT=1).')}`);
  }

  const conflicts = conflictingContextOverrides(repoRoot, selection, compute, accountLoggingOwner);
  if (conflicts.length > 0) {
    throw new CliError(`CDK context overrides the selected profile:\n- ${conflicts.join('\n- ')}\nRemove them, then rerun setup.`);
  }

  if (!deploying) {
    // The next `mise //cdk:deploy` applies the removal without this wizard's diff.
    const stateful = removed.filter(feature => CAPABILITY_CATALOG.features[feature].stateful);
    if (stateful.length > 0) {
      ui.line();
      ui.line(`  ${style.yellow('⚠')} The next deploy deletes the data of: ${stateful.map(f => CAPABILITY_CATALOG.features[f].label).join(', ')}.`);
      if (!(await confirmDataLoss(deps, opts, stackName, deps.interactive))) throw setupCancelled();
    }
    const file = writeDeploymentProfile(repoRoot, chosen, stackName);
    ui.line();
    ui.line(`  ${style.green('✓')} Saved ${path.relative(deps.cwd, file) || file}`);
    ui.line(`  ${style.dim(`Commit it so every deploy of this stack uses the same features. Deploy later with \`${cli} setup\`.`)}`);
    return;
  }

  // 7. Work out the changes against a temporary profile so cancelling leaves the repository unchanged.
  const engine = await deps.containerEngine();
  if (!engine) {
    throw new CliError(
      'No container engine is running. The deploy builds the agent image locally: start Docker, '
      + 'or Finch (`finch vm start`), and run bgagent setup again.',
    );
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    CDK_DEFAULT_REGION: region,
    FORCE_COLOR: '0',
    // CDK shells out to `docker` unless told otherwise; Finch is a drop-in CLI.
    ...(engine !== 'docker' ? { CDK_DOCKER: engine } : {}),
    // `//cdk:deploy` first checks for ABCA's least-privilege bootstrap and fails on a standard
    // one. Setup has already chosen to keep a standard bootstrap, so that check would only
    // block the deploy it promised.
    ...(preparation.standardBootstrap ? { ABCA_SKIP_BOOTSTRAP_PREFLIGHT: '1' } : {}),
  };
  const contextArgs = ['-c', `stackName=${stackName}`, ...[...extraContext].flatMap(([key, value]) => ['-c', `${key}=${value}`])];
  const persistentTopology = persistentContext(repoRoot).map(({ context }) => context.networkTopology).filter(Boolean).pop();
  const topology = extraContext.get('networkTopology') ?? persistentTopology;
  const stackNames = topology === 'split' ? [stackName, `${stackName}-network`] : [stackName];
  // Raw CDK output lives outside the repository: the deploy task wipes cdk.out first,
  // and the agent image's build context fingerprints the repository root.
  const logDir = `${getConfigDir()}${path.sep}logs${path.sep}${stackName}`;
  // Owner-only, like ensureConfigDir: this may create ~/.bgagent itself on a fresh machine.
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const diffLog = `${logDir}${path.sep}setup-changes.log`;
  const deployLog = `${logDir}${path.sep}setup-deploy.log`;
  ui.line();
  ui.line(`  ${style.green('✓')} Container engine ${style.dim(engine === 'docker' ? 'Docker' : engine === 'finch' ? 'Finch' : engine)}`);
  const checking = new Step(deps.screen, style, 'Checking what will change');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abca-setup-'));
  let diff: RunResult;
  try {
    const candidate = path.join(tempDir, DEPLOYMENT_PROFILE_FILE);
    fs.writeFileSync(candidate, serializeDeploymentProfile(chosen), 'utf-8');
    diff = await deps.run(['//cdk:diff', '--', ...contextArgs, '-c', `deploymentProfile=${candidate}`], { cwd: repoRoot, env, logFile: diffLog });
  } catch (err) {
    checking.fail();
    throw err;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  if (diff.code !== 0) {
    checking.fail('could not compute the changes');
    for (const line of errorLines(diff.output)) ui.line(`    ${style.red(line)}`);
    ui.line(`    ${style.dim(`Full output: ${displayLogPath(diffLog)}`)}`);
    throw new CliError('Nothing was written or deployed. Fix the error above and rerun setup.');
  }
  const summary = summarizeDiff(diff.output, stackNames);
  const counts = [`${summary.create} to create`, `${summary.update} to update`, `${summary.remove} to remove`].join(' · ');
  checking.succeed(summary.create + summary.update + summary.remove === 0 ? 'no changes' : counts);
  if (summary.iamResources > 0) {
    ui.line(`    ${style.dim(`Includes ${summary.iamResources} IAM ${summary.iamResources === 1 ? 'role or policy' : 'roles and policies'}.`)}`);
  }
  ui.line(`    ${style.dim(`Full change list: ${displayLogPath(diffLog)}`)}`);

  // 8. Confirmation, with a stronger gate for data loss.
  const stateBearing = parseStateBearingChanges(diff.output);
  // The catalog gates too, so a change in CDK's diff format cannot let --yes delete data silently.
  const statefulRemoved = removed.filter(feature => CAPABILITY_CATALOG.features[feature].stateful);
  ui.line();
  if (stateBearing.length > 0 || statefulRemoved.length > 0) {
    ui.line(`  ${style.yellow('⚠  This removes or replaces resources that hold data:')}`);
    const lines = stateBearing.length > 0 ? describeDataLoss(stateBearing, stackNames)
      : statefulRemoved.map(feature => `${CAPABILITY_CATALOG.features[feature].label}: all of its data`);
    for (const line of lines) ui.line(`     • ${line}`);
    ui.line(`  ${style.dim('   Their contents (installations, mappings, secrets, records) are lost. OAuth secrets created by')}`);
    ui.line(`  ${style.dim('   the CLI are kept; re-enabling a feature later starts empty.')}`);
    if (!(await confirmDataLoss(deps, opts, stackName, deps.interactive))) throw setupCancelled();
  } else if (!opts.yes && !(await confirm(deps, `  Deploy ${stackName} now?`, false))) {
    throw setupCancelled();
  }

  // 9. Prepare the account, then persist and deploy the same profile through mise/CDK, then configure the CLI.
  // The profile is written only once the account is ready, so a failed preparation leaves nothing for a later deploy to apply.
  ui.line();
  for (const step of preparation.steps) {
    const label = step === 'computeTypes' ? `Allowing ${computeLabel(compute)} in the CDK bootstrap` : 'Preparing your AWS account (CDK bootstrap)';
    const running = new Step(deps.screen, style, label);
    if (step === 'computeTypes') {
      try {
        await deps.setBootstrapComputeTypes(region, preparation.computeTypes);
      } catch (err) {
        running.fail();
        throw new CliError(`Could not update the CDK bootstrap: ${err instanceof Error ? err.message : String(err)}`);
      }
      running.succeed();
      continue;
    }
    const bootstrapLog = `${logDir}${path.sep}setup-bootstrap.log`;
    const result = await deps.run(['//cdk:bootstrap', '--', ...(account ? [`aws://${account}/${region}`] : [])], { cwd: repoRoot, env, logFile: bootstrapLog });
    if (result.code !== 0) {
      running.fail();
      for (const line of errorLines(result.output)) ui.line(`    ${style.red(line)}`);
      ui.line(`    ${style.dim(`Full log: ${displayLogPath(bootstrapLog)}`)}`);
      throw new CliError('The account could not be prepared, so nothing was deployed. Fix the error above and run bgagent setup again.');
    }
    running.succeed();
  }
  const file = writeDeploymentProfile(repoRoot, chosen, stackName);
  ui.line(`  ${style.green('✓')} Saved your selection to ${path.relative(deps.cwd, file) || file}`);
  const started = deps.now();
  const progress = new DeployProgress(deps.screen, style, stackNames, summary.perComponent);
  let deployResult: RunResult;
  try {
    deployResult = await deps.run(
      // The wizard's confirmation replaces CDK's approval prompt, which cannot be answered without a terminal.
      ['//cdk:deploy', '--', ...contextArgs, '-c', `deploymentProfile=${file}`, '--all', '--require-approval', 'never', '--progress', 'events'],
      { cwd: repoRoot, env, logFile: deployLog, onLine: line => progress.handleLine(line) },
    );
  } catch (err) {
    progress.finish(false);
    throw err;
  }
  const elapsed = formatDuration(deps.now() - started);
  const { failures, tail } = progress.finish(deployResult.code === 0);
  ui.line();
  if (deployResult.code !== 0) {
    ui.line(`  ${style.red('✗')} ${style.bold(`Deployment failed after ${elapsed}`)}`);
    ui.line();
    if (failures.length > 0) {
      ui.line('  Cause:');
      for (const failure of failures.slice(0, MAX_FAILURES_SHOWN)) {
        ui.line(`    ${style.bold(failure.component)} — ${failure.resource}`);
        ui.line(`    ${style.red(failure.reason || failure.status)}`);
      }
    } else {
      ui.line('  Cause:');
      for (const line of errorLines(tail)) ui.line(`    ${style.red(line)}`);
    }
    ui.line();
    ui.line(`  ${style.dim(`Full log: ${displayLogPath(deployLog)}`)}`);
    ui.line(`  ${style.dim(`Your selection is saved in ${path.basename(file)}; fix the cause and run bgagent setup again.`)}`);
    process.exitCode = 1;
    return;
  }
  ui.line(`  ${style.green('✓')} ${style.bold(`Deployment complete in ${elapsed}`)}`);
  let bundle: CliConfig;
  try {
    bundle = await deps.configureFromStack(region, stackName);
  } catch (err) {
    throw new CliError(
      `${stackName} deployed, but the CLI could not be pointed at it (${err instanceof Error ? err.message : String(err)}). `
      + `Run \`${cli} configure --stack-name ${stackName} --region ${region}\`.`,
    );
  }
  const { registry_api_url: _stale, ...previous } = tryLoadConfig() ?? ({} as Partial<CliConfig>);
  // A removed Registry must not leave its URL behind; stack_name lets feature guards find the stack.
  saveConfig({ ...previous, ...bundle, stack_name: stackName } as CliConfig);
  // Tokens from another stack's user pool would only produce 401s.
  if (previous.user_pool_id && previous.user_pool_id !== bundle.user_pool_id) clearCredentials();
  ui.line();
  ui.field('API', bundle.api_url);
  ui.field('CLI', `now points at ${stackName}`);
  const added = enabledFeatures(selection).filter(feature => !deployedFeatures?.[feature]);
  printNextSteps(ui, cli, region, stackName, { existing: existing !== null, added });
}

/**
 * The command an operator types to run this CLI again: `bgagent` for an installed binary,
 * otherwise `node <script>` relative to the working directory (absolute when it is outside it).
 * The Quick Start runs `node lib/bin/bgagent.js` from `cli/`, where a bare `bgagent` is not found.
 */
export function cliInvocation(script: string | undefined, cwd: string): string {
  if (!script || path.basename(script) === 'bgagent') return 'bgagent';
  const relative = path.relative(cwd, script);
  return `node ${relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : script}`;
}

// Not unit-tested: thin AWS/terminal adapters; runSetup is tested through SetupDeps.
function defaultDeps(): SetupDeps {
  const describeError = (stackName: string, region: string, err: unknown) => new CliError(
    `Could not read stack '${stackName}' in ${region}: ${err instanceof Error ? err.message : String(err)}`,
  );
  return {
    cwd: process.cwd(),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    cliCommand: cliInvocation(process.argv[1], process.cwd()),
    screen: { tty: Boolean(process.stdout.isTTY), write: text => { process.stdout.write(text); } },
    describeStack: async (region, stackName) => {
      const cf = makeClient(CloudFormationClient, { region });
      try {
        const stack = (await cf.send(new DescribeStacksCommand({ StackName: stackName }))).Stacks?.[0];
        if (!stack) return null;
        return {
          outputs: new Map((stack.Outputs ?? []).filter(o => o.OutputKey && o.OutputValue).map(o => [o.OutputKey!, o.OutputValue!])),
          parameters: new Map((stack.Parameters ?? []).filter(p => p.ParameterKey).map(p => [p.ParameterKey!, p.ParameterValue ?? ''])),
          status: stack.StackStatus ?? 'UNKNOWN',
          account: stack.StackId?.split(':')[4] ?? 'unknown',
        };
      } catch (err) {
        if (err instanceof Error && err.name === 'ValidationError' && /does not exist/.test(err.message)) return null;
        throw describeError(stackName, region, err);
      }
    },
    hasToolGateway: async (region, stackName) => {
      const cf = makeClient(CloudFormationClient, { region });
      try {
        for await (const page of paginateListStackResources({ client: cf }, { StackName: stackName })) {
          if (page.StackResourceSummaries?.some(r => r.ResourceType === 'AWS::BedrockAgentCore::Gateway')) return true;
        }
        return false;
      } catch (err) {
        throw describeError(stackName, region, err);
      }
    },
    callerIdentity: async (region) => {
      const identity = await makeClient(STSClient, { region }).send(new GetCallerIdentityCommand({}));
      if (!identity.Account || !identity.Arn) throw new Error('STS returned no account');
      return { account: identity.Account, arn: identity.Arn };
    },
    listDeployments: async (region) => {
      const cf = makeClient(CloudFormationClient, { region });
      const found: DeploymentSummary[] = [];
      try {
        for await (const page of paginateDescribeStacks({ client: cf }, {})) {
          for (const stack of page.Stacks ?? []) {
            const outputs = new Set((stack.Outputs ?? []).map(output => output.OutputKey));
            // Root application stacks only: nested and network stacks have no Task API outputs.
            if (stack.ParentId || !stack.StackName || !['ApiUrl', 'UserPoolId', 'AppClientId'].every(key => outputs.has(key))) continue;
            const features = stack.Outputs?.find(output => output.OutputKey === 'DeploymentFeatures')?.OutputValue;
            found.push({ name: stack.StackName, status: stack.StackStatus ?? 'UNKNOWN', ...(features !== undefined ? { features } : {}) });
          }
        }
      } catch (err) {
        throw new CliError(`Could not list stacks in ${region}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return found.sort((a, b) => a.name.localeCompare(b.name));
    },
    ask: question => new Promise((resolve, reject) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      let answered = false;
      rl.on('close', () => { if (!answered) reject(setupCancelled()); });
      rl.question(question, answer => {
        answered = true;
        rl.close();
        resolve(answer);
      });
    }),
    run: (args, options) => new Promise((resolve, reject) => {
      const log = fs.createWriteStream(options.logFile, { flags: 'w' });
      // An unwritable log (root-owned leftover, full disk) must not crash setup while CDK keeps running.
      log.on('error', err => { debug(`[setup] cannot write ${options.logFile}: ${err.message}`); });
      // Argument vector, no shell: the stack name and paths never reach a shell parser.
      // No stdin: nothing downstream may prompt; the wizard already asked.
      const child = spawn('mise', [...args], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let pending = '';
      const onData = (chunk: Buffer) => {
        const text = String(chunk);
        output += text;
        log.write(text);
        pending += text;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) options.onLine?.(line);
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', err => {
        log.end();
        reject(new CliError(`Could not run mise (${err.message}). Install mise and run from the ABCA checkout.`));
      });
      child.on('close', code => {
        if (pending) options.onLine?.(pending);
        log.end(() => resolve({ code: code ?? 1, output }));
      });
    }),
    configureFromStack: fetchConfigureBundleFromStack,
    containerEngine: async () => {
      const answers = (command: string) => new Promise<boolean>(resolve => {
        // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- command is the literal 'docker'/'finch' or the operator's own CDK_DOCKER (which CDK itself executes), validated as a plain executable path below; argument vector, no shell
        const child = spawn(command, ['info'], { stdio: 'ignore' });
        child.on('error', () => resolve(false));
        child.on('close', code => resolve(code === 0));
      });
      // An explicit CDK_DOCKER is the operator's choice: honour it or report it, never second-guess it.
      const configured = process.env.CDK_DOCKER;
      if (configured) {
        if (!/^[\w./-]+$/.test(configured)) throw new CliError(`CDK_DOCKER must be an executable name or path, got '${configured}'.`);
        return (await answers(configured)) ? configured : undefined;
      }
      for (const candidate of ['docker', 'finch']) {
        if (await answers(candidate)) return candidate;
      }
      return undefined;
    },
    setBootstrapComputeTypes: async (region, computeTypes) => {
      const cf = makeClient(CloudFormationClient, { region });
      const stack = (await cf.send(new DescribeStacksCommand({ StackName: BOOTSTRAP_STACK }))).Stacks?.[0];
      // Same template, every other parameter unchanged: only the backend list moves.
      const parameters = (stack?.Parameters ?? [])
        .filter(p => p.ParameterKey && p.ParameterKey !== 'ComputeTypes')
        .map(p => ({ ParameterKey: p.ParameterKey, UsePreviousValue: true }));
      await cf.send(new UpdateStackCommand({
        StackName: BOOTSTRAP_STACK,
        UsePreviousTemplate: true,
        Capabilities: ['CAPABILITY_NAMED_IAM'],
        Parameters: [...parameters, { ParameterKey: 'ComputeTypes', ParameterValue: computeTypes.join(',') }],
      }));
      await waitUntilStackUpdateComplete({ client: cf, maxWaitTime: BOOTSTRAP_UPDATE_TIMEOUT_S }, { StackName: BOOTSTRAP_STACK });
    },
    accountLogging: readAccountLogging,
    now: () => Date.now(),
  };
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function makeSetupCommand(deps: () => SetupDeps = defaultDeps): Command {
  return new Command('setup')
    .description('Choose optional features, validate Region support, and deploy ABCA (writes abca.deployment.json)')
    .option('--region <region>', 'AWS Region (defaults to configured region / AWS_REGION)')
    .option('--stack-name <name>', `CloudFormation stack name (default: pick or create interactively; ${DEFAULT_STACK_NAME} otherwise)`)
    .option('--features <list>', `Comma-separated features to enable (${DEPLOYMENT_FEATURES.join(', ')}) or none`)
    .option('--compute <list>', 'Compute backends for a new installation: agentcore, ecs or agentcore,ecs (first is the default)')
    .option('-c, --context <key=value>', 'Extra CDK context for diff and deploy, e.g. networkTopology=split (repeatable)', collect)
    .option('--account-logging-owner <true|false>', 'Whether this deployment owns Bedrock invocation logging and the API Gateway logging role (default: true, false next to another live owner)')
    .option('--yes', 'Skip confirmation prompts (non-interactive)')
    .option('--accept-data-loss', 'With --yes or without a terminal, allow removing state-bearing resources')
    .option('--no-deploy', 'Only write abca.deployment.json')
    .option('--repo-root <dir>', 'ABCA checkout to deploy from (default: nearest ancestor of the current directory)')
    .action(async (opts: SetupOptions) => {
      await runSetup(opts, deps());
    });
}
