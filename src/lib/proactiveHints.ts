/**
 * Proactive "what just happened" hints for the Wavi Agent composer.
 *
 * Pure and renderer-only: the hint depends on UI state the main process never
 * sees (input text, a pending approval, a running command) and on the project
 * names the composer already loaded, so it lives next to the composer instead of
 * behind a new IPC surface. It reads watcher events that already arrive on
 * 'watcher:event' and returns at most one suggestion. It never runs anything:
 * the composer only fills the input when the producer clicks.
 */
import { matchAgentIntent } from './agentIntent';
import { knownProjectNames } from './knownProjectNames';
import { intentRoutesExactly } from '../../electron/agentRoute';

/** A watcher event as the renderer receives it, stamped with when it arrived. */
export type HintEvent = {
  type: string;
  filePath?: string;
  projectId?: string;
  role?: string;
  // Present only if the sender knows which version landed. version_created carries it
  // whenever main has a real id in scope; when it does not, see versionKey.
  versionId?: string;
  // Evidence of plugins or files that went missing in this save. Main sends it on a
  // follow-up project_changed once the save settles (electron/projectIntelligence/
  // missingOnSave.ts), only for formats it read and only when the list changed.
  // Without it the missing-plugins hint is never offered.
  missingDependencies?: unknown;
  // Only on 'bounce_insight': what Studio measured on this computer after the render settled.
  insight?: BounceMeasurement & { fileName: string; measuredAt?: string; versus?: BounceVersus; delivery?: BounceDelivery };
  // Only on 'stem_insight': what Stem Check found in a stem export folder once it went quiet.
  stems?: StemMeasurement;
  // Only on 'sample_insight': library samples Sample Scout found to fit the project's tempo or key.
  sampleFit?: SampleFit;
  // Only on 'take_insight': new takes Take Review would flag, measured once each stopped growing.
  takes?: TakeProblems;
  // Only on 'note_insight': new published review notes from a collaborator, found by Note Insight.
  noteNews?: NoteNews;
  // Only on 'return_digest': the fix list's size and top item when the producer came back to the project.
  digest?: ReturnDigest;
  // Only on 'followup_insight': note_followup's measured comparison for a new bounce and an open note.
  followup?: FollowupFinding;
  receivedAt: number;
};

/** The headline numbers the main process measured for one render. Never estimated. */
export type BounceMeasurement = { integratedLufs: number; truePeakDbtp: number; clipRuns: number };

/**
 * How a bounce measures against the earlier bounce of the same mix, worded in main by Mix Version
 * Compare (electron/mixCheck/mixVersions.ts versusSummary): "v2" and "+1.8 LU louder, true peak +0.6 dB".
 * Facts only, never which one is better.
 */
export type BounceVersus = { fileName: string; label: string; summary: string };

/**
 * What a new master fails against the delivery preset check_delivery uses when none is named,
 * from main (electron/mixCheck/delivery.ts deliveryFailures): the preset's name, how many checks
 * ran, and the failing checks' own headline fragments. Sent only when something fails.
 */
export type BounceDelivery = { preset: string; checks: number; fails: string[] };

/** Stem Check's counts for one export folder (electron/mixCheck/stemInsight.ts). Never estimated. */
export type StemMeasurement = {
  folder: string;
  key: string;
  files: number;
  checks: number;
  fails: string[];
  warnings: string[];
  unknown: number;
};

type Provenance = 'observed' | 'inferred';

/**
 * What Sample Insight (electron/sampleScout/sampleInsight.ts) found: the session facts it ranked
 * against and at least two library samples, by file name, each with the key or tempo matches that
 * made it fit, provenance kept exactly as find_samples reports it.
 */
export type SampleFit = {
  tempo: { bpm: number; provenance: Provenance } | null;
  key: { name: string; provenance: Provenance } | null;
  samples: Array<{ fileName: string; matches: Array<{ text: string; provenance: Provenance; source: string }> }>;
};

/**
 * What Take Insight (electron/takeReview/takeInsight.ts) found in new takes of one source: each
 * take by the name Take Review gives it, with Take Review's own labels. Only problem takes are sent.
 */
export type TakeProblems = { source: string; key: string; takes: Array<{ name: string; problems: string[] }> };

/**
 * What Note Insight (electron/collabNotes/noteInsight.ts) found: new notes one collaborator left on
 * one published version, by the display name the review-notes read returned. At most two moments
 * with their text already cut to about 60 characters; `count` covers the rest.
 */
export type NoteNews = {
  key: string;
  author: string;
  versionId: string;
  versionNumber: number;
  notes: Array<{ seconds: number; text: string }>;
  count: number;
};

/**
 * What the return digest (electron/insights/returnDigest.ts) found when the producer came back to a
 * project: how many items next_fixes lists and its first headline, word for word. Names only.
 */
export type ReturnDigest = { total: number; headline: string };

/**
 * What the follow-up hint (electron/insights/followupHint.ts) measured: note_followup's comparison of a
 * new bounce with the file Studio published, over the stretch around a collaborator's open note. Deltas
 * are the bounce minus the published file, null when unavailable. Caveats are short tags only.
 */
export type FollowupFinding = {
  key: string;
  fileName: string;
  author: string;
  versionNumber: number;
  noteSeconds: number;
  loudnessDeltaLu: number | null;
  truePeakDeltaDb: number | null;
  caveats: string[];
};

export type ProactiveHint = {
  id: string;
  // Null when the event's project is not one the composer knows. The hint then names the file only.
  projectId: string | null;
  text: string;
  command: string;
  reason: string;
  // Only on a note hint: the published version and moment its Details plays. The composer adds the
  // version id to play_section when the producer sends exactly this command, so it plays that version.
  section?: { position: string; versionId: string };
};

export type HintQuiet = { busy: boolean; approvalPending: boolean; choicePending: boolean; inputHasText: boolean };

export const BOUNCE_INSIGHT_TYPE = 'bounce_insight';
export const STEM_INSIGHT_TYPE = 'stem_insight';
export const SAMPLE_INSIGHT_TYPE = 'sample_insight';
export const TAKE_INSIGHT_TYPE = 'take_insight';
export const NOTE_INSIGHT_TYPE = 'note_insight';
export const RETURN_DIGEST_TYPE = 'return_digest';
export const FOLLOWUP_INSIGHT_TYPE = 'followup_insight';
/**
 * "Details?" on a follow-up hint fills a reply draft for that collaborator's note (draft_note_reply). It
 * names no project: the picker is pointed at the hint's project when it is filled.
 */
