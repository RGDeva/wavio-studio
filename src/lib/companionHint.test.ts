import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import { answerCompanionHint, deriveCompanionHint, deriveCompanionHints, hintEventType } from './companionHint';
import { EXPIRE_MS, FOLLOWUP_INSIGHT_TYPE, NOTE_INSIGHT_TYPE, SETTLE_MS, deriveHint, recordEvent, type HintEvent } from './proactiveHints';

const realRoutes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
const glass = { id: 'p1', project_name: 'Glass Harbor' };
const T = 1_000_000;
const PATH = '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v5.wav';
const calm = { busy: false, approvalPending: false, choicePending: false, inputHasText: false };

const followup = (overrides: Record<string, unknown> = {}) => ({
  type: FOLLOWUP_INSIGHT_TYPE, projectId: 'p1', filePath: PATH, fileName: 'Glass Harbor Mix v5.wav', key: 'c1:bbbbbbbbbbbb',
  author: 'Maya', versionNumber: 4, noteSeconds: 72, loudnessDeltaLu: -7.96, truePeakDeltaDb: -7.9, caveats: [], ...overrides,
});
const bounce = (projectId: string, file: string) => ({ type: 'bounce_detected', projectId, filePath: `/Users/sam/Music/${file}`, role: 'mix' });
const note = { type: NOTE_INSIGHT_TYPE, projectId: 'p1', key: 'n1', author: 'Maya', versionId: 'v4', versionNumber: 4,
  notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }], count: 1 };
const feed = (payloads: [unknown, number][]): HintEvent[] => payloads.reduce<HintEvent[]>((rows, [payload, at]) => recordEvent(rows, payload, at), []);

