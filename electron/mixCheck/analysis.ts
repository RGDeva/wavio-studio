/**
 * Mix Check analysis: measures the producer's OWN rendered audio file.
 *
 * Pure TypeScript, no native modules, no network. It reads PCM WAV and AIFF
 * (and AIFC with no compression) and refuses everything else with a reason
 * instead of guessing. It never writes, alters or generates audio.
 *
 * Measurements:
 *   loudness     ITU-R BS.1770-4: K-weighting, 400 ms blocks with 75% overlap,
 *                absolute gate -70 LUFS, relative gate -10 LU. Short-term (3 s)
 *                maximum and loudness range per EBU Tech 3342.
 *   peaks        sample peak (dBFS) and true peak (dBTP, 4x oversampled with a
 *                windowed-sinc interpolator, the method BS.1770-4 Annex 2 describes).
 *   clipping     runs of two or more consecutive full-scale samples.
 *   DC offset    mean value per channel.
 *   stereo       correlation of left and right, and whether the side signal is
 *                so small that the file is effectively mono.
 *   band balance coarse energy split of the mid signal into five bands, as dB
 *                relative to the total. A shape, not a frequency response.
 *   levels       RMS, a noise floor (the quietest 10% of 50 ms blocks), the share
 *                of time above that floor, and the longest full-scale run. Take
 *                Review reads these to compare raw recordings.
 *   edges        leading and trailing silence (time before the first and after the
 *                last sample above -60 dBFS) and the level of the last 50 ms.
 *                Delivery Check reads these to spot a late start or a cut-off tail.
 *
 * The file is read in chunks so a 10 minute 48 kHz stereo render never sits in
 * memory as a whole; only 100 ms loudness sums are kept for the gating passes.
 */
import { promises as fs } from 'node:fs';

export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_MAX_DURATION_SECONDS = 30 * 60;
const DEFAULT_CHUNK_FRAMES = 65_536;
const TRUE_PEAK_OVERSAMPLING = 4;

export interface MixAnalysisOptions {
  /** Larger files are refused before anything is decoded. */
  maxBytes?: number;
  /** Longer audio is refused after the header is read. */
  maxDurationSeconds?: number;
  /** Frames decoded per step. Smaller values only matter to tests. */
  chunkFrames?: number;
  /**
   * Measure only this stretch of the file, in seconds from its start. Both are clamped to the file,
   * so a window past the end measures what is there. Every measurement then describes the window,
   * and `window` on the result says which stretch it was. Unset measures the whole file.
   */
  startSeconds?: number;
  endSeconds?: number;
}

export interface BandEnergy {
  id: 'low' | 'low_mid' | 'mid' | 'high_mid' | 'high';
  label: string;
  lowHz: number;
  highHz: number | null;
  /** Energy of this band relative to the sum of all bands, in dB. Null when the band holds nothing. */
  relativeDb: number | null;
}

export interface MixAnalysis {
  status: 'verified';
  format: {
    container: 'wav' | 'aiff';
    encoding: 'pcm_int' | 'float';
    bitDepth: number;
    sampleRate: number;
    channels: number;
    frames: number;
    durationSeconds: number;
  };
  loudness: {
    /** Null when the file is shorter than one 400 ms block or every block is below the gates. */
    integratedLufs: number | null;
    momentaryMaxLufs: number | null;
    shortTermMaxLufs: number | null;
    loudnessRangeLu: number | null;
    /** Why a loudness value is null, in plain words. */
    unavailableReason?: string;
  };
  peaks: {
    /** Null for digital silence. */
    samplePeakDbfs: number | null;
    truePeakDbtp: number | null;
    oversampling: number;
  };
  clipping: {
    /** Samples inside runs of two or more consecutive full-scale samples, all channels. */
    clippedSamples: number;
    clipRuns: number;
  };
  /** Mean sample value per channel (linear, full scale = 1). */
  dcOffset: number[];
  /** Null for a mono file. */
  stereo: {
    correlation: number | null;
    /** Side energy relative to mid energy in dB. Null when one of them is zero. */
    sideToMidDb: number | null;
    effectivelyMono: boolean;
  } | null;
  /** Null for silence. */
  bands: BandEnergy[] | null;
  /**
   * Plain level statistics, unweighted. Always set by this analyser; optional only so
   * callers that build a MixAnalysis by hand (tests, older fakes) still type-check.
   */
  levels?: LevelStats;
  /** Silence at the start and end and the level of the last 50 ms. Optional for the same reason as `levels`. */
  edges?: EdgeStats;
  /**
   * Set only when a stretch was asked for (startSeconds or endSeconds): the stretch actually measured
   * after clamping to the file. `format` still describes the whole file.
   */
  window?: { startSeconds: number; endSeconds: number };
  notes: string[];
}

/** A sample at or below this level, on every channel, counts as silence for the edge measurements. */
export const SILENCE_THRESHOLD_DBFS = -60;
/** Length of the closing window whose level shows whether the render was cut off. */
export const TAIL_WINDOW_SECONDS = 0.05;

export interface EdgeStats {
  /** Seconds before the first sample above SILENCE_THRESHOLD_DBFS. The whole duration when nothing is above it. */
  leadingSilenceSeconds: number;
  /** Seconds after the last sample above SILENCE_THRESHOLD_DBFS. The whole duration when nothing is above it. */
  trailingSilenceSeconds: number;
  /** Highest sample in the last TAIL_WINDOW_SECONDS (or the whole file if shorter), in dBFS. Null for digital silence. */
  tailPeakDbfs: number | null;
  /** RMS of the same window, averaged over channels, in dBFS. Null for digital silence. */
  tailRmsDbfs: number | null;
  /** Length of the tail window actually measured, in seconds. */
  tailWindowSeconds: number;
  silenceThresholdDbfs: number;
}

