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

import { BedrockClient, GetFoundationModelCommand, GetInferenceProfileCommand } from '@aws-sdk/client-bedrock';
import {
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  DescribeUserPoolCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import {
  AccountLoggingState,
  ApiGatewayAccountRole,
  BedrockInvocationLogging,
  readAccountLogging,
  type AccountLoggingRead,
} from './account-logging';
import { documentClient } from './dynamo-clients';
import { isGithubTokenConfigured } from './github-token';
import {
  integrationExposure,
  listLegacyIntegrationSecrets,
  type DeploymentGrants,
  type IntegrationExposure,
} from './integration-exposure';
import {
  LAMBDA_MICROVM_REMEDY,
  LambdaMicrovmProbeClientFactory,
  probeLambdaMicrovmAvailability,
} from './lambda-microvm-availability';
import {
  checkLinearWorkspaceAuth,
  makeLinearVaultTokenMinter,
  type LinearProbe,
  type LinearRefreshVerifier,
} from './linear-auth-health';
import { BEDROCK_GEO_PREFIXES } from './model-id';
import { listDeployments } from './platform-list';
import { PLATFORM_REPO_DEFAULTS } from './repo-display';
import { listRepoConfigs, RepoConfigRow } from './repo-lookup';
import { getStackOutputs } from './stack-outputs';
import { makeClient } from './ua';

/**
 * Strips a leading `<geo>.` inference-profile prefix, if present.
 *
 * Built from the ONE geography list (`model-id.ts`) rather than a second copy. Two
 * copies is how this broke: the list here matched only `us|eu|apac`, so when the
 * platform default moved to `global.` the strip silently did nothing and
 * `GetFoundationModel` was handed a profile id it cannot resolve.
 */
const GEO_PREFIX_RE = new RegExp(`^(?:${BEDROCK_GEO_PREFIXES.join('|')})\\.`);

/**
 * Default foundation model checked when no onboarded repo specifies model_id.
 *
 * Derived from the platform default model so the two never drift on a model
 * bump: `PLATFORM_REPO_DEFAULTS.model_id` is the cross-Region inference profile
 * used at invoke time, while `GetFoundationModel` requires the bare
 * foundation-model id, so the geo prefix is stripped.
 */
const DEFAULT_BEDROCK_MODEL_ID =
  PLATFORM_REPO_DEFAULTS.model_id.replace(GEO_PREFIX_RE, '');

export type DoctorCheckStatus = 'pass' | 'fail' | 'warn';

/**
 * Why a probe failed, which decides whether its remedy may be stated as fact.
 *
 * `fail` remedies here are directive — "remove the model", "enable model access",
 * "check the Region" — so they may only be given when the service ANSWERED and the
 * answer was negative. A binary `accessDenied ? warn : fail` also routed throttling,
 * 5xx, timeouts and expired credentials into that branch, reporting healthy
 * deployments as broken and exiting doctor non-zero because one call happened to fail.
 */
type ProbeFailure = 'denied' | 'absent' | 'unverified';

function classifyProbeFailure(err: unknown): ProbeFailure {
  // Name AND message: a real denial carries the identifier only in `err.name`
  // (`AccessDeniedException`), while its message reads "User: … is not authorized to
  // perform: …", so matching the message alone never fires.
  const text = `${err instanceof Error ? err.name : ''} ${err instanceof Error ? err.message : String(err)}`;
  if (/AccessDenied|Unauthorized|not authorized/i.test(text)) return 'denied';
  if (/ResourceNotFound|ValidationException|NoSuchResource|not found|does not exist/i.test(text)) {
    return 'absent';
  }
  return 'unverified';
}

/** `absent` is the only definite negative, so it is the only one that fails. */
const statusFor = (f: ProbeFailure): DoctorCheckStatus => (f === 'absent' ? 'fail' : 'warn');

export interface DoctorCheckResult {
  readonly id: string;
  readonly label: string;
  readonly status: DoctorCheckStatus;
  readonly detail: string;
}

export interface RunPlatformDoctorOptions {
  readonly region: string;
  readonly stackName: string;
  /** Override for deterministic/offline tests. */
  readonly lambdaMicrovmClientFactory?: LambdaMicrovmProbeClientFactory;
  /** Injectable Linear auth probe (tests supply a fake; production uses the default). */
  readonly linearProbe?: LinearProbe;
  /**
   * Opt-in resolver for the indeterminate auth state. Absent by default because
   * it rotates a real token (safely — it persists the rotation), which an
   * operator should choose rather than have a read-only-looking command do.
   */
  readonly linearVerifyRefresh?: LinearRefreshVerifier;
  /** Reads the account-level logging settings; tests supply a fake, production reads AWS. */
  readonly accountLogging?: (region: string) => Promise<AccountLoggingState>;
  /** Reads which integration credentials several deployments can read; tests supply a fake. */
  readonly integrationExposure?: (region: string) => Promise<IntegrationExposure>;
}

/** Smoke-check deployed platform readiness (operator AWS credentials). */
export async function runPlatformDoctor(
  options: RunPlatformDoctorOptions,
): Promise<DoctorCheckResult[]> {
  const { region, stackName } = options;
  const {
    ApiUrl: apiUrl,
    UserPoolId: userPoolId,
    AppClientId: appClientId,
    GitHubTokenSecretArn: githubTokenSecretArn,
    RepoTableName: repoTableName,
    LinearWorkspaceRegistryTableName: linearRegistryTableName,
    JiraWorkspaceRegistryTableName: jiraRegistryTableName,
    BedrockGeoRegion: bedrockGeoRegion,
    BedrockModelIds: bedrockModelIds,
    LinearVaultWorkloadName: linearVaultWorkloadName,
    LinearProjectMappingTableName: linearProjectMappingTableName,
    AccountLoggingOwner: accountLoggingOwnerOutput,
  } = await getStackOutputs(region, stackName, [
    'ApiUrl',
    'UserPoolId',
    'AppClientId',
    'GitHubTokenSecretArn',
    'RepoTableName',
    'LinearWorkspaceRegistryTableName',
    'JiraWorkspaceRegistryTableName',
    'BedrockGeoRegion',
    'BedrockModelIds',
    // Absent unless the stack was deployed with the Linear identity vault enabled.
    // Its absence is the signal that no workspace here is vault-managed.
    'LinearVaultWorkloadName',
    'LinearProjectMappingTableName',
    // Absent on stacks that predate the setting; those own the account-level logging.
    'AccountLoggingOwner',
  ]);

  const checks: DoctorCheckResult[] = [];

  checks.push(await checkApiReachable(apiUrl));
  checks.push(await checkCognitoConfig(region, userPoolId, appClientId));
  checks.push(await checkGithubToken(region, githubTokenSecretArn));
  const activeRepoResult = await loadActiveRepos(region, repoTableName);
  checks.push(checkActiveRepos(repoTableName, activeRepoResult));
  checks.push(await checkBedrockModel(region, DEFAULT_BEDROCK_MODEL_ID));
  checks.push(await checkBedrockInferenceProfile(region, DEFAULT_BEDROCK_MODEL_ID, bedrockGeoRegion));
  checks.push(await checkGrantedModelProfiles(region, bedrockModelIds, bedrockGeoRegion));
  if (activeRepoResult.repos.some((repo) => repo.compute_type === 'lambda-microvm')) {
    checks.push(await checkLambdaMicrovmAvailability(
      region,
      options.lambdaMicrovmClientFactory,
    ));
  }
  checks.push(...await checkAccountLogging(
    options.accountLogging ?? readAccountLogging, region, stackName, accountLoggingOwnerOutput !== 'false',
  ));
  checks.push(await checkLinearAuth(
    region, linearRegistryTableName, options.linearProbe, options.linearVerifyRefresh,
    linearVaultWorkloadName,
  ));
  checks.push(await checkLinearSecretProvenance(region, linearRegistryTableName));
  checks.push(await checkLinearProjectWorkspaces(region, linearProjectMappingTableName, linearRegistryTableName));
  checks.push(await checkJiraAppIdentity(region, jiraRegistryTableName));
  checks.push(await checkIntegrationExposure(options.integrationExposure ?? readIntegrationExposure, region, stackName));

  return checks;
}

/** How many secret names a check detail lists before it summarizes the rest. */
const LISTED_SECRETS = 5;

/** Where the operator reads how to move integration credentials to deployment-scoped names. */
const INTEGRATION_OWNERSHIP_GUIDE = 'docs/guides/DEPLOYMENT_GUIDE.md#integration-ownership';

/** The legacy credential secrets of the Region and the deployments that still hold the legacy grants. */
export async function readIntegrationExposure(region: string): Promise<IntegrationExposure> {
  const sm = makeClient(SecretsManagerClient, { region });
  const [deployments, secrets] = await Promise.all([listDeployments(region), listLegacyIntegrationSecrets(sm)]);
  const grants: DeploymentGrants[] = [];
  for (const deployment of deployments) {
    const { LegacyIntegrationSecretGrants: output } = await getStackOutputs(
      region, deployment.stack_name, ['LegacyIntegrationSecretGrants'],
    );
    grants.push({ stackName: deployment.stack_name, legacyGrants: output === null ? 'unknown' : output === 'false' ? 'retired' : 'held' });
  }
  return integrationExposure(grants, secrets);
}

/**
 * Warn when an integration credential is readable by more than one deployment:
 * a secret under an account-wide legacy name while two or more deployments of the
 * Region still hold the legacy grants (#1085). Names only; no secret is read.
 */
export async function checkIntegrationExposure(
  read: (region: string) => Promise<IntegrationExposure>,
  region: string,
  stackName: string,
): Promise<DoctorCheckResult> {
  const id = 'integration_secret_exposure';
  const label = 'Integration credentials readable by one deployment';
  let exposure: IntegrationExposure;
  try {
    exposure = await read(region);
  } catch (err) {
    return {
      id,
      label,
      status: 'warn',
      detail: `${err instanceof Error ? err.message : String(err)}. The check did not complete. Re-run with credentials `
        + 'holding secretsmanager:ListSecrets and cloudformation:ListStacks/DescribeStacks.',
    };
  }
  const { readers, secrets } = exposure;
  if (secrets.length === 0) {
    return { id, label, status: 'pass', detail: 'No integration credential uses an account-wide name.' };
  }
  const list = secrets.length > LISTED_SECRETS ? `${secrets.slice(0, LISTED_SECRETS).join(', ')} and ${secrets.length - LISTED_SECRETS} more` : secrets.join(', ');
  if (readers.length === 0) {
    return {
      id,
      label,
      status: 'warn',
      detail: `${secrets.length} credential(s) use an account-wide name (${list}), but no deployment holds the grants `
        + 'that read them, so every connection that still uses one is not working. Migrate each one to a deployment-scoped '
        + `name (bgagent platform integrations migrate), or re-enable the grants with -c legacyIntegrationSecretGrants=true. See ${INTEGRATION_OWNERSHIP_GUIDE}.`,
    };
  }
  if (readers.length < 2) {
    return {
      id,
      label,
      status: 'pass',
      detail: `${secrets.length} credential(s) still use an account-wide name (${list}), but only `
        + `deployment ${readers[0]} holds the grants that read them. `
        + `Migrate them before adding a deployment here. See ${INTEGRATION_OWNERSHIP_GUIDE}.`,
    };
  }
  const self = readers.includes(stackName) ? '' : ` This deployment (${stackName}) is not one of them.`;
  return {
    id,
    label,
    status: 'warn',
    detail: `${secrets.length} credential(s) use an account-wide name (${list}) and ${readers.length} deployments `
      + `can read them: ${readers.join(', ')}.${self} Reconnect each one from its owning deployment, then deploy the others `
      + `with -c legacyIntegrationSecretGrants=false. See ${INTEGRATION_OWNERSHIP_GUIDE}.`,
  };
}

/** Where the operator reads how account-level logging is handed from one deployment to another. */
const ACCOUNT_LOGGING_GUIDE = 'docs/guides/DEPLOYMENT_GUIDE.md#account-level-logging';

function bedrockLoggingCheck(
  read: AccountLoggingRead<BedrockInvocationLogging>,
  stackName: string,
  thisOwns: boolean,
): DoctorCheckResult {
  const id = 'bedrock_invocation_logging';
  const label = 'Bedrock model invocation logging owner';
  if (!read.ok) {
    return {
      id,
      label,
      status: 'warn',
      detail: `${read.reason}. The check did not complete, so the owner is unknown. Re-run with credentials `
        + 'holding bedrock:GetModelInvocationLoggingConfiguration and logs:DescribeLogGroups.',
    };
  }
  const { value } = read;
  const problem = (detail: string): DoctorCheckResult => ({ id, label, status: 'warn', detail: `${detail} See ${ACCOUNT_LOGGING_GUIDE}.` });
  if (!value.configured) {
    return problem(
      'Model invocation logging is not configured in this account and Region, so Bedrock records no request metadata '
      + 'and per-task cost attribution has no input. No deployment owns it.',
    );
  }
  if (value.logGroupExists === false) {
    return problem(
      `The configuration points at log group ${value.logGroupName}, which does not exist: Bedrock cannot deliver `
      + `logs.${value.stackName ? ` It belonged to deployment ${value.stackName}.` : ''}`,
    );
  }
  if (!value.stackName) {
    return problem(
      `The configuration points at ${value.logGroupName}, which no ABCA deployment created, so no deployment owns it.`,
    );
  }
  if (value.stackExists === false) {
    return problem(
      `Deployment ${value.stackName} owns it, but that stack no longer exists. Its log group `
      + `${value.logGroupExists ? 'is still there' : 'could not be checked'}; no live deployment owns the setting.`,
    );
  }
  const owner = value.stackName === stackName ? 'This deployment' : `Deployment ${value.stackName}`;
  const taken = thisOwns && value.stackName !== stackName
    ? ` This deployment is configured as an owner, but the setting was last taken over by ${value.stackName}.`
    : '';
  return {
    id,
    label,
    status: 'pass',
    detail: `${owner} owns it; log group ${value.logGroupName} exists${value.stackExists === undefined ? ' (stack not verified)' : ''}.${taken}`,
  };
}

function apiGatewayRoleCheck(read: AccountLoggingRead<ApiGatewayAccountRole>, stackName: string): DoctorCheckResult {
  const id = 'apigateway_account_role';
  const label = 'API Gateway CloudWatch role owner';
  if (!read.ok) {
    return {
      id,
      label,
      status: 'warn',
      detail: `${read.reason}. The check did not complete, so the owner is unknown. Re-run with credentials `
        + 'holding apigateway:GET on /account.',
    };
  }
  const { value } = read;
  const problem = (detail: string): DoctorCheckResult => ({ id, label, status: 'warn', detail: `${detail} See ${ACCOUNT_LOGGING_GUIDE}.` });
  if (!value.roleArn) {
    return problem(
      'No CloudWatch role is set for API Gateway in this account and Region, so no deployment owns it and a deploy that '
      + 'enables method logging fails.',
    );
  }
  if (value.ownerUnverified) {
    return problem(
      `The owner of the account role ${value.roleArn} is unknown: ${value.ownerUnverified}. Re-run with credentials `
      + 'holding cloudformation:DescribeStacks and cloudformation:DescribeStackResources.',
    );
  }
  if (!value.stackName) {
    return problem(`The account role ${value.roleArn} was not created by an ABCA deployment, so no deployment owns it.`);
  }
  if (value.stackExists === false) {
    return problem(
      `The account role belongs to deployment ${value.stackName}, which no longer exists. The role is retained, so API `
      + 'logging still works, but no live deployment owns it.',
    );
  }
  return {
    id,
    label,
    status: 'pass',
    detail: `${value.stackName === stackName ? 'This deployment' : `Deployment ${value.stackName}`} owns the account role ${value.roleArn}.`,
  };
}

/**
 * Report who owns the two account-level logging settings and warn when nobody does. A
 * read that cannot complete is a warning, not a verdict: the settings may be fine.
 */
async function checkAccountLogging(
  read: (region: string) => Promise<AccountLoggingState>,
  region: string,
  stackName: string,
  thisOwns: boolean,
): Promise<DoctorCheckResult[]> {
  let state: AccountLoggingState;
  try {
    state = await read(region);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return ['bedrock_invocation_logging', 'apigateway_account_role'].map(id => ({
      id,
      label: id === 'bedrock_invocation_logging' ? 'Bedrock model invocation logging owner' : 'API Gateway CloudWatch role owner',
      status: 'warn' as const,
      detail: `${reason}. The check did not complete, so the owner is unknown.`,
    }));
  }
  return [bedrockLoggingCheck(state.bedrock, stackName, thisOwns), apiGatewayRoleCheck(state.apiGateway, stackName)];
}

/**
 * Report workspaces whose signing secret is not recorded as provably their own.
 *
 * These are the workspaces whose deliveries get rejected once a stack has two or more
 * active workspaces, because a secret shared between tenants attests only that the sender
 * knows *some* tenant's secret. Reported before that bites rather than after: the failure
 * mode otherwise is every webhook 401ing at once with the cause two layers down.
 *
 * Severity follows the workspace count, matching the enforcement path exactly. With one
 * active workspace a shared secret cannot cross a boundary, so an unrecorded provenance
 * is the normal, harmless state for every row written before that field existed.
 */
export async function checkLinearSecretProvenance(
  region: string,
  registryTableName: string | null,
): Promise<DoctorCheckResult> {
  const id = 'linear_secret_provenance';
  const label = 'Linear per-workspace signing secrets';
  if (!registryTableName) {
    return {
      id,
      label,
      status: 'pass',
      detail: 'No Linear workspace registry on this stack (integration not deployed).',
    };
  }

  try {
    const ddb = documentClient(region);
    const rows: Array<{ workspace_slug?: string; status?: string; webhook_secret_owned?: boolean }> = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await ddb.send(new ScanCommand({
        TableName: registryTableName,
        ProjectionExpression: ['workspace_slug', '#status', 'webhook_secret_owned'].join(', '),
        ExpressionAttributeNames: { '#status': 'status' },
        ...(startKey && { ExclusiveStartKey: startKey }),
      }));
      rows.push(...(page.Items ?? []) as typeof rows);
      startKey = page.LastEvaluatedKey;
    } while (startKey);

    const active = rows.filter((row) => row.status === 'active');
    if (active.length === 0) {
      return { id, label, status: 'pass', detail: 'No active Linear workspaces onboarded yet.' };
    }

    const unproven = active.filter((row) => row.webhook_secret_owned !== true);
    if (unproven.length === 0) {
      return {
        id,
        label,
        status: 'pass',
        detail: `All ${active.length} active Linear workspace(s) own their signing secret.`,
      };
    }

    const slugs = unproven.map((row) => row.workspace_slug ?? '<unknown-slug>').join(', ');
    if (active.length === 1) {
      return {
        id,
        label,
        status: 'pass',
        detail: 'Single active Linear workspace, so a shared signing secret cannot reach another '
          + 'tenant and provenance is not enforced. Onboarding a second workspace makes it matter — '
          + 'run `bgagent linear backfill-secret-provenance` then.',
      };
    }
    return {
      id,
      label,
      status: 'warn',
      detail: `${unproven.length} of ${active.length} active Linear workspace(s) are not recorded as `
        + `owning their signing secret, so their webhook deliveries are rejected: ${slugs}. Run `
        + '`bgagent linear backfill-secret-provenance --dry-run` to see which can be recorded '
        + 'automatically, then `bgagent linear update-webhook-secret <slug>` for the rest.',
    };
  } catch (err) {
    return {
      id,
      label,
      status: 'warn',
      detail: `Could not read the Linear workspace registry: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Active rows in the Linear workspace registry, or undefined when it cannot be read —
 * the caller then words its verdict without assuming a count either way.
 */
async function countActiveWorkspaces(
  ddb: ReturnType<typeof documentClient>,
  registryTableName: string,
): Promise<number | undefined> {
  try {
    let count = 0;
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await ddb.send(new ScanCommand({
        TableName: registryTableName,
        ProjectionExpression: '#status',
        ExpressionAttributeNames: { '#status': 'status' },
        ...(startKey && { ExclusiveStartKey: startKey }),
      }));
      count += (page.Items ?? []).filter((row) => row.status === 'active').length;
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return count;
  } catch {
    // nosemgrep: ts-silent-success-masking -- an unreadable registry yields the neutral verdict, which names the remedy without claiming the exposure is or is not live
    return undefined;
  }
}

/**
 * Report project mappings that do not record which workspace owns them.
 *
 * The mapping table is keyed on the project id alone, so a row with no
 * `linear_workspace_id` gives the webhook path nothing to check a body-supplied
 * `projectId` against. Those rows are the population that must be backfilled before
 * the enforcement path can move from warning to rejecting — this check is how an
 * operator knows whether that work is finished.
 */
export async function checkLinearProjectWorkspaces(
  region: string,
  mappingTableName: string | null,
  registryTableName?: string | null,
): Promise<DoctorCheckResult> {
  const id = 'linear_project_workspaces';
  const label = 'Linear project → workspace binding';
  if (!mappingTableName) {
    return {
      id,
      label,
      status: 'pass',
      detail: 'No Linear project mapping table on this stack (integration not deployed).',
    };
  }

  try {
    const ddb = documentClient(region);
    const rows: Array<{ linear_project_id?: string; linear_workspace_id?: string; status?: string }> = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await ddb.send(new ScanCommand({
        TableName: mappingTableName,
        ProjectionExpression: ['linear_project_id', 'linear_workspace_id', '#status'].join(', '),
        ExpressionAttributeNames: { '#status': 'status' },
        ...(startKey && { ExclusiveStartKey: startKey }),
      }));
      rows.push(...(page.Items ?? []) as typeof rows);
      startKey = page.LastEvaluatedKey;
    } while (startKey);

    const active = rows.filter((row) => row.status === 'active');
    if (active.length === 0) {
      return { id, label, status: 'pass', detail: 'No active Linear project mappings yet.' };
    }

    const unbacked = active.filter((row) => !row.linear_workspace_id);
    if (unbacked.length === 0) {
      return {
        id,
        label,
        status: 'pass',
        detail: `All ${active.length} active Linear project mapping(s) record an owning workspace.`,
      };
    }

    // Named, but capped: the point of listing ids is to give the operator somewhere to
    // start, and an uncapped list on a large install buries every other doctor line.
    const NAMED_LIMIT = 10;
    const allIds = unbacked.map((row) => row.linear_project_id ?? '<unknown-project-id>');
    const projectIds = allIds.length > NAMED_LIMIT
      ? `${allIds.slice(0, NAMED_LIMIT).join(', ')} (and ${allIds.length - NAMED_LIMIT} more)`
      : allIds.join(', ');
    // --label too: onboard-project rewrites the whole mapping and stores the default label when it is left out.
    const remedy = 're-run `bgagent linear onboard-project <uuid> --repo <owner/repo> --label <its trigger label>` for each of them';
    const unbackedSummary = `${unbacked.length} of ${active.length} active Linear project mapping(s) do not `
      + 'record an owning workspace, so a webhook naming them cannot be checked against the workspace that '
      + `signed it: ${projectIds}.`;
    // How serious this is depends on how many tenants share the stack. With one, there is
    // no other tenant to reach. With several, the webhook path admits these rows with only
    // a warning, so any active workspace can name one and steer a task at its repository.
    const workspaces = registryTableName ? await countActiveWorkspaces(ddb, registryTableName) : undefined;
    if (workspaces !== undefined && workspaces > 1) {
      return {
        id,
        label,
        status: 'fail',
        detail: `${unbackedSummary} ${workspaces} workspaces are active, so any of them can name these `
          + `projects. Fix now: ${remedy}.`,
      };
    }
    return {
      id,
      label,
      status: 'warn',
      detail: workspaces === 1
        ? `${unbackedSummary} Harmless while only one workspace is active — there is no other tenant to `
          + `reach — but ${remedy} before onboarding a second workspace.`
        : `${unbackedSummary} This matters as soon as a second workspace is active: ${remedy}.`,
    };
  } catch (err) {
    return {
      id,
      label,
      status: 'warn',
      detail: `Could not read the Linear project mapping table: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

interface JiraRegistryIdentityRow {
  readonly jira_cloud_id?: string;
  readonly status?: string;
  readonly outbound_identity?: string;
  readonly app_actor_account_id?: string;
  readonly app_actor_display_name?: string;
  readonly app_actor_configured_at?: string;
}

/** Warn when Jira writes would still be attributed to the OAuth setup user. */
export async function checkJiraAppIdentity(
  region: string,
  registryTableName: string | null,
): Promise<DoctorCheckResult> {
  const id = 'jira_app_identity';
  const label = 'Jira outbound app identity';
  if (!registryTableName) {
    return {
      id,
      label,
      status: 'pass',
      detail: 'No Jira workspace registry on this stack (integration not deployed).',
    };
  }

  try {
    const ddb = documentClient(region);
    const rows: JiraRegistryIdentityRow[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await ddb.send(new ScanCommand({
        TableName: registryTableName,
        ProjectionExpression: [
          'jira_cloud_id',
          '#status',
          'outbound_identity',
          'app_actor_account_id',
          'app_actor_display_name',
          'app_actor_configured_at',
        ].join(', '),
        ExpressionAttributeNames: { '#status': 'status' },
        ...(startKey && { ExclusiveStartKey: startKey }),
      }));
      rows.push(...(page.Items ?? []) as JiraRegistryIdentityRow[]);
      startKey = page.LastEvaluatedKey;
    } while (startKey);

    const active = rows.filter((row) => row.status === 'active');
    if (active.length === 0) {
      return { id, label, status: 'pass', detail: 'No active Jira tenants onboarded yet.' };
    }

    const incomplete = active.filter((row) =>
      row.outbound_identity !== 'app'
      || !row.app_actor_account_id
      || !row.app_actor_display_name
      || !row.app_actor_configured_at,
    );
    if (incomplete.length === 0) {
      return {
        id,
        label,
        status: 'pass',
        detail: `${active.length} active Jira tenant(s) use the dedicated app identity.`,
      };
    }

    const tenantIds = incomplete
      .map((row) => row.jira_cloud_id ?? '<unknown-cloud-id>')
      .join(', ');
    return {
      id,
      label,
      status: 'warn',
      detail: `${incomplete.length} of ${active.length} active Jira tenant(s) will write as the OAuth `
        + `setup user or have incomplete Forge metadata: ${tenantIds}. Run \`bgagent jira app-setup `
        + '<cloud-id> --proxy-url <forge-v2-url> --stack-name <stack>` for each tenant.',
    };
  } catch (err) {
    return {
      id,
      label,
      status: 'warn',
      detail: `Could not read the Jira workspace registry: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function checkApiReachable(apiUrl: string | null): Promise<DoctorCheckResult> {
  const id = 'api_reachable';
  const label = 'Task API reachable';
  if (!apiUrl) {
    return { id, label, status: 'fail', detail: 'Stack output ApiUrl is missing.' };
  }

  const url = `${apiUrl.replace(/\/+$/, '')}/tasks`;
  try {
    const response = await fetch(url, { method: 'GET' });
    // Unauthenticated list returns 401 when the gateway + authorizer are wired.
    if (response.status === 401 || response.status === 403) {
      return { id, label, status: 'pass', detail: `API responded (${response.status}) at ${url}` };
    }
    if (response.ok) {
      return { id, label, status: 'pass', detail: `API responded (${response.status}) at ${url}` };
    }
    return {
      id,
      label,
      status: 'warn',
      detail: `Unexpected HTTP ${response.status} from ${url}`,
    };
  } catch (err) {
    return {
      id,
      label,
      status: 'fail',
      detail: `Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function checkCognitoConfig(
  region: string,
  userPoolId: string | null,
  appClientId: string | null,
): Promise<DoctorCheckResult> {
  const id = 'cognito_config';
  const label = 'Cognito user pool + app client';
  if (!userPoolId || !appClientId) {
    return {
      id,
      label,
      status: 'fail',
      detail: 'Stack outputs UserPoolId and/or AppClientId are missing.',
    };
  }

  const cognito = makeClient(CognitoIdentityProviderClient, { region });
  try {
    await cognito.send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }));
    await cognito.send(new DescribeUserPoolClientCommand({
      UserPoolId: userPoolId,
      ClientId: appClientId,
    }));
    return {
      id,
      label,
      status: 'pass',
      detail: `User pool ${userPoolId} and client ${appClientId} are valid.`,
    };
  } catch (err) {
    return {
      id,
      label,
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkGithubToken(
  region: string,
  secretArn: string | null,
): Promise<DoctorCheckResult> {
  const id = 'github_token';
  const label = 'Platform GitHub token secret populated';
  if (!secretArn) {
    return { id, label, status: 'fail', detail: 'Stack output GitHubTokenSecretArn is missing.' };
  }

  const configured = await isGithubTokenConfigured(region, secretArn);
  if (configured) {
    return { id, label, status: 'pass', detail: 'GitHubTokenSecretArn contains a token value.' };
  }
  return {
    id,
    label,
    status: 'fail',
    detail: 'GitHub token secret is empty, still the CDK placeholder, or not in a GitHub token format. Run `bgagent github set-token`.',
  };
}

async function loadActiveRepos(
  region: string,
  repoTableName: string | null,
): Promise<{ readonly repos: RepoConfigRow[]; readonly error?: string }> {
  if (!repoTableName) return { repos: [] };
  try {
    return {
      repos: (await listRepoConfigs(region, repoTableName))
        .filter((repo) => repo.status === 'active'),
    };
  } catch (err) {
    return { repos: [], error: err instanceof Error ? err.message : String(err) };
  }
}

function checkActiveRepos(
  repoTableName: string | null,
  result: { readonly repos: readonly RepoConfigRow[]; readonly error?: string },
): DoctorCheckResult {
  const id = 'active_repos';
  const label = 'At least one active onboarded repo';
  if (!repoTableName) {
    return { id, label, status: 'fail', detail: 'Stack output RepoTableName is missing.' };
  }

  if (result.error) {
    return { id, label, status: 'fail', detail: result.error };
  }

  const count = result.repos.length;
  if (count >= 1) {
    return { id, label, status: 'pass', detail: `${count} active repo(s) in ${repoTableName}.` };
  }
  return {
    id,
    label,
    status: 'fail',
    detail: 'No active repos in RepoTable. Register a Blueprint and redeploy.',
  };
}

async function checkLambdaMicrovmAvailability(
  region: string,
  clientFactory?: LambdaMicrovmProbeClientFactory,
): Promise<DoctorCheckResult> {
  const id = 'lambda_microvm_availability';
  const label = `Lambda MicroVMs service (${region})`;
  try {
    await probeLambdaMicrovmAvailability(region, clientFactory);
    return {
      id,
      label,
      status: 'pass',
      detail: `Managed MicroVM images are available in ${region}.`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failure = classifyProbeFailure(err);
    return {
      id,
      label,
      status: statusFor(failure),
      detail: failure === 'denied'
        ? `${message}. Cannot verify Lambda MicroVM availability in ${region}; check IAM permissions for `
          + 'lambda-microvms List* actions.'
        : failure === 'absent'
          ? `${message}. ${LAMBDA_MICROVM_REMEDY}`
          : `${message}. The check did not complete, so MicroVM availability in ${region} is unknown — `
            + 'not evidence it is unavailable. Re-run.',
    };
  }
}

async function checkBedrockModel(region: string, modelId: string): Promise<DoctorCheckResult> {
  const id = 'bedrock_model';
  const label = `Bedrock model catalog (${modelId})`;
  const bedrock = makeClient(BedrockClient, { region });
  try {
    await bedrock.send(new GetFoundationModelCommand({ modelIdentifier: modelId }));
    return {
      id,
      label,
      status: 'pass',
      detail: `Foundation model ${modelId} is visible in ${region}.`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failure = classifyProbeFailure(err);
    return {
      id,
      label,
      status: statusFor(failure),
      detail: failure === 'denied'
        ? `${message} That is a permissions gap on the caller, not evidence about the model — `
          + 're-run with credentials holding bedrock:GetFoundationModel to settle it.'
        : failure === 'absent'
          ? `${message} Enable model access in the Bedrock console if tasks fail at invoke time.`
          : `${message} The check did not complete, so model access is unknown — re-run before `
            + 'changing anything.',
    };
  }
}

/**
 * Check the cross-Region inference profile the deployment will actually invoke.
 *
 * Distinct from the catalog check above, and the reason both exist: the catalog
 * answers "is this model published in this Region", while the agent invokes a
 * `<geo>.<modelId>` PROFILE and the IAM grant is scoped to profile ARNs. A stack
 * configured for a geography whose profile does not exist — or whose entitlements
 * the account lacks — passes the catalog check and then fails every task at turn 0
 * with AccessDenied, which is exactly what doctor is supposed to pre-empt.
 *
 * Keeping the two separate also keeps the remedies distinct: a missing catalog
 * entry means the model is unavailable here at all, while a missing profile means
 * the geography is wrong for this model or Region.
 *
 * `geoRegion` is null when the stack predates the `BedrockGeoRegion` output. That
 * is reported rather than defaulted: guessing `us` and passing would state a
 * verification that never happened.
 */
async function checkBedrockInferenceProfile(
  region: string,
  bareModelId: string,
  geoRegion: string | null,
): Promise<DoctorCheckResult> {
  const id = 'bedrock_inference_profile';
  if (!geoRegion) {
    return {
      id,
      label: 'Bedrock inference profile',
      status: 'warn',
      detail: 'Stack does not export BedrockGeoRegion, so the inference profile the '
        + 'agent invokes cannot be determined. Redeploy to surface it; until then this '
        + 'check is skipped rather than assuming a geography.',
    };
  }

  const profileId = `${geoRegion}.${bareModelId}`;
  // Labelled as VISIBILITY, not readiness. This resolves under the operator's
  // credentials while tasks invoke under the workload role, so a PASS here can
  // coexist with AccessDenied at turn 0 — and a PASS feeding "All checks passed"
  // would otherwise read as "the workload can call this".
  const label = `Bedrock inference profile visible (${profileId})`;
  const bedrock = makeClient(BedrockClient, { region });
  try {
    await bedrock.send(new GetInferenceProfileCommand({ inferenceProfileIdentifier: profileId }));
    return {
      id,
      label,
      status: 'pass',
      // Deliberately not claiming invocability: resolving a profile proves it
      // exists and is reachable, not that a task can call it. Only InvokeModel
      // proves that, and doctor does not spend a token to find out.
      detail: `Inference profile ${profileId} resolves in ${region} for these operator `
        + 'credentials. Does not prove the workload role can invoke it — that grant is '
        + 'checked at task time.',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failure = classifyProbeFailure(err);
    // The remedy depends on WHICH happened, so it cannot be shared. Rendering the
    // denial case showed why the old shared string was wrong: it appended "Either
    // <model> has no profile in that geography … tasks would fail at turn 0", drawing
    // a conclusion about the PROFILE from an error about the CALLER.
    let detail: string;
    if (failure === 'denied') {
      detail = `${message} That is a permissions gap on the caller, not evidence the profile is `
        + `missing — the deployment grants '${geoRegion}' profiles (bedrockGeoRegion), and `
        + 'whether this one resolves is unknown until re-run with credentials holding '
        + 'bedrock:GetInferenceProfile.';
    } else if (failure === 'absent') {
      detail = `${message} The deployment grants '${geoRegion}' profiles (bedrockGeoRegion). `
        + `Either ${bareModelId} has no profile in that geography, or this account lacks its `
        + 'entitlements — tasks would fail at turn 0 with AccessDenied.';
    } else {
      detail = `${message} The check did not complete, so this says nothing about whether `
        + `${bareModelId} resolves in '${geoRegion}' — treat it as unverified, not as a `
        + 'misconfiguration, and re-run.';
    }
    return { id, label, status: statusFor(failure), detail };
  }
}

/**
 * Every model the stack GRANTS, not just the one it defaults to.
 *
 * A granted model with no inference profile is invisible to every other check the
 * platform has, because they all read the same grant list: `repo onboard --model`
 * admits it (it is granted), workflow admission admits it (same list), and the IAM
 * policy carries a grant for a profile ARN that cannot exist. The first signal is a
 * task failing at turn 0. That was live —
 * `anthropic.claude-opus-4-20250514-v1:0` was granted with no profile in any
 * geography — and removing it only stays fixed if something notices the next one.
 *
 * Reported as ONE check rather than N so a wide grant list cannot bury the rest of
 * doctor's output, and named per-model in the detail so the offender is actionable.
 *
 * Severity mirrors {@link checkBedrockInferenceProfile}: a denial is a `warn`
 * (the operator's own credentials are least-privilege, which says nothing about
 * the model), while a genuine not-found is a `fail` — that one is a real defect in
 * the grant list regardless of who is looking.
 */
async function checkGrantedModelProfiles(
  region: string,
  bedrockModelIds: string | null,
  geoRegion: string | null,
): Promise<DoctorCheckResult> {
  const id = 'bedrock_granted_model_profiles';
  const label = 'Every granted Bedrock model has an inference profile';
  if (!bedrockModelIds || !geoRegion) {
    const missing = [
      ...(bedrockModelIds ? [] : ['BedrockModelIds']),
      ...(geoRegion ? [] : ['BedrockGeoRegion']),
    ].join(' and ');
    return {
      id,
      label,
      status: 'warn',
      detail: `Stack does not export ${missing}, so the granted inference profiles cannot be `
        + 'enumerated. Redeploy to surface what is missing; until then this check is skipped '
        + 'rather than assuming a value.',
    };
  }

  const bare = bedrockModelIds.split(',').map((s) => s.trim()).filter(Boolean);
  if (bare.length === 0) {
    return { id, label, status: 'warn', detail: 'BedrockModelIds is exported but empty.' };
  }

  const bedrock = makeClient(BedrockClient, { region });
  // THREE buckets, not two. The remedy for a missing profile is "remove this model
  // from the grant set", and that is destructive advice: applied to a model that is
  // actually fine, it narrows a working deployment. So it may only be given for an
  // error that PROVES the profile does not exist. A binary
  // `accessDenied ? warn : fail` sent every throttle, 5xx, expired credential, and
  // unreachable-endpoint into that branch — telling an operator to delete a healthy
  // model because the check happened to run during a blip.
  const missing: string[] = [];
  const denied: string[] = [];
  const unverified: string[] = [];
  for (const model of bare) {
    const profileId = `${geoRegion}.${model}`;
    try {
      await bedrock.send(new GetInferenceProfileCommand({ inferenceProfileIdentifier: profileId }));
    } catch (err) {
      const errorName = err instanceof Error ? err.name : '';
      switch (classifyProbeFailure(err)) {
        case 'denied':
          denied.push(profileId);
          break;
        case 'absent':
          // The service answered, and its answer was "no such profile".
          missing.push(profileId);
          break;
        default:
          // Throttling, 5xx, timeouts, DNS, expired creds — the check did not run, which
          // is not evidence about the model either way.
          unverified.push(`${profileId} (${errorName || 'unknown error'})`);
      }
    }
  }

  if (missing.length > 0) {
    return {
      id,
      label,
      status: 'fail',
      detail: `${missing.length} of ${bare.length} granted model(s) have no inference profile in `
        + `'${geoRegion}': ${missing.join(', ')}. Each is granted by IAM and passes `
        + '`repo onboard --model` and workflow admission, then fails at turn 0. Remove it from '
        + 'the bedrockModels context, or deploy a geography where it resolves.',
    };
  }
  if (denied.length > 0) {
    return {
      id,
      label,
      status: 'warn',
      detail: `${denied.length} of ${bare.length} granted model(s) could not be resolved under `
        + `these operator credentials: ${denied.join(', ')}. That is a permissions gap on the `
        + 'caller, not evidence the profile is missing — re-run with credentials holding '
        + 'bedrock:GetInferenceProfile to settle it.',
    };
  }
  if (unverified.length > 0) {
    return {
      id,
      label,
      status: 'warn',
      detail: `${unverified.length} of ${bare.length} granted model(s) could not be checked: `
        + `${unverified.join(', ')}. The call failed for a reason unrelated to the model, so this `
        + 'says nothing about whether the profile exists — do NOT remove anything from the grant '
        + 'set on the strength of it. Re-run to settle.',
    };
  }
  return {
    id,
    label,
    status: 'pass',
    detail: `All ${bare.length} granted model(s) resolve as '${geoRegion}.' inference profiles in `
      + `${region}. Visibility only: does not prove the workload role can invoke them.`,
  };
}

/**
 * Linear workspaces whose OAuth authorization has died. This is the one failure
 * mode that is otherwise INVISIBLE: the webhook processor can't resolve a token,
 * drops the event, and the user sees their label do nothing at all. A revoked
 * authorization is a total outage for that workspace, so it fails the check; an
 * expired-but-refreshable token is normal and self-healing, so it doesn't.
 */
async function checkLinearAuth(
  region: string,
  registryTableName: string | null,
  probe?: LinearProbe,
  verifyRefresh?: LinearRefreshVerifier,
  vaultWorkloadName?: string | null,
): Promise<DoctorCheckResult> {
  const id = 'linear_workspace_auth';
  const label = 'Linear workspace authorizations live';
  if (!registryTableName) {
    // Linear is optional — a stack with no Linear integration is not broken.
    return { id, label, status: 'pass', detail: 'No Linear workspace registry on this stack (integration not deployed).' };
  }

  try {
    const health = await checkLinearWorkspaceAuth({
      region,
      registryTableName,
      ...(probe && { probe }),
      ...(verifyRefresh && { verifyRefresh }),
      // Without this a vault-managed workspace can only be reported `unknown`:
      // its Secrets Manager bundle holds no token by design, so there is nothing
      // to probe. Read-only — minting a token grants nothing and rotates nothing.
      ...(vaultWorkloadName && {
        mintVaultToken: makeLinearVaultTokenMinter(region, vaultWorkloadName),
      }),
    });
    if (health.length === 0) {
      return { id, label, status: 'pass', detail: 'No Linear workspaces onboarded yet.' };
    }

    const revoked = health.filter((w) => w.state === 'revoked');
    // Indeterminate is NOT healthy. It is the exact shape of the workspace whose
    // authorization died on 2026-07-25 — expired access token, refresh token
    // present but dead — and reporting it as a pass is how that outage stayed
    // invisible for over an hour. It is a warn rather than a fail because the
    // same shape is also a perfectly healthy idle workspace, and failing every
    // quiet workspace would train operators to ignore the check.
    const indeterminate = health.filter((w) => w.state === 'expired_indeterminate');
    const unknown = health.filter((w) => w.state === 'unknown');
    const summary = health
      .map((w) => `${w.workspaceSlug}=${w.state}`)
      .join(', ');

    if (revoked.length > 0) {
      const remedies = revoked.map((w) => `  ${w.workspaceSlug}: ${w.detail}`).join('\n');
      return {
        id,
        label,
        status: 'fail',
        detail: `${revoked.length} of ${health.length} workspace(s) have a REVOKED authorization — their `
          + `Linear events are being dropped silently.\n${remedies}\n  (${summary})`,
      };
    }
    if (indeterminate.length > 0) {
      return {
        id,
        label,
        status: 'warn',
        detail: `${indeterminate.length} of ${health.length} workspace(s) could NOT be confirmed `
          + 'authorized — an expired access token looks identical whether the refresh token behind it '
          + 'is alive or revoked. Re-run `bgagent platform doctor --verify-refresh` to settle it '
          + `(that performs the refresh the platform would, and persists the rotated token).\n  (${summary})`,
      };
    }
    if (unknown.length > 0) {
      return {
        id,
        label,
        status: 'warn',
        detail: `Could not assess ${unknown.length} of ${health.length} workspace(s): ${summary}`,
      };
    }
    // Disabled rows (operator-disabled or admin-removed) are intentionally not authorized,
    // so they are named but not counted as authorized.
    const live = health.filter((w) => w.state !== 'disabled').length;
    const disabled = health.length - live;
    return {
      id,
      label,
      status: 'pass',
      detail: `${live} workspace(s) authorized${disabled ? `, ${disabled} disabled by design` : ''}: ${summary}`,
    };
  } catch (err) {
    return {
      id,
      label,
      status: 'warn',
      detail: `Could not read the Linear workspace registry: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** True when every check passed (warnings are acceptable). */
export function doctorChecksPassed(results: readonly DoctorCheckResult[]): boolean {
  return results.every((r) => r.status === 'pass' || r.status === 'warn');
}
