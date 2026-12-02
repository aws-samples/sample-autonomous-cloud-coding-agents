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

import type { Command } from 'commander';
import { tryLoadConfig } from './config';
import { resolveOperatorRegion } from './stack-outputs';
import type { CliConfig } from './types';

export const DEFAULT_STACK_NAME = 'backgroundagent-dev';

/** Help text of the `--stack-name` option of an operator command. */
export const STACK_NAME_HELP = `CloudFormation stack name (default: the stack the CLI is configured for, else ${DEFAULT_STACK_NAME})`;

/** Where the stack name of a command came from. */
export type StackNameSource = 'flag' | 'config' | 'default';

/**
 * The deployment an operator command acts on (RFC #1085, Phase 1): `--stack-name`,
 * else the stack `bgagent setup` or `bgagent configure --stack-name` configured the
 * CLI for, else `backgroundagent-dev`.
 */
export function resolveStackName(
  explicit: string | undefined,
  config: Pick<CliConfig, 'stack_name'> | null = tryLoadConfig(),
): { stackName: string; source: StackNameSource } {
  if (explicit !== undefined) return { stackName: explicit, source: 'flag' };
  const configured = config?.stack_name?.trim();
  if (configured) return { stackName: configured, source: 'config' };
  return { stackName: DEFAULT_STACK_NAME, source: 'default' };
}

/**
 * Commands whose `--stack-name` has a meaning of its own when it is absent, and so
 * is not filled from the configuration: `setup` picks or creates a deployment, and
 * `configure` reads stack outputs only when it is given.
 */
const STACK_NAME_SELF_RESOLVING = new Set(['setup', 'configure']);

/** The name of the top-level command a command belongs to. */
function topLevelName(command: Command): string {
  let current = command;
  while (current.parent?.parent) current = current.parent;
  return current.name();
}

/**
 * Fill `--stack-name` of the command about to run with the deployment the CLI is
 * configured for, before its own hooks and action read it. Before #1085 every such
 * option defaulted to `backgroundagent-dev`, so a CLI configured for another stack
 * still acted on that one. When the configured stack is not the old default, say so
 * on stderr (unless `--output json` is set), so a script that relied on the old default can tell what changed.
 */
export function applyConfiguredStackName(
  action: Command,
  config: Pick<CliConfig, 'stack_name'> | null = tryLoadConfig(),
  warn: (message: string) => void = (message) => console.error(message),
): void {
  if (!action.options.some((option) => option.attributeName() === 'stackName')) return;
  if (STACK_NAME_SELF_RESOLVING.has(topLevelName(action))) return;
  // Only a value from the command line is explicit: one this hook filled on an earlier parse of the same program is not.
  const source = action.getOptionValueSource('stackName');
  const explicit = source === 'cli' || source === 'env' ? action.getOptionValue('stackName') as string : undefined;
  const resolved = resolveStackName(explicit, config);
  if (resolved.source === 'flag') return;
  action.setOptionValueWithSource('stackName', resolved.stackName, resolved.source === 'config' ? 'config' : 'default');
  // The note goes to stderr, but a script that asks for JSON is parsing the run's output and gets no note.
  const json = action.options.some((option) => option.attributeName() === 'output') && action.getOptionValue('output') === 'json';
  if (resolved.source === 'config' && resolved.stackName !== DEFAULT_STACK_NAME && !json) {
    warn(
      `Note: acting on stack '${resolved.stackName}', the one this CLI is configured for `
      + `(before this release the default was '${DEFAULT_STACK_NAME}'). Pass --stack-name to choose another.`,
    );
  }
}

/** Shared operator CLI flags resolved against optional bgagent configure state. */
export function resolveOperatorContext(opts: {
  region?: string;
  stackName?: string;
}): { region: string; stackName: string } {
  const config = tryLoadConfig();
  return {
    region: resolveOperatorRegion(opts, config?.region),
    stackName: resolveStackName(opts.stackName, config).stackName,
  };
}

/** Redact a Secrets Manager ARN for display (keep random suffix for disambiguation). */
export function redactSecretArn(arn: string): string {
  const parts = arn.split(':');
  const SECRET_ARN_MIN_PARTS = 7;
  const SECRET_RESOURCE_INDEX = 5;
  const SECRET_NAME_INDEX = 6;
  if (parts.length < SECRET_ARN_MIN_PARTS || parts[SECRET_RESOURCE_INDEX] !== 'secret') {
    return '****';
  }
  const secretPart = parts[SECRET_NAME_INDEX];
  const dash = secretPart.lastIndexOf('-');
  if (dash <= 0) {
    return `${parts.slice(0, SECRET_NAME_INDEX).join(':')}:****`;
  }
  const suffix = secretPart.slice(dash);
  return `${parts.slice(0, SECRET_NAME_INDEX).join(':')}:****${suffix}`;
}
