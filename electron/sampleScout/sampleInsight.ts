/**
 * Sample Insight: runs Sample Scout in the background when Studio learns something new about a
 * project's tempo or key, or when a new bounce of it was measured, and tells the composer only
 * when the producer's own library has at least MIN_FITS samples that fit.
 *
 * Triggers, both real sources Studio already has:
 *   - a settled save that Missing on save read (the same manifest find_samples reads). It counts
 *     only when the tempo or key differs from the one this module last ran for, so a save that
 *     changed nothing musical does not start a run;
 *   - a bounce_insight Bounce Insight just sent. The bounce itself carries no tempo or key, so the
 *     project manifest is read once at run time.
 *
 * Honesty rules, the same as find_samples:
 *   - no tempo and no comparable key means nothing is sent, because a "fit" by role name alone is
 *     not news about this session;
 *   - a sample counts as a fit only when it matched the session key or tempo, and each match keeps
 *     the provenance (observed or inferred) and source scoutSamples gave it;
 *   - fewer than MIN_FITS fits sends nothing;
 *   - only file names leave this module. Nothing is downloaded, generated, moved or written.
 *
 * Cost control: one run at a time across projects, after a settle wait, at most one run per
 * project per MIN_INTERVAL_MS (a trigger inside that window is deferred to its end, not lost),
 * and never twice for the same project, tempo and key signature in one session once that
 * signature produced a hint. A run that found too few fits does not burn the signature: the
 * library may still be indexing, so a later trigger (rate limited as above) looks again.
 *
 * Thread: the ranking reads up to 20,000 library rows and scores each, about 115 ms on the main
 * process when measured. Studio injects `rank`, which runs it on a worker thread (sampleRankPool);
 * without it the same rankInsightSamples runs inline on `library()`. reset() aborts a ranking in
 * flight, and a ranking that resolves after a reset, or fails, sends nothing.
 *
 * Clock, timers, manifest, library, ranking and sender are injected so every rule is testable.
 */
import type { ProjectManifest } from '../projectManifest/manifest';
import { rankInsightSamples, type InsightSample } from './insightRanking';
import type { RankOutcome } from './sampleRankProtocol';
import { keyName, normalizeKey, type LibraryFile, type Provenance } from './sampleScout';

export type { SampleMatch } from './insightRanking';

export const SAMPLE_INSIGHT_TYPE = 'sample_insight';
/** Saves and renders arrive in bursts; wait for this much quiet per project before running. */
export const SETTLE_MS = 3000;
/** At most one background run per project in this window. */
export const MIN_INTERVAL_MS = 10 * 60 * 1000;
/** One match is a coincidence worth asking for; two is worth offering unasked. */
export const MIN_FITS = 2;
// Enough for every project a producer touches in a session without growing forever.
const MAX_REMEMBERED = 500;

export type SampleInsightTrigger = 'tempo_key' | 'bounce';

export interface SampleInsightEvent {
  type: typeof SAMPLE_INSIGHT_TYPE;
  projectId: string;
  trigger: SampleInsightTrigger;
  /** The session facts the ranking used, with the manifest's provenance. Null when unavailable. */
  tempo: { bpm: number; provenance: Provenance } | null;
  key: { name: string; provenance: Provenance } | null;
  /** File names only, best first, each with the key and tempo matches that made it a fit. */
  samples: InsightSample[];
  /** Library samples considered, so a receipt can say how big the search was. */
  considered: number;
  measuredAt: string;
}

export type ManifestOrFailure = ProjectManifest | { status: string; reason: string };

export interface SampleInsightDeps {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** The manifest find_samples reads, for a bounce trigger or a deferred run. */
  manifest: (projectId: string) => Promise<ManifestOrFailure>;
  /** Studio's indexed library, as find_samples reads it. Read only when `rank` is not given. */
  library: () => LibraryFile[];
  /**
   * Ranks off the main thread (Studio passes sampleRankPool). Must give the same result as
   * rankInsightSamples(manifest, projectId, library()). Aborted by reset().
   */
  rank?: (projectId: string, manifest: ProjectManifest, signal: AbortSignal) => Promise<RankOutcome>;
  send: (event: SampleInsightEvent) => void;
  log?: (message: string) => void;
}

export interface SampleInsight {
  /** A settled save's manifest. Starts a run only when its tempo or key is new for this project. */
  manifestRead: (projectId: string, manifest: ManifestOrFailure) => void;
  /** Feed every watcher event that goes out; only bounce_insight starts work. Never throws. */
  handle: (event: unknown) => void;
  /** Forgets everything and drops pending runs, for sign out and account switch. */
  reset: () => void;
  /** Resolves when queued runs have finished. For tests. */
  idle: () => Promise<void>;
}

type SessionFacts = { tempo: SampleInsightEvent['tempo']; key: SampleInsightEvent['key']; signature: string | null };

/**
 * The tempo and key a manifest gives, and the signature that dedupes runs. The signature is null
 * when neither is usable: no tempo and no key Wavi can compare.
 */
