import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import {
  EXPIRE_MS, FIX_LIST_COMMAND, NOTE_INSIGHT_TYPE, RETURN_DIGEST_TYPE, SETTLE_MS, TAKE_INSIGHT_TYPE, deriveHint, nextReviewAt, recordEvent, routesExactly,
  type HintEvent, type HintQuiet,
} from './proactiveHints';

const calm: HintQuiet = { busy: false, approvalPending: false, choicePending: false, inputHasText: false };
const projects = [{ id: 'p1', project_name: 'Glass Harbor' }, { id: 'p2', project_name: 'Night Drive' }];
const realRoutes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
const T = 1_000_000;
const HEADLINE = 'Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks fail: channels (mono, stereo expected), clipping (8800 runs) and 1 more';

/** What electron/insights/returnDigest.ts sends when the producer comes back to a project with open fixes. */
const digest = (overrides: Record<string, unknown> = {}) => ({ type: RETURN_DIGEST_TYPE, projectId: 'p1', total: 3, headline: HEADLINE, ...overrides });
function feed(payloads: [unknown, number][]): HintEvent[] {
  return payloads.reduce<HintEvent[]>((rows, [payload, at]) => recordEvent(rows, payload, at), []);
}
function hint(events: HintEvent[], overrides: Partial<Parameters<typeof deriveHint>[1]> = {}) {
  return deriveHint(events, { now: T + SETTLE_MS, projects, dismissed: new Set(), quiet: calm, hasRoute: realRoutes, ...overrides });
}

describe('return digest hint', () => {
  it('welcomes the producer back with the count and next_fixes’ top line, and offers the fix list', () => {
    expect(hint(feed([[digest(), T]]))).toEqual({
      id: 'digest:p1',
      projectId: 'p1',
      text: `Back on Glass Harbor: 3 things open, most urgent: ${HEADLINE}. Fix list?`,
      command: 'What should I fix next?',
      reason: 'You came back to Glass Harbor. This is the top of the fix list Wavi built from what it measured and read this session; nothing was measured again.',
    });
  });

  it('Details routes to next_fixes exactly, with no project named, so the picker decides', () => {
    expect(routesExactly(FIX_LIST_COMMAND, 'next_fixes', {})).toBe(true);
    expect(matchAgentIntent(FIX_LIST_COMMAND)).toEqual({ tool: 'next_fixes' });
  });

  it('is offered without waiting for a burst to settle, and expires like the other hints', () => {
    const events = feed([[digest(), T]]);
    expect(hint(events, { now: T })).not.toBeNull();
    expect(hint(events, { now: T + EXPIRE_MS + 1 })).toBeNull();
    expect(nextReviewAt(events, T)).toBe(T + EXPIRE_MS + 1);
  });

  it('ranks above an older note hint but below a clipped take', () => {
    const note = { type: NOTE_INSIGHT_TYPE, projectId: 'p1', key: 'n1', author: 'Maya', versionId: 'pv-3', versionNumber: 3, count: 1,
      notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }] };
    expect(hint(feed([[note, T - 90_000], [digest(), T]]))?.id).toBe('digest:p1');
    const clipped = { type: TAKE_INSIGHT_TYPE, projectId: 'p1', source: 'Lead Vox', key: 'k', takes: [{ name: 'Lead Vox take 5', problems: ['Clipped'] }] };
    expect(hint(feed([[digest(), T], [clipped, T + 1]]))?.id).toBe('takes:p1:lead vox:k');
  });

  it('gives way to any hint that arrives after it: a note 30 s later shows the note, for this project or another', () => {
    const note = (projectId: string) => ({ type: NOTE_INSIGHT_TYPE, projectId, key: 'n1', author: 'Maya', versionId: 'pv-3', versionNumber: 3, count: 1,
      notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }] });
    for (const projectId of ['p1', 'p2']) {
      const shown = hint(feed([[digest(), T], [note(projectId), T + 30_000]]), { now: T + 30_000 + SETTLE_MS });
      expect(shown?.id).toMatch(/^notes:/);
      expect(shown?.projectId).toBe(projectId);
    }
    // A lower-ranked kind counts too: whatever is newest is what the producer has not seen.
    const clipped = { type: TAKE_INSIGHT_TYPE, projectId: 'p1', source: 'Lead Vox', key: 'k', takes: [{ name: 'Lead Vox take 5', problems: ['Too quiet'] }] };
    expect(hint(feed([[digest(), T], [clipped, T + 30_000]]), { now: T + 30_000 + SETTLE_MS })?.id).toBe('takes:p1:lead vox:k');
    // Dismissing the newer hint brings the digest back.
    const events = feed([[digest(), T], [note('p1'), T + 30_000]]);
    const noteId = hint(events, { now: T + 30_000 + SETTLE_MS })!.id;
    expect(hint(events, { now: T + 30_000 + SETTLE_MS, dismissed: new Set([noteId]) })?.id).toBe('digest:p1');
  });

  it('stays dismissed once dismissed, and quiet while the producer is typing or busy', () => {
    const events = feed([[digest(), T]]);
    expect(hint(events, { dismissed: new Set(['digest:p1']) })).toBeNull();
    expect(hint(events, { quiet: { ...calm, inputHasText: true } })).toBeNull();
    expect(hint(events, { quiet: { ...calm, busy: true } })).toBeNull();
  });

  it('needs a project the composer knows and a fix list question it can route', () => {
    expect(hint(feed([[digest({ projectId: 'elsewhere' }), T]]))).toBeNull();
    expect(hint(feed([[digest(), T]]), { hasRoute: () => false })).toBeNull();
  });

  it('drops malformed digests and anything that looks like a path', () => {
    for (const bad of [{ total: 0 }, { total: 1.5 }, { total: '3' }, { headline: '' }, { headline: 'x'.repeat(401) }, { projectId: undefined },
      { headline: '/Users/sam/Music/Glass Harbor/Bounces/Master.wav, delivery' }, { headline: 'stems in ~/Music/Stems: 1 of 8 checks fail' },
      { headline: 'C:\\Users\\sam\\Master.wav, delivery' }]) {
      expect(feed([[digest(bad), T]])).toEqual([]);
    }
    // A note's own text may hold a slash; that is not a path.
    expect(feed([[digest({ headline: 'Maya\u2019s note on published v3 (1:12 \u201cvocal and/or bass\u201d)' }), T]])).toHaveLength(1);
  });
});