export const replyCommand = (author: string) => `Draft a reply to ${author}'s note`;
/** "Fix list?" on a return digest fills the fix list question. It names no project: the picker does. */
export const FIX_LIST_COMMAND = 'What should I fix next?';
/** "Details?" on a sample hint runs find_samples on the hint's project. See matchSampleIntent. */
export const FIND_SAMPLES_COMMAND = 'Find samples that fit';
export const CHECK_MIX_COMMAND = 'Check the latest mix';
export const MISSING_PLUGINS_COMMAND = 'Which plugins am I missing?';
export const COMPARE_VERSIONS_COMMAND = 'Compare this version with the previous one';
/**
 * "Details?" on a bounce hint that carries a comparison runs compare_mix_versions on exactly those
 * two renders, by file name. See the quoted pair in matchMixVersionsIntent.
 */
export const compareBouncesCommand = (newer: string, older: string) => `Compare \u201c${newer}\u201d with \u201c${older}\u201d`;
/**
 * "Details?" on a master hint with a delivery failure runs check_delivery on exactly that file,
 * with the preset the hint named. See the quoted file rule in matchDeliveryIntent.
 */
export const deliveryCommand = (file: string, preset: string) => `Check \u201c${file}\u201d for ${preset}`;

// A quote inside a name could close the quoted phrase early and let the rest of the name steer it.
const QUOTE_CHAR = /["\u201c\u201d]/;

/** The project name a command routes to, if any. */
function routedProject(command: string): string | undefined {
  const intent = matchAgentIntent(command, false, new Date(), knownProjectNames());
  return intent && 'tool' in intent ? (intent as { project?: string }).project : undefined;
}

/**
 * True only when the command routes to exactly this tool with exactly these fields. A file name is
 * free text, so a phrase built from it can parse as another tool or another file; "Details?" must
 * run what the hint states or fall back.
 */
export function routesExactly(command: string, tool: string, fields: Record<string, string>): boolean {
  // The same check the main process runs on the matcher's answer for next_fixes (electron/agentRoute.ts).
  return intentRoutesExactly(matchAgentIntent(command, false, new Date(), knownProjectNames()), { tool, fields });
}
/** "Details?" on a stem hint runs check_stems on exactly that folder. See matchStemCheckIntent. */
export const stemsCommand = (folder: string) => `Check the stems in \u201c${folder}\u201d`;
/** "Details?" on a take hint runs review_takes on that source's last session. See matchTakeReviewIntent. */
export const takesCommand = (source: string) => `Review the ${source.toLowerCase()} takes from the last session`;
/** Used when the source name is not something the take phrase can carry (punctuation, more than three words). */
export const ALL_TAKES_COMMAND = 'Review the takes from the last session';
/**
 * "Details?" on a note hint runs play_section at the note's moment. The project is named so the
 * command still targets it if the picker moves; without a name that routes exactly, the hint fills
 * the bare form and points the picker at the project instead. See the play_section rule in agentIntent.
 */
export const playFromCommand = (position: string, project?: string) => `Play from ${position}${project ? ` in ${project}` : ''}`;

// Priorities, highest first. A clipped take 5, above everything: it arrives mid-session, while the
// producer can still punch in again with the gain down, and every take recorded after it at the same
// gain will clip too. Nothing else in this list loses material that cannot be re-rendered later. Other
// take problems (too quiet, very short, inconsistent level) 3.5: still about the take being tracked
// right now, so above a bounce, which can be checked any time, but below a stem hand-off.
// Stems 4: the stem hint only exists once Stem Check has finished, so it
// is always a concrete result, and a stem export is the hand-off step that usually follows the final
// bounce, about files that are going to someone else. It ranks above bounce 3 so it is not hidden
// behind a bounce from the same burst; the bounce hint comes back once it is dismissed or answered.
// Then version 2 and missing 1, unchanged. Samples 0, lowest: a suggestion from the producer's own
// library is nice to have, never more urgent than a render, a version or a save that lost something.
// Collaborator notes 4.5: a person is waiting on an answer about a mix they were sent, and the hint
// comes from a poll, not from something the producer just did, so it has no burst to wait for and
// would otherwise sit behind every local event until it expires. A clipped take still goes first.
// A return digest 4.8: it answers the producer's own move back to the project, right now, and summarizes
// the older hints still up, so it goes above them. Main holds it back while a hint for that project is
// less than a minute old, but that only covers hints that came before it: any hint that arrives after
// the digest (any kind, any project) replaces it (deriveHint), so a new note from a collaborator is never
// hidden behind a welcome-back line. A clipped take still goes first.
// A note follow-up 4.6: it is about the bounce the producer just made and the collaborator waiting on
// it, so it goes above the plain note hint (the same note, without the measurement) and above the bounce
// hint, which it replaces for that render (deriveHint). Like any hint it replaces an older digest.
const PRIORITY = { takeClipped: 5, digest: 4.8, followup: 4.6, notes: 4.5, stems: 4, take: 3.5, bounce: 3, version: 2, missing: 1, samples: 0 } as const;

// A DAW render or save writes several files within a few seconds. Wait until the
// burst has gone quiet, then speak once about the most useful thing in it.
export const SETTLE_MS = 2500;
// Events closer than this to each other belong to the same burst.
export const BURST_GAP_MS = 4000;
// A hint about something that happened long ago is no longer "what just happened".
export const EXPIRE_MS = 10 * 60 * 1000;
const MAX_EVENTS = 50;

// Stems and references are not something "Check the latest mix" should be pointed at.
const CHECKABLE_ROLES = new Set(['mix', 'master', 'bounce']);

export function fileName(filePath: string): string {
  return filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath;
}

function missingList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim());
}

/**
 * Without a versionId the event cannot say which version landed, so a dismissal
 * covers every unidentified version hint for that project for the session. That
 * errs toward silence rather than repeating a hint the producer already waved off.
 */
function versionKey(event: HintEvent): string {
  return `version:${event.projectId}:${event.versionId ?? 'unidentified'}`;
}

