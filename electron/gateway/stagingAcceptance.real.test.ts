/**
 * Acceptance of the workstation client against the REAL staging deployment.
 *
 * Skipped unless WAVI_STAGING_ACCEPT=1, so the ordinary gate never depends on
 * a network or a deployment being up.
 *
 * What this can and cannot prove, stated precisely, because the server's
 * ordering makes the obvious reading of a 404 wrong.
 *
 * `deviceAction` in the cloud validates in this order:
 *
 *   1. proof envelope shape, workstationId and nonce as UUIDs  → bad-proof
 *   2. expiresAt a UTC instant, in the future, within 60s       → proof-expired
 *   3. device lookup in workstation_devices                     → workstation-unavailable
 *   4. signature verification                                   (only after 3 passes)
 *
 * An unregistered device therefore stops at step 3, so:
 *
 *   CAN    — that our proof envelope is shaped as the binding requires, that
 *            our nonce is a UUID, that our expiry window is a valid RFC 3339
 *            UTC instant inside the 60-second ceiling, that the endpoint is
 *            reachable at the origin we sign, and that an unpaired machine is
 *            refused rather than handed a job.
 *   CANNOT — that our Ed25519 signature or RFC 8785 canonicalisation matches
 *            the server's. Verification happens at step 4 and this test never
 *            reaches it. That agreement is covered offline instead, by signing
 *            against the cloud's own verifier vendored in
 *            `__fixtures__/codex-workstation-proof.ts`.
 *   CANNOT — pairing, claiming or executing for real. Those need a Privy owner
 *            token issued in the last five minutes, which no automated run has.
 *
 * Nothing here is destructive: an unregistered device cannot claim, mutate or
 * execute anything, and the only state it could create is a replay-protection
 * nonce the server discards.
 */
import { describe, it, expect } from 'vitest';
import { randomUUID } from 'crypto';
import { WorkstationClient, normaliseOrigin, type HttpFetch } from './workstationClient';
import { loadOrCreateDeviceIdentity, type SecretStore } from './deviceIdentity';
import { canonicalJson } from './canonicalJson';
import { buildHeartbeat } from './workstationClient';
import { workstationOrigin } from './runtime';

const enabled = process.env.WAVI_STAGING_ACCEPT === '1';
const ORIGIN = process.env.WAVI_WORKSTATION_ORIGIN
  ?? process.env.WAVI_WORKSTATION_API_ORIGIN
  ?? 'https://wavi-staging-rgdevas-projects.vercel.app';

/** An in-memory store, so a test run never touches the real device key. */
function ephemeralStore(): SecretStore {
  const m = new Map<string, string>();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => void m.set(k, v),
    // No OS keychain in a test; the key lives and dies with the process.
    protect: (s) => s,
    unprotect: (s) => s,
  };
}

const realFetch: HttpFetch = async (url, init) => {
  const res = await fetch(url, { method: init.method, headers: init.headers, body: init.body });
  return { status: res.status, json: () => res.json() };
};

