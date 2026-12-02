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

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DeleteSecretCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { deploymentId } from './shared/deployment-id';
import { readClaim, releaseClaim } from './shared/integration-ownership';
import { logger } from './shared/logger';
import { slackFetch } from './shared/slack-api';
import { getSlackBotToken, legacyIntegrationSecretsEnabled, slackBotTokenSecretIds } from './shared/slack-bot-token';
import { getSlackSecret, SLACK_SECRET_PREFIX, verifySlackRequest } from './shared/slack-verify';
import { makeClient, makeDocClient } from './shared/ua';
import type { MentionEvent, SlackFileRef } from './slack-command-processor';

const ddb = makeDocClient();
const sm = makeClient(SecretsManagerClient);
const lambdaClient = makeClient(LambdaClient);

const TABLE_NAME = process.env.SLACK_INSTALLATION_TABLE_NAME!;
const SIGNING_SECRET_ARN = process.env.SLACK_SIGNING_SECRET_ARN!;
const PROCESSOR_FUNCTION_NAME = process.env.SLACK_COMMAND_PROCESSOR_FUNCTION_NAME;

/** Secret recovery window for revoked installations. */
const SECRET_RECOVERY_DAYS = 7;

interface SlackEventPayload {
  readonly type: string;
  readonly challenge?: string;
  readonly token?: string;
  readonly team_id?: string;
  readonly event?: {
    readonly type: string;
    readonly user?: string;
    readonly text?: string;
    readonly channel?: string;
    readonly ts?: string;
    readonly thread_ts?: string;
    readonly [key: string]: unknown;
  };
}

/**
 * POST /v1/slack/events — Handle Slack Events API requests.
 *
 * Handles:
 * - `url_verification` challenge (Slack sends this when the event URL is configured)
 * - `app_uninstalled` event (mark installation revoked, delete bot token)
 * - `tokens_revoked` event (same cleanup)
 */
/** Event types where retries are idempotent and must be re-processed. */
const RETRY_ALLOWED_EVENT_TYPES = new Set(['app_uninstalled', 'tokens_revoked']);

/**
 * `X-Slack-Retry-Reason` values that say the previous delivery failed outright:
 * Slack got an error status, or no connection at all
 * (https://docs.slack.dev/apis/events-api/#retries). `http_timeout` and
 * `unknown_error` are left out on purpose: a delivery that was only too slow for
 * Slack may have been processed.
 */
const FAILED_DELIVERY_RETRY_REASONS = new Set(['http_error', 'connection_failed', 'ssl_error', 'too_many_redirects']);

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  try {
    if (!event.body) {
      return jsonResponse(400, { error: 'Request body is required' });
    }

    // Verify Slack signing secret for every request — including url_verification.
    // Slack signs all requests; skipping verification exposes the endpoint.
    // The only reason to bypass is initial setup before the signing secret is populated.
    const signature = event.headers['X-Slack-Signature'] ?? event.headers['x-slack-signature'] ?? '';
    const timestamp = event.headers['X-Slack-Request-Timestamp'] ?? event.headers['x-slack-request-timestamp'] ?? '';
    const signingSecret = await getSlackSecret(SIGNING_SECRET_ARN);

    if (!signingSecret) {
      // Secret hasn't been populated yet — allow url_verification so the Slack App can be
      // wired up during initial setup, but reject anything else.
      logger.warn('Slack signing secret not populated — bypassing verification for url_verification only');
      const payload: SlackEventPayload = JSON.parse(event.body);
      if (payload.type === 'url_verification' && payload.challenge) {
        return jsonResponse(200, { challenge: payload.challenge });
      }
      return jsonResponse(500, { error: 'Internal configuration error' });
    }

    if (!await verifySlackRequest(SIGNING_SECRET_ARN, signature, timestamp, event.body)) {
      logger.warn('Invalid Slack event signature');
      return jsonResponse(401, { error: 'Invalid signature' });
    }

    const payload: SlackEventPayload = JSON.parse(event.body);

    // URL verification challenge — Slack sends this when configuring the event URL.
    if (payload.type === 'url_verification' && payload.challenge) {
      return jsonResponse(200, { challenge: payload.challenge });
    }

    // Slack retries events if we don't respond within 3 seconds. Ack retries
    // immediately for user-facing events (mentions, DMs) to prevent duplicate task
    // creation — the idempotency cost of processing the same app_mention twice is
    // a double-submit. For security-critical revocation events, we MUST process
    // retries so a transient failure on first delivery doesn't leave the workspace
    // with a live bot token after uninstall.
    //
    // One retry of a user-facing event is processed: the first one, when Slack says
    // the first delivery failed rather than timed out. This handler answers a
    // mention with a non-2xx status only when it did not invoke the processor, so
    // nothing was submitted, and acknowledging the retry would lose the request
    // without any feedback. Later retries stay acknowledged: their reason describes
    // only the attempt before them, so the first delivery may have been processed.
    const retryNum = event.headers['X-Slack-Retry-Num'] ?? event.headers['x-slack-retry-num'];
    const retryReason = event.headers['X-Slack-Retry-Reason'] ?? event.headers['x-slack-retry-reason'];
    const firstDeliveryFailed = retryNum === '1' && FAILED_DELIVERY_RETRY_REASONS.has(retryReason ?? '');
    const eventType = payload.type === 'event_callback' ? payload.event?.type : undefined;
    if (retryNum && !firstDeliveryFailed && !(eventType && RETRY_ALLOWED_EVENT_TYPES.has(eventType))) {
      logger.info('Acknowledging Slack retry without reprocessing', { retry_num: retryNum, retry_reason: retryReason, event_type: eventType });
      return jsonResponse(200, { ok: true });
    }

    // Dispatch by event type.
    if (payload.type === 'event_callback' && payload.event) {
      const teamId = payload.team_id;

      if ((eventType === 'app_uninstalled' || eventType === 'tokens_revoked') && teamId) {
        await revokeInstallation(teamId);
      } else if (eventType === 'app_mention' && teamId) {
        await handleAppMention(payload.event, teamId);
      } else if (eventType === 'message' && teamId && payload.event.channel_type === 'im') {
        // DMs to the bot — skip bot's own messages to avoid loops.
        if (!payload.event.bot_id) {
          await handleAppMention(payload.event, teamId);
        }
      } else {
        logger.info('Unhandled Slack event type', { event_type: eventType, team_id: teamId });
      }
    }

    return jsonResponse(200, { ok: true });
  } catch (err) {
    logger.error('Slack event handler failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error' });
  }
}