const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
// Streaming platforms recommend a true peak ceiling of -1 dBTP; lossy encoding can clip above it.
const TRUE_PEAK_CEILING_DBTP = -1;

/**
 * The measured part of the hint, e.g. "-9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP), 312 clipped runs".
 * One decimal throughout. The ceiling note is decided on the shown value so the text never
 * reads "-1.0 dBTP (over -1 dBTP)". With `clipping: false` the clip count is left out (see the
 * delivery hint in candidateFor).
 */
export function formatBounceMeasurement(measurement: BounceMeasurement, options: { clipping?: boolean } = {}): string {
  const peak = one(measurement.truePeakDbtp);
  const signedPeak = Number(peak) > 0 ? `+${peak}` : peak;
  const over = Number(peak) > TRUE_PEAK_CEILING_DBTP ? ` (over ${TRUE_PEAK_CEILING_DBTP} dBTP)` : '';
  const runs = Math.max(0, Math.round(measurement.clipRuns));
  const clipping = runs === 0 ? 'no clipping' : `${runs} clipped ${runs === 1 ? 'run' : 'runs'}`;
  return `${one(measurement.integratedLufs)} LUFS, true peak ${signedPeak} dBTP${over}${options.clipping === false ? '' : `, ${clipping}`}`;
}

/** The comparison part of a bounce insight, or undefined when any part is missing. A path is cut to its file name. */
function parseVersus(value: unknown): BounceVersus | undefined {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const text = (item: unknown): item is string => typeof item === 'string' && item.trim() !== '';
  if (!raw || !text(raw.fileName) || !text(raw.label) || !text(raw.summary)) return undefined;
  return { fileName: fileName(raw.fileName.trim()), label: raw.label.trim(), summary: raw.summary.trim() };
}

/** A master's delivery failures, or undefined when any part is missing or could carry a path. */
function parseDelivery(value: unknown): BounceDelivery | undefined {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const text = (item: unknown): item is string => typeof item === 'string' && item.trim() !== '';
  if (!raw || !text(raw.preset) || typeof raw.checks !== 'number' || !Number.isInteger(raw.checks) || raw.checks < 1) return undefined;
  if (!Array.isArray(raw.fails) || !raw.fails.length || raw.fails.length > raw.checks || !raw.fails.every(text)) return undefined;
  // Check names and measured values never hold a path separator; a fragment that does is not one of them.
  if ((raw.fails as string[]).some(fail => /[\\/]/.test(fail))) return undefined;
  return { preset: raw.preset.trim(), checks: raw.checks, fails: (raw.fails as string[]).map(fail => fail.trim()) };
}

// The hint stays a line: two failures are named, the rest are counted, and Details runs the full check.
const DELIVERY_FAILS_SHOWN = 2;

/**
 * "Delivery (distribution): 2 of 9 checks fail: mono (stereo expected) and clipping (8800 runs)",
 * check_delivery's headline grammar and fragments, with anything past two counted as "and N more".
 */
export function formatDeliveryFailures(delivery: BounceDelivery): string {
  const { preset, checks, fails } = delivery;
  const shown = fails.slice(0, DELIVERY_FAILS_SHOWN);
  const more = fails.length - shown.length;
  const named = more > 0 ? `${shown.join(', ')} and ${more} more` : shown.length === 2 ? `${shown[0]} and ${shown[1]}` : shown[0];
  return `Delivery (${preset}): ${fails.length} of ${checks} ${fails.length === 1 ? 'checks fails' : 'checks fail'}: ${named}`;
}

function parseInsight(raw: Record<string, unknown>): HintEvent['insight'] {
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const { integratedLufs, truePeakDbtp, clipRuns, fileName: name, measuredAt } = raw;
  if (!finite(integratedLufs) || !finite(truePeakDbtp) || !finite(clipRuns) || clipRuns < 0) return undefined;
  if (typeof name !== 'string' || !name) return undefined;
  const versus = parseVersus(raw.versus);
  const delivery = parseDelivery(raw.delivery);
  return { integratedLufs, truePeakDbtp, clipRuns, fileName: name, measuredAt: typeof measuredAt === 'string' ? measuredAt : undefined,
    ...(versus ? { versus } : {}), ...(delivery ? { delivery } : {}) };
}

function parseStems(raw: Record<string, unknown>): StemMeasurement | undefined {
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  const texts = (value: unknown) => (Array.isArray(value) && value.every(item => typeof item === 'string' && item) ? value as string[] : null);
  const { folder, key, files, checks, unknown } = raw;
  const fails = texts(raw.fails), warnings = texts(raw.warnings);
  if (typeof folder !== 'string' || !folder || typeof key !== 'string' || !key) return undefined;
  if (!count(files) || !count(checks) || !count(unknown) || !fails || !warnings || checks < 1) return undefined;
  if (fails.length + warnings.length + unknown > checks) return undefined;
  return { folder, key, files, checks, fails, warnings, unknown };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function parseSampleFit(raw: Record<string, unknown>): SampleFit | undefined {
  const provenance = (value: unknown): value is Provenance => value === 'observed' || value === 'inferred';
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const object = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);
  const tempo = object(raw.tempo), key = object(raw.key);
  if ((raw.tempo !== null && !tempo) || (raw.key !== null && !key) || (!tempo && !key)) return undefined;
  if (tempo && (typeof tempo.bpm !== 'number' || !Number.isFinite(tempo.bpm) || tempo.bpm <= 0 || !provenance(tempo.provenance))) return undefined;
  if (key && (!text(key.name) || !provenance(key.provenance))) return undefined;
  if (!Array.isArray(raw.samples) || raw.samples.length < 2) return undefined;
  const samples: SampleFit['samples'] = [];
  for (const item of raw.samples) {
    const row = object(item);
    const name = row && text(row.fileName) ? fileName(row.fileName.trim()) : '';
    if (!row || !name || !Array.isArray(row.matches) || !row.matches.length) return undefined;
    const matches: SampleFit['samples'][number]['matches'] = [];
    for (const entry of row.matches) {
      const match = object(entry);
      if (!match || !text(match.text) || !provenance(match.provenance) || !text(match.source)) return undefined;
      matches.push({ text: match.text, provenance: match.provenance, source: match.source });
    }
    samples.push({ fileName: name, matches });
  }
  return {
    tempo: tempo ? { bpm: tempo.bpm as number, provenance: tempo.provenance as Provenance } : null,
    key: key ? { name: key.name as string, provenance: key.provenance as Provenance } : null,
    samples,
  };
}

