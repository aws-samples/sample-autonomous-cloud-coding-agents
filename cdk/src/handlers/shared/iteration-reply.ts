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

/**
 * Pure renderer for the success reply to an ``@bgagent`` comment-iteration.
 * Its job is to tell an EDIT apart from a QUESTION so the reply doesn't claim an
 * update that never happened.
 *
 * Background: every ``@bgagent`` comment on a PR-bearing issue spawns a
 * ``coding/pr-iteration-v1`` task. When that task completes + builds, the
 * platform replied "✅ Updated — PR #N" UNCONDITIONALLY — even when the comment
 * was a QUESTION ("where is the login page?") and the agent made no commit. That
 * read as a false success: a "✅ Updated" with nothing updated and the question
 * unanswered.
 *
 * The agent now persists ``code_changed`` (did the branch HEAD advance?) and,
 * on a no-change run, ``answer_text`` (its reply to the question). This renderer
 * branches on that:
 *   - code changed (or unknown — back-compat) → "✅ Updated — PR #N." (as before)
 *   - no code changed                         → "💬 <answer>" (no false ✅)
 *
 * Pure + no I/O so both settle paths (the standalone fanout reply and the
 * orchestration reconciler) render identically and it is unit-testable.
 */

/**
 * Max chars of the agent's answer surfaced inline before truncation. Matches the
 * agent's own persist cap (``task_state.py`` stores ``answer_text[:2000]``) so the
 * renderer never silently drops chars the agent already bounded — the agent is the
 * single truncator. (``failureReason`` shares this cap for a long sanitized error.)
 */
const MAX_ANSWER_CHARS = 2000;

/**
 * Below this elapsed floor the ``working`` reply shows no "(N elapsed)"
 * clause — a freshly-acked task reads as a clean "🔄 Working…" and only grows
 * the liveness suffix once a run is genuinely long enough to look silent.
 */
const HEARTBEAT_ELAPSED_FLOOR_S = 90;

/** Max chars of the agent's latest-progress hint shown on the working line. */
const PROGRESS_NOTE_MAX = 80;

/**
 * Liveness suffix for the ``working`` state: a short italic line carrying
 * elapsed time (+ an optional sanitized progress note) so a long-running task
 * isn't a silent black box. Without it a slow run showed nothing at all between
 * the 👀 ack and the final ❌ — 22 minutes of silence in one observed run.
 * Returns '' for a just-started task (< {@link HEARTBEAT_ELAPSED_FLOOR_S})
 * so the first ack stays clean. Pure.
 */
function workingLivenessSuffix(
  elapsedS: number | null | undefined,
  progressNote: string | undefined,
): string {
  const e = dur(elapsedS);
  // Only show the clause once the run is long enough to read as "is it alive?".
  const showElapsed =
    typeof elapsedS === 'number' && Number.isFinite(elapsedS) && elapsedS >= HEARTBEAT_ELAPSED_FLOOR_S;
  const note = (progressNote ?? '').replace(/\s+/g, ' ').trim();
  const parts: string[] = [];
  if (showElapsed && e) parts.push(`${e} elapsed`);
  if (note) parts.push(truncate(note, PROGRESS_NOTE_MAX));
  return parts.length ? `_${parts.join(' · ')}_` : '';
}

/**
 * The maturing iteration reply. One threaded reply per
 * ``@bgagent`` comment that EDITS IN PLACE through these states instead of
 * posting ~5 separate top-level comments per round. Same idea as the live status
 * panel on a parent epic.
 *
 *  - ``on_it``    — posted synchronously at trigger time (kills the silence).
 *  - ``working``  — the agent opened/updated the PR (pr_created milestone).
 *  - ``updated``  — terminal success WITH a commit → the ✅ + cost + total.
 *  - ``answered`` — terminal success, NO commit (a question) → 💬 + the answer.
 *  - ``failed``   — terminal failure.
 */
export type IterationState = 'on_it' | 'working' | 'updated' | 'answered' | 'no_change' | 'failed';

