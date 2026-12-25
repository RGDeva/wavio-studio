/**
 * Send readiness: the answer behind "Is v5 ready to send?", "Can I send this mix to Maya?", "Ready to
 * send Glass Harbor?" and "What's left before I send this?".
 *
 * Read-only, and it sends nothing. It picks the newest full mix or master render of the project (the
 * same isFullRender rule as note_followup, newest by the file's own modified time; "v5" narrows it to
 * renders whose name carries that version, as Mix Version Compare reads names) and reports a short
 * checklist built only from facts Studio already has. Each line is either checked, with what was
 * found, or "not checked" with the reason:
 *   1. Levels. A master gets Delivery Check's distribution checks (delivery.ts runDeliveryChecks); a mix
 *      gets what Bounce Insight and next_fixes flag on a mix: clipped runs and a true peak over -1 dBTP,
 *      with its loudness beside Mix Check's default Spotify reference (a reference, never a fault). The
 *      measurement is Bounce Insight's own when it measured exactly these bytes this run (checksum
 *      match), otherwise Mix Check's analyser at background priority, re-hashed afterwards. A Delivery Check
 *      warning is something to check, never clean. A mix also gets a format line from the same measurement:
 *      mono, under 44.1 kHz or under 16-bit is something to check.
 *   2. Open collaborator notes on the newest published version, from the read next_fixes uses, with the
 *      same rules (resolved notes and the producer's own notes are left out when the server says so).
 *      "send to Maya" keeps only her notes, with note_followup's name rule (an exact name beats a
 *      prefix; two prefix-only authors are ambiguous), and only once "Maya" matches someone who left a note
 *      on a published version. A name nobody has notes under is never "ready to send to <name>": the line
 *      says Wavi found no notes from that name, suggests a close match ("did you mean Maya?") and lists who
 *      has open notes as something to check (or, with none open, says the notes could not be checked).
 *      Other collaborators' open notes are always mentioned. note_followup is asked whether it can measure the
 *      newest open note's section for this render; its number is reported only when it compared this
 *      exact file. An open note always counts as something to check: Wavi never says a note is fixed.
 *   3. Missing plugins or files on the last save Studio read this run (nextFixes.ts latestSaves, the
 *      next_fixes source). No save read means not checked: the project file is not parsed again.
 *   4. Whether this exact file was published from this Studio on this account (a publish record whose
 *      checksum matches). Information, never a problem; not checked when the account is not known yet.
 *
 * The summary says "ready" only when every item was checked and clean, and names the recipient only when
 * that name is a verified collaborator; otherwise it counts what to check
 * and says what Wavi couldn't check. Next steps are commands the composer's matcher routes exactly. Names
 * only, never paths; the phone gets no checksum prefixes and no play command.
 */
import type { MixAnalysis, MixAnalysisFailure } from '../mixCheck/analysis';
import { pickLatestRender, renderReason, type MixFileRow } from '../mixCheck/mixCheck';
import { normalizeMixTitle } from '../mixCheck/mixVersions';
import { deliveryHeadline, runDeliveryChecks } from '../mixCheck/delivery';
import { DELIVERY_TARGETS } from '../mixCheck/targets';
import { NOTES_SHOWN, noteClock, shortText } from '../collabNotes/noteInsight';
import type { ReviewNote, ReviewVersion } from '../reviewNotes';
import { intentRoutesExactly, type ExactRoute } from '../agentRoute';
import { clock, noteMoments, type InsightSnapshot } from './insightLog';
import { MISSING_NOT_CHECKED, TRUE_PEAK_CEILING_DBTP, isMasterName, latestSaves, type NotesRead } from './nextFixes';
import { isFullRender, noteFollowup, selectNote, type NoteFollowupDeps, type SelectedNote } from './noteFollowup';
import { measuredClause, unreliableCaveats } from './noteReplyDraft';

export type ItemStatus = 'clean' | 'to_check' | 'not_checked';
export type ItemKey = 'levels' | 'format' | 'notes' | 'missing' | 'published';
type Candidate = { command: string; route: ExactRoute };
export type ReadinessItem = {
  key: ItemKey;
  label: string;
  status: ItemStatus;
  /** The short line in the summary. */
  text: string;
  /** The full fact for the evidence line. */
  fact: string;
  /** What "Wavi couldn't check" names when the item was not checked. */
  gap?: string;
  candidates: Candidate[];
};
export type PublishedAs = { versionNumber: number | null; fileName: string; publishedAt: string };
type Failure = { status: 'not_found' | 'unavailable' | 'ambiguous' | 'denied'; reason: string; evidence?: string[] };

