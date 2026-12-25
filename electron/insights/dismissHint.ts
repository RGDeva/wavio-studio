/**
 * dismiss_hint: the companion dismisses a Studio hint, and the desktop composer stops showing it too.
 *
 * Changes only the composer's dismissal set in Studio's window (src/lib/hintDismissalStore.ts), which Studio also keeps
 * in one small file on this computer so it survives a restart (insights/hintDismissalFile.ts: salted hashes and times,
 * never a path, name or hint text): no network, nothing another person can see, cleared on sign-out and account
 * switch. It is the same kind of state the composer's own x button changes with one click, so there is no preview or
 * approval token: the companion's x click is the producer's explicit choice, and the change is local UI state
 * (docs/ACTIONS_CONTRACT.md).
 *
 * What it changes on the desktop is narrower than the composer's own x: a companion dismissal is recorded as made from
 * the companion and holds only for the event that hint came from (and older ones). A later event that reuses the
 * composer id (a re-bounce over the same file name that now clips, the next return digest) is a new hint on the desktop
 * too, so a companion click never hides a problem that arrived after it, and the dismissal lapses when that hint
 * expires (10 minutes after its event). The composer shows a quiet line saying a hint was dismissed in the companion.
 *
 * The companion only knows the opaque `hint_` id current_hint gave it, which hashes the composer id (it can hold a
 * render's path) so that never leaves Studio. Main keeps what it issued (IssuedHints): id to the project, the
 * composer id and the event time, for as long as the hint is offered and for this Studio session only (a session is
 * the sign-in generation, so a routine token refresh does not forget them). The window then records the dismissal only
 * when that exact hint is still one the composer offers (companionHint.ts answerDismissHint), so an expired or unknown
 * id changes nothing and says so. At most COMPANION_DISMISSALS_MAX dismissals a project in COMPANION_DISMISSALS_WINDOW_MS
 * reach the desktop; beyond that Studio refuses and says so, so a bridge client cannot silently clear every warning.
 */
import { HINT_ID_PATTERN } from './hintDismissals';

const HINT_ID = new RegExp(HINT_ID_PATTERN);
/** current_hint returns one hint per call and the companion asks about once a minute; this covers far more than ten minutes. */
export const ISSUED_HINTS_MAX = 200;

/**
 * A producer waving off chips one at a time stays well under this; a client looping current_hint and dismiss_hint
 * to clear every desktop warning does not.
 */
export const COMPANION_DISMISSALS_MAX = 6;
export const COMPANION_DISMISSALS_WINDOW_MS = 10 * 60 * 1000;

/**
 * Where the cap's times are kept across a restart (hintDismissalFile.ts, for the signed-in account): read once per
 * session and project, written on every dismissal that counts. Without it the cap is main-process memory only.
 */
export type DismissalCapStore = {
  load: (projectId: string) => number[];
  save: (projectId: string, times: readonly number[]) => void;
};

/**
 * Dismissals the companion made on the desktop, by session and project, in the rolling window. With `saved`, a new
 * session (a restart, which starts a new sign-in generation) starts from the times saved for the project, so quitting
 * and relaunching Studio does not reset the cap. Sign-out and account switches clear what is saved.
 */
export function createDismissalLimit(now: () => number, saved?: DismissalCapStore) {
  const recent = new Map<string, number[]>();
  const seeded = new Set<string>();
  const live = (key: string) => {
    const times = (recent.get(key) ?? []).filter(at => at > now() - COMPANION_DISMISSALS_WINDOW_MS);
    if (times.length) recent.set(key, times); else recent.delete(key);
    return times;
  };
  const seed = (key: string, projectId: string) => {
    if (!saved || seeded.has(key)) return;
    seeded.add(key);
    let times: number[] = [];
    try { times = saved.load(projectId).filter(at => typeof at === 'number' && Number.isFinite(at)); } catch { times = []; }
    if (times.length) recent.set(key, [...new Set([...times, ...(recent.get(key) ?? [])])].sort((a, b) => a - b));
    // Only keys seen this run, and a run has few sessions; a key read again merges the same times, never doubles them.
    if (seeded.size > 1000) seeded.delete(seeded.values().next().value as string);
  };
  return {
    allowed: (session: string, projectId: string) => {
      const key = `${session}\u0000${projectId}`;
      seed(key, projectId);
      return live(key).length < COMPANION_DISMISSALS_MAX;
    },
    record(session: string, projectId: string) {
      const key = `${session}\u0000${projectId}`;
      seed(key, projectId);
      const times = [...live(key), now()];
      recent.set(key, times);
      try { saved?.save(projectId, times); } catch { /* the cap still holds in memory */ }
      // Sessions and projects that went quiet are dropped, so this never grows past the live ones.
      for (const other of [...recent.keys()]) live(other);
    },
  };
}
export type DismissalLimit = ReturnType<typeof createDismissalLimit>;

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
export type DismissFailure = { status: 'unavailable' | 'denied'; reason: string };

