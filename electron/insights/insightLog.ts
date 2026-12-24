/**
 * Insight log: the proactive findings Studio already measured this run, kept so a producer
 * away from the computer can ask "What did Wavi notice?" from the phone.
 *
 * Bounce Insight, Stem Insight, Take Insight, Missing on save, Sample Insight and Note Insight only send their events to the renderer,
 * where a hint fades after a few minutes. This keeps a short copy of each event as it is
 * sent, newest first and per project. It stores only what the event carried (file names,
 * counts, measured numbers, the time it was measured), never re-measures and never fills a
 * gap. Full paths stay out, so nothing here can leak the home folder.
 *
 * In memory only: nothing is written to disk and nothing is sent anywhere by this module.
 * It is cleared on sign out and account switch, next to bounceInsight.reset(), so one
 * account never reads another's findings.
 */
import path from 'node:path';
import { NOTES_SHOWN, NOTE_TEXT_MAX as NOTE_TEXT_LIMIT, noteClock, shortText } from '../collabNotes/noteInsight';

/** Enough for a long afternoon away without growing forever. */
export const MAX_INSIGHTS = 50;
/** One project cannot crowd every other project out of the log. */
export const MAX_PER_PROJECT = 10;

type Base = { projectId: string; measuredAt: string };
export type InsightEntry =
  // versus: how it measured against the earlier bounce of the same mix, as Mix Version Compare words it. Names only.
  // delivery: only for a master that failed a check of check_delivery's default preset, in its own wording. No paths.
  | Base & { kind: 'bounce'; fileName: string; integratedLufs: number; truePeakDbtp: number; clipRuns: number; versus?: BounceVersus; delivery?: BounceDelivery }
  | Base & { kind: 'stems'; folder: string; files: number; checks: number; fails: string[]; warnings: string[]; unknown: number }
  | Base & { kind: 'missing_on_save'; fileName: string; missing: string[] }
  // Take names as Take Review gives them (no path, no extension) and Take Review's own problem labels.
  | Base & { kind: 'takes'; source: string; takes: Array<{ name: string; problems: string[] }> }
  // Note Insight: the author's display name, the published version number, the first note times
  // with their text already cut by noteInsight, and how many notes the hint covered. No ids or emails.
  | Base & { kind: 'notes'; author: string; versionNumber: number; notes: Array<{ seconds: number; text: string }>; count: number }
  | Base & {
    kind: 'samples';
    // The session facts Sample Scout ranked against, with the project manifest's provenance.
    tempo: { bpm: number; provenance: Provenance } | null;
    key: { name: string; provenance: Provenance } | null;
    // File names only, best first, with the key and tempo matches exactly as find_samples gave them.
    samples: Array<{ fileName: string; matches: Array<{ text: string; provenance: Provenance; source: string }> }>;
  };

type Provenance = 'observed' | 'inferred';
type BounceVersus = { fileName: string; label: string; summary: string };
type BounceDelivery = { preset: string; checks: number; fails: string[] };

export type InsightSnapshot = {
  entries: InsightEntry[];
  /** When this log began: Studio start, or the last sign out or account switch. */
  since: number;
  /** True once the log was cleared by a sign out or account switch. */
  cleared: boolean;
};

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const name = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const names = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every(name) ? (value as string[]).map(item => item.trim()) : null;
const validTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const provenance = (value: unknown): value is Provenance => value === 'observed' || value === 'inferred';
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
// Only the last path part, whichever separator the sender used, so a full path can never be kept.
const baseName = (value: string) => value.trim().split(/[\\/]/).filter(Boolean).pop() ?? '';

/** Bounce Insight's comparison, or undefined when any part is missing. The earlier render by file name only. */
function versusOf(value: unknown): BounceVersus | undefined {
  const raw = record(value);
  if (!raw || !name(raw.fileName) || !baseName(raw.fileName) || !name(raw.label) || !name(raw.summary)) return undefined;
  // A label that is a file name could carry a path too; keep only its last part.
  return { fileName: baseName(raw.fileName), label: baseName(raw.label), summary: raw.summary.trim() };
}