export interface MaturingReplyInput {
  readonly state: IterationState;
  readonly prNumber?: number | null;
  /** Full PR URL — makes the "PR #N" reference a clickable link when present. */
  readonly prUrl?: string | null;
  /** Agent's answer (answered state). */
  readonly answerText?: string;
  /** This iteration's cost (USD) — shown on terminal states. */
  readonly costUsd?: number | null;
  /** Wall-clock seconds for this iteration — shown on terminal states. */
  readonly durationS?: number | null;
  /** Cumulative cost across ALL iterations on this PR/issue (incl. this one). */
  readonly runningTotalUsd?: number | null;
  /**
   * True when {@link runningTotalUsd} is known to be INCOMPLETE — the row cap was
   * hit or a read failed partway. Renders as "at least $X" so a short figure is
   * not presented as the settled total.
   */
  readonly runningTotalPartial?: boolean;
  /**
   * Captured deploy-preview screenshot PNG (our CloudFront URL). Embedded as a
   * clickable image thumbnail in the reply when present, NOT a standalone comment.
   */
  readonly screenshotUrl?: string | null;
  /**
   * Live deploy URL (the Vercel/preview site). When present, the embedded
   * screenshot links to it ({@link renderPreviewBlock}). MUST be markdown-escaped
   * by the caller (payload-derived).
   */
  readonly deployUrl?: string | null;
  /**
   * Why the run changed nothing on purpose (no_change state): a person denied
   * what it needed or a platform control blocked it (``TaskRecord.no_change_reason``).
   */
  readonly noChangeReason?: string | null;
  /** Sanitized failure reason (failed state). */
  readonly failureReason?: string;
  /**
   * Liveness heartbeat: seconds elapsed since the task started, shown on the
   * ``working`` state so a long run isn't a silent black box ("🔄 Working — 8m
   * elapsed…"). Only rendered when > a small floor (a just-started task shows
   * the plain "Working…" line). Distinct from ``durationS`` (a TERMINAL total).
   */
  readonly elapsedS?: number | null;
  /**
   * Short, sanitized latest-progress hint from the agent's most recent
   * milestone (e.g. "running build verification"). Optional; appended to the
   * working line when present. Caller MUST pre-sanitize (it's agent-derived).
   */
  readonly progressNote?: string;
}

/**
 * The deploy-preview block folded into a maturing reply: the captured screenshot
 * PNG embedded as an image, made CLICKABLE to the live deploy when the deploy URL
 * is known (the user picked the clickable-thumbnail UX over a bare text link).
 *  - both urls → ``[![preview](screenshot.png)](deploy)`` (image links to deploy)
 *  - screenshot only → ``![preview](screenshot.png)`` (plain embed, no link target)
 *  - no screenshot → '' (nothing to show)
 * ``screenshotUrl`` is our own CloudFront key (no parens) so it's safe as-is;
 * ``deployUrl`` is payload-derived, so callers MUST pass it already
 * markdown-escaped (see ``encodeMarkdownUrl``) to avoid a link-breakout. Pure.
 */
export function renderPreviewBlock(
  screenshotUrl: string | null | undefined,
  deployUrl?: string | null,
): string {
  if (!screenshotUrl) return '';
  return deployUrl
    ? `[![preview](${screenshotUrl})](${deployUrl})`
    : `![preview](${screenshotUrl})`;
}

