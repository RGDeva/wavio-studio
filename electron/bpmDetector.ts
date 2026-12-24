/**
 * Lightweight BPM detector for WAV/AIFF files.
 * Reads raw PCM samples and computes a short-window onset envelope,
 * then finds the dominant inter-onset interval
 * via autocorrelation. Works without any native binaries.
 */
import fs from 'fs';

import { pcmPrefix, prefixBytes } from './audioFacts';
import { estimateBpm } from './audioFeatures';

export async function detectBpm(filePath: string): Promise<number | null> {
  try {
    const file = await fs.promises.open(filePath, 'r');
    try {
      const { size } = await file.stat();
      const bytes = Buffer.alloc(Math.min(size, prefixBytes));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const pcm = pcmPrefix(bytes.subarray(0, bytesRead), size);
      return pcm && pcm.mono.length >= pcm.rate * 2 ? estimateBpm(pcm.mono, pcm.rate) : null;
    } finally {
      await file.close();
    }
  } catch { return null; }
}
