import path from 'node:path';
import { Worker } from 'node:worker_threads';

export const BPM_EXTENSIONS = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a']);

export type AudioMetadata = { bpm: number | null; key_note: string | null; duration: number | null };
const emptyMetadata: AudioMetadata = { bpm: null, key_note: null, duration: null };

export function needsAudioMetadata(filePath: string, metadata: Partial<AudioMetadata>): boolean {
  return BPM_EXTENSIONS.has(path.extname(filePath).toLowerCase()) &&
    metadata.bpm == null && metadata.key_note == null && metadata.duration == null;
}
let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, (metadata: AudioMetadata) => void>();

function getWorker() {
  if (worker) return worker;
  const started = new Worker(path.join(__dirname, 'audioMetadataWorker.js'));
  worker = started;
  const onClose = () => {
    if (worker !== started) return;
    worker = undefined;
    for (const resolve of pending.values()) resolve(emptyMetadata);
    pending.clear();
  };
  started.on('error', onClose);
  started.on('exit', onClose);
  started.on('message', ({ id, metadata }: { id: number; metadata: AudioMetadata }) => {
    if (worker !== started) return;
    pending.get(id)?.(metadata);
    pending.delete(id);
    if (!pending.size) started.unref();
  });
  return started;
}

export async function analyzeImportedAudio(filePath: string): Promise<AudioMetadata> {
  try {
    const active = getWorker();
    const id = nextId++;
    return await new Promise<AudioMetadata>((resolve, reject) => {
      pending.set(id, resolve);
      active.ref();
      try {
        active.postMessage({ id, filePath });
      } catch (error) {
        pending.delete(id);
        if (!pending.size) active.unref();
        reject(error);
      }
    });
  } catch {
    return emptyMetadata;
  }
}

export async function readAudioMetadata(filePath: string) {
  if (!BPM_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return emptyMetadata;
  return analyzeImportedAudio(filePath);
}
