import { describe, expect, it } from 'vitest';
import { matchAgentIntent, playerHandoffReceipt } from './agentIntent';
import {
  EXPIRE_MS, NOTE_INSIGHT_TYPE, SETTLE_MS, TAKE_INSIGHT_TYPE, deriveHint, nextReviewAt, playFromCommand, recordEvent,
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
/** What electron/collabNotes/noteInsight.ts sends for new notes from one collaborator on one published version. */
const notes = (overrides: Record<string, unknown> = {}) => ({
  type: NOTE_INSIGHT_TYPE, projectId: 'p1', key: 'n1', author: 'Maya', versionId: 'pv-3', versionNumber: 3, count: 2,
  notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }, { seconds: 160.6, text: 'kick masks the bass' }],
  measuredAt: '2026-12-24T11:42:00Z', ...overrides,
});

describe('proactive note hint', () => {
  it('says who left how many notes where, with their moments, and offers to play the first one', () => {
    expect(hint(feed([[notes(), T]]))).toEqual({
      id: 'notes:p1:n1',
      projectId: 'p1',
      text: 'Maya left 2 notes on Glass Harbor (published v3): 1:12 \u201cvocal too loud in the chorus\u201d, 2:40 \u201ckick masks the bass\u201d. Play 1:12?',
      command: 'Play from 1:12 in Glass Harbor',
      section: { position: '1:12', versionId: 'pv-3' },
      reason: 'Studio read the published review notes for Glass Harbor and found 2 notes from Maya it had not seen before. Details opens published v3 in the Wavi player at 1:12.',
    });
    expect(hint(feed([[notes({ count: 1, notes: [{ seconds: 5, text: 'love this intro' }] }), T]]))?.text)
      .toBe('Maya left a note on Glass Harbor (published v3): 0:05 \u201clove this intro\u201d. Play 0:05?');
    expect(hint(feed([[notes({ count: 5 }), T]]))?.text).toContain('2:40 \u201ckick masks the bass\u201d and 3 more. Play 1:12?');
  });

  it('Details routes to play_section at exactly that moment in that project', () => {
    expect(matchAgentIntent('Play from 1:12 in Glass Harbor')).toEqual({ tool: 'play_section', project: 'Glass Harbor', fields: { position: '1:12' } });
    expect(matchAgentIntent(playFromCommand('0:05'))).toEqual({ tool: 'play_section', project: undefined, fields: { position: '0:05' } });
  });

  it('never puts a project name with a quote, or one that does not route back to itself, into the command', () => {
    const quoted = [{ id: 'p1', project_name: 'Glass \u201cHarbor\u201d' }];
    const withQuote = hint(feed([[notes(), T]]), { projects: quoted });
    expect(withQuote?.command).toBe('Play from 1:12');
    expect(withQuote?.text).toContain('on Glass \u201cHarbor\u201d (published v3)');
    expect(hint(feed([[notes(), T]]), { projects: [{ id: 'p1', project_name: 'Say "hi"' }] })?.command).toBe('Play from 1:12');
    // A name the play rule would read differently falls back to the bare form too.
    expect(hint(feed([[notes(), T]]), { projects: [{ id: 'p1', project_name: 'this project' }] })?.command).toBe('Play from 1:12');
    // With no play route at all there is no hint rather than a click that does something else.
    expect(hint(feed([[notes(), T]]), { hasRoute: () => false })).toBeNull();
  });

  it('renders note text as text: markup in a note stays literal and is cut to about 60 characters', () => {
    const long = '<img src=x onerror=alert(1)> the vocal is way too loud in the second chorus please';
    const text = hint(feed([[notes({ count: 1, notes: [{ seconds: 72, text: long }] }), T]]))!.text;
    expect(text).toContain('1:12 \u201c<img src=x onerror=alert(1)> the vocal is way too loud in t\u2026\u201d. Play 1:12?');
  });

  it('needs a known project, a real version and real moments; anything malformed is dropped', () => {
    expect(hint(feed([[notes({ projectId: 'elsewhere' }), T]]))).toBeNull();
    for (const bad of [{ author: ' ' }, { versionNumber: 0 }, { count: 0 }, { notes: [] }, { notes: [{ seconds: -1, text: 'x' }] },
      { versionId: 'x'.repeat(129) }, { count: 1 }, { key: '' }]) {
      expect(feed([[notes(bad), T]])).toEqual([]);
    }
  });

  it('is offered on its own above stems and bounces, below a clipped take, and expires like the others', () => {
    const take = { type: TAKE_INSIGHT_TYPE, projectId: 'p1', source: 'Lead Vox', key: 'k', takes: [{ name: 'Lead Vox take 5', problems: ['Clipped'] }] };
    const bounce = { type: 'bounce_detected', filePath: '/Music/Glass Harbor/Bounces/Mix v3.wav', projectId: 'p1', role: 'mix' };
    expect(hint(feed([[bounce, T - 3000], [notes(), T]]))?.id).toBe('notes:p1:n1');
    // Like the other insights it waits while a burst settles, then outranks the bounce.
    expect(hint(feed([[notes(), T - 1000], [bounce, T]]), { now: T + 100 })).toBeNull();
    expect(hint(feed([[notes(), T - 1000], [bounce, T]]))?.id).toBe('notes:p1:n1');
    expect(hint(feed([[notes(), T - 1000], [take, T]]))?.id).toBe('takes:p1:lead vox:k');
    expect(hint(feed([[notes(), T]]), { now: T + EXPIRE_MS + 1 })).toBeNull();
    expect(nextReviewAt(feed([[notes(), T]]), T)).toBe(T + EXPIRE_MS + 1);
    expect(hint(feed([[notes(), T]]), { dismissed: new Set(['notes:p1:n1']) })).toBeNull();
    expect(hint(feed([[notes(), T]]), { quiet: { ...calm, inputHasText: true } })).toBeNull();
  });
});

describe('note hint Details receipt', () => {
  // e2e/assistant.e2e.cjs asserts this exact wording after pressing the note hint, so a change here
  // has to change that check too.
  it('play_section at the note moment on a pinned version is a browser handoff that names the version and time', () => {
    expect(playerHandoffReceipt({ status: 'opened_player', target: 'player', version: { projectId: 'p1', versionId: 'pv-e2e-3', versionNumber: 3 } }, '1:12'))
      .toEqual({ stage: 'Sent to browser', message: 'Wavi requested mix v3 at 1:12. Press Play in the player. Playback isn\u2019t verified.', evidence: ['pv-e2e-3'] });
  });
});