export interface SendReadinessDeps {
  projectFiles: () => MixFileRow[];
  insights: () => InsightSnapshot;
  /** The published review notes read, as next_fixes reads it. Read once per question. */
  notes: () => Promise<NotesRead>;
  /** sha256 of a file, or null when it cannot be read. */
  hash: (filePath: string) => Promise<string | null>;
  /** Bounce Insight's whole-file measurement of exactly these bytes this run, if it has one. */
  cachedAnalysis?: (filePath: string, checksum: string) => MixAnalysis | null;
  /** Mix Check's analyser over the whole file, at background priority. */
  analyze: (filePath: string) => Promise<MixAnalysis | MixAnalysisFailure>;
  /** Publish records of this project, signed-in account only, whose preview checksum is this. Undefined (the dep or its answer): unavailable. */
  publishedAs?: (checksum: string) => PublishedAs[] | undefined;
  /** note_followup's own reads for the section around the newest open note (background priority). */
  followup: Pick<NoteFollowupDeps, 'published' | 'probe' | 'measure'>;
  /** The composer's matcher through the window; a next command is offered only when it routes exactly. */
  matchIntent?: (text: string) => Promise<unknown>;
  /** False once the Studio session changed; checked after every wait. */
  current: () => boolean;
  now: () => number;
}

export const NOT_SENT = 'Wavi didn\u2019t send or publish anything.';
export const NOT_CLAIMED = 'Wavi can\u2019t hear individual instruments and never says a note is fixed.';
const SHA256 = /^[a-f0-9]{64}$/;
const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;
const QUOTE_CHAR = /["\u201c\u201d]/;
const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const signedOne = (value: number) => { const text = one(value); return Number(text) > 0 ? `+${text}` : text; };
const plural = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? '' : 's'}`;
const stop = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const time = (value: string | null | undefined) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const normalizeName = (name: string) => name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/\u2019/g, "'");
const list = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

// Phrases the composer already routes (agentIntent.ts). Offered only once the matcher confirms the exact route.
// Every one names the project so it runs on the project just checked, not whichever one is selected: these name it
// here, the rest get it from projectScopedCandidate. A name that doesn't round-trip through the matcher drops the
// command rather than losing the project.
const draftCommand = (author: string, projectName: string): Candidate => ({ command: `Draft a reply to ${author}'s note on ${projectName}`,
  route: { tool: 'draft_note_reply', fields: { author }, project: { name: projectName } } });
const playCommand = (position: string, projectName: string): Candidate => ({ command: `Play from ${position} in ${projectName}`,
  route: { tool: 'play_section', fields: { position }, project: { name: projectName } } });
const deliveryCommand = (file: string): Candidate => ({ command: `Check \u201c${file}\u201d for distribution`,
  route: { tool: 'check_delivery', fields: { file, preset: 'distribution' }, project: { name: undefined } } });
const readinessCommand = (author: string, version?: number): Candidate => ({
  command: `Is ${version === undefined ? 'this' : `v${version}`} ready to send to ${author}?`,
  route: { tool: 'send_readiness', fields: { author, ...(version === undefined ? {} : { version: String(version) }) }, project: { name: undefined } } });
const CHECK_MIX: Candidate = { command: 'Check the latest mix', route: { tool: 'check_mix', fields: {}, project: { name: undefined } } };
const MISSING: Candidate = { command: 'Which plugins am I missing?', route: { tool: 'missing_dependencies', fields: {}, project: { name: undefined } } };
const FIX_LIST: Candidate = { command: 'What should I fix next?', route: { tool: 'next_fixes', fields: {}, project: { name: undefined } } };

/**
 * The same command naming the project just checked, so a Next step runs there and not on whichever project is
 * selected. Null when the matcher has no phrase that carries a project for that tool (missing_dependencies), or
 * for a version and a project together: the command is dropped rather than run on another project. The caller
 * still offers it only once the matcher routes it exactly, project included.
 */
function projectScopedCandidate(candidate: Candidate, projectName: string): Candidate | null {
  if (candidate.route.project?.name !== undefined) return candidate;
  if (QUOTE_CHAR.test(projectName)) return null;
  const route: ExactRoute = { ...candidate.route, project: { name: projectName } };
  switch (candidate.route.tool) {
    case 'check_mix': return { command: `Check the latest mix in ${projectName}`, route };
    case 'check_delivery': return { command: `${candidate.command} in ${projectName}`, route };
    case 'next_fixes': return { command: `What should I fix next in ${projectName}?`, route };
    case 'send_readiness': return candidate.route.fields.version === undefined
      ? { command: `Is ${projectName} ready to send to ${candidate.route.fields.author}?`, route } : null;
    default: return null;
  }
}

export type PickedRender = { file: MixFileRow; skipped: string[]; count: number };

/**
 * The newest full mix or master of the project by its own modified time, WAV or AIFF so it can be
 * measured. With a version, only renders whose name carries that version ("Mix v5", "Master_05").
 */
