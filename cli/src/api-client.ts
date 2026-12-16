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

import { getAuthToken } from './auth';
import { loadConfig } from './config';
import { debug, isVerbose, redactedJson } from './debug';
import { ApiError, CliError } from './errors';
import {
  ApiKeyDetail,
  ApprovalRequest,
  ApprovalResponse,
  ApprovalScope,
  CancelTaskResponse,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateTaskRequest,
  CreateTaskResponse,
  CreateWebhookRequest,
  CreateWebhookResponse,
  DenyRequest,
  DenyResponse,
  ErrorResponse,
  GetPendingResponse,
  GetPoliciesResponse,
  JiraLinkResponse,
  LinearLinkResponse,
  LinearRemoveWorkspaceResponse,
  NudgeRequest,
  NudgeResponse,
  RegistryListEntry,
  RegistryPublishRequest,
  RegistryRecordResponse,
  RegistryResolveResponse,
  RegistryShowResponse,
  SlackLinkResponse,
  PaginatedResponse,
  PersonalBudgetStatus,
  ReplayBundle,
  Scoreboard,
  ScoreboardRange,
  SuccessResponse,
  TaskDetail,
  TaskEvent,
  TaskSummary,
  TraceUrlResponse,
  WebhookDetail,
} from './types';

/** Bound forward pagination for watch catch-up and events --all. */
export const MAX_EVENT_PAGES = 100;

/** How many of the newest events ``getStatusSnapshot`` reads for ``bgagent status``. */
const STATUS_SNAPSHOT_EVENT_LIMIT = 20;

/** Options for constructing an {@link ApiClient}. */
export interface ApiClientOptions {
  /**
   * Platform API key to authenticate with instead of a Cognito session.
   * When set (or when `BGAGENT_API_KEY` is in the environment), requests carry
   * the `X-API-Key` header and no `bgagent login` is required. Only the
   * endpoints the key is scoped for will succeed (Phase 1: `webhooks:manage`).
   */
  readonly apiKey?: string;
}

/** HTTP client for the Background Agent REST API. */
export class ApiClient {
  private baseUrl: string | undefined;

  private registryBaseUrl: string | undefined;

  private readonly apiKey: string | undefined;

  constructor(options: ApiClientOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.BGAGENT_API_KEY ?? undefined;
  }

  private getBaseUrl(): string {
    if (!this.baseUrl) {
      const config = loadConfig();
      // ApiUrl from the stack output already includes the stage name (e.g. /v1/)
      this.baseUrl = config.api_url.replace(/\/+$/, '');
    }
    return this.baseUrl;
  }

