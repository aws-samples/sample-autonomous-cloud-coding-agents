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
  isNoChangeIteration,
  isTerminalMaturingReply,
  preservePreviewSuffix,
  renderIterationSuccessReply,
  renderMaturingReply,
  renderPreviewBlock,
} from '../../../src/handlers/shared/iteration-reply';

describe('renderMaturingReply — the edit-in-place states', () => {
  test('on_it → instant ack (no metadata)', () => {
    expect(renderMaturingReply({ state: 'on_it' })).toBe('👀 On it — reading the PR…');
  });

  test('working → names the PR being updated', () => {
    expect(renderMaturingReply({ state: 'working', prNumber: 293 })).toBe('🔄 Working — updating PR #293…');
    expect(renderMaturingReply({ state: 'working' })).toBe('🔄 Working…');
  });

  describe('liveness heartbeat on the working state', () => {
    test('a fresh task (< 90s) shows the clean working line, no elapsed clause', () => {
      expect(renderMaturingReply({ state: 'working', prNumber: 7, elapsedS: 30 }))
        .toBe('🔄 Working — updating PR #7…');
    });

    test('a long-running task shows "Nm elapsed" so it is not a silent black box', () => {
      const r = renderMaturingReply({ state: 'working', prNumber: 7, elapsedS: 8 * 60 });
      expect(r).toContain('🔄 Working — updating PR #7…');
      expect(r).toContain('_8m elapsed_');
    });

    test('a sanitized progress note is appended after elapsed', () => {
      const r = renderMaturingReply({
        state: 'working', prNumber: 7, elapsedS: 5 * 60, progressNote: 'running build verification',
      });
      expect(r).toContain('_5m elapsed · running build verification_');
    });

    test('a progress note alone (no elapsed yet) still surfaces', () => {
      const r = renderMaturingReply({ state: 'working', elapsedS: 10, progressNote: 'cloning repo' });
      // elapsed below floor → omitted; note still shown
      expect(r).toContain('_cloning repo_');
      expect(r).not.toContain('elapsed');
    });

    test('progress note whitespace is collapsed + over-long notes truncated', () => {
      const r = renderMaturingReply({
        state: 'working', elapsedS: 200, progressNote: 'a'.repeat(200),
      });
      // suffix line stays bounded (note capped at 80 + ellipsis)
      const suffix = r.split('\n').pop()!;
      expect(suffix.length).toBeLessThan(120);
      expect(suffix.endsWith('…_')).toBe(true);
    });

    test('elapsed/note never appear on terminal states (working-only)', () => {
      const updated = renderMaturingReply({ state: 'updated', prNumber: 7, elapsedS: 600, progressNote: 'x' });
      expect(updated).not.toContain('elapsed');
      expect(updated).not.toContain('\nx');
    });
  });

  test('a PR url makes the reference a clickable markdown link', () => {
    const w = renderMaturingReply({ state: 'working', prNumber: 293, prUrl: 'https://gh/pull/293' });
    expect(w).toBe('🔄 Working — updating [PR #293](https://gh/pull/293)…');
    const u = renderMaturingReply({ state: 'updated', prNumber: 293, prUrl: 'https://gh/pull/293' });
    expect(u).toContain('✅ Updated — [PR #293](https://gh/pull/293).');
  });

  test('updated → ✅ + cost · duration · running total + clickable preview thumbnail', () => {
    const r = renderMaturingReply({
      state: 'updated',
      prNumber: 293,
      costUsd: 0.79,
      durationS: 309,
      runningTotalUsd: 2.04,
      screenshotUrl: 'https://cdn/x.png',
      deployUrl: 'https://app.vercel.app',
    });
    expect(r).toContain('✅ Updated — PR #293.');
    expect(r).toContain('$0.79');
    expect(r).toContain('5m 9s');
    expect(r).toContain('total this PR: $2.04');
    // Clickable image thumbnail: screenshot PNG embedded, linking to the deploy.
    expect(r).toContain('[![preview](https://cdn/x.png)](https://app.vercel.app)');
  });

  // The agent stores duration_s with one decimal. The last half second of a
  // minute belongs to the next minute: "60s" and "1m 60s" are not durations.
  test.each([
    [59.4, '59s'],
    [59.6, '1m'],
    [119.6, '2m'],
  ])('rounds a duration of %s seconds once, before splitting off the minutes: %s', (durationS, expected) => {
    expect(renderMaturingReply({ state: 'updated', prNumber: 7, durationS }))
      .toBe(`✅ Updated — PR #7.\n_${expected}_`);
  });

  test('a KNOWN-INCOMPLETE running total renders as "at least", not as the settled figure', () => {
    // The sum comes from a paginated query plus a per-task read, either of which can
    // be capped or fail. When it is short, saying so is the whole point: a number
    // quietly lower than the truth is worse than an obviously approximate one,
    // because nobody reconciling spend would think to doubt it.
    const r = renderMaturingReply({
      state: 'updated', prNumber: 293, costUsd: 0.79, runningTotalUsd: 2.04, runningTotalPartial: true,
    });
    expect(r).toContain('total this PR: at least $2.04');
  });

  test('a complete running total is NOT hedged', () => {
    const r = renderMaturingReply({
      state: 'updated', prNumber: 293, costUsd: 0.79, runningTotalUsd: 2.04,
    });
    expect(r).toContain('total this PR: $2.04');
    expect(r).not.toContain('at least');
  });

  test('updated with screenshot but NO deploy url → plain embedded image (no link target)', () => {
    const r = renderMaturingReply({ state: 'updated', prNumber: 7, screenshotUrl: 'https://cdn/y.png' });
    expect(r).toContain('![preview](https://cdn/y.png)');
    expect(r).not.toContain('[![preview]'); // not a link when no deploy url
  });

  test('updated with NO screenshot → no preview block at all', () => {
    const r = renderMaturingReply({ state: 'updated', prNumber: 7, costUsd: 0.1 });
    expect(r).not.toContain('preview');
    expect(r).toContain('✅ Updated — PR #7.');
  });

  test('answered → 💬 + the answer + cost (a question, no commit)', () => {
    const r = renderMaturingReply({ state: 'answered', answerText: 'The login page is at /login.html', costUsd: 0.24 });
    expect(r).toContain('💬 The login page is at /login.html');
    expect(r).toContain('$0.24');
    expect(r).not.toContain('Updated');
  });

  test('answered with no answer → honest no-change line', () => {
    expect(renderMaturingReply({ state: 'answered' })).toContain('No code change was needed');
  });

  test('failed → ❌ + sanitized reason', () => {
    expect(renderMaturingReply({ state: 'failed', failureReason: 'build failed: tsc error' }))
      .toContain('❌ build failed: tsc error');
  });

  test('terminal metadata line omits unknown parts gracefully', () => {
    // Only cost known → no duration, no total, no empty separators.
    const r = renderMaturingReply({ state: 'updated', prNumber: 1, costUsd: 0.5 });
    expect(r).toContain('$0.50');
    expect(r).not.toContain('total this PR');
    expect(r).not.toMatch(/·\s*·/); // no doubled separators
  });

  test('on_it / working never carry a metadata line', () => {
    expect(renderMaturingReply({ state: 'on_it', costUsd: 1 })).not.toContain('$');
    expect(renderMaturingReply({ state: 'working', costUsd: 1, prNumber: 2 })).not.toContain('$');
  });
});

