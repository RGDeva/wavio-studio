/**
 * Bounce Insight: measures a freshly bounced render in the background so the
 * composer's "New bounce" hint can carry its headline numbers before anyone asks.
 *
 * Read-only and local. It only measures paths the watcher reported inside an
 * indexed project, it never writes, and it sends nothing when it cannot measure:
 * the renderer then keeps the plain hint. Every number it sends came out of the
 * analyser for this exact file content.
 *
 * When an earlier bounce of the same mix is known, the event also says how this one measures
 * against it, worded by Mix Version Compare (mixVersions.ts) so the hint and "Details?" agree.
 * The earlier bounce is the most recent one of the same project and title measured this run,
 * or else the one compare_mix_versions would pick as the version before this one. A measurement
 * already in hand is reused only while the file still has the content it was measured from: the
 * watcher sends no event when a tracked bounce is overwritten in place, so the checksum is read
 * again before reuse and a changed file is measured again, in the background.
 *
 * A bounce the watcher already classified as a master is also run through Delivery Check's own
 * checks (delivery.ts runDeliveryChecks, the preset check_delivery uses when none is named), on
 * the measurement this pass just made. The event carries the result only when a check fails;
 * a passing master, a mix, a stem or a take adds nothing.
 *
 * Clock, file stat, checksum, version lookup and analyser are injected so the
 * settle and dedupe rules can be tested without a disk or a worker.
 */
import path from 'node:path';
import type { MixAnalysis } from './analysis';
import type { AnalysisResult } from './analysisProtocol';
import { deliveryFailures, type DeliveryFailures } from './delivery';
import { renderReason, type MixFileRow } from './mixCheck';
import { normalizeMixTitle, pickVersionPair, versionDeltas, versionLabels, versusSummary } from './mixVersions';

/** Two equal size reads this far apart mean the DAW has finished writing. */
export const SETTLE_POLL_MS = 1500;
/** A render still growing after this long is skipped; the plain hint stays. */
export const SETTLE_MAX_MS = 30_000;
/** Longer audio is not a song render worth a background pass; the analyser refuses it from the header. */
export const MAX_INSIGHT_SECONDS = 30 * 60;
const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;
// Enough to cover a long session of bounces without growing forever.
const MAX_REMEMBERED = 500;
// Earlier bounces kept per project for the comparison; only the newest of a title is ever used.
const MAX_HISTORY_PER_PROJECT = 20;

/**
 * A name that says the file is on its way to mastering, not the master itself. The classifier calls
 * these masters because they contain "master" or "mastering", so the delivery check needs its own
 * rule. Covers premaster, pre-master, pre master, pre_master, unmastered, for mastering, to master,
 * to be mastered, ready for mastering, mastering mix. Letters and digits around a word count as part
 * of it, so an underscore or a dash still separates words, as it does in DAW export names.
 */
const PREMASTER_NAME = new RegExp([
  String.raw`pre[\s_.-]*master(?:ed|ing)?`,
  String.raw`un[\s_.-]*mastered`,
  String.raw`not[\s_.-]+mastered`,
  String.raw`(?:for|to|before)[\s_.-]+(?:be[\s_.-]+)?master(?:ed|ing)?`,
  String.raw`mastering[\s_.-]+(?:mix|version|bounce|copy|file)`,
].map(word => String.raw`(?<![a-z0-9])${word}(?![a-z0-9])`).join('|'), 'i');

/** True when the file name marks a premaster or a mix sent for mastering. Exported for tests. */
export function isPremasterName(fileName: string): boolean {
  return PREMASTER_NAME.test(fileName.replace(/\.[a-z0-9]+$/i, ''));
}

/** How this bounce measures against the earlier one: Mix Version Compare's label and short wording. Names only. */
export interface BounceVersus {
  fileName: string;
  /** "v2", or the file name when the version number cannot tell the two apart. */
  label: string;
  /** "+1.8 LU louder, true peak +0.6 dB" (see versusSummary). */
  summary: string;
}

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
  /** Present only when an earlier bounce of the same mix was measured. */
  versus?: BounceVersus;
  /** Present only for a master that fails at least one check of check_delivery's default preset. */
  delivery?: DeliveryFailures;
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
  /**
   * Indexed files of the project, so the earlier version can be picked the way compare_mix_versions
   * picks it when no earlier bounce was measured this run. Without it only this run's bounces count.
   */
  projectFiles?: (projectId: string) => MixFileRow[];
  log?: (message: string) => void;
}

type Candidate = { projectId: string; filePath: string; fileName: string; role: string | null };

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
  return { projectId: raw.projectId, filePath: raw.filePath, fileName, role };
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
  /**
   * The whole-file measurement this pass made of a path, only when it came from content with exactly
   * this checksum, so send_readiness (insights/sendReadiness.ts) never reads numbers for other bytes.
   */
  cached: (filePath: string, checksum: string) => MixAnalysis | null;
}

