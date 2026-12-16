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
type Job = { id: number; filePath: string; resolve: (metadata: AudioMetadata) => void };
let activeJob: Job | undefined;
const foreground = new Map<number, Job>();
const background = new Map<number, Job>();

function dispatch() {
  if (activeJob) return;
  while (foreground.size || background.size) {
    const queue = foreground.size ? foreground : background;
    const job = queue.values().next().value!;
    queue.delete(job.id);
    try {
      const running = getWorker();
      running.ref();
      running.postMessage({ id: job.id, filePath: job.filePath });
      activeJob = job;
      return;
    } catch {
      job.resolve(emptyMetadata);
    }
  }
  worker?.unref();
}

function getWorker() {
  if (worker) return worker;
  const started = new Worker(path.join(__dirname, 'audioMetadataWorker.js'));
  worker = started;
  const onClose = () => {
    if (worker !== started) return;
    worker = undefined;
    activeJob?.resolve(emptyMetadata);
    activeJob = undefined;
    for (const queue of [foreground, background]) {
      for (const job of queue.values()) job.resolve(emptyMetadata);
      queue.clear();
    }
  };
  started.on('error', onClose);
  started.on('exit', onClose);
  started.on('message', ({ id, metadata }: { id: number; metadata: AudioMetadata }) => {
    if (worker !== started || activeJob?.id !== id) return;
    activeJob.resolve(metadata);
    activeJob = undefined;
    dispatch();
  });
  return started;
}

function queueAnalysis(filePath: string, queue: Map<number, Job>): Promise<AudioMetadata> {
  return new Promise(resolve => {
    const id = nextId++;
    queue.set(id, { id, filePath, resolve });
    dispatch();
  });
}

export function analyzeImportedAudio(filePath: string): Promise<AudioMetadata> {
  return queueAnalysis(filePath, background);
}

export async function readAudioMetadata(filePath: string) {
  if (!BPM_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return emptyMetadata;
  return queueAnalysis(filePath, foreground);
}