/** "tempo 92 BPM, observed; key A minor, inferred", the way find_samples states the session facts. */
export function formatSampleFacts(fit: SampleFit): string {
  return [fit.tempo && `tempo ${fit.tempo.bpm} BPM, ${fit.tempo.provenance}`, fit.key && `key ${fit.key.name}, ${fit.key.provenance}`]
    .filter(Boolean).join('; ');
}

// The hint stays one line; the full list is one click away in find_samples.
const SAMPLE_NAMES_SHOWN = 3;

/**
 * The measured part of a stem hint: "1 of 8 checks fails: clipping (Drums.wav, 3 runs)" when
 * something fails, warnings next, and "all 8 checks pass" only when every check passed.
 */
export function formatStemMeasurement(stems: StemMeasurement): string {
  const { checks, fails, warnings, unknown } = stems;
  if (fails.length) return `${fails.length} of ${checks} ${fails.length === 1 ? 'checks fails' : 'checks fail'}: ${fails.join('; ')}`;
  const parts = [`none of the ${checks} checks fail`];
  if (warnings.length) parts.push(`${plural(warnings.length, 'warning')}: ${warnings.join('; ')}`);
  if (unknown) parts.push(`${unknown} not measured`);
  return warnings.length || unknown ? parts.join(', ') : `all ${checks} checks pass`;
}

const TAKE_LABELS = ['Clipped', 'Too quiet', 'Very short', 'Inconsistent level'];

function parseTakes(raw: Record<string, unknown>): TakeProblems | undefined {
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const { source, key } = raw;
  if (!text(source) || !text(key) || !Array.isArray(raw.takes) || !raw.takes.length) return undefined;
  const takes: TakeProblems['takes'] = [];
  for (const item of raw.takes) {
    const row = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null;
    const name = row && text(row.name) ? fileName(row.name.trim()) : '';
    const problems = row && Array.isArray(row.problems) ? row.problems : [];
    if (!name || !problems.length || !problems.every(label => typeof label === 'string' && TAKE_LABELS.includes(label))) return undefined;
    takes.push({ name, problems: problems as string[] });
  }
  return { source: source.trim(), key, takes };
}

/** "Clipped: Lead Vox take 3; Too quiet: Lead Vox take 4", Take Review's labels in its order. */
export function formatTakeProblems(takes: TakeProblems['takes']): string {
  return TAKE_LABELS.map(label => {
    const named = takes.filter(take => take.problems.includes(label)).map(take => take.name);
    return named.length ? `${label}: ${named.join(', ')}` : '';
  }).filter(Boolean).join('; ');
}

/** "1:12" for 72.4 seconds: the m:ss play_section takes, seconds dropped rather than rounded past the note. */
export function noteClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

const NOTE_TEXT_MAX = 60;
const NOTES_SHOWN = 2;

/** Main already cut the text; this cut keeps the line short whatever arrives. */
function shortNote(text: string): string {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
  return chars.length <= NOTE_TEXT_MAX ? chars.join('') : `${chars.slice(0, NOTE_TEXT_MAX - 1).join('').trimEnd()}\u2026`;
}

function parseNoteNews(raw: Record<string, unknown>): NoteNews | undefined {
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const { key, author, versionId, versionNumber, count } = raw;
  if (!text(key) || !text(author) || !text(versionId) || versionId.length > 128) return undefined;
  if (typeof versionNumber !== 'number' || !Number.isSafeInteger(versionNumber) || versionNumber < 1) return undefined;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return undefined;
  if (!Array.isArray(raw.notes) || !raw.notes.length || raw.notes.length > Math.min(count, NOTES_SHOWN)) return undefined;
  const notes: NoteNews['notes'] = [];
  for (const item of raw.notes) {
    const row = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null;
    if (!row || typeof row.seconds !== 'number' || !Number.isFinite(row.seconds) || row.seconds < 0 || !text(row.text)) return undefined;
    notes.push({ seconds: row.seconds, text: shortNote(row.text) });
  }
  return { key, author: author.replace(/\s+/gu, ' ').trim(), versionId, versionNumber, notes, count };
}

/** "1:12 “vocal too loud in the chorus”, 2:40 “kick masks the bass” and 1 more". */
export function formatNoteMoments(news: NoteNews): string {
  const named = news.notes.map(note => `${noteClock(note.seconds)} \u201c${note.text}\u201d`).join(', ');
  return news.count > news.notes.length ? `${named} and ${news.count - news.notes.length} more` : named;
}

// next_fixes keeps its lines short; this only stops a malformed event from filling the composer.
const DIGEST_HEADLINE_MAX = 400;

