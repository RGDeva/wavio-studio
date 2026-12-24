import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REVIEW_POLL_BASE_MS,
  REVIEW_POLL_MAX_MS,
  createReviewNotePollSchedule,
  reviewPollDelay,
  type ReviewPollOutcome,
} from './reviewNotePollSchedule';

type Harness = ReturnType<typeof harness>;

function harness(projects: string[] = ['a']) {
  const calls: Array<{ id: string; at: number }> = [];
  const outcomes = new Map<string, ReviewPollOutcome>();
  const state = { online: true, signedIn: true, hold: null as null | { release: () => void } };
  let inFlight = 0;
  let maxInFlight = 0;
  const schedule = createReviewNotePollSchedule<string>({
    listProjects: async () => projects,
    idOf: id => id,
    isOnline: () => state.online,
    isSignedIn: () => state.signedIn,
    poll: async (id) => {
      calls.push({ id, at: Date.now() });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (state.hold) await new Promise<void>(resolve => { state.hold!.release = resolve; });
        return outcomes.get(id) ?? 'answered';
      } finally { inFlight--; }
    },
  });
  return { schedule, calls, outcomes, state, maxInFlight: () => maxInFlight, count: (id = 'a') => calls.filter(call => call.id === id).length };
}

/** Runs timers and the promise chains they start. */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Seconds since start at which project `id` was read. */
const times = (h: Harness, start: number, id = 'a') => h.calls.filter(call => call.id === id).map(call => (call.at - start) / 1000);

describe('reviewPollDelay', () => {
  it('doubles from 20 s per failure and stops at 5 min', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(reviewPollDelay)).toEqual([20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000, 300_000]);
    expect(REVIEW_POLL_MAX_MS).toBe(300_000);
  });
});

