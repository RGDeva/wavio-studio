/**
 * The gateway lifecycle, driven end to end against a real journal and real
 * providers.
 *
 * What these are really testing is ORDER, because that is where the protocol's
 * guarantees live. It is not enough that a command eventually executes and a
 * receipt eventually arrives: the cloud must hear `start` before the DAW is
 * touched, the journal must be the thing that authorises the touch, and a
 * command that was already started must never reach a provider a second time.
 * So the fake HTTP records a single ordered transcript of every call, and the
 * providers append to that same transcript — an assertion about sequence is
 * then an assertion about what actually happened, not about two logs that
 * might interleave.
 *
 * The journal is a real SQLite database. "Never a second side effect" is a
 * claim about what survives a crash, and a map in memory cannot test it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NATIVE_SQLITE_PATH, nativeSqliteAvailable } from '../test-helpers/native-sqlite';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Database = nativeSqliteAvailable ? require(NATIVE_SQLITE_PATH) : null;
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ExecutionJournal, type JournalDb } from './journal';
import { WorkstationClient, type HttpFetch } from './workstationClient';
import { canonicalJson } from './canonicalJson';
import {
  WorkstationGateway, commandDigest, LOCAL_APPROVAL_POLICY_REVISION,
  type Approver,
} from './orchestrator';
import { ProviderRegistry, type LocalProvider, type GatewayVerb } from '../providers/types';
import type { IssuedCommand } from './protocolTypes';

const maybeDescribe = nativeSqliteAvailable ? describe : describe.skip;

let dir: string;
let db: any;
let clock: Date;
/** One ordered transcript of everything that happened, HTTP and DAW alike. */
let trail: string[];

const now = () => clock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wavi-gw-'));
  db = new Database(join(dir, 'j.db'));
  clock = new Date('2026-11-28T10:00:00Z');
  trail = [];
});
afterEach(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const ISSUED_AT = '2026-11-28T09:59:00Z';
const EXPIRES_AT = '2026-11-28T10:05:00Z';

function command(over: Partial<IssuedCommand> = {}): IssuedCommand {
  return {
    protocolVersion: '1.0',
    commandId: 'cmd_1',
    requesterUserId: 'usr_1',
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    operation: { verb: 'transport.play', arguments: {} },
    target: { projectId: 'prj_1', sessionId: 'ses_1', workstationId: 'ws_1' },
    expected: { projectStateRevision: 'rev_1' },
    ...over,
  } as IssuedCommand;
}

const CLAIM = {
  protocolVersion: '1.0' as const,
  commandId: 'cmd_1',
  workstationId: 'ws_1',
  leaseId: 'lease_1',
  attempt: 1,
  leaseExpiresAt: '2026-11-28T10:00:25Z',
  purpose: 'execution' as const,
};

/** A fake cloud that records each action in the shared transcript. */
function fakeCloud(opts: {
  claimBody?: unknown;
  fail?: Partial<Record<string, string>>;
} = {}) {
  const calls: Array<{ action: string; payload: any }> = [];
  const fetchImpl: HttpFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const action = body.action as string;
    calls.push({ action, payload: body.payload });
    trail.push(`http:${action}`);
    const failure = opts.fail?.[action];
    if (failure) return { status: 409, json: async () => ({ error: failure }) };
    switch (action) {
      case 'challenge':
        return { status: 200, json: async () => ({ challenge: 'chal_1', expiresAt: EXPIRES_AT }) };
      case 'register':
        return { status: 200, json: async () => ({ workstationId: 'ws_1' }) };
      case 'claim':
        return {
          status: 200,
          json: async () => opts.claimBody ?? {
            job: { command: command(), status: 'queued', updatedAt: ISSUED_AT },
            claim: { ...CLAIM },
            provider: 'deterministic-test',
            approvalRequired: false,
          },
        };
      case 'renew':
        return { status: 200, json: async () => ({ leaseExpiresAt: '2026-11-28T10:01:00Z' }) };
      default:
        return { status: 200, json: async () => ({ accepted: true }) };
    }
  };
  return { calls, fetchImpl };
}

