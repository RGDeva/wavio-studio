/**
 * Delivery Check agent tool: check_delivery.
 *
 * Before a producer sends a master to a distributor, a label or a mastering engineer,
 * this checks one indexed render against a delivery preset and says exactly which
 * checks fail, from the file header and local measurements only. Read-only, like
 * check_mix: an argument only selects among this project's indexed rows, and the row's
 * own path is what gets opened.
 *
 * The presets are conservative, widely published norms ("common distributor guidance"),
 * not any one company's contract. Every check is pass, warn, fail or unknown, and carries
 * the measured value and the threshold. A check is never passed on a value that was not
 * measured: missing measurements are unknown, and dither is always unknown because it
 * cannot be measured reliably from the file.
 */
import { type MixAnalysis, type MixAnalysisFailure } from './analysis';
import { analyzeMixFileOffThread } from './analysisPool';
import { chooseMix, formatEvidence, measureRow, type MixCheckDeps, type MixFailure, type MixObserved } from './mixCheck';

export type DeliveryPresetId = 'distribution' | 'mastering_handoff';
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'unknown';

export interface DeliveryCheck {
  id: string;
  /** Short name used in the headline: "clipping", "true peak". */
  label: string;
  status: CheckStatus;
  /** What was measured, in plain units. "not measured" when it was not. */
  measured: string;
  /** The rule the value was checked against. */
  threshold: string;
  /** Headline fragment for a fail or warn: "clipping (8800 runs)". */
  short: string;
}

/** Lowest sample rate any of the presets accept. */
export const MIN_SAMPLE_RATE_HZ = 44_100;
/** Highest true peak common distributor guidance recommends, so lossy encoders have room. */
export const DISTRIBUTION_TRUE_PEAK_DBTP = -1;
/** Longest silence before the music that common distributor guidance accepts. */
export const MAX_LEADING_SILENCE_SECONDS = 2;
/** A last 50 ms peaking above this level means the render stops mid-sound instead of ending. */
export const TAIL_CUT_PEAK_DBFS = -20;
/** Mean sample value (linear) above which DC offset is worth a warning, and above which it fails. */
export const DC_OFFSET_WARN = 0.001;
export const DC_OFFSET_FAIL = 0.01;
/** Sample peak headroom a mastering engineer usually asks for: ideally between these two levels. */
export const MASTERING_HEADROOM_IDEAL_DBFS = { highest: -3, lowest: -6 };
/** A sample peak above this leaves the mastering engineer next to no room. */
export const MASTERING_HEADROOM_WARN_DBFS = -1;
/**
 * Peak-to-loudness ratio (true peak minus integrated) below this, together with an integrated
 * level above MASTERING_LIMITED_LUFS, is what heavy limiting measures like. Reported as a
 * measurement; how it sounds is the engineer's call.
 */
export const MASTERING_LOW_PLR_DB = 8;
export const MASTERING_LIMITED_LUFS = -11;
/** Trailing silence past this is longer than a mastering engineer needs to see the tail. */
export const MASTERING_MAX_TRAILING_SILENCE_SECONDS = 10;

export const DELIVERY_DISCLAIMER = 'Checked against common delivery guidance, not a specific distributor\'s contract.';

/**
 * distribution: common distributor guidance for a master going to stores and streaming.
 * WAV or AIFF, 44.1 kHz or higher, 16-bit or more (24-bit preferred), stereo, no clipping,
 * true peak at or below -1 dBTP, no more than 2 s of leading silence, a tail that is not
 * cut off, and no significant DC offset.
 */
export const DISTRIBUTION_PRESET = {
  id: 'distribution' as const,
  name: 'distribution',
  description: 'common distributor guidance for a release master',
};

/**
 * mastering_handoff: what a mastering engineer commonly asks for in a premaster. 24-bit or
 * 32-bit float preferred, 44.1 kHz or higher, sample peaks ideally between -3 and -6 dBFS,
 * no clipping, sensible silence at both ends. Heavy-limiting signs are reported as
 * measurements. Dither is always unknown.
 */
export const MASTERING_HANDOFF_PRESET = {
  id: 'mastering_handoff' as const,
  name: 'mastering handoff',
  description: 'common mastering engineer guidance for a premaster',
};

/** label: labels commonly ask for the same delivery master distributors do, so it is an alias. */
export const LABEL_PRESET_ALIAS: DeliveryPresetId = 'distribution';

const PRESETS = { distribution: DISTRIBUTION_PRESET, mastering_handoff: MASTERING_HANDOFF_PRESET };

