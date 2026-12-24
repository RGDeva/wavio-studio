import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor } from '../agentCommands';
import { createStudioActionExecutor } from '../studioActions';
import { analyzeMixFile, type MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import { wav, type Signal } from '../mixCheck/__tests__/wavFixture';
import {
  asTake, lastSession, matchesSource, parseTakeName, reviewTakes, MAX_TAKES_PER_REQUEST, TAKE_REVIEW_HONESTY, type TakeReviewDeps,
} from './takeReview';

const root = mkdtempSync(join(tmpdir(), 'wavi-take-review-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const projectFolder = join(root, 'Night Drive');
mkdirSync(join(projectFolder, 'Audio Files'), { recursive: true });

/** Deterministic noise so the fixtures measure the same on every run. */
function noiseSource(seed: number) {
  let state = seed;
  return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296 * 2 - 1; };
}

/**
 * A take: a 440 Hz part that plays for 0.5 s and rests for 0.25 s, over a noise bed.
 * Amplitudes above 1 are clamped by the 16-bit writer, which is how a clipped take looks.
 */
function take({ amplitude = 0.5, noise = 0.0005, seconds = 3, frequency = 440, seed = 1 } = {}): Buffer {
  const random = noiseSource(seed);
  const signal: Signal = (_channel, frame) => {
    const playing = frame % 36_000 < 24_000;
    return noise * random() + (playing ? amplitude * Math.sin(2 * Math.PI * frequency * frame / 48_000) : 0);
  };
  return wav({ channels: 1, seconds, signal });
}

function indexed(name: string, audio: Buffer | null, modified: string, extra: Partial<MixFileRow> = {}): MixFileRow {
  const filePath = join(projectFolder, 'Audio Files', name);
  if (audio) writeFileSync(filePath, audio);
  return { id: `id-${name}`, file_path: filePath, file_name: name, role: null, local_status: 'present', modified_at: modified, project_id: 'night-drive', ...extra };
}

const take1 = indexed('Lead Vox take 1.wav', take({ seed: 1 }), '2026-12-24T10:00:00Z');
const take2 = indexed('Lead Vox take 2.wav', take({ seed: 2, frequency: 450 }), '2026-12-24T10:20:00Z');
const take3 = indexed('Lead Vox take 3.wav', take({ seed: 3, amplitude: 0.2 }), '2026-12-24T10:40:00Z');
const take4 = indexed('Lead Vox take 4.wav', take({ seed: 4, noise: 0.03 }), '2026-12-24T11:00:00Z');
const take5 = indexed('Lead Vox take 5.wav', take({ seed: 5, seconds: 1 }), '2026-12-24T11:10:00Z');
const takeMp3 = indexed('Lead Vox take 6.mp3', Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'), '2026-12-24T11:20:00Z');
const comp = indexed('Vox_comp_03.wav', take({ seed: 6 }), '2026-12-24T08:30:00Z');
const gtrQuiet = indexed('Gtr DI 1.wav', take({ seed: 7, amplitude: 0.05 }), '2026-12-23T20:00:00Z');
const gtrClipped = indexed('Gtr DI 2.wav', take({ seed: 8, amplitude: 1.3 }), '2026-12-23T20:30:00Z');
// Not takes: a render, a numbered sample, a stem, and a row that belongs to another project.
const mix = indexed('Night Drive Mix v3.wav', take({ seed: 9 }), '2026-12-24T12:00:00Z');
const kick = indexed('Kick 01.wav', take({ seed: 10 }), '2026-12-24T12:00:00Z');
const stem = indexed('Lead Vox Stem.wav', take({ seed: 11 }), '2026-12-24T12:00:00Z');
const foreign = indexed('Secret take 1.wav', take({ seed: 12 }), '2026-12-24T12:00:00Z', { project_id: 'elsewhere' });

const projectRows = [take1, take2, take3, take4, take5, takeMp3, comp, gtrQuiet, gtrClipped, mix, kick, stem, foreign];
const NOW = Date.parse('2026-12-24T15:00:00Z');

function setup(rows: MixFileRow[] = projectRows, analyze: TakeReviewDeps['analyze'] = analyzeMixFile) {
  const spy = vi.fn(analyze!);
  const command = createAgentCommandExecutor({
    session: () => 'session',
    project: id => (id === 'night-drive' ? { name: 'Night Drive', source: join(projectFolder, 'Night Drive.logicx') } : null),
    versions: () => [], files: () => [], package: async () => null,
    takeReview: { projectFiles: id => (id === 'night-drive' ? rows : []), analyze: spy },
    now: () => NOW,
  });
  return { command, spy };
}

const evidenceFor = (evidence: string[], name: string) => evidence.find(line => line.startsWith(`take | ${name} |`)) ?? '';

describe('take names and grouping', () => {
  it.each([
    ['Lead Vox take 1.wav', 'Lead Vox', 'take 1'],
    ['Lead Vox Take9.wav', 'Lead Vox', 'take 9'],
    ['Lead Vox tk 4.aif', 'Lead Vox', 'take 4'],
    ['Vox_comp_03.wav', 'Vox', 'comp 03'],
    ['Harmony comp.wav', 'Harmony', 'comp'],
    ['Bridge Vox v2.wav', 'Bridge Vox', 'v2'],
    ['Gtr DI 2.wav', 'Gtr DI', 'DI 2'],
    ['Bass_DI.wav', 'Bass DI', 'DI'],
    ['Piano pass 3.wav', 'Piano', 'pass 3'],
    ['Lead Vox_01-02.wav', 'Lead Vox', '#01-02'],
    ['Audio 1_03.wav', 'Audio 1', '#03'],
    ['Adlibs 2.wav', 'Adlibs', '#2'],
    ['1-Audio 0004 [2026-12-24 101500].wav', '1-Audio', '#0004'],
  ])('parses %s as source %s, %s', (fileName, stem, marker) => {
    expect(parseTakeName(fileName)).toMatchObject({ stem, marker });
  });

  it('counts takes and leaves out renders, numbered samples, stems and references', () => {
    expect(asTake(take1)).toMatchObject({ source: 'Lead Vox', basis: 'file name' });
    expect(asTake(comp)).toMatchObject({ source: 'Vox', marker: 'comp 03' });
    expect(asTake(mix)).toBeNull();
    expect(asTake(kick)).toBeNull();
    expect(asTake(stem)).toBeNull();
    expect(asTake({ ...take1, file_name: 'Lead Vox take 1 bounce.wav' })).toBeNull();
    expect(asTake({ ...take1, role: 'reference' })).toBeNull();
    expect(asTake({ ...take1, file_name: 'Session Notes.txt' })).toBeNull();
    expect(asTake({ ...take1, file_name: 'Vocal Chop.wav' })).toBeNull();
    expect(asTake({ ...take1, file_path: '/Song/Stems/Lead Vox take 1.wav' })).toBeNull();
  });

  it('counts a recording that Studio indexed with the generic stem role', () => {
    // Studio's indexer marks every audio file in a project folder as role 'stem', takes included.
    // The real app found no takes at all until this role stopped ruling a file out.
    expect(asTake({ ...take1, role: 'stem', file_path: '/Song/Recordings/Lead Vox take 1.wav' })).toMatchObject({ source: 'Lead Vox' });
    expect(asTake({ ...take1, role: 'stem', file_name: 'Lead Vox stem.wav', file_path: '/Song/Lead Vox stem.wav' })).toBeNull();
  });

  it('takes the source from the role column (observed) or the folder when the name is only a marker', () => {
    expect(asTake({ ...take1, file_name: 'Take 3.wav', role: 'vocal_take' })).toMatchObject({ source: 'Vocal', basis: 'role' });
    expect(asTake({ ...take1, file_name: 'Take 3.wav', file_path: '/Song/Backing Vox/Take 3.wav' })).toMatchObject({ source: 'Backing Vox', basis: 'folder' });
    expect(asTake({ ...take1, file_name: 'Hook.wav', role: 'vocal_take' })).toMatchObject({ source: 'Hook', basis: 'file name' });
  });

  it('filters by a source family or by the source name itself', () => {
    const lead = asTake(take1)!, gtr = asTake(gtrClipped)!, vox = asTake(comp)!;
    expect(matchesSource(lead, 'vocal')).toBe(true);
    expect(matchesSource(vox, 'vocals')).toBe(true);
    expect(matchesSource(gtr, 'vocal')).toBe(false);
    expect(matchesSource(gtr, 'guitar')).toBe(true);
    expect(matchesSource(lead, 'lead vox')).toBe(true);
    expect(matchesSource(vox, 'lead vox')).toBe(false);
    expect(matchesSource(asTake({ ...take1, file_name: 'Take 3.wav', role: 'vocal_take' })!, 'vocal')).toBe(true);
  });

  it('clusters the last session from the newest take back, with gaps of 2 hours or less', () => {
    const takes = [take1, take2, comp, gtrQuiet, gtrClipped, { ...take3, modified_at: null }].map(file => ({ file }));
    expect(lastSession(takes).map(entry => entry.file.file_name)).toEqual(['Lead Vox take 2.wav', 'Lead Vox take 1.wav', 'Vox_comp_03.wav']);
    // Exactly two hours still chains; a minute more does not.
    const at = (iso: string) => ({ file: { ...take1, modified_at: iso } });
    expect(lastSession([at('2026-12-24T12:00:00Z'), at('2026-12-24T10:00:00Z'), at('2026-12-24T07:59:00Z')])).toHaveLength(2);
  });
});

describe('review_takes', () => {
  it('measures every take, flags each problem and lists the clean takes by name', async () => {
    const { command } = setup();
    const result = await command('review_takes', { projectId: 'night-drive' });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    const { summary, evidence } = result.receipt;
    expect(summary).toMatch(/^Measured 8 takes in Night Drive, grouped by source: Gtr DI 2, Lead Vox 5, Vox 1\./);
    expect(summary).toContain('Clipped: 1 (Gtr DI 2).');
    expect(summary).toContain('Too quiet: 1 (Gtr DI 1).');
    expect(summary).toContain('Noisy: 1 (Lead Vox take 4).');
    expect(summary).toContain('Very short: 1 (Lead Vox take 5).');
    expect(summary).toContain('Inconsistent level: 1 (Lead Vox take 3).');
    expect(summary).toContain('Clean by these measurements: Lead Vox take 1, Lead Vox take 2, Vox_comp_03.');
    expect(summary).toContain('Not measured: Lead Vox take 6.mp3 (unsupported).');
    expect(summary).toContain(TAKE_REVIEW_HONESTY);
    expect(summary).not.toMatch(/\bbest\b|performance was|sounds (good|great)|in tune|pitch/i);
    expect(summary).not.toMatch(/Night Drive Mix|Kick 01|Stem|Secret/);

    expect(evidence[0]).toBe('summary | measured 8, not measured 1, skipped over cap 0 | clipped 1, too_quiet 1, noisy 1, very_short 1, inconsistent_level 1 | clean 3');
    expect(evidence[1]).toContain('clipped: a full-scale run of 3+ samples or true peak above 0 dBTP');
    expect(evidence).toContain('group | Vox | 1 measured | median loudness not compared (needs 3 takes with loudness)');
    expect(evidence.some(line => /^group \| Lead Vox \| 5 measured \| median loudness -\d+\.\d LUFS$/.test(line))).toBe(true);
    const clipped = evidenceFor(evidence, 'Gtr DI 2.wav');
    expect(clipped).toMatch(/source Gtr DI \(from file name, inferred\) \| 3\.0 s \| peak 0\.0 dBFS, true peak \+\d\.\d dBTP, clip runs of 3\+ [1-9]\d* \(longest \d+\)/);
    expect(clipped).toMatch(/\| flags: clipped$/);
    expect(evidenceFor(evidence, 'Gtr DI 1.wav')).toMatch(/peak -2[56]\.\d dBFS.*\| flags: too_quiet$/);
    expect(evidenceFor(evidence, 'Lead Vox take 4.wav')).toMatch(/noise floor -3\d\.\d dBFS, active \d+%.*\| flags: noisy$/);
    expect(evidenceFor(evidence, 'Lead Vox take 5.wav')).toMatch(/\| 1\.0 s \|.*\| flags: very_short$/);
    expect(evidenceFor(evidence, 'Lead Vox take 3.wav')).toMatch(/\| flags: inconsistent_level$/);
    expect(evidenceFor(evidence, 'Lead Vox take 1.wav')).toMatch(/peak -6\.\d dBFS, true peak -6\.\d dBTP, clip runs of 3\+ 0 \(longest 0\), loudness -\d+\.\d LUFS, RMS -\d+\.\d dBFS, noise floor -7\d\.\d dBFS, active 6\d% \| flags: none$/);
    expect(evidence).toContain('take | Lead Vox take 6.mp3 | unsupported: not WAV or AIFF; Take Review measures uncompressed WAV and AIFF');
  });

  it('filters by source and by a time window, including the last session', async () => {
    const { command } = setup();
    const vocal = await command('review_takes', { projectId: 'night-drive', source: 'vocal' });
    expect(vocal).toMatchObject({ status: 'verified', receipt: { summary: expect.stringMatching(/^Measured 6 vocal takes in Night Drive, grouped by source: Lead Vox 5, Vox 1\./) } });
    const guitar = await command('review_takes', { projectId: 'night-drive', source: 'guitar takes' });
    expect(guitar).toMatchObject({ status: 'verified', receipt: { summary: expect.stringMatching(/^Measured 2 guitar takes in Night Drive, grouped by source: Gtr DI 2\./) } });
    if (guitar.status === 'verified') expect(guitar.receipt.summary).toContain('No take is clean by these measurements.');

    const today = await command('review_takes', { projectId: 'night-drive', since: '2026-12-24T00:00:00Z' });
    expect(today).toMatchObject({ status: 'verified', receipt: { summary: expect.stringMatching(/^Measured 6 takes modified since Dec 24, 2026/) } });
    if (today.status === 'verified') expect(today.receipt.summary).not.toContain('Gtr DI');

    const session = await command('review_takes', { projectId: 'night-drive', since: 'last session' });
    expect(session.status).toBe('verified');
    if (session.status !== 'verified') return;
    expect(session.receipt.summary).toMatch(/^Measured 6 takes from the last session \(Dec 24, 2026, \d+:30 [AP]M to Dec 24, 2026, \d+:20 [AP]M, gaps of 2 hours or less\)/);
    expect(session.receipt.summary).not.toContain('Gtr DI');
  });

  it('is not_found when nothing matches and denied for a future window', async () => {
    const { command } = setup();
    expect(await command('review_takes', { projectId: 'night-drive', source: 'drums' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('Indexed takes are from: Gtr DI, Lead Vox, Vox.') });
    expect(await command('review_takes', { projectId: 'night-drive', since: '2026-12-24T14:00:00Z' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('were modified since') });
    expect(await command('review_takes', { projectId: 'night-drive', since: '2027-01-01T00:00:00Z' })).toMatchObject({ status: 'denied' });
    expect(await command('review_takes', { projectId: 'night-drive', since: 'whenever' })).toMatchObject({ status: 'denied' });
    expect(await setup([mix, kick, stem]).command('review_takes', { projectId: 'night-drive' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('No takes found in Night Drive') });
    expect(await setup().command('review_takes', { projectId: 'elsewhere' })).toMatchObject({ status: 'not_found' });
  });

  it('is unsupported when every candidate is compressed, and names an unreadable file among measured ones', async () => {
    const onlyMp3 = await setup([takeMp3, { ...takeMp3, id: 'x', file_name: 'Lead Vox take 7.m4a' }]).command('review_takes', { projectId: 'night-drive' });
    expect(onlyMp3).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('Lead Vox take 6.mp3, Lead Vox take 7.m4a are not WAV or AIFF') });
    const corrupt = indexed('Lead Vox take 8.wav', Buffer.from('not really audio at all'), '2026-12-24T11:30:00Z');
    const missing = indexed('Lead Vox take 9.wav', null, '2026-12-24T11:40:00Z', { local_status: 'missing' });
    const mixed = await setup([take1, corrupt, missing]).command('review_takes', { projectId: 'night-drive' });
    expect(mixed).toMatchObject({ status: 'verified' });
    if (mixed.status !== 'verified') return;
    expect(mixed.receipt.summary).toContain('Not measured: Lead Vox take 9.wav (unavailable), Lead Vox take 8.wav (unsupported).');
    expect(await setup([missing]).command('review_takes', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('missing on disk') });
  });

  it('caps a request at 40 takes, newest first, measuring one file at a time', async () => {
    const canned = await analyzeMixFile(take1.file_path);
    let inFlight = 0, maxInFlight = 0;
    const slow = async () => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight--;
      return canned as MixAnalysis;
    };
    const many = Array.from({ length: 45 }, (_, n) => indexed(`Lead Vox take ${n + 1}.wav`, null, new Date(Date.parse('2026-12-24T09:00:00Z') + n * 60_000).toISOString()));
    const { command, spy } = setup(many, slow);
    const result = await command('review_takes', { projectId: 'night-drive' });
    expect(spy).toHaveBeenCalledTimes(MAX_TAKES_PER_REQUEST);
    expect(maxInFlight).toBe(1);
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(result.receipt.summary).toContain('Skipped 5 older takes: Take Review measures up to 40 per request, newest first.');
    expect(result.receipt.evidence).toContain('skipped | Lead Vox take 5.wav, Lead Vox take 4.wav, Lead Vox take 3.wav, Lead Vox take 2.wav, Lead Vox take 1.wav');
    expect(spy.mock.calls.map(call => call[0])).not.toContain(many[0].file_path);
  });

  it('never reads a path the caller typed or a row from another project', async () => {
    const { command, spy } = setup();
    expect(await command('review_takes', { projectId: 'night-drive', source: '/etc/passwd' })).toMatchObject({ status: 'denied', reason: expect.stringContaining('not a path') });
    expect(await command('review_takes', { projectId: 'night-drive', source: '..\\Secret take 1.wav' })).toMatchObject({ status: 'denied' });
    expect(spy).not.toHaveBeenCalled();
    await command('review_takes', { projectId: 'night-drive' });
    const read = spy.mock.calls.map(call => call[0]);
    expect(read).not.toContain(foreign.file_path);
    expect(read).not.toContain(mix.file_path);
    expect(read.every(filePath => projectRows.some(row => row.file_path === filePath))).toBe(true);
  });

  it('is validated at the action boundary and unavailable without its dependency', async () => {
    const { command } = setup();
    const execute = createStudioActionExecutor({
      navigateToComment: async () => ({ status: 'not_found' }), playLatestMix: async () => ({ status: 'not_found' }),
      runSavedSkill: () => ({ status: 'not_found', reason: 'x' }), agentCommand: command,
    });
    expect(await execute({ version: 1, tool: 'review_takes', arguments: { projectId: 'night-drive', path: '/etc/passwd' } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'review_takes', arguments: { projectId: 'night-drive', source: ' ' } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'review_takes', arguments: { projectId: 'night-drive', source: 'vocal', since: 'last session' } })).toMatchObject({ status: 'verified' });
    const bare = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Night Drive', source: '' }), versions: () => [], files: () => [], package: async () => null });
    expect(await bare('review_takes', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable' });
    expect(await reviewTakes({ projectFiles: () => [] }, { id: 'p', name: 'P' }, {})).toMatchObject({ status: 'not_found' });
  });
});
