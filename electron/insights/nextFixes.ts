/**
 * Fix list: the answer behind "What should I fix next?" and "What's left on this song?".
 *
 * A short, ranked to-do list built only from facts Studio already has. It measures nothing,
 * re-reads no audio or project file and never invents a problem:
 *   - the insight log (insightLog.ts): what Bounce Insight, Stem Insight, Take Insight, Missing
 *     on save and Note Insight already found this run, as they worded it;
 *   - the published review notes, through the same read collaborator_activity and project_summary
 *     use (deps.reviewVersions in agentCommands.ts). No new request type. When that read fails the
 *     rest is still listed and the receipt says the notes could not be read.
 *
 * Missing plugins and files come from Missing on save's entries (the last save Studio read this
 * run), not from a fresh missing_dependencies pass: that pass parses the project file and scans
 * plugin folders again, which is new measuring, not a fact Studio already has.
 *
 * Ranking, highest first (RANK below). Within a rank, notes are oldest first and everything else
 * newest first:
 *   1. delivery failures on the newest master;
 *   2. unresolved collaborator notes, oldest first. When the server does not say whether a note is
 *      resolved, only notes on the newest published version count: a note on a version a newer
 *      publish replaced is most likely answered by that publish, and Studio cannot tell otherwise;
 *   3. missing plugins or files on the last save;
 *   4. failing checks on the newest stem export;
 *   5. takes Take Insight flagged (clipped, too quiet, very short, inconsistent level);
 *   6. clipping or a true peak over the ceiling on the newest mix.
 * Delivery failures are what get a master sent back; a collaborator waiting on a change comes
 * next; a project that will not open right for the next person beats stems; takes and a mix's
 * peaks are the cheapest to redo. At most MAX_FIXES items are shown, then "and N more".
 *
 * Next commands: each item may carry a phrase the composer already routes (`Check “X.wav” for
 * distribution`, `Play from 1:12 in Glass Harbor`, `Review the lead vox takes`). The phrase is
 * offered only when the composer's own matcher, asked through the window, routes it to exactly
 * the intended tool and fields (agentRoute.ts). Without a window, no phrase is offered. A request
 * from the phone never gets a play phrase: playback runs on the computer (remoteReceiver.ts).
 *
 * Pure apart from the injected matcher. No paths: file and folder names only.
 */
import { classifyFile } from '../classifier';
import { isPremasterName } from '../mixCheck/bounceInsight';
import { noteClock, shortText, NOTES_SHOWN } from '../collabNotes/noteInsight';
import type { ReviewVersion } from '../reviewNotes';
import { intentRoutesExactly, type ExactRoute } from '../agentRoute';
import { LOG_SCOPE, clock, deliveryText, noteMoments, stemCounts, takeProblems, type InsightEntry, type InsightSnapshot } from './insightLog';

export const MAX_FIXES = 7;
// The composer's ceiling note (src/lib/proactiveHints.ts formatBounceMeasurement): streaming
// platforms recommend -1 dBTP, and lossy encoding can clip above it.
export const TRUE_PEAK_CEILING_DBTP = -1;

const RANK = { delivery: 1, notes: 2, missing: 3, stems: 4, takes: 5, clipping: 6 } as const;
export type FixKind = keyof typeof RANK;

type Candidate = { command: string; route: ExactRoute };
export type FixItem = {
  kind: FixKind;
  /** File, folder or collaborator the item is about. Names only. */
  subject: string;
  /** The short line in the summary. */
  headline: string;
  /** The fact as the original check worded it, in full, for the evidence line. */
  fact: string;
  /** When it was measured or written, ms since epoch, or null when the source did not say. */
  at: number | null;
  /** Phrases to try, best first. The first that routes exactly is offered. */
  candidates: Candidate[];
};
export type OfferedFix = Omit<FixItem, 'candidates'> & { next?: string };

/** How the published review notes read went. `none`: the project has no published versions. */
export type NotesRead =
  | { status: 'read'; versions: ReviewVersion[] }
  | { status: 'none' }
  | { status: 'failed'; reason: string };

type Of<K extends InsightEntry['kind']> = Extract<InsightEntry, { kind: K }>;

const time = (value: string | undefined) => {
  const parsed = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};
