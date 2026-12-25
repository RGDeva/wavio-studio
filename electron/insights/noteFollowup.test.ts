import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeMixFile, probeMixFile } from '../mixCheck/analysis';
import { createInsightLog } from './insightLog';
import { CANT_HEAR, followupReceipt, isFullRender, loudnessWords, newerRenders, noteFollowup, noteWindow, selectNote, truePeakWords, type NoteFollowupDeps, type PublishedRender } from './noteFollowup';
import { confirmedPublishRecord, publishRecordFor } from './publishRecord';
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

describe('slice 16/17 audit fixes', () => {
  const ask = (overrides: Partial<NoteFollowupDeps> = {}, notes?: ReviewVersion[], remote = false) =>
    noteFollowup(deps(overrides, notes), { projectName: 'Glass Harbor', author: 'Maya', remote });
  const summaryOf = (result: Awaited<ReturnType<typeof noteFollowup>>) => ('summary' in result ? result.summary : `refused: ${result.reason}`);

  it('M1: a note on an older published version gets the collaborator\u2019s notes, not a play command for the newest version', async () => {
    const olderNote = versions([[3, [note('c1', 'Maya', 72, at(12, 30), 'vocal too loud in the chorus')]], [4, []]]);
    const result = await ask({ published: versionId => (versionId === 'pv-3' ? { ...PUBLISHED, versionNumber: 3 } : null) }, olderNote);
    expect(summaryOf(result)).toContain('Maya\'s note on published v3 at 1:12');
    expect(summaryOf(result)).not.toContain('Play from');
    expect(summaryOf(result)).toMatch(/Next: What did Maya say\?$/);
    // Nothing when that command does not route exactly.
    const drifted = await ask({ published: versionId => (versionId === 'pv-3' ? { ...PUBLISHED, versionNumber: 3 } : null), matchIntent: async () => null }, olderNote);
    expect(summaryOf(drifted)).not.toContain('Next:');
    // The newest version's note still gets Play.
    expect(summaryOf(await ask())).toMatch(/Next: Play from 1:12 in Glass Harbor\.$/);
  });

  it('M4: mono against stereo of identical audio says the format changed and that the loudness gap may be the channel change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-format-'));
    try {
      const sine = (channels: number, seconds: number) => {
        const rate = 8000, frames = seconds * rate, data = Buffer.alloc(frames * 2 * channels);
        for (let i = 0; i < frames; i++) {
          const value = Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 32767 * 0.5);
          for (let c = 0; c < channels; c++) data.writeInt16LE(value, (i * channels + c) * 2);
        }
        const h = Buffer.alloc(44);
        h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
        h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2 * channels, 28); h.writeUInt16LE(2 * channels, 32); h.writeUInt16LE(16, 34);
        h.write('data', 36); h.writeUInt32LE(data.length, 40);
        return Buffer.concat([h, data]);
      };
      mkdirSync(join(dir, 'Bounces'));
      const older = join(dir, 'bounce.wav'), newer = join(dir, 'Bounces', 'Glass Harbor Mix v5.wav');
      writeFileSync(older, sine(1, 90));
      writeFileSync(newer, sine(2, 90));
      const sha = async (filePath: string) => createHash('sha256').update(readFileSync(filePath)).digest('hex');
      const published = { ...PUBLISHED, checksum: await sha(older), filePath: older };
      const files = [{ id: 'b', file_name: 'bounce.wav', file_path: older, modified_at: at(12, 50) }, { id: 'v5', file_name: 'Glass Harbor Mix v5.wav', file_path: newer, modified_at: at(14, 10) }];
      const result = await ask({ published: () => published, projectFiles: () => files, hash: sha, probe: probeMixFile, measure: analyzeMixFile });
      const summary = summaryOf(result);
      expect(summary).toContain('Glass Harbor Mix v5.wav is 3.0 LU louder than bounce.wav');
      expect(summary).toContain('Format changed from 8000 Hz 16-bit mono to 8000 Hz 16-bit stereo.');
      expect(summary).toContain('bounce.wav is mono and Glass Harbor Mix v5.wav is stereo, so the loudness difference may be from the channel change');
      expect('evidence' in result && result.evidence).toEqual(expect.arrayContaining([expect.stringMatching(/^format \| bounce\.wav 8000 Hz 16-bit mono \| Glass Harbor Mix v5\.wav 8000 Hz 16-bit stereo$/)]));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('M4: a sample rate or bit depth change alone gets the format sentence and no channel caveat', () => {
    const selected = selectNote(versions([[4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud')]]]), 'Maya');
    if (!('note' in selected)) throw new Error('no note');
    const hiRes = analysis(-16, -2);
    hiRes.format = { ...hiRes.format, sampleRate: 48000, bitDepth: 24 };
    const result = followupReceipt({ projectName: 'Glass Harbor', selected, published: PUBLISHED,
      newer: { fileName: 'Glass Harbor Mix v5.wav', checksum: NEW_SUM, at: Date.parse(at(14, 12)), source: 'index' },
      window: { startSeconds: 60, endSeconds: 84, clamped: false }, older: analysis(-14.2, -1.1), newerAnalysis: hiRes, skippedSame: [], now: NOW });
    expect(result.summary).toContain('Format changed from 44100 Hz 16-bit mono to 48000 Hz 24-bit mono.');
    expect(result.summary).not.toContain('channel change');
  });

  it('M5: a render bounced before the publish and measured by Bounce Insight after it is not newer', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record({ type: 'bounce_insight', projectId: 'p1', fileName: 'Glass Harbor Mix v3.wav', integratedLufs: -10, truePeakDbtp: 0, clipRuns: 0, measuredAt: at(13, 5) });
    expect(newerRenders({ snapshot: log.snapshot('p1'), files: [row('Glass Harbor Mix v3.wav', at(11, 0))], published: PUBLISHED })).toEqual([]);
    // After the published file's own modified time too, when that is later than the publish record.
    const touched = [{ ...FILES[0], modified_at: at(14, 30) }, row('Glass Harbor Mix v5.wav', at(14, 10))];
    expect(newerRenders({ snapshot: log.snapshot('p1'), files: touched, published: PUBLISHED })).toEqual([]);
    // A render modified after the publish still counts, and Bounce Insight's time annotates it.
    log.record({ type: 'bounce_insight', projectId: 'p1', fileName: 'Glass Harbor Mix v5.wav', integratedLufs: -16, truePeakDbtp: -2, clipRuns: 0, measuredAt: at(14, 12) });
    expect(newerRenders({ snapshot: log.snapshot('p1'), files: FILES, published: PUBLISHED }).map(item => [item.file.file_name, item.source, item.at]))
      .toEqual([['Glass Harbor Mix v5.wav', 'bounce_insight', Date.parse(at(14, 12))]]);
  });

  it('L1: single tracks exported into Exports or Bounces are not renders of the project', () => {
    const files = [row('Kick.wav', at(14, 31), 'Exports'), row('Lead Vox.wav', at(14, 30)), row('Glass Harbor 2.wav', at(14, 32), 'Exports')];
    expect(newerRenders({ snapshot: createInsightLog().snapshot('p1'), files, published: PUBLISHED })).toEqual([]);
    expect(newerRenders({ snapshot: createInsightLog().snapshot('p1'), files: [...files, row('Glass Harbor Mix v5.wav', at(14, 10))], published: PUBLISHED })
      .map(item => item.file.file_name)).toEqual(['Glass Harbor Mix v5.wav']);
    expect(isFullRender({ file_name: 'Kick.wav', role: 'stem' })).toBe(false);
    expect(isFullRender({ file_name: 'Lead Vox take 5.wav', role: null })).toBe(false);
    expect(isFullRender({ file_name: 'bounce 2.wav', role: 'unknown' })).toBe(true);
    expect(isFullRender({ file_name: 'Glass Harbor.wav', role: 'mix' })).toBe(true);
  });

  it('L2: renders that differ in length by more than a second say the section may not line up', async () => {
    const result = await ask({ probe: async filePath => ({ durationSeconds: filePath.endsWith('bounce.wav') ? 90 : 80 }) });
    expect(summaryOf(result)).toContain('The renders differ in length by 10.0 s (1:30 and 1:20), so the section around the note may not line up.');
    const close = await ask({ probe: async filePath => ({ durationSeconds: filePath.endsWith('bounce.wav') ? 90 : 89.5 }) });
    expect(summaryOf(close)).not.toContain('differ in length');
  });

  it('L3: a newest render that cannot be read is named, with the one compared instead', async () => {
    const files = [...FILES, row('Glass Harbor Mix v6.wav', at(14, 40))];
    const result = await ask({ projectFiles: () => files, hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : filePath.endsWith('v6.wav') ? null : NEW_SUM) });
    expect(summaryOf(result)).toContain('Glass Harbor Mix v6.wav couldn\u2019t be read, so Wavi compared Glass Harbor Mix v5.wav.');
    expect('evidence' in result && result.evidence).toContain('skipped | Glass Harbor Mix v6.wav | couldn\u2019t be read');
    const none = await ask({ projectFiles: () => files, hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : null) });
    expect(none).toMatchObject({ status: 'not_found', reason: expect.stringContaining('Glass Harbor Mix v6.wav, Glass Harbor Mix v5.wav couldn\u2019t be read.') });
  });

  it('L6: the phone gets no checksum prefixes; the desktop keeps them', async () => {
    const phone = await ask({}, undefined, true);
    expect(JSON.stringify(phone)).not.toMatch(/sha256|aaaaaaaaaaaa|bbbbbbbbbbbb/);
    expect('evidence' in phone && phone.evidence).toContain(`published render | bounce.wav | matches what Studio published as v4 at 1:00 PM`);
    const desktop = await ask();
    expect('evidence' in desktop && desktop.evidence.join('\n')).toContain('sha256 aaaaaaaaaaaa matches what Studio published as v4');
    expect('evidence' in desktop && desktop.evidence.join('\n')).toContain('sha256 bbbbbbbbbbbb');
  });
});

