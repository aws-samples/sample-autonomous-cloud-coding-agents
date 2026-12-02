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

import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { Command } from 'commander';
import { tryLoadConfig } from '../config';
import { CliError } from '../errors';
import { migrateIntegration } from '../integration-migrate';
import { handOffClaim, linearSlugClaimId, readClaim, releaseClaim, type HandOffResult, type IntegrationProvider } from '../integration-ownership';
import { listClaims, parseProvider } from '../integration-secrets';
import { makeLinearRefreshVerifier } from '../linear-auth-health';
import { resolveOperatorContext, STACK_NAME_HELP } from '../operator-context';
import { doctorChecksPassed, runPlatformDoctor } from '../platform-doctor';
import { listDeployments } from '../platform-list';
import { getStackOutputs, listStackOutputs, resolveOperatorRegion } from '../stack-outputs';
import { makeClient, makeDocClient } from '../ua';

/** Stack outputs most operators need during setup (shown first in text mode). */
const HIGHLIGHT_OUTPUT_KEYS = [
  'ApiUrl',
  'RegistryApiUrl',
  'UserPoolId',
  'AppClientId',
  'GitHubTokenSecretArn',
  'RepoTableName',
  'RuntimeArn',
];

const OUTPUT_KEY_COLUMN_WIDTH = 28;

function slugOptionHelp(verb: 'move' | 'release'): string {
  return `Linear only: the workspace slug, to ${verb} its slug claim (\`slug=<slug>\`) along with the workspace claim. `
    + 'The slug cannot be derived from the workspace id; when it is omitted, the slug claims the same owner still holds are listed.';
}

function requireSlugOnlyForLinear(provider: IntegrationProvider, slug: string | undefined): void {
  if (slug !== undefined && provider !== 'linear') throw new CliError('--slug applies to the linear provider only.');
}

/** The `slug=` claims of Linear workspaces that `owner` holds, for the hint printed when --slug is not given. */
async function heldSlugClaims(sm: Parameters<typeof listClaims>[0], owner: string): Promise<string[]> {
  try {
    return (await listClaims(sm))
      .filter((c) => c.provider === 'linear' && c.installation_id.startsWith('slug=') && c.deployment === owner)
      .map((c) => c.installation_id.slice('slug='.length));
  } catch {
    return [];
  }
}

function printSlugHint(action: 'handoff' | 'release', slugs: readonly string[], owner: string): void {
  if (slugs.length === 0) return;
  console.log(`  ${owner} still holds the slug claim(s) of Linear workspace slug(s): ${slugs.join(', ')}.`);
  console.log(`  Run \`${action}\` again with --slug <slug> for the one that belongs to this workspace.`);
}

function handOffFailure(result: Exclude<HandOffResult, 'moved'>, what: string, from: string, to: string, current: string | undefined): CliError {
  switch (result) {
    case 'not-owner':
      return new CliError(`The ${what} is owned by '${current ?? 'another deployment'}', not '${from}'. Nothing was changed.`);
    case 'absent':
      return new CliError(`The ${what} has no owner (or its claim was deleted during the handoff); connect it from '${to}' instead. Nothing was changed.`);
    case 'raced':
      return new CliError(`The claim of the ${what} changed while it was handed over (now owned by '${current ?? 'unknown'}'). `
        + 'Check `bgagent platform integrations list` and run the handoff again if it is still needed.');
  }
}

