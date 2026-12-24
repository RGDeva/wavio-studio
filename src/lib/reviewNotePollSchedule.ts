/**
 * When the window asks the web for each cloud-linked project's published review notes.
 *
 * The happy path is unchanged from the original banner poll: every project every 20 seconds and
 * again when the window gets focus. What this adds is gentleness when the read fails. A project
 * whose read fails waits twice as long before its next try (20 s, 40 s, 80 s ... at most 5 min) and
 * goes back to 20 s on its first good answer, so a down or slow server is not hit every 20 seconds
 * by every open Studio. Nothing is asked while offline or signed out, and a project never has more
 * than one read in flight, however often focus and the timer fire.
 *
 * Projects are still read one at a time in a pass, as before, so a pass never fans out.
 * Focus refreshes healthy projects at once (that is what focus is for) but does not cut a failing
 * project's wait short, or switching windows would undo the backoff.
 *
 * No project is ever read twice within REVIEW_POLL_BASE_MS, whatever asks: switching windows back
 * and forth does not add reads (Note Insight rides on these answers, so an extra read buys nothing).
 * Focus after a long gap, such as waking the computer, still reads at once. A timer pass that
 * reaches a project a few seconds early waits those seconds instead of skipping a whole tick.
 *
 * Kept free of React and of the IPC bridge so the timing can be tested with fake timers.
 */

export const REVIEW_POLL_BASE_MS = 20_000;
export const REVIEW_POLL_MAX_MS = 5 * 60_000;
// A project read late in one pass is read at about the same point of the next pass, so its due
// time lands a little after the next tick. This slack keeps it on the 20 s beat instead of
// slipping a whole tick.
const DUE_SLACK_MS = REVIEW_POLL_BASE_MS / 4;

/** What one read came to. `ignored` is an answer that no longer matters (session changed): it neither resets nor grows the wait. */
export type ReviewPollOutcome = 'answered' | 'failed' | 'ignored';

export interface ReviewNotePollDeps<P> {
  /** The projects to consider this pass, in order. A failure skips the pass. */
  listProjects: () => Promise<P[]>;
  idOf: (project: P) => string;
  /** One read for one project. A throw counts as `failed`. */
  poll: (project: P) => Promise<ReviewPollOutcome>;
  isOnline: () => boolean;
  isSignedIn: () => boolean;
  now?: () => number;
  setInterval?: (run: () => void, ms: number) => unknown;
  clearInterval?: (timer: unknown) => void;
  /** Waits inside a pass, for the few seconds before a project's 20 s are up. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ReviewNotePollSchedule {
  /** First pass now, then one every REVIEW_POLL_BASE_MS. */
  start: () => void;
  /** The window got focus: refresh healthy projects now. */
  focus: () => void;
  stop: () => void;
  /** Forgets every project's backoff, for account changes. A pass in progress stops at its next read. */
  reset: () => void;
  /** Wait after the project's last read, for tests and diagnostics. */
  delayOf: (projectId: string) => number;
  /** Resolves when the pass in progress (if any) is done, for tests. */
  idle: () => Promise<void>;
}

/** 20 s after a good answer; doubled per failure in a row, capped at 5 min. */
export function reviewPollDelay(failures: number): number {
  if (failures <= 0) return REVIEW_POLL_BASE_MS;
  return Math.min(REVIEW_POLL_MAX_MS, REVIEW_POLL_BASE_MS * 2 ** Math.min(failures, 30));
}

type ProjectState = { failures: number; nextDue: number };

export function createReviewNotePollSchedule<P>(deps: ReviewNotePollDeps<P>): ReviewNotePollSchedule {
  const now = deps.now ?? (() => Date.now());
  const every = deps.setInterval ?? ((run, ms) => setInterval(run, ms));
  const clear = deps.clearInterval ?? (timer => clearInterval(timer as ReturnType<typeof setInterval>));
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const state = new Map<string, ProjectState>();
  // When each project's last read started, whatever its outcome. Kept across reset: the spacing is
  // about the server, which is the same for the next account.
  const lastStarted = new Map<string, number>();
  const inFlight = new Set<string>();
  let timer: unknown = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  let generation = 0;

  function due(id: string, force: boolean): boolean {
    const entry = state.get(id);
    if (!entry) return true;
    if (force && entry.failures === 0) return true;
    return now() + DUE_SLACK_MS >= entry.nextDue;
  }

  async function pass(force: boolean) {
    const current = generation;
    const live = () => !stopped && current === generation && deps.isOnline() && deps.isSignedIn();
    let projects: P[];
    try { projects = await deps.listProjects(); } catch { return; }
    if (!live()) return;
    const listed = new Set(projects.map(deps.idOf));
    // Projects that left the list (unlinked, deleted) take their backoff with them.
    for (const id of state.keys()) if (!listed.has(id)) state.delete(id);
    for (const id of lastStarted.keys()) if (!listed.has(id)) lastStarted.delete(id);
    for (const project of projects) {
      if (!live()) return;
      const id = deps.idOf(project);
      if (inFlight.has(id) || !due(id, force)) continue;
      const last = lastStarted.get(id);
      const early = last === undefined ? 0 : last + REVIEW_POLL_BASE_MS - now();
      if (early > DUE_SLACK_MS) continue;
      if (early > 0) {
        await sleep(early);
        if (!live() || inFlight.has(id)) continue;
      }
      inFlight.add(id);
      lastStarted.set(id, now());
      const startedAt = now();
      let outcome: ReviewPollOutcome;
      try { outcome = await deps.poll(project); } catch { outcome = 'failed'; } finally { inFlight.delete(id); }
      if (current !== generation || outcome === 'ignored') continue;
      const failures = outcome === 'answered' ? 0 : (state.get(id)?.failures ?? 0) + 1;
      state.set(id, { failures, nextDue: startedAt + reviewPollDelay(failures) });
    }
  }

  function run(force: boolean) {
    // One pass at a time: a focus or tick during a pass is dropped, as the banner poll always did.
    if (running || stopped || !deps.isOnline() || !deps.isSignedIn()) return;
    running = pass(force).finally(() => { running = null; });
  }

  return {
    start() {
      if (timer !== null) return;
      stopped = false;
      run(false);
      timer = every(() => run(false), REVIEW_POLL_BASE_MS);
    },
    focus() { run(true); },
    stop() {
      stopped = true;
      if (timer !== null) clear(timer);
      timer = null;
    },
    reset() {
      generation++;
      state.clear();
    },
    delayOf(projectId) { return reviewPollDelay(state.get(projectId)?.failures ?? 0); },
    idle() { return running ?? Promise.resolve(); },
  };
}
