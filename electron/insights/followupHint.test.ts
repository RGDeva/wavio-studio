import { describe, expect, it, vi } from 'vitest';
import { FOLLOWUP_INSIGHT_TYPE, INDEX_WAIT_MS, NOTES_REUSE_MS, caveatTags, createFollowupHint, type FollowupHintDeps, type FollowupHintEvent } from './followupHint';
import { createInsightLog } from './insightLog';
import { hintProject } from './returnDigest';
import type { PublishedRender } from './noteFollowup';
import type { NotesRead } from './nextFixes';
import type { MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import type { ReviewVersion } from '../reviewNotes';
import { matchAgentIntent } from '../../src/lib/agentIntent';
import { selectNote } from './noteFollowup';
import { draftNoteReply } from './noteReplyDraft';
import { formatFollowupHint, recordEvent, deriveHint, routesExactly } from '../../src/lib/proactiveHints';

// Local times, so nothing depends on the machine's time zone.
const at = (hour: number, minute: number) => new Date(2026, 11, 24, hour, minute).getTime();
const iso = (hour: number, minute: number) => new Date(at(hour, minute)).toISOString();
const RUN_STARTED = at(12, 0);
const HOME = '/Users/sam/Music/Glass Harbor';
const OLD_SUM = 'a'.repeat(64), NEW_SUM = 'b'.repeat(64);
const V5 = `${HOME}/Bounces/Glass Harbor Mix v5.wav`;

const PUBLISHED: PublishedRender = { versionNumber: 4, fileName: 'bounce.wav', checksum: OLD_SUM, publishedAt: iso(13, 0), filePath: `${HOME}/bounce.wav` };
const row = (fileName: string, modifiedAt: string, extra: Partial<MixFileRow> = {}): MixFileRow =>
  ({ id: fileName, file_name: fileName, file_path: `${HOME}/Bounces/${fileName}`, modified_at: modifiedAt, project_id: 'p1', ...extra });
const BASE_FILES: MixFileRow[] = [
  { id: 'bounce', file_name: 'bounce.wav', file_path: `${HOME}/bounce.wav`, modified_at: iso(12, 50), project_id: 'p1' },
  row('Glass Harbor Mix v3.wav', iso(11, 42)),
];
const note = (commentId: string, author: string, timestampSeconds: number, createdAt: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ commentId, author, text, timestampSeconds, createdAt, resolved: false, ...extra });
const MAYA: ReviewVersion[] = [{ versionId: 'pv-3', versionNumber: 3, notes: [] },
  { versionId: 'pv-4', versionNumber: 4, notes: [note('c1', 'Maya', 72, iso(13, 30), 'vocal too loud in the chorus')] }];

const analysis = (integratedLufs: number | null, truePeakDbtp: number | null, channels = 1): MixAnalysis => ({
  status: 'verified',
  format: { container: 'wav', encoding: 'pcm_int', bitDepth: 16, sampleRate: 44100, channels, frames: 44100 * 90, durationSeconds: 90 },
  loudness: { integratedLufs, momentaryMaxLufs: integratedLufs, shortTermMaxLufs: integratedLufs, loudnessRangeLu: 0 },
  peaks: { samplePeakDbfs: truePeakDbtp, truePeakDbtp, oversampling: 4 },
  clipping: { clippedSamples: 0, clipRuns: 0 }, dcOffset: [0], stereo: null, bands: null, window: { startSeconds: 60, endSeconds: 84 }, notes: [],
});

type Setup = {
  files?: MixFileRow[];
  notes?: NotesRead;
  published?: PublishedRender | null;
  hashes?: Record<string, string | null>;
  modified?: number | null;
  measureNewer?: MixAnalysis;
  overrides?: Partial<FollowupHintDeps>;
  /** Runs after each fake sleep, e.g. the window's own notes check landing during a wait. */
  onSleep?: (hint: ReturnType<typeof createFollowupHint>) => void;
};