/** Bounce Insight's delivery failures for a master, or undefined when any part is missing or could carry a path. */
function deliveryOf(value: unknown): BounceDelivery | undefined {
  const raw = record(value);
  const fails = raw ? names(raw.fails) : null;
  if (!raw || !name(raw.preset) || !count(raw.checks) || raw.checks < 1 || !fails?.length || fails.length > raw.checks) return undefined;
  // Check names and measured values never hold a path separator, so a fragment that does is dropped whole.
  if (fails.some(fail => /[\\/]/.test(fail))) return undefined;
  return { preset: raw.preset.trim(), checks: raw.checks, fails };
}

/** Sample Insight's payload, or null when anything is missing. At least two fits, each with a match. */
function sampleEntry(raw: Record<string, unknown>, projectId: string): InsightEntry | null {
  const { measuredAt } = raw;
  if (!validTime(measuredAt)) return null;
  const tempoRaw = raw.tempo === null ? null : record(raw.tempo);
  const keyRaw = raw.key === null ? null : record(raw.key);
  if ((raw.tempo !== null && !tempoRaw) || (raw.key !== null && !keyRaw)) return null;
  if (tempoRaw && (!finite(tempoRaw.bpm) || tempoRaw.bpm <= 0 || !provenance(tempoRaw.provenance))) return null;
  if (keyRaw && (!name(keyRaw.name) || !provenance(keyRaw.provenance))) return null;
  // Without a tempo or a key there was nothing to fit, so it is not a finding.
  if (!tempoRaw && !keyRaw) return null;
  if (!Array.isArray(raw.samples) || raw.samples.length < 2) return null;
  const samples: Extract<InsightEntry, { kind: 'samples' }>['samples'] = [];
  for (const item of raw.samples) {
    const row = record(item);
    if (!row || !name(row.fileName) || !baseName(row.fileName) || !Array.isArray(row.matches) || !row.matches.length) return null;
    const matches: Array<{ text: string; provenance: Provenance; source: string }> = [];
    for (const match of row.matches) {
      const fact = record(match);
      if (!fact || !name(fact.text) || !provenance(fact.provenance) || !name(fact.source)) return null;
      matches.push({ text: fact.text.trim(), provenance: fact.provenance, source: fact.source.trim() });
    }
    samples.push({ fileName: baseName(row.fileName), matches });
  }
  return {
    kind: 'samples', projectId, measuredAt,
    tempo: tempoRaw ? { bpm: tempoRaw.bpm as number, provenance: tempoRaw.provenance as Provenance } : null,
    key: keyRaw ? { name: (keyRaw.name as string).trim(), provenance: keyRaw.provenance as Provenance } : null,
    samples,
  };
}

/** Take Insight reports only these Take Review labels; anything else is not a take finding. */
const TAKE_PROBLEMS = ['Clipped', 'Too quiet', 'Very short', 'Inconsistent level'];

/** Take Insight's payload, or null when anything is missing. At least one take, each with a known problem. */
function takeEntry(raw: Record<string, unknown>, projectId: string): InsightEntry | null {
  const { source, measuredAt } = raw;
  if (!name(source) || !validTime(measuredAt) || !Array.isArray(raw.takes) || !raw.takes.length) return null;
  const takes: Array<{ name: string; problems: string[] }> = [];
  for (const item of raw.takes) {
    const row = record(item);
    const problems = row ? names(row.problems) : null;
    if (!row || !name(row.name) || !baseName(row.name) || !problems?.length || !problems.every(label => TAKE_PROBLEMS.includes(label))) return null;
    takes.push({ name: baseName(row.name), problems });
  }
  return { kind: 'takes', projectId, measuredAt, source: source.trim(), takes };
}

/** Note Insight's payload, or null when anything is missing. Text is cut again so a long one can never be kept. */
function noteEntry(raw: Record<string, unknown>, projectId: string): InsightEntry | null {
  const { author, versionNumber, count: total, measuredAt } = raw;
  if (!name(author) || !count(versionNumber) || versionNumber < 1 || !count(total) || total < 1 || !validTime(measuredAt)) return null;
  if (!Array.isArray(raw.notes) || !raw.notes.length || raw.notes.length > Math.min(total, NOTES_SHOWN)) return null;
  const notes: Array<{ seconds: number; text: string }> = [];
  for (const item of raw.notes) {
    const row = record(item);
    if (!row || !finite(row.seconds) || row.seconds < 0 || !name(row.text)) return null;
    notes.push({ seconds: row.seconds, text: shortText(row.text) });
  }
  return { kind: 'notes', projectId, measuredAt, author: author.replace(/\s+/gu, ' ').trim(), versionNumber, notes, count: total };
}

