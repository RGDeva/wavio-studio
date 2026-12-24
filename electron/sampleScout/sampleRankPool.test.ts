/**
 * Tests for the Sample Insight ranking worker.
 *
 * Vitest cannot start a worker thread from a .ts file, so beforeAll transpiles the real
 * sampleRankWorker.ts and the modules it loads with the repo's TypeScript into a temp folder,
 * the same way analysisPool.test.ts does. The worker opens a real Studio database built by
 * db.ts (initDatabaseForTesting) with the Node-ABI better-sqlite3 from electron/test-native.
 *
 * Cancel, crash, hang, malformed reply and bad start use small plain-JS test workers.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor } from '../agentCommands';
import { getSampleLibraryFiles, initDatabaseForTesting } from '../db';
import { buildProjectManifest } from '../projectManifest';
import type { InspectedTrack } from '../projectManifest/inspection';
import { NATIVE_SQLITE_PATH, nativeSqliteAvailable } from '../test-helpers/native-sqlite';
import { rankInsightSamples } from './insightRanking';
import { SAMPLE_LIBRARY_LIMIT } from './libraryQuery';
import { isRankOutcome, type RankOutcome } from './sampleRankProtocol';
import { createSampleRankPool, RANK_CANCELLED, studioWorkerData, unpackedPath, type SampleRankPool, type SampleRankPoolOptions } from './sampleRankPool';
import { describeReason, type LibraryFile } from './sampleScout';

vi.mock('better-sqlite3', async () => {
  const { NATIVE_SQLITE_PATH: modulePath } = await import('../test-helpers/native-sqlite');
  return { default: require(modulePath) };
});

const folder = mkdtempSync(join(tmpdir(), 'wavi-sample-rank-'));
const build = join(folder, 'build');
const workerJs = join(build, 'sampleRankWorker.js');
const testWorker = join(build, 'testWorker.js');
const dbPath = join(folder, 'studio.db');
const projectId = 'glass-harbor';
const pools: SampleRankPool[] = [];

const track = (name: string): InspectedTrack => ({ name, kind: 'audio', plugins: [], audioReferences: [], midiClipCount: 0 });
const manifest = buildProjectManifest({
  dawId: 'ableton', projectName: 'Glass Harbor',
  inspection: { format: 'ableton-als', tracks: [track('Lead Vox'), track('Drums'), track('Audio 3')], limitations: [], tempoBpm: 140, key: 'Am' },
  indexedFiles: [], installedPlugins: { bundleNames: [], unreadableFolders: [] }, generatedAt: '2026-12-24T12:00:00.000Z',
});

/** A deterministic library shaped like a producer's folders: tagged loops, one-shots, renders, copies, project files. */
function library(count: number): LibraryFile[] {
  let seed = 7;
  const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = <T,>(list: T[]) => list[Math.floor(next() * list.length)];
  const words = ['Kick Punchy', 'Snare Crack', 'HiHat Open', 'Drum Loop', 'Bass Loop', '808 Glide', 'Vocal Chop', 'Vox Phrase Loop', 'Pad Warm', 'Melody Loop', 'Riser', 'Shaker Loop'];
  const rows: LibraryFile[] = [];
  for (let i = 0; i < count; i++) {
    const word = pick(words);
    const loop = /Loop/.test(word);
    const bpm = pick([70, 92, 128, 140, 145, 174]);
    const tags = [word, loop ? `${bpm}BPM` : null, next() < 0.6 ? pick(['Am', 'C', 'Em', 'F#m', 'Dmin', 'G']) : null, String(i)].filter(Boolean);
    const kind = next();
    const name = kind < 0.04 ? `Song ${i} mixdown.wav` : `${tags.join('_')}.${pick(['wav', 'aif', 'mp3'])}`;
    rows.push({
      id: `f${i}`, file_path: `/Users/sam/Music/${pick(['Splice', 'Cymatics', 'My Kits'])}/${name}`, file_name: name, file_type: 'audio',
      bpm: loop && next() < 0.3 ? bpm : null, key_note: next() < 0.2 ? pick(['A minor', 'C major', '8A', 'E minor']) : null,
      duration: loop ? 8 : 0.8, role: pick(['sample', 'unknown', 'kick', 'loop']),
      project_id: kind < 0.08 ? projectId : null, checksum: next() < 0.05 ? `dup-${i % 40}` : `sum-${i}`, local_status: next() < 0.02 ? 'missing' : 'present',
    });
  }
  return rows;
}