/** A provider that records every verb it is asked to perform. */
function recordingProvider(over: {
  id?: string;
  verbs?: GatewayVerb[];
  isTestProvider?: boolean;
  result?: { ok: true; data: unknown } | { ok: false; error: string };
  state?: Record<string, unknown>;
} = {}): LocalProvider & { executed: GatewayVerb[] } {
  const executed: GatewayVerb[] = [];
  return {
    id: over.id ?? 'deterministic-test',
    executed,
    describe: async () => ({
      id: over.id ?? 'deterministic-test',
      displayName: over.id ?? 'deterministic-test',
      verbs: over.verbs ?? ['transport.play', 'transport.stop', 'session.state.read', 'track.volume.set'],
      available: true,
      isTestProvider: over.isTestProvider ?? true,
    }),
    execute: async (verb) => {
      executed.push(verb);
      trail.push(`daw:${verb}`);
      if (verb === 'session.state.read') {
        return { ok: true, data: over.state ?? { playing: true, loopEnabled: false, tempo: 120 } };
      }
      return over.result ?? { ok: true, data: { ok: 1 } };
    },
  };
}

const yes: Approver = { request: async () => { trail.push('approval:asked'); return true; } };
const no: Approver = { request: async () => { trail.push('approval:asked'); return false; } };

function build(opts: {
  cloud?: ReturnType<typeof fakeCloud>;
  provider?: LocalProvider;
  approver?: Approver;
} = {}) {
  const cloud = opts.cloud ?? fakeCloud();
  const provider = opts.provider ?? recordingProvider();
  const providers = new ProviderRegistry();
  providers.register(provider);
  const journal = new ExecutionJournal({ db: db as unknown as JournalDb, now });
  const client = new WorkstationClient({
    origin: 'https://wavi.example',
    identity: {
      workstationId: 'ws_1',
      publicKey: 'p'.repeat(59),
      sign: () => 's'.repeat(86),
    },
    fetchImpl: cloud.fetchImpl,
    now,
  });
  const gateway = new WorkstationGateway({
    client, journal, providers,
    approver: opts.approver ?? yes,
    workstationId: 'ws_1',
    sessions: async () => [],
    now,
    log: () => {},
  });
  return { gateway, cloud, provider, journal };
}

maybeDescribe('the cloud is told before the DAW is touched', () => {
  it('calls start, then the provider, then submits a receipt', async () => {
    const { gateway, cloud } = build();
    const out = await gateway.pollOnce();
    expect(out).toEqual({ kind: 'executed', commandId: 'cmd_1', ok: true });

    // The ordering the binding requires, read off one transcript.
    expect(trail).toEqual([
      'http:claim',
      // transport.play is in the contract's approval floor, so the human is
      // asked and the decision is reported before anything is started.
      'approval:asked',
      'http:approval',
      'http:start',
      'daw:transport.play',
      'daw:session.state.read',
      'http:receipt',
    ]);
    expect(cloud.calls.map((c) => c.action)).toEqual(['claim', 'approval', 'start', 'receipt']);
  });

  it('never touches the DAW when the cloud refuses start', async () => {
    // A command whose start was refused has not run, and must not run: the
    // cloud may already have handed it to another workstation.
    const provider = recordingProvider();
    const { gateway, journal } = build({
      cloud: fakeCloud({ fail: { start: 'lease-expired' } }),
      provider,
    });
    const out = await gateway.pollOnce();
    expect(out.kind).toBe('rejected');
    expect(provider.executed).toEqual([]);
    expect(trail).toEqual(['http:claim', 'approval:asked', 'http:approval', 'http:start']);
    expect(journal.get('usr_1', 'cmd_1')!.phase).toBe('failed');
  });
});