function parseDigest(raw: Record<string, unknown>): ReturnDigest | undefined {
  const { total, headline } = raw;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1) return undefined;
  if (typeof headline !== 'string' || !headline.trim() || headline.length > DIGEST_HEADLINE_MAX) return undefined;
  // Main sends names only; anything that starts like a full path is not one of its headlines.
  if (/(?:^|[\s(\u201c"])(?:~?\/|[A-Za-z]:\\)\S/.test(headline)) return undefined;
  return { total, headline: headline.replace(/\s+/gu, ' ').trim() };
}

/**
 * "Back on Glass Harbor: 3 things open, most urgent: Glass Harbor Master.wav, delivery (distribution):
 * 3 of 9 checks fail: mono (stereo expected), clipping (8800 runs) and 1 more. Fix list?" The headline is
 * next_fixes' own first line, unchanged.
 */
export function formatReturnDigest(projectName: string, digest: ReturnDigest): string {
  const stop = /[.!?]$/.test(digest.headline) ? digest.headline : `${digest.headline}.`;
  return `Back on ${projectName}: ${plural(digest.total, 'thing')} open, most urgent: ${stop} Fix list?`;
}

// The tags followupHint.ts sends for note_followup's caveats; anything else is not one of them.
const FOLLOWUP_CAVEATS = new Set(['format changed', 'mono and stereo', 'lengths differ']);
const AUTHOR_MAX = 80;

function parseFollowup(raw: Record<string, unknown>): FollowupFinding | undefined {
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const delta = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value));
  const { key, fileName: name, author, versionNumber, noteSeconds, loudnessDeltaLu, truePeakDeltaDb } = raw;
  if (!text(key) || key.length > 128 || !text(name) || !text(author) || author.length > AUTHOR_MAX || /[\\/]/.test(author)) return undefined;
  if (typeof versionNumber !== 'number' || !Number.isSafeInteger(versionNumber) || versionNumber < 1) return undefined;
  if (typeof noteSeconds !== 'number' || !Number.isFinite(noteSeconds) || noteSeconds < 0) return undefined;
  if (!delta(loudnessDeltaLu) || !delta(truePeakDeltaDb) || (loudnessDeltaLu === null && truePeakDeltaDb === null)) return undefined;
  if (!Array.isArray(raw.caveats) || !raw.caveats.every(tag => typeof tag === 'string' && FOLLOWUP_CAVEATS.has(tag))) return undefined;
  return { key, fileName: fileName(name.trim()), author: author.replace(/\s+/gu, ' ').trim(), versionNumber, noteSeconds,
    loudnessDeltaLu, truePeakDeltaDb, caveats: raw.caveats as string[] };
}

// note_followup's "about the same" thresholds (electron/mixCheck/mixVersions.ts LOUDNESS_SAME_LU and
// TRUE_PEAK_SAME_DB). Not imported: that module pulls in Node and this one runs in the renderer.
const LOUDNESS_SAME_LU = 0.5;
const TRUE_PEAK_SAME_DB = 0.5;

/**
 * "Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?"
 * Loudness when it was measured, else true peak. Caveat tags in brackets. Never says resolved or names an instrument.
 */
export function formatFollowupHint(finding: FollowupFinding): string {
  const { loudnessDeltaLu: loud, truePeakDeltaDb: peak, versionNumber } = finding;
  const than = `v${versionNumber}`;
  const measured = loud !== null
    ? Math.abs(loud) < LOUDNESS_SAME_LU ? `that section is about as loud as ${than} (within ${LOUDNESS_SAME_LU} LU)`
      : `that section is ${one(Math.abs(loud))} LU ${loud > 0 ? 'louder' : 'quieter'} than ${than}`
    : Math.abs(peak!) < TRUE_PEAK_SAME_DB ? `that section's true peak is about the same as ${than} (within ${TRUE_PEAK_SAME_DB} dB)`
      : `that section's true peak is ${one(Math.abs(peak!))} dB ${peak! > 0 ? 'higher' : 'lower'} than ${than}`;
  const tags = finding.caveats.length ? ` (${finding.caveats.join(', ')})` : '';
  return `${finding.fileName} after ${finding.author}'s note at ${noteClock(finding.noteSeconds)}: ${measured}${tags}. Draft a reply?`;
}

/** Turns raw IPC payloads into stamped events, dropping anything malformed. Keeps the history short. */
export function recordEvent(events: HintEvent[], payload: unknown, now: number): HintEvent[] {
  if (!payload || typeof payload !== 'object') return events;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.type !== 'string') return events;
  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  const event: HintEvent = {
    type: raw.type,
    filePath: text(raw.filePath),
    projectId: text(raw.projectId),
    role: text(raw.role),
    versionId: text(raw.versionId),
    missingDependencies: raw.missingDependencies,
    receivedAt: now,
  };
  if (event.type === BOUNCE_INSIGHT_TYPE) {
    // An insight without real numbers or a project to match is useless; drop it instead of guessing.
    event.insight = parseInsight(raw);
    if (!event.insight || !event.projectId) return events;
  }
  if (event.type === STEM_INSIGHT_TYPE) {
    event.stems = parseStems(raw);
    if (!event.stems || !event.projectId) return events;
  }
  if (event.type === SAMPLE_INSIGHT_TYPE) {
    event.sampleFit = parseSampleFit(raw);
    if (!event.sampleFit || !event.projectId) return events;
  }
  if (event.type === TAKE_INSIGHT_TYPE) {
    event.takes = parseTakes(raw);
    if (!event.takes || !event.projectId) return events;
  }
  if (event.type === NOTE_INSIGHT_TYPE) {
    event.noteNews = parseNoteNews(raw);
    if (!event.noteNews || !event.projectId) return events;
  }
  if (event.type === RETURN_DIGEST_TYPE) {
    event.digest = parseDigest(raw);
    if (!event.digest || !event.projectId) return events;
  }
  if (event.type === FOLLOWUP_INSIGHT_TYPE) {
    event.followup = parseFollowup(raw);
    if (!event.followup || !event.projectId || !event.filePath) return events;
  }
  return [...events, event].filter(row => now - row.receivedAt <= EXPIRE_MS).slice(-MAX_EVENTS);
}

/**
 * The newest burst: walk back from the latest event while the gaps stay short.
 * Insights are annotations on an earlier event, not news of their own: one landing
 * 10 s after the bounce must neither start a new burst (hiding the bounce hint) nor
 * restart the settle wait. A sample insight follows a save or a measured bounce the
 * same way, so it stays out of bursts too and is offered on its own (see deriveHint).
 * A take insight is settled in main too, and the next take's file events must not push
 * it out of the latest burst while the producer keeps recording, so it is offered on its own.
 */
// A note hint comes from a poll of the published review notes, not from a file event, so it is offered on its own too.
// A return digest follows the producer picking a project, not a file event, so it is offered on its own as well.
// A follow-up was measured in main after the bounce settled, so it is offered on its own too.
const OUTSIDE_BURSTS = new Set([BOUNCE_INSIGHT_TYPE, SAMPLE_INSIGHT_TYPE, TAKE_INSIGHT_TYPE, NOTE_INSIGHT_TYPE, RETURN_DIGEST_TYPE, FOLLOWUP_INSIGHT_TYPE]);
const ON_THEIR_OWN = new Set([SAMPLE_INSIGHT_TYPE, TAKE_INSIGHT_TYPE, NOTE_INSIGHT_TYPE, RETURN_DIGEST_TYPE, FOLLOWUP_INSIGHT_TYPE]);

function latestBurst(events: HintEvent[]): HintEvent[] {
  const sorted = events.filter(event => !OUTSIDE_BURSTS.has(event.type)).sort((a, b) => a.receivedAt - b.receivedAt);
  const burst: HintEvent[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (burst.length && burst[0].receivedAt - sorted[i].receivedAt > BURST_GAP_MS) break;
    burst.unshift(sorted[i]);
  }
  return burst;
}

