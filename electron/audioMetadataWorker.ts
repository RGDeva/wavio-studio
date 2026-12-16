import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { detectBpm } from './bpmDetector';
import { analyzeAudio } from './audioAnalyzer';
import type { AudioMetadata } from './audioMetadata';

const port = parentPort!;
async function analyze(filePath: string, checksum?: string): Promise<AudioMetadata | null> {
  const before = statSync(filePath);
  if (checksum) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(filePath)) hash.update(chunk);
    if (hash.digest('hex') !== checksum) return null;
  }
  const [bpm, analysis] = await Promise.all([
    detectBpm(filePath).catch(() => null),
    analyzeAudio(filePath).catch(() => null),
  ]);
  const after = statSync(filePath);
  if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size) return null;
  return { bpm, key_note: analysis?.key ?? null, duration: analysis?.duration ?? null };
}

port.on('message', async ({ id, filePath, checksum }: { id: number; filePath: string; checksum?: string }) => {
  const metadata = await analyze(filePath, checksum).catch(() => null);
  port.postMessage({ id, metadata: metadata ?? { bpm: null, key_note: null, duration: null } });
});
