/**
 * Tests for the desktop token exchange.
 *
 * The behaviours worth protecting are the two that cost a real sign-in:
 * that the cause of a network failure survives into the log, and that a
 * transient failure is retried rather than forcing somebody to authenticate
 * again. And the one that must never regress: an HTTP status is not retried,
 * because asking twice cannot turn a rejected token into an accepted one.
 */
import { describe, it, expect } from 'vitest';
import {
  exchangePrivyJwtWith, describeNetworkError, isRetryableNetworkFailure,
  describeExchangeFailure, DEFAULT_MAX_ATTEMPTS,
} from './tokenExchange';

const JWT = 'header.payload.signature';

function deps(over: Partial<Parameters<typeof exchangePrivyJwtWith>[1]> = {}) {
  const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const base = {
    apiBase: 'https://wavi-staging-rgdevas-projects.vercel.app/api',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: 'wv_abc' }) }),
    log: (event: string, fields?: Record<string, unknown>) => void logs.push({ event, fields }),
    sleep: async () => {},
    deviceLabel: 'Wavi Studio — test',
    ...over,
  } as Parameters<typeof exchangePrivyJwtWith>[1];
  return { d: base, logs };
}

describe('undici error causes are unwrapped, not swallowed', () => {
  it('reports the cause code rather than "fetch failed"', () => {
    // This is verbatim the shape that produced an undiagnosable log line.
    const err = Object.assign(new Error('fetch failed'), {
      cause: { code: 'UND_ERR_CONNECT_TIMEOUT' },
    });
    expect(describeNetworkError(err)).toBe('UND_ERR_CONNECT_TIMEOUT');
    expect(describeNetworkError(err)).not.toBe('fetch failed');
  });

  it('includes errno when there is one', () => {
    const err = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND', errno: -3008 } });
    expect(describeNetworkError(err)).toBe('ENOTFOUND (errno -3008)');
  });

  it('names an abort as a timeout', () => {
    expect(describeNetworkError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe('timeout');
  });

  it('falls back to the message when there is no cause', () => {
    expect(describeNetworkError(new Error('something else'))).toBe('something else');
    expect(describeNetworkError(null)).toBe('unknown');
  });
});

describe('what is worth retrying', () => {
  it('retries connectivity failures', () => {
    for (const c of ['UND_ERR_CONNECT_TIMEOUT', 'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED',
      'EAI_AGAIN', 'ENETUNREACH', 'socket hang up', 'timeout']) {
      expect(isRetryableNetworkFailure(c), c).toBe(true);
    }
  });

  it('does not retry something it does not recognise', () => {
    expect(isRetryableNetworkFailure('CERT_HAS_EXPIRED')).toBe(false);
    expect(isRetryableNetworkFailure('unknown')).toBe(false);
  });
});

describe('a transient failure does not cost the whole sign-in', () => {
  it('retries and succeeds, recording that it recovered', async () => {
    let calls = 0;
    const { d, logs } = deps({
      fetchImpl: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
        return { ok: true, status: 200, json: async () => ({ token: 'wv_ok' }) };
      },
    });
    const res = await exchangePrivyJwtWith(JWT, d);
    expect(res).toEqual({ ok: true, token: 'wv_ok', expiresAt: undefined });
    expect(calls).toBe(2);
    expect(logs.map((l) => l.event)).toContain('token-exchange-recovered');
  });

  it('gives up after the attempt limit and reports the last code', async () => {
    let calls = 0;
    const { d, logs } = deps({
      fetchImpl: async () => {
        calls++;
        throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
      },
    });
    const res = await exchangePrivyJwtWith(JWT, d);
    expect(calls).toBe(DEFAULT_MAX_ATTEMPTS);
    expect(res).toEqual({ ok: false, reason: 'network', code: 'UND_ERR_CONNECT_TIMEOUT' });
    // The last attempt must not claim it will retry.
    const last = logs.filter((l) => l.event === 'token-exchange-network-error').at(-1)!;
    expect(last.fields?.willRetry).toBe(false);
    expect(last.fields?.host).toBe('wavi-staging-rgdevas-projects.vercel.app');
  });

  it('logs the host, and never the token or a header', async () => {
    const { d, logs } = deps({
      fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }); },
    });
    await exchangePrivyJwtWith(JWT, d);
    const blob = JSON.stringify(logs);
    expect(blob).toContain('wavi-staging-rgdevas-projects.vercel.app');
    expect(blob).not.toContain(JWT);
    expect(blob).not.toContain('Authorization');
    expect(blob).not.toContain('Bearer');
  });
});

