/**
 * Stem Insight: when a producer exports stems into a project, run Stem Check on that folder in
 * the background so the composer can say what an engineer would trip over before anyone asks.
 *
 * A stem export writes many files over several seconds, so this waits until the folder has been
 * quiet for STEM_SETTLE_MS after the last watcher event for it (each new event restarts the wait),
 * then checks the folder once. Read-only and local: it lists the folder the watcher reported
 * inside an indexed project, Stem Check then opens only that project's indexed rows, and nothing
 * is written or sent over the network. It sends nothing when the check could not run; every
 * count it sends came out of Stem Check for this exact folder content.
 *
 * Timers, the folder listing, project lookup and analyser are injected so the settle, dedupe and
 * priority rules can be tested without a watcher or a worker.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AnalysisResult } from './analysisProtocol';
import { deliveryHeadline } from './delivery';
import type { MixFileRow } from './mixCheck';
import { checkStems, isStemFolderName, notStemReason } from './stemPack';

/** Quiet time after the last file event before a folder counts as exported. */
export const STEM_SETTLE_MS = 4000;
/** A single stem is not a set; Stem Check compares stems against each other. */
export const MIN_STEMS = 2;
const AUDIO = /\.(wav|wave|aiff?|aifc|flac|mp3|m4a|aac|ogg|opus)$/i;
// Enough for a long session of exports without growing forever.
const MAX_REMEMBERED = 500;

export interface StemInsightEvent {
  type: 'stem_insight';
  projectId: string;
  /** The folder as Stem Check names it (relative to the project), and what "Details?" asks for. */
  folder: string;
  folderPath: string;
  /** Short hash of the folder content this check covered, so a re-export gets its own hint. */
  key: string;
  headline: string;
  files: number;
  checks: number;
  /** Headline fragments of the failing and warning checks, e.g. "clipping (Drums.wav, 3 runs)". */
  fails: string[];
  warnings: string[];
  unknown: number;
  measuredAt: string;
}

export type FolderEntry = { name: string; size: number; mtimeMs: number };

export interface StemInsightDeps {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** Audio-looking regular files directly in the folder; defaults to reading the disk. */
  listFolder?: (dir: string) => Promise<FolderEntry[] | null>;
  /** The indexed project, or null when it left the library. root is the folder holding the project file. */
  project: (projectId: string) => { name: string; root?: string } | null;
  projectFiles: (projectId: string) => MixFileRow[];
  /** Called with priority 'background' so the shared pool runs a producer's own checks first. */
  analyze: (filePath: string, options: { priority: 'background' }) => Promise<AnalysisResult>;
  send: (event: StemInsightEvent) => void;
  log?: (message: string) => void;
}

type Candidate = { projectId: string; dir: string };

/** A watcher event worth waiting on: an audio file landing in a stem-like folder of a known project. */
export function stemCandidate(event: unknown): Candidate | null {
  if (!event || typeof event !== 'object') return null;
  const raw = event as Record<string, unknown>;
  // Files in Stems/Exports/Bounces arrive as bounce_detected; other stem-named folders ("Stems 2") as dependency_found.
  if (raw.type !== 'bounce_detected' && raw.type !== 'dependency_found') return null;
  if (typeof raw.filePath !== 'string' || !raw.filePath || typeof raw.projectId !== 'string' || !raw.projectId) return null;
  if (!AUDIO.test(raw.filePath)) return null;
  const dir = path.dirname(raw.filePath);
  if (!isStemFolderName(path.basename(dir))) return null;
  return { projectId: raw.projectId, dir };
}

