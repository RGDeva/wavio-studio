/**
 * Take Review: measures the raw takes of a recording session and flags the ones
 * worth a second look (clipped, too quiet, noisy, very short, level far from the rest).
 *
 * Read-only. It measures files Studio has already indexed for the project and never
 * reads a path a caller typed: `source` only filters indexed rows by name or role.
 * It reports measurements and flags. It never says a take is the best performance
 * and never judges the singing or playing.
 *
 * Analysis goes through the off-thread analyzeMixFile pool (or an injected analyser), one file at a time,
 * so a move of the analyser into a worker slots in without changes here.
 */
import path from 'node:path';
import type { MixAnalysis, MixAnalysisFailure } from '../mixCheck/analysis';
import { analyzeMixFileOffThread } from '../mixCheck/analysisPool';
import { renderReason, type MixFileRow } from '../mixCheck/mixCheck';

// ── Thresholds. Named so the receipt and the tests quote the same numbers. ──

/** A full-scale run this long or longer counts as clipping. */
export const CLIP_RUN_SAMPLES = 3;
/** True peak above this counts as clipping (intersample overs). */
export const CLIP_TRUE_PEAK_DBTP = 0;
/** A take whose sample peak stays below this is too quiet. */
export const TOO_QUIET_PEAK_DBFS = -18;
/** A noise floor above this is noisy, when the take also has real activity. */
export const NOISY_FLOOR_DBFS = -50;
/** "Real activity": at least this share of the take is clearly above its noise floor. */
export const MIN_ACTIVE_FRACTION = 0.1;
/** Shorter than this is probably a false start. */
export const VERY_SHORT_SECONDS = 2;
/** Integrated loudness more than this far from the group median is inconsistent. */
export const INCONSISTENT_LU = 6;
/** A median needs a few takes to mean anything; with two, both would be "off". */
export const MIN_TAKES_FOR_CONSISTENCY = 3;
/** Most takes measured in one request. Newest first; the rest are named as skipped. */
export const MAX_TAKES_PER_REQUEST = 40;
/** "Last session": takes whose modified times chain back from the newest with gaps this small or smaller. */
export const SESSION_GAP_MS = 2 * 60 * 60 * 1000;

export const TAKE_REVIEW_HONESTY = 'Wavi measures level, clipping and noise, not performance.';

export type TakeFlag = 'clipped' | 'too_quiet' | 'noisy' | 'very_short' | 'inconsistent_level';
export const FLAG_ORDER: TakeFlag[] = ['clipped', 'too_quiet', 'noisy', 'very_short', 'inconsistent_level'];
export const FLAG_LABEL: Record<TakeFlag, string> = {
  clipped: 'Clipped', too_quiet: 'Too quiet', noisy: 'Noisy', very_short: 'Very short', inconsistent_level: 'Inconsistent level',
};

export interface TakeReviewDeps {
  /** Indexed files of one project. */
  projectFiles: (projectId: string) => MixFileRow[];
  /** Injected for tests; defaults to the real analyser. */
  analyze?: (filePath: string) => Promise<MixAnalysis | MixAnalysisFailure>;
  now?: () => number;
}

export type TakeObserved = { summary: string; evidence: string[] };
export type TakeFailure = { status: 'not_found' | 'unsupported' | 'unavailable' | 'denied'; reason: string; evidence?: string[] };

const AUDIO = /\.(wav|wave|aiff?|aifc|flac|mp3|m4a|aac|ogg|opus)$/i;
export const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;
/** Words that make a numbered file a sample, not a take ("Kick 01.wav"). */
const SAMPLE_WORDS = new Set(['kick', 'snare', 'clap', 'hat', 'hats', 'hihat', 'hh', 'perc', '808', 'loop', 'loops', 'fx', 'sfx', 'riser', 'impact', 'shot', 'oneshot', 'crash', 'ride', 'tom', 'sample', 'samples']);
/**
 * Roles that rule a file out whatever its name says. Not 'stem': Studio's indexer gives that
 * role to every audio file found in a project folder, recordings included, so it says nothing
 * about whether a file is a take. A stem is still ruled out by its name or a Stems folder.
 */
const NOT_TAKE_ROLES = new Set(['reference', 'mix', 'master', 'sample', 'midi', 'artwork', 'lyrics', 'daw_project', 'project', 'analysis']);
/** Folder names that hold recordings, so a plainly numbered file there is a take. */
const RECORDING_FOLDERS = new Set(['takes', 'vocals', 'vocal', 'vox', 'comps', 'recorded', 'recordings', 'audio files', 'audio', 'tracking', 'di']);

