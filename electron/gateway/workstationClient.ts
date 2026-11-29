/**
 * The workstation client for the protocol 1.0 HTTP binding.
 *
 * One endpoint, `POST /api/workstations`, two call shapes:
 *
 *   owner   {action, payload}          with a Bearer Privy token
 *   device  {action, payload, proof}   with an Ed25519 proof of possession
 *
 * The proof is signed over precisely the object the server reconstructs:
 *
 *   {protocolVersion, method, uri, action, payload, workstationId, nonce, expiresAt}
 *
 * Property order does not matter because both sides canonicalise, but the SET
 * of properties and the exact `uri` do: the server signs `origin + ENDPOINT`,
 * so a trailing slash on the configured origin would change the bytes and
 * every call would fail `bad-proof` with nothing to show why. The origin is
 * normalised once, here.
 *
 * A fresh nonce per HTTP attempt is required — including retries, which reuse
 * the signed *payload* but never the proof. That is what makes replay
 * protection work, and it is why `request()` builds the proof rather than
 * accepting one.
 *
 * What this deliberately does NOT do: decide anything. Approval, journalling
 * and the "never a second side effect" rule live in the gateway. This is
 * transport.
 */
import type {
  IssuedCommand, JobSnapshot, WorkstationStatus, ExecutionReceipt,
  ApprovalDecision, Claim, Provider,
} from './protocolTypes';
import { canonicalJson } from './canonicalJson';
import { freshProofWindow, type DeviceIdentity } from './deviceIdentity';

export const ENDPOINT = '/api/workstations';
export const PROTOCOL_VERSION = '1.0';

export type DeviceAction =
  | 'heartbeat' | 'claim' | 'renew' | 'approval' | 'start' | 'allocate-output' | 'receipt';
export type OwnerAction =
  | 'challenge' | 'register' | 'devices' | 'revoke' | 'discover' | 'issue' | 'jobs' | 'revision-media';

export type HttpFetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
}) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface WorkstationClientOptions {
  /** Configured Preview origin, no trailing slash. */
  origin: string;
  identity: DeviceIdentity;
  fetchImpl: HttpFetch;
  now?: () => Date;
}

export type CallResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string };

/** Strip a trailing slash so the signed uri matches the server's exactly. */
export function normaliseOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

/** Anything carrying a lease; only three of its fields may be sent. */
export type LeaseRef = { commandId: string; leaseId: string; attempt: number; [k: string]: unknown };

/**
 * Exactly the three fields the binding allows on a lease-bearing call.
 *
 * The server validates these payloads with an EXACT field set, so passing the
 * `Claim` straight through -- which also carries protocolVersion,
 * workstationId, leaseExpiresAt and purpose -- is rejected as `bad-payload`.
 * That cost a real end-to-end run: the command claimed, `start` was refused,
 * and the gateway correctly performed no side effect while the job sat in
 * "running" until its lease expired.
 *
 * Narrowing here rather than at each call site means a caller holding a richer
 * object cannot reintroduce the bug.
 */
function leaseRef(lease: LeaseRef): { commandId: string; leaseId: string; attempt: number } {
  return { commandId: lease.commandId, leaseId: lease.leaseId, attempt: lease.attempt };
}

export class WorkstationClient {
  private readonly origin: string;
  private readonly now: () => Date;

  constructor(private readonly opts: WorkstationClientOptions) {
    this.origin = normaliseOrigin(opts.origin);
    this.now = opts.now ?? (() => new Date());
  }

  get uri(): string {
    return this.origin + ENDPOINT;
  }

  /** The exact object the server reconstructs and verifies. */
  buildSignedProofMessage(action: DeviceAction, payload: unknown, nonce: string, expiresAt: string) {
    return {
      protocolVersion: PROTOCOL_VERSION,
      method: 'POST',
      uri: this.uri,
      action,
      payload,
      workstationId: this.opts.identity.workstationId,
      nonce,
      expiresAt,
    };
  }

  /** The object a registration signature covers. */
  buildRegistrationMessage(registration: Record<string, unknown>, requesterUserId: string) {
    // "canonical JSON of the registration payload without `signature`, plus
    // protocolVersion, requesterUserId, uri and action".
    const { signature: _omit, ...rest } = registration;
    return {
      ...rest,
      protocolVersion: PROTOCOL_VERSION,
      requesterUserId,
      uri: this.uri,
      action: 'register',
    };
  }

