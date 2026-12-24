/**
 * Runs Mix Check analysis on a worker thread so Studio's main process keeps
 * answering IPC and window events while a long render is measured.
 *
 * analyzeMixFileOffThread has the same signature and result types as
 * analyzeMixFile in ./analysis and is a drop-in replacement for it. It adds three
 * optional fields: `signal` to cancel, `timeoutMs` to override the timeout and
 * `priority` to mark a job the producer is not waiting on.
 *
 * Behaviour:
 *   - One worker by default (configurable to 2); extra jobs wait in a queue.
 *     User jobs (the default) go ahead of queued background jobs and are FIFO
 *     among themselves; background jobs are FIFO behind them. A running job is
 *     never pre-empted, so a producer waits at most for the one job in flight.
 *   - Each job has a timeout scaled by file size. A job that times out or is
 *     cancelled while running terminates its worker, because the DSP is
 *     synchronous and cannot be interrupted any other way. The next job starts
 *     a fresh worker.
 *   - A worker crash resolves the job to { status: 'unavailable', reason }.
 *     Nothing here throws to the caller.
 *   - If the worker cannot start at all (missing file in a test run, a
 *     packaging mistake) the pool logs once and measures on the main thread,
 *     the way Studio did before. Results are the same either way.
 */
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { analyzeMixFile, type MixAnalysisOptions } from './analysis';
import { isAnalysisResult, sanitizeAnalysisOptions, type AnalysisResult, type AnalyzeRequest, type WorkerMessage } from './analysisProtocol';

export type { AnalysisResult } from './analysisProtocol';

export interface OffThreadAnalysisOptions extends MixAnalysisOptions {
  /** Cancels the job. A queued job is dropped; a running one stops its worker. */
  signal?: AbortSignal;
  /** Overrides the size-scaled timeout for this job. */
  timeoutMs?: number;
  /**
   * 'user' (default) for a check the producer asked for and is waiting on;
   * 'background' for work nobody is waiting on, such as Bounce Insight. Stays in
   * the parent: sanitizeAnalysisOptions never passes it to the worker.
   */
  priority?: AnalysisPriority;
}

export type AnalysisPriority = 'user' | 'background';

export interface AnalysisPoolOptions {
  /** Workers running at once: 1 (default) or 2. */
  concurrency?: number;
  /** Compiled worker script. Defaults to analysisWorker.js beside this module, unpacked from asar when possible. */
  workerPath?: string;
  /** How long a new worker has to report ready before the pool falls back to inline. */
  startupTimeoutMs?: number;
  /** Job timeout from file size in bytes (null when the size could not be read). */
  timeoutFor?: (sizeBytes: number | null) => number;
  log?: (message: string) => void;
}

export interface AnalysisPoolStats {
  /** 'inline' once a worker failed to start; the pool then stays inline. */
  mode: 'worker' | 'inline';
  running: number;
  queued: number;
  /** How many of the queued jobs are background jobs. */
  queuedBackground: number;
  workersStarted: number;
  workersTerminated: number;
}

export interface AnalysisPool {
  analyze(filePath: string, options?: OffThreadAnalysisOptions): Promise<AnalysisResult>;
  stats(): AnalysisPoolStats;
  /** Settles every job as unavailable and stops all workers. */
  close(): Promise<void>;
}

const BASE_TIMEOUT_MS = 60_000;
// About 30 s per 100 MB on top of the base. A 10 minute 48 kHz 24-bit stereo
// render (about 165 MB) measures in about 5 s, so this is a wide margin.
const TIMEOUT_MS_PER_MB = 300;
const MAX_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;

export function defaultAnalysisTimeoutMs(sizeBytes: number | null): number {
  if (sizeBytes === null || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return BASE_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.round(BASE_TIMEOUT_MS + (sizeBytes / (1024 * 1024)) * TIMEOUT_MS_PER_MB));
}

/**
 * Where the compiled worker lives. In a packaged app this module is inside
 * app.asar; electron-builder unpacks the worker files (see asarUnpack in
 * package.json) so the worker thread loads them from the real file system and
 * does not depend on asar support inside worker threads.
 */
export function resolveAnalysisWorkerPath(dir: string = __dirname): string {
  const file = path.join(dir, 'analysisWorker.js');
  const asar = `${path.sep}app.asar${path.sep}`;
  if (!file.includes(asar)) return file;
  const unpacked = file.replace(asar, `${path.sep}app.asar.unpacked${path.sep}`);
  return existsSync(unpacked) ? unpacked : file;
}