describe('publish record audit fixes', () => {
  const preview = { fileId: 'f1', fileName: 'bounce.wav', relativePath: 'bounce.wav', checksum: OLD_SUM, filePath: `${HOME}/bounce.wav` };
  const base = { accountId: 'did:privy:abc', projectId: 'p1', preview, now: NOW };

  it('M3: records nothing for an "already up to date" answer or one that did not create a version', () => {
    expect(publishRecordFor({ ...base, result: { versionId: 'pv-3', versionNumber: 3, skipped: true } })).toBeNull();
    expect(publishRecordFor({ ...base, result: { versionId: 'pv-3', versionNumber: 3, created: false } })).toBeNull();
    expect(publishRecordFor({ ...base, result: { versionId: 'pv-4', versionNumber: 4, created: true } })).not.toBeNull();
  });

  it('L4: records only while the preview on disk still hashes to the checksum the manifest sent', async () => {
    const result = { versionId: 'pv-4', versionNumber: 4, created: true };
    expect(await confirmedPublishRecord({ ...base, result, hash: async () => OLD_SUM })).toMatchObject({ version_id: 'pv-4', preview_checksum: OLD_SUM });
    // Same size and modified time, different bytes: the index kept the old upload, so nothing is recorded.
    expect(await confirmedPublishRecord({ ...base, result, hash: async () => NEW_SUM })).toBeNull();
    expect(await confirmedPublishRecord({ ...base, result, hash: async () => null })).toBeNull();
    expect(await confirmedPublishRecord({ ...base, result, hash: async () => { throw new Error('EACCES'); } })).toBeNull();
    expect(await confirmedPublishRecord({ ...base, preview: { ...preview, filePath: null }, result, hash: async () => OLD_SUM })).toBeNull();
    expect(await confirmedPublishRecord({ ...base, result: { ...result, skipped: true }, hash: async () => OLD_SUM })).toBeNull();
  });
});
