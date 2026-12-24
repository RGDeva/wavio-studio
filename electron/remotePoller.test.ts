import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteApiError, type RemoteSessionRecord } from './remoteReceiver';
import { ACTIVE_INTERVAL_MS, IDLE_INTERVAL_MS, MAX_BACKOFF_MS, RECENT_ACTIVITY_MS, RemotePoller } from './remotePoller';

vi.mock('./db', () => ({ getProjects: vi.fn(), logActivity: vi.fn() }));

const DEVICE = 'desk-1';

function pairing(overrides: Partial<RemoteSessionRecord> = {}): RemoteSessionRecord {
  return {
    id: 'pair', desktop_device_id: DEVICE, desktop_device_name: 'Desk', mobile_device_name: 'Phone',
    scopes: ['assistant:read'], status: 'active', expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    revoked_at: null, last_seen_at: new Date().toISOString(), created_at: new Date().toISOString(), ...overrides,
  };
}

function setup(opts: { sessions?: RemoteSessionRecord[] } = {}) {
  const state = { token: 'tok' as string | null, epoch: 1, sessions: opts.sessions ?? [pairing()] };
  const receiver = {
    desktopDeviceId: DEVICE,
    listSessions: vi.fn(async () => state.sessions),
    pollAndExecute: vi.fn(async () => ({ processed: 0 })),
  };
  const poller = new RemotePoller({
    receiver, getToken: () => state.token, generation: () => state.epoch,
    random: () => 0.5, // no jitter, so intervals are exact
  });
  return { state, receiver, poller };
}

const TEST_NOW = '2026-12-24T12:00:00Z';
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(TEST_NOW)); });
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('RemotePoller start and stop conditions', () => {
  it('does not start when signed out', async () => {
    const { state, receiver, poller } = setup();
    state.token = null;
    poller.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(receiver.listSessions).not.toHaveBeenCalled();
    expect(poller.status().state).toBe('signed_out');
  });

  it('polls through the receiver while an assistant pairing is active', async () => {
    const { receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status().state).toBe('listening');
    expect(poller.status().lastCheckedAt).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(ACTIVE_INTERVAL_MS);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no pairings', []],
    ['a pairing without assistant scope', [pairing({ scopes: ['comments:navigate'] })]],
    ['another desktop', [pairing({ desktop_device_id: 'other' })]],
    // A fixed instant one second before the pinned test clock: this table is built at collection,
    // before beforeEach pins the clock, so Date.now() here would be the real time and could be later.
    ['an expired pairing', [pairing({ expires_at: new Date(Date.parse(TEST_NOW) - 1000).toISOString() })]],
  ])('pauses with %s and never polls commands', async (_label, sessions) => {
    const { receiver, poller } = setup({ sessions: sessions as RemoteSessionRecord[] });
    poller.refresh();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(receiver.listSessions).toHaveBeenCalledTimes(1);
    expect(receiver.pollAndExecute).not.toHaveBeenCalled();
    expect(poller.status()).toMatchObject({ state: 'no_pairing', nextCheckAt: null });
  });

  it('watches a fresh unclaimed pairing and starts once the phone claims it', async () => {
    const { state, receiver, poller } = setup({ sessions: [pairing({ status: 'pending', scopes: [], last_seen_at: null })] });
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(poller.status().state).toBe('waiting_for_phone');
    expect(receiver.pollAndExecute).not.toHaveBeenCalled();
    state.sessions = [pairing()];
    await vi.advanceTimersByTimeAsync(ACTIVE_INTERVAL_MS);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status().state).toBe('listening');
  });

  it('stops when the last pairing is revoked', async () => {
    const { state, receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    state.sessions = [pairing({ status: 'revoked', revoked_at: new Date().toISOString() })];
    poller.refresh(); // what main does after remote:revokeSession
    await vi.advanceTimersByTimeAsync(120_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status().state).toBe('no_pairing');
  });

  it('notices a revoke from the phone side on the next check', async () => {
    const { state, receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    state.sessions = [];
    await vi.advanceTimersByTimeAsync(ACTIVE_INTERVAL_MS * 10);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status().state).toBe('no_pairing');
  });

  it('stops for good on quit', async () => {
    const { receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    poller.quit();
    poller.refresh();
    poller.resume();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status()).toMatchObject({ state: 'stopped', nextCheckAt: null });
  });
});

describe('RemotePoller intervals', () => {
  it('backs off to the idle interval once nothing happened for a few minutes', async () => {
    const { state, receiver, poller } = setup({ sessions: [pairing({ last_seen_at: null })] });
    poller.refresh();
    await vi.advanceTimersByTimeAsync(RECENT_ACTIVITY_MS + ACTIVE_INTERVAL_MS);
    const fast = receiver.pollAndExecute.mock.calls.length;
    expect(fast).toBeGreaterThan(30);
    await vi.advanceTimersByTimeAsync(IDLE_INTERVAL_MS * 4);
    expect(receiver.pollAndExecute.mock.calls.length - fast).toBeLessThanOrEqual(4);
    // The phone shows up again: back to the fast interval.
    state.sessions = [pairing({ last_seen_at: new Date().toISOString() })];
    await vi.advanceTimersByTimeAsync(IDLE_INTERVAL_MS);
    const before = receiver.pollAndExecute.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ACTIVE_INTERVAL_MS * 3);
    expect(receiver.pollAndExecute.mock.calls.length - before).toBe(3);
  });

  it('adds jitter within 20 percent', async () => {
    const state = { sessions: [pairing()] };
    const receiver = { desktopDeviceId: DEVICE, listSessions: vi.fn(async () => state.sessions),
      pollAndExecute: vi.fn(async () => ({ processed: 0 })) };
    const poller = new RemotePoller({ receiver, getToken: () => 'tok', generation: () => 1, random: () => 1 });
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(poller.status().nextCheckAt! - Date.now()).toBe(ACTIVE_INTERVAL_MS * 1.2);
  });
});