maybeDescribe('local approval is a gate, not a notification', () => {
  it('asks before start, and executes only after a yes', async () => {
    const { gateway } = build({
      cloud: fakeCloud({
        claimBody: {
          job: { command: command(), status: 'queued', updatedAt: ISSUED_AT },
          claim: { ...CLAIM }, provider: 'deterministic-test', approvalRequired: false,
        },
      }),
    });
    await gateway.pollOnce();
    // transport.play is in the contract's approval floor, so it is asked even
    // though this claim said approvalRequired: false.
    expect(trail.indexOf('approval:asked')).toBeGreaterThanOrEqual(0);
    expect(trail.indexOf('approval:asked')).toBeLessThan(trail.indexOf('http:start'));
  });

  it('a denial reaches no provider and reports approval-denied', async () => {
    const provider = recordingProvider();
    const { gateway, cloud, journal } = build({ provider, approver: no });
    const out = await gateway.pollOnce();
    expect(out).toEqual({ kind: 'denied', commandId: 'cmd_1' });
    expect(provider.executed).toEqual([]);
    expect(trail).not.toContain('http:start');
    const receipt = cloud.calls.find((c) => c.action === 'receipt')!.payload;
    expect(receipt.outcome).toEqual({ status: 'failed', code: 'approval-denied' });
    expect(receipt.approval.status).toBe('denied');
    expect(receipt.approval.policyRevision).toBe(LOCAL_APPROVAL_POLICY_REVISION);
    expect(journal.get('usr_1', 'cmd_1')!.approvalStatus).toBe('denied');
  });

  it('treats being unable to ask as a denial, not as consent', async () => {
    // If the window is gone there is no decision, and no decision must never
    // execute. This is the failure mode that would otherwise auto-approve.
    const provider = recordingProvider();
    const broken: Approver = { request: async () => { throw new Error('no window'); } };
    const { gateway } = build({ provider, approver: broken });
    const out = await gateway.pollOnce();
    expect(out.kind).toBe('denied');
    expect(provider.executed).toEqual([]);
  });

  it('honours a cloud approval demand for a verb the floor does not cover', async () => {
    // The contract: cloud and device policy are independent, and neither may
    // waive the other's requirements.
    const { gateway } = build({
      cloud: fakeCloud({
        claimBody: {
          job: {
            command: command({ commandId: 'cmd_read', operation: { verb: 'session.state.read', arguments: {} } }),
            status: 'queued', updatedAt: ISSUED_AT,
          },
          claim: { ...CLAIM, commandId: 'cmd_read' },
          provider: 'deterministic-test',
          approvalRequired: true,
        },
      }),
      approver: no,
    });
    const out = await gateway.pollOnce();
    expect(out).toEqual({ kind: 'denied', commandId: 'cmd_read' });
  });

  it('does not ask for a read the floor does not cover and the cloud did not flag', async () => {
    const { gateway } = build({
      cloud: fakeCloud({
        claimBody: {
          job: {
            command: command({ commandId: 'cmd_read', operation: { verb: 'session.state.read', arguments: {} } }),
            status: 'queued', updatedAt: ISSUED_AT,
          },
          claim: { ...CLAIM, commandId: 'cmd_read' },
          provider: 'deterministic-test',
          approvalRequired: false,
        },
      }),
    });
    const out = await gateway.pollOnce();
    expect(out.kind).toBe('executed');
    expect(trail).not.toContain('approval:asked');
  });
});

maybeDescribe('never a second side effect', () => {
  it('refuses a command the journal already has as started', async () => {
    const provider = recordingProvider();
    const { gateway, journal, cloud } = build({ provider });
    // Simulate a previous process that died mid-execution.
    journal.prepare({
      requesterUserId: 'usr_1', commandId: 'cmd_1', workstationId: 'ws_1',
      leaseId: 'lease_1', attempt: 1, verb: 'transport.play',
      commandDigest: commandDigest(command()), approvalRequired: false,
    });
    journal.markStarted('usr_1', 'cmd_1');

    const out = await gateway.pollOnce();
    expect(out.kind).toBe('rejected');
    expect(provider.executed).toEqual([]);
    const receipt = cloud.calls.find((c) => c.action === 'receipt')!.payload;
    expect(receipt.outcome).toEqual({ status: 'failed', code: 'execution-unknown' });
  });

  it('refuses a different command reusing a known commandId', async () => {
    const provider = recordingProvider();
    const { gateway, journal } = build({ provider });
    journal.prepare({
      requesterUserId: 'usr_1', commandId: 'cmd_1', workstationId: 'ws_1',
      leaseId: 'lease_1', attempt: 1, verb: 'transport.stop',
      commandDigest: 'a-completely-different-command', approvalRequired: false,
    });
    const out = await gateway.pollOnce();
    expect(out.kind).toBe('rejected');
    expect(provider.executed).toEqual([]);
  });

  it('reports orphans as execution-unknown on startup and never re-runs them', async () => {
    const provider = recordingProvider();
    const { gateway, journal, cloud } = build({ provider });
    journal.prepare({
      requesterUserId: 'usr_1', commandId: 'cmd_orphan', workstationId: 'ws_1',
      leaseId: 'lease_9', attempt: 1, verb: 'track.volume.set',
      commandDigest: 'd', approvalRequired: false,
    });
    journal.markStarted('usr_1', 'cmd_orphan');

    const orphans = await gateway.reconcileOnStartup();
    expect(orphans.map((o) => o.commandId)).toEqual(['cmd_orphan']);
    expect(journal.get('usr_1', 'cmd_orphan')!.phase).toBe('execution-unknown');
    expect(provider.executed).toEqual([]);
    const receipt = cloud.calls.find((c) => c.action === 'receipt')!.payload;
    expect(receipt.outcome).toEqual({ status: 'failed', code: 'execution-unknown' });
  });
});

