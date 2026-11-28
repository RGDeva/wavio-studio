/**
 * The deterministic test executor.
 *
 * Protocol 1.0 names this exactly: `provider: "deterministic-test",
 * mode: "simulated"`, accepted "only from an isolated test registration". It
 * exists so the whole lifecycle — claim, journal, approval, execution,
 * receipt, verification — can be exercised while AMXOS is unavailable.
 *
 * It performs NO audio processing and contains no AMXOS algorithm. A
 * transpose request copies the bytes and says, in the receipt, that nothing
 * was transposed. That is deliberate: a stand-in that silently resampled
 * something would make a receipt claiming a transposition true-ish, and a
 * half-true receipt is worse than an obviously simulated one.
 *
 * What it DOES do honestly is read real metadata out of the WAV header, so
 * the downstream verification path is exercised against real numbers rather
 * than invented ones.
 */
import * as path from 'path';
import { createHash } from 'crypto';
import type { LocalProvider, ProviderDescription, ProviderResult, GatewayVerb } from './types';

const VERBS: readonly GatewayVerb[] = ['audio.revision.render'];

/** The cloud's first render transport limit. */
export const MAX_REVISION_BYTES = 32 * 1024 * 1024;

export interface DeterministicFs {
  existsSync(p: string): boolean;
  readFileSync(p: string): Buffer;
  writeFileSync(p: string, data: Buffer): void;
  mkdirSync(p: string, opts: { recursive: true }): void;
}

export interface DeterministicProviderOptions {
  /** Directory every output must stay inside. */
  outputRoot: string;
  fs: DeterministicFs;
  now?: () => Date;
}

/** Canonical WAV header fields, or null when this is not a readable WAV. */
export function readWavHeader(buf: Buffer): {
  sampleRateHz: number; channels: number; byteLength: number; durationMs: number;
} | null {
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;

  let offset = 12;
  let channels = 0, sampleRate = 0, bitsPerSample = 0, dataBytes = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 8 + 16 <= buf.length) {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === 'data') {
      dataBytes = Math.min(size, buf.length - (offset + 8));
    }
    // Chunks are word-aligned; an odd size is followed by a pad byte.
    offset += 8 + size + (size % 2);
  }
  if (!channels || !sampleRate || !bitsPerSample || !dataBytes) return null;
  // Mirrors the cloud's own bounds so a file it would reject never becomes a
  // 'successful' local render.
  if (channels > 32 || sampleRate < 8000 || sampleRate > 384000) return null;
  const bytesPerFrame = channels * (bitsPerSample / 8);
  if (bytesPerFrame <= 0) return null;
  return {
    sampleRateHz: sampleRate,
    channels,
    byteLength: buf.length,
    durationMs: Math.round((dataBytes / bytesPerFrame / sampleRate) * 1000),
  };
}

export class DeterministicTestProvider implements LocalProvider {
  readonly id = 'deterministic-test';

  constructor(private readonly opts: DeterministicProviderOptions) {}

  async describe(): Promise<ProviderDescription> {
    return {
      id: this.id,
      displayName: 'Deterministic test executor (SIMULATED — no audio processing)',
      verbs: VERBS,
      available: true,
      isTestProvider: true,
    };
  }

  async execute(verb: GatewayVerb, args: Record<string, unknown>): Promise<ProviderResult> {
    if (verb !== 'audio.revision.render') {
      return { ok: false, error: `deterministic-test does not implement ${verb}.` };
    }
    // The contract's only v1 operation. Rejecting anything else keeps the
    // stand-in from appearing to support work the real daemon would do.
    if (args.operation !== 'transpose') {
      return { ok: false, error: 'Only operation "transpose" exists in protocol 1.0.' };
    }
    const semitones = args.semitones;
    if (typeof semitones !== 'number' || !Number.isInteger(semitones)
        || semitones === 0 || semitones < -12 || semitones > 12) {
      return { ok: false, error: 'semitones must be a nonzero integer between -12 and 12.' };
    }

    const sourcePath = typeof args.sourcePath === 'string' ? args.sourcePath : '';
    const outputName = typeof args.outputName === 'string' ? args.outputName : '';
    const expectedSha256 = typeof args.expectedSha256 === 'string' ? args.expectedSha256 : null;
    if (!sourcePath || !outputName) {
      return { ok: false, error: 'render needs sourcePath and outputName.' };
    }
    if (outputName.includes('/') || outputName.includes('\\') || outputName.includes('\0')) {
      return { ok: false, error: 'outputName must be a bare filename.' };
    }
    if (!this.opts.fs.existsSync(sourcePath)) {
      return { ok: false, error: 'Source audio not found.' };
    }

    const bytes = this.opts.fs.readFileSync(sourcePath);
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
    if (expectedSha256 && expectedSha256.toLowerCase() !== sourceSha256) {
      // The command names the exact version it means. Rendering a different
      // file is worse than rendering nothing.
      return { ok: false, error: 'Source audio does not match expected.source.sha256.' };
    }

    const root = path.resolve(this.opts.outputRoot);
    const outPath = path.resolve(path.join(root, outputName));
    if (!outPath.startsWith(root + path.sep)) {
      return { ok: false, error: 'Refusing to write outside the output folder.' };
    }
    if (outPath === path.resolve(sourcePath)) {
      return { ok: false, error: 'Refusing to overwrite the source audio.' };
    }

    this.opts.fs.mkdirSync(root, { recursive: true });
    this.opts.fs.writeFileSync(outPath, bytes);

    // The cloud rejects anything it cannot verify, so refuse here rather
    // than upload bytes that will bounce: bounded size, and a WAV whose
    // header it will actually accept.
    if (bytes.length > MAX_REVISION_BYTES) {
      return { ok: false, error: `Revision exceeds the ${MAX_REVISION_BYTES} byte transport limit.` };
    }
    const header = readWavHeader(bytes);
    if (!header) {
      return { ok: false, error: 'Source is not a readable RIFF PCM or float WAV.' };
    }
    return {
      ok: true,
      data: {
        // Echoed into the receipt so nothing downstream can present this as
        // a real render.
        provider: 'deterministic-test',
        mode: 'simulated',
        simulated: true,
        note: `SIMULATED: bytes copied unchanged. No transposition of ${semitones} semitones was performed.`,
        requestedSemitones: semitones,
        outputPath: outPath,
        sourceSha256,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        mediaType: 'audio/wav',
        byteLength: bytes.length,
        // Real values read from the header when it is a WAV; null rather
        // than a plausible guess when it is not.
        sampleRateHz: header.sampleRateHz,
        channels: header.channels,
        durationMs: header.durationMs,
        renderedAt: (this.opts.now?.() ?? new Date()).toISOString(),
      },
    };
  }
}