/** Format a USD cost as "$X.XX", or "" when unknown. */
function usd(n: number | null | undefined): string {
  return typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(2)}` : '';
}

/** Compact "Ns"/"Nm Ns" duration, or "" when unknown. */
function dur(s: number | null | undefined): string {
  if (typeof s !== 'number' || !Number.isFinite(s) || s < 0) return '';
  // Round once, before the split: rounding the parts turns 119.6 into "1m 60s".
  const total = Math.round(s);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const rem = total % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

/**
 * Render the maturing iteration reply for a given {@link IterationState}. Pure.
 * The metadata line (cost · duration · running total) appears only on terminal
 * states and only for the fields that are known. The screenshot is a link, not
 * an embed, so the reply stays compact across many rounds.
 */
export function renderMaturingReply(input: MaturingReplyInput): string {
  const meta = terminalMetaLine(input);
  // Clickable image thumbnail (screenshot PNG → live deploy), on its own block.
  const previewBlock = renderPreviewBlock(input.screenshotUrl, input.deployUrl);

  const prRef = prReference(input.prNumber, input.prUrl);
  switch (input.state) {
    case 'on_it':
      return '👀 On it — reading the PR…';
    case 'working': {
      // Liveness: base "Working" line + an optional "(Nm elapsed[ · note])"
      // suffix so a long run shows it's alive, not stuck. The elapsed clause is
      // omitted for a freshly-started task (< HEARTBEAT_ELAPSED_FLOOR_S) so the
      // first ack reads clean.
      const base = prRef ? `🔄 Working — updating ${prRef}…` : '🔄 Working…';
      const live = workingLivenessSuffix(input.elapsedS, input.progressNote);
      return live ? `${base}\n${live}` : base;
    }
    case 'updated': {
      const head = prRef ? `✅ Updated — ${prRef}.` : '✅ Updated.';
      // headline + metadata, then the embedded preview thumbnail on its own line.
      const lines = [meta ? `${head}\n${meta}` : head];
      if (previewBlock) lines.push(previewBlock);
      return lines.join('\n\n');
    }
    case 'answered': {
      const answer = (input.answerText ?? '').trim();
      const head = answer
        ? `💬 ${truncate(answer, MAX_ANSWER_CHARS)}`
        : '💬 No code change was needed — nothing to update on this PR.';
      return meta ? `${head}\n${meta}` : head;
    }
    case 'no_change': {
      // Same words as the top-level comment (renderLinearFinalStatusComment): the
      // header says "No change made", the reason names who or what stopped it.
      const head = prRef ? `➖ No change made — ${prRef}.` : '➖ No change made.';
      const reason = (input.noChangeReason ?? '').trim().replace(/^No change made:\s*/, '');
      const lines = [meta ? `${head}\n${meta}` : head];
      if (reason) lines.push(truncate(reason, MAX_ANSWER_CHARS));
      return lines.join('\n\n');
    }
    case 'failed': {
      const reason = (input.failureReason ?? '').trim();
      const head = reason ? `❌ ${truncate(reason, MAX_ANSWER_CHARS)}` : '❌ The iteration failed.';
      return meta ? `${head}\n${meta}` : head;
    }
  }
}

/** A clickable "[PR #N](url)" when the url is known, else plain "PR #N", else "". */
function prReference(prNumber: number | null | undefined, prUrl: string | null | undefined): string {
  if (prNumber == null) return '';
  return prUrl ? `[PR #${prNumber}](${prUrl})` : `PR #${prNumber}`;
}

/** "cost: $X · 2m 3s · total this PR: $Y" — only the known parts. */
function terminalMetaLine(input: MaturingReplyInput): string {
  const parts: string[] = [];
  const c = usd(input.costUsd);
  if (c) parts.push(c);
  const d = dur(input.durationS);
  if (d) parts.push(d);
  const t = usd(input.runningTotalUsd);
  // Say "at least" when the sum is known to be short. The total is assembled from
  // a paginated query plus a per-task read, either of which can be capped or fail,
  // and a figure that is quietly lower than the truth is worse than an obviously
  // approximate one — someone reconciling spend would have no reason to doubt it.
  if (t) parts.push(`total this PR: ${input.runningTotalPartial ? `at least ${t}` : t}`);
  return parts.length ? `_${parts.join(' · ')}_` : '';
}

export interface IterationReplyInput {
  /**
   * Did the iteration advance the PR branch (a real commit landed)?
   *  - ``true``      → a normal edit; render the "✅ Updated" success.
   *  - ``false``     → a no-op iteration (a question / nothing to change).
   *  - ``undefined`` → unknown (pre-fix task, non-PR workflow, or the agent
   *                    couldn't read the baseline). Treated as ``true`` so
   *                    behaviour is unchanged for anything that doesn't opt in.
   */
  readonly codeChanged?: boolean;
  /** The PR number, when resolvable (only used on the changed path). */
  readonly prNumber?: number | null;
  /** The agent's final answer text, surfaced on the no-change path. */
  readonly answerText?: string;
}

