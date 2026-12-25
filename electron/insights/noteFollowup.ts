/**
 * Note follow-up: the answer behind "Did I address Maya's note?", "Did I fix Maya's note on Glass
 * Harbor?" and "What changed since Maya's note?".
 *
 * Read-only. It finds the collaborator's most recent open note, the exact local file the noted
 * version was published from, and a newer local render, then measures both over the same stretch
 * around the note's moment and reports the measured differences. Nothing else:
 *   - The note comes from the published review notes read next_fixes uses (readNotes), filtered by
 *     the same rules: resolved notes and the producer's own notes are left out when the server says
 *     so, and when it does not say whether a note is resolved only the newest published version's
 *     notes count (nextFixes.ts notesFromRead).
 *   - The older render is the file Studio recorded when it published that version (publish_records,
 *     insights/publishRecord.ts), used only while it still hashes to the sha256 Studio published.
 *     The server's notes carry no audio identity, so without that record Wavi does not know which
 *     file the collaborator heard, and says so instead of guessing from names or dates.
 *   - The newer render is a render of the same project that Bounce Insight measured, or that Studio
 *     indexed, after the publish. Same kind as the published file (a mix for a mix, a master for a
 *     master), hashed too, and skipped when it is byte-identical to the published audio.
 *   - Both are measured by Mix Check's own analyser over the note's time plus or minus 12 seconds,
 *     clamped to both files (analysis.ts startSeconds and endSeconds).
 *
 * The receipt states measurements only. It never says the note is resolved, and never says a vocal
 * or any instrument changed: Wavi measures the whole mix, so it says that and asks the producer to
 * listen. File names only, never paths.
 */
import type { MixAnalysis, MixAnalysisFailure } from '../mixCheck/analysis';
import { renderReason, type MixFileRow } from '../mixCheck/mixCheck';
import { LOUDNESS_SAME_LU, TRUE_PEAK_SAME_DB } from '../mixCheck/mixVersions';
import { noteClock, shortText } from '../collabNotes/noteInsight';
import type { ReviewNote, ReviewVersion } from '../reviewNotes';
import { intentRoutesExactly, type ExactRoute } from '../agentRoute';
import { clock, type InsightSnapshot } from './insightLog';
import { isMasterName, type NotesRead } from './nextFixes';

/** Seconds measured on each side of the note's moment. */
export const NOTE_WINDOW_SECONDS = 12;
/** A stretch shorter than this is too little audio to compare. One 400 ms loudness block needs far less, but a second is the least a listener can judge. */
export const MIN_WINDOW_SECONDS = 1;
export const CANT_HEAR = 'Wavi can\u2019t hear individual instruments; listen to confirm.';

/** What main resolved from the publish record: names for the receipt, the path for measuring only. */
export type PublishedRender = {
  versionNumber: number | null;
  fileName: string;
  checksum: string;
  publishedAt: string;
  /** Absolute path inside the project folder, or null when the recorded path no longer resolves there. */
  filePath: string | null;
};

type Failure = { status: 'not_found' | 'unavailable' | 'ambiguous' | 'denied'; reason: string; evidence?: string[] };
type Measurement = MixAnalysis | MixAnalysisFailure;

export interface NoteFollowupDeps {
  /** The published review notes read, as next_fixes reads it. */
  notes: () => Promise<NotesRead>;
  /** The publish record for one published version of this project, for the signed-in account. Null when none. */
  published: (versionId: string) => PublishedRender | null;
  insights: () => InsightSnapshot;
  projectFiles: () => MixFileRow[];
  /** sha256 of a file, or null when it cannot be read. */
  hash: (filePath: string) => Promise<string | null>;
  /** Length of a WAV or AIFF render from its header. */
  probe: (filePath: string) => Promise<{ durationSeconds: number } | MixAnalysisFailure>;
  /** Mix Check's analyser over one stretch of a file. */
  measure: (filePath: string, window: { startSeconds: number; endSeconds: number }) => Promise<Measurement>;
  /** The composer's matcher through the window; a play command is offered only when it routes exactly. */
  matchIntent?: (text: string) => Promise<unknown>;
  /** False once the Studio session changed; checked after every wait. */
  current: () => boolean;
  now: () => number;
}

