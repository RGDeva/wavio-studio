import { describe, expect, it } from 'vitest';
import { createInsightLog } from './insightLog';
import { openNotesSince, projectChanges, NOT_SEEN, type ProjectChangesDeps } from './projectChanges';
import { createAgentCommandExecutor } from '../agentCommands';
import { REMOTE_READ_ONLY_TOOLS, REMOTE_TOOL_LABELS } from '../remoteReceiver';
import type { MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import type { ReviewVersion } from '../reviewNotes';
import type { PublishedRender } from './noteFollowup';
import { matchAgentIntent } from '../../src/lib/agentIntent';

// Local times, so the expected clock text does not depend on the machine's time zone.
const at = (hour: number, minute: number, day = 24) => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = new Date(2026, 11, 24, 15, 0).getTime();
const HOME = '/Users/sam/Music/Glass Harbor';
const OLD_SUM = 'a'.repeat(64), NEW_SUM = 'b'.repeat(64);
const LEAKS = /\/Users\/|[A-Z]:\\|sha256|[a-f0-9]{12}/;

const note = (commentId: string, author: string, timestampSeconds: number, createdAt: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ commentId, author, text, timestampSeconds, createdAt, resolved: false, ...extra });
const versions = (list: Array<[number, ReturnType<typeof note>[]]>): ReviewVersion[] =>
  list.map(([versionNumber, notes]) => ({ versionId: `pv-${versionNumber}`, versionNumber, notes }));
const MAYA = versions([[3, [note('c0', 'Ari', 30, at(9, 0), 'kick is thin')]], [4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus')]]]);

const PUBLISHED: PublishedRender = { versionNumber: 4, fileName: 'bounce.wav', checksum: OLD_SUM, publishedAt: at(13, 0), filePath: `${HOME}/bounce.wav` };
const row = (fileName: string, modifiedAt: string, folder = 'Bounces', extra: Partial<MixFileRow> = {}): MixFileRow =>
  ({ id: fileName, file_name: fileName, file_path: `${HOME}/${folder}/${fileName}`, modified_at: modifiedAt, project_id: 'p1', ...extra });
const FILES: MixFileRow[] = [
  { id: 'bounce', file_name: 'bounce.wav', file_path: `${HOME}/bounce.wav`, modified_at: at(12, 50), project_id: 'p1' },
  row('Glass Harbor Mix v3.wav', at(11, 42)),
  row('Glass Harbor Mix v5.wav', at(14, 10)),
  row('Lead Vox take 6.wav', at(14, 30), 'Takes', { role: 'vocal_take' }),
  row('Bass.wav', at(14, 40), 'Stems', { role: 'stem' }),
  row('Drums.wav', at(10, 0), 'Stems', { role: 'stem' }),
];

const analysis = (integratedLufs: number | null, truePeakDbtp: number | null): MixAnalysis => ({
  status: 'verified',
  format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate: 44100, channels: 2, frames: 44100 * 90, durationSeconds: 90 },
  loudness: { integratedLufs, momentaryMaxLufs: integratedLufs, shortTermMaxLufs: integratedLufs, loudnessRangeLu: 0 },
  peaks: { samplePeakDbfs: truePeakDbtp, truePeakDbtp, oversampling: 4 },
  clipping: { clippedSamples: 0, clipRuns: 0 }, dcOffset: [0, 0], stereo: null, bands: null, notes: [],
});

function deps(overrides: Partial<ProjectChangesDeps> = {}, notes: ReviewVersion[] = MAYA, files: MixFileRow[] = FILES): ProjectChangesDeps {
  const log = createInsightLog({ now: () => NOW });
  return {
    notes: async () => ({ status: 'read', versions: notes }),
    published: versionId => (versionId === 'pv-4' ? PUBLISHED : null),
    insights: () => log.snapshot('p1'),
    projectFiles: () => files,
    hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM),
    analyze: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-6, -1) : analysis(-14, -9)),
    matchIntent: async text => matchAgentIntent(text),
    current: () => true,
    now: () => NOW,
    ...overrides,
  };
}
const ok = async (promise: ReturnType<typeof projectChanges>) => {
  const result = await promise;
  if ('status' in result) throw new Error(`refused: ${result.reason}`);
  return result;
};
const run = (d: ProjectChangesDeps, input: Partial<Parameters<typeof projectChanges>[1]> = {}) =>
  projectChanges(d, { projectName: 'Glass Harbor', ...input });

