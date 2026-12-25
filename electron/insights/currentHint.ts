/**
 * current_hint: the desktop composer's top proactive hint for one project, for the companion.
 *
 * Read-only and computes nothing of its own. The hint is the one the composer would show for that
 * project (src/lib/companionHint.ts runs the composer's own deriveHint in the window), so it holds
 * only what Studio's background checks measured or read: Bounce Insight, the follow-up hint, Note
 * Insight, the return digest and the rest. This module only checks the window's answer and shapes
 * the receipt:
 *   - The answer is untrusted. Anything that is not exactly a hint for this project, from one of
 *     the composer's hint kinds, is refused as unavailable; nothing is guessed.
 *   - Names only. The hint text is built from file and project names; a text that still looks like
 *     it carries a full path is refused, and a reason that does is left out.
 *   - The id the companion sees is a hash of the composer's id, which can hold a render's path or a
 *     checksum prefix, so neither ever leaves Studio. It stays the same while the hint does, so a
 *     dismissal holds.
 *   - The suggested command must route, through the composer's matcher, to the same tool with the
 *     same fields and this project named, so it runs here whichever project is selected. The
 *     composer's own commands mostly name no project (the composer points its picker instead), so
 *     the project is added with a phrase the matcher already routes; when none routes back to this
 *     project exactly, the hint goes out with no command.
 * Desktop and companion only: the follow-up and the return digest are never sent to the phone, so
 * Studio Remote does not offer it (not in remoteReceiver REMOTE_READ_ONLY_TOOLS) and the executor refuses a remote call.
 */
import { createHash } from 'node:crypto';
import { intentRoutesExactly, type ExactRoute } from '../agentRoute';

/** The events a composer hint comes from (companionHint.ts EVENT_BY_ID_PREFIX). */
export const HINT_EVENTS: ReadonlySet<string> = new Set([
  'bounce_detected', 'stem_insight', 'sample_insight', 'take_insight', 'note_insight', 'return_digest', 'followup_insight',
  'version_created', 'project_changed',
]);

