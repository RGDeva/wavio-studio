export interface Take {
  position: number;
  latencyMs: number;
  digest: string;
}

// Mono IEEE float preserves the input samples delivered by Web Audio.
export function takeWav(chunks: Float32Array[], rate: number) {
  const bytes = chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
  if (!bytes || bytes + 44 > 64 * 1024 * 1024) throw new Error('Empty or oversized recording');
  const data = new ArrayBuffer(44 + bytes);
  const view = new DataView(data);
  const label = (offset: number, text: string) =>
    new Uint8Array(data, offset, text.length).set(new TextEncoder().encode(text));
  label(0, 'RIFF');
  view.setUint32(4, bytes + 36, true);
  label(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 32, true);
  label(36, 'data');
  view.setUint32(40, bytes, true);
  const samples = new Float32Array(data, 44);
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  return data;
}
