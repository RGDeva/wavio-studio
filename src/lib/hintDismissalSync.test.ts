import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import { answerCompanionHint, answerDismissHint, deriveCompanionHints } from './companionHint';
import {
  MAX_DISMISSED_HINTS, clearHintDismissals, dismissHint, dismissedHintIds, hintDismissals, isHintDismissed, subscribeHintDismissals,
} from './hintDismissalStore';
import { BOUNCE_INSIGHT_TYPE, FOLLOWUP_INSIGHT_TYPE, RETURN_DIGEST_TYPE, SETTLE_MS, deriveHint, recordEvent, type HintEvent } from './proactiveHints';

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
    expect(answerCompanionHint(events, request, now)).toEqual({ hints: [], dismissedInStudio: true });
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
    expect(deriveHint(events, { now, projects: [glass], dismissed: dismissedHintIds(), quiet: calm, hasRoute: realRoutes })).toBeNull();
    expect(answerDismissHint(events, { ...request, composerId: hint.id, at: hint.at }, now)).toEqual({ outcome: 'already' });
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
