/**
 * Lightweight BPM detector for WAV/AIFF files.
 * Reads raw PCM samples and computes a short-window onset envelope,
 * then finds the dominant inter-onset interval
 * via autocorrelation. Works without any native binaries.
 */
import fs from 'fs';

// ─── WAV parser (PCM only) ───────────────────────────────────────────────────

interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number;
}

function parseWavHeader(buf: Buffer): WavInfo | null {
  try {
    if (buf.toString('ascii', 0, 4) !== 'RIFF') return null;
    if (buf.toString('ascii', 8, 12) !== 'WAVE') return null;

    let offset = 12;
    let audioFormat = 0;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = 0;
    let dataLength = 0;

    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      offset += 8;

      if (id === 'fmt ') {
        audioFormat = buf.readUInt16LE(offset);
        channels = buf.readUInt16LE(offset + 2);
        sampleRate = buf.readUInt32LE(offset + 4);
        bitsPerSample = buf.readUInt16LE(offset + 14);
      } else if (id === 'data') {
        dataOffset = offset;
        dataLength = size;
        break;
      }
      offset += size + (size % 2); // word-align
    }

    if (audioFormat !== 1 || !sampleRate || !channels || !dataOffset) return null;
    return { sampleRate, channels, bitsPerSample, dataOffset, dataLength };
  } catch {
    return null;
  }
}

// ─── AIFF parser (PCM / AIFF, not AIFF-C) ───────────────────────────────────

function parseAiffHeader(buf: Buffer): WavInfo | null {
  try {
    if (buf.toString('ascii', 0, 4) !== 'FORM') return null;
    const formType = buf.toString('ascii', 8, 12);
    if (formType !== 'AIFF') return null; // skip AIFF-C

    let offset = 12;
    let sampleRate = 0;
    let channels = 0;
    let bitsPerSample = 0;
    let dataOffset = 0;
    let dataLength = 0;

    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readInt32BE(offset + 4);
      offset += 8;

      if (id === 'COMM') {
        channels = buf.readInt16BE(offset);
        bitsPerSample = buf.readInt16BE(offset + 6);
        // 80-bit extended float for sample rate
        const exp = buf.readInt16BE(offset + 8) & 0x7fff;
        const mantHi = buf.readUInt32BE(offset + 10);
        sampleRate = Math.round(mantHi * Math.pow(2, exp - 16414));
      } else if (id === 'SSND') {
        dataOffset = offset + 8; // skip offset+blockSize fields
        dataLength = size - 8;
        break;
      }
      offset += size + (size % 2);
    }

    if (!sampleRate || !channels || !dataOffset) return null;
    return { sampleRate, channels, bitsPerSample: bitsPerSample || 16, dataOffset, dataLength };
  } catch {
    return null;
  }
}

// ─── PCM sample extraction ───────────────────────────────────────────────────

/** Read up to `maxSamples` mono float32 samples from raw PCM buffer. */
function extractSamples(buf: Buffer, info: WavInfo, maxSamples = 44100 * 30): Float32Array {
  const { bitsPerSample, channels, dataOffset, dataLength } = info;
  const bytesPerSample = bitsPerSample / 8;
  const bytesPerFrame = bytesPerSample * channels;
  const totalFrames = Math.min(Math.floor(dataLength / bytesPerFrame), maxSamples);

  const out = new Float32Array(totalFrames);
  const end = dataOffset + totalFrames * bytesPerFrame;

  let i = 0;
  for (let pos = dataOffset; pos < end && pos + bytesPerFrame <= buf.length; pos += bytesPerFrame) {
    let sample = 0;
    if (bitsPerSample === 16) {
      sample = buf.readInt16LE(pos) / 32768;
    } else if (bitsPerSample === 24) {
      const lo = buf.readUInt16LE(pos);
      const hi = buf.readInt8(pos + 2);
      sample = ((hi << 16) | lo) / 8388608;
    } else if (bitsPerSample === 32) {
      sample = buf.readInt32LE(pos) / 2147483648;
    } else if (bitsPerSample === 8) {
      sample = (buf.readUInt8(pos) - 128) / 128;
    }
    out[i++] = sample;
  }
  return out.subarray(0, i);
}

// ─── BPM estimation ──────────────────────────────────────────────────────────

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

function estimateBpm(samples: Float32Array, originalRate: number): number | null {
  // 1. Track increases in short-window RMS rather than individual waveform cycles.
  const windowSize = Math.max(1, Math.round(originalRate * WINDOW_MS / 1000));
  const envelopeRate = originalRate / windowSize;
  const env: number[] = [];
  let previous = 0;
  for (let offset = 0; offset + windowSize <= samples.length; offset += windowSize) {
    let energy = 0;
    for (let i = offset; i < offset + windowSize; i++) energy += samples[i] * samples[i];
    const rms = Math.sqrt(energy / windowSize);
    env.push(Math.max(0, rms - previous));
    previous = rms;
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

  if (bestLag < 1) return null;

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

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Detect BPM from a WAV or AIFF file.
 * Reads only the first ~30 seconds of audio to keep it fast.
 * Returns null if the file can't be parsed or BPM can't be determined.
 */
export async function detectBpm(filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    try {
      // Read first 10MB max (enough for header + 30s @44.1kHz/16bit/stereo)
      const fd = fs.openSync(filePath, 'r');
      const size = Math.min(fs.fstatSync(fd).size, 10 * 1024 * 1024);
      const buf = Buffer.allocUnsafe(size);
      fs.readSync(fd, buf, 0, size, 0);
      fs.closeSync(fd);

      const ext = filePath.toLowerCase();
      const info = ext.endsWith('.aif') || ext.endsWith('.aiff')
        ? parseAiffHeader(buf)
        : parseWavHeader(buf);

      if (!info) return resolve(null);

      const samples = extractSamples(buf, info);
      if (samples.length < info.sampleRate * 2) return resolve(null); // need ≥2s

      const bpm = estimateBpm(samples, info.sampleRate);
      resolve(bpm);
    } catch {
      resolve(null);
    }
  });
}