export function makePlatformCommand(): Command {
  const platform = new Command('platform')
    .description('Platform introspection and smoke checks (operator AWS credentials)');

  platform.addCommand(
    new Command('outputs')
      .description('Print CloudFormation stack outputs (ApiUrl, UserPoolId, etc.)')
      .option('--region <region>', 'AWS region (defaults to configured region or AWS_REGION)')
      .option('--stack-name <name>', STACK_NAME_HELP)
      .option('--output <format>', 'Output format: text or json', 'text')
      .action(async (opts) => {
        const { region, stackName } = resolveOperatorContext(opts);
        const outputs = await listStackOutputs(region, stackName);

        if (outputs.length === 0) {
          throw new CliError(`Stack '${stackName}' has no outputs in ${region}.`);
        }

        if (opts.output === 'json') {
          console.log(JSON.stringify({ region, stack_name: stackName, outputs }, null, 2));
          return;
        }

        console.log(`Stack: ${stackName} (${region})`);
        console.log();

        const highlighted = HIGHLIGHT_OUTPUT_KEYS
          .map((key) => outputs.find((o) => o.key === key))
          .filter((o): o is NonNullable<typeof o> => Boolean(o));
        const highlightedKeys = new Set(highlighted.map((o) => o.key));
        const rest = outputs.filter((o) => !highlightedKeys.has(o.key));

        if (highlighted.length > 0) {
          console.log('Key outputs:');
          for (const o of highlighted) {
            console.log(`  ${o.key.padEnd(OUTPUT_KEY_COLUMN_WIDTH)} ${o.value}`);
          }
          console.log();
        }

        if (rest.length > 0) {
          console.log('All outputs:');
          for (const o of rest) {
            console.log(`  ${o.key.padEnd(OUTPUT_KEY_COLUMN_WIDTH)} ${o.value}`);
          }
        }
      }),
  );

  platform.addCommand(
    new Command('doctor')
      .description('Smoke-check API, Cognito, GitHub token, Bedrock model, and onboarded repos')
      .option('--region <region>', 'AWS region (defaults to configured region or AWS_REGION)')
      .option('--stack-name <name>', STACK_NAME_HELP)
      .option('--output <format>', 'Output format: text or json', 'text')
      .option(
        '--verify-refresh',
        'Settle any INDETERMINATE Linear workspace by attempting its token refresh. '
        + 'Rotates and re-saves that workspace\'s token (what the platform does on every event), '
        + 'so it is safe but state-changing — hence opt-in.',
      )
      .action(async (opts) => {
        const { region, stackName } = resolveOperatorContext(opts);
        const results = await runPlatformDoctor({
          region,
          stackName,
          ...(opts.verifyRefresh && { linearVerifyRefresh: makeLinearRefreshVerifier(region) }),
        });
        const passed = doctorChecksPassed(results);

        if (opts.output === 'json') {
          console.log(JSON.stringify({
            region,
            stack_name: stackName,
            passed,
            checks: results,
          }, null, 2));
        } else {
          console.log(`Platform doctor — ${stackName} (${region})`);
          console.log();
          for (const check of results) {
            const icon = check.status === 'pass' ? '✅' : check.status === 'warn' ? '⚠️' : '❌';
            console.log(`${icon} ${check.label}`);
            console.log(`   ${check.detail}`);
          }
          console.log();
          console.log(passed ? 'All checks passed (warnings may still need attention).' : 'One or more checks failed.');
        }

        if (!passed) {
          throw new CliError('Platform doctor found failing checks.', 1);
        }
      }),
  );

  platform.addCommand(
    new Command('list')
      .description(
        'List the ABCA deployments in a Region (read-only; marks the one the CLI is configured for). '
        + 'Exit codes: 0 when the listing succeeds, including when no deployment is found; '
        + '1 when AWS rejects the call or the Region is missing.',
      )
      .option('--region <region>', 'AWS region (defaults to configured region or AWS_REGION)')
      .option('--output <format>', 'Output format: text or json', 'text')
      .action(async (opts) => {
        const region = resolveOperatorRegion(opts, tryLoadConfig()?.region);
        const deployments = await listDeployments(region);

        if (opts.output === 'json') {
          console.log(JSON.stringify({ region, deployments }, null, 2));
          return;
        }

        if (deployments.length === 0) {
          console.log(`No ABCA deployments found in ${region}.`);
          return;
        }
        const nameWidth = Math.max(...deployments.map((d) => d.stack_name.length), 'STACK'.length);
        const statusWidth = Math.max(...deployments.map((d) => d.status.length), 'STATUS'.length);
        console.log(`ABCA deployments in ${region}:`);
        console.log();
        console.log(`  ${'STACK'.padEnd(nameWidth)}  ${'STATUS'.padEnd(statusWidth)}  LAST UPDATED`);
        for (const d of deployments) {
          const mark = d.configured ? '  (configured)' : '';
          console.log(`  ${d.stack_name.padEnd(nameWidth)}  ${d.status.padEnd(statusWidth)}  ${d.last_updated ?? '-'}${mark}`);
        }
      }),
  );

  platform.addCommand(makeIntegrationsCommand());

  return platform;
}

/**
 * `bgagent platform integrations`: which deployment owns each Slack workspace,
 * Jira site and Linear workspace of the account and Region (#1085), and the
 * explicit handoff of one to another deployment.
 */
