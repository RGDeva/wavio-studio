/**
 * The bridge's per-request cap must not cut off a slow Studio action. The companion waits up to 120 s for measuring
 * tools and a confirmed send package; at the old flat 20 s, Studio answered 504 while it was still writing
 * Wavi Outbox, and the companion reported a failure. Real HTTP on an ephemeral port, fake setTimeout.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_ACTION_TIMEOUT_MS, BRIDGE_REQUEST_TIMEOUT_MS, bridgeRequestTimeoutMs, withBridgeTimeout,
} from './bridgeTimeout';

let server: http.Server | null = null;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = null;
});

/** Starts a server whose handler answers 200 after `delayMs` of fake time, and sends one request to it. */
async function slowRequest(method: string, path: string, delayMs: number) {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let handlerStarted!: () => void;
  const started = new Promise<void>(resolve => { handlerStarted = resolve; });
  let handlerFinished = false;
  server = http.createServer(withBridgeTimeout(async (_req, res) => {
    handlerStarted();
    await new Promise(resolve => setTimeout(resolve, delayMs));
    handlerFinished = true;
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'verified' }));
    }
  }));
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
  await started;
  await vi.advanceTimersByTimeAsync(delayMs);
  return { response: await response, handlerFinished: () => handlerFinished };
}

describe('bridge request timeout', () => {
  it('gives /v1/actions a cap above the companion’s 120 s wait, and 20 s to everything else', () => {
    expect(BRIDGE_REQUEST_TIMEOUT_MS).toBe(20_000);
    expect(BRIDGE_ACTION_TIMEOUT_MS).toBeGreaterThan(120_000);
    expect(bridgeRequestTimeoutMs('POST', '/v1/actions')).toBe(BRIDGE_ACTION_TIMEOUT_MS);
    expect(bridgeRequestTimeoutMs('POST', '/v1/actions?x=1')).toBe(BRIDGE_ACTION_TIMEOUT_MS);
    expect(bridgeRequestTimeoutMs('GET', '/v1/actions')).toBe(BRIDGE_REQUEST_TIMEOUT_MS);
    expect(bridgeRequestTimeoutMs('GET', '/v1/capabilities')).toBe(BRIDGE_REQUEST_TIMEOUT_MS);
    expect(bridgeRequestTimeoutMs('POST', '/chat')).toBe(BRIDGE_REQUEST_TIMEOUT_MS);
    expect(bridgeRequestTimeoutMs(undefined, undefined)).toBe(BRIDGE_REQUEST_TIMEOUT_MS);
  });

  it('an action that takes 21 s answers 200 with its receipt, not 504', async () => {
    const { response } = await slowRequest('POST', '/v1/actions', 21_000);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ status: 'verified' });
  });

  it('an action that takes 100 s (a long render on a slow disk) still answers 200', async () => {
    const { response } = await slowRequest('POST', '/v1/actions', 100_000);
    expect(response.status).toBe(200);
  });

  it('an action past the hard cap gets 504, and the handler is not stopped', async () => {
    const { response, handlerFinished } = await slowRequest('POST', '/v1/actions', BRIDGE_ACTION_TIMEOUT_MS + 1_000);
    expect(response.status).toBe(504);
    expect(JSON.parse(response.body)).toEqual({ error: 'Bridge handler timed out' });
    expect(handlerFinished()).toBe(true);
  });

  it('any other route still gets 504 after 20 s', async () => {
    const { response } = await slowRequest('GET', '/v1/capabilities', 21_000);
    expect(response.status).toBe(504);
  });
});

describe('a caller that stops waiting (the companion’s Cancel)', () => {
  it('lets the handler finish into the closed connection without an error, and the next request is answered', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let handlerStarted!: () => void;
    const started = new Promise<void>(resolve => { handlerStarted = resolve; });
    let finished!: () => void;
    const handlerDone = new Promise<void>(resolve => { finished = resolve; });
    let calls = 0;
    server = http.createServer(withBridgeTimeout(async (_req, res) => {
      calls += 1;
      if (calls === 1) {
        handlerStarted();
        await released;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'verified', call: calls }));
      if (calls === 1) finished();
    }));
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const post = () => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/actions' }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    // The first caller gives up while the handler is still working, as URLSession does when its task is cancelled.
    const abandoned = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/actions' });
    abandoned.on('error', () => undefined);
    abandoned.end('{}');
    await started;
    abandoned.destroy();
    await new Promise(resolve => setTimeout(resolve, 50));
    release();
    await handlerDone;
    const next = await post();
    expect(next.status).toBe(200);
    expect(JSON.parse(next.body)).toMatchObject({ status: 'verified' });
    expect(errors).not.toHaveBeenCalled();
  });
});
