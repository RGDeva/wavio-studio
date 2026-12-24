/**
 * Mix Check agent tools: check_mix and compare_mix_to_reference.
 *
 * Both are read-only. They measure files Studio has already indexed and never
 * read a path a caller typed: an argument only selects among indexed rows, and
 * the row's own path is what gets opened. Receipts report measurements and what
 * a platform's published normalisation will do with them. They never say a mix
 * sounds good or is better than a reference.
 */
import path from 'node:path';
import { type BandEnergy, type MixAnalysis, type MixAnalysisFailure } from './analysis';
import { analyzeMixFileOffThread } from './analysisPool';
import { DELIVERY_TARGETS, KNOWN_TARGET_NAMES, resolveTarget, targetOutcome, type DeliveryTarget } from './targets';

/** One indexed file, as much of Studio's `files` row as Mix Check reads. */
export interface MixFileRow {
  id: string;
  file_path: string;
  file_name: string;
  role?: string | null;
  local_status?: string | null;
  /** The file's own modified time as Studio indexed it. */
  modified_at?: string | null;
  project_id?: string | null;
}

export interface MixCheckDeps {
  /** Indexed files of one project. */
  projectFiles: (projectId: string) => MixFileRow[];
  /** Every indexed file in Studio's library: projects and sample folders. */
  libraryFiles: () => MixFileRow[];
  /** Injected for tests; defaults to the real analyser on a worker thread. */
  analyze?: (filePath: string) => Promise<MixAnalysis | MixAnalysisFailure>;
}

export type MixObserved = { summary: string; evidence: string[]; filePath: string };
export type MixFailure = { status: 'not_found' | 'unsupported' | 'unavailable' | 'ambiguous' | 'denied'; reason: string; evidence?: string[] };

const AUDIO = /\.(wav|wave|aiff?|aifc|flac|mp3|m4a|aac|ogg|opus)$/i;
const MEASURABLE = /\.(wav|wave|aiff?|aifc)$/i;
/** Words in a file name that mark a full render of the producer's own song (see RENDER_WORDS in sampleScout). */
const RENDER_NAME_WORDS = new Set(['mix', 'mixdown', 'master', 'mastered', 'bounce', 'bounced', 'premaster', 'render', 'rendered', 'final']);
/** Renders, but not the producer's own: a reference track is somebody else's record. */
const NOT_OWN_RENDER = new Set(['reference', 'ref', 'stem', 'stems']);
const RENDER_FOLDERS = new Set(['bounces', 'bounced files', 'renders', 'mixdowns', 'masters', 'exports', 'mixes']);

