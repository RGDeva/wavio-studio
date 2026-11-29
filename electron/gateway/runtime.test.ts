/**
 * The configuration and credential rules, which are the parts of the runtime
 * that fail silently when they are wrong.
 *
 * A bad origin still signs, still posts, and returns `bad-proof` as though the
 * key were at fault. A stale token pairs cleanly right up to the server's
 * refusal. Neither shows up as an exception, so both are asserted here against
 * the same rules the cloud's own handler applies.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  workstationOrigin, requesterUserIdFromToken, tokenFreshEnoughToPair,
  PAIRING_TOKEN_MAX_AGE_MS, HEARTBEAT_INTERVAL_MS, POLL_INTERVAL_MS, GatewayRuntime,
} from './runtime';
import { ProviderRegistry } from '../providers/types';

/** A token shaped like Privy's, with the claims the rules actually read. */
function token(claims: Record<string, unknown>): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'ES256' })}.${part(claims)}.${'sig'}`;
}

const NOW = new Date('2026-11-28T12:00:00Z');
const secs = (d: Date) => Math.floor(d.getTime() / 1000);

describe('the workstation origin is validated as the server validates it', () => {
  it('accepts a bare https Preview origin', () => {
    expect(workstationOrigin({ WAVI_WORKSTATION_ORIGIN: 'https://wavi-preview.vercel.app' }))
      .toEqual({ ok: true, origin: 'https://wavi-preview.vercel.app' });
  });

  it('reports "not configured" distinctly from "misconfigured"', () => {
    // These need different responses from the operator; a single null taught
    // nobody anything.
    const missing = workstationOrigin({});
    expect(missing.ok).toBe(false);
    expect((missing as any).reason).toMatch(/not configured/);

    const wrong = workstationOrigin({ WAVI_WORKSTATION_ORIGIN: 'https://api.wavi.stream' });
    expect(wrong.ok).toBe(false);
    expect((wrong as any).reason).toMatch(/Preview deployment/);
  });

  it('refuses anything that would change the signed uri', () => {
    // The uri is part of the signed message. A path, a query or a trailing
    // component alters the bytes and every proof fails for a reason that looks
    // like a key problem.
    for (const bad of [
      'https://x.vercel.app/api',
      'https://x.vercel.app?a=1',
      'http://x.vercel.app',
      'wavi-preview.vercel.app',
      'not a url',
      '   ',
    ]) {
      expect(workstationOrigin({ WAVI_WORKSTATION_ORIGIN: bad }).ok, bad).toBe(false);
    }
  });

  it('normalises a trailing slash rather than refusing it', () => {
    // The server signs its own validated origin, which never carries one. So
    // stripping it produces exactly the bytes the server will verify, where
    // refusing the config would reject a setting that is merely untidy.
    expect(workstationOrigin({ WAVI_WORKSTATION_ORIGIN: 'https://x.vercel.app/' }))
      .toEqual({ ok: true, origin: 'https://x.vercel.app' });
  });

  it('reads the server\'s own variable name too', () => {
    expect(workstationOrigin({ WAVI_WORKSTATION_API_ORIGIN: 'https://y.vercel.app' }))
      .toEqual({ ok: true, origin: 'https://y.vercel.app' });
  });
});

describe('requesterUserId comes from the token, and only shapes the message', () => {
  it('reads the sub claim', () => {
    expect(requesterUserIdFromToken(token({ sub: 'did:privy:abc123' }))).toBe('did:privy:abc123');
  });

  it('returns null rather than a guess for anything unreadable', () => {
    for (const bad of [null, '', 'not-a-jwt', 'a.b', token({}), token({ sub: 42 }), token({ sub: '' })]) {
      expect(requesterUserIdFromToken(bad as any), String(bad)).toBeNull();
    }
  });

  it('survives a payload that is not JSON without throwing', () => {
    expect(requesterUserIdFromToken('aaa.!!!not-base64-json!!!.ccc')).toBeNull();
  });
});

describe('pairing requires a fresh sign-in', () => {
  it('accepts a token issued moments ago', () => {
    const t = token({ sub: 'did:privy:a', iat: secs(NOW) - 30, exp: secs(NOW) + 3600 });
    expect(tokenFreshEnoughToPair(t, NOW)).toBe(true);
  });

  it('rejects a token older than the server\'s freshness window', () => {
    // The server refuses `challenge` and `register` with
    // `fresh-sign-in-required` when iat is more than five minutes old. A
    // stored token works for every other call, so this is the one place the
    // difference matters -- and the only reason a user can act on.
    const stale = token({ sub: 'did:privy:a', iat: secs(NOW) - 6 * 60, exp: secs(NOW) + 3600 });
    expect(tokenFreshEnoughToPair(stale, NOW)).toBe(false);
    expect(PAIRING_TOKEN_MAX_AGE_MS).toBeLessThan(5 * 60 * 1000);
  });

  it('rejects an expired token even if it was issued recently', () => {
    const expired = token({ sub: 'did:privy:a', iat: secs(NOW) - 10, exp: secs(NOW) - 1 });
    expect(tokenFreshEnoughToPair(expired, NOW)).toBe(false);
  });

  it('rejects tokens with missing or non-integer claims', () => {
    for (const bad of [
      null, '', 'x.y',
      token({ sub: 'did:privy:a' }),
      token({ sub: 'did:privy:a', iat: 'soon', exp: secs(NOW) + 10 }),
      token({ sub: 'did:privy:a', iat: secs(NOW), exp: 'later' }),
    ]) {
      expect(tokenFreshEnoughToPair(bad as any, NOW), String(bad)).toBe(false);
    }
  });
});

describe('cadence matches the binding', () => {
  it('heartbeats roughly every twenty seconds, as the binding asks', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(20_000);
  });
});

describe('the gateway honours the same feature flag as the cloud', () => {
  const ORIGIN = 'https://wavi-staging-rgdevas-projects.vercel.app';

  it('runs when the flag is 1', () => {
    expect(workstationOrigin({ WAVI_WORKSTATION_ENABLED: '1', WAVI_WORKSTATION_ORIGIN: ORIGIN }).ok).toBe(true);
  });

  it('runs when the flag is absent, so existing configs are unaffected', () => {
    // Absent means "not stated", not "off" — otherwise adding this check would
    // silently disable every build that already had a working origin.
    expect(workstationOrigin({ WAVI_WORKSTATION_ORIGIN: ORIGIN }).ok).toBe(true);
  });

  it('refuses when the flag is explicitly off, even with a valid origin', () => {
    // Pairing against a deployment that has the feature switched off would
    // fail in ways that look like our defect rather than its configuration.
    for (const off of ['0', 'false', 'no']) {
      const r = workstationOrigin({ WAVI_WORKSTATION_ENABLED: off, WAVI_WORKSTATION_ORIGIN: ORIGIN });
      expect(r.ok, off).toBe(false);
      expect((r as any).reason).toMatch(/disabled/);
    }
  });

  it('reports the flag as the reason before complaining about the origin', () => {
    // A disabled gateway with no origin should say it is disabled; "origin not
    // configured" would send someone to fix the wrong thing.
    const r = workstationOrigin({ WAVI_WORKSTATION_ENABLED: '0' });
    expect(r.ok).toBe(false);
    expect((r as any).reason).toMatch(/disabled/);
  });

  it('accepts the real staging origin Codex documents', () => {
    expect(workstationOrigin({ WAVI_WORKSTATION_API_ORIGIN: ORIGIN }))
      .toEqual({ ok: true, origin: ORIGIN });
  });
});

describe('pairing uses the sign-in token, never the stored one', () => {
  const ORIGIN = 'https://wavi-staging-rgdevas-projects.vercel.app';
  const NOW = new Date('2026-11-28T12:00:00Z');
  const secs = (d: Date) => Math.floor(d.getTime() / 1000);
  const jwt = (claims: Record<string, unknown>) => {
    const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${part({ alg: 'ES256' })}.${part(claims)}.sig`;
  };

  function runtime(opts: { calls?: string[] } = {}) {
    const mem = new Map<string, string>();
    const calls = opts.calls ?? [];
    return new GatewayRuntime({
      env: { WAVI_WORKSTATION_ORIGIN: ORIGIN, WAVI_WORKSTATION_ENABLED: '1' },
      store: {
        get: (k) => mem.get(k) ?? null,
        set: (k, v) => void mem.set(k, v),
        protect: (s) => s,
        unprotect: (s) => s,
      },
      db: { exec: () => undefined, prepare: () => ({ get: () => undefined, all: () => [], run: () => undefined }) } as any,
      providers: new ProviderRegistry(),
      getAuthToken: () => null,
      askApproval: async () => false,
      sessions: async () => [],
      log: () => {},
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(init.body);
        calls.push(body.action);
        if (body.action === 'challenge') {
          return { status: 200, json: async () => ({ challenge: 'c', expiresAt: 'x' }) };
        }
        return { status: 200, json: async () => ({ workstationId: 'ws' }) };
      },
      label: 'Wavi Studio',
      now: () => NOW,
    });
  }

  it('refuses a stored wv_ desktop token and says which token is needed', async () => {
    // This is the whole reason pairWithOwnerToken exists. A wv_ token is not a
    // JWT, has no sub claim, and the cloud's verifyPrivyToken would reject it.
    // The message has to point at the sign-in token, not just say "failed".
    const calls: string[] = [];
    const res = await runtime({ calls }).pairWithOwnerToken('wv_' + 'a'.repeat(64));
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/sign-in token, not the stored desktop token/);
    // Nothing was sent: a doomed pairing must not burn a challenge.
    expect(calls).toEqual([]);
  });

  it('refuses a Privy JWT that is already too old to pair', async () => {
    const calls: string[] = [];
    const stale = jwt({ sub: 'did:privy:a', iat: secs(NOW) - 6 * 60, exp: secs(NOW) + 3600 });
    const res = await runtime({ calls }).pairWithOwnerToken(stale);
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/less than five minutes old/);
    expect(calls).toEqual([]);
  });

  it('pairs with a fresh Privy JWT, challenge then register', async () => {
    const calls: string[] = [];
    const fresh = jwt({ sub: 'did:privy:a', iat: secs(NOW) - 20, exp: secs(NOW) + 3600 });
    const r = runtime({ calls });
    const res = await r.pairWithOwnerToken(fresh);
    expect(res.ok).toBe(true);
    expect(calls).toEqual(['challenge', 'register']);
    expect(r.status().paired).toBe(true);
  });

  it('reports not-configured rather than attempting a pairing', async () => {
    const mem = new Map<string, string>();
    const r = new GatewayRuntime({
      env: {},
      store: { get: (k) => mem.get(k) ?? null, set: (k, v) => void mem.set(k, v), protect: (s) => s, unprotect: (s) => s },
      db: { exec: () => undefined, prepare: () => ({ get: () => undefined, all: () => [], run: () => undefined }) } as any,
      providers: new ProviderRegistry(),
      getAuthToken: () => null,
      askApproval: async () => false,
      sessions: async () => [],
      log: () => {},
      fetchImpl: async () => { throw new Error('must not be called'); },
      label: 'Wavi Studio',
      now: () => NOW,
    });
    const res = await r.pairWithOwnerToken(jwt({ sub: 'did:privy:a', iat: secs(NOW), exp: secs(NOW) + 60 }));
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/not configured/);
  });
});

