/**
 * Take Insight: while a producer is tracking, measure each new take in the background and say
 * so in the composer only when Take Review would flag it (clipped, too quiet, very short,
 * inconsistent level). Clean takes send nothing, so a good session stays quiet.
 *
 * What counts as a take is Take Review's own rule (asTake on the indexed row), and the flags
 * and their labels are Take Review's own (takeFlags, flagInconsistentLevels, FLAG_LABEL), so a
 * hint never says anything "Details?" (review_takes) would not. It measures level, clipping and
 * length, never the performance. Noisy is left out on purpose: a noise floor mid-session is often
 * the room or a headphone bleed the producer already knows about, and the four flags above are
 * the ones worth interrupting a take for.
 *
 * A recording in progress keeps growing, so a file is measured only once its size was the same
 * at two looks TAKE_SETTLE_MS apart (the first look starts TAKE_SETTLE_MS after the last watcher
 * event for that folder). Only files modified since this pass started (Studio start, or the
 * last sign out or account switch) count as new: the watcher's start-up scan reports every take
 * already on disk, and those belong to review_takes, not to a mid-session hint.
 *
 * Read-only and local: it lists only the folder the watcher reported inside an indexed project,
 * measures only rows Studio indexed for that project, writes nothing and sends nothing over the
 * network. Timers, the folder listing, the index and the analyser are injected so the settle,
 * dedupe and rate rules can be tested without a watcher or a worker.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import type { AnalysisResult } from '../mixCheck/analysisProtocol';
import type { MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import { readFolder, type FolderEntry } from '../mixCheck/stemInsight';
import {
  FLAG_LABEL, FLAG_ORDER, MAX_TAKES_PER_REQUEST, MEASURABLE, asTake, flagInconsistentLevels, takeFlags, takeName,
  type MeasuredTake, type TakeCandidate, type TakeFlag,
} from './takeReview';

/** Quiet time after the last file event, and the gap between the two size looks. */
export const TAKE_SETTLE_MS = 4000;
/** At most one hint per source in this window; later problems wait and go out together. */
export const TAKE_RATE_MS = 60_000;
/** A take still growing after this many looks (about an hour) waits for its next file event. */
export const MAX_SETTLE_LOOKS = 900;
/** The watcher reports a file before its index row lands; look again this many times. */
export const MAX_INDEX_TRIES = 5;
/** HFS+ and some network drives keep whole-second mtimes, so a take written just before the start still counts. */
const MTIME_GRACE_MS = 1000;
/** The Take Review flags worth a mid-session hint, in Take Review's order. */
export const TAKE_INSIGHT_FLAGS: ReadonlySet<TakeFlag> = new Set(['clipped', 'too_quiet', 'very_short', 'inconsistent_level']);
const AUDIO = /\.(wav|wave|aiff?|aifc|flac|mp3|m4a|aac|ogg|opus)$/i;
// Enough for a long session without growing forever.
const MAX_REMEMBERED = 2000;
const MAX_SOURCES = 100;

export interface TakeInsightEvent {
  type: 'take_insight';
  projectId: string;
  /** Take Review's source group, e.g. "Lead Vox". */
  source: string;
  /** Short hash of the takes this hint covers, so a new problem gets its own hint id. */
  key: string;
  /** Takes as Take Review names them (file name without extension), each with Take Review's labels. */
  takes: Array<{ name: string; problems: string[] }>;
  measuredAt: string;
}

export interface TakeInsightDeps {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** Audio-looking regular files directly in the folder; defaults to reading the disk. */
  listFolder?: (dir: string) => Promise<FolderEntry[] | null>;
  /** Indexed files of one project. */
  projectFiles: (projectId: string) => MixFileRow[];
  /** Called with priority 'background' so the shared pool runs a producer's own checks first. */
  analyze: (filePath: string, options: { priority: 'background' }) => Promise<AnalysisResult>;
  send: (event: TakeInsightEvent) => void;
  log?: (message: string) => void;
}

type Candidate = { projectId: string; dir: string };

/** A watcher event worth looking at: an audio file landing inside a known project. */
export function takeCandidate(event: unknown): Candidate | null {
  if (!event || typeof event !== 'object') return null;
  const raw = event as Record<string, unknown>;
  // Recordings arrive as dependency_found; a take bounced into an export folder as bounce_detected.
  if (raw.type !== 'dependency_found' && raw.type !== 'bounce_detected') return null;
  if (typeof raw.filePath !== 'string' || !raw.filePath || typeof raw.projectId !== 'string' || !raw.projectId) return null;
  if (!AUDIO.test(raw.filePath)) return null;
  return { projectId: raw.projectId, dir: path.dirname(raw.filePath) };
}

export interface TakeInsight {
  /** Feed every watcher event; only audio inside a known project starts the settle wait. Never throws. */
  handle: (event: unknown) => void;
  /** Resolves once every settled folder has been looked at. For tests and shutdown. */
  idle: () => Promise<void>;
  /** Cancels waits and held hints and forgets what was measured, for sign out and account switch. */
  reset: () => void;
}

