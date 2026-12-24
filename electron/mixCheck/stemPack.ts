/**
 * Stem Pack Check agent tool: check_stems.
 *
 * Before a producer sends stems to a mix engineer working in another DAW, this measures the
 * project's indexed stems and says exactly what would trip the engineer up: mixed sample
 * rates or bit depths, stems of different lengths, a set that starts late, clipping, silent
 * stems, colliding names and names other file systems refuse. Read-only, like check_delivery:
 * an argument only selects among this project's indexed rows, and each row's own path is
 * what gets opened.
 *
 * Every check is pass, warn, fail or unknown with the measured values. A check is never
 * passed on a value that was not measured: when a stem could not be measured, a check that
 * would otherwise pass is unknown. Mono against stereo is reported, never judged.
 */
import path from 'node:path';
import { type MixAnalysis, type MixAnalysisFailure } from './analysis';
import { analyzeMixFileOffThread } from './analysisPool';
import { checkEvidence, deliveryHeadline, type CheckStatus, type DeliveryCheck } from './delivery';
import { measureRow, type MixFailure, type MixFileRow } from './mixCheck';
import { parseTakeName } from '../takeReview/takeReview';

export type StemCheck = DeliveryCheck;

export interface StemPackDeps {
  /** Indexed files of one project. */
  projectFiles: (projectId: string) => MixFileRow[];
  /** Injected for tests; defaults to the real analyser on a worker thread at user priority. */
  analyze?: (filePath: string) => Promise<MixAnalysis | MixAnalysisFailure>;
}

export type StemObserved = {
  summary: string;
  evidence: string[];
  checks: StemCheck[];
  /** The folder the set came from, as the producer would name it. */
  folder: string;
  stems: string[];
};

/** Stems of one set may differ in length by this much and still line up. */
export const LENGTH_TOLERANCE_SECONDS = 0.001;
/** Leading silence past this on every stem means the whole set starts late. */
export const LATE_START_SECONDS = 0.05;
/** A stem whose sample peak stays below this is silent or near silent. */
export const SILENT_PEAK_DBFS = -60;
/** Longer file names than this break some DAWs, archive tools and older file systems. */
export const MAX_NAME_LENGTH = 100;
/** Most stems measured in one request; the rest are named as not measured. */
export const MAX_STEMS_PER_REQUEST = 64;

export const STEM_PACK_HONESTY = 'Measured from the files; Wavi does not judge the mix.';

const AUDIO = /\.(wav|wave|aiff?|aifc|flac|mp3|m4a|aac|ogg|opus)$/i;
const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;
/** Folder names DAWs and producers use for exported stems ("Bounced Files" is Pro Tools, "Consolidated" Ableton and Logic). */
const STEM_FOLDERS = new Set(['stems', 'stem', 'exports', 'export', 'exported', 'bounced files', 'bounces', 'consolidated', 'consolidated files', 'multitracks', 'multitrack', 'tracks out', 'trackouts']);
/** Name words that mark a full mix or master rather than one stem. */
const MIX_WORDS = new Set(['mix', 'mixdown', 'master', 'mastered', 'premaster', 'reference', 'ref']);
const NOT_STEM_ROLES = new Set(['mix', 'master', 'reference', 'sample', 'midi', 'artwork', 'lyrics', 'daw_project', 'project', 'analysis', 'vocal_take', 'take']);
/** Characters Windows, macOS or common DAWs refuse or rewrite in a file name. */
const UNSAFE_CHARS = /[/\\:*?"<>|\u0000-\u001f]/gu;

const words = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const baseName = (fileName: string) => fileName.replace(/\.[^.]+$/, '');
const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const time = (value: string | null | undefined) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};
const readable = (value: number) => (value ? new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'time unknown');
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const list = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const khz = (hz: number) => `${(hz / 1000).toFixed(hz % 1000 ? 1 : 0)} kHz`;
const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const seconds = (value: number) => `${value.toFixed(3)} s`;
/** A length difference people can read: "12 ms" under a tenth of a second, "0.8 s" above. */
const difference = (value: number) => (value < 0.1 ? `${Math.max(1, Math.round(value * 1000))} ms` : `${value < 10 ? one(value) : Math.round(value)} s`);
const depthOf = (analysis: MixAnalysis) => (analysis.format.encoding === 'float' ? `${analysis.format.bitDepth}-bit float` : `${analysis.format.bitDepth}-bit`);

