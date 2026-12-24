import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ACTIVITY_MARGIN_DB, analyzeMixBuffer, analyzeMixFile, edgeStats, levelStats, SILENCE_THRESHOLD_DBFS, TAIL_WINDOW_SECONDS, type MixAnalysis } from './analysis';
import { aiff, sine, wav } from './__tests__/wavFixture';

async function measure(buffer: Buffer, chunkFrames?: number): Promise<MixAnalysis> {
  const result = await analyzeMixBuffer(buffer, chunkFrames ? { chunkFrames } : {});
  if (result.status !== 'verified') throw new Error(result.reason);
  return result;
}

describe('BS.1770 loudness', () => {
  it('reads -3.01 LUFS for a 0 dBFS 997 Hz sine in one channel (the BS.1770-4 calibration point)', async () => {
    const leftOnly = await measure(wav({ bits: 24, seconds: 5, signal: (channel, frame) => (channel === 0 ? sine(997)(0, frame) : 0) }));
    expect(leftOnly.loudness.integratedLufs).toBeCloseTo(-3.01, 1);
    const mono = await measure(wav({ channels: 1, bits: 24, seconds: 5, signal: sine(997) }));
    expect(mono.loudness.integratedLufs).toBeCloseTo(-3.01, 1);
    expect(mono.notes.join(' ')).toContain('Mono file');
    expect(mono.stereo).toBeNull();
  });

  it('reads about 0 LUFS when the same sine is in both channels, since BS.1770 sums channel energy', async () => {
    const result = await measure(wav({ bits: 24, seconds: 5, signal: sine(997) }));
    expect(result.loudness.integratedLufs).toBeCloseTo(0, 1);
    expect(result.loudness.shortTermMaxLufs).toBeCloseTo(0, 1);
    // A steady tone has no loudness range.
    expect(result.loudness.loudnessRangeLu).toBeCloseTo(0, 1);
  });

  it('tracks level: a 1 kHz sine 20 dB down reads 20 LU lower', async () => {
    const loud = await measure(wav({ seconds: 4, signal: sine(1000, 0.5) }));
    const quiet = await measure(wav({ seconds: 4, signal: sine(1000, 0.05) }));
    expect(loud.loudness.integratedLufs! - quiet.loudness.integratedLufs!).toBeCloseTo(20, 1);
    expect(loud.peaks.samplePeakDbfs).toBeCloseTo(-6.02, 1);
  });

  it('applies the relative gate: a quiet tail does not drag the integrated value down', async () => {
    // 10 s at -20 dBFS then 10 s at -60 dBFS. The tail is more than 10 LU below and is gated out.
    const result = await measure(wav({ seconds: 20, signal: (_c, frame) => sine(1000, frame < 480_000 ? 0.1 : 0.001)(0, frame) }));
    const loudOnly = await measure(wav({ seconds: 10, signal: sine(1000, 0.1) }));
    // Blocks straddling the drop still pass the gate, so allow a small difference.
    expect(Math.abs(result.loudness.integratedLufs! - loudOnly.loudness.integratedLufs!)).toBeLessThan(0.2);
  });

  it('measures loudness range across sections within 20 LU of each other (EBU Tech 3342)', async () => {
    // 10 s at -20 dBFS then 10 s at -32 dBFS: a 12 LU step.
    const result = await measure(wav({ seconds: 20, signal: (_c, frame) => sine(1000, frame < 480_000 ? 0.1 : 0.1 / 3.981)(0, frame) }));
    expect(result.loudness.loudnessRangeLu!).toBeGreaterThan(11);
    expect(result.loudness.loudnessRangeLu!).toBeLessThan(13);
  });

  it('reports silence as gated, not as a number', async () => {
    const result = await measure(wav({ seconds: 2, signal: () => 0 }));
    expect(result.loudness.integratedLufs).toBeNull();
    expect(result.loudness.unavailableReason).toContain('absolute gate');
    expect(result.peaks.samplePeakDbfs).toBeNull();
    expect(result.peaks.truePeakDbtp).toBeNull();
    expect(result.bands).toBeNull();
  });

  it('gives the same answer whatever the chunk size', async () => {
    const buffer = wav({ seconds: 3.3, signal: (c, f) => sine(440 + c * 3, 0.3)(c, f) + sine(5000, 0.1)(c, f) });
    const whole = await measure(buffer);
    const small = await measure(buffer, 777);
    expect(small.loudness.integratedLufs).toBeCloseTo(whole.loudness.integratedLufs!, 6);
    expect(small.peaks.truePeakDbtp).toBeCloseTo(whole.peaks.truePeakDbtp!, 6);
    expect(small.stereo!.correlation).toBeCloseTo(whole.stereo!.correlation!, 6);
  });
});