const unavailable = (reason: string): AnalysisResult => ({ status: 'unavailable', reason });
const CANCELLED = 'The measurement was cancelled before it finished.';

type Slot = { worker: Worker | null; starting: Promise<Worker> | null; job: Job | null };
type Job = {
  id: number;
  filePath: string;
  options: MixAnalysisOptions;
  timeoutMs?: number;
  signal?: AbortSignal;
  priority: AnalysisPriority;
  resolve: (result: AnalysisResult) => void;
  done: boolean;
  slot: Slot | null;
  inline: boolean;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
};

export function createAnalysisPool(config: AnalysisPoolOptions = {}): AnalysisPool {
  const concurrency = Math.max(1, Math.min(2, Math.floor(config.concurrency ?? 1)));
  const workerPath = config.workerPath ?? resolveAnalysisWorkerPath();
  const startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const timeoutFor = config.timeoutFor ?? defaultAnalysisTimeoutMs;
  const log = config.log ?? ((message: string) => console.warn(message));
  const slots: Slot[] = Array.from({ length: concurrency }, () => ({ worker: null, starting: null, job: null }));
  const queue: Job[] = [];
  let inline = false;
  let closed = false;
  let nextId = 1;
  let workersStarted = 0;
  let workersTerminated = 0;

  function stopWorker(slot: Slot) {
    const worker = slot.worker;
    if (!worker) return;
    slot.worker = null;
    workersTerminated++;
    void worker.terminate().catch(() => undefined);
  }

  function settle(job: Job, result: AnalysisResult, terminate = false) {
    if (job.done) return;
    job.done = true;
    if (job.timer) clearTimeout(job.timer);
    if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort);
    const slot = job.slot;
    if (slot && slot.job === job) {
      slot.job = null;
      if (terminate && !job.inline) stopWorker(slot);
      else slot.worker?.unref();
    }
    job.resolve(result);
    pump();
  }

  function workerLost(slot: Slot, worker: Worker, reason: string) {
    if (slot.worker !== worker) return;
    slot.worker = null;
    workersTerminated++;
    if (slot.job && !slot.job.inline) settle(slot.job, unavailable(reason));
  }

  function spawn(slot: Slot): Promise<Worker> {
    return new Promise<Worker>((resolve, reject) => {
      let worker: Worker;
      try {
        worker = new Worker(workerPath);
      } catch (error) {
        reject(error);
        return;
      }
      workersStarted++;
      let started = false;
      let failed = false;
      const fail = (error: Error) => {
        if (started || failed) return;
        failed = true;
        clearTimeout(startup);
        workersTerminated++;
        void worker.terminate().catch(() => undefined);
        reject(error);
      };
      const startup = setTimeout(() => fail(new Error(`the worker did not report ready within ${startupTimeoutMs} ms`)), startupTimeoutMs);
      worker.on('message', (message: WorkerMessage) => {
        if (!started) {
          if (message?.type !== 'ready' || failed) return;
          started = true;
          clearTimeout(startup);
          slot.worker = worker;
          worker.unref();
          resolve(worker);
          return;
        }
        const job = slot.job;
        if (slot.worker !== worker || !job || message?.type !== 'result' || message.id !== job.id) return;
        settle(job, isAnalysisResult(message.result) ? message.result : unavailable('The analysis worker returned a result Studio could not read.'));
      });
      worker.on('error', (error: Error) => {
        if (!started) fail(error);
        else workerLost(slot, worker, `The analysis worker stopped unexpectedly (${error.message}). Try again.`);
      });
      worker.on('exit', (code: number) => {
        if (!started) fail(new Error(`the worker exited with code ${code} before it was ready`));
        else workerLost(slot, worker, `The analysis worker stopped unexpectedly (exit code ${code}). Try again.`);
      });
    });
  }

  function ensureWorker(slot: Slot): Promise<Worker> {
    if (slot.worker) return Promise.resolve(slot.worker);
    if (!slot.starting) {
      slot.starting = spawn(slot);
      const clear = () => { slot.starting = null; };
      slot.starting.then(clear, clear);
    }
    return slot.starting;
  }

  function runInline(job: Job) {
    job.inline = true;
    analyzeMixFile(job.filePath, job.options).then(
      result => settle(job, result),
      () => settle(job, unavailable('The file could not be read.')),
    );
  }

  async function start(slot: Slot, job: Job) {
    slot.job = job;
    job.slot = slot;
    const size = job.timeoutMs === undefined ? await fs.stat(job.filePath).then(stat => stat.size, () => null) : null;
    if (job.done) return;
    const timeoutMs = job.timeoutMs ?? timeoutFor(size);
    job.timer = setTimeout(() => {
      const seconds = Math.round(timeoutMs / 1000);
      settle(job, unavailable(`Mix Check stopped measuring after ${seconds} s without a result. Try again, or bounce a shorter section to check.`), true);
    }, timeoutMs);
    if (!inline) {
      try {
        const worker = await ensureWorker(slot);
        if (job.done) return;
        // A job may have timed out while the worker started; the slot then belongs to the next job.
        if (slot.job !== job) return;
        worker.ref();
        const request: AnalyzeRequest = { type: 'analyze', id: job.id, filePath: job.filePath, options: job.options };
        worker.postMessage(request);
        return;
      } catch (error) {
        if (!inline) {
          inline = true;
          log(`Mix Check: the analysis worker could not start (${(error as Error)?.message ?? 'unknown error'}). Measuring on the main thread instead.`);
        }
      }
    }
    if (job.done || slot.job !== job) return;
    runInline(job);
  }

  /**
   * A user job queues behind other user jobs but ahead of every queued background
   * job. Background jobs keep arrival order among themselves and run whenever no
   * user job is waiting, so they are delayed by user work, never dropped.
   */
  function enqueue(job: Job) {
    if (job.priority === 'background') {
      queue.push(job);
      return;
    }
    const firstBackground = queue.findIndex(queued => queued.priority === 'background');
    if (firstBackground < 0) queue.push(job);
    else queue.splice(firstBackground, 0, job);
  }

  function pump() {
    if (closed) return;
    for (const slot of slots) {
      if (slot.job) continue;
      const job = queue.shift();
      if (!job) return;
      void start(slot, job);
    }
  }

  return {
    analyze(filePath, options = {}) {
      if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.includes('\0')) {
        return Promise.resolve(unavailable('Mix Check needs an absolute file path.'));
      }
      if (closed) return Promise.resolve(unavailable('Mix Check is shutting down.'));
      const { signal, timeoutMs, priority } = options;
      if (signal?.aborted) return Promise.resolve(unavailable(CANCELLED));
      return new Promise<AnalysisResult>(resolve => {
        const job: Job = {
          id: nextId++,
          filePath,
          options: sanitizeAnalysisOptions(options),
          timeoutMs: typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
          signal,
          // Anything but an explicit 'background' is a user job, so an old caller keeps its place.
          priority: priority === 'background' ? 'background' : 'user',
          resolve,
          done: false,
          slot: null,
          inline: false,
        };
        if (signal) {
          job.onAbort = () => {
            const queued = queue.indexOf(job);
            if (queued >= 0) queue.splice(queued, 1);
            settle(job, unavailable(CANCELLED), true);
          };
          signal.addEventListener('abort', job.onAbort, { once: true });
        }
        enqueue(job);
        pump();
      });
    },
    stats() {
      return {
        mode: inline ? 'inline' : 'worker',
        running: slots.filter(slot => slot.job).length,
        queued: queue.length,
        queuedBackground: queue.filter(job => job.priority === 'background').length,
        workersStarted,
        workersTerminated,
      };
    },
    async close() {
      closed = true;
      for (const job of queue.splice(0)) settle(job, unavailable('Mix Check is shutting down.'));
      for (const slot of slots) {
        if (slot.job) settle(slot.job, unavailable('Mix Check is shutting down.'), true);
        stopWorker(slot);
      }
      await Promise.all(slots.map(slot => slot.starting?.then(worker => worker.terminate(), () => undefined)));
    },
  };
}

let defaultPool: AnalysisPool | null = null;

/**
 * Drop-in for analyzeMixFile that measures on a worker thread. Same arguments
 * and result types; never throws.
 */
export function analyzeMixFileOffThread(filePath: string, options: OffThreadAnalysisOptions = {}): Promise<AnalysisResult> {
  defaultPool ??= createAnalysisPool();
  return defaultPool.analyze(filePath, options);
}

/** Stops the shared pool, for app quit and tests. */
export async function closeDefaultAnalysisPool(): Promise<void> {
  const pool = defaultPool;
  defaultPool = null;
  await pool?.close();
}