/** The log entry for one watcher event, or null when it is not an insight or is malformed. */
export function insightFromEvent(event: unknown): InsightEntry | null {
  if (!event || typeof event !== 'object') return null;
  const raw = event as Record<string, unknown>;
  if (!name(raw.projectId)) return null;
  const projectId = raw.projectId;
  if (raw.type === 'bounce_insight') {
    const { fileName, integratedLufs, truePeakDbtp, clipRuns, measuredAt } = raw;
    if (!name(fileName) || !finite(integratedLufs) || !finite(truePeakDbtp) || !count(clipRuns) || !validTime(measuredAt)) return null;
    const versus = versusOf(raw.versus);
    const delivery = deliveryOf(raw.delivery);
    return { kind: 'bounce', projectId, measuredAt, fileName, integratedLufs, truePeakDbtp, clipRuns, ...(versus ? { versus } : {}), ...(delivery ? { delivery } : {}) };
  }
  if (raw.type === 'stem_insight') {
    const { folder, files, checks, unknown, measuredAt } = raw;
    const fails = names(raw.fails), warnings = names(raw.warnings);
    if (!name(folder) || !count(files) || !count(checks) || checks < 1 || !count(unknown) || !fails || !warnings || !validTime(measuredAt)) return null;
    if (fails.length + warnings.length + unknown > checks) return null;
    return { kind: 'stems', projectId, measuredAt, folder, files, checks, fails, warnings, unknown };
  }
  if (raw.type === 'sample_insight') return sampleEntry(raw, projectId);
  if (raw.type === 'take_insight') return takeEntry(raw, projectId);
  if (raw.type === 'note_insight') return noteEntry(raw, projectId);
  // Only Missing on save's follow-up carries the list; a plain save event is not a finding.
  if (raw.type === 'project_changed' && 'missingDependencies' in raw) {
    const missing = names(raw.missingDependencies);
    // An empty list is Missing on save saying a later save of the file is clean; kept so the fix
    // list knows the older list is history.
    if (!missing || !name(raw.filePath) || !validTime(raw.timestamp)) return null;
    return { kind: 'missing_on_save', projectId, measuredAt: raw.timestamp, fileName: path.basename(raw.filePath), missing };
  }
  return null;
}

export interface InsightLog {
  /** Keeps a copy of an event that was just sent. Anything that is not a well-formed insight is ignored. */
  record: (event: unknown) => boolean;
  /** This project's insights, newest first, plus when the log began. */
  snapshot: (projectId: string) => InsightSnapshot;
  /** Forgets everything, for sign out and account switch. */
  reset: () => void;
}

export function createInsightLog(options: { now?: () => number; maxTotal?: number; maxPerProject?: number } = {}): InsightLog {
  const now = options.now ?? Date.now;
  const maxTotal = options.maxTotal ?? MAX_INSIGHTS;
  const maxPerProject = options.maxPerProject ?? MAX_PER_PROJECT;
  // Newest first, in the order the events were sent.
  let entries: InsightEntry[] = [];
  let since = now();
  let cleared = false;
  return {
    record(event) {
      const entry = insightFromEvent(event);
      if (!entry) return false;
      entries.unshift(entry);
      let kept = 0;
      entries = entries.filter(item => item.projectId !== entry.projectId || ++kept <= maxPerProject).slice(0, maxTotal);
      return true;
    },
    snapshot(projectId) {
      return { entries: entries.filter(entry => entry.projectId === projectId), since, cleared };
    },
    reset() {
      entries = [];
      since = now();
      cleared = true;
    },
  };
}

const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const plural = (amount: number, word: string) => `${amount} ${word}${amount === 1 ? '' : 's'}`;