function setup(options: Setup = {}) {
  let clock = at(14, 11);
  let session: string | null = 's1';
  const files = options.files ?? [...BASE_FILES, row('Glass Harbor Mix v5.wav', iso(14, 10))];
  const sent: FollowupHintEvent[] = [];
  const log = createInsightLog({ now: () => clock });
  const reads = vi.fn(async (): Promise<NotesRead> => options.notes ?? { status: 'read', versions: MAYA });
  const measure = vi.fn(async (filePath: string) => (filePath.endsWith('bounce.wav') ? analysis(-14.2, -1.1) : options.measureNewer ?? analysis(-22.16, -9)));
  const deps: FollowupHintDeps = {
    now: () => clock,
    sleep: async ms => { clock += ms; options.onSleep?.(hint); },
    session: () => session,
    runStartedAt: RUN_STARTED,
    projectName: id => (id === 'p1' ? 'Glass Harbor' : null),
    projectFiles: () => files,
    modifiedAt: async () => (options.modified === undefined ? at(14, 10) : options.modified),
    readNotes: reads,
    published: (_projectId, versionId) => (versionId === 'pv-4' ? (options.published === undefined ? PUBLISHED : options.published) : null),
    insights: () => log.snapshot('p1'),
    hash: async filePath => {
      const hashes = options.hashes ?? {};
      if (filePath in hashes) return hashes[filePath];
      return filePath.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM;
    },
    probe: async () => ({ durationSeconds: 90 }),
    measure,
    send: event => sent.push(event),
    ...options.overrides,
  };
  const hint = createFollowupHint(deps);
  return {
    hint, sent, reads, measure, files,
    clock: () => clock,
    advance: (ms: number) => { clock += ms; },
    signOut: () => { session = null; },
    bounce: (filePath = V5, fileName = 'Glass Harbor Mix v5.wav') => hint.bounceMeasured({ projectId: 'p1', filePath, fileName }),
  };
}

