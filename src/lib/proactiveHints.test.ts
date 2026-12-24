import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import {
  CHECK_MIX_COMMAND, COMPARE_VERSIONS_COMMAND, EXPIRE_MS, compareBouncesCommand, deliveryCommand, MISSING_PLUGINS_COMMAND, SETTLE_MS,
  deriveHint, fileName, formatBounceMeasurement, formatDeliveryFailures, nextReviewAt, pickSuggestion, recordEvent, routesExactly, type HintEvent, type HintQuiet,
} from './proactiveHints';

const calm: HintQuiet = { busy: false, approvalPending: false, choicePending: false, inputHasText: false };
const projects = [{ id: 'p1', project_name: 'Night Drive' }];
const realRoutes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
const T = 1_000_000;

function feed(payloads: [unknown, number][]): HintEvent[] {
  return payloads.reduce<HintEvent[]>((rows, [payload, at]) => recordEvent(rows, payload, at), []);
}
function hint(events: HintEvent[], overrides: Partial<Parameters<typeof deriveHint>[1]> = {}) {
  return deriveHint(events, { now: T + SETTLE_MS, projects, dismissed: new Set(), quiet: calm, hasRoute: realRoutes, ...overrides });
}
const bounce = (file: string, role = 'mix', projectId: string | null = 'p1') =>
  ({ type: 'bounce_detected', filePath: `/Music/Night Drive/Bounces/${file}`, projectId: projectId ?? undefined, role, timestamp: 'x' });