/** Audio-looking regular files directly in a folder, or null when it cannot be read. Shared with Take Insight. */
export async function readFolder(dir: string): Promise<FolderEntry[] | null> {
  try {
    const names = await fs.promises.readdir(dir);
    const entries: FolderEntry[] = [];
    for (const name of names) {
      if (!AUDIO.test(name) || name.startsWith('.')) continue;
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (stat?.isFile()) entries.push({ name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
    }
    return entries;
  } catch { return null; }
}

/** Sorted names, sizes and mtimes: the same export seen twice gives the same signature. */
export function folderSignature(entries: FolderEntry[]): string {
  return entries.map(entry => `${entry.name}\u0000${entry.size}\u0000${entry.mtimeMs}`).sort().join('\n');
}

export interface StemInsight {
  /** Feed every watcher event; only audio landing in a stem-like folder starts the settle wait. Never throws. */
  handle: (event: unknown) => void;
  /** Resolves once every settled folder has been checked. For tests and shutdown. */
  idle: () => Promise<void>;
  /** Cancels waits and forgets what was checked, for an account switch. */
  reset: () => void;
}

export function createStemInsight(deps: StemInsightDeps): StemInsight {
  const log = deps.log ?? (() => undefined);
  const listFolder = deps.listFolder ?? readFolder;
  const waiting = new Map<string, { timer: unknown; projectId: string }>();
  const seen = new Set<string>();
  let generation = 0;
  // One folder at a time, like Bounce Insight: the pool queues background jobs behind user
  // checks but cannot pre-empt a running one, so a producer waits at most one measurement.
  let chain: Promise<void> = Promise.resolve();

  const remember = (key: string) => {
    seen.add(key);
    if (seen.size > MAX_REMEMBERED) seen.delete(seen.values().next().value as string);
  };

  async function check(candidate: Candidate, started: number): Promise<void> {
    const entries = await listFolder(candidate.dir);
    if (!entries || started !== generation) return;
    // Mixes and masters sharing an export folder ("Bounces/Song Mix v3.wav") are not stems.
    const stems = entries.filter(entry => !notStemReason({ id: '', file_path: path.join(candidate.dir, entry.name), file_name: entry.name, role: null }));
    if (stems.length < MIN_STEMS) return;
    const signature = folderSignature(stems);
    const seenKey = `${candidate.projectId}\u0000${candidate.dir}\u0000${signature}`;
    if (seen.has(seenKey)) return;
    const project = deps.project(candidate.projectId);
    if (!project) return;
    // Named the way Stem Check names folders, so "Details?" asks for exactly this one.
    const relative = project.root ? path.relative(project.root, candidate.dir) : '';
    const folder = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : path.basename(candidate.dir);
    const result = await checkStems(
      { projectFiles: deps.projectFiles, analyze: filePath => deps.analyze(filePath, { priority: 'background' }) },
      { id: candidate.projectId, name: project.name, root: project.root },
      { folder },
    );
    if (started !== generation) return;
    if ('status' in result) {
      // Not indexed yet, ambiguous or gone: say nothing rather than guess.
      log(`[stem-insight] not checked: ${folder}: ${result.reason}`);
      return;
    }
    if (result.stems.length < MIN_STEMS) return;
    // Remembered only once a hint is sent, so a folder that was not indexed yet is tried again
    // on its next file event instead of staying silent for the rest of the session.
    remember(seenKey);
    const { checks } = result;
    deps.send({
      type: 'stem_insight',
      projectId: candidate.projectId,
      folder: result.folder,
      folderPath: candidate.dir,
      key: crypto.createHash('sha1').update(signature).digest('hex').slice(0, 12),
      headline: deliveryHeadline(checks),
      files: result.stems.length,
      checks: checks.length,
      fails: checks.filter(item => item.status === 'fail').map(item => item.short),
      warnings: checks.filter(item => item.status === 'warn').map(item => item.short),
      unknown: checks.filter(item => item.status === 'unknown').length,
      measuredAt: new Date(deps.now()).toISOString(),
    });
  }

  function settle(dir: string) {
    const entry = waiting.get(dir);
    if (!entry) return;
    waiting.delete(dir);
    const started = generation;
    const candidate = { projectId: entry.projectId, dir };
    chain = chain.then(() => check(candidate, started)).catch(error => {
      log(`[stem-insight] failed: ${dir}: ${(error as Error)?.message ?? error}`);
    });
  }

  return {
    handle(event) {
      const candidate = stemCandidate(event);
      if (!candidate) return;
      const previous = waiting.get(candidate.dir);
      if (previous) deps.clearTimer(previous.timer);
      const timer = deps.setTimer(() => settle(candidate.dir), STEM_SETTLE_MS);
      waiting.set(candidate.dir, { timer, projectId: candidate.projectId });
    },
    idle: () => chain,
    reset() {
      generation++;
      for (const entry of waiting.values()) deps.clearTimer(entry.timer);
      waiting.clear();
      seen.clear();
    },
  };
}
