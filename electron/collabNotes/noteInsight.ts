/**
 * Note Insight: when a collaborator leaves a new timestamped note on one of the producer's
 * published mixes, say so in the composer the same quiet way as the other proactive hints.
 *
 * Source: Studio already reads published review notes, and only through one endpoint,
 * `GET /desktop/projects/:id/review-notes` (reviewNotes.ts). The window's review-note banner
 * (src/App.tsx) already asks for every cloud-linked project through `review:listNotes` every
 * 20 seconds and on focus, one project at a time (src/lib/reviewNotePollSchedule.ts: longer waits
 * while a project's read fails, nothing while offline). A second poller here would double that traffic
 * for the same answer, so this makes no request of its own: main hands it each answer that read
 * already returned (`observe`), and it works out what is new. No new route, timer or socket.
 *
 * The first answer for a project only records which notes are already there (the baseline), so a
 * note left before Studio started, or before this sign-in, never raises a hint. Afterwards a note
 * is new when its comment id was not seen before. Notes the server marks resolved, or as written by
 * the signed-in account, are recorded and never reported. Without those optional fields Studio
 * cannot tell, and says only what the server returned: who left how many notes, where.
 * A failed read records nothing, so it can neither move the baseline nor raise a hint.
 *
 * New notes are grouped per project, published version and author. A group goes out at once,
 * then at most one hint per group in NOTE_RATE_MS; notes found meanwhile are held and go out
 * together, so a collaborator working through a mix gives one or two hints, not one per note.
 *
 * Privacy: the event carries the author's display name, the version number and id, the first two
 * note times with their text cut to NOTE_TEXT_MAX characters, and a count. No comment ids, player
 * URLs, emails or account ids. Logs carry counts only, never names or note text. Nothing is written
 * to disk and nothing is sent anywhere new.
 */
import crypto from 'node:crypto';
import type { ReviewVersion } from '../reviewNotes';

export const NOTE_RATE_MS = 5 * 60_000;
/** Characters of note text kept in a hint, ellipsis included. */
export const NOTE_TEXT_MAX = 60;
/** Notes named in a hint; the rest are counted. */
export const NOTES_SHOWN = 2;
// Enough for a busy project without growing forever.
const MAX_SEEN_PER_PROJECT = 5000;
const MAX_PROJECTS = 500;
const MAX_ID_LENGTH = 128;

export interface NoteInsightEvent {
  type: 'note_insight';
  projectId: string;
  /** Short hash of the comments this hint covers, so a later group gets its own hint id. */
  key: string;
  /** The display name the server returned, whitespace collapsed. */
  author: string;
  /** Published version id, so Details can pin play_section to this version. */
  versionId: string;
  versionNumber: number;
  /** The earliest moments first, at most NOTES_SHOWN, text cut to NOTE_TEXT_MAX. */
  notes: Array<{ seconds: number; text: string }>;
  /** How many new notes this hint covers, shown or not. */
  count: number;
  measuredAt: string;
}

export interface NoteInsightDeps {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  send: (event: NoteInsightEvent) => void;
  log?: (message: string) => void;
}

export interface NoteInsight {
  /**
   * Passes through one review-notes read Studio was making anyway and returns its answer unchanged.
   * `versionsOf` gives the versions of a good answer, or null for any failure. An answer that
   * arrives after a reset belongs to the old session and is not looked at.
   */
  observe: <T>(projectId: string, read: Promise<T>, versionsOf: (answer: T) => ReviewVersion[] | null) => Promise<T>;
  /** Forgets baselines and held groups, for sign out and account switch. */
  reset: () => void;
}