function makeIntegrationsCommand(): Command {
  const integrations = new Command('integrations')
    .description('Show and hand over which deployment owns each Slack, Jira and Linear installation');

  integrations.addCommand(
    new Command('list')
      .description('List the claimed installations of the Region and their owning deployments (reads no credential)')
      .option('--region <region>', 'AWS region (defaults to configured region or AWS_REGION)')
      .option('--output <format>', 'Output format: text or json', 'text')
      .action(async (opts) => {
        const region = resolveOperatorRegion(opts, tryLoadConfig()?.region);
        const claims = await listClaims(makeClient(SecretsManagerClient, { region }));
        if (opts.output === 'json') {
          console.log(JSON.stringify({ region, installations: claims }, null, 2));
          return;
        }
        if (claims.length === 0) {
          console.log(`No claimed installations in ${region}.`);
          return;
        }
        console.log(`Installations in ${region}:`);
        for (const c of claims) {
          console.log(`  ${c.provider.padEnd('linear'.length)}  ${c.installation_id}  owned by ${c.deployment}${c.claimed_at ? ` since ${c.claimed_at}` : ''}`);
        }
      }),
  );

  integrations.addCommand(
    new Command('handoff')
      .description(
        'Hand an installation over to another deployment of the Region. Only the claim changes: reconnect the '
        + 'installation from the new owner afterwards (`bgagent slack|jira|linear setup`) so its credential is '
        + 'stored under that deployment\'s name.',
      )
      .argument('<provider>', 'slack, jira or linear')
      .argument('<installation-id>', 'Slack team id, Jira cloud id or Linear workspace id')
      .requiredOption('--to <deployment>', 'Stack name of the deployment that takes the installation over')
      .option('--from <deployment>', 'Stack name of the current owner (default: --stack-name, else the configured stack)')
      .option('--slug <slug>', slugOptionHelp('move'))
      .option('--region <region>', 'AWS region (defaults to configured region or AWS_REGION)')
      .option('--stack-name <name>', STACK_NAME_HELP)
      .action(async (providerArg: string, installationId: string, opts) => {
        const provider = parseProvider(providerArg);
        const { region, stackName } = resolveOperatorContext(opts);
        const from: string = opts.from ?? stackName;
        const to: string = opts.to;
        if (from === to) throw new CliError(`'${to}' already is the owner named by --from.`);
        const live = (await listDeployments(region)).map((d) => d.stack_name);
        if (!live.includes(to)) {
          throw new CliError(`No deployment '${to}' in ${region}. Run \`bgagent platform list\` for the deployments there.`);
        }
        requireSlugOnlyForLinear(provider, opts.slug);
        const sm = makeClient(SecretsManagerClient, { region });
        const moved = await handOffClaim(sm, provider, installationId, from, to, region);
        if (moved !== 'moved') {
          const current = moved === 'absent' ? undefined : (await readClaim(sm, provider, installationId))?.deployment;
          throw handOffFailure(moved, `${provider} installation '${installationId}'`, from, to, current);
        }
        console.log(`✓ The ${provider} installation '${installationId}' is now owned by ${to}.`);
        if (opts.slug !== undefined) {
          const slugId = linearSlugClaimId(opts.slug);
          const slugMoved = await handOffClaim(sm, provider, slugId, from, to, region);
          if (slugMoved === 'moved') {
            console.log(`✓ The slug claim of '${opts.slug}' is now owned by ${to}.`);
          } else {
            const current = slugMoved === 'absent' ? undefined : (await readClaim(sm, provider, slugId))?.deployment;
            console.log(`! ${handOffFailure(slugMoved, `slug claim of '${opts.slug}'`, from, to, current).message}`);
          }
        } else if (provider === 'linear') {
          printSlugHint('handoff', await heldSlugClaims(sm, from), from);
        }
        console.log(`  Reconnect it from ${to} so its credential moves to that deployment's name.`);
      }),
  );

  integrations.addCommand(
    new Command('release')
      .description(
        'Give up an installation of this deployment, so that any deployment can connect it. Use it when a stack is '
        + 'retired or an app was removed without the uninstall event reaching the deployment. Only the claim is '
        + 'deleted; no credential is touched. Another deployment\'s claim is left alone.',
      )
      .argument('<provider>', 'slack, jira or linear')
      .argument('<installation-id>', 'Slack team id, Jira cloud id or Linear workspace id')
      .option('--owner <deployment>', 'Stack name of the owner to release for (default: --stack-name, else the configured stack). Name a retired stack here.')
      .option('--slug <slug>', slugOptionHelp('release'))
      .option('--region <region>', 'AWS region (defaults to configured region or AWS_REGION)')
      .option('--stack-name <name>', STACK_NAME_HELP)
      .action(async (providerArg: string, installationId: string, opts) => {
        const provider = parseProvider(providerArg);
        const { region, stackName } = resolveOperatorContext(opts);
        const owner: string = opts.owner ?? stackName;
        requireSlugOnlyForLinear(provider, opts.slug);
        const sm = makeClient(SecretsManagerClient, { region });
        const result = await releaseClaim(sm, provider, installationId, owner);
        if (result === 'not-owner') {
          const current = await readClaim(sm, provider, installationId);
          throw new CliError(`The ${provider} installation '${installationId}' is owned by '${current?.deployment ?? 'another deployment'}', not '${owner}'. Nothing was changed.`);
        }
        console.log(result === 'released'
          ? `✓ The ${provider} installation '${installationId}' is no longer owned by ${owner}. Any deployment can connect it now.`
          : `The ${provider} installation '${installationId}' has no owner. Nothing to release.`);
        if (opts.slug !== undefined) {
          const slugResult = await releaseClaim(sm, provider, linearSlugClaimId(opts.slug), owner);
          if (slugResult === 'not-owner') {
            const current = await readClaim(sm, provider, linearSlugClaimId(opts.slug));
            console.log(`! The slug claim of '${opts.slug}' is owned by '${current?.deployment ?? 'another deployment'}', not '${owner}'. It was left alone.`);
          } else {
            console.log(slugResult === 'released'
              ? `✓ The slug claim of '${opts.slug}' is released too.`
              : `  The slug claim of '${opts.slug}' has no owner. Nothing to release.`);
          }
        } else if (provider === 'linear') {
          printSlugHint('release', await heldSlugClaims(sm, owner), owner);
        }
      }),
  );

  integrations.addCommand(
    new Command('migrate')
      .description(
        'Move a connection made before #1085 to the secret name of this deployment: claim it, copy its '
        + 'credential to bgagent/<deployment>/<provider>/<id> and point the registry at the copy. Safe to repeat; '
        + 'the legacy secret is left in place.',
      )
      .argument('<provider>', 'slack, jira or linear')
      .argument('<installation-id>', 'Slack team id, Jira cloud id or Linear workspace slug')
      .option('--region <region>', 'AWS region (defaults to configured region or AWS_REGION)')
      .option('--stack-name <name>', STACK_NAME_HELP)
      .action(async (providerArg: string, installationId: string, opts) => {
        const provider = parseProvider(providerArg);
        const { region, stackName } = resolveOperatorContext(opts);
        const outputKey = { slack: 'SlackInstallationTableName', jira: 'JiraWorkspaceRegistryTableName', linear: 'LinearWorkspaceRegistryTableName' }[provider];
        const registryTable = (await getStackOutputs(region, stackName, [outputKey]))[outputKey];
        if (!registryTable) {
          throw new CliError(`Stack '${stackName}' has no output ${outputKey}; is the ${provider} feature deployed?`);
        }
        const common = { deployment: stackName, region, registryTable };
        const result = await migrateIntegration(
          makeClient(SecretsManagerClient, { region }),
          makeDocClient({ region }),
          provider === 'linear' ? { ...common, provider, slug: installationId } : { ...common, provider, id: installationId },
        );
        const copied = { copied: 'copied to', updated: 'refreshed in', current: 'already current in' }[result.copy];
        console.log(`✓ ${provider} '${installationId}' is claimed by ${stackName}; its credential is ${copied} ${result.scopedSecret}.`);
        if (result.rowUpdated) console.log('  ✓ The registry row now points at the copy.');
        console.log(`  The legacy secret ${result.legacySecret} is left in place. Run this command again in a few`);
        console.log('  minutes to carry over a token refresh that landed there, then see');
        console.log('  docs/guides/DEPLOYMENT_GUIDE.md#integration-ownership for retiring the legacy grants.');
      }),
  );

  return integrations;
}
