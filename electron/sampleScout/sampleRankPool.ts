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
 *
 * Interactive find_samples requests (find) share the worker. A producer asked and is waiting, so:
 *   - A find job goes ahead of every queued background job (behind earlier find jobs). A
 *     background job already running is left to finish (about 150 ms at 20,000 rows): cancelling
 *     it would terminate the worker, and a fresh worker costs more than that to start.
 *   - Its timeout (interactiveTimeoutMs) counts from when it was asked, queue time included.
 *   - On timeout, a crash, a malformed or unavailable reply, the pool runs that one request on
 *     the main thread with inlineFind and logs once. The answer is the same; only the stall comes
 *     back. A background job in the same spot still resolves unavailable and sends nothing.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ProjectManifest } from '../projectManifest/manifest';
import type { FindSamplesRequest } from './findSamplesRanking';
import {
  isFindOutcome, isRankOutcome, type FindOutcome, type FindRequest, type RankOutcome, type RankRequest, type RankWorkerMessage,
  type SampleRankWorkerData,
} from './sampleRankProtocol';

export type { FindOutcome, RankOutcome } from './sampleRankProtocol';

export interface SampleRankPoolOptions {
  /** What the worker needs to open the database. Null when it cannot (no database yet): that job runs inline. */
  workerData: () => SampleRankWorkerData | null;
  /** The same ranking on the main thread, for when the worker cannot start. */
  inline: (projectId: string, manifest: ProjectManifest) => RankOutcome;
  /** find_samples on the main thread: when the worker cannot start, or did not answer in time. */
  inlineFind?: (request: FindSamplesRequest) => FindOutcome;
  /** Compiled worker script. Defaults to sampleRankWorker.js beside this module, unpacked from asar when possible. */
  workerPath?: string;
  startupTimeoutMs?: number;
  timeoutMs?: number;
  /** For find jobs, counted from the request. Past it the request runs inline. */
  interactiveTimeoutMs?: number;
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
  /** Interactive find_samples. Never resolves unavailable because of the worker; it falls back inline instead. */
  find(request: FindSamplesRequest): Promise<FindOutcome>;
  stats(): SampleRankPoolStats;
  /** Settles every job as unavailable and stops the worker. */
  close(): Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
// A 50,000-row ranking takes about a quarter of a second; this is only for a wedged worker.
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_MS = 30_000;
// A warm find takes about 0.2 s and a cold start about 0.3 s at 20,000 rows. Past this the worker
// is wedged or the machine is struggling, and the producer is better served inline.
const DEFAULT_INTERACTIVE_TIMEOUT_MS = 5_000;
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

const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason });

type Outcome = RankOutcome | FindOutcome;

type Job = {
  id: number;
  /** 'find' is interactive: it jumps queued background jobs and falls back inline. */
  kind: 'rank' | 'find';
  /** The message for the worker, without its id. */
  request: Omit<RankRequest, 'id'> | Omit<FindRequest, 'id'>;
  /** The same work on the main thread. */
  inline: () => Outcome;
  accepts: (value: unknown) => boolean;
  signal?: AbortSignal;
  resolve: (result: Outcome) => void;
  done: boolean;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
};

