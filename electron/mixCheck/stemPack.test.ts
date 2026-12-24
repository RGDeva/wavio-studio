import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const pool = vi.hoisted(() => ({ calls: [] as Array<{ filePath: string; options: unknown }> }));
vi.mock('./analysisPool', async () => {
  const { analyzeMixFile } = await import('./analysis');
  return {
    analyzeMixFileOffThread: async (filePath: string, options: unknown) => {
      pool.calls.push({ filePath, options });
      return analyzeMixFile(filePath);
    },
  };
});

import { createAgentCommandExecutor } from '../agentCommands';
import { REMOTE_READ_ONLY_TOOLS } from '../remoteReceiver';
import { createStudioActionExecutor, studioCapabilities, validAgentCommandArguments } from '../studioActions';
import { analyzeMixBuffer } from './analysis';
import type { MixCheckDeps, MixFileRow } from './mixCheck';
import {
  nameProblem, notStemReason, pickStemSet, runStemChecks, STEM_PACK_HONESTY, type MeasuredStem, type StemCheck,
} from './stemPack';
import { wav, type Signal, type WavSpec } from './__tests__/wavFixture';

const root = mkdtempSync(join(tmpdir(), 'wavi-stems-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const projectFolder = join(root, 'Night Drive');

/** A tone that starts after `late` seconds and fades out over its last 0.1 s. */
const tone = (amplitude: number, seconds: number, sampleRate: number, late = 0): Signal => (channel, frame) => {
  const t = frame / sampleRate;
  if (t < late) return 0;
  const gain = Math.min(1, Math.max(0, (seconds - t) / 0.1));
  return amplitude * gain * Math.sin(2 * Math.PI * 220 * t + channel * 0.3);
};
type StemSpec = Partial<WavSpec> & { amplitude?: number; late?: number };
const stemWav = ({ amplitude = 0.3, late = 0, seconds = 0.5, sampleRate = 48_000, ...spec }: StemSpec = {}) =>
  wav({ bits: 24, seconds, sampleRate, signal: tone(amplitude, seconds, sampleRate, late), ...spec });

let clock = 0;
function row(relative: string, extra: Partial<MixFileRow> = {}): MixFileRow {
  const filePath = join(projectFolder, ...relative.split('/'));
  const fileName = relative.split('/').pop()!;
  clock += 1;
  return { id: `id-${relative}`, file_path: filePath, file_name: fileName, role: 'stem', local_status: 'present',
    modified_at: new Date(Date.UTC(2026, 11, 20, 10, clock)).toISOString(), project_id: 'night-drive', ...extra };
}
function write(relative: string, audio: Buffer, extra: Partial<MixFileRow> = {}): MixFileRow {
  const entry = row(relative, extra);
  mkdirSync(join(entry.file_path, '..'), { recursive: true });
  writeFileSync(entry.file_path, audio);
  return entry;
}

async function measured(specs: Record<string, StemSpec>): Promise<{ rows: MixFileRow[]; stems: MeasuredStem[] }> {
  const rows: MixFileRow[] = [], stems: MeasuredStem[] = [];
  for (const [name, spec] of Object.entries(specs)) {
    const file = row(`Stems/${name}`);
    const analysis = await analyzeMixBuffer(stemWav(spec));
    if (analysis.status !== 'verified') throw new Error(analysis.reason);
    rows.push(file);
    stems.push({ file, analysis });
  }
  return { rows, stems };
}
const checksFor = async (specs: Record<string, StemSpec>) => {
  const { rows, stems } = await measured(specs);
  return runStemChecks(rows, stems, []);
};
const byId = (checks: StemCheck[]) => Object.fromEntries(checks.map(check => [check.id, check]));
const statusOf = (checks: StemCheck[]) => Object.fromEntries(checks.map(check => [check.id, check.status]));
const MATCHED: Record<string, StemSpec> = { 'Drums.wav': {}, 'Bass.wav': {}, 'Keys.wav': {}, 'Vox.wav': {} };

describe('stem checks', () => {
  it('passes a matched set on every check', async () => {
    const checks = await checksFor(MATCHED);
    expect(checks.map(check => check.id)).toEqual(['sample_rate', 'bit_depth', 'length', 'start', 'clipping', 'silence', 'duplicates', 'names']);
    expect(checks.every(check => check.status === 'pass')).toBe(true);
    expect(byId(checks).sample_rate.measured).toBe('48 kHz (all 4)');
    expect(byId(checks).length.measured).toBe('0.500 s (all 4)');
  });

  it('names a short stem and how much shorter it is', async () => {
    const checks = await checksFor({ ...MATCHED, 'Bass.wav': { seconds: 0.3 } });
    const length = byId(checks).length;
    expect(length.status).toBe('fail');
    expect(length.short).toBe('lengths differ (Bass.wav is 0.2 s shorter (0.300 s), against 0.500 s)');
    // Within 1 ms still lines up.
    expect(byId(await checksFor({ ...MATCHED, 'Bass.wav': { seconds: 0.5 + 0.0005 } })).length.status).toBe('pass');
    expect(byId(await checksFor({ ...MATCHED, 'Bass.wav': { seconds: 0.512 } })).length.short).toContain('Bass.wav is 12 ms longer');
  });

  it('fails mixed sample rates and warns on mixed bit depths, naming the odd ones', async () => {
    const checks = await checksFor({ ...MATCHED, 'Keys.wav': { sampleRate: 44_100 }, 'Vox.wav': { bits: 16 } });
    expect(statusOf(checks)).toMatchObject({ sample_rate: 'fail', bit_depth: 'warn', length: 'pass' });
    expect(byId(checks).sample_rate.short).toBe('mixed sample rates (most at 48 kHz; Keys.wav 44.1 kHz)');
    expect(byId(checks).bit_depth.short).toBe('mixed bit depths (most 24-bit; Vox.wav 16-bit)');
  });

  it('fails a clipping stem with its name and run count', async () => {
    const checks = await checksFor({ ...MATCHED, 'Drums.wav': { amplitude: 1.6 } });
    const clipping = byId(checks).clipping;
    expect(clipping.status).toBe('fail');
    expect(clipping.short).toMatch(/^clipping \(Drums\.wav, \d+ runs\)$/);
  });

  it('warns on a silent stem and leaves it out of the start check', async () => {
    const checks = await checksFor({ ...MATCHED, 'Keys.wav': { amplitude: 0 } });
    expect(statusOf(checks)).toMatchObject({ silence: 'warn', start: 'pass' });
    expect(byId(checks).silence.short).toBe('silent stem (Keys.wav, digital silence)');
    expect(byId(await checksFor({ ...MATCHED, 'Keys.wav': { amplitude: 0.0005 } })).silence.short).toMatch(/^silent stem \(Keys\.wav, peak -6\d\.\d dBFS\)$/);
  });

  it('flags a late start only when every stem starts late', async () => {
    const late = await checksFor({ 'Drums.wav': { late: 0.2 }, 'Bass.wav': { late: 0.25 }, 'Keys.wav': { late: 0.3 } });
    expect(byId(late).start).toMatchObject({ status: 'warn', short: 'all stems start 0.2 s late (fine if intentional)' });
    const oneLate = await checksFor({ ...MATCHED, 'Bass.wav': { late: 0.3 } });
    expect(byId(oneLate).start.status).toBe('pass');
  });

  it('flags names other systems refuse, and duplicate and near-duplicate names', () => {
    expect(nameProblem('Kick:Top.wav')).toMatchObject({ severity: 'fail', problem: ': in the name' });
    expect(nameProblem('Vox "Lead"?.wav')).toMatchObject({ severity: 'fail', problem: '" ? in the name' });
    expect(nameProblem('.Hidden.wav')).toMatchObject({ severity: 'fail' });
    expect(nameProblem(`${'x'.repeat(101)}.wav`)).toMatchObject({ severity: 'warn' });
    expect(nameProblem('Bass .wav')).toMatchObject({ severity: 'warn' });
    expect(nameProblem('Lead Vox 2.wav')).toBeNull();
    const rows = ['Bass.wav', 'bass.WAV', 'Vox.wav', 'Vox (1).wav', 'Gtr L.wav', 'Gtr R.wav', 'Kick|Sub.wav'].map(name => row(`Stems/${name}`));
    const checks = byId(runStemChecks(rows, [], []));
    expect(checks.duplicates).toMatchObject({ status: 'fail', short: 'duplicate names (Bass.wav / bass.WAV; they collide on a case-insensitive drive)' });
    expect(checks.duplicates.measured).toContain('Vox.wav / Vox (1).wav');
    expect(checks.names).toMatchObject({ status: 'fail', short: 'file names other systems may refuse (Kick|Sub.wav (| in the name))' });
    const near = byId(runStemChecks([row('Stems/Vox.wav'), row('Stems/Vox copy.wav')], [], []));
    expect(near.duplicates.status).toBe('warn');
  });

  it('never passes what was not measured', async () => {
    const { rows, stems } = await measured(MATCHED);
    const mp3 = row('Stems/Pad.mp3');
    const checks = runStemChecks([...rows, mp3], stems, [{ file: mp3, reason: 'not WAV or AIFF' }]);
    expect(statusOf(checks)).toMatchObject({ sample_rate: 'unknown', bit_depth: 'unknown', length: 'unknown', clipping: 'unknown', silence: 'unknown', start: 'pass', names: 'pass' });
    expect(byId(checks).length.measured).toContain('1 stem not measured: Pad.mp3');
    expect(runStemChecks([mp3], [], [{ file: mp3, reason: 'x' }]).filter(check => check.status === 'pass').map(check => check.id)).toEqual(['duplicates', 'names']);
  });
});

describe('stem set selection', () => {
  const opts = { projectName: 'Night Drive', projectRoot: projectFolder };

  it('picks the newest stem folder, says why and names the older ones', () => {
    const old = ['Drums.wav', 'Bass.wav'].map(name => row(`Stems/${name}`));
    const fresh = ['Drums.wav', 'Bass.wav', 'Keys.wav'].map(name => row(`Exports/Night Drive Stems/${name}`));
    const picked = pickStemSet([...old, ...fresh], opts);
    if ('status' in picked) throw new Error(picked.reason);
    expect(picked.folder.name).toBe('Exports/Night Drive Stems');
    expect(picked.why).toMatch(/^Checked 3 stems in “Exports\/Night Drive Stems”: the newest of 2 stem sets \(named like a stem folder, 3 audio files\), newest file modified .*\. Older: “Stems”; name one to check it instead\.$/);
  });

  it('takes an explicit folder by name or path, and refuses folders it has not indexed', () => {
    const old = ['Drums.wav', 'Bass.wav'].map(name => row(`Stems/${name}`));
    const fresh = ['Drums.wav', 'Bass.wav'].map(name => row(`Bounced Files/${name}`));
    const named = pickStemSet([...old, ...fresh], { ...opts, folder: 'stems' });
    expect(named).toMatchObject({ folder: { name: 'Stems' }, why: 'Checked 2 stems in “Stems”, the folder you named.' });
    expect(pickStemSet([...old, ...fresh], { ...opts, folder: 'Bounced Files/' })).toMatchObject({ folder: { name: 'Bounced Files' } });
    expect(pickStemSet([...old, ...fresh], { ...opts, folder: 'Desktop' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('“Stems” and “Bounced Files”') });
    const twins = [row('A/Stems/Kick.wav'), row('B/Stems/Kick.wav')];
    expect(pickStemSet(twins, { ...opts, folder: 'Stems' })).toMatchObject({ status: 'ambiguous' });
    expect(pickStemSet(twins, { ...opts, folder: 'B/Stems' })).toMatchObject({ folder: { name: 'B/Stems' } });
  });

  it('finds stems named after the project tracks when there is no stem folder', () => {
    const files = [row('Audio/Night Drive_Bass.wav'), row('Audio/Night Drive_Drums.wav'), row('Audio/Night Drive_Lead Vox.wav'), row('Audio/Kick 01.wav')];
    expect(pickStemSet(files, opts)).toMatchObject({ status: 'not_found' });
    const picked = pickStemSet(files, { ...opts, trackNames: ['Drums', 'Bass', 'Lead Vox', 'Pad'] });
    if ('status' in picked) throw new Error(picked.reason);
    expect(picked.folder.files.map(file => file.file_name)).toEqual(['Night Drive_Bass.wav', 'Night Drive_Drums.wav', 'Night Drive_Lead Vox.wav']);
    expect(picked.why).toContain('3 files named after the project’s tracks with the prefix “night drive”');
  });

  it('leaves out mixes, masters, references and takes', () => {
    const files = [row('Stems/Drums.wav'), row('Stems/Bass.wav'), row('Stems/Night Drive Mix.wav'), row('Stems/Night Drive Master.wav'),
      row('Stems/Lead Vox take 2.wav'), row('Stems/Ref.wav', { role: 'reference' }), row('Stems/Vox 2.wav'), row('Stems/Lead Vox Comp.wav')];
    const picked = pickStemSet(files, opts);
    if ('status' in picked) throw new Error(picked.reason);
    expect(picked.folder.files.map(file => file.file_name)).toEqual(['Bass.wav', 'Drums.wav', 'Lead Vox Comp.wav', 'Vox 2.wav']);
    expect(picked.excluded.map(entry => `${entry.file.file_name}: ${entry.reason}`)).toEqual([
      'Night Drive Mix.wav: name says “mix”', 'Night Drive Master.wav: name says “master”', 'Lead Vox take 2.wav: name marks a take (take 2)', 'Ref.wav: Studio classified it as a reference',
    ]);
    expect(notStemReason(row('Exports/Vox 2.wav'))).toBeNull();
  });

  it('says what it looks for when there are no stems', () => {
    const result = pickStemSet([row('Bounces/Night Drive Mix v3.wav'), row('Night Drive.als')], opts);
    expect(result).toMatchObject({ status: 'not_found' });
    if ('status' in result) {
      expect(result.reason).toContain('No stems found in Night Drive. Stem Check looks for indexed audio in a folder named Stems, Exports, Bounced Files or Consolidated');
      expect(result.reason).toContain('Left out 1 file that is a mix, master, reference or take.');
    }
  });
});

describe('check_stems headline', () => {
  it('agrees in number', async () => {
    const { rows, stems } = await measured({ ...MATCHED, 'Drums.wav': { amplitude: 1.6 } });
    // The rows point at no file on disk: the injected analyser answers with the in-memory measurements.
    const executor = setup(rows, async filePath => stems.find(stem => stem.file.file_name === filePath.split(/[/\\]/).pop())!.analysis);
    const one = await executor('check_stems', { projectId: 'night-drive' });
    expect(one.status === 'verified' ? one.receipt.summary : one).toMatch(/ 1 of 8 checks fails: clipping \(Drums\.wav, \d+ runs\)\. /);
    const two = await measured({ ...MATCHED, 'Drums.wav': { amplitude: 1.6 }, 'Bass.wav': { seconds: 0.3 } });
    const checks = runStemChecks(two.rows, two.stems, []);
    const { deliveryHeadline } = await import('./delivery');
    expect(deliveryHeadline(checks)).toMatch(/^2 of 8 checks fail: lengths differ .* and clipping \(Drums\.wav, \d+ runs\)\.$/);
  });
});

// ── Tool level ──
function setup(rows: MixFileRow[], analyze?: MixCheckDeps['analyze']) {
  return createAgentCommandExecutor({
    session: () => 'session',
    project: id => (id === 'night-drive' ? { name: 'Night Drive', source: join(projectFolder, 'Night Drive.als') } : null),
    versions: () => [], files: () => [], package: async () => null,
    mixCheck: { projectFiles: id => (id === 'night-drive' ? rows : []), libraryFiles: () => [], analyze },
  });
}

describe('check_stems tool', () => {
  const real = [
    write('Stems/Drums.wav', stemWav({ amplitude: 1.6 })), write('Stems/Bass.wav', stemWav({ channels: 1 })),
    write('Stems/Keys.wav', stemWav()), write('Stems/Vox.wav', stemWav()), write('Bounces/Night Drive Mix.wav', stemWav()),
  ];

  it('measures the indexed stems at user priority and reports a clipping stem', async () => {
    pool.calls.length = 0;
    const result = await setup(real)('check_stems', { projectId: 'night-drive' });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(pool.calls.map(call => call.options)).toEqual(Array(4).fill({ priority: 'user' }));
    expect(pool.calls.some(call => call.filePath.includes('Mix'))).toBe(false);
    const { summary, evidence, tool } = result.receipt;
    expect(tool).toBe('check_stems');
    expect(summary).toMatch(/^Checked 4 stems in “Stems”: the only stem set \(named like a stem folder, 4 audio files\)/);
    expect(summary).toMatch(/1 of 8 checks fails: clipping \(Drums\.wav, \d+ runs\)\./);
    expect(summary).toContain('Channels: 3 stereo (Drums.wav, Keys.wav, Vox.wav), 1 mono (Bass.wav); informational only.');
    expect(summary.endsWith(STEM_PACK_HONESTY)).toBe(true);
    expect(STEM_PACK_HONESTY).toBe('Measured from the files; Wavi does not judge the mix.');
    expect(evidence.filter(line => line.startsWith('check | '))).toHaveLength(8);
    expect(evidence.filter(line => line.startsWith('stem | '))).toHaveLength(4);
  });

  it('answers not_found for an empty set and an unknown folder without analysing', async () => {
    const spy = vi.fn(async () => { throw new Error('should not analyse'); });
    expect(await setup([], spy)('check_stems', { projectId: 'night-drive' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('Export the stems into the project folder') });
    expect(await setup(real, spy)('check_stems', { projectId: 'night-drive', folder: '/Users/someone/Desktop' })).toMatchObject({ status: 'not_found' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('is unavailable without the dependency and runs through the action executor with schema checks', async () => {
    const bare = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Night Drive', source: '' }), versions: () => [], files: () => [], package: async () => null });
    expect(await bare('check_stems', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable' });
    const execute = createStudioActionExecutor({
      navigateToComment: async () => ({ status: 'not_found' as const }), playLatestMix: async () => ({ status: 'not_found' as const }),
      runSavedSkill: () => ({ status: 'not_found' as const, reason: '' }), agentCommand: setup(real),
    });
    expect(await execute({ version: 1, tool: 'check_stems', arguments: { projectId: 'night-drive', folder: 'Stems' } })).toMatchObject({ status: 'verified' });
    expect(await execute({ version: 1, tool: 'check_stems', arguments: { projectId: 'night-drive', path: '/tmp/x' } })).toMatchObject({ status: 'denied' });
  });

  it('is advertised read-only and may run from the phone, with the same argument checks', () => {
    const entry = studioCapabilities([{ id: 'night-drive', name: 'Night Drive' }]).tools.find(tool => tool.tool === 'check_stems');
    expect(entry).toMatchObject({ permissions: ['read_project', 'read_indexed_audio'] });
    expect(entry?.resultStatuses).not.toContain('preview');
    expect(REMOTE_READ_ONLY_TOOLS.has('check_stems')).toBe(true);
    expect(validAgentCommandArguments('check_stems', { projectId: 'local', folder: 'Stems' })).toBe(true);
    expect(validAgentCommandArguments('check_stems', { projectId: 'local', path: '/tmp/x.wav' })).toBe(false);
  });
});
