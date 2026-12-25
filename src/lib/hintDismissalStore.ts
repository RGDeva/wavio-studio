/**
 * The desktop composer's dismissed proactive hints, shared with the companion's current_hint.
 *
 * Before this the set lived in AgentComposer's state, so the companion could not see it and could not add to it.
 * It is still the same thing: composer hint ids (proactiveHints.ts candidateFor) the producer dismissed or answered,
 * in this window's memory only. No file, no network, nothing main keeps. A restart or an account switch clears it,
 * as it cleared the composer's state.
 *
 * Each id keeps the time of the newest event it was dismissed for, because the two surfaces read a dismissal
 * differently, each by its own existing rule:
 *   - The composer never offers that id again this session (a re-bounce over the same file name stays quiet;
 *     proactiveHints.test.ts "never repeats a dismissed hint for the same file"). It reads the ids only.
 *   - The companion treats a later event that reuses the id as a new hint (current_hint hashes the event time into
 *     its id), so a dismissal hides that event's hint and older ones, not the next return digest.
 */
/** Far more than ten minutes of hints can produce; only a runaway loop could reach it. Oldest dismissal dropped first. */
export const MAX_DISMISSED_HINTS = 500;

type Listener = () => void;
let dismissed: ReadonlyMap<string, number> = new Map();
let ids: ReadonlySet<string> = new Set();
const listeners = new Set<Listener>();

function publish(next: Map<string, number>) {
  dismissed = next;
  ids = new Set(next.keys());
  for (const listener of [...listeners]) listener();
}

/** Composer id to the time of the newest event it was dismissed for. Replaced, never mutated, on each change. */
export function hintDismissals(): ReadonlyMap<string, number> {
  return dismissed;
}

/** The dismissed composer ids, as the composer's deriveHint reads them. Same object until the next change. */
export function dismissedHintIds(): ReadonlySet<string> {
  return ids;
}

/** Whether the hint from the event at `at` is already dismissed (the companion's reading). */
export function isHintDismissed(id: string, at: number): boolean {
  const when = dismissed.get(id);
  return when !== undefined && when >= at;
}

/**
 * Records a dismissal of composer hint `id` for the event at `at`. False when it was already dismissed for that
 * event or a later one, so nothing changed.
 */
export function dismissHint(id: string, at: number): boolean {
  if (!id || !Number.isFinite(at) || isHintDismissed(id, at)) return false;
  const next = new Map(dismissed);
  next.delete(id);
  next.set(id, at);
  while (next.size > MAX_DISMISSED_HINTS) next.delete(next.keys().next().value as string);
  publish(next);
  return true;
}

/** A new account starts with nothing dismissed. */
export function clearHintDismissals() {
  if (dismissed.size) publish(new Map());
}

export function subscribeHintDismissals(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