describe('the companion reads the composer hint', () => {
  it('is exactly the hint the composer would show for that project, with the event it came from', () => {
    const events = feed([[followup(), T]]);
    const composer = deriveHint(events, { now: T + SETTLE_MS, projects: [glass], dismissed: new Set(), quiet: calm, hasRoute: realRoutes });
    const companion = deriveCompanionHint(events, glass, T + SETTLE_MS, realRoutes);
    expect(companion).toEqual({ id: composer!.id, event: FOLLOWUP_INSIGHT_TYPE, projectId: 'p1', text: composer!.text,
      command: "Draft a reply to Maya's note", reason: composer!.reason, at: T, expiresAt: T + EXPIRE_MS });
    expect(companion?.text).toBe("Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?");
  });

  it('reads only the asked project, so another project never hides or replaces its hint', () => {
    // A newer bounce in another project would be the composer's latest burst; the companion asks about Glass Harbor.
    const events = feed([[followup(), T], [bounce('p2', 'Night Drive Mix.wav'), T + 1000]]);
    expect(deriveCompanionHint(events, glass, T + 1000 + SETTLE_MS, realRoutes)?.event).toBe(FOLLOWUP_INSIGHT_TYPE);
    const other = deriveCompanionHint(events, { id: 'p2', project_name: 'Night Drive' }, T + 1000 + SETTLE_MS, realRoutes);
    expect(other).toMatchObject({ event: 'bounce_detected', projectId: 'p2', text: 'New bounce in Night Drive: Night Drive Mix.wav. Check it?', command: 'Check the latest mix' });
    expect(deriveCompanionHint(events, { id: 'p3', project_name: 'Quiet Room' }, T + 1000 + SETTLE_MS, realRoutes)).toBeNull();
  });

  it('is null with nothing to say, while a burst settles, and once the hint expired', () => {
    expect(deriveCompanionHint([], glass, T, realRoutes)).toBeNull();
    expect(deriveCompanionHint(feed([[bounce('p1', 'Glass Harbor Mix v6.wav'), T]]), glass, T + 100, realRoutes)).toBeNull();
    expect(deriveCompanionHint(feed([[followup(), T]]), glass, T + 11 * 60_000, realRoutes)).toBeNull();
  });

  it('sends a note hint with no command: its Play depends on a version only the composer adds', () => {
    const shown = deriveCompanionHint(feed([[note, T]]), glass, T + SETTLE_MS, realRoutes);
    expect(shown).toMatchObject({ event: NOTE_INSIGHT_TYPE, command: null });
    expect(shown?.text).toMatch(/^Maya left a note on Glass Harbor \(published v4\): 1:12/);
  });

  it('ignores composer dismissals and quiet state: the companion keeps its own', () => {
    const events = feed([[followup(), T]]);
    expect(deriveCompanionHint(events, glass, T + SETTLE_MS, realRoutes)).not.toBeNull();
  });

  it('names the event for every hint kind the composer builds, and nothing else', () => {
    expect(hintEventType('bounce:/x/a.wav')).toBe('bounce_detected');
    expect(hintEventType('stems:p1:Stems:k')).toBe('stem_insight');
    expect(hintEventType('samples:p1:92:A minor')).toBe('sample_insight');
    expect(hintEventType('takes:p1:lead vox:k')).toBe('take_insight');
    expect(hintEventType('notes:p1:n1')).toBe('note_insight');
    expect(hintEventType('digest:p1')).toBe('return_digest');
    expect(hintEventType('followup:p1:c1:bbb')).toBe('followup_insight');
    expect(hintEventType('version:p1:v5')).toBe('version_created');
    expect(hintEventType('missing:/x/a.als:Serum')).toBe('project_changed');
    expect(hintEventType('toString:x')).toBeNull();
    expect(hintEventType('other:x')).toBeNull();
  });

  it('answers main only for a request that names a project, with the composer matcher', () => {
    const events = feed([[followup(), T]]);
    expect(answerCompanionHint(events, { projectId: 'p1', projectName: 'Glass Harbor' }, T + SETTLE_MS)?.hints[0]?.command).toBe("Draft a reply to Maya's note");
    expect(answerCompanionHint(events, { projectId: 'p2', projectName: 'Night Drive' }, T + SETTLE_MS)).toEqual({ hints: [] });
    // A depth that is not a whole number of at least one reads as one; more than 21 is capped.
    expect(answerCompanionHint(events, { projectId: 'p1', projectName: 'Glass Harbor', depth: 'x' }, T + SETTLE_MS)?.hints).toHaveLength(1);
    expect(answerCompanionHint(events, null, T)).toBeNull();
    expect(answerCompanionHint(events, { projectId: '', projectName: 'x' }, T)).toBeNull();
    expect(answerCompanionHint(events, { projectId: 'p1' }, T)).toBeNull();
  });

  it('lists the hints in the order the composer would show them as each one is dismissed', () => {
    // A bounce Studio measured as clipping, then the follow-up for the same render.
    const clipping = { type: 'bounce_insight', projectId: 'p1', filePath: PATH, fileName: 'Glass Harbor Mix v5.wav',
      integratedLufs: -8.1, truePeakDbtp: 0.4, clipping: { runs: 3, samples: 9 } };
    const events = feed([[{ type: 'bounce_detected', projectId: 'p1', filePath: PATH, role: 'mix' }, T], [clipping, T + 500], [followup(), T + 1000]]);
    const now = T + 1000 + SETTLE_MS;
    const hints = deriveCompanionHints(events, glass, now, realRoutes, 5);
    const composerSequence: string[] = [];
    const dismissed = new Set<string>();
    for (;;) {
      const shown = deriveHint(events.filter(event => event.projectId === 'p1'), { now, projects: [glass], dismissed, quiet: calm, hasRoute: realRoutes });
      if (!shown) break;
      composerSequence.push(shown.id);
      dismissed.add(shown.id);
    }
    expect(hints.map(hint => hint.id)).toEqual(composerSequence);
    expect(hints[0].event).toBe('bounce_detected');
    // The follow-up waits behind the bounce hint with problems, and comes next once that is dismissed.
    expect(hints.map(hint => hint.event)).toEqual(['bounce_detected', FOLLOWUP_INSIGHT_TYPE]);
    expect(deriveCompanionHints(events, glass, now, realRoutes, 1)).toEqual([hints[0]]);
  });

  it('gives each hint the time of the event it came from, so a re-bounce over the same file is a later event', () => {
    const bounceAt = (at: number) => deriveCompanionHint(feed([[{ type: 'bounce_detected', projectId: 'p1', filePath: PATH, role: 'mix' }, at]]), glass, at + SETTLE_MS, realRoutes)!;
    const first = bounceAt(T);
    const later = bounceAt(T + 60 * 60_000);
    // Same composer id (the path), different event time: main hashes both, so the companion sees two hints.
    expect(later.id).toBe(first.id);
    expect([first.at, later.at]).toEqual([T, T + 60 * 60_000]);
    expect(later.expiresAt).toBe(T + 60 * 60_000 + EXPIRE_MS);
  });
});