describe('renderMaturingReply — a run that changed nothing on purpose', () => {
  test('says "No change made" with the reason, not the "No change made:" prefix twice', () => {
    expect(renderMaturingReply({
      state: 'no_change',
      noChangeReason: 'No change made: the approval to run `git push` was denied.',
      costUsd: 0.5,
    })).toBe('➖ No change made.\n_$0.50_\n\nthe approval to run `git push` was denied.');
  });

  test('names the PR an iteration left unchanged', () => {
    expect(renderMaturingReply({
      state: 'no_change', prNumber: 7, prUrl: 'https://x/pull/7', noChangeReason: 'A platform control blocked it.',
    })).toBe('➖ No change made — [PR #7](https://x/pull/7).\n\nA platform control blocked it.');
  });
});

describe('renderIterationSuccessReply — changed (a real edit)', () => {
  test('code changed + PR number → "✅ Updated — PR #N"', () => {
    expect(renderIterationSuccessReply({ codeChanged: true, prNumber: 290 }))
      .toBe('✅ Updated — PR #290.');
  });

  test('code changed + no PR number → "✅ Updated."', () => {
    expect(renderIterationSuccessReply({ codeChanged: true, prNumber: null }))
      .toBe('✅ Updated.');
  });

  test('codeChanged UNDEFINED (a caller that never sets it) → back-compat "✅ Updated — PR #N"', () => {
    // The whole point of the back-compat default: anything that doesn't opt in
    // behaves exactly as before.
    expect(renderIterationSuccessReply({ prNumber: 178 })).toBe('✅ Updated — PR #178.');
    expect(renderIterationSuccessReply({})).toBe('✅ Updated.');
  });

  test('an answer is IGNORED when code changed (the PR link is the signal)', () => {
    expect(renderIterationSuccessReply({ codeChanged: true, prNumber: 5, answerText: 'irrelevant' }))
      .toBe('✅ Updated — PR #5.');
  });
});

