import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import {
  EXPIRE_MS, SETTLE_MS, STEM_INSIGHT_TYPE, deriveHint, formatStemMeasurement, recordEvent, stemsCommand,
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
/** What electron/mixCheck/stemInsight.ts sends once Stem Check finished on a folder. */
const stems = (overrides: Record<string, unknown> = {}) => ({
  type: STEM_INSIGHT_TYPE, projectId: 'p1', folder: 'Stems', folderPath: '/Music/Glass Harbor/Stems', key: 'abc123',
  headline: 'x', files: 4, checks: 8, fails: ['clipping (Drums.wav, 3 runs)'], warnings: [], unknown: 0, measuredAt: 'x', ...overrides,
});
const bounce = { type: 'bounce_detected', filePath: '/Music/Glass Harbor/Bounces/Mix v3.wav', projectId: 'p1', role: 'mix' };

describe('proactive stem hint', () => {
  it('names the project, the folder, the file count and what fails', () => {
    expect(hint(feed([[stems(), T]]))).toEqual({
      id: 'stems:p1:Stems:abc123',
      projectId: 'p1',
      text: 'New stems in Glass Harbor: 4 files in Stems, 1 of 8 checks fails: clipping (Drums.wav, 3 runs). Details?',
      command: 'Check the stems in \u201cStems\u201d',
      reason: 'Studio checked the stems in Stems on this computer after the export went quiet.',
    });
    expect(hint(feed([[stems({ fails: ['clipping (Drums.wav, 3 runs)', 'sample rate (Bass.wav 44.1 kHz)'] }), T]]))?.text)
      .toBe('New stems in Glass Harbor: 4 files in Stems, 2 of 8 checks fail: clipping (Drums.wav, 3 runs); sample rate (Bass.wav 44.1 kHz). Details?');
  });

  it('gives clean stems a short positive hint, and never says pass when something was not measured', () => {
    expect(hint(feed([[stems({ fails: [], files: 3, folder: 'Stems 2' }), T]]))?.text)
      .toBe('New stems in Glass Harbor: 3 files in Stems 2, all 8 checks pass. Details?');
    expect(formatStemMeasurement({ folder: 'S', key: 'k', files: 3, checks: 8, fails: [], warnings: ['silent stem (Pad.wav, digital silence)'], unknown: 0 }))
      .toBe('none of the 8 checks fail, 1 warning: silent stem (Pad.wav, digital silence)');
    expect(formatStemMeasurement({ folder: 'S', key: 'k', files: 3, checks: 8, fails: [], warnings: [], unknown: 2 }))
      .toBe('none of the 8 checks fail, 2 not measured');
    // An unknown project still gets the folder, without guessing a name.
    expect(hint(feed([[stems({ projectId: 'p9' }), T]]))).toMatchObject({ projectId: null, text: expect.stringMatching(/^New stems: 4 files in Stems, /) });
  });

  it('answering Details? runs check_stems on that folder', () => {
    const offered = hint(feed([[stems({ folder: 'Exports/Stems 2' }), T]]));
    expect(offered?.command).toBe(stemsCommand('Exports/Stems 2'));
    expect(matchAgentIntent(offered!.command)).toEqual({ tool: 'check_stems', fields: { folder: 'Exports/Stems 2' } });
    expect(matchAgentIntent('Check the stems in "Stems 2"')).toEqual({ tool: 'check_stems', fields: { folder: 'Stems 2' } });
    // Without quotes the existing phrases keep their meaning.
    expect(matchAgentIntent('Check the stems')).toEqual({ tool: 'check_stems' });
  });

  it('outranks a bounce from the same burst, and the bounce comes back once the stem hint is dismissed', () => {
    const both = feed([[bounce, T - 2000], [stems(), T]]);
    const first = hint(both);
    expect(first?.id).toBe('stems:p1:Stems:abc123');
    expect(hint(both, { dismissed: new Set([first!.id]) })?.id).toBe(`bounce:${bounce.filePath}`);
    // Order of arrival does not matter; priority does.
    expect(hint(feed([[stems(), T - 2000], [bounce, T]]))?.id).toBe('stems:p1:Stems:abc123');
    // A version (2) or missing items (1) never hide it either.
    const version = { type: 'version_created', projectId: 'p1' };
    const save = { type: 'project_changed', filePath: '/Music/Glass Harbor/Glass Harbor.als', projectId: 'p1', missingDependencies: ['Serum'] };
    expect(hint(feed([[version, T - 1000], [save, T - 500], [stems(), T]]))?.id).toBe('stems:p1:Stems:abc123');
  });

  it('respects settle, expiry and quiet, and a re-export of the same folder is a new hint', () => {
    const events = feed([[stems(), T]]);
    expect(hint(events, { now: T + SETTLE_MS - 1 })).toBeNull();
    expect(hint(events, { now: T + EXPIRE_MS + 1 })).toBeNull();
    expect(hint(events, { quiet: { ...calm, busy: true } })).toBeNull();
    const dismissed = new Set(['stems:p1:Stems:abc123']);
    expect(hint(events, { dismissed })).toBeNull();
    expect(hint(feed([[stems({ key: 'def456' }), T]]), { dismissed })?.id).toBe('stems:p1:Stems:def456');
  });

  it('drops malformed stem payloads instead of guessing', () => {
    for (const bad of [
      stems({ projectId: undefined }), stems({ folder: '' }), stems({ key: undefined }), stems({ files: -1 }), stems({ checks: 0 }),
      stems({ fails: 'clipping' }), stems({ warnings: [3] }), stems({ unknown: 1.5 }), stems({ checks: 1, fails: ['a', 'b'] }),
    ]) {
      expect(feed([[bad, T]])).toEqual([]);
    }
  });
});