const pool = (options: Partial<SampleRankPoolOptions> = {}) => {
  const created = createSampleRankPool({
    workerData: () => studioWorkerData(dbPath, SAMPLE_LIBRARY_LIMIT, () => join(NATIVE_SQLITE_PATH, 'package.json')),
    inline: (id, given) => ({ status: 'ranked', ...rankInsightSamples(given, id, getSampleLibraryFiles()) }),
    workerPath: workerJs, log: () => undefined, ...options,
  });
  pools.push(created);
  return created;
};

beforeAll(() => {
  mkdirSync(build, { recursive: true });
  for (const name of ['sampleRankWorker', 'sampleRankProtocol', 'insightRanking', 'findSamplesRanking', 'libraryQuery', 'sampleScout']) {
    const source = readFileSync(join(__dirname, `${name}.ts`), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    });
    writeFileSync(join(build, `${name}.js`), outputText);
  }
  // Reports ready, then: hangs on "hang", exits on "crash", replies with a malformed result on
  // "garbage", and otherwise replies with a fixed ranking so the parent side can be checked alone.
  writeFileSync(testWorker, `
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', ({ id, projectId }) => {
      if (projectId === 'hang') { for (;;) {} }
      if (projectId === 'crash') process.exit(3);
      if (projectId === 'garbage') return parentPort.postMessage({ type: 'result', id, result: { status: 'ranked', samples: [{ fileName: 1 }] } });
      parentPort.postMessage({ type: 'result', id, result: { status: 'ranked', samples: [], considered: 0 } });
    });
    parentPort.postMessage({ type: 'ready' });
  `);
  if (!nativeSqliteAvailable) return;
  const db = initDatabaseForTesting(dbPath);
  const insertProject = db.prepare(`INSERT INTO projects (id, project_name, file_path, daw_type, created_at, modified_at) VALUES (?, 'Glass Harbor', '/P/Glass Harbor.als', 'ableton', ?, ?)`);
  insertProject.run(projectId, '2026-01-01', '2026-01-01');
  const insert = db.prepare(`INSERT INTO files (id, project_id, file_path, file_name, file_type, checksum, bpm, key_note, duration, role, created_at, modified_at, local_status)
    VALUES (@id, @project_id, @file_path, @file_name, @file_type, @checksum, @bpm, @key_note, @duration, @role, @stamp, @stamp, @local_status)`);
  db.transaction(() => library(2500).forEach((row, i) => insert.run({ ...row, stamp: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString() })))();
});