export function pickSendRender(files: MixFileRow[], projectName: string, version?: number): PickedRender | Failure {
  const renders = files
    .filter(file => file.local_status !== 'missing' && renderReason(file) !== null && isFullRender(file))
    .sort((a, b) => (time(b.modified_at) ?? 0) - (time(a.modified_at) ?? 0) || a.file_name.localeCompare(b.file_name));
  if (!renders.length) {
    return { status: 'not_found', reason: `No full mix or master of ${projectName} is indexed. Bounce the mix into the project folder and ask again.` };
  }
  const wanted = version === undefined ? renders : renders.filter(file => normalizeMixTitle(file.file_name).version === version);
  if (!wanted.length) {
    return { status: 'not_found', reason: `No full mix or master of ${projectName} is named v${version}. The newest is ${renders[0].file_name}.` };
  }
  const measurable = wanted.find(file => MEASURABLE.test(file.file_name));
  if (!measurable) {
    return { status: 'unavailable', reason: `The newest render, ${wanted[0].file_name}, is not WAV or AIFF, so Wavi can\u2019t measure it. Bounce a WAV and ask again.` };
  }
  return { file: measurable, skipped: wanted.slice(0, wanted.indexOf(measurable)).map(file => file.file_name), count: wanted.length };
}

/** Levels from one whole-file measurement. Pure, so every rule is tested on exact numbers. */
export function levelsItem(fileName: string, analysis: MixAnalysis, source: string): ReadinessItem {
  if (isMasterName(fileName)) {
    // A master is about to be delivered: Delivery Check's default preset, in its own words.
    const checks = runDeliveryChecks(analysis, 'distribution');
    const fails = checks.filter(check => check.status === 'fail');
    const unknown = checks.filter(check => check.status === 'unknown');
    const headline = deliveryHeadline(checks);
    // A warning is something to look at before sending, so it is never reported as clean.
    const warns = checks.filter(check => check.status === 'warn');
    const status: ItemStatus = fails.length || warns.length ? 'to_check' : unknown.length ? 'not_checked' : 'clean';
    return { key: 'levels', label: 'Delivery Check (distribution)', status, text: headline,
      fact: `${fileName} | ${headline} | ${source}; common delivery guidance, not a specific distributor's contract`,
      ...(status === 'not_checked' ? { gap: `every delivery check (${list(unknown.map(check => check.short))})` } : {}),
      candidates: (fails.length || warns.length) && !QUOTE_CHAR.test(fileName) ? [deliveryCommand(fileName)] : [] };
  }
  const { integratedLufs } = analysis.loudness;
  const peak = analysis.peaks.truePeakDbtp;
  const runs = analysis.clipping.clipRuns;
  const reference = DELIVERY_TARGETS.spotify;
  const loudness = integratedLufs === null
    ? `loudness unavailable (${analysis.loudness.unavailableReason ?? 'no gated audio'})`
    : `${one(integratedLufs)} LUFS (${reference.name} reference ${reference.integratedLufs} LUFS, a reference, not a rule)`;
  if (peak === null) {
    return { key: 'levels', label: 'Levels', status: 'not_checked', text: `no peaks to measure (digital silence); ${loudness}`,
      fact: `${fileName} | no peaks (digital silence) | ${source}`, gap: 'the levels (the file is digital silence)', candidates: [] };
  }
  const over = Number(one(peak)) > TRUE_PEAK_CEILING_DBTP;
  const problems = [
    ...(runs > 0 ? [`${runs} clipped ${runs === 1 ? 'run' : 'runs'}`] : []),
    ...(over ? [`true peak ${signedOne(peak)} dBTP (over ${TRUE_PEAK_CEILING_DBTP} dBTP)`] : []),
  ];
  const measured = `${runs === 0 ? 'no clipping' : `${runs} clipped ${runs === 1 ? 'run' : 'runs'}`}, true peak ${signedOne(peak)} dBTP, ${loudness}`;
  return { key: 'levels', label: 'Levels', status: problems.length ? 'to_check' : 'clean',
    text: problems.length ? `${problems.join(' and ')}; ${loudness}` : measured,
    fact: `${fileName} | ${measured} | ${source}; flagged at any clipped run or a true peak over ${TRUE_PEAK_CEILING_DBTP} dBTP, as Bounce Insight and the fix list do`,
    candidates: problems.length ? [CHECK_MIX] : [] };
}

const MIN_SEND_SAMPLE_RATE_HZ = 44_100;
const MIN_SEND_BIT_DEPTH = 16;
const kilohertz = (rate: number) => `${Number((rate / 1000).toFixed(2))} kHz`;
const channelWord = (channels: number) => (channels === 1 ? 'mono' : channels === 2 ? 'stereo' : `${channels} channels`);