/** Length of the short blocks the noise floor and active fraction are measured on. */
export const LEVEL_BLOCK_SECONDS = 0.05;
/** The noise floor is the mean power of this share of blocks, the quietest ones. */
export const NOISE_FLOOR_FRACTION = 0.1;
/** A block counts as active when it is this far above the noise floor. */
export const ACTIVITY_MARGIN_DB = 12;
/** Blocks quieter than this are digital silence, not noise, whatever the floor. */
export const ACTIVITY_ABSOLUTE_FLOOR_DBFS = -90;

export interface LevelStats {
  /** RMS of the whole file, averaged over channels, in dBFS (a full-scale sine reads -3). Null for digital silence. */
  rmsDbfs: number | null;
  /**
   * Mean power of the quietest 10% of 50 ms blocks, in dBFS RMS. Null when those blocks
   * are digital silence or the file is shorter than one block.
   */
  noiseFloorDbfs: number | null;
  /** Share of 50 ms blocks louder than the noise floor plus ACTIVITY_MARGIN_DB, 0 to 1. */
  activeFraction: number;
  /** Longest run of consecutive full-scale samples on one rail, in any channel. */
  longestClipRun: number;
  /** Runs of three or more consecutive full-scale samples, all channels. */
  clipRunsOf3: number;
}

export type MixAnalysisFailure = { status: 'unsupported' | 'unavailable'; reason: string };

// ── Small DSP helpers ───────────────────────────────────────────────────────

type Biquad = { b0: number; b1: number; b2: number; a1: number; a2: number };
type BiquadState = { x1: number; x2: number; y1: number; y2: number };
const newState = (): BiquadState => ({ x1: 0, x2: 0, y1: 0, y2: 0 });

/** BS.1770-4 K-weighting for any sample rate (the coefficients the spec lists at 48 kHz, derived per rate). */
export function kWeightingFilters(sampleRate: number): [Biquad, Biquad] {
  let f0 = 1681.974450955533;
  const gainDb = 3.999843853973347;
  let q = 0.7071752369554196;
  let k = Math.tan(Math.PI * f0 / sampleRate);
  const vh = Math.pow(10, gainDb / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  let a0 = 1 + k / q + k * k;
  const shelf: Biquad = {
    b0: (vh + vb * k / q + k * k) / a0, b1: 2 * (k * k - vh) / a0, b2: (vh - vb * k / q + k * k) / a0,
    a1: 2 * (k * k - 1) / a0, a2: (1 - k / q + k * k) / a0,
  };
  f0 = 38.13547087602444;
  q = 0.5003270373238773;
  k = Math.tan(Math.PI * f0 / sampleRate);
  a0 = 1 + k / q + k * k;
  const highPass: Biquad = { b0: 1, b1: -2, b2: 1, a1: 2 * (k * k - 1) / a0, a2: (1 - k / q + k * k) / a0 };
  return [shelf, highPass];
}

/** RBJ cookbook low or high pass section. */
function passSection(kind: 'low' | 'high', sampleRate: number, frequency: number, q: number): Biquad {
  const w = 2 * Math.PI * frequency / sampleRate;
  const cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  const b1 = kind === 'low' ? (1 - cos) : -(1 + cos);
  const b0 = kind === 'low' ? (1 - cos) / 2 : (1 + cos) / 2;
  return { b0: b0 / a0, b1: b1 / a0, b2: b0 / a0, a1: -2 * cos / a0, a2: (1 - alpha) / a0 };
}

/** Fourth-order Butterworth as two sections. */
const BUTTERWORTH_Q = [0.5411961001461969, 1.3065629648763766];
const butterworth = (kind: 'low' | 'high', sampleRate: number, frequency: number) =>
  BUTTERWORTH_Q.map(q => passSection(kind, sampleRate, frequency, q));

function runBiquad(filter: Biquad, state: BiquadState, input: Float64Array, output: Float64Array) {
  const { b0, b1, b2, a1, a2 } = filter;
  let { x1, x2, y1, y2 } = state;
  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    output[i] = y;
  }
  state.x1 = x1; state.x2 = x2; state.y1 = y1; state.y2 = y2;
}

function besselI0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

/**
 * 4x polyphase interpolator: 12 taps per phase (48 taps, the length BS.1770-4
 * Annex 2 uses), Kaiser-windowed sinc. Phase 0 is the original sample, so only
 * phases 1 to 3 are computed. Each phase is normalised to unity gain at DC.
 * coefficients[p - 1][d + 6] multiplies x[j - d] for the point j + p/4.
 */