type Watch = { projectId: string; timer: unknown | null; sizes: Map<string, number>; looks: number; indexTries: number };
type Problem = { key: string; name: string; flags: TakeFlag[] };
type Held = { projectId: string; source: string; takes: Problem[]; timer: unknown };

const remember = (set: Set<string>, key: string) => {
  set.add(key);
  if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value as string);
};

export function createTakeInsight(deps: TakeInsightDeps): TakeInsight {
  const log = deps.log ?? (() => undefined);
  const listFolder = deps.listFolder ?? readFolder;
  const waiting = new Map<string, Watch>();
  /** Files looked at (measured, failed, or not a take), by path, size and mtime: never measured twice. */
  const done = new Set<string>();
  /** Takes already named in a hint, same key: never reported twice. An overwritten take is a new take. */
  const reported = new Set<string>();
  /** Takes measured this run per project and source, so inconsistent level has a group to compare against. */
  const history = new Map<string, Array<{ take: TakeCandidate; analysis: MixAnalysis }>>();
  const lastSent = new Map<string, number>();
  const held = new Map<string, Held>();
  let floor = deps.now();
  /**
   * Files the watcher found by scanning a folder's existing contents (Studio start, or a folder
   * added mid-session), not by a live write. They were recorded before Studio was watching and
   * belong to review_takes. A later live event for the same path (a take recorded over it) makes
   * it new again. Not cleared on reset: the scan does not run again after a sign-in or account
   * switch, and `floor` already moves the cutoff.
   */
  const preexisting = new Set<string>();
  /** Files that had a live watcher event this run; a later scan of the same file does not hide them. */
  const live = new Set<string>();
  let generation = 0;
  // One folder at a time, like Stem Insight: the pool queues background jobs behind user checks
  // but cannot pre-empt a running one, so a producer waits at most one take measurement.
  let chain: Promise<void> = Promise.resolve();

  const fileKey = (projectId: string, filePath: string, entry: FolderEntry) => `${projectId}\u0000${filePath}\u0000${entry.size}\u0000${entry.mtimeMs}`;

  function send(projectId: string, source: string, takes: Problem[]) {
    const rateKey = `${projectId}\u0000${source.toLowerCase()}`;
    for (const take of takes) remember(reported, take.key);
    lastSent.set(rateKey, deps.now());
    deps.send({
      type: 'take_insight',
      projectId,
      source,
      key: crypto.createHash('sha1').update(takes.map(take => take.key).sort().join('\n')).digest('hex').slice(0, 12),
      takes: takes.map(take => ({ name: take.name, problems: take.flags.map(flag => FLAG_LABEL[flag]) })),
      measuredAt: new Date(deps.now()).toISOString(),
    });
  }

  /** Sends now, or holds the takes until the source's minute is up so a run of bad takes is one hint. */
  function offer(projectId: string, source: string, problems: Problem[]) {
    const fresh = problems.filter(take => !reported.has(take.key));
    if (!fresh.length) return;
    const rateKey = `${projectId}\u0000${source.toLowerCase()}`;
    const waitingHint = held.get(rateKey);
    if (waitingHint) {
      for (const take of fresh) if (!waitingHint.takes.some(item => item.key === take.key)) waitingHint.takes.push(take);
      return;
    }
    const last = lastSent.get(rateKey);
    const now = deps.now();
    if (last === undefined || now - last >= TAKE_RATE_MS) { send(projectId, source, fresh); return; }
    const started = generation;
    const entry: Held = { projectId, source, takes: fresh, timer: null };
    entry.timer = deps.setTimer(() => {
      if (held.get(rateKey) !== entry) return;
      held.delete(rateKey);
      if (started !== generation) return;
      send(entry.projectId, entry.source, entry.takes);
    }, last + TAKE_RATE_MS - now);
    held.set(rateKey, entry);
  }

  /** Measures the settled files that Take Review treats as takes. Returns how many were not indexed yet. */
  async function measure(projectId: string, dir: string, settled: FolderEntry[], started: number): Promise<number> {
    // Only this project's own indexed rows; a row claiming another project is not read.
    const rows = new Map(deps.projectFiles(projectId).filter(row => !row.project_id || row.project_id === projectId).map(row => [row.file_path, row]));
    const measured: Array<{ take: TakeCandidate; analysis: MixAnalysis; key: string }> = [];
    let unindexed = 0;
    for (const entry of settled) {
      const filePath = path.join(dir, entry.name);
      const key = fileKey(projectId, filePath, entry);
      const row = rows.get(filePath);
      // On disk but not (or no longer) indexed as present: the watcher's row is still on its way.
      if (!row || row.local_status === 'missing') { unindexed++; continue; }
      const take = asTake(row);
      // Not a take by Take Review's rules (a bounce, stem or sample), or a format it does not measure.
      if (!take || !MEASURABLE.test(row.file_name)) { remember(done, key); continue; }
      const analysis = await deps.analyze(row.file_path, { priority: 'background' });
      if (started !== generation) return 0;
      remember(done, key);
      if (analysis.status !== 'verified') { log(`[take-insight] not measured: ${row.file_name}: ${analysis.reason}`); continue; }
      measured.push({ take, analysis, key });
    }

    const bySource = new Map<string, typeof measured>();
    for (const entry of measured) {
      const sourceKey = `${projectId}\u0000${entry.take.source.toLowerCase()}`;
      bySource.set(sourceKey, [...(bySource.get(sourceKey) ?? []), entry]);
    }
    for (const [sourceKey, fresh] of bySource) {
      const earlier = history.get(sourceKey) ?? [];
      // Take Review's own group rule over this run's takes of the source; only the new ones can be reported.
      const group: MeasuredTake[] = [
        ...earlier.map(item => ({ take: item.take, analysis: item.analysis, flags: [] as TakeFlag[] })),
        ...fresh.map(item => ({ take: item.take, analysis: item.analysis, flags: takeFlags(item.analysis) })),
      ];
      flagInconsistentLevels(group);
      history.delete(sourceKey);
      history.set(sourceKey, [...earlier, ...fresh.map(item => ({ take: item.take, analysis: item.analysis }))].slice(-MAX_TAKES_PER_REQUEST));
      if (history.size > MAX_SOURCES) history.delete(history.keys().next().value as string);
      const problems = group.slice(earlier.length).map((entry, index) => ({
        key: fresh[index].key,
        name: takeName(entry.take.file),
        flags: FLAG_ORDER.filter(flag => TAKE_INSIGHT_FLAGS.has(flag) && entry.flags.includes(flag)),
      })).filter(take => take.flags.length);
      if (problems.length) offer(projectId, fresh[0].take.source, problems);
    }
    return unindexed;
  }

  function arm(dir: string, watch: Watch) {
    watch.timer = deps.setTimer(() => fire(dir), TAKE_SETTLE_MS);
  }

  async function look(dir: string, started: number): Promise<void> {
    const watch = waiting.get(dir);
    if (!watch || started !== generation) return;
    const entries = await listFolder(dir);
    if (started !== generation || waiting.get(dir) !== watch) return;
    const fresh = (entries ?? []).filter(entry => entry.mtimeMs >= floor - MTIME_GRACE_MS && !preexisting.has(path.join(dir, entry.name)) && !done.has(fileKey(watch.projectId, path.join(dir, entry.name), entry)));
    const previous = watch.sizes;
    watch.sizes = new Map(fresh.map(entry => [entry.name, entry.size]));
    // Same size at two looks a settle apart: the DAW has stopped writing it.
    const settled = fresh.filter(entry => previous.get(entry.name) === entry.size);
    const growing = fresh.length - settled.length;
    const unindexed = settled.length ? await measure(watch.projectId, dir, settled, started) : 0;
    if (started !== generation || waiting.get(dir) !== watch) return;
    let again = growing > 0 && watch.looks++ < MAX_SETTLE_LOOKS;
    if (unindexed > 0 && watch.indexTries++ < MAX_INDEX_TRIES) again = true;
    // A new file event while this look ran already armed the next one.
    if (watch.timer !== null) return;
    if (again) arm(dir, watch);
    else waiting.delete(dir);
  }

  function fire(dir: string) {
    const watch = waiting.get(dir);
    if (!watch) return;
    watch.timer = null;
    const started = generation;
    chain = chain.then(() => look(dir, started)).catch(error => {
      log(`[take-insight] failed: ${dir}: ${(error as Error)?.message ?? error}`);
    });
  }

  return {
    handle(event) {
      const candidate = takeCandidate(event);
      if (!candidate) return;
      const filePath = (event as { filePath: string }).filePath;
      // Only a scanned recording (dependency_found) counts as already on disk. bounce_detected carries
      // fromScan too, for the follow-up hint, but the watcher sends one bounce_detected per path and a
      // project-save rescan can replace the live one while it is still stabilizing, so a take bounced
      // into an export folder keeps the behaviour it had before fromScan existed: always looked at.
      if ((event as { type?: unknown }).type === 'dependency_found' && (event as { fromScan?: unknown }).fromScan === true) {
        // Already on disk when the folder was scanned: never a "just landed" take. A project save
        // rescans its folder, so a scan can also report a take that already had its live event:
        // the live event wins.
        if (!live.has(filePath)) remember(preexisting, filePath);
        return;
      }
      remember(live, filePath);
      preexisting.delete(filePath);
      let watch = waiting.get(candidate.dir);
      if (!watch) {
        watch = { projectId: candidate.projectId, timer: null, sizes: new Map(), looks: 0, indexTries: 0 };
        waiting.set(candidate.dir, watch);
      }
      if (watch.timer !== null) deps.clearTimer(watch.timer);
      watch.looks = 0;
      watch.indexTries = 0;
      arm(candidate.dir, watch);
    },
    idle: () => chain,
    reset() {
      generation++;
      for (const watch of waiting.values()) if (watch.timer !== null) deps.clearTimer(watch.timer);
      for (const entry of held.values()) deps.clearTimer(entry.timer);
      waiting.clear();
      held.clear();
      done.clear();
      reported.clear();
      history.clear();
      lastSent.clear();
      floor = deps.now();
    },
  };
}