/**
 * The format of a mix from the same measurement's header facts (a master gets these in Delivery Check). Mono,
 * under 44.1 kHz or under 16-bit is something to check before sending; anything else is reported as measured.
 */
export function formatItem(fileName: string, analysis: MixAnalysis): ReadinessItem {
  const { bitDepth, sampleRate, channels, encoding } = analysis.format;
  const depth = `${bitDepth}-bit${encoding === 'float' ? ' float' : ''}`;
  const measured = `${depth}, ${kilohertz(sampleRate)}, ${channelWord(channels)}`;
  const problems = [
    ...(channels === 1 ? ['mono'] : []),
    ...(sampleRate < MIN_SEND_SAMPLE_RATE_HZ ? [`${kilohertz(sampleRate)} (under ${kilohertz(MIN_SEND_SAMPLE_RATE_HZ)})`] : []),
    ...(bitDepth < MIN_SEND_BIT_DEPTH ? [`${depth} (under ${MIN_SEND_BIT_DEPTH}-bit)`] : []),
  ];
  return { key: 'format', label: 'Format', status: problems.length ? 'to_check' : 'clean',
    text: problems.length ? problems.join(', ') : measured,
    fact: `${fileName} | ${measured} | from the file's header as Wavi measured it; flagged when mono, under ${kilohertz(MIN_SEND_SAMPLE_RATE_HZ)} or under ${MIN_SEND_BIT_DEPTH}-bit`,
    candidates: [] };
}

type NoteGroup = { author: string; notes: ReviewNote[] };

/**
 * Open notes on the newest published version, grouped per author, oldest first. With an author, only that
 * collaborator's: a whole display name or its leading words, and an exact name beats a prefix match.
 */
export function openNotesOnLatest(versions: ReviewVersion[], author?: string): { versionNumber: number; groups: NoteGroup[] } | Failure | null {
  if (!versions.length) return null;
  const latest = versions.reduce((best, version) => (version.versionNumber > best.versionNumber ? version : best));
  const wanted = author ? normalizeName(author) : '';
  const groups = new Map<string, NoteGroup>();
  for (const note of latest.notes) {
    if (note.resolved === true || note.authorIsViewer === true) continue;
    const name = note.author.replace(/\s+/gu, ' ').trim();
    const key = normalizeName(name);
    if (!key || (wanted && key !== wanted && !key.startsWith(`${wanted} `))) continue;
    const group = groups.get(key) ?? { author: name, notes: [] };
    group.notes.push(note);
    groups.set(key, group);
  }
  if (wanted && groups.has(wanted) && groups.size > 1) {
    const exact = groups.get(wanted)!;
    groups.clear();
    groups.set(wanted, exact);
  }
  if (wanted && groups.size > 1) {
    return { status: 'ambiguous', reason: `More than one collaborator matches \u201c${author}\u201d: ${[...groups.values()].map(group => group.author).join(', ')}. Use the full name.` };
  }
  const byTime = (a: ReviewNote, b: ReviewNote) => (time(a.createdAt) ?? Infinity) - (time(b.createdAt) ?? Infinity) || a.timestampSeconds - b.timestampSeconds;
  return { versionNumber: latest.versionNumber, groups: [...groups.values()].map(group => ({ ...group, notes: [...group.notes].sort(byTime) }))
    .sort((a, b) => (time(a.notes[0].createdAt) ?? Infinity) - (time(b.notes[0].createdAt) ?? Infinity)) };
}

const groupText = (group: NoteGroup, versionNumber: number) => {
  const moments = noteMoments(group.notes.slice(0, NOTES_SHOWN).map(note => ({ seconds: note.timestampSeconds, text: shortText(note.text) })), group.notes.length);
  return `${group.author}: ${plural(group.notes.length, 'open note')} on published v${versionNumber} (${moments})`;
};

/** Everyone who left a note on any published version, resolved or open, the producer's own left out. Display names, first seen. */
export function noteAuthors(versions: ReviewVersion[]): string[] {
  const names = new Map<string, string>();
  for (const version of versions) {
    for (const note of version.notes) {
      if (note.authorIsViewer === true) continue;
      const name = note.author.replace(/\s+/gu, ' ').trim();
      const key = normalizeName(name);
      if (key && !names.has(key)) names.set(key, name);
    }
  }
  return [...names.values()];
}

/**
 * The named collaborator among the note authors, with note_followup's name rule (a whole name or its leading
 * words; an exact name beats a prefix; two prefix-only authors are ambiguous). Null when nobody matches.
 */
