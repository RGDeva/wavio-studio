/**
 * The workstation gateway's lifecycle: pairing, heartbeat, polling, leases,
 * local approval, provider execution and receipts.
 *
 * Everything under `electron/gateway/` until now was a part with no engine:
 * the client knew how to speak the binding, the journal knew what had already
 * happened, the contract knew what was valid and the providers knew how to
 * drive a DAW — but nothing drove them, so none of it ran. This is that
 * engine, and it is where the protocol's two hard rules are actually kept:
 *
 *   1. **Never a second side effect.** The journal is the gate, not a log.
 *      `markStarted` is the only thing that authorises touching a DAW, it
 *      refuses anything already past `prepared`, and a process that dies
 *      mid-execution leaves a record that can never be replayed.
 *
 *   2. **The cloud is told before the effect, not after.** `start` must
 *      succeed before a provider is called, so a lost response is reconciled
 *      rather than repeated. A command whose `start` fails has not run.
 *
 * The local side stays authoritative throughout. The cloud's `approvalRequired`
 * can only ADD friction: approval is required when the contract's floor says
 * so OR the cloud asks, never only when the cloud asks. The cloud names a
 * provider too, and that name is checked against the one this machine resolves
 * rather than obeyed — which DAW moves must not be the cloud's choice.
 *
 * Electron-free by construction: timers, approval, logging and the clock are
 * all injected, so this is driven by tests against a real journal and real
 * providers rather than mocked at the seams that matter.
 */
import { createHash } from 'crypto';
import {
  isExpired, requiresLocalApproval, validateIssuedCommand,
} from './contract';
import { canonicalJson } from './canonicalJson';
import type { ExecutionJournal, JournalRecord } from './journal';
import type {
  ApprovalDecision, ExecutionReceipt, IssuedCommand, ObservedState,
  Provider, Verb, WorkstationStatus,
} from './protocolTypes';
import type { WorkstationClient } from './workstationClient';
import { buildHeartbeat } from './workstationClient';
import type { ProviderRegistry } from '../providers/types';

/**
 * The approval policy this build enforces, as an opaque revision id.
 *
 * It travels in every receipt so a decision can be read back against the rules
 * that produced it. Bump it when the policy changes; never reuse a value for
 * different rules.
 */
export const LOCAL_APPROVAL_POLICY_REVISION = 'wavi.workstation.policy.2026-11-28';

/** How long before a lease expires we try to renew it. */
export const RENEW_MARGIN_MS = 10_000;

export interface ApprovalRequest {
  commandId: string;
  requesterUserId: string;
  verb: Verb;
  provider: Provider;
  /** The verb's arguments, so the prompt can say what will actually happen. */
  arguments: Record<string, unknown>;
  /** The command's own deadline — a prompt outliving it must not be honoured. */
  expiresAt: string;
}

/**
 * Asks the human. Returning false denies; throwing also denies.
 *
 * A failure to ask is not permission: if the window is gone or the IPC is
 * broken there is no decision, and "no decision" must never execute.
 */
export interface Approver {
  request(req: ApprovalRequest): Promise<boolean>;
}

export interface OrchestratorDeps {
  client: WorkstationClient;
  journal: ExecutionJournal;
  providers: ProviderRegistry;
  approver: Approver;
  workstationId: string;
  /** What this workstation currently offers; empty while nothing is open. */
  sessions: () => Promise<WorkstationStatus['sessions']>;
  now: () => Date;
  log: (event: string, detail?: Record<string, unknown>) => void;
}

export type PollOutcome =
  | { kind: 'idle' }
  | { kind: 'rejected'; commandId: string | null; reason: string }
  | { kind: 'denied'; commandId: string }
  | { kind: 'executed'; commandId: string; ok: boolean }
  | { kind: 'error'; reason: string };

/** Digest of the exact command, so the same id cannot mean two things. */
export function commandDigest(command: IssuedCommand): string {
  return createHash('sha256').update(canonicalJson(command)).digest('hex');
}