const normalizeName = (name: string) => name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/\u2019/g, "'");
const time = (value: string | null | undefined) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const SHA256 = /^[a-f0-9]{64}$/;
const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;
const baseName = (value: string) => value.trim().split(/[\\/]/).filter(Boolean).pop() ?? '';
const versionLabel = (versionNumber: number) => `published v${versionNumber}`;

export type SelectedNote = { note: ReviewNote; version: ReviewVersion; author: string };

/**
 * The collaborator's most recent open note: newest written first, then the newer version, then the
 * later moment. Open means what next_fixes counts as open. Without an author, any collaborator's.
 */
export function selectNote(versions: ReviewVersion[], author?: string): SelectedNote | Failure {
  const wanted = author ? normalizeName(author) : '';
  const latest = Math.max(0, ...versions.map(version => version.versionNumber));
  const open: SelectedNote[] = [];
  const authors = new Set<string>();
  for (const version of versions) {
    for (const note of version.notes) {
      if (note.resolved === true || note.authorIsViewer === true) continue;
      if (note.resolved !== false && version.versionNumber !== latest) continue;
      const name = note.author.replace(/\s+/gu, ' ').trim();
      const candidate = normalizeName(name);
      if (!candidate || (wanted && candidate !== wanted && !candidate.startsWith(`${wanted} `))) continue;
      authors.add(candidate);
      open.push({ note, version, author: name });
    }
  }
  if (wanted && authors.size > 1) {
    return { status: 'ambiguous', reason: `More than one collaborator matches \u201c${author}\u201d: ${[...new Set(open.map(item => item.author))].join(', ')}. Use the full name.` };
  }
  if (!open.length) return { status: 'not_found', reason: '' };
  open.sort((a, b) => (time(b.note.createdAt) ?? -Infinity) - (time(a.note.createdAt) ?? -Infinity)
    || b.version.versionNumber - a.version.versionNumber || b.note.timestampSeconds - a.note.timestampSeconds);
  return open[0];
}

export type RenderCandidate = { file: MixFileRow; at: number; source: 'bounce_insight' | 'index' };

/**
 * Renders of the project newer than the publish, newest first: Bounce Insight's entries measured
 * after it (named by file name, so a name that matches no single indexed file is skipped) and indexed
 * renders modified after it. Same kind as the published file; never the published file itself.
 */
export function newerRenders(input: { snapshot: InsightSnapshot; files: MixFileRow[]; published: PublishedRender }): RenderCandidate[] {
  const { snapshot, files, published } = input;
  const since = time(published.publishedAt) ?? Infinity;
  const master = isMasterName(published.fileName);
  const usable = files.filter(file => file.local_status !== 'missing' && MEASURABLE.test(file.file_name)
    && file.file_path !== published.filePath && renderReason(file) !== null && isMasterName(file.file_name) === master);
  const found = new Map<string, RenderCandidate>();
  const add = (candidate: RenderCandidate) => {
    const known = found.get(candidate.file.id);
    if (!known || known.at < candidate.at) found.set(candidate.file.id, candidate);
  };
  for (const entry of snapshot.entries) {
    if (entry.kind !== 'bounce') continue;
    const at = time(entry.measuredAt);
    if (at === null || at <= since) continue;
    const named = usable.filter(file => file.file_name === baseName(entry.fileName));
    if (named.length === 1) add({ file: named[0], at, source: 'bounce_insight' });
  }
  for (const file of usable) {
    const at = time(file.modified_at);
    if (at !== null && at > since) add({ file, at, source: 'index' });
  }
  return [...found.values()].sort((a, b) => b.at - a.at || a.file.file_name.localeCompare(b.file.file_name));
}

