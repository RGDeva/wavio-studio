import { parentPort } from 'node:worker_threads';
import { detectBpm } from './bpmDetector';
import { analyzeAudio } from './audioAnalyzer';
import type { AudioMetadata } from './audioMetadata';

const port = parentPort!;
port.on('message', async ({ id, filePath }: { id: number; filePath: string }) => {
  const [bpm, analysis] = await Promise.all([
    detectBpm(filePath).catch(() => null),
    analyzeAudio(filePath).catch(() => null),
  ]);
  const metadata: AudioMetadata = { bpm, key_note: analysis?.key ?? null, duration: analysis?.duration ?? null };
  port.postMessage({ id, metadata });
});
