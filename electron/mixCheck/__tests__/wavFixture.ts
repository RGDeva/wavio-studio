/** Builds WAV and AIFF files in memory for Mix Check tests. Test-only; excluded from packaging with __tests__. */
export type Signal = (channel: number, frame: number) => number;
export type WavSpec = { sampleRate?: number; channels?: number; bits?: 16 | 24 | 32; float?: boolean; extensible?: boolean; seconds: number; signal: Signal };

/** Builds a WAV file in memory. Integer samples are rounded and clamped to the format's range. */
export function wav({ sampleRate = 48_000, channels = 2, bits = 16, float = false, extensible = false, seconds, signal }: WavSpec): Buffer {
  const frames = Math.round(seconds * sampleRate);
  const bytes = bits / 8;
  const data = Buffer.alloc(frames * channels * bytes);
  let offset = 0;
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const value = signal(channel, frame);
      if (float) data.writeFloatLE(value, offset);
      else {
        const scale = Math.pow(2, bits - 1);
        const code = Math.max(-scale, Math.min(scale - 1, Math.round(value * scale)));
        data.writeIntLE(code, offset, bytes);
      }
      offset += bytes;
    }
  }
  const fmt = Buffer.alloc(extensible ? 40 : 16);
  fmt.writeUInt16LE(extensible ? 0xfffe : float ? 3 : 1, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * channels * bytes, 8);
  fmt.writeUInt16LE(channels * bytes, 12);
  fmt.writeUInt16LE(bits, 14);
  if (extensible) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(bits, 18);
    fmt.writeUInt32LE(channels === 2 ? 3 : 4, 20);
    // KSDATAFORMAT_SUBTYPE_PCM or _IEEE_FLOAT: the format code, then the fixed GUID tail.
    fmt.writeUInt16LE(float ? 3 : 1, 24);
    Buffer.from('000000001000800000aa00389b71', 'hex').copy(fmt, 26);
  }
  const chunk = (id: string, body: Buffer) => {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'latin1');
    header.writeUInt32LE(body.length, 4);
    return Buffer.concat([header, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  // A LIST chunk before the data, like most DAWs write, so the parser has to walk chunks.
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), chunk('fmt ', fmt), chunk('LIST', Buffer.from('INFOISFT\x05\x00\x00\x00Wavi\x00\x00', 'latin1')), chunk('data', data)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

/** 80-bit extended float for an AIFF sample rate. */
function extended(value: number): Buffer {
  const out = Buffer.alloc(10);
  const exponent = Math.floor(Math.log2(value));
  out.writeUInt16BE(exponent + 16383, 0);
  const mantissa = value / Math.pow(2, exponent - 63);
  out.writeUInt32BE(Math.floor(mantissa / 2 ** 32), 2);
  out.writeUInt32BE(mantissa % 2 ** 32, 6);
  return out;
}

export function aiff(seconds: number, signal: Signal, compression?: string): Buffer {
  const sampleRate = 44_100, channels = 2, frames = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(frames * channels * 2);
  for (let frame = 0, offset = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++, offset += 2) {
      const code = Math.max(-32768, Math.min(32767, Math.round(signal(channel, frame) * 32768)));
      if (compression === 'sowt') data.writeInt16LE(code, offset); else data.writeInt16BE(code, offset);
    }
  }
  const comm = Buffer.alloc(compression ? 24 : 18);
  comm.writeUInt16BE(channels, 0);
  comm.writeUInt32BE(frames, 2);
  comm.writeUInt16BE(16, 6);
  extended(sampleRate).copy(comm, 8);
  if (compression) comm.write(compression, 18, 'latin1');
  const chunk = (id: string, body: Buffer) => {
    const header = Buffer.alloc(8);
    header.write(id, 0, 'latin1');
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const body = Buffer.concat([Buffer.from(compression ? 'AIFC' : 'AIFF', 'latin1'), chunk('COMM', comm), chunk('SSND', Buffer.concat([Buffer.alloc(8), data]))]);
  const form = Buffer.alloc(8);
  form.write('FORM', 0, 'latin1');
  form.writeUInt32BE(body.length, 4);
  return Buffer.concat([form, body]);
}

export const sine = (frequency: number, amplitude = 1, sampleRate = 48_000, phase = 0): Signal =>
  (_channel, frame) => amplitude * Math.sin(2 * Math.PI * frequency * frame / sampleRate + phase);