// `problems` only on a bounce hint: true unless that bounce was measured and the measurement found
// nothing (see measuredClean). A follow-up replaces only a clean bounce hint (deriveHint).
type Candidate = { priority: number; at: number; hint: ProactiveHint; problems?: boolean };

/**
 * True when Studio measured the bounce and found nothing the bounce hint would warn about: no delivery
 * failure, no clipped run and a true peak at or under the -1 dBTP ceiling (decided on the shown value,
 * as formatBounceMeasurement does). An unmeasured bounce is not clean: nothing says it is fine.
 */
export function measuredClean(insight: HintEvent['insight']): boolean {
  if (!insight) return false;
  if (insight.delivery && insight.delivery.fails.length) return false;
  if (Math.max(0, Math.round(insight.clipRuns)) > 0) return false;
  return Number(one(insight.truePeakDbtp)) <= TRUE_PEAK_CEILING_DBTP;
}

/**
 * The newest measurement for this bounce event: same project, and the same version or file.
 * It must have arrived after the bounce event, so a measurement of an earlier render that
 * wrote the same path never labels a newer one.
 */
function insightFor(event: HintEvent, insights: HintEvent[]): HintEvent['insight'] {
  const file = event.filePath ? fileName(event.filePath) : null;
  const match = insights.filter(row => row.receivedAt >= event.receivedAt && row.projectId === event.projectId && (
    (!!row.versionId && row.versionId === event.versionId) ||
    (row.filePath ? row.filePath === event.filePath : row.insight?.fileName === file)
  )).sort((a, b) => b.receivedAt - a.receivedAt)[0];
  return match?.insight;
}

