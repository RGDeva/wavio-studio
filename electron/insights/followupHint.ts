/**
 * Follow-up hint: when Bounce Insight finishes measuring a new full mix or master of a project that has
 * an open collaborator note on a version Studio published, run note_followup's comparison for that
 * note and that render and, when it measured, send one quiet composer hint:
 *   "Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?"
 *
 * Read-only. It adds no measuring logic of its own: the note, the published render, the newer render,
 * the stretch and the numbers are note_followup's (noteFollowup.ts), measured by Mix Check's analyser at
 * background priority. Bounce Insight's whole-file measurement is not reused because note_followup
 * measures the stretch around the note, not the whole file. The rules:
 *   - Only a full mix or master (noteFollowup.ts isFullRender, on the indexed row) that was written
 *     during this app run: a render that had a live watcher event, or whose modified time is after the
 *     run started. A render found by the folder scan with an older modified time was already on disk
 *     before Studio started, so it is never "just bounced" (the take insight and watcher fromScan rule).
 *   - Only when note_followup's comparison is measured and compared exactly this render. Anything it
 *     cannot compare (no publish record, the published file changed, no stretch, a newer render it picks
 *     instead) is silence, not a refusal hint: the producer asked nothing.
 *   - At most one hint per (project, note, render checksum), and at most one attempt per (project,
 *     render checksum), so a save or a rescan never repeats it.
 *   - Review notes are read through the shared published read (the same GET next_fixes and the window's
 *     20 s check make). A read any of those made in the last NOTES_REUSE_MS is reused; otherwise this
 *     pass waits until that read is NOTES_REUSE_MS old and reads once. One read per bounce at most, and
 *     never a second read of a project within NOTES_REUSE_MS of the last one Studio made. No poller.
 *
 * Desktop composer only: the event goes to the window on 'watcher:event' and is not written to the
 * insight log, so recent_insights, next_fixes and the phone never see it. note_followup can measure the
 * same thing again on request. Names only, never paths, in what the hint shows.
 */
import { noteFollowup, isFullRender, selectNote, type NoteFollowupDeps, type SelectedNote } from './noteFollowup';
import type { NotesRead } from './nextFixes';
import type { InsightSnapshot } from './insightLog';
import type { MixFileRow } from '../mixCheck/mixCheck';

export const FOLLOWUP_INSIGHT_TYPE = 'followup_insight';
/** A published review-notes read this recent is reused: the window poll's per-project floor (REVIEW_POLL_BASE_MS). */
export const NOTES_REUSE_MS = 20_000;
/** Bounce Insight can finish before the indexer has the row; wait this long for it, then stay quiet. */
export const INDEX_WAIT_MS = 30_000;
export const INDEX_POLL_MS = 2_000;
const MAX_REMEMBERED = 500;

export type FollowupHintEvent = {
  type: typeof FOLLOWUP_INSIGHT_TYPE;
  projectId: string;
  /** The bounce's path, so the composer can match the plain bounce hint it replaces. Not shown. */
  filePath: string;
  fileName: string;
  /** One per (note, render content), for the composer's dismissal. */
  key: string;
  author: string;
  versionNumber: number;
  noteSeconds: number;
  /** Newer minus published over the note's stretch; null when unavailable. */
  loudnessDeltaLu: number | null;
  truePeakDeltaDb: number | null;
  /** Short tags for note_followup's caveats: 'format changed', 'mono and stereo', 'lengths differ'. */
  caveats: string[];
};

export type BounceMeasured = { projectId: string; filePath: string; fileName: string };