describe('project_changes: what Studio recorded or measured since a published version', () => {
  it('reports the new render measured against the published file, the open notes and other changed files', async () => {
    const result = await ok(run(deps()));
    expect(result.summary).toBe('Since you published v4 of Glass Harbor (bounce.wav, 1:00 PM): 1 new render, Glass Harbor Mix v5.wav. '
      + 'Over the whole file it is 8.0 LU quieter than bounce.wav, the file Studio published as v4, and its true peak is 8.0 dB lower. '
      + '1 open collaborator note on v4: Maya at 1:12 \u201cvocal too loud in the chorus\u201d. '
      + '2 other indexed files changed or added: Bass.wav and Lead Vox take 6.wav. '
      + `${NOT_SEEN} Next: Did I address Maya's note?`);
    expect(result.evidence).toEqual([
      `published | v4 | bounce.wav | sha256 ${OLD_SUM.slice(0, 12)} | 1:00 PM | Studio\u2019s publish record on this account`,
      'render | Glass Harbor Mix v5.wav | modified at 2:10 PM | modified after the publish',
      `measured | Glass Harbor Mix v5.wav against bounce.wav, the file Studio published as v4 | whole file | -14.0 LUFS against -6.0 LUFS integrated, true peak -9.0 dBTP against -1.0 dBTP | sha256 ${NEW_SUM.slice(0, 12)} against ${OLD_SUM.slice(0, 12)}`,
      'file | Bass.wav | modified at 2:40 PM',
      'file | Lead Vox take 6.wav | modified at 2:30 PM',
      'note | Maya | published v4 | 1:12 \u201cvocal too loud in the chorus\u201d | not marked resolved in the published review notes',
      `not claimed | ${NOT_SEEN} File times are the index\u2019s modified times, not who changed a file.`,
      "next | Did I address Maya's note?",
    ]);
    // Never says fixed or resolved, never names an instrument as changed.
    expect(result.summary).not.toMatch(/\bfixed\b|\bresolved\b|\bbetter\b/i);
  });

  it('uses Bounce Insight\u2019s measurement of the same bytes instead of measuring again', async () => {
    const measured: string[] = [];
    const result = await ok(run(deps({
      cachedAnalysis: (filePath, checksum) => (filePath.endsWith('v5.wav') && checksum === NEW_SUM ? analysis(-6, -1) : null),
      analyze: async filePath => { measured.push(filePath); return analysis(-6, -1); },
    })));
    expect(measured).toEqual([`${HOME}/bounce.wav`]);
    expect(result.summary).toContain('about as loud as (within 0.5 LU) bounce.wav');
  });

  it('compares from an older published version when asked and lists notes on it and later ones', async () => {
    const withV3 = deps({ published: versionId => (versionId === 'pv-3' ? { ...PUBLISHED, versionNumber: 3, publishedAt: at(9, 30) } : null) });
    const result = await ok(run(withV3, { version: 3 }));
    expect(result.summary).toMatch(/^Since you published v3 of Glass Harbor \(bounce\.wav, 9:30 AM\): 1 new render, Glass Harbor Mix v5\.wav\./);
    // v3's note has resolved: false, so it counts; v3 is not the newest, so each note says its version.
    expect(result.summary).toContain('2 open collaborator notes on v3 or later: Ari on v3 at 0:30 \u201ckick is thin\u201d; Maya on v4 at 1:12');
    // newerRenders counts a render only when it is newer than the published file itself (bounce.wav, 12:50), so
    // Mix v3 (11:42) is not a new render, but its modified time is after the 9:30 publish, so it is a changed file.
    expect(result.evidence).not.toContain('render | Glass Harbor Mix v3.wav | modified at 11:42 AM | modified after the publish');
    expect(result.evidence).toContain('file | Glass Harbor Mix v3.wav | modified at 11:42 AM');
  });

  it('refuses a version that was never published, and a project with no published version', async () => {
    expect(await run(deps(), { version: 9 })).toEqual({ status: 'not_found', reason: 'Glass Harbor has no published v9. The newest published version is v4.' });
    expect(await run(deps({ notes: async () => ({ status: 'none' }) }))).toMatchObject({ status: 'not_found',
      reason: expect.stringMatching(/^Glass Harbor has no published version, so there is nothing to compare against\./) });
    expect(await run(deps({ notes: async () => ({ status: 'failed', reason: 'Published review notes are unavailable right now' }) }))).toEqual({
      status: 'unavailable', reason: 'Wavi couldn\u2019t read the published versions of Glass Harbor (Published review notes are unavailable right now), so it doesn\u2019t know what was published.' });
  });

  it('does not guess renders or files when Studio has no publish record for the version', async () => {
    const result = await ok(run(deps({ published: () => null })));
    expect(result.summary).toMatch(/^Since v4 of Glass Harbor was published: 1 open collaborator note on v4: Maya at 1:12/);
    expect(result.summary).toContain('Not checked: new renders and changed files, because Studio has no publish record for v4 on this account');
    expect(result.summary).not.toMatch(/Mix v5|Bass\.wav/);
  });

  it('does not measure against a published file that changed on disk or a render that changed while measuring', async () => {
    const moved = await ok(run(deps({ hash: async filePath => (filePath.endsWith('bounce.wav') ? 'c'.repeat(64) : NEW_SUM) })));
    expect(moved.summary).toContain('1 new render, Glass Harbor Mix v5.wav (not measured: bounce.wav no longer matches the file Studio published as v4 (its sha256 changed), so Wavi didn\u2019t measure against it).');
    expect(moved.summary).not.toMatch(/LU quieter|LU louder/);
    let calls = 0;
    const racing = await ok(run(deps({ hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : (calls++ ? 'd'.repeat(64) : NEW_SUM)) })));
    expect(racing.summary).toContain('not measured: a render changed on disk while Wavi measured it');
  });

  it('says so when nothing changed since the publish', async () => {
    const result = await ok(run(deps({}, versions([[4, []]]), [FILES[0]])));
    expect(result.summary).toBe(`Since you published v4 of Glass Harbor (bounce.wav, 1:00 PM): no new full mix render. No open collaborator notes on v4. No other indexed file changed. ${NOT_SEEN}`);
    expect(result.evidence.some(line => line.startsWith('next |'))).toBe(false);
  });

  it('gives the phone names only: no paths and no checksum prefixes', async () => {
    const result = await ok(run(deps(), { remote: true }));
    expect(`${result.summary}\n${result.evidence.join('\n')}`).not.toMatch(LEAKS);
  });

  it('stops when the Studio session changes mid-measurement', async () => {
    let live = true;
    const result = await run(deps({ analyze: async () => { live = false; return analysis(-6, -1); }, current: () => live }));
    expect(result).toEqual({ status: 'denied', reason: 'The Studio session changed.' });
  });

  it('keeps next_fixes\u2019 rules for open notes: resolved, own and unknown-on-older notes are left out', () => {
    const notes = versions([
      [3, [note('a', 'Ari', 10, at(9, 0), 'unknown', { resolved: undefined }), note('b', 'Bo', 20, at(9, 0), 'open on v3')]],
      [4, [note('c', 'Cy', 30, at(13, 0), 'resolved', { resolved: true }), note('d', 'Me', 40, at(13, 0), 'mine', { authorIsViewer: true }),
        note('e', 'Di', 50, at(13, 5), 'unknown on newest', { resolved: undefined })]],
    ]);
    expect(openNotesSince(notes, 3).map(item => item.author)).toEqual(['Bo', 'Di']);
    expect(openNotesSince(notes, 4).map(item => item.author)).toEqual(['Di']);
  });
});

