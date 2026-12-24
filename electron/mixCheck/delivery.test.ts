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
import { createStudioActionExecutor, studioCapabilities } from '../studioActions';
import { analyzeMixBuffer, type MixAnalysis } from './analysis';
import {
  DELIVERY_DISCLAIMER, deliveryHeadline, resolvePreset, runDeliveryChecks, TAIL_CUT_PEAK_DBFS, type DeliveryCheck,
} from './delivery';
import type { MixCheckDeps, MixFileRow } from './mixCheck';
import { aiff, sine, wav, type Signal, type WavSpec } from './__tests__/wavFixture';

const root = mkdtempSync(join(tmpdir(), 'wavi-delivery-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function measure(buffer: Buffer): Promise<MixAnalysis> {
  const result = await analyzeMixBuffer(buffer);
  if (result.status !== 'verified') throw new Error(result.reason);
  return result;
}

/** A tone that starts at once and fades out over its last 0.4 s, so the edges are clean. */
const faded = (amplitude: number, seconds: number, sampleRate = 48_000, offset = 0): Signal => (channel, frame) => {
  const fadeFrames = 0.4 * sampleRate, total = seconds * sampleRate;
  const gain = Math.min(1, Math.max(0, (total - frame) / fadeFrames));
  return amplitude * gain * Math.sin(2 * Math.PI * 1000 * frame / sampleRate + channel * 0.3) + offset;
};
const clean = (spec: Partial<WavSpec> = {}) => wav({ bits: 24, seconds: 2, signal: faded(0.1, spec.seconds ?? 2, spec.sampleRate ?? 48_000), ...spec });
const statusOf = (checks: DeliveryCheck[]) => Object.fromEntries(checks.map(check => [check.id, check.status]));

describe('presets', () => {
  it('resolves names, with label as an alias for distribution and distribution as the default', () => {
    expect(resolvePreset(undefined)).toBe('distribution');
    expect(resolvePreset('label')).toBe('distribution');
    expect(resolvePreset('Distributor')).toBe('distribution');
    expect(resolvePreset('mastering_handoff')).toBe('mastering_handoff');
    expect(resolvePreset('mastering')).toBe('mastering_handoff');
    expect(resolvePreset('spotify')).toBeNull();
  });

  it('passes a clean 24-bit stereo master on every distribution check', async () => {
    const checks = runDeliveryChecks(await measure(clean()), 'distribution');
    expect(checks).toHaveLength(9);
    expect(checks.every(check => check.status === 'pass')).toBe(true);
    expect(deliveryHeadline(checks)).toBe('All 9 checks pass.');
  });

  it('accepts AIFF', async () => {
    const checks = runDeliveryChecks(await measure(aiff(2, faded(0.3, 2, 44_100))), 'distribution');
    expect(checks[0]).toMatchObject({ id: 'format', status: 'pass', measured: 'AIFF' });
    expect(statusOf(checks)).toMatchObject({ sample_rate: 'pass', bit_depth: 'warn' });
  });
});

describe('format checks on fixture WAVs', () => {
  it('warns on 16-bit, fails below 44.1 kHz, and warns on 32-bit float for distribution only', async () => {
    const sixteen = runDeliveryChecks(await measure(clean({ bits: 16, sampleRate: 44_100 })), 'distribution');
    expect(sixteen.find(check => check.id === 'bit_depth')).toMatchObject({ status: 'warn', short: '16-bit (24-bit preferred)' });
    expect(sixteen.find(check => check.id === 'sample_rate')).toMatchObject({ status: 'pass', measured: '44.1 kHz' });
    const low = runDeliveryChecks(await measure(clean({ sampleRate: 22_050 })), 'distribution');
    expect(low.find(check => check.id === 'sample_rate')).toMatchObject({ status: 'fail', measured: '22.1 kHz' });
    const float = await measure(clean({ bits: 32, float: true }));
    expect(runDeliveryChecks(float, 'distribution').find(check => check.id === 'bit_depth')).toMatchObject({ status: 'warn', measured: '32-bit float' });
    expect(runDeliveryChecks(float, 'mastering_handoff').find(check => check.id === 'bit_depth')).toMatchObject({ status: 'pass' });
    expect(runDeliveryChecks(await measure(clean({ bits: 16 })), 'mastering_handoff').find(check => check.id === 'bit_depth'))
      .toMatchObject({ status: 'warn', short: '16-bit (24-bit or 32-bit float preferred)' });
  });

  it('fails a mono file for distribution', async () => {
    const checks = runDeliveryChecks(await measure(clean({ channels: 1 })), 'distribution');
    expect(checks.find(check => check.id === 'channels')).toMatchObject({ status: 'fail', measured: 'mono' });
  });
});

describe('edges on fixture WAVs', () => {
  it('fails more than 2 s of leading silence for distribution and warns for mastering', async () => {
    const late = await measure(wav({ bits: 24, seconds: 5, signal: (c, f) => (f < 2.5 * 48_000 ? 0 : faded(0.3, 5)(c, f)) }));
    const distribution = runDeliveryChecks(late, 'distribution').find(check => check.id === 'leading_silence');
    expect(distribution).toMatchObject({ status: 'fail', short: 'leading silence (2.50 s, limit 2 s)' });
    expect(runDeliveryChecks(late, 'mastering_handoff').find(check => check.id === 'leading_silence')).toMatchObject({ status: 'warn' });
    const ok = await measure(wav({ bits: 24, seconds: 3, signal: (c, f) => (f < 1.5 * 48_000 ? 0 : faded(0.3, 3)(c, f)) }));
    expect(runDeliveryChecks(ok, 'distribution').find(check => check.id === 'leading_silence')).toMatchObject({ status: 'pass' });
  });

  it('fails a render cut off mid-note and passes one that fades out', async () => {
    const cut = await measure(wav({ bits: 24, seconds: 2, signal: sine(220, 0.7) }));
    const tail = runDeliveryChecks(cut, 'distribution').find(check => check.id === 'tail');
    expect(tail?.status).toBe('warn');
    expect(tail?.short).toMatch(/^possibly truncated tail \(last 50 ms at -3\.\d dBFS; fine if the song ends on a hard stop\)$/);
    expect(cut.edges!.tailPeakDbfs!).toBeGreaterThan(TAIL_CUT_PEAK_DBFS);
    expect(runDeliveryChecks(await measure(clean()), 'distribution').find(check => check.id === 'tail')).toMatchObject({ status: 'pass' });
  });

  it('warns about long trailing silence for mastering only', async () => {
    const long = await measure(wav({ bits: 24, channels: 1, sampleRate: 8_000, seconds: 14, signal: (c, f) => (f < 2 * 8_000 ? faded(0.3, 2, 8_000)(c, f) : 0) }));
    expect(runDeliveryChecks(long, 'mastering_handoff').find(check => check.id === 'tail')).toMatchObject({ status: 'warn' });
    expect(runDeliveryChecks(long, 'distribution').find(check => check.id === 'tail')).toMatchObject({ status: 'pass' });
  });
});

describe('clipping, true peak and DC offset on fixture WAVs', () => {
  it('fails clipping and true peak and words the headline like the spec', async () => {
    // A 16-bit sine driven into the rails for 1.5 s, then silence.
    const hot = await measure(wav({ bits: 16, seconds: 2, signal: (c, f) => (f < 1.5 * 48_000 ? Math.max(-1, Math.min(1, 2 * Math.sin(2 * Math.PI * 100 * f / 48_000))) : 0) }));
    const checks = runDeliveryChecks(hot, 'distribution');
    expect(statusOf(checks)).toMatchObject({ clipping: 'fail', true_peak: 'fail', bit_depth: 'warn', tail: 'pass', leading_silence: 'pass' });
    const runs = hot.levels!.clipRunsOf3;
    expect(runs).toBeGreaterThan(100);
    const peak = checks.find(check => check.id === 'true_peak')!;
    expect(peak.short).toMatch(/^true peak \(\+\d\.\d dBTP, limit -1\.0\)$/);
    expect(deliveryHeadline(checks)).toBe(`2 of 9 checks fail: clipping (${runs} runs) and ${peak.short}. 1 warning: 16-bit (24-bit preferred).`);
  });

  it('passes a true peak of exactly -1.0 dBTP as printed and fails anything above it', () => {
    const at = (tp: number) => runDeliveryChecks(fake({ tp }), 'distribution').find(check => check.id === 'true_peak')!.status;
    expect(at(-1.04)).toBe('pass');
    expect(at(-0.94)).toBe('fail');
  });

  it('warns on a small DC offset and fails a large one', async () => {
    const small = await measure(clean({ signal: faded(0.3, 2, 48_000, 0.003) }));
    expect(runDeliveryChecks(small, 'distribution').find(check => check.id === 'dc_offset')).toMatchObject({ status: 'warn' });
    const large = await measure(clean({ signal: faded(0.3, 2, 48_000, 0.02) }));
    expect(runDeliveryChecks(large, 'distribution').find(check => check.id === 'dc_offset')).toMatchObject({ status: 'fail' });
  });
});

describe('mastering handoff', () => {
  it('reads sample-peak headroom: ideal, tight but fine, and too hot', () => {
    const at = (sp: number) => runDeliveryChecks(fake({ sp }), 'mastering_handoff').find(check => check.id === 'headroom')!;
    expect(at(-4.5)).toMatchObject({ status: 'pass', measured: 'sample peak -4.5 dBFS (inside the ideal range)' });
    expect(at(-2)).toMatchObject({ status: 'pass', measured: 'sample peak -2.0 dBFS (less than the ideal 3 dB)' });
    expect(at(-0.5)).toMatchObject({ status: 'warn' });
  });

  it('reports heavy-limiting signs as a measurement, never a verdict', () => {
    const limited = runDeliveryChecks(fake({ tp: -0.3, lufs: -7 }), 'mastering_handoff').find(check => check.id === 'limiting')!;
    expect(limited).toMatchObject({ status: 'warn', measured: 'PLR 6.7 dB at -7.0 LUFS integrated' });
    expect(limited.short).not.toMatch(/\b(?:bad|wrong|ruined|over-?compressed)\b/i);
    expect(runDeliveryChecks(fake({ tp: -3, lufs: -16 }), 'mastering_handoff').find(check => check.id === 'limiting')).toMatchObject({ status: 'pass' });
  });

  it('always reports dither as unknown and runs nine checks', async () => {
    const checks = runDeliveryChecks(await measure(clean()), 'mastering_handoff');
    expect(checks).toHaveLength(9);
    expect(checks.find(check => check.id === 'dither')).toMatchObject({ status: 'unknown' });
    expect(deliveryHeadline(checks)).toMatch(/^None of the 9 checks fail\. 1 unknown: dither \(cannot be measured reliably/);
  });
});

describe('unknown checks', () => {
  it('never passes a value that was not measured', () => {
    const bare = fake({ tp: null, sp: null, lufs: null });
    delete bare.levels;
    delete bare.edges;
    const checks = runDeliveryChecks(bare, 'distribution');
    expect(statusOf(checks)).toMatchObject({ clipping: 'unknown', true_peak: 'unknown', leading_silence: 'unknown', tail: 'unknown' });
    for (const check of checks.filter(entry => entry.status === 'unknown')) expect(check.measured).toMatch(/^not measured/);
    const mastering = statusOf(runDeliveryChecks(bare, 'mastering_handoff'));
    expect(mastering).toMatchObject({ headroom: 'unknown', limiting: 'unknown', clipping: 'unknown', dither: 'unknown' });
  });
});

describe('headline wording', () => {
  const check = (id: string, status: DeliveryCheck['status'], short: string): DeliveryCheck => ({ id, label: id, status, measured: '', threshold: '', short });
  it('matches the spec sentence exactly', () => {
    const checks = [
      check('clipping', 'fail', 'clipping (8800 runs)'), check('true_peak', 'fail', 'true peak (+0.0 dBTP, limit -1.0)'),
      check('bit_depth', 'warn', '16-bit (24-bit preferred)'), ...Array.from({ length: 6 }, (_, n) => check(`ok${n}`, 'pass', '')),
    ];
    expect(deliveryHeadline(checks)).toBe('2 of 9 checks fail: clipping (8800 runs) and true peak (+0.0 dBTP, limit -1.0). 1 warning: 16-bit (24-bit preferred).');
    const single = [check('clipping', 'fail', 'clipping (8800 runs)'), ...Array.from({ length: 8 }, (_, n) => check(`ok${n}`, 'pass', ''))];
    expect(deliveryHeadline(single)).toBe('1 of 9 checks fails: clipping (8800 runs).');
    expect(DELIVERY_DISCLAIMER).toBe("Checked against common delivery guidance, not a specific distributor's contract.");
  });

  it('lists three items with commas and pluralises warnings', () => {
    const checks = [check('a', 'fail', 'A'), check('b', 'fail', 'B'), check('c', 'fail', 'C'), check('d', 'warn', 'D'), check('e', 'warn', 'E')];
    expect(deliveryHeadline(checks)).toBe('3 of 5 checks fail: A, B and C. 2 warnings: D and E.');
  });
});

// ── Tool level ──
const projectFolder = join(root, 'Night Drive');
mkdirSync(join(projectFolder, 'Bounces'), { recursive: true });
function indexed(name: string, audio: Buffer | null, extra: Partial<MixFileRow> = {}): MixFileRow {
  const filePath = join(projectFolder, 'Bounces', name);
  if (audio) writeFileSync(filePath, audio);
  return { id: `id-${name}`, file_path: filePath, file_name: name, role: null, local_status: 'present', modified_at: '2026-12-20T10:00:00Z', project_id: 'night-drive', ...extra };
}
const master = indexed('Night Drive Master.wav', clean({ bits: 16, sampleRate: 44_100 }), { modified_at: '2026-12-22T10:00:00Z' });
const premaster = indexed('Night Drive Premaster Mix.wav', clean(), { modified_at: '2026-12-21T10:00:00Z' });
const mp3 = indexed('Night Drive Master.mp3', Buffer.from('ID3'), { modified_at: '2026-12-23T10:00:00Z' });
const rows = [master, premaster, mp3];
const outside = join(root, 'Secret Master.wav');
writeFileSync(outside, clean());

function setup(analyze?: MixCheckDeps['analyze']) {
  return createAgentCommandExecutor({
    session: () => 'session',
    project: id => (id === 'night-drive' ? { name: 'Night Drive', source: join(projectFolder, 'Night Drive.als') } : null),
    versions: () => [], files: () => [], package: async () => null,
    mixCheck: { projectFiles: id => (id === 'night-drive' ? rows : []), libraryFiles: () => [], analyze },
  });
}

describe('check_delivery tool', () => {
  it('picks the newest WAV render the way check_mix does, says why, and analyses it at user priority', async () => {
    pool.calls.length = 0;
    const result = await setup()('check_delivery', { projectId: 'night-drive' });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(pool.calls).toEqual([{ filePath: master.file_path, options: { priority: 'user' } }]);
    const { summary, evidence, filePath, tool } = result.receipt;
    expect(tool).toBe('check_delivery');
    expect(filePath).toBe(master.file_path);
    expect(summary).toMatch(/^Picked Night Drive Master\.wav: the newest of 3 indexed renders .*Skipped newer Night Drive Master\.mp3: not WAV or AIFF\./);
    expect(summary).toContain('Checked for distribution. None of the 9 checks fail. 1 warning: 16-bit (24-bit preferred).');
    expect(summary.endsWith(DELIVERY_DISCLAIMER)).toBe(true);
    expect(evidence.filter(line => line.startsWith('check | '))).toHaveLength(9);
    expect(evidence).toContain('preset | distribution: common distributor guidance for a release master');
    expect(evidence.some(line => line.startsWith('edges | leading silence'))).toBe(true);
  });

  it('runs the label alias and the mastering preset on a named file', async () => {
    const label = await setup()('check_delivery', { projectId: 'night-drive', preset: 'label' });
    expect(label).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('Checked for distribution (label uses the distribution checks).') } });
    const mastering = await setup()('check_delivery', { projectId: 'night-drive', file: 'Night Drive Premaster Mix.wav', preset: 'mastering_handoff' });
    expect(mastering).toMatchObject({ status: 'verified', receipt: { filePath: premaster.file_path, summary: expect.stringContaining('Checked Night Drive Premaster Mix.wav, the file you named.') } });
    if (mastering.status === 'verified') expect(mastering.receipt.summary).toContain('1 unknown: dither');
  });

  it('refuses files outside the index and unknown presets without reading anything', async () => {
    const spy = vi.fn(async () => { throw new Error('should not analyse'); });
    const command = setup(spy);
    expect(await command('check_delivery', { projectId: 'night-drive', file: outside })).toMatchObject({ status: 'denied' });
    expect(await command('check_delivery', { projectId: 'night-drive', file: 'Secret Master.wav' })).toMatchObject({ status: 'not_found' });
    expect(await command('check_delivery', { projectId: 'night-drive', preset: 'spotify' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('mastering handoff') });
    expect(await command('check_delivery', { projectId: 'night-drive', file: 'Night Drive Master.mp3' })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('WAV or AIFF') });
    expect(spy).not.toHaveBeenCalled();
  });

  it('is unavailable without the dependency and runs through the action executor with schema checks', async () => {
    const bare = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Night Drive', source: '' }), versions: () => [], files: () => [], package: async () => null });
    expect(await bare('check_delivery', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable' });
    const execute = createStudioActionExecutor({
      navigateToComment: async () => ({ status: 'not_found' as const }), playLatestMix: async () => ({ status: 'not_found' as const }),
      runSavedSkill: () => ({ status: 'not_found' as const, reason: '' }), agentCommand: setup(async () => fake()),
    });
    expect(await execute({ version: 1, tool: 'check_delivery', arguments: { projectId: 'night-drive', preset: 'mastering_handoff' } })).toMatchObject({ status: 'verified' });
    expect(await execute({ version: 1, tool: 'check_delivery', arguments: { projectId: 'night-drive', path: outside } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'check_delivery', arguments: { projectId: 'night-drive', preset: 'x'.repeat(41) } })).toMatchObject({ status: 'denied' });
  });

  it('is advertised read-only and may run from the phone', () => {
    const entry = studioCapabilities([{ id: 'night-drive', name: 'Night Drive' }]).tools.find(tool => tool.tool === 'check_delivery');
    expect(entry).toMatchObject({ permissions: ['read_project', 'read_indexed_audio'] });
    expect(entry?.resultStatuses).not.toContain('preview');
    expect(REMOTE_READ_ONLY_TOOLS.has('check_delivery')).toBe(true);
  });
});

/** A hand-built analysis, so thresholds are tested to the tenth of a dB without rendering audio. */
function fake(o: { tp?: number | null; sp?: number | null; lufs?: number | null } = {}): MixAnalysis {
  const tp = o.tp === undefined ? -1.5 : o.tp;
  return {
    status: 'verified',
    format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate: 48_000, channels: 2, frames: 48_000 * 200, durationSeconds: 200 },
    loudness: { integratedLufs: o.lufs === undefined ? -14 : o.lufs, momentaryMaxLufs: -10, shortTermMaxLufs: -12, loudnessRangeLu: 6 },
    peaks: { samplePeakDbfs: o.sp === undefined ? (tp === null ? null : tp - 0.2) : o.sp, truePeakDbtp: tp, oversampling: 4 },
    clipping: { clippedSamples: 0, clipRuns: 0 },
    dcOffset: [0, 0],
    stereo: { correlation: 0.8, sideToMidDb: -12, effectivelyMono: false },
    bands: null,
    levels: { rmsDbfs: -16, noiseFloorDbfs: -60, activeFraction: 0.9, longestClipRun: 0, clipRunsOf3: 0 },
    edges: { leadingSilenceSeconds: 0.1, trailingSilenceSeconds: 0.5, tailPeakDbfs: null, tailRmsDbfs: null, tailWindowSeconds: 0.05, silenceThresholdDbfs: -60 },
    notes: [],
  };
}