describe('peaks and clipping', () => {
  it('finds an inter-sample peak: a quarter-rate sine sampled at 45 degrees peaks 3 dB above its samples', async () => {
    // Samples land at +-0.707 of the waveform's real peak.
    const result = await measure(wav({ bits: 24, seconds: 1, signal: sine(12_000, 0.9, 48_000, Math.PI / 4) }));
    expect(result.peaks.samplePeakDbfs).toBeCloseTo(ampDb(0.9 * Math.SQRT1_2), 1);
    expect(result.peaks.truePeakDbtp).toBeCloseTo(ampDb(0.9), 0);
    expect(result.peaks.truePeakDbtp! - result.peaks.samplePeakDbfs!).toBeGreaterThan(2.5);
    expect(result.clipping.clippedSamples).toBe(0);
  });

  it('counts clipped runs in a full-scale square wave and finds its true peak above 0 dBFS', async () => {
    // 1 kHz square at full scale: 24 identical samples per half cycle.
    const result = await measure(wav({ seconds: 1, signal: (_c, frame) => (Math.floor(frame / 24) % 2 ? -1 : 1) }));
    expect(result.peaks.samplePeakDbfs).toBeCloseTo(0, 2);
    expect(result.clipping.clipRuns).toBe(2 * 2 * 1000);
    expect(result.clipping.clippedSamples).toBe(2 * 48_000);
    expect(result.peaks.truePeakDbtp!).toBeGreaterThan(result.peaks.samplePeakDbfs! + 0.5);
  });

  it('does not call a single full-scale sample clipping', async () => {
    const result = await measure(wav({ seconds: 1, signal: (_c, frame) => (frame === 1000 ? 1 : 0.1 * Math.sin(frame / 10)) }));
    expect(result.clipping.clipRuns).toBe(0);
  });

  it('tracks a true peak that sits across a chunk boundary', async () => {
    const buffer = wav({ bits: 24, seconds: 0.5, signal: sine(12_000, 0.5, 48_000, Math.PI / 4) });
    const reference = await measure(buffer);
    for (const chunk of [1, 5, 11, 4097]) expect((await measure(buffer, chunk)).peaks.truePeakDbtp).toBeCloseTo(reference.peaks.truePeakDbtp!, 9);
  });
});