/** Why a row is not a stem (a mix, master, reference or take), or null when it may be one. Studio gives every project audio file the role 'stem', so that role says nothing. */
export function notStemReason(file: MixFileRow): string | null {
  if (file.role && NOT_STEM_ROLES.has(file.role)) return `Studio classified it as a ${file.role.replace(/_/g, ' ')}`;
  const nameWords = words(baseName(file.file_name));
  const mixWord = nameWords.find(word => MIX_WORDS.has(word));
  if (mixWord) return `name says \u201c${mixWord}\u201d`;
  const parsed = parseTakeName(file.file_name);
  // A trailing number ("Vox 2") is a numbered stem and a comp is what gets sent; only "take" or "pass" rules a file out.
  // asTake is not used: it counts any numbered file outside a Stems folder as a take, which would drop "Exports/Vox 2.wav".
  if (parsed.marker && /^(?:take|pass)\b/.test(parsed.marker)) return `name marks a take (${parsed.marker})`;
  return null;
}

type Folder = { dir: string; name: string; files: MixFileRow[]; newest: number; basis: string };

/** Whether a folder name looks like a stem export folder: a known name or any name with "stem" in it. */
export const isStemFolderName = (name: string) => STEM_FOLDERS.has(fold(name)) || words(name).some(word => word === 'stem' || word === 'stems');

function folderName(dir: string, projectRoot: string | undefined) {
  if (projectRoot) {
    const relative = path.relative(projectRoot, dir);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep).join('/');
  }
  return path.basename(dir);
}

function groupByFolder(rows: MixFileRow[], projectRoot: string | undefined): Folder[] {
  const byDir = new Map<string, MixFileRow[]>();
  for (const row of rows) {
    const dir = path.dirname(row.file_path);
    byDir.set(dir, [...(byDir.get(dir) ?? []), row]);
  }
  return [...byDir.entries()].map(([dir, files]) => ({
    dir, name: folderName(dir, projectRoot), files: files.sort((a, b) => a.file_name.localeCompare(b.file_name)),
    newest: Math.max(...files.map(file => time(file.modified_at))), basis: '',
  }));
}

/**
 * Files named "<prefix><track>" for the project's tracks, grouped by folder and prefix, so an
 * export like "Night Drive_Bass.wav", "Night Drive_Drums.wav" is found wherever it landed.
 */
