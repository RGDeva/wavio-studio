/**
 * Exchanging a Privy JWT for a persistent desktop token.
 *
 * Extracted from main.ts so it can be driven by tests, because the way it
 * failed could not be diagnosed from what it logged. A real staging sign-in
 * produced exactly this and nothing more:
 *
 *   [auth] token-exchange-error {"channel":"qa","message":"fetch failed"}
 *
 * "fetch failed" is undici's generic wrapper. Everything that distinguishes a
 * DNS failure from a refused connection from a TLS problem from a timeout is
 * on `error.cause`, which was discarded. Eleven seconds and that message is
 * almost certainly a 10-second TCP connect timeout, but "almost certainly" is
 * not a diagnosis, and the user had to re-authenticate to produce another one.
 *
 * Two changes follow from that:
 *
 *   1. The cause is reported — its code, errno and the host it was reaching.
 *      Never the token, never a header.
 *   2. A network-level failure is retried, because the alternative is making
 *      somebody sign in again to recover from a dropped packet. The Privy
 *      token is only valid for a few minutes and the deep link cannot be
 *      replayed (correctly — that is a security control), so a single transient
 *      failure otherwise costs the entire sign-in.
 *
 * An HTTP *status* is never retried. A 401 means the token is wrong and asking
 * again cannot change that; retrying would only delay an honest error.
 */

export interface ExchangeDeps {
  apiBase: string;
  fetchImpl: (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  log: (event: string, fields?: Record<string, unknown>) => void;
  /**
   * A second transport, tried when the first fails at the network level.
   *
   * Electron's main-process `fetch` is backed by Chromium's network stack,
   * which does its own DNS and will attempt HTTP/3. Node's stack does neither.
   * On this machine the Vercel staging host times out through the first and
   * answers in under a second through the second, while a Cloudflare host
   * succeeds through both -- so the two are not interchangeable and having
   * only one is a single point of failure for sign-in.
   *
   * Optional: without it the behaviour is exactly as before.
   */
  fallbackFetchImpl?: ExchangeDeps['fetchImpl'];
  /** Resolves after ms; injected so tests do not wait. */
  sleep: (ms: number) => Promise<void>;
  deviceLabel: string;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  maxAttempts?: number;
}

export type ExchangeResult =
  | { ok: true; token: string; expiresAt?: string }
  | { ok: false; reason: 'http'; status: number }
  | { ok: false; reason: 'network'; code: string }
  | { ok: false; reason: 'shape' };

/** Per-attempt ceiling. Three attempts stay inside Privy's freshness window. */
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * Pull the useful identity out of an undici-style error.
 *
 * The chain matters: `fetch failed` → cause `{code: 'UND_ERR_CONNECT_TIMEOUT'}`
 * or `{code: 'ENOTFOUND', errno: -3008}`. Without walking it there is nothing
 * to act on.
 */
export function describeNetworkError(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: unknown } | null;
  if (!e) return 'unknown';
  if (e.name === 'AbortError') return 'timeout';
  const cause = e.cause as { code?: string; errno?: number; message?: string } | undefined;
  if (cause?.code) return cause.errno !== undefined ? `${cause.code} (errno ${cause.errno})` : cause.code;
  if (cause?.message) return cause.message;
  return e.message ?? 'unknown';
}

/** Is this worth trying again? Connectivity yes; a rejected token no. */
export function isRetryableNetworkFailure(description: string): boolean {
  return /TIMEOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETDOWN|ENETUNREACH|EPIPE|socket hang up|timeout/i
    .test(description);
}

export async function exchangePrivyJwtWith(
  privyJwt: string,
  deps: ExchangeDeps,
): Promise<ExchangeResult> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const url = `${deps.apiBase}/desktop/index`;
  // The host is safe to log and is the single most useful field when a
  // connection fails; the URL carries no secret.
  let host = 'unknown';
  try { host = new URL(url).host; } catch { /* keep 'unknown' */ }

  let lastCode = 'unknown';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Alternate transports across attempts rather than retrying the same one.
    // Repeating a transport that cannot reach the host just spends the token's
    // short life re-proving the same failure.
    const useFallback = attempt > 1 && !!deps.fallbackFetchImpl;
    const transport = useFallback ? deps.fallbackFetchImpl! : deps.fetchImpl;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await transport(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${privyJwt}`,
          'X-Desktop-Action': 'create-desktop-token',
        },
        body: JSON.stringify({ deviceLabel: deps.deviceLabel }),
        signal: controller.signal,
      });

      if (!res.ok) {
        // A status is an answer. Retrying cannot turn a 401 into a 200, and
        // pretending otherwise would hide the real reason behind a delay.
        deps.log('token-exchange-failed', { httpStatus: res.status, host, attempt });
        return { ok: false, reason: 'http', status: res.status };
      }

      const data = await res.json() as { token?: string; expiresAt?: string } | null;
      if (!data?.token || !data.token.startsWith('wv_')) {
        deps.log('token-exchange-failed', { reason: 'unexpected-response-shape', host });
        return { ok: false, reason: 'shape' };
      }
      if (attempt > 1) deps.log('token-exchange-recovered', { attempt, host, transport: useFallback ? 'node' : 'default' });
      return { ok: true, token: data.token, expiresAt: data.expiresAt };
    } catch (err) {
      lastCode = describeNetworkError(err);
      const anotherTransportToTry = !!deps.fallbackFetchImpl && attempt === 1;
      const retryable = (isRetryableNetworkFailure(lastCode) || anotherTransportToTry) && attempt < maxAttempts;
      deps.log('token-exchange-network-error', {
        code: lastCode, host, attempt, transport: useFallback ? 'node' : 'default', willRetry: retryable,
      });
      if (!retryable) break;
      // Short linear backoff: the token expires in minutes, so there is no
      // room for a long exponential climb.
      await deps.sleep(attempt * 1_000);
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, reason: 'network', code: lastCode };
}

/** A sentence for the user, chosen by failure kind rather than one catch-all. */
export function describeExchangeFailure(result: Extract<ExchangeResult, { ok: false }>): string {
  switch (result.reason) {
    case 'network':
      return /timeout/i.test(result.code)
        ? 'Could not reach the Wavi API — the connection timed out. Check network access to the configured API host, then sign in again.'
        : `Could not reach the Wavi API (${result.code}). Check network access, then sign in again.`;
    case 'http':
      if (result.status === 401 || result.status === 403) {
        return 'The sign-in was rejected by the Wavi API. Signing in again should resolve it.';
      }
      if (result.status >= 500) {
        return 'The Wavi API could not complete the sign-in. This is a server-side fault, not a problem with your account.';
      }
      return `The Wavi API refused the sign-in (HTTP ${result.status}).`;
    case 'shape':
      return 'The Wavi API returned an unexpected response to the sign-in.';
  }
}
