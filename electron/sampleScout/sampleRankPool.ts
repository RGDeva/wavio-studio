/**
 * Runs the Sample Insight ranking on a worker thread so Studio's main process keeps answering
 * IPC and window events while the library is read and ranked.
 *
 * Measured before this existed, on the main process (Electron 31, 20,000 library rows): the
 * library read took about 38 ms and the ranking about 77 ms (median), with a p95 above 110 ms.
 * The worker opens its own read-only connection, so neither the read nor the ranking nor a copy
 * of 20,000 rows touches the main thread; only the request and the short ranked list cross.
 *
 * The same shape as Mix Check's analysisPool, smaller:
 *   - One worker, one job at a time, FIFO. Sample Insight already runs one ranking at a time.
 *   - A job cancelled while running terminates its worker, because the ranking is synchronous and
 *     cannot be interrupted any other way; a queued one is dropped. The next job starts a fresh worker.
 *   - A job that runs past its timeout, a worker crash or a malformed reply resolves to
 *     { status: 'unavailable', reason }. Nothing here throws to the caller.
 *   - If the worker cannot start at all (no database path yet, the addon cannot load in a worker,
 *     a packaging mistake) the pool logs once and ranks on the main thread with the inline
 *     function it was given, the way Studio did before. Results are the same either way.
 *   - An idle worker is stopped after idleMs, so a run every ten minutes does not keep a thread
 *     and its database connection alive in between.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ProjectManifest } from '../projectManifest/manifest';
import { isRankOutcome, type RankOutcome, type RankRequest, type RankWorkerMessage, type SampleRankWorkerData } from './sampleRankProtocol';

export type { RankOutcome } from './sampleRankProtocol';

export interface SampleRankPoolOptions {
  /** What the worker needs to open the database. Null when it cannot (no database yet): that job runs inline. */
  workerData: () => SampleRankWorkerData | null;
  /** The same ranking on the main thread, for when the worker cannot start. */
  inline: (projectId: string, manifest: ProjectManifest) => RankOutcome;
  /** Compiled worker script. Defaults to sampleRankWorker.js beside this module, unpacked from asar when possible. */
  workerPath?: string;
  startupTimeoutMs?: number;
  timeoutMs?: number;
  idleMs?: number;
  log?: (message: string) => void;
}

export interface SampleRankPoolStats {
  /** 'inline' once a worker failed to start; the pool then stays inline. */
  mode: 'worker' | 'inline';
  running: number;
  queued: number;
  workersStarted: number;
  workersTerminated: number;
  /** Workers that reported ready; a job is only posted to a ready worker. */
  workersReady: number;
}

export interface SampleRankPool {
  rank(projectId: string, manifest: ProjectManifest, options?: { signal?: AbortSignal }): Promise<RankOutcome>;
  stats(): SampleRankPoolStats;
  /** Settles every job as unavailable and stops the worker. */
  close(): Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
// A 50,000-row ranking takes about a quarter of a second; this is only for a wedged worker.
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_MS = 30_000;
export const RANK_CANCELLED = 'The sample ranking was cancelled before it finished.';

/** Where the compiled worker lives; unpacked from app.asar like Mix Check's worker (see asarUnpack in package.json). */
export function resolveSampleRankWorkerPath(dir: string = __dirname): string {
  return unpackedPath(path.join(dir, 'sampleRankWorker.js'));
}

/** The same file outside app.asar when electron-builder unpacked it there; otherwise the path unchanged. */
export function unpackedPath(file: string): string {
  const asar = `${path.sep}app.asar${path.sep}`;
  if (!file.includes(asar)) return file;
  const unpacked = file.replace(asar, `${path.sep}app.asar.unpacked${path.sep}`);
  return existsSync(unpacked) ? unpacked : file;
}

/**
 * The worker data for Studio's own database, or null when there is no file to open yet (no
 * database, or an in-memory one in a test). better-sqlite3 is unpacked from app.asar (asarUnpack
 * in package.json) and the addon path is passed explicitly, so the worker never resolves
 * `bindings` from inside the archive.
 */
export function studioWorkerData(dbPath: string | null | undefined, limit: number,
  resolvePackage: () => string = () => require.resolve('better-sqlite3/package.json')): SampleRankWorkerData | null {
  if (!dbPath || !path.isAbsolute(dbPath)) return null;
  const sqliteModule = unpackedPath(path.dirname(resolvePackage()));
  const addon = path.join(sqliteModule, 'build', 'Release', 'better_sqlite3.node');
  return { dbPath, sqliteModule, limit, ...(existsSync(addon) ? { nativeBinding: addon } : {}) };
}

const unavailable = (reason: string): RankOutcome => ({ status: 'unavailable', reason });

type Job = {
  id: number;
  projectId: string;
  manifest: ProjectManifest;
  signal?: AbortSignal;
  resolve: (result: RankOutcome) => void;
  done: boolean;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
};

export function createSampleRankPool(config: SampleRankPoolOptions): SampleRankPool {
  const workerPath = config.workerPath ?? resolveSampleRankWorkerPath();
  const startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const idleMs = config.idleMs ?? DEFAULT_IDLE_MS;
  const log = config.log ?? ((message: string) => console.warn(message));
  const queue: Job[] = [];
  let worker: Worker | null = null;
  let starting: Promise<Worker> | null = null;
  let current: Job | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let inline = false;
  let closed = false;
  let nextId = 1;
  let workersStarted = 0;
  let workersTerminated = 0;
  let workersReady = 0;

  function stopWorker() {
    const running = worker;
    if (!running) return;
    worker = null;
    workersTerminated++;
    void running.terminate().catch(() => undefined);
  }

  function settle(job: Job, result: RankOutcome, terminate = false) {
    if (job.done) return;
    job.done = true;
    if (job.timer) clearTimeout(job.timer);
    if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort);
    if (current === job) {
      current = null;
      if (terminate) stopWorker();
      else worker?.unref();
    }
    job.resolve(result);
    pump();
  }