export function createSampleRankPool(config: SampleRankPoolOptions): SampleRankPool {
  const workerPath = config.workerPath ?? resolveSampleRankWorkerPath();
  const startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const interactiveTimeoutMs = config.interactiveTimeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS;
  const idleMs = config.idleMs ?? DEFAULT_IDLE_MS;
  const log = config.log ?? ((message: string) => console.warn(message));
  const queue: Job[] = [];
  let worker: Worker | null = null;
  let starting: Promise<Worker> | null = null;
  let current: Job | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let inline = false;
  let fellBack = false;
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

  function settle(job: Job, result: Outcome, terminate = false) {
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

  function runJobInline(job: Job): Outcome {
    try {
      return job.inline();
    } catch (error) {
      return unavailable(`The sample library could not be ranked (${(error as Error)?.message ?? 'unknown error'}).`);
    }
  }

  /**
   * The worker did not give this job an answer. A background job sends nothing. A find job is a
   * producer waiting on a reply, so it runs inline, once logged; the result is the same.
   */
  function noAnswer(job: Job, reason: string, terminate = false, stalled = true) {
    if (job.done) return;
    if (job.kind === 'rank') { settle(job, unavailable(reason), terminate); return; }
    if (terminate && current === job) stopWorker();
    // Only a real stall (timeout, crash, unreadable reply) uses the one-time log. A worker that
    // answered "unavailable" for this request did answer; logging it as a stall would hide a
    // later real stall, which is logged only once per run.
    if (stalled && !fellBack) {
      fellBack = true;
      log(`[sample-scout] find_samples ran on the main thread because the ranking worker did not answer (${reason}). Later requests still try the worker first.`);
    }
    settle(job, runJobInline(job));
  }

  function workerLost(lost: Worker, reason: string) {
    if (worker !== lost) return;
    worker = null;
    workersTerminated++;
    if (current) noAnswer(current, reason);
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
          // The job that started this worker may have been cancelled or timed out while it
          // started. With nothing to run, arm the idle stop so the worker does not stay alive.
          if (!current && !queue.length) scheduleIdleStop();
          return;
        }
        const job = current;
        if (worker !== created || !job || message?.type !== 'result' || message.id !== job.id) return;
        if (!job.accepts(message.result)) { noAnswer(job, 'The ranking worker returned a result Studio could not read.'); return; }
        // A find the worker could not answer (its read failed) gets one more chance on Studio's own connection.
        const result = message.result as Outcome;
        if (job.kind === 'find' && result.status === 'unavailable') noAnswer(job, result.reason, false, false);
        else settle(job, result);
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
    settle(job, runJobInline(job));
  }

  function goInline(reason: string) {
    if (inline) return;
    inline = true;
    log(`[sample-insight] the ranking worker could not start (${reason}). Ranking on the main thread instead.`);
  }

  async function start(job: Job) {
    current = job;
    // A find job's timer already runs from when it was asked.
    if (job.kind === 'rank') {
      job.timer = setTimeout(() => {
        noAnswer(job, `The sample ranking stopped after ${Math.round(timeoutMs / 1000)} s without a result.`, true);
      }, timeoutMs);
    }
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
          ready.postMessage({ ...job.request, id: job.id });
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

  function enqueue(job: Job) {
    if (job.kind === 'find') {
      // Ahead of every queued background job, behind earlier interactive ones.
      const firstBackground = queue.findIndex(queued => queued.kind === 'rank');
      queue.splice(firstBackground < 0 ? queue.length : firstBackground, 0, job);
    } else {
      queue.push(job);
    }
    pump();
  }

  return {
    rank(projectId, manifest, options = {}) {
      if (closed) return Promise.resolve(unavailable('Sample Insight is shutting down.'));
      const { signal } = options;
      if (signal?.aborted) return Promise.resolve(unavailable(RANK_CANCELLED));
      return new Promise<RankOutcome>(resolve => {
        const job: Job = {
          id: nextId++, kind: 'rank', request: { type: 'rank', projectId, manifest },
          inline: () => config.inline(projectId, manifest), accepts: isRankOutcome,
          signal, resolve: resolve as (result: Outcome) => void, done: false,
        };
        if (signal) {
          job.onAbort = () => {
            const queued = queue.indexOf(job);
            if (queued >= 0) queue.splice(queued, 1);
            settle(job, unavailable(RANK_CANCELLED), true);
          };
          signal.addEventListener('abort', job.onAbort, { once: true });
        }
        enqueue(job);
      });
    },
    find(request) {
      if (closed) return Promise.resolve(unavailable('Studio is shutting down.'));
      const inlineFind = config.inlineFind;
      return new Promise<FindOutcome>(resolve => {
        const job: Job = {
          id: nextId++, kind: 'find', request: { type: 'find', request },
          inline: () => inlineFind ? inlineFind(request) : unavailable('The local sample index is unavailable.'),
          accepts: isFindOutcome, resolve: resolve as (result: Outcome) => void, done: false,
        };
        job.timer = setTimeout(() => {
          const queued = queue.indexOf(job);
          if (queued >= 0) queue.splice(queued, 1);
          noAnswer(job, `no answer within ${interactiveTimeoutMs} ms`, true);
        }, interactiveTimeoutMs);
        enqueue(job);
      });
    },
    stats() {
      return { mode: inline ? 'inline' : 'worker', running: current ? 1 : 0, queued: queue.length, workersStarted, workersTerminated, workersReady };
    },
    async close() {
      closed = true;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      const shuttingDown = (job: Job) => unavailable(job.kind === 'find' ? 'Studio is shutting down.' : 'Sample Insight is shutting down.');
      for (const job of queue.splice(0)) settle(job, shuttingDown(job));
      if (current) settle(current, shuttingDown(current), true);
      stopWorker();
      await starting?.then(started => started.terminate(), () => undefined);
    },
  };
}
