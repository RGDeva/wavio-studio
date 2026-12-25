import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import { answerCompanionHint, answerDismissHint, deriveCompanionHints } from './companionHint';
import {
  COMPANION_NOTE_MS, MAX_DISMISSED_HINTS, clearCompanionDismissalNote, clearHintDismissals, companionDismissalNote, companionHintDismissals, desktopHides,
  dismissHint, dismissedHintIds, hintDismissalOrigins, hintDismissals, isHintDismissed, subscribeHintDismissals,
} from './hintDismissalStore';
import { hintEventTime } from './hintEventTime';
import { BOUNCE_INSIGHT_TYPE, EXPIRE_MS, FOLLOWUP_INSIGHT_TYPE, RETURN_DIGEST_TYPE, SETTLE_MS, deriveHint, recordEvent, type HintEvent } from './proactiveHints';

const realRoutes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
const glass = { id: 'p1', project_name: 'Glass Harbor' };
const calm = { busy: false, approvalPending: false, choicePending: false, inputHasText: false };
const T = 1_000_000;
const V5 = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v5.wav';
const followup = { type: FOLLOWUP_INSIGHT_TYPE, projectId: 'p1', filePath: V5, fileName: 'Glass Harbor Mix v5.wav', key: 'c1:bbbbbbbbbbbb',
  author: 'Maya', versionNumber: 4, noteSeconds: 72, loudnessDeltaLu: -7.96, truePeakDeltaDb: -7.9, caveats: [] };
const digest = { type: RETURN_DIGEST_TYPE, projectId: 'p1', total: 2, headline: 'Maya’s note at 1:12 is still open' };
// A bounce Studio measured as clipping, then the follow-up for the same render: the bounce hint goes first.
const clipping = { type: BOUNCE_INSIGHT_TYPE, projectId: 'p1', filePath: V5, fileName: 'Glass Harbor Mix v5.wav',
  integratedLufs: -8.1, truePeakDbtp: 0.4, clipping: { runs: 3, samples: 9 } };
const clippedBurst = () => feed([[{ type: 'bounce_detected', projectId: 'p1', filePath: V5, role: 'mix' }, T], [clipping, T + 500], [followup, T + 1000]]);
const feed = (payloads: [unknown, number][]): HintEvent[] => payloads.reduce<HintEvent[]>((rows, [payload, at]) => recordEvent(rows, payload, at), []);
const request = { projectId: 'p1', projectName: 'Glass Harbor' };

beforeEach(() => clearHintDismissals());