  function workerLost(lost: Worker, reason: string) {
    if (worker !== lost) return;
    worker = null;
    workersTerminated++;
    if (current) settle(current, unavailable(reason));
  }

  function spawn(data: SampleRankWorkerData): Promise<Worker> {
    return new Promise<Worker>((resolve, reject) => {
      let created: Worker;
      try {
        created = new Worker(workerPath, { workerData: data });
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
        void created.terminate().catch(() => undefined);
        reject(error);
      };
      const startup = setTimeout(() => fail(new Error(`the worker did not report ready within ${startupTimeoutMs} ms`)), startupTimeoutMs);
      created.on('message', (message: RankWorkerMessage) => {
        if (!started) {
          if (message?.type !== 'ready' || failed) return;
          started = true;
          workersReady++;
          clearTimeout(startup);
          worker = created;
          created.unref();
          resolve(created);
          return;
        }
        const job = current;
        if (worker !== created || !job || message?.type !== 'result' || message.id !== job.id) return;
        settle(job, isRankOutcome(message.result) ? message.result : unavailable('The ranking worker returned a result Studio could not read.'));
      });
      created.on('error', (error: Error) => {
        if (!started) fail(error);
        else workerLost(created, `The ranking worker stopped unexpectedly (${error.message}).`);
      });
      created.on('exit', (code: number) => {
        if (!started) fail(new Error(`the worker exited with code ${code} before it was ready`));
        else workerLost(created, `The ranking worker stopped unexpectedly (exit code ${code}).`);
      });
    });
  }

  function ensureWorker(data: SampleRankWorkerData): Promise<Worker> {
    if (worker) return Promise.resolve(worker);
    if (!starting) {
      starting = spawn(data);
      const clear = () => { starting = null; };
      starting.then(clear, clear);
    }
    return starting;
  }

  function runInline(job: Job) {
    let result: RankOutcome;
    try {
      result = config.inline(job.projectId, job.manifest);
    } catch (error) {
      result = unavailable(`The sample library could not be ranked (${(error as Error)?.message ?? 'unknown error'}).`);
    }
    settle(job, result);
  }

  function goInline(reason: string) {
    if (inline) return;
    inline = true;
    log(`[sample-insight] the ranking worker could not start (${reason}). Ranking on the main thread instead.`);
  }

  async function start(job: Job) {
    current = job;
    job.timer = setTimeout(() => {
      settle(job, unavailable(`The sample ranking stopped after ${Math.round(timeoutMs / 1000)} s without a result.`), true);
    }, timeoutMs);
    if (!inline) {
      let data: SampleRankWorkerData | null = null;
      try { data = config.workerData(); } catch { data = null; }
      // No database file yet: this job runs inline, and a later one tries the worker again.
      if (data) {
        try {
          const ready = await ensureWorker(data);
          // Cancelled or timed out while the worker started; the next job owns the worker now.
          if (job.done || current !== job) return;
          ready.ref();
          const request: RankRequest = { type: 'rank', id: job.id, projectId: job.projectId, manifest: job.manifest };
          ready.postMessage(request);
          return;
        } catch (error) {
          goInline((error as Error)?.message ?? 'unknown error');
        }
      }
    }
    if (job.done || current !== job) return;
    runInline(job);
  }

  function scheduleIdleStop() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    if (!worker || current || queue.length) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!current && !queue.length) stopWorker();
    }, idleMs);
    idleTimer.unref?.();
  }

  function pump() {
    if (closed) return;
    if (current) return;
    const job = queue.shift();
    if (!job) { scheduleIdleStop(); return; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    void start(job);
  }

  return {
    rank(projectId, manifest, options = {}) {
      if (closed) return Promise.resolve(unavailable('Sample Insight is shutting down.'));
      const { signal } = options;
      if (signal?.aborted) return Promise.resolve(unavailable(RANK_CANCELLED));
      return new Promise<RankOutcome>(resolve => {
        const job: Job = { id: nextId++, projectId, manifest, signal, resolve, done: false };
        if (signal) {
          job.onAbort = () => {
            const queued = queue.indexOf(job);
            if (queued >= 0) queue.splice(queued, 1);
            settle(job, unavailable(RANK_CANCELLED), true);
          };
          signal.addEventListener('abort', job.onAbort, { once: true });
        }
        queue.push(job);
        pump();
      });
    },
    stats() {
      return { mode: inline ? 'inline' : 'worker', running: current ? 1 : 0, queued: queue.length, workersStarted, workersTerminated, workersReady };
    },
    async close() {
      closed = true;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      for (const job of queue.splice(0)) settle(job, unavailable('Sample Insight is shutting down.'));
      if (current) settle(current, unavailable('Sample Insight is shutting down.'), true);
      stopWorker();
      await starting?.then(started => started.terminate(), () => undefined);
    },
  };
}
