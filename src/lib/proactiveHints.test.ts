import { describe, expect, it } from 'vitest';
import { matchAgentIntent } from './agentIntent';
import {
  CHECK_MIX_COMMAND, COMPARE_VERSIONS_COMMAND, EXPIRE_MS, MISSING_PLUGINS_COMMAND, SETTLE_MS,
  deriveHint, fileName, nextReviewAt, pickSuggestion, recordEvent, type HintEvent, type HintQuiet,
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
});