function candidateFor(event: HintEvent, names: Map<string, string>, hasRoute: (command: string) => boolean, insights: HintEvent[]): Candidate | null {
  const known = event.projectId && names.has(event.projectId) ? event.projectId : null;
  const name = known ? names.get(known)! : null;
  if (event.type === 'bounce_detected' && event.filePath && CHECKABLE_ROLES.has(event.role ?? '')) {
    const file = fileName(event.filePath);
    const lead = name ? `New bounce in ${name}: ${file}` : `New bounce: ${file}`;
    const reason = `Studio saw ${file} land in an export folder${name ? ` for ${name}` : ''}.`;
    const insight = insightFor(event, insights);
    // "Details?" opens the comparison only when the composer routes those exact two names; otherwise
    // the hint keeps Mix Check, and the comparison line still reports what was measured.
    const versus = insight?.versus;
    const compare = versus && !QUOTE_CHAR.test(insight.fileName) && !QUOTE_CHAR.test(versus.fileName)
      ? compareBouncesCommand(insight.fileName, versus.fileName) : null;
    const compareRoutes = !!compare && hasRoute(compare)
      && routesExactly(compare, 'compare_mix_versions', { to: insight!.fileName, from: versus!.fileName });
    // Only a master that fails a delivery check carries this; a passing master reads as before.
    // With it, the clip count is left to Delivery Check: Mix Check counts runs of 2 or more full-scale
    // samples and Delivery Check runs of 3 or more, so both in one line would give two numbers for
    // the same thing, or a count next to a list that implies clipping passed. Details opens
    // check_delivery, whose receipt carries the count it judged by.
    const delivery = insight?.delivery;
    const deliver = delivery && !QUOTE_CHAR.test(insight.fileName) ? deliveryCommand(insight.fileName, delivery.preset) : null;
    const deliverRoutes = !!deliver && hasRoute(deliver)
      && routesExactly(deliver, 'check_delivery', { file: insight!.fileName, preset: delivery!.preset });
    const measuredText = insight
      ? `${lead}, ${formatBounceMeasurement(insight, { clipping: !delivery })}.${versus ? ` Versus ${versus.label}: ${versus.summary}.` : ''}`
        + `${delivery ? ` ${formatDeliveryFailures(delivery)}.` : ''} Details?` : `${lead}. Check it?`;
    // With both a delivery failure and a comparison, Details runs check_delivery. The comparison is
    // already stated in full in the hint, while the failures may be cut to two, and a failed
    // delivery requirement is what would get the master sent back by a distributor, so the full
    // check is the more useful click. Each falls back to the next when the composer cannot route it.
    const command = deliverRoutes ? deliver! : compareRoutes ? compare! : CHECK_MIX_COMMAND;
    // Same id either way, so a dismissal or an answer covers the plain and the measured wording alike.
    return { priority: PRIORITY.bounce, at: event.receivedAt, problems: !measuredClean(insight), hint: {
      id: `bounce:${event.filePath}`,
      projectId: known,
      text: measuredText,
      command,
      // "This bounce against" and not "newer against older": the earlier pick can carry a higher version number.
      reason: insight
        ? `${reason} Measured on this computer after the render finished.${versus ? ` Compared this bounce against ${versus.fileName}, the way Mix Version Compare reports it.` : ''}`
          + `${delivery ? ` Checked for ${delivery.preset} the way Delivery Check does; failing: ${delivery.fails.join('; ')}.` : ''}`
        : reason,
    } };
  }
  // Unlike a bounce insight this is news of its own: the stem files themselves raise no hint.
  if (event.type === STEM_INSIGHT_TYPE && event.stems && hasRoute(stemsCommand(event.stems.folder))) {
    const { stems } = event;
    const where = `${plural(stems.files, 'file')} in ${stems.folder}`;
    return { priority: PRIORITY.stems, at: event.receivedAt, hint: {
      id: `stems:${event.projectId}:${stems.folder}:${stems.key}`,
      projectId: known,
      text: `${name ? `New stems in ${name}: ${where}` : `New stems: ${where}`}, ${formatStemMeasurement(stems)}. Details?`,
      command: stemsCommand(stems.folder),
      reason: `Studio checked the stems in ${stems.folder} on this computer after the export went quiet.`,
    } };
  }
  // find_samples needs a real project to rank against, so an unknown project gets no sample hint.
  if (event.type === SAMPLE_INSIGHT_TYPE && event.sampleFit && known && hasRoute(FIND_SAMPLES_COMMAND)) {
    const fit = event.sampleFit;
    const names = fit.samples.slice(0, SAMPLE_NAMES_SHOWN).map(sample => sample.fileName).join(', ');
    const more = fit.samples.length > SAMPLE_NAMES_SHOWN ? ` and ${fit.samples.length - SAMPLE_NAMES_SHOWN} more` : '';
    const evidence = fit.samples.map(sample => `${sample.fileName}: ${sample.matches.map(match => `${match.text} (${match.provenance}: ${match.source})`).join(', ')}`);
    return { priority: PRIORITY.samples, at: event.receivedAt, hint: {
      id: `samples:${known}:${fit.tempo?.bpm ?? '-'}:${fit.key?.name ?? '-'}`,
      projectId: known,
      text: `${fit.samples.length} samples in your library fit ${name} (${formatSampleFacts(fit)}): ${names}${more}. Details?`,
      command: FIND_SAMPLES_COMMAND,
      reason: `Studio ranked your own indexed library against ${name} on this computer. ${evidence.join('; ')}. Nothing was downloaded or moved.`,
    } };
  }
  // Unlike a bounce insight this is news of its own: the take files themselves raise no hint.
  // review_takes runs on a project, so a take in a project the composer does not know gets no hint.
  if (event.type === TAKE_INSIGHT_TYPE && event.takes && known) {
    const { source, key, takes } = event.takes;
    const command = hasRoute(takesCommand(source)) ? takesCommand(source) : ALL_TAKES_COMMAND;
    if (!hasRoute(command)) return null;
    const what = takes.length === 1 ? `New ${source} take` : `${takes.length} new ${source} takes`;
    const clipped = takes.some(take => take.problems.includes('Clipped'));
    return { priority: clipped ? PRIORITY.takeClipped : PRIORITY.take, at: event.receivedAt, hint: {
      id: `takes:${event.projectId}:${source.toLowerCase()}:${key}`,
      projectId: known,
      text: `${what} in ${name}: ${formatTakeProblems(takes)}. Details?`,
      command,
      reason: `Studio measured ${takes.length === 1 ? 'this take' : 'these takes'} on this computer once ${takes.length === 1 ? 'it' : 'each'} stopped growing, the way Take Review does. Wavi measures level, clipping and noise, not performance.`,
    } };
  }
  // play_section opens a project's published version, so a note on a project the composer does not
  // know gets no hint. Details is offered only as a command that routes to play_section at exactly
  // this moment (and this project, when named); otherwise there is no hint rather than a wrong click.
  if (event.type === NOTE_INSIGHT_TYPE && event.noteNews && known && name) {
    const news = event.noteNews;
    const position = noteClock(news.notes[0].seconds);
    const named = !QUOTE_CHAR.test(name) ? playFromCommand(position, name) : null;
    const namedRoutes = !!named && hasRoute(named) && routesExactly(named, 'play_section', { position })
      && routedProject(named) === name;
    const bare = playFromCommand(position);
    const bareRoutes = hasRoute(bare) && routesExactly(bare, 'play_section', { position }) && routedProject(bare) === undefined;
    const command = namedRoutes ? named! : bareRoutes ? bare : null;
    if (!command) return null;
    const what = news.count === 1 ? 'a note' : `${news.count} notes`;
    return { priority: PRIORITY.notes, at: event.receivedAt, hint: {
      id: `notes:${known}:${news.key}`,
      projectId: known,
      text: `${news.author} left ${what} on ${name} (published v${news.versionNumber}): ${formatNoteMoments(news)}. Play ${position}?`,
      command,
      section: { position, versionId: news.versionId },
      reason: `Studio read the published review notes for ${name} and found ${what} from ${news.author} it had not seen before. Details opens published v${news.versionNumber} in the Wavi player at ${position}.`,
    } };
  }
  // A digest about a project the composer does not know gets no hint: "Back on" needs a name, and the
  // picker must be able to point at it. Fix list is offered only as a command that routes to next_fixes
  // with no project named, so it runs on the project the picker is pointed at when it is filled.
  if (event.type === RETURN_DIGEST_TYPE && event.digest && known && name) {
    if (!hasRoute(FIX_LIST_COMMAND) || !routesExactly(FIX_LIST_COMMAND, 'next_fixes', {}) || routedProject(FIX_LIST_COMMAND) !== undefined) return null;
    return { priority: PRIORITY.digest, at: event.receivedAt, hint: {
      id: `digest:${known}`,
      projectId: known,
      text: formatReturnDigest(name, event.digest),
      command: FIX_LIST_COMMAND,
      reason: `You came back to ${name}. This is the top of the fix list Wavi built from what it measured and read this session; nothing was measured again.`,
    } };
  }
  // A reply draft runs on the picker's project, so a follow-up on a project the composer does not know gets
  // no hint. Details is offered only as a command that routes to draft_note_reply for exactly this author
  // with no project named; otherwise there is no hint rather than a wrong click.
  if (event.type === FOLLOWUP_INSIGHT_TYPE && event.followup && known && name) {
    const finding = event.followup;
    const command = replyCommand(finding.author);
    if (!hasRoute(command) || !routesExactly(command, 'draft_note_reply', { author: finding.author }) || routedProject(command) !== undefined) return null;
    const moment = noteClock(finding.noteSeconds);
    return { priority: PRIORITY.followup, at: event.receivedAt, hint: {
      id: `followup:${known}:${finding.key}`,
      projectId: known,
      text: formatFollowupHint(finding),
      command,
      reason: `Studio measured ${finding.fileName} against the file it published as v${finding.versionNumber}, around ${finding.author}'s note at ${moment}, the way \u201cDid I address ${finding.author}'s note?\u201d does. These are measurements of the whole mix; Wavi can\u2019t hear individual instruments and doesn\u2019t mark notes resolved. Details fills a reply draft; nothing is sent.`,
    } };
  }
  // A version hint needs a real project to compare in, so an unknown project gets none.
  if (event.type === 'version_created' && known && hasRoute(COMPARE_VERSIONS_COMMAND)) {
    return { priority: PRIORITY.version, at: event.receivedAt, hint: {
      id: versionKey(event),
      projectId: known,
      text: `New version of ${name} saved. Compare it with the previous one?`,
      command: COMPARE_VERSIONS_COMMAND,
      reason: `Studio recorded a new confirmed version of ${name}.`,
    } };
  }
  if (event.type === 'project_changed' && event.filePath && hasRoute(MISSING_PLUGINS_COMMAND)) {
    const missing = missingList(event.missingDependencies);
    if (!missing.length) return null;
    const file = fileName(event.filePath);
    const count = `${missing.length} missing ${missing.length === 1 ? 'item' : 'items'}`;
    return { priority: PRIORITY.missing, at: event.receivedAt, hint: {
      id: `missing:${event.filePath}:${[...missing].sort().join('|')}`,
      projectId: known,
      text: name ? `${name} was saved with ${count}. See which?` : `${file} was saved with ${count}. See which?`,
      command: MISSING_PLUGINS_COMMAND,
      reason: `The save of ${file} reported: ${missing.join(', ')}.`,
    } };
  }
  return null;
}