export function sessionFacts(projectId: string, manifest: ManifestOrFailure): SessionFacts {
  if (!('schema' in manifest)) return { tempo: null, key: null, signature: null };
  const tempoField = manifest.tempoBpm;
  const tempo = tempoField.status !== 'unavailable' && Number.isFinite(tempoField.value) && tempoField.value > 0
    ? { bpm: tempoField.value, provenance: tempoField.status } : null;
  const keyField = manifest.key;
  const parsed = keyField.status !== 'unavailable' ? normalizeKey(keyField.value) : null;
  // The raw value is what find_samples reports; the normalized name only feeds the signature.
  const key = parsed && keyField.status !== 'unavailable' ? { name: keyField.value, provenance: keyField.status } : null;
  if (!tempo && !key) return { tempo: null, key: null, signature: null };
  const signature = `${projectId}|${tempo ? Math.round(tempo.bpm * 100) / 100 : '-'}|${parsed ? keyName(parsed) : '-'}`;
  return { tempo, key, signature };
}

type ProjectState = {
  timer: unknown;
  trigger: SampleInsightTrigger;
  /** The settled save's manifest, when that is what started the run, so it is not read twice. */
  manifest: ManifestOrFailure | null;
  lastRunAt: number | null;
  /** The signature the last hint was sent for. */
  lastSignature: string | null;
};

export function createSampleInsight(deps: SampleInsightDeps): SampleInsight {
  const log = deps.log ?? (() => undefined);
  const projects = new Map<string, ProjectState>();
  let generation = 0;
  // Aborted and replaced on reset, so a ranking in flight for the old account stops.
  let controller = new AbortController();
  let queue: Promise<void> = Promise.resolve();

  const stateFor = (projectId: string): ProjectState => {
    let state = projects.get(projectId);
    if (!state) {
      state = { timer: null, trigger: 'bounce', manifest: null, lastRunAt: null, lastSignature: null };
      projects.set(projectId, state);
      if (projects.size > MAX_REMEMBERED) {
        for (const [key, value] of projects) {
          if (value.timer === null && key !== projectId) { projects.delete(key); break; }
        }
      }
    }
    return state;
  };

  function schedule(projectId: string, state: ProjectState, ms: number): void {
    if (state.timer !== null) deps.clearTimer(state.timer);
    const started = generation;
    state.timer = deps.setTimer(() => {
      state.timer = null;
      if (started !== generation) return;
      queue = queue.then(() => run(projectId, state, started)).catch(error => {
        log(`[sample-insight] failed: ${(error as Error)?.message ?? error}`);
      });
    }, Math.max(0, ms));
  }

  function trigger(projectId: string, kind: SampleInsightTrigger, manifest: ManifestOrFailure | null): void {
    const state = stateFor(projectId);
    // A tempo or key change outranks a bounce as the reason, and a newer save replaces an older one.
    if (kind === 'tempo_key' || state.timer === null) state.trigger = kind;
    if (manifest) state.manifest = manifest;
    schedule(projectId, state, SETTLE_MS);
  }

  async function run(projectId: string, state: ProjectState, started: number): Promise<void> {
    if (started !== generation || projects.get(projectId) !== state) return;
    const now = deps.now();
    // A save that changed nothing musical since the last run needs no read and no slot.
    if (state.manifest) {
      const known = sessionFacts(projectId, state.manifest);
      if (!known.signature || known.signature === state.lastSignature) { state.manifest = null; return; }
    }
    if (state.lastRunAt !== null && now - state.lastRunAt < MIN_INTERVAL_MS) {
      // Deferred, not dropped: the next run reads the project as it is then.
      state.manifest = null;
      schedule(projectId, state, state.lastRunAt + MIN_INTERVAL_MS - now);
      return;
    }
    const trigger = state.trigger;
    const given = state.manifest;
    state.manifest = null;
    state.lastRunAt = now;
    const manifest = given ?? await deps.manifest(projectId);
    if (started !== generation) return;
    const facts = sessionFacts(projectId, manifest);
    if (!facts.signature || !('schema' in manifest)) return;
    if (facts.signature === state.lastSignature) return;
    const ranked: RankOutcome = deps.rank
      ? await deps.rank(projectId, manifest, controller.signal)
      : { status: 'ranked', ...rankInsightSamples(manifest, projectId, deps.library()) };
    if (started !== generation) return;
    if (ranked.status !== 'ranked') {
      log(`[sample-insight] ${projectId} not ranked: ${ranked.reason}`);
      return;
    }
    const { samples } = ranked;
    if (samples.length < MIN_FITS) {
      log(`[sample-insight] ${samples.length} fit for ${projectId}; nothing sent`);
      return;
    }
    if (started !== generation) return;
    state.lastSignature = facts.signature;
    deps.send({
      type: SAMPLE_INSIGHT_TYPE, projectId, trigger, tempo: facts.tempo, key: facts.key, samples,
      considered: ranked.considered, measuredAt: new Date(deps.now()).toISOString(),
    });
  }

  return {
    manifestRead(projectId, manifest) {
      try {
        if (typeof projectId !== 'string' || !projectId) return;
        const { signature } = sessionFacts(projectId, manifest);
        if (!signature || signature === projects.get(projectId)?.lastSignature) return;
        trigger(projectId, 'tempo_key', manifest);
      } catch (error) {
        log(`[sample-insight] manifest skipped: ${(error as Error)?.message ?? error}`);
      }
    },
    handle(event) {
      if (!event || typeof event !== 'object') return;
      const raw = event as Record<string, unknown>;
      if (raw.type !== 'bounce_insight' || typeof raw.projectId !== 'string' || !raw.projectId) return;
      trigger(raw.projectId, 'bounce', null);
    },
    reset() {
      generation++;
      controller.abort();
      controller = new AbortController();
      for (const state of projects.values()) if (state.timer !== null) deps.clearTimer(state.timer);
      projects.clear();
    },
    idle: () => queue,
  };
}
