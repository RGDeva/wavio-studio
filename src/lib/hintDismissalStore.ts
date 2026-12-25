/**
 * The desktop composer's dismissed proactive hints, shared with the companion's current_hint and dismiss_hint.
 *
 * Before this the set lived in AgentComposer's state, so the companion could not see it and could not add to it.
 * It holds composer hint ids (proactiveHints.ts candidateFor) the producer dismissed or answered. Since slice 33 they
 * also survive a Studio restart: Studio keeps them in one small file on this computer for the signed-in account
 * (electron/insights/hintDismissalFile.ts, through main), as salted hashes and times only. No network. Sign-out and
 * account switches clear the window's set and the file, so one account's dismissals never touch another's.
 *
 * Each dismissal keeps where it was made and the time of the newest event it covered, because a dismissal means
 * something different depending on where it came from:
 *   - Desktop (the composer's x, or a hint answered in the composer): within the run, the composer never offers that
 *     id again (a re-bounce over the same file name stays quiet; proactiveHints.test.ts "never repeats a dismissed
 *     hint for the same file"). That is the composer's existing rule and stays as it was. Saved, it holds for
 *     DESKTOP_KEEP_MS (a day) across restarts, but only for the event it covered: after a restart a saved desktop row
 *     hides an event only when that event has exactly the content of the dismissed one (see below). A digest with new
 *     content, or a re-render over the same file that now clips, is a new hint and shows. A plain bounce notice over
 *     the same file is never matched by content (hintEventTime.ts), so after a restart it shows again: the safe side.
 *   - Companion (dismiss_hint): the producer waved off one hint on another surface, so it holds only for the event it
 *     covered and older ones, on the desktop too. A later event that reuses the id (a re-bounce that now clips, the
 *     next return digest) is a new hint, so a companion click never hides a problem that came after it. It lapses once
 *     that event's hint expires (proactiveHints.ts EXPIRE_MS, 10 minutes after the event): nothing older is offered.
 *     Saved, it expires at the same moment.
 * The companion reads both kinds by event (current_hint hashes the event time into its id), as it did before.
 *
 * What is saved, and why it still matches after a restart: the composer id can hold a render's path, so only a salted
 * 64-bit hash of it is saved (the salt is random per account, from main). Watcher events vanish with the window, and
 * the same event (the return digest for an unchanged fix list) arrives again with a new receipt time, which would not
 * be "the same event" for a per-event dismissal. So the dismissed event's content is saved as a salted hash too, with
 * the receipt time it had, and hintEventTime.ts gives that time back when the same content arrives again: the
 * dismissal covers it, current_hint's id for it is the same as before the restart, and it expires when it did. That
 * restored time is how a saved row is linked to its event's content: a saved row of either kind covers an event at or
 * before its `at`, and after a restart only an event whose content hash matches a saved one gets a time that old;
 * anything else is stamped fresh, after every saved `at`. So saved desktop rows are read per event, like companion
 * ones, and the composer's by-id rule covers only this run's desktop dismissals.
 *
 * Known gap: a desktop dismissal more than ten minutes old gets its event's old time back too, so the event is past
 * proactiveHints.ts EXPIRE_MS and the window drops it. The composer still hides it (right), but the companion's
 * current_hint then says there is no hint rather than that it was dismissed in Wavi Studio.
 */
import { EXPIRE_MS } from './proactiveHints';
import { eventContentsAt, restoreEventTimes } from './hintEventTime';

/** Far more than ten minutes of hints can produce; only a runaway loop could reach it. Oldest dismissal dropped first. */
export const MAX_DISMISSED_HINTS = 500;
/** How long the composer shows its quiet "dismissed in the companion" line. */
export const COMPANION_NOTE_MS = 60_000;
/** How long a desktop dismissal is kept across restarts. Within one run the composer's rule holds until sign-out. */
export const DESKTOP_KEEP_MS = 24 * 60 * 60 * 1000;

export type DismissalOrigin = 'desktop' | 'companion';
/** The last hint dismissed from the companion, for the composer's quiet note. Names only, never a path. */
export type CompanionDismissalNote = { projectName: string; text: string; when: number };

