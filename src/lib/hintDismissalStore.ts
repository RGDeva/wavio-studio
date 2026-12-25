/**
 * The desktop composer's dismissed proactive hints, shared with the companion's current_hint and dismiss_hint.
 *
 * Before this the set lived in AgentComposer's state, so the companion could not see it and could not add to it.
 * It holds composer hint ids (proactiveHints.ts candidateFor) the producer dismissed or answered, in this window's
 * memory only. No file, no network, nothing main keeps. A restart or an account switch clears it, as it cleared the
 * composer's state.
 *
 * Each dismissal keeps where it was made and the time of the newest event it covered, because a dismissal means
 * something different depending on where it came from:
 *   - Desktop (the composer's x, or a hint answered in the composer): the composer never offers that id again this
 *     session (a re-bounce over the same file name stays quiet; proactiveHints.test.ts "never repeats a dismissed hint
 *     for the same file"). That is the composer's existing rule and stays as it was.
 *   - Companion (dismiss_hint): the producer waved off one hint on another surface, so it holds only for the event it
 *     covered and older ones, on the desktop too. A later event that reuses the id (a re-bounce that now clips, the
 *     next return digest) is a new hint, so a companion click never hides a problem that came after it. It lapses once
 *     that event's hint expires (proactiveHints.ts EXPIRE_MS, 10 minutes after the event): nothing older is offered.
 * The companion reads both kinds by event (current_hint hashes the event time into its id), as it did before.
 */
import { EXPIRE_MS } from './proactiveHints';

/** Far more than ten minutes of hints can produce; only a runaway loop could reach it. Oldest dismissal dropped first. */
export const MAX_DISMISSED_HINTS = 500;
/** How long the composer shows its quiet "dismissed in the companion" line. */
export const COMPANION_NOTE_MS = 60_000;

export type DismissalOrigin = 'desktop' | 'companion';
/** The last hint dismissed from the companion, for the composer's quiet note. Names only, never a path. */
export type CompanionDismissalNote = { projectName: string; text: string; when: number };

type Listener = () => void;
let desktop: ReadonlyMap<string, number> = new Map();
let companion: ReadonlyMap<string, number> = new Map();
let merged: ReadonlyMap<string, number> = new Map();
let ids: ReadonlySet<string> = new Set();
let note: CompanionDismissalNote | null = null;
const listeners = new Set<Listener>();

function publish(next: { desktop?: Map<string, number>; companion?: Map<string, number>; note?: CompanionDismissalNote | null }) {
  if (next.desktop) { desktop = next.desktop; ids = new Set(desktop.keys()); }
  if (next.companion) companion = next.companion;
  if (next.note !== undefined) note = next.note;
  const all = new Map(desktop);
  for (const [id, at] of companion) all.set(id, Math.max(at, all.get(id) ?? -Infinity));
  merged = all;
  for (const listener of [...listeners]) listener();
}

const bounded = (map: Map<string, number>) => {
  while (map.size > MAX_DISMISSED_HINTS) map.delete(map.keys().next().value as string);
  return map;
};

/** Composer id to the newest event it was dismissed for, from either surface: the companion's reading. Same object until the next change. */
export function hintDismissals(): ReadonlyMap<string, number> {
  return merged;
}

/** The ids dismissed or answered on the desktop, which the composer never offers again this session. Same object until the next change. */
export function dismissedHintIds(): ReadonlySet<string> {
  return ids;
}

/** Companion dismissals, composer id to the event they covered: the composer holds these per event. Same object until the next change. */
export function companionHintDismissals(): ReadonlyMap<string, number> {
  return companion;
}

/** The last companion dismissal, for the composer's quiet note, or null. Same object until the next change. */
export function companionDismissalNote(): CompanionDismissalNote | null {
  return note;
}

/** Whether the hint from the event at `at` is dismissed, read per event on both surfaces (the companion's reading). */
export function isHintDismissed(id: string, at: number): boolean {
  const when = merged.get(id);
  return when !== undefined && when >= at;
}

/** Where the hint from the event at `at` was dismissed, read per event (the companion's reading); empty when it was not. */
export function hintDismissalOrigins(id: string, at: number): DismissalOrigin[] {
  return [
    ...((desktop.get(id) ?? -Infinity) >= at ? ['desktop' as const] : []),
    ...((companion.get(id) ?? -Infinity) >= at ? ['companion' as const] : []),
  ];
}

/**
 * Whether the composer already hides the hint from the event at `at`, and because of which surface: a desktop
 * dismissal of that id (any event, the composer's rule) or a companion dismissal covering that event. Null when not.
 */
export function desktopHides(id: string, at: number): DismissalOrigin | null {
  if (desktop.has(id)) return 'desktop';
  return (companion.get(id) ?? -Infinity) >= at ? 'companion' : null;
}

/**
 * Records a dismissal of composer hint `id` for the event at `at`, made on the desktop (default) or from the companion.
 * False when nothing changed: that surface already dismissed it for that event or a later one. A companion dismissal
 * can carry the project name and hint text for the composer's quiet note.
 */
export function dismissHint(id: string, at: number, origin: DismissalOrigin = 'desktop',
  about?: { projectName: string; text: string }, now = Date.now()): boolean {
  if (!id || !Number.isFinite(at)) return false;
  const current = origin === 'desktop' ? desktop : companion;
  if ((current.get(id) ?? -Infinity) >= at) return false;
  const next = new Map(current);
  next.delete(id);
  next.set(id, at);
  if (origin === 'desktop') { publish({ desktop: bounded(next) }); return true; }
  // A companion dismissal does nothing once its event's hint has expired, so it is dropped then.
  for (const [key, covered] of next) if (key !== id && covered + EXPIRE_MS < now) next.delete(key);
  publish({ companion: bounded(next), ...(about ? { note: { projectName: about.projectName, text: about.text, when: now } } : {}) });
  return true;
}

/** Hides the composer's quiet companion note (its x, or once it has been shown long enough). */
export function clearCompanionDismissalNote(when: number) {
  if (note && note.when === when) publish({ note: null });
}

/** A new account starts with nothing dismissed. */
export function clearHintDismissals() {
  if (desktop.size || companion.size || note) publish({ desktop: new Map(), companion: new Map(), note: null });
}

export function subscribeHintDismissals(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
