import path from 'node:path';
import { detectBpm } from './bpmDetector';
import { analyzeAudio } from './audioAnalyzer';

export const BPM_EXTENSIONS = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a']);

export async function readAudioMetadata(filePath: string) {
  if (!BPM_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return { bpm: null, key_note: null, duration: null };
  const [bpm, analysis] = await Promise.all([
    detectBpm(filePath).catch(() => null),
    analyzeAudio(filePath).catch(() => null),
  ]);
  return { bpm, key_note: analysis?.key ?? null, duration: analysis?.duration ?? null };
}