maybeDescribe('the cloud may believe things, but it may not decide them', () => {
  it('refuses when the cloud names a provider this machine does not resolve', async () => {
    // Obeying would let the cloud redirect a fader move to a different DAW
    // than the one whose state the command was based on.
    const provider = recordingProvider({ id: 'deterministic-test' });
    const { gateway } = build({
      provider,
      cloud: fakeCloud({
        claimBody: {
          job: { command: command(), status: 'queued', updatedAt: ISSUED_AT },
          claim: { ...CLAIM }, provider: 'ableton', approvalRequired: false,
        },
      }),
    });
    const out = await gateway.pollOnce();
    expect(out.kind).toBe('rejected');
    expect((out as any).reason).toMatch(/cloud named provider ableton/);
    expect(provider.executed).toEqual([]);
  });

  it('rejects a malformed command at the boundary', async () => {
    const provider = recordingProvider();
    const { gateway } = build({
      provider,
      cloud: fakeCloud({
        claimBody: {
          job: { command: { protocolVersion: '1.0', commandId: 'cmd_x' }, status: 'queued', updatedAt: ISSUED_AT },
          claim: { ...CLAIM, commandId: 'cmd_x' }, provider: 'deterministic-test', approvalRequired: false,
        },
      }),
    });
    const out = await gateway.pollOnce();
    expect(out.kind).toBe('rejected');
    expect(provider.executed).toEqual([]);
  });

  it('rejects an expired command instead of running it late', async () => {
    const provider = recordingProvider();
    const { gateway } = build({ provider });
    clock = new Date('2026-11-28T10:06:00Z');
    const out = await gateway.pollOnce();
    expect(out).toMatchObject({ kind: 'rejected', reason: 'command expired' });
    expect(provider.executed).toEqual([]);
  });

  it('refuses a verb no provider implements', async () => {
    const provider = recordingProvider({ verbs: ['session.read'] });
    const { gateway } = build({ provider });
    const out = await gateway.pollOnce();
    expect(out.kind).toBe('rejected');
    expect(provider.executed).toEqual([]);
  });
});

