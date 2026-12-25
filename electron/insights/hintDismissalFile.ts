/**
 * Hint dismissals that survive a Studio restart: one small JSON file in Studio's user data folder, main process only.
 *
 * The window keeps the dismissal rules (src/lib/hintDismissalStore.ts); this file only stores what it needs to apply
 * them again after a restart, and the companion's per-project dismissal cap (dismissHint.ts createDismissalLimit):
 *   - hints:  { k, by, at, exp }  k is a salted 64-bit hash of the composer's hint id (which can hold a render's path),
 *             `by` is desktop or companion, `at` the time of the event it covered, `exp` when it lapses.
 *   - events: { f, at, exp }      f is a salted hash of the dismissed event's content, so the same event arriving again
 *             after a restart gets its first receipt time back (src/lib/hintEventTime.ts) and the dismissal still covers it.
 *   - caps:   { p, t }            a project id and the times companion dismissals reached the desktop, last 10 minutes.
 * Never a path, a project or file name, hint text, a token or an account id: the account is the window's opaque handle
 * (projectLinkService toRendererAccountHandle), the salt is random per account and per file.
 *
 * Bounded and safe: everything the window sends is checked against these shapes and anything else is dropped; expired
 * entries are pruned on load and on every write, and so is any whose event time `at` is after its own `exp` or more
 * than AT_SKEW_MS ahead of the clock; at most HINT_FILE_MAX hints and events (oldest dropped first) and
 * CAP_PROJECTS_MAX projects. Writes go to a temporary file in the same folder and are renamed over the old one, so a
 * crash leaves the old file or the new one, never half of one; temporary files left by a crash are removed on the first
 * read and on clear. A file over HINT_FILE_MAX_BYTES is not read at all. A file that cannot be read or parsed, or
 * belongs to another account, is ignored and replaced on the next write; the log says so without any of its content.
 * With nothing saved and no file yet, a load writes nothing. Nothing here throws to the caller.
 *
 * Scoped to one signed-in account: sign-out and account switches delete the file (main.ts clearDesktopSession and
 * captureAccountId), and a file written for another account is never read.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const HINT_FILE_NAME = 'hint-dismissals.json';
/** Far more than a producer dismisses between restarts; only a runaway loop could reach it. Oldest dropped first. */
export const HINT_FILE_MAX = 500;
/** Projects with companion dismissals inside the cap window. */
export const CAP_PROJECTS_MAX = 200;
/** Never keep anything longer than this, whatever the window asks (a desktop dismissal is kept for a day). */
export const HINT_FILE_TTL_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** dismissHint.ts COMPANION_DISMISSALS_WINDOW_MS and COMPANION_DISMISSALS_MAX, repeated so this module stays standalone. */
const CAP_WINDOW_MS = 10 * 60 * 1000;
const CAP_TIMES_MAX = 6;
/** An event time may be at most this far ahead of the clock (and never after its own `exp`); anything later is dropped. */
export const AT_SKEW_MS = 60_000;
/** A real file is well under 100 KB (500 hints, 500 events, 200 projects); anything bigger is ignored unread. */
export const HINT_FILE_MAX_BYTES = 256 * 1024;

const HASH = /^[0-9a-f]{16}$/;
const SALT = /^[0-9a-f]{32}$/;
const ACCOUNT = /^acct_[0-9a-f]{20}$/;
// Studio's project ids are UUIDs; anything else (a name, a path) is never stored.
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type FileHint = { k: string; by: 'desktop' | 'companion'; at: number; exp: number };
export type FileEvent = { f: string; at: number; exp: number };
type FileCap = { p: string; t: number[] };
type FileState = { v: 1; account: string; salt: string; hints: FileHint[]; events: FileEvent[]; caps: FileCap[] };

/** What the window gets on load: its account's salt and live entries, or no account (signed out). */
export type LoadAnswer = { account: string; salt: string; hints: FileHint[]; events: FileEvent[] } | { account: null };

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
/** Live and believable: not expired, kept no longer than the ceiling, and its event not after its expiry or in the future. */
const isLive = (at: number, exp: number, now: number) => exp > now && exp <= now + HINT_FILE_TTL_MAX_MS && at <= Math.min(exp, now + AT_SKEW_MS);

