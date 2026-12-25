/**
 * How long the local bridge waits for a handler before it answers 504.
 *
 * Every route gets 20 s, which is plenty for reads and chat. POST /v1/actions is different: a measuring tool reads a
 * whole render and an approved send package hashes, copies and hashes again, which on a long WAV or an external disk
 * can take well over 20 s. The companion waits up to 120 s for those tools (WaviStudioBridge.commandTimeout), so a
 * 20 s cap here turned a slow but working Studio into a failure while the work went on. Actions get 125 s: still a
 * hard cap, and just above the companion's own wait, so the companion's timeout normally fires first.
 *
 * The 504 never stops the handler; it only frees the caller. The companion treats a 504 like its own timeout
 * ("Studio didn't answer in time; it may still finish"), never as "nothing was sent".
 */
import type http from 'http';

export const BRIDGE_REQUEST_TIMEOUT_MS = 20_000;
export const BRIDGE_ACTION_TIMEOUT_MS = 125_000;

export function bridgeRequestTimeoutMs(method: string | undefined, url: string | undefined): number {
  const route = new URL(url ?? '/', 'http://127.0.0.1').pathname;
  return method === 'POST' && route === '/v1/actions' ? BRIDGE_ACTION_TIMEOUT_MS : BRIDGE_REQUEST_TIMEOUT_MS;
}

/** Wraps a bridge handler with the per-request cap. Errors the handler throws become a 500. */
export function withBridgeTimeout(
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  return async (req, res) => {
    const timeout = setTimeout(() => {
      if (!res.headersSent) {
        console.error('[bridge] Request timeout:', req.method, req.url);
        try { reply(res, 504, { error: 'Bridge handler timed out' }); } catch {}
      }
    }, bridgeRequestTimeoutMs(req.method, req.url));

    try {
      await handle(req, res);
    } catch (err) {
      console.error('[bridge] Unhandled error:', err);
      try { if (!res.headersSent) reply(res, 500, { error: 'Internal server error' }); } catch {}
    } finally {
      clearTimeout(timeout);
    }
  };
}

function reply(res: http.ServerResponse, status: number, body: unknown) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}