const PRESET_WORDS: Record<string, DeliveryPresetId> = {
  distribution: 'distribution', distributor: 'distribution', distro: 'distribution', release: 'distribution',
  label: LABEL_PRESET_ALIAS, 'the label': LABEL_PRESET_ALIAS, 'record label': LABEL_PRESET_ALIAS,
  mastering: 'mastering_handoff', mastering_handoff: 'mastering_handoff', 'mastering handoff': 'mastering_handoff',
  'mastering engineer': 'mastering_handoff', premaster: 'mastering_handoff', 'pre-master': 'mastering_handoff',
};

/** The preset a word names, or null. No argument means distribution. */
export function resolvePreset(name: string | undefined): DeliveryPresetId | null {
  if (name === undefined) return 'distribution';
  return PRESET_WORDS[name.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, ' ').trim()] ?? PRESET_WORDS[name.trim().toLowerCase()] ?? null;
}

const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const signedOne = (value: number) => { const text = one(value); return value >= 0 || text === '0.0' ? `+${text}` : text; };
const seconds = (value: number) => `${value < 10 ? value.toFixed(2) : value.toFixed(1)} s`;
const khz = (hz: number) => `${(hz / 1000).toFixed(hz % 1000 ? 1 : 0)} kHz`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const unknown = (id: string, label: string, threshold: string, why: string): DeliveryCheck =>
  ({ id, label, status: 'unknown', measured: `not measured (${why})`, threshold, short: `${label} (${why})` });

function formatCheck(analysis: MixAnalysis): DeliveryCheck {
  const { container } = analysis.format;
  return { id: 'format', label: 'file format', status: 'pass', measured: container.toUpperCase(), threshold: 'WAV or AIFF', short: container.toUpperCase() };
}

function sampleRateCheck(analysis: MixAnalysis): DeliveryCheck {
  const rate = analysis.format.sampleRate;
  const ok = rate >= MIN_SAMPLE_RATE_HZ;
  return { id: 'sample_rate', label: 'sample rate', status: ok ? 'pass' : 'fail', measured: khz(rate), threshold: `${khz(MIN_SAMPLE_RATE_HZ)} or higher`,
    short: `${khz(rate)} (needs ${khz(MIN_SAMPLE_RATE_HZ)} or higher)` };
}

function bitDepthCheck(analysis: MixAnalysis, preset: DeliveryPresetId): DeliveryCheck {
  const { bitDepth, encoding } = analysis.format;
  const measured = encoding === 'float' ? `${bitDepth}-bit float` : `${bitDepth}-bit`;
  if (bitDepth < 16) return { id: 'bit_depth', label: 'bit depth', status: 'fail', measured, threshold: '16-bit or more', short: `${measured} (needs 16-bit or more)` };
  if (preset === 'distribution') {
    const threshold = '16-bit or more, 24-bit preferred';
    if (encoding === 'float') return { id: 'bit_depth', label: 'bit depth', status: 'warn', measured, threshold, short: `${measured} (many distributors ask for 16- or 24-bit integer)` };
    if (bitDepth < 24) return { id: 'bit_depth', label: 'bit depth', status: 'warn', measured, threshold, short: `${measured} (24-bit preferred)` };
    return { id: 'bit_depth', label: 'bit depth', status: 'pass', measured, threshold, short: measured };
  }
  const threshold = '24-bit or 32-bit float preferred';
  if (bitDepth < 24) return { id: 'bit_depth', label: 'bit depth', status: 'warn', measured, threshold, short: `${measured} (24-bit or 32-bit float preferred)` };
  return { id: 'bit_depth', label: 'bit depth', status: 'pass', measured, threshold, short: measured };
}

function channelsCheck(analysis: MixAnalysis): DeliveryCheck {
  const { channels } = analysis.format;
  const measured = channels === 1 ? 'mono' : channels === 2 ? 'stereo' : `${channels} channels`;
  return { id: 'channels', label: 'channels', status: channels === 2 ? 'pass' : 'fail', measured, threshold: 'stereo (2 channels)', short: `${measured} (stereo expected)` };
}

function clippingCheck(analysis: MixAnalysis): DeliveryCheck {
  const threshold = 'no runs of 3 or more full-scale samples';
  if (!analysis.levels) return unknown('clipping', 'clipping', threshold, 'clip runs not measured');
  const runs = analysis.levels.clipRunsOf3;
  return { id: 'clipping', label: 'clipping', status: runs > 0 ? 'fail' : 'pass',
    measured: `${runs} runs of 3 or more full-scale samples (longest ${analysis.levels.longestClipRun})`, threshold, short: `clipping (${runs} ${runs === 1 ? 'run' : 'runs'})` };
}