/** The note's moment plus or minus NOTE_WINDOW_SECONDS, clamped to both files. */
export function noteWindow(seconds: number, durations: [number, number]): { startSeconds: number; endSeconds: number; clamped: boolean } | { shortest: number } {
  const shortest = Math.min(...durations);
  const wantedStart = Math.max(0, seconds - NOTE_WINDOW_SECONDS);
  const wantedEnd = seconds + NOTE_WINDOW_SECONDS;
  const endSeconds = Math.min(wantedEnd, shortest);
  if (seconds >= shortest || endSeconds - wantedStart < MIN_WINDOW_SECONDS) return { shortest };
  return { startSeconds: wantedStart, endSeconds, clamped: endSeconds < wantedEnd || wantedStart > seconds - NOTE_WINDOW_SECONDS };
}

/** "1.8 LU quieter than", "about as loud as (within 0.5 LU)". Null when either loudness is unavailable. */
export function loudnessWords(newer: number | null, older: number | null): string | null {
  if (newer === null || older === null) return null;
  const delta = newer - older;
  if (Math.abs(delta) < LOUDNESS_SAME_LU) return `about as loud as (within ${LOUDNESS_SAME_LU} LU)`;
  return `${one(Math.abs(delta))} LU ${delta > 0 ? 'louder' : 'quieter'} than`;
}

/** "its true peak is 0.9 dB lower", "its true peak is about the same (within 0.5 dB)". */
export function truePeakWords(newer: number | null, older: number | null): string | null {
  if (newer === null || older === null) return null;
  const delta = newer - older;
  if (Math.abs(delta) < TRUE_PEAK_SAME_DB) return `its true peak is about the same (within ${TRUE_PEAK_SAME_DB} dB)`;
  return `its true peak is ${one(Math.abs(delta))} dB ${delta > 0 ? 'higher' : 'lower'}`;
}

const lufs = (value: number | null) => (value === null ? 'unavailable' : `${one(value)} LUFS`);
const dbtp = (value: number | null) => (value === null ? 'unavailable' : `${Number(one(value)) > 0 ? '+' : ''}${one(value)} dBTP`);

/** The measured sentence and the evidence lines. Pure, so the wording is tested. */
export function followupReceipt(input: {
  projectName: string;
  selected: SelectedNote;
  published: PublishedRender;
  newer: { fileName: string; checksum: string; at: number; source: RenderCandidate['source'] };
  window: { startSeconds: number; endSeconds: number; clamped: boolean };
  older: MixAnalysis;
  newerAnalysis: MixAnalysis;
  skippedSame: string[];
  next?: string;
  now: number;
}): { summary: string; evidence: string[] } {
  const { selected, published, newer, window, older, newerAnalysis, next, now } = input;
  const label = versionLabel(selected.version.versionNumber);
  const moment = noteClock(selected.note.timestampSeconds);
  const span = `${noteClock(window.startSeconds)} to ${noteClock(window.endSeconds)}`;
  const loud = loudnessWords(newerAnalysis.loudness.integratedLufs, older.loudness.integratedLufs);
  const peak = truePeakWords(newerAnalysis.peaks.truePeakDbtp, older.peaks.truePeakDbtp);
  const olderName = `${published.fileName}, the file Studio published as v${selected.version.versionNumber}`;
  const measured = loud
    ? `${newer.fileName} is ${loud} ${olderName}${peak ? `, and ${peak}` : ''}`
    : `${newer.fileName}'s loudness could not be compared with ${olderName} (${newerAnalysis.loudness.unavailableReason ?? older.loudness.unavailableReason ?? 'too quiet to gate'})${peak ? `; ${peak}` : ''}`;
  const clampedNote = window.clamped ? ', clamped to the files' : '';
  const stop = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
  const summary = `${selected.author}'s note on ${label} at ${moment}: \u201c${shortText(selected.note.text)}\u201d. `
    + `Around ${moment} (${span}${clampedNote}), ${measured}. ${CANT_HEAR}${next ? ` Next: ${stop(next)}` : ''}`;
  const section = (analysis: MixAnalysis) => `${lufs(analysis.loudness.integratedLufs)} integrated over the stretch, short-term max ${lufs(analysis.loudness.shortTermMaxLufs)}, true peak ${dbtp(analysis.peaks.truePeakDbtp)}`;
  const state = selected.note.resolved === false ? 'not marked resolved in the published review notes' : 'the published review notes do not say whether it is resolved';
  return {
    summary,
    evidence: [
      `note | ${selected.author} | ${label} | ${moment} \u201c${shortText(selected.note.text)}\u201d | ${state}`,
      `published render | ${published.fileName} | sha256 ${published.checksum.slice(0, 12)} matches what Studio published as v${selected.version.versionNumber} at ${clock(published.publishedAt, now)}`,
      `newer render | ${newer.fileName} | sha256 ${newer.checksum.slice(0, 12)} | ${newer.source === 'bounce_insight' ? 'measured by Bounce Insight' : 'modified'} at ${clock(newer.at, now)}`,
      ...(input.skippedSame.length ? [`skipped | ${input.skippedSame.join(', ')} | byte-identical to the published render`] : []),
      `stretch | ${span} (${one(window.endSeconds - window.startSeconds)} s) | the note's moment plus or minus ${NOTE_WINDOW_SECONDS} s${window.clamped ? ', clamped to both files' : ''}`,
      `${published.fileName} | ${span} | ${section(older)}`,
      `${newer.fileName} | ${span} | ${section(newerAnalysis)}`,
      `Measurements of the whole mix over that stretch. ${CANT_HEAR} Wavi does not mark notes resolved.`,
    ],
  };
}