describe('renderIterationSuccessReply — no change (a question)', () => {
  test('no change + an answer → "💬 <answer>" (NOT a false ✅ Updated)', () => {
    const r = renderIterationSuccessReply({
      codeChanged: false,
      prNumber: 290,
      answerText: 'The login page is at /login.html, but it is not yet linked from the nav.',
    });
    expect(r).toBe('💬 The login page is at /login.html, but it is not yet linked from the nav.');
    expect(r).not.toContain('Updated');
    expect(r).not.toContain('290'); // a question reply must not imply a PR update
  });

  test('no change + NO answer → an honest "no change needed" (still not ✅ Updated)', () => {
    const r = renderIterationSuccessReply({ codeChanged: false, prNumber: 290 });
    expect(r).toContain('No code change');
    expect(r).not.toContain('✅');
  });

  test('a long answer is truncated with an ellipsis', () => {
    const long = 'x'.repeat(5000);
    const r = renderIterationSuccessReply({ codeChanged: false, answerText: long });
    // Cap is MAX_ANSWER_CHARS=2000 (aligned with the agent's persist cap so the
    // renderer never drops chars the agent already bounded); '💬 ' prefix + ellipsis.
    expect(r.length).toBeLessThanOrEqual(2003);
    expect(r.length).toBeGreaterThan(1700);
    expect(r.endsWith('…')).toBe(true);
  });

  test('whitespace-only answer falls back to the honest no-change line', () => {
    const r = renderIterationSuccessReply({ codeChanged: false, answerText: '   ' });
    expect(r).toContain('No code change');
  });
});

describe('isNoChangeIteration', () => {
  test('only false counts as no-change (undefined/true do not)', () => {
    expect(isNoChangeIteration(false)).toBe(true);
    expect(isNoChangeIteration(true)).toBe(false);
    expect(isNoChangeIteration(undefined)).toBe(false);
  });
});

describe('isTerminalMaturingReply — stop a late progress edit clobbering an outcome', () => {
  // Two independent writers edit one reply: the terminal settle, and the
  // stream-driven progress milestone. The milestone can be delivered AFTER the
  // settle — observed just two seconds behind it — and the body is the ground
  // truth about which has landed.
  test('every TERMINAL render is recognised as settled', () => {
    for (const state of ['updated', 'answered', 'no_change', 'failed'] as const) {
      const body = renderMaturingReply({
        state,
        prNumber: 42,
        ...(state === 'answered' ? { answerText: 'no change needed' } : {}),
        ...(state === 'no_change' ? { noChangeReason: 'No change made: denied.' } : {}),
      });
      expect(isTerminalMaturingReply(body)).toBe(true);
    }
  });

  test('PROGRESS renders are NOT settled, so progress still flows', () => {
    // If these came back true, a reply would freeze at "On it" forever.
    for (const state of ['on_it', 'working'] as const) {
      expect(isTerminalMaturingReply(renderMaturingReply({ state, prNumber: 42 }))).toBe(false);
    }
  });

  test('a settled body with a preview block appended is still settled', () => {
    // The screenshot webhook appends to the terminal body; that must not make it
    // look un-settled.
    const settled = renderMaturingReply({ state: 'updated', prNumber: 7 });
    expect(isTerminalMaturingReply(`${settled}\n\n[![preview](p.png)](https://d)`)).toBe(true);
  });

  test('an unknown or absent body is treated as NOT settled (fail open)', () => {
    // Conservative on purpose: a missed progress edit is cosmetic, a reply stuck
    // at "On it" is a black box.
    expect(isTerminalMaturingReply(undefined)).toBe(false);
    expect(isTerminalMaturingReply(null)).toBe(false);
    expect(isTerminalMaturingReply('')).toBe(false);
    expect(isTerminalMaturingReply('some other bot comment')).toBe(false);
  });

  test('leading whitespace does not hide a terminal marker', () => {
    expect(isTerminalMaturingReply('  \n✅ Updated — PR #1.')).toBe(true);
  });
});