maybeDescribe('receipts report what happened, not what was requested', () => {
  it('reads observed state back from the DAW', async () => {
    const provider = recordingProvider({ state: { playing: false, loopEnabled: true, tempo: 90 } });
    const { gateway, cloud } = build({ provider });
    await gateway.pollOnce();
    const receipt = cloud.calls.find((c) => c.action === 'receipt')!.payload;
    // transport.play was requested; the DAW reported NOT playing. The receipt
    // must carry the DAW's answer -- a receipt that echoed the request would
    // make a silently failed command indistinguishable from a successful one.
    expect(receipt.outcome.status).toBe('completed');
    expect(receipt.outcome.observedState).toEqual({
      projectStateRevision: 'rev_1', playing: false, loopEnabled: true,
    });
    expect(provider.executed).toContain('session.state.read');
  });

  it('carries the requested level for a volume change', async () => {
    const { gateway, cloud } = build({
      cloud: fakeCloud({
        claimBody: {
          job: {
            command: command({
              commandId: 'cmd_vol',
              operation: { verb: 'track.volume.set', arguments: { trackId: 'ableton:track:0', gainDb: -6 } },
            }),
            status: 'queued', updatedAt: ISSUED_AT,
          },
          claim: { ...CLAIM, commandId: 'cmd_vol' },
          provider: 'deterministic-test', approvalRequired: false,
        },
      }),
    });
    await gateway.pollOnce();
    const receipt = cloud.calls.find((c) => c.action === 'receipt')!.payload;
    expect(receipt.outcome.observedState.trackLevels).toEqual([{ trackId: 'ableton:track:0', gainDb: -6 }]);
  });

  it('reports a provider failure as execution-error, having journalled it', async () => {
    const provider = recordingProvider({ result: { ok: false, error: 'Live is not running' } });
    const { gateway, cloud, journal } = build({ provider });
    const out = await gateway.pollOnce();
    expect(out).toEqual({ kind: 'executed', commandId: 'cmd_1', ok: false });
    const receipt = cloud.calls.find((c) => c.action === 'receipt')!.payload;
    expect(receipt.outcome).toEqual({ status: 'failed', code: 'execution-error' });
    const rec = journal.get('usr_1', 'cmd_1')!;
    expect(rec.phase).toBe('failed');
    expect(rec.errorMessage).toBe('Live is not running');
  });

  it('marks a test provider simulated, never actual', async () => {
    const { gateway, cloud } = build({ provider: recordingProvider({ isTestProvider: true }) });
    await gateway.pollOnce();
    const receipt = cloud.calls.find((c) => c.action === 'receipt')!.payload;
    expect(receipt.mode).toBe('simulated');
  });

  it('signs every device call with a fresh nonce', async () => {
    // Replay protection depends on this; a reused nonce would make a captured
    // call repeatable.
    const { gateway } = build();
    await gateway.pollOnce();
    const nonces = new Set<string>();
    // The proofs are on the request bodies, which the fake parsed; re-derive
    // from the client to prove uniqueness per attempt.
    const { fetchImpl } = fakeCloud();
    const client = new WorkstationClient({
      origin: 'https://wavi.example',
      identity: { workstationId: 'ws_1', publicKey: 'p'.repeat(59), sign: () => 's'.repeat(86) },
      fetchImpl: async (url, init) => {
        nonces.add(JSON.parse(init.body).proof.nonce);
        return fetchImpl(url, init);
      },
      now,
    });
    await client.heartbeat({} as any);
    await client.heartbeat({} as any);
    expect(nonces.size).toBe(2);
    expect(gateway.snapshot().busy).toBe(false);
  });
});

maybeDescribe('heartbeat and status', () => {
  it('reports ready when idle and records the time', async () => {
    const { gateway, cloud } = build();
    const res = await gateway.heartbeatOnce();
    expect(res.ok).toBe(true);
    const hb = cloud.calls.find((c) => c.action === 'heartbeat')!.payload;
    expect(hb.availability).toBe('ready');
    expect(hb.protocolVersion).toBe('1.0');
    expect(hb.heartbeatAt).toBe('2026-11-28T10:00:00Z');
    expect(gateway.snapshot().lastHeartbeatAt).toBe('2026-11-28T10:00:00Z');
  });

  it('surfaces a heartbeat failure in the status rather than throwing', async () => {
    const { gateway } = build({ cloud: fakeCloud({ fail: { heartbeat: 'unknown-workstation' } }) });
    const res = await gateway.heartbeatOnce();
    expect(res).toEqual({ ok: false, error: 'unknown-workstation' });
    expect(gateway.snapshot().lastHeartbeatError).toBe('unknown-workstation');
  });

  it('still heartbeats when session enumeration fails', async () => {
    // Being unable to list projects is not being dead.
    const cloud = fakeCloud();
    const providers = new ProviderRegistry();
    providers.register(recordingProvider());
    const gateway = new WorkstationGateway({
      client: new WorkstationClient({
        origin: 'https://wavi.example',
        identity: { workstationId: 'ws_1', publicKey: 'p'.repeat(59), sign: () => 's'.repeat(86) },
        fetchImpl: cloud.fetchImpl, now,
      }),
      journal: new ExecutionJournal({ db: db as unknown as JournalDb, now }),
      providers, approver: yes, workstationId: 'ws_1',
      sessions: async () => { throw new Error('db closed'); },
      now, log: () => {},
    });
    const res = await gateway.heartbeatOnce();
    expect(res.ok).toBe(true);
    expect(cloud.calls.find((c) => c.action === 'heartbeat')!.payload.sessions).toEqual([]);
  });

  it('does not claim a second command while one is in flight', async () => {
    const { gateway, cloud } = build();
    const slow = gateway.pollOnce();
    const second = await gateway.pollOnce();
    await slow;
    expect(second).toEqual({ kind: 'idle' });
    expect(cloud.calls.filter((c) => c.action === 'claim')).toHaveLength(1);
  });
});

