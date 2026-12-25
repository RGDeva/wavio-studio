import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import {
  BOUNCE_INSIGHT_TYPE, EXPIRE_MS, FOLLOWUP_INSIGHT_TYPE, NOTE_INSIGHT_TYPE, RETURN_DIGEST_TYPE, SETTLE_MS, deriveHint, formatFollowupHint, nextReviewAt,
  recordEvent, replyCommand, routesExactly, type HintEvent, type HintQuiet,
} from './proactiveHints';

const calm: HintQuiet = { busy: false, approvalPending: false, choicePending: false, inputHasText: false };
const projects = [{ id: 'p1', project_name: 'Glass Harbor' }];
const realRoutes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
const T = 1_000_000;
const PATH = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v5.wav';

/** What electron/insights/followupHint.ts sends once note_followup measured the new bounce against the published file. */
const followup = (overrides: Record<string, unknown> = {}) => ({
  type: FOLLOWUP_INSIGHT_TYPE, projectId: 'p1', filePath: PATH, fileName: 'Glass Harbor Mix v5.wav', key: 'c1:bbbbbbbbbbbb',
  author: 'Maya', versionNumber: 4, noteSeconds: 72, loudnessDeltaLu: -7.96, truePeakDeltaDb: -7.9, caveats: [], ...overrides,
});
function feed(payloads: [unknown, number][]): HintEvent[] {
  return payloads.reduce<HintEvent[]>((rows, [payload, at]) => recordEvent(rows, payload, at), []);
}
function hint(events: HintEvent[], overrides: Partial<Parameters<typeof deriveHint>[1]> = {}) {
  return deriveHint(events, { now: T + SETTLE_MS, projects, dismissed: new Set(), quiet: calm, hasRoute: realRoutes, ...overrides });
}

