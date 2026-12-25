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
 */
const SAME_EVENT_MS = 1000;
/** A watcher burst is a few dozen events at most; this only bounds a runaway. */
const REMEMBERED_MAX = 200;

let recent: { key: string; at: number }[] = [];

/** The receipt time for `payload`: the one already given to the same event in the last second, else `now`. */
export function hintEventTime(payload: unknown, now = Date.now()): number {
  let key: string | undefined;
  try { key = JSON.stringify(payload); } catch { return now; }
  if (key === undefined) return now;
  recent = recent.filter(row => now - row.at <= SAME_EVENT_MS);
  const seen = recent.find(row => row.key === key);
  if (seen) return seen.at;
  recent.push({ key, at: now });
  if (recent.length > REMEMBERED_MAX) recent = recent.slice(-REMEMBERED_MAX);
  return now;
}
