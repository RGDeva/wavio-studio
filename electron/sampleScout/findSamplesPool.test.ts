/**
 * Interactive find_samples through the sample rank worker.
 *
 * The parity suite runs the real find_samples tool three ways on the same Studio database:
 *   - legacy: a verbatim copy of the find_samples body as it was before it moved to the worker,
 *     kept here as the oracle so a change to the shared ranking cannot hide by changing both sides;
 *   - inline: today's executor with only sampleLibrary (the main-thread path);
 *   - worker: today's executor with findSamples routed through the real worker.
 * Results must be byte-identical (JSON) across all three. A perturbed worker build must fail it.
 *
 * As in sampleRankPool.test.ts, the worker is transpiled into a temp folder and opens real
 * databases built by db.ts with the Node-ABI better-sqlite3 from electron/test-native.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor, type AgentCommandResult } from '../agentCommands';
import { initDatabaseForTesting } from '../db';
import { buildProjectManifest, type ProjectManifest } from '../projectManifest';
import type { InspectedTrack } from '../projectManifest/inspection';
import { StudioRemoteReceiver } from '../remoteReceiver';
import { NATIVE_SQLITE_PATH, nativeSqliteAvailable } from '../test-helpers/native-sqlite';
import { findSamplesInLibrary, type FindSamplesRequest } from './findSamplesRanking';
import { readSampleLibrary, SAMPLE_LIBRARY_LIMIT, type SqlReader } from './libraryQuery';
import { createSampleRankPool, studioWorkerData, type FindOutcome, type SampleRankPool, type SampleRankPoolOptions } from './sampleRankPool';
import {
  candidateEvidence, DEFAULT_SAMPLE_LIMIT, isLibrarySample, parseSampleRole, scoutSamples, scoutSummary, sessionContextFromManifest,
  type LibraryFile,
} from './sampleScout';

vi.mock('better-sqlite3', async () => {
  const { NATIVE_SQLITE_PATH: modulePath } = await import('../test-helpers/native-sqlite');
  return { default: require(modulePath) };
});

const MODULES = ['sampleRankWorker', 'sampleRankProtocol', 'insightRanking', 'findSamplesRanking', 'libraryQuery', 'sampleScout'];
const folder = mkdtempSync(join(tmpdir(), 'wavi-find-samples-'));
const build = join(folder, 'build');
const workerJs = join(build, 'sampleRankWorker.js');
const testWorker = join(build, 'testWorker.js');
const libraryDb = join(folder, 'library.db');
const emptyDb = join(folder, 'empty.db');
const projectId = 'glass-harbor';
const cloudProjectId = '5b0c4f7e-2d1a-4c3b-9e8f-1a2b3c4d5e6f';
const pools: SampleRankPool[] = [];

const track = (name: string): InspectedTrack => ({ name, kind: 'audio', plugins: [], audioReferences: [], midiClipCount: 0 });
const manifestWith = (facts: { tempoBpm?: number; key?: string }): ProjectManifest => buildProjectManifest({
  dawId: 'ableton', projectName: 'Glass Harbor',
  inspection: { format: 'ableton-als', tracks: [track('Lead Vox'), track('Drums'), track('Audio 3')], limitations: [], ...facts },
  indexedFiles: [], installedPlugins: { bundleNames: [], unreadableFolders: [] }, generatedAt: '2026-12-24T12:00:00.000Z',
});

/** A deterministic library shaped like a producer's folders, the same generator sampleRankPool.test.ts uses. */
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

function seed(dbPath: string, rows: LibraryFile[]) {
  const db = initDatabaseForTesting(dbPath);
  db.prepare(`INSERT INTO projects (id, project_name, file_path, daw_type, created_at, modified_at, cloud_id) VALUES (?, 'Glass Harbor', '/P/Glass Harbor.als', 'ableton', ?, ?, ?)`)
    .run(projectId, '2026-01-01', '2026-01-01', cloudProjectId);
  const insert = db.prepare(`INSERT INTO files (id, project_id, file_path, file_name, file_type, checksum, bpm, key_note, duration, role, created_at, modified_at, local_status)
    VALUES (@id, @project_id, @file_path, @file_name, @file_type, @checksum, @bpm, @key_note, @duration, @role, @stamp, @stamp, @local_status)`);
  db.transaction(() => rows.forEach((row, i) => insert.run({ ...row, stamp: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString() })))();
}