function truePeakCheck(analysis: MixAnalysis): DeliveryCheck {
  const threshold = `${one(DISTRIBUTION_TRUE_PEAK_DBTP)} dBTP or lower (recommended)`;
  const peak = analysis.peaks.truePeakDbtp;
  if (peak === null) return unknown('true_peak', 'true peak', threshold, 'digital silence, no peaks');
  // Compared at the tenth of a dB the receipt prints, so "-1.0 dBTP" never reads as a fail.
  const over = Math.round(peak * 10) / 10 > DISTRIBUTION_TRUE_PEAK_DBTP;
  return { id: 'true_peak', label: 'true peak', status: over ? 'fail' : 'pass', measured: `${signedOne(peak)} dBTP (${analysis.peaks.oversampling}x oversampled)`, threshold,
    short: `true peak (${signedOne(peak)} dBTP, limit ${one(DISTRIBUTION_TRUE_PEAK_DBTP)})` };
}

function leadingSilenceCheck(analysis: MixAnalysis, failStatus: 'fail' | 'warn'): DeliveryCheck {
  const threshold = `${MAX_LEADING_SILENCE_SECONDS} s or less below ${analysis.edges?.silenceThresholdDbfs ?? -60} dBFS`;
  if (!analysis.edges) return unknown('leading_silence', 'leading silence', threshold, 'edges not measured');
  const value = analysis.edges.leadingSilenceSeconds;
  const over = value > MAX_LEADING_SILENCE_SECONDS;
  return { id: 'leading_silence', label: 'leading silence', status: over ? failStatus : 'pass', measured: seconds(value), threshold,
    short: `leading silence (${seconds(value)}, limit ${MAX_LEADING_SILENCE_SECONDS} s)` };
}

function tailCheck(analysis: MixAnalysis, maxTrailingSeconds: number | null): DeliveryCheck {
  const threshold = `last ${Math.round((analysis.edges?.tailWindowSeconds ?? 0.05) * 1000)} ms peaks at or below ${TAIL_CUT_PEAK_DBFS} dBFS${maxTrailingSeconds === null ? '' : `; trailing silence ${maxTrailingSeconds} s or less`}`;
  if (!analysis.edges) return unknown('tail', 'tail', threshold, 'edges not measured');
  const { tailPeakDbfs, tailWindowSeconds, trailingSilenceSeconds } = analysis.edges;
  const window = `last ${Math.round(tailWindowSeconds * 1000)} ms`;
  const measured = `${window} peaks at ${tailPeakDbfs === null ? 'digital silence' : `${one(tailPeakDbfs)} dBFS`}; trailing silence ${seconds(trailingSilenceSeconds)}`;
  if (tailPeakDbfs !== null && tailPeakDbfs > TAIL_CUT_PEAK_DBFS) {
    // A loud final 50 ms is either a cut-off render or a deliberate hard stop; only the producer knows which.
    return { id: 'tail', label: 'tail', status: 'warn', measured, threshold, short: `possibly truncated tail (${window} at ${one(tailPeakDbfs)} dBFS; fine if the song ends on a hard stop)` };
  }
  if (maxTrailingSeconds !== null && trailingSilenceSeconds > maxTrailingSeconds) {
    return { id: 'tail', label: 'tail', status: 'warn', measured, threshold, short: `trailing silence (${seconds(trailingSilenceSeconds)}, ${maxTrailingSeconds} s is plenty)` };
  }
  return { id: 'tail', label: 'tail', status: 'pass', measured, threshold, short: 'tail' };
}

function dcOffsetCheck(analysis: MixAnalysis): DeliveryCheck {
  const threshold = `under ${DC_OFFSET_WARN} (warn) and ${DC_OFFSET_FAIL} (fail), mean sample value`;
  if (!analysis.dcOffset.length) return unknown('dc_offset', 'DC offset', threshold, 'not measured');
  const worst = Math.max(...analysis.dcOffset.map(Math.abs));
  const measured = analysis.dcOffset.map((value, n) => `${analysis.dcOffset.length === 1 ? 'mono' : n === 0 ? 'L' : n === 1 ? 'R' : `ch${n + 1}`} ${value.toFixed(4)}`).join(', ');
  const status: CheckStatus = worst >= DC_OFFSET_FAIL ? 'fail' : worst >= DC_OFFSET_WARN ? 'warn' : 'pass';
  return { id: 'dc_offset', label: 'DC offset', status, measured, threshold, short: `DC offset (${worst.toFixed(4)})` };
}

