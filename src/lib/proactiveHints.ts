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
  insight?: BounceMeasurement & { fileName: string; measuredAt?: string };
  // Only on 'stem_insight': what Stem Check found in a stem export folder once it went quiet.
  stems?: StemMeasurement;
  receivedAt: number;
};

/** The headline numbers the main process measured for one render. Never estimated. */
export type BounceMeasurement = { integratedLufs: number; truePeakDbtp: number; clipRuns: number };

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

export type ProactiveHint = {
  id: string;
  // Null when the event's project is not one the composer knows. The hint then names the file only.
  projectId: string | null;
  text: string;
  command: string;
  reason: string;
};

export type HintQuiet = { busy: boolean; approvalPending: boolean; choicePending: boolean; inputHasText: boolean };

export const BOUNCE_INSIGHT_TYPE = 'bounce_insight';
export const STEM_INSIGHT_TYPE = 'stem_insight';
export const CHECK_MIX_COMMAND = 'Check the latest mix';
export const MISSING_PLUGINS_COMMAND = 'Which plugins am I missing?';
export const COMPARE_VERSIONS_COMMAND = 'Compare this version with the previous one';
/** "Details?" on a stem hint runs check_stems on exactly that folder. See matchStemCheckIntent. */
export const stemsCommand = (folder: string) => `Check the stems in \u201c${folder}\u201d`;

// Priorities, highest first. Stems 4: the stem hint only exists once Stem Check has finished, so it
// is always a concrete result, and a stem export is the hand-off step that usually follows the final
// bounce, about files that are going to someone else. It ranks above bounce 3 so it is not hidden
// behind a bounce from the same burst; the bounce hint comes back once it is dismissed or answered.
// Then version 2 and missing 1, unchanged.
const PRIORITY = { stems: 4, bounce: 3, version: 2, missing: 1 } as const;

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
 * reads "-1.0 dBTP (over -1 dBTP)".
 */
export function formatBounceMeasurement(measurement: BounceMeasurement): string {
  const peak = one(measurement.truePeakDbtp);
  const signedPeak = Number(peak) > 0 ? `+${peak}` : peak;
  const over = Number(peak) > TRUE_PEAK_CEILING_DBTP ? ` (over ${TRUE_PEAK_CEILING_DBTP} dBTP)` : '';
  const runs = Math.max(0, Math.round(measurement.clipRuns));
  const clipping = runs === 0 ? 'no clipping' : `${runs} clipped ${runs === 1 ? 'run' : 'runs'}`;
  return `${one(measurement.integratedLufs)} LUFS, true peak ${signedPeak} dBTP${over}, ${clipping}`;
}

function parseInsight(raw: Record<string, unknown>): HintEvent['insight'] {
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const { integratedLufs, truePeakDbtp, clipRuns, fileName: name, measuredAt } = raw;
  if (!finite(integratedLufs) || !finite(truePeakDbtp) || !finite(clipRuns) || clipRuns < 0) return undefined;
  if (typeof name !== 'string' || !name) return undefined;
  return { integratedLufs, truePeakDbtp, clipRuns, fileName: name, measuredAt: typeof measuredAt === 'string' ? measuredAt : undefined };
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
  return [...events, event].filter(row => now - row.receivedAt <= EXPIRE_MS).slice(-MAX_EVENTS);
}

/**
 * The newest burst: walk back from the latest event while the gaps stay short.
 * Insights are annotations on an earlier event, not news of their own: one landing
 * 10 s after the bounce must neither start a new burst (hiding the bounce hint) nor
 * restart the settle wait.
 */
function latestBurst(events: HintEvent[]): HintEvent[] {
  const sorted = events.filter(event => event.type !== BOUNCE_INSIGHT_TYPE).sort((a, b) => a.receivedAt - b.receivedAt);
  const burst: HintEvent[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (burst.length && burst[0].receivedAt - sorted[i].receivedAt > BURST_GAP_MS) break;
    burst.unshift(sorted[i]);
  }
  return burst;
}

type Candidate = { priority: number; at: number; hint: ProactiveHint };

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
    // Same id either way, so a dismissal or an answer covers the plain and the measured wording alike.
    return { priority: PRIORITY.bounce, at: event.receivedAt, hint: {
      id: `bounce:${event.filePath}`,
      projectId: known,
      text: insight ? `${lead}, ${formatBounceMeasurement(insight)}. Details?` : `${lead}. Check it?`,
      command: CHECK_MIX_COMMAND,
      reason: insight ? `${reason} Measured on this computer after the render finished.` : reason,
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
  quiet: HintQuiet;
  // Whether the composer can route a command; a hint whose command would not be understood is never offered.
  hasRoute: (command: string) => boolean;
};

/** At most one hint from the latest burst of events, or null while quiet, settling, expired or dismissed. */
export function deriveHint(events: HintEvent[], options: DeriveOptions): ProactiveHint | null {
  const { now, quiet } = options;
  if (quiet.busy || quiet.approvalPending || quiet.choicePending || quiet.inputHasText) return null;
  const burst = latestBurst(events);
  if (!burst.length) return null;
  const last = burst[burst.length - 1].receivedAt;
  if (now - last < SETTLE_MS) return null;
  const names = new Map(options.projects.map(row => [row.id, row.project_name]));
  const insights = events.filter(event => event.type === BOUNCE_INSIGHT_TYPE && event.insight);
  const candidates = burst
    .filter(event => now - event.receivedAt <= EXPIRE_MS)
    .map(event => candidateFor(event, names, options.hasRoute, insights))
    .filter((row): row is Candidate => !!row && !options.dismissed.has(row.hint.id))
    .sort((a, b) => b.priority - a.priority || b.at - a.at);
  return candidates[0]?.hint ?? null;
}

/** When the derived hint can next change on its own (settling ends or a hint expires), so the composer can re-check. */
export function nextReviewAt(events: HintEvent[], now: number): number | null {
  const times = events.filter(event => event.type !== BOUNCE_INSIGHT_TYPE).flatMap(event => [event.receivedAt + SETTLE_MS, event.receivedAt + EXPIRE_MS + 1]).filter(at => at > now);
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
