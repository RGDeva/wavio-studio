/**
 * The durable execution journal.
 *
 * The contract's hardest requirement is not authentication, it is this:
 *
 *   "Before a side effect, Studio persists a durable local journal record…
 *    An expired or ambiguous started attempt must never trigger a second side
 *    effect. If the result cannot be verified, surface `execution-unknown`."
 *
 * Everything here exists to make a second side effect impossible across a
 * crash. The record is written BEFORE the provider is called, so a process
 * that dies mid-execution leaves evidence that it had started. On restart that
 * evidence is the difference between "safe to retry" and "we do not know what
 * happened" — and the honest answer to the second is to stop and say so, not
 * to try again and hope.
 *
 * Keyed by requester plus command id, because the contract scopes uniqueness
 * that way: "Uniqueness is scoped to the authenticated requester plus
 * commandId."
 *
 * Pure of Electron; the SQLite handle is injected so this is testable against
 * a real database.
 */
import type { Verb } from './protocolTypes';

/** Where an attempt got to. The ordering matters; see `canStart`. */
export type JournalPhase =
  /** Claimed and approved-or-pending, nothing has run. Safe to retry. */
  | 'prepared'
  /** The provider was called. We do NOT know if it took effect. */
  | 'started'
  /** The provider returned and we recorded what it said. */
  | 'completed'
  /** The provider returned an error before any effect. */
  | 'failed'
  /** Started, then lost. Requires a human; never retried automatically. */
  | 'execution-unknown';

export interface JournalRecord {
  requesterUserId: string;
  commandId: string;
  workstationId: string;
  leaseId: string;
  attempt: number;
  verb: Verb;
  /** Digest of the exact command this record belongs to. */
  commandDigest: string;
  phase: JournalPhase;
  approvalStatus: 'pending' | 'approved' | 'denied' | null;
  approvalPolicyRevision: string | null;
  localDecisionId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** The provider's own report, verbatim, once there is one. */
  resultJson: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

/** The minimal better-sqlite3 surface this needs. */
export interface JournalDb {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...a: unknown[]): unknown;
    get(...a: unknown[]): unknown;
    all(...a: unknown[]): unknown[];
  };
}

export const JOURNAL_DDL = `
  CREATE TABLE IF NOT EXISTS gateway_journal (
    requester_user_id        TEXT NOT NULL,
    command_id               TEXT NOT NULL,
    workstation_id           TEXT NOT NULL,
    lease_id                 TEXT NOT NULL,
    attempt                  INTEGER NOT NULL,
    verb                     TEXT NOT NULL,
    command_digest           TEXT NOT NULL,
    phase                    TEXT NOT NULL,
    approval_status          TEXT,
    approval_policy_revision TEXT,
    local_decision_id        TEXT,
    started_at               TEXT,
    finished_at              TEXT,
    result_json              TEXT,
    error_message            TEXT,
    updated_at               TEXT NOT NULL,
    PRIMARY KEY (requester_user_id, command_id)
  );
`;

export interface JournalDeps {
  db: JournalDb;
  now: () => Date;
}

export type StartDecision =
  | { ok: true; attempt: number }
  | { ok: false; reason: string; phase: JournalPhase; replay?: JournalRecord };

export class ExecutionJournal {
  constructor(private readonly deps: JournalDeps) {
    this.deps.db.exec(JOURNAL_DDL);
  }

  get(requesterUserId: string, commandId: string): JournalRecord | null {
    const row = this.deps.db
      .prepare('SELECT * FROM gateway_journal WHERE requester_user_id = ? AND command_id = ?')
      .get(requesterUserId, commandId) as any;
    return row ? rowToRecord(row) : null;
  }

  /**
   * Record that a command has been claimed, before any approval or execution.
   *
   * An exact repeat is idempotent and returns the stored record — the contract
   * requires that "exact retries return the original job". A repeat with a
   * DIFFERENT digest under the same id is a conflict, never an overwrite: the
   * same command id meaning two different things is the one situation where
   * guessing is unforgivable.
   */
  prepare(input: {
    requesterUserId: string; commandId: string; workstationId: string;
    leaseId: string; attempt: number; verb: Verb; commandDigest: string;
    approvalRequired: boolean;
  }): { ok: true; record: JournalRecord } | { ok: false; reason: string } {
    const existing = this.get(input.requesterUserId, input.commandId);
    if (existing) {
      if (existing.commandDigest !== input.commandDigest) {
        return {
          ok: false,
          reason: 'A different command was already journalled under this commandId.',
        };
      }
      return { ok: true, record: existing };
    }
    const now = this.deps.now().toISOString();
    this.deps.db.prepare(`
      INSERT INTO gateway_journal
        (requester_user_id, command_id, workstation_id, lease_id, attempt, verb,
         command_digest, phase, approval_status, approval_policy_revision,
         local_decision_id, started_at, finished_at, result_json, error_message, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, NULL, NULL, NULL, NULL, NULL, NULL, ?)
    `).run(
      input.requesterUserId, input.commandId, input.workstationId, input.leaseId,
      input.attempt, input.verb, input.commandDigest,
      input.approvalRequired ? 'pending' : null, now,
    );
    return { ok: true, record: this.get(input.requesterUserId, input.commandId)! };
  }

