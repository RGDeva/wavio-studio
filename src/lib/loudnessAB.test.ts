import { describe, expect, it } from 'vitest';
import { computeGainMatch, measureIntegratedLufs } from './loudnessAB';

function sine(db: number, sampleRate = 48000, frequency = 1000) {
  return Float32Array.from({ length: sampleRate * 2 }, (_, i) =>
    10 ** (db / 20) * Math.sin(2 * Math.PI * frequency * i / sampleRate));
}

describe('BS.1770 integrated loudness', () => {
  it.each([44100, 48000, 96000])('measures a 1 kHz tone and matches it by attenuation at %i Hz', sampleRate => {
    const a = measureIntegratedLufs([sine(-12, sampleRate)], sampleRate);
    const b = measureIntegratedLufs([sine(-18, sampleRate)], sampleRate);
    expect(a.lufs).toBeCloseTo(-15.0, 0);
    expect(a.peakDbfs).toBeCloseTo(-12, 1);
    const match = computeGainMatch(a, b, true);
    expect(match.deltaDb).toBeCloseTo(6, 1);
    expect(match.targetLufs).toBe(b.lufs);
    expect(match.gainB).toBe(1);
    expect(match.gainA).toBeLessThan(1);
    const matched = measureIntegratedLufs([sine(-12, sampleRate).map(value => value * match.gainA)], sampleRate);
    expect(Math.abs(matched.lufs - b.lufs)).toBeLessThan(0.2);
    expect(computeGainMatch(b, a, true).gainB).toBeCloseTo(match.gainA);
  });

  it('applies K-weighting and excludes blocks below the relative gate', () => {
    const reference = sine(-12);
    const low = measureIntegratedLufs([sine(-12, 48000, 30)], 48000);
    const loud = measureIntegratedLufs([reference], 48000);
    expect(low.lufs).toBeLessThan(loud.lufs - 6);
    const tail = new Float32Array(reference.length * 3);
    tail.set(reference);
    tail.set(sine(-52), reference.length);
    expect(measureIntegratedLufs([tail], 48000).lufs).toBeCloseTo(loud.lufs, 0);
  });

  it('treats zero, empty, and below-gate material as unmeasurable', () => {
    const silence = measureIntegratedLufs([new Float32Array(48000)], 48000);
    expect(silence).toEqual({ lufs: -Infinity, peakDbfs: -Infinity, isSilent: true });
    expect(measureIntegratedLufs([], 48000)).toEqual(silence);
    expect(measureIntegratedLufs([sine(-90)], 48000).isSilent).toBe(true);
    const tone = measureIntegratedLufs([sine(-12)], 48000);
    expect(computeGainMatch(silence, tone, true)).toEqual({
      gainA: 1, gainB: 1, trimDbA: 0, trimDbB: 0, deltaDb: 0, targetLufs: null,
    });
  });

  it('reports the difference but leaves both tracks at unity in bypass', () => {
    const a = measureIntegratedLufs([sine(-12)], 48000);
    const b = measureIntegratedLufs([sine(-18)], 48000);
    const match = computeGainMatch(a, b, false);
    expect(match).toMatchObject({ gainA: 1, gainB: 1, trimDbA: 0, trimDbB: 0 });
    expect(match.deltaDb).toBeCloseTo(6, 1);
  });
});