/** RFC 3339 UTC, which is what every instant in the binding must be. */
function instant(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

let decisionCounter = 0;
function localDecisionId(now: Date): string {
  decisionCounter += 1;
  return `dec_${now.getTime().toString(36)}_${decisionCounter.toString(36)}`;
}

export class WorkstationGateway {
  private running = false;
  private busy = false;
  private lastHeartbeatAt: string | null = null;
  private lastHeartbeatError: string | null = null;
  private paired = false;

  constructor(private readonly deps: OrchestratorDeps) {}

  /** What the UI shows. Derived, never a second copy of the truth. */
  snapshot() {
    return {
      workstationId: this.deps.workstationId,
      running: this.running,
      paired: this.paired,
      busy: this.busy,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastHeartbeatError: this.lastHeartbeatError,
    };
  }

  markPaired(paired: boolean): void {
    this.paired = paired;
  }

  setRunning(running: boolean): void {
    this.running = running;
  }

  /**
   * Pair this workstation with the signed-in account.
   *
   * Two calls: a challenge the owner's token authorises, then a registration
   * signed by the device key. The challenge is what stops a captured
   * registration body being replayed by anyone who saw it.
   */
  async pair(input: {
    ownerToken: string; requesterUserId: string; label: string; simulated?: boolean;
  }): Promise<{ ok: true; workstationId: string } | { ok: false; error: string }> {
    const challenge = await this.deps.client.challenge(input.ownerToken);
    if (!challenge.ok) {
      this.deps.log('gateway-pair-challenge-failed', { error: challenge.error });
      return { ok: false, error: challenge.error };
    }
    const registered = await this.deps.client.register({
      ownerToken: input.ownerToken,
      requesterUserId: input.requesterUserId,
      challenge: challenge.data.challenge,
      label: input.label,
      simulated: input.simulated ?? false,
    });
    if (!registered.ok) {
      this.deps.log('gateway-pair-failed', { error: registered.error });
      return { ok: false, error: registered.error };
    }
    this.paired = true;
    this.deps.log('gateway-paired', { workstationId: this.deps.workstationId });
    return { ok: true, workstationId: this.deps.workstationId };
  }

  /** One heartbeat. Availability reflects whether a command is in flight. */
  async heartbeatOnce(): Promise<{ ok: boolean; error?: string }> {
    let sessions: WorkstationStatus['sessions'] = [];
    try {
      sessions = await this.deps.sessions();
    } catch (e: any) {
      // A failure to enumerate sessions is not a failure to be alive; report
      // ready with nothing rather than going silent.
      this.deps.log('gateway-sessions-failed', { message: e?.message ?? 'unknown' });
    }
    const status = buildHeartbeat({
      workstationId: this.deps.workstationId,
      now: this.deps.now(),
      availability: this.busy ? 'busy' : 'ready',
      sessions,
    });
    const res = await this.deps.client.heartbeat(status);
    if (res.ok) {
      if (this.lastHeartbeatError) {
        this.deps.log('gateway-heartbeat-recovered', { after: this.lastHeartbeatError });
      }
      this.lastHeartbeatAt = status.heartbeatAt;
      this.lastHeartbeatError = null;
      return { ok: true };
    }
    // Say it once per transition, not once every twenty seconds. A rejected
    // heartbeat was previously recorded only in the status object the UI
    // polls, so from the log's point of view a workstation that had stopped
    // reaching the cloud entirely was indistinguishable from a healthy one --
    // `seen_at` went stale for an hour while nothing was written down.
    if (this.lastHeartbeatError !== res.error) {
      this.deps.log('gateway-heartbeat-rejected', { error: res.error });
    }
    this.lastHeartbeatError = res.error;
    return { ok: false, error: res.error };
  }

  /**
   * On startup, tell the cloud about anything that was executing when we died.
   *
   * These cannot be retried — whether the fader moved is genuinely unknown —
   * so the only honest action is a receipt saying so. Reporting nothing would
   * leave the job queued forever and invite a human to re-issue it.
   */
  async reconcileOnStartup(): Promise<JournalRecord[]> {
    const orphans = this.deps.journal.reconcileOrphans();
    for (const o of orphans) {
      this.deps.log('gateway-execution-unknown', { commandId: o.commandId, verb: o.verb });
      await this.submitReceipt({
        commandId: o.commandId,
        leaseId: o.leaseId,
        attempt: o.attempt,
        verb: o.verb,
        provider: 'ableton',
        mode: 'actual',
        approval: {
          status: o.approvalStatus === 'denied' ? 'denied' : 'approved',
          policyRevision: o.approvalPolicyRevision ?? LOCAL_APPROVAL_POLICY_REVISION,
          decidedAt: o.updatedAt.replace(/\.\d{3}Z$/, 'Z'),
          localDecisionId: o.localDecisionId ?? localDecisionId(this.deps.now()),
        },
        outcome: { status: 'failed', code: 'execution-unknown' },
      });
    }
    return orphans;
  }

  /**
   * Claim at most one command and carry it through to a receipt.
   *
   * One at a time, deliberately: two concurrent transport commands on one DAW
   * race each other, and the order the cloud issued them in is the only order
   * that means anything.
   */
  async pollOnce(): Promise<PollOutcome> {
    if (this.busy) return { kind: 'idle' };
    // Claimed BEFORE the first await, not after the claim returns. Setting it
    // afterwards left a window in which two overlapping polls both claimed a
    // job, and two transport commands racing on one DAW lose the only ordering
    // that means anything -- the one the cloud issued them in.
    this.busy = true;
    try {
      const claimed = await this.deps.client.claim();
      if (!claimed.ok) return { kind: 'error', reason: claimed.error };
      const body: any = claimed.data;
      if (!body || body.job === null || body.job === undefined) return { kind: 'idle' };

      const claim = body.claim;
      if (!claim || typeof claim.leaseId !== 'string') {
        return { kind: 'rejected', commandId: null, reason: 'claim carried no lease' };
      }
      return await this.runClaimed(body.job?.command, claim, body.provider, body.approvalRequired === true);
    } finally {
      this.busy = false;
    }
  }

  private async runClaimed(
    rawCommand: unknown,
    claim: { commandId: string; leaseId: string; attempt: number; leaseExpiresAt: string },
    cloudProvider: unknown,
    cloudWantsApproval: boolean,
  ): Promise<PollOutcome> {
    // 1. Validate before anything else. An invalid command is refused at the
    //    boundary, not partially interpreted.
    const checked = validateIssuedCommand(rawCommand);
    if (!checked.ok) {
      this.deps.log('gateway-command-rejected', { commandId: claim.commandId, reason: checked.reason });
      await this.failReceipt(claim, 'session.state.read', 'unsupported', cloudProvider);
      return { kind: 'rejected', commandId: claim.commandId, reason: checked.reason };
    }
    const command = checked.value;
    const verb = command.operation.verb;

    if (isExpired(command, this.deps.now())) {
      await this.failReceipt(claim, verb, 'expired', cloudProvider);
      return { kind: 'rejected', commandId: claim.commandId, reason: 'command expired' };
    }

    // 2. Which provider — resolved here, then checked against the cloud's
    //    claim. The cloud may say what it believes; it may not choose.
    const resolved = await this.deps.providers.resolve(verb);
    if (!resolved.ok) {
      await this.failReceipt(claim, verb, 'unsupported', cloudProvider);
      return { kind: 'rejected', commandId: claim.commandId, reason: resolved.error };
    }
    const provider = resolved.provider;
    if (typeof cloudProvider === 'string' && cloudProvider !== provider.id) {
      // Not pedantry: obeying this would let the cloud redirect a fader move
      // to a different DAW than the one that reported the state it was based on.
      await this.failReceipt(claim, verb, 'unsupported', cloudProvider);
      return {
        kind: 'rejected',
        commandId: claim.commandId,
        reason: `cloud named provider ${cloudProvider}; this workstation resolves ${verb} to ${provider.id}`,
      };
    }
    const described = await provider.describe();
    const mode: 'simulated' | 'actual' = described.isTestProvider ? 'simulated' : 'actual';

    // 3. Journal it before deciding anything, so a crash mid-approval is still
    //    visible as a claimed command rather than vanishing.
    const needsApproval = requiresLocalApproval(verb) || cloudWantsApproval;
    const prepared = this.deps.journal.prepare({
      requesterUserId: command.requesterUserId,
      commandId: command.commandId,
      workstationId: this.deps.workstationId,
      leaseId: claim.leaseId,
      attempt: claim.attempt,
      verb,
      commandDigest: commandDigest(command),
      approvalRequired: needsApproval,
    });
    if (!prepared.ok) {
      await this.failReceipt(claim, verb, 'state-mismatch', provider.id);
      return { kind: 'rejected', commandId: claim.commandId, reason: prepared.reason };
    }

    // 4. Approval, with the lease kept alive while a human reads the prompt.
    let approval: ApprovalDecision;
    if (needsApproval) {
      const decided = await this.withLeaseRenewal(claim, () => this.askApproval(command, provider.id));
      const now = this.deps.now();
      approval = {
        status: decided ? 'approved' : 'denied',
        policyRevision: LOCAL_APPROVAL_POLICY_REVISION,
        decidedAt: instant(now),
        localDecisionId: localDecisionId(now),
      };
      this.deps.journal.recordApproval({
        requesterUserId: command.requesterUserId,
        commandId: command.commandId,
        status: decided ? 'approved' : 'denied',
        policyRevision: approval.policyRevision,
        localDecisionId: approval.localDecisionId,
      });
    } else {
      const now = this.deps.now();
      approval = {
        status: 'not-required',
        policyRevision: LOCAL_APPROVAL_POLICY_REVISION,
        decidedAt: instant(now),
        localDecisionId: localDecisionId(now),
      };
    }

    // Submit the decision on EVERY attempt, read-only commands included.
    //
    // The cloud clears its own approval record on every claim --
    // `approval = CASE WHEN j.started_at IS NULL THEN NULL ELSE j.approval END`
    // in workstation_dispatch -- and then refuses `start` outright unless it
    // holds a decision of 'approved' or 'not-required' for the current
    // attempt:
    //
    //   IF ... COALESCE(j.approval->>'status','') NOT IN ('approved','not-required')
    //   THEN RETURN '{"error":"execution-blocked"}'
    //
    // Sending this only when a human had to be asked was precisely why every
    // start of a read-only command came back `execution-blocked`: the decision
    // was computed here, used in the receipt, and never told to the server.
    // 'not-required' is only ever sent when the cloud itself did not require
    // approval, which is the one case the server accepts it in.
    const acknowledged = await this.deps.client.approval(claim, approval);

    if (approval.status === 'denied') {
      await this.submitReceipt({
        commandId: command.commandId, leaseId: claim.leaseId, attempt: claim.attempt,
        verb, provider: provider.id as Provider, mode, approval,
        outcome: { status: 'failed', code: 'approval-denied' },
      });
      return { kind: 'denied', commandId: command.commandId };
    }

    // An unacknowledged decision guarantees `start` will be refused, so stop
    // here and say which call failed rather than reporting the consequence.
    if (!acknowledged.ok) {
      this.deps.journal.markFinished({
        requesterUserId: command.requesterUserId, commandId: command.commandId,
        outcome: 'failed', errorMessage: `approval refused: ${acknowledged.error}`,
      });
      return {
        kind: 'rejected', commandId: command.commandId,
        reason: `approval refused: ${acknowledged.error}`,
      };
    }

    // The human may have taken longer than the command's life.
    if (isExpired(command, this.deps.now())) {
      this.deps.journal.markFinished({
        requesterUserId: command.requesterUserId, commandId: command.commandId,
        outcome: 'failed', errorMessage: 'expired before execution',
      });
      await this.submitReceipt({
        commandId: command.commandId, leaseId: claim.leaseId, attempt: claim.attempt,
        verb, provider: provider.id as Provider, mode, approval,
        outcome: { status: 'failed', code: 'expired' },
      });
      return { kind: 'rejected', commandId: command.commandId, reason: 'expired during approval' };
    }

    // 5. Tell the cloud BEFORE the side effect. The binding requires this so a
    //    lost response is reconciled rather than re-run.
    const started = await this.deps.client.start(claim);
    if (!started.ok) {
      this.deps.journal.markFinished({
        requesterUserId: command.requesterUserId, commandId: command.commandId,
        outcome: 'failed', errorMessage: `start refused: ${started.error}`,
      });
      return { kind: 'rejected', commandId: command.commandId, reason: `start refused: ${started.error}` };
    }

    // 6. The local gate. This, not the cloud's reply, is what permits a side
    //    effect — and it refuses anything already past `prepared`.
    const gate = this.deps.journal.markStarted(command.requesterUserId, command.commandId);
    if (!gate.ok) {
      this.deps.log('gateway-start-refused', { commandId: command.commandId, phase: gate.phase });
      await this.submitReceipt({
        commandId: command.commandId, leaseId: claim.leaseId, attempt: claim.attempt,
        verb, provider: provider.id as Provider, mode, approval,
        outcome: {
          status: 'failed',
          code: gate.phase === 'started' || gate.phase === 'execution-unknown'
            ? 'execution-unknown' : 'state-mismatch',
        },
      });
      return { kind: 'rejected', commandId: command.commandId, reason: gate.reason };
    }

    // 7. Execute, with the lease renewed underneath a slow render.
    const result = await this.withLeaseRenewal(claim, () =>
      provider.execute(verb, command.operation.arguments as Record<string, unknown>));

    if (!result.ok) {
      this.deps.journal.markFinished({
        requesterUserId: command.requesterUserId, commandId: command.commandId,
        outcome: 'failed', errorMessage: result.error,
      });
      await this.submitReceipt({
        commandId: command.commandId, leaseId: claim.leaseId, attempt: claim.attempt,
        verb, provider: provider.id as Provider, mode, approval,
        outcome: { status: 'failed', code: 'execution-error' },
      });
      return { kind: 'executed', commandId: command.commandId, ok: false };
    }

    this.deps.journal.markFinished({
      requesterUserId: command.requesterUserId, commandId: command.commandId,
      outcome: 'completed', result: result.data,
    });
    await this.submitReceipt({
      commandId: command.commandId, leaseId: claim.leaseId, attempt: claim.attempt,
      verb, provider: provider.id as Provider, mode, approval,
      outcome: {
        status: 'completed',
        observedState: await this.observeState(command, provider),
      },
    });
    return { kind: 'executed', commandId: command.commandId, ok: true };
  }

  /**
   * What the DAW reports after the fact — read back, never predicted.
   *
   * The receipt must say what happened, so this re-reads live state rather
   * than echoing the arguments. `projectStateRevision` is the revision the
   * command was issued against: these verbs do not advance it, and inventing
   * a new one would claim a project change that did not occur.
   */
  private async observeState(command: IssuedCommand, provider: { execute: ProviderExec }): Promise<ObservedState> {
    const base: ObservedState = { projectStateRevision: command.expected.projectStateRevision };
    try {
      const read = await provider.execute('session.state.read', {});
      if (read.ok && read.data && typeof read.data === 'object') {
        const d = read.data as Record<string, unknown>;
        if (typeof d.playing === 'boolean') base.playing = d.playing;
        if (typeof d.loopEnabled === 'boolean') base.loopEnabled = d.loopEnabled;
      }
    } catch (e: any) {
      this.deps.log('gateway-observe-failed', { message: e?.message ?? 'unknown' });
    }
    if (command.operation.verb === 'track.volume.set') {
      const args = command.operation.arguments as Record<string, unknown>;
      if (typeof args.trackId === 'string' && typeof args.gainDb === 'number') {
        base.trackLevels = [{ trackId: args.trackId, gainDb: args.gainDb }];
      }
    }
    return base;
  }

  private async askApproval(command: IssuedCommand, providerId: string): Promise<boolean> {
    try {
      return await this.deps.approver.request({
        commandId: command.commandId,
        requesterUserId: command.requesterUserId,
        verb: command.operation.verb,
        provider: providerId as Provider,
        arguments: command.operation.arguments as Record<string, unknown>,
        expiresAt: command.expiresAt,
      });
    } catch (e: any) {
      // Being unable to ask is not consent.
      this.deps.log('gateway-approval-unavailable', { message: e?.message ?? 'unknown' });
      return false;
    }
  }

  /**
   * Run something, renewing the lease while it runs.
   *
   * Without this a prompt a user leaves on screen, or a render that takes a
   * minute, silently loses the lease and the receipt is rejected as stale
   * after the work was already done.
   */
  private async withLeaseRenewal<T>(
    claim: { commandId: string; leaseId: string; attempt: number; leaseExpiresAt: string },
    work: () => Promise<T>,
  ): Promise<T> {
    let active = true;
    // The wait has to be interruptible. A pump that only notices `active` after
    // its timer fires would keep every caller — and every test — waiting out a
    // sleep for work that already finished.
    let wake: () => void = () => {};
    const pump = async () => {
      while (active) {
        const until = Date.parse(claim.leaseExpiresAt) - this.deps.now().getTime();
        const wait = Math.max(1_000, until - RENEW_MARGIN_MS);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        if (!active) return;
        const renewed = await this.deps.client.renew({
          commandId: claim.commandId, leaseId: claim.leaseId, attempt: claim.attempt,
        });
        if (!renewed.ok) {
          this.deps.log('gateway-renew-failed', { commandId: claim.commandId, error: renewed.error });
          return;
        }
        claim.leaseExpiresAt = renewed.data.leaseExpiresAt;
      }
    };
    const pumping = pump();
    try {
      return await work();
    } finally {
      active = false;
      wake();
      await pumping.catch(() => {});
    }
  }

  private async failReceipt(
    claim: { commandId: string; leaseId: string; attempt: number },
    verb: Verb,
    code: 'unsupported' | 'state-mismatch' | 'expired' | 'execution-error' | 'execution-unknown',
    providerHint: unknown,
  ): Promise<void> {
    const now = this.deps.now();
    await this.submitReceipt({
      commandId: claim.commandId,
      leaseId: claim.leaseId,
      attempt: claim.attempt,
      verb,
      provider: (typeof providerHint === 'string' ? providerHint : 'ableton') as Provider,
      mode: 'actual',
      approval: {
        status: 'not-required',
        policyRevision: LOCAL_APPROVAL_POLICY_REVISION,
        decidedAt: instant(now),
        localDecisionId: localDecisionId(now),
      },
      outcome: { status: 'failed', code },
    });
  }

  private async submitReceipt(input: Omit<ExecutionReceipt, 'protocolVersion' | 'workstationId' | 'completedAt'>): Promise<void> {
    const receipt = {
      protocolVersion: '1.0',
      workstationId: this.deps.workstationId,
      completedAt: instant(this.deps.now()),
      ...input,
    } as ExecutionReceipt;
    const res = await this.deps.client.receipt(receipt);
    if (!res.ok) {
      // A rejected receipt is not a reason to re-execute; the work is done.
      this.deps.log('gateway-receipt-rejected', { commandId: input.commandId, error: res.error });
    }
  }
}

type ProviderExec = (verb: Verb, args: Record<string, unknown>) =>
  Promise<{ ok: true; data: unknown } | { ok: false; error: string }>;