  /** Base URL for the agent asset registry API (#246). It is a SEPARATE API
   *  Gateway from the main one (RegistryApiUrl stack output), so it has its own
   *  config field. Throws a clear error if the config predates the registry. */
  private getRegistryBaseUrl(): string {
    if (!this.registryBaseUrl) {
      const config = loadConfig();
      if (!config.registry_api_url) {
        throw new Error(
          'registry_api_url is not set in your bgagent config. If the stack deploys the Agent Registry, '
          + 'run `bgagent configure --stack-name <stack>` (or add registry_api_url from its RegistryApiUrl output); '
          + 'otherwise run `bgagent setup` and enable AWS Agent Registry (feature \'agentRegistry\').',
        );
      }
      this.registryBaseUrl = config.registry_api_url.replace(/\/+$/, '');
    }
    return this.registryBaseUrl;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal,
    baseUrl?: string,
  ): Promise<T> {
    // API-key mode skips Cognito entirely: no cached token, no refresh.
    const authHeaders: Record<string, string> = this.apiKey
      ? { 'X-API-Key': this.apiKey }
      : { Authorization: await getAuthToken() };
    const url = `${baseUrl ?? this.getBaseUrl()}${path}`;

    debug(`${method} ${url}`);
    // Redaction + stringification are gated on isVerbose() so they don't
    // run on every request when verbose is off (watch polls hot).
    if (body && isVerbose()) {
      debug(`Request body: ${redactedJson(body)}`);
    }

    const res = await fetch(url, {
      method,
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });

    debug(`Response: ${res.status} ${res.statusText}`);

    let json: unknown;
    let jsonParseOk = true;
    try {
      json = await res.json();
    } catch {
      jsonParseOk = false;
    }

    if (jsonParseOk && isVerbose()) {
      // Redact secret-bearing fields (e.g. the one-time webhook `secret`) —
      // verbose output ends up in scrollback / CI logs.
      debug(`Response body: ${redactedJson(json)}`);
    }

    if (!res.ok) {
      // Keep HTTP-status-carrying errors as ``ApiError`` regardless of
      // body shape so callers (e.g. the watch retry loop) can classify
      // 4xx-vs-5xx reliably. A WAF / CloudFront / API-GW edge page is
      // still a deterministic 4xx from the caller's perspective —
      // retrying it would be futile.
      if (jsonParseOk && (json as ErrorResponse).error) {
        const err = json as ErrorResponse;
        let message = `${err.error.message} (${err.error.code})`;
        if (res.status === 401) {
          message += '\nHint: Run `bgagent login` to re-authenticate.';
        }
        throw new ApiError(res.status, err.error.code, message, err.error.request_id);
      }
      // Non-JSON or envelope-less error body — still an HTTP error, still
      // must carry the status so classification works. Code/request_id
      // are unavailable at this layer; surface ``HTTP_ERROR`` / empty.
      throw new ApiError(
        res.status,
        'HTTP_ERROR',
        `HTTP ${res.status}: ${res.statusText}${jsonParseOk ? '' : ' (non-JSON response)'}`,
        '',
      );
    }

    if (!jsonParseOk) {
      // 2xx with an unparseable body is a server contract violation —
      // neither transient (5xx) nor user-recoverable (4xx). Fail hard
      // with ``CliError`` so the retry loop does NOT treat it as
      // transient.
      throw new CliError(`HTTP ${res.status}: ${res.statusText} (non-JSON response)`);
    }

    return json as T;
  }

  /** POST /tasks — create a new task. */
  async createTask(req: CreateTaskRequest, idempotencyKey?: string): Promise<CreateTaskResponse> {
    const headers: Record<string, string> = {};
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    const res = await this.request<SuccessResponse<CreateTaskResponse>>('POST', '/tasks', req, headers);
    return res.data;
  }

  /** POST /tasks/{task_id}/confirm-uploads — confirm presigned uploads. */
  async confirmUploads(taskId: string): Promise<TaskDetail> {
    const res = await this.request<SuccessResponse<TaskDetail>>('POST', `/tasks/${encodeURIComponent(taskId)}/confirm-uploads`);
    return res.data;
  }

  /** GET /tasks — list tasks. */
  async listTasks(opts?: {
    status?: string;
    repo?: string;
    limit?: number;
    nextToken?: string;
  }): Promise<PaginatedResponse<TaskSummary>> {
    const params = new URLSearchParams();
    if (opts?.status) params.set('status', opts.status);
    if (opts?.repo) params.set('repo', opts.repo);
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.nextToken) params.set('next_token', opts.nextToken);

