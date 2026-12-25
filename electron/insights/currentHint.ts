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
 *     it carries a full path or a file URL is not shown (the receipt says Studio has no hint it can
 *     show, so the companion does not count it as a failure), and a reason that does is left out.
 *     Control, bidi and zero-width characters are removed from the text and reason, and a command
 *     with one is not offered: they could reorder or hide what the chip shows.
 *   - The id the companion sees is a hash of the composer's id, which can hold a render's path or a
 *     checksum prefix, so neither ever leaves Studio, and of the time of the event the hint came
 *     from. It stays the same while the hint does, so a dismissal holds, and a later event that
 *     reuses the composer id (a re-bounce over the same file name, the next return digest) is a new
 *     hint. The receipt also says when the composer stops offering it (expiresAt).
 *   - The companion sends the ids it dismissed (at most 20). The window answers with the composer's
 *     hints in order (the top one, then the one it would show with that one dismissed, ...), and
 *     the first the companion has not dismissed goes out, so a dismissed top hint never hides the
 *     next one (the follow-up after a bounce hint, for one).
 *   - The whole call fits in 7 s, under the companion's 8 s timeout: when the window is slow, the
 *     hint goes out with no command rather than late.
 *   - The suggested command must route, through the composer's matcher, to the same tool with the
 *     same fields and this project named, so it runs here whichever project is selected. The
 *     composer's own commands mostly name no project (the composer points its picker instead), so
 *     the project is added with a phrase the matcher already routes; when none routes back to this
 *     project exactly, the hint goes out with no command.
 * Trust: the window answers the hint and the matcher, so a script running in it could show any text
 * that passes these checks, with a command the same window says routes. That is the trust model
 * onMatchIntent already has for the phone's sentences; the companion re-routes the command through
 * its own matcher and a click only fills its field (docs/continuation/companion-proactive-hint.md).
 * Desktop and companion only: the follow-up and the return digest are never sent to the phone, so
 * Studio Remote does not offer it (not in remoteReceiver REMOTE_READ_ONLY_TOOLS) and the executor refuses a remote call.
 */
import { createHash } from 'node:crypto';
import { intentRoutesExactly, type ExactRoute } from '../agentRoute';
import { DISMISSED_MAX } from './hintDismissals';

export { DISMISSED_MAX, DISMISSED_PATTERN } from './hintDismissals';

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
// Real paths and file URLs, not any slash: a collaborator's note quoting " /verse" is not a path. Refused: a URL with a
// scheme (file://, smb://, http://) or a bare "file:", two path segments from the root (a home folder or
// a mounted drive), anything under "~/", a drive letter ("C:\\", "C:/") and a network share ("\\\\nas\\").
const LOOKS_LIKE_PATH = new RegExp([
  String.raw`\b[A-Za-z][A-Za-z0-9+.-]*:\/\/`,
  String.raw`\bfile:`,
  String.raw`(?:^|[\s(\u201c"'=:])\/[^\s/]+\/\S`,
  String.raw`(?:^|[\s(\u201c"'=:])~\/`,
  String.raw`\b[A-Za-z]:[\\/]`,
  String.raw`\\\\[^\s\\]+\\`,
].join('|'), 'u');
const QUOTE_CHAR = /["\u201c\u201d]/;
// The set sendPackage.ts safeFolderPart removes: control, format (bidi marks, zero-width joiners), private-use,
// unassigned, lone surrogate and default-ignorable characters. Kept here rather than imported, so this module does not
// pull in the send package's file system code.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const HAS_INVISIBLE = new RegExp(INVISIBLE.source, 'u');
const HINT_ID = /^hint_[0-9a-f]{16}$/;
// The composer offers a hint for 10 minutes (proactiveHints.ts EXPIRE_MS); an answer claiming longer is not one of its hints.
const HINT_LIFETIME_MAX_MS = 10 * 60 * 1000;
// The companion waits 8 s for current_hint (WaviStudioBridge.commandTimeout). The window read and the two matcher
// reads can each take 3 s, so the matcher reads stop at 7 s from the start and the hint goes out without a command.
export const CURRENT_HINT_BUDGET_MS = 7000;

export type HintFailure = { status: 'unavailable'; reason: string };
export type HintAnswer = {
  summary: string;
  evidence: string[];
  next: string[];
  hint?: { id: string; event: string; expiresAt: string };
};
export type CurrentHintDeps = {
  /**
   * The window's answer (remoteIntentBridge createRendererHintReader): the composer's first `depth` hints in order.
   * Rejects when there is no window or no answer.
   */
  read: (depth: number) => Promise<unknown>;
  /** The composer's matcher through the window. Without it, no command is offered. */
  matchIntent?: (text: string) => Promise<unknown>;
  /** False once the Studio session changed while this ran. */
  current: () => boolean;
  now?: () => number;
  /** CURRENT_HINT_BUDGET_MS unless a test sets it. */
  budgetMs?: number;
  /**
   * Told the hint that goes out: its companion id, the composer id behind it and its event time, so dismiss_hint can
   * find it again (insights/dismissHint.ts). Kept in main's memory; the composer id never leaves Studio.
   */
  remember?: (id: string, issued: { composerId: string; at: number; expiresAt: number }) => void;
};

/**
 * The id the companion sees: stable for the same project, composer hint and source event, and carrying none of them.
 * `at` is when that event arrived, so a later event that reuses the composer id gets a new id.
 */
export function companionHintId(projectId: string, composerId: string, at: number): string {
  return `hint_${createHash('sha256').update(`${projectId}\u0000${composerId}\u0000${at}`).digest('hex').slice(0, 16)}`;
}

/** The companion's dismissed ids from the `dismissed` argument: comma separated, each "hint_" and 16 hex digits, at most 20. */
export function parseDismissed(value: unknown): Set<string> {
  if (typeof value !== 'string' || !value) return new Set();
  return new Set(value.split(',').filter(id => HINT_ID.test(id)).slice(0, DISMISSED_MAX));
}

/** Spaces for any run of white space, and no control, bidi, zero-width or other invisible characters. */
const visibleText = (value: string) => value.replace(/\s+/gu, ' ').replace(INVISIBLE, '').replace(/\s+/gu, ' ').trim();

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
  if (!matchIntent || !command.trim() || command.length > COMMAND_MAX || /[|\n\r]/.test(command) || HAS_INVISIBLE.test(command)) return null;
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
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** One hint of the window's answer, checked, or null when it is not exactly a composer hint for this project. */
function checkedHint(value: unknown, projectId: string) {
  const hint = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!hint || !text(hint.id, ID_MAX) || typeof hint.event !== 'string' || !HINT_EVENTS.has(hint.event) || hint.projectId !== projectId
    || !text(hint.text, TEXT_MAX) || (hint.command !== null && typeof hint.command !== 'string') || (hint.reason !== undefined && typeof hint.reason !== 'string')
    || !time(hint.at) || !time(hint.expiresAt) || hint.expiresAt <= hint.at || hint.expiresAt - hint.at > HINT_LIFETIME_MAX_MS) return null;
  const shown = visibleText(hint.text);
  if (!shown) return null;
  return { id: hint.id, event: hint.event, text: shown, command: typeof hint.command === 'string' ? hint.command : null,
    reason: typeof hint.reason === 'string' ? visibleText(hint.reason) : '', at: hint.at, expiresAt: hint.expiresAt };
}

