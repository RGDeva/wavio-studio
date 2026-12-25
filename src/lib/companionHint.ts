/**
 * The desktop composer's proactive hint, for the companion (current_hint).
 *
 * Main cannot import the hint code (tsconfig.electron.json has rootDir electron, the same reason
 * remoteIntent.ts answers for the matcher), so main asks this window. The answer is the hint the
 * composer would show for that one project, from the same events and the same deriveHint: no
 * heuristics of its own. The events are kept from startup, whatever page is open (remoteIntent.ts
 * listenForCompanionHint), so the answer does not depend on the composer being mounted.
 *
 * What differs from the composer, on purpose:
 *   - Only the asked project's events are read, so a burst in another project never hides its hint.
 *   - No composer quiet state: the companion has its own quiet rules (it asks only while idle).
 *   - The composer's dismissals do apply (hintDismissalStore.ts), so a hint dismissed or answered on
 *     the desktop is not offered on the companion either. Each holds for the event it was made for
 *     and older ones: a later event reusing the composer id is a new hint here, as the companion's
 *     own ids already treat it, while the composer keeps its rule of never repeating that id.
 *   - The companion can dismiss on the desktop too (dismiss_hint): main names the composer id and
 *     event time it issued, and answerDismissHint records it in the same store, marked as made from
 *     the companion, if that hint is live. The composer reads those per event as well, so a later
 *     event with the same id (a re-bounce that now clips, the next digest) is offered on the desktop.
 *   - The companion's dismissals are opaque hashes this window cannot read, so main asks for the
 *     composer's hints in order instead: the top one, then the one the composer would show once that
 *     one is dismissed, and so on (`depth` of them). Main hashes each and returns the first the
 *     companion has not dismissed, which is exactly what deriveHint gives with those dismissed.
 *   - A note hint's "Play 1:12?" depends on the published version the composer adds when the exact
 *     command is sent. The companion cannot add it, so that hint goes out with no command rather
 *     than one that could play a different version.
 * Main treats the answer as untrusted: it checks the shape, keeps paths out, hashes the id and
 * re-routes the command through the matcher before anything reaches the companion.
 */
import { matchAgentIntent } from './agentIntent';
import { knownProjectNames } from './knownProjectNames';
import { desktopHides, dismissHint, hintDismissalOrigins, hintDismissals, type DismissalOrigin } from './hintDismissalStore';
import {
  EXPIRE_MS, FOLLOWUP_INSIGHT_TYPE, NOTE_INSIGHT_TYPE, RETURN_DIGEST_TYPE, SAMPLE_INSIGHT_TYPE, STEM_INSIGHT_TYPE, TAKE_INSIGHT_TYPE,
  deriveTimedHint, type HintEvent,
} from './proactiveHints';

/**
 * One hint as this window answers main. `command` is null when the hint offers none the companion can send. `at` is
 * when the event it came from arrived (main hashes it into the companion's id, so a later event that reuses the
 * composer id is a new hint) and `expiresAt` when the composer stops offering it (proactiveHints.ts EXPIRE_MS).
 */
export type CompanionHint = {
  id: string; event: string; projectId: string; text: string; command: string | null; reason: string; at: number; expiresAt: number;
};

/** The most hints main may ask for in one request: one more than the dismissals it accepts (currentHint.ts DISMISSED_MAX). */
export const COMPANION_HINT_DEPTH_MAX = 21;

/**
 * The event each hint id comes from. candidateFor builds every id with one of these prefixes and nothing else,
 * so an id with any other prefix is not one of its hints and is not sent.
 */
const EVENT_BY_ID_PREFIX: Readonly<Record<string, string>> = {
  bounce: 'bounce_detected',
  stems: STEM_INSIGHT_TYPE,
  samples: SAMPLE_INSIGHT_TYPE,
  takes: TAKE_INSIGHT_TYPE,
  notes: NOTE_INSIGHT_TYPE,
  digest: RETURN_DIGEST_TYPE,
  followup: FOLLOWUP_INSIGHT_TYPE,
  version: 'version_created',
  missing: 'project_changed',
};

export function hintEventType(id: string): string | null {
  const prefix = id.split(':', 1)[0];
  return Object.prototype.hasOwnProperty.call(EVENT_BY_ID_PREFIX, prefix) ? EVENT_BY_ID_PREFIX[prefix] : null;
}

const NOT_QUIET = { busy: false, approvalPending: false, choicePending: false, inputHasText: false } as const;

/**
 * The composer's hints for one project right now, in the order it would show them: the top hint, then the one it
 * would show with that one dismissed, and so on, up to `depth`. Empty when it would show none.
 */