    const qs = params.toString();
    const path = `/tasks${qs ? `?${qs}` : ''}`;
    return this.request<PaginatedResponse<TaskSummary>>('GET', path);
  }

  /** GET /tasks?view=budget — read the authenticated caller's personal budget. */
  async getPersonalBudget(): Promise<PersonalBudgetStatus> {
    const res = await this.request<SuccessResponse<PersonalBudgetStatus>>(
      'GET',
      '/tasks?view=budget',
    );
    return res.data;
  }

  /**
   * GET /tasks?view=scoreboard — the authenticated caller's factory scoreboard: their finished
   * tasks of the range and of the period before it, or those of one repository when `repo` is given.
   */
  async getScoreboard(opts: { range: ScoreboardRange; repo?: string }): Promise<Scoreboard> {
    const params = new URLSearchParams({ view: 'scoreboard', range: opts.range });
    // An empty `repo` is sent too, for the API to refuse: left out, the answer would count every
    // repository where one was asked for (`--repo "$REPO"` with the variable unset).
    if (opts.repo !== undefined) params.set('repo', opts.repo);
    const res = await this.request<SuccessResponse<Scoreboard>>('GET', `/tasks?${params.toString()}`);
    return res.data;
  }

  /** GET /tasks/{task_id} — get task detail. */
  async getTask(taskId: string, opts?: { signal?: AbortSignal }): Promise<TaskDetail> {
    const res = await this.request<SuccessResponse<TaskDetail>>(
      'GET',
      `/tasks/${encodeURIComponent(taskId)}`,
      undefined,
      undefined,
      opts?.signal,
    );
    return res.data;
  }

  /** DELETE /tasks/{task_id} — cancel a task. */
  async cancelTask(taskId: string): Promise<CancelTaskResponse> {
    const res = await this.request<SuccessResponse<CancelTaskResponse>>('DELETE', `/tasks/${encodeURIComponent(taskId)}`);
    return res.data;
  }

  /**
   * POST /tasks/{task_id}/nudge — send a steering message to a running task (Phase 2).
   *
   * The server guardrail-screens and rate-limits the nudge before enqueuing it
   * for the agent to pick up at the next between-turns seam. Returns HTTP 202
   * with the generated `nudge_id` on success.
   */
  async nudgeTask(taskId: string, message: string): Promise<NudgeResponse> {
    const body: NudgeRequest = { message };
    const res = await this.request<SuccessResponse<NudgeResponse>>(
      'POST',
      `/tasks/${encodeURIComponent(taskId)}/nudge`,
      body,
    );
    return res.data;
  }

  /**
   * POST /tasks/{task_id}/approve — approve a pending Cedar HITL gate.
   *
   * `scope` defaults to `this_call` on the server when omitted;
   * callers pass it explicitly to extend the allowlist
   * (`tool_type_session`, `rule:<id>`, etc.). Returns 202 with the
   * decided timestamp + scope echoed back.
   */
  async approveTask(
    taskId: string,
    requestId: string,
    scope?: ApprovalScope,
  ): Promise<ApprovalResponse> {
    const body: ApprovalRequest = {
      request_id: requestId,
      decision: 'approve',
      ...(scope && { scope }),
    };
    const res = await this.request<SuccessResponse<ApprovalResponse>>(
      'POST',
      `/tasks/${encodeURIComponent(taskId)}/approve`,
      body,
    );
    return res.data;
  }

  /**
   * POST /tasks/{task_id}/deny — deny a pending Cedar HITL gate.
   *
   * `reason` is sanitized + truncated server-side before reaching the
   * agent. Returns 202.
   */
  async denyTask(
    taskId: string,
    requestId: string,
    reason?: string,
  ): Promise<DenyResponse> {
    const body: DenyRequest = {
      request_id: requestId,
      decision: 'deny',
      ...(reason && { reason }),
    };
    const res = await this.request<SuccessResponse<DenyResponse>>(
      'POST',
      `/tasks/${encodeURIComponent(taskId)}/deny`,
      body,
    );
    return res.data;
  }

  /** GET /pending — list pending approvals owned by the caller. */
  async listPending(): Promise<GetPendingResponse> {
    const res = await this.request<SuccessResponse<GetPendingResponse>>(
      'GET',
      '/pending',
    );
    return res.data;
  }

  /**
   * GET /repos/{repo_id}/policies — list Cedar rules for a repo.
   *
   * The server encodes the repo_id itself; this client URL-encodes the
   * path segment so callers can pass `owner/repo` as-is.
   */
  async listPolicies(repoId: string): Promise<GetPoliciesResponse> {
    const res = await this.request<SuccessResponse<GetPoliciesResponse>>(
      'GET',
      `/repos/${encodeURIComponent(repoId)}/policies`,
    );
    return res.data;
  }

  /**
   * GET /tasks/{task_id}/events — fetch one page of task events.
   *
   * Supports two alternative pagination cursors:
   *   - ``after`` — a ULID event_id. Server returns events with
   *     ``event_id > after``.
   *   - ``nextToken`` — an opaque DynamoDB pagination token for normal
   *     forward pagination.
   *
   * If both are passed, the server prefers ``after`` and logs a warning.
   * Prefer {@link catchUpEvents} when you want all events after a known
   * id drained across pagination (the watch loop uses this).
   */
  async getTaskEvents(taskId: string, opts?: {
    limit?: number;
    nextToken?: string;
    after?: string;
    /** Request newest-first ordering — mutually exclusive with ``after`` on the server. */
    desc?: boolean;
    /** Abort an in-flight request (SIGINT during ``bgagent watch``, etc.). */
    signal?: AbortSignal;
  }): Promise<PaginatedResponse<TaskEvent>> {
    const params = new URLSearchParams();
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.nextToken) params.set('next_token', opts.nextToken);
    if (opts?.after) params.set('after', opts.after);
    if (opts?.desc) params.set('desc', '1');

    const qs = params.toString();
    const path = `/tasks/${encodeURIComponent(taskId)}/events${qs ? `?${qs}` : ''}`;
    return this.request<PaginatedResponse<TaskEvent>>('GET', path, undefined, undefined, opts?.signal);
  }

  /**
   * Fetch the combined task + most-recent-events payload that backs the
   * deterministic ``bgagent status`` snapshot (design §5.2).
   *
   * Runs the ``GET /tasks/{id}`` and ``GET /tasks/{id}/events?desc=1&limit=N``
   * calls in parallel so the snapshot is a single round-trip in wall-clock
   * terms. The event page is intentionally small — the
   * formatter only needs the latest tool call, turn, milestone, and cost
   * update, which are always recent in a well-behaved event stream.
   *
   * @param taskId - the task to summarize.
   */
  async getStatusSnapshot(taskId: string): Promise<{ task: TaskDetail; recentEvents: TaskEvent[] }> {
    const [task, eventsPage] = await Promise.all([
      this.getTask(taskId),
      this.getTaskEvents(taskId, { limit: STATUS_SNAPSHOT_EVENT_LIMIT, desc: true }),
    ]);
    return { task, recentEvents: eventsPage.data };
  }

  /**
   * Fetch every event with ``event_id > afterEventId``, paginating through
   * the server's ``next_token`` internally.
   *
   * Paginates forward from a known event_id cursor. Returns events in
   * ascending order (oldest first), matching the server's
   * ``ScanIndexForward: true``.
   *
   * @param taskId - the task whose events to fetch.
   * @param afterEventId - the ULID cursor; events strictly greater than
   *   this id are returned.
   * @returns all events after the cursor, in chronological order.
   */
  async catchUpEvents(
    taskId: string,
    afterEventId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<TaskEvent[]> {
    const collected: TaskEvent[] = [];
    const signal = opts?.signal;
    // First page uses ``after``; subsequent pages use the opaque ``next_token``.
    // 100 is the largest page the server returns.
    let page = await this.getTaskEvents(taskId, { after: afterEventId, limit: 100, signal });
    collected.push(...page.data);
    let pagesRead = 1;
    while (page.pagination.has_more && page.pagination.next_token) {
      if (pagesRead >= MAX_EVENT_PAGES) {
        throw new Error(`Event catch-up exceeded ${MAX_EVENT_PAGES} pages for task ${taskId}`);
      }
      pagesRead++;
      page = await this.getTaskEvents(taskId, {
        nextToken: page.pagination.next_token,
        limit: 100,
        signal,
      });
      collected.push(...page.data);
    }
    return collected;
  }

  /**
   * GET /tasks/{task_id}/trace — get a presigned S3 URL for the
   * ``--trace`` trajectory dump (design §10.1).
   *
   * Returns a short-lived (15-minute) presigned URL the CLI can
   * stream directly from S3. The endpoint 404s with code
   * ``TRACE_NOT_AVAILABLE`` when the task did not run with
   * ``--trace`` or the upload has not yet completed.
   */
  async getTraceUrl(taskId: string): Promise<TraceUrlResponse> {
    const res = await this.request<SuccessResponse<TraceUrlResponse>>(
      'GET',
      `/tasks/${encodeURIComponent(taskId)}/trace`,
    );
    return res.data;
  }

  /** GET /tasks/{task_id}/replay — operator replay bundle (#515). */
  async getReplay(taskId: string): Promise<ReplayBundle> {
    const res = await this.request<SuccessResponse<ReplayBundle>>(
      'GET',
      `/tasks/${encodeURIComponent(taskId)}/replay`,
    );
    return res.data;
  }

  /** POST /webhooks — create a new webhook. */
  async createWebhook(req: CreateWebhookRequest): Promise<CreateWebhookResponse> {
    const res = await this.request<SuccessResponse<CreateWebhookResponse>>('POST', '/webhooks', req);
    return res.data;
  }

  /** GET /webhooks — list webhooks. */
  async listWebhooks(opts?: {
    includeRevoked?: boolean;
    limit?: number;
    nextToken?: string;
  }): Promise<PaginatedResponse<WebhookDetail>> {
    const params = new URLSearchParams();
    if (opts?.includeRevoked) params.set('include_revoked', 'true');
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.nextToken) params.set('next_token', opts.nextToken);

    const qs = params.toString();
    const path = `/webhooks${qs ? `?${qs}` : ''}`;
    return this.request<PaginatedResponse<WebhookDetail>>('GET', path);
  }

  /** DELETE /webhooks/{webhook_id} — revoke a webhook. */
  async revokeWebhook(webhookId: string): Promise<WebhookDetail> {
    const res = await this.request<SuccessResponse<WebhookDetail>>('DELETE', `/webhooks/${encodeURIComponent(webhookId)}`);
    return res.data;
  }

  /** POST /api-keys — mint a new platform API key (Cognito-authenticated). */
  async createApiKey(req: CreateApiKeyRequest): Promise<CreateApiKeyResponse> {
    const res = await this.request<SuccessResponse<CreateApiKeyResponse>>('POST', '/api-keys', req);
    return res.data;
  }

  /** GET /api-keys — list platform API keys. */
  async listApiKeys(opts?: {
    includeRevoked?: boolean;
    limit?: number;
    nextToken?: string;
  }): Promise<PaginatedResponse<ApiKeyDetail>> {
    const params = new URLSearchParams();
    if (opts?.includeRevoked) params.set('include_revoked', 'true');
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.nextToken) params.set('next_token', opts.nextToken);

    const qs = params.toString();
    const path = `/api-keys${qs ? `?${qs}` : ''}`;
    return this.request<PaginatedResponse<ApiKeyDetail>>('GET', path);
  }

  /** DELETE /api-keys/{key_id} — revoke a platform API key. */
  async revokeApiKey(keyId: string): Promise<ApiKeyDetail> {
    const res = await this.request<SuccessResponse<ApiKeyDetail>>('DELETE', `/api-keys/${encodeURIComponent(keyId)}`);
    return res.data;
  }

  /** POST /slack/link — link a Slack account using a verification code. */
  async slackLink(code: string): Promise<SlackLinkResponse> {
    const res = await this.request<SuccessResponse<SlackLinkResponse>>('POST', '/slack/link', { code });
    return res.data;
  }

  /** POST /linear/link — link a Linear account using a verification code.
   *
   * `dryRun: true` returns the identity attached to the code without
   * writing the mapping (preview-before-confirm UX). */
  async linearLink(code: string, opts: { dryRun?: boolean } = {}): Promise<LinearLinkResponse> {
    const body: Record<string, unknown> = { code };
    if (opts.dryRun) body.dry_run = true;
    const res = await this.request<SuccessResponse<LinearLinkResponse>>('POST', '/linear/link', body);
    return res.data;
  }

  /** DELETE /linear/workspaces/{slug} — deregister a Linear workspace.
   *
   * Server-side: revokes the registry row (or deletes it with `purge`) and
   * deletes the per-workspace OAuth secret. Admin-only, enforced by the
   * handler against the recorded installer identity. Project→repo mappings
   * are not touched (they carry no workspace id — remove by project id). */
  async linearRemoveWorkspace(
    slug: string,
    opts: { purge?: boolean } = {},
  ): Promise<LinearRemoveWorkspaceResponse> {
    const params = new URLSearchParams();
    if (opts.purge) params.set('purge', 'true');
    const qs = params.toString();
    const path = `/linear/workspaces/${encodeURIComponent(slug)}${qs ? `?${qs}` : ''}`;
    const res = await this.request<SuccessResponse<LinearRemoveWorkspaceResponse>>('DELETE', path);
    return res.data;
  }

  /** POST /jira/link — link a Jira account using a verification code.
   *
   * `dryRun: true` returns the identity attached to the code without
   * writing the mapping. Mirrors linearLink. */
  async jiraLink(code: string, opts: { dryRun?: boolean } = {}): Promise<JiraLinkResponse> {
    const body: Record<string, unknown> = { code };
    if (opts.dryRun) body.dry_run = true;
    const res = await this.request<SuccessResponse<JiraLinkResponse>>('POST', '/jira/link', body);
    return res.data;
  }

  // --- Agent asset registry (#246) ---

  // Registry (#246) commands target the SEPARATE registry API (its own API
  // Gateway); getRegistryBaseUrl() resolves registry_api_url from config.

  /** POST /registry/records — publish an asset record. */
  async registryPublish(req: RegistryPublishRequest): Promise<RegistryRecordResponse> {
    const res = await this.request<SuccessResponse<RegistryRecordResponse>>(
      'POST', '/registry/records', req, undefined, undefined, this.getRegistryBaseUrl(),
    );
    return res.data;
  }

  /** GET /registry/resolve?ref=… — resolve a pinned ref to a single asset. */
  async registryResolve(ref: string): Promise<RegistryResolveResponse> {
    const res = await this.request<SuccessResponse<RegistryResolveResponse>>(
      'GET',
      `/registry/resolve?ref=${encodeURIComponent(ref)}`,
      undefined, undefined, undefined, this.getRegistryBaseUrl(),
    );
    return res.data;
  }

  /** GET /registry/records — list assets (optionally filtered). */
  async registryList(opts?: { kind?: string; namespace?: string }): Promise<RegistryListEntry[]> {
    const params = new URLSearchParams();
    if (opts?.kind) params.set('kind', opts.kind);
    if (opts?.namespace) params.set('namespace', opts.namespace);
    const qs = params.toString();
    const res = await this.request<SuccessResponse<{ assets: RegistryListEntry[] }>>(
      'GET',
      `/registry/records${qs ? `?${qs}` : ''}`,
      undefined, undefined, undefined, this.getRegistryBaseUrl(),
    );
    return res.data.assets;
  }

  /** GET /registry/records/{kind}/{namespace}/{name} — show all versions. */
  async registryShow(
    kind: string,
    namespace: string,
    name: string,
  ): Promise<RegistryShowResponse> {
    const res = await this.request<SuccessResponse<RegistryShowResponse>>(
      'GET',
      `/registry/records/${encodeURIComponent(kind)}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
      undefined, undefined, undefined, this.getRegistryBaseUrl(),
    );
    return res.data;
  }
}