afterAll(async () => {
  await Promise.all(pools.map(created => created.close()));
  rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(!nativeSqliteAvailable)('sample ranking on a worker thread', () => {
  it('ranks on the worker exactly as the main thread does, from its own read-only connection', async () => {
    const inline = vi.fn<SampleRankPoolOptions['inline']>(() => ({ status: 'unavailable', reason: 'inline must not run' }));
    const workerPool = pool({ inline });
    const background = await workerPool.rank(projectId, manifest);
    expect(inline).not.toHaveBeenCalled();
    expect(workerPool.stats()).toMatchObject({ mode: 'worker', workersStarted: 1 });
    expect(background).toEqual({ status: 'ranked', ...rankInsightSamples(manifest, projectId, getSampleLibraryFiles()) });
    expect(background.status === 'ranked' && background.samples.length).toBeGreaterThanOrEqual(2);
  });

  it('gives the same ranking, order and evidence as the interactive find_samples tool for the same library', async () => {
    const execute = createAgentCommandExecutor({
      session: () => 'session', project: id => id === projectId ? { name: 'Glass Harbor', source: '/P/Glass Harbor.als' } : null,
      versions: () => [], files: () => [], package: async () => null,
      manifest: async () => manifest, sampleLibrary: () => getSampleLibraryFiles(),
    });
    const interactive = await execute('find_samples', { projectId });
    const background = await pool().rank(projectId, manifest);
    if (interactive.status !== 'verified' || background.status !== 'ranked') throw new Error('both rankings should succeed');
    // find_samples lists every candidate; Sample Insight keeps those with a key or tempo match, in the same order,
    // each with the same evidence text find_samples printed for it.
    const lines = interactive.receipt.evidence;
    expect(background.samples.length).toBeGreaterThanOrEqual(2);
    const factLine = /same key|relative (?:major|minor)|a fifth away|tempo \d+ matches/;
    expect(background.samples.length).toBe(lines.filter(line => factLine.test(line)).length);
    let cursor = 0;
    for (const sample of background.samples) {
      while (cursor < lines.length && !lines[cursor].split(' | ')[0].endsWith(`/${sample.fileName}`)) cursor++;
      expect(cursor).toBeLessThan(lines.length);
      for (const match of sample.matches) expect(lines[cursor]).toContain(describeReason({ ...match, points: 1 }));
      cursor++;
    }
  });

  it('reuses one worker across jobs and stops it after it has been idle', async () => {
    const idlePool = pool({ idleMs: 50 });
    await idlePool.rank(projectId, manifest);
    await idlePool.rank(projectId, manifest);
    expect(idlePool.stats()).toMatchObject({ workersStarted: 1, workersTerminated: 0 });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(idlePool.stats()).toMatchObject({ workersStarted: 1, workersTerminated: 1 });
    expect(await idlePool.rank(projectId, manifest)).toMatchObject({ status: 'ranked' });
    expect(idlePool.stats().workersStarted).toBe(2);
  });

  it('ranks inline, logging once, when the worker cannot open the database', async () => {
    const log = vi.fn();
    const inline = vi.fn<SampleRankPoolOptions['inline']>(() => ({ status: 'ranked', samples: [], considered: 0 }));
    const broken = pool({ log, inline, workerData: () => studioWorkerData(join(folder, 'missing.db'), 100, () => join(NATIVE_SQLITE_PATH, 'package.json')) });
    expect(await broken.rank(projectId, manifest)).toEqual({ status: 'ranked', samples: [], considered: 0 });
    expect(await broken.rank(projectId, manifest)).toMatchObject({ status: 'ranked' });
    expect(inline).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(broken.stats().mode).toBe('inline');
  });
});

describe('sample rank pool', () => {
  const testPool = (options: Partial<SampleRankPoolOptions> = {}) => pool({
    workerPath: testWorker, workerData: () => ({ dbPath: '/unused.db', sqliteModule: '/unused', limit: 1 }), ...options,
  });

  it('cancelling a running job terminates its worker and resolves as cancelled', async () => {
    const hanging = testPool();
    // Warm the worker first: under a loaded test run, an abort during startup has no running worker to terminate.
    await hanging.rank(projectId, manifest);
    const controller = new AbortController();
    const pending = hanging.rank('hang', manifest, { signal: controller.signal });
    // The worker is already ready, so once the job is running the abort always finds a worker to stop.
    await vi.waitFor(() => expect(hanging.stats()).toMatchObject({ running: 1, workersReady: 1 }), { timeout: 5000 });
    controller.abort();
    expect(await pending).toEqual({ status: 'unavailable', reason: RANK_CANCELLED });
    expect(hanging.stats()).toMatchObject({ running: 0, workersTerminated: 1 });
    // The next job starts a fresh worker.
    expect(await hanging.rank(projectId, manifest)).toEqual({ status: 'ranked', samples: [], considered: 0 });
    expect(hanging.stats().workersStarted).toBe(2);
  });

  it('stops a worker that finished starting after its only job was cancelled', async () => {
    const startup = testPool({ idleMs: 100 });
    const controller = new AbortController();
    const pending = startup.rank(projectId, manifest, { signal: controller.signal });
    // Cancelled while the worker is still starting: there is no ready worker to stop yet.
    expect(startup.stats()).toMatchObject({ workersStarted: 1, workersReady: 0 });
    controller.abort();
    expect(await pending).toEqual({ status: 'unavailable', reason: RANK_CANCELLED });
    await vi.waitFor(() => expect(startup.stats().workersReady).toBe(1), { timeout: 5000 });
    // With nothing to run, the idle stop ends it instead of leaving a thread and a DB connection open.
    await vi.waitFor(() => expect(startup.stats().workersTerminated).toBe(1), { timeout: 2000 });
  });

  it('drops a queued job on cancel, and an already aborted signal never queues', async () => {
    const queued = testPool();
    const running = new AbortController();
    const waiting = new AbortController();
    const first = queued.rank('hang', manifest, { signal: running.signal });
    const second = queued.rank(projectId, manifest, { signal: waiting.signal });
    expect(queued.stats().queued).toBe(1);
    waiting.abort();
    expect(await second).toEqual({ status: 'unavailable', reason: RANK_CANCELLED });
    expect(queued.stats().queued).toBe(0);
    running.abort();
    await first;
    const aborted = new AbortController();
    aborted.abort();
    expect(await queued.rank(projectId, manifest, { signal: aborted.signal })).toEqual({ status: 'unavailable', reason: RANK_CANCELLED });
  });

  it('a crash, a malformed reply or a timeout resolves as unavailable and never throws', async () => {
    const results: RankOutcome[] = [];
    results.push(await testPool().rank('crash', manifest));
    results.push(await testPool().rank('garbage', manifest));
    results.push(await testPool({ timeoutMs: 100 }).rank('hang', manifest));
    expect(results.map(result => result.status)).toEqual(['unavailable', 'unavailable', 'unavailable']);
    expect(results[0]).toMatchObject({ reason: expect.stringContaining('stopped unexpectedly') });
    expect(results[1]).toMatchObject({ reason: expect.stringContaining('could not read') });
    expect(results[2]).toMatchObject({ reason: expect.stringContaining('stopped after') });
  });

  it('ranks inline when there is no database file to open, and turns an inline error into unavailable', async () => {
    const inline = vi.fn<SampleRankPoolOptions['inline']>(() => { throw new Error('disk gone'); });
    const noDb = pool({ workerData: () => studioWorkerData(':memory:', 10), inline });
    expect(await noDb.rank(projectId, manifest)).toEqual({ status: 'unavailable', reason: expect.stringContaining('disk gone') });
    // Only that job: the pool does not give up on the worker before the database exists.
    expect(noDb.stats()).toMatchObject({ mode: 'worker', workersStarted: 0 });
  });

  it('close settles queued and running jobs and refuses new ones', async () => {
    const closing = testPool();
    const first = closing.rank('hang', manifest);
    const second = closing.rank(projectId, manifest);
    await vi.waitFor(() => expect(closing.stats().running).toBe(1));
    await closing.close();
    expect((await first).status).toBe('unavailable');
    expect((await second).status).toBe('unavailable');
    expect(await closing.rank(projectId, manifest)).toMatchObject({ status: 'unavailable' });
  });

  it('checks reply shapes and maps packaged paths outside app.asar', () => {
    expect(isRankOutcome({ status: 'ranked', considered: 3, samples: [{ fileName: 'a.wav', role: null, matches: [{ text: 't', provenance: 'observed', source: 's' }] }] })).toBe(true);
    expect(isRankOutcome({ status: 'ranked', considered: 3, samples: [{ fileName: 'a.wav', role: null, matches: [{ text: 't', provenance: 'guessed', source: 's' }] }] })).toBe(false);
    expect(isRankOutcome({ status: 'unavailable' })).toBe(false);
    expect(unpackedPath('/Applications/Wavi.app/Contents/Resources/app.asar/x.js')).toBe('/Applications/Wavi.app/Contents/Resources/app.asar/x.js');
    expect(studioWorkerData(null, 10)).toBeNull();
    expect(studioWorkerData('relative.db', 10)).toBeNull();
  });
});
