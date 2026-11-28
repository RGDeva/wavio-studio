/**
 * Conformance against the cloud's own verifier.
 *
 * A client that signs requests is only correct if the server accepts them, and
 * the server is not reachable from here. So rather than assert that my
 * signing agrees with my reading of the binding — which would prove nothing —
 * these tests verify every signature with the cloud's **actual**
 * `validWorkstationSignature`, vendored verbatim as a fixture.
 *
 * That catches the whole class of failure this is prone to: a canonicalisation
 * that differs by one character, a key exported as raw bytes instead of DER
 * SPKI, a `uri` with a trailing slash. Each produces `bad-proof` from a live
 * server with no diagnostic, and each is caught here instead.
 */
import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'crypto';
import { canonicalJson } from './canonicalJson';
import { canonicalJson as codexCanonicalJson, validWorkstationSignature } from './__fixtures__/codex-workstation-proof';
import { loadOrCreateDeviceIdentity, freshProofWindow, type SecretStore } from './deviceIdentity';
import { WorkstationClient, normaliseOrigin, buildHeartbeat, type HttpFetch } from './workstationClient';

const ORIGIN = 'https://wavi-staging-rgdevas-projects.vercel.app';

/** An in-memory store that "protects" reversibly, standing in for safeStorage. */
function memoryStore(): SecretStore {
  const m = new Map<string, string>();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => { m.set(k, v); },
    protect: (p) => `enc:${Buffer.from(p).toString('base64')}`,
    unprotect: (c) => c.startsWith('enc:') ? Buffer.from(c.slice(4), 'base64').toString() : null,
  };
}

const identity = () => loadOrCreateDeviceIdentity(memoryStore(), canonicalJson);

function client(over: Partial<{ fetchImpl: HttpFetch; origin: string }> = {}) {
  const calls: any[] = [];
  const fetchImpl: HttpFetch = over.fetchImpl ?? (async (_u, init) => {
    calls.push(JSON.parse(init.body));
    return { status: 200, json: async () => ({ ok: true }) };
  });
  return { c: new WorkstationClient({ origin: over.origin ?? ORIGIN, identity: identity(), fetchImpl }), calls };
}

describe('canonical JSON agrees with the cloud, byte for byte', () => {
  it('matches on the shapes that actually get signed', () => {
    const samples: unknown[] = [
      { b: 1, a: 2 },
      { nested: { z: [1, 2, { y: 'x' }], a: null } },
      { protocolVersion: '1.0', method: 'POST', uri: ORIGIN + '/api/workstations', action: 'claim', payload: {}, workstationId: 'w', nonce: 'n', expiresAt: '2026-11-28T10:00:00Z' },
      { unicode: 'héllo → ✓', 'ключ': 'значение' },
      { numbers: [0, -1, 1.5, 1e21, 1e-7] },
      { emptyObject: {}, emptyArray: [], emptyString: '' },
      { 'Z': 1, 'a': 2, 'A': 3, '0': 4, '_': 5 },   // UTF-16 code unit ordering
      [1, 'two', { three: 3 }],
      'bare string', 42, true, null,
    ];
    for (const s of samples) {
      expect(canonicalJson(s), JSON.stringify(s)).toBe(codexCanonicalJson(s));
    }
  });

  it('rejects undefined rather than silently dropping it', () => {
    // A dropped property means signing something other than what was passed.
    expect(() => canonicalJson(undefined)).toThrow();
    expect(() => canonicalJson({ a: undefined } as any)).toThrow();
  });
});

