/**
 * Return digest: one quiet "welcome back" hint when the producer comes back to a project that
 * still has open items on its fix list.
 *
 * Read-only and built from the same answer as "What should I fix next?": the insight log and the
 * published review notes read, ranked by collectFixes (nextFixes.ts). It measures nothing and runs only
 * when the project shown in the composer changes, never on a timer. Each check does read the published
 * review notes (the same GET next_fixes makes), so it keeps the window poll's floor: a project is not
 * checked again within DIGEST_READ_FLOOR_MS of its last check, however often the producer switches.
 *
 * Gating, in this order:
 *   - signed in;
 *   - the project became the shown one after it was not (the first project shown at launch counts);
 *   - no digest shown for this project yet this run (cleared on sign out and account switch);
 *   - no other proactive hint sent for this project in the last DIGEST_QUIET_MS, so the digest never
 *     stacks on a hint the producer is still reading (a master hint, a note hint);
 *   - the project's fix list was not read for a digest in the last DIGEST_READ_FLOOR_MS;
 *   - the fix list is not empty.
 * A digest that is held back by the quiet window, an empty list, a switch away while the list was read
 * or a session change is not counted, so the next return can still show one.
 *
 * Desktop only: the event goes to the composer on 'watcher:event' and is not written to the insight
 * log, so "What did Wavi notice?" and the phone never see it. Names only, no paths.
 */
import type { CollectedFixes } from './nextFixes';

export const RETURN_DIGEST_TYPE = 'return_digest';
/** A digest never lands within this long of another proactive hint for the same project. */
export const DIGEST_QUIET_MS = 60_000;
/**
 * No project's notes are read for a digest twice within this long: the window poll's per-project floor
 * (REVIEW_POLL_BASE_MS in src/lib/reviewNotePollSchedule.ts), so switching A to B to A adds no reads.
 */
export const DIGEST_READ_FLOOR_MS = 20_000;

export type ReturnDigestEvent = {
  type: typeof RETURN_DIGEST_TYPE;
  projectId: string;
  /** Every open item on the fix list, before next_fixes' cap. */
  total: number;
  /** The first item's headline, word for word as next_fixes lists it. */
  headline: string;
};

/** Watcher events the composer turns into a proactive hint (src/lib/proactiveHints.ts candidateFor). */
const HINT_TYPES = new Set(['bounce_insight', 'stem_insight', 'take_insight', 'sample_insight', 'note_insight', 'followup_insight', 'bounce_detected', 'version_created']);

/** The project a hint-bearing watcher event is about, or null when the event raises no hint. */
export function hintProject(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  const raw = event as Record<string, unknown>;
  if (typeof raw.projectId !== 'string' || !raw.projectId) return null;
  // A plain save raises no hint; only a save that reported missing items does.
  if (raw.type === 'project_changed') return Array.isArray(raw.missingDependencies) && raw.missingDependencies.length ? raw.projectId : null;
  return typeof raw.type === 'string' && HINT_TYPES.has(raw.type) ? raw.projectId : null;
}

/** The digest's facts from a collected fix list, or null when nothing is open. */
export function digestFromFixes(collected: CollectedFixes): { total: number; headline: string } | null {
  const top = collected.items[0];
  return top ? { total: collected.items.length, headline: top.headline } : null;
}

export type ReturnDigestDeps = {
  now: () => number;
  /** The signed-in session, or null when signed out. */
  session: () => string | null;
  /** The fix list for a project, collected exactly as next_fixes collects it. Null when the project is gone. */
  collect: (projectId: string) => Promise<CollectedFixes | null>;
  send: (event: ReturnDigestEvent) => void;
  log?: (message: string) => void;
};

export function createReturnDigest(deps: ReturnDigestDeps) {
  let shown: string | null = null;
  // Projects that got their digest this run. Only reset() clears it.
  const done = new Set<string>();
  const lastHint = new Map<string, number>();
  // When each project's fix list was last read for a digest, for the read floor.
  const lastRead = new Map<string, number>();
  let generation = 0;

  const quiet = (projectId: string) => {
    const at = lastHint.get(projectId);
    return at === undefined || deps.now() - at >= DIGEST_QUIET_MS;
  };

  async function check(projectId: string): Promise<void> {
    const session = deps.session();
    if (!session || done.has(projectId) || !quiet(projectId)) return;
    const readAt = lastRead.get(projectId);
    if (readAt !== undefined && deps.now() - readAt < DIGEST_READ_FLOOR_MS) return;
    lastRead.set(projectId, deps.now());
    const started = generation;
    let collected: CollectedFixes | null;
    try {
      collected = await deps.collect(projectId);
    } catch (error) {
      deps.log?.(`[return-digest] fix list read failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      return;
    }
    // Checked again after the read: the producer may have moved on, signed out, or a hint may have landed.
    if (started !== generation || deps.session() !== session || shown !== projectId || done.has(projectId) || !quiet(projectId)) return;
    const digest = collected && digestFromFixes(collected);
    if (!digest) return;
    done.add(projectId);
    deps.send({ type: RETURN_DIGEST_TYPE, projectId, ...digest });
  }

  return {
    /** The project the composer now shows, or null for none. Only a change can start a digest. */
    shown(projectId: string | null): Promise<void> {
      if (projectId === shown) return Promise.resolve();
      shown = projectId;
      return projectId ? check(projectId) : Promise.resolve();
    },
    /** Called for every watcher event main sends; remembers when a project last got a hint. */
    noteEvent(event: unknown): void {
      const projectId = hintProject(event);
      if (projectId) lastHint.set(projectId, deps.now());
    },
    /** Sign out or account switch: the next account starts with no digests shown and nothing selected. */
    reset(): void {
      generation++;
      shown = null;
      done.clear();
      lastHint.clear();
      lastRead.clear();
    },
  };
}