/** Studio's library read on its own connection, so each database is read the way db.ts reads Studio's. */
const readers = new Map<string, SqlReader & { close(): void }>();
function libraryOf(dbPath: string): LibraryFile[] {
  if (!readers.has(dbPath)) {
    const Database = require(NATIVE_SQLITE_PATH) as new (file: string, options: object) => SqlReader & { close(): void };
    readers.set(dbPath, new Database(dbPath, { readonly: true }));
  }
  return readSampleLibrary(readers.get(dbPath)!, SAMPLE_LIBRARY_LIMIT);
}

type ManifestRead = () => Promise<ProjectManifest | { status: 'unavailable'; reason: string }>;
type Deps = { session: () => string | null; manifest?: ManifestRead; sampleLibrary: () => LibraryFile[] };

/**
 * The find_samples body exactly as it stood in agentCommands.ts before this change (40ce9e8),
 * with only `deps`, `project`, `session` and `receipt` lifted into parameters. Do not refactor:
 * it is the oracle the worker path is compared against.
 */
async function legacyFindSamples(deps: Deps, args: Record<string, unknown>): Promise<AgentCommandResult> {
  const tool = 'find_samples' as const;
  const session = deps.session();
  if (!session) return { status: 'denied', reason: 'Sign in to Wavi Studio first.' };
  const project = { name: 'Glass Harbor' };
  const receipt = (summary: string, evidence: string[]): AgentCommandResult => ({ status: 'verified', receipt: { tool, projectId, summary, evidence } });
  const requested = typeof args.role === 'string' ? parseSampleRole(args.role) : undefined;
  if (requested === null) {
    return { status: 'not_found', reason: `Wavi does not know the sample role “${args.role}”. Try kick, snare, clap, hat, perc, 808, bass, vocal, chop, pad, fx, loop or one-shot.` };
  }
  const library = deps.sampleLibrary();
  const projectFiles = library.filter(file => file.project_id === projectId);
  if (!library.some(file => file.project_id !== projectId && isLibrarySample(file))) {
    return { status: 'unavailable', reason: 'Studio has not indexed any audio outside this project yet. Add a sample folder to Studio’s watched folders first.' };
  }
  const manifest = deps.manifest ? await deps.manifest() : { status: 'unavailable' as const, reason: 'Project inspection is unavailable.' };
  if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
  const context = sessionContextFromManifest('schema' in manifest ? manifest : { reason: manifest.reason }, projectId, projectFiles, requested);
  const limit = typeof args.limit === 'string' ? Number(args.limit) : DEFAULT_SAMPLE_LIMIT;
  const result = scoutSamples(context, library, limit);
  const summary = scoutSummary(project.name, context, result);
  if (!result.candidates.length) return { status: 'not_found', reason: summary };
  return receipt(summary, result.candidates.map(candidateEvidence));
}

const executor = (deps: Deps & { findSamples?: (request: FindSamplesRequest) => Promise<FindOutcome> }) => createAgentCommandExecutor({
  session: deps.session, project: id => id === projectId ? { name: 'Glass Harbor', source: '/P/Glass Harbor.als' } : null,
  versions: () => [], files: () => [], package: async () => null,
  ...(deps.manifest ? { manifest: (async () => deps.manifest!()) } : {}),
  sampleLibrary: deps.sampleLibrary, ...(deps.findSamples ? { findSamples: deps.findSamples } : {}),
});

const pool = (dbPath: string, options: Partial<SampleRankPoolOptions> = {}) => {
  const created = createSampleRankPool({
    workerData: () => studioWorkerData(dbPath, SAMPLE_LIBRARY_LIMIT, () => join(NATIVE_SQLITE_PATH, 'package.json')),
    inline: () => ({ status: 'unavailable', reason: 'background ranking is not under test here' }),
    inlineFind: request => findSamplesInLibrary(request, libraryOf(dbPath)),
    workerPath: workerJs, log: () => undefined, ...options,
  });
  pools.push(created);
  return created;
};