/** Where the window's dismissals are kept between runs: main's file, through the preload (api.hints). */
export type HintDismissalPersistence = {
  load: () => Promise<unknown>;
  save: (account: string, payload: unknown) => Promise<unknown>;
};

type SavedHint = { k: string; by: DismissalOrigin; at: number; exp: number };
type SavedEvent = { f: string; at: number; exp: number };

const HASH = /^[0-9a-f]{16}$/;
/** Main's hintDismissalFile.ts AT_SKEW_MS: a saved event time may be at most this far ahead of the clock. */
const AT_SKEW_MS = 60_000;
const SALT = /^[0-9a-f]{32}$/;
const ACCOUNT = /^acct_[0-9a-f]{20}$/;

/** A 64-bit string hash (two 32-bit lanes). Not a secret: it keeps paths and event content out of the file. Sync and import-free, so no node:crypto in the window. */
export function hash64(text: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

type Listener = () => void;
let desktop: ReadonlyMap<string, number> = new Map();
let companion: ReadonlyMap<string, number> = new Map();
let note: CompanionDismissalNote | null = null;
const listeners = new Set<Listener>();

// Saved dismissals, for this account: by `${by}:${k}`, oldest first. Empty until loaded.
let saved = new Map<string, SavedHint>();
let savedEvents = new Map<string, SavedEvent>();
let account: string | null = null;
let salt: string | null = null;
let persistence: HintDismissalPersistence | null = null;
// Bumped by every clear, so a load or save from before a sign-out or account switch is dropped.
let epoch = 0;
let loading: Promise<void> | null = null;
// Dismissals made while this account's saved ones were being loaded, saved once they are. Only a load in progress
// collects them: a dismissal made while signed out (or after a load found no account) is never saved under the next
// account, and each load starts with none.
let pending: { id: string; at: number; origin: DismissalOrigin; contents: string[]; now: number }[] = [];

const idKey = (id: string) => (salt ? hash64(`${salt}\u0000id\u0000${id}`) : null);
const eventKey = (content: string) => hash64(`${salt}\u0000event\u0000${content}`);
const savedAt = (origin: DismissalOrigin, id: string) => {
  const k = idKey(id);
  return k ? saved.get(`${origin}:${k}`)?.at : undefined;
};
const newest = (...times: (number | undefined)[]) => {
  const known = times.filter((at): at is number => at !== undefined);
  return known.length ? Math.max(...known) : undefined;
};

/** Id to the newest event covered, this run's and the saved ones, for one surface or both. */
class DismissedAt extends Map<string, number> {
  private origins: DismissalOrigin[] = [];
  static of(entries: Iterable<[string, number]>, origins: DismissalOrigin[]) {
    const map = new DismissedAt(entries);
    map.origins = origins;
    return map;
  }
  override get(id: string): number | undefined {
    return newest(super.get(id), ...this.origins.map(origin => savedAt(origin, id)));
  }
  override has(id: string): boolean {
    return this.get(id) !== undefined;
  }
}

let ids: ReadonlySet<string> = new Set();
let companionView: ReadonlyMap<string, number> = DismissedAt.of([], ['companion', 'desktop']);
let merged: ReadonlyMap<string, number> = DismissedAt.of([], ['desktop', 'companion']);

function publish(next: { desktop?: Map<string, number>; companion?: Map<string, number>; note?: CompanionDismissalNote | null; saved?: true }) {
  if (next.desktop) desktop = next.desktop;
  if (next.companion) companion = next.companion;
  if (next.note !== undefined) note = next.note;
  if (next.desktop) ids = new Set(desktop.keys());
  if (next.companion || next.saved) companionView = DismissedAt.of(companion, ['companion', 'desktop']);
  const all = new Map(desktop);
  for (const [id, at] of companion) all.set(id, Math.max(at, all.get(id) ?? -Infinity));
  merged = DismissedAt.of(all, ['desktop', 'companion']);
  for (const listener of [...listeners]) listener();
}

const bounded = <T>(map: Map<string, T>) => {
  while (map.size > MAX_DISMISSED_HINTS) map.delete(map.keys().next().value as string);
  return map;
};

const prune = (now: number) => {
  for (const [key, row] of saved) if (row.exp <= now) saved.delete(key);
  for (const [key, row] of savedEvents) if (row.exp <= now) savedEvents.delete(key);
  bounded(saved);
  bounded(savedEvents);
};

const restore = () => restoreEventTimes(new Map([...savedEvents.values()].map(row => [row.f, row.at])), salt ? eventKey : null);

/** Adds one dismissal to what is saved (salt known), with the content of the event it covered. */
function remember(id: string, at: number, origin: DismissalOrigin, contents: string[], now: number) {
  const k = idKey(id);
  if (!k) return;
  const exp = origin === 'companion' ? at + EXPIRE_MS : now + DESKTOP_KEEP_MS;
  if (exp <= now) return;
  const key = `${origin}:${k}`;
  const before = saved.get(key);
  saved.delete(key);
  saved.set(key, { k, by: origin, at: Math.max(at, before?.at ?? -Infinity), exp: Math.max(exp, before?.exp ?? -Infinity) });
  for (const content of contents) {
    const f = eventKey(content);
    const row = savedEvents.get(f);
    savedEvents.delete(f);
    savedEvents.set(f, { f, at: row ? Math.min(row.at, at) : at, exp: Math.max(exp, row?.exp ?? -Infinity) });
  }
}

function save(now = Date.now()) {
  if (!persistence || !account) return;
  prune(now);
  const payload = { hints: [...saved.values()], events: [...savedEvents.values()] };
  void persistence.save(account, payload).catch(() => { /* main logs; the dismissal still holds until Studio quits */ });
}

/** Composer id to the newest event it was dismissed for, from either surface: the companion's reading. Same object until the next change. */
export function hintDismissals(): ReadonlyMap<string, number> {
  return merged;
}

/** The ids dismissed or answered on the desktop this run, which the composer never offers again this run. Same object until the next change. */
export function dismissedHintIds(): ReadonlySet<string> {
  return ids;
}

/**
 * The dismissals the composer holds per event, composer id to the newest event covered: companion ones, and desktop
 * ones saved before a restart (which cover only their own event's content, see the top). Same object until the next change.
 */
export function companionHintDismissals(): ReadonlyMap<string, number> {
  return companionView;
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

const desktopAt = (id: string) => newest(desktop.get(id), savedAt('desktop', id));
const companionAt = (id: string) => newest(companion.get(id), savedAt('companion', id));

/** Where the hint from the event at `at` was dismissed, read per event (the companion's reading); empty when it was not. */
export function hintDismissalOrigins(id: string, at: number): DismissalOrigin[] {
  return [
    ...((desktopAt(id) ?? -Infinity) >= at ? ['desktop' as const] : []),
    ...((companionAt(id) ?? -Infinity) >= at ? ['companion' as const] : []),
  ];
}

/**
 * Whether the composer already hides the hint from the event at `at`, and because of which surface: a desktop
 * dismissal of that id this run (any event, the composer's rule), a desktop one saved before a restart covering that
 * event, or a companion dismissal covering that event. Null when not.
 */
export function desktopHides(id: string, at: number): DismissalOrigin | null {
  if (desktop.has(id) || (savedAt('desktop', id) ?? -Infinity) >= at) return 'desktop';
  return (companionAt(id) ?? -Infinity) >= at ? 'companion' : null;
}

/**
 * Records a dismissal of composer hint `id` for the event at `at`, made on the desktop (default) or from the companion.
 * False when nothing changed: that surface already dismissed it for that event or a later one. A companion dismissal
 * can carry the project name and hint text for the composer's quiet note (window memory only, never saved).
 */
export function dismissHint(id: string, at: number, origin: DismissalOrigin = 'desktop',
  about?: { projectName: string; text: string }, now = Date.now()): boolean {
  if (!id || !Number.isFinite(at)) return false;
  const current = origin === 'desktop' ? desktop : companion;
  if (((origin === 'desktop' ? desktopAt(id) : companionAt(id)) ?? -Infinity) >= at) return false;
  const next = new Map(current);
  next.delete(id);
  next.set(id, at);
  const contents = eventContentsAt(at);
  if (salt) { remember(id, at, origin, contents, now); save(now); }
  else if (loading) pending = [...pending, { id, at, origin, contents, now }].slice(-MAX_DISMISSED_HINTS);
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

/**
 * A new account starts with nothing dismissed: this run's and the saved ones (main deletes the file on sign-out and
 * account switch). Then the new account's saved ones are read, which after a switch is none.
 */
export function clearHintDismissals() {
  epoch++;
  loading = null;
  pending = [];
  const had = desktop.size || companion.size || note || saved.size || savedEvents.size;
  saved = new Map();
  savedEvents = new Map();
  account = null;
  salt = null;
  restoreEventTimes(new Map(), null);
  if (had) publish({ desktop: new Map(), companion: new Map(), note: null, saved: true });
  // Whichever listener clears last, the signed-in account's saved ones are read again (none while signed out).
  void loadHintDismissals();
}

function parseLoad(value: unknown, now: number): { account: string; salt: string; hints: SavedHint[]; events: SavedEvent[] } | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.account !== 'string' || !ACCOUNT.test(raw.account) || typeof raw.salt !== 'string' || !SALT.test(raw.salt)) return null;
  const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const live = (at: number, exp: number) => exp > now && at <= Math.min(exp, now + AT_SKEW_MS);
  const hints = (Array.isArray(raw.hints) ? raw.hints : []).flatMap((row): SavedHint[] => {
    const { k, by, at, exp } = (row ?? {}) as Record<string, unknown>;
    return typeof k === 'string' && HASH.test(k) && (by === 'desktop' || by === 'companion') && time(at) && time(exp) && live(at, exp)
      ? [{ k, by, at, exp }] : [];
  });
  const events = (Array.isArray(raw.events) ? raw.events : []).flatMap((row): SavedEvent[] => {
    const { f, at, exp } = (row ?? {}) as Record<string, unknown>;
    return typeof f === 'string' && HASH.test(f) && time(at) && time(exp) && live(at, exp) ? [{ f, at, exp }] : [];
  });
  return { account: raw.account, salt: raw.salt, hints, events };
}

/**
 * Reads the signed-in account's saved dismissals (once per account; again after a clear). Signed out, nothing is
 * read and dismissals stay in this run's memory only: they are never saved under the account that signs in next. Never throws: an unreadable answer is treated as none.
 */
export function loadHintDismissals(now: () => number = Date.now): Promise<void> {
  if (!persistence || salt) return Promise.resolve();
  if (loading) return loading;
  const startedIn = epoch;
  const from = persistence;
  // Only what is dismissed from here on can be saved under the account this load finds.
  pending = [];
  const run = (async () => {
    let answer: unknown = null;
    try { answer = await from.load(); } catch { answer = null; }
    if (startedIn !== epoch || persistence !== from) return;
    const at = now();
    const loaded = parseLoad(answer, at);
    // Signed out or unreadable: nothing to save them under, so they stay in this run's memory only.
    if (!loaded) { pending = []; return; }
    account = loaded.account;
    salt = loaded.salt;
    saved = new Map(loaded.hints.sort((a, b) => a.at - b.at).map(row => [`${row.by}:${row.k}`, row]));
    savedEvents = new Map(loaded.events.sort((a, b) => a.at - b.at).map(row => [row.f, row]));
    const early = pending;
    pending = [];
    for (const row of early) remember(row.id, row.at, row.origin, row.contents, row.now);
    prune(at);
    restore();
    if (early.length) save(at);
    publish({ saved: true });
  })().finally(() => { if (loading === run) loading = null; });
  loading = run;
  return run;
}

/** Studio's window registers main's file once at startup (remoteIntent.ts); without it dismissals stay in memory. */
export function setHintDismissalPersistence(next: HintDismissalPersistence | null) {
  persistence = next;
  epoch++;
  loading = null;
}

export function subscribeHintDismissals(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
