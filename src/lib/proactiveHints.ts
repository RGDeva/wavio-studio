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
  // Present only if the sender knows which version landed. Today's version_created
  // events do not carry it, see versionKey.
  versionId?: string;
  // Evidence of plugins or files that went missing in this save. The watcher does
  // not attach it yet; without it the missing-plugins hint is never offered.
  missingDependencies?: unknown;
  receivedAt: number;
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

export const CHECK_MIX_COMMAND = 'Check the latest mix';
export const MISSING_PLUGINS_COMMAND = 'Which plugins am I missing?';
export const COMPARE_VERSIONS_COMMAND = 'Compare this version with the previous one';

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
  return [...events, event].filter(row => now - row.receivedAt <= EXPIRE_MS).slice(-MAX_EVENTS);
}

/** The newest burst: walk back from the latest event while the gaps stay short. */
function latestBurst(events: HintEvent[]): HintEvent[] {
  const sorted = [...events].sort((a, b) => a.receivedAt - b.receivedAt);
  const burst: HintEvent[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (burst.length && burst[0].receivedAt - sorted[i].receivedAt > BURST_GAP_MS) break;
    burst.unshift(sorted[i]);
  }
  return burst;
}

type Candidate = { priority: number; at: number; hint: ProactiveHint };

function candidateFor(event: HintEvent, names: Map<string, string>, hasRoute: (command: string) => boolean): Candidate | null {
  const known = event.projectId && names.has(event.projectId) ? event.projectId : null;
  const name = known ? names.get(known)! : null;
  if (event.type === 'bounce_detected' && event.filePath && CHECKABLE_ROLES.has(event.role ?? '')) {
    const file = fileName(event.filePath);
    return { priority: 3, at: event.receivedAt, hint: {
      id: `bounce:${event.filePath}`,
      projectId: known,
      text: name ? `New bounce in ${name}: ${file}. Check it?` : `New bounce: ${file}. Check it?`,
      command: CHECK_MIX_COMMAND,
      reason: `Studio saw ${file} land in an export folder${name ? ` for ${name}` : ''}.`,
    } };
  }
  // A version hint needs a real project to compare in, so an unknown project gets none.
  if (event.type === 'version_created' && known && hasRoute(COMPARE_VERSIONS_COMMAND)) {
    return { priority: 2, at: event.receivedAt, hint: {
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
    return { priority: 1, at: event.receivedAt, hint: {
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
  const candidates = burst
    .filter(event => now - event.receivedAt <= EXPIRE_MS)
    .map(event => candidateFor(event, names, options.hasRoute))
    .filter((row): row is Candidate => !!row && !options.dismissed.has(row.hint.id))
    .sort((a, b) => b.priority - a.priority || b.at - a.at);
  return candidates[0]?.hint ?? null;
}

/** When the derived hint can next change on its own (settling ends or a hint expires), so the composer can re-check. */
export function nextReviewAt(events: HintEvent[], now: number): number | null {
  const times = events.flatMap(event => [event.receivedAt + SETTLE_MS, event.receivedAt + EXPIRE_MS + 1]).filter(at => at > now);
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
