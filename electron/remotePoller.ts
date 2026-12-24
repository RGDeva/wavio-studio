import { ASSISTANT_READ_SCOPE, type RemoteSessionRecord } from './remoteReceiver';

/**
 * Background pickup of phone commands while Studio is paired.
 *
 * Every check goes through StudioRemoteReceiver.pollAndExecute, the same path as the manual
 * "Check pending commands" button, so pairing re-validation, the read-only allowlist and the
 * token and generation checks all still run per command. This class only decides when to call
 * it, and reports honestly whether it is listening or why it is paused.
 */

export type RemotePollState =
  | 'listening'
  | 'waiting_for_phone'
  | 'no_pairing'
  | 'sign_in_again'
  | 'signed_out'
  | 'suspended'
  | 'stopped';

export interface RemotePollStatus {
  state: RemotePollState;
  /** Epoch ms of the last check that reached the backend and finished, or null. */
  lastCheckedAt: number | null;
  /** Epoch ms of the next scheduled check, or null when nothing is scheduled. */
  nextCheckAt: number | null;
  /** Failed checks in a row. Zero after any success. */
  consecutiveErrors: number;
}

export interface RemotePollerDeps {
  receiver: {
    readonly desktopDeviceId: string;
    listSessions(): Promise<RemoteSessionRecord[]>;
    pollAndExecute(): Promise<{ processed: number }>;
  };
  getToken: () => string | null;
  generation: () => number;
  onStatus?: (status: RemotePollStatus) => void;
  now?: () => number;
  random?: () => number;
}

export const ACTIVE_INTERVAL_MS = 5_000;
export const IDLE_INTERVAL_MS = 30_000;
/** A pairing seen, a command run, or a (re)start within this window keeps the fast interval. */
export const RECENT_ACTIVITY_MS = 3 * 60_000;
export const MAX_BACKOFF_MS = 2 * 60_000;
/** How long a freshly created, still unclaimed pairing is watched for the phone to claim it. */
export const PAIRING_WATCH_MS = 10 * 60_000;
const JITTER = 0.2;

const statusOf = (error: unknown) =>
  typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : null;

export class RemotePoller {
  private state: RemotePollState = 'stopped';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextCheckAt: number | null = null;
  private lastCheckedAt: number | null = null;
  private lastActivityAt = 0;
  private consecutiveErrors = 0;
  /** Bumped by every start, stop and suspend, so a check that was already in flight is discarded. */
  private runId = 0;
  private bound: { token: string; epoch: number } | null = null;
  private inFlight: Promise<unknown> | null = null;
  private rerun = false;
  private suspended = false;
  private quitting = false;

  constructor(private readonly deps: RemotePollerDeps) {}

  private now() { return (this.deps.now ?? Date.now)(); }

  status(): RemotePollStatus {
    return { state: this.state, lastCheckedAt: this.lastCheckedAt, nextCheckAt: this.nextCheckAt,
      consecutiveErrors: this.consecutiveErrors };
  }

  private emit(state: RemotePollState) {
    this.state = state;
    this.deps.onStatus?.(this.status());
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextCheckAt = null;
  }