const TP_TAPS_BEFORE = 6, TP_TAPS_AFTER = 5;
const TRUE_PEAK_PHASES: Float64Array[] = (() => {
  const beta = 5;
  const halfWidth = TRUE_PEAK_OVERSAMPLING * (TP_TAPS_BEFORE + 0.25);
  const phases: Float64Array[] = [];
  for (let p = 1; p < TRUE_PEAK_OVERSAMPLING; p++) {
    const taps = new Float64Array(TP_TAPS_BEFORE + TP_TAPS_AFTER + 1);
    for (let d = -TP_TAPS_BEFORE; d <= TP_TAPS_AFTER; d++) {
      const i = TRUE_PEAK_OVERSAMPLING * d + p;
      const t = i / TRUE_PEAK_OVERSAMPLING;
      const sinc = Math.sin(Math.PI * t) / (Math.PI * t);
      const ratio = i / halfWidth;
      const window = besselI0(beta * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / besselI0(beta);
      taps[d + TP_TAPS_BEFORE] = sinc * window;
    }
    const sum = taps.reduce((acc, value) => acc + value, 0);
    for (let n = 0; n < taps.length; n++) taps[n] /= sum;
    phases.push(taps);
  }
  return phases;
})();
/** Largest possible interpolated value for a unit window: lets whole blocks be skipped once the peak is known. */
const TRUE_PEAK_GAIN_BOUND = Math.max(...TRUE_PEAK_PHASES.map(taps => taps.reduce((acc, value) => acc + Math.abs(value), 0)));
/** Samples kept between chunks: the look-back and look-ahead the interpolator needs. */
const TP_CARRY = TP_TAPS_BEFORE + TP_TAPS_AFTER;

const BAND_EDGES: Array<Omit<BandEnergy, 'relativeDb'>> = [
  { id: 'low', label: 'low end (below 120 Hz)', lowHz: 0, highHz: 120 },
  { id: 'low_mid', label: 'low-mids (120 to 500 Hz)', lowHz: 120, highHz: 500 },
  { id: 'mid', label: 'mids (500 Hz to 2 kHz)', lowHz: 500, highHz: 2000 },
  { id: 'high_mid', label: 'upper mids (2 to 6 kHz)', lowHz: 2000, highHz: 6000 },
  { id: 'high', label: 'highs (above 6 kHz)', lowHz: 6000, highHz: null },
];

const toDb = (power: number) => 10 * Math.log10(power);
const ampDb = (amplitude: number) => 20 * Math.log10(amplitude);

// ── Container parsing ───────────────────────────────────────────────────────

type Reader = { size: number; read: (offset: number, length: number) => Promise<Buffer> };

interface PcmLayout {
  container: 'wav' | 'aiff';
  encoding: 'pcm_int' | 'float';
  bitDepth: number;
  bytesPerSample: number;
  littleEndian: boolean;
  /** 8-bit WAV is unsigned. */
  unsigned8: boolean;
  sampleRate: number;
  channels: number;
  dataOffset: number;
  frames: number;
  notes: string[];
}

const unsupported = (reason: string): MixAnalysisFailure => ({ status: 'unsupported', reason });
const MEASURED_FORMATS = 'Wavi measures uncompressed WAV and AIFF renders. Export or bounce the mix as WAV (16, 24 or 32-bit) and check that file.';

/** Names a compressed format from its first bytes, so the refusal says what the file is. */
function sniffOtherFormat(head: Buffer): string | null {
  const ascii = (start: number, end: number) => head.subarray(start, end).toString('latin1');
  if (ascii(0, 4) === 'fLaC') return 'FLAC';
  if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return 'MP3';
  if (ascii(4, 8) === 'ftyp') return 'AAC/M4A';
  if (ascii(0, 4) === 'OggS') return 'Ogg';
  if (ascii(0, 4) === 'RF64' || ascii(0, 4) === 'BW64') return 'RF64 (WAV larger than 4 GB)';
  return null;
}

async function parseWav(reader: Reader, head: Buffer): Promise<PcmLayout | MixAnalysisFailure> {
  const notes: string[] = [];
  let offset = 12;
  let fmt: Buffer | null = null;
  let data: { offset: number; size: number } | null = null;
  while (offset + 8 <= reader.size && !data) {
    const header = offset + 8 <= head.length ? head.subarray(offset, offset + 8) : await reader.read(offset, 8);
    if (header.length < 8) break;
    const id = header.toString('latin1', 0, 4);
    const size = header.readUInt32LE(4);
    if (id === 'fmt ') {
      fmt = await reader.read(offset + 8, Math.min(size, 64));
    } else if (id === 'data') {
      let dataSize = size;
      if (offset + 8 + dataSize > reader.size) {
        // Some recorders leave the size unset while writing; measure what is on disk.
        dataSize = reader.size - offset - 8;
        notes.push('The WAV header declares more audio than the file holds; Wavi measured the audio that is present.');
      }
      data = { offset: offset + 8, size: dataSize };
    }
    offset += 8 + size + (size % 2);
  }
  if (!fmt || fmt.length < 16) return unsupported('This WAV file has no readable format chunk.');
  if (!data) return unsupported('This WAV file has no audio data chunk.');
  let tag = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const blockAlign = fmt.readUInt16LE(12);
  const bitDepth = fmt.readUInt16LE(14);
  if (tag === 0xfffe) {
    // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
    if (fmt.length < 26) return unsupported('This WAV file declares an extensible format but the format chunk is cut short.');
    tag = fmt.readUInt16LE(24);
  }
  if (tag !== 1 && tag !== 3) return unsupported(`This WAV file is encoded with format code ${tag}, not PCM or float. ${MEASURED_FORMATS}`);
  const encoding = tag === 3 ? 'float' : 'pcm_int';
  const validInt = [8, 16, 24, 32].includes(bitDepth);
  const validFloat = bitDepth === 32 || bitDepth === 64;
  if ((encoding === 'pcm_int' && !validInt) || (encoding === 'float' && !validFloat)) {
    return unsupported(`This WAV file uses ${bitDepth}-bit ${encoding === 'float' ? 'float' : 'integer'} samples, which Wavi does not measure.`);
  }
  const bytesPerSample = bitDepth / 8;
  if (blockAlign !== bytesPerSample * channels) return unsupported('This WAV file has an inconsistent frame size in its header.');
  return {
    container: 'wav', encoding, bitDepth, bytesPerSample, littleEndian: true, unsigned8: bitDepth === 8,
    sampleRate, channels, dataOffset: data.offset, frames: Math.floor(data.size / blockAlign), notes,
  };
}

/** 80-bit IEEE 754 extended float, the AIFF sample rate field. */
function readExtended(buffer: Buffer, offset: number): number {
  const exponent = buffer.readUInt16BE(offset) & 0x7fff;
  const hi = buffer.readUInt32BE(offset + 2);
  const lo = buffer.readUInt32BE(offset + 6);
  if (exponent === 0 && hi === 0 && lo === 0) return 0;
  const sign = buffer[offset] & 0x80 ? -1 : 1;
  return sign * (hi * Math.pow(2, exponent - 16383 - 31) + lo * Math.pow(2, exponent - 16383 - 63));
}

async function parseAiff(reader: Reader, head: Buffer): Promise<PcmLayout | MixAnalysisFailure> {
  const isAifc = head.toString('latin1', 8, 12) === 'AIFC';
  let offset = 12;
  let comm: Buffer | null = null;
  let sound: { offset: number; size: number } | null = null;
  while (offset + 8 <= reader.size && !(comm && sound)) {
    const header = await reader.read(offset, 8);
    if (header.length < 8) break;
    const id = header.toString('latin1', 0, 4);
    const size = header.readUInt32BE(4);
    if (id === 'COMM') comm = await reader.read(offset + 8, Math.min(size, 64));
    if (id === 'SSND') {
      const ssnd = await reader.read(offset + 8, 8);
      const skip = ssnd.length === 8 ? ssnd.readUInt32BE(0) : 0;
      sound = { offset: offset + 16 + skip, size: Math.min(size, reader.size - offset - 8) - 8 - skip };
    }
    offset += 8 + size + (size % 2);
  }
  if (!comm || comm.length < 18) return unsupported('This AIFF file has no readable COMM chunk.');
  if (!sound) return unsupported('This AIFF file has no sound data chunk.');
  const channels = comm.readUInt16BE(0);
  const declaredFrames = comm.readUInt32BE(2);
  const bitDepth = comm.readUInt16BE(6);
  const sampleRate = Math.round(readExtended(comm, 8));
  let encoding: PcmLayout['encoding'] = 'pcm_int';
  let littleEndian = false;
  if (isAifc) {
    const compression = comm.length >= 22 ? comm.toString('latin1', 18, 22) : '';
    if (compression === 'sowt') littleEndian = true;
    else if (compression === 'fl32' || compression === 'FL32') encoding = 'float';
    else if (compression !== 'NONE') return unsupported(`This AIFC file is compressed (${compression.trim() || 'unknown'}). ${MEASURED_FORMATS}`);
  }
  if (encoding === 'pcm_int' && ![8, 16, 24, 32].includes(bitDepth)) return unsupported(`This AIFF file uses ${bitDepth}-bit samples, which Wavi does not measure.`);
  const floatDepth = encoding === 'float' ? 32 : bitDepth;
  const bytesPerSample = floatDepth / 8;
  const frames = Math.min(declaredFrames, Math.floor(Math.max(0, sound.size) / (bytesPerSample * channels || 1)));
  return {
    container: 'aiff', encoding, bitDepth: floatDepth, bytesPerSample, littleEndian, unsigned8: false,
    sampleRate, channels, dataOffset: sound.offset, frames,
    notes: frames < declaredFrames ? ['The AIFF header declares more audio than the file holds; Wavi measured the audio that is present.'] : [],
  };
}

async function parseContainer(reader: Reader): Promise<PcmLayout | MixAnalysisFailure> {
  const head = await reader.read(0, Math.min(reader.size, 4096));
  if (head.length < 12) return unsupported('The file is too short to be an audio render.');
  const riff = head.toString('latin1', 0, 4), form = head.toString('latin1', 8, 12);
  if (riff === 'RIFF' && form === 'WAVE') return parseWav(reader, head);
  if (riff === 'FORM' && (form === 'AIFF' || form === 'AIFC')) return parseAiff(reader, head);
  const other = sniffOtherFormat(head);
  return unsupported(other ? `This file is ${other}. ${MEASURED_FORMATS}` : `Wavi could not identify this file as WAV or AIFF audio. ${MEASURED_FORMATS}`);
}

// ── Decoding ────────────────────────────────────────────────────────────────

function decodeChunk(buffer: Buffer, layout: PcmLayout, frames: number, out: Float64Array[]): number {
  const { channels, bytesPerSample, littleEndian, encoding, bitDepth } = layout;
  let nonFinite = 0;
  let position = 0;
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      let value: number;
      if (encoding === 'float') {
        value = bitDepth === 64
          ? (littleEndian ? buffer.readDoubleLE(position) : buffer.readDoubleBE(position))
          : (littleEndian ? buffer.readFloatLE(position) : buffer.readFloatBE(position));
        if (!Number.isFinite(value)) { nonFinite++; value = 0; }
      } else if (bytesPerSample === 2) {
        value = (littleEndian ? buffer.readInt16LE(position) : buffer.readInt16BE(position)) / 32768;
      } else if (bytesPerSample === 3) {
        value = (littleEndian ? buffer.readIntLE(position, 3) : buffer.readIntBE(position, 3)) / 8388608;
      } else if (bytesPerSample === 4) {
        value = (littleEndian ? buffer.readInt32LE(position) : buffer.readInt32BE(position)) / 2147483648;
      } else {
        value = layout.unsigned8 ? (buffer[position] - 128) / 128 : buffer.readInt8(position) / 128;
      }
      out[channel][frame] = value;
      position += bytesPerSample;
    }
  }
  return nonFinite;
}

