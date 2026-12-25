/**
 * Mix Version Compare: what changed between two bounces of the same mix (v2 and v3,
 * "final" and "final final"), answered from measurements instead of a DAW.
 *
 * Read-only, like check_mix. It groups the project's indexed renders by a normalized
 * title, orders each group by an explicit version number or by modified time (and says
 * which), and measures two of them one after the other through the off-thread analyser.
 * `from` and `to` only select among indexed renders; a typed path is never opened.
 * The receipt reports differences in measurements. It never says which version is better.
 */
import path from 'node:path';
import type { MixAnalysis } from './analysis';
import {
  bandDelta, bandEvidence, bandSentence, formatEvidence, measureRow, notableBands, renderReason,
  type MixCheckDeps, type MixFailure, type MixFileRow, type MixObserved,
} from './mixCheck';

// ── Thresholds. Named so the receipt, the docs and the tests quote the same numbers. ──

/** Integrated loudness changes smaller than this read "about the same". */
export const LOUDNESS_SAME_LU = 0.5;
/** True peak changes smaller than this read "about the same". */
export const TRUE_PEAK_SAME_DB = 0.5;
/** Loudness range changes smaller than this read "about the same". */
export const LRA_SAME_LU = 1;
/** Peak-to-loudness ratio changes smaller than this read "about the same". */
export const PLR_SAME_DB = 1;
/** Length differences up to this are rounding and render tails, not an edit. */
export const DURATION_SAME_SECONDS = 1;
/** Stereo correlation changes smaller than this read "about the same". */
export const CORRELATION_SAME = 0.1;
export { BAND_DELTA_DB } from './mixCheck';

export const MIX_VERSIONS_HONESTY = 'These are measurements; Wavi does not judge which version sounds better.';

export interface MixVersionsDeps {
  /** Indexed files of one project. */
  projectFiles: MixCheckDeps['projectFiles'];
  /** Injected for tests; defaults to the real analyser on a worker thread. */
  analyze?: MixCheckDeps['analyze'];
}

const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;

// ── Title normalization ─────────────────────────────────────────────────────

export interface MixTitle {
  /** Lower-case grouping key, like "night drive". Empty when the name is only markers ("Mix v3.wav"). */
  key: string;
  /** The same words in the file's own casing, for receipts. */
  title: string;
  /** Explicit version number ("v3", "version 3", "Mix 3", "_03"), or null. */
  version: number | null;
  /** The version marker as written, like "v3" or "_03". */
  marker: string | null;
}

