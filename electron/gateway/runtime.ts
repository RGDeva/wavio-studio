/**
 * Where the gateway meets Electron: configuration, credentials, timers, IPC.
 *
 * The orchestrator deliberately knows nothing about Electron so it can be
 * driven by tests. This module is the opposite — it is all the particulars —
 * and it is kept small and mostly pure so the parts that can be wrong silently
 * are the parts under test.
 *
 * Three of those particulars come from the cloud's own code, not from a
 * reading of the prose, and each would have been a silent failure:
 *
 *   1. **The origin is a Preview URL, not the API base.** The server computes
 *      the signed `uri` from `WAVI_WORKSTATION_API_ORIGIN` and refuses it
 *      unless it is HTTPS, has no path, equals `WAVI_PUBLIC_URL` and ends in
 *      `.vercel.app`. Point this at the production API and every call fails
 *      `bad-proof` with nothing to say why, because the bytes being signed
 *      differ by a hostname.
 *
 *   2. **Pairing needs a FRESH sign-in.** `challenge` and `register` are
 *      refused with `fresh-sign-in-required` unless the bearer token was
 *      issued within the last five minutes. A stored token works for every
 *      other call and cannot pair, so pairing has to ask the user to sign in
 *      again rather than quietly reusing what it has.
 *
 *   3. **`requesterUserId` is the Privy DID**, which the server derives from
 *      the token and the workstation must sign. It is the `sub` claim of the
 *      bearer token. Reading it here is not trusting it: it only shapes the
 *      message, and a wrong value fails the signature check rather than
 *      authorising anything.
 *
 * The DID stays in the main process. It is exactly the sort of identifier the
 * renderer must never see, so `status()` reports whether pairing is possible,
 * never who the user is.
 */
import { canonicalJson } from './canonicalJson';
import { loadOrCreateDeviceIdentity, type SecretStore } from './deviceIdentity';
import { ExecutionJournal, type JournalDb } from './journal';
import { WorkstationClient, type HttpFetch } from './workstationClient';
import { WorkstationGateway, type ApprovalRequest } from './orchestrator';
import type { WorkstationStatus } from './protocolTypes';
import type { ProviderRegistry } from '../providers/types';

/** The binding's own cadence: "roughly every 20 seconds". */
export const HEARTBEAT_INTERVAL_MS = 20_000;
/** Polling is cheap and a queued command should not wait long for a claim. */
export const POLL_INTERVAL_MS = 5_000;
/** The server's freshness window for pairing tokens, less a safety margin. */
export const PAIRING_TOKEN_MAX_AGE_MS = 4 * 60 * 1000;

export type OriginCheck =
  | { ok: true; origin: string }
  | { ok: false; reason: string };

/**
 * Validate the workstation origin the way the server does.
 *
 * Mirrored from the cloud's own check rather than approximated, because the
 * failure is invisible: a wrong origin still signs, still posts, and comes back
 * `bad-proof` as though the key were wrong.
 */
export function workstationOrigin(env: Record<string, string | undefined>): OriginCheck {
  /*
   * The same flag the cloud gates on.
   *
   * Codex's staging configuration enables the workstation API with
   * WAVI_WORKSTATION_ENABLED=1. Without honouring it here, a build pointed at
   * a Preview where the feature is switched off would pair, heartbeat and poll
   * against a deployment that has no intention of answering — and the failures
   * would look like our bug. An explicit "disabled" is the honest state.
   */
  const flag = (env.WAVI_WORKSTATION_ENABLED ?? '').trim();
  if (flag && flag !== '1') {
    return { ok: false, reason: 'The workstation gateway is disabled (WAVI_WORKSTATION_ENABLED is not 1).' };
  }

  const raw = (env.WAVI_WORKSTATION_ORIGIN ?? env.WAVI_WORKSTATION_API_ORIGIN ?? '').trim();
  if (!raw) {
    return {
      ok: false,
      reason: 'Workstation origin is not configured. Set WAVI_WORKSTATION_ORIGIN to the Wavi Preview URL.',
    };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: `Workstation origin is not a URL: ${raw}` };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'Workstation origin must be https.' };
  }
  if (url.origin !== raw.replace(/\/+$/, '')) {
    // A path or query would change the signed `uri` and fail every proof.
    return { ok: false, reason: 'Workstation origin must be a bare origin with no path.' };
  }
  if (!url.hostname.endsWith('.vercel.app')) {
    return { ok: false, reason: 'Workstation origin must be a Wavi Preview deployment (.vercel.app).' };
  }
  return { ok: true, origin: url.origin };
}