/**
 * Render the reply for a SUCCESSFUL (completed + build-passing) iteration.
 * (Failures are rendered by a separate failure-reply renderer that arrives with
 * the activation slice — this is only the success branch, which is where the
 * false-"✅ Updated" lived.)
 */
export function renderIterationSuccessReply(input: IterationReplyInput): string {
  const noChange = input.codeChanged === false;

  if (noChange) {
    const answer = (input.answerText ?? '').trim();
    if (answer) {
      return `💬 ${truncate(answer, MAX_ANSWER_CHARS)}`;
    }
    // No commit AND no captured answer — be honest that nothing changed rather
    // than claim an update. (Rare: the agent settled without a result text.)
    return '💬 No code change was needed — nothing to update on this PR.';
  }

  // Changed (or unknown → back-compat): the existing success ack.
  return typeof input.prNumber === 'number'
    ? `✅ Updated — PR #${input.prNumber}.`
    : '✅ Updated.';
}

/** True when this is a no-change iteration (drives the 👀→💬 reaction choice). */
export function isNoChangeIteration(codeChanged?: boolean): boolean {
  return codeChanged === false;
}

/**
 * Matches a preview block folded onto a matured reply, in either shape
 * {@link renderPreviewBlock} emits: a clickable thumbnail
 * ``[![preview](png)](deploy)`` or a plain embed ``![preview](png)``. Captures
 * the whole block so convergence re-attaches it verbatim (image + deploy link).
 */
const PREVIEW_BLOCK_RE = /\[?!\[preview\]\([^)\s]+\)(?:\]\([^)\s]+\))?/;

/**
 * Converge two independent writers of the same reply body: the deploy-preview
 * block and the terminal-settle are written by two INDEPENDENT async paths (the
 * screenshot webhook appends the ``![preview]`` block; the fanout/reconciler
 * terminal-settle re-renders the whole reply body) with no ordering guarantee.
 * Whichever runs last wins, so a terminal re-render would silently drop a preview
 * the webhook already appended — observed live, with the preview wiped ~14 seconds
 * after it landed. This makes the edit path CONVERGE rather than
 * overwrite: if ``currentBody`` already carries a ``[preview]`` block and the
 * freshly-rendered ``newBody`` does not, carry that exact block onto the new body
 * on its own line. Pure; idempotent (a no-op when newBody already has its own
 * preview or currentBody has none).
 */
export function preservePreviewSuffix(newBody: string, currentBody: string | null | undefined): string {
  if (typeof currentBody !== 'string') return newBody;
  if (newBody.includes('[preview]')) return newBody; // new render already carries one
  const block = currentBody.match(PREVIEW_BLOCK_RE)?.[0];
  if (!block) return newBody;
  return `${newBody}\n\n${block}`;
}

/**
 * Lead markers of a TERMINAL maturing-reply render — the states that mean "this
 * iteration is finished": ✅ updated, 💬 answered, ➖ no change, ❌ failed. Progress states
 * (👀 on_it, 🔄 working) are deliberately absent.
 *
 * Kept beside {@link renderMaturingReply} so the two stay in step: if a terminal
 * state's lead marker changes there, it must change here.
 */
const TERMINAL_REPLY_MARKERS: readonly string[] = ['✅', '💬', '➖', '❌'];

/**
 * Does this reply body already show a terminal outcome?
 *
 * Used to stop a LATE progress edit from overwriting a settled reply. Two writers
 * edit the same comment — the terminal settle and the (stream-driven, so possibly
 * delayed) progress milestone — and the body is the ground truth about which has
 * landed, unlike a task-record marker, which is written slightly before the render
 * it announces. Checking the body therefore closes the window between the two.
 *
 * Conservative by construction: only a known terminal lead marker counts, so an
 * unrecognised body is treated as NOT settled and progress still renders (a
 * missed progress edit is cosmetic; a reply frozen at "On it" is not).
 */
export function isTerminalMaturingReply(body: string | null | undefined): boolean {
  if (typeof body !== 'string') return false;
  const lead = body.trimStart();
  return TERMINAL_REPLY_MARKERS.some((marker) => lead.startsWith(marker));
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
