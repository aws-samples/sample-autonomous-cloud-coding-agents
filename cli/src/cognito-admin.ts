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
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  type UserStatusType,
  type UserType,
} from '@aws-sdk/client-cognito-identity-provider';
import { tryLoadConfig } from './config';
import { CliError } from './errors';
import { resolveOperatorContext } from './operator-context';
import { getStackOutput, resolveConfigureBundleFromStack } from './stack-outputs';
import { CliConfig } from './types';
import { makeClient } from './ua';

export interface CognitoAdminContext {
  readonly region: string;
  readonly userPoolId: string;
  /** Present when all four configure fields are known (config file or stack outputs). */
  readonly configureBundle: CliConfig | null;
}

/** Cognito user status, widened with a local sentinel for absent values. */
export type CognitoUserStatus = UserStatusType | 'UNKNOWN';

export interface CognitoUserSummary {
  readonly username: string;
  readonly status: CognitoUserStatus;
  readonly enabled: boolean;
  readonly created_at?: string;
  readonly email?: string;
}

/** Resolve user pool + optional configure bundle from config or stack outputs. */
export async function resolveCognitoAdminContext(opts: {
  region?: string;
  stackName?: string;
}): Promise<CognitoAdminContext> {
  const { region, stackName } = resolveOperatorContext({
    region: opts.region,
    stackName: opts.stackName,
  });

  const configured = tryLoadConfig();
  let userPoolId = configured?.user_pool_id;

  if (!userPoolId) {
    userPoolId = await getStackOutput(region, stackName, 'UserPoolId') ?? undefined;
  }

  if (!userPoolId) {
    throw new CliError(
      'Cognito user pool ID is required. Run `bgagent configure --user-pool-id …` '
      + 'or pass `--stack-name` so the CLI can read `UserPoolId` from CloudFormation outputs.',
    );
  }

  const configureBundle = await resolveConfigureBundle(region, stackName, configured);

  return { region, userPoolId, configureBundle };
}

async function resolveConfigureBundle(
  region: string,
  stackName: string,
  configured: CliConfig | null,
): Promise<CliConfig | null> {
  if (configured?.api_url && configured.client_id && configured.user_pool_id) {
    return configured;
  }

  // resolveConfigureBundleFromStack already guarantees a non-null user_pool_id
  // (it returns null unless every configure output is present), so no fallback
  // merge is needed here.
  return resolveConfigureBundleFromStack(region, stackName);
}

export function cognitoClient(region: string): CognitoIdentityProviderClient {
  return makeClient(CognitoIdentityProviderClient, { region });
}

/** Permissive email-shape check — Cognito does the real validation. */
export function assertLikelyEmail(email: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new CliError(
      `'${email}' does not look like a valid email. The Cognito pool requires email as the username.`,
    );
  }
}

/**
 * Invite a user with a *temporary* password (#238): the FORCE_CHANGE_PASSWORD
 * state it leaves them in forces a first-login rotation, so the admin-generated
 * string stops being a valid credential once the teammate sets their own. The
 * user is created with a verified email and the welcome email suppressed.
 */
export async function adminInviteUser(
  ctx: CognitoAdminContext,
  email: string,
  temporaryPassword: string,
): Promise<void> {
  const client = cognitoClient(ctx.region);
  try {
    await client.send(new AdminCreateUserCommand({
      UserPoolId: ctx.userPoolId,
      Username: email,
      UserAttributes: [
        { Name: 'email', Value: email },
        { Name: 'email_verified', Value: 'true' },
      ],
      TemporaryPassword: temporaryPassword,
      MessageAction: 'SUPPRESS',
    }));
  } catch (err) {
    if (err instanceof Error && err.name === 'UsernameExistsException') {
      throw new CliError(
        `User ${email} already exists. Use a different email, or run `
        + `\`bgagent admin delete-user ${email}\` and try again.`,
      );
    }
    throw err;
  }
}

/** Disable a user: Cognito then refuses its sign-in and issues it no new token. */
export async function adminDisableUser(
  ctx: CognitoAdminContext,
  emailOrUsername: string,
): Promise<void> {
  const client = cognitoClient(ctx.region);
  const username = await resolveCognitoUsername(client, ctx.userPoolId, emailOrUsername);
  await client.send(new AdminDisableUserCommand({ UserPoolId: ctx.userPoolId, Username: username }));
}

export async function adminDeleteUser(
  ctx: CognitoAdminContext,
  emailOrUsername: string,
): Promise<void> {
  const client = cognitoClient(ctx.region);
  const username = await resolveCognitoUsername(client, ctx.userPoolId, emailOrUsername);

  try {
    await client.send(new AdminDeleteUserCommand({
      UserPoolId: ctx.userPoolId,
      Username: username,
    }));
  } catch (err) {
    if (err instanceof Error && err.name === 'UserNotFoundException') {
      throw new CliError(`User ${emailOrUsername} was not found in pool ${ctx.userPoolId}.`);
    }
    throw err;
  }
}

