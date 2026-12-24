import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor } from '../agentCommands';
import { REMOTE_READ_ONLY_TOOLS } from '../remoteReceiver';
import { createStudioActionExecutor, studioCapabilities } from '../studioActions';
import { analyzeMixFile, type BandEnergy, type MixAnalysis } from './analysis';
import type { MixFileRow } from './mixCheck';
import {
  compareMixVersions, CORRELATION_SAME, detailSentences, DURATION_SAME_SECONDS, groupMixVersions, headline, LOUDNESS_SAME_LU,
  LRA_SAME_LU, MIX_VERSIONS_HONESTY, normalizeMixTitle, pickVersionPair, PLR_SAME_DB, TRUE_PEAK_SAME_DB, versionDeltas,
} from './mixVersions';
import { sine, wav } from './__tests__/wavFixture';

const root = mkdtempSync(join(tmpdir(), 'wavi-mix-versions-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const projectFolder = join(root, 'Night Drive');
mkdirSync(join(projectFolder, 'Bounces'), { recursive: true });

function indexed(name: string, audio: Buffer | null, extra: Partial<MixFileRow> = {}): MixFileRow {
  const filePath = join(projectFolder, 'Bounces', name);
  if (audio) writeFileSync(filePath, audio);
  return { id: `id-${name}`, file_path: filePath, file_name: name, role: null, local_status: 'present', modified_at: '2026-12-20T10:00:00Z', project_id: 'night-drive', ...extra };
}

// Three bounces of one song. v3 is louder, carries more low end and runs 1.5 s longer.
const v1 = indexed('Night Drive Mix v1.wav', wav({ seconds: 4, signal: (c, f) => sine(1000, 0.05)(c, f) + sine(60, 0.05)(c, f) }), { modified_at: '2026-12-18T10:00:00Z' });
const v2 = indexed('Night Drive Mix v2.wav', wav({ seconds: 4, signal: (c, f) => sine(1000, 0.1)(c, f) + sine(60, 0.05)(c, f) }), { modified_at: '2026-12-20T10:00:00Z' });
const v3 = indexed('Night Drive Mix v3.wav', wav({ seconds: 5.5, signal: (c, f) => sine(1000, 0.2)(c, f) + sine(60, 0.4)(c, f) }), { modified_at: '2026-12-22T10:00:00Z' });
// Another song in the same project, with its own v2.
const otherV1 = indexed('Glass Harbor Master v1.wav', wav({ seconds: 2, signal: sine(500, 0.1) }), { modified_at: '2026-12-10T10:00:00Z' });
const otherV2 = indexed('Glass Harbor Master v2.wav', wav({ seconds: 2, signal: sine(500, 0.2) }), { modified_at: '2026-12-11T10:00:00Z' });
const stem = indexed('Night Drive Vocal Stem v3.wav', wav({ seconds: 1, signal: sine(300, 0.1) }), { modified_at: '2026-12-23T10:00:00Z' });
const rows = [v1, v2, v3, otherV1, otherV2, stem];
const outside = join(root, 'Secret Master v9.wav');
writeFileSync(outside, wav({ seconds: 1, signal: sine(1000, 0.5) }));

function setup(projectRows: MixFileRow[] = rows, analyze: (filePath: string) => Promise<MixAnalysis | { status: 'unsupported' | 'unavailable'; reason: string }> = analyzeMixFile) {
  const spy = vi.fn(analyze);
  const command = createAgentCommandExecutor({
    session: () => 'session',
    project: id => (id === 'night-drive' ? { name: 'Night Drive', source: join(projectFolder, 'Night Drive.als') } : null),
    versions: () => [], files: () => [], package: async () => null,
    mixVersions: { projectFiles: id => (id === 'night-drive' ? projectRows : []), analyze: spy },
  });
  return { command, spy };
}

const BAND_LABELS: Array<[BandEnergy['id'], string, number, number | null]> = [
  ['low', 'low end (below 120 Hz)', 0, 120], ['low_mid', 'low-mids (120 to 500 Hz)', 120, 500], ['mid', 'mids (500 Hz to 2 kHz)', 500, 2000],
  ['high_mid', 'upper mids (2 to 6 kHz)', 2000, 6000], ['high', 'highs (above 6 kHz)', 6000, null],
];

/** A hand-built analysis, so thresholds can be tested to the tenth of a dB without rendering audio. */
function fake(o: { lufs?: number | null; tp?: number | null; lra?: number | null; clipRuns?: number; seconds?: number; corr?: number | null; bands?: number[]; sampleRate?: number } = {}): MixAnalysis {
  const seconds = o.seconds ?? 200;
  const sampleRate = o.sampleRate ?? 48_000;
  return {
    status: 'verified',
    format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate, channels: 2, frames: Math.round(seconds * sampleRate), durationSeconds: seconds },
    loudness: { integratedLufs: o.lufs === undefined ? -10 : o.lufs, momentaryMaxLufs: -6, shortTermMaxLufs: -8, loudnessRangeLu: o.lra === undefined ? 6 : o.lra },
    peaks: { samplePeakDbfs: -1, truePeakDbtp: o.tp === undefined ? -1 : o.tp, oversampling: 4 },
    clipping: { clippedSamples: (o.clipRuns ?? 0) * 2, clipRuns: o.clipRuns ?? 0 },
    dcOffset: [0, 0],
    stereo: { correlation: o.corr === undefined ? 0.8 : o.corr, sideToMidDb: -12, effectivelyMono: false },
    bands: BAND_LABELS.map(([id, label, lowHz, highHz], n) => ({ id, label, lowHz, highHz, relativeDb: (o.bands ?? [-6, -8, -7, -10, -14])[n] })),
    notes: [],
  };
}

describe('title normalization', () => {
  it.each([
    ['Night Drive v3.wav', 'night drive', 3, 'v3'],
    ['Night Drive - Mix v03 (Final).wav', 'night drive', 3, 'v03'],
    ['Night Drive version 2.wav', 'night drive', 2, 'version 2'],
    ['Night_Drive_Master_03.wav', 'night drive', 3, 'Master_03'],
    ['Night Drive_03.wav', 'night drive', 3, '_03'],
    ['Night Drive 07.wav', 'night drive', 7, '07'],
    ['Night Drive Mix 3.wav', 'night drive', 3, 'Mix 3'],
    ['Night Drive v2.1.wav', 'night drive', 2.1, 'v2.1'],
    ['Night Drive Final Final.wav', 'night drive', null, null],
    ['Night Drive Mix (2).wav', 'night drive', null, null],
    ['Night Drive 2026-12-20 master.wav', 'night drive', null, null],
    ['Night Drive 20261220 master.wav', 'night drive', null, null],
    ['Night Drive Dec 20 mix.wav', 'night drive', null, null],
    ['Night Drive 12.20.26 bounce.wav', 'night drive', null, null],
    ['Night Drive [2026-12-20 101112].wav', 'night drive', null, null],
    ['Night Drive Instrumental v2.wav', 'night drive instrumental', 2, 'v2'],
    ['Mix v3.wav', '', 3, 'v3'],
  ])('%s groups as “%s”, version %s', (name, key, version, marker) => {
    expect(normalizeMixTitle(name)).toMatchObject({ key, version, marker });
  });

  it('keeps the file casing for receipts', () => {
    expect(normalizeMixTitle('Night Drive MIX v4.wav').title).toBe('Night Drive');
  });
});

describe('grouping and ordering', () => {
  it('groups renders by title, leaves stems out and orders by version number when every file has one', () => {
    const groups = groupMixVersions(rows);
    expect(groups.map(group => group.key).sort()).toEqual(['glass harbor', 'night drive']);
    const night = groups.find(group => group.key === 'night drive')!;
    expect(night.basis).toBe('version number');
    expect(night.versions.map(entry => entry.file.file_name)).toEqual([v1.file_name, v2.file_name, v3.file_name]);
  });

  it('orders v10 after v9 even when v9 was touched later', () => {
    const v9 = indexed('Song v9.wav', null, { modified_at: '2026-12-22T00:00:00Z' });
    const v10 = indexed('Song v10.wav', null, { modified_at: '2026-12-01T00:00:00Z' });
    const [group] = groupMixVersions([v10, v9]);
    expect(group.versions.map(entry => entry.version)).toEqual([9, 10]);
    expect(group.basis).toBe('version number');
  });

  it('falls back to modified time, and says so, when any file lacks a version number', () => {
    const final = indexed('Song Final.wav', null, { modified_at: '2026-12-22T00:00:00Z' });
    const finalFinal = indexed('Song Final Final.wav', null, { modified_at: '2026-12-23T00:00:00Z' });
    const vTwo = indexed('Song v2.wav', null, { modified_at: '2026-12-21T00:00:00Z' });
    const [group] = groupMixVersions([finalFinal, vTwo, final]);
    expect(group.basis).toBe('modified time');
    expect(group.versions.map(entry => entry.file.file_name)).toEqual(['Song v2.wav', 'Song Final.wav', 'Song Final Final.wav']);
    const pair = pickVersionPair([finalFinal, vTwo, final], 'Song', {});
    expect(pair).toMatchObject({ to: { file: { file_name: 'Song Final Final.wav' } }, from: { file: { file_name: 'Song Final.wav' } } });
    if (!('status' in pair)) expect(pair.why).toContain('ordered by modified time');
  });

  it('skips missing files and names a newer render it cannot measure', () => {
    const gone = indexed('Night Drive Mix v5.wav', null, { local_status: 'missing', modified_at: '2026-12-24T00:00:00Z' });
    const mp3 = indexed('Night Drive Mix v4.mp3', null, { modified_at: '2026-12-23T00:00:00Z' });
    const pair = pickVersionPair([v1, v2, v3, mp3, gone], 'Night Drive', {});
    expect(pair).toMatchObject({ to: { file: { file_name: v3.file_name } }, from: { file: { file_name: v2.file_name } } });
    if (!('status' in pair)) expect(pair.why).toContain('Skipped newer Night Drive Mix v4.mp3: not WAV or AIFF.');
  });
});

describe('picking a pair', () => {
  it('defaults to the newest render’s group, newest against the one before, and says why it picked that group', () => {
    const pair = pickVersionPair(rows, 'Night Drive', {});
    expect(pair).toMatchObject({ to: { file: { file_name: v3.file_name } }, from: { file: { file_name: v2.file_name } } });
    if ('status' in pair) return;
    expect(pair.why).toContain('Picked “Night Drive” because it has the newest render (Night Drive Mix v3.wav');
    expect(pair.why).toContain('the newest of 3 indexed versions of “Night Drive” and the one just before it, ordered by version number');
  });

  it.each([
    [{ from: 'v1' }, v3, v1],
    [{ to: 'v2' }, v2, v1],
    [{ from: 'Mix v1', to: 'Mix v2' }, v2, v1],
    [{ from: 'Night Drive Mix v1.wav', to: 'Night Drive v3' }, v3, v1],
    [{ from: 'version 1' }, v3, v1],
    [{ from: 'first' }, v3, v1],
    [{ from: 'the previous version', to: 'v3' }, v3, v2],
    [{ from: 'Glass Harbor v1', to: 'Glass Harbor v2' }, otherV2, otherV1],
    [{ to: v2.file_path }, v2, v1],
  ])('resolves %j among indexed renders', (args, to, from) => {
    expect(pickVersionPair(rows, 'Night Drive', args)).toMatchObject({ to: { file: { file_name: to.file_name } }, from: { file: { file_name: from.file_name } } });
  });

  it('looks for an unqualified version in the newest mix first, then in the song the other side names', () => {
    expect(pickVersionPair(rows, 'Night Drive', { from: 'v1' })).toMatchObject({ from: { file: { file_name: v1.file_name } } });
    expect(pickVersionPair(rows, 'Night Drive', { from: 'v1', to: 'Glass Harbor v2' })).toMatchObject({ from: { file: { file_name: otherV1.file_name } } });
  });

  it('asks which one when a version name matches several renders, listing the candidates', () => {
    // A mix and a master of the same song, both v2.
    const masterV2 = indexed('Night Drive Master v2.wav', null, { modified_at: '2026-12-20T12:00:00Z' });
    const result = pickVersionPair([...rows, masterV2], 'Night Drive', { from: 'v2' });
    expect(result).toMatchObject({ status: 'ambiguous' });
    if ('status' in result) expect(result.reason).toBe('More than one indexed render matches “v2”: Night Drive Mix v2.wav, Night Drive Master v2.wav. Say which one, for example by its file name.');
    // Two other songs share a v5 that the newest mix does not have.
    const a = indexed('Glass Harbor Master v5.wav', null), b = indexed('Neon Coast Mix v5.wav', null);
    const across = pickVersionPair([...rows, a, b], 'Night Drive', { from: 'v5' });
    expect(across).toMatchObject({ status: 'ambiguous', reason: expect.stringContaining('Glass Harbor Master v5.wav, Neon Coast Mix v5.wav') });
    // An exact title wins over a title that only contains the words.
    const late = indexed('Late Night Drive Mix v2.wav', null);
    expect(pickVersionPair([...rows, late], 'Night Drive', { from: 'Night Drive v2' })).toMatchObject({ from: { file: { file_name: v2.file_name } } });
    expect(pickVersionPair([...rows, masterV2], 'Night Drive', { from: 'Night Drive Master v2.wav' })).toMatchObject({ from: { file: { file_name: 'Night Drive Master v2.wav' } } });
  });

  it('is not_found with a clear sentence when only one version exists', () => {
    const solo = indexed('Lonely Master.wav', null);
    const result = pickVersionPair([solo], 'Lonely', {});
    expect(result).toEqual({ status: 'not_found', reason: expect.stringContaining('Only one version of “Lonely” is indexed: Lonely Master.wav. Bounce another version') });
    // Another song with versions is named so the producer can ask for it.
    const withOthers = pickVersionPair([otherV1, otherV2, { ...solo, modified_at: '2026-12-30T00:00:00Z' }], 'Night Drive', {});
    expect(withOthers).toMatchObject({ status: 'not_found', reason: expect.stringContaining('Other mixes with more than one version: “Glass Harbor” (2).') });
  });

  it('is not_found with no renders, for an unknown name, or when nothing is newer than `from`', () => {
    expect(pickVersionPair([stem], 'Night Drive', {})).toMatchObject({ status: 'not_found', reason: expect.stringContaining('No render found') });
    expect(pickVersionPair(rows, 'Night Drive', { from: 'Midnight City' })).toMatchObject({ status: 'not_found' });
    expect(pickVersionPair(rows, 'Night Drive', { from: 'Night Drive v7' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('version 7') });
    expect(pickVersionPair(rows, 'Night Drive', { from: 'Night Drive v3' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('newest indexed version') });
    expect(pickVersionPair(rows, 'Night Drive', { to: 'Night Drive v1' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('oldest indexed version') });
  });

  it('refuses a typed path that is not an indexed render, and the same render on both sides', () => {
    expect(pickVersionPair(rows, 'Night Drive', { to: outside })).toMatchObject({ status: 'denied', reason: expect.stringContaining('does not open a typed path') });
    expect(pickVersionPair(rows, 'Night Drive', { from: 'Night Drive v2', to: v2.file_name })).toMatchObject({ status: 'denied' });
  });

  it('is unsupported when only one version of the group is WAV or AIFF', () => {
    const mp3 = indexed('Solo Mix v2.mp3', null, { modified_at: '2026-12-23T00:00:00Z' });
    const wavOne = indexed('Solo Mix v1.wav', null);
    expect(pickVersionPair([wavOne, mp3], 'Solo', {})).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('only Solo Mix v1.wav is WAV or AIFF') });
  });
});

describe('deltas and wording', () => {
  it('reads changes below every threshold as about the same', () => {
    const older = fake();
    const newer = fake({ lufs: -10 + LOUDNESS_SAME_LU - 0.1, tp: -1 + TRUE_PEAK_SAME_DB - 0.1, lra: 6 + LRA_SAME_LU - 0.1,
      corr: 0.8 - CORRELATION_SAME + 0.05, seconds: 200 + DURATION_SAME_SECONDS - 0.2, bands: [-5.5, -8, -7, -10, -14] });
    const d = versionDeltas(newer, older);
    expect(Math.abs(d.plrDb!)).toBeLessThan(PLR_SAME_DB);
    expect(headline('v3', 'v2', d)).toBe('v3 is about the same loudness as v2, with about the same peak-to-loudness ratio.');
    const details = detailSentences('v3', 'v2', newer, older, d).join(' ');
    expect(details).toContain('Integrated loudness is about the same (-10.0 and -9.6 LUFS).');
    expect(details).toContain('True peak is about the same');
    expect(details).toContain('Loudness range is about the same');
    expect(details).toContain('Peak-to-loudness ratio (true peak minus integrated loudness) is about the same');
    expect(details).toContain('Neither has clip runs.');
    expect(details).toContain('With loudness matched, the coarse band balance is within 1 dB in every band.');
    expect(details).toContain('Same length within 1 s (3:20).');
    expect(details).toContain('Stereo correlation is about the same (0.80 and 0.75).');
  });

  it('leads with louder, less peak-to-loudness ratio and the biggest band change', () => {
    // v3: 1.8 LU louder, true peak 0.3 dB higher, so PLR falls by 1.5 dB; low end up 2.4 dB.
    const older = fake({ lufs: -9.8, tp: -1.2 });
    const newer = fake({ lufs: -8.0, tp: -0.9, lra: 4, clipRuns: 12, bands: [-3.6, -8, -7, -10, -15.5], corr: 0.6 });
    const d = versionDeltas(newer, older);
    expect(headline('v3', 'v2', d)).toBe('v3 is 1.8 LU louder than v2 with 1.5 dB less peak-to-loudness ratio, so it measures as more compressed or limited. Low end is up 2.4 dB.');
    const details = detailSentences('v3', 'v2', newer, older, d).join(' ');
    expect(details).toContain('Integrated loudness went from -9.8 to -8.0 LUFS (+1.8 LU).');
    expect(details).toContain('Loudness range went from 6.0 to 4.0 LU (-2.0 LU).');
    expect(details).toContain('Peak-to-loudness ratio (true peak minus integrated loudness) went from 8.6 to 7.1 dB (-1.5 dB); a lower ratio measures more compression or limiting');
    expect(details).toContain('Clip runs went from 0 to 12; check the limiter ceiling');
    expect(details).toContain('With loudness matched, v3 has 2.4 dB more low end (below 120 Hz), 1.5 dB less highs (above 6 kHz).');
    expect(details).toContain('Stereo correlation went from 0.80 to 0.60 (wider image).');
  });

  it('says a higher peak-to-loudness ratio measures less compression, and plural bands read “are”', () => {
    const d = versionDeltas(fake({ lufs: -12, tp: -1, bands: [-6, -8, -7, -8, -14] }), fake({ lufs: -10, tp: -1 }));
    expect(headline('v4', 'v3', d)).toBe('v4 is 2.0 LU quieter than v3 with 2.0 dB more peak-to-loudness ratio, so it measures as less compressed or limited. Upper mids are up 2.0 dB.');
  });

  it('flags a length change over 1 s as an edit or a different tail, and a format change', () => {
    const longer = versionDeltas(fake({ seconds: 204.2 }), fake());
    expect(detailSentences('v3', 'v2', fake({ seconds: 204.2 }), fake(), longer)).toContain('v3 is 4.2 s longer: an edit or a longer tail.');
    const shorter = versionDeltas(fake({ seconds: 190 }), fake());
    expect(detailSentences('v3', 'v2', fake({ seconds: 190 }), fake(), shorter)).toContain('v3 is 10.0 s shorter: an edit or a shorter tail.');
    const rate = fake({ sampleRate: 44_100 });
    expect(detailSentences('v3', 'v2', rate, fake(), versionDeltas(rate, fake()))).toContain('Format changed from 48000 Hz 24-bit stereo to 44100 Hz 24-bit stereo.');
  });

  it('says loudness could not be compared when one version has no gated audio', () => {
    const d = versionDeltas(fake({ lufs: null, tp: null }), fake());
    expect(headline('v3', 'v2', d)).toBe('v3 and v2 could not be compared for loudness because one of them has no gated audio.');
  });
});

describe('compare_mix_versions on fixture WAVs', () => {
  it('measures the two newest versions one after the other and reports what changed', async () => {
    let running = 0, maxRunning = 0;
    const { command, spy } = setup(rows, async filePath => {
      running += 1; maxRunning = Math.max(maxRunning, running);
      try { return await analyzeMixFile(filePath); } finally { running -= 1; }
    });
    const result = await command('compare_mix_versions', { projectId: 'night-drive' });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(spy.mock.calls.map(call => call[0])).toEqual([v3.file_path, v2.file_path]);
    expect(maxRunning).toBe(1);
    const { summary, evidence, filePath, tool } = result.receipt;
    expect(tool).toBe('compare_mix_versions');
    expect(filePath).toBe(v3.file_path);
    expect(summary).toMatch(/^v3 is [\d.]+ LU louder than v2/);
    // The headline names the largest band change; the 60 Hz part grew, so low end is among them.
    expect(summary).toMatch(/compressed or limited\. (?:Low end|Low-mids|Mids|Upper mids|Highs) (?:is|are) (?:up|down) [\d.]+ dB\./);
    expect(summary).toMatch(/With loudness matched, v3 has .*?[\d.]+ dB more low end \(below 120 Hz\)/);
    expect(summary).toContain('v3 is 1.5 s longer: an edit or a longer tail.');
    expect(summary.endsWith(MIX_VERSIONS_HONESTY)).toBe(true);
    // No verdict anywhere but the closing disclaimer.
    expect(summary.replace(MIX_VERSIONS_HONESTY, '')).not.toMatch(/\b(?:better|worse|improved|good|bad)\b/i);
    expect(evidence[0]).toBe('picked | to Night Drive Mix v3.wav (v3); from Night Drive Mix v2.wav (v2); newest and the one before it; ordered by version number');
    expect(evidence.some(line => line.startsWith('plr delta | '))).toBe(true);
    expect(evidence.some(line => line.startsWith('to file | ' + v3.file_path))).toBe(true);
    expect(evidence.some(line => line.startsWith('from file | ' + v2.file_path))).toBe(true);
  });

  it('never reads a typed path outside the index', async () => {
    const { command, spy } = setup();
    expect(await command('compare_mix_versions', { projectId: 'night-drive', to: outside })).toMatchObject({ status: 'denied' });
    expect(await command('compare_mix_versions', { projectId: 'night-drive', from: 'Secret Master v9.wav' })).toMatchObject({ status: 'not_found' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('passes an analyser failure through with the file name', async () => {
    const { command } = setup(rows, async () => ({ status: 'unavailable', reason: 'The file could not be read.' }));
    expect(await command('compare_mix_versions', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('Night Drive Mix v3.wav') });
  });

  it('is unavailable without the dependency and runs through the action executor with schema checks', async () => {
    const bare = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Night Drive', source: '' }), versions: () => [], files: () => [], package: async () => null });
    expect(await bare('compare_mix_versions', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable' });
    const { command } = setup(rows, async () => fake());
    const execute = createStudioActionExecutor({
      navigateToComment: async () => ({ status: 'not_found' as const }), playLatestMix: async () => ({ status: 'not_found' as const }),
      runSavedSkill: () => ({ status: 'not_found' as const, reason: '' }), agentCommand: command,
    });
    expect(await execute({ version: 1, tool: 'compare_mix_versions', arguments: { projectId: 'night-drive', from: 'v1', to: 'Night Drive v3' } })).toMatchObject({ status: 'verified' });
    expect(await execute({ version: 1, tool: 'compare_mix_versions', arguments: { projectId: 'night-drive', path: outside } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'compare_mix_versions', arguments: { projectId: 'night-drive', from: 'x'.repeat(201) } })).toMatchObject({ status: 'denied' });
  });

  it('is advertised read-only and may run from the phone', () => {
    const entry = studioCapabilities([{ id: 'night-drive', name: 'Night Drive' }]).tools.find(tool => tool.tool === 'compare_mix_versions');
    expect(entry).toMatchObject({ permissions: ['read_project', 'read_indexed_audio'] });
    expect(entry?.resultStatuses).not.toContain('preview');
    expect(REMOTE_READ_ONLY_TOOLS.has('compare_mix_versions')).toBe(true);
  });
});

describe('compareMixVersions directly', () => {
  it('uses file names when both versions carry the same label', async () => {
    const a = indexed('Night Drive Mix v3 (2).wav', null, { modified_at: '2026-12-23T00:00:00Z' });
    const result = await compareMixVersions({ projectFiles: () => [v3, a], analyze: async () => fake() }, { id: 'p', name: 'Night Drive' }, {});
    expect(result).toMatchObject({ summary: expect.stringContaining('Night Drive Mix v3 (2).wav is about the same loudness as Night Drive Mix v3.wav') });
  });
});