const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`;
/** Dates in file names: 2026-12-24, 20261224, 12-24-26, 24.12.2026, Dec 24, 24 Dec 2026. */
const DATES = [
  /(?:^|[\s_\-.(])(?:19|20)\d{2}[-_.]?(?:1[0-2]|0?[1-9])[-_.]?(?:3[01]|[12]\d|0?[1-9])(?=$|[\s_\-.)])/giu,
  /(?:^|[\s_\-.(])\d{1,2}[-_.]\d{1,2}[-_.](?:\d{4}|\d{2})(?=$|[\s_\-.)])/giu,
  new RegExp(String.raw`(?:^|[\s_\-.(])${MONTH}[\s_\-.]*\d{1,2}(?:st|nd|rd|th)?(?:,?[\s_\-.]*(?:19|20)\d{2})?(?=$|[\s_\-.)])`, 'giu'),
  new RegExp(String.raw`(?:^|[\s_\-.(])\d{1,2}(?:st|nd|rd|th)?[\s_\-.]*${MONTH}(?:[\s_\-.]*(?:19|20)\d{2})?(?=$|[\s_\-.)])`, 'giu'),
];
/** Words that mark a render or its status, not which song it is. "final final" loses both. */
const RENDER_WORDS = new Set(['final', 'finale', 'master', 'mastered', 'mstr', 'mix', 'mixed', 'mixdown', 'bounce', 'bounced',
  'premaster', 'render', 'rendered', 'rough', 'wip', 'new', 'newest', 'latest', 'copy', 'export', 'exported', 'print', 'version', 'ver', 'rev']);

/**
 * Splits a render's file name into the song it belongs to and a version marker.
 * Words such as "instrumental", "radio edit" or "clean" are kept: those are different
 * renders of the song, not later versions of the same one.
 */
export function normalizeMixTitle(fileName: string): MixTitle {
  let s = fileName.normalize('NFKC').replace(/\.[^.]+$/, '');
  s = s.replace(/\s*\[[^\]]*\]\s*/g, ' ');
  for (const date of DATES) s = s.replace(date, ' ');
  // Finder and Explorer duplicates: "Mix (2)", "Mix copy 2". A copy number is not a version.
  s = s.replace(/\s*\(\s*(?:copy\s*)?\d{1,3}\s*\)\s*/giu, ' ').replace(/\bcopy(?:\s+\d{1,3})?\b/giu, ' ');
  let version: number | null = null;
  let marker: string | null = null;
  const take = (pattern: RegExp) => {
    if (version !== null) return;
    const m = pattern.exec(s);
    if (!m) return;
    version = Number(m[2]);
    marker = m[1].trim().replace(/^[\s_\-.(]+/, '');
    s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length);
  };
  take(/((?:^|[\s_\-.(])(?:v|ver|version|rev|revision)[\s_.\-#]*0*(\d{1,3}(?:\.\d{1,2})?))(?=$|[\s_\-.)])/iu);
  take(/((?:^|[\s_\-.(])(?:mix|master|bounce|render|mixdown|premaster)[\s_\-#]*0*(\d{1,3}))(?=$|[\s_\-.)])/iu);
  const words = (s.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? []).filter(word => !RENDER_WORDS.has(word.toLowerCase()));
  // "Night Drive_03": a trailing number once the render words are gone. It needs a title before it,
  // or a leading zero when it stands alone ("Mix_03"), so a bare "Mix 7" is not misread twice.
  if (version === null && words.length >= 1) {
    const last = words[words.length - 1];
    if (/^\d{1,3}$/.test(last) && (words.length > 1 || /^0\d/.test(last))) {
      version = Number(last);
      marker = /[_\-]0*\d{1,3}\s*$/.test(s) ? `_${last}` : last;
      words.pop();
    }
  }
  const title = words.join(' ');
  return { key: title.toLowerCase(), title, version, marker };
}

// ── Grouping and ordering ───────────────────────────────────────────────────

export interface MixVersion {
  file: MixFileRow;
  version: number | null;
  marker: string | null;
  /** Why the file counts as a render (see renderReason). */
  reason: string;
}

export type OrderBasis = 'version number' | 'modified time';

export interface VersionGroup {
  key: string;
  title: string;
  /** Oldest first. */
  versions: MixVersion[];
  basis: OrderBasis;
}

const time = (value: string | null | undefined) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};
const readable = (value: string | null | undefined) => {
  const parsed = value ? new Date(value) : null;
  return parsed && Number.isFinite(parsed.getTime())
    ? parsed.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'time unknown';
};
const byTime = (a: MixVersion, b: MixVersion) => time(a.file.modified_at) - time(b.file.modified_at) || a.file.file_name.localeCompare(b.file.file_name);

/**
 * Groups a project's indexed renders by normalized title. A group is ordered by version
 * number when every file in it has one, otherwise by modified time; the basis is kept so
 * the receipt can say which.
 */
export function groupMixVersions(files: MixFileRow[]): VersionGroup[] {
  const groups = new Map<string, { title: string; versions: MixVersion[] }>();
  for (const file of files) {
    if (file.local_status === 'missing') continue;
    const reason = renderReason(file);
    if (!reason) continue;
    const name = normalizeMixTitle(file.file_name);
    const group = groups.get(name.key) ?? { title: name.title, versions: [] };
    group.versions.push({ file, version: name.version, marker: name.marker, reason });
    groups.set(name.key, group);
  }
  return [...groups].map(([key, { title, versions }]) => {
    const numbered = versions.every(entry => entry.version !== null);
    const ordered = numbered
      ? [...versions].sort((a, b) => a.version! - b.version! || byTime(a, b))
      : [...versions].sort(byTime);
    return { key, title, versions: ordered, basis: numbered && versions.length > 1 ? 'version number' : 'modified time' };
  });
}

const label = (entry: MixVersion) => (entry.version !== null ? `v${entry.version}` : entry.file.file_name);
/** Short labels for the newer and older render, "v3" and "v2", or both file names when the short ones would read the same. */
const pairLabels = (to: MixVersion, from: MixVersion): [string, string] => {
  const la = label(to), lb = label(from);
  return la === lb ? [to.file.file_name, from.file.file_name] : [la, lb];
};
/**
 * The labels compare_mix_versions would print for two renders, from their file names alone, so
 * the bounce hint names the older one exactly as the receipt does ("Versus v2").
 */
export function versionLabels(toFileName: string, fromFileName: string): [string, string] {
  const entry = (fileName: string): MixVersion => {
    const { version, marker } = normalizeMixTitle(fileName);
    return { file: { id: '', file_path: '', file_name: fileName }, version, marker, reason: '' };
  };
  return pairLabels(entry(toFileName), entry(fromFileName));
}
const groupName = (group: VersionGroup, projectName: string) => `“${group.title || projectName}”`;

// ── Resolving `from` and `to` ───────────────────────────────────────────────

type Keyword = 'latest' | 'previous' | 'first';
type Resolved = { entry: MixVersion; group: VersionGroup } | { keyword: Keyword } | MixFailure;

const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const tokens = (value: string): string[] => value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function keywordOf(query: string): Keyword | null {
  const q = fold(query).replace(/^(?:the|my|our|this|that) /, '')
    .replace(/ (?:version|one|bounce|mix|master|render|mixdown|export|print)$/, '');
  if (/^(?:latest|newest|current|new|this|most recent)$/.test(q)) return 'latest';
  if (/^(?:previous|prior|last|older|old|earlier|before|one before)$/.test(q)) return 'previous';
  if (/^(?:first|original|oldest)$/.test(q)) return 'first';
  return null;
}

function ambiguous(query: string, matches: Array<{ entry: MixVersion }>): MixFailure {
  const names = matches.slice(0, 6).map(match => match.entry.file.file_name);
  return { status: 'ambiguous', reason: `More than one indexed render matches “${query}”: ${names.join(', ')}${matches.length > 6 ? ', …' : ''}. Say which one, for example by its file name.` };
}

/**
 * Resolves a version name among indexed renders only: an id, an indexed path, a file name,
 * a version like "v2", "Mix v3" or "version 2", or words of a file name. Never touches the disk.
 */
export function resolveVersion(query: string, groups: VersionGroup[], prefer: VersionGroup | null, projectName: string): Resolved {
  const wanted = query.trim().replace(/^["'“‘]|["'”’]$/g, '');
  const all = groups.flatMap(group => group.versions.map(entry => ({ entry, group })));
  if (/[/\\]/.test(wanted)) {
    const normalized = path.normalize(wanted);
    const byPath = all.filter(({ entry }) => path.normalize(entry.file.file_path) === normalized);
    if (byPath.length === 1) return byPath[0];
    return { status: 'denied', reason: `Wavi only compares renders Studio has indexed for ${projectName}; it does not open a typed path. Name an indexed render, for example “v2” or its file name.` };
  }
  const keyword = keywordOf(wanted);
  if (keyword) return { keyword };
  const exact = all.filter(({ entry }) => entry.file.id === wanted || fold(entry.file.file_name) === fold(wanted)
    || fold(entry.file.file_name.replace(/\.[^.]+$/, '')) === fold(wanted));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return ambiguous(wanted, exact);
  const named = normalizeMixTitle(`${wanted}.x`);
  const bare = /^\d{1,3}(?:\.\d{1,2})?$/.exec(wanted);
  const number = named.version ?? (bare ? Number(bare[0]) : null);
  if (number !== null) {
    let matches = all.filter(({ entry }) => entry.version === number);
    if (named.key) {
      // "Song v2" is Song's v2 even when "Other Song" also has one; other titles only when no exact one matches.
      const words = tokens(named.key);
      const exactTitle = matches.filter(({ group }) => group.key === named.key.toLowerCase());
      matches = exactTitle.length ? exactTitle : matches.filter(({ group }) => words.every(word => tokens(group.key).includes(word)));
    } else if (prefer && matches.some(({ group }) => group === prefer)) {
      matches = matches.filter(({ group }) => group === prefer);
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return ambiguous(wanted, matches);
    return { status: 'not_found', reason: `No indexed render of ${projectName} is version ${number}${named.key ? ` of “${named.title}”` : ''}. Wavi only compares renders Studio has indexed for this project.` };
  }
  const words = tokens(wanted);
  const loose = words.length ? all.filter(({ entry }) => {
    const name = ` ${tokens(entry.file.file_name.replace(/\.[^.]+$/, '')).join(' ')} `;
    return name.includes(` ${words.join(' ')} `);
  }) : [];
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) return ambiguous(wanted, loose);
  return { status: 'not_found', reason: `“${wanted}” is not an indexed render of ${projectName}. Wavi only compares renders Studio has indexed for this project; add the folder to Studio or name an indexed render.` };
}

// ── Picking the pair ────────────────────────────────────────────────────────

type Pair = { to: MixVersion; from: MixVersion; group: VersionGroup; why: string; evidence: string[] };

function otherGroups(groups: VersionGroup[], except: VersionGroup, projectName: string): string {
  const others = groups.filter(group => group !== except && group.versions.filter(entry => MEASURABLE.test(entry.file.file_name)).length >= 2);
  return others.length
    ? ` Other mixes with more than one version: ${others.slice(0, 4).map(group => `${groupName(group, projectName)} (${group.versions.length})`).join(', ')}.` : '';
}

export function pickVersionPair(files: MixFileRow[], projectName: string, args: { from?: string; to?: string }): Pair | MixFailure {
  const groups = groupMixVersions(files);
  if (!groups.length) {
    return { status: 'not_found', reason: `No render found in ${projectName}. Version compare looks for indexed audio named mix, mixdown, master, bounce or final (or in a Bounces folder), like “${projectName} v2.wav”. Bounce the versions into the project folder, then ask again.` };
  }
  // The newest measurable render decides the group when nothing was named, and is where an
  // unqualified "v2" is looked for first: "what changed since v2" means this mix's v2.
  const newest = groups.flatMap(group => group.versions.filter(entry => MEASURABLE.test(entry.file.file_name)).map(entry => ({ entry, group })))
    .sort((a, b) => byTime(b.entry, a.entry))[0];
  const toQuery = args.to === undefined ? null : resolveVersion(args.to, groups, newest?.group ?? null, projectName);
  if (toQuery && 'status' in toQuery) return toQuery;
  const toConcrete = toQuery && 'entry' in toQuery ? toQuery : null;
  const fromQuery = args.from === undefined ? null : resolveVersion(args.from, groups, toConcrete?.group ?? newest?.group ?? null, projectName);
  if (fromQuery && 'status' in fromQuery) return fromQuery;
  const fromConcrete = fromQuery && 'entry' in fromQuery ? fromQuery : null;

  const group = toConcrete?.group ?? fromConcrete?.group ?? newest?.group ?? groups[0];
  const ordered = group.versions;
  const measurable = ordered.filter(entry => MEASURABLE.test(entry.file.file_name));
  const name = groupName(group, projectName);

  const before = (entry: MixVersion) => {
    const index = measurable.indexOf(entry);
    if (index > 0) return measurable[index - 1];
    if (index === -1) {
      // A named non-WAV render still has a place in the order; take the measurable one before it.
      const position = ordered.indexOf(entry);
      return [...measurable].reverse().find(candidate => ordered.indexOf(candidate) < position) ?? null;
    }
    return null;
  };
  const byKeyword = (keyword: Keyword, other: MixVersion | null): MixVersion | null => {
    if (keyword === 'latest') return measurable[measurable.length - 1] ?? null;
    if (keyword === 'first') return measurable[0] ?? null;
    return other ? before(other) : measurable[measurable.length - 2] ?? null;
  };

  if (!toConcrete && !fromConcrete && measurable.length < 2) {
    if (ordered.length >= 2) {
      return { status: 'unsupported', reason: `${name} has ${ordered.length} versions, but only ${measurable.length === 1 ? `${measurable[0].file.file_name} is` : 'none is'} WAV or AIFF. Version compare measures uncompressed WAV and AIFF; bounce the versions as WAV and ask again.` };
    }
    return { status: 'not_found', reason: `Only one version of ${name} is indexed: ${ordered[0].file.file_name}. Bounce another version into the project folder (for example “${group.title || projectName} v2.wav”), then ask again.${otherGroups(groups, group, projectName)}` };
  }

  let to: MixVersion | null = toConcrete?.entry ?? null;
  let from: MixVersion | null = fromConcrete?.entry ?? null;
  const toKeyword = toQuery && 'keyword' in toQuery ? toQuery.keyword : null;
  const fromKeyword = fromQuery && 'keyword' in fromQuery ? fromQuery.keyword : null;
  if (!to) to = toKeyword ? byKeyword(toKeyword, null) : measurable[measurable.length - 1] ?? null;
  if (from && to === from && !toConcrete && !toKeyword) {
    return { status: 'not_found', reason: `${label(from)} (${from.file.file_name}) is the newest indexed version of ${name}; there is no newer one to compare it with. Name two versions, for example “Compare v3 to v2”.` };
  }
  if (!from) from = fromKeyword ? byKeyword(fromKeyword, to) : to ? before(to) : null;
  if (!to || !from) {
    return { status: 'not_found', reason: to
      ? `${label(to)} (${to.file.file_name}) is the oldest indexed version of ${name}; there is no earlier one to compare it with. Name two versions, for example “Compare v3 to v2”.`
      : `Wavi could not find two versions of ${name} to compare.` };
  }
  if (to === from || path.normalize(to.file.file_path) === path.normalize(from.file.file_path)) {
    return { status: 'denied', reason: `${to.file.file_name} is the same render on both sides. Name two different versions, for example “Compare v3 to v2”.` };
  }

  const sameGroup = groups.find(candidate => candidate.versions.includes(from!)) === group;
  const named = args.from !== undefined || args.to !== undefined;
  const skipped = !named ? ordered.slice(ordered.indexOf(to) + 1).filter(entry => !MEASURABLE.test(entry.file.file_name)).map(entry => entry.file.file_name) : [];
  const groupPick = !named && groups.length > 1 ? `Picked ${name} because it has the newest render (${to.file.file_name}, modified ${readable(to.file.modified_at)}). ` : '';
  const why = named
    ? `${groupPick}Compared ${to.file.file_name} with ${from.file.file_name}, as named.${sameGroup ? ` Versions of ${name} are ordered by ${group.basis}.` : ' They are not versions of the same title; compared anyway because you named both.'}`
    : `${groupPick}Compared ${to.file.file_name} with ${from.file.file_name}: the newest of ${ordered.length} indexed versions of ${name} and the one just before it, ordered by ${group.basis}.${skipped.length ? ` Skipped newer ${skipped.join(', ')}: not WAV or AIFF.` : ''}`;
  const evidence = [
    `picked | to ${to.file.file_name} (${label(to)}); from ${from.file.file_name} (${label(from)}); ${named ? 'named by the request' : 'newest and the one before it'}; ordered by ${group.basis}`,
    `versions | ${name}: ${ordered.map(entry => `${entry.marker ?? '-'} ${entry.file.file_name} (modified ${entry.file.modified_at ?? 'unknown'}; ${entry.reason})`).join(', ')}`,
  ];
  return { to, from, group, why, evidence };
}

// ── Deltas and wording ──────────────────────────────────────────────────────

const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const two = (value: number) => value.toFixed(2);
const signed = (value: number) => `${value > 0 ? '+' : ''}${one(value)}`;
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const diff = (a: number | null | undefined, b: number | null | undefined) => (a === null || a === undefined || b === null || b === undefined ? null : a - b);
const plr = (analysis: MixAnalysis) => diff(analysis.peaks.truePeakDbtp, analysis.loudness.integratedLufs);

export interface VersionDeltas {
  integratedLu: number | null;
  truePeakDb: number | null;
  loudnessRangeLu: number | null;
  /** Peak-to-loudness ratio, true peak minus integrated loudness. Lower means more compression or limiting. */
  plrDb: number | null;
  clipRuns: number;
  durationSeconds: number;
  correlation: number | null;
  bands: ReturnType<typeof bandDelta>;
}

/** Newer minus older, for every measurement the receipt reports. */
export function versionDeltas(to: MixAnalysis, from: MixAnalysis): VersionDeltas {
  return {
    integratedLu: diff(to.loudness.integratedLufs, from.loudness.integratedLufs),
    truePeakDb: diff(to.peaks.truePeakDbtp, from.peaks.truePeakDbtp),
    loudnessRangeLu: diff(to.loudness.loudnessRangeLu, from.loudness.loudnessRangeLu),
    plrDb: diff(plr(to), plr(from)),
    clipRuns: to.clipping.clipRuns - from.clipping.clipRuns,
    durationSeconds: to.format.durationSeconds - from.format.durationSeconds,
    correlation: diff(to.stereo?.correlation, from.stereo?.correlation),
    bands: bandDelta(to.bands, from.bands),
  };
}

const bandName = (bandLabel: string) => bandLabel.replace(/\s*\(.*\)$/, '');
const capital = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/** "v3 is 1.8 LU louder than v2 with 2.1 dB less peak-to-loudness ratio, so it measures as more compressed or limited. Low end is up 2.4 dB." */
export function headline(la: string, lb: string, d: VersionDeltas): string {
  let first: string;
  if (d.integratedLu === null) first = `${la} and ${lb} could not be compared for loudness because one of them has no gated audio`;
  else if (Math.abs(d.integratedLu) < LOUDNESS_SAME_LU) first = `${la} is about the same loudness as ${lb}`;
  else first = `${la} is ${one(Math.abs(d.integratedLu))} LU ${d.integratedLu > 0 ? 'louder' : 'quieter'} than ${lb}`;
  if (d.plrDb !== null && Math.abs(d.plrDb) >= PLR_SAME_DB) {
    first += ` with ${one(Math.abs(d.plrDb))} dB ${d.plrDb < 0 ? 'less' : 'more'} peak-to-loudness ratio, so it measures as ${d.plrDb < 0 ? 'more' : 'less'} compressed or limited`;
  } else if (d.plrDb !== null) first += ', with about the same peak-to-loudness ratio';
  const sentences = [`${first}.`];
  const top = notableBands(d.bands)[0];
  if (top) {
    const band = bandName(top.label);
    sentences.push(`${capital(band)} ${band.endsWith('s') ? 'are' : 'is'} ${top.delta > 0 ? 'up' : 'down'} ${one(Math.abs(top.delta))} dB.`);
  }
  return sentences.join(' ');
}

/**
 * The headline's loudness and true peak change in the short form the proactive bounce hint
 * carries: "+1.8 LU louder, true peak +0.6 dB". Same deltas, thresholds and rounding as the
 * receipt, so the hint and "Details?" never disagree. Null when either change is unavailable.
 */
export function versusSummary(d: Pick<VersionDeltas, 'integratedLu' | 'truePeakDb'>): string | null {
  if (d.integratedLu === null || d.truePeakDb === null) return null;
  const loudness = Math.abs(d.integratedLu) < LOUDNESS_SAME_LU ? 'about the same loudness'
    : `${signed(d.integratedLu)} LU ${d.integratedLu > 0 ? 'louder' : 'quieter'}`;
  const peak = Math.abs(d.truePeakDb) < TRUE_PEAK_SAME_DB ? 'true peak about the same' : `true peak ${signed(d.truePeakDb)} dB`;
  return `${loudness}, ${peak}`;
}

/** "44100 Hz 16-bit stereo": the format words of the "Format changed" sentence, shared with note_followup. */
export const formatLabel = (a: MixAnalysis) => `${a.format.sampleRate} Hz ${a.format.bitDepth}-bit ${a.format.channels === 1 ? 'mono' : 'stereo'}`;

/** One plain sentence per measurement, newer against older. */
export function detailSentences(la: string, lb: string, to: MixAnalysis, from: MixAnalysis, d: VersionDeltas): string[] {
  const out: string[] = [];
  const change = (name: string, a: number | null, b: number | null, delta: number | null, same: number, unit: string, deltaUnit: string) => {
    if (delta === null || a === null || b === null) return `${name} could not be compared (unavailable in ${a === null ? la : lb}).`;
    if (Math.abs(delta) < same) return `${name} is about the same (${one(b)} and ${one(a)} ${unit}).`;
    return `${name} went from ${one(b)} to ${one(a)} ${unit} (${signed(delta)} ${deltaUnit}).`;
  };
  out.push(change('Integrated loudness', to.loudness.integratedLufs, from.loudness.integratedLufs, d.integratedLu, LOUDNESS_SAME_LU, 'LUFS', 'LU'));
  out.push(change('True peak', to.peaks.truePeakDbtp, from.peaks.truePeakDbtp, d.truePeakDb, TRUE_PEAK_SAME_DB, 'dBTP', 'dB'));
  out.push(change('Loudness range', to.loudness.loudnessRangeLu, from.loudness.loudnessRangeLu, d.loudnessRangeLu, LRA_SAME_LU, 'LU', 'LU'));
  const plrTo = plr(to), plrFrom = plr(from);
  const plrSentence = change('Peak-to-loudness ratio (true peak minus integrated loudness)', plrTo, plrFrom, d.plrDb, PLR_SAME_DB, 'dB', 'dB');
  out.push(d.plrDb !== null && Math.abs(d.plrDb) >= PLR_SAME_DB
    ? `${plrSentence.slice(0, -1)}; a lower ratio measures more compression or limiting, a higher one more peak headroom over the loudness.` : plrSentence);
  const ca = to.clipping.clipRuns, cb = from.clipping.clipRuns;
  out.push(ca === 0 && cb === 0 ? 'Neither has clip runs.' : ca === cb ? `Both have ${ca} clip runs.`
    : `Clip runs went from ${cb} to ${ca}${ca > cb ? '; check the limiter ceiling or master output if that is not intended' : ''}.`);
  const balance = bandSentence(la, d.bands);
  if (balance) out.push(balance);
  if (Math.abs(d.durationSeconds) > DURATION_SAME_SECONDS) {
    out.push(`${la} is ${one(Math.abs(d.durationSeconds))} s ${d.durationSeconds > 0 ? 'longer' : 'shorter'}: an edit or a ${d.durationSeconds > 0 ? 'longer' : 'shorter'} tail.`);
  } else out.push(`Same length within ${DURATION_SAME_SECONDS} s (${clock(to.format.durationSeconds)}).`);
  const ra = to.stereo?.correlation ?? null, rb = from.stereo?.correlation ?? null;
  if (d.correlation !== null && ra !== null && rb !== null) {
    out.push(Math.abs(d.correlation) >= CORRELATION_SAME
      ? `Stereo correlation went from ${two(rb)} to ${two(ra)} (${d.correlation < 0 ? 'wider' : 'narrower'} image).`
      : `Stereo correlation is about the same (${two(rb)} and ${two(ra)}).`);
  }
  if (formatLabel(to) !== formatLabel(from)) out.push(`Format changed from ${formatLabel(from)} to ${formatLabel(to)}.`);
  return out;
}

function deltaEvidence(to: MixAnalysis, from: MixAnalysis, d: VersionDeltas): string[] {
  const value = (v: number | null, unit: string) => (v === null ? 'unavailable' : `${two(v)} ${unit}`);
  const plrTo = plr(to), plrFrom = plr(from);
  return [
    `integrated delta | ${value(d.integratedLu, 'LU')} (to ${value(to.loudness.integratedLufs, 'LUFS')}, from ${value(from.loudness.integratedLufs, 'LUFS')}; same below ${LOUDNESS_SAME_LU} LU)`,
    `true peak delta | ${value(d.truePeakDb, 'dB')} (to ${value(to.peaks.truePeakDbtp, 'dBTP')}, from ${value(from.peaks.truePeakDbtp, 'dBTP')}; same below ${TRUE_PEAK_SAME_DB} dB)`,
    `loudness range delta | ${value(d.loudnessRangeLu, 'LU')} (to ${value(to.loudness.loudnessRangeLu, 'LU')}, from ${value(from.loudness.loudnessRangeLu, 'LU')}; same below ${LRA_SAME_LU} LU)`,
    `plr delta | ${value(d.plrDb, 'dB')} (to ${value(plrTo, 'dB')}, from ${value(plrFrom, 'dB')}; true peak minus integrated; same below ${PLR_SAME_DB} dB)`,
    `clip runs | to ${to.clipping.clipRuns}, from ${from.clipping.clipRuns}`,
    `band deltas (loudness matched) | ${bandEvidence(d.bands)}`,
    `duration | to ${two(to.format.durationSeconds)} s, from ${two(from.format.durationSeconds)} s, delta ${two(d.durationSeconds)} s (flagged above ${DURATION_SAME_SECONDS} s)`,
    `correlation | to ${to.stereo?.correlation == null ? 'n/a' : two(to.stereo.correlation)}, from ${from.stereo?.correlation == null ? 'n/a' : two(from.stereo.correlation)}${d.correlation === null ? '' : `, delta ${two(d.correlation)}`}`,
  ];
}

/**
 * compare_mix_versions: picks two indexed renders of the same mix (or the two named), measures
 * them one after the other and reports what changed, newer against older.
 */
export async function compareMixVersions(
  deps: MixVersionsDeps, project: { id: string; name: string }, args: { from?: string; to?: string },
): Promise<MixObserved | MixFailure> {
  const pair = pickVersionPair(deps.projectFiles(project.id), project.name, args);
  if ('status' in pair) return pair;
  // Sequential on purpose: the analysis pool is shared, and two renders at once would double peak memory.
  const newer = await measureRow(deps, pair.to.file);
  if ('status' in newer) return newer;
  const older = await measureRow(deps, pair.from.file);
  if ('status' in older) return older;
  const [la, lb] = pairLabels(pair.to, pair.from);
  const d = versionDeltas(newer.analysis, older.analysis);
  return {
    summary: [headline(la, lb, d), pair.why, ...detailSentences(la, lb, newer.analysis, older.analysis, d), MIX_VERSIONS_HONESTY].join(' '),
    evidence: [
      ...pair.evidence,
      ...deltaEvidence(newer.analysis, older.analysis, d),
      ...formatEvidence(newer.analysis, pair.to.file.file_path).map(line => `to ${line}`),
      ...formatEvidence(older.analysis, pair.from.file.file_path).map(line => `from ${line}`),
    ],
    filePath: pair.to.file.file_path,
  };
}