export function createBounceInsight(deps: BounceInsightDeps): BounceInsight {
  const log = deps.log ?? (() => undefined);
  // Paths currently settling or queued, so a burst of events for one file starts one pass.
  const pending = new Set<string>();
  // Content already measured (checksum) or versions already reported, so each gets one insight.
  const seen = new Set<string>();
  let generation = 0;
  // Measurements by path with the checksum of the content they came from, analysis null when that
  // content could not be measured, so unchanged content is not measured twice for a comparison.
  // Cleared on reset with everything else.
  const measured = new Map<string, { checksum: string; analysis: MixAnalysis | null }>();
  // Bounces measured this run, oldest first, per project, with the title compare_mix_versions groups by.
  const history = new Map<string, Array<{ key: string; filePath: string; fileName: string }>>();
  // Background passes run one at a time. The shared analysis pool queues them behind
  // any user check, but cannot pre-empt one already running, so keeping to one job
  // at a time bounds a producer's wait to the remainder of a single measurement.
  let chain: Promise<void> = Promise.resolve();

  const remember = (key: string) => {
    seen.add(key);
    if (seen.size > MAX_REMEMBERED) seen.delete(seen.values().next().value as string);
  };

  const keep = (filePath: string, checksum: string, analysis: MixAnalysis | null) => {
    measured.delete(filePath);
    measured.set(filePath, { checksum, analysis });
    if (measured.size > MAX_REMEMBERED) measured.delete(measured.keys().next().value as string);
  };

  /** The earlier bounce to compare with: this run's newest of the same title, else compare_mix_versions' pick. */
  function earlierBounce(candidate: Candidate): { filePath: string; fileName: string } | null {
    const key = normalizeMixTitle(candidate.fileName).key;
    const same = (a: string, b: string) => path.normalize(a) === path.normalize(b);
    const inRun = [...(history.get(candidate.projectId) ?? [])].reverse()
      .find(entry => entry.key === key && !same(entry.filePath, candidate.filePath));
    if (inRun) return inRun;
    if (!deps.projectFiles) return null;
    const files = deps.projectFiles(candidate.projectId);
    // The watcher can report a bounce before the indexer has it; add it so the pick can place it.
    const rows = files.some(file => same(file.file_path, candidate.filePath)) ? files : [...files, {
      id: `bounce:${candidate.filePath}`, file_path: candidate.filePath, file_name: candidate.fileName, role: candidate.role,
      local_status: 'present', modified_at: new Date(deps.now()).toISOString(), project_id: candidate.projectId,
    }];
    const pair = pickVersionPair(rows, '', { to: candidate.filePath });
    return 'status' in pair ? null : { filePath: pair.from.file.file_path, fileName: pair.from.file.file_name };
  }

  /** Mix Version Compare's deltas between this bounce and the earlier one, or undefined when there is none to measure. */
  async function versusFor(candidate: Candidate, analysis: MixAnalysis, started: number): Promise<BounceVersus | undefined> {
    const earlier = earlierBounce(candidate);
    if (!earlier) return undefined;
    // The numbers must describe the earlier file as it is on disk now, so the content is checked
    // before a measurement in hand is trusted. Unreadable now means nothing honest to compare with.
    const checksum = await deps.checksum(earlier.filePath);
    if (!checksum || started !== generation) return undefined;
    let cached = measured.get(earlier.filePath);
    if (cached?.checksum !== checksum) {
      const result = await deps.analyze(earlier.filePath, { maxDurationSeconds: MAX_INSIGHT_SECONDS, priority: 'background' });
      if (started !== generation) return undefined;
      cached = { checksum, analysis: result.status === 'verified' ? result : null };
      keep(earlier.filePath, checksum, cached.analysis);
      if (result.status !== 'verified') log(`[bounce-insight] earlier bounce not measured: ${earlier.fileName}: ${result.reason}`);
    }
    const before = cached.analysis;
    if (!before) return undefined;
    const summary = versusSummary(versionDeltas(analysis, before));
    if (!summary) return undefined;
    return { fileName: earlier.fileName, label: versionLabels(candidate.fileName, earlier.fileName)[1], summary };
  }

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
    // A failed comparison never costs the bounce its own numbers.
    const versus = await versusFor(candidate, result, started).catch(error => {
      log(`[bounce-insight] comparison failed: ${candidate.fileName}: ${(error as Error)?.message ?? error}`);
      return undefined;
    });
    if (started !== generation) return;
    // Only what the watcher already called a master: a mix or a premaster is not meant to meet a
    // delivery spec yet, and saying it fails one would be noise. The classifier's master role also
    // covers names like "Pre-Master" or "Mix for mastering", so those are excluded by name here.
    // Same measurement, no second pass.
    const delivery = candidate.role === 'master' && !isPremasterName(candidate.fileName) ? deliveryFailures(result) : null;
    keep(candidate.filePath, checksum, result);
    const runs = (history.get(candidate.projectId) ?? []).filter(entry => path.normalize(entry.filePath) !== path.normalize(candidate.filePath));
    runs.push({ key: normalizeMixTitle(candidate.fileName).key, filePath: candidate.filePath, fileName: candidate.fileName });
    history.set(candidate.projectId, runs.slice(-MAX_HISTORY_PER_PROJECT));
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
      ...(versus ? { versus } : {}),
      ...(delivery ? { delivery } : {}),
    });
  }

  return {
    handle(event) {
      const candidate = insightCandidate(event);
      if (!candidate || pending.has(candidate.filePath)) return Promise.resolve();
      // A new bounce of a path that failed to measure earns that path another try, even if the
      // content came back the same: the failure may have been a busy pool or a locked file.
      if (measured.get(candidate.filePath)?.analysis === null) measured.delete(candidate.filePath);
      pending.add(candidate.filePath);
      const started = generation;
      const run = chain.then(() => measure(candidate, started)).catch(error => {
        log(`[bounce-insight] failed: ${candidate.fileName}: ${(error as Error)?.message ?? error}`);
      }).finally(() => { pending.delete(candidate.filePath); });
      chain = run;
      return run;
    },
    cached(filePath, checksum) {
      const hit = measured.get(filePath) ?? [...measured].find(([key]) => path.normalize(key) === path.normalize(filePath))?.[1];
      return hit && hit.checksum === checksum ? hit.analysis : null;
    },
    reset() {
      generation++;
      seen.clear();
      measured.clear();
      history.clear();
    },
  };
}