// Defensive: the log already keeps names only, but a fix list must never carry a path.
const baseName = (value: string) => value.trim().split(/[\\/]/).filter(Boolean).pop() ?? '';
const QUOTE_CHAR = /["\u201c\u201d]/;
const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const plural = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? '' : 's'}`;

/** A master the way Bounce Insight decides it: the classifier's master role by name, minus premasters. */
export const isMasterName = (fileName: string) => classifyFile(fileName) === 'master' && !isPremasterName(fileName);

/** "-2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP), 8800 clipped runs": the composer bounce hint's wording. */
function bounceWords(entry: Of<'bounce'>): string {
  const peak = one(entry.truePeakDbtp);
  const over = Number(peak) > TRUE_PEAK_CEILING_DBTP ? ` (over ${TRUE_PEAK_CEILING_DBTP} dBTP)` : '';
  const clipping = entry.clipRuns === 0 ? 'no clipping' : `${entry.clipRuns} clipped ${entry.clipRuns === 1 ? 'run' : 'runs'}`;
  return `${one(entry.integratedLufs)} LUFS, true peak ${Number(peak) > 0 ? `+${peak}` : peak} dBTP${over}, ${clipping}`;
}

// The phrases below mirror the composer's own builders in src/lib/proactiveHints.ts (deliveryCommand,
// stemsCommand, playFromCommand) and its matchers in src/lib/agentIntent.ts. They are only offered
// once the matcher confirms the exact route, so a drift costs the suggestion, never a wrong click.
const deliveryCommand = (file: string, preset: string): Candidate => ({ command: `Check \u201c${file}\u201d for ${preset}`,
  route: { tool: 'check_delivery', fields: { file, preset }, project: { name: undefined } } });
const stemsCommand = (folder: string): Candidate => ({ command: `Check the stems in \u201c${folder}\u201d`,
  route: { tool: 'check_stems', fields: { folder }, project: { name: undefined } } });
const playFromCommand = (position: string, projectName: string): Candidate => ({ command: `Play from ${position} in ${projectName}`,
  route: { tool: 'play_section', fields: { position }, project: { name: projectName } } });
const authorCommand = (author: string): Candidate => ({ command: `What did ${author} say?`,
  route: { tool: 'collaborator_activity', fields: { author }, project: { name: undefined } } });
const takesCommand = (source: string): Candidate => ({ command: `Review the ${source.toLowerCase()} takes`,
  route: { tool: 'review_takes', fields: { source: source.toLowerCase() }, project: { name: undefined } } });
const ALL_TAKES: Candidate = { command: 'Review the takes', route: { tool: 'review_takes', fields: {}, project: { name: undefined } } };
const MISSING: Candidate = { command: 'Which plugins am I missing?', route: { tool: 'missing_dependencies', fields: {}, project: { name: undefined } } };
const CHECK_MIX: Candidate = { command: 'Check the latest mix', route: { tool: 'check_mix', fields: {}, project: { name: undefined } } };

/** Newest first by measurement time; the log's own order (newest sent first) breaks ties. */
function newestFirst<T extends InsightEntry>(entries: T[]): T[] {
  return entries.map((entry, index) => ({ entry, index, at: time(entry.measuredAt) ?? -Infinity }))
    .sort((a, b) => b.at - a.at || a.index - b.index).map(({ entry }) => entry);
}

/** Open notes from the published review notes read, grouped per published version and author, oldest first. */
function notesFromRead(versions: ReviewVersion[], projectName: string, remote: boolean): FixItem[] {
  const latest = Math.max(...versions.map(version => version.versionNumber));
  const groups = new Map<string, { author: string; versionNumber: number; notes: ReviewVersion['notes'] }>();
  for (const version of versions) {
    for (const note of version.notes) {
      // Resolved notes and the producer's own notes are not left to fix.
      if (note.resolved === true || note.authorIsViewer === true) continue;
      // Unknown resolution: only the newest published version's notes count. Older versions were
      // replaced by a newer publish, so listing their notes as open would mostly list answered ones.
      if (note.resolved !== false && version.versionNumber !== latest) continue;
      const author = note.author.replace(/\s+/gu, ' ').trim();
      if (!author) continue;
      const key = `${version.versionNumber}\u0000${author.toLowerCase()}`;
      const group = groups.get(key) ?? { author, versionNumber: version.versionNumber, notes: [] };
      group.notes.push(note);
      groups.set(key, group);
    }
  }
  const byTime = (a: ReviewVersion['notes'][number], b: ReviewVersion['notes'][number]) =>
    (time(a.createdAt) ?? Infinity) - (time(b.createdAt) ?? Infinity) || a.timestampSeconds - b.timestampSeconds;
  return [...groups.values()].map(group => {
    const notes = [...group.notes].sort(byTime);
    const oldest = time(notes[0].createdAt);
    const moments = noteMoments(notes.slice(0, NOTES_SHOWN).map(note => ({ seconds: note.timestampSeconds, text: shortText(note.text) })), notes.length);
    const allOpen = notes.every(note => note.resolved === false);
    const state = allOpen ? 'not marked resolved in the published review notes'
      : `the published review notes do not say whether ${notes.length === 1 ? 'it is' : 'they are'} resolved`;
    const position = noteClock(notes[0].timestampSeconds);
    // play_section with a position plays the newest published version, so it is offered only for a
    // note on that version; an older version's note gets the collaborator's notes instead. The phone
    // cannot play (play_section is desktop-only), so it gets the collaborator's notes too.
    const candidates = !remote && group.versionNumber === latest && !QUOTE_CHAR.test(projectName)
      ? [playFromCommand(position, projectName), authorCommand(group.author)] : [authorCommand(group.author)];
    return { item: { kind: 'notes' as const, subject: group.author, at: oldest,
      headline: `${group.author}'s ${notes.length === 1 ? 'note' : `${notes.length} notes`} on published v${group.versionNumber} (${moments})`,
      fact: `${group.author} | published v${group.versionNumber} | ${moments} | ${state}`, candidates }, versionNumber: group.versionNumber, first: notes[0].timestampSeconds };
  })
    .sort((a, b) => (a.item.at ?? Infinity) - (b.item.at ?? Infinity) || a.versionNumber - b.versionNumber || a.first - b.first)
    .map(({ item }) => item);
}