/**
 * The Privy DID from a bearer token's `sub` claim.
 *
 * Unverified by design — the server verifies the token, this only needs the
 * same string the server will derive so the signature covers the same message.
 */
export function requesterUserIdFromToken(token: string | null): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof claims?.sub === 'string' && claims.sub ? claims.sub : null;
  } catch {
    return null;
  }
}

/** Is this token new enough for the server to accept a pairing with it? */
export function tokenFreshEnoughToPair(token: string | null, now: Date): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const { iat, exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!Number.isInteger(iat) || !Number.isInteger(exp)) return false;
    const ms = now.getTime();
    return exp * 1000 > ms && ms - iat * 1000 < PAIRING_TOKEN_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** A SecretStore over electron-store plus safeStorage. */
export function secretStore(deps: {
  get(key: string): string | null;
  set(key: string, value: string): void;
  protect(plaintext: string): string | null;
  unprotect(ciphertext: string): string | null;
}): SecretStore {
  return deps;
}

export interface GatewayRuntimeOptions {
  env: Record<string, string | undefined>;
  store: SecretStore;
  db: JournalDb;
  providers: ProviderRegistry;
  /** The stored bearer token, or null when signed out. */
  getAuthToken: () => string | null;
  /** Ask the user. Returning false — or throwing — denies. */
  askApproval: (req: ApprovalRequest) => Promise<boolean>;
  sessions: () => Promise<WorkstationStatus['sessions']>;
  log: (event: string, detail?: Record<string, unknown>) => void;
  fetchImpl: HttpFetch;
  label: string;
  now?: () => Date;
}

export type RuntimeStatus = {
  configured: boolean;
  /** Why the gateway is not configured, for the operator. Never a credential. */
  reason?: string;
  workstationId: string | null;
  paired: boolean;
  running: boolean;
  busy: boolean;
  signedIn: boolean;
  /** Can pairing be attempted right now, or is a fresh sign-in needed? */
  canPair: boolean;
  lastHeartbeatAt: string | null;
  lastHeartbeatError: string | null;
};

const PAIRED_SLOT = 'workstation.paired';

export class GatewayRuntime {
  private readonly origin: OriginCheck;
  private gateway: WorkstationGateway | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private workstationId: string | null = null;
  private readonly now: () => Date;

  constructor(private readonly opts: GatewayRuntimeOptions) {
    this.now = opts.now ?? (() => new Date());
    this.origin = workstationOrigin(opts.env);
    if (!this.origin.ok) {
      // Not an error: an unconfigured gateway is the normal state for a build
      // with no Preview deployment. It says so and does nothing.
      opts.log('gateway-not-configured', { reason: this.origin.reason });
      return;
    }
    const identity = loadOrCreateDeviceIdentity(opts.store, canonicalJson);
    this.workstationId = identity.workstationId;
    const client = new WorkstationClient({
      origin: this.origin.origin,
      identity,
      fetchImpl: opts.fetchImpl,
      now: this.now,
    });
    this.gateway = new WorkstationGateway({
      client,
      journal: new ExecutionJournal({ db: opts.db, now: this.now }),
      providers: opts.providers,
      approver: { request: opts.askApproval },
      workstationId: identity.workstationId,
      sessions: opts.sessions,
      now: this.now,
      log: opts.log,
    });
    this.gateway.markPaired(opts.store.get(PAIRED_SLOT) === 'true');
  }

  status(): RuntimeStatus {
    const token = this.opts.getAuthToken();
    const snap = this.gateway?.snapshot();
    return {
      configured: this.origin.ok,
      ...(this.origin.ok ? {} : { reason: this.origin.reason }),
      workstationId: this.workstationId,
      paired: snap?.paired ?? false,
      running: snap?.running ?? false,
      busy: snap?.busy ?? false,
      signedIn: !!token,
      canPair: this.origin.ok && tokenFreshEnoughToPair(token, this.now()),
      lastHeartbeatAt: snap?.lastHeartbeatAt ?? null,
      lastHeartbeatError: snap?.lastHeartbeatError ?? null,
    };
  }