describe('project_changes through the executor and the remote allowlist', () => {
  const executor = (overrides: Partial<Parameters<typeof createAgentCommandExecutor>[0]> = {}) => createAgentCommandExecutor({
    session: () => 's1', now: () => NOW,
    project: id => (id === 'p1' ? { name: 'Glass Harbor', source: `${HOME}/Glass Harbor.als` } : null),
    versions: () => [], files: () => [], package: async () => null,
    reviewVersions: async () => MAYA,
    insights: () => createInsightLog({ now: () => NOW }).snapshot('p1'),
    mixCheck: { projectFiles: () => FILES, libraryFiles: () => [] },
    noteFollowup: { published: (_p, versionId) => (versionId === 'pv-4' ? PUBLISHED : null),
      hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM),
      probe: async () => ({ durationSeconds: 90 }), measure: async () => analysis(-6, -1) },
    sendReadiness: { analyze: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-6, -1) : analysis(-14, -9)),
      measure: async () => analysis(-6, -1), publishedAs: () => [] },
    ...overrides,
  });

  it('answers with a verified receipt from the reads note_followup and send_readiness already use', async () => {
    const result = await executor()('project_changes', { projectId: 'p1' }, {});
    expect(result).toMatchObject({ status: 'verified', receipt: { tool: 'project_changes', projectId: 'p1',
      summary: expect.stringMatching(/^Since you published v4 of Glass Harbor/) } });
    expect(await executor()('project_changes', { projectId: 'p1', version: '4' }, {})).toMatchObject({ status: 'verified' });
  });

  it('is unavailable without those reads, and refuses an unknown project', async () => {
    expect(await executor({ sendReadiness: undefined })('project_changes', { projectId: 'p1' }, {}))
      .toEqual({ status: 'unavailable', reason: 'What changed is unavailable.' });
    expect(await executor()('project_changes', { projectId: 'p9' }, {})).toMatchObject({ status: 'not_found' });
  });

  it('is a phone read-only tool with a label', () => {
    expect(REMOTE_READ_ONLY_TOOLS.has('project_changes')).toBe(true);
    expect(REMOTE_TOOL_LABELS.project_changes).toBe('What Changed');
  });
});