function trackNamedSets(rows: MixFileRow[], trackNames: string[], projectRoot: string | undefined): Folder[] {
  const tracks = [...new Set(trackNames.map(fold).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!tracks.length) return [];
  const sets = new Map<string, { dir: string; prefix: string; files: MixFileRow[] }>();
  for (const row of rows) {
    const name = fold(baseName(row.file_name));
    const track = tracks.find(candidate => name === candidate || (name.endsWith(candidate) && /[\s_.\-]$/.test(name.slice(0, -candidate.length))));
    if (!track) continue;
    const prefix = name.slice(0, name.length - track.length).replace(/[\s_.\-]+$/, '');
    const dir = path.dirname(row.file_path);
    const key = `${dir}\u0000${prefix}`;
    const entry = sets.get(key) ?? { dir, prefix, files: [] };
    entry.files.push(row);
    sets.set(key, entry);
  }
  return [...sets.values()].filter(entry => entry.files.length >= 2).map(entry => ({
    dir: entry.dir, name: folderName(entry.dir, projectRoot), files: entry.files.sort((a, b) => a.file_name.localeCompare(b.file_name)),
    newest: Math.max(...entry.files.map(file => time(file.modified_at))),
    basis: `${entry.files.length} files named after the project\u2019s tracks${entry.prefix ? ` with the prefix \u201c${entry.prefix}\u201d` : ''}`,
  }));
}

export type StemSet = { folder: Folder; why: string; evidence: string[]; excluded: Array<{ file: MixFileRow; reason: string }> };

/**
 * Picks the stem set: the newest stem-like folder (Stems, Exports, Bounced Files, Consolidated
 * or a name with "stem" in it), else files named after the project's tracks, or the folder the
 * request named. Mixes, masters, references and takes are left out and named in the evidence.
 */
export function pickStemSet(rows: MixFileRow[], options: { folder?: string; trackNames?: string[]; projectName: string; projectRoot?: string }): StemSet | MixFailure {
  const audio = rows.filter(row => AUDIO.test(row.file_name));
  const excluded: StemSet['excluded'] = [];
  const candidates = audio.filter(row => {
    const reason = notStemReason(row);
    if (reason) excluded.push({ file: row, reason });
    return !reason;
  });
  const folders = groupByFolder(candidates, options.projectRoot);
  const stemFolders = folders.filter(folder => isStemFolderName(path.basename(folder.dir)));
  const excludedIn = (folder: Folder) => excluded.filter(entry => path.dirname(entry.file.file_path) === folder.dir);
  const known = stemFolders.map(folder => `\u201c${folder.name}\u201d`);

  if (options.folder !== undefined) {
    const wanted = options.folder.trim().replace(/^["'\u201c\u2018]|["'\u201d\u2019]$/g, '').replace(/[/\\]+$/, '');
    const asPath = wanted.split(/[/\\]+/).map(fold).join('/');
    const matches = folders.filter(folder => fold(path.basename(folder.dir)) === fold(wanted)
      || fold(folder.name) === asPath || folder.dir.split(/[/\\]+/).map(fold).join('/').endsWith(`/${asPath}`));
    if (matches.length > 1) {
      return { status: 'ambiguous', reason: `More than one indexed folder of ${options.projectName} is called \u201c${wanted}\u201d: ${matches.map(folder => folder.name).join(', ')}. Say which one, with its parent folder.` };
    }
    if (!matches.length) {
      const hint = known.length ? ` Stem folders Studio has indexed here: ${list(known)}.` : '';
      return { status: 'not_found', reason: `No indexed folder of ${options.projectName} called \u201c${wanted}\u201d holds stems. Stem Check only reads files Studio has indexed for this project.${hint}` };
    }
    const folder = matches[0];
    return { folder, why: `Checked ${plural(folder.files.length, 'stem')} in \u201c${folder.name}\u201d, the folder you named.`, evidence: [`picked | named by the request: ${folder.dir}`], excluded: excludedIn(folder) };
  }

  const pool = stemFolders.length ? stemFolders.map(folder => ({ ...folder, basis: `named like a stem folder, ${plural(folder.files.length, 'audio file')}` }))
    : trackNamedSets(candidates, options.trackNames ?? [], options.projectRoot);
  if (!pool.length) {
    const skipped = excluded.length ? ` Left out ${plural(excluded.length, 'file')} that ${excluded.length === 1 ? 'is a mix, master, reference or take' : 'are mixes, masters, references or takes'}.` : '';
    return { status: 'not_found', reason: `No stems found in ${options.projectName}. Stem Check looks for indexed audio in a folder named Stems, Exports, Bounced Files or Consolidated (or any folder with \u201cstem\u201d in its name), or files named after the project\u2019s tracks. Export the stems into the project folder so Studio indexes them, or name the folder to check.${skipped}` };
  }
  // The newest export is the one about to be sent; older folders are usually earlier exports.
  const sorted = [...pool].sort((a, b) => b.newest - a.newest || b.files.length - a.files.length || a.name.localeCompare(b.name));
  const folder = sorted[0];
  const others = sorted.slice(1).map(other => `\u201c${other.name}\u201d`);
  const count = sorted.length === 1 ? 'the only stem set' : `the newest of ${sorted.length} stem sets`;
  return {
    folder,
    why: `Checked ${plural(folder.files.length, 'stem')} in \u201c${folder.name}\u201d: ${count} (${folder.basis}), newest file modified ${readable(folder.newest)}.${others.length ? ` Older: ${list(others)}; name one to check it instead.` : ''}`,
    evidence: [`picked | ${count}; ${folder.basis}; newest ${folder.newest ? new Date(folder.newest).toISOString() : 'unknown'}; ${folder.dir}${others.length ? `; older: ${others.join(', ')}` : ''}`],
    excluded: excludedIn(folder),
  };
}

export type MeasuredStem = { file: MixFileRow; analysis: MixAnalysis };
export type UnmeasuredStem = { file: MixFileRow; reason: string };

const unknownCheck = (id: string, label: string, threshold: string, why: string): StemCheck =>
  ({ id, label, status: 'unknown', measured: `not measured (${why})`, threshold, short: `${label} (${why})` });

/** A pass that rests on only some of the stems is not a pass. */
function unlessUnmeasured(check: StemCheck, unmeasured: UnmeasuredStem[]): StemCheck {
  if (check.status !== 'pass' || !unmeasured.length) return check;
  const why = `${plural(unmeasured.length, 'stem')} not measured`;
  return { ...check, status: 'unknown', measured: `${check.measured}; ${why}: ${unmeasured.map(stem => stem.file.file_name).join(', ')}`, short: `${check.label} (${why})` };
}

/** Groups stems by a measured value, largest group first. */
function groupBy<T>(stems: MeasuredStem[], key: (stem: MeasuredStem) => T): Array<{ value: T; stems: MeasuredStem[] }> {
  const groups: Array<{ value: T; stems: MeasuredStem[] }> = [];
  for (const stem of stems) {
    const value = key(stem);
    const group = groups.find(entry => entry.value === value);
    if (group) group.stems.push(stem); else groups.push({ value, stems: [stem] });
  }
  return groups.sort((a, b) => b.stems.length - a.stems.length);
}

const names = (stems: Array<{ file: MixFileRow }>) => stems.map(stem => stem.file.file_name);

function sampleRateCheck(measured: MeasuredStem[], unmeasured: UnmeasuredStem[]): StemCheck {
  const threshold = 'every stem at the same sample rate';
  if (!measured.length) return unknownCheck('sample_rate', 'sample rate', threshold, 'no stem measured');
  const groups = groupBy(measured, stem => stem.analysis.format.sampleRate);
  const measuredText = groups.map(group => `${khz(group.value)} (${groups.length === 1 ? `all ${group.stems.length}` : names(group.stems).join(', ')})`).join('; ');
  if (groups.length === 1) return unlessUnmeasured({ id: 'sample_rate', label: 'sample rate', status: 'pass', measured: measuredText, threshold, short: khz(groups[0].value) }, unmeasured);
  const odd = groups.slice(1).flatMap(group => group.stems.map(stem => `${stem.file.file_name} ${khz(group.value)}`));
  return { id: 'sample_rate', label: 'sample rate', status: 'fail', measured: measuredText, threshold,
    short: `mixed sample rates (most at ${khz(groups[0].value)}; ${list(odd)})` };
}

function bitDepthCheck(measured: MeasuredStem[], unmeasured: UnmeasuredStem[]): StemCheck {
  const threshold = 'every stem at the same bit depth';
  if (!measured.length) return unknownCheck('bit_depth', 'bit depth', threshold, 'no stem measured');
  const groups = groupBy(measured, stem => depthOf(stem.analysis));
  const measuredText = groups.map(group => `${group.value} (${groups.length === 1 ? `all ${group.stems.length}` : names(group.stems).join(', ')})`).join('; ');
  if (groups.length === 1) return unlessUnmeasured({ id: 'bit_depth', label: 'bit depth', status: 'pass', measured: measuredText, threshold, short: groups[0].value }, unmeasured);
  const odd = groups.slice(1).flatMap(group => group.stems.map(stem => `${stem.file.file_name} ${group.value}`));
  return { id: 'bit_depth', label: 'bit depth', status: 'warn', measured: measuredText, threshold,
    short: `mixed bit depths (most ${groups[0].value}; ${list(odd)})` };
}

function lengthCheck(measured: MeasuredStem[], unmeasured: UnmeasuredStem[]): StemCheck {
  const threshold = `every stem the same length, within ${Math.round(LENGTH_TOLERANCE_SECONDS * 1000)} ms`;
  if (!measured.length) return unknownCheck('length', 'length', threshold, 'no stem measured');
  const lengthOf = (stem: MeasuredStem) => stem.analysis.format.frames / stem.analysis.format.sampleRate;
  // The reference is the length most stems share (the longest on a tie), so one odd stem is the outlier, not the rest.
  const clusters: Array<{ length: number; stems: MeasuredStem[] }> = [];
  for (const stem of [...measured].sort((a, b) => lengthOf(b) - lengthOf(a))) {
    const cluster = clusters.find(entry => Math.abs(entry.length - lengthOf(stem)) <= LENGTH_TOLERANCE_SECONDS);
    if (cluster) cluster.stems.push(stem); else clusters.push({ length: lengthOf(stem), stems: [stem] });
  }
  const reference = [...clusters].sort((a, b) => b.stems.length - a.stems.length || b.length - a.length)[0];
  const outliers = measured.filter(stem => !reference.stems.includes(stem));
  if (!outliers.length) {
    return unlessUnmeasured({ id: 'length', label: 'length', status: 'pass', measured: `${seconds(reference.length)} (all ${measured.length})`, threshold, short: seconds(reference.length) }, unmeasured);
  }
  const sentences = outliers.map(stem => {
    const delta = lengthOf(stem) - reference.length;
    return `${stem.file.file_name} is ${difference(Math.abs(delta))} ${delta < 0 ? 'shorter' : 'longer'} (${seconds(lengthOf(stem))})`;
  });
  return { id: 'length', label: 'length', status: 'fail',
    measured: `${reference.stems.length} at ${seconds(reference.length)}; ${outliers.map(stem => `${stem.file.file_name} ${seconds(lengthOf(stem))}`).join(', ')}`, threshold,
    short: `lengths differ (${list(sentences)}, against ${seconds(reference.length)})` };
}

const isSilent = (analysis: MixAnalysis) => analysis.peaks.samplePeakDbfs === null || analysis.peaks.samplePeakDbfs < SILENT_PEAK_DBFS;

function startCheck(measured: MeasuredStem[], unmeasured: UnmeasuredStem[]): StemCheck {
  const threshold = `flagged only when every stem has more than ${Math.round(LATE_START_SECONDS * 1000)} ms of leading silence; differing starts are normal`;
  // A silent stem has no start; it is reported by the silence check instead.
  const sounding = measured.filter(stem => !isSilent(stem.analysis));
  const withEdges = sounding.filter(stem => stem.analysis.edges);
  const lead = (stem: MeasuredStem) => stem.analysis.edges!.leadingSilenceSeconds;
  const onTime = withEdges.filter(stem => lead(stem) <= LATE_START_SECONDS);
  const range = withEdges.length ? (() => {
    const values = withEdges.map(lead);
    const low = Math.min(...values), high = Math.max(...values);
    return low === high ? `leading silence ${one(low)} s on all ${withEdges.length}` : `leading silence ${low.toFixed(2)} to ${high.toFixed(2)} s`;
  })() : '';
  // One stem starting on time is enough to know the set is not late, whatever the others measure.
  if (onTime.length) return { id: 'start', label: 'start', status: 'pass', measured: `${range}; ${plural(onTime.length, 'stem')} start within ${Math.round(LATE_START_SECONDS * 1000)} ms`, threshold, short: 'start' };
  const missing = unmeasured.length + (sounding.length - withEdges.length);
  if (!withEdges.length || missing) return unknownCheck('start', 'start', threshold, withEdges.length ? `${plural(missing, 'stem')} not measured` : 'no sounding stem measured');
  const late = Math.min(...withEdges.map(lead));
  return { id: 'start', label: 'start', status: 'warn', measured: range, threshold,
    short: `all stems start ${late < 10 ? one(late) : Math.round(late)} s late (fine if intentional)` };
}

function clippingCheck(measured: MeasuredStem[], unmeasured: UnmeasuredStem[]): StemCheck {
  const threshold = 'no runs of 3 or more full-scale samples in any stem';
  const withLevels = measured.filter(stem => stem.analysis.levels);
  const clipped = withLevels.filter(stem => stem.analysis.levels!.clipRunsOf3 > 0);
  const runs = (stem: MeasuredStem) => plural(stem.analysis.levels!.clipRunsOf3, 'run');
  if (clipped.length) {
    return { id: 'clipping', label: 'clipping', status: 'fail', measured: clipped.map(stem => `${stem.file.file_name} ${runs(stem)} (longest ${stem.analysis.levels!.longestClipRun})`).join(', '), threshold,
      short: `clipping (${list(clipped.map(stem => `${stem.file.file_name}, ${runs(stem)}`))})` };
  }
  const notMeasured = [...unmeasured.map(stem => stem.file.file_name), ...measured.filter(stem => !stem.analysis.levels).map(stem => stem.file.file_name)];
  if (!withLevels.length) return unknownCheck('clipping', 'clipping', threshold, 'clip runs not measured');
  const check: StemCheck = { id: 'clipping', label: 'clipping', status: 'pass', measured: `no clip runs in ${withLevels.length} measured ${withLevels.length === 1 ? 'stem' : 'stems'}`, threshold, short: 'clipping' };
  return notMeasured.length ? { ...check, status: 'unknown', measured: `${check.measured}; not measured: ${notMeasured.join(', ')}`, short: `clipping (${plural(notMeasured.length, 'stem')} not measured)` } : check;
}

function silenceCheck(measured: MeasuredStem[], unmeasured: UnmeasuredStem[]): StemCheck {
  const threshold = `every stem peaks at or above ${SILENT_PEAK_DBFS} dBFS`;
  if (!measured.length) return unknownCheck('silence', 'silent stems', threshold, 'no stem measured');
  const peakText = (analysis: MixAnalysis) => (analysis.peaks.samplePeakDbfs === null ? 'digital silence' : `peak ${one(analysis.peaks.samplePeakDbfs)} dBFS`);
  const silent = measured.filter(stem => isSilent(stem.analysis));
  if (silent.length) {
    return { id: 'silence', label: 'silent stems', status: 'warn', measured: silent.map(stem => `${stem.file.file_name} ${peakText(stem.analysis)}`).join(', '), threshold,
      short: `${silent.length === 1 ? 'silent stem' : 'silent stems'} (${list(silent.map(stem => `${stem.file.file_name}, ${peakText(stem.analysis)}`))})` };
  }
  const quietest = Math.min(...measured.map(stem => stem.analysis.peaks.samplePeakDbfs!));
  return unlessUnmeasured({ id: 'silence', label: 'silent stems', status: 'pass', measured: `quietest peak ${one(quietest)} dBFS`, threshold, short: 'silent stems' }, unmeasured);
}

/** Two names an engineer's system may treat as the same file: equal ignoring case, or equal ignoring punctuation and a copy marker. */
export function nameKeys(fileName: string) {
  const exact = fileName.normalize('NFKC').toLowerCase();
  const near = baseName(exact).replace(/(?:[\s_\-]*(?:copy|\(\d+\)))+$/u, '').replace(/[^\p{L}\p{N}]+/gu, '');
  return { exact, near };
}

function duplicateCheck(stems: MixFileRow[]): StemCheck {
  const threshold = 'every name distinct, ignoring case, punctuation, extension and copy markers';
  const pairs = (key: (row: MixFileRow) => string) => {
    const groups = new Map<string, MixFileRow[]>();
    for (const row of stems) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
    return [...groups.values()].filter(group => group.length > 1);
  };
  const exact = pairs(row => nameKeys(row.file_name).exact);
  const near = pairs(row => nameKeys(row.file_name).near).filter(group => !exact.some(same => group.every(row => same.includes(row))));
  const describe = (groups: MixFileRow[][]) => groups.map(group => group.map(row => row.file_name).join(' / '));
  if (exact.length) {
    return { id: 'duplicates', label: 'duplicate names', status: 'fail', measured: describe([...exact, ...near]).join('; '), threshold,
      short: `duplicate names (${list(describe(exact))}; they collide on a case-insensitive drive)` };
  }
  if (near.length) {
    return { id: 'duplicates', label: 'duplicate names', status: 'warn', measured: describe(near).join('; '), threshold, short: `near-duplicate names (${list(describe(near))})` };
  }
  return { id: 'duplicates', label: 'duplicate names', status: 'pass', measured: `${plural(stems.length, 'distinct name')}`, threshold, short: 'duplicate names' };
}

/** What would stop a name surviving another DAW or file system, or null when nothing would. */
export function nameProblem(fileName: string): { problem: string; severity: 'fail' | 'warn' } | null {
  const chars = [...new Set(fileName.match(UNSAFE_CHARS) ?? [])].map(char => (char < ' ' ? 'a control character' : char));
  if (chars.length) return { problem: `${chars.join(' ')} in the name`, severity: 'fail' };
  if (fileName.startsWith('.')) return { problem: 'starts with a dot, so it is hidden on macOS and Linux', severity: 'fail' };
  if (/[ .]$/.test(baseName(fileName))) return { problem: 'a space or dot right before the extension, which Windows drops', severity: 'warn' };
  if ([...fileName].length > MAX_NAME_LENGTH) return { problem: `${[...fileName].length} characters, over ${MAX_NAME_LENGTH}`, severity: 'warn' };
  return null;
}

function nameCheck(stems: MixFileRow[]): StemCheck {
  const threshold = `no / \\ : * ? " < > | or control characters, no leading dot, ${MAX_NAME_LENGTH} characters or fewer`;
  const problems = stems.map(row => ({ row, found: nameProblem(row.file_name) })).filter((entry): entry is { row: MixFileRow; found: NonNullable<ReturnType<typeof nameProblem>> } => entry.found !== null);
  if (!problems.length) return { id: 'names', label: 'file names', status: 'pass', measured: `${plural(stems.length, 'name')} portable`, threshold, short: 'file names' };
  const status: CheckStatus = problems.some(entry => entry.found.severity === 'fail') ? 'fail' : 'warn';
  const text = problems.map(entry => `${entry.row.file_name} (${entry.found.problem})`);
  return { id: 'names', label: 'file names', status, measured: text.join('; '), threshold, short: `file names other systems may refuse (${list(text)})` };
}

/** The checks across one measured stem set, in receipt order. Pure, so every rule is tested on exact numbers. */
export function runStemChecks(stems: MixFileRow[], measured: MeasuredStem[], unmeasured: UnmeasuredStem[]): StemCheck[] {
  return [
    sampleRateCheck(measured, unmeasured), bitDepthCheck(measured, unmeasured), lengthCheck(measured, unmeasured), startCheck(measured, unmeasured),
    clippingCheck(measured, unmeasured), silenceCheck(measured, unmeasured), duplicateCheck(stems), nameCheck(stems),
  ];
}

/** Mono against stereo, reported only: engineers handle both, and a mono bass stem is normal. */
export function channelSentence(measured: MeasuredStem[]): string | null {
  if (!measured.length) return null;
  const groups = groupBy(measured, stem => stem.analysis.format.channels);
  const label = (channels: number) => (channels === 1 ? 'mono' : channels === 2 ? 'stereo' : `${channels}-channel`);
  if (groups.length === 1) return `All ${measured.length} measured stems are ${label(groups[0].value)}.`;
  return `Channels: ${groups.map(group => `${group.stems.length} ${label(group.value)}${group.stems.length <= 3 ? ` (${names(group.stems).join(', ')})` : ''}`).join(', ')}; informational only.`;
}

export async function checkStems(
  deps: StemPackDeps, project: { id: string; name: string; root?: string }, args: { folder?: string; trackNames?: string[] },
): Promise<StemObserved | MixFailure> {
  const picked = pickStemSet(deps.projectFiles(project.id), { folder: args.folder, trackNames: args.trackNames, projectName: project.name, projectRoot: project.root });
  if ('status' in picked) return picked;
  const stems = picked.folder.files;
  // The producer is waiting on this answer, so it goes ahead of background bounce analysis.
  const analyze = deps.analyze ?? ((filePath: string): Promise<MixAnalysis | MixAnalysisFailure> => analyzeMixFileOffThread(filePath, { priority: 'user' }));
  const measured: MeasuredStem[] = [];
  const unmeasured: UnmeasuredStem[] = [];
  // One at a time: the pool runs one job per worker anyway, and order keeps the receipt stable.
  for (const [index, file] of stems.entries()) {
    if (index >= MAX_STEMS_PER_REQUEST) { unmeasured.push({ file, reason: `over the ${MAX_STEMS_PER_REQUEST}-stem limit for one check` }); continue; }
    if (!MEASURABLE.test(file.file_name)) { unmeasured.push({ file, reason: 'not WAV or AIFF; Stem Check measures uncompressed WAV and AIFF' }); continue; }
    const result = await measureRow({ analyze }, file);
    if ('status' in result) unmeasured.push({ file, reason: result.reason });
    else measured.push(result);
  }
  const checks = runStemChecks(stems, measured, unmeasured);
  const channels = channelSentence(measured);
  const notMeasured = unmeasured.length ? `Could not measure ${list(names(unmeasured))}.` : null;
  const summary = [picked.why, deliveryHeadline(checks), notMeasured, channels, STEM_PACK_HONESTY].filter((part): part is string => !!part).join(' ');
  const evidence = [
    ...picked.evidence,
    ...checks.map(checkEvidence),
    ...measured.map(({ file, analysis }) => {
      const { format, peaks, edges, levels } = analysis;
      return `stem | ${file.file_path} | ${format.container.toUpperCase()} ${depthOf(analysis)}, ${format.sampleRate} Hz, ${format.channels === 1 ? 'mono' : format.channels === 2 ? 'stereo' : `${format.channels} channels`}, ${seconds(format.frames / format.sampleRate)} (${format.frames} frames) | sample peak ${peaks.samplePeakDbfs === null ? 'digital silence' : `${one(peaks.samplePeakDbfs)} dBFS`} | leading silence ${edges ? `${edges.leadingSilenceSeconds.toFixed(3)} s` : 'not measured'} | clip runs ${levels ? levels.clipRunsOf3 : 'not measured'}`;
    }),
    ...unmeasured.map(({ file, reason }) => `not measured | ${file.file_path} | ${reason}`),
    ...picked.excluded.map(({ file, reason }) => `left out | ${file.file_name} | ${reason}`),
  ];
  return { summary, evidence, checks, folder: picked.folder.name, stems: names(stems.map(file => ({ file }))) };
}