describe('RemotePoller overlap', () => {
  it('never starts a check while a slow one is running', async () => {
    const { receiver, poller } = setup();
    let release!: () => void;
    receiver.pollAndExecute.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ processed: 1 }); }));
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    poller.refresh(); // a pairing or sign-in event while the slow check runs
    await vi.advanceTimersByTimeAsync(60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(2);
  });

  it('the manual check waits for the background check instead of overlapping it', async () => {
    const { receiver, poller } = setup();
    let release!: () => void;
    let running = 0, maxRunning = 0;
    receiver.pollAndExecute.mockImplementation(async () => {
      running++; maxRunning = Math.max(maxRunning, running);
      if (receiver.pollAndExecute.mock.calls.length === 1) await new Promise<void>(resolve => { release = resolve; });
      running--;
      return { processed: 2 };
    });
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const manual = poller.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    release();
    await expect(manual).resolves.toEqual({ processed: 2 });
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(2);
    expect(maxRunning).toBe(1);
  });
});

describe('RemotePoller errors', () => {
  it('backs off exponentially on network and 5xx errors, capped at two minutes', async () => {
    const { receiver, poller } = setup();
    receiver.pollAndExecute.mockRejectedValueOnce(new TypeError('fetch failed'));
    for (let i = 0; i < 8; i++) receiver.pollAndExecute.mockRejectedValueOnce(new RemoteApiError('Bad gateway', 502));
    poller.refresh();
    const delays: number[] = [];
    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(i === 0 ? 0 : delays[i - 1]);
      delays.push(poller.status().nextCheckAt! - Date.now());
    }
    expect(delays.slice(0, 5)).toEqual([10_000, 20_000, 40_000, 80_000, MAX_BACKOFF_MS]);
    expect(Math.max(...delays)).toBe(MAX_BACKOFF_MS);
    expect(poller.status()).toMatchObject({ state: 'listening', consecutiveErrors: 9 });
    // Recovery resets the backoff. Ten quiet minutes have passed, so it is the idle interval now.
    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);
    expect(poller.status()).toMatchObject({ consecutiveErrors: 0 });
    expect(poller.status().nextCheckAt! - Date.now()).toBe(IDLE_INTERVAL_MS);
  });

  it('the cap holds even with maximum jitter', async () => {
    const receiver = { desktopDeviceId: DEVICE, listSessions: vi.fn(async () => [pairing()]),
      pollAndExecute: vi.fn(async () => { throw new RemoteApiError('down', 503); }) };
    const poller = new RemotePoller({ receiver, getToken: () => 'tok', generation: () => 1, random: () => 1 });
    poller.refresh();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);
    expect(poller.status().nextCheckAt! - Date.now()).toBeLessThanOrEqual(MAX_BACKOFF_MS);
  });

  it('stops on a 401 and asks to sign in again', async () => {
    const { receiver, poller } = setup();
    receiver.listSessions.mockRejectedValueOnce(new RemoteApiError('INVALID_TOKEN', 401));
    poller.refresh();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(receiver.listSessions).toHaveBeenCalledTimes(1);
    expect(receiver.pollAndExecute).not.toHaveBeenCalled();
    expect(poller.status()).toMatchObject({ state: 'sign_in_again', nextCheckAt: null });
  });

  it('stops on a 401 from the command poll too', async () => {
    const { receiver, poller } = setup();
    receiver.pollAndExecute.mockRejectedValueOnce(new RemoteApiError('INVALID_TOKEN', 401));
    poller.refresh();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status().state).toBe('sign_in_again');
  });
});

describe('RemotePoller power and session changes', () => {
  it('pauses on suspend and checks once right away on resume', async () => {
    const { receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    poller.suspend();
    expect(poller.status()).toMatchObject({ state: 'suspended', nextCheckAt: null });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    poller.refresh(); // no event may restart it while asleep
    await vi.advanceTimersByTimeAsync(60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    poller.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(2);
    expect(poller.status().state).toBe('listening');
    await vi.advanceTimersByTimeAsync(ACTIVE_INTERVAL_MS);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(3);
  });

  it('discards a check that was in flight when the computer went to sleep', async () => {
    const { receiver, poller } = setup();
    let release!: () => void;
    receiver.pollAndExecute.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ processed: 0 }); }));
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    poller.suspend();
    release();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status().state).toBe('suspended');
  });

  it('a generation change cancels the poll', async () => {
    const { state, receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    state.epoch = 2;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status()).toMatchObject({ state: 'signed_out', nextCheckAt: null });
  });

  it('a generation change during a check stops before the next one', async () => {
    const { state, receiver, poller } = setup();
    receiver.listSessions.mockImplementationOnce(async () => { state.epoch = 2; return state.sessions; });
    poller.refresh();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(receiver.pollAndExecute).not.toHaveBeenCalled();
    expect(poller.status().state).toBe('signed_out');
  });

  it('a token change cancels the poll', async () => {
    const { state, receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    state.token = 'someone-else';
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    expect(poller.status().state).toBe('signed_out');
  });

  it('sign out stops it and a new sign-in starts it again', async () => {
    const { state, receiver, poller } = setup();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    state.token = null; state.epoch = 2;
    poller.stop('signed_out'); // what clearDesktopSession does
    await vi.advanceTimersByTimeAsync(60_000);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(1);
    state.token = 'tok2';
    poller.refresh(); // what the sign-in handler does
    await vi.advanceTimersByTimeAsync(0);
    expect(receiver.pollAndExecute).toHaveBeenCalledTimes(2);
    expect(poller.status().state).toBe('listening');
  });
});
