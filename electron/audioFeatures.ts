const WINDOW_MS = 5;      // onset envelope window
const MAX_REPORTED_BPM = 180;

function hasComparableHalfBeat(env: number[], length: number, period: number, halfLag: number) {
  const profile = new Array<number>(period).fill(0);
  const completeLength = length - length % period;
  for (let i = 0; i < completeLength; i++) profile[i % period] += env[i];
  let peak = 0;
  for (let phase = 1; phase < period; phase++) {
    if (profile[phase] > profile[peak]) peak = phase;
  }
  const offbeat = (peak + halfLag) % period;
  const offbeatStrength = Math.max(
    profile[(offbeat + period - 1) % period],
    profile[offbeat],
    profile[(offbeat + 1) % period],
  );
  return offbeatStrength >= profile[peak] * 0.9;
}

export function estimateBpm(samples: Float32Array, originalRate: number): number | null {
  // 1. Track increases in short-window RMS rather than individual waveform cycles.
  const windowSize = Math.max(1, Math.round(originalRate * WINDOW_MS / 1000));
  const envelopeRate = originalRate / windowSize;
  const env: number[] = [];
  // Compare adjacent 25ms windows at the original hop rate. A single
  // 5ms frame is short enough to follow chord beating instead of attacks.
  const energies: number[] = [];
  let recent = 0, previous = 0;
  for (let offset = 0; offset + windowSize <= samples.length; offset += windowSize) {
    let energy = 0;
    for (let i = offset; i < offset + windowSize; i++) energy += samples[i] * samples[i];
    const n = energies.length;
    energies.push(energy);
    recent += energy - (energies[n - 5] ?? 0);
    previous += (energies[n - 5] ?? 0) - (energies[n - 10] ?? 0);
    env.push(Math.max(0, recent - previous) / (windowSize * 5));
  }

  // 2. Mean-normalize envelope
  let mean = 0;
  for (const v of env) mean += v;
  mean /= env.length || 1;
  for (let i = 0; i < env.length; i++) env[i] -= mean;

  // 3. Autocorrelation over BPM range 60–200
  const minLag = Math.round(envelopeRate * 60 / 200); // 200 BPM
  const maxLag = Math.round(envelopeRate * 60 / 60);  // 60 BPM
  const useLen = Math.min(env.length, Math.round(envelopeRate * 15)); // use 15s max

  let bestLag = -1;
  let bestCorr = -Infinity;
  const correlations: number[] = [];

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    for (let i = 0; i < useLen - lag; i++) {
      corr += env[i] * env[i + lag];
    }
    correlations[lag] = corr;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  const power = env.slice(0, useLen).reduce((sum, value) => sum + value * value, 0);
  if (power < 1e-6 || bestCorr < power * 0.2 || bestLag < 1) return null;

  // Prefer the beat over every other beat when both have nearly equal support.
  if (bestCorr > 0) {
    const period = bestLag;
    const halfLag = period / 2;
    const minOctaveLag = Math.ceil(envelopeRate * 60 / MAX_REPORTED_BPM);
    let threshold = bestCorr * 0.97;
    for (let lag = Math.max(minOctaveLag, Math.floor(halfLag)); lag <= Math.ceil(halfLag); lag++) {
      if (correlations[lag] >= threshold && hasComparableHalfBeat(env, useLen, period, lag)) {
        bestLag = lag;
        threshold = correlations[lag];
      }
    }
  }

  let offset = 0;
  if (bestLag > minLag && bestLag < maxLag) {
    const left = correlations[bestLag - 1];
    const right = correlations[bestLag + 1];
    const curvature = left - 2 * correlations[bestLag] + right;
    if (curvature < 0) offset = Math.max(-0.5, Math.min(0.5, (left - right) / (2 * curvature)));
  }
  const bpm = Math.round(envelopeRate * 60 / (bestLag + offset));
  // Fold into 60–180 range
  let b = bpm;
  while (b > MAX_REPORTED_BPM) b = Math.round(b / 2);
  while (b < 60) b = Math.round(b * 2);
  return b;
}

// Krumhansl-Schmuckler profiles
const MAJOR_PROFILE = [6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88];
const MINOR_PROFILE = [6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17];
const NOTE_NAMES    = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];

function pearsonCorrelation(a: number[], b: number[]): number {
  const n = a.length;
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  let num = 0, denA = 0, denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA, db = b[i] - meanB;
    num += da * db; denA += da * da; denB += db * db;
  }
  return num / (Math.sqrt(denA) * Math.sqrt(denB) + 1e-10);
}

// Sample a bounded set of Hann-windowed frames across four octaves.
// The original C4-only scan missed bass and misread inversions.
function estimateKey(mono: Float32Array, rate: number): string | undefined {
  const step = Math.max(1, Math.floor(rate / 8000));
  const size = Math.floor(0.24 * rate / step);
  const frame = new Float32Array(size);
  const chroma = new Float64Array(12);
  const stride = Math.floor(rate / 3);
  for (let start = 0; start + size * step <= mono.length; start += stride) {
    for (let i = 0; i < size; i++) {
      let sum = 0;
      for (let j = 0; j < step; j++) sum += mono[start + i * step + j];
      frame[i] = sum / step * (1 - Math.cos(2 * Math.PI * i / size));
    }
    for (let note = 0; note < 48; note++) {
      const hz = 65.4064 * 2 ** (note / 12);
      const coeff = 2 * Math.cos(2 * Math.PI * hz * step / rate);
      let a = 0, b = 0;
      for (let i = 0; i < size; i++) {
        const next = frame[i] + coeff * a - b;
        b = a;
        a = next;
      }
      chroma[note % 12] += Math.sqrt(Math.max(0, a*a + b*b - coeff*a*b));
    }
  }
  const peak = Math.max(...chroma);
  if (!peak || chroma.filter(v => v > peak * 0.2).length < 3) return;
  let best = 0, second = 0, key: string | undefined;
  for (let root = 0; root < 12; root++) {
    const rotated = Array.from(chroma, (_, i) => chroma[(root + i) % 12]);
    for (const profile of [MAJOR_PROFILE, MINOR_PROFILE]) {
      const score = pearsonCorrelation(rotated, profile);
      if (score > best) {
        second = best;
        best = score;
        key = NOTE_NAMES[root] + (profile === MAJOR_PROFILE ? ' major' : ' minor');
      } else second = Math.max(second, score);
    }
  }
  return best >= 0.55 && best - second >= 0.06 ? key : undefined;
}

export function audioFeatures(mono: Float32Array, rate: number, bins = 128) {
  if (!mono.length || !Number.isInteger(rate) || rate < 4000 || rate > 384000) return {};
  const waveform = new Array<number>(bins).fill(0);
  let sum = 0;
  for (let i = 0; i < mono.length; i++) {
    const sample = mono[i];
    if (!Number.isFinite(sample)) return {};
    const bin = Math.floor(i * bins / mono.length);
    waveform[bin] = Math.max(waveform[bin], Math.abs(sample));
    sum += sample * sample;
  }
  const rmsDbfs = sum ? Math.round(100 * Math.log10(sum / mono.length)) / 10 : undefined;
  const key = mono.length >= rate * 3 ? estimateKey(mono, rate) : undefined;
  const bpm = mono.length >= rate * 2 ? estimateBpm(mono, rate) ?? undefined : undefined;
  const soundTags = [...(key ? ['tonal'] : []), ...(bpm ? ['rhythmic'] : [])];
  return { waveform, rmsDbfs, key, bpm, soundTags, analyzedSeconds: mono.length / rate };
}
