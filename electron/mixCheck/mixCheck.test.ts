import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor } from '../agentCommands';
import { createStudioActionExecutor } from '../studioActions';
import { analyzeMixFile } from './analysis';
import { pickLatestRender, renderReason, type MixCheckDeps, type MixFileRow } from './mixCheck';
import { resolveTarget, targetOutcome, DELIVERY_TARGETS } from './targets';
import { sine, wav } from './__tests__/wavFixture';

const root = mkdtempSync(join(tmpdir(), 'wavi-mix-check-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const projectFolder = join(root, 'Night Drive');
const samplesFolder = join(root, 'Samples');
mkdirSync(join(projectFolder, 'Stems'), { recursive: true });
mkdirSync(samplesFolder, { recursive: true });

/** Writes a file and returns its indexed row. */
function indexed(folder: string, name: string, audio: Buffer | null, extra: Partial<MixFileRow> = {}): MixFileRow {
  const filePath = join(folder, name);
  if (audio) writeFileSync(filePath, audio);
  return { id: `id-${name}`, file_path: filePath, file_name: name, role: null, local_status: 'present', modified_at: '2026-12-20T10:00:00Z', project_id: 'night-drive', ...extra };
}

// A loud master: 1 kHz at -1 dBFS in both channels reads about -1 LUFS, far above Spotify's -14.
const loud = wav({ seconds: 4, signal: sine(1000, 0.891) });
// A quiet mix with a 60 Hz component: about -20 LUFS.
const quiet = wav({ seconds: 4, signal: (c, f) => sine(1000, 0.08)(c, f) + sine(60, 0.1)(c, f) });
// In-phase highs, plus an out-of-phase 3 kHz part that widens the stereo image.
const reference = wav({ seconds: 4, signal: (c, f) => sine(1000, 0.2)(c, f) + sine(8000, 0.1)(c, f) + sine(3000, 0.1)(c, f) * (c ? -1 : 1) });

const masterV3 = indexed(projectFolder, 'Night Drive Master v3.wav', loud, { modified_at: '2026-12-23T16:12:00Z' });
const masterV2 = indexed(projectFolder, 'Night Drive Master v2.wav', quiet, { modified_at: '2026-12-21T16:12:00Z' });
const roughMix = indexed(projectFolder, 'Rough.wav', quiet, { role: 'mix', modified_at: '2026-12-22T09:00:00Z' });
const stem = indexed(join(projectFolder, 'Stems'), 'Vocal Mix.wav', loud, { modified_at: '2026-12-24T09:00:00Z' });
const refInProject = indexed(projectFolder, 'Ref Mix Midnight.wav', reference, { modified_at: '2026-12-24T10:00:00Z' });
const newerMp3 = indexed(projectFolder, 'Night Drive Master v4.mp3', Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'), { modified_at: '2026-12-24T11:00:00Z' });
const missing = indexed(projectFolder, 'Old Bounce.wav', null, { local_status: 'missing', modified_at: '2026-12-01T00:00:00Z' });
const gone = indexed(projectFolder, 'Deleted Mixdown.wav', null, { modified_at: '2026-12-02T00:00:00Z' });
const midnight = indexed(samplesFolder, 'Midnight City (Reference).wav', reference, { project_id: null });
const kick = indexed(samplesFolder, 'Kick 01.wav', quiet, { project_id: null });

const projectRows = [masterV3, masterV2, roughMix, stem, refInProject, newerMp3, missing, gone];
const outside = join(root, 'Secret Master.wav');
writeFileSync(outside, loud);

function setup(rows: MixFileRow[] = projectRows, analyze: MixCheckDeps['analyze'] = analyzeMixFile) {
  const spy = vi.fn(analyze!);
  const command = createAgentCommandExecutor({
    session: () => 'session',
    project: id => (id === 'night-drive' ? { name: 'Night Drive', source: join(projectFolder, 'Night Drive.als') } : null),
    versions: () => [], files: () => [], package: async () => null,
    mixCheck: { projectFiles: id => (id === 'night-drive' ? rows : []), libraryFiles: () => [...rows, midnight, kick], analyze: spy },
  });
  return { command, spy };
}

describe('render picking', () => {
  it('knows renders from their name, role or folder and leaves stems and references out', () => {
    expect(renderReason(masterV3)).toBe('name says “master”');
    expect(renderReason(roughMix)).toBe('Studio classified it as a mix');
    expect(renderReason({ ...kick, file_path: '/P/Bounces/Take 4.wav', file_name: 'Take 4.wav' })).toBe('it is in a “bounces” folder');
    expect(renderReason(stem)).toBeNull();
    expect(renderReason(refInProject)).toBeNull();
    expect(renderReason(kick)).toBeNull();
  });

  it('picks the newest measurable render, says why, and names a newer file it could not measure', () => {
    const picked = pickLatestRender(projectRows);
    expect(picked).toMatchObject({ file: { file_name: 'Night Drive Master v3.wav' } });
    if ('status' in picked) return;
    expect(picked.why).toContain('Picked Night Drive Master v3.wav: the newest of 5 indexed renders (name says “master”), modified Dec 23, 2026');
    expect(picked.why).toContain('Skipped newer Night Drive Master v4.mp3: not WAV or AIFF.');
  });

  it('is not_found with no render and unsupported when every render is compressed', () => {
    expect(pickLatestRender([kick])).toMatchObject({ status: 'not_found' });
    expect(pickLatestRender([newerMp3])).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('Night Drive Master v4.mp3') });
  });
});

describe('check_mix', () => {
  it('checks the latest mix and says which file it picked and what Spotify will do', async () => {
    const { command } = setup();
    const result = await command('check_mix', { projectId: 'night-drive' });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    const { summary, evidence, filePath } = result.receipt;
    expect(filePath).toBe(masterV3.file_path);
    expect(summary).toMatch(/^Picked Night Drive Master v3\.wav: the newest of 5 indexed renders/);
    expect(summary).toMatch(/It measures -1\.\d LUFS integrated, true peak -1\.0 dBTP/);
    expect(summary).toMatch(/Spotify will turn this down about 1[23]\.\d dB \(-1\.\d LUFS measured, -14\.0 LUFS reference\)/);
    expect(summary).toContain('Wavi does not judge how the mix sounds.');
    expect(summary).not.toMatch(/sounds (good|great)|ready/i);
    expect(evidence[0]).toContain('picked | the newest of 5 indexed renders');
    expect(evidence.some(line => /^integrated \| -1\.\d\d LUFS \(ITU-R BS\.1770-4, gated\)$/.test(line))).toBe(true);
    expect(evidence.some(line => line.startsWith('true peak | ') && line.includes('(4x oversampled)'))).toBe(true);
    expect(evidence.some(line => line.startsWith('target | Spotify: -14 LUFS, -1 dBTP. Reference, not a rule. Source: Spotify for Artists'))).toBe(true);
    expect(evidence).toContain('stereo | correlation 1.00; side none relative to mid; effectively mono: yes');
  });

  it('answers "is this ready for Spotify" with the platform outcome and the peak recommendation', async () => {
    const { command } = setup();
    const result = await command('check_mix', { projectId: 'night-drive', file: 'Night Drive Master v2.wav', target: 'spotify' });
    expect(result).toMatchObject({ status: 'verified', receipt: { filePath: masterV2.file_path } });
    if (result.status !== 'verified') return;
    expect(result.receipt.summary).toContain('Checked Night Drive Master v2.wav, the file you named.');
    expect(result.receipt.summary).toContain('Spotify will turn this up only if loudness normalisation allows');
    expect(result.receipt.summary).toContain('within the -1.0 dBTP Spotify recommends');
  });

  it('reports YouTube honestly: quieter uploads are not turned up', async () => {
    const { command } = setup();
    const youtube = await command('check_mix', { projectId: 'night-drive', file: 'Night Drive Master v2', target: 'YouTube' });
    expect(youtube).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('YouTube does not turn quieter tracks up') } });
  });

  it('refuses a path that is not an indexed file of the project without reading it', async () => {
    const { command, spy } = setup();
    for (const file of [outside, '../Secret Master.wav', '/etc/passwd', midnight.file_path, 'Kick 01.wav']) {
      const result = await command('check_mix', { projectId: 'night-drive', file });
      expect(result).toMatchObject({ status: 'not_found', reason: expect.stringContaining('not an indexed file of Night Drive') });
    }
    expect(spy).not.toHaveBeenCalled();
    // The exact indexed path is accepted, and only the indexed row's path is read.
    expect(await command('check_mix', { projectId: 'night-drive', file: masterV2.file_path })).toMatchObject({ status: 'verified' });
    expect(spy).toHaveBeenCalledWith(masterV2.file_path);
  });

  it('separates unsupported formats, files missing on disk, unknown targets and empty projects', async () => {
    const { command, spy } = setup();
    expect(await command('check_mix', { projectId: 'night-drive', file: 'Night Drive Master v4.mp3' })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('not WAV or AIFF') });
    expect(await command('check_mix', { projectId: 'night-drive', file: 'Old Bounce.wav' })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('missing on disk') });
    expect(await command('check_mix', { projectId: 'night-drive', file: 'Deleted Mixdown.wav' })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('not on disk') });
    expect(await command('check_mix', { projectId: 'night-drive', target: 'soundcloud' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('Spotify, Apple Music') });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await setup([kick]).command('check_mix', { projectId: 'night-drive' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('No render found') });
    expect(await setup().command('check_mix', { projectId: 'elsewhere' })).toMatchObject({ status: 'not_found' });
  });

  it('flags clipping, DC offset and inverted polarity as facts with a suggestion', async () => {
    const square = indexed(projectFolder, 'Clipped Master.wav', wav({ seconds: 1, signal: (c, f) => (c ? -1 : 1) * (Math.floor(f / 24) % 2 ? -1 : 1) }));
    const dc = indexed(projectFolder, 'DC Mixdown.wav', wav({ seconds: 1, signal: (c, f) => 0.05 + sine(1000, 0.2)(c, f) }));
    const { command } = setup([square, dc]);
    const clipped = await command('check_mix', { projectId: 'night-drive', file: 'Clipped Master.wav' });
    expect(clipped).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('clipped samples in 4000 runs at full scale') } });
    expect(clipped).toMatchObject({ receipt: { summary: expect.stringContaining('Stereo correlation is -1.00, so parts of the mix cancel when summed to mono') } });
    const offset = await command('check_mix', { projectId: 'night-drive', file: 'DC Mixdown.wav' });
    expect(offset).toMatchObject({ receipt: { summary: expect.stringContaining('The left channel has a DC offset of 0.0500') } });
  });

  it('is validated at the action boundary', async () => {
    const { command } = setup();
    const execute = createStudioActionExecutor({
      navigateToComment: async () => ({ status: 'not_found' }), playLatestMix: async () => ({ status: 'not_found' }),
      runSavedSkill: () => ({ status: 'not_found', reason: 'x' }), agentCommand: command,
    });
    expect(await execute({ version: 1, tool: 'check_mix', arguments: { projectId: 'night-drive', path: '/etc/passwd' } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'check_mix', arguments: { projectId: 'night-drive', file: ' ' } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'compare_mix_to_reference', arguments: { projectId: 'night-drive' } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'check_mix', arguments: { projectId: 'night-drive', target: 'spotify' } })).toMatchObject({ status: 'verified' });
  });
});