type Fixture = { name: string; db: string; args: Record<string, unknown>; manifest?: ManifestRead };
const am140 = manifestWith({ tempoBpm: 140, key: 'Am' });
const FIXTURES: Fixture[] = [
  { name: 'role given', db: libraryDb, args: { projectId, role: 'kick' }, manifest: async () => am140 },
  { name: 'role given, plural and spaced, canonicalised', db: libraryDb, args: { projectId, role: 'Vocal Chops' }, manifest: async () => am140 },
  { name: 'role given with a limit', db: libraryDb, args: { projectId, role: 'loops', limit: '3' }, manifest: async () => am140 },
  { name: 'role with nothing that fits', db: libraryDb, args: { projectId, role: 'clap' }, manifest: async () => am140 },
  { name: 'no role', db: libraryDb, args: { projectId }, manifest: async () => am140 },
  { name: 'unknown role', db: libraryDb, args: { projectId, role: 'plugin' }, manifest: async () => am140 },
  { name: 'no tempo and no key', db: libraryDb, args: { projectId }, manifest: async () => manifestWith({}) },
  { name: 'key only', db: libraryDb, args: { projectId, role: 'loop' }, manifest: async () => manifestWith({ key: 'Am' }) },
  { name: 'tempo only', db: libraryDb, args: { projectId }, manifest: async () => manifestWith({ tempoBpm: 92 }) },
  { name: 'project unreadable', db: libraryDb, args: { projectId, role: 'kick' }, manifest: async () => ({ status: 'unavailable', reason: 'The project file is not on disk.' }) },
  { name: 'no manifest reader', db: libraryDb, args: { projectId } },
  { name: 'empty library', db: emptyDb, args: { projectId }, manifest: async () => am140 },
  { name: 'empty library, role given', db: emptyDb, args: { projectId, role: 'kick' }, manifest: async () => am140 },
];

/** Every fixture through legacy, inline and the given pool; returns the names whose JSON differs. */
async function parityMismatches(poolFor: (dbPath: string) => SampleRankPool): Promise<string[]> {
  const mismatches: string[] = [];
  for (const fixture of FIXTURES) {
    const deps: Deps = { session: () => 'session', manifest: fixture.manifest, sampleLibrary: () => libraryOf(fixture.db) };
    const legacy = JSON.stringify(await legacyFindSamples(deps, fixture.args));
    const inline = JSON.stringify(await executor(deps)('find_samples', fixture.args));
    const viaWorker = JSON.stringify(await executor({ ...deps, findSamples: request => poolFor(fixture.db).find(request) })('find_samples', fixture.args));
    if (inline !== legacy) mismatches.push(`${fixture.name} (inline)`);
    if (viaWorker !== legacy) mismatches.push(`${fixture.name} (worker)`);
  }
  return mismatches;
}

/** The real worker, built with one source edit, to show the parity suite notices a wrong answer. */
function perturbedWorker(name: string, edit: (source: string) => string): string {
  const out = join(folder, name);
  mkdirSync(out, { recursive: true });
  for (const module of MODULES) {
    const source = readFileSync(join(__dirname, `${module}.ts`), 'utf8');
    const edited = module === 'findSamplesRanking' ? edit(source) : source;
    if (module === 'findSamplesRanking' && edited === source) throw new Error(`the ${name} edit did not apply`);
    writeFileSync(join(out, `${module}.js`), ts.transpileModule(edited, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    }).outputText);
  }
  return join(out, 'sampleRankWorker.js');
}

beforeAll(() => {
  mkdirSync(build, { recursive: true });
  for (const name of MODULES) {
    const source = readFileSync(join(__dirname, `${name}.ts`), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    });
    writeFileSync(join(build, `${name}.js`), outputText);
  }
  // Reports ready, then by project id: "slow" answers after 150 ms, "hang" never answers, "crash"
  // exits, "garbage" sends a malformed result, "unreadable" sends unavailable. Otherwise it answers
  // a find with summary "worker" and a background job with an empty ranking.
  writeFileSync(testWorker, `
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', message => {
      const { id, type } = message;
      const projectId = type === 'find' ? message.request.projectId : message.projectId;
      if (projectId === 'hang') { for (;;) {} }
      if (projectId === 'crash') process.exit(3);
      if (projectId === 'slow') { const until = Date.now() + 150; while (Date.now() < until) {} }
      if (projectId === 'garbage') return parentPort.postMessage({ type: 'result', id, result: { status: 'scouted', summary: 1 } });
      if (projectId === 'unreadable') return parentPort.postMessage({ type: 'result', id, result: { status: 'unavailable', reason: 'disk I/O error' } });
      parentPort.postMessage({ type: 'result', id, result: type === 'find'
        ? { status: 'scouted', summary: 'worker ' + projectId, evidence: [] }
        : { status: 'ranked', samples: [], considered: 0 } });
    });
    parentPort.postMessage({ type: 'ready' });
  `);
  if (!nativeSqliteAvailable) return;
  // Built last so db.ts's own connection (getProjects, for the phone path) is the library database.
  seed(emptyDb, library(400).filter(row => row.project_id === projectId));
  seed(libraryDb, library(2500));
});