describe('note follow-up hint', () => {
  it('says what was measured after the note and offers a reply draft', () => {
    const shown = hint(feed([[followup(), T]]));
    expect(shown).toMatchObject({
      id: 'followup:p1:c1:bbbbbbbbbbbb',
      projectId: 'p1',
      text: "Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?",
      command: "Draft a reply to Maya's note",
    });
    expect(shown?.reason).toMatch(/can\u2019t hear individual instruments and doesn\u2019t mark notes resolved/);
    expect(shown?.reason).not.toMatch(/\/Users\//);
  });

  it('Details routes to draft_note_reply exactly, for that author and no project', () => {
    expect(routesExactly(replyCommand('Maya'), 'draft_note_reply', { author: 'Maya' })).toBe(true);
    expect(matchAgentIntent(replyCommand('Maya'))).toEqual({ tool: 'draft_note_reply', fields: { author: 'Maya' } });
    expect(routesExactly(replyCommand('Maya Chen'), 'draft_note_reply', { author: 'Maya Chen' })).toBe(true);
  });

  it('gives no hint when the reply command would not route exactly to that author', () => {
    expect(hint(feed([[followup({ author: 'me' }), T]]))).toBeNull();
    expect(hint(feed([[followup(), T]]), { hasRoute: () => false })).toBeNull();
  });

  it('words louder, about the same, and true peak only when loudness is unavailable', () => {
    const base = { key: 'k', fileName: 'Mix v5.wav', author: 'Maya', versionNumber: 4, noteSeconds: 72, caveats: [] };
    expect(formatFollowupHint({ ...base, loudnessDeltaLu: 1.84, truePeakDeltaDb: 0 })).toBe("Mix v5.wav after Maya's note at 1:12: that section is 1.8 LU louder than v4. Draft a reply?");
    expect(formatFollowupHint({ ...base, loudnessDeltaLu: 0.3, truePeakDeltaDb: 0 })).toBe("Mix v5.wav after Maya's note at 1:12: that section is about as loud as v4 (within 0.5 LU). Draft a reply?");
    expect(formatFollowupHint({ ...base, loudnessDeltaLu: null, truePeakDeltaDb: -0.9 })).toBe("Mix v5.wav after Maya's note at 1:12: that section's true peak is 0.9 dB lower than v4. Draft a reply?");
  });

  it('names caveats briefly and never claims a resolution or an instrument', () => {
    const text = hint(feed([[followup({ caveats: ['format changed', 'mono and stereo'] }), T]]))?.text ?? '';
    expect(text).toBe("Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4 (format changed, mono and stereo). Draft a reply?");
    expect(text).not.toMatch(/resolved|fixed|vocal/i);
  });

  it('drops malformed events: unknown caveats, no measurement, a path for an author', () => {
    expect(feed([[followup({ caveats: ['vocal fixed'] }), T]])).toEqual([]);
    expect(feed([[followup({ loudnessDeltaLu: null, truePeakDeltaDb: null }), T]])).toEqual([]);
    expect(feed([[followup({ author: '/Users/sam' }), T]])).toEqual([]);
    expect(feed([[followup({ filePath: undefined }), T]])).toEqual([]);
  });

  it('a file name that arrives as a path is cut to the name', () => {
    expect(hint(feed([[followup({ fileName: PATH }), T]]))?.text).toMatch(/^Glass Harbor Mix v5\.wav after/);
  });

  it('gives no hint for a project the composer does not know', () => {
    expect(hint(feed([[followup({ projectId: 'p9' }), T]]))).toBeNull();
  });

  it('replaces the plain bounce hint for the same render, and dismissing it does not bring the bounce hint back', () => {
    const bounce = { type: 'bounce_detected', projectId: 'p1', filePath: PATH, role: 'mix' };
    const measured = { type: BOUNCE_INSIGHT_TYPE, projectId: 'p1', filePath: PATH, fileName: 'Glass Harbor Mix v5.wav', integratedLufs: -20, truePeakDbtp: -14, clipRuns: 0 };
    const before = feed([[bounce, T], [measured, T + 3000]]);
    expect(hint(before, { now: T + 4000 })?.id).toBe(`bounce:${PATH}`);
    const after = recordEvent(before, followup(), T + 9000);
    const shown = hint(after, { now: T + 9000 });
    expect(shown?.id).toBe('followup:p1:c1:bbbbbbbbbbbb');
    expect(hint(after, { now: T + 9000, dismissed: new Set([shown!.id]) })).toBeNull();
  });

  it('never hides a bounce hint whose measurement found a problem: the bounce goes first, the follow-up after it is dismissed', () => {
    const master = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Master.wav';
    const bounce = { type: 'bounce_detected', projectId: 'p1', filePath: master, role: 'master' };
    const delivery = { preset: 'distribution', checks: 9, fails: ['clipping (290 runs)', 'true peak (+0.4 dBTP, limit -1.0)'] };
    const measured = { type: BOUNCE_INSIGHT_TYPE, projectId: 'p1', filePath: master, fileName: 'Glass Harbor Master.wav', integratedLufs: -9.84, truePeakDbtp: 0.38, clipRuns: 312, delivery };
    const after = feed([[bounce, T], [measured, T + 3000], [followup({ filePath: master, fileName: 'Glass Harbor Master.wav', loudnessDeltaLu: 0.2 }), T + 9000]]);
    const shown = hint(after, { now: T + 9000 });
    expect(shown?.id).toBe(`bounce:${master}`);
    expect(shown?.text).toMatch(/true peak \+0\.4 dBTP \(over -1 dBTP\)\. Delivery \(distribution\): 2 of 9 checks fail/);
    // Once the producer dismissed (or answered) the bounce hint, the follow-up is offered.
    expect(hint(after, { now: T + 9000, dismissed: new Set([`bounce:${master}`]) })?.id).toBe('followup:p1:c1:bbbbbbbbbbbb');
    // Clipping alone, or a true peak over the ceiling alone, counts too.
    for (const problem of [{ clipRuns: 3, truePeakDbtp: -3 }, { clipRuns: 0, truePeakDbtp: -0.94 }]) {
      const events = feed([[bounce, T], [{ ...measured, delivery: undefined, ...problem }, T + 3000], [followup({ filePath: master }), T + 9000]]);
      expect(hint(events, { now: T + 9000 })?.id).toBe(`bounce:${master}`);
    }
    // A bounce not measured yet says nothing is fine, so it is not replaced either.
    expect(hint(feed([[bounce, T], [followup({ filePath: master }), T + 9000]]), { now: T + 9000 })?.id).toBe(`bounce:${master}`);
    // A clean measurement at exactly the ceiling (shown as -1.0) is replaced.
    const clean = feed([[bounce, T], [{ ...measured, delivery: undefined, clipRuns: 0, truePeakDbtp: -1.04 }, T + 3000], [followup({ filePath: master }), T + 9000]]);
    expect(hint(clean, { now: T + 9000 })?.id).toBe('followup:p1:c1:bbbbbbbbbbbb');
  });

  it('leaves the bounce hint of another render alone', () => {
    const other = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v6.wav';
    const events = feed([[{ type: 'bounce_detected', projectId: 'p1', filePath: other, role: 'mix' }, T], [followup(), T + 100]]);
    expect(hint(events, { now: T + 100 + SETTLE_MS, dismissed: new Set(['followup:p1:c1:bbbbbbbbbbbb']) })?.id).toBe(`bounce:${other}`);
  });

  it('ranks above the plain note hint and replaces an older digest, below nothing it should not', () => {
    const note = { type: NOTE_INSIGHT_TYPE, projectId: 'p1', key: 'n1', author: 'Maya', versionId: 'pv-4', versionNumber: 4, count: 1,
      notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }] };
    expect(hint(feed([[followup(), T - 1000], [note, T]]))?.id).toMatch(/^followup:/);
    const digest = { type: RETURN_DIGEST_TYPE, projectId: 'p1', total: 2, headline: 'Glass Harbor Master.wav, clipping (12 runs)' };
    expect(hint(feed([[digest, T - 1000], [followup(), T]]))?.id).toMatch(/^followup:/);
  });

  it('is offered on its own without a settle wait, and expires', () => {
    const events = feed([[followup(), T]]);
    expect(hint(events, { now: T })).not.toBeNull();
    expect(hint(events, { now: T + EXPIRE_MS + 1 })).toBeNull();
    expect(nextReviewAt(events, T)).toBe(T + EXPIRE_MS + 1);
  });

  it('stays quiet while the producer types or a command runs', () => {
    expect(hint(feed([[followup(), T]]), { quiet: { ...calm, inputHasText: true } })).toBeNull();
    expect(hint(feed([[followup(), T]]), { quiet: { ...calm, busy: true } })).toBeNull();
  });
});