/** Note Insight's entries, only when the notes could not be read now. Oldest first. */
function notesFromLog(entries: Of<'notes'>[], reason: string): FixItem[] {
  return newestFirst(entries).reverse().map(entry => {
    const moments = noteMoments(entry.notes, entry.count);
    return { kind: 'notes' as const, subject: entry.author, at: time(entry.measuredAt),
      headline: `${entry.author}'s ${entry.count === 1 ? 'note' : `${entry.count} notes`} on published v${entry.versionNumber} (${moments})`,
      fact: `${entry.author} | published v${entry.versionNumber} | ${moments} | new when Note Insight read it; Studio could not read the review notes now (${reason}), so it cannot say whether ${entry.count === 1 ? 'it was' : 'they were'} resolved since`,
      candidates: [authorCommand(entry.author)] };
  });
}

/** What the published review notes read answered: the versions, or a failure with its status and reason. */
export type NotesAnswer = ReviewVersion[] | { status: string; reason: string };

/**
 * The published review notes read, turned into what collectFixes takes. Shared by next_fixes and the
 * return digest (returnDigest.ts) so both read the notes the same way and list the same items.
 */
export async function readNotes(read?: () => Promise<NotesAnswer>): Promise<NotesRead> {
  const answer: NotesAnswer = read
    ? await read().catch(() => ({ status: 'unavailable', reason: 'Published review notes are unavailable right now.' }))
    : { status: 'unavailable', reason: 'Published review notes are unavailable.' };
  if (Array.isArray(answer)) return { status: 'read', versions: answer };
  return answer.status === 'not_found' ? { status: 'none' } : { status: 'failed', reason: answer.reason.replace(/\.$/, '') };
}

export type CollectedFixes = { items: FixItem[]; notChecked: string[] };

export const MISSING_NOT_CHECKED = 'the project was not re-read for missing plugins or files';

/**
 * Missing on save's newest entry per project file, newest first: what Studio last read about missing
 * plugins and files. An entry with an empty list is a clean save that makes the older list history.
 * Shared by next_fixes and send_readiness (sendReadiness.ts) so both read the same source the same way.
 */
export function latestSaves(snapshot: InsightSnapshot): Array<{ fileName: string; missing: string[]; at: number | null }> {
  const seen = new Set<string>();
  const saves: Array<{ fileName: string; missing: string[]; at: number | null }> = [];
  for (const entry of newestFirst(snapshot.entries.filter((item): item is Of<'missing_on_save'> => item.kind === 'missing_on_save'))) {
    const file = baseName(entry.fileName);
    if (seen.has(file.toLowerCase())) continue;
    seen.add(file.toLowerCase());
    saves.push({ fileName: file, missing: entry.missing, at: time(entry.measuredAt) });
  }
  return saves;
}