function headroomCheck(analysis: MixAnalysis): DeliveryCheck {
  const { highest, lowest } = MASTERING_HEADROOM_IDEAL_DBFS;
  const threshold = `sample peak ideally ${highest} to ${lowest} dBFS; warn above ${MASTERING_HEADROOM_WARN_DBFS} dBFS`;
  const peak = analysis.peaks.samplePeakDbfs;
  if (peak === null) return unknown('headroom', 'headroom', threshold, 'digital silence, no peaks');
  const measured = `sample peak ${signedOne(peak)} dBFS`;
  if (Math.round(peak * 10) / 10 > MASTERING_HEADROOM_WARN_DBFS) {
    return { id: 'headroom', label: 'headroom', status: 'warn', measured, threshold, short: `headroom (sample peak ${signedOne(peak)} dBFS, ideally ${highest} to ${lowest})` };
  }
  const where = peak > highest ? `less than the ideal ${-highest} dB` : peak < lowest ? `more than ${-lowest} dB, which is fine` : 'inside the ideal range';
  return { id: 'headroom', label: 'headroom', status: 'pass', measured: `${measured} (${where})`, threshold, short: 'headroom' };
}

function limitingCheck(analysis: MixAnalysis): DeliveryCheck {
  const threshold = `measured only: PLR below ${MASTERING_LOW_PLR_DB} dB with integrated above ${MASTERING_LIMITED_LUFS} LUFS`;
  const peak = analysis.peaks.truePeakDbtp, lufs = analysis.loudness.integratedLufs;
  if (peak === null || lufs === null) return unknown('limiting', 'limiting signs', threshold, lufs === null ? analysis.loudness.unavailableReason ?? 'no gated audio' : 'digital silence');
  const plr = peak - lufs;
  const measured = `PLR ${one(plr)} dB at ${one(lufs)} LUFS integrated`;
  const heavy = plr < MASTERING_LOW_PLR_DB && lufs > MASTERING_LIMITED_LUFS;
  return { id: 'limiting', label: 'limiting signs', status: heavy ? 'warn' : 'pass', measured, threshold,
    short: `limiting signs (PLR ${one(plr)} dB at ${one(lufs)} LUFS; engineers usually want the mix before the limiter)` };
}

function ditherCheck(): DeliveryCheck {
  return unknown('dither', 'dither', 'state it in the handoff', 'cannot be measured reliably from the file; confirm with whoever rendered it');
}

/** The checks one preset runs on one analysis, in receipt order. Pure, so every rule is tested on exact numbers. */
export function runDeliveryChecks(analysis: MixAnalysis, preset: DeliveryPresetId): DeliveryCheck[] {
  if (preset === 'distribution') {
    return [formatCheck(analysis), sampleRateCheck(analysis), bitDepthCheck(analysis, preset), channelsCheck(analysis), clippingCheck(analysis),
      truePeakCheck(analysis), leadingSilenceCheck(analysis, 'fail'), tailCheck(analysis, null), dcOffsetCheck(analysis)];
  }
  return [formatCheck(analysis), sampleRateCheck(analysis), bitDepthCheck(analysis, preset), headroomCheck(analysis), limitingCheck(analysis),
    clippingCheck(analysis), leadingSilenceCheck(analysis, 'warn'), tailCheck(analysis, MASTERING_MAX_TRAILING_SILENCE_SECONDS), ditherCheck()];
}

const list = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/**
 * "2 of 9 checks fail: clipping (8800 runs) and true peak (+0.0 dBTP, limit -1.0). 1 warning:
 * 16-bit (24-bit preferred)." Unknown checks are named too, so nothing reads as passed.
 */
export function deliveryHeadline(checks: DeliveryCheck[]): string {
  const fails = checks.filter(check => check.status === 'fail');
  const warns = checks.filter(check => check.status === 'warn');
  const unknowns = checks.filter(check => check.status === 'unknown');
  const total = checks.length;
  const parts = [
    fails.length ? `${fails.length} of ${total} ${fails.length === 1 ? 'checks fails' : 'checks fail'}: ${list(fails.map(check => check.short))}.`
      : warns.length || unknowns.length ? `None of the ${total} checks fail.` : `All ${total} checks pass.`,
  ];
  if (warns.length) parts.push(`${plural(warns.length, 'warning')}: ${list(warns.map(check => check.short))}.`);
  if (unknowns.length) parts.push(`${unknowns.length} unknown: ${list(unknowns.map(check => check.short))}.`);
  return parts.join(' ');
}