// ── Analysis ────────────────────────────────────────────────────────────────

/** Loudness of a set of 100 ms sub-blocks summed over channels: -0.691 + 10 log10(sum). */
const blockLufs = (power: number) => (power > 0 ? -0.691 + toDb(power) : -Infinity);

function percentile(sorted: number[], fraction: number): number {
  const index = (sorted.length - 1) * fraction;
  const low = Math.floor(index), high = Math.ceil(index);
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
}

/** Sliding sums of `width` consecutive sub-blocks, as mean power per block. */
function windowPowers(subBlocks: number[], width: number): number[] {
  const out: number[] = [];
  let sum = 0;
  for (let i = 0; i < subBlocks.length; i++) {
    sum += subBlocks[i];
    if (i >= width) sum -= subBlocks[i - width];
    if (i >= width - 1) out.push(Math.max(0, sum) / width);
  }
  return out;
}

async function analyze(reader: Reader, options: MixAnalysisOptions): Promise<MixAnalysis | MixAnalysisFailure> {
  const layout = await parseContainer(reader);
  if ('status' in layout) return layout;
  const { channels, sampleRate, frames } = layout;
  if (channels < 1 || channels > 2) {
    return unsupported(`This file has ${channels} channels. Mix Check measures mono and stereo renders; bounce a stereo mix to check it.`);
  }
  if (sampleRate < 8000 || sampleRate > 384_000) return unsupported(`The sample rate ${sampleRate} Hz is outside what Mix Check measures (8 to 384 kHz).`);
  const durationSeconds = frames / sampleRate;
  const maxDuration = options.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS;
  if (durationSeconds > maxDuration) {
    return unsupported(`This render is ${Math.round(durationSeconds / 60)} minutes long. Mix Check measures files up to ${Math.round(maxDuration / 60)} minutes.`);
  }
  const notes = [...layout.notes];
  // A section: the same measurements over a stretch of the file. Clamped to the file, never extended.
  const windowed = options.startSeconds !== undefined || options.endSeconds !== undefined;
  const startFrame = Math.min(frames, Math.max(0, Math.round((options.startSeconds ?? 0) * sampleRate)));
  const endFrame = Math.min(frames, Math.max(startFrame, Math.round((options.endSeconds ?? durationSeconds) * sampleRate)));
  const measuredFrames = windowed ? endFrame - startFrame : frames;
  const firstFrame = windowed ? startFrame : 0;
  const chunkFrames = Math.max(1, Math.floor(options.chunkFrames ?? DEFAULT_CHUNK_FRAMES));
  const frameBytes = layout.bytesPerSample * channels;

  // Per-channel state.
  const kFilters = kWeightingFilters(sampleRate);
  const kStates = Array.from({ length: channels }, () => [newState(), newState()]);
  const samples = Array.from({ length: channels }, () => new Float64Array(chunkFrames));
  const weighted = Array.from({ length: channels }, () => new Float64Array(chunkFrames));
  const scratch = new Float64Array(chunkFrames);
  const tpCarry = Array.from({ length: channels }, () => new Float64Array(TP_CARRY));
  /** Signed length of the current full-scale run per channel: positive on the top rail, negative on the bottom. */
  const clipRun = new Array<number>(channels).fill(0);
  const sums = new Array<number>(channels).fill(0);
  let samplePeak = 0, truePeak = 0, clippedSamples = 0, clipRuns = 0, nonFinite = 0;
  let longestClipRun = 0, clipRunsOf3 = 0;
  // Edges: first and last frame above the silence threshold, and a ring of the last 50 ms.
  const silenceLevel = Math.pow(10, SILENCE_THRESHOLD_DBFS / 20);
  const tailFrames = Math.max(1, Math.round(sampleRate * TAIL_WINDOW_SECONDS));
  const tailPeaks = new Float64Array(tailFrames);
  const tailSquares = new Float64Array(tailFrames);
  let firstLoudFrame = -1, lastLoudFrame = -1, edgeFrames = 0;
  // Unweighted 50 ms blocks for the level statistics: mean square per sample, averaged over channels.
  const levelBlocks: number[] = [];
  const levelBlockFrames = Math.max(1, Math.round(sampleRate * LEVEL_BLOCK_SECONDS));
  let levelAccumulator = 0, levelFill = 0, rawEnergy = 0;
  let sumLL = 0, sumRR = 0, sumLR = 0;
  const clipLevel = layout.encoding === 'float' ? 1 : 1 - Math.pow(2, 1 - layout.bitDepth);

  // 100 ms sub-blocks of K-weighted energy, summed over channels with weight 1.0 (L, R and mono).
  const subBlockEnergy: number[] = [];
  let subBlockIndex = 0, subBlockAccumulator = 0, subBlockFill = 0;
  const subBlockEnd = (index: number) => Math.round((index + 1) * sampleRate / 10);
  let nextBoundary = subBlockEnd(0);
  let globalFrame = 0;

  // Band balance runs on the mid signal.
  const bandFilters = BAND_EDGES.map(edge => [
    ...(edge.lowHz > 0 ? butterworth('high', sampleRate, edge.lowHz) : []),
    ...(edge.highHz !== null && edge.highHz < sampleRate / 2 ? butterworth('low', sampleRate, edge.highHz) : []),
  ]);
  const bandStates = bandFilters.map(filters => filters.map(newState));
  const bandEnergy = new Array<number>(BAND_EDGES.length).fill(0);
  const mid = new Float64Array(chunkFrames);

  const trackTruePeak = (channel: number, chunk: Float64Array, count: number) => {
    // ext = carried samples + this chunk; points j + p/4 are computed for j with full look-back and look-ahead.
    const ext = new Float64Array(TP_CARRY + count);
    ext.set(tpCarry[channel]);
    ext.set(chunk.subarray(0, count), TP_CARRY);
    const first = TP_TAPS_AFTER, last = ext.length - 1 - TP_TAPS_BEFORE;
    const BLOCK = 256;
    for (let start = first; start <= last; start += BLOCK) {
      const end = Math.min(last, start + BLOCK - 1);
      let windowMax = 0;
      for (let i = start - TP_TAPS_AFTER; i <= end + TP_TAPS_BEFORE; i++) {
        const magnitude = Math.abs(ext[i]);
        if (magnitude > windowMax) windowMax = magnitude;
      }
      // Skipping is exact: no interpolated point in this block can exceed the bound.
      if (windowMax * TRUE_PEAK_GAIN_BOUND <= truePeak) continue;
      for (let j = start; j <= end; j++) {
        for (const taps of TRUE_PEAK_PHASES) {
          let value = 0;
          for (let n = 0; n < taps.length; n++) value += taps[n] * ext[j + TP_TAPS_BEFORE - n];
          const magnitude = Math.abs(value);
          if (magnitude > truePeak) truePeak = magnitude;
        }
      }
    }
    tpCarry[channel] = ext.slice(ext.length - TP_CARRY);
  };

  const processChunk = (count: number) => {
    for (let i = 0; i < count; i++) {
      let peak = 0, square = 0;
      for (let channel = 0; channel < channels; channel++) {
        const value = samples[channel][i];
        const magnitude = Math.abs(value);
        if (magnitude > peak) peak = magnitude;
        square += value * value;
      }
      const frame = edgeFrames++;
      if (peak > silenceLevel) {
        if (firstLoudFrame < 0) firstLoudFrame = frame;
        lastLoudFrame = frame;
      }
      tailPeaks[frame % tailFrames] = peak;
      tailSquares[frame % tailFrames] = square / channels;
    }
    for (let channel = 0; channel < channels; channel++) {
      const input = samples[channel];
      let run = clipRun[channel];
      let sum = sums[channel];
      for (let i = 0; i < count; i++) {
        const value = input[i];
        const magnitude = Math.abs(value);
        sum += value;
        if (magnitude > samplePeak) samplePeak = magnitude;
        if (magnitude >= clipLevel) {
          // A run is consecutive samples on the same rail; a jump from +1 to -1 starts a new one.
          const rail = value > 0 ? 1 : -1;
          run = run * rail > 0 ? run + rail : rail;
          const length = Math.abs(run);
          if (length === 2) { clippedSamples += 2; clipRuns++; } else if (length > 2) clippedSamples++;
          if (length === 3) clipRunsOf3++;
          if (length > longestClipRun) longestClipRun = length;
        } else run = 0;
      }
      clipRun[channel] = run;
      sums[channel] = sum;
      if (samplePeak > truePeak) truePeak = samplePeak;
      trackTruePeak(channel, input, count);
      runBiquad(kFilters[0], kStates[channel][0], input, scratch);
      runBiquad(kFilters[1], kStates[channel][1], scratch, weighted[channel]);
    }
    for (let i = 0; i < count; i++) {
      let raw = 0;
      for (let channel = 0; channel < channels; channel++) raw += samples[channel][i] * samples[channel][i];
      raw /= channels;
      rawEnergy += raw;
      levelAccumulator += raw;
      if (++levelFill === levelBlockFrames) {
        levelBlocks.push(levelAccumulator / levelFill);
        levelAccumulator = 0; levelFill = 0;
      }
    }
    for (let i = 0; i < count; i++) {
      let energy = 0;
      for (let channel = 0; channel < channels; channel++) energy += weighted[channel][i] * weighted[channel][i];
      subBlockAccumulator += energy;
      subBlockFill++;
      globalFrame++;
      if (globalFrame === nextBoundary) {
        subBlockEnergy.push(subBlockAccumulator / subBlockFill);
        subBlockAccumulator = 0; subBlockFill = 0;
        nextBoundary = subBlockEnd(++subBlockIndex);
      }
    }
    if (channels === 2) {
      const left = samples[0], right = samples[1];
      for (let i = 0; i < count; i++) {
        sumLL += left[i] * left[i]; sumRR += right[i] * right[i]; sumLR += left[i] * right[i];
        mid[i] = (left[i] + right[i]) / 2;
      }
    } else mid.set(samples[0].subarray(0, count));
    const midView = mid.subarray(0, count);
    const bandIn = scratch.subarray(0, count);
    bandFilters.forEach((filters, band) => {
      bandIn.set(midView);
      filters.forEach((filter, n) => runBiquad(filter, bandStates[band][n], bandIn, bandIn));
      let energy = 0;
      for (let i = 0; i < count; i++) energy += bandIn[i] * bandIn[i];
      bandEnergy[band] += energy;
    });
  };

  for (let done = 0; done < measuredFrames; done += chunkFrames) {
    const count = Math.min(chunkFrames, measuredFrames - done);
    const buffer = await reader.read(layout.dataOffset + (firstFrame + done) * frameBytes, count * frameBytes);
    const complete = Math.floor(buffer.length / frameBytes);
    if (complete === 0) break;
    nonFinite += decodeChunk(buffer, layout, complete, samples);
    processChunk(complete);
    if (complete < count) break;
  }
  // The signal is silent after its last sample: flush the interpolator's look-ahead with zeros.
  for (let channel = 0; channel < channels; channel++) trackTruePeak(channel, new Float64Array(TP_TAPS_BEFORE + 1), TP_TAPS_BEFORE + 1);
  if (nonFinite) notes.push(`${nonFinite} float samples were not finite numbers and were measured as silence.`);
  if (channels === 1) notes.push('Mono file: loudness is measured as one channel per BS.1770. Played on two speakers it reads about 3 dB louder.');

  // Gating (BS.1770-4) on 400 ms blocks with a 100 ms hop.
  const blocks = windowPowers(subBlockEnergy, 4);
  const absoluteGated = blocks.filter(power => blockLufs(power) > -70);
  let integratedLufs: number | null = null;
  let unavailableReason: string | undefined;
  if (!blocks.length) unavailableReason = 'The render is shorter than one 400 ms loudness block.';
  else if (!absoluteGated.length) unavailableReason = 'Every 400 ms block is below the -70 LUFS absolute gate (silence).';
  else {
    const relativeGate = blockLufs(absoluteGated.reduce((a, b) => a + b, 0) / absoluteGated.length) - 10;
    const gated = absoluteGated.filter(power => blockLufs(power) > relativeGate);
    integratedLufs = blockLufs(gated.reduce((a, b) => a + b, 0) / gated.length);
  }
  const momentaryMax = blocks.length ? blockLufs(Math.max(...blocks)) : -Infinity;

  // Short-term loudness (3 s window, 100 ms hop) and loudness range (EBU Tech 3342).
  const shortTerm = windowPowers(subBlockEnergy, 30);
  const shortTermMax = shortTerm.length ? blockLufs(Math.max(...shortTerm)) : -Infinity;
  let loudnessRangeLu: number | null = null;
  const shortAbsolute = shortTerm.filter(power => blockLufs(power) > -70);
  if (shortAbsolute.length) {
    const relative = blockLufs(shortAbsolute.reduce((a, b) => a + b, 0) / shortAbsolute.length) - 20;
    const values = shortAbsolute.map(blockLufs).filter(value => value > relative).sort((a, b) => a - b);
    if (values.length) loudnessRangeLu = percentile(values, 0.95) - percentile(values, 0.10);
  }
  if (!shortTerm.length && !unavailableReason) unavailableReason = 'The render is shorter than 3 seconds, so short-term loudness and loudness range are unavailable.';

  const finite = (value: number) => (Number.isFinite(value) ? value : null);
  let stereo: MixAnalysis['stereo'] = null;
  if (channels === 2) {
    const midEnergy = (sumLL + sumRR + 2 * sumLR) / 4;
    const sideEnergy = Math.max(0, (sumLL + sumRR - 2 * sumLR) / 4);
    const correlation = sumLL > 0 && sumRR > 0 ? Math.max(-1, Math.min(1, sumLR / Math.sqrt(sumLL * sumRR))) : null;
    const sideToMidDb = midEnergy > 0 && sideEnergy > 0 ? toDb(sideEnergy / midEnergy) : null;
    // Side 40 dB or more below mid: the two channels carry the same audio.
    const effectivelyMono = (sumLL > 0 || sumRR > 0) && (sideEnergy === 0 || (midEnergy > 0 && sideEnergy / midEnergy < 1e-4));
    stereo = { correlation, sideToMidDb, effectivelyMono };
  }
  const levels = levelStats(levelBlocks, rawEnergy, globalFrame, longestClipRun, clipRunsOf3);
  const tailWindow = Math.min(tailFrames, edgeFrames);
  let tailPeak = 0, tailSquareSum = 0;
  for (let n = 0; n < tailWindow; n++) {
    if (tailPeaks[n] > tailPeak) tailPeak = tailPeaks[n];
    tailSquareSum += tailSquares[n];
  }
  const edges = edgeStats({ frames: edgeFrames, sampleRate, firstLoudFrame, lastLoudFrame, tailPeak, tailMeanSquare: tailWindow ? tailSquareSum / tailWindow : 0, tailFrames: tailWindow });
  const totalBand = bandEnergy.reduce((a, b) => a + b, 0);
  const bands = totalBand > 0
    ? BAND_EDGES.map((edge, n) => ({ ...edge, relativeDb: bandEnergy[n] > 0 ? toDb(bandEnergy[n] / totalBand) : null }))
    : null;

  return {
    status: 'verified',
    format: { container: layout.container, encoding: layout.encoding, bitDepth: layout.bitDepth, sampleRate, channels, frames, durationSeconds },
    loudness: {
      integratedLufs, momentaryMaxLufs: finite(momentaryMax), shortTermMaxLufs: finite(shortTermMax), loudnessRangeLu,
      ...(unavailableReason ? { unavailableReason } : {}),
    },
    peaks: {
      samplePeakDbfs: samplePeak > 0 ? ampDb(samplePeak) : null,
      truePeakDbtp: truePeak > 0 ? ampDb(truePeak) : null,
      oversampling: TRUE_PEAK_OVERSAMPLING,
    },
    clipping: { clippedSamples, clipRuns },
    dcOffset: sums.map(sum => (measuredFrames ? sum / Math.max(1, globalFrame) : 0)),
    stereo,
    bands,
    levels,
    edges,
    ...(windowed ? { window: { startSeconds: startFrame / sampleRate, endSeconds: endFrame / sampleRate } } : {}),
    notes,
  };
}

