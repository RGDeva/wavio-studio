import type { IAudioMetadata } from 'music-metadata';
import { audioFeatures } from './audioFeatures';

export const limits = { maxMemoryAllocation: 4 * 1024 * 1024, maxMetadataEntries: 512 };
export const prefixBytes = 12 * 1024 * 1024;
export const sampleSeconds = 15;
export type Evidence = Record<string, { source: 'header' | 'tag' | 'pcm' | 'estimate'; confidence: number }>;

function positive(value?: number) {
  return value && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function headerFacts({ format, common }: IAudioMetadata) {
  const cover = common.picture?.find(p => /^image\/(png|jpeg|webp)$/i.test(p.format) && p.data.length <= 128 * 1024);
  const tags = {
    title: common.title?.trim().slice(0, 256), artist: common.artist?.slice(0, 256),
    album: common.album?.slice(0, 256), genre: common.genres?.[0]?.slice(0, 128),
    year: positive(common.year), bpm: positive(common.bpm), key: common.key?.trim().slice(0, 24),
    artwork: cover ? 'data:' + cover.format + ';base64,' + encode(cover.data) : undefined,
  };
  const header = {
    format: format.container, duration: positive(format.duration), channels: positive(format.numberOfChannels),
    bitDepth: positive(format.bitsPerSample), sampleRate: positive(format.sampleRate),
    bitrate: positive(format.bitrate) ? Math.round(format.bitrate! / 1000) : undefined,
  };
  const evidence: Evidence = {};
  for (const [field, value] of Object.entries(header)) if (value) evidence[field] = { source: 'header', confidence: 1 };
  for (const [field, value] of Object.entries(tags)) if (value) evidence[field] = { source: 'tag', confidence: 0.9 };
  return { ...header, ...tags, evidence };
}

function encode(data: Uint8Array) {
  let binary = '';
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(binary);
}

export function withSignal(header: ReturnType<typeof headerFacts>, mono: Float32Array, rate: number) {
  const signal = audioFeatures(mono, rate);
  const evidence = { ...header.evidence };
  for (const [field, value] of Object.entries(signal)) {
    if (value == null || evidence[field]) continue;
    evidence[field] = ['bpm', 'key', 'soundTags'].includes(field)
      ? { source: 'estimate', confidence: 0.6 } : { source: 'pcm', confidence: 1 };
  }
  return { ...header, ...signal, bpm: header.bpm ?? signal.bpm, key: header.key ?? signal.key, evidence };
}

export type AudioFacts = ReturnType<typeof withSignal>;

// Parse only uncompressed, explicitly supported layouts. Never infer PCM from the extension.
export function pcmPrefix(bytes: Uint8Array, fileSize: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = (p: number) => String.fromCharCode(...bytes.subarray(p, p + 4));
  const le = id(0) === 'RIFF' && id(8) === 'WAVE';
  if (!le && !(id(0) === 'FORM' && id(8) === 'AIFF')) return;
  let channels = 0, bits = 0, rate = 0, float = false;
  for (let p = 12; p + 8 <= bytes.length;) {
    const kind = id(p);
    const length = view.getUint32(p + 4, le);
    p += 8;
    if (p + length > fileSize) return;
    if (kind === (le ? 'fmt ' : 'COMM')) {
      if (length < (le ? 16 : 18) || p + length > bytes.length) return;
      channels = view.getUint16(p + (le ? 2 : 0), le);
      bits = view.getUint16(p + (le ? 14 : 6), le);
      if (le) {
        let codec = view.getUint16(p, true);
        if (codec === 65534 && length >= 40) codec = view.getUint32(p + 24, true);
        if (codec !== 1 && !(codec === 3 && bits === 32)) return;
        float = codec === 3;
        rate = view.getUint32(p + 4, true);
      } else {
        rate = Math.round(view.getUint32(p + 10) * 2 ** (view.getUint16(p + 8) - 16414));
      }
    } else if (kind === (le ? 'data' : 'SSND')) {
      if (!channels || channels > 32 || rate < 4000 || rate > 384000 || ![8,16,24,32].includes(bits)) return;
      if (!le && (length < 8 || p + 8 > bytes.length)) return;
      const start = le ? p : p + 8 + view.getUint32(p);
      const frameSize = channels * bits / 8;
      const frames = Math.floor((Math.min(p + length, bytes.length) - start) / frameSize);
      if (frames <= 0) return;
      const mono = new Float32Array(Math.min(rate * sampleSeconds, frames));
      let offset = start;
      for (let i = 0; i < mono.length; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++, offset += bits / 8) {
          if (float) sum += view.getFloat32(offset, true);
          else if (bits === 8) sum += (le ? view.getUint8(offset) - 128 : view.getInt8(offset)) / 128;
          else if (bits === 16) sum += view.getInt16(offset, le) / 32768;
          else if (bits === 32) sum += view.getInt32(offset, le) / 2147483648;
          else {
            const high = view.getInt16(offset + (le ? 1 : 0), le);
            sum += (high * 256 + view.getUint8(offset + (le ? 0 : 2))) / 8388608;
          }
        }
        mono[i] = sum / channels;
      }
      return { mono, rate };
    }
    p += length + length % 2;
  }
}