export function matchCollaborator(versions: ReviewVersion[], author: string): { name: string } | Failure | null {
  const wanted = normalizeName(author);
  if (!wanted) return null;
  const authors = noteAuthors(versions);
  const exact = authors.find(name => normalizeName(name) === wanted);
  if (exact) return { name: exact };
  const prefixed = authors.filter(name => normalizeName(name).startsWith(`${wanted} `));
  if (prefixed.length > 1) return { status: 'ambiguous', reason: `More than one collaborator matches \u201c${author}\u201d: ${prefixed.join(', ')}. Use the full name.` };
  return prefixed.length ? { name: prefixed[0] } : null;
}

function editDistance(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b);
  let previous = Array.from({ length: y.length + 1 }, (_, index) => index);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++) row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    previous = row;
  }
  return previous[y.length];
}

/**
 * "Did you mean Maya?": the one note author whose name, or first name, is a small typo away from what was
 * said (one edit for names of four letters or fewer, two for longer). Null when none or more than one is close.
 */
export function closeCollaborator(versions: ReviewVersion[], author: string): string | null {
  const wanted = normalizeName(author);
  if (!wanted) return null;
  const allowed = Array.from(wanted).length <= 4 ? 1 : 2;
  const close = noteAuthors(versions).filter(name => {
    const key = normalizeName(name);
    return [key, key.split(' ')[0]].some(candidate => editDistance(candidate, wanted) <= allowed);
  });
  return close.length === 1 ? close[0] : null;
}

