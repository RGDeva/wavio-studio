/**
 * The journal, against a real SQLite database.
 *
 * The property under test is the contract's hardest one: "An expired or
 * ambiguous started attempt must never trigger a second side effect." That is
 * a claim about what survives a crash, so these use a real on-disk database
 * and reopen it, rather than a map that would vanish with the process.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
// The root better-sqlite3 is built for Electron's ABI and cannot dlopen under
// plain Node, so these resolve the repo's isolated Node-ABI copy — the same
// harness the other SQLite suites use.
import { NATIVE_SQLITE_PATH, nativeSqliteAvailable } from '../test-helpers/native-sqlite';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Database = nativeSqliteAvailable ? require(NATIVE_SQLITE_PATH) : null;
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ExecutionJournal, type JournalDb } from './journal';

let dir: string;
let db: any;
let clock: Date;
const now = () => clock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wavi-journal-'));
  db = new Database(join(dir, 'j.db'));
  clock = new Date('2026-11-28T10:00:00Z');
});
afterEach(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const mk = () => new ExecutionJournal({ db: db as unknown as JournalDb, now });

const prep = (j: ExecutionJournal, over: Partial<Parameters<ExecutionJournal['prepare']>[0]> = {}) =>
  j.prepare({
    requesterUserId: 'usr_1', commandId: 'cmd_1', workstationId: 'ws_1',
    leaseId: 'lease_1', attempt: 1, verb: 'transport.play',
    commandDigest: 'digest-a', approvalRequired: true, ...over,
  });

const maybeDescribe = nativeSqliteAvailable ? describe : describe.skip;

maybeDescribe('idempotency by requester + commandId', () => {
  it('an exact retry returns the original record', () => {
    const j = mk();
    const a = prep(j);
    const b = prep(j);
    expect(a.ok && b.ok).toBe(true);
    expect(a.ok && b.ok && a.record.updatedAt).toBe(b.ok ? b.record.updatedAt : '');
  });

  it('the same id with a DIFFERENT command is a conflict, never an overwrite', () => {
    // The one case where guessing is unforgivable: one id meaning two things.
    const j = mk();
    prep(j);
    const clash = prep(j, { commandDigest: 'digest-b' });
    expect(clash.ok).toBe(false);
    expect(!clash.ok && clash.reason).toMatch(/different command/i);
  });

  it('the same commandId from a different requester is a separate record', () => {
    // Uniqueness is scoped to requester + commandId, per the contract.
    const j = mk();
    expect(prep(j).ok).toBe(true);
    expect(prep(j, { requesterUserId: 'usr_2', commandDigest: 'digest-b' }).ok).toBe(true);
    expect(j.get('usr_1', 'cmd_1')?.commandDigest).toBe('digest-a');
    expect(j.get('usr_2', 'cmd_1')?.commandDigest).toBe('digest-b');
  });
});

maybeDescribe('approval gates execution', () => {
  it('refuses to start while approval is pending', () => {
    const j = mk();
    prep(j);
    const d = j.markStarted('usr_1', 'cmd_1');
    expect(d.ok).toBe(false);
    expect(!d.ok && d.reason).toMatch(/approval has not been given/);
  });

  it('refuses to start when approval was denied', () => {
    const j = mk();
    prep(j);
    j.recordApproval({ requesterUserId: 'usr_1', commandId: 'cmd_1', status: 'denied', policyRevision: 'pol_1', localDecisionId: 'd1' });
    const d = j.markStarted('usr_1', 'cmd_1');
    expect(d.ok).toBe(false);
    expect(!d.ok && d.reason).toMatch(/denied/);
  });

  it('starts once approved, and records the policy revision', () => {
    const j = mk();
    prep(j);
    j.recordApproval({ requesterUserId: 'usr_1', commandId: 'cmd_1', status: 'approved', policyRevision: 'pol_1', localDecisionId: 'd1' });
    expect(j.markStarted('usr_1', 'cmd_1').ok).toBe(true);
    const rec = j.get('usr_1', 'cmd_1')!;
    expect(rec.phase).toBe('started');
    expect(rec.approvalPolicyRevision).toBe('pol_1');
    expect(rec.localDecisionId).toBe('d1');
  });

  it('refuses a late approval once the command is running', () => {
    // Otherwise a stray click changes the authorisation a side effect
    // already happened under.
    const j = mk();
    prep(j, { approvalRequired: false });
    j.markStarted('usr_1', 'cmd_1');
    const late = j.recordApproval({ requesterUserId: 'usr_1', commandId: 'cmd_1', status: 'approved', policyRevision: 'p', localDecisionId: 'd' });
    expect(late.ok).toBe(false);
  });

  it('a verb needing no approval starts immediately', () => {
    const j = mk();
    prep(j, { approvalRequired: false, verb: 'session.read' });
    expect(j.markStarted('usr_1', 'cmd_1').ok).toBe(true);
  });
});

maybeDescribe('never a second side effect', () => {
  it('refuses to start something already started', () => {
    const j = mk();
    prep(j, { approvalRequired: false });
    expect(j.markStarted('usr_1', 'cmd_1').ok).toBe(true);
    const again = j.markStarted('usr_1', 'cmd_1');
    expect(again.ok).toBe(false);
    expect(!again.ok && again.reason).toMatch(/already started/i);
  });

  it('returns the stored outcome for a completed command instead of rerunning', () => {
    const j = mk();
    prep(j, { approvalRequired: false });
    j.markStarted('usr_1', 'cmd_1');
    j.markFinished({ requesterUserId: 'usr_1', commandId: 'cmd_1', outcome: 'completed', result: { moved: true } });
    const again = j.markStarted('usr_1', 'cmd_1');
    expect(again.ok).toBe(false);
    expect(!again.ok && again.replay?.phase).toBe('completed');
    expect(!again.ok && JSON.parse(again.replay!.resultJson!)).toEqual({ moved: true });
  });

  it('SURVIVES A CRASH: a started record reopens as started, then becomes execution-unknown', () => {
    // The whole point of durability. Write, drop the handle as a crash would,
    // reopen the same file.
    const j1 = mk();
    prep(j1, { approvalRequired: false });
    j1.markStarted('usr_1', 'cmd_1');
    db.close();

    db = new Database(join(dir, 'j.db'));
    const j2 = mk();
    expect(j2.get('usr_1', 'cmd_1')?.phase).toBe('started');

    const orphans = j2.reconcileOrphans();
    expect(orphans).toHaveLength(1);
    expect(j2.get('usr_1', 'cmd_1')?.phase).toBe('execution-unknown');

    // And it can never be retried automatically.
    const retry = j2.markStarted('usr_1', 'cmd_1');
    expect(retry.ok).toBe(false);
    expect(!retry.ok && retry.reason).toMatch(/manual reconciliation/);
  });

  it('refuses to execute anything that was never journalled', () => {
    const j = mk();
    const d = j.markStarted('usr_1', 'never-seen');
    expect(d.ok).toBe(false);
    expect(!d.ok && d.reason).toMatch(/unjournalled/);
  });

  it('leaves a prepared record retryable — nothing ran', () => {
    const j = mk();
    prep(j, { approvalRequired: false });
    db.close();
    db = new Database(join(dir, 'j.db'));
    const j2 = mk();
    expect(j2.reconcileOrphans()).toHaveLength(0);   // prepared is not orphaned
    expect(j2.markStarted('usr_1', 'cmd_1').ok).toBe(true);
  });
});

maybeDescribe('failures are recorded as failures', () => {
  it('stores the provider error and does not allow a rerun', () => {
    const j = mk();
    prep(j, { approvalRequired: false });
    j.markStarted('usr_1', 'cmd_1');
    j.markFinished({ requesterUserId: 'usr_1', commandId: 'cmd_1', outcome: 'failed', errorMessage: 'Live not reachable' });
    const rec = j.get('usr_1', 'cmd_1')!;
    expect(rec.phase).toBe('failed');
    expect(rec.errorMessage).toBe('Live not reachable');
    expect(j.markStarted('usr_1', 'cmd_1').ok).toBe(false);
  });
});