/**
 * Edge measurements from the frame indices the analyser tracked. Exported so the rule is
 * tested on exact numbers. Frame indices are -1 when no sample rose above the threshold.
 */
export function edgeStats(input: {
  frames: number; sampleRate: number; firstLoudFrame: number; lastLoudFrame: number;
  tailPeak: number; tailMeanSquare: number; tailFrames: number;
}): EdgeStats {
  const { frames, sampleRate, firstLoudFrame, lastLoudFrame, tailPeak, tailMeanSquare, tailFrames } = input;
  const seconds = (count: number) => (sampleRate > 0 ? count / sampleRate : 0);
  const silent = firstLoudFrame < 0 || lastLoudFrame < 0;
  return {
    leadingSilenceSeconds: seconds(silent ? frames : firstLoudFrame),
    trailingSilenceSeconds: seconds(silent ? frames : Math.max(0, frames - 1 - lastLoudFrame)),
    tailPeakDbfs: tailPeak > 0 ? ampDb(tailPeak) : null,
    tailRmsDbfs: tailMeanSquare > 0 ? toDb(tailMeanSquare) : null,
    tailWindowSeconds: seconds(tailFrames),
    silenceThresholdDbfs: SILENCE_THRESHOLD_DBFS,
  };
}

/**
 * Noise floor and active fraction from 50 ms block powers. Exported so the rule is tested
 * on exact numbers, not only through decoded audio. A trailing partial block is ignored.
 */