describe('device keys are the exact shape the server validates', () => {
  it('public key is unpadded base64url DER SPKI — 59 characters', () => {
    // Raw 32-byte Ed25519 material would be 43 characters and silently fail.
    const id = identity();
    expect(id.publicKey).toMatch(/^[A-Za-z0-9_-]{59}$/);
  });

  it('signatures are 86 characters of unpadded base64url', () => {
    const sig = identity().sign({ hello: 'world' });
    expect(sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
  });

  it('the workstation id is a UUID, which the server requires', () => {
    expect(identity().workstationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it('is stable across loads — re-keying would orphan the pairing', () => {
    const store = memoryStore();
    const a = loadOrCreateDeviceIdentity(store, canonicalJson);
    const b = loadOrCreateDeviceIdentity(store, canonicalJson);
    expect(b.workstationId).toBe(a.workstationId);
    expect(b.publicKey).toBe(a.publicKey);
  });

  it('REFUSES to store an unprotected key', () => {
    // An unprotected signing key on disk is worse than no pairing.
    const broken: SecretStore = { ...memoryStore(), protect: () => null };
    expect(() => loadOrCreateDeviceIdentity(broken, canonicalJson)).toThrow(/plaintext/);
  });
});

describe('device proofs verify with the CLOUD’S verifier', () => {
  it('every device action produces a proof the server accepts', async () => {
    const id = identity();
    const sent: any[] = [];
    const c = new WorkstationClient({
      origin: ORIGIN, identity: id,
      fetchImpl: async (_u, init) => { sent.push(JSON.parse(init.body)); return { status: 200, json: async () => ({}) }; },
    });

    await c.heartbeat(buildHeartbeat({ workstationId: id.workstationId, now: new Date(), availability: 'available', sessions: [] } as any));
    await c.claim();
    await c.renew({ commandId: 'cmd_1', leaseId: 'lease_1', attempt: 1 });
    await c.start({ commandId: 'cmd_1', leaseId: 'lease_1', attempt: 1 });
    await c.allocateOutput({ commandId: 'cmd_1', leaseId: 'lease_1', attempt: 1 });

    expect(sent).toHaveLength(5);
    for (const body of sent) {
      const message = {
        protocolVersion: '1.0', method: 'POST', uri: ORIGIN + '/api/workstations',
        action: body.action, payload: body.payload,
        workstationId: body.proof.workstationId, nonce: body.proof.nonce, expiresAt: body.proof.expiresAt,
      };
      expect(validWorkstationSignature(id.publicKey, message, body.proof.signature), body.action).toBe(true);
    }
  });

  it('a registration signature verifies against the server’s reconstruction', async () => {
    const id = identity();
    let body: any;
    const c = new WorkstationClient({
      origin: ORIGIN, identity: id,
      fetchImpl: async (_u, init) => { body = JSON.parse(init.body); return { status: 200, json: async () => ({ workstationId: id.workstationId }) }; },
    });
    await c.register({
      ownerToken: 'privy-token', requesterUserId: 'usr_1',
      challenge: 'chal_1', label: 'Studio Mac', simulated: false,
    });
    const { signature, ...registration } = body.payload;
    // Exactly how the server rebuilds it.
    const message = { ...registration, protocolVersion: '1.0', requesterUserId: 'usr_1', uri: ORIGIN + '/api/workstations', action: 'register' };
    expect(validWorkstationSignature(id.publicKey, message, signature)).toBe(true);
  });

  it('a proof over a DIFFERENT uri is rejected — the trailing-slash trap', () => {
    // The server signs origin + ENDPOINT. A trailing slash on the configured
    // origin changes the bytes and every call fails bad-proof with no hint.
    const id = identity();
    const good = { protocolVersion: '1.0', method: 'POST', uri: ORIGIN + '/api/workstations', action: 'claim', payload: {}, workstationId: id.workstationId, nonce: 'n', expiresAt: 'e' };
    const sig = id.sign(good);
    expect(validWorkstationSignature(id.publicKey, good, sig)).toBe(true);
    expect(validWorkstationSignature(id.publicKey, { ...good, uri: ORIGIN + '//api/workstations' }, sig)).toBe(false);
    expect(normaliseOrigin(ORIGIN + '/')).toBe(ORIGIN);
    expect(normaliseOrigin(ORIGIN + '///')).toBe(ORIGIN);
  });

  it('a tampered payload invalidates the proof', async () => {
    const id = identity();
    let body: any;
    const c = new WorkstationClient({
      origin: ORIGIN, identity: id,
      fetchImpl: async (_u, init) => { body = JSON.parse(init.body); return { status: 200, json: async () => ({}) }; },
    });
    await c.renew({ commandId: 'cmd_1', leaseId: 'lease_1', attempt: 1 });
    const tampered = {
      protocolVersion: '1.0', method: 'POST', uri: ORIGIN + '/api/workstations',
      action: 'renew', payload: { ...body.payload, attempt: 2 },
      workstationId: body.proof.workstationId, nonce: body.proof.nonce, expiresAt: body.proof.expiresAt,
    };
    expect(validWorkstationSignature(id.publicKey, tampered, body.proof.signature)).toBe(false);
  });

  it('another device’s key cannot verify our proof', () => {
    const id = identity();
    const { publicKey } = generateKeyPairSync('ed25519');
    const other = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url');
    const msg = { a: 1 };
    expect(validWorkstationSignature(other, msg, id.sign(msg))).toBe(false);
  });
});

describe('replay protection', () => {
  it('a fresh nonce is used on every attempt, including retries', () => {
    // Retries reuse the signed payload but never the proof; that is what
    // makes the server's nonce store meaningful.
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(freshProofWindow(new Date()).nonce);
    expect(seen.size).toBe(200);
  });

  it('expiry is a UTC instant inside the server’s 60-second ceiling', () => {
    const now = new Date('2026-11-28T10:00:00Z');
    const { expiresAt } = freshProofWindow(now);
    expect(expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const delta = Date.parse(expiresAt) - now.getTime();
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeLessThanOrEqual(60_000);
  });

  it('two successive calls carry different nonces', async () => {
    const { c, calls } = client();
    await c.claim();
    await c.claim();
    expect(calls[0].proof.nonce).not.toBe(calls[1].proof.nonce);
  });
});

describe('transport behaviour', () => {
  it('sends exactly {action, payload, proof} for device calls', async () => {
    const { c, calls } = client();
    await c.claim();
    expect(Object.keys(calls[0]).sort()).toEqual(['action', 'payload', 'proof']);
    expect(Object.keys(calls[0].proof).sort()).toEqual(['expiresAt', 'nonce', 'signature', 'workstationId']);
  });

  it('sends exactly {action, payload} plus a bearer token for owner calls', async () => {
    const id = identity();
    let headers: any; let body: any;
    const c = new WorkstationClient({
      origin: ORIGIN, identity: id,
      fetchImpl: async (_u, init) => { headers = init.headers; body = JSON.parse(init.body); return { status: 200, json: async () => ({}) }; },
    });
    await c.challenge('privy-abc');
    expect(Object.keys(body).sort()).toEqual(['action', 'payload']);
    expect(headers.Authorization).toBe('Bearer privy-abc');
  });

  it('surfaces the server’s error code, not the whole body', async () => {
    // A server message must not be able to smuggle a token into a log.
    const { c } = client({ fetchImpl: async () => ({ status: 401, json: async () => ({ error: 'bad-proof', secret: 'tok_123' }) }) });
    const r = await c.claim();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toBe('bad-proof');
    expect(JSON.stringify(r)).not.toContain('tok_123');
  });

  it('reports a network failure without throwing', async () => {
    const { c } = client({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    const r = await c.claim();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.status).toBe(0);
  });
});