export function deriveCompanionHints(events: HintEvent[], project: { id: string; project_name: string }, now: number,
  hasRoute: (command: string) => boolean, depth = 1, dismissedAt: ReadonlyMap<string, number> = new Map()): CompanionHint[] {
  const scoped = events.filter(event => event.projectId === project.id);
  const dismissed = new Set<string>();
  const hints: CompanionHint[] = [];
  while (hints.length < Math.min(depth, COMPANION_HINT_DEPTH_MAX)) {
    const timed = deriveTimedHint(scoped, { now, projects: [project], dismissed, dismissedAt, quiet: NOT_QUIET, hasRoute });
    if (!timed || timed.hint.projectId !== project.id || dismissed.has(timed.hint.id)) break;
    const { hint, at } = timed;
    const event = hintEventType(hint.id);
    if (!event) break;
    hints.push({ id: hint.id, event, projectId: project.id, text: hint.text, command: hint.section ? null : hint.command, reason: hint.reason,
      at, expiresAt: at + EXPIRE_MS });
    dismissed.add(hint.id);
  }
  return hints;
}

/** The composer's top hint for one project right now, or null when it would show none. */
export function deriveCompanionHint(events: HintEvent[], project: { id: string; project_name: string }, now: number,
  hasRoute: (command: string) => boolean): CompanionHint | null {
  return deriveCompanionHints(events, project, now, hasRoute, 1)[0] ?? null;
}

const composerRoutes = (command: string) => { const intent = matchAgentIntent(command, false, new Date(), knownProjectNames()); return !!intent && 'tool' in intent; };

/** The window's answer to main's request: the hints for the project main named, read with the composer's matcher. */
export function answerCompanionHint(events: HintEvent[], request: { projectId?: unknown; projectName?: unknown; depth?: unknown } | null, now: number) {
  if (!request || typeof request.projectId !== 'string' || !request.projectId || typeof request.projectName !== 'string') return null;
  const depth = Number.isInteger(request.depth) && (request.depth as number) >= 1 ? request.depth as number : 1;
  const project = { id: request.projectId, project_name: request.projectName };
  const hints = deriveCompanionHints(events, project, now, composerRoutes, depth, hintDismissals());
  // With none left, say whether that is because they were dismissed, and where, so the companion's "no hint" does not
  // read as if Studio had seen nothing, and does not credit the desktop with a dismissal made in the companion.
  const dismissedBy = hints.length ? null : dismissalSurface(deriveCompanionHints(events, project, now, composerRoutes, COMPANION_HINT_DEPTH_MAX));
  return { hints, ...(dismissedBy ? { dismissedBy } : {}) };
}

/**
 * Where the hints Studio has (read with no dismissals) were dismissed: `desktop` (dismissed or answered in the
 * composer), `companion` (dismiss_hint) or `both`. Null when none of them was dismissed in this store.
 */
export function dismissalSurface(hints: Pick<CompanionHint, 'id' | 'at'>[],
  origins: (id: string, at: number) => DismissalOrigin[] = hintDismissalOrigins): 'desktop' | 'companion' | 'both' | null {
  const seen = new Set(hints.flatMap(hint => origins(hint.id, hint.at)));
  if (!seen.size) return null;
  return seen.size > 1 ? 'both' : [...seen][0];
}

/**
 * What the window did with main's dismiss_hint request: `dismissed` (recorded now, the composer stops showing it),
 * `already` (the composer already hides it: dismissed or answered on the desktop, or dismissed from the companion
 * before; `by` says which; nothing changed) or `gone` (no such hint is offered right now: it expired, or its events
 * were cleared by a restart or an account switch; nothing changed).
 */
export type DismissOutcome = 'dismissed' | 'already' | 'gone';

/**
 * The window's answer to main's dismiss_hint request. Main sends the composer id and event time of a hint it issued
 * to the companion; the window records it, as a companion dismissal (per event), only when that exact hint is still
 * one the composer offers for the project (any of its hints in order, not only the top one), so a stale id never adds
 * a dismissal. Null for a malformed request.
 */
export function answerDismissHint(events: HintEvent[], request: { projectId?: unknown; projectName?: unknown; composerId?: unknown; at?: unknown } | null,
  now: number, record: typeof dismissHint = dismissHint, dismissedAt: () => ReadonlyMap<string, number> = hintDismissals,
  hiddenOnDesktop: (id: string, at: number) => DismissalOrigin | null = desktopHides): { outcome: DismissOutcome; by?: DismissalOrigin } | null {
  if (!request || typeof request.projectId !== 'string' || !request.projectId || typeof request.projectName !== 'string'
    || typeof request.composerId !== 'string' || !request.composerId || typeof request.at !== 'number' || !Number.isSafeInteger(request.at)) return null;
  const { composerId, at, projectName } = request;
  // The desktop already hides it (an earlier desktop dismissal of that id this run hides every later event too; one saved
  // before a restart hides only its own event): nothing visible would change there, so it is not reported as dismissed now.
  const by = hiddenOnDesktop(composerId, at);
  if (by) return { outcome: 'already', by };
  const live = deriveCompanionHints(events, { id: request.projectId, project_name: projectName }, now, composerRoutes,
    COMPANION_HINT_DEPTH_MAX, dismissedAt()).find(hint => hint.id === composerId && hint.at === at);
  if (!live) return { outcome: 'gone' };
  return record(composerId, at, 'companion', { projectName, text: live.text }, now) ? { outcome: 'dismissed' } : { outcome: 'already', by: 'companion' };
}
