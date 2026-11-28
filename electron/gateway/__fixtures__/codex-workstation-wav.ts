// VERBATIM COPY of the cloud WAV verifier, vendored as a TEST FIXTURE ONLY.
// Source: RGDeva/wavio api/_lib/workstation-wav.ts @ 333abf756fc0d668674b8233d7c6b0f173352b8e
// Nothing in the Studio runtime imports this. Our deterministic provider is
// tested against it so we cannot emit a revision the cloud would reject.

import { sha256 } from './codex-workstation-proof';

export const MAX_REVISION_BYTES = 32 * 1024 * 1024;

/** Validate a bounded RIFF PCM/IEEE float WAV; derive metadata from bytes. */
export function readVerifiedWave(data: Buffer) {
  if (data.length < 44 || data.length > MAX_REVISION_BYTES ||
      data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE' ||
      data.readUInt32LE(4) !== data.length - 8) return null;

  let format: { sampleRateHz: number; channels: number; bytesPerFrame: number } | undefined;
  let sampleBytes: number | undefined;
  for (let offset = 12; offset < data.length;) {
    if (offset + 8 > data.length) return null;
    const kind = data.toString('ascii', offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > data.length) return null;
    if (kind === 'fmt ') {
      if (format || size < 16) return null;
      const codec = data.readUInt16LE(start);
      const channels = data.readUInt16LE(start + 2);
      const sampleRateHz = data.readUInt32LE(start + 4);
      const bits = data.readUInt16LE(start + 14);
      if (codec === 1 ? ![8, 16, 24, 32].includes(bits) : codec !== 3 || bits !== 32) return null;
      const bytesPerFrame = channels * bits / 8;
      if (!channels || channels > 32 || sampleRateHz < 8000 || sampleRateHz > 384000 ||
          data.readUInt16LE(start + 12) !== bytesPerFrame ||
          data.readUInt32LE(start + 8) !== sampleRateHz * bytesPerFrame) return null;
      format = { channels, sampleRateHz, bytesPerFrame };
    } else if (kind === 'data') {
      if (sampleBytes !== undefined || !size) return null;
      sampleBytes = size;
    }
  }
  if (!format || !sampleBytes || sampleBytes % format.bytesPerFrame !== 0) return null;
  const { channels, sampleRateHz, bytesPerFrame } = format;
  return {
    channels, sampleRateHz,
    durationMs: Math.round(sampleBytes / (sampleRateHz * bytesPerFrame) * 1000),
    byteLength: data.length, sha256: sha256(data),
  };
}