/** What a master fails against a delivery preset, in check_delivery's own words. Names and values only, never a path. */
export interface DeliveryFailures {
  /** The preset's name as the receipt prints it: "distribution". */
  preset: string;
  /** How many checks the preset ran, failed or not. */
  checks: number;
  /** The failing checks' headline fragments, in receipt order: "clipping (8800 runs)". */
  fails: string[];
}

/**
 * The failing checks of an analysis against the preset check_delivery uses when none is named,
 * or null when none fails. Pure: the same runDeliveryChecks the tool runs, on a measurement the
 * caller already has, so a proactive pass never measures the file a second time. Warnings and
 * unknowns are left out on purpose: only a failed requirement is news.
 */
export function deliveryFailures(analysis: MixAnalysis, preset: DeliveryPresetId = resolvePreset(undefined) ?? 'distribution'): DeliveryFailures | null {
  const checks = runDeliveryChecks(analysis, preset);
  const fails = checks.filter(check => check.status === 'fail').map(check => check.short);
  return fails.length ? { preset: PRESETS[preset].name, checks: checks.length, fails } : null;
}

export function checkEvidence(check: DeliveryCheck): string {
  return `check | ${check.label} | ${check.status} | measured ${check.measured} | threshold ${check.threshold}`;
}

export async function checkDelivery(
  deps: MixCheckDeps, project: { id: string; name: string }, args: { file?: string; preset?: string },
): Promise<(MixObserved & { checks: DeliveryCheck[]; preset: DeliveryPresetId }) | MixFailure> {
  const preset = resolvePreset(args.preset);
  if (!preset) return { status: 'not_found', reason: `Wavi does not have a delivery preset called \u201c${args.preset}\u201d. It knows distribution, label (the same checks as distribution) and mastering handoff.` };
  const picked = chooseMix(deps, project.id, project.name, args.file);
  if ('status' in picked) {
    // A typed path that is not one of this project's indexed files is refused, not looked up on disk.
    if (picked.status === 'not_found' && args.file !== undefined && /[/\\]/.test(args.file)) {
      return { status: 'denied', reason: `${args.file} is not an indexed file of ${project.name}. Delivery Check only reads files Studio has indexed for this project.` };
    }
    return picked;
  }
  // The producer is waiting on this answer, so it goes ahead of background bounce analysis.
  const analyze = deps.analyze ?? ((filePath: string): Promise<MixAnalysis | MixAnalysisFailure> => analyzeMixFileOffThread(filePath, { priority: 'user' }));
  const measured = await measureRow({ analyze }, picked.file);
  if ('status' in measured) {
    return measured.status === 'unsupported' && !/\.(wav|wave|aiff?|aifc)$/i.test(picked.file.file_name)
      ? { status: 'unsupported', reason: `${picked.file.file_name} is not WAV or AIFF. Common delivery guidance asks for an uncompressed WAV or AIFF master; bounce one and check that file.` }
      : measured;
  }
  const { analysis } = measured;
  const checks = runDeliveryChecks(analysis, preset);
  const presetInfo = PRESETS[preset];
  const aliasNote = args.preset !== undefined && /label/i.test(args.preset) ? ' (label uses the distribution checks)' : '';
  const summary = [picked.why, `Checked for ${presetInfo.name}${aliasNote}.`, deliveryHeadline(checks), DELIVERY_DISCLAIMER].join(' ');
  const edges = analysis.edges;
  return {
    summary,
    checks,
    preset,
    evidence: [
      picked.evidence,
      `preset | ${preset}: ${presetInfo.description}${aliasNote}`,
      ...checks.map(checkEvidence),
      ...formatEvidence(analysis, picked.file.file_path),
      ...(edges ? [`edges | leading silence ${seconds(edges.leadingSilenceSeconds)}, trailing silence ${seconds(edges.trailingSilenceSeconds)} (below ${edges.silenceThresholdDbfs} dBFS); last ${Math.round(edges.tailWindowSeconds * 1000)} ms peak ${edges.tailPeakDbfs === null ? 'silence' : `${one(edges.tailPeakDbfs)} dBFS`}, RMS ${edges.tailRmsDbfs === null ? 'silence' : `${one(edges.tailRmsDbfs)} dBFS`}`] : []),
    ],
    filePath: picked.file.file_path,
  };
}