describe('a poll that fails without throwing still says so', () => {
  // This is the diagnostic hole that cost a whole debugging session: pollOnce
  // returns its outcome, start()'s poll callback used to discard it, and only
  // an exception was ever logged. A job therefore sat at "running" in the
  // cloud with no start, no receipt and not one line about it anywhere on this
  // machine -- indistinguishable from a gateway that was never polling.
  const ORIGIN = 'https://wavi-staging-rgdevas-projects.vercel.app';
  const NOW = new Date('2026-11-28T12:00:00Z');

  function runtime(refusal: string) {
    const mem = new Map<string, string>([['workstation.paired', 'true']]);
    const logs: Array<{ event: string; detail?: Record<string, unknown> }> = [];
    const r = new GatewayRuntime({
      env: { WAVI_WORKSTATION_ORIGIN: ORIGIN, WAVI_WORKSTATION_ENABLED: '1' },
      store: {
        get: (k) => mem.get(k) ?? null,
        set: (k, v) => void mem.set(k, v),
        protect: (s) => s,
        unprotect: (s) => s,
      },
      db: { exec: () => undefined, prepare: () => ({ get: () => undefined, all: () => [], run: () => undefined }) } as any,
      providers: new ProviderRegistry(),
      getAuthToken: () => 'wv_stored',
      askApproval: async () => false,
      sessions: async () => [],
      log: (event, detail) => void logs.push({ event, detail }),
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(init.body);
        if (body.action === 'claim') return { status: 400, json: async () => ({ error: refusal }) };
        return { status: 200, json: async () => ({ accepted: true }) };
      },
      label: 'Wavi Studio',
      now: () => NOW,
    });
    return { r, logs };
  }

  it('logs the refusal code the cloud returned for a claim', async () => {
    vi.useFakeTimers();
    try {
      const { r, logs } = runtime('bad-proof');
      r.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 50);
      // Let the claim's promise chain settle.
      await vi.advanceTimersByTimeAsync(0);
      const poll = logs.find((l) => l.event.startsWith('gateway-poll-'));
      expect(poll, JSON.stringify(logs)).toBeDefined();
      expect(poll!.event).toBe('gateway-poll-error');
      expect(JSON.stringify(poll!.detail)).toContain('bad-proof');
      r.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays quiet while there is nothing to do', async () => {
    vi.useFakeTimers();
    try {
      const mem = new Map<string, string>([['workstation.paired', 'true']]);
      const logs: string[] = [];
      const r = new GatewayRuntime({
        env: { WAVI_WORKSTATION_ORIGIN: ORIGIN, WAVI_WORKSTATION_ENABLED: '1' },
        store: {
          get: (k) => mem.get(k) ?? null,
          set: (k, v) => void mem.set(k, v),
          protect: (s) => s,
          unprotect: (s) => s,
        },
        db: { exec: () => undefined, prepare: () => ({ get: () => undefined, all: () => [], run: () => undefined }) } as any,
        providers: new ProviderRegistry(),
        getAuthToken: () => 'wv_stored',
        askApproval: async () => false,
        sessions: async () => [],
        log: (event) => void logs.push(event),
        fetchImpl: async () => ({ status: 200, json: async () => ({ job: null }) }),
        label: 'Wavi Studio',
        now: () => NOW,
      });
      r.start();
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3 + 50);
      await vi.advanceTimersByTimeAsync(0);
      // An idle poll every five seconds must not fill the log.
      expect(logs.filter((e) => e.startsWith('gateway-poll-'))).toEqual([]);
      r.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