/** Same wording as the composer's bounce hint, without the ceiling note, so the line stays a measurement. */
function bounceNumbers(entry: Extract<InsightEntry, { kind: 'bounce' }>): string {
  const peak = one(entry.truePeakDbtp);
  const clipping = entry.clipRuns === 0 ? 'no clipping' : `${entry.clipRuns} clipped ${entry.clipRuns === 1 ? 'run' : 'runs'}`;
  return `${one(entry.integratedLufs)} LUFS, true peak ${Number(peak) > 0 ? `+${peak}` : peak} dBTP, ${clipping}`;
}

/** "versus v2: +1.8 LU louder, true peak +0.6 dB", or nothing for a first bounce. */
const versusText = (entry: Extract<InsightEntry, { kind: 'bounce' }>) => (entry.versus ? `versus ${entry.versus.label}: ${entry.versus.summary}` : '');

/**
 * "delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (2640 runs) and 1 more",
 * the composer hint's wording. The evidence line lists every failure.
 */
export function deliveryText(delivery: BounceDelivery, all: boolean): string {
  const { preset, checks, fails } = delivery;
  const shown = all ? fails : fails.slice(0, 2);
  const more = fails.length - shown.length;
  const named = all ? fails.join('; ') : more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(' and ');
  return `delivery (${preset}): ${fails.length} of ${checks} ${fails.length === 1 ? 'checks fails' : 'checks fail'}: ${named}`;
}

export function stemCounts(entry: Extract<InsightEntry, { kind: 'stems' }>): string {
  const { checks, fails, warnings, unknown } = entry;
  if (!fails.length && !warnings.length && !unknown) return `all ${checks} checks pass`;
  const parts = [fails.length ? `${fails.length} of ${checks} ${fails.length === 1 ? 'checks fails' : 'checks fail'}` : `none of ${checks} checks fail`];
  if (warnings.length) parts.push(plural(warnings.length, 'warning'));
  if (unknown) parts.push(`${unknown} not measured`);
  return parts.join(', ');
}

/** "tempo 92 BPM, observed; key A minor, inferred", the way find_samples states session facts. */
function sessionFacts(entry: Extract<InsightEntry, { kind: 'samples' }>): string {
  return [entry.tempo && `tempo ${entry.tempo.bpm} BPM, ${entry.tempo.provenance}`, entry.key && `key ${entry.key.name}, ${entry.key.provenance}`]
    .filter(Boolean).join('; ');
}

/** "Clipped: Lead Vox take 3, Lead Vox take 5; Too quiet: Lead Vox take 4", in Take Review's label order. */
export function takeProblems(takes: Array<{ name: string; problems: string[] }>): string {
  return TAKE_PROBLEMS.map(label => {
    const named = takes.filter(take => take.problems.includes(label)).map(take => take.name);
    return named.length ? `${label}: ${named.join(', ')}` : '';
  }).filter(Boolean).join('; ');
}

/** "1:12 “vocal too loud in the chorus”, 2:40 “…” and 1 more", the composer hint's wording. */
export function noteMoments(notes: Array<{ seconds: number; text: string }>, count: number): string {
  const named = notes.map(note => `${noteClock(note.seconds)} \u201c${note.text}\u201d`).join(', ');
  return count > notes.length ? `${named} and ${count - notes.length} more` : named;
}

const noteCount = (count: number) => (count === 1 ? 'a note' : `${count} notes`);

function headline(entry: InsightEntry): string {
  if (entry.kind === 'bounce') {
    return `new bounce ${entry.fileName} (${bounceNumbers(entry)}${entry.versus ? `; ${versusText(entry)}` : ''}${entry.delivery ? `; ${deliveryText(entry.delivery, false)}` : ''})`;
  }
  if (entry.kind === 'stems') return `new stems in ${entry.folder} (${stemCounts(entry)})`;
  if (entry.kind === 'takes') return `new ${entry.source} ${entry.takes.length === 1 ? 'take' : 'takes'} to check (${takeProblems(entry.takes)})`;
  if (entry.kind === 'notes') return `${entry.author} left ${noteCount(entry.count)} on published v${entry.versionNumber} (${noteMoments(entry.notes, entry.count)})`;
  if (entry.kind === 'samples') {
    return `${entry.samples.length} samples from your library fit (${sessionFacts(entry)}): ${entry.samples.map(sample => sample.fileName).join(', ')}`;
  }
  if (!entry.missing.length) return `saved ${entry.fileName} with nothing missing`;
  return `saved ${entry.fileName} with ${plural(entry.missing.length, 'missing item')}`;
}

