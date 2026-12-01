#!/usr/bin/env node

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

import { Command } from 'commander';
import { makeAdminCommand } from '../commands/admin';
import { makeApiKeyCommand } from '../commands/api-key';
import { makeApproveCommand } from '../commands/approve';
import { makeBudgetCommand } from '../commands/budget';
import { makeCancelCommand } from '../commands/cancel';
import { makeChangePasswordCommand } from '../commands/change-password';
import { makeConfigureCommand } from '../commands/configure';
import { makeDenyCommand } from '../commands/deny';
import { makeEventsCommand } from '../commands/events';
import { makeGithubCommand } from '../commands/github';
import { makeJiraCommand } from '../commands/jira';
import { makeLinearCommand } from '../commands/linear';
import { makeListCommand } from '../commands/list';
import { makeLoginCommand } from '../commands/login';
import { makeNudgeCommand } from '../commands/nudge';
import { makeOpsCommand } from '../commands/ops';
import { makePendingCommand } from '../commands/pending';
import { makePlatformCommand } from '../commands/platform';
import { makePoliciesCommand } from '../commands/policies';
import { makeRegistryCommand } from '../commands/registry';
import { makeReplayCommand } from '../commands/replay';
import { makeRepoCommand } from '../commands/repo';
import { makeRuntimeCommand } from '../commands/runtime';
import { makeSetupCommand } from '../commands/setup';
import { makeSlackCommand } from '../commands/slack';
import { makeStatsCommand } from '../commands/stats';
import { makeStatusCommand } from '../commands/status';
import { makeSubmitCommand } from '../commands/submit';
import { makeTraceCommand } from '../commands/trace';
import { makeWatchCommand } from '../commands/watch';
import { makeWebhookCommand } from '../commands/webhook';
import { setVerbose } from '../debug';
import { CliError } from '../errors';
import { applyConfiguredStackName } from '../operator-context';
import { applyDefaultAppId } from '../ua';

const program = new Command();

program
  .name('bgagent')
  .description('Background Agent CLI — submit and manage coding tasks')
  .version('0.0.0')
  .option('--verbose', 'Enable debug output')
  .hook('preAction', (thisCommand, actionCommand) => {
    // thisCommand is the root program, which owns --verbose, whatever subcommand runs
    if (thisCommand.opts().verbose) {
      setVerbose(true);
    }
    // Root hooks run first, so the subcommand's own hooks (the feature guard) and its
    // action see the stack the CLI is configured for (#1085).
    applyConfiguredStackName(actionCommand);
  });

program.addCommand(makeSetupCommand());
program.addCommand(makeConfigureCommand());
program.addCommand(makeLoginCommand());
program.addCommand(makeChangePasswordCommand());
program.addCommand(makeSubmitCommand());
program.addCommand(makeListCommand());
program.addCommand(makeStatusCommand());
program.addCommand(makeReplayCommand());
program.addCommand(makeCancelCommand());
program.addCommand(makeNudgeCommand());
program.addCommand(makeApproveCommand());
program.addCommand(makeDenyCommand());
program.addCommand(makePendingCommand());
program.addCommand(makeBudgetCommand());
program.addCommand(makeStatsCommand());
program.addCommand(makePoliciesCommand());
program.addCommand(makeEventsCommand());
program.addCommand(makeSlackCommand());
program.addCommand(makeLinearCommand());
program.addCommand(makeJiraCommand());
program.addCommand(makeGithubCommand());
program.addCommand(makePlatformCommand());
program.addCommand(makeRepoCommand());
program.addCommand(makeRuntimeCommand());
program.addCommand(makeOpsCommand());
program.addCommand(makeWatchCommand());
program.addCommand(makeTraceCommand());
program.addCommand(makeWebhookCommand());
program.addCommand(makeApiKeyCommand());
program.addCommand(makeAdminCommand());
program.addCommand(makeRegistryCommand());

/**
 * Parse ``argv`` and run the command it names. A failure is reported on
 * stderr and sets ``process.exitCode``; the returned promise never rejects.
 */
export async function run(argv: string[]): Promise<void> {
  await program
    .parseAsync(argv)
    .catch((err: unknown) => {
      if (err instanceof Error) {
        console.error(`Error: ${err.message}`);
      } else {
        console.error('An unexpected error occurred.');
      }
      // CliError carries a per-failure-class exit code (e.g. 2 for
      // wait-timeout) so scripts can branch on it; everything else is 1.
      process.exitCode = err instanceof CliError ? err.exitCode : 1;
    });
}

// Execute the CLI only when run directly. Importing this module (e.g.
// from a test harness or a wrapper) must not parse the importer's
// ``process.argv`` nor schedule a ``process.exit`` on the importer's
// event loop. Keeping the side-effect behind ``require.main === module``
// preserves both properties without forcing callers to mock the
// program object. Commands under ``cli/src/commands/*`` already export
// ``makeXxxCommand()`` factories for direct invocation in tests.
if (require.main === module) {
  // Default the SDK solution-attribution app-id for this process (#319) before
  // any AWS SDK client is constructed. Only sets it when unset, so an operator
  // exporting AWS_SDK_UA_APP_ID='' (or any value) keeps full control.
  applyDefaultAppId();
  void run(process.argv)
    .finally(() => {
      // Node's global ``fetch`` (undici) keeps TCP sockets alive in a
      // connection pool by default. After a long-running command like
      // ``bgagent watch`` finishes its logical work, those sockets keep
      // the event loop open for the pool's idle timeout, leaving the
      // process hanging long past task terminal. We set ``exitCode``
      // (so the natural drain path uses it) and schedule a deferred
      // ``process.exit`` as a fallback: an ``unref``'d 50 ms timer
      // gives async ``stderr`` / ``stdout`` flushes and ``on('exit')``
      // handlers a chance to complete, while still guaranteeing a
      // bounded exit time instead of the pool's multi-second
      // keep-alive timeout. Observed in Scenarios 6 and 7-extended
      // deploy validation where ``bgagent watch`` had to be ``pkill``-ed
      // after the task reached COMPLETED.
      const EXIT_FLUSH_DELAY_MS = 50;
      setTimeout(() => {
        process.exit(process.exitCode ?? 0);
      }, EXIT_FLUSH_DELAY_MS).unref();
    });
}