export type FollowupHintDeps = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The signed-in session, or null when signed out. */
  session: () => string | null;
  /** When this app run started; a render modified before it and seen only by a scan was already on disk. */
  runStartedAt: number;
  projectName: (projectId: string) => string | null;
  projectFiles: (projectId: string) => MixFileRow[];
  /** The file's modified time in ms, or null when it cannot be read. */
  modifiedAt: (filePath: string) => Promise<number | null>;
  /** The shared published review-notes read (it reports back through notesObserved too). */
  readNotes: (projectId: string) => Promise<NotesRead>;
  /** note_followup's own dependencies, minus the notes read, which this pass supplies. */
  published: (projectId: string, versionId: string) => ReturnType<NoteFollowupDeps['published']>;
  insights: (projectId: string) => InsightSnapshot;
  hash: NoteFollowupDeps['hash'];
  probe: NoteFollowupDeps['probe'];
  measure: NoteFollowupDeps['measure'];
  send: (event: FollowupHintEvent) => void;
  log?: (message: string) => void;
};

/** "format changed", "mono and stereo", "lengths differ" for note_followup's caveat sentences; an unreadable other render is left to Details. */
export function caveatTags(caveats: string[]): string[] {
  const tags: string[] = [];
  for (const caveat of caveats) {
    if (/^Format changed\b/.test(caveat)) tags.push('format changed');
    else if (/ is mono and .* is stereo\b/.test(caveat)) tags.push('mono and stereo');
    else if (/\bdiffer in length\b/.test(caveat)) tags.push('lengths differ');
  }
  return [...new Set(tags)];
}