function detail(entry: InsightEntry): string {
  if (entry.kind === 'bounce') {
    return `new bounce | ${entry.fileName} | ${bounceNumbers(entry)}${entry.versus ? ` | ${versusText(entry)} (${entry.versus.fileName}; measurements, not a judgement)` : ''}`
      + `${entry.delivery ? ` | ${deliveryText(entry.delivery, true)} (checked the way Delivery Check does; common delivery guidance, not a specific distributor's contract)` : ''}`;
  }
  if (entry.kind === 'stems') {
    return [`new stems | ${entry.folder} | ${plural(entry.files, 'file')} | ${stemCounts(entry)}`,
      ...(entry.fails.length ? [`fails: ${entry.fails.join('; ')}`] : []),
      ...(entry.warnings.length ? [`warnings: ${entry.warnings.join('; ')}`] : [])].join(' | ');
  }
  if (entry.kind === 'takes') return `new takes | ${entry.source} | ${takeProblems(entry.takes)} | measured as Take Review measures; Wavi measures level, clipping and noise, not performance`;
  if (entry.kind === 'notes') {
    return `review notes | ${entry.author} | published v${entry.versionNumber} | ${noteMoments(entry.notes, entry.count)} | new since Studio's previous read of the published review notes; text cut at ${NOTE_TEXT_LIMIT} characters`;
  }
  if (entry.kind === 'samples') {
    const fits = entry.samples.map(sample => `${sample.fileName}: ${sample.matches.map(match => `${match.text} (${match.provenance}: ${match.source})`).join(', ')}`);
    return `samples that fit | ${sessionFacts(entry)} | ${fits.join('; ')} | ranked from your indexed library, nothing downloaded, generated or moved`;
  }
  if (!entry.missing.length) return `saved with nothing missing | ${entry.fileName} | the save Studio read after one with missing items; a plugin counts as missing when no installed plugin matches its name`;
  // The event does not say which names are plugins, and plugin matches are inferred, so say so.
  return `saved with missing items | ${entry.fileName} | ${entry.missing.join(', ')} | a plugin counts as missing when no installed plugin matches its name`;
}

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "11:42 AM" for today, "Dec 23, 2026, 11:42 PM" otherwise, in the computer's own time zone. */
export function clock(value: string | number, now: number): string {
  const at = new Date(value);
  return sameDay(at, new Date(now)) ? at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : at.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export const LOG_SCOPE = 'The log covers only this run of Studio.';

/** The recent_insights receipt: one summary sentence and one evidence line per insight. Pure, so the wording is tested. */
export function recentInsightsReceipt(projectName: string, snapshot: InsightSnapshot, limit: number, now: number): { summary: string; evidence: string[] } {
  if (!snapshot.entries.length) {
    const start = snapshot.cleared ? `since the sign out or account switch at ${clock(snapshot.since, now)}` : 'since Studio started';
    return { summary: `Wavi has not noticed anything new in ${projectName} ${start}. ${LOG_SCOPE}`, evidence: [] };
  }
  const shown = snapshot.entries.slice(0, Math.max(1, limit));
  const oldest = shown.reduce((min, entry) => Math.min(min, Date.parse(entry.measuredAt)), Infinity);
  const more = snapshot.entries.length > shown.length ? ` Showing the newest ${shown.length} of ${snapshot.entries.length}.` : '';
  return {
    summary: `Since ${clock(oldest, now)} Wavi noticed ${plural(shown.length, 'thing')} in ${projectName}: ${shown.map(headline).join('; ')}.${more} ${LOG_SCOPE}`,
    evidence: shown.map(entry => `${clock(entry.measuredAt, now)} | ${detail(entry)}`),
  };
}