describe('proactive hints', () => {
  it('offers to check a new mix, master or bounce with the exact check_mix phrase', () => {
    for (const role of ['mix', 'master', 'bounce']) {
      expect(hint(feed([[bounce('Night Drive v3.wav', role), T]]))).toEqual({
        id: 'bounce:/Music/Night Drive/Bounces/Night Drive v3.wav',
        projectId: 'p1',
        text: 'New bounce in Night Drive: Night Drive v3.wav. Check it?',
        command: CHECK_MIX_COMMAND,
        reason: 'Studio saw Night Drive v3.wav land in an export folder for Night Drive.',
      });
    }
    expect(CHECK_MIX_COMMAND).toBe('Check the latest mix');
  });

  it('stays silent for stems, samples and events that are not about new work', () => {
    expect(hint(feed([[bounce('Kick.wav', 'stem'), T]]))).toBeNull();
    expect(hint(feed([[{ type: 'dependency_found', filePath: '/a/kick.wav', projectId: 'p1' }, T]]))).toBeNull();
    expect(hint(feed([[{ type: 'project_added', filePath: '/a/Song.als', projectId: 'p1' }, T]]))).toBeNull();
    expect(hint(feed([[{ type: 'files_imported', count: 3 }, T]]))).toBeNull();
  });

  it('offers missing plugins only when the save carries evidence', () => {
    const save = { type: 'project_changed', filePath: '/Music/Night Drive/Night Drive.als', projectId: 'p1' };
    expect(hint(feed([[save, T]]))).toBeNull();
    expect(hint(feed([[{ ...save, missingDependencies: [] }, T]]))).toBeNull();
    expect(hint(feed([[{ ...save, missingDependencies: 'Serum' }, T]]))).toBeNull();
    const offered = hint(feed([[{ ...save, missingDependencies: ['Serum', 'Valhalla Room'] }, T]]));
    expect(offered).toMatchObject({ projectId: 'p1', command: MISSING_PLUGINS_COMMAND, text: 'Night Drive was saved with 2 missing items. See which?' });
    expect(offered?.reason).toContain('Serum, Valhalla Room');
    expect(matchAgentIntent(MISSING_PLUGINS_COMMAND)).toMatchObject({ tool: 'missing_dependencies' });
  });

  it('offers missing plugins from the follow-up event main sends after the save settles', () => {
    // What the watcher sends on save, then what missingOnSave sends once the save settled and the Live Set was read.
    const watcherSave = { type: 'project_changed', filePath: '/Music/Night Drive/Night Drive.als', projectId: 'p1', timestamp: '2026-12-24T10:00:00.000Z' };
    const followUp = {
      type: 'project_changed', filePath: '/Music/Night Drive/Night Drive.als', projectId: 'p1',
      missingDependencies: ['Harmony_Maya_v2.wav', 'Soothe2 (oeksound)'], timestamp: '2026-12-24T10:00:06.500Z',
    };
    const expected = {
      id: 'missing:/Music/Night Drive/Night Drive.als:Harmony_Maya_v2.wav|Soothe2 (oeksound)',
      projectId: 'p1',
      text: 'Night Drive was saved with 2 missing items. See which?',
      command: MISSING_PLUGINS_COMMAND,
      reason: 'The save of Night Drive.als reported: Harmony_Maya_v2.wav, Soothe2 (oeksound).',
    };
    // The plain save alone offers nothing.
    expect(hint(feed([[watcherSave, T]]))).toBeNull();
    // Follow-up as its own burst, after the plain save has gone quiet.
    const late = feed([[watcherSave, T], [followUp, T + 6500]]);
    expect(hint(late, { now: T + 6500 + SETTLE_MS })).toEqual(expected);
    expect(hint(late, { now: T + 6500 + SETTLE_MS - 1 })).toBeNull();
    // Follow-up inside the same burst as the plain save.
    expect(hint(feed([[watcherSave, T], [followUp, T + 3000]]), { now: T + 3000 + SETTLE_MS })).toEqual(expected);
  });

  it('offers a version comparison only when the compare route exists', () => {
    const version = { type: 'version_created', projectId: 'p1' };
    expect(matchAgentIntent(COMPARE_VERSIONS_COMMAND)).toMatchObject({ tool: 'diff_versions' });
    expect(hint(feed([[version, T]]))).toMatchObject({ id: 'version:p1:unidentified', command: COMPARE_VERSIONS_COMMAND, text: 'New version of Night Drive saved. Compare it with the previous one?' });
    expect(hint(feed([[version, T]]), { hasRoute: command => command !== COMPARE_VERSIONS_COMMAND })).toBeNull();
    expect(hint(feed([[{ ...version, versionId: 'v9' }, T]]))?.id).toBe('version:p1:v9');
  });

  it('turns a burst of files into one hint after it settles, preferring the mix', () => {
    const events = feed([
      [{ type: 'project_changed', filePath: '/Music/Night Drive/Night Drive.als', projectId: 'p1' }, T - 3000],
      [bounce('Kick.wav', 'stem'), T - 2500],
      [bounce('Night Drive mix.wav'), T - 2000],
      [bounce('Snare.wav', 'stem'), T - 1000],
      [{ type: 'version_created', projectId: 'p1' }, T],
    ]);
    expect(hint(events, { now: T + SETTLE_MS - 1 })).toBeNull();
    expect(hint(events)?.text).toBe('New bounce in Night Drive: Night Drive mix.wav. Check it?');
    // The stem written at T-2000 settles first; the composer re-checks then.
    expect(nextReviewAt(events, T)).toBe(T - 2000 + SETTLE_MS);
  });

  it('speaks about the newest burst only', () => {
    const events = feed([[bounce('Old mix.wav'), T - 60_000], [{ type: 'version_created', projectId: 'p1' }, T]]);
    expect(hint(events)?.command).toBe(COMPARE_VERSIONS_COMMAND);
  });

  it('never repeats a dismissed hint for the same file, but a new file speaks again', () => {
    const first = feed([[bounce('Night Drive v3.wav'), T]]);
    const dismissed = new Set([hint(first)!.id]);
    expect(hint(first, { dismissed })).toBeNull();
    // The DAW rewriting the same file later is still the same hint.
    const again = recordEvent(first, bounce('Night Drive v3.wav'), T + 60_000);
    expect(hint(again, { dismissed, now: T + 60_000 + SETTLE_MS })).toBeNull();
    const fresh = recordEvent(again, bounce('Night Drive v4.wav'), T + 120_000);
    expect(hint(fresh, { dismissed, now: T + 120_000 + SETTLE_MS })?.text).toContain('Night Drive v4.wav');
  });

  it('falls back to the next hint in a burst when the top one was dismissed', () => {
    const events = feed([[bounce('Night Drive mix.wav'), T - 1000], [{ type: 'version_created', projectId: 'p1', versionId: 'v2' }, T]]);
    expect(hint(events, { dismissed: new Set(['bounce:/Music/Night Drive/Bounces/Night Drive mix.wav']) })?.id).toBe('version:p1:v2');
  });

  it('keeps quiet while a command runs, an approval or choice is pending, or the input has text', () => {
    const events = feed([[bounce('Night Drive v3.wav'), T]]);
    for (const key of ['busy', 'approvalPending', 'choicePending', 'inputHasText'] as const) {
      expect(hint(events, { quiet: { ...calm, [key]: true } })).toBeNull();
    }
    expect(hint(events)).not.toBeNull();
  });

  it('expires hints and prunes old events', () => {
    const events = feed([[bounce('Night Drive v3.wav'), T]]);
    expect(hint(events, { now: T + EXPIRE_MS })).not.toBeNull();
    expect(hint(events, { now: T + EXPIRE_MS + 1 })).toBeNull();
    expect(nextReviewAt(events, T + SETTLE_MS)).toBe(T + EXPIRE_MS + 1);
    expect(nextReviewAt(events, T + EXPIRE_MS + 1)).toBeNull();
    expect(recordEvent(events, { type: 'project_added' }, T + EXPIRE_MS + 1)).toHaveLength(1);
  });

  it('names the file only when the project is unknown, and never guesses a project', () => {
    const unknown = hint(feed([[bounce('Mystery.wav', 'mix', 'not-indexed-yet'), T]]));
    expect(unknown).toMatchObject({ projectId: null, text: 'New bounce: Mystery.wav. Check it?', command: CHECK_MIX_COMMAND });
    expect(unknown?.text).not.toContain('Night Drive');
    expect(hint(feed([[bounce('Loose.wav', 'mix', null), T]]))?.projectId).toBeNull();
    expect(hint(feed([[{ type: 'version_created', projectId: 'not-indexed-yet' }, T]]))).toBeNull();
    const save = { type: 'project_changed', filePath: 'C:\\Music\\Beat.flp', projectId: 'nope', missingDependencies: ['Sylenth1'] };
    expect(hint(feed([[save, T]]))).toMatchObject({ projectId: null, text: 'Beat.flp was saved with 1 missing item. See which?' });
  });

  it('ignores malformed payloads', () => {
    expect(recordEvent([], null, T)).toEqual([]);
    expect(recordEvent([], 'bounce', T)).toEqual([]);
    expect(recordEvent([], { filePath: '/a.wav' }, T)).toEqual([]);
    expect(fileName('C:\\x\\y.wav')).toBe('y.wav');
  });

  it('shows one suggestion line: an event hint wins over the Sample Scout hint', () => {
    const sample = { projectId: 'p1', text: 'Try your own kicks', command: 'Find kick samples that fit' };
    const proactive = hint(feed([[bounce('Night Drive v3.wav'), T]]));
    expect(pickSuggestion(proactive, sample, 'p1', calm)).toEqual({ kind: 'proactive', hint: proactive });
    expect(pickSuggestion(null, sample, 'p1', calm)).toEqual({ kind: 'sample', hint: sample });
    expect(pickSuggestion(null, sample, 'p2', calm)).toBeNull();
    expect(pickSuggestion(null, sample, 'p1', { ...calm, inputHasText: true })).toBeNull();
    expect(pickSuggestion(null, sample, 'p1', { ...calm, approvalPending: true })).toBeNull();
  });

  describe('bounce insight', () => {
    const insight = (file: string, overrides: Record<string, unknown> = {}) => ({
      type: 'bounce_insight', projectId: 'p1', filePath: `/Music/Night Drive/Bounces/${file}`, fileName: file,
      integratedLufs: -9.84, truePeakDbtp: 0.38, clipRuns: 312, measuredAt: '2026-12-24T10:00:00.000Z', ...overrides,
    });

    it('upgrades the waiting bounce hint to the measured wording, keeping its id and command', () => {
      const events = feed([[bounce('Night Drive v3.wav'), T - 8000], [insight('Night Drive v3.wav'), T]]);
      const offered = hint(events);
      expect(offered).toMatchObject({
        id: 'bounce:/Music/Night Drive/Bounces/Night Drive v3.wav',
        command: CHECK_MIX_COMMAND,
        text: 'New bounce in Night Drive: Night Drive v3.wav, -9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP), 312 clipped runs. Details?',
      });
      expect(offered?.reason).toContain('Measured on this computer');
      const clean = feed([[bounce('Night Drive v3.wav'), T - 8000], [insight('Night Drive v3.wav', { integratedLufs: -14.2, truePeakDbtp: -1.1, clipRuns: 0 }), T]]);
      expect(hint(clean)?.text).toBe('New bounce in Night Drive: Night Drive v3.wav, -14.2 LUFS, true peak -1.1 dBTP, no clipping. Details?');
    });

    it('does not start a burst or restart the settle wait, so a late insight never hides the hint', () => {
      // 8 s after the bounce is well past BURST_GAP_MS; the insight must still attach to it.
      const events = feed([[bounce('Night Drive v3.wav'), T - 8000], [insight('Night Drive v3.wav'), T]]);
      expect(hint(events, { now: T })?.text).toContain('-9.8 LUFS');
      expect(nextReviewAt(events, T)).toBe(T - 8000 + EXPIRE_MS + 1);
      // An insight with no bounce to attach to says nothing on its own.
      expect(hint(feed([[insight('Night Drive v3.wav'), T]]))).toBeNull();
    });

    it('does nothing once the hint was answered or dismissed', () => {
      const plain = feed([[bounce('Night Drive v3.wav'), T]]);
      const dismissed = new Set([hint(plain)!.id]);
      const late = recordEvent(plain, insight('Night Drive v3.wav'), T + 20_000);
      expect(hint(late, { dismissed, now: T + 20_000 })).toBeNull();
    });

    it('keeps the plain hint while the measurement is pending, and expires with it', () => {
      const events = feed([[bounce('Night Drive v3.wav'), T]]);
      expect(hint(events)?.text).toBe('New bounce in Night Drive: Night Drive v3.wav. Check it?');
      const measured = recordEvent(events, insight('Night Drive v3.wav'), T + 5000);
      expect(hint(measured, { now: T + EXPIRE_MS + 1 })).toBeNull();
    });

    it('never labels a different file, project or an earlier render of the same path', () => {
      const other = feed([[bounce('Night Drive v3.wav'), T - 5000], [insight('Night Drive v2.wav'), T]]);
      expect(hint(other)?.text).toBe('New bounce in Night Drive: Night Drive v3.wav. Check it?');
      const otherProject = feed([[bounce('Night Drive v3.wav'), T - 5000], [insight('Night Drive v3.wav', { projectId: 'p2' }), T]]);
      expect(hint(otherProject)?.text).toContain('Check it?');
      const stale = feed([[insight('Night Drive v3.wav'), T - 5000], [bounce('Night Drive v3.wav'), T]]);
      expect(hint(stale)?.text).toContain('Check it?');
      // Without a path the file name has to match.
      const byName = feed([[bounce('Night Drive v3.wav'), T - 5000], [insight('Night Drive v3.wav', { filePath: undefined }), T]]);
      expect(hint(byName)?.text).toContain('Details?');
    });

    it('drops insights without real numbers or a project', () => {
      expect(recordEvent([], insight('a.wav', { integratedLufs: null }), T)).toEqual([]);
      expect(recordEvent([], insight('a.wav', { truePeakDbtp: 'loud' }), T)).toEqual([]);
      expect(recordEvent([], insight('a.wav', { clipRuns: -1 }), T)).toEqual([]);
      expect(recordEvent([], insight('a.wav', { integratedLufs: Number.NaN }), T)).toEqual([]);
      expect(recordEvent([], insight('a.wav', { projectId: undefined }), T)).toEqual([]);
      expect(recordEvent([], insight('a.wav', { fileName: '' }), T)).toEqual([]);
      expect(recordEvent([], insight('a.wav'), T)[0].insight).toMatchObject({ integratedLufs: -9.84, clipRuns: 312, fileName: 'a.wav' });
    });

    it('says how the bounce measures against the earlier one, and Details compares exactly those two', () => {
      const versus = { fileName: 'Night Drive v2.wav', label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' };
      const events = feed([[bounce('Night Drive v3.wav'), T - 8000], [insight('Night Drive v3.wav', { versus }), T]]);
      const offered = hint(events);
      expect(offered).toMatchObject({
        id: 'bounce:/Music/Night Drive/Bounces/Night Drive v3.wav',
        text: 'New bounce in Night Drive: Night Drive v3.wav, -9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP), 312 clipped runs. Versus v2: +1.8 LU louder, true peak +0.6 dB. Details?',
        command: 'Compare \u201cNight Drive v3.wav\u201d with \u201cNight Drive v2.wav\u201d',
      });
      expect(offered?.reason).toContain('Compared this bounce against Night Drive v2.wav, the way Mix Version Compare reports it.');
      expect(offered?.reason).not.toMatch(/newer against older/);
      expect(matchAgentIntent(offered!.command)).toEqual({ tool: 'compare_mix_versions', fields: { from: 'Night Drive v2.wav', to: 'Night Drive v3.wav' } });
      // The same id as the plain and the measured hint, so one dismissal covers all three.
      expect(offered?.id).toBe(hint(feed([[bounce('Night Drive v3.wav'), T]]))?.id);
    });

    it('keeps Mix Check for Details when the two names cannot be routed, and the hint as today without a comparison', () => {
      // A quote inside a file name cannot be carried by the quoted phrase.
      const odd = { fileName: 'Night Drive \u201cdemo\u201d v2.wav', label: 'v2', summary: 'about the same loudness, true peak +0.6 dB' };
      const offered = hint(feed([[bounce('Night Drive v3.wav'), T - 8000], [insight('Night Drive v3.wav', { versus: odd }), T]]));
      expect(offered?.text).toContain('Versus v2: about the same loudness, true peak +0.6 dB. Details?');
      expect(offered?.command).toBe(CHECK_MIX_COMMAND);
      const good = { ...odd, fileName: 'Night Drive v2.wav' };
      expect(hint(feed([[bounce('Night Drive v3.wav'), T - 8000], [insight('Night Drive v3.wav', { versus: good }), T]]), { hasRoute: () => false })?.command).toBe(CHECK_MIX_COMMAND);
      // A half-filled comparison is dropped, never guessed at.
      const partial = recordEvent([], insight('Night Drive v3.wav', { versus: { fileName: 'Night Drive v2.wav', label: 'v2' } }), T);
      expect(partial[0].insight).not.toHaveProperty('versus');
      expect(recordEvent([], insight('a.wav', { versus: { fileName: '/Users/sam/b.wav', label: 'v2', summary: 's' } }), T)[0].insight?.versus?.fileName).toBe('b.wav');
      expect(compareBouncesCommand('a.wav', 'b.wav')).toBe('Compare \u201ca.wav\u201d with \u201cb.wav\u201d');
    });

    it('adds a master\u2019s delivery failures in check_delivery\u2019s words, and Details runs check_delivery on that file', () => {
      const delivery = { preset: 'distribution', checks: 9, fails: ['mono (stereo expected)', 'clipping (312 runs)', 'true peak (+0.4 dBTP, limit -1.0)'] };
      const offered = hint(feed([[bounce('Night Drive Master.wav', 'master'), T - 8000], [insight('Night Drive Master.wav', { delivery }), T]]));
      expect(offered).toMatchObject({
        id: 'bounce:/Music/Night Drive/Bounces/Night Drive Master.wav',
        text: 'New bounce in Night Drive: Night Drive Master.wav, -9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP). '
          + 'Delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (312 runs) and 1 more. Details?',
        command: 'Check \u201cNight Drive Master.wav\u201d for distribution',
      });
      expect(offered?.reason).toContain('failing: mono (stereo expected); clipping (312 runs); true peak (+0.4 dBTP, limit -1.0).');
      expect(matchAgentIntent(offered!.command)).toEqual({ tool: 'check_delivery', fields: { file: 'Night Drive Master.wav', preset: 'distribution' } });
      // One dismissal still covers every wording of this bounce.
      expect(offered?.id).toBe(hint(feed([[bounce('Night Drive Master.wav', 'master'), T]]))?.id);
    });

    it('gives one clip count only: with delivery failures listed, the count is Delivery Check\u2019s', () => {
      // Mix Check counted 60 runs of 2+ samples; Delivery Check found no run of 3+, so clipping is not among the failures.
      const passing = { preset: 'distribution', checks: 9, fails: ['true peak (+2.0 dBTP, limit -1.0)'] };
      const a = hint(feed([[bounce('Night Drive Master.wav', 'master'), T - 8000], [insight('Night Drive Master.wav', { clipRuns: 60, delivery: passing }), T]]));
      expect(a?.text).toBe('New bounce in Night Drive: Night Drive Master.wav, -9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP). '
        + 'Delivery (distribution): 1 of 9 checks fails: true peak (+2.0 dBTP, limit -1.0). Details?');
      // Mixed run lengths: 312 runs of 2+ against 290 of 3+. Only the delivery count is stated.
      const clipped = { preset: 'distribution', checks: 9, fails: ['clipping (290 runs)'] };
      const b = hint(feed([[bounce('Night Drive Master.wav', 'master'), T - 8000], [insight('Night Drive Master.wav', { clipRuns: 312, delivery: clipped }), T]]));
      expect(b?.text).toContain('clipping (290 runs)');
      expect(b?.text).not.toMatch(/clipped runs?|no clipping/);
      // Without delivery failures the bounce keeps Mix Check's count, as before.
      expect(hint(feed([[bounce('Night Drive Master.wav', 'master'), T - 8000], [insight('Night Drive Master.wav', { clipRuns: 60 }), T]]))?.text).toContain(', 60 clipped runs. Details?');
    });

    it('words one, two and many failures like the receipt headline', () => {
      const d = (fails: string[]) => formatDeliveryFailures({ preset: 'distribution', checks: 9, fails });
      expect(d(['22.1 kHz (needs 44.1 kHz or higher)'])).toBe('Delivery (distribution): 1 of 9 checks fails: 22.1 kHz (needs 44.1 kHz or higher)');
      expect(d(['a', 'b'])).toBe('Delivery (distribution): 2 of 9 checks fail: a and b');
      expect(d(['a', 'b', 'c', 'd'])).toBe('Delivery (distribution): 4 of 9 checks fail: a, b and 2 more');
      expect(deliveryCommand('a.wav', 'distribution')).toBe('Check \u201ca.wav\u201d for distribution');
    });

    it('drops a malformed delivery part, keeps the bounce, and falls back when the file cannot be routed', () => {
      const good = { preset: 'distribution', checks: 9, fails: ['mono (stereo expected)'] };
      for (const bad of [{ ...good, fails: [] }, { ...good, checks: 0 }, { ...good, preset: '' }, { ...good, fails: ['/Users/sam/x.wav'] }, { ...good, fails: [3] }, 'fails', { ...good, checks: 1, fails: ['a', 'b'] }]) {
        const events = recordEvent([], insight('a.wav', { delivery: bad }), T);
        expect(events[0].insight).toBeDefined();
        expect(events[0].insight).not.toHaveProperty('delivery');
      }
      // A quote inside a file name cannot be carried by the quoted phrase, so Details keeps Mix Check.
      const odd = 'Night Drive \u201cdemo\u201d Master.wav';
      const offered = hint(feed([[bounce(odd, 'master'), T - 8000], [insight(odd, { delivery: good }), T]]));
      expect(offered?.text).toContain('Delivery (distribution): 1 of 9 checks fails: mono (stereo expected). Details?');
      expect(offered?.command).toBe(CHECK_MIX_COMMAND);
    });

    it('uses the delivery phrase for Details only when it routes to check_delivery on exactly that file and preset', () => {
      const delivery = { preset: 'distribution', checks: 9, fails: ['true peak (+0.4 dBTP, limit -1.0)'] };
      // Curly quotes are legal in macOS file names; this one would make the phrase check "Master.wav" for mastering handoff.
      const crafted = 'Master.wav\u201d for mastering \u201cx.wav';
      expect(matchAgentIntent(deliveryCommand(crafted, 'distribution'))).toEqual({ tool: 'check_delivery', fields: { file: 'Master.wav', preset: 'mastering_handoff' } });
      for (const hasRoute of [realRoutes, () => true]) {
        const offered = hint(feed([[bounce(crafted, 'master'), T - 8000], [insight(crafted, { delivery }), T]]), { hasRoute });
        expect(offered?.text).toContain('Delivery (distribution): 1 of 9 checks fails');
        expect(offered?.command).toBe(CHECK_MIX_COMMAND);
      }
      // No quote, but the matcher trims a leading space, so the phrase would name another file.
      const spaced = hint(feed([[bounce(' Night Drive Master.wav', 'master'), T - 8000], [insight(' Night Drive Master.wav', { delivery }), T]]));
      expect(spaced?.command).toBe(CHECK_MIX_COMMAND);
      const plain = hint(feed([[bounce('Night Drive Master.wav', 'master'), T - 8000], [insight('Night Drive Master.wav', { delivery }), T]]));
      expect(plain?.command).toBe(deliveryCommand('Night Drive Master.wav', 'distribution'));
    });

    it('uses the comparison for Details only when it routes to exactly those two names', () => {
      const versus = { fileName: 'Night Drive v2.wav', label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' };
      // A leading space is trimmed by the matcher, so the phrase would compare a different file than this bounce.
      const spaced = hint(feed([[bounce(' Night Drive v3.wav'), T - 8000], [insight(' Night Drive v3.wav', { versus }), T]]));
      expect(spaced?.text).toContain('Versus v2: +1.8 LU louder');
      expect(spaced?.command).toBe(CHECK_MIX_COMMAND);
      // A quote in either name is refused before any phrase is built, even by a router that accepts anything.
      const crafted = { ...versus, fileName: 'Night Drive v2.wav\u201d with \u201cOther v1.wav' };
      const quoted = hint(feed([[bounce('Night Drive v3.wav'), T - 8000], [insight('Night Drive v3.wav', { versus: crafted }), T]]), { hasRoute: () => true });
      expect(quoted?.command).toBe(CHECK_MIX_COMMAND);
      const straight = hint(feed([[bounce('Night "Drive" v3.wav'), T - 8000], [insight('Night "Drive" v3.wav', { versus }), T]]), { hasRoute: () => true });
      expect(straight?.command).toBe(CHECK_MIX_COMMAND);
      expect(routesExactly(compareBouncesCommand('Night Drive v3.wav', 'Night Drive v2.wav'), 'compare_mix_versions',
        { to: 'Night Drive v3.wav', from: 'Night Drive v2.wav' })).toBe(true);
      expect(routesExactly(compareBouncesCommand('Night Drive v3.wav', 'Night Drive v2.wav'), 'compare_mix_versions', { to: 'Night Drive v3.wav' })).toBe(false);
    });

    it('names the file only when the project is unknown', () => {
      const events = feed([[bounce('Mystery.wav', 'mix', 'nope'), T - 3000], [insight('Mystery.wav', { projectId: 'nope' }), T]]);
      expect(hint(events)?.text).toBe('New bounce: Mystery.wav, -9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP), 312 clipped runs. Details?');
    });

    it('formats the measurement with one decimal, plural handling and the -1 dBTP note', () => {
      const f = (integratedLufs: number, truePeakDbtp: number, clipRuns: number) => formatBounceMeasurement({ integratedLufs, truePeakDbtp, clipRuns });
      expect(f(-14.2, -1.1, 0)).toBe('-14.2 LUFS, true peak -1.1 dBTP, no clipping');
      expect(f(-9.84, 0.38, 312)).toBe('-9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP), 312 clipped runs');
      expect(f(-8, -0.5, 1)).toBe('-8.0 LUFS, true peak -0.5 dBTP (over -1 dBTP), 1 clipped run');
      // Decided on the shown value: -0.96 shows as -1.0, which is not over -1.
      expect(f(-12, -0.96, 2)).toBe('-12.0 LUFS, true peak -1.0 dBTP, 2 clipped runs');
      expect(f(-12, -0.94, 0)).toBe('-12.0 LUFS, true peak -0.9 dBTP (over -1 dBTP), no clipping');
      expect(f(-12, -0.04, 0)).toBe('-12.0 LUFS, true peak 0.0 dBTP (over -1 dBTP), no clipping');
      expect(f(-0.04, -20, 0)).toBe('0.0 LUFS, true peak -20.0 dBTP, no clipping');
    });
  });
});