// ── Name parsing ──────────────────────────────────────────────────────────

export interface TakeName {
  /** Source stem from the name, like "Lead Vox". Empty when the name is only a take marker. */
  stem: string;
  /** "take 3", "comp 03", "v2", "DI 2", "pass 1", "#03"; null when no marker was found. */
  marker: string | null;
  /** True when only a trailing number marked it, the weakest signal. */
  numberOnly: boolean;
}

const clean = (value: string) => value.replace(/[_]+/g, ' ').replace(/\s*-\s*$/, '').replace(/\s+/g, ' ').trim();

/**
 * Splits a file name into a source stem and a take marker. Recognises "take N", "tk N",
 * "pass N", "comp" (with or without a number), "vN", "DI" (with or without a number),
 * Pro Tools "_01-02" and plain trailing numbers. A bracketed timestamp (Ableton) is dropped.
 */
export function parseTakeName(fileName: string): TakeName {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  const sep = String.raw`(?:^|[\s_.\-#(])`;
  let m: RegExpExecArray | null;
  if ((m = new RegExp(String.raw`^(.*?)${sep}(take|tk|pass)[\s_.\-#]*(\d{1,4})\)?$`, 'i').exec(base))) {
    return { stem: clean(m[1]), marker: `${m[2].toLowerCase() === 'pass' ? 'pass' : 'take'} ${Number(m[3])}`, numberOnly: false };
  }
  if ((m = new RegExp(String.raw`^(.*?)${sep}(take|tk|pass)$`, 'i').exec(base))) {
    return { stem: clean(m[1]), marker: m[2].toLowerCase() === 'pass' ? 'pass' : 'take', numberOnly: false };
  }
  if ((m = new RegExp(String.raw`^(.*?)${sep}comp(?:[\s_.\-#]*(\d{1,4}))?$`, 'i').exec(base))) {
    return { stem: clean(m[1]), marker: m[2] ? `comp ${m[2]}` : 'comp', numberOnly: false };
  }
  if ((m = new RegExp(String.raw`^(.*?)${sep}v(\d{1,3})$`, 'i').exec(base))) {
    return { stem: clean(m[1]), marker: `v${Number(m[2])}`, numberOnly: false };
  }
  // DI stays in the stem: "Gtr DI 2" groups as "Gtr DI", the recording a re-amp starts from.
  if ((m = new RegExp(String.raw`^(.*?${sep}DI)(?:[\s_.\-#]*(\d{1,4}))?$`).exec(base))) {
    return { stem: clean(m[1].replace(/^[\s_.\-#(]+/, '')), marker: m[2] ? `DI ${Number(m[2])}` : 'DI', numberOnly: false };
  }
  if ((m = /^(.*?[\p{L}][^_]*?)_(\d{1,3})-(\d{1,3})$/u.exec(base))) {
    return { stem: clean(m[1]), marker: `#${m[2]}-${m[3]}`, numberOnly: false };
  }
  if ((m = /^(.*?\p{L}.*?)[\s_.\-#(]+(\d{1,4})\)?$/u.exec(base))) {
    return { stem: clean(m[1]), marker: `#${m[2]}`, numberOnly: true };
  }
  return { stem: clean(base), marker: null, numberOnly: false };
}

const words = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const folderNames = (filePath: string) => filePath.toLowerCase().split(/[/\\]/).slice(0, -1);

/** Observed role labels a producer would recognise as a source name. */
function roleSource(role: string | null | undefined): string | null {
  if (!role) return null;
  if (role === 'vocal_take' || role === 'vocal') return 'Vocal';
  if (role === 'guitar') return 'Guitar';
  return null;
}

export interface TakeCandidate {
  file: MixFileRow;
  source: string;
  /** Where the source name came from. */
  basis: 'file name' | 'role' | 'folder';
  marker: string;
}

/** Why a row is a take, or null. Renders, references, stems and samples are not. */
export function asTake(file: MixFileRow): TakeCandidate | null {
  if (!AUDIO.test(file.file_name)) return null;
  if (file.role && NOT_TAKE_ROLES.has(file.role)) return null;
  if (renderReason(file)) return null;
  const nameWords = words(file.file_name.replace(/\.[^.]+$/, ''));
  if (nameWords.some(word => ['mix', 'master', 'bounce', 'reference', 'ref', 'stem', 'stems'].includes(word))) return null;
  const folders = folderNames(file.file_path);
  if (folders.includes('stems')) return null;
  const parsed = parseTakeName(file.file_name);
  const observedTake = file.role === 'vocal_take' || file.role === 'take';
  const inRecordingFolder = folders.some(name => RECORDING_FOLDERS.has(name));
  if (!parsed.marker && !observedTake) return null;
  if (parsed.numberOnly && !observedTake) {
    // A numbered file is a take only when nothing says it is a sample ("Kick 01.wav").
    if (words(parsed.stem).some(word => SAMPLE_WORDS.has(word))) return null;
    if (!inRecordingFolder && folders.some(name => ['samples', 'loops', 'imported'].includes(name)) && !folders.includes('recorded')) return null;
  }
  let source = parsed.stem;
  let basis: TakeCandidate['basis'] = 'file name';
  if (!source || !/\p{L}/u.test(source)) {
    const fromRole = roleSource(file.role);
    const folder = file.file_path.split(/[/\\]/).slice(-2, -1)[0];
    if (fromRole) { source = fromRole; basis = 'role'; } else if (folder) { source = folder; basis = 'folder'; } else source = 'Untitled';
  }
  return { file, source, basis, marker: parsed.marker ?? 'take' };
}

// ── Filters ───────────────────────────────────────────────────────────────

/** Spoken families (one word) and the name words that belong to them. */
const SOURCE_FAMILIES: Array<{ asked: RegExp; words: Set<string>; roles: Set<string> }> = [
  { asked: /^(?:vocals?|vox|voc|voice|singing|adlibs?|harmon(?:y|ies)|bgvs?|bvs?)$/,
    words: new Set(['vocal', 'vocals', 'vox', 'voc', 'vo', 'voice', 'adlib', 'adlibs', 'bgv', 'bgvs', 'bv', 'bvs', 'harmony', 'harmonies', 'lead', 'dbl', 'double']),
    roles: new Set(['vocal_take', 'vocal']) },
  { asked: /^(?:guitars?|gtrs?|gt)$/, words: new Set(['guitar', 'guitars', 'gtr', 'gtrs', 'gt', 'acoustic', 'ac']), roles: new Set(['guitar']) },
  { asked: /^bass(?:es)?$/, words: new Set(['bass']), roles: new Set() },
  { asked: /^(?:keys|piano|keyboards?|rhodes|organ|synths?)$/, words: new Set(['keys', 'piano', 'rhodes', 'organ', 'synth', 'synths', 'keyboard']), roles: new Set() },
  { asked: /^(?:drums?|kit)$/, words: new Set(['drum', 'drums', 'kick', 'snare', 'oh', 'overhead', 'overheads', 'room', 'tom', 'toms', 'kit']), roles: new Set() },
];

/** The asked source without filler: "the vocal takes" is "vocal". */
export const sourceWords = (asked: string) => words(asked).filter(word => !['take', 'takes', 'the', 'my', 'our', 'all'].includes(word));

/**
 * Whether a take belongs to the asked source ("vocal", "guitar", "Lead Vox", "lead vocal").
 * The last word may be a family ("vocal" covers Vox, Adlibs, BGV and the vocal_take role);
 * any words before it must appear in the source name, so "lead vocal" is Lead Vox, not Vox.
 */
export function matchesSource(take: TakeCandidate, asked: string): boolean {
  const wanted = sourceWords(asked);
  if (!wanted.length) return true;
  const own = words(take.source);
  if (` ${own.join(' ')} `.includes(` ${wanted.join(' ')} `)) return true;
  const family = SOURCE_FAMILIES.find(entry => entry.asked.test(wanted[wanted.length - 1]));
  if (!family) return false;
  const qualifiers = wanted.slice(0, -1);
  const inFamily = own.some(word => family.words.has(word)) || (!!take.file.role && family.roles.has(take.file.role));
  return inFamily && qualifiers.every(word => own.includes(word));
}

const time = (value: string | null | undefined) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Takes of the last session: from the newest take back, as long as each step to the
 * next older take is SESSION_GAP_MS or less. Takes without a modified time are left out.
 */
export function lastSession<T extends { file: MixFileRow }>(takes: T[]): T[] {
  const dated = takes.map(take => ({ take, at: time(take.file.modified_at) }))
    .filter((entry): entry is { take: T; at: number } => entry.at !== null)
    .sort((a, b) => b.at - a.at);
  const out: T[] = [];
  for (let i = 0; i < dated.length; i++) {
    if (i > 0 && dated[i - 1].at - dated[i].at > SESSION_GAP_MS) break;
    out.push(dated[i].take);
  }
  return out;
}

// ── Measurement and flags ─────────────────────────────────────────────────

export interface MeasuredTake {
  take: TakeCandidate;
  analysis: MixAnalysis;
  flags: TakeFlag[];
}

type Unmeasured = { take: TakeCandidate; status: 'unsupported' | 'unavailable'; reason: string };

/** Flags that need only the take itself. The level comparison is added per group. */
export function takeFlags(analysis: MixAnalysis): TakeFlag[] {
  const flags: TakeFlag[] = [];
  const { peaks, levels, format } = analysis;
  const longRuns = levels?.clipRunsOf3 ?? 0;
  if (longRuns > 0 || (peaks.truePeakDbtp !== null && peaks.truePeakDbtp > CLIP_TRUE_PEAK_DBTP)) flags.push('clipped');
  if (peaks.samplePeakDbfs === null || peaks.samplePeakDbfs < TOO_QUIET_PEAK_DBFS) flags.push('too_quiet');
  if (levels && levels.noiseFloorDbfs !== null && levels.noiseFloorDbfs > NOISY_FLOOR_DBFS && levels.activeFraction >= MIN_ACTIVE_FRACTION) flags.push('noisy');
  if (format.durationSeconds < VERY_SHORT_SECONDS) flags.push('very_short');
  return flags;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Adds inconsistent_level where a take's loudness is more than INCONSISTENT_LU from its group's median. */
export function flagInconsistentLevels(group: MeasuredTake[]): number | null {
  const rated = group.filter(entry => entry.analysis.loudness.integratedLufs !== null);
  if (rated.length < MIN_TAKES_FOR_CONSISTENCY) return null;
  const middle = median(rated.map(entry => entry.analysis.loudness.integratedLufs!));
  for (const entry of rated) {
    if (Math.abs(entry.analysis.loudness.integratedLufs! - middle) > INCONSISTENT_LU) entry.flags.push('inconsistent_level');
  }
  return middle;
}

const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const signedOne = (value: number) => `${value > 0 ? '+' : ''}${one(value)}`;
const duration = (seconds: number) => (seconds < 60 ? `${one(seconds)} s` : `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`);
const readable = (ms: number) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
/** "Dec 24, 2026, 8:02 AM to 9:40 AM" on one day, a single time when start and end share a minute, full dates otherwise. */
const readableRange = (start: number, end: number) => {
  if (readable(start) === readable(end)) return readable(start);
  return new Date(start).toDateString() === new Date(end).toDateString() ? `${readable(start)} to ${clock(end)}` : `${readable(start)} to ${readable(end)}`;
};
const list = (names: string[], limit = 6) => names.length <= limit ? names.join(', ') : `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`;
export const takeName = (file: MixFileRow) => file.file_name.replace(/\.[^.]+$/, '');

function evidenceLine(entry: MeasuredTake): string {
  const { analysis, take, flags } = entry;
  const { peaks, loudness, levels, format } = analysis;
  const parts = [
    `peak ${peaks.samplePeakDbfs === null ? 'none (digital silence)' : `${one(peaks.samplePeakDbfs)} dBFS`}`,
    `true peak ${peaks.truePeakDbtp === null ? 'none' : `${signedOne(peaks.truePeakDbtp)} dBTP`}`,
    `clip runs of ${CLIP_RUN_SAMPLES}+ ${levels ? `${levels.clipRunsOf3} (longest ${levels.longestClipRun})` : 'unavailable'}`,
    `loudness ${loudness.integratedLufs === null ? 'unavailable' : `${one(loudness.integratedLufs)} LUFS`}`,
    `RMS ${levels?.rmsDbfs == null ? 'none' : `${one(levels.rmsDbfs)} dBFS`}`,
    `noise floor ${levels ? (levels.noiseFloorDbfs === null ? 'digital silence' : `${one(levels.noiseFloorDbfs)} dBFS`) : 'unavailable'}`,
    `active ${levels ? `${Math.round(levels.activeFraction * 100)}%` : 'unavailable'}`,
  ];
  return `take | ${take.file.file_name} | source ${take.source} (from ${take.basis}${take.basis === 'role' ? ', observed' : ', inferred'}) | ${duration(format.durationSeconds)} | ${parts.join(', ')} | flags: ${flags.length ? flags.join(', ') : 'none'}`;
}

// ── The tool ──────────────────────────────────────────────────────────────

export async function reviewTakes(
  deps: TakeReviewDeps, project: { id: string; name: string }, args: { source?: string; since?: string },
): Promise<TakeObserved | TakeFailure> {
  const now = (deps.now ?? Date.now)();
  if (args.source !== undefined && (/[/\\]/.test(args.source) || path.isAbsolute(args.source))) {
    return { status: 'denied', reason: 'Take Review reads only files Studio has indexed for this project. Name a source like “Lead Vox” or “vocal”, not a path.' };
  }
  let cutoff: number | null = null;
  let session = false;
  if (args.since !== undefined) {
    if (/^(?:the )?last session$/i.test(args.since.trim())) session = true;
    else {
      cutoff = Date.parse(args.since);
      if (!Number.isFinite(cutoff) || cutoff > now) return { status: 'denied', reason: 'Provide a past date, or “last session”, to filter takes by.' };
    }
  }

  // Only this project's own indexed rows; a row claiming another project is not read.
  const rows = deps.projectFiles(project.id).filter(row => !row.project_id || row.project_id === project.id);
  const all = rows.map(asTake).filter((take): take is TakeCandidate => take !== null);
  if (!all.length) {
    return { status: 'not_found', reason: `No takes found in ${project.name}. Take Review looks for indexed audio named like “Lead Vox take 3”, “Vox_comp_03”, “Gtr DI 2” or “pass 1”, and leaves out mixes, masters, bounces, stems and references.` };
  }
  let takes = args.source ? all.filter(take => matchesSource(take, args.source!)) : all;
  const sourceLabel = args.source && sourceWords(args.source).length ? `${sourceWords(args.source).join(' ')} ` : '';
  if (!takes.length) {
    const sources = [...new Set(all.map(take => take.source))].sort(byName);
    return { status: 'not_found', reason: `No ${sourceLabel}takes in ${project.name}. Indexed takes are from: ${list(sources, 8)}.` };
  }
  let window = '';
  let undated = 0;
  if (session) {
    const kept = lastSession(takes);
    undated = takes.filter(take => time(take.file.modified_at) === null).length;
    if (kept.length) {
      const times = kept.map(take => time(take.file.modified_at)!);
      window = ` from the last session (${readableRange(Math.min(...times), Math.max(...times))}, gaps of 2 hours or less)`;
    }
    takes = kept;
  } else if (cutoff !== null) {
    undated = takes.filter(take => time(take.file.modified_at) === null).length;
    takes = takes.filter(take => (time(take.file.modified_at) ?? -Infinity) >= cutoff!);
    window = ` modified since ${readable(cutoff)}`;
  }
  if (!takes.length) {
    return { status: 'not_found', reason: `No ${sourceLabel}takes in ${project.name} ${session ? 'have a modified time to group into a session' : `were modified since ${readable(cutoff!)}`}.` };
  }

  // Newest first for the cap, so "check the takes" after a long session covers the latest ones.
  takes.sort((a, b) => (time(b.file.modified_at) ?? 0) - (time(a.file.modified_at) ?? 0) || byName(a.file.file_name, b.file.file_name));
  const skipped = takes.slice(MAX_TAKES_PER_REQUEST);
  takes = takes.slice(0, MAX_TAKES_PER_REQUEST);

  // Off the main thread: a session can have dozens of takes, and Studio must stay responsive.
  const analyze = deps.analyze ?? analyzeMixFileOffThread;
  const measured: MeasuredTake[] = [];
  const unmeasured: Unmeasured[] = [];
  for (const take of takes) {
    if (take.file.local_status === 'missing') {
      unmeasured.push({ take, status: 'unavailable', reason: 'indexed but missing on disk' });
      continue;
    }
    if (!MEASURABLE.test(take.file.file_name)) {
      unmeasured.push({ take, status: 'unsupported', reason: 'not WAV or AIFF; Take Review measures uncompressed WAV and AIFF' });
      continue;
    }
    // One file at a time, yielding between files so a long session never blocks the app.
    const analysis = await analyze(take.file.file_path);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (analysis.status !== 'verified') unmeasured.push({ take, status: analysis.status, reason: analysis.reason });
    else measured.push({ take, analysis, flags: takeFlags(analysis) });
  }

  const unmeasuredLines = unmeasured.map(entry => `take | ${entry.take.file.file_name} | ${entry.status}: ${entry.reason}`);
  if (!measured.length) {
    const status = unmeasured.every(entry => entry.status === 'unsupported') ? 'unsupported' : 'unavailable';
    return { status, reason: status === 'unsupported'
      ? `None of the ${sourceLabel}takes could be measured: ${list(unmeasured.map(entry => entry.take.file.file_name))} ${unmeasured.length === 1 ? 'is' : 'are'} not WAV or AIFF. Take Review measures uncompressed WAV and AIFF.`
      : `None of the ${sourceLabel}takes could be read: ${list(unmeasured.map(entry => `${entry.take.file.file_name} (${entry.reason})`), 4)}.`,
    evidence: unmeasuredLines };
  }

  const groups = new Map<string, MeasuredTake[]>();
  for (const entry of measured) {
    const key = entry.take.source.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const groupLines: string[] = [];
  for (const group of groups.values()) {
    const middle = flagInconsistentLevels(group);
    groupLines.push(`group | ${group[0].take.source} | ${group.length} measured | median loudness ${middle === null ? `not compared (needs ${MIN_TAKES_FOR_CONSISTENCY} takes with loudness)` : `${one(middle)} LUFS`}`);
  }
  for (const entry of measured) entry.flags.sort((a, b) => FLAG_ORDER.indexOf(a) - FLAG_ORDER.indexOf(b));

  const ordered = [...measured].sort((a, b) => byName(a.take.source, b.take.source) || byName(a.take.file.file_name, b.take.file.file_name));
  const groupSummary = [...groups.values()].map(group => `${group[0].take.source} ${group.length}`).sort(byName).join(', ');
  const sentences = [
    `Measured ${measured.length} ${sourceLabel}take${measured.length === 1 ? '' : 's'}${window} in ${project.name}, grouped by source: ${groupSummary}.`,
  ];
  for (const flag of FLAG_ORDER) {
    const flagged = ordered.filter(entry => entry.flags.includes(flag)).map(entry => takeName(entry.take.file));
    if (flagged.length) sentences.push(`${FLAG_LABEL[flag]}: ${flagged.length} (${list(flagged)}).`);
  }
  if (!ordered.some(entry => entry.flags.length)) sentences.push('No take was flagged.');
  const clean = ordered.filter(entry => !entry.flags.length).map(entry => takeName(entry.take.file)).sort(byName);
  sentences.push(clean.length ? `Clean by these measurements: ${list(clean, 8)}.` : 'No take is clean by these measurements.');
  if (unmeasured.length) sentences.push(`Not measured: ${list(unmeasured.map(entry => `${entry.take.file.file_name} (${entry.status})`), 4)}.`);
  if (skipped.length) sentences.push(`Skipped ${skipped.length} older take${skipped.length === 1 ? '' : 's'}: Take Review measures up to ${MAX_TAKES_PER_REQUEST} per request, newest first.`);
  if (undated) sentences.push(`${undated} take${undated === 1 ? ' has' : 's have'} no modified time and ${undated === 1 ? 'was' : 'were'} left out of the time window.`);
  sentences.push(TAKE_REVIEW_HONESTY);

  const flagCounts = FLAG_ORDER.map(flag => `${flag} ${measured.filter(entry => entry.flags.includes(flag)).length}`).join(', ');
  const evidence = [
    `summary | measured ${measured.length}, not measured ${unmeasured.length}, skipped over cap ${skipped.length} | ${flagCounts} | clean ${clean.length}`,
    `thresholds | clipped: a full-scale run of ${CLIP_RUN_SAMPLES}+ samples or true peak above ${CLIP_TRUE_PEAK_DBTP} dBTP; too quiet: peak below ${TOO_QUIET_PEAK_DBFS} dBFS; noisy: noise floor above ${NOISY_FLOOR_DBFS} dBFS with at least ${Math.round(MIN_ACTIVE_FRACTION * 100)}% active; very short: under ${VERY_SHORT_SECONDS} s; inconsistent level: more than ${INCONSISTENT_LU} LU from the group median`,
    ...groupLines.sort(byName),
    ...ordered.map(evidenceLine),
    ...unmeasuredLines,
    ...(skipped.length ? [`skipped | ${skipped.map(take => take.file.file_name).join(', ')}`] : []),
  ];
  return { summary: sentences.join(' '), evidence };
}
