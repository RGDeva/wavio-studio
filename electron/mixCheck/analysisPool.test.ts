/**
 * Tests for the Mix Check worker pool.
 *
 * Vitest cannot start a worker thread from a .ts file, so beforeAll transpiles
 * the real analysis.ts, analysisProtocol.ts and analysisWorker.ts with the
 * repo's TypeScript (ts.transpileModule, CommonJS, the same target as
 * tsconfig.electron.json) into a temp folder and points the pool at that
 * analysisWorker.js. The DSP that runs is the same source the app ships.
 *
 * Crash, hang and bad-start behaviour use small plain-JS test workers written
 * to the same folder. They delegate normal paths to the compiled analysis.js.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { analyzeMixFile } from './analysis';
import { analyzeMixFileOffThread, closeDefaultAnalysisPool, createAnalysisPool, defaultAnalysisTimeoutMs, resolveAnalysisWorkerPath, type AnalysisPool } from './analysisPool';
import { sanitizeAnalysisOptions } from './analysisProtocol';
import { aiff, sine, wav } from './__tests__/wavFixture';

const folder = mkdtempSync(join(tmpdir(), 'wavi-analysis-pool-'));
const build = join(folder, 'build');
const workerJs = join(build, 'analysisWorker.js');
const testWorker = join(build, 'testWorker.js');
const pools: AnalysisPool[] = [];
const pool = (options: Parameters<typeof createAnalysisPool>[0]) => {
  const created = createAnalysisPool({ log: () => undefined, ...options });
  pools.push(created);
  return created;
};
const file = (name: string, bytes: Buffer | string) => {
  const target = join(folder, name);
  writeFileSync(target, bytes);
  return target;
};

beforeAll(() => {
  rmSync(build, { recursive: true, force: true });
  mkdirSync(build, { recursive: true });
  for (const name of ['analysis', 'analysisProtocol', 'analysisWorker']) {
    const source = readFileSync(join(__dirname, `${name}.ts`), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    });
    writeFileSync(join(build, `${name}.js`), outputText);
  }
  // A test worker: hangs on paths containing "hang", exits on "crash", replies
  // with a malformed result on "garbage", and otherwise runs the real analysis.
  writeFileSync(testWorker, `
    const { parentPort } = require('node:worker_threads');
    const { analyzeMixFile } = require('./analysis.js');
    parentPort.on('message', async ({ id, filePath, options }) => {
      if (filePath.includes('hang')) { for (;;) {} }
      if (filePath.includes('crash')) process.exit(3);
      if (filePath.includes('garbage')) return parentPort.postMessage({ type: 'result', id, result: { status: 'ok' } });
      // Echoes the options the worker actually received, so a test can see what crossed the thread boundary.
      if (filePath.includes('echo')) return parentPort.postMessage({ type: 'result', id, result: { status: 'unavailable', reason: JSON.stringify(options) } });
      parentPort.postMessage({ type: 'result', id, result: await analyzeMixFile(filePath, options) });
    });
    parentPort.postMessage({ type: 'ready' });
  `);
  writeFileSync(join(build, 'badStart.js'), `throw new Error('cannot load');`);
});

afterAll(async () => {
  await Promise.all(pools.map(created => created.close()));
  await closeDefaultAnalysisPool();
  rmSync(folder, { recursive: true, force: true });
});

const fixtures = () => ({
  stereo24: file('stereo24.wav', wav({ bits: 24, seconds: 4, signal: (channel, frame) => sine(997, 0.5)(channel, frame) * (channel ? 0.7 : 1) })),
  mono16: file('mono16.wav', wav({ channels: 1, seconds: 3, signal: sine(440, 0.3) })),
  float32: file('float.wav', wav({ float: true, bits: 32, extensible: true, seconds: 2, signal: (channel, frame) => (frame % 4800 < 2 ? 1 : sine(60, 0.25)(channel, frame)) })),
  aiff: file('mix.aiff', aiff(2, sine(1000, 0.5))),
  silence: file('silence.wav', wav({ seconds: 2, signal: () => 0 })),
  tiny: file('tiny.wav', wav({ seconds: 0.2, signal: sine(1000, 0.5) })),
  notAudio: file('notes.wav', 'not a wav file'),
  missing: join(folder, 'gone.wav'),
});

describe('worker results match inline results', () => {
  it('returns exactly what analyzeMixFile returns, for every fixture', async () => {
    const worker = pool({ workerPath: workerJs });
    for (const [name, filePath] of Object.entries(fixtures())) {
      const inline = await analyzeMixFile(filePath, { chunkFrames: 1000 });
      const off = await worker.analyze(filePath, { chunkFrames: 1000 });
      expect(off, name).toEqual(inline);
    }
    expect(worker.stats()).toMatchObject({ mode: 'worker', workersStarted: 1, workersTerminated: 0 });
  });

  it('passes the numeric limits through and drops everything else', async () => {
    const worker = pool({ workerPath: workerJs });
    const { stereo24 } = fixtures();
    const off = await worker.analyze(stereo24, { maxBytes: 100, signal: new AbortController().signal });
    expect(off).toEqual(await analyzeMixFile(stereo24, { maxBytes: 100 }));
    expect(off.status).toBe('unsupported');
  });

  it('refuses a relative or non-string path in the parent without starting a worker', async () => {
    const worker = pool({ workerPath: workerJs });
    expect(await worker.analyze('relative/mix.wav')).toEqual({ status: 'unavailable', reason: 'Mix Check needs an absolute file path.' });
    expect(await worker.analyze(42 as unknown as string)).toMatchObject({ status: 'unavailable' });
    expect(await worker.analyze(`${folder}/a\0b.wav`)).toMatchObject({ status: 'unavailable' });
    expect(worker.stats().workersStarted).toBe(0);
  });
});

describe('queue', () => {
  it('runs one job at a time by default, in order, on one worker', async () => {
    const worker = pool({ workerPath: workerJs });
    const { stereo24, mono16, aiff: aiffPath } = fixtures();
    const jobs = [stereo24, mono16, aiffPath].map(filePath => worker.analyze(filePath));
    expect(worker.stats()).toMatchObject({ running: 1, queued: 2 });
    const results = await Promise.all(jobs);
    expect(results.map(result => result.status === 'verified' && result.format.channels)).toEqual([2, 1, 2]);
    expect(worker.stats()).toMatchObject({ running: 0, queued: 0, workersStarted: 1 });
  });

  it('runs two at once when configured to 2, and clamps higher values', async () => {
    const two = pool({ workerPath: workerJs, concurrency: 2 });
    const { stereo24, mono16, aiff: aiffPath } = fixtures();
    const jobs = [stereo24, mono16, aiffPath].map(filePath => two.analyze(filePath));
    expect(two.stats()).toMatchObject({ running: 2, queued: 1 });
    expect((await Promise.all(jobs)).every(result => result.status === 'verified')).toBe(true);
    expect(two.stats().workersStarted).toBe(2);
    const many = pool({ workerPath: workerJs, concurrency: 8 });
    [stereo24, mono16, aiffPath].forEach(filePath => void many.analyze(filePath));
    expect(many.stats()).toMatchObject({ running: 2, queued: 1 });
  });
});

describe('priority', () => {
  // Labels in the order jobs finished. One worker runs one job at a time, so this is also the start order.
  const track = (order: string[], label: string, job: Promise<{ status: string }>) =>
    job.then(result => { order.push(label); return result; });

  it('runs queued user jobs ahead of queued background jobs, FIFO within each, without pre-empting the running job', async () => {
    const worker = pool({ workerPath: workerJs });
    const { stereo24, mono16, aiff: aiffPath, tiny, silence } = fixtures();
    const order: string[] = [];
    // A background job is already running when the producer asks for their own checks.
    const running = track(order, 'bg-running', worker.analyze(stereo24, { priority: 'background' }));
    const jobs = [
      running,
      track(order, 'bg-1', worker.analyze(mono16, { priority: 'background' })),
      track(order, 'user-1', worker.analyze(aiffPath)),
      track(order, 'bg-2', worker.analyze(tiny, { priority: 'background' })),
      track(order, 'user-2', worker.analyze(silence, { priority: 'user' })),
    ];
    expect(worker.stats()).toMatchObject({ running: 1, queued: 4, queuedBackground: 2 });
    const results = await Promise.all(jobs);
    expect(order).toEqual(['bg-running', 'user-1', 'user-2', 'bg-1', 'bg-2']);
    // The running background job finished normally; nothing was cancelled to make room.
    expect(results[0].status).toBe('verified');
    expect(worker.stats()).toMatchObject({ running: 0, queued: 0, queuedBackground: 0, workersStarted: 1, workersTerminated: 0 });
  });

  it('still runs background jobs once no user job is waiting', async () => {
    const worker = pool({ workerPath: workerJs });
    const { stereo24, mono16, aiff: aiffPath } = fixtures();
    const order: string[] = [];
    const user = track(order, 'user', worker.analyze(stereo24));
    const background = [
      track(order, 'bg-1', worker.analyze(mono16, { priority: 'background' })),
      track(order, 'bg-2', worker.analyze(aiffPath, { priority: 'background' })),
    ];
    await user;
    const results = await Promise.all(background);
    expect(results.every(result => result.status === 'verified')).toBe(true);
    expect(order).toEqual(['user', 'bg-1', 'bg-2']);
    // A user job arriving later, after the background queue drained, runs straight away.
    expect((await worker.analyze(mono16)).status).toBe('verified');
  });

  it('treats an unknown priority as a user job', async () => {
    const worker = pool({ workerPath: workerJs });
    const { stereo24, mono16, aiff: aiffPath } = fixtures();
    const order: string[] = [];
    const jobs = [
      track(order, 'first', worker.analyze(stereo24)),
      track(order, 'bg', worker.analyze(mono16, { priority: 'background' })),
      track(order, 'odd', worker.analyze(aiffPath, { priority: 'urgent' as unknown as 'user' })),
    ];
    await Promise.all(jobs);
    expect(order).toEqual(['first', 'odd', 'bg']);
  });

  it('never sends priority, signal or timeout to the worker as analysis options', async () => {
    expect(sanitizeAnalysisOptions({ priority: 'background', maxDurationSeconds: 1800, timeoutMs: 5, signal: new AbortController().signal }))
      .toEqual({ maxDurationSeconds: 1800 });
    const worker = pool({ workerPath: testWorker });
    const echoed = await worker.analyze(join(folder, 'echo.wav'), { priority: 'background', maxDurationSeconds: 1800, chunkFrames: 1000 });
    expect(echoed.status).toBe('unavailable');
    expect(JSON.parse((echoed as { reason: string }).reason)).toEqual({ maxDurationSeconds: 1800, chunkFrames: 1000 });
  });
});

describe('timeout, crash and cancel', () => {
  it('times out a stuck job, terminates its worker and starts a fresh one for the next job', async () => {
    const worker = pool({ workerPath: testWorker });
    const { mono16 } = fixtures();
    const stuck = worker.analyze(join(folder, 'hang.wav'), { timeoutMs: 300 });
    const next = worker.analyze(mono16);
    const result = await stuck;
    expect(result.status).toBe('unavailable');
    expect(result.status !== 'verified' && result.reason).toContain('stopped measuring after 0 s');
    expect(await next).toEqual(await analyzeMixFile(mono16));
    expect(worker.stats()).toMatchObject({ workersStarted: 2, workersTerminated: 1, mode: 'worker' });
  });

  it('scales the default timeout with file size', () => {
    expect(defaultAnalysisTimeoutMs(null)).toBe(60_000);
    expect(defaultAnalysisTimeoutMs(100 * 1024 * 1024)).toBe(90_000);
    expect(defaultAnalysisTimeoutMs(1e12)).toBe(15 * 60_000);
  });

  it('resolves a crashed job to unavailable and replaces the worker', async () => {
    const worker = pool({ workerPath: testWorker });
    const { mono16 } = fixtures();
    const crashed = await worker.analyze(join(folder, 'crash.wav'));
    expect(crashed).toEqual({ status: 'unavailable', reason: 'The analysis worker stopped unexpectedly (exit code 3). Try again.' });
    expect((await worker.analyze(mono16)).status).toBe('verified');
    expect(worker.stats()).toMatchObject({ workersStarted: 2, mode: 'worker' });
  });

  it('turns a malformed worker reply into unavailable', async () => {
    const worker = pool({ workerPath: testWorker });
    expect(await worker.analyze(join(folder, 'garbage.wav'))).toEqual({ status: 'unavailable', reason: 'The analysis worker returned a result Studio could not read.' });
  });

  it('cancels a running job (terminating its worker), a queued job, and an already aborted signal', async () => {
    const worker = pool({ workerPath: testWorker });
    const { mono16 } = fixtures();
    // Warm the worker first. A cancel that lands while the worker is still starting has nothing
    // to terminate (the job was never posted), so on a loaded CI runner a fixed sleep raced it.
    expect((await worker.analyze(mono16)).status).toBe('verified');
    const running = new AbortController();
    const queued = new AbortController();
    const first = worker.analyze(join(folder, 'hang.wav'), { signal: running.signal });
    const second = worker.analyze(mono16, { signal: queued.signal });
    const third = worker.analyze(mono16);
    expect(worker.stats()).toMatchObject({ running: 1, queued: 2 });
    queued.abort();
    expect(worker.stats().queued).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 100));
    running.abort();
    expect(await first).toEqual({ status: 'unavailable', reason: 'The measurement was cancelled before it finished.' });
    expect(await second).toEqual({ status: 'unavailable', reason: 'The measurement was cancelled before it finished.' });
    expect((await third).status).toBe('verified');
    expect(worker.stats()).toMatchObject({ workersTerminated: 1, workersStarted: 2 });
    const pre = new AbortController();
    pre.abort();
    expect(await worker.analyze(mono16, { signal: pre.signal })).toMatchObject({ status: 'unavailable' });
  });

  it('settles pending jobs when the pool closes', async () => {
    const worker = createAnalysisPool({ workerPath: testWorker, log: () => undefined });
    const stuck = worker.analyze(join(folder, 'hang.wav'));
    await new Promise(resolve => setTimeout(resolve, 50));
    await worker.close();
    expect(await stuck).toEqual({ status: 'unavailable', reason: 'Mix Check is shutting down.' });
  });
});

describe('inline fallback', () => {
  it('measures on the main thread and logs once when the worker file is missing', async () => {
    const log = vi.fn();
    const fallback = pool({ workerPath: join(build, 'nope.js'), log });
    const { stereo24, mono16 } = fixtures();
    expect(await fallback.analyze(stereo24)).toEqual(await analyzeMixFile(stereo24));
    expect(await fallback.analyze(mono16)).toEqual(await analyzeMixFile(mono16));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('Measuring on the main thread instead.');
    expect(fallback.stats()).toMatchObject({ mode: 'inline', workersStarted: 1 });
  });

  it('falls back when the worker throws while loading', async () => {
    const log = vi.fn();
    const fallback = pool({ workerPath: join(build, 'badStart.js'), log });
    const { mono16 } = fixtures();
    expect(await fallback.analyze(mono16)).toEqual(await analyzeMixFile(mono16));
    expect(log.mock.calls[0][0]).toContain('cannot load');
    expect(fallback.stats().mode).toBe('inline');
  });

  it('the shared drop-in works under vitest, where no compiled worker sits beside the source', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { aiff: aiffPath } = fixtures();
    expect(await analyzeMixFileOffThread(aiffPath)).toEqual(await analyzeMixFile(aiffPath));
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('prefers the unpacked copy of the worker inside a packaged app', () => {
    const packed = join(folder, 'Wavi.app', 'Contents', 'Resources', 'app.asar', 'dist-electron', 'mixCheck');
    const unpacked = packed.replace('app.asar', 'app.asar.unpacked');
    expect(resolveAnalysisWorkerPath(packed)).toBe(join(packed, 'analysisWorker.js'));
    mkdirSync(unpacked, { recursive: true });
    writeFileSync(join(unpacked, 'analysisWorker.js'), '');
    expect(resolveAnalysisWorkerPath(packed)).toBe(join(unpacked, 'analysisWorker.js'));
    expect(resolveAnalysisWorkerPath('/opt/dist-electron/mixCheck')).toBe('/opt/dist-electron/mixCheck/analysisWorker.js');
  });
});

/** A 16-bit stereo 48 kHz WAV of music-like noise and tones, built fast with typed arrays. */
function longWav(seconds: number): Buffer {
  const sampleRate = 48_000;
  const frames = seconds * sampleRate;
  const data = Buffer.alloc(frames * 4);
  const samples = new Int16Array(data.buffer, data.byteOffset, frames * 2);
  let seed = 1;
  for (let frame = 0; frame < frames; frame++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const noise = (seed / 0x7fffffff - 0.5) * 0.2;
    const tone = 0.3 * Math.sin((2 * Math.PI * 110 * frame) / sampleRate);
    samples[frame * 2] = Math.round((tone + noise) * 32767);
    samples[frame * 2 + 1] = Math.round((tone - noise) * 32767);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('responsiveness', () => {
  it('keeps the main thread ticking while a 4 minute render is measured on the worker', async () => {
    const long = file('long.wav', longWav(240));
    const worker = pool({ workerPath: workerJs });
    // Start the worker first so its startup is not part of the measured window.
    await worker.analyze(fixtures().tiny);
    let last = performance.now();
    let maxGap = 0;
    let ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    }, 10);
    const started = performance.now();
    const before = performance.eventLoopUtilization();
    const result = await worker.analyze(long);
    const utilization = performance.eventLoopUtilization(before).utilization;
    const elapsed = performance.now() - started;
    clearInterval(timer);
    expect(result.status).toBe('verified');
    expect(result.status === 'verified' && result.format.durationSeconds).toBe(240);
    expect(maxGap).toBeLessThan(200);
    // Inline, the same file keeps this thread's event loop about 99% busy (it
    // yields between chunks, so timer gaps stay near 50 ms, but IPC and window
    // events queue behind the DSP). On the worker the loop is mostly idle.
    expect(utilization).toBeLessThan(0.3);
    // The analysis takes long enough for the check to mean something.
    expect(elapsed).toBeGreaterThan(200);
    expect(ticks).toBeGreaterThan(5);
  }, 60_000);
});