  /** Persist the local approval decision against this exact command. */
  recordApproval(input: {
    requesterUserId: string; commandId: string;
    status: 'approved' | 'denied'; policyRevision: string; localDecisionId: string;
  }): { ok: true } | { ok: false; reason: string } {
    const rec = this.get(input.requesterUserId, input.commandId);
    if (!rec) return { ok: false, reason: 'No journal record for this command.' };
    if (rec.phase !== 'prepared') {
      // Approving something already running or finished would let a late
      // click change the authorisation a side effect was performed under.
      return { ok: false, reason: `Cannot record approval once the command is ${rec.phase}.` };
    }
    this.deps.db.prepare(`
      UPDATE gateway_journal
         SET approval_status = ?, approval_policy_revision = ?, local_decision_id = ?, updated_at = ?
       WHERE requester_user_id = ? AND command_id = ?
    `).run(input.status, input.policyRevision, input.localDecisionId,
      this.deps.now().toISOString(), input.requesterUserId, input.commandId);
    return { ok: true };
  }

  /**
   * May this command run now, and mark it started if so.
   *
   * This is the gate that makes "never a second side effect" true. It refuses
   * anything already past `prepared`, so a crash between `markStarted` and the
   * provider returning leaves a record that can never be replayed — which is
   * the point. Recovery is a human path, not an automatic one.
   */
  markStarted(requesterUserId: string, commandId: string): StartDecision {
    const rec = this.get(requesterUserId, commandId);
    if (!rec) return { ok: false, reason: 'No journal record; refusing to execute unjournalled.', phase: 'failed' };

    if (rec.phase === 'started') {
      return {
        ok: false, phase: 'started', replay: rec,
        reason: 'This command was already started and its outcome is unknown. Reconcile it rather than running it again.',
      };
    }
    if (rec.phase === 'completed' || rec.phase === 'failed') {
      // Duplicate identical receipts return the stored outcome.
      return { ok: false, phase: rec.phase, replay: rec, reason: `Already ${rec.phase}.` };
    }
    if (rec.phase === 'execution-unknown') {
      return { ok: false, phase: rec.phase, replay: rec, reason: 'Execution outcome is unknown; manual reconciliation required.' };
    }
    if (rec.approvalStatus === 'denied') {
      return { ok: false, phase: 'failed', reason: 'Local approval was denied.' };
    }
    if (rec.approvalStatus === 'pending') {
      return { ok: false, phase: 'prepared', reason: 'Local approval has not been given.' };
    }

    this.deps.db.prepare(`
      UPDATE gateway_journal SET phase = 'started', started_at = ?, updated_at = ?
       WHERE requester_user_id = ? AND command_id = ?
    `).run(this.deps.now().toISOString(), this.deps.now().toISOString(), requesterUserId, commandId);
    return { ok: true, attempt: rec.attempt };
  }

  /** Record what the provider actually reported. */
  markFinished(input: {
    requesterUserId: string; commandId: string;
    outcome: 'completed' | 'failed'; result?: unknown; errorMessage?: string;
  }): void {
    const now = this.deps.now().toISOString();
    this.deps.db.prepare(`
      UPDATE gateway_journal
         SET phase = ?, finished_at = ?, result_json = ?, error_message = ?, updated_at = ?
       WHERE requester_user_id = ? AND command_id = ?
    `).run(
      input.outcome, now,
      input.result === undefined ? null : JSON.stringify(input.result),
      input.errorMessage ?? null, now, input.requesterUserId, input.commandId,
    );
  }

  /**
   * Mark a started-but-unresolved attempt as unknown.
   *
   * Called on startup for anything left in `started`: the process died between
   * calling the provider and hearing back, so whether the fader moved is
   * genuinely unknown. Saying so is the only honest option.
   */
  reconcileOrphans(): JournalRecord[] {
    const orphans = (this.deps.db
      .prepare("SELECT * FROM gateway_journal WHERE phase = 'started'")
      .all() as any[]).map(rowToRecord);
    const now = this.deps.now().toISOString();
    for (const o of orphans) {
      this.deps.db.prepare(`
        UPDATE gateway_journal SET phase = 'execution-unknown', updated_at = ?
         WHERE requester_user_id = ? AND command_id = ?
      `).run(now, o.requesterUserId, o.commandId);
    }
    return orphans.map((o) => ({ ...o, phase: 'execution-unknown' as JournalPhase }));
  }
}

function rowToRecord(r: any): JournalRecord {
  return {
    requesterUserId: r.requester_user_id,
    commandId: r.command_id,
    workstationId: r.workstation_id,
    leaseId: r.lease_id,
    attempt: r.attempt,
    verb: r.verb,
    commandDigest: r.command_digest,
    phase: r.phase,
    approvalStatus: r.approval_status ?? null,
    approvalPolicyRevision: r.approval_policy_revision ?? null,
    localDecisionId: r.local_decision_id ?? null,
    startedAt: r.started_at ?? null,
    finishedAt: r.finished_at ?? null,
    resultJson: r.result_json ?? null,
    errorMessage: r.error_message ?? null,
    updatedAt: r.updated_at,
  };
}