/** `promise`, or a rejection once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Out of time.')), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export async function currentHint(deps: CurrentHintDeps, input: { projectId: string; projectName: string; dismissed?: ReadonlySet<string> }): Promise<HintAnswer | HintFailure> {
  const { projectId, projectName } = input;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.budgetMs ?? CURRENT_HINT_BUDGET_MS);
  const dismissed = new Set([...(input.dismissed ?? [])].filter(id => HINT_ID.test(id)).slice(0, DISMISSED_MAX));
  let answer: unknown;
  try {
    answer = await deps.read(dismissed.size + 1);
  } catch {
    return { status: 'unavailable', reason: 'Studio’s hints are read from its window, and the window did not answer. Open Wavi Studio and try again.' };
  }
  if (!deps.current()) return { status: 'unavailable', reason: 'The Studio session changed.' };
  const raw = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer as Record<string, unknown> : null;
  if (!raw || !Array.isArray(raw.hints) || raw.hints.length > dismissed.size + 1) return { status: 'unavailable', reason: 'Studio’s window did not return a hint.' };
  const noHint = (summary: string): HintAnswer => ({ summary, evidence: [], next: [] });
  if (!raw.hints.length) {
    // Where they were dismissed, as the window recorded it, so a dismissal made in the companion is not credited to the desktop.
    if (raw.dismissedBy === 'desktop') return noHint(`No hint for ${projectName} right now: the ones Studio has were dismissed or answered in Wavi Studio.`);
    if (raw.dismissedBy === 'companion') return noHint(`No hint for ${projectName} right now: the ones Studio has were dismissed in the Wavi Agent companion.`);
    if (raw.dismissedBy === 'both') return noHint(`No hint for ${projectName} right now: the ones Studio has were dismissed, in Wavi Studio or the Wavi Agent companion.`);
    return noHint(`No hint for ${projectName} right now. Studio offers one when something it measured or read in the last 10 minutes is worth a look (a bounce, a save, new takes or stems, a collaborator’s note).`);
  }
  for (const value of raw.hints) {
    const hint = checkedHint(value, projectId);
    if (!hint) return { status: 'unavailable', reason: 'Studio’s window returned a hint Wavi could not check.' };
    const id = companionHintId(projectId, hint.id, hint.at);
    if (dismissed.has(id)) continue;
    // Not a failure: Studio answered, and has no hint it can show here. The companion shows nothing and keeps its pace.
    if (LOOKS_LIKE_PATH.test(hint.text)) return noHint(`Studio has a hint for ${projectName}, but it names a file by its full path, so it is not shown here.`);
    const evidence = hint.reason && hint.reason.length <= REASON_MAX && !LOOKS_LIKE_PATH.test(hint.reason) ? [hint.reason] : [];
    const matchIntent = deps.matchIntent;
    // Out of time before a matcher read: it is not asked at all.
    const budgeted = matchIntent ? (phrase: string) => {
      const left = deadline - now();
      return left > 0 ? within(matchIntent(phrase), left) : Promise.reject(new Error('Out of time.'));
    } : undefined;
    const command = hint.command !== null ? await companionCommand(hint.command.trim(), projectName, budgeted, deps.current) : null;
    if (!deps.current()) return { status: 'unavailable', reason: 'The Studio session changed.' };
    deps.remember?.(id, { composerId: hint.id, at: hint.at, expiresAt: hint.expiresAt });
    return { summary: hint.text, evidence, next: command ? [command] : [],
      hint: { id, event: hint.event, expiresAt: new Date(hint.expiresAt).toISOString() } };
  }
  return noHint(`No other hint for ${projectName} right now: you dismissed the ones Studio has.`);
}
