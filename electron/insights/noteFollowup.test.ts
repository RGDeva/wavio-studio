import { describe, expect, it, vi } from 'vitest';
import { createInsightLog } from './insightLog';
import { CANT_HEAR, followupReceipt, loudnessWords, newerRenders, noteFollowup, noteWindow, selectNote, truePeakWords, type NoteFollowupDeps, type PublishedRender } from './noteFollowup';
import { publishRecordFor } from './publishRecord';
import { createAgentCommandExecutor } from '../agentCommands';
import type { MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import type { ReviewVersion } from '../reviewNotes';
import { matchAgentIntent } from '../../src/lib/agentIntent';

// Local times, so the expected clock text does not depend on the machine's time zone.
const at = (hour: number, minute: number, day = 24) => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = new Date(2026, 11, 24, 15, 0).getTime();
const HOME = '/Users/sam/Music/Glass Harbor';
const OLD_SUM = 'a'.repeat(64), NEW_SUM = 'b'.repeat(64);

const note = (commentId: string, author: string, timestampSeconds: number, createdAt: string | undefined, text: string, extra: Record<string, unknown> = {}) =>
  ({ commentId, author, text, timestampSeconds, ...(createdAt ? { createdAt } : {}), resolved: false, ...extra });
const versions = (list: Array<[number, ReturnType<typeof note>[]]>): ReviewVersion[] =>
  list.map(([versionNumber, notes]) => ({ versionId: `pv-${versionNumber}`, versionNumber, notes }));

const PUBLISHED: PublishedRender = { versionNumber: 4, fileName: 'bounce.wav', checksum: OLD_SUM, publishedAt: at(13, 0), filePath: `${HOME}/bounce.wav` };
const row = (fileName: string, modifiedAt: string, folder = 'Bounces', extra: Partial<MixFileRow> = {}): MixFileRow =>
  ({ id: fileName, file_name: fileName, file_path: `${HOME}/${folder}/${fileName}`, modified_at: modifiedAt, project_id: 'p1', ...extra });
const FILES: MixFileRow[] = [
  { id: 'bounce', file_name: 'bounce.wav', file_path: `${HOME}/bounce.wav`, modified_at: at(12, 50), project_id: 'p1' },
  row('Glass Harbor Mix v3.wav', at(11, 42)),
  row('Glass Harbor Mix v5.wav', at(14, 10)),
  row('Glass Harbor Master.wav', at(14, 20)),
];

const analysis = (integratedLufs: number | null, truePeakDbtp: number | null, shortTermMaxLufs: number | null = integratedLufs, window = { startSeconds: 60, endSeconds: 84 }): MixAnalysis => ({
  status: 'verified',
  format: { container: 'wav', encoding: 'pcm_int', bitDepth: 16, sampleRate: 44100, channels: 1, frames: 44100 * 90, durationSeconds: 90 },
  loudness: { integratedLufs, momentaryMaxLufs: integratedLufs, shortTermMaxLufs, loudnessRangeLu: 0 },
  peaks: { samplePeakDbfs: truePeakDbtp, truePeakDbtp, oversampling: 4 },
  clipping: { clippedSamples: 0, clipRuns: 0 }, dcOffset: [0], stereo: null, bands: null, window, notes: [],
});

function deps(overrides: Partial<NoteFollowupDeps> = {}, notes: ReviewVersion[] = versions([[3, []], [4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus')]]])): NoteFollowupDeps {
  const log = createInsightLog({ now: () => NOW });
  return {
    notes: async () => ({ status: 'read', versions: notes }),
    published: versionId => (versionId === 'pv-4' ? PUBLISHED : null),
    insights: () => log.snapshot('p1'),
    projectFiles: () => FILES,
    hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM),
    probe: async () => ({ durationSeconds: 90 }),
    measure: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-14.2, -1.1, -13.5) : analysis(-16, -2, -15.4)),
    matchIntent: async text => matchAgentIntent(text),
    current: () => true,
    now: () => NOW,
    ...overrides,
  };
}

describe('selectNote', () => {
  const list = versions([
    [3, [note('a', 'Maya', 20, at(9, 0), 'old note on v3', { resolved: false }), note('b', 'Maya', 40, at(9, 30), 'unknown on v3', { resolved: undefined })]],
    [4, [note('c', 'Maya', 72, at(13, 30), 'newest'), note('d', 'Maya', 10, at(14, 0), 'resolved', { resolved: true }),
      note('e', 'Maya', 15, at(14, 5), 'mine', { authorIsViewer: true }), note('f', 'Jordan', 30, at(14, 10), 'jordan latest')]],
  ]);

  it('picks the author\u2019s most recent open note, skipping resolved and own notes', () => {
    const picked = selectNote(list, 'maya');
    expect('note' in picked && picked.note.commentId).toBe('c');
  });

  it('keeps an explicitly open note on an older version and drops unknown ones there', () => {
    const picked = selectNote(versions([[3, [note('a', 'Maya', 20, at(9, 0), 'open on v3'), note('b', 'Maya', 40, at(9, 30), 'unknown', { resolved: undefined })]], [4, []]]), 'Maya');
    expect('note' in picked && picked.note.commentId).toBe('a');
  });

  it('matches a first name and refuses two collaborators that share it', () => {
    const two = versions([[1, [note('a', 'Maya Chen', 1, at(9, 0), 'x'), note('b', 'Maya Ortiz', 2, at(9, 1), 'y')]]]);
    expect(selectNote(two, 'Maya')).toMatchObject({ status: 'ambiguous' });
    const picked = selectNote(two, 'Maya Chen');
    expect('note' in picked && picked.note.commentId).toBe('a');
  });

  it('answers not found when the author has no open note', () => {
    expect(selectNote(list, 'Alex')).toEqual({ status: 'not_found', reason: '' });
  });

  it('without an author takes anyone\u2019s newest open note', () => {
    const picked = selectNote(list);
    expect('note' in picked && picked.note.commentId).toBe('f');
  });
});

describe('newerRenders', () => {
  it('takes renders measured or modified after the publish, newest first, same kind, never the published file', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record({ type: 'bounce_insight', projectId: 'p1', fileName: 'Glass Harbor Mix v5.wav', integratedLufs: -16, truePeakDbtp: -2, clipRuns: 0, measuredAt: at(14, 12) });
    log.record({ type: 'bounce_insight', projectId: 'p1', fileName: 'Glass Harbor Mix v3.wav', integratedLufs: -10, truePeakDbtp: 0, clipRuns: 0, measuredAt: at(11, 43) });
    const found = newerRenders({ snapshot: log.snapshot('p1'), files: FILES, published: PUBLISHED });
    expect(found.map(item => [item.file.file_name, item.source])).toEqual([['Glass Harbor Mix v5.wav', 'bounce_insight']]);
  });

  it('compares a master only with masters', () => {
    const found = newerRenders({ snapshot: createInsightLog().snapshot('p1'), files: FILES, published: { ...PUBLISHED, fileName: 'Glass Harbor Master v1.wav', filePath: `${HOME}/Bounces/Glass Harbor Master v1.wav` } });
    expect(found.map(item => item.file.file_name)).toEqual(['Glass Harbor Master.wav']);
  });

  it('skips a logged name that matches more than one indexed file and missing or unmeasurable files', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record({ type: 'bounce_insight', projectId: 'p1', fileName: 'mix.wav', integratedLufs: -16, truePeakDbtp: -2, clipRuns: 0, measuredAt: at(14, 12) });
    const files = [row('mix.wav', at(10, 0)), row('mix.wav', at(10, 0), 'Old Mixes', { id: 'mix2' }),
      row('Glass Harbor Mix v6.mp3', at(14, 30)), row('Glass Harbor Mix v7.wav', at(14, 40), 'Bounces', { local_status: 'missing' })];
    expect(newerRenders({ snapshot: log.snapshot('p1'), files, published: PUBLISHED })).toEqual([]);
  });
});