describe('createReviewNotePollSchedule', () => {
  let start = 0;
  beforeEach(() => { vi.useFakeTimers(); start = Date.now(); });
  afterEach(() => { vi.useRealTimers(); });

  it('reads every project at start and then every 20 s while answers are good', async () => {
    const h = harness(['a', 'b']);
    h.schedule.start();
    await advance(0);
    await advance(REVIEW_POLL_BASE_MS * 3);
    expect(times(h, start, 'a')).toEqual([0, 20, 40, 60]);
    expect(times(h, start, 'b')).toEqual([0, 20, 40, 60]);
    h.schedule.stop();
  });

  it('backs a failing project off 40, 80, 160 s, then caps at 5 min, without slowing healthy projects', async () => {
    const h = harness(['a', 'b']);
    h.outcomes.set('a', 'failed');
    h.schedule.start();
    await advance(0);
    await advance(20 * 60_000);
    const gaps = times(h, start, 'a').map((t, i, all) => (i ? t - all[i - 1] : t));
    expect(gaps.slice(0, 7)).toEqual([0, 40, 80, 160, 300, 300, 300]);
    expect(h.schedule.delayOf('a')).toBe(REVIEW_POLL_MAX_MS);
    // b kept its 20 s beat the whole time.
    expect(h.count('b')).toBe(20 * 3 + 1);
    h.schedule.stop();
  });

  it('a thrown read counts as a failure', async () => {
    const h = harness(['a']);
    const schedule = createReviewNotePollSchedule<string>({
      listProjects: async () => ['a'],
      idOf: id => id,
      isOnline: () => true,
      isSignedIn: () => true,
      poll: async (id) => { h.calls.push({ id, at: Date.now() }); throw new Error('network'); },
    });
    schedule.start();
    await advance(0);
    await advance(REVIEW_POLL_BASE_MS * 3);
    expect(times(h, start)).toEqual([0, 40]);
    schedule.stop();
  });

  it('goes back to 20 s on the first good answer', async () => {
    const h = harness(['a']);
    h.outcomes.set('a', 'failed');
    h.schedule.start();
    await advance(0);
    await advance(140_000); // reads at 0, 40, 120: two failures, next at 280
    expect(times(h, start)).toEqual([0, 40, 120]);
    h.outcomes.set('a', 'answered');
    await advance(160_000); // read at 280 answers
    expect(h.schedule.delayOf('a')).toBe(REVIEW_POLL_BASE_MS);
    await advance(60_000);
    expect(times(h, start)).toEqual([0, 40, 120, 280, 300, 320, 340, 360]);
    h.schedule.stop();
  });

  it('ignored answers neither grow nor reset the wait', async () => {
    const h = harness(['a']);
    h.outcomes.set('a', 'failed');
    h.schedule.start();
    await advance(0);
    expect(h.schedule.delayOf('a')).toBe(40_000);
    h.outcomes.set('a', 'ignored');
    await advance(40_000);
    expect(h.count()).toBe(2);
    expect(h.schedule.delayOf('a')).toBe(40_000);
    h.schedule.stop();
  });

  it('focus refreshes a healthy project at once when its last read is 20 s old', async () => {
    const h = harness(['a']);
    h.schedule.start();
    await advance(0);
    // The timer finds the window offline for a while (as after the computer sleeps).
    h.state.online = false;
    await advance(REVIEW_POLL_BASE_MS * 2 + 5_000);
    h.state.online = true;
    h.schedule.focus();
    await advance(0);
    expect(times(h, start)).toEqual([0, 45]);
    h.schedule.stop();
  });

  it('never reads a project twice within 20 s, however often the window gets focus', async () => {
    const h = harness(['a', 'b']);
    h.schedule.start();
    await advance(0);
    // Ten focus events in two seconds, a little after the first read.
    await advance(1_000);
    for (let i = 0; i < 10; i++) { h.schedule.focus(); await advance(200); }
    expect(h.count('a')).toBe(1);
    expect(h.count('b')).toBe(1);
    // Focus just before the 20 s are up waits for them, then the timer keeps the 20 s beat.
    await advance(15_000); // t = 18 s
    h.schedule.focus();
    await advance(REVIEW_POLL_BASE_MS * 2 + 2_000);
    const gaps = (id: string) => times(h, start, id).map((t, i, all) => (i ? t - all[i - 1] : t));
    expect(gaps('a').every(gap => gap === 0 || gap >= 20)).toBe(true);
    expect(gaps('b').every(gap => gap === 0 || gap >= 20)).toBe(true);
    expect(times(h, start, 'a')).toEqual([0, 20, 40, 60]);
    h.schedule.stop();
  });

  it('focus does not cut a failing project short', async () => {
    const h = harness(['a']);
    h.outcomes.set('a', 'failed');
    h.schedule.start();
    await advance(0);
    await advance(10_000);
    h.schedule.focus();
    await advance(0);
    expect(h.count()).toBe(1);
    h.schedule.stop();
  });

  it('never has two reads in flight for a project, however often focus and the timer fire', async () => {
    const h = harness(['a', 'b']);
    h.state.hold = { release: () => undefined };
    h.schedule.start();
    await advance(0);
    for (let i = 0; i < 5; i++) { h.schedule.focus(); await advance(0); }
    await advance(REVIEW_POLL_BASE_MS * 3); // three ticks while the read hangs
    expect(h.calls.map(call => call.id)).toEqual(['a']);
    h.state.hold.release();
    await advance(0);
    // b was waiting behind a; the held read for b is the only one in flight.
    expect(h.calls.map(call => call.id)).toEqual(['a', 'b']);
    h.state.hold.release();
    h.state.hold = null;
    await advance(0);
    expect(h.maxInFlight()).toBe(1);
    h.schedule.stop();
  });

  it('asks nothing while offline and picks up on the next tick when back online', async () => {
    const h = harness(['a']);
    h.state.online = false;
    h.schedule.start();
    await advance(0);
    await advance(REVIEW_POLL_BASE_MS * 2);
    h.schedule.focus();
    await advance(0);
    expect(h.count()).toBe(0);
    h.state.online = true;
    await advance(REVIEW_POLL_BASE_MS);
    expect(times(h, start)).toEqual([60]);
    h.schedule.stop();
  });

  it('asks nothing while signed out', async () => {
    const h = harness(['a']);
    h.state.signedIn = false;
    h.schedule.start();
    await advance(REVIEW_POLL_BASE_MS * 3);
    h.schedule.focus();
    await advance(0);
    expect(h.count()).toBe(0);
    h.schedule.stop();
  });

  it('stops a pass that is underway when the connection drops', async () => {
    const h = harness(['a', 'b']);
    h.state.hold = { release: () => undefined };
    h.schedule.start();
    await advance(0);
    h.state.online = false;
    h.state.hold.release();
    h.state.hold = null;
    await advance(0);
    expect(h.calls.map(call => call.id)).toEqual(['a']);
    h.schedule.stop();
  });

  it('stop ends the timer', async () => {
    const h = harness(['a']);
    h.schedule.start();
    await advance(0);
    h.schedule.stop();
    await advance(REVIEW_POLL_BASE_MS * 5);
    h.schedule.focus();
    await advance(0);
    expect(h.count()).toBe(1);
  });

  it('reset forgets backoff so the next tick reads again', async () => {
    const h = harness(['a']);
    h.outcomes.set('a', 'failed');
    h.schedule.start();
    await advance(0);
    await advance(40_000);
    expect(h.schedule.delayOf('a')).toBe(80_000);
    h.schedule.reset();
    h.outcomes.set('a', 'answered');
    await advance(REVIEW_POLL_BASE_MS);
    expect(times(h, start)).toEqual([0, 40, 60]);
    h.schedule.stop();
  });

  it('a project that leaves the list loses its backoff', async () => {
    const projects = ['a'];
    const h = harness(projects);
    h.outcomes.set('a', 'failed');
    h.schedule.start();
    await advance(0);
    await advance(40_000); // reads at 0 and 40 fail: next due at 120
    projects.length = 0;
    await advance(REVIEW_POLL_BASE_MS); // tick at 60 drops it
    projects.push('a');
    h.outcomes.set('a', 'answered');
    await advance(REVIEW_POLL_BASE_MS); // tick at 80 reads it as new
    expect(times(h, start)).toEqual([0, 40, 80]);
    h.schedule.stop();
  });
});
