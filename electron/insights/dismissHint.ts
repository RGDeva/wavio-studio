/**
 * dismiss_hint: the companion dismisses a Studio hint, and the desktop composer stops showing it too.
 *
 * Changes only the composer's in-memory dismissal set in Studio's window (src/lib/hintDismissalStore.ts): no file,
 * no network, nothing another person can see, gone after a restart or an account switch. That is the same state the
 * composer's own x button changes with one click, so there is no preview or approval token: the companion's x click
 * is the producer's explicit choice, and the change is local, reversible UI state (docs/ACTIONS_CONTRACT.md).
 *
 * The companion only knows the opaque `hint_` id current_hint gave it, which hashes the composer id (it can hold a
 * render's path) so that never leaves Studio. Main keeps what it issued (IssuedHints): id to the project, the
 * composer id and the event time, for as long as the hint is offered and for this Studio session only. The window
 * then records the dismissal only when that exact hint is still one the composer offers (companionHint.ts
 * answerDismissHint), so an expired or unknown id changes nothing and says so.
 */
import { HINT_ID_PATTERN } from './hintDismissals';

const HINT_ID = new RegExp(HINT_ID_PATTERN);
/** current_hint returns one hint per call and the companion asks about once a minute; this covers far more than ten minutes. */
export const ISSUED_HINTS_MAX = 200;

export type IssuedHint = { session: string; projectId: string; projectName: string; composerId: string; at: number; expiresAt: number };

/** What current_hint issued to the companion, by id. Main-process memory only; nothing is written. */
export function createIssuedHints(now: () => number) {
  const issued = new Map<string, IssuedHint>();
  const prune = () => {
    for (const [id, hint] of issued) if (hint.expiresAt <= now()) issued.delete(id);
  };
  return {
    remember(id: string, hint: IssuedHint) {
      if (!HINT_ID.test(id)) return;
      prune();
      issued.delete(id);
      issued.set(id, hint);
      while (issued.size > ISSUED_HINTS_MAX) issued.delete(issued.keys().next().value as string);
    },
    /** The hint behind `id`, only for this session and project and while it is still offered. */
    lookup(id: string, session: string, projectId: string): IssuedHint | null {
      prune();
      const hint = issued.get(id);
      return hint && hint.session === session && hint.projectId === projectId ? hint : null;
    },
    get size() { return issued.size; },
  };
}
export type IssuedHints = ReturnType<typeof createIssuedHints>;

export type DismissOutcome = 'dismissed' | 'already_dismissed' | 'nothing_to_dismiss';
export type DismissAnswer = { summary: string; evidence: string[]; dismissal: { id: string; outcome: DismissOutcome } };
export type DismissFailure = { status: 'unavailable'; reason: string };

export type DismissHintDeps = {
  issued: IssuedHints;
  session: string;
  /** The window records the dismissal (remoteIntentBridge createRendererHintDismisser). Rejects with no window or no answer. */
  dismiss?: (request: { projectId: string; projectName: string; composerId: string; at: number }) => Promise<unknown>;
  /** False once the Studio session changed while this ran. */
  current: () => boolean;
};

const NOTHING_CHANGED = 'Nothing changed in Studio.';

export async function dismissStudioHint(deps: DismissHintDeps, input: { projectId: string; projectName: string; hintId: string }): Promise<DismissAnswer | DismissFailure> {
  const { hintId, projectId, projectName } = input;
  const nothing = (why: string): DismissAnswer => ({
    summary: `Nothing to dismiss in Studio: ${why}`,
    evidence: [NOTHING_CHANGED],
    dismissal: { id: hintId, outcome: 'nothing_to_dismiss' },
  });
  const issued = HINT_ID.test(hintId) ? deps.issued.lookup(hintId, deps.session, projectId) : null;
  if (!issued) return nothing(`it has no current hint for ${projectName} with that id. It may have expired, or Studio restarted.`);
  if (!deps.dismiss) return { status: 'unavailable', reason: 'Studio’s hints are unavailable.' };
  let answer: unknown;
  try {
    answer = await deps.dismiss({ projectId, projectName: issued.projectName, composerId: issued.composerId, at: issued.at });
  } catch {
    return { status: 'unavailable', reason: 'Studio’s hints live in its window, and the window did not answer in time, so Wavi cannot say whether Studio recorded the dismissal.' };
  }
  if (!deps.current()) return { status: 'unavailable', reason: 'The Studio session changed.' };
  const outcome = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>).outcome : undefined;
  if (outcome === 'dismissed') {
    return {
      summary: `Dismissed in Studio too: Wavi Studio won’t show this hint for ${projectName} again.`,
      evidence: ['Changed only which hints Studio’s window shows, in its memory. No file was written and nothing was sent.'],
      dismissal: { id: hintId, outcome: 'dismissed' },
    };
  }
  if (outcome === 'already') {
    return { summary: `Already dismissed in Studio: this hint for ${projectName} was dismissed or answered there before.`,
      evidence: [NOTHING_CHANGED], dismissal: { id: hintId, outcome: 'already_dismissed' } };
  }
  if (outcome === 'gone') return nothing(`Studio no longer offers this hint for ${projectName}. It may have expired.`);
  return { status: 'unavailable', reason: 'Studio’s window did not confirm the dismissal, so Wavi cannot say whether Studio recorded it.' };
}