  /**
   * Pair with the signed-in account.
   *
   * Refuses early and specifically when the token is too old, because the
   * server's `fresh-sign-in-required` is the one failure a user can actually
   * fix — and only if they are told that is what it is.
   */
  async pair(): Promise<{ ok: true; workstationId: string } | { ok: false; error: string }> {
    if (!this.gateway || !this.origin.ok) {
      return { ok: false, error: this.origin.ok ? 'Gateway is not initialised.' : this.origin.reason };
    }
    const token = this.opts.getAuthToken();
    if (!token) return { ok: false, error: 'Sign in to Wavi before pairing this workstation.' };
    const requesterUserId = requesterUserIdFromToken(token);
    if (!requesterUserId) {
      return { ok: false, error: 'The stored session could not be read. Sign in again.' };
    }
    if (!tokenFreshEnoughToPair(token, this.now())) {
      return {
        ok: false,
        error: 'Pairing needs a fresh sign-in. Sign in again, then pair within five minutes.',
      };
    }
    const label = this.opts.label.trim().slice(0, 80) || 'Wavi Studio';
    const res = await this.gateway.pair({ ownerToken: token, requesterUserId, label });
    if (res.ok) this.opts.store.set(PAIRED_SLOT, 'true');
    return res;
  }

  /**
   * Pair using an owner token handed in by the caller, rather than the stored one.
   *
   * This exists because the desktop CANNOT pair from its stored credential, and
   * that is not a bug to work around but the shape of the system:
   *
   *   - The cloud's owner actions call `verifyPrivyToken`, so they need a Privy
   *     JWT.
   *   - Studio stores a `wv_` desktop token instead, and deliberately never
   *     persists the raw JWT.
   *   - `challenge` and `register` additionally demand a token issued in the
   *     last five minutes.
   *
   * So the only moment a pairing can succeed is during the sign-in callback,
   * while the raw JWT is briefly in memory. The token is used once and never
   * stored, logged or returned.
   */
  async pairWithOwnerToken(ownerToken: string): Promise<{ ok: true; workstationId: string } | { ok: false; error: string }> {
    if (!this.gateway || !this.origin.ok) {
      return { ok: false, error: this.origin.ok ? 'Gateway is not initialised.' : this.origin.reason };
    }
    const requesterUserId = requesterUserIdFromToken(ownerToken);
    if (!requesterUserId) {
      // A wv_ desktop token lands here: it is not a JWT and has no sub claim.
      return { ok: false, error: 'Pairing needs the sign-in token, not the stored desktop token.' };
    }
    if (!tokenFreshEnoughToPair(ownerToken, this.now())) {
      return { ok: false, error: 'Pairing needs a sign-in less than five minutes old.' };
    }
    const label = this.opts.label.trim().slice(0, 80) || 'Wavi Studio';
    const res = await this.gateway.pair({ ownerToken, requesterUserId, label });
    if (res.ok) this.opts.store.set(PAIRED_SLOT, 'true');
    return res;
  }

  /** Begin heartbeating and polling. Idempotent. */
  start(): void {
    if (!this.gateway || this.heartbeatTimer) return;
    this.gateway.setRunning(true);
    void this.gateway.reconcileOnStartup().catch((e: any) =>
      this.opts.log('gateway-reconcile-failed', { message: e?.message ?? 'unknown' }));

    const beat = () => void this.gateway!.heartbeatOnce().catch((e: any) =>
      this.opts.log('gateway-heartbeat-threw', { message: e?.message ?? 'unknown' }));
    // Report what the poll decided, not only what it threw. Every failure
    // short of an exception -- a refused claim, a command rejected at the
    // boundary, a provider the cloud named that this machine does not resolve
    // to -- used to be returned here and dropped on the floor, so a job that
    // sat at "running" with no start and no receipt left no trace anywhere on
    // this machine. An idle poll stays silent: it happens every few seconds.
    const poll = () => void this.gateway!.pollOnce()
      .then((outcome) => {
        if (outcome.kind === 'idle') return;
        this.opts.log(`gateway-poll-${outcome.kind}`, outcome as unknown as Record<string, unknown>);
      })
      .catch((e: any) => this.opts.log('gateway-poll-threw', { message: e?.message ?? 'unknown' }));

    beat();
    this.heartbeatTimer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
    this.pollTimer = setInterval(poll, POLL_INTERVAL_MS);
    // Unref so a running gateway never holds the process open on quit.
    this.heartbeatTimer.unref?.();
    this.pollTimer.unref?.();
    this.opts.log('gateway-started', { workstationId: this.workstationId });
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.heartbeatTimer = null;
    this.pollTimer = null;
    this.gateway?.setRunning(false);
  }
}