export function createFollowupHint(deps: FollowupHintDeps) {
  const log = deps.log ?? (() => undefined);
  let generation = 0;
  // Paths with a live (not scan) bounce event this run.
  const live = new Set<string>();
  // (project, checksum) already tried, and (project, note, checksum) already hinted.
  const attempted = new Set<string>();
  const sent = new Set<string>();
  // The last published notes read per project, from any caller, and when any read was last made.
  const lastNotes = new Map<string, { at: number; notes: NotesRead }>();
  const lastReadAt = new Map<string, number>();
  let chain: Promise<void> = Promise.resolve();

  const remember = (set: Set<string>, key: string) => {
    set.add(key);
    if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value as string);
  };

  /** A read with a note this pass could follow up: an open note on a version Studio has a publish record for. */
  const usable = (projectId: string, notes: NotesRead) => {
    if (notes.status !== 'read') return false;
    const selected = selectNote(notes.versions);
    return !('status' in selected) && deps.published(projectId, selected.version.versionId) !== null;
  };

  async function notesFor(projectId: string, current: () => boolean): Promise<NotesRead | null> {
    const recent = lastNotes.get(projectId);
    if (recent && deps.now() - recent.at < NOTES_REUSE_MS && usable(projectId, recent.notes)) return recent.notes;
    const before = lastReadAt.get(projectId);
    if (before !== undefined && deps.now() - before < NOTES_REUSE_MS) {
      await deps.sleep(before + NOTES_REUSE_MS - deps.now());
      if (!current()) return null;
      // Someone else (the window's check, a question) read while this waited: use theirs.
      const newer = lastNotes.get(projectId);
      if (newer && newer.at > before && deps.now() - newer.at < NOTES_REUSE_MS) return newer.notes;
    }
    const notes = await deps.readNotes(projectId);
    if (!current()) return null;
    observe(projectId, notes);
    return notes;
  }

  function observe(projectId: string, notes: NotesRead) {
    const at = deps.now();
    lastReadAt.set(projectId, at);
    lastNotes.set(projectId, { at, notes });
  }

  async function indexedRow(projectId: string, filePath: string, current: () => boolean): Promise<MixFileRow | null> {
    for (let waited = 0; ; waited += INDEX_POLL_MS) {
      const row = deps.projectFiles(projectId).find(file => file.file_path === filePath && file.local_status !== 'missing');
      if (row) return row;
      if (waited >= INDEX_WAIT_MS) return null;
      await deps.sleep(INDEX_POLL_MS);
      if (!current()) return null;
    }
  }

  async function run(event: BounceMeasured, started: number): Promise<void> {
    const session = deps.session();
    if (!session || started !== generation) return;
    const current = () => started === generation && deps.session() === session;
    const projectName = deps.projectName(event.projectId);
    if (!projectName) return;
    const row = await indexedRow(event.projectId, event.filePath, current);
    if (!row || !isFullRender(row)) return;
    if (!live.has(event.filePath)) {
      const modified = await deps.modifiedAt(event.filePath);
      if (!current() || modified === null || modified < deps.runStartedAt) return;
    }
    const checksum = await deps.hash(event.filePath);
    if (!current() || !checksum) return;
    const tried = `${event.projectId}|${checksum}`;
    if (attempted.has(tried)) return;
    remember(attempted, tried);

    const notes = await notesFor(event.projectId, current);
    if (!notes || !usable(event.projectId, notes)) return;
    let selected: SelectedNote | null = null;
    const result = await noteFollowup({
      notes: async () => notes,
      published: versionId => deps.published(event.projectId, versionId),
      insights: () => deps.insights(event.projectId),
      projectFiles: () => deps.projectFiles(event.projectId),
      hash: deps.hash, probe: deps.probe, measure: deps.measure,
      current, now: deps.now,
    }, { projectName, remote: false, onSelected: picked => { selected = picked; } });
    if (!current()) return;
    if ('status' in result) {
      log(`[followup-hint] no hint for ${event.fileName}: ${result.status}`);
      return;
    }
    const picked = selected as SelectedNote | null;
    const { facts } = result;
    // note_followup compares the newest render after the publish; a hint about this bounce must be about
    // this file. By path: two renders with the same name in different folders are different files.
    if (!picked || facts.newerFilePath !== event.filePath) return;
    // Details fills "Draft a reply to <author>'s note", which selects by that author: offer it only when
    // that selection is this same note, so the one click never comes back ambiguous or about another note.
    const routed = notes.status === 'read' ? selectNote(notes.versions, facts.author) : null;
    if (!routed || 'status' in routed || routed.note.commentId !== picked.note.commentId) return;
    if (facts.loudnessDeltaLu === null && facts.truePeakDeltaDb === null) return;
    const key = `${event.projectId}|${picked.note.commentId}|${checksum}`;
    if (sent.has(key)) return;
    remember(sent, key);
    deps.send({
      type: FOLLOWUP_INSIGHT_TYPE,
      projectId: event.projectId,
      filePath: event.filePath,
      fileName: event.fileName,
      key: `${picked.note.commentId}:${checksum.slice(0, 12)}`,
      author: facts.author,
      versionNumber: facts.versionNumber,
      noteSeconds: facts.noteSeconds,
      loudnessDeltaLu: facts.loudnessDeltaLu,
      truePeakDeltaDb: facts.truePeakDeltaDb,
      caveats: caveatTags(facts.caveats),
    });
  }

  return {
    /** Every watcher event; only bounce_detected is read, to tell a live write from a folder scan. */
    watcherEvent(event: unknown): void {
      if (!event || typeof event !== 'object') return;
      const raw = event as Record<string, unknown>;
      if (raw.type !== 'bounce_detected' || typeof raw.filePath !== 'string' || raw.fromScan === true) return;
      remember(live, raw.filePath);
    },
    /**
     * A published review-notes read Studio is starting for a project. Call the returned function with
     * its answer, so a recent one is reused. An answer that lands after reset() (sign out, account
     * switch) belongs to the account before it and is dropped, never cached for the next one.
     */
    notesObserved(projectId: string): (notes: NotesRead) => void {
      const started = generation;
      return notes => { if (started === generation) observe(projectId, notes); };
    },
    /** Bounce Insight measured a render. Runs one at a time, never throws. */
    bounceMeasured(event: BounceMeasured): Promise<void> {
      const started = generation;
      const next = chain.then(() => run(event, started)).catch(error => {
        log(`[followup-hint] failed: ${event.fileName}: ${(error as Error)?.message ?? error}`);
      });
      chain = next;
      return next;
    },
    /** Sign out or account switch: nothing in flight is sent and the next account starts fresh. */
    reset(): void {
      generation++;
      live.clear();
      attempted.clear();
      sent.clear();
      lastNotes.clear();
      lastReadAt.clear();
    },
  };
}
