import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import {
  EXPIRE_MS, FIND_SAMPLES_COMMAND, SAMPLE_INSIGHT_TYPE, SETTLE_MS, STEM_INSIGHT_TYPE, deriveHint, nextReviewAt, recordEvent,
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
const tempoMatch = { text: 'tempo 92 matches', provenance: 'inferred', source: 'file name' };
/** What electron/sampleScout/sampleInsight.ts sends when at least two library samples fit. */
const samples = (overrides: Record<string, unknown> = {}) => ({
  type: SAMPLE_INSIGHT_TYPE, projectId: 'p1', trigger: 'bounce', considered: 5, measuredAt: 'x',
  tempo: { bpm: 92, provenance: 'observed' }, key: null,
  samples: [
    { fileName: 'Kick Punchy 92 BPM.wav', role: 'kick', matches: [tempoMatch] },
    { fileName: 'Shaker Loop 92 BPM.wav', role: 'perc', matches: [tempoMatch] },
  ],
  ...overrides,
});
const bounce = { type: 'bounce_detected', filePath: '/Music/Glass Harbor/Bounces/Mix v3.wav', projectId: 'p1', role: 'mix' };

describe('proactive sample hint', () => {
  it('names the samples, the tempo or key they matched and its provenance', () => {
    expect(hint(feed([[samples(), T]]))).toEqual({
      id: 'samples:p1:92:-',
      projectId: 'p1',
      text: '2 samples in your library fit Glass Harbor (tempo 92 BPM, observed): Kick Punchy 92 BPM.wav, Shaker Loop 92 BPM.wav. Details?',
      command: FIND_SAMPLES_COMMAND,
      reason: 'Studio ranked your own indexed library against Glass Harbor on this computer. '
        + 'Kick Punchy 92 BPM.wav: tempo 92 matches (inferred: file name); Shaker Loop 92 BPM.wav: tempo 92 matches (inferred: file name). '
        + 'Nothing was downloaded or moved.',
    });
    const many = Array.from({ length: 5 }, (_, i) => ({ fileName: `Loop ${i} 92 BPM.wav`, matches: [tempoMatch] }));
    expect(hint(feed([[samples({ samples: many, key: { name: 'A minor', provenance: 'inferred' } }), T]]))?.text)
      .toBe('5 samples in your library fit Glass Harbor (tempo 92 BPM, observed; key A minor, inferred): Loop 0 92 BPM.wav, Loop 1 92 BPM.wav, Loop 2 92 BPM.wav and 2 more. Details?');
  });

  it('answering Details? runs find_samples', () => {
    expect(matchAgentIntent(FIND_SAMPLES_COMMAND)).toEqual({ tool: 'find_samples' });
  });

  it('drops malformed, single-fit, factless or unknown-project insights instead of guessing', () => {
    expect(feed([[samples({ samples: samples().samples.slice(0, 1) }), T]])).toEqual([]);
    expect(feed([[samples({ tempo: null }), T]])).toEqual([]);
    expect(feed([[samples({ tempo: { bpm: 92, provenance: 'guessed' } }), T]])).toEqual([]);
    expect(feed([[samples({ projectId: undefined }), T]])).toEqual([]);
    // A path in a name is cut to the file name.
    const pathy = feed([[samples({ samples: [{ fileName: '/Users/sam/Lib/A 92 BPM.wav', matches: [tempoMatch] }, { fileName: 'B 92 BPM.wav', matches: [tempoMatch] }] }), T]]);
    expect(hint(pathy)?.text).not.toContain('/Users');
    // find_samples needs a project to run on, so an unknown one gets no hint at all.
    expect(hint(feed([[samples({ projectId: 'p9' }), T]]))).toBeNull();
  });

  it('ranks below a bounce and stems, and comes back once they are dismissed', () => {
    const stems = { type: STEM_INSIGHT_TYPE, projectId: 'p1', folder: 'Stems', key: 'k', files: 3, checks: 8, fails: [], warnings: [], unknown: 0 };
    const events = feed([[bounce, T - 20_000], [samples(), T]]);
    const now = T + SETTLE_MS;
    expect(hint(events, { now })?.id).toBe(`bounce:${bounce.filePath}`);
    expect(hint(events, { now, dismissed: new Set([`bounce:${bounce.filePath}`]) })?.id).toBe('samples:p1:92:-');
    const withStems = feed([[samples(), T - 1000], [stems, T]]);
    expect(hint(withStems)?.id).toBe('stems:p1:Stems:k');
    expect(hint(withStems, { dismissed: new Set(['stems:p1:Stems:k']) })?.id).toBe('samples:p1:92:-');
  });

  it('neither starts a burst nor restarts the settle wait, and waits while another burst settles', () => {
    // Arriving 20 s after the bounce, it does not hide the bounce hint.
    expect(hint(feed([[bounce, T - 20_000], [samples(), T]]), { now: T })?.id).toBe(`bounce:${bounce.filePath}`);
    // On its own it is offered at once; main already settled it.
    expect(hint(feed([[samples(), T]]), { now: T })?.id).toBe('samples:p1:92:-');
    // A save that just landed is still settling, so nothing is offered yet.
    const save = { type: 'version_created', projectId: 'p1', versionId: 'v9' };
    expect(hint(feed([[samples(), T - 5000], [save, T]]), { now: T + 100 })).toBeNull();
  });

  it('stays quiet while the producer is busy, typing or deciding, and expires like other hints', () => {
    const events = feed([[samples(), T]]);
    expect(hint(events, { quiet: { ...calm, inputHasText: true } })).toBeNull();
    expect(hint(events, { quiet: { ...calm, busy: true } })).toBeNull();
    expect(hint(events, { now: T + EXPIRE_MS + 1 })).toBeNull();
    expect(nextReviewAt(events, T)).toBe(T + EXPIRE_MS + 1);
  });
});