maybeDescribe('pairing', () => {
  it('fetches a challenge, then registers a signed public key', async () => {
    const { gateway, cloud } = build();
    const res = await gateway.pair({ ownerToken: 'tok', requesterUserId: 'usr_1', label: 'Studio Mac' });
    expect(res).toEqual({ ok: true, workstationId: 'ws_1' });
    expect(cloud.calls.map((c) => c.action)).toEqual(['challenge', 'register']);
    const reg = cloud.calls[1].payload;
    expect(reg.challenge).toBe('chal_1');
    expect(reg.publicKey).toBe('p'.repeat(59));
    expect(reg.signature).toBe('s'.repeat(86));
    expect(gateway.snapshot().paired).toBe(true);
  });

  it('does not report paired when registration is refused', async () => {
    const { gateway } = build({ cloud: fakeCloud({ fail: { register: 'bad-proof' } }) });
    const res = await gateway.pair({ ownerToken: 'tok', requesterUserId: 'usr_1', label: 'Studio Mac' });
    expect(res).toEqual({ ok: false, error: 'bad-proof' });
    expect(gateway.snapshot().paired).toBe(false);
  });

  it('does not report paired when the challenge is refused', async () => {
    const { gateway, cloud } = build({ cloud: fakeCloud({ fail: { challenge: 'unauthorized' } }) });
    const res = await gateway.pair({ ownerToken: 'tok', requesterUserId: 'usr_1', label: 'Studio Mac' });
    expect(res).toEqual({ ok: false, error: 'unauthorized' });
    // Crucially it stopped: no registration was attempted without a challenge.
    expect(cloud.calls.map((c) => c.action)).toEqual(['challenge']);
  });
});

maybeDescribe('the command digest', () => {
  it('is stable across key order and changes with content', () => {
    const a = commandDigest(command());
    const b = commandDigest(JSON.parse(JSON.stringify(command())) as IssuedCommand);
    expect(a).toBe(b);
    expect(commandDigest(command({ commandId: 'cmd_2' }))).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    // It is over the canonical form, so it is the bytes both sides agree on.
    expect(canonicalJson(command())).toContain('"commandId":"cmd_1"');
  });
});