/** "1:12", the m:ss play_section takes. Fractions of a second are dropped, never rounded up past the note. */
export function noteClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** Whitespace collapsed and cut to `max` characters (code points), ending in an ellipsis when cut. */
export function shortText(text: string, max = NOTE_TEXT_MAX): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('').trimEnd()}\u2026`;
}

type Found = { commentId: string; seconds: number; text: string };
type Group = { projectId: string; versionId: string; versionNumber: number; author: string; notes: Found[] };
type Held = { group: Group; timer: unknown };

const normalAuthor = (name: string) => name.replace(/\s+/gu, ' ').trim();

/**
 * One project's read notes. `ids` maps each comment id to its creation time (ms, or null when the
 * server gave none). Past MAX_SEEN_PER_PROJECT the oldest are forgotten and `floor` keeps the
 * newest creation time forgotten, so a forgotten note read again is still known: anything not in
 * `ids` created at or before `floor`, or with no creation time, counts as seen. A note a
 * collaborator just left is created after every forgotten one, so it is still news.
 */
type Seen = { ids: Map<string, number | null>; floor: number | null };
const createdMs = (value: string | undefined) => {
  const parsed = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export function createNoteInsight(deps: NoteInsightDeps): NoteInsight {
  const log = deps.log ?? (() => undefined);
  /** Comment ids already read per project. A project missing here has no baseline yet. */
  const seen = new Map<string, Seen>();
  const lastSent = new Map<string, number>();
  const held = new Map<string, Held>();
  let generation = 0;

  const groupKey = (group: Pick<Group, 'projectId' | 'versionId' | 'author'>) =>
    `${group.projectId}\u0000${group.versionId}\u0000${group.author.toLowerCase()}`;

  function send(group: Group) {
    lastSent.set(groupKey(group), deps.now());
    const ordered = [...group.notes].sort((a, b) => a.seconds - b.seconds);
    deps.send({
      type: 'note_insight',
      projectId: group.projectId,
      key: crypto.createHash('sha1').update(group.notes.map(note => note.commentId).sort().join('\n')).digest('hex').slice(0, 12),
      author: group.author,
      versionId: group.versionId,
      versionNumber: group.versionNumber,
      notes: ordered.slice(0, NOTES_SHOWN).map(note => ({ seconds: note.seconds, text: note.text })),
      count: group.notes.length,
      measuredAt: new Date(deps.now()).toISOString(),
    });
  }

  /** Sends now, or holds the notes until the group's rate window is up so a run of notes is one hint. */
  function offer(group: Group) {
    const key = groupKey(group);
    const waiting = held.get(key);
    if (waiting) {
      for (const note of group.notes) if (!waiting.group.notes.some(item => item.commentId === note.commentId)) waiting.group.notes.push(note);
      return;
    }
    const last = lastSent.get(key);
    const now = deps.now();
    if (last === undefined || now - last >= NOTE_RATE_MS) { send(group); return; }
    const at = generation;
    const entry: Held = { group, timer: null };
    entry.timer = deps.setTimer(() => {
      if (held.get(key) !== entry) return;
      held.delete(key);
      if (at !== generation) return;
      send(entry.group);
    }, last + NOTE_RATE_MS - now);
    held.set(key, entry);
  }

  /** Records one project's notes; reports the new ones unless this is its baseline. */
  function take(projectId: string, versions: ReviewVersion[]) {
    const known = seen.get(projectId);
    const entry: Seen = known ?? { ids: new Map(), floor: null };
    const { ids } = entry;
    const groups = new Map<string, Group>();
    for (const version of versions) {
      for (const note of version.notes) {
        if (ids.has(note.commentId)) continue;
        const created = createdMs(note.createdAt);
        // Forgotten for room, not new: never re-added, so it cannot push out another and churn.
        if (entry.floor !== null && (created === null || created <= entry.floor)) continue;
        ids.set(note.commentId, created);
        // Baseline: what is already there is not news.
        if (!known) continue;
        if (note.resolved === true || note.authorIsViewer === true) continue;
        const author = normalAuthor(note.author);
        if (!author || version.versionId.length > MAX_ID_LENGTH) continue;
        const group: Group = { projectId, versionId: version.versionId, versionNumber: version.versionNumber, author, notes: [] };
        const key = groupKey(group);
        const found = groups.get(key) ?? group;
        found.notes.push({ commentId: note.commentId, seconds: note.timestampSeconds, text: shortText(note.text) });
        groups.set(key, found);
      }
    }
    // Bounded memory: forget the oldest notes by creation time (untimed first) and raise the floor.
    if (ids.size > MAX_SEEN_PER_PROJECT) {
      const oldest = [...ids].sort((a, b) => (a[1] === null ? (b[1] === null ? 0 : -1) : b[1] === null ? 1 : a[1] - b[1])).slice(0, ids.size - MAX_SEEN_PER_PROJECT);
      for (const [id, created] of oldest) {
        ids.delete(id);
        entry.floor = Math.max(entry.floor ?? -Infinity, created ?? -Infinity);
      }
    }
    seen.delete(projectId);
    seen.set(projectId, entry);
    if (seen.size > MAX_PROJECTS) seen.delete(seen.keys().next().value as string);
    if (groups.size) log(`[note-insight] ${groups.size} new note group(s)`);
    for (const group of groups.values()) offer(group);
  }

  return {
    async observe(projectId, read, versionsOf) {
      const at = generation;
      const answer = await read;
      try {
        const versions = at === generation ? versionsOf(answer) : null;
        if (versions) take(projectId, versions);
      } catch (error) {
        // Watching must never break the read it rides on.
        log(`[note-insight] skipped an answer: ${(error as Error)?.name ?? 'error'}`);
      }
      return answer;
    },
    reset() {
      generation++;
      for (const entry of held.values()) deps.clearTimer(entry.timer);
      held.clear();
      seen.clear();
      lastSent.clear();
    },
  };
}