describe('follow-up hint after a bounce', () => {
  it('measures the note\u2019s stretch for a new full mix after the publish and sends one quiet hint, names only', async () => {
    const t = setup();
    t.hint.watcherEvent({ type: 'bounce_detected', projectId: 'p1', filePath: V5, role: 'mix' });
    await t.bounce();
    expect(t.sent).toHaveLength(1);
    const [event] = t.sent;
    expect(event).toMatchObject({ type: FOLLOWUP_INSIGHT_TYPE, projectId: 'p1', filePath: V5, fileName: 'Glass Harbor Mix v5.wav', author: 'Maya',
      versionNumber: 4, noteSeconds: 72, caveats: [], key: `c1:${NEW_SUM.slice(0, 12)}` });
    expect(event.loudnessDeltaLu).toBeCloseTo(-7.96, 5);
    // note_followup's own stretch, the note's moment plus or minus 12 s, at background priority in main.
    expect(t.measure.mock.calls.map(call => call[1])).toEqual([{ startSeconds: 60, endSeconds: 84 }, { startSeconds: 60, endSeconds: 84 }]);
    expect(t.reads).toHaveBeenCalledTimes(1);
  });

  it('words the example and its Details routes exactly to draft_note_reply', async () => {
    const t = setup();
    await t.bounce();
    const events = recordEvent([], t.sent[0], 1000);
    const shown = deriveHint(events, { now: 1000, projects: [{ id: 'p1', project_name: 'Glass Harbor' }], dismissed: new Set(),
      quiet: { busy: false, approvalPending: false, choicePending: false, inputHasText: false },
      hasRoute: command => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; } });
    expect(shown?.text).toBe("Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?");
    expect(shown?.command).toBe("Draft a reply to Maya's note");
    expect(routesExactly(shown!.command, 'draft_note_reply', { author: 'Maya' })).toBe(true);
    expect(JSON.stringify(t.sent[0])).not.toMatch(/resolved/);
  });

  it('works for a master after a published master, and skips stems and single tracks', async () => {
    const master = `${HOME}/Bounces/Glass Harbor Master v2.wav`;
    const files = [...BASE_FILES, { id: 'm1', file_name: 'Glass Harbor Master.wav', file_path: `${HOME}/Glass Harbor Master.wav`, modified_at: iso(12, 40), project_id: 'p1' },
      row('Glass Harbor Master v2.wav', iso(14, 10)), row('Kick.wav', iso(14, 10), { role: 'stem' })];
    const t = setup({ files, published: { ...PUBLISHED, fileName: 'Glass Harbor Master.wav', filePath: `${HOME}/Glass Harbor Master.wav` },
      hashes: { [`${HOME}/Glass Harbor Master.wav`]: OLD_SUM } });
    await t.bounce(`${HOME}/Bounces/Kick.wav`, 'Kick.wav');
    expect(t.sent).toEqual([]);
    expect(t.reads).not.toHaveBeenCalled();
    await t.bounce(master, 'Glass Harbor Master v2.wav');
    expect(t.sent.map(event => event.fileName)).toEqual(['Glass Harbor Master v2.wav']);
  });

  it('stays quiet for a render modified before the publish', async () => {
    const t = setup({ files: [...BASE_FILES, row('Glass Harbor Mix v5.wav', iso(12, 55))], modified: at(12, 55) });
    t.hint.watcherEvent({ type: 'bounce_detected', projectId: 'p1', filePath: V5, role: 'mix' });
    await t.bounce();
    expect(t.sent).toEqual([]);
  });

  it('skips a render that was already on disk before the run, found only by the folder scan', async () => {
    const t = setup({ modified: RUN_STARTED - 60_000 });
    t.hint.watcherEvent({ type: 'bounce_detected', projectId: 'p1', filePath: V5, role: 'mix', fromScan: true });
    await t.bounce();
    expect(t.sent).toEqual([]);
    expect(t.reads).not.toHaveBeenCalled();
  });

  it('a live event wins over a scan, and a scanned file written during the run still counts', async () => {
    const live = setup({ modified: RUN_STARTED - 60_000 });
    live.hint.watcherEvent({ type: 'bounce_detected', projectId: 'p1', filePath: V5, fromScan: true });
    live.hint.watcherEvent({ type: 'bounce_detected', projectId: 'p1', filePath: V5 });
    await live.bounce();
    expect(live.sent).toHaveLength(1);
    const scanned = setup({ modified: at(14, 10) });
    scanned.hint.watcherEvent({ type: 'bounce_detected', projectId: 'p1', filePath: V5, fromScan: true });
    await scanned.bounce();
    expect(scanned.sent).toHaveLength(1);
  });

  it('dedupes per note and render content across saves and rescans, with one notes read', async () => {
    const t = setup();
    await t.bounce();
    t.advance(NOTES_REUSE_MS * 3);
    await t.bounce();
    t.hint.watcherEvent({ type: 'bounce_detected', projectId: 'p1', filePath: V5, fromScan: true });
    await t.bounce();
    expect(t.sent).toHaveLength(1);
    expect(t.reads).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no publish record', { published: null }],
    ['the published file changed', { hashes: { [`${HOME}/bounce.wav`]: 'c'.repeat(64) } }],
    ['no open note', { notes: { status: 'read', versions: [{ versionId: 'pv-4', versionNumber: 4, notes: [note('c1', 'Maya', 72, iso(13, 30), 'x', { resolved: true })] }] } }],
    ['the notes read failed', { notes: { status: 'failed', reason: 'offline' } }],
    ['no published versions', { notes: { status: 'none' } }],
    ['the bounce is byte-identical to the published file', { hashes: { [V5]: OLD_SUM } }],
    ['nothing could be measured', { measureNewer: analysis(null, null) }],
  ] as Array<[string, Setup]>)('is silent, not a refusal, when %s', async (_label, options) => {
    const t = setup(options);
    await t.bounce();
    expect(t.sent).toEqual([]);
  });

  it('is silent when note_followup compares a newer render than this bounce', async () => {
    const t = setup({ files: [...BASE_FILES, row('Glass Harbor Mix v5.wav', iso(14, 10)), row('Glass Harbor Mix v6.wav', iso(14, 12))] });
    await t.bounce();
    expect(t.sent).toEqual([]);
  });

  it('waits for the indexer and gives up quietly when the render never shows up', async () => {
    const t = setup({ files: BASE_FILES });
    const started = t.clock();
    await t.bounce();
    expect(t.sent).toEqual([]);
    expect(t.reads).not.toHaveBeenCalled();
    expect(t.clock() - started).toBe(INDEX_WAIT_MS);
    // A row that lands while it waits is used.
    const late = setup({ files: [...BASE_FILES] });
    late.files.length = 2;
    const pending = late.bounce();
    late.files.push(row('Glass Harbor Mix v5.wav', iso(14, 10)));
    await pending;
    expect(late.sent).toHaveLength(1);
  });

  it('reuses a read Studio made in the last 20 s instead of reading again', async () => {
    const t = setup();
    t.hint.notesObserved('p1')({ status: 'read', versions: MAYA });
    t.advance(NOTES_REUSE_MS - 5000);
    await t.bounce();
    expect(t.sent).toHaveLength(1);
    expect(t.reads).not.toHaveBeenCalled();
  });

  it('a recent read without the note is not read again before the floor, then read once', async () => {
    const t = setup();
    let readAt = 0;
    t.reads.mockImplementation(async () => { readAt = t.clock(); return { status: 'read', versions: MAYA }; });
    const observedAt = t.clock();
    t.hint.notesObserved('p1')({ status: 'read', versions: [{ versionId: 'pv-4', versionNumber: 4, notes: [] }] });
    await t.bounce();
    expect(t.reads).toHaveBeenCalledTimes(1);
    expect(readAt).toBeGreaterThanOrEqual(observedAt + NOTES_REUSE_MS);
    expect(t.sent).toHaveLength(1);
  });

  it('uses a read someone else made while it waited for the floor', async () => {
    const t = setup({ onSleep: hint => hint.notesObserved('p1')({ status: 'read', versions: MAYA }) });
    t.hint.notesObserved('p1')({ status: 'failed', reason: 'offline' });
    await t.bounce();
    expect(t.reads).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(1);
  });

  it('sends nothing after sign out or reset, and starts fresh after reset', async () => {
    const t = setup();
    const running = t.bounce();
    t.hint.reset();
    await running;
    expect(t.sent).toEqual([]);
    await t.bounce();
    expect(t.sent).toHaveLength(1);
    const out = setup();
    out.signOut();
    await out.bounce();
    expect(out.sent).toEqual([]);
    expect(out.reads).not.toHaveBeenCalled();
  });

  it('drops a notes read that lands after reset, so the next account reads its own', async () => {
    const t = setup();
    // Account A's read starts, the account switches, then A's answer lands.
    const landed = t.hint.notesObserved('p1');
    t.hint.reset();
    landed({ status: 'read', versions: MAYA });
    await t.bounce();
    expect(t.reads).toHaveBeenCalledTimes(1);
    // A read started after the reset is still reused.
    const u = setup();
    u.hint.reset();
    u.hint.notesObserved('p1')({ status: 'read', versions: MAYA });
    await u.bounce();
    expect(u.reads).not.toHaveBeenCalled();
    expect(u.sent).toHaveLength(1);
  });

  it('matches the measured render to the bounce by path, not by name', async () => {
    // Same name in two folders: note_followup measures the newer Exports file, so the older Bounces one gets no hint.
    const exportsV5 = `${HOME}/Exports/Glass Harbor Mix v5.wav`;
    const files = [...BASE_FILES, row('Glass Harbor Mix v5.wav', iso(14, 5)),
      { ...row('Glass Harbor Mix v5.wav', iso(14, 10)), id: 'exports-v5', file_path: exportsV5 }];
    const t = setup({ files, hashes: { [exportsV5]: 'c'.repeat(64) } });
    await t.bounce(V5);
    expect(t.sent).toEqual([]);
    await t.bounce(exportsV5);
    expect(t.sent.map(event => event.filePath)).toEqual([exportsV5]);
  });

  it('names an author whose reply command routes to this same note when two open-note authors share a first name', async () => {
    const versions: ReviewVersion[] = [{ versionId: 'pv-3', versionNumber: 3, notes: [] }, { versionId: 'pv-4', versionNumber: 4, notes: [
      note('c1', 'Maya', 72, iso(13, 30), 'vocal too loud in the chorus'), note('c2', 'Maya Chen', 30, iso(13, 20), 'kick too soft')] }];
    const t = setup({ notes: { status: 'read', versions } });
    await t.bounce();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ author: 'Maya', key: `c1:${NEW_SUM.slice(0, 12)}` });
    // Details fills "Draft a reply to Maya's note": it routes to author Maya, and draft_note_reply selects Maya's note.
    const shown = deriveHint(recordEvent([], t.sent[0], 1000), { now: 1000, projects: [{ id: 'p1', project_name: 'Glass Harbor' }], dismissed: new Set(),
      quiet: { busy: false, approvalPending: false, choicePending: false, inputHasText: false },
      hasRoute: command => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; } });
    expect(shown?.command).toBe("Draft a reply to Maya's note");
    expect(selectNote(versions, 'Maya')).toMatchObject({ author: 'Maya', note: { commentId: 'c1' } });
    expect(selectNote(versions, 'Maya Chen')).toMatchObject({ author: 'Maya Chen', note: { commentId: 'c2' } });
    const drafted = await draftNoteReply({ notes: async () => ({ status: 'read', versions }), published: v => (v === 'pv-4' ? PUBLISHED : null),
      insights: () => createInsightLog({ now: () => at(14, 11) }).snapshot('p1'), projectFiles: () => t.files,
      hash: async f => (f.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM), probe: async () => ({ durationSeconds: 90 }),
      measure: async f => (f.endsWith('bounce.wav') ? analysis(-14.2, -1.1) : analysis(-22.16, -9)), current: () => true, now: () => at(14, 11) },
    { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(drafted).toMatchObject({ collaborator: 'Maya' });
    // Two authors who only share a first name are still ambiguous for "Maya", so no hint names one of them as "Maya".
    const two: ReviewVersion[] = [{ versionId: 'pv-4', versionNumber: 4, notes: [note('a', 'Maya Chen', 72, iso(13, 30), 'x'), note('b', 'Maya Ortiz', 20, iso(13, 20), 'y')] }];
    expect(selectNote(two, 'Maya')).toMatchObject({ status: 'ambiguous' });
    const u = setup({ notes: { status: 'read', versions: two } });
    await u.bounce();
    expect(u.sent.map(event => event.author)).toEqual(['Maya Chen']);
  });

  it('holds off the return digest like any other hint', () => {
    expect(hintProject({ type: FOLLOWUP_INSIGHT_TYPE, projectId: 'p1' })).toBe('p1');
  });
});

describe('caveatTags', () => {
  it('keeps note_followup\u2019s format, channel and length caveats as short tags and leaves the rest to Details', () => {
    expect(caveatTags([
      'Format changed from WAV 16-bit 44.1 kHz mono to WAV 24-bit 48 kHz stereo.',
      'bounce.wav is mono and Mix v5.wav is stereo, so the loudness difference may be from the channel change: the same audio measures about 3 LU quieter as mono than as stereo.',
      'The renders differ in length by 4.0 s (1:30 and 1:34), so the section around the note may not line up.',
      'Mix v6.wav couldn\u2019t be read, so Wavi compared Mix v5.wav.',
    ])).toEqual(['format changed', 'mono and stereo', 'lengths differ']);
  });

  it('a stereo bounce against a mono published file carries the caveats into the hint', async () => {
    const t = setup({ measureNewer: analysis(-19, -9, 2) });
    await t.bounce();
    expect(t.sent[0].caveats).toEqual(['format changed', 'mono and stereo']);
    expect(formatFollowupHint({ ...t.sent[0] })).toMatch(/\(format changed, mono and stereo\)\. Draft a reply\?$/);
  });
});