/** The whole answer. Refusals say what Wavi could not do and what would help. */
export async function sendReadiness(deps: SendReadinessDeps, input: {
  projectName: string; author?: string; version?: number; remote: boolean;
  /**
   * The render the checklist is about and the sha256 read before measuring (null when unreadable), for
   * prepare_send_package. A callback, as note_followup's onSelected, so the answer itself never carries a path.
   */
  onRender?: (render: { filePath: string; fileName: string; checksum: string | null }) => void;
}): Promise<{ summary: string; evidence: string[]; items: ReadinessItem[]; ready: boolean; next: string[]; collaborator?: string;
  /** The headline, one line per item and the honesty lines, exactly as the summary words them. */
  checklist: string[] } | Failure> {
  const { projectName, remote } = input;
  const author = input.author?.trim() || undefined;
  const changed: Failure = { status: 'denied', reason: 'The Studio session changed.' };
  const files = deps.projectFiles();
  const picked = pickSendRender(files, projectName, input.version);
  if ('status' in picked) return picked;
  const render = picked.file;
  const fileName = render.file_name;
  const checksum = await deps.hash(render.file_path);
  if (!deps.current()) return changed;
  const readable = !!checksum && SHA256.test(checksum);

  // 1. Levels: Bounce Insight's measurement of these exact bytes, or one background measurement now.
  let levels: ReadinessItem;
  let measuredAnalysis: MixAnalysis | null = null;
  const label = isMasterName(fileName) ? 'Delivery Check (distribution)' : 'Levels';
  if (!readable) {
    levels = { key: 'levels', label, status: 'not_checked', text: `Wavi couldn\u2019t read ${fileName}`, fact: `${fileName} | not read`, gap: 'the levels (the file could not be read)', candidates: [] };
  } else {
    const cached = deps.cachedAnalysis?.(render.file_path, checksum) ?? null;
    const analysis = cached ?? await deps.analyze(render.file_path);
    if (!deps.current()) return changed;
    const after = cached ? checksum : await deps.hash(render.file_path);
    if (!deps.current()) return changed;
    if (analysis.status !== 'verified') {
      levels = { key: 'levels', label, status: 'not_checked', text: `Wavi couldn\u2019t measure it (${analysis.reason.replace(/\.$/, '')})`,
        fact: `${fileName} | not measured | ${analysis.reason}`, gap: 'the levels (the file could not be measured)', candidates: [] };
    } else if (after !== checksum) {
      levels = { key: 'levels', label, status: 'not_checked', text: `${fileName} changed on disk while Wavi measured it; ask again once the bounce has finished`,
        fact: `${fileName} | changed while measuring`, gap: 'the levels (the file changed while Wavi measured it)', candidates: [] };
    } else {
      measuredAnalysis = analysis;
      levels = levelsItem(fileName, analysis, cached ? 'measured by Bounce Insight this run (same bytes, checksum match)' : 'measured now on this computer at background priority');
      // check_mix without a file measures the newest render, which is this one only when pickLatestRender agrees.
      if (levels.candidates.some(candidate => candidate === CHECK_MIX)) {
        const latest = pickLatestRender(files);
        if ('status' in latest || latest.file.file_path !== render.file_path) levels.candidates = [];
      }
    }
  }

  // 1b. A mix's format from the same measurement; a master's is part of Delivery Check above.
  const format: ReadinessItem | null = isMasterName(fileName) ? null : measuredAnalysis
    ? formatItem(fileName, measuredAnalysis)
    : { key: 'format', label: 'Format', status: 'not_checked', text: 'Wavi didn\u2019t measure the file', fact: `${fileName} | format not checked | not measured`,
      gap: 'the format', candidates: [] };

  // 2. Open collaborator notes on the newest published version, and note_followup for this render.
  const notesRead = await deps.notes();
  if (!deps.current()) return changed;
  let notes: ReadinessItem;
  let collaborator: string | undefined;
  if (notesRead.status === 'failed') {
    notes = { key: 'notes', label: author ? `${author}'s notes` : 'Collaborator notes', status: 'not_checked', text: `Wavi couldn\u2019t read the published review notes (${notesRead.reason})`,
      fact: `review notes | not read | ${notesRead.reason}`, gap: 'the collaborator notes', candidates: [] };
  } else {
    const versionsRead = notesRead.status === 'read' ? notesRead.versions : [];
    // A typed name is only a collaborator once it matches someone who left a note on a published version.
    const matched = author ? matchCollaborator(versionsRead, author) : null;
    if (matched && 'status' in matched) return matched;
    if (matched) collaborator = matched.name;
    const everyone = openNotesOnLatest(versionsRead);
    const all = everyone && !('status' in everyone) ? everyone : null;
    // With a name: everyone else's open notes, always mentioned. Without one, every open note is already listed.
    const others = author ? (all?.groups ?? []).filter(group => !collaborator || normalizeName(group.author) !== normalizeName(collaborator!)) : [];
    const othersText = (lead: string) => (all && others.length ? `${lead} on published v${all.versionNumber}: ${list(others.map(group => group.author))}` : '');
    const othersFact = all && others.length ? ` | open notes from others on published v${all.versionNumber}: ${others.map(group => `${group.author} (${group.notes.length})`).join(', ')}` : '';
    const open = collaborator ? openNotesOnLatest(versionsRead, collaborator) : all;
    if (open && 'status' in open) return open;
    if (author && !collaborator) {
      // Nobody by that name has notes here: never "ready to send to Mya" while Maya's note is open.
      const suggestion = closeCollaborator(versionsRead, author);
      const noneFrom = `Wavi found no notes from ${author} on ${projectName}${suggestion ? ` (did you mean ${suggestion}?)` : ''}`;
      const ask = suggestion && !QUOTE_CHAR.test(suggestion) ? [readinessCommand(suggestion, input.version)] : [];
      const authors = noteAuthors(versionsRead);
      const fact = `review notes | no notes from ${author} on any published version | ${authors.length ? `notes are from ${authors.join(', ')}` : 'no collaborator notes'}`;
      notes = others.length
        ? { key: 'notes', label: 'Collaborator notes', status: 'to_check', text: `${noneFrom}; ${othersText('open notes to check')}`, fact: `${fact}${othersFact}`, candidates: ask }
        : { key: 'notes', label: 'Collaborator notes', status: 'not_checked', text: `${noneFrom}, so Wavi can\u2019t check what ${author} asked for`, fact,
          gap: `notes from ${author} (Wavi found none)`, candidates: ask };
    } else if (!open) {
      notes = { key: 'notes', label: 'Collaborator notes', status: 'clean', text: `${projectName} has no published versions, so there are no collaborator notes`,
        fact: 'review notes | no published versions', candidates: [] };
    } else if (!open.groups.length) {
      const also = othersText('still open from others');
      notes = { key: 'notes', label: collaborator ? `${collaborator}'s notes` : 'Collaborator notes', status: 'clean',
        text: `${collaborator ? `${collaborator} has no open notes on published v${open.versionNumber}` : `no open collaborator notes on published v${open.versionNumber}`}${also ? `; ${also}` : ''}`,
        fact: `review notes | published v${open.versionNumber} | none open${collaborator ? ` from ${collaborator}` : ''}; resolved notes and your own notes are left out when the server says so${othersFact}`, candidates: [] };
    } else {
      const shown = open.groups.map(group => groupText(group, open.versionNumber));
      const also = othersText('also open from others');
      const state = open.groups.every(group => group.notes.every(note => note.resolved === false))
        ? 'not marked resolved in the published review notes' : 'the published review notes do not say whether every one is resolved';
      // note_followup on the newest open note: the same note selection, publish record and stretch.
      let selected: SelectedNote | null = null;
      const result = await noteFollowup({
        notes: async () => notesRead,
        published: deps.followup.published, insights: deps.insights, projectFiles: deps.projectFiles,
        hash: deps.hash, probe: deps.followup.probe, measure: deps.followup.measure,
        current: deps.current, now: deps.now,
      }, { projectName, author: collaborator, remote: true, onSelected: chosen => { selected = chosen; } });
      if (!deps.current()) return changed;
      const chosen = selected as SelectedNote | null;
      const inList = !!chosen && chosen.version.versionNumber === open.versionNumber
        && open.groups.some(group => group.notes.some(note => note.commentId === chosen.note.commentId));
      let measured: string;
      let measuredFact: string;
      if (!('status' in result) && inList && result.facts.newerFilePath === render.file_path) {
        const { facts } = result;
        const moment = noteClock(facts.noteSeconds);
        const span = `${noteClock(facts.window.startSeconds)} to ${noteClock(facts.window.endSeconds)}`;
        const withheld = unreliableCaveats(facts.caveats);
        const clause = measuredClause(facts);
        measured = withheld.length || !clause
          ? `Wavi measured around ${moment}, but ${withheld.length ? `the renders ${withheld.map(tag => (tag === 'lengths differ' ? 'differ in length' : 'are mono and stereo')).join(' and ')}` : 'neither loudness nor true peak compared'}, so the number is only in the evidence`
          : `around ${moment} (${span}), this render ${clause}`;
        const loud = facts.loudnessDeltaLu === null ? 'loudness unavailable' : `loudness ${signedOne(facts.loudnessDeltaLu)} LU`;
        const peak = facts.truePeakDeltaDb === null ? 'true peak unavailable' : `true peak ${signedOne(facts.truePeakDeltaDb)} dB`;
        measuredFact = `note_followup | measured ${facts.author}'s note at ${moment} | ${fileName} against ${facts.publishedFileName}, the file Studio published as v${facts.versionNumber} | ${span} | ${loud}, ${peak}${facts.caveats.length ? ` | caveats: ${facts.caveats.join(' ')}` : ''}`;
      } else {
        const why = 'status' in result ? result.reason
          : !inList ? `the newest open note it found is not on published v${open.versionNumber}`
            : `it compared ${result.facts.newerFileName}, not ${fileName}`;
        measured = `Wavi didn\u2019t measure ${chosen && inList ? `the section around ${noteClock(chosen.note.timestampSeconds)}` : 'that section'} for this render`;
        measuredFact = `note_followup | not measured for ${fileName} | ${stop(why)}`;
      }
      // The reply and the play phrase are about the note note_followup chose, when it is one listed here.
      const about = chosen && inList ? chosen : null;
      const candidates: Candidate[] = [];
      if (about) {
        const routed = notesRead.status === 'read' ? selectNote(notesRead.versions, about.author) : null;
        if (routed && !('status' in routed) && routed.note.commentId === about.note.commentId && !QUOTE_CHAR.test(projectName)) candidates.push(draftCommand(about.author, projectName));
        if (!remote && !QUOTE_CHAR.test(projectName)) candidates.push(playCommand(noteClock(about.note.timestampSeconds), projectName));
      }
      notes = { key: 'notes', label: collaborator ? `${collaborator}'s notes` : 'Collaborator notes', status: 'to_check', text: `${shown.join('; ')}; ${measured}${also ? `; ${also}` : ''}`,
        fact: `review notes | ${shown.join('; ')} | ${state}${othersFact}`, candidates };
      notes.fact += ` || ${measuredFact}`;
    }
  }

  // 3. Missing plugins or files: the last save Studio read this run, as next_fixes reads it.
  const saves = latestSaves(deps.insights());
  const missingSaves = saves.filter(save => save.missing.length);
  const missing: ReadinessItem = !saves.length
    ? { key: 'missing', label: 'Missing plugins or files', status: 'not_checked', text: 'Studio hasn\u2019t read a save of this project this session',
      fact: `missing | ${MISSING_NOT_CHECKED} this session`, gap: 'missing plugins or files', candidates: [MISSING] }
    : missingSaves.length
      ? { key: 'missing', label: 'Missing plugins or files', status: 'to_check',
        text: missingSaves.map(save => `${save.fileName} saved with ${plural(save.missing.length, 'missing item')}: ${save.missing.join(', ')}`).join('; '),
        fact: `missing | ${missingSaves.map(save => `${save.fileName}: ${save.missing.join(', ')}${save.at === null ? '' : ` (saved ${clock(save.at, deps.now())})`}`).join('; ')} | from the last save Studio read, not re-read now; a plugin counts as missing when no installed plugin matches its name`,
        candidates: [MISSING] }
      : { key: 'missing', label: 'Missing plugins or files', status: 'clean', text: `nothing missing on the last save Studio read (${saves.map(save => save.fileName).join(', ')})`,
        fact: `missing | none on the last save of ${saves.map(save => save.fileName).join(', ')} | from the last save Studio read, not re-read now`, candidates: [] };

  // 4. Already published: a publish record of this project whose checksum is this file's.
  let published: ReadinessItem;
  const records = readable && deps.publishedAs ? deps.publishedAs(checksum) : null;
  if (!records) {
    published = { key: 'published', label: 'Published', status: 'not_checked',
      text: readable ? 'Studio\u2019s publish records are unavailable' : `Wavi couldn\u2019t read ${fileName}`,
      fact: `published | not checked | ${readable ? 'publish records unavailable' : 'the file could not be read'}`, gap: 'whether it is already published', candidates: [] };
  } else if (records.length) {
    const newest = [...records].sort((a, b) => (b.versionNumber ?? 0) - (a.versionNumber ?? 0))[0];
    const as = newest.versionNumber === null ? 'from this Studio' : `as v${newest.versionNumber}`;
    published = { key: 'published', label: 'Published', status: 'clean', text: `already published ${as}`,
      fact: `published | ${as} at ${clock(newest.publishedAt, deps.now())} | a publish record from this Studio on this account has this file's checksum`, candidates: [] };
  } else {
    published = { key: 'published', label: 'Published', status: 'clean', text: 'not published from this Studio yet',
      fact: 'published | no | no publish record from this Studio on this account has this file\u2019s checksum; a publish from another computer would not show here', candidates: [] };
  }

  const items = [levels, ...(format ? [format] : []), notes, missing, published];
  const toCheck = items.filter(item => item.status === 'to_check');
  const gaps = items.filter(item => item.status === 'not_checked');
  const ready = !toCheck.length && !gaps.length;
  // Only a verified collaborator: "ready to send to Bob" would vouch for a name nobody has notes under.
  const toWhom = collaborator;
  const head = toCheck.length
    ? `${fileName}: ${plural(toCheck.length, 'thing')} to check before you send${toWhom ? ` it to ${toWhom}` : ''}.`
    : gaps.length
      ? `${fileName}: nothing to check in what Wavi could check, but Wavi couldn\u2019t check ${list(gaps.map(item => item.gap ?? item.label.toLowerCase()))}, so it can\u2019t say it\u2019s ready to send.`
      : `${fileName} looks ready to send${toWhom ? ` to ${toWhom}` : ''}: every check Wavi ran came back clean.`;
  const word = (item: ReadinessItem) => (item.key === 'published' && item.status === 'clean' ? '' : item.status === 'to_check' ? 'to check. ' : item.status === 'clean' ? 'clean. ' : 'not checked. ');
  const lines = items.map(item => `${item.label}: ${word(item)}${stop(item.text.charAt(0).toUpperCase() + item.text.slice(1))}`);

  // Next steps: the first candidates the composer's matcher routes exactly, most urgent first.
  const wanted: Candidate[] = [...notes.candidates, ...levels.candidates, ...missing.candidates, ...(ready ? [] : [FIX_LIST])]
    .filter(candidate => !(remote && candidate.route.tool === 'play_section'))
    .map(candidate => projectScopedCandidate(candidate, projectName))
    .filter((candidate): candidate is Candidate => candidate !== null);
  const next: string[] = [];
  if (deps.matchIntent) {
    for (const candidate of wanted) {
      if (next.length >= 3) break;
      try {
        if (intentRoutesExactly(await deps.matchIntent(candidate.command), candidate.route)) next.push(candidate.command);
      } catch { /* no confirmed route, no command */ }
      if (!deps.current()) return changed;
    }
  }
  const nextText = next.length ? ` Next: ${next.map(stop).join(' ')}` : '';
  const summary = `${head} ${lines.join(' ')} ${NOT_CLAIMED} ${NOT_SENT}${nextText}`;
  const modified = time(render.modified_at);
  const evidence = [
    `render | ${fileName} | ${remote || !readable ? '' : `sha256 ${checksum.slice(0, 12)} | `}${picked.count === 1 ? 'the only' : `the newest of ${picked.count}`} full ${input.version === undefined ? '' : `v${input.version} `}mix or master renders | modified ${modified === null ? 'time unknown' : clock(modified, deps.now())}`,
    ...(picked.skipped.length ? [`skipped | ${picked.skipped.join(', ')} | newer, but not WAV or AIFF`] : []),
    ...items.flatMap((item, index) => item.fact.split(' || ').map((fact, part) => `${part ? `${index + 1}b` : index + 1} | ${item.key} | ${item.status.replace('_', ' ')} | ${fact}`)),
    `not claimed | ${NOT_CLAIMED} Levels are measurements against common guidance and references, not a judgement of the sound.`,
    `not sent | ${NOT_SENT}`,
    ...next.map(command => `next | ${command}`),
  ];
  input.onRender?.({ filePath: render.file_path, fileName, checksum: readable ? checksum : null });
  return { summary, evidence, items, ready, next, ...(collaborator ? { collaborator } : {}), checklist: [head, ...lines, NOT_CLAIMED, NOT_SENT] };
}