async function handleAppMention(
  event: NonNullable<SlackEventPayload['event']>,
  teamId: string,
): Promise<void> {
  if (!PROCESSOR_FUNCTION_NAME) {
    logger.warn('SLACK_COMMAND_PROCESSOR_FUNCTION_NAME not set, ignoring app_mention');
    return;
  }

  const userId = event.user;
  const channelId = event.channel;
  const rawText = event.text ?? '';
  const messageTs = event.ts;
  const threadTs = event.thread_ts;

  if (!userId || !channelId) {
    logger.warn('app_mention missing user or channel', { event });
    return;
  }

  // Strip the @mention prefix (e.g. "<@U12345> fix the bug" → "fix the bug").
  const text = rawText.replace(/<@[A-Z0-9]+>/g, '').trim();

  if (!text) {
    logger.info('app_mention with empty text after stripping mention, ignoring');
    return;
  }

  // Build a payload compatible with the command processor.
  // Use source: 'mention' so the processor knows there's no response_url —
  // it should use chat.postMessage with the bot token instead.
  //
  // The text is forwarded as the user wrote it, line breaks included. Which
  // word of "@Shoof fix the bug in org/repo#42" is the repo, or whether the
  // channel's onboarded default repo applies (`bgagent slack onboard-channel`),
  // is decided in one place, the processor: it can ask what is onboarded, and
  // a slash alone ("CI/CD", "and/or", a file path) does not make a repo.
  const commandText = `submit ${text}`;

  // Extract file references from the Slack event (if any attached)
  const rawFiles = Array.isArray(event.files) ? event.files as Array<Record<string, unknown>> : [];
  const files: SlackFileRef[] = rawFiles
    .filter(f => typeof f.url_private_download === 'string' && typeof f.name === 'string')
    .map(f => ({
      id: String(f.id ?? ''),
      name: String(f.name),
      mimetype: String(f.mimetype ?? 'application/octet-stream'),
      size: typeof f.size === 'number' ? f.size : 0,
      url_private_download: String(f.url_private_download),
    }));

  // Two timestamps: replies go to the thread, reactions on the mention itself.
  // They differ when the mention is a reply inside a thread, whose first
  // message may be somebody else's and may carry the reactions of other tasks.
  const mentionTs = messageTs ?? threadTs;
  const mentionPayload: MentionEvent = {
    text: commandText,
    user_id: userId,
    team_id: teamId,
    channel_id: channelId,
    source: 'mention',
    mention_thread_ts: threadTs ?? messageTs,
    mention_message_ts: mentionTs,
    ...(files.length > 0 && { files }),
  };

  // React with :eyes: immediately so the user knows the bot saw their message.
  if (mentionTs) {
    const botToken = await getSlackBotToken(teamId);
    if (botToken) {
      await slackFetch(botToken, 'reactions.add', { channel: channelId, timestamp: mentionTs, name: 'eyes' });
    }
  }

  try {
    await lambdaClient.send(new InvokeCommand({
      FunctionName: PROCESSOR_FUNCTION_NAME,
      InvocationType: 'Event',
      Payload: new TextEncoder().encode(JSON.stringify(mentionPayload)),
    }));
    logger.info('app_mention forwarded to command processor', {
      team_id: teamId,
      user_id: userId,
      channel_id: channelId,
      text_length: text.length,
    });
  } catch (err) {
    logger.error('Failed to invoke command processor for app_mention', {
      error: err instanceof Error ? err.message : String(err),
    });
    // Mirror the no-repo-found failure UX: swap :eyes: to :x: and reply in thread
    // so the user isn't left staring at a stuck :eyes: reaction forever.
    const botToken = await getSlackBotToken(teamId);
    if (botToken && mentionTs) {
      await slackFetch(botToken, 'reactions.remove', { channel: channelId, timestamp: mentionTs, name: 'eyes' });
      await slackFetch(botToken, 'reactions.add', { channel: channelId, timestamp: mentionTs, name: 'x' });
      await slackFetch(botToken, 'chat.postMessage', {
        channel: channelId,
        thread_ts: threadTs ?? mentionTs,
        text: ':x: Something went wrong forwarding your request. Please try again.',
      });
    }
  }
}