describe('noteWindow', () => {
  it('is the note time plus or minus 12 s', () => {
    expect(noteWindow(72, [90, 120])).toEqual({ startSeconds: 60, endSeconds: 84, clamped: false });
  });
  it('clamps to the start and to the shorter file', () => {
    expect(noteWindow(5, [90, 90])).toEqual({ startSeconds: 0, endSeconds: 17, clamped: true });
    expect(noteWindow(72, [80, 120])).toEqual({ startSeconds: 60, endSeconds: 80, clamped: true });
  });
  it('refuses a note at or past the end of either file', () => {
    expect(noteWindow(72, [10, 90])).toEqual({ shortest: 10 });
    expect(noteWindow(10, [10.5, 90])).toEqual({ startSeconds: 0, endSeconds: 10.5, clamped: true });
  });
});

describe('wording', () => {
  it('says louder, quieter or about the same with the thresholds Mix Version Compare uses', () => {
    expect(loudnessWords(-16, -14.2)).toBe('1.8 LU quieter than');
    expect(loudnessWords(-13, -14.2)).toBe('1.2 LU louder than');
    expect(loudnessWords(-14, -14.2)).toBe('about as loud as (within 0.5 LU)');
    expect(loudnessWords(null, -14)).toBeNull();
    expect(truePeakWords(-2, -1.1)).toBe('its true peak is 0.9 dB lower');
    expect(truePeakWords(-1, -1.2)).toBe('its true peak is about the same (within 0.5 dB)');
  });

  it('reports measurements only: no resolved, no instrument claim, names only', () => {
    const selected = selectNote(versions([[4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus')]]]), 'Maya');
    if (!('note' in selected)) throw new Error('no note');
    const result = followupReceipt({
      projectName: 'Glass Harbor', selected, published: PUBLISHED,
      newer: { fileName: 'Glass Harbor Mix v5.wav', checksum: NEW_SUM, at: Date.parse(at(14, 12)), source: 'bounce_insight' },
      window: { startSeconds: 60, endSeconds: 84, clamped: false }, older: analysis(-14.2, -1.1), newerAnalysis: analysis(-16, -2),
      skippedSame: [], next: 'Play from 1:12 in Glass Harbor', now: NOW,
    });
    expect(result.summary).toBe('Maya\'s note on published v4 at 1:12: \u201cvocal too loud in the chorus\u201d. Around 1:12 (1:00 to 1:24), Glass Harbor Mix v5.wav is 1.8 LU quieter than '
      + `bounce.wav, the file Studio published as v4, and its true peak is 0.9 dB lower. ${CANT_HEAR} Next: Play from 1:12 in Glass Harbor.`);
    const all = [result.summary, ...result.evidence].join('\n');
    expect(all).not.toMatch(/\/Users|[A-Z]:\\/);
    expect(all).not.toMatch(/(?:note|it) (?:is|was|has been) (?:now )?resolved|you (?:addressed|fixed)|\baddressed\b/i);
    expect(all).not.toMatch(/vocal (?:is|was|got|changed)|bass (?:is|was)/i);
    expect(result.evidence).toContain('stretch | 1:00 to 1:24 (24.0 s) | the note\'s moment plus or minus 12 s');
  });
});

describe('noteFollowup', () => {
  it('measures the published file against the newer render over the note\u2019s stretch', async () => {
    const measure = vi.fn(deps().measure);
    const result = await noteFollowup(deps({ measure }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(result).toMatchObject({ collaborator: 'Maya' });
    expect('summary' in result && result.summary).toContain('Around 1:12 (1:00 to 1:24), Glass Harbor Mix v5.wav is 1.8 LU quieter than bounce.wav');
    expect('summary' in result && result.summary).toMatch(/Next: Play from 1:12 in Glass Harbor\.$/);
    expect(measure.mock.calls).toEqual([[`${HOME}/bounce.wav`, { startSeconds: 60, endSeconds: 84 }],
      [`${HOME}/Bounces/Glass Harbor Mix v5.wav`, { startSeconds: 60, endSeconds: 84 }]]);
  });

  it('offers no play command on the phone, or when the phrase does not route exactly', async () => {
    const phone = await noteFollowup(deps(), { projectName: 'Glass Harbor', author: 'Maya', remote: true });
    expect('summary' in phone && phone.summary).not.toContain('Next:');
    const drifted = await noteFollowup(deps({ matchIntent: async () => ({ tool: 'play_section', fields: { position: '1:12', versionId: 'x' } }) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect('summary' in drifted && drifted.summary).not.toContain('Next:');
    const none = await noteFollowup(deps({ matchIntent: undefined }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect('summary' in none && none.summary).not.toContain('Next:');
  });

  it('refuses honestly when the version was not published from this Studio', async () => {
    const result = await noteFollowup(deps({ published: () => null }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(result).toEqual({ status: 'unavailable', reason: expect.stringContaining('published v4 wasn\u2019t published from this Studio on this account') });
    expect('reason' in result && result.reason).toContain('publish the next version from Studio');
  });

  it('refuses when the published file changed since, without measuring', async () => {
    const measure = vi.fn(deps().measure);
    const result = await noteFollowup(deps({ measure, hash: async () => 'c'.repeat(64) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(result).toEqual({ status: 'unavailable', reason: expect.stringContaining('(bounce.wav) has changed since it was published') });
    expect(measure).not.toHaveBeenCalled();
  });

  it('refuses when the recorded file is outside the project folder now or unreadable', async () => {
    expect(await noteFollowup(deps({ published: () => ({ ...PUBLISHED, filePath: null }) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false }))
      .toMatchObject({ status: 'unavailable', reason: expect.stringContaining('no longer in the project folder') });
    expect(await noteFollowup(deps({ hash: async () => null }), { projectName: 'Glass Harbor', author: 'Maya', remote: false }))
      .toMatchObject({ status: 'unavailable', reason: expect.stringContaining('can\u2019t be read') });
  });

  it('says so when there is no newer render, or only a byte-identical copy', async () => {
    const none = await noteFollowup(deps({ projectFiles: () => FILES.slice(0, 2) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(none).toMatchObject({ status: 'not_found', reason: expect.stringContaining('No mix of Glass Harbor newer than published v4') });
    const copy = await noteFollowup(deps({ hash: async () => OLD_SUM }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(copy).toMatchObject({ status: 'not_found', reason: expect.stringContaining('Glass Harbor Mix v5.wav is byte-identical to it') });
  });

  it('says when the author has no open note, the notes cannot be read or nothing is published', async () => {
    expect(await noteFollowup(deps(), { projectName: 'Glass Harbor', author: 'Alex', remote: false }))
      .toMatchObject({ status: 'not_found', reason: expect.stringMatching(/^Alex has no open note on Glass Harbor/) });
    expect(await noteFollowup(deps({ notes: async () => ({ status: 'failed', reason: 'Published review notes are unavailable right now' }) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false }))
      .toMatchObject({ status: 'unavailable' });
    expect(await noteFollowup(deps({ notes: async () => ({ status: 'none' }) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false }))
      .toMatchObject({ status: 'not_found', reason: 'Glass Harbor has no published versions, so there is no note to follow up.' });
  });

  it('refuses a note past the end of a render and a render changed while measuring', async () => {
    const short = await noteFollowup(deps({ probe: async filePath => ({ durationSeconds: filePath.endsWith('bounce.wav') ? 10 : 90 }) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(short).toMatchObject({ status: 'unavailable', reason: 'Maya\u2019s note is at 1:12, but bounce.wav is only 0:10 long, so there is no stretch around the note to compare.' });
    let calls = 0;
    const flipping = await noteFollowup(deps({ hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : ++calls > 1 ? 'd'.repeat(64) : NEW_SUM) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(flipping).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('changed on disk while Wavi measured') });
  });

  it('stops when the session changes', async () => {
    let live = true;
    const result = await noteFollowup(deps({ hash: async () => { live = false; return OLD_SUM; }, current: () => live }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect(result).toEqual({ status: 'denied', reason: 'The Studio session changed.' });
  });
});

describe('note_followup through the executor', () => {
  function executor(remote = false) {
    const d = deps();
    const exec = createAgentCommandExecutor({
      session: () => 'session', now: () => NOW,
      project: id => (id === 'p1' ? { name: 'Glass Harbor', source: `${HOME}/Glass Harbor.als` } : null),
      versions: () => [], files: () => [], package: async () => null,
      insights: () => d.insights(),
      reviewVersions: async () => versions([[3, []], [4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus')]]]),
      mixCheck: { projectFiles: () => FILES, libraryFiles: () => [] },
      matchIntent: async text => matchAgentIntent(text),
      noteFollowup: { published: (_projectId, versionId) => d.published(versionId), hash: d.hash, probe: d.probe, measure: d.measure },
    });
    return (args: Record<string, unknown>) => exec('note_followup', args, { remote });
  }

  it('returns a verified receipt naming the collaborator, with a play command on the desktop only', async () => {
    const desktop = await executor()({ projectId: 'p1', author: 'Maya' });
    expect(desktop).toMatchObject({ status: 'verified', receipt: { tool: 'note_followup', collaborator: 'Maya' } });
    expect(desktop.status === 'verified' && desktop.receipt.summary).toContain('Next: Play from 1:12 in Glass Harbor.');
    const phone = await executor(true)({ projectId: 'p1', author: 'Maya' });
    expect(phone.status === 'verified' && phone.receipt.summary).not.toContain('Play from');
    expect(JSON.stringify(phone)).not.toContain('/Users/');
  });

  it('is unavailable without the publish records', async () => {
    const exec = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Glass Harbor', source: 'x' }), versions: () => [], files: () => [], package: async () => null });
    expect(await exec('note_followup', { projectId: 'p1' }, {})).toEqual({ status: 'unavailable', reason: 'Note follow-up is unavailable.' });
  });
});

describe('publishRecordFor', () => {
  const preview = { fileId: 'f1', fileName: 'bounce.wav', relativePath: 'bounce.wav', checksum: OLD_SUM.toUpperCase() };
  const base = { accountId: 'did:privy:abc', projectId: 'p1', preview, now: NOW };

  it('records a confirmed publish with the manifest preview and the server version', () => {
    expect(publishRecordFor({ ...base, result: { versionId: 'pv-9', versionNumber: 4, fileCount: 12 } })).toEqual({
      account_id: 'did:privy:abc', version_id: 'pv-9', project_id: 'p1', version_number: 4, preview_file_id: 'f1',
      preview_relative_path: 'bounce.wav', preview_file_name: 'bounce.wav', preview_checksum: OLD_SUM, published_at: new Date(NOW).toISOString(),
    });
    expect(publishRecordFor({ ...base, result: { versionId: 'pv-9' } })?.version_number).toBeNull();
  });

  it('records nothing without an account, a confirmed version, a preview or a real sha256, or with an unsafe path', () => {
    expect(publishRecordFor({ ...base, accountId: null, result: { versionId: 'pv-9' } })).toBeNull();
    expect(publishRecordFor({ ...base, result: { error: 'nope', versionId: 'pv-9' } })).toBeNull();
    expect(publishRecordFor({ ...base, result: {} })).toBeNull();
    expect(publishRecordFor({ ...base, preview: null, result: { versionId: 'pv-9' } })).toBeNull();
    expect(publishRecordFor({ ...base, preview: { ...preview, checksum: null }, result: { versionId: 'pv-9' } })).toBeNull();
    expect(publishRecordFor({ ...base, preview: { ...preview, checksum: 'bounce:abc' }, result: { versionId: 'pv-9' } })).toBeNull();
    expect(publishRecordFor({ ...base, preview: { ...preview, relativePath: '../elsewhere/bounce.wav' }, result: { versionId: 'pv-9' } })).toBeNull();
    expect(publishRecordFor({ ...base, preview: { ...preview, relativePath: '/Users/sam/bounce.wav' }, result: { versionId: 'pv-9' } })).toBeNull();
    expect(publishRecordFor({ ...base, preview: { ...preview, relativePath: null }, result: { versionId: 'pv-9' } })).toBeNull();
  });
});