export type DeriveOptions = {
  now: number;
  projects: { id: string; project_name: string }[];
  dismissed: ReadonlySet<string>;
  /**
   * Dismissals that hold only for the event they were made for and older ones: composer id to that event's time
   * (hintDismissalStore.ts). The companion reads every dismissal this way; the composer passes its own in `dismissed`
   * and the companion's here, so a companion click never hides a later event with the same id.
   */
  dismissedAt?: ReadonlyMap<string, number>;
  quiet: HintQuiet;
  // Whether the composer can route a command; a hint whose command would not be understood is never offered.
  hasRoute: (command: string) => boolean;
};

/** At most one hint from the latest burst of events, or null while quiet, settling, expired or dismissed. */
export function deriveHint(events: HintEvent[], options: DeriveOptions): ProactiveHint | null {
  return deriveTimedHint(events, options)?.hint ?? null;
}

/**
 * deriveHint, with the time of the event the hint came from. The companion's opaque id hashes it, so a later event
 * that reuses a composer id (a re-bounce over the same file name, the next return digest) is a new hint there.
 */
export function deriveTimedHint(events: HintEvent[], options: DeriveOptions): { hint: ProactiveHint; at: number } | null {
  const { now, quiet } = options;
  if (quiet.busy || quiet.approvalPending || quiet.choicePending || quiet.inputHasText) return null;
  const burst = latestBurst(events);
  // Sample and take insights were settled in main before they were sent, so they need no wait of
  // their own, but they never jump in while a burst is still settling.
  const samples = events.filter(event => (event.type === SAMPLE_INSIGHT_TYPE && event.sampleFit) || (event.type === TAKE_INSIGHT_TYPE && event.takes)
    || (event.type === NOTE_INSIGHT_TYPE && event.noteNews) || (event.type === RETURN_DIGEST_TYPE && event.digest)
    || (event.type === FOLLOWUP_INSIGHT_TYPE && event.followup));
  if (!burst.length && !samples.length) return null;
  if (burst.length && now - burst[burst.length - 1].receivedAt < SETTLE_MS) return null;
  const names = new Map(options.projects.map(row => [row.id, row.project_name]));
  const insights = events.filter(event => event.type === BOUNCE_INSIGHT_TYPE && event.insight);
  const offered = [...burst, ...samples]
    .filter(event => now - event.receivedAt <= EXPIRE_MS)
    .map(event => ({ event, row: candidateFor(event, names, options.hasRoute, insights) }))
    .filter((item): item is { event: HintEvent; row: Candidate } => !!item.row);
  // A follow-up and the bounce hint for the same render are never shown as two lines at once:
  //   - When Studio measured that bounce and found nothing (measuredClean), the follow-up replaces the
  //     plain bounce hint, and dismissing the follow-up does not bring it back: it had nothing to warn about.
  //   - Otherwise (clipping, a true peak over the ceiling, a Delivery Check failure, or not measured) the
  //     bounce hint stays and goes first, and the follow-up waits until the bounce hint is dismissed or
  //     answered. A reply nudge never hides a render that would be sent back.
  const isDismissed = (id: string, at: number) => options.dismissed.has(id) || (options.dismissedAt?.get(id) ?? -Infinity) >= at;
  const bounceRows = new Map(offered.filter(item => item.event.type === 'bounce_detected').map(item => [item.row.hint.id, item.row]));
  const hidden = new Set<string>();
  for (const item of offered) {
    if (item.event.type !== FOLLOWUP_INSIGHT_TYPE) continue;
    const bounceId = `bounce:${item.event.filePath}`;
    const bounce = bounceRows.get(bounceId);
    if (bounce?.problems && !isDismissed(bounceId, bounce.at)) hidden.add(item.row.hint.id);
    else hidden.add(bounceId);
  }
  const candidates = offered.map(item => item.row)
    .filter(row => !hidden.has(row.hint.id) && !isDismissed(row.hint.id, row.at));
  // The digest outranks only what was already there when it arrived; a fresher hint of any kind wins.
  const freshest = Math.max(-Infinity, ...candidates.filter(row => !row.hint.id.startsWith('digest:')).map(row => row.at));
  const top = candidates
    .filter(row => !row.hint.id.startsWith('digest:') || row.at >= freshest)
    .sort((a, b) => b.priority - a.priority || b.at - a.at)[0];
  return top ? { hint: top.hint, at: top.at } : null;
}

/** When the derived hint can next change on its own (settling ends or a hint expires), so the composer can re-check. */
export function nextReviewAt(events: HintEvent[], now: number): number | null {
  const times = events.filter(event => event.type !== BOUNCE_INSIGHT_TYPE).flatMap(event => ON_THEIR_OWN.has(event.type)
    ? [event.receivedAt + EXPIRE_MS + 1] : [event.receivedAt + SETTLE_MS, event.receivedAt + EXPIRE_MS + 1]).filter(at => at > now);
  return times.length ? Math.min(...times) : null;
}

/** One suggestion line: a fresh event hint wins over the static Sample Scout hint. */
export function pickSuggestion<T extends { projectId: string; text: string; command: string }>(
  proactive: ProactiveHint | null, sample: T | null, shownProject: string, quiet: HintQuiet,
): { kind: 'proactive'; hint: ProactiveHint } | { kind: 'sample'; hint: T } | null {
  if (proactive) return { kind: 'proactive', hint: proactive };
  if (sample && sample.projectId === shownProject && !quiet.inputHasText && !quiet.approvalPending && !quiet.choicePending) {
    return { kind: 'sample', hint: sample };
  }
  return null;
}
