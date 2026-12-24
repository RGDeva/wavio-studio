/**
 * Bounce Insight: measures a freshly bounced render in the background so the
 * composer's "New bounce" hint can carry its headline numbers before anyone asks.
 *
 * Read-only and local. It only measures paths the watcher reported inside an
 * indexed project, it never writes, and it sends nothing when it cannot measure:
 * the renderer then keeps the plain hint. Every number it sends came out of the
 * analyser for this exact file content.
 *
 * Clock, file stat, checksum, version lookup and analyser are injected so the
 * settle and dedupe rules can be tested without a disk or a worker.
 */
import path from 'node:path';
import type { AnalysisResult } from './analysisProtocol';
import { renderReason } from './mixCheck';

/** Two equal size reads this far apart mean the DAW has finished writing. */
export const SETTLE_POLL_MS = 1500;
/** A render still growing after this long is skipped; the plain hint stays. */
export const SETTLE_MAX_MS = 30_000;
/** Longer audio is not a song render worth a background pass; the analyser refuses it from the header. */
export const MAX_INSIGHT_SECONDS = 30 * 60;
const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;
// Enough to cover a long session of bounces without growing forever.
const MAX_REMEMBERED = 500;

export interface BounceInsightEvent {
  type: 'bounce_insight';
  projectId: string;
  versionId?: string;
  filePath: string;
  fileName: string;
  integratedLufs: number;
  truePeakDbtp: number;
  clipRuns: number;
  measuredAt: string;
}

export interface BounceInsightDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Size in bytes, or null when the file is gone or not a regular file. */
  size: (filePath: string) => Promise<number | null>;
  /** Content hash of the settled file, or null when it could not be read. */
  checksum: (filePath: string) => Promise<string | null>;
  /** The id of a version already recorded for this exact content, if any. Never invented. */
  versionIdFor?: (projectId: string, filePath: string, checksum: string) => string | null;
  /** Called with priority 'background' so the shared pool runs a producer's own checks first. */
  analyze: (filePath: string, options: { maxDurationSeconds: number; priority: 'background' }) => Promise<AnalysisResult>;
  send: (event: BounceInsightEvent) => void;
  log?: (message: string) => void;
}

type Candidate = { projectId: string; filePath: string; fileName: string };

/** A watcher event worth measuring: a bounce of the producer's own render in a known project, as WAV or AIFF. */
export function insightCandidate(event: unknown): Candidate | null {
  if (!event || typeof event !== 'object') return null;
  const raw = event as Record<string, unknown>;
  if (raw.type !== 'bounce_detected' || typeof raw.filePath !== 'string' || !raw.filePath) return null;
  if (typeof raw.projectId !== 'string' || !raw.projectId) return null;
  const fileName = path.basename(raw.filePath);
  // Unsupported formats are skipped here, quietly: the plain hint already covers them.
  if (!MEASURABLE.test(fileName)) return null;
  const role = typeof raw.role === 'string' ? raw.role : null;
  // Same render rule as Mix Check, so the insight measures what "Check the latest mix" would pick.
  if (!renderReason({ id: '', file_path: raw.filePath, file_name: fileName, role })) return null;
  return { projectId: raw.projectId, filePath: raw.filePath, fileName };
}

/**
 * Waits until two size reads SETTLE_POLL_MS apart agree. Returns the settled size,
 * or null when the file vanished, stayed empty or was still growing at SETTLE_MAX_MS.
 */
export async function waitForStableSize(filePath: string, deps: Pick<BounceInsightDeps, 'now' | 'sleep' | 'size'>): Promise<number | null> {
  const started = deps.now();
  let previous = await deps.size(filePath);
  while (previous !== null) {
    if (deps.now() - started >= SETTLE_MAX_MS) return null;
    await deps.sleep(SETTLE_POLL_MS);
    const current = await deps.size(filePath);
    if (current === null) return null;
    if (current === previous && current > 0) return current;
    previous = current;
  }
  return null;
}

export interface BounceInsight {
  /** Feed every watcher event; only qualifying bounces start work. Never throws. */
  handle: (event: unknown) => Promise<void>;
  /** Forgets what was measured, for an account switch. */
  reset: () => void;
}

export function createBounceInsight(deps: BounceInsightDeps): BounceInsight {
  const log = deps.log ?? (() => undefined);
  // Paths currently settling or queued, so a burst of events for one file starts one pass.
  const pending = new Set<string>();
  // Content already measured (checksum) or versions already reported, so each gets one insight.
  const seen = new Set<string>();
  let generation = 0;
  // Background passes run one at a time. The shared analysis pool queues them behind
  // any user check, but cannot pre-empt one already running, so keeping to one job
  // at a time bounds a producer's wait to the remainder of a single measurement.
  let chain: Promise<void> = Promise.resolve();

  const remember = (key: string) => {
    seen.add(key);
    if (seen.size > MAX_REMEMBERED) seen.delete(seen.values().next().value as string);
  };

  async function measure(candidate: Candidate, started: number): Promise<void> {
    const settled = await waitForStableSize(candidate.filePath, deps);
    if (settled === null || started !== generation) return;
    const checksum = await deps.checksum(candidate.filePath);
    // Without a content hash this pass cannot promise one insight per file, so it stays quiet.
    if (!checksum || started !== generation) return;
    const versionId = deps.versionIdFor?.(candidate.projectId, candidate.filePath, checksum) ?? null;
    const keys = [`checksum:${checksum}`, ...(versionId ? [`version:${versionId}`] : [])];
    if (keys.some(key => seen.has(key))) return;
    keys.forEach(remember);
    const result = await deps.analyze(candidate.filePath, { maxDurationSeconds: MAX_INSIGHT_SECONDS, priority: 'background' });
    if (started !== generation) return;
    if (result.status !== 'verified') {
      // Unsupported encodings and over-long files land here too. Nothing is sent; the plain hint stays.
      log(`[bounce-insight] not measured: ${candidate.fileName}: ${result.reason}`);
      return;
    }
    const { integratedLufs } = result.loudness;
    const { truePeakDbtp } = result.peaks;
    // Silence has no loudness or peak to report. Better the plain hint than a half-filled one.
    if (integratedLufs === null || truePeakDbtp === null) return;
    deps.send({
      type: 'bounce_insight',
      projectId: candidate.projectId,
      ...(versionId ? { versionId } : {}),
      filePath: candidate.filePath,
      fileName: candidate.fileName,
      integratedLufs,
      truePeakDbtp,
      clipRuns: result.clipping.clipRuns,
      measuredAt: new Date(deps.now()).toISOString(),
    });
  }

  return {
    handle(event) {
      const candidate = insightCandidate(event);
      if (!candidate || pending.has(candidate.filePath)) return Promise.resolve();
      pending.add(candidate.filePath);
      const started = generation;
      const run = chain.then(() => measure(candidate, started)).catch(error => {
        log(`[bounce-insight] failed: ${candidate.fileName}: ${(error as Error)?.message ?? error}`);
      }).finally(() => { pending.delete(candidate.filePath); });
      chain = run;
      return run;
    },
    reset() {
      generation++;
      seen.clear();
    },
  };
}