  private schedule(delayMs: number, run: number) {
    this.clearTimer();
    this.nextCheckAt = this.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextCheckAt = null;
      void this.tick(run);
    }, delayMs);
  }

  private jittered(ms: number) {
    const random = this.deps.random ?? Math.random;
    return Math.round(ms * (1 + (random() * 2 - 1) * JITTER));
  }

  private isCurrent(bound: { token: string; epoch: number }) {
    return this.deps.getToken() === bound.token && this.deps.generation() === bound.epoch;
  }

  /**
   * (Re)start from the current sign-in: after sign-in, pairing, revoke, a manual check or wake.
   * Binds to the token and generation now; a later change to either stops the poll.
   */
  refresh(delayMs = 0): void {
    if (this.quitting || this.suspended) return;
    const token = this.deps.getToken();
    this.runId++;
    this.clearTimer();
    if (!token) {
      this.bound = null;
      this.emit('signed_out');
      return;
    }
    this.bound = { token, epoch: this.deps.generation() };
    this.lastActivityAt = this.now();
    if (this.inFlight) this.rerun = true;
    else this.schedule(delayMs, this.runId);
  }

  /** Stop without polling again until refresh(). */
  stop(state: RemotePollState = 'stopped'): void {
    this.runId++;
    this.rerun = false;
    this.bound = null;
    this.clearTimer();
    this.emit(state);
  }

  /** The computer is going to sleep: no timer may fire into a dead network. */
  suspend(): void {
    if (this.quitting) return;
    this.suspended = true;
    this.runId++;
    this.rerun = false;
    this.clearTimer();
    this.emit('suspended');
  }

  /** Back from sleep: check once right away, then carry on at the normal interval. */
  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    this.refresh();
  }

  /** The app is quitting. Nothing restarts the poll after this. */
  quit(): void {
    this.quitting = true;
    this.stop('stopped');
  }

  /**
   * The manual "Check pending commands" button. Waits for any background check, so the two
   * never overlap and the button never reports "no pending commands" because the background
   * check held the receiver. Errors go back to the caller as before.
   */
  async checkNow(): Promise<{ processed: number }> {
    while (this.inFlight) await this.inFlight.catch(() => undefined);
    const job = this.deps.receiver.pollAndExecute();
    this.inFlight = job;
    try {
      const result = await job;
      this.lastCheckedAt = this.now();
      if (result.processed) this.lastActivityAt = this.now();
      return result;
    } catch (error) {
      if (statusOf(error) === 401) this.stop('sign_in_again');
      throw error;
    } finally {
      this.inFlight = null;
      this.rerun = false;
      // The button means someone is at the computer: (re)start listening at the fast interval.
      if (this.state !== 'sign_in_again') this.refresh(ACTIVE_INTERVAL_MS);
    }
  }

  private usable(session: RemoteSessionRecord, now: number) {
    return session.desktop_device_id === this.deps.receiver.desktopDeviceId && session.status === 'active' &&
      session.revoked_at === null && Date.parse(session.expires_at) > now &&
      Array.isArray(session.scopes) && session.scopes.includes(ASSISTANT_READ_SCOPE);
  }

  private async tick(run: number): Promise<void> {
    if (run !== this.runId) return;
    if (this.inFlight) { this.rerun = true; return; }
    const bound = this.bound;
    if (!bound || !this.isCurrent(bound)) {
      this.stop('signed_out');
      return;
    }
    let delay: number | null = null;
    let resolveJob!: () => void;
    this.inFlight = new Promise<void>(resolve => { resolveJob = resolve; });
    try {
      const sessions = await this.deps.receiver.listSessions();
      if (run !== this.runId) return;
      if (!this.isCurrent(bound)) { this.stop('signed_out'); return; }
      const now = this.now();
      const live = sessions.filter(session => this.usable(session, now));
      if (!live.length) {
        const pairing = sessions.some(session => session.desktop_device_id === this.deps.receiver.desktopDeviceId &&
          session.status === 'pending' && session.revoked_at === null &&
          now - Date.parse(session.created_at) < PAIRING_WATCH_MS);
        if (pairing) {
          this.emit('waiting_for_phone');
          delay = ACTIVE_INTERVAL_MS;
        } else {
          this.stop('no_pairing');
        }
        return;
      }
      for (const session of live) {
        const seen = session.last_seen_at ? Date.parse(session.last_seen_at) : NaN;
        if (seen > this.lastActivityAt) this.lastActivityAt = seen;
      }
      // A live pairing is confirmed, so say so now rather than after a slow batch of commands.
      if (this.state !== 'listening') this.emit('listening');
      const { processed } = await this.deps.receiver.pollAndExecute();
      if (run !== this.runId) return;
      if (!this.isCurrent(bound)) { this.stop('signed_out'); return; }
      this.lastCheckedAt = this.now();
      if (processed) this.lastActivityAt = this.lastCheckedAt;
      this.consecutiveErrors = 0;
      delay = this.lastCheckedAt - this.lastActivityAt < RECENT_ACTIVITY_MS ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS;
      this.emit('listening');
    } catch (error) {
      if (run !== this.runId) return;
      if (statusOf(error) === 401) { this.stop('sign_in_again'); return; }
      // Network failures, 5xx and anything else unexpected: keep the pairing, back off.
      this.consecutiveErrors++;
      delay = Math.min(MAX_BACKOFF_MS, ACTIVE_INTERVAL_MS * 2 ** this.consecutiveErrors);
      this.emit('listening');
    } finally {
      this.inFlight = null;
      resolveJob();
      if (this.rerun) {
        this.rerun = false;
        if (this.bound) this.schedule(0, this.runId);
      } else if (delay !== null && run === this.runId) {
        this.schedule(Math.min(MAX_BACKOFF_MS, this.jittered(delay)), run);
        this.deps.onStatus?.(this.status());
      }
    }
  }
}