describe('compare_mix_to_reference', () => {
  it('reports loudness matched differences and says they are differences, not a verdict', async () => {
    const { command } = setup();
    const result = await command('compare_mix_to_reference', { projectId: 'night-drive', reference: 'Midnight City', file: 'Night Drive Master v2.wav' });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    const { summary, evidence } = result.receipt;
    expect(summary).toContain('Compared with Midnight City (Reference).wav.');
    expect(summary).toMatch(/Your mix is \d+\.\d LU quieter than the reference/);
    expect(summary).toMatch(/With loudness matched, your mix has .*[\d.]+ dB more low end \(below 120 Hz\)/);
    expect(summary).toMatch(/less highs \(above 6 kHz\)/);
    expect(summary).toContain('Stereo correlation is 1.00 in your mix and');
    expect(summary).toContain('A reference comparison shows differences, not which is better.');
    expect(summary).not.toMatch(/\bbetter mix\b|sounds (good|great)/i);
    expect(evidence).toContain(`reference | ${midnight.file_path}`);
    expect(evidence.some(line => /^integrated delta \| -\d+\.\d\d LU \(mix -\d+\.\d\d LUFS, reference -\d+\.\d\d LUFS\)$/.test(line))).toBe(true);
    expect(evidence.some(line => line.startsWith('band deltas (loudness matched) | low end (below 120 Hz) +'))).toBe(true);
    expect(evidence.some(line => line.startsWith('correlation | mix 1.00, reference '))).toBe(true);
  });

  it('defaults to the latest render, refuses unknown and ambiguous references and the mix itself', async () => {
    const { command, spy } = setup();
    const latest = await command('compare_mix_to_reference', { projectId: 'night-drive', reference: 'Midnight City (Reference).wav' });
    expect(latest).toMatchObject({ status: 'verified', receipt: { filePath: masterV3.file_path, summary: expect.stringMatching(/^Picked Night Drive Master v3\.wav/) } });
    spy.mockClear();
    expect(await command('compare_mix_to_reference', { projectId: 'night-drive', reference: 'Unknown Song' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('No indexed audio') });
    expect(await command('compare_mix_to_reference', { projectId: 'night-drive', reference: outside })).toMatchObject({ status: 'not_found' });
    expect(await command('compare_mix_to_reference', { projectId: 'night-drive', reference: 'Night Drive Master' })).toMatchObject({ status: 'ambiguous', reason: expect.stringContaining('Night Drive Master v3.wav') });
    expect(await command('compare_mix_to_reference', { projectId: 'night-drive', reference: 'Night Drive Master v3.wav' })).toMatchObject({ status: 'denied', reason: expect.stringContaining('the mix itself') });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('delivery targets', () => {
  it('resolves spoken names and keeps a source note on every entry', () => {
    expect(resolveTarget('Spotify')?.id).toBe('spotify');
    expect(resolveTarget('apple')?.id).toBe('apple_music');
    expect(resolveTarget('club')?.id).toBe('loud_master');
    expect(resolveTarget('soundcloud')).toBeNull();
    for (const target of Object.values(DELIVERY_TARGETS)) expect(target.source.length).toBeGreaterThan(20);
  });

  it('turns a quiet master up only as far as its peaks allow on Spotify', () => {
    const analysis = { loudness: { integratedLufs: -20 }, peaks: { truePeakDbtp: -4 } } as never;
    const outcome = targetOutcome(analysis, DELIVERY_TARGETS.spotify);
    expect(outcome.gainDb).toBeCloseTo(3);
    expect(outcome.playback).toBe('Spotify will turn this up only if loudness normalisation allows: the peaks leave room for about 3.0 of the 6.0 dB, so it will play about 3.0 dB below its reference (-20.0 LUFS measured).');
    const loudMaster = targetOutcome({ loudness: { integratedLufs: -8.2 }, peaks: { truePeakDbtp: 0.4 } } as never, DELIVERY_TARGETS.spotify);
    expect(loudMaster.playback).toBe('Spotify will turn this down about 5.8 dB (-8.2 LUFS measured, -14.0 LUFS reference).');
    expect(loudMaster.peaks).toBe('True peak is +0.4 dBTP, above the -1.0 dBTP Spotify recommends; lossy encoding can clip peaks this high.');
  });
});