afterAll(async () => {
  await Promise.all(pools.map(created => created.close()));
  for (const reader of readers.values()) reader.close();
  rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(!nativeSqliteAvailable)('find_samples on the sample rank worker', () => {
  it('returns byte-identical results to the main-thread path and the pre-worker code for every fixture', async () => {
    const inlineFind = vi.fn<NonNullable<SampleRankPoolOptions['inlineFind']>>();
    const byDb = new Map<string, SampleRankPool>();
    const poolFor = (dbPath: string) => byDb.get(dbPath) ?? byDb.set(dbPath, pool(dbPath, { inlineFind })).get(dbPath)!;
    expect(await parityMismatches(poolFor)).toEqual([]);
    // Every answer came from the worker, not the fallback.
    expect(inlineFind).not.toHaveBeenCalled();
    expect([...byDb.values()].map(created => created.stats().mode)).toEqual(['worker', 'worker']);

    // The fixtures cover what they claim: receipts with observed and inferred evidence, refusals and not_found.
    const run = (fixture: Fixture) => executor({ session: () => 'session', manifest: fixture.manifest, sampleLibrary: () => libraryOf(fixture.db), findSamples: request => poolFor(fixture.db).find(request) })('find_samples', fixture.args);
    const results = Object.fromEntries(await Promise.all(FIXTURES.map(async fixture => [fixture.name, await run(fixture)] as const)));
    expect(results['role given']).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('kick samples') } });
    const evidence = JSON.stringify(results['role given']);
    expect(evidence).toContain('observed');
    expect(JSON.stringify(results['no role'])).toContain('inferred');
    expect(results['role given, plural and spaced, canonicalised']).toMatchObject({ receipt: { summary: expect.stringContaining('vocal chop') } });
    expect(results['unknown role']).toMatchObject({ status: 'not_found', reason: expect.stringContaining('does not know the sample role “plugin”') });
    expect(results['tempo only']).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('tempo 92 BPM') } });
    expect(JSON.stringify(results['no tempo and no key'])).not.toMatch(/tempo \d+ BPM|key \w+, /);
    expect(results['empty library']).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('has not indexed any audio outside this project') });
    expect((results['role given with a limit'] as { receipt: { evidence: string[] } }).receipt.evidence).toHaveLength(3);
  });

  it('fails the parity suite when the worker answer is perturbed', async () => {
    const perturbations: Array<[string, (source: string) => string]> = [
      ['reversed', source => source.replace('evidence: result.candidates.map(candidateEvidence)', 'evidence: result.candidates.map(candidateEvidence).reverse()')],
      ['provenance', source => source.replace('evidence: result.candidates.map(candidateEvidence)', "evidence: result.candidates.map(candidateEvidence).map(line => line.replace('observed', 'inferred'))")],
      ['summary', source => source.replace('summary: scoutSummary(request.projectName, context, result)', "summary: scoutSummary(request.projectName, context, result) + ' '")],
    ];
    for (const [name, edit] of perturbations) {
      const workerPath = perturbedWorker(name, edit);
      const byDb = new Map<string, SampleRankPool>();
      const poolFor = (dbPath: string) => byDb.get(dbPath) ?? byDb.set(dbPath, pool(dbPath, { workerPath })).get(dbPath)!;
      const mismatches = await parityMismatches(poolFor);
      expect(mismatches.length, name).toBeGreaterThan(0);
      // Only the worker side differs; the main-thread path still matches the oracle.
      expect(mismatches.every(entry => entry.endsWith('(worker)')), name).toBe(true);
    }
  });

  it('runs find on the main thread, logging once, when the worker cannot open the database', async () => {
    const log = vi.fn();
    const inlineFind = vi.fn((request: FindSamplesRequest) => findSamplesInLibrary(request, libraryOf(libraryDb)));
    const broken = pool(libraryDb, { log, inlineFind, workerData: () => studioWorkerData(join(folder, 'missing.db'), 100, () => join(NATIVE_SQLITE_PATH, 'package.json')) });
    const deps: Deps = { session: () => 'session', manifest: async () => am140, sampleLibrary: () => libraryOf(libraryDb) };
    const viaPool = executor({ ...deps, findSamples: request => broken.find(request) });
    expect(await viaPool('find_samples', { projectId, role: 'kick' })).toEqual(await legacyFindSamples(deps, { projectId, role: 'kick' }));
    expect(await viaPool('find_samples', { projectId })).toEqual(await legacyFindSamples(deps, { projectId }));
    expect(inlineFind).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(broken.stats().mode).toBe('inline');
  });

  it('denies a result when the Studio session changes while the worker ranks, and refuses an empty library first', async () => {
    let session = 'session';
    const viaWorker = pool(libraryDb);
    const switching = executor({
      session: () => session, manifest: async () => am140, sampleLibrary: () => libraryOf(libraryDb),
      findSamples: request => { const pending = viaWorker.find(request); session = 'other'; return pending; },
    });
    expect(await switching('find_samples', { projectId })).toEqual({ status: 'denied', reason: 'The Studio session changed.' });
    session = 'session';
    const empty = pool(emptyDb);
    const emptySwitching = executor({
      session: () => session, manifest: async () => am140, sampleLibrary: () => libraryOf(emptyDb),
      findSamples: request => { const pending = empty.find(request); session = 'other'; return pending; },
    });
    // As before: with nothing indexed outside the project, the answer is the empty-library refusal.
    expect(await emptySwitching('find_samples', { projectId })).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('has not indexed any audio') });
  });

  it('gives the phone the same find_samples receipt through the worker as through the main thread', async () => {
    const deps: Deps = { session: () => 'session', manifest: async () => am140, sampleLibrary: () => libraryOf(libraryDb) };
    const viaWorker = pool(libraryDb);
    const workerFind = vi.spyOn(viaWorker, 'find');
    const phone = async (agentCommand: ReturnType<typeof executor>, fields: Record<string, unknown>) => {
      let device = '';
      const command = { id: 'cmd', session_id: 'pair', status: 'queued', action_type: 'agent_command', payload: { tool: 'find_samples', projectId: cloudProjectId, fields } };
      const acks: Array<{ status: string; receipt?: unknown }> = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body);
        if (body.action === 'poll-commands') { device = body.desktopDeviceId; return Response.json({ commands: [command] }); }
        if (body.action === 'list-sessions') return Response.json({ sessions: [{
          id: 'pair', status: 'active', revoked_at: null, desktop_device_id: device,
          expires_at: new Date(Date.now() + 60000).toISOString(), scopes: ['assistant:read'],
        }] });
        acks.push(body);
        return Response.json({ command: { ...command, status: body.status } });
      }));
      try {
        const receiver = new StudioRemoteReceiver({
          getToken: () => 'test', generation: () => 1, getServerUrl: () => 'https://example.org', navigate: vi.fn(), agentCommand,
        });
        await receiver.pollAndExecute();
      } finally {
        vi.unstubAllGlobals();
      }
      return acks;
    };
    for (const fields of [{ role: 'kick' }, {}, { role: 'plugin' }]) {
      const inline = await phone(executor(deps), fields);
      const worker = await phone(executor({ ...deps, findSamples: request => viaWorker.find(request) }), fields);
      expect(worker.map(ack => ack.status)).toEqual(['running', 'completed']);
      expect(JSON.stringify(worker)).toBe(JSON.stringify(inline));
      // And it is the receipt the pre-worker code produced, as the phone receives it.
      expect(JSON.stringify(worker[1].receipt)).toBe(JSON.stringify(await legacyFindSamples(deps, { projectId, ...fields })));
    }
    // The two requests with a known role went through the worker; the unknown role was refused first.
    expect(workerFind).toHaveBeenCalledTimes(2);
  });
});