// The composer keeps its lines short; these limits only stop a malformed answer from filling the companion.
const TEXT_MAX = 600;
const REASON_MAX = 1200;
const COMMAND_MAX = 300;
const ID_MAX = 2048;
// The digest check in proactiveHints.ts parseDigest: anything that starts like a full path is not a name.
const LOOKS_LIKE_PATH = /(?:^|[\s(\u201c"'])(?:~?\/|[A-Za-z]:\\)\S/;
const QUOTE_CHAR = /["\u201c\u201d]/;

export type HintFailure = { status: 'unavailable'; reason: string };
export type HintAnswer = {
  summary: string;
  evidence: string[];
  next: string[];
  hint?: { id: string; event: string };
};
export type CurrentHintDeps = {
  /** The window's answer (remoteIntentBridge createRendererHintReader). Rejects when there is no window or no answer. */
  read: () => Promise<unknown>;
  /** The composer's matcher through the window. Without it, no command is offered. */
  matchIntent?: (text: string) => Promise<unknown>;
  /** False once the Studio session changed while this ran. */
  current: () => boolean;
};

/** The id the companion sees: stable for the same project and composer hint, and carrying neither. */
export function companionHintId(projectId: string, composerId: string): string {
  return `hint_${createHash('sha256').update(`${projectId}\u0000${composerId}`).digest('hex').slice(0, 16)}`;
}

/**
 * The same command naming the project, as the phrases the matcher routes with a project (sendReadiness.ts
 * projectScopedCandidate, nextFixes.ts and the follow-up's reply phrase). Null for a tool with no such phrase.
 */
function scopedCommand(command: string, tool: string, fields: Record<string, string>, projectName: string): string | null {
  switch (tool) {
    case 'draft_note_reply': return fields.author ? `Draft a reply to ${fields.author}'s note on ${projectName}` : null;
    case 'next_fixes': return `What should I fix next in ${projectName}?`;
    case 'check_mix': return Object.keys(fields).length ? null : `Check the latest mix in ${projectName}`;
    case 'check_delivery': return `${command.replace(/[.!?]+$/, '')} in ${projectName}`;
    default: return null;
  }
}

/** The routed tool and fields of a matcher answer, or null when it is not one command. */
function routed(answer: unknown): { tool: string; fields: Record<string, string>; project?: unknown; context?: unknown } | null {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const intent = answer as Record<string, unknown>;
  if (typeof intent.tool !== 'string') return null;
  const raw = intent.fields && typeof intent.fields === 'object' && !Array.isArray(intent.fields) ? intent.fields as Record<string, unknown> : {};
  if (!Object.values(raw).every(value => typeof value === 'string')) return null;
  return { tool: intent.tool, fields: raw as Record<string, string>, project: intent.project, context: intent.context };
}

/** The command the companion may send for this hint, naming this project, or null. */
async function companionCommand(command: string, projectName: string, matchIntent: CurrentHintDeps['matchIntent'],
  current: () => boolean): Promise<string | null> {
  if (!matchIntent || !command.trim() || command.length > COMMAND_MAX || /[|\n\r]/.test(command)) return null;
  try {
    const first = routed(await matchIntent(command));
    if (!first || !current()) return null;
    const route: ExactRoute = { tool: first.tool, fields: first.fields, project: { name: projectName } };
    // Already names this project, needing no conversation: offered as it is.
    if (intentRoutesExactly(first, route)) return command;
    // Names another project or needs context (a pronoun): never re-pointed.
    if (first.project !== undefined || first.context !== undefined || QUOTE_CHAR.test(projectName)) return null;
    const scoped = scopedCommand(command, first.tool, first.fields, projectName);
    if (!scoped) return null;
    const answer = await matchIntent(scoped);
    if (!current()) return null;
    return intentRoutesExactly(answer, route) ? scoped : null;
  } catch {
    return null;
  }
}

const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= max;

export async function currentHint(deps: CurrentHintDeps, input: { projectId: string; projectName: string }): Promise<HintAnswer | HintFailure> {
  const { projectId, projectName } = input;
  let answer: unknown;
  try {
    answer = await deps.read();
  } catch {
    return { status: 'unavailable', reason: 'Studio’s hints are read from its window, and the window did not answer. Open Wavi Studio and try again.' };
  }
  if (!deps.current()) return { status: 'unavailable', reason: 'The Studio session changed.' };
  const raw = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer as Record<string, unknown> : null;
  if (!raw || !('hint' in raw)) return { status: 'unavailable', reason: 'Studio’s window did not return a hint.' };
  if (raw.hint === null) {
    return {
      summary: `No hint for ${projectName} right now. Studio offers one when something it measured or read in the last 10 minutes is worth a look (a bounce, a save, new takes or stems, a collaborator’s note).`,
      evidence: [], next: [],
    };
  }
  const hint = raw.hint && typeof raw.hint === 'object' && !Array.isArray(raw.hint) ? raw.hint as Record<string, unknown> : null;
  if (!hint || !text(hint.id, ID_MAX) || typeof hint.event !== 'string' || !HINT_EVENTS.has(hint.event) || hint.projectId !== projectId
    || !text(hint.text, TEXT_MAX) || (hint.command !== null && typeof hint.command !== 'string') || (hint.reason !== undefined && typeof hint.reason !== 'string')) {
    return { status: 'unavailable', reason: 'Studio’s window returned a hint Wavi could not check.' };
  }
  const shown = hint.text.replace(/\s+/gu, ' ').trim();
  if (LOOKS_LIKE_PATH.test(shown)) return { status: 'unavailable', reason: 'Studio’s top hint names a file by its full path, so it is not shown here.' };
  const reason = typeof hint.reason === 'string' ? hint.reason.replace(/\s+/gu, ' ').trim() : '';
  const evidence = reason && reason.length <= REASON_MAX && !LOOKS_LIKE_PATH.test(reason) ? [reason] : [];
  const command = typeof hint.command === 'string' ? await companionCommand(hint.command.trim(), projectName, deps.matchIntent, deps.current) : null;
  if (!deps.current()) return { status: 'unavailable', reason: 'The Studio session changed.' };
  return { summary: shown, evidence, next: command ? [command] : [], hint: { id: companionHintId(projectId, hint.id), event: hint.event } };
}
