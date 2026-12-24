import path from 'node:path';
import { Worker } from 'node:worker_threads';

export const BPM_EXTENSIONS = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a', '.ogg', '.aac', '.opus', '.wma', '.caf']);

export type AudioMetadata = { facts?: import('./audioFacts').AudioFacts; bpm: number | null; key_note: string | null; duration: number | null };
const emptyMetadata: AudioMetadata = { bpm: null, key_note: null, duration: null };

export function needsAudioMetadata(filePath: string, metadata: Partial<AudioMetadata>): boolean {
  return BPM_EXTENSIONS.has(path.extname(filePath).toLowerCase()) &&
    metadata.bpm == null && metadata.key_note == null && metadata.duration == null;
}
let worker: Worker | undefined;
let nextId = 0;
type Job = { checksum?: string; id: number; filePath: string; result: Promise<AudioMetadata>; resolve: (metadata: AudioMetadata) => void };
let activeJob: Job | undefined;
const foreground = new Map<number, Job>();
const background = new Map<number, Job>();
const importedJobs = new Map<string, Job>();

function dispatch() {
  if (activeJob) return;
  while (foreground.size || background.size) {
    const queue = foreground.size ? foreground : background;
    const job = queue.values().next().value!;
    queue.delete(job.id);
    try {
      const running = getWorker();
      running.ref();
      running.postMessage({ id: job.id, filePath: job.filePath, checksum: job.checksum });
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
  const started = new Worker(path.join(__dirname, 'audioMetadataWorker.mjs'));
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

function queueAnalysis(filePath: string, queue: Map<number, Job>, checksum?: string): Job {
  let resolve!: Job['resolve'];
  const result = new Promise<AudioMetadata>(done => { resolve = done; });
  const id = nextId++;
  const job = { id, filePath, result, resolve, checksum };
  queue.set(id, job);
  dispatch();
  return job;
}

export function analyzeImportedAudio(filePath: string, checksum: string): Promise<AudioMetadata> {
  const key = JSON.stringify([filePath, checksum]);
  const job = importedJobs.get(key);
  if (job) return job.result;
  const queued = queueAnalysis(filePath, background, checksum);
  importedJobs.set(key, queued);
  void queued.result.then(() => importedJobs.delete(key));
  return queued.result;
}

export function pendingImportedAudio(filePath: string, checksum: string): Promise<AudioMetadata> | undefined {
  const job = importedJobs.get(JSON.stringify([filePath, checksum]));
  if (!job) return undefined;
  if (background.delete(job.id)) foreground.set(job.id, job);
  return job.result;
}

export async function readAudioMetadata(filePath: string) {
  if (!BPM_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return emptyMetadata;
  return queueAnalysis(filePath, foreground).result;
}
