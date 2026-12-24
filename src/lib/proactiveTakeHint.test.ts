import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import {
  ALL_TAKES_COMMAND, EXPIRE_MS, SETTLE_MS, STEM_INSIGHT_TYPE, TAKE_INSIGHT_TYPE, deriveHint, formatTakeProblems, nextReviewAt, recordEvent, takesCommand,
  type HintEvent, type HintQuiet,
} from './proactiveHints';

const calm: HintQuiet = { busy: false, approvalPending: false, choicePending: false, inputHasText: false };
const projects = [{ id: 'p1', project_name: 'Glass Harbor' }];
const realRoutes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
const T = 1_000_000;

function feed(payloads: [unknown, number][]): HintEvent[] {
  return payloads.reduce<HintEvent[]>((rows, [payload, at]) => recordEvent(rows, payload, at), []);
}
function hint(events: HintEvent[], overrides: Partial<Parameters<typeof deriveHint>[1]> = {}) {
  return deriveHint(events, { now: T + SETTLE_MS, projects, dismissed: new Set(), quiet: calm, hasRoute: realRoutes, ...overrides });
}
/** What electron/takeReview/takeInsight.ts sends for new takes Take Review would flag. */
const takes = (overrides: Record<string, unknown> = {}) => ({
  type: TAKE_INSIGHT_TYPE, projectId: 'p1', source: 'Lead Vox', key: 'def456', measuredAt: 'x',
  takes: [{ name: 'Lead Vox take 5', problems: ['Clipped'] }], ...overrides,
});
const quiet = takes({ key: 'q1', takes: [{ name: 'Lead Vox take 6', problems: ['Too quiet'] }] });
const stems = { type: STEM_INSIGHT_TYPE, projectId: 'p1', folder: 'Stems', key: 'abc123', files: 4, checks: 8, fails: ['clipping (Drums.wav, 3 runs)'], warnings: [], unknown: 0 };
const bounce = { type: 'bounce_detected', filePath: '/Music/Glass Harbor/Bounces/Mix v3.wav', projectId: 'p1', role: 'mix' };

describe('proactive take hint', () => {
  it('names the project, the takes and the problem exactly as Take Review words it', () => {
    expect(hint(feed([[takes(), T]]))).toEqual({
      id: 'takes:p1:lead vox:def456',
      projectId: 'p1',
      text: 'New Lead Vox take in Glass Harbor: Clipped: Lead Vox take 5. Details?',
      command: 'Review the lead vox takes from the last session',
      reason: 'Studio measured this take on this computer once it stopped growing, the way Take Review does. Wavi measures level, clipping and noise, not performance.',
    });
    expect(hint(feed([[takes({ takes: [
      { name: 'Lead Vox take 5', problems: ['Clipped'] }, { name: 'Lead Vox take 6', problems: ['Too quiet', 'Inconsistent level'] },
    ] }), T]]))?.text).toBe('2 new Lead Vox takes in Glass Harbor: Clipped: Lead Vox take 5; Too quiet: Lead Vox take 6; Inconsistent level: Lead Vox take 6. Details?');
    expect(formatTakeProblems([{ name: 'Gtr DI 2', problems: ['Very short'] }, { name: 'Gtr DI 1', problems: ['Very short'] }])).toBe('Very short: Gtr DI 2, Gtr DI 1');
  });

  it('answering Details? runs review_takes on that source, or on every take when the name cannot be carried', () => {
    expect(matchAgentIntent(takesCommand('Lead Vox'))).toEqual({ tool: 'review_takes', fields: { source: 'lead vox', since: 'last session' } });
    const odd = hint(feed([[takes({ source: 'Vox (Room) - Dbl' }), T]]));
    expect(odd?.command).toBe(ALL_TAKES_COMMAND);
    expect(matchAgentIntent(ALL_TAKES_COMMAND)).toEqual({ tool: 'review_takes', fields: { since: 'last session' } });
  });

  it('ranks a clipped take above everything, and other take problems above a bounce but below stems', () => {
    const version = { type: 'version_created', projectId: 'p1' };
    const save = { type: 'project_changed', filePath: '/Music/Glass Harbor/Glass Harbor.als', projectId: 'p1', missingDependencies: ['Serum'] };
    const all = feed([[bounce, T - 3000], [stems, T - 2500], [version, T - 2000], [save, T - 1500], [takes(), T - 1000]]);
    expect(hint(all, { now: T + SETTLE_MS })?.id).toBe('takes:p1:lead vox:def456');
    // Dismissed, the rest come back in their usual order.
    expect(hint(all, { now: T + SETTLE_MS, dismissed: new Set(['takes:p1:lead vox:def456']) })?.id).toBe('stems:p1:Stems:abc123');
    expect(hint(feed([[stems, T - 2000], [quiet, T]]))?.id).toBe('stems:p1:Stems:abc123');
    expect(hint(feed([[bounce, T - 2000], [quiet, T]]))?.id).toBe('takes:p1:lead vox:q1');
  });

  it('is not pushed out by the next take\u2019s file events, and waits while a burst settles', () => {
    const recording = { type: 'dependency_found', filePath: '/Music/Glass Harbor/Recordings/Lead Vox take 6.wav', projectId: 'p1' };
    const events = feed([[takes(), T - 30_000], [recording, T]]);
    expect(hint(events, { now: T + 1000 })).toBeNull();
    expect(hint(events, { now: T + SETTLE_MS })?.id).toBe('takes:p1:lead vox:def456');
    expect(nextReviewAt(feed([[takes(), T]]), T)).toBe(T + EXPIRE_MS + 1);
  });

  it('respects expiry, quiet, dismissal and unknown projects, and a new problem is a new hint', () => {
    const events = feed([[takes(), T]]);
    expect(hint(events, { now: T + EXPIRE_MS + 1 })).toBeNull();
    expect(hint(events, { quiet: { ...calm, inputHasText: true } })).toBeNull();
    const dismissed = new Set(['takes:p1:lead vox:def456']);
    expect(hint(events, { dismissed })).toBeNull();
    expect(hint(feed([[takes({ key: 'zzz999' }), T]]), { dismissed })?.id).toBe('takes:p1:lead vox:zzz999');
    // review_takes needs a project, so a take in a project the composer does not know gets no hint.
    expect(hint(feed([[takes({ projectId: 'p9' }), T]]))).toBeNull();
  });

  it('drops malformed take payloads instead of guessing, and keeps no path', () => {
    for (const bad of [
      takes({ projectId: undefined }), takes({ source: '' }), takes({ key: undefined }), takes({ takes: [] }), takes({ takes: 'Lead Vox take 5' }),
      takes({ takes: [{ name: 'Lead Vox take 5', problems: [] }] }), takes({ takes: [{ name: '', problems: ['Clipped'] }] }),
      // Only Take Review's labels: no performance judgement can reach the composer.
      takes({ takes: [{ name: 'Lead Vox take 5', problems: ['Off pitch'] }] }), takes({ takes: [{ name: 'Lead Vox take 5', problems: ['Noisy'] }] }),
    ]) {
      expect(feed([[bad, T]])).toEqual([]);
    }
    const pathy = feed([[takes({ takes: [{ name: '/Users/sam/Recordings/Lead Vox take 5', problems: ['Clipped'] }] }), T]]);
    expect(hint(pathy)?.text).not.toMatch(/Users|Recordings/);
  });
});