describe('stereo, DC and band balance', () => {
  it('reports correlation -1 for polarity-inverted channels and +1 for identical ones', async () => {
    const inverted = await measure(wav({ seconds: 1, signal: (channel, frame) => (channel ? -1 : 1) * sine(220, 0.5)(0, frame) }));
    expect(inverted.stereo!.correlation).toBeCloseTo(-1, 3);
    expect(inverted.stereo!.effectivelyMono).toBe(false);
    const same = await measure(wav({ seconds: 1, signal: sine(220, 0.5) }));
    expect(same.stereo!.correlation).toBeCloseTo(1, 3);
    expect(same.stereo!.effectivelyMono).toBe(true);
    const wide = await measure(wav({ seconds: 1, signal: (channel, frame) => sine(channel ? 330 : 220, 0.5)(0, frame) }));
    expect(Math.abs(wide.stereo!.correlation!)).toBeLessThan(0.05);
  });

  it('measures DC offset per channel', async () => {
    const result = await measure(wav({ seconds: 1, signal: (channel, frame) => (channel ? 0 : 0.05) + sine(1000, 0.2)(0, frame) }));
    expect(result.dcOffset[0]).toBeCloseTo(0.05, 3);
    expect(result.dcOffset[1]).toBeCloseTo(0, 3);
  });

  it('puts a low sine in the low band and a high sine in the high band', async () => {
    const low = await measure(wav({ seconds: 2, signal: sine(60, 0.5) }));
    const high = await measure(wav({ seconds: 2, signal: sine(10_000, 0.5) }));
    const band = (result: MixAnalysis, id: string) => result.bands!.find(b => b.id === id)!.relativeDb!;
    expect(band(low, 'low')).toBeGreaterThan(-0.5);
    expect(band(low, 'high')).toBeLessThan(-40);
    expect(band(high, 'high')).toBeGreaterThan(-0.5);
    expect(band(high, 'low')).toBeLessThan(-40);
  });
});

describe('formats', () => {
  const tone = sine(1000, 0.5);
  it('decodes 16, 24 and 32-bit integer, 32-bit float and WAVE_FORMAT_EXTENSIBLE to the same measurements', async () => {
    const reference = await measure(wav({ bits: 16, seconds: 1, signal: tone }));
    for (const spec of [{ bits: 24 }, { bits: 32 }, { bits: 32, float: true }, { bits: 24, extensible: true }, { bits: 32, float: true, extensible: true }] as const) {
      const result = await measure(wav({ ...spec, seconds: 1, signal: tone }));
      expect(result.format).toMatchObject({ container: 'wav', bitDepth: spec.bits, encoding: 'float' in spec ? 'float' : 'pcm_int', sampleRate: 48_000, channels: 2 });
      expect(result.loudness.integratedLufs).toBeCloseTo(reference.loudness.integratedLufs!, 2);
      expect(result.peaks.samplePeakDbfs).toBeCloseTo(-6.02, 2);
    }
    expect(reference.format.durationSeconds).toBeCloseTo(1, 6);
  });

  it('reads float samples above full scale and counts them', async () => {
    const result = await measure(wav({ bits: 32, float: true, seconds: 0.5, signal: sine(1000, 1.5) }));
    expect(result.peaks.samplePeakDbfs).toBeCloseTo(ampDb(1.5), 1);
    expect(result.clipping.clippedSamples).toBeGreaterThan(0);
  });

  it('decodes AIFF and little-endian AIFC (sowt)', async () => {
    for (const compression of [undefined, 'sowt', 'NONE']) {
      const result = await measure(aiff(1, tone, compression));
      expect(result.format).toMatchObject({ container: 'aiff', sampleRate: 44_100, channels: 2, bitDepth: 16 });
      expect(result.peaks.samplePeakDbfs).toBeCloseTo(-6.02, 1);
    }
  });

  it('refuses compressed and unknown formats with a reason instead of guessing', async () => {
    const cases: Array<[Buffer, string]> = [
      [Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.alloc(100)]), 'MP3'],
      [Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.alloc(100)]), 'FLAC'],
      [Buffer.concat([Buffer.from('\x00\x00\x00\x20ftypM4A ', 'latin1'), Buffer.alloc(100)]), 'AAC/M4A'],
      [Buffer.from('this is not audio at all, just text', 'latin1'), 'could not identify'],
    ];
    for (const [buffer, words] of cases) {
      const result = await analyzeMixBuffer(buffer);
      expect(result).toMatchObject({ status: 'unsupported', reason: expect.stringContaining(words) });
    }
    const compressedAifc = await analyzeMixBuffer(aiff(0.1, tone, 'ima4'));
    expect(compressedAifc).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('compressed') });
    const adpcm = wav({ seconds: 0.1, signal: tone });
    adpcm.writeUInt16LE(2, 20);
    expect(await analyzeMixBuffer(adpcm)).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('format code 2') });
  });

  it('refuses surround files, oversize files and overlong renders', async () => {
    expect(await analyzeMixBuffer(wav({ channels: 6, seconds: 0.1, signal: tone }))).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('6 channels') });
    const buffer = wav({ seconds: 2, signal: tone });
    expect(await analyzeMixBuffer(buffer, { maxBytes: 1000 })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('MB') });
    expect(await analyzeMixBuffer(buffer, { maxDurationSeconds: 1 })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('minutes') });
  });

  describe('from disk', () => {
    const folder = mkdtempSync(join(tmpdir(), 'wavi-mix-analysis-'));
    afterAll(() => rmSync(folder, { recursive: true, force: true }));
    it('reads a file in chunks and reports a missing file as unavailable', async () => {
      const filePath = join(folder, 'Night Drive Master.wav');
      writeFileSync(filePath, wav({ seconds: 2, signal: tone }));
      const result = await analyzeMixFile(filePath, { chunkFrames: 1000 });
      expect(result).toMatchObject({ status: 'verified', format: { frames: 96_000 } });
      expect(await analyzeMixFile(join(folder, 'gone.wav'))).toMatchObject({ status: 'unavailable' });
      expect(await analyzeMixFile(folder)).toMatchObject({ status: 'unavailable' });
    });
  });
});