const tokens = (fileName: string) => fileName.replace(/\.[^.]+$/, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const stem = (fileName: string) => fileName.replace(/\.[^.]+$/, '');
const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Why a file counts as a render, or null when it does not. */
export function renderReason(file: MixFileRow): string | null {
  if (!AUDIO.test(file.file_name)) return null;
  const words = tokens(file.file_name);
  if (words.some(word => NOT_OWN_RENDER.has(word)) || file.role === 'reference' || file.role === 'stem') return null;
  const folders = file.file_path.toLowerCase().split(/[/\\]/).slice(0, -1);
  if (folders.includes('stems')) return null;
  const word = words.find(candidate => RENDER_NAME_WORDS.has(candidate));
  if (word) return `name says “${word}”`;
  if (file.role === 'mix' || file.role === 'master') return `Studio classified it as a ${file.role}`;
  const folder = folders.find(name => RENDER_FOLDERS.has(name));
  if (folder) return `it is in a “${folder}” folder`;
  return null;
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

export type Picked = { file: MixFileRow; why: string; evidence: string };

/** The newest measurable render of a project, with the reason it was picked. */
export function pickLatestRender(files: MixFileRow[]): Picked | MixFailure {
  const renders = files
    .filter(file => file.local_status !== 'missing')
    .map(file => ({ file, reason: renderReason(file) }))
    .filter((entry): entry is { file: MixFileRow; reason: string } => entry.reason !== null)
    .sort((a, b) => time(b.file.modified_at) - time(a.file.modified_at) || a.file.file_name.localeCompare(b.file.file_name));
  if (!renders.length) {
    return { status: 'not_found', reason: 'No render found in this project. Mix Check looks for indexed audio named mix, mixdown, master, bounce or final (or in a Bounces folder). Bounce the mix into the project folder, or name the file to check.' };
  }
  const measurable = renders.find(entry => MEASURABLE.test(entry.file.file_name));
  if (!measurable) {
    return { status: 'unsupported', reason: `The newest render, ${renders[0].file.file_name}, is not WAV or AIFF. Mix Check measures uncompressed WAV and AIFF; bounce the mix as WAV and ask again.` };
  }
  const newer = renders.slice(0, renders.indexOf(measurable)).map(entry => entry.file.file_name);
  const count = renders.length === 1 ? 'the only indexed render' : `the newest of ${renders.length} indexed renders`;
  const skipped = newer.length ? ` Skipped newer ${newer.join(', ')}: not WAV or AIFF.` : '';
  return {
    file: measurable.file,
    why: `Picked ${measurable.file.file_name}: ${count} (${measurable.reason}), modified ${readable(measurable.file.modified_at)}.${skipped}`,
    evidence: `picked | ${count}; ${measurable.reason}; modified ${measurable.file.modified_at ?? 'unknown'}${newer.length ? `; skipped newer non-WAV: ${newer.join(', ')}` : ''}`,
  };
}

/**
 * Selects an indexed row by id, exact path, file name or name without extension.
 * Never touches the disk: an unmatched string is just not found.
 */
function selectIndexed(rows: MixFileRow[], query: string, loose: boolean): MixFileRow | MixFailure | null {
  const wanted = query.trim().replace(/^["'“‘]|["'”’]$/g, '');
  const byId = rows.filter(row => row.id === wanted);
  if (byId.length === 1) return byId[0];
  const looksLikePath = /[/\\]/.test(wanted);
  if (looksLikePath) {
    const normalized = path.normalize(wanted);
    const byPath = rows.filter(row => path.normalize(row.file_path) === normalized);
    return byPath.length === 1 ? byPath[0] : null;
  }
  const levels: Array<(row: MixFileRow) => boolean> = [
    row => fold(row.file_name) === fold(wanted),
    row => fold(stem(row.file_name)) === fold(wanted),
  ];
  if (loose) {
    // "Midnight City" finds "Midnight City (Reference).wav": the asked words, whole, at the start of the name.
    const words = tokens(wanted + '.x').join(' ');
    levels.push(row => words.length > 0 && (tokens(row.file_name).join(' ') + ' ').startsWith(`${words} `));
    levels.push(row => words.length > 0 && ` ${tokens(row.file_name).join(' ')} `.includes(` ${words} `));
  }
  for (const level of levels) {
    const matches = rows.filter(level);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const names = matches.slice(0, 5).map(row => row.file_name).join(', ');
      return { status: 'ambiguous', reason: `More than one indexed file matches “${wanted}”: ${names}${matches.length > 5 ? ', …' : ''}. Say which one.` };
    }
  }
  return null;
}

const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const two = (value: number) => value.toFixed(2);
const signedOne = (value: number) => `${value > 0 ? '+' : ''}${one(value)}`;
const duration = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const dbOrNone = (value: number | null, unit: string) => (value === null ? `unavailable` : `${two(value)} ${unit}`);

export function formatEvidence(analysis: MixAnalysis, filePath: string): string[] {
  const { format, loudness, peaks, clipping, stereo, bands } = analysis;
  const lines = [
    `file | ${filePath} | ${format.container.toUpperCase()} ${format.bitDepth}-bit ${format.encoding === 'float' ? 'float' : 'integer'}, ${format.sampleRate} Hz, ${format.channels === 1 ? 'mono' : 'stereo'}, ${duration(format.durationSeconds)} (${format.frames} frames)`,
    `integrated | ${dbOrNone(loudness.integratedLufs, 'LUFS')} (ITU-R BS.1770-4, gated)${loudness.unavailableReason ? ` | ${loudness.unavailableReason}` : ''}`,
    `short-term max | ${dbOrNone(loudness.shortTermMaxLufs, 'LUFS')} (3 s)`,
    `momentary max | ${dbOrNone(loudness.momentaryMaxLufs, 'LUFS')} (400 ms)`,
    `loudness range | ${dbOrNone(loudness.loudnessRangeLu, 'LU')} (EBU Tech 3342)`,
    `sample peak | ${dbOrNone(peaks.samplePeakDbfs, 'dBFS')}`,
    `true peak | ${dbOrNone(peaks.truePeakDbtp, 'dBTP')} (${peaks.oversampling}x oversampled)`,
    `clipping | ${clipping.clippedSamples} samples in ${clipping.clipRuns} runs of 2 or more full-scale samples`,
    `dc offset | ${analysis.dcOffset.map((value, n) => `${analysis.dcOffset.length === 1 ? 'mono' : n === 0 ? 'L' : 'R'} ${value.toFixed(5)}`).join(', ')}`,
  ];
  if (stereo) {
    lines.push(`stereo | correlation ${stereo.correlation === null ? 'unavailable' : two(stereo.correlation)}; side ${stereo.sideToMidDb === null ? 'none' : `${two(stereo.sideToMidDb)} dB`} relative to mid; effectively mono: ${stereo.effectivelyMono ? 'yes' : 'no'}`);
  }
  if (bands) lines.push(`bands | ${bands.map(band => `${band.label} ${band.relativeDb === null ? 'none' : `${one(band.relativeDb)} dB`}`).join(', ')} (share of total energy, mid signal)`);
  for (const note of analysis.notes) lines.push(`note | ${note}`);
  return lines;
}

/** Plain sentences about things worth a look. Facts and a suggestion, never a verdict on the sound. */
function findings(analysis: MixAnalysis): string[] {
  const out: string[] = [];
  const { clipping, stereo } = analysis;
  if (clipping.clippedSamples > 0) {
    out.push(`Found ${clipping.clippedSamples} clipped samples in ${clipping.clipRuns} runs at full scale; if that is not intended, lower the limiter ceiling or master output and re-render.`);
  }
  analysis.dcOffset.forEach((value, n) => {
    if (Math.abs(value) >= 0.001) {
      const side = analysis.dcOffset.length === 1 ? 'The file' : n === 0 ? 'The left channel' : 'The right channel';
      out.push(`${side} has a DC offset of ${value.toFixed(4)}; a DC or low-cut filter on the master removes it.`);
    }
  });
  if (stereo?.correlation !== null && stereo?.correlation !== undefined && stereo.correlation < 0) {
    out.push(`Stereo correlation is ${two(stereo.correlation)}, so parts of the mix cancel when summed to mono. Check it in mono.`);
  } else if (stereo?.effectivelyMono) {
    out.push('Left and right are effectively identical: this is mono in a stereo file.');
  }
  return out;
}

const HONESTY = 'These are measurements against published references; Wavi does not judge how the mix sounds.';

function measurementSentence(name: string, analysis: MixAnalysis): string {
  const { loudness, peaks } = analysis;
  const parts = [
    loudness.integratedLufs === null ? `loudness unavailable (${loudness.unavailableReason ?? 'no gated audio'})` : `${one(loudness.integratedLufs)} LUFS integrated`,
    peaks.truePeakDbtp === null ? 'no peaks (digital silence)' : `true peak ${signedOne(peaks.truePeakDbtp)} dBTP`,
    ...(loudness.loudnessRangeLu === null ? [] : [`loudness range ${one(loudness.loudnessRangeLu)} LU`]),
  ];
  return `${name} measures ${parts.join(', ')}.`;
}

function targetEvidence(target: DeliveryTarget): string {
  const level = target.integratedLufs === null ? 'no normalisation reference' : `${target.integratedLufs} LUFS`;
  const peak = target.truePeakDbtp === null ? '' : `, ${target.truePeakDbtp} dBTP`;
  return `target | ${target.name}: ${level}${peak}. Reference, not a rule. Source: ${target.source}${target.note ? ` ${target.note}` : ''}`;
}

export type Measured = { file: MixFileRow; analysis: MixAnalysis } | MixFailure;

export async function measureRow(deps: Pick<MixCheckDeps, 'analyze'>, file: MixFileRow): Promise<Measured> {
  if (file.local_status === 'missing') return { status: 'unavailable', reason: `${file.file_name} is indexed but missing on disk. Restore it or re-render, then ask again.` };
  if (!MEASURABLE.test(file.file_name)) {
    return { status: 'unsupported', reason: `${file.file_name} is not WAV or AIFF. Mix Check measures uncompressed WAV and AIFF; bounce the mix as WAV and check that file.` };
  }
  const analysis = await (deps.analyze ?? analyzeMixFileOffThread)(file.file_path);
  if (analysis.status !== 'verified') {
    return { status: analysis.status, reason: analysis.status === 'unavailable' ? `${file.file_name}: ${analysis.reason} Restore it or re-render, then ask again.` : `${file.file_name}: ${analysis.reason}` };
  }
  return { file, analysis };
}

/** Resolves the mix to check: an explicit indexed file of this project, or the newest render. */
export function chooseMix(deps: MixCheckDeps, projectId: string, projectName: string, file: string | undefined): Picked | MixFailure {
  const rows = deps.projectFiles(projectId);
  if (file === undefined) return pickLatestRender(rows);
  const selected = selectIndexed(rows, file, false);
  if (selected && 'status' in selected) return selected;
  if (!selected) {
    return { status: 'not_found', reason: `“${file}” is not an indexed file of ${projectName}. Mix Check only reads files Studio has indexed for this project; add the folder to Studio or pick an indexed render.` };
  }
  return { file: selected, why: `Checked ${selected.file_name}, the file you named.`, evidence: 'picked | named by the request' };
}

export async function checkMix(deps: MixCheckDeps, project: { id: string; name: string }, args: { file?: string; target?: string }): Promise<MixObserved | MixFailure> {
  let target: DeliveryTarget | null = null;
  if (args.target !== undefined) {
    target = resolveTarget(args.target);
    if (!target) return { status: 'not_found', reason: `Wavi does not have a delivery reference for “${args.target}”. It knows ${KNOWN_TARGET_NAMES}.` };
  }
  const picked = chooseMix(deps, project.id, project.name, args.file);
  if ('status' in picked) return picked;
  const measured = await measureRow(deps, picked.file);
  if ('status' in measured) return measured;
  const { analysis } = measured;
  const reference = target ?? DELIVERY_TARGETS.spotify;
  const outcome = targetOutcome(analysis, reference);
  const sentences = [
    picked.why,
    measurementSentence('It', analysis),
    outcome.playback,
    ...(target ? [outcome.peaks] : analysis.peaks.truePeakDbtp !== null && analysis.peaks.truePeakDbtp > -1
      ? [`True peak is above -1 dBTP, the ceiling most streaming platforms recommend; lossy encoding can clip it.`] : []),
    ...findings(analysis),
    HONESTY,
  ].filter((sentence): sentence is string => !!sentence);
  return {
    summary: sentences.join(' '),
    evidence: [picked.evidence, ...formatEvidence(analysis, picked.file.file_path), targetEvidence(reference),
      ...(outcome.gainDb === null ? [] : [`playback gain | ${signedOne(outcome.gainDb)} dB on ${reference.name}`])],
    filePath: picked.file.file_path,
  };
}

export type BandDelta = { label: string; delta: number | null };

/** Per-band difference in dB, mine minus theirs. Null when either file has no bands (silence). */
export const bandDelta = (mine: BandEnergy[] | null, theirs: BandEnergy[] | null): BandDelta[] | null => (mine && theirs ? mine.map((band, n) => {
  const other = theirs[n];
  return { label: band.label, delta: band.relativeDb !== null && other?.relativeDb !== null && other ? band.relativeDb - other.relativeDb : null };
}) : null);

/** Smallest band difference worth a sentence, in dB. Band shares move a little with any edit. */
export const BAND_DELTA_DB = 1;

/** The up to three largest band differences at or above BAND_DELTA_DB, largest first. */
export const notableBands = (bands: BandDelta[] | null) => (bands ?? [])
  .filter((band): band is { label: string; delta: number } => band.delta !== null && Math.abs(band.delta) >= BAND_DELTA_DB)
  .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta)).slice(0, 3);

/** "With loudness matched, <subject> has 2.4 dB more low end (below 120 Hz), …", shared by reference and version comparisons. */
export function bandSentence(subject: string, bands: BandDelta[] | null): string | null {
  if (!bands) return null;
  const notable = notableBands(bands);
  return notable.length
    ? `With loudness matched, ${subject} has ${notable.map(band => `${one(Math.abs(band.delta))} dB ${band.delta > 0 ? 'more' : 'less'} ${band.label}`).join(', ')}.`
    : `With loudness matched, the coarse band balance is within ${BAND_DELTA_DB} dB in every band.`;
}

export const bandEvidence = (bands: BandDelta[] | null) => bands
  ? bands.map(band => `${band.label} ${band.delta === null ? 'n/a' : `${band.delta > 0 ? '+' : ''}${one(band.delta)} dB`}`).join(', ') : 'unavailable';

export async function compareMixToReference(
  deps: MixCheckDeps, project: { id: string; name: string }, args: { reference: string; file?: string },
): Promise<MixObserved | MixFailure> {
  const library = deps.libraryFiles().filter(row => AUDIO.test(row.file_name) && row.local_status !== 'missing');
  const reference = selectIndexed(library, args.reference, true);
  if (reference && 'status' in reference) return reference;
  if (!reference) {
    return { status: 'not_found', reason: `No indexed audio in Studio’s library matches “${args.reference}”. The reference has to be a file Studio has indexed (a project or sample folder); add its folder to Studio first.` };
  }
  const picked = chooseMix(deps, project.id, project.name, args.file);
  if ('status' in picked) return picked;
  if (path.normalize(picked.file.file_path) === path.normalize(reference.file_path)) {
    return { status: 'denied', reason: `${reference.file_name} is the mix itself. Name a different reference track.` };
  }
  const mine = await measureRow(deps, picked.file);
  if ('status' in mine) return mine;
  const theirs = await measureRow(deps, reference);
  if ('status' in theirs) return theirs;
  const a = mine.analysis, b = theirs.analysis;
  const sentences = [picked.why, `Compared with ${reference.file_name}.`];
  const evidence = [picked.evidence, `reference | ${reference.file_path}`];
  const lufsDelta = a.loudness.integratedLufs !== null && b.loudness.integratedLufs !== null ? a.loudness.integratedLufs - b.loudness.integratedLufs : null;
  const peakDelta = a.peaks.truePeakDbtp !== null && b.peaks.truePeakDbtp !== null ? a.peaks.truePeakDbtp - b.peaks.truePeakDbtp : null;
  if (lufsDelta === null) sentences.push('Loudness could not be compared because one of the files has no gated audio.');
  else if (Math.abs(lufsDelta) < 0.5) sentences.push(`Both are about the same loudness (${one(a.loudness.integratedLufs!)} vs ${one(b.loudness.integratedLufs!)} LUFS).`);
  else sentences.push(`Your mix is ${one(Math.abs(lufsDelta))} LU ${lufsDelta < 0 ? 'quieter' : 'louder'} than the reference (${one(a.loudness.integratedLufs!)} vs ${one(b.loudness.integratedLufs!)} LUFS).`);
  if (peakDelta !== null && Math.abs(peakDelta) >= 0.5) {
    sentences.push(`Its true peak is ${one(Math.abs(peakDelta))} dB ${peakDelta < 0 ? 'lower' : 'higher'} (${signedOne(a.peaks.truePeakDbtp!)} vs ${signedOne(b.peaks.truePeakDbtp!)} dBTP).`);
  }
  // Band values are shares of each file's own total energy, so they are already loudness matched.
  const bands = bandDelta(a.bands, b.bands);
  const balance = bandSentence('your mix', bands);
  if (balance) sentences.push(balance);
  const ca = a.stereo?.correlation ?? null, cb = b.stereo?.correlation ?? null;
  if (ca !== null && cb !== null && Math.abs(ca - cb) >= 0.1) {
    sentences.push(`Stereo correlation is ${two(ca)} in your mix and ${two(cb)} in the reference (${ca < cb ? 'wider' : 'narrower'} than the reference).`);
  }
  sentences.push('A reference comparison shows differences, not which is better.');
  evidence.push(
    `integrated delta | ${lufsDelta === null ? 'unavailable' : `${two(lufsDelta)} LU`} (mix ${dbOrNone(a.loudness.integratedLufs, 'LUFS')}, reference ${dbOrNone(b.loudness.integratedLufs, 'LUFS')})`,
    `true peak delta | ${peakDelta === null ? 'unavailable' : `${two(peakDelta)} dB`} (mix ${dbOrNone(a.peaks.truePeakDbtp, 'dBTP')}, reference ${dbOrNone(b.peaks.truePeakDbtp, 'dBTP')})`,
    `loudness range | mix ${dbOrNone(a.loudness.loudnessRangeLu, 'LU')}, reference ${dbOrNone(b.loudness.loudnessRangeLu, 'LU')}`,
    `band deltas (loudness matched) | ${bandEvidence(bands)}`,
    `correlation | mix ${ca === null ? 'n/a' : two(ca)}, reference ${cb === null ? 'n/a' : two(cb)}${ca !== null && cb !== null ? `, difference ${two(ca - cb)}` : ''}`,
    ...formatEvidence(a, picked.file.file_path).map(line => `mix ${line}`),
    ...formatEvidence(b, reference.file_path).map(line => `reference ${line}`),
  );
  return { summary: sentences.join(' '), evidence, filePath: picked.file.file_path };
}