export function levelStats(blockPowers: number[], totalEnergy: number, frames: number, longestClipRun = 0, clipRunsOf3 = 0): LevelStats {
  const rmsDbfs = frames > 0 && totalEnergy > 0 ? toDb(totalEnergy / frames) : null;
  let noiseFloorDbfs: number | null = null;
  let activeFraction = 0;
  if (blockPowers.length) {
    const sorted = [...blockPowers].sort((a, b) => a - b);
    const quietest = sorted.slice(0, Math.max(1, Math.round(sorted.length * NOISE_FLOOR_FRACTION)));
    const floorPower = quietest.reduce((a, b) => a + b, 0) / quietest.length;
    noiseFloorDbfs = floorPower > 0 ? toDb(floorPower) : null;
    const threshold = Math.max(noiseFloorDbfs ?? -Infinity, ACTIVITY_ABSOLUTE_FLOOR_DBFS) + ACTIVITY_MARGIN_DB;
    activeFraction = blockPowers.filter(power => power > 0 && toDb(power) > threshold).length / blockPowers.length;
  }
  return { rmsDbfs, noiseFloorDbfs, activeFraction, longestClipRun, clipRunsOf3 };
}

function bufferReader(buffer: Buffer): Reader {
  return { size: buffer.length, read: async (offset, length) => buffer.subarray(offset, Math.min(buffer.length, offset + length)) };
}