function cleanHints(value: unknown, now: number): FileHint[] {
  if (!Array.isArray(value)) return [];
  const rows = new Map<string, FileHint>();
  for (const row of value.slice(-HINT_FILE_MAX * 2)) {
    const { k, by, at, exp } = (row ?? {}) as Record<string, unknown>;
    if (typeof k !== 'string' || !HASH.test(k) || (by !== 'desktop' && by !== 'companion') || !isTime(at) || !isTime(exp)) continue;
    if (!isLive(at, exp, now)) continue;
    rows.delete(`${by}:${k}`);
    rows.set(`${by}:${k}`, { k, by, at, exp });
  }
  return [...rows.values()].slice(-HINT_FILE_MAX);
}

function cleanEvents(value: unknown, now: number): FileEvent[] {
  if (!Array.isArray(value)) return [];
  const rows = new Map<string, FileEvent>();
  for (const row of value.slice(-HINT_FILE_MAX * 2)) {
    const { f, at, exp } = (row ?? {}) as Record<string, unknown>;
    if (typeof f !== 'string' || !HASH.test(f) || !isTime(at) || !isTime(exp)) continue;
    if (!isLive(at, exp, now)) continue;
    rows.delete(f);
    rows.set(f, { f, at, exp });
  }
  return [...rows.values()].slice(-HINT_FILE_MAX);
}

function cleanCaps(value: unknown, now: number): FileCap[] {
  if (!Array.isArray(value)) return [];
  const rows = new Map<string, FileCap>();
  for (const row of value.slice(-CAP_PROJECTS_MAX * 2)) {
    const { p, t } = (row ?? {}) as Record<string, unknown>;
    if (typeof p !== 'string' || !PROJECT_ID.test(p) || !Array.isArray(t)) continue;
    const times = t.filter((at): at is number => isTime(at) && at > now - CAP_WINDOW_MS && at <= now + 1000).slice(-CAP_TIMES_MAX);
    rows.delete(p);
    if (times.length) rows.set(p, { p, t: times });
  }
  return [...rows.values()].slice(-CAP_PROJECTS_MAX);
}

export type HintDismissalFileDeps = {
  /** Studio's user data folder (app.getPath('userData')). */
  dir: string;
  now?: () => number;
  /** One line, never any of the file's content. */
  log?: (message: string) => void;
};