/** Set a permanent password (skips FORCE_CHANGE_PASSWORD on first login). */
export async function adminResetPassword(
  ctx: CognitoAdminContext,
  email: string,
  password: string,
): Promise<void> {
  const client = cognitoClient(ctx.region);
  try {
    const username = await resolveCognitoUsername(client, ctx.userPoolId, email);
    await client.send(new AdminSetUserPasswordCommand({
      UserPoolId: ctx.userPoolId,
      Username: username,
      Password: password,
      Permanent: true,
    }));
  } catch (err) {
    if (err instanceof Error && err.name === 'UserNotFoundException') {
      throw new CliError(`User ${email} was not found in pool ${ctx.userPoolId}.`);
    }
    throw err;
  }
}

export async function listCognitoUsers(ctx: CognitoAdminContext): Promise<CognitoUserSummary[]> {
  const client = cognitoClient(ctx.region);
  const users: CognitoUserSummary[] = [];
  let paginationToken: string | undefined;

  do {
    const result = await client.send(new ListUsersCommand({
      UserPoolId: ctx.userPoolId,
      PaginationToken: paginationToken,
    }));
    for (const user of result.Users ?? []) {
      users.push(mapCognitoUser(user));
    }
    paginationToken = result.PaginationToken;
  } while (paginationToken);

  return users.sort((a, b) =>
    displayUserIdentity(a).localeCompare(displayUserIdentity(b), undefined, { sensitivity: 'base' }),
  );
}

export function mapCognitoUser(user: UserType): CognitoUserSummary {
  const emailAttr = user.Attributes?.find((a) => a.Name === 'email')?.Value;
  return {
    username: user.Username ?? '(unknown)',
    status: user.UserStatus ?? 'UNKNOWN',
    enabled: user.Enabled ?? false,
    created_at: user.UserCreateDate?.toISOString(),
    email: emailAttr,
  };
}

/** Sign-in identity for operators (email attribute, or Cognito Username when email is unset). */
export function displayUserIdentity(user: CognitoUserSummary): string {
  return user.email ?? user.username;
}

/** Map Cognito Username (often the task `user_id` / sub UUID) to email for operator display. */
export async function buildCognitoEmailByUsername(
  ctx: CognitoAdminContext,
): Promise<Map<string, string>> {
  const users = await listCognitoUsers(ctx);
  const byUsername = new Map<string, string>();
  for (const user of users) {
    if (user.email) {
      byUsername.set(user.username, user.email);
    }
  }
  return byUsername;
}

/** Resolve a task/concurrency `user_id` to an operator-friendly email label. */
export function resolveUserEmailForDisplay(
  userId: string,
  emailByUsername: ReadonlyMap<string, string>,
): string {
  if (userId.includes('@')) {
    return userId;
  }
  return emailByUsername.get(userId) ?? '-';
}

/**
 * Resolve the Cognito `Username` for admin API calls.
 * Email-alias pools store a UUID in `Username` while the email lives in attributes.
 */
export async function resolveCognitoUsername(
  client: CognitoIdentityProviderClient,
  userPoolId: string,
  emailOrUsername: string,
): Promise<string> {
  if (!emailOrUsername.includes('@')) {
    return emailOrUsername;
  }

  // Guard the ListUsers Filter interpolation: double-quote and backslash are
  // filter metacharacters (and never valid in an email). Command-level callers
  // run assertLikelyEmail, but this is exported, so defend it independently.
  if (emailOrUsername.includes('"') || emailOrUsername.includes('\\')) {
    throw new CliError(
      `Invalid email '${emailOrUsername}': contains a quote or backslash character.`,
    );
  }

  const result = await client.send(new ListUsersCommand({
    UserPoolId: userPoolId,
    Filter: `email = "${emailOrUsername}"`,
    Limit: 1,
  }));

  const username = result.Users?.[0]?.Username;
  if (!username) {
    throw new CliError(`User ${emailOrUsername} was not found in pool ${userPoolId}.`);
  }

  return username;
}

/**
 * The `sub` attribute of the user with this email: the platform user id that tasks and
 * account links are recorded under. The Cognito `Username` is not always that value.
 */
export async function resolveCognitoSub(ctx: CognitoAdminContext, email: string): Promise<string> {
  // The same guard of the Filter interpolation as in resolveCognitoUsername.
  if (email.includes('"') || email.includes('\\')) {
    throw new CliError(`Invalid email '${email}': contains a quote or backslash character.`);
  }

  const result = await cognitoClient(ctx.region).send(new ListUsersCommand({
    UserPoolId: ctx.userPoolId,
    Filter: `email = "${email}"`,
    Limit: 1,
  }));

  const user = result.Users?.[0];
  if (!user) {
    throw new CliError(`User ${email} was not found in pool ${ctx.userPoolId}.`);
  }
  const sub = user.Attributes?.find((a) => a.Name === 'sub')?.Value;
  if (!sub) {
    throw new CliError(`User ${email} has no sub attribute in pool ${ctx.userPoolId}.`);
  }
  return sub;
}