describe('preservePreviewSuffix — converge the two async writers of one reply', () => {
  const PNG = 'https://cdn.example/screenshots/x.png';
  const DEPLOY = 'https://app.vercel.app';
  const BLOCK = `[![preview](${PNG})](${DEPLOY})`;

  test('carries an already-landed clickable thumbnail from current onto the new body', () => {
    // The screenshot webhook appended the block; this terminal re-render would
    // otherwise drop it. Convergence re-attaches the EXACT block on its own line.
    const current = `✅ Updated — [PR #5](u). _$0.1_\n\n${BLOCK}`;
    const newBody = '✅ Updated — [PR #5](u). _$0.2 · 35s · total this PR: $0.5_';
    expect(preservePreviewSuffix(newBody, current)).toBe(`${newBody}\n\n${BLOCK}`);
  });

  test('preserves a plain embed too (screenshot, no deploy link)', () => {
    const current = `✅ Updated.\n\n![preview](${PNG})`;
    const newBody = '✅ Updated — [PR #5](u). _$0.2_';
    expect(preservePreviewSuffix(newBody, current)).toBe(`${newBody}\n\n![preview](${PNG})`);
  });

  test('no-op when the new body already carries its own preview (settle-after-append)', () => {
    const current = `✅ Updated.\n\n${BLOCK}`;
    const newBody = `✅ Updated — [PR #5](u).\n\n${BLOCK}`;
    expect(preservePreviewSuffix(newBody, current)).toBe(newBody); // not doubled
  });

  test('no-op when current has no preview (the common no-deploy case)', () => {
    const current = '👀 On it — reading the PR…';
    const newBody = '✅ Updated — [PR #5](u). _$0.2_';
    expect(preservePreviewSuffix(newBody, current)).toBe(newBody);
  });

  test('null/undefined current → returns new body unchanged', () => {
    expect(preservePreviewSuffix('✅ Updated.', null)).toBe('✅ Updated.');
    expect(preservePreviewSuffix('✅ Updated.', undefined)).toBe('✅ Updated.');
  });

  test('idempotent across repeated settles', () => {
    const newBody = '✅ Updated — [PR #5](u). _$0.2_';
    const once = preservePreviewSuffix(newBody, `x\n\n${BLOCK}`);
    const twice = preservePreviewSuffix(once, once); // current now already has it
    expect(twice).toBe(once);
  });
});

describe('renderPreviewBlock — clickable thumbnail vs plain embed', () => {
  test('both urls → clickable image thumbnail', () => {
    expect(renderPreviewBlock('https://cdn/s.png', 'https://deploy')).toBe('[![preview](https://cdn/s.png)](https://deploy)');
  });
  test('screenshot only → plain embed', () => {
    expect(renderPreviewBlock('https://cdn/s.png')).toBe('![preview](https://cdn/s.png)');
    expect(renderPreviewBlock('https://cdn/s.png', null)).toBe('![preview](https://cdn/s.png)');
  });
  test('no screenshot → empty', () => {
    expect(renderPreviewBlock(null, 'https://deploy')).toBe('');
    expect(renderPreviewBlock(undefined)).toBe('');
  });
});