export function createHintDismissalFile(deps: HintDismissalFileDeps) {
  const now = deps.now ?? Date.now;
  const file = path.join(deps.dir, HINT_FILE_NAME);
  const log = (message: string) => { try { deps.log?.(`[hint-dismissals] ${message}`); } catch { /* logging never breaks Studio */ } };
  // What the file holds, read once; null until read. A file for another account reads as nothing.
  let cached: FileState | null = null;
  let read = false;
  let stale = false;
  // Whether a file was there when it was read (readable or not), so an empty first load need not write one.
  let existed = false;

  /** Temporary files a crash or a failed rename left behind (`<file>.<pid>.<hex>.tmp`). Never throws. */
  const sweepTemps = () => {
    let names: string[] = [];
    try { names = fs.readdirSync(deps.dir); } catch { return; }
    for (const name of names) {
      if (!name.startsWith(`${HINT_FILE_NAME}.`) || !name.endsWith('.tmp')) continue;
      try { fs.rmSync(path.join(deps.dir, name), { force: true }); } catch { log('could not remove a leftover temporary file'); }
    }
  };

  const readFile = (): FileState | null => {
    if (read) return cached;
    read = true;
    existed = false;
    sweepTemps();
    let text: string;
    try {
      const size = fs.statSync(file).size;
      existed = true;
      if (size > HINT_FILE_MAX_BYTES) { log('the file is too large to be saved dismissals; ignoring it'); return cached = null; }
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') { existed = true; log('could not read the file; starting with no saved dismissals'); }
      return cached = null;
    }
    try {
      const raw = JSON.parse(text) as Record<string, unknown>;
      if (!raw || typeof raw !== 'object' || raw.v !== 1 || typeof raw.account !== 'string' || !ACCOUNT.test(raw.account)
        || typeof raw.salt !== 'string' || !SALT.test(raw.salt)) throw new Error('shape');
      const at = now();
      cached = { v: 1, account: raw.account, salt: raw.salt, hints: cleanHints(raw.hints, at), events: cleanEvents(raw.events, at), caps: cleanCaps(raw.caps, at) };
      // Expired or malformed entries were dropped: the next load writes the file again without them.
      const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
      stale = count(raw.hints) !== cached.hints.length || count(raw.events) !== cached.events.length || count(raw.caps) !== cached.caps.length;
    } catch {
      log('the file is not readable as saved dismissals; ignoring it');
      cached = null;
    }
    return cached;
  };

  const write = (state: FileState) => {
    cached = state;
    read = true;
    stale = false;
    const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(deps.dir, { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
      existed = true;
    } catch {
      log('could not save dismissals; they hold until Studio quits');
      try { fs.rmSync(temp, { force: true }); } catch { /* nothing to clean */ }
    }
  };

  /** This account's state, pruned: the file's when it is this account's, otherwise a fresh one with a new salt. */
  const stateFor = (account: string): FileState => {
    const at = now();
    const current = readFile();
    if (current && current.account === account) {
      return { ...current, hints: cleanHints(current.hints, at), events: cleanEvents(current.events, at), caps: cleanCaps(current.caps, at) };
    }
    return { v: 1, account, salt: randomBytes(16).toString('hex'), hints: [], events: [], caps: [] };
  };

  return {
    file,
    /** The window's saved dismissals for `account` (the opaque handle), or no account when signed out. */
    load(account: string | null): LoadAnswer {
      if (!account || !ACCOUNT.test(account)) return { account: null };
      const before = readFile();
      const state = stateFor(account);
      // Nothing saved and no file: keep the new salt in memory and write nothing until there is something to save.
      if (!before && !existed) cached = state;
      // A new salt over an unreadable or another account's file, or pruned entries: write now so the file matches what the window holds.
      else if (stale || !before || before.account !== account || before.hints.length !== state.hints.length || before.events.length !== state.events.length) write(state);
      else cached = state;
      return { account, salt: state.salt, hints: state.hints, events: state.events };
    },
    /**
     * Replaces the window's hints and events for `account`. False when nothing was written: signed out, another
     * account than the window loaded for (a save racing an account switch), or a payload that is not an object.
     */
    save(account: string | null, forAccount: unknown, payload: unknown): boolean {
      if (!account || !ACCOUNT.test(account) || forAccount !== account) return false;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
      const at = now();
      const state = stateFor(account);
      const body = payload as Record<string, unknown>;
      write({ ...state, hints: cleanHints(body.hints, at), events: cleanEvents(body.events, at) });
      return true;
    },
    /** When companion dismissals reached the desktop for this project in the cap window, oldest first. */
    capTimes(account: string | null, projectId: string): number[] {
      if (!account || !ACCOUNT.test(account) || !PROJECT_ID.test(projectId)) return [];
      const current = readFile();
      if (!current || current.account !== account) return [];
      return cleanCaps(current.caps, now()).find(row => row.p === projectId)?.t ?? [];
    },
    /** Saves the cap window's times for one project. */
    saveCapTimes(account: string | null, projectId: string, times: readonly number[]) {
      if (!account || !ACCOUNT.test(account) || !PROJECT_ID.test(projectId)) return;
      const state = stateFor(account);
      write({ ...state, caps: cleanCaps([...state.caps.filter(row => row.p !== projectId), { p: projectId, t: [...times] }], now()) });
    },
    /** Sign-out and account switch: the file goes, so no other account ever reads these. */
    clear() {
      cached = null;
      read = true;
      existed = false;
      try { fs.rmSync(file, { force: true }); } catch { log('could not remove the saved dismissals file'); }
      sweepTemps();
    },
  };
}
export type HintDismissalFile = ReturnType<typeof createHintDismissalFile>;