describe('an HTTP status is an answer, not a reason to try again', () => {
  it('does not retry a 401', async () => {
    let calls = 0;
    const { d } = deps({
      fetchImpl: async () => { calls++; return { ok: false, status: 401, json: async () => ({}) }; },
    });
    const res = await exchangePrivyJwtWith(JWT, d);
    expect(calls).toBe(1);
    expect(res).toEqual({ ok: false, reason: 'http', status: 401 });
  });

  it('does not retry a 500 either', async () => {
    // Tempting, but a server fault repeated three times is still a server
    // fault, and the delay hides it behind what looks like a hang.
    let calls = 0;
    const { d } = deps({
      fetchImpl: async () => { calls++; return { ok: false, status: 500, json: async () => ({}) }; },
    });
    expect(await exchangePrivyJwtWith(JWT, d)).toEqual({ ok: false, reason: 'http', status: 500 });
    expect(calls).toBe(1);
  });

  it('rejects a response whose token is not a wv_ token', async () => {
    const { d } = deps({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: 'nope' }) }),
    });
    expect(await exchangePrivyJwtWith(JWT, d)).toEqual({ ok: false, reason: 'shape' });
  });

  it('sends the action header and a bearer token', async () => {
    let seen: any = null;
    const { d } = deps({
      fetchImpl: async (_u, init) => {
        seen = init;
        return { ok: true, status: 200, json: async () => ({ token: 'wv_x' }) };
      },
    });
    await exchangePrivyJwtWith(JWT, d);
    expect(seen.method).toBe('POST');
    expect(seen.headers['X-Desktop-Action']).toBe('create-desktop-token');
    expect(seen.headers.Authorization).toBe(`Bearer ${JWT}`);
    expect(seen.signal).toBeDefined();
  });
});

describe('the message the user is shown', () => {
  it('distinguishes a timeout from other connectivity failures', () => {
    expect(describeExchangeFailure({ ok: false, reason: 'network', code: 'UND_ERR_CONNECT_TIMEOUT' }))
      .toMatch(/timed out/);
    expect(describeExchangeFailure({ ok: false, reason: 'network', code: 'ENOTFOUND' }))
      .toMatch(/ENOTFOUND/);
  });

  it('does not blame the user for a server fault', () => {
    expect(describeExchangeFailure({ ok: false, reason: 'http', status: 500 }))
      .toMatch(/server-side fault, not a problem with your account/);
  });

  it('tells the user to sign in again when the token was rejected', () => {
    expect(describeExchangeFailure({ ok: false, reason: 'http', status: 401 }))
      .toMatch(/Signing in again/);
  });

  it('always ends up actionable rather than blank', () => {
    for (const r of [
      { ok: false, reason: 'network', code: 'x' },
      { ok: false, reason: 'http', status: 418 },
      { ok: false, reason: 'shape' },
    ] as const) {
      const text = describeExchangeFailure(r);
      expect(text.length, JSON.stringify(r)).toBeGreaterThan(20);
      expect(text, JSON.stringify(r)).toMatch(/\.$/);
    }
  });
});

describe('a second transport is tried rather than repeating a dead one', () => {
  it('falls back to the node transport and records which one worked', async () => {
    // The staging failure: Chromium's stack times out on this host while
    // Node's answers immediately. Retrying the first transport would just
    // spend the token's short life re-proving the same failure.
    const used: string[] = [];
    const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const res = await exchangePrivyJwtWith('a.b.c', {
      apiBase: 'https://host.example/api',
      fetchImpl: async () => {
        used.push('default');
        throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
      },
      fallbackFetchImpl: async () => {
        used.push('node');
        return { ok: true, status: 200, json: async () => ({ token: 'wv_ok' }) };
      },
      log: (event, fields) => void logs.push({ event, fields }),
      sleep: async () => {},
      deviceLabel: 'test',
    });
    expect(res).toEqual({ ok: true, token: 'wv_ok', expiresAt: undefined });
    expect(used).toEqual(['default', 'node']);
    expect(logs.find((l) => l.event === 'token-exchange-recovered')?.fields?.transport).toBe('node');
  });

  it('tries the other transport even for a failure it does not recognise', async () => {
    // An unknown code is not evidence the other stack would fail too.
    const used: string[] = [];
    const res = await exchangePrivyJwtWith('a.b.c', {
      apiBase: 'https://host.example/api',
      fetchImpl: async () => { used.push('default'); throw new Error('something unrecognised'); },
      fallbackFetchImpl: async () => {
        used.push('node');
        return { ok: true, status: 200, json: async () => ({ token: 'wv_y' }) };
      },
      log: () => {}, sleep: async () => {}, deviceLabel: 'test',
    });
    expect(res.ok).toBe(true);
    expect(used).toEqual(['default', 'node']);
  });

  it('behaves exactly as before when no fallback is supplied', async () => {
    let calls = 0;
    const res = await exchangePrivyJwtWith('a.b.c', {
      apiBase: 'https://host.example/api',
      fetchImpl: async () => { calls++; throw new Error('something unrecognised'); },
      log: () => {}, sleep: async () => {}, deviceLabel: 'test',
    });
    // Unrecognised and no alternative: one attempt, then an honest failure.
    expect(calls).toBe(1);
    expect(res).toEqual({ ok: false, reason: 'network', code: 'something unrecognised' });
  });
});