describe('level statistics (Take Review)', () => {
  it('takes the noise floor from the quietest 10% of blocks and counts blocks well above it as active', () => {
    // 20 blocks: 2 at -80 dBFS (the quietest 10%), 6 at -75 (within the margin), 12 at -20.
    const power = (db: number) => Math.pow(10, db / 10);
    const blocks = [...Array(2).fill(power(-80)), ...Array(6).fill(power(-75)), ...Array(12).fill(power(-20))];
    const stats = levelStats(blocks, blocks.reduce((a, b) => a + b, 0), blocks.length);
    expect(stats.noiseFloorDbfs).toBeCloseTo(-80, 6);
    expect(stats.activeFraction).toBeCloseTo(12 / 20, 6);
    expect(ACTIVITY_MARGIN_DB).toBe(12);
    expect(levelStats([0, 0, power(-30)], power(-30), 3)).toMatchObject({ noiseFloorDbfs: null, activeFraction: 1 / 3 });
    expect(levelStats([], 0, 0)).toEqual({ rmsDbfs: null, noiseFloorDbfs: null, activeFraction: 0, longestClipRun: 0, clipRunsOf3: 0 });
  });

  it('measures RMS, noise floor and activity on decoded audio, without changing the existing outputs', async () => {
    let seed = 7;
    const noise = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296 * 2 - 1; };
    // One second on, one second off, over a -46 dBFS RMS noise bed (uniform noise of amplitude 0.01).
    const signal = (_c: number, f: number) => 0.01 * noise() + (Math.floor(f / 48_000) % 2 === 0 ? 0.5 * Math.sin(2 * Math.PI * 440 * f / 48_000) : 0);
    const result = await measure(wav({ channels: 1, seconds: 4, signal }));
    expect(result.levels?.noiseFloorDbfs).toBeCloseTo(ampDb(0.01 / Math.sqrt(3)), 0);
    expect(result.levels?.activeFraction).toBeCloseTo(0.5, 1);
    expect(result.levels?.rmsDbfs).toBeCloseTo(10 * Math.log10((0.125 + 0.0001 / 3) / 2), 0);
    expect(result.clipping).toEqual({ clippedSamples: 0, clipRuns: 0 });
    expect(result.levels).toMatchObject({ longestClipRun: 0, clipRunsOf3: 0 });
  });

  it('counts full-scale runs of three or more and the longest run, next to the existing two-sample count', async () => {
    const samples = new Array(48_000).fill(0);
    samples.splice(1000, 2, 1, 1); // a run of 2: counted by clipping, not by clipRunsOf3
    samples.splice(2000, 5, 1, 1, 1, 1, 1); // a run of 5
    samples.splice(3000, 3, -1, -1, -1); // a run of 3 on the bottom rail
    const result = await measure(wav({ channels: 1, seconds: 1, signal: (_c, f) => samples[f] }));
    expect(result.clipping).toEqual({ clippedSamples: 10, clipRuns: 3 });
    expect(result.levels).toMatchObject({ clipRunsOf3: 2, longestClipRun: 5 });
  });
});