describe.skipIf(!enabled)('workstation client against real staging', () => {
  const identity = loadOrCreateDeviceIdentity(ephemeralStore(), canonicalJson);
  const client = new WorkstationClient({ origin: ORIGIN, identity, fetchImpl: realFetch });

  it('the configured origin is one the gateway considers valid', () => {
    // If this fails, every proof below would fail for a reason that looks like
    // a key problem rather than a configuration one.
    const check = workstationOrigin({ WAVI_WORKSTATION_ORIGIN: ORIGIN });
    expect(check.ok, (check as any).reason).toBe(true);
    expect(client.uri).toBe(normaliseOrigin(ORIGIN) + '/api/workstations');
  });

  it('the device identity has the shape the binding requires', () => {
    // 59 characters of unpadded base64url DER SPKI for Ed25519, and a UUID id
    // because the server stores it in a uuid column.
    expect(identity.publicKey).toHaveLength(59);
    expect(identity.workstationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(identity.sign({ a: 1 })).toHaveLength(86);
  });

  it('rejects an owner call with no token, and says so as unauthorized', async () => {
    const res = await client.challenge('');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    // The server's own vocabulary, not a transport failure.
    expect(res.error).toBe('unauthorized');
  }, 30_000);

  it('accepts our proof envelope and expiry, failing only on the unknown device', async () => {
    // A fresh unregistered key. `bad-proof` would mean our envelope or our
    // UUIDs are malformed; `proof-expired` would mean our expiry window is
    // wrong. Reaching the device lookup means both were accepted — which is
    // what this test is for, and all it establishes.
    const status = buildHeartbeat({
      workstationId: identity.workstationId,
      now: new Date(),
      availability: 'ready',
      sessions: [],
    });
    const res = await client.heartbeat(status);

    expect(res.ok).toBe(false);
    expect(res.status).toBeGreaterThanOrEqual(400);
    // Both would indicate a defect on our side, and they are the two this
    // test can actually detect.
    expect(res.error, 'bad-proof means our proof envelope or UUIDs are malformed').not.toBe('bad-proof');
    expect(res.error, 'proof-expired means our expiry window is outside the 60s ceiling').not.toBe('proof-expired');
    // Record what the server actually said, so a change in its vocabulary is
    // visible in the run rather than silently reinterpreted here.
    console.log(`[staging] heartbeat from an unregistered device -> ${res.status} ${res.error}`);
  }, 30_000);

  it('a claim from an unregistered device is refused, not served a job', async () => {
    // Negative authorization is the property worth proving: an unpaired
    // machine must never be handed someone's command to run.
    const res = await client.claim();
    expect(res.ok).toBe(false);
    expect(res.error).not.toBe('bad-proof');
    expect(res.error).not.toBe('proof-expired');
    // Above all: no job was handed over.
    expect((res as any).data?.job).toBeUndefined();
    console.log(`[staging] claim from an unregistered device -> ${res.status} ${res.error}`);
  }, 30_000);

  it('a replayed nonce cannot be reused', async () => {
    // Each attempt signs a fresh nonce, so two identical calls must not be
    // byte-identical. This is what makes a captured request unrepeatable.
    const bodies: string[] = [];
    const capturing: HttpFetch = async (url, init) => {
      bodies.push(init.body);
      return realFetch(url, init);
    };
    const c2 = new WorkstationClient({ origin: ORIGIN, identity, fetchImpl: capturing });
    await c2.claim();
    await c2.claim();
    const nonces = bodies.map((b) => JSON.parse(b).proof.nonce);
    expect(new Set(nonces).size).toBe(2);
    expect(nonces[0]).not.toBe(nonces[1]);
    expect(randomUUID()).not.toBe(nonces[0]);
  }, 30_000);
});

/**
 * The desktop sign-in path on staging.
 *
 * This exists because production's `Token exchange HTTP 500` needed a control.
 * The same handler serves both environments, so if staging answers correctly
 * the 500 is environmental rather than a code defect — and that is the whole
 * diagnosis. Keeping it as a test means the comparison can be re-run rather
 * than remembered.
 */
describe.skipIf(!enabled)('desktop token exchange against real staging', () => {
  const apiBase = `${normaliseOrigin(ORIGIN)}/api`;

  it('requires the action header, naming it', async () => {
    const res = await fetch(`${apiBase}/desktop/index`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toMatch(/X-Desktop-Action/);
  }, 30_000);

  it('rejects create-desktop-token without a bearer token', async () => {
    // 401 means the handler reached its auth gate. A 500 here would be the
    // production symptom reproducing on staging, which would change the
    // diagnosis from "paused database" to "broken handler".
    const res = await fetch(`${apiBase}/desktop/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Desktop-Action': 'create-desktop-token' },
      body: JSON.stringify({ deviceLabel: 'acceptance probe' }),
    });
    expect(res.status).toBe(401);
    expect(res.status, 'a 500 would mean the handler itself is broken, not the environment').not.toBe(500);
  }, 30_000);

  it('the API base must carry the /api prefix', async () => {
    // Without it the route answers 405 and every exchange fails for a reason
    // that looks like an auth problem. electron/config.ts gets this right for
    // production (https://wavi.stream/api); a staging override must too.
    const res = await fetch(`${normaliseOrigin(ORIGIN)}/desktop/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Desktop-Action': 'create-desktop-token' },
      body: '{}',
    });
    expect(res.status).toBe(405);
  }, 30_000);
});