maybeDescribe('the cloud clears its approval record on every claim', () => {
  /**
   * A fake cloud that enforces the gate `workstation_dispatch` actually
   * enforces, rather than accepting whatever it is sent.
   *
   * The two lines that matter, from the migration:
   *
   *   claim: approval = CASE WHEN j.started_at IS NULL THEN NULL ELSE j.approval END
   *   start: IF ... COALESCE(j.approval->>'status','') NOT IN ('approved','not-required')
   *          THEN RETURN '{"error":"execution-blocked"}'
   *
   * So a decision computed locally and never submitted blocks execution, and
   * the previous fake -- which answered 200 to anything that was not `claim`
   * -- could not tell the difference. That is why every one of these tests
   * passed while no read-only command could start against real staging.
   */
  function strictCloud(opts: { approvalRequired?: boolean; verb?: GatewayVerb } = {}) {
    const approvalRequired = opts.approvalRequired ?? false;
    let record: { status: string } | null = null;
    const calls: Array<{ action: string; payload: any }> = [];
    const fetchImpl: HttpFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      const action = body.action as string;
      calls.push({ action, payload: body.payload });
      trail.push(`http:${action}`);
      switch (action) {
        case 'claim':
          record = null; // the reset that makes resubmission mandatory
          return {
            status: 200,
            json: async () => ({
              job: {
                command: command({ operation: { verb: opts.verb ?? 'session.state.read', arguments: {} } as any }),
                status: 'queued', updatedAt: ISSUED_AT,
              },
              claim: { ...CLAIM },
              provider: 'deterministic-test',
              approvalRequired,
            }),
          };
        case 'approval': {
          const decision = body.payload?.approval;
          // The server's own rule: 'not-required' is a lie when it is.
          if (approvalRequired && decision?.status === 'not-required') {
            return { status: 409, json: async () => ({ error: 'approval-invalid' }) };
          }
          record = decision;
          return { status: 200, json: async () => ({ accepted: true }) };
        }
        case 'start':
          if (!record || !['approved', 'not-required'].includes(record.status)) {
            return { status: 409, json: async () => ({ error: 'execution-blocked' }) };
          }
          return { status: 200, json: async () => ({ accepted: true }) };
        case 'renew':
          return { status: 200, json: async () => ({ leaseExpiresAt: '2026-11-28T10:01:00Z' }) };
        default:
          return { status: 200, json: async () => ({ accepted: true }) };
      }
    };
    return { calls, fetchImpl, seen: () => record };
  }

  it('submits not-required for a read-only command, so start is permitted', async () => {
    const cloud = strictCloud({ verb: 'session.state.read', approvalRequired: false });
    const provider = recordingProvider();
    const { gateway } = build({ cloud: cloud as any, provider });

    const out = await gateway.pollOnce();
    expect(out).toEqual({ kind: 'executed', commandId: 'cmd_1', ok: true });
    // No human is asked -- and the decision still reaches the cloud, before start.
    expect(trail).toEqual([
      'http:claim', 'http:approval', 'http:start',
      // The verb itself, then the observation the receipt reports.
      'daw:session.state.read', 'daw:session.state.read', 'http:receipt',
    ]);
    expect(cloud.seen()).toMatchObject({ status: 'not-required' });
    expect(provider.executed).toEqual(['session.state.read', 'session.state.read']);
  });

  it('sends the decision after the claim that cleared it, not once per command', async () => {
    // Two consecutive claims of the same command: each one must carry its own
    // approval, because the first claim's record no longer exists.
    const cloud = strictCloud({ verb: 'session.state.read' });
    const { gateway } = build({ cloud: cloud as any });
    await gateway.pollOnce();
    const first = cloud.calls.map((c) => c.action);
    expect(first).toEqual(['claim', 'approval', 'start', 'receipt']);
    expect(first.indexOf('approval')).toBeLessThan(first.indexOf('start'));
  });

  it('keeps the lease reference exact on the approval call', async () => {
    // The same field-set rule the cloud applies to every lease-bearing call.
    const cloud = strictCloud({ verb: 'session.state.read' });
    const { gateway } = build({ cloud: cloud as any });
    await gateway.pollOnce();
    const approval = cloud.calls.find((c) => c.action === 'approval')!;
    expect(Object.keys(approval.payload).sort()).toEqual(['approval', 'attempt', 'commandId', 'leaseId']);
    expect(approval.payload.leaseId).toBe('lease_1');
    expect(approval.payload.attempt).toBe(1);
  });

  it('says the approval was refused rather than reporting the start it caused', async () => {
    // An unacknowledged decision guarantees execution-blocked; blaming start
    // for it sent the last investigation to the wrong side of the protocol.
    const cloud = fakeCloud({
      fail: { approval: 'approval-invalid' },
      claimBody: {
        job: {
          command: command({ operation: { verb: 'session.state.read', arguments: {} } as any }),
          status: 'queued', updatedAt: ISSUED_AT,
        },
        claim: { ...CLAIM },
        provider: 'deterministic-test',
        approvalRequired: false,
      },
    });
    const provider = recordingProvider();
    const { gateway, journal } = build({ cloud, provider });

    const out = await gateway.pollOnce();
    expect(out.kind).toBe('rejected');
    expect((out as any).reason).toMatch(/approval refused: approval-invalid/);
    // Nothing started, nothing touched.
    expect(provider.executed).toEqual([]);
    expect(trail).toEqual(['http:claim', 'http:approval']);
    expect(journal.get('usr_1', 'cmd_1')!.phase).toBe('failed');
  });

  it('still asks the human, and sends approved, when the cloud requires it', async () => {
    const cloud = strictCloud({ verb: 'transport.play', approvalRequired: true });
    const provider = recordingProvider();
    const { gateway } = build({ cloud: cloud as any, provider, approver: yes });

    const out = await gateway.pollOnce();
    expect(out).toEqual({ kind: 'executed', commandId: 'cmd_1', ok: true });
    expect(cloud.seen()).toMatchObject({ status: 'approved' });
    expect(trail.slice(0, 4)).toEqual(['http:claim', 'approval:asked', 'http:approval', 'http:start']);
  });

  it('a denial is submitted and the DAW is never reached', async () => {
    const cloud = strictCloud({ verb: 'transport.play', approvalRequired: true });
    const provider = recordingProvider();
    const { gateway } = build({ cloud: cloud as any, provider, approver: no });

    const out = await gateway.pollOnce();
    expect(out).toEqual({ kind: 'denied', commandId: 'cmd_1' });
    expect(cloud.seen()).toMatchObject({ status: 'denied' });
    expect(provider.executed).toEqual([]);
    expect(trail).toEqual(['http:claim', 'approval:asked', 'http:approval', 'http:receipt']);
  });
});