/** Measures an in-memory render. Same rules as analyzeMixFile. */
export async function analyzeMixBuffer(buffer: Buffer, options: MixAnalysisOptions = {}): Promise<MixAnalysis | MixAnalysisFailure> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (buffer.length > maxBytes) return tooLarge(buffer.length, maxBytes);
  return analyze(bufferReader(buffer), options);
}

function tooLarge(size: number, maxBytes: number): MixAnalysisFailure {
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
  return unsupported(`This file is ${mb(size)} MB. Mix Check measures files up to ${mb(maxBytes)} MB.`);
}

/**
 * Reads only the header of a WAV or AIFF render: its length, rate and channels. Nothing is decoded.
 * Used to clamp a section to both files before measuring them (insights/noteFollowup.ts).
 */
export async function probeMixFile(filePath: string): Promise<{ durationSeconds: number; sampleRate: number; channels: number } | MixAnalysisFailure> {
  let handle: fs.FileHandle | null = null;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return { status: 'unavailable', reason: 'The indexed path is not a file on disk.' };
    handle = await fs.open(filePath, 'r');
    const open = handle;
    const layout = await parseContainer({
      size: stat.size,
      read: async (offset, length) => {
        const bytes = Math.max(0, Math.min(length, stat.size - offset));
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = bytes ? await open.read(buffer, 0, bytes, offset) : { bytesRead: 0 };
        return buffer.subarray(0, bytesRead);
      },
    });
    if ('status' in layout) return layout;
    if (layout.sampleRate <= 0) return unsupported('This file declares a sample rate of 0 Hz.');
    return { durationSeconds: layout.frames / layout.sampleRate, sampleRate: layout.sampleRate, channels: layout.channels };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { status: 'unavailable', reason: code === 'ENOENT' ? 'The file is not on disk any more.' : 'The file could not be read.' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Measures one audio file on disk. The caller decides which path is allowed;
 * this function only reads it, in chunks, and never writes anything.
 */
export async function analyzeMixFile(filePath: string, options: MixAnalysisOptions = {}): Promise<MixAnalysis | MixAnalysisFailure> {
  let handle: fs.FileHandle | null = null;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return { status: 'unavailable', reason: 'The indexed path is not a file on disk.' };
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (stat.size > maxBytes) return tooLarge(stat.size, maxBytes);
    handle = await fs.open(filePath, 'r');
    const open = handle;
    const reader: Reader = {
      size: stat.size,
      read: async (offset, length) => {
        const bytes = Math.max(0, Math.min(length, stat.size - offset));
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = bytes ? await open.read(buffer, 0, bytes, offset) : { bytesRead: 0 };
        return buffer.subarray(0, bytesRead);
      },
    };
    return await analyze(reader, options);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { status: 'unavailable', reason: code === 'ENOENT' ? 'The file is not on disk any more.' : 'The file could not be read.' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