  private async post(body: unknown, headers: Record<string, string> = {}): Promise<CallResult<any>> {
    let res;
    try {
      res = await this.opts.fetchImpl(this.uri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    } catch (e: any) {
      return { ok: false, status: 0, error: `network: ${e?.message ?? 'unreachable'}` };
    }
    let parsed: any = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, data: parsed };
    // The binding returns {error: code}; surface the code, never the body
    // wholesale, so a server message cannot smuggle a token into a log.
    const code = parsed && typeof parsed.error === 'string' ? parsed.error : `http-${res.status}`;
    return { ok: false, status: res.status, error: code };
  }

  /** A device call: fresh proof every attempt, including retries. */
  async device<T = any>(action: DeviceAction, payload: unknown): Promise<CallResult<T>> {
    const { nonce, expiresAt } = freshProofWindow(this.now());
    const signature = this.opts.identity.sign(
      this.buildSignedProofMessage(action, payload, nonce, expiresAt));
    return this.post({
      action,
      payload,
      proof: { workstationId: this.opts.identity.workstationId, nonce, expiresAt, signature },
    });
  }

  /** An owner call, authenticated with a Privy bearer token. */
  async owner<T = any>(action: OwnerAction, payload: unknown, ownerToken: string): Promise<CallResult<T>> {
    return this.post({ action, payload }, { Authorization: `Bearer ${ownerToken}` });
  }

  // ── Owner surface ─────────────────────────────────────────────────────────

  challenge(ownerToken: string) {
    return this.owner<{ challenge: string; expiresAt: string }>('challenge', {}, ownerToken);
  }

  /**
   * Pair this workstation. The signature proves possession of the private key
   * whose public half is being registered.
   */
  register(input: {
    ownerToken: string; requesterUserId: string; challenge: string;
    label: string; simulated: boolean;
  }) {
    const registration = {
      challenge: input.challenge,
      workstationId: this.opts.identity.workstationId,
      label: input.label,
      publicKey: this.opts.identity.publicKey,
      simulated: input.simulated,
    };
    const signature = this.opts.identity.sign(
      this.buildRegistrationMessage(registration, input.requesterUserId));
    return this.owner<{ workstationId: string }>('register', { ...registration, signature }, input.ownerToken);
  }

  // ── Device surface ────────────────────────────────────────────────────────

  heartbeat(status: WorkstationStatus) {
    return this.device<{ accepted: true }>('heartbeat', status);
  }

  claim() {
    return this.device<
      { job: null } |
      { job: JobSnapshot; claim: Claim; provider: Provider; approvalRequired: boolean }
    >('claim', {});
  }

  renew(lease: LeaseRef) {
    return this.device<{ leaseExpiresAt: string }>('renew', leaseRef(lease));
  }

  approval(lease: LeaseRef, approval: ApprovalDecision) {
    return this.device<JobSnapshot>('approval', { ...leaseRef(lease), approval });
  }

  /**
   * Tell the cloud execution is beginning.
   *
   * The binding requires a successful response BEFORE the local side effect,
   * so the caller must not touch a DAW until this resolves. If the response is
   * lost the command is reconciled, never repeated.
   */
  start(lease: LeaseRef) {
    return this.device<JobSnapshot>('start', leaseRef(lease));
  }

  allocateOutput(lease: LeaseRef) {
    return this.device<{ outputId: string; revisionVersionId: string; uploadUrl: string }>(
      'allocate-output', leaseRef(lease));
  }

  receipt(receipt: ExecutionReceipt) {
    return this.device<JobSnapshot>('receipt', receipt);
  }
}

/** Build the heartbeat body. Capability reports are advisory to the cloud. */
export function buildHeartbeat(input: {
  workstationId: string;
  now: Date;
  availability: WorkstationStatus['availability'];
  sessions: WorkstationStatus['sessions'];
}): WorkstationStatus {
  return {
    protocolVersion: PROTOCOL_VERSION,
    workstationId: input.workstationId,
    heartbeatAt: input.now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    availability: input.availability,
    sessions: input.sessions,
  } as WorkstationStatus;
}

/** Issued commands arrive inside a JobSnapshot; this is where they enter. */
export function commandFromSnapshot(snapshot: unknown): IssuedCommand | null {
  const s = snapshot as { command?: unknown } | null;
  return s && typeof s === 'object' && s.command ? (s.command as IssuedCommand) : null;
}