describe('edges: leading and trailing silence and the closing 50 ms', () => {
  it('computes silence and tail level from exact frame indices', () => {
    expect(SILENCE_THRESHOLD_DBFS).toBe(-60);
    expect(TAIL_WINDOW_SECONDS).toBe(0.05);
    const stats = edgeStats({ frames: 48_000, sampleRate: 48_000, firstLoudFrame: 4_800, lastLoudFrame: 47_999, tailPeak: 0.5, tailMeanSquare: 0.125, tailFrames: 2_400 });
    expect(stats.leadingSilenceSeconds).toBeCloseTo(0.1, 6);
    expect(stats.trailingSilenceSeconds).toBe(0);
    expect(stats.tailPeakDbfs).toBeCloseTo(ampDb(0.5), 6);
    expect(stats.tailRmsDbfs).toBeCloseTo(10 * Math.log10(0.125), 6);
    expect(stats.tailWindowSeconds).toBeCloseTo(0.05, 6);
    // Nothing above the threshold: the whole file is silence at both ends.
    expect(edgeStats({ frames: 24_000, sampleRate: 48_000, firstLoudFrame: -1, lastLoudFrame: -1, tailPeak: 0, tailMeanSquare: 0, tailFrames: 2_400 }))
      .toMatchObject({ leadingSilenceSeconds: 0.5, trailingSilenceSeconds: 0.5, tailPeakDbfs: null, tailRmsDbfs: null });
  });

  it('measures a late start and a faded, silent ending on decoded audio, across chunk boundaries', async () => {
    // 2.5 s of silence, 2 s of tone, 1.5 s of silence.
    const signal = (_c: number, f: number) => (f >= 120_000 && f < 216_000 ? 0.5 * Math.sin(2 * Math.PI * 440 * f / 48_000) : 0);
    for (const chunkFrames of [undefined, 1000]) {
      const result = await measure(wav({ seconds: 6, signal }), chunkFrames);
      expect(result.edges?.leadingSilenceSeconds).toBeCloseTo(2.5, 2);
      expect(result.edges?.trailingSilenceSeconds).toBeCloseTo(1.5, 2);
      expect(result.edges?.tailPeakDbfs).toBeNull();
    }
  });

  it('reads a render cut off mid-note as a loud last 50 ms with no trailing silence', async () => {
    const result = await measure(wav({ channels: 1, bits: 24, seconds: 2, signal: sine(220, 0.7) }), 777);
    expect(result.edges?.leadingSilenceSeconds).toBeLessThan(0.001);
    expect(result.edges?.trailingSilenceSeconds).toBeLessThan(0.001);
    expect(result.edges?.tailPeakDbfs).toBeCloseTo(ampDb(0.7), 1);
    expect(result.edges?.tailRmsDbfs).toBeCloseTo(ampDb(0.7) - 3.01, 0);
    // Low-level dither noise at -80 dBFS stays below the silence threshold.
    const dithered = await measure(wav({ channels: 1, seconds: 1, signal: (_c, f) => (f < 24_000 ? 0.0001 * (f % 2 ? 1 : -1) : 0.5) }));
    expect(dithered.edges?.leadingSilenceSeconds).toBeCloseTo(0.5, 2);
  });
});

function ampDb(value: number) { return 20 * Math.log10(value); }