/** Delete one secret; false when it does not exist. */
async function deleteSecretIfPresent(secretId: string): Promise<boolean> {
  try {
    await sm.send(new DeleteSecretCommand({ SecretId: secretId, RecoveryWindowInDays: SECRET_RECOVERY_DAYS }));
    return true;
  } catch (err) {
    if ((err as Error)?.name !== 'ResourceNotFoundException') throw err;
    return false;
  }
}

/**
 * Schedule the bot token of a workspace for deletion. The secret of this
 * deployment goes first. The legacy account-wide name is deleted only when it
 * is this deployment's: its installation row recorded that name, or no scoped
 * secret existed and the workspace claim is absent or held by this deployment.
 * Otherwise another deployment may hold a live token under it (#1085). A legacy
 * secret left behind would stay readable through the token lookup fallback.
 */
async function deleteBotTokenSecrets(teamId: string, recordedSecret: unknown): Promise<void> {
  const deployment = deploymentId();
  if (deployment === undefined) {
    for (const secretId of slackBotTokenSecretIds(teamId)) {
      if (await deleteSecretIfPresent(secretId)) break;
    }
    return;
  }
  const [scopedId] = slackBotTokenSecretIds(teamId);
  const scopedDeleted = await deleteSecretIfPresent(scopedId);
  if (!legacyIntegrationSecretsEnabled()) return;
  const legacyId = `${SLACK_SECRET_PREFIX}${teamId}`;
  if (recordedSecret !== legacyId && !scopedDeleted) {
    const claim = await readClaim(sm, 'slack', teamId);
    if (claim !== null && claim.deployment !== deployment) return;
  }
  if (recordedSecret === legacyId || !scopedDeleted) await deleteSecretIfPresent(legacyId);
}

async function revokeInstallation(teamId: string): Promise<void> {
  const now = new Date().toISOString();

  // Mark the installation record as revoked FIRST. If this fails we must not
  // delete the bot token, or the DB will still show status=active while the
  // token is gone — every subsequent Slack call would then fail with "secret
  // not found." Let Slack retry the revocation event in that case.
  let recordedSecret: unknown;
  try {
    const updated = await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { team_id: teamId },
      UpdateExpression: 'SET #s = :revoked, updated_at = :now, revoked_at = :now',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':revoked': 'revoked', ':now': now },
      ReturnValues: 'ALL_OLD',
    }));
    recordedSecret = updated?.Attributes?.bot_token_secret_arn;
  } catch (err) {
    logger.error('Failed to mark Slack installation revoked — bot token left in place for retry', {
      team_id: teamId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  // Schedule the bot token secret for deletion. Failure here is recoverable
  // on retry (the DDB row is already revoked, so the next delivery just re-tries
  // this step).
  try {
    await deleteBotTokenSecrets(teamId, recordedSecret);
    logger.info('Slack installation revoked', { team_id: teamId });
  } catch (err) {
    logger.warn('Failed to delete Slack bot token secret', {
      team_id: teamId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  // Give the workspace up (#1085), so that any deployment can connect it again.
  // Best effort: a claim left behind is released with
  // `bgagent platform integrations release`, and must not fail the revocation.
  const deployment = deploymentId();
  if (deployment !== undefined) {
    try {
      const released = await releaseClaim(sm, 'slack', teamId, deployment);
      logger.info('Slack installation claim', { team_id: teamId, result: released });
    } catch (err) {
      logger.warn('Failed to release the Slack installation claim', {
        team_id: teamId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function jsonResponse(statusCode: number, body: Record<string, unknown>): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}