describe('interactive find on the sample rank pool', () => {
  const request = (id: string): FindSamplesRequest => ({ projectId: id, projectName: 'Glass Harbor', manifest: { reason: 'n/a' }, limit: 8 });
  const inlineAnswer: FindOutcome = { status: 'scouted', summary: 'inline', evidence: ['main thread'] };
  const testPool = (options: Partial<SampleRankPoolOptions> = {}) => pool('/unused.db', {
    workerPath: testWorker, workerData: () => ({ dbPath: '/unused.db', sqliteModule: '/unused', limit: 1 }),
    inlineFind: () => inlineAnswer, ...options,
  });
  const manifest = manifestWith({ tempoBpm: 140, key: 'Am' });

  it('runs ahead of queued background jobs, behind earlier interactive ones, and lets a running job finish', async () => {
    const shared = testPool();
    const order: string[] = [];
    const note = <T,>(label: string, pending: Promise<T>) => pending.then(result => { order.push(label); return result; });
    const running = note('background running', shared.rank('slow', manifest));
    await vi.waitFor(() => expect(shared.stats().running).toBe(1));
    const queuedFirst = note('background queued 1', shared.rank('glass-harbor', manifest));
    const queuedSecond = note('background queued 2', shared.rank('glass-harbor', manifest));
    const findFirst = note('find 1', shared.find(request('a')));
    const findSecond = note('find 2', shared.find(request('b')));
    expect(shared.stats().queued).toBe(4);
    const [, , , first, second] = await Promise.all([running, queuedFirst, queuedSecond, findFirst, findSecond]);
    expect(order).toEqual(['background running', 'find 1', 'find 2', 'background queued 1', 'background queued 2']);
    expect(first).toEqual({ status: 'scouted', summary: 'worker a', evidence: [] });
    expect(second).toEqual({ status: 'scouted', summary: 'worker b', evidence: [] });
    // One worker served everything; nothing was cancelled to make room.
    expect(shared.stats()).toMatchObject({ workersStarted: 1, workersTerminated: 0 });
  });

  it('falls back inline on timeout, logging once, and terminates the wedged worker', async () => {
    const log = vi.fn();
    const inlineFind = vi.fn(() => inlineAnswer);
    const hanging = testPool({ log, inlineFind, interactiveTimeoutMs: 1_000 });
    // Warm, so the timeout below lands on a running worker rather than on its startup.
    expect(await hanging.find(request('ok'))).toEqual({ status: 'scouted', summary: 'worker ok', evidence: [] });
    expect(await hanging.find(request('hang'))).toEqual(inlineAnswer);
    expect(hanging.stats()).toMatchObject({ running: 0, workersTerminated: 1 });
    expect(await hanging.find(request('hang'))).toEqual(inlineAnswer);
    expect(inlineFind).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('find_samples ran on the main thread');
    // The worker is still tried first afterwards.
    expect(await hanging.find(request('ok'))).toEqual({ status: 'scouted', summary: 'worker ok', evidence: [] });
  });

  it('keeps the one-time stall log for a real stall when the worker first answered unavailable', async () => {
    const log = vi.fn();
    const inlineFind = vi.fn(() => inlineAnswer);
    const answering = testPool({ log, inlineFind, interactiveTimeoutMs: 1_000 });
    // The worker answered: it could not read for this request. Studio retries inline, quietly.
    expect(await answering.find(request('unreadable'))).toEqual(inlineAnswer);
    expect(log).not.toHaveBeenCalled();
    // A later real stall is still logged.
    expect(await answering.find(request('hang'))).toEqual(inlineAnswer);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('did not answer');
  });

  it('counts the interactive timeout from the request, so a wedged background job cannot hold it', async () => {
    const inlineFind = vi.fn(() => inlineAnswer);
    const blocked = testPool({ inlineFind, interactiveTimeoutMs: 100, timeoutMs: 10_000 });
    const background = blocked.rank('hang', manifest);
    await vi.waitFor(() => expect(blocked.stats().running).toBe(1));
    const started = Date.now();
    expect(await blocked.find(request('a'))).toEqual(inlineAnswer);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The background job is still running and is not given the find's answer; close settles it.
    expect(blocked.stats()).toMatchObject({ running: 1, queued: 0 });
    await blocked.close();
    expect(await background).toMatchObject({ status: 'unavailable' });
  });

  it('falls back inline on a crash, a malformed reply or a worker that could not read, while background jobs send nothing', async () => {
    const inlineFind = vi.fn(() => inlineAnswer);
    for (const id of ['crash', 'garbage', 'unreadable']) {
      expect(await testPool({ inlineFind }).find(request(id))).toEqual(inlineAnswer);
    }
    expect(inlineFind).toHaveBeenCalledTimes(3);
    expect(await testPool({ timeoutMs: 100 }).rank('hang', manifest)).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('stopped after') });
    expect(await testPool().rank('crash', manifest)).toMatchObject({ status: 'unavailable' });
    expect(await testPool().rank('garbage', manifest)).toMatchObject({ status: 'unavailable' });
  });

  it('settles a pending find on close and refuses new ones', async () => {
    const closing = testPool();
    const running = closing.find(request('hang'));
    const queued = closing.find(request('a'));
    await vi.waitFor(() => expect(closing.stats().running).toBe(1));
    await closing.close();
    expect(await running).toEqual({ status: 'unavailable', reason: 'Studio is shutting down.' });
    expect(await queued).toEqual({ status: 'unavailable', reason: 'Studio is shutting down.' });
    expect(await closing.find(request('a'))).toEqual({ status: 'unavailable', reason: 'Studio is shutting down.' });
  });
});