export type DismissHintDeps = {
  issued: IssuedHints;
  /** The Studio session the hints were issued in (the sign-in generation, not the access token). */
  session: string;
  /** How many companion dismissals already reached the desktop. Without it, none are limited. */
  limit?: DismissalLimit;
  /** The window records the dismissal (remoteIntentBridge createRendererHintDismisser). Rejects with no window or no answer. */
  dismiss?: (request: { projectId: string; projectName: string; composerId: string; at: number }) => Promise<unknown>;
  /** False once the Studio session changed while this ran. */
  current: () => boolean;
};

const NOTHING_CHANGED = 'Nothing changed in Studio.';

export async function dismissStudioHint(deps: DismissHintDeps, input: { projectId: string; projectName: string; hintId: string }): Promise<DismissAnswer | DismissFailure> {
  const { hintId, projectId, projectName } = input;
  // The bridge schema already refuses any other id; a direct caller gets a refusal, and the id is never echoed.
  if (typeof hintId !== 'string' || !HINT_ID.test(hintId)) return { status: 'denied', reason: 'That is not a hint id Studio gave out.' };
  const nothing = (why: string): DismissAnswer => ({
    summary: `Nothing to dismiss in Studio: ${why}`,
    evidence: [NOTHING_CHANGED],
    dismissal: { id: hintId, outcome: 'nothing_to_dismiss' },
  });
  const issued = deps.issued.lookup(hintId, deps.session, projectId);
  if (!issued) return nothing(`it has no current hint for ${projectName} with that id. It may have expired, or Studio restarted or switched accounts.`);
  if (!deps.dismiss) return { status: 'unavailable', reason: 'Studio’s hints are unavailable.' };
  if (deps.limit && !deps.limit.allowed(deps.session, projectId)) {
    return { status: 'denied', reason: `Studio already took ${COMPANION_DISMISSALS_MAX} dismissals for ${projectName} from the companion in the last ${COMPANION_DISMISSALS_WINDOW_MS / 60_000} minutes, so this hint still shows in Wavi Studio. Nothing changed in Studio; dismiss it there if you want it gone on the desktop too.` };
  }
  let answer: unknown;
  try {
    answer = await deps.dismiss({ projectId, projectName: issued.projectName, composerId: issued.composerId, at: issued.at });
  } catch {
    return { status: 'unavailable', reason: 'Studio’s hints live in its window, and the window did not answer in time, so Wavi cannot say whether Studio recorded the dismissal.' };
  }
  if (!deps.current()) return { status: 'unavailable', reason: 'The Studio session changed.' };
  const reply = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer as Record<string, unknown> : {};
  if (reply.outcome === 'dismissed') {
    deps.limit?.record(deps.session, projectId);
    return {
      summary: `Dismissed in Studio too: Wavi Studio won’t show this hint for ${projectName} again. A newer bounce of the same file or the next digest still shows there.`,
      evidence: ['Changed only which hints Studio shows, kept on this computer until this hint would have expired. Nothing was sent.'],
      dismissal: { id: hintId, outcome: 'dismissed' },
    };
  }
  if (reply.outcome === 'already') {
    // The window says which surface hid it before, so the receipt does not credit the desktop with a companion click.
    const summary = reply.by === 'companion'
      ? `Already dismissed in Studio: this hint for ${projectName} was dismissed from the Wavi Agent companion before.`
      : `Already dismissed in Studio: Wavi Studio already hides this hint for ${projectName}, because it was dismissed or answered there before.`;
    return { summary, evidence: [NOTHING_CHANGED], dismissal: { id: hintId, outcome: 'already_dismissed' } };
  }
  if (reply.outcome === 'gone') return nothing(`Studio no longer offers this hint for ${projectName}. It may have expired.`);
  return { status: 'unavailable', reason: 'Studio’s window did not confirm the dismissal, so Wavi cannot say whether Studio recorded it.' };
}
