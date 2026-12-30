/**
 * Audio analyzer — extracts key and duration from WAV/AIFF files.
 * Pure TypeScript, no native deps. Works alongside bpmDetector.ts.
 *
 * Key detection: chromagram via DFT on downsampled mono PCM,
 * then Krumhansl-Schmuckler key-finding algorithm.
 * Duration: computed from sample count / sample rate in the file header.
 */
import fs from 'fs';
import { pcmPrefix, prefixBytes } from './audioFacts';
import { audioFeatures } from './audioFeatures';

// ─── WAV header parser ────────────────────────────────────────────────────────

interface AudioInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number;
}

function parseWavHeader(buf: Buffer): AudioInfo | null {
  try {
    if (buf.toString('ascii', 0, 4) !== 'RIFF') return null;
    if (buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    let channels = 0, sampleRate = 0, bitsPerSample = 0;
    let dataOffset = 0, dataLength = 0;
    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      if (id === 'fmt ') {
        channels = buf.readUInt16LE(offset + 10);
        sampleRate = buf.readUInt32LE(offset + 12);
        bitsPerSample = buf.readUInt16LE(offset + 22);
      } else if (id === 'data') {
        dataOffset = offset + 8;
        dataLength = size;
        break;
      }
      offset += 8 + size + (size % 2);
    }
    if (!sampleRate || !dataOffset) return null;
    return { sampleRate, channels, bitsPerSample, dataOffset, dataLength };
  } catch { return null; }
}

// ─── AIFF header parser ───────────────────────────────────────────────────────

function parseAiffHeader(buf: Buffer): AudioInfo | null {
  try {
    if (buf.toString('ascii', 0, 4) !== 'FORM') return null;
    const form = buf.toString('ascii', 8, 12);
    if (form !== 'AIFF' && form !== 'AIFC') return null;
    let offset = 12;
    let channels = 0, sampleRate = 0, bitsPerSample = 0;
    let dataOffset = 0, dataLength = 0;
    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32BE(offset + 4);
      if (id === 'COMM') {
        channels = buf.readUInt16BE(offset + 8);
        bitsPerSample = buf.readUInt16BE(offset + 14);
        // 80-bit extended float for sampleRate
        const exp = buf.readUInt16BE(offset + 16) & 0x7fff;
        const mant = buf.readUInt32BE(offset + 18);
        sampleRate = Math.round(mant * Math.pow(2, exp - 16414));
      } else if (id === 'SSND') {
        dataOffset = offset + 16; // skip 8-byte header in SSND
        dataLength = size - 8;
        break;
      }
      offset += 8 + size + (size % 2); // AIFF chunks are word-aligned
    }
    if (!sampleRate || !dataOffset) return null;
    return { sampleRate, channels, bitsPerSample, dataOffset, dataLength };
  } catch { return null; }
}

function parseHeader(buf: Buffer): AudioInfo | null {
  return parseWavHeader(buf) ?? parseAiffHeader(buf);
}

// ─── Duration ────────────────────────────────────────────────────────────────

function computeDuration(info: AudioInfo): number {
  const bytesPerSample = Math.ceil(info.bitsPerSample / 8) || 2;
  const totalSamples = info.dataLength / (bytesPerSample * info.channels);
  return totalSamples / info.sampleRate;
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface AudioAnalysis {
  duration: number;       // seconds
  key: string | null;     // e.g. "A minor"
}

export function sampleRateFromAudioHeader(bytes: Buffer): number | null {
  return parseHeader(bytes)?.sampleRate ?? null;
}

export async function analyzeAudio(filePath: string): Promise<AudioAnalysis | null> {
  try {
    const stat = fs.statSync(filePath);
    const buf = Buffer.alloc(Math.min(stat.size, prefixBytes));
    const fd = fs.openSync(filePath, 'r');
    try {
      if (fs.readSync(fd, buf, 0, buf.length, 0) !== buf.length) return null;
    } finally {
      fs.closeSync(fd);
    }
    const info = parseHeader(buf);
    const pcm = pcmPrefix(buf, stat.size);
    if (!info || !pcm) return null;
    const duration = computeDuration(info);
    const key = audioFeatures(pcm.mono, pcm.rate).key ?? null;
    return { duration, key };
  } catch {
    return null;
  }
}