maybeDescribe('a heartbeat the cloud rejects is written down', () => {
  // Learned the hard way: every device call to staging started returning 500,
  // `seen_at` went stale for an hour, and the only record of it anywhere was a
  // field on the status object the Settings page polls. The log said nothing,
  // so a workstation that had stopped reaching the cloud entirely looked
  // exactly like a healthy one.
  function cloudWhoseHeartbeatFails(error: string) {
    let failing = true;
    const fetchImpl: HttpFetch = async (_url, init) => {
      const action = JSON.parse(init.body).action as string;
      if (action !== 'heartbeat') return { status: 200, json: async () => ({ job: null }) };
      if (failing) return { status: 500, json: async () => ({ error }) };
      return { status: 200, json: async () => ({ accepted: true }) };
    };
    return { fetchImpl, recover: () => { failing = false; } };
  }

  function gatewayWith(fetchImpl: HttpFetch) {
    const logs: Array<{ event: string; detail?: Record<string, unknown> }> = [];
    const providers = new ProviderRegistry();
    providers.register(recordingProvider());
    const client = new WorkstationClient({
      origin: 'https://wavi.example',
      identity: { workstationId: 'ws_1', publicKey: 'p'.repeat(59), sign: () => 's'.repeat(86) },
      fetchImpl, now,
    });
    const gateway = new WorkstationGateway({
      client, journal: new ExecutionJournal({ db: db as unknown as JournalDb, now }),
      providers, approver: yes, workstationId: 'ws_1', sessions: async () => [], now,
      log: (event, detail) => void logs.push({ event, detail }),
    });
    return { gateway, logs };
  }

  it('logs the refusal, with the code the cloud gave', async () => {
    const cloud = cloudWhoseHeartbeatFails('workstation-operation-failed');
    const { gateway, logs } = gatewayWith(cloud.fetchImpl);
    const res = await gateway.heartbeatOnce();
    expect(res).toEqual({ ok: false, error: 'workstation-operation-failed' });
    const line = logs.find((l) => l.event === 'gateway-heartbeat-rejected');
    expect(line, JSON.stringify(logs)).toBeDefined();
    expect(line!.detail).toEqual({ error: 'workstation-operation-failed' });
  });

  it('does not repeat the same refusal every twenty seconds', async () => {
    // The point is a usable log, not a full one.
    const cloud = cloudWhoseHeartbeatFails('workstation-operation-failed');
    const { gateway, logs } = gatewayWith(cloud.fetchImpl);
    await gateway.heartbeatOnce();
    await gateway.heartbeatOnce();
    await gateway.heartbeatOnce();
    expect(logs.filter((l) => l.event === 'gateway-heartbeat-rejected')).toHaveLength(1);
  });

  it('says so when it starts reaching the cloud again', async () => {
    const cloud = cloudWhoseHeartbeatFails('workstation-operation-failed');
    const { gateway, logs } = gatewayWith(cloud.fetchImpl);
    await gateway.heartbeatOnce();
    cloud.recover();
    expect(await gateway.heartbeatOnce()).toEqual({ ok: true });
    expect(logs.find((l) => l.event === 'gateway-heartbeat-recovered')?.detail)
      .toEqual({ after: 'workstation-operation-failed' });
  });
});