/**
 * Every open item, ranked, before the cap. Superseded items are dropped here:
 *   - Bounces: only the newest master counts for delivery, and only the newest mix for clipping.
 *     An older mix or master was replaced by a newer render measured later (clipping on Mix v2
 *     when v3 was measured afterwards is history). A mix measured before the newest master is
 *     dropped too: the master was rendered after it, and the master's own checks speak.
 *   - Stems: only the newest stem export counts; an export is redone as a whole.
 *   - Takes: a take named again in a newer Take Insight entry is listed once, from the newer one.
 *   - Missing on save: only the newest save of each project file. A newer clean save (an entry with
 *     nothing missing) clears the file.
 *   - Notes: a successful read of the review notes replaces Note Insight's entries (it is newer and
 *     knows which notes were resolved since); the log's notes are used only when the read failed.
 */
export function collectFixes(input: { projectName: string; snapshot: InsightSnapshot; notes: NotesRead; remote?: boolean }): CollectedFixes {
  const { projectName, snapshot, notes } = input;
  const entries = snapshot.entries;
  const ofKind = <K extends InsightEntry['kind']>(kind: K) => newestFirst(entries.filter((entry): entry is Of<K> => entry.kind === kind));
  const items: FixItem[] = [];
  const notChecked: string[] = [];

  const bounces = ofKind('bounce');
  const master = bounces.find(entry => isMasterName(baseName(entry.fileName)));
  const mix = bounces.find(entry => !isMasterName(baseName(entry.fileName)));
  if (master?.delivery) {
    const file = baseName(master.fileName);
    items.push({ kind: 'delivery', subject: file, at: time(master.measuredAt),
      headline: `${file}, ${deliveryText(master.delivery, false)}`,
      fact: `${file} | ${deliveryText(master.delivery, true)} | checked the way Delivery Check does; common delivery guidance, not a specific distributor's contract`,
      candidates: QUOTE_CHAR.test(file) ? [] : [deliveryCommand(file, master.delivery.preset)] });
  }

  if (notes.status === 'read') items.push(...notesFromRead(notes.versions, projectName, input.remote === true));
  else if (notes.status === 'failed') {
    items.push(...notesFromLog(ofKind('notes'), notes.reason));
    notChecked.push(`review notes could not be read (${notes.reason})`);
  }

  const saves = latestSaves(snapshot);
  for (const save of saves) {
    // The newest save Studio read had nothing missing: the older list is history.
    if (!save.missing.length) continue;
    const file = save.fileName;
    items.push({ kind: 'missing', subject: file, at: save.at,
      headline: `${file} saved with ${plural(save.missing.length, 'missing item')}: ${save.missing.join(', ')}`,
      fact: `${file} | ${save.missing.join(', ')} | from the last save Studio read, not re-read now; a plugin counts as missing when no installed plugin matches its name`,
      candidates: [MISSING] });
  }
  if (!saves.length) notChecked.push(MISSING_NOT_CHECKED);

  const stems = ofKind('stems')[0];
  if (stems?.fails.length) {
    const folder = baseName(stems.folder);
    items.push({ kind: 'stems', subject: folder, at: time(stems.measuredAt),
      headline: `stems in ${folder}: ${stemCounts(stems)}`,
      fact: `${folder} | ${plural(stems.files, 'file')} | ${stemCounts(stems)} | fails: ${stems.fails.join('; ')}`,
      candidates: QUOTE_CHAR.test(folder) || /['\u2018\u2019]/.test(folder) ? [] : [stemsCommand(folder)] });
  }
  if (!stems) notChecked.push('no stem export checked yet');

  const seenTakes = new Set<string>();
  for (const entry of ofKind('takes')) {
    const kept = entry.takes.filter(take => !seenTakes.has(take.name.toLowerCase()));
    entry.takes.forEach(take => seenTakes.add(take.name.toLowerCase()));
    if (!kept.length) continue;
    items.push({ kind: 'takes', subject: entry.source, at: time(entry.measuredAt),
      headline: `${entry.source} ${kept.length === 1 ? 'take' : 'takes'} (${takeProblems(kept)})`,
      fact: `${entry.source} | ${takeProblems(kept)} | measured as Take Review measures; Wavi measures level, clipping and noise, not performance`,
      candidates: [takesCommand(entry.source), ALL_TAKES] });
  }

  const mixIsCurrent = mix && (!master || (time(mix.measuredAt) ?? -Infinity) > (time(master.measuredAt) ?? -Infinity));
  if (mix && mixIsCurrent && (mix.clipRuns > 0 || Number(one(mix.truePeakDbtp)) > TRUE_PEAK_CEILING_DBTP)) {
    const file = baseName(mix.fileName);
    items.push({ kind: 'clipping', subject: file, at: time(mix.measuredAt),
      headline: `${file}: ${bounceWords(mix)}`,
      fact: `${file} | ${bounceWords(mix)} | measured on this computer after the render finished`,
      // check_mix without a file measures the newest render, which is this mix only when no other
      // bounce was measured after it. Otherwise the phrase could check a different file.
      candidates: bounces[0] === mix ? [CHECK_MIX] : [] });
  }
  if (!bounces.length) notChecked.push('no bounce measured yet');
  else if (!master) notChecked.push('no master measured yet');

  const order = (item: FixItem) => RANK[item.kind];
  // Stable sort: within a rank the order built above (notes oldest first, the rest newest first) stays.
  return { items: items.map((item, index) => ({ item, index })).sort((a, b) => order(a.item) - order(b.item) || a.index - b.index).map(({ item }) => item), notChecked };
}

/**
 * Keeps the first candidate phrase the composer's matcher routes to exactly the intended tool,
 * fields and project. `matchIntent` is the window's matcher (remoteIntentBridge.ts); its answer is
 * untrusted and only compared, never run. A failed or missing matcher offers nothing.
 */
export async function offerNextCommands(items: FixItem[], matchIntent?: (text: string) => Promise<unknown>): Promise<{ items: OfferedFix[]; unchecked: boolean }> {
  let unchecked = false;
  const offered = await Promise.all(items.map(async ({ candidates, ...item }): Promise<OfferedFix> => {
    if (!candidates.length) return item;
    if (!matchIntent) { unchecked = true; return item; }
    for (const candidate of candidates) {
      try {
        if (intentRoutesExactly(await matchIntent(candidate.command), candidate.route)) return { ...item, next: candidate.command };
      } catch {
        unchecked = true;
        return item;
      }
    }
    return item;
  }));
  return { items: offered, unchecked };
}

/** The next_fixes receipt. Pure, so the wording is tested. */
export function nextFixesReceipt(projectName: string, input: { shown: OfferedFix[]; total: number; notChecked: string[]; unchecked: boolean }, now: number): { summary: string; evidence: string[]; next: string[] } {
  const { shown, total, notChecked, unchecked } = input;
  const gaps = notChecked.length ? ` Not checked: ${notChecked.join('; ')}.` : '';
  if (!shown.length) {
    return { summary: `Nothing open in ${projectName} that Wavi has measured this session.${gaps} ${LOG_SCOPE}`, evidence: [], next: [] };
  }
  const more = total > shown.length ? ` And ${total - shown.length} more.` : '';
  // A command that already ends in a question mark is not given a second stop.
  const stop = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
  // Review notes are read, not measured, and may be older than this session, so the summary says so.
  const source = shown.some(item => item.kind === 'notes') ? 'from what Wavi measured and the notes it read this session' : 'from what Wavi measured this session';
  const lines = shown.map((item, index) => `${index + 1}. ${stop(item.headline)}${item.next ? ` Next: ${stop(item.next)}` : ''}`);
  return {
    summary: `${plural(total, 'thing')} to fix in ${projectName}, ${source}, most urgent first: ${lines.join(' ')}${more}${gaps} ${LOG_SCOPE}`,
    evidence: [
      ...shown.map((item, index) => [`${index + 1}`, item.kind, item.fact, item.at === null ? 'time not given' : clock(item.at, now), ...(item.next ? [`next: ${item.next}`] : [])].join(' | ')),
      ...(unchecked ? ['Some next commands were left out: the Studio window could not confirm they route exactly.'] : []),
    ],
    next: shown.flatMap(item => (item.next ? [item.next] : [])),
  };
}
