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
 *   - No composer state: the companion has its own quiet rules (it asks only while idle) and keeps
 *     its own dismissals, so nothing the producer did in the desktop composer is read here.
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
  hasRoute: (command: string) => boolean, depth = 1): CompanionHint[] {
  const scoped = events.filter(event => event.projectId === project.id);
  const dismissed = new Set<string>();
  const hints: CompanionHint[] = [];
  while (hints.length < Math.min(depth, COMPANION_HINT_DEPTH_MAX)) {
    const timed = deriveTimedHint(scoped, { now, projects: [project], dismissed, quiet: NOT_QUIET, hasRoute });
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

const composerRoutes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };

/** The window's answer to main's request: the hints for the project main named, read with the composer's matcher. */
export function answerCompanionHint(events: HintEvent[], request: { projectId?: unknown; projectName?: unknown; depth?: unknown } | null, now: number) {
  if (!request || typeof request.projectId !== 'string' || !request.projectId || typeof request.projectName !== 'string') return null;
  const depth = Number.isInteger(request.depth) && (request.depth as number) >= 1 ? request.depth as number : 1;
  return { hints: deriveCompanionHints(events, { id: request.projectId, project_name: request.projectName }, now, composerRoutes, depth) };
}
