/**
 * One receipt time per watcher event, shared by the window's two hint listeners.
 *
 * The composer (AgentComposer) and the companion's listener (remoteIntent.ts listenForCompanionHint) each record every
 * watcher event, and each gets its own copy across the context bridge. Stamped separately, the same event could be
 * 1000 in one list and 1001 in the other, and a dismissal is held per event by that time (hintDismissalStore.ts): a
 * companion dismissal recorded at 1000 would then not cover the composer's copy at 1001, and the desktop would keep
 * showing a hint the companion dismissed. So the first listener to see an event stamps it and the second reads the
 * same time, matched by content. Both listeners run for the same message within one task, far inside SAME_EVENT_MS; an
 * identical event arriving again that soon is the same news, so sharing its time changes nothing.
 *
 * Across a restart: a dismissed event that arrives again with exactly the same content (the return digest for an
 * unchanged fix list, a re-measured render with the same numbers) is the same news, so it gets back the receipt time it
 * had when it was dismissed (hintDismissalStore.ts saves a salted hash of the content and that time). Its dismissal
 * then covers it on both surfaces, the companion's id for it is the one it had before the restart, and it expires
 * when it did before. Anything that differs in content is a new event with a new time. Each saved time is given back
 * once: the same content arriving a second time in that run is news again, as it is without a restart. A plain
 * `bounce_detected` (type, project, file and role only) is never matched this way: its content is the same for every
 * bounce over that file name, so after a restart it is a new bounce, never the one dismissed before.
 * No imports: the store hands in the saved times and its hash.
 */
const SAME_EVENT_MS = 1000;
/** A watcher burst is a few dozen events at most; this only bounds a runaway. */
const REMEMBERED_MAX = 200;
/** proactiveHints.ts EXPIRE_MS: an event older than this raises no hint, so its content is not needed to save a dismissal. */
const HISTORY_MS = 10 * 60 * 1000;
/** Events whose content does not tell one occurrence from the next (see above). */
const NOT_MATCHED_ACROSS_RESTARTS = new Set(['bounce_detected']);

let recent: { key: string; at: number; seen: number }[] = [];
// Events of the last ten minutes, content to receipt time, so a dismissal can save which event it covered.
let history: { key: string; at: number; seen: number }[] = [];
let restored = new Map<string, number>();
let fingerprint: ((key: string) => string) | null = null;

/** The receipt time for `payload`: the one already given to the same event in the last second, else `now`. */
export function hintEventTime(payload: unknown, now = Date.now()): number {
  let key: string | undefined;
  try { key = JSON.stringify(payload); } catch { return now; }
  if (key === undefined) return now;
  recent = recent.filter(row => now - row.seen <= SAME_EVENT_MS);
  const seen = recent.find(row => row.key === key);
  if (seen) return seen.at;
  const matchable = !NOT_MATCHED_ACROSS_RESTARTS.has(String((payload as { type?: unknown } | null)?.type));
  let at = now;
  if (matchable && fingerprint && restored.size) {
    const hash = fingerprint(key);
    const before = restored.get(hash);
    if (before !== undefined && before <= now) { at = before; restored.delete(hash); }
  }
  recent.push({ key, at, seen: now });
  if (recent.length > REMEMBERED_MAX) recent = recent.slice(-REMEMBERED_MAX);
  if (matchable) history = [...history.filter(row => now - row.seen <= HISTORY_MS), { key, at, seen: now }].slice(-REMEMBERED_MAX);
  return at;
}

/** The content of the events stamped `at` in the last ten minutes (normally one) that can be matched after a restart, for saving a dismissal of that event. */
export function eventContentsAt(at: number): string[] {
  return history.filter(row => row.at === at).map(row => row.key);
}

/**
 * Saved receipt times of dismissed events, by `hash` of their content (hintDismissalStore.ts). Empty, or a null hash,
 * forgets them: sign-out and account switches.
 */
export function restoreEventTimes(times: ReadonlyMap<string, number>, hash: ((key: string) => string) | null) {
  restored = new Map(times);
  fingerprint = hash;
}

/** Tests only: forget every stamped event. */
export function resetHintEventTimes() {
  recent = [];
  history = [];
  restored = new Map();
  fingerprint = null;
}