const playCommand = (position: string, projectName: string): { command: string; route: ExactRoute } => ({
  command: `Play from ${position} in ${projectName}`,
  route: { tool: 'play_section', fields: { position }, project: { name: projectName } },
});

/** The whole answer. Failures say what Wavi could not do and what would make it work. */
export async function noteFollowup(deps: NoteFollowupDeps, input: { projectName: string; author?: string; remote: boolean }): Promise<{ summary: string; evidence: string[]; collaborator: string } | Failure> {
  const { projectName, remote } = input;
  const author = input.author?.trim() || undefined;
  const changed: Failure = { status: 'denied', reason: 'The Studio session changed.' };
  const notes = await deps.notes();
  if (!deps.current()) return changed;
  if (notes.status === 'failed') return { status: 'unavailable', reason: `Wavi couldn\u2019t read the published review notes (${notes.reason}), so it can\u2019t find ${author ? `${author}\u2019s` : 'the'} note.` };
  if (notes.status === 'none') return { status: 'not_found', reason: `${projectName} has no published versions, so there is no note to follow up.` };
  const selected = selectNote(notes.versions, author);
  if ('status' in selected) {
    return selected.reason ? selected : { status: 'not_found', reason: `${author ? `${author} has` : 'Collaborators have'} no open note on ${projectName} that Wavi can see. Notes marked resolved and your own notes are left out, and when the server doesn\u2019t say whether a note is resolved, only notes on the newest published version count.` };
  }
  const label = versionLabel(selected.version.versionNumber);
  const name = selected.author;
  const published = deps.published(selected.version.versionId);
  if (!published) {
    return { status: 'unavailable', reason: `Wavi can\u2019t compare: ${label} wasn\u2019t published from this Studio on this account, so Wavi doesn\u2019t know which local file ${name} heard. Versions published from Studio are remembered with their file and checksum; publish the next version from Studio and Wavi can compare against notes on it.` };
  }
  const olderPath = published.filePath;
  if (!olderPath) return { status: 'unavailable', reason: `Wavi can\u2019t compare: the file Studio published as v${selected.version.versionNumber} (${published.fileName}) is no longer in the project folder.` };
  const olderHash = await deps.hash(olderPath);
  if (!deps.current()) return changed;
  if (!olderHash || !SHA256.test(olderHash)) return { status: 'unavailable', reason: `Wavi can\u2019t compare: the file Studio published as v${selected.version.versionNumber} (${published.fileName}) is not on disk or can\u2019t be read.` };
  if (olderHash !== published.checksum) {
    return { status: 'unavailable', reason: `Wavi can\u2019t compare: the file Studio published as v${selected.version.versionNumber} (${published.fileName}) has changed since it was published, so Wavi can\u2019t measure what ${name} heard. Bounce new mixes to a new file name and Wavi can compare them against the published one.` };
  }

  const candidates = newerRenders({ snapshot: deps.insights(), files: deps.projectFiles(), published });
  const skippedSame: string[] = [];
  let newer: { candidate: RenderCandidate; checksum: string } | null = null;
  for (const candidate of candidates) {
    const checksum = await deps.hash(candidate.file.file_path);
    if (!deps.current()) return changed;
    if (!checksum || !SHA256.test(checksum)) continue;
    if (checksum === published.checksum) { skippedSame.push(candidate.file.file_name); continue; }
    newer = { candidate, checksum };
    break;
  }
  if (!newer) {
    const same = skippedSame.length ? ` ${skippedSame.join(', ')} ${skippedSame.length === 1 ? 'is' : 'are'} byte-identical to it.` : '';
    return { status: 'not_found', reason: `No ${isMasterName(published.fileName) ? 'master' : 'mix'} of ${projectName} newer than ${label} (published ${clock(published.publishedAt, deps.now())}) to compare.${same} Bounce the new mix into the project folder under a new name and ask again.` };
  }

  const newerPath = newer.candidate.file.file_path;
  const [olderLength, newerLength] = await Promise.all([deps.probe(olderPath), deps.probe(newerPath)]);
  if (!deps.current()) return changed;
  if ('status' in olderLength) return { status: 'unavailable', reason: `${published.fileName}: ${olderLength.reason}` };
  if ('status' in newerLength) return { status: 'unavailable', reason: `${newer.candidate.file.file_name}: ${newerLength.reason}` };
  const window = noteWindow(selected.note.timestampSeconds, [olderLength.durationSeconds, newerLength.durationSeconds]);
  if ('shortest' in window) {
    const short = olderLength.durationSeconds <= newerLength.durationSeconds ? published.fileName : newer.candidate.file.file_name;
    return { status: 'unavailable', reason: `${name}\u2019s note is at ${noteClock(selected.note.timestampSeconds)}, but ${short} is only ${noteClock(window.shortest)} long, so there is no stretch around the note to compare.` };
  }
  // One after the other, like Mix Version Compare, so two measurements never compete for the analyser.
  const stretch = { startSeconds: window.startSeconds, endSeconds: window.endSeconds };
  const olderAnalysis = await deps.measure(olderPath, stretch);
  if (!deps.current()) return changed;
  if (olderAnalysis.status !== 'verified') return { status: 'unavailable', reason: `${published.fileName}: ${olderAnalysis.reason}` };
  const newerAnalysis = await deps.measure(newerPath, stretch);
  if (!deps.current()) return changed;
  if (newerAnalysis.status !== 'verified') return { status: 'unavailable', reason: `${newer.candidate.file.file_name}: ${newerAnalysis.reason}` };
  // The measured bytes must still be the hashed ones; a render overwritten meanwhile is not reported.
  const [olderAfter, newerAfter] = await Promise.all([deps.hash(olderPath), deps.hash(newerPath)]);
  if (!deps.current()) return changed;
  if (olderAfter !== published.checksum || newerAfter !== newer.checksum) {
    return { status: 'unavailable', reason: 'A render changed on disk while Wavi measured it. Ask again once the bounce has finished.' };
  }

  // Playback runs on the computer (play_section is desktop-only), so the phone gets no play command.
  let next: string | undefined;
  if (!remote && deps.matchIntent && !/["\u201c\u201d]/.test(projectName)) {
    const candidate = playCommand(noteClock(selected.note.timestampSeconds), projectName);
    try {
      if (intentRoutesExactly(await deps.matchIntent(candidate.command), candidate.route)) next = candidate.command;
    } catch { /* no confirmed route, no command */ }
    if (!deps.current()) return changed;
  }
  const result = followupReceipt({
    projectName, selected, published,
    newer: { fileName: newer.candidate.file.file_name, checksum: newer.checksum, at: newer.candidate.at, source: newer.candidate.source },
    window, older: olderAnalysis, newerAnalysis, skippedSame, next, now: deps.now(),
  });
  return { ...result, collaborator: name };
}
