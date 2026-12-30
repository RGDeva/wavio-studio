import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { open } from 'node:fs/promises';
import { parseFile } from 'music-metadata';
import { headerFacts, limits, pcmPrefix, prefixBytes, withSignal } from './audioFacts.js';
import type { AudioMetadata } from './audioMetadata';

const port = parentPort!;
async function analyze(filePath: string, checksum?: string): Promise<AudioMetadata | null> {
  const before = statSync(filePath);
  if (checksum) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(filePath)) hash.update(chunk);
    if (hash.digest('hex') !== checksum) return null;
  }
  const header = headerFacts(await parseFile(filePath, limits));
  let facts: AudioMetadata['facts'] = header;
  if (['WAVE', 'AIFF'].includes(header.format ?? '') || /\.(wav|aiff?)$/i.test(filePath)) {
    const file = await open(filePath, 'r');
    try {
      const bytes = Buffer.alloc(Math.min(prefixBytes, before.size));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const pcm = pcmPrefix(bytes.subarray(0, bytesRead), before.size);
      if (pcm) facts = withSignal(header, pcm.mono, pcm.rate);
    } finally {
      await file.close();
    }
  }
  const after = statSync(filePath);
  if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size) return null;
  return { bpm: facts.bpm ?? null, key_note: facts.key ?? null, duration: facts.duration ?? null, facts };
}

port.on('message', async ({ id, filePath, checksum }: { id: number; filePath: string; checksum?: string }) => {
  const metadata = await analyze(filePath, checksum).catch(() => null);
  port.postMessage({ id, metadata: metadata ?? { bpm: null, key_note: null, duration: null } });
});
