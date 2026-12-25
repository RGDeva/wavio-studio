import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeMixBuffer, probeMixFile } from './analysis';
import { sanitizeAnalysisOptions } from './analysisProtocol';

// 16-bit mono sine, one level per segment, so a stretch can be told apart by its loudness.
function wav(segments: Array<{ seconds: number; amplitude: number }>, rate = 8000): Buffer {
  const frames = segments.reduce((sum, s) => sum + s.seconds * rate, 0);
  const data = Buffer.alloc(frames * 2);
  let i = 0;
  for (const { seconds, amplitude } of segments) {
    for (let n = 0; n < seconds * rate; n++, i++) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 32767 * amplitude), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8); header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('section measurements', () => {
  const file = wav([{ seconds: 6, amplitude: 0.05 }, { seconds: 6, amplitude: 0.5 }]);

  it('measures only the asked stretch and says which one', async () => {
    const quiet = await analyzeMixBuffer(file, { startSeconds: 0, endSeconds: 6 });
    const loud = await analyzeMixBuffer(file, { startSeconds: 6, endSeconds: 12 });
    if (quiet.status !== 'verified' || loud.status !== 'verified') throw new Error('not measured');
    expect(loud.loudness.integratedLufs! - quiet.loudness.integratedLufs!).toBeCloseTo(20, 0);
    expect(quiet.peaks.truePeakDbtp!).toBeLessThan(-25);
    expect(loud.peaks.truePeakDbtp!).toBeGreaterThan(-7);
    expect(quiet.window).toEqual({ startSeconds: 0, endSeconds: 6 });
    // format still describes the whole file
    expect(quiet.format.durationSeconds).toBe(12);
  });

  it('clamps a stretch past the end to the file', async () => {
    const tail = await analyzeMixBuffer(file, { startSeconds: 9, endSeconds: 30 });
    if (tail.status !== 'verified') throw new Error('not measured');
    expect(tail.window).toEqual({ startSeconds: 9, endSeconds: 12 });
  });

  it('measures the whole file and adds no window when none is asked', async () => {
    const whole = await analyzeMixBuffer(file);
    if (whole.status !== 'verified') throw new Error('not measured');
    expect(whole.window).toBeUndefined();
  });

  it('reads a render\u2019s length from its header', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wavi-probe-'));
    try {
      writeFileSync(join(dir, 'mix.wav'), file);
      writeFileSync(join(dir, 'notes.txt'), 'not audio at all');
      expect(await probeMixFile(join(dir, 'mix.wav'))).toEqual({ durationSeconds: 12, sampleRate: 8000, channels: 1 });
      expect(await probeMixFile(join(dir, 'notes.txt'))).toMatchObject({ status: 'unsupported' });
      expect(await probeMixFile(join(dir, 'gone.wav'))).toEqual({ status: 'unavailable', reason: 'The file is not on disk any more.' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('passes a stretch to the worker, zero start included, and nothing else', () => {
    expect(sanitizeAnalysisOptions({ startSeconds: 0, endSeconds: 24, clamped: true, priority: 'user' })).toEqual({ startSeconds: 0, endSeconds: 24 });
    expect(sanitizeAnalysisOptions({ startSeconds: -1, endSeconds: Number.NaN })).toEqual({});
  });
});