describe('the shared hint dismissal store', () => {
  it('records a dismissal once per event, tells listeners, and clears for a new account', () => {
    const listener = vi.fn();
    const stop = subscribeHintDismissals(listener);
    expect(dismissHint('digest:p1', 10)).toBe(true);
    const ids = dismissedHintIds();
    expect(ids.has('digest:p1')).toBe(true);
    // The same object until the next change, so React's useSyncExternalStore does not re-render forever.
    expect(dismissedHintIds()).toBe(ids);
    expect(dismissHint('digest:p1', 10)).toBe(false);
    expect(dismissHint('digest:p1', 5)).toBe(false);
    expect(isHintDismissed('digest:p1', 10)).toBe(true);
    expect(isHintDismissed('digest:p1', 11)).toBe(false);
    expect(dismissHint('digest:p1', 11)).toBe(true);
    expect(hintDismissals().get('digest:p1')).toBe(11);
    expect(listener).toHaveBeenCalledTimes(2);
    clearHintDismissals();
    expect(dismissedHintIds().size).toBe(0);
    expect(listener).toHaveBeenCalledTimes(3);
    stop();
    dismissHint('digest:p1', 12);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('refuses an empty id or a time that is not a number, and stays bounded', () => {
    expect(dismissHint('', 1)).toBe(false);
    expect(dismissHint('digest:p1', Number.NaN)).toBe(false);
    for (let i = 0; i <= MAX_DISMISSED_HINTS; i++) dismissHint(`bounce:/x/${i}.wav`, i);
    expect(hintDismissals().size).toBe(MAX_DISMISSED_HINTS);
    expect(hintDismissals().has('bounce:/x/0.wav')).toBe(false);
  });
});

describe('desktop dismissals reach the companion', () => {
  it('skips a hint the desktop composer dismissed, and offers the next one or none', () => {
    const events = clippedBurst();
    const now = T + 1000 + SETTLE_MS;
    const top = answerCompanionHint(events, request, now)!.hints[0];
    expect(top.id).toBe(`bounce:${V5}`);
    // The producer dismisses it in the desktop composer.
    dismissHint(top.id, top.at);
    const composer = deriveHint(events, { now, projects: [glass], dismissed: dismissedHintIds(), quiet: calm, hasRoute: realRoutes });
    const next = answerCompanionHint(events, request, now)!;
    expect(next.hints[0].id).toBe(composer!.id);
    expect(next.hints[0].event).toBe(FOLLOWUP_INSIGHT_TYPE);
    // And that one too: none left, and the answer says why.
    dismissHint(next.hints[0].id, next.hints[0].at);
    expect(answerCompanionHint(events, request, now)).toEqual({ hints: [], dismissedBy: 'desktop' });
  });

  it('says nothing about Studio dismissals when there simply is no hint', () => {
    expect(answerCompanionHint([], request, T)).toEqual({ hints: [] });
  });

  it('holds for the event it was made for: a later digest is a new hint for the companion, while the composer keeps its rule', () => {
    const first = feed([[digest, T]]);
    const shown = deriveCompanionHints(first, glass, T, realRoutes)[0];
    dismissHint(shown.id, shown.at);
    expect(answerCompanionHint(first, request, T + 1000)!.hints).toEqual([]);
    const later = recordEvent(first, digest, T + 120_000);
    expect(answerCompanionHint(later, request, T + 120_000)!.hints[0]).toMatchObject({ id: 'digest:p1', at: T + 120_000 });
    // The composer never repeats a dismissed id (proactiveHints.test.ts), and reads the same store that way.
    expect(deriveHint(later, { now: T + 120_000, projects: [glass], dismissed: dismissedHintIds(), quiet: calm, hasRoute: realRoutes })).toBeNull();
  });
});

describe('the companion dismisses on the desktop (the window side of dismiss_hint)', () => {
  const events = feed([[followup, T]]);
  const now = T + SETTLE_MS;
  const shown = () => deriveCompanionHints(events, glass, now, realRoutes)[0];

  it('records a live hint in the composer store, so the composer stops showing it', () => {
    const hint = shown();
    expect(deriveHint(events, { now, projects: [glass], dismissed: dismissedHintIds(), quiet: calm, hasRoute: realRoutes })?.id).toBe(hint.id);
    expect(answerDismissHint(events, { ...request, composerId: hint.id, at: hint.at }, now)).toEqual({ outcome: 'dismissed' });
    // Recorded as a companion dismissal: not in the composer's id-only set, but held for that event.
    expect(dismissedHintIds().has(hint.id)).toBe(false);
    expect(companionHintDismissals().get(hint.id)).toBe(hint.at);
    expect(deriveHint(events, { now, projects: [glass], dismissed: dismissedHintIds(), dismissedAt: companionHintDismissals(), quiet: calm, hasRoute: realRoutes })).toBeNull();
    expect(answerDismissHint(events, { ...request, composerId: hint.id, at: hint.at }, now)).toEqual({ outcome: 'already', by: 'companion' });
    // The composer's quiet note names the project and keeps the hint text for its tooltip.
    expect(companionDismissalNote()).toEqual({ projectName: 'Glass Harbor', text: hint.text, when: now });
  });

  it('records nothing for a hint that is not offered: expired, another event time, another project, or no events', () => {
    const hint = shown();
    expect(answerDismissHint(events, { ...request, composerId: hint.id, at: hint.at }, T + 11 * 60_000)).toEqual({ outcome: 'gone' });
    expect(answerDismissHint(events, { ...request, composerId: hint.id, at: hint.at + 1 }, now)).toEqual({ outcome: 'gone' });
    expect(answerDismissHint(events, { projectId: 'p2', projectName: 'Night Drive', composerId: hint.id, at: hint.at }, now)).toEqual({ outcome: 'gone' });
    expect(answerDismissHint([], { ...request, composerId: hint.id, at: hint.at }, now)).toEqual({ outcome: 'gone' });
    expect(hintDismissals().size).toBe(0);
  });

  it('can dismiss a hint below the top one, which the companion may show after its own dismissals', () => {
    const both = clippedBurst();
    const at = T + 1000 + SETTLE_MS;
    const [, second] = deriveCompanionHints(both, glass, at, realRoutes, 2);
    expect(second.event).toBe(FOLLOWUP_INSIGHT_TYPE);
    expect(answerDismissHint(both, { ...request, composerId: second.id, at: second.at }, at)).toEqual({ outcome: 'dismissed' });
  });

  it('answers null to a malformed request and records nothing', () => {
    const record = vi.fn(() => true);
    for (const bad of [null, {}, { ...request }, { ...request, composerId: '', at: T }, { ...request, composerId: 'x', at: '1' },
      { ...request, composerId: 'x', at: 1.5 }, { projectId: 'p1', composerId: 'x', at: T }]) {
      expect(answerDismissHint(events, bad as never, now, record)).toBeNull();
    }
    expect(record).not.toHaveBeenCalled();
  });
});

const desktopHint = (events: HintEvent[], now: number) => deriveHint(events, { now, projects: [glass], dismissed: dismissedHintIds(),
  dismissedAt: companionHintDismissals(), quiet: calm, hasRoute: realRoutes });
const clean = { type: BOUNCE_INSIGHT_TYPE, projectId: 'p1', filePath: V5, fileName: 'Glass Harbor Mix v5.wav', integratedLufs: -14, truePeakDbtp: -1.5 };

describe('slice 29 audit M1: a companion dismissal holds for the event it covered, on the desktop too', () => {
  it('never hides a clipping re-bounce of the same file that came after it, and the reply nudge waits behind it', () => {
    let events = feed([[{ type: 'bounce_detected', projectId: 'p1', filePath: V5, role: 'mix' }, T], [clean, T + 500]]);
    const now1 = T + 500 + SETTLE_MS;
    const first = deriveCompanionHints(events, glass, now1, realRoutes)[0];
    expect(first.id).toBe(`bounce:${V5}`);
    expect(answerDismissHint(events, { ...request, composerId: first.id, at: first.at }, now1)).toEqual({ outcome: 'dismissed' });
    expect(desktopHint(events, now1)).toBeNull();
    // Two minutes later the producer re-bounces v5 over the same file name; now it clips, and Maya's follow-up arrives.
    const T2 = T + 120_000;
    events = [[{ type: 'bounce_detected', projectId: 'p1', filePath: V5, role: 'mix' }, T2], [clipping, T2 + 500], [followup, T2 + 1000]]
      .reduce<HintEvent[]>((rows, [payload, at]) => recordEvent(rows, payload, at as number), events);
    const now2 = T2 + 1000 + SETTLE_MS;
    expect(desktopHint(events, now2)?.id).toBe(`bounce:${V5}`);
    expect(desktopHint(events, now2)?.text).toMatch(/^New bounce in Glass Harbor: Glass Harbor Mix v5\.wav/);
    expect(answerCompanionHint(events, request, now2)!.hints[0].id).toBe(`bounce:${V5}`);
  });

  it('lets the next return digest through on the desktop after a companion-dismissed digest', () => {
    const first = feed([[digest, T]]);
    const shown = deriveCompanionHints(first, glass, T, realRoutes)[0];
    expect(answerDismissHint(first, { ...request, composerId: shown.id, at: shown.at }, T)).toEqual({ outcome: 'dismissed' });
    expect(desktopHint(first, T + 1000)).toBeNull();
    const later = recordEvent(first, digest, T + 120_000);
    expect(desktopHint(later, T + 120_000)?.id).toBe('digest:p1');
  });

  it('keeps the composer rule for its own clicks: a desktop dismissal still silences that id for the session', () => {
    const first = feed([[digest, T]]);
    dismissHint('digest:p1', T);
    expect(desktopHint(recordEvent(first, digest, T + 120_000), T + 120_000)).toBeNull();
  });

  it('drops companion dismissals once their event can no longer be offered', () => {
    dismissHint('digest:p1', T, 'companion', undefined, T);
    expect(companionHintDismissals().has('digest:p1')).toBe(true);
    dismissHint('digest:p2', T + EXPIRE_MS + 1, 'companion', undefined, T + EXPIRE_MS + 1);
    expect(companionHintDismissals().has('digest:p1')).toBe(false);
    expect(companionHintDismissals().has('digest:p2')).toBe(true);
  });

  it('reads origins per event and tells whether the desktop already hides a hint', () => {
    dismissHint('digest:p1', T, 'companion', undefined, T);
    expect(hintDismissalOrigins('digest:p1', T)).toEqual(['companion']);
    expect(hintDismissalOrigins('digest:p1', T + 1)).toEqual([]);
    expect(desktopHides('digest:p1', T)).toBe('companion');
    expect(desktopHides('digest:p1', T + 1)).toBeNull();
    dismissHint('digest:p1', 5);
    expect(desktopHides('digest:p1', T + 1)).toBe('desktop');
    expect(hintDismissalOrigins('digest:p1', 5)).toEqual(['desktop', 'companion']);
    expect(isHintDismissed('digest:p1', T)).toBe(true);
  });
});

describe('slice 29 audit I1: already dismissed when the desktop already hides that id', () => {
  it('answers already, by the desktop, for a later event whose id the desktop dismissed earlier, and records nothing', () => {
    const first = feed([[digest, T]]);
    dismissHint('digest:p1', T);
    const later = recordEvent(first, digest, T + 120_000);
    const shown = answerCompanionHint(later, request, T + 120_000)!.hints[0];
    expect(shown).toMatchObject({ id: 'digest:p1', at: T + 120_000 });
    const record = vi.fn(() => true);
    expect(answerDismissHint(later, { ...request, composerId: shown.id, at: shown.at }, T + 120_000, record)).toEqual({ outcome: 'already', by: 'desktop' });
    expect(record).not.toHaveBeenCalled();
  });
});

describe('slice 29 audit L2: the no-hint answer says where the hints were dismissed', () => {
  it('companion, desktop or both', () => {
    const events = clippedBurst();
    const now = T + 1000 + SETTLE_MS;
    const [bounce, follow] = deriveCompanionHints(events, glass, now, realRoutes, 2);
    expect(answerDismissHint(events, { ...request, composerId: bounce.id, at: bounce.at }, now)).toEqual({ outcome: 'dismissed' });
    expect(answerDismissHint(events, { ...request, composerId: follow.id, at: follow.at }, now)).toEqual({ outcome: 'dismissed' });
    expect(answerCompanionHint(events, request, now)).toEqual({ hints: [], dismissedBy: 'companion' });
    clearHintDismissals();
    dismissHint(bounce.id, bounce.at);
    expect(answerDismissHint(events, { ...request, composerId: follow.id, at: follow.at }, now)).toEqual({ outcome: 'dismissed' });
    expect(answerCompanionHint(events, request, now)).toEqual({ hints: [], dismissedBy: 'both' });
  });
});

describe('the composer note for a companion dismissal', () => {
  it('is cleared by its own x or a new account, and only for the note it was shown for', () => {
    const listener = vi.fn();
    const stop = subscribeHintDismissals(listener);
    dismissHint('digest:p1', T, 'companion', { projectName: 'Glass Harbor', text: 'Back to Glass Harbor?' }, T);
    const note = companionDismissalNote()!;
    expect(note.when).toBe(T);
    clearCompanionDismissalNote(T - 1);
    expect(companionDismissalNote()).toBe(note);
    clearCompanionDismissalNote(T);
    expect(companionDismissalNote()).toBeNull();
    dismissHint('digest:p1', T + 1, 'companion', { projectName: 'Glass Harbor', text: 'x' }, T + 1);
    clearHintDismissals();
    expect(companionDismissalNote()).toBeNull();
    expect(COMPANION_NOTE_MS).toBeGreaterThan(0);
    stop();
    expect(listener).toHaveBeenCalledTimes(4);
  });
});

describe('one receipt time per event for both window listeners (hintEventTime.ts)', () => {
  it('gives the same event the same time within a second, and a new time after or for other content', () => {
    const payload = { type: RETURN_DIGEST_TYPE, projectId: 'p9', total: 1, headline: 'x' };
    expect(hintEventTime(payload, 50_000)).toBe(50_000);
    expect(hintEventTime({ ...payload }, 50_001)).toBe(50_000);
    expect(hintEventTime({ ...payload, total: 2 }, 50_002)).toBe(50_002);
    expect(hintEventTime(payload, 51_500)).toBe(51_500);
  });

  it('lets a companion dismissal cover the composer copy of the event even when the two copies arrive a millisecond apart', () => {
    // The companion's listener records first (registered at startup), the composer a millisecond later.
    const payload = { ...followup, projectId: 'p1' };
    const companionCopy = recordEvent([], payload, hintEventTime(payload, 70_000));
    const composerCopy = recordEvent([], payload, hintEventTime(payload, 70_001));
    const now = 70_001 + SETTLE_MS;
    const hint = deriveCompanionHints(companionCopy, glass, now, realRoutes)[0];
    expect(answerDismissHint(companionCopy, { ...request, composerId: hint.id, at: hint.at }, now)).toEqual({ outcome: 'dismissed' });
    expect(desktopHint(composerCopy, now)).toBeNull();
    // Stamped separately, the composer's copy would be a later event and the dismissal would not cover it.
    expect(desktopHint(recordEvent([], payload, 70_001), now)?.id).toBe(hint.id);
  });
});
