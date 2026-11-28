/**
 * Where the AMXOS daemon lives, and why it is not where Jack's connector
 * assumed.
 *
 * Three parties currently collide on one port and one file:
 *
 *   1. Wavi Studio's bridge SERVER binds 127.0.0.1:47821 and writes a UUID to
 *      ~/.wavi/bridge-token.
 *   2. WaviAgent (the Swift companion) is a CLIENT of that bridge: it reads the
 *      same token file and calls /project-context, /open-file and friends. It
 *      is the legitimate existing consumer and must keep working untouched.
 *   3. The AMXOS connector treats 127.0.0.1:47821 as the AMXOS DAEMON — a
 *      different server entirely — and provisions ~/.wavi/bridge-token itself
 *      with 24 random bytes of hex.
 *
 * Both halves of (3) are wrong in a way that cannot be papered over:
 *
 *   - The port is already bound. The daemon cannot listen there while Studio
 *     is running, and a connector posting /amx/v1/verbal-revision to Studio's
 *     bridge reaches a server with no such route.
 *   - The token formats are mutually exclusive. Studio's bridge requires a
 *     UUID (a 48-character hex string is rejected and silently replaced), so
 *     whichever process writes last breaks the other. A shared secret with two
 *     owners and two formats is not a shared secret; it is a race.
 *
 * So AMXOS gets its own port and its own token. Studio never writes the AMXOS
 * token and AMXOS never writes Studio's. Separate trust domains, separately
 * revocable: compromising the render daemon's credential must not hand anyone
 * the key to the user's project library.
 *
 * Pure: no I/O. The caller reads the environment and the filesystem.
 */

/** Wavi Studio's own bridge. Incumbent — WaviAgent already depends on it. */
export const STUDIO_BRIDGE_PORT = 47821;
export const STUDIO_TOKEN_FILE = '.wavi/bridge-token';

/** The AMXOS render daemon. Deliberately NOT the Studio port. */
export const AMXOS_DEFAULT_PORT = 47822;
export const AMXOS_TOKEN_FILE = '.wavi/amxos-token';

export type EndpointResult =
  | { ok: true; url: string; token: string; source: 'env' | 'endpoint-file' }
  | { ok: false; reason: string };

function normaliseUrl(u: string): string {
  return u.trim().replace(/\/+$/, '');
}

/**
 * Split a URL into host and port.
 *
 * The bracketed IPv6 form has to be matched explicitly: a naive `[^/:]+` host
 * pattern stops at the first colon, so `http://[::1]:47822` parses as the host
 * `[` and loopback detection quietly fails — which would have let an `[::1]`
 * daemon be rejected as remote.
 */
function splitHostPort(url: string): { host: string; port: number | null } | null {
  const m = normaliseUrl(url).match(/^https?:\/\/(\[[^\]]+\]|[^/:]+)(?::(\d+))?/i);
  if (!m) return null;
  return { host: m[1].toLowerCase(), port: m[2] ? Number(m[2]) : null };
}

/** Port from a URL, or null when it carries none. */
export function portOf(url: string): number | null {
  return splitHostPort(url)?.port ?? null;
}

/** Is this URL pointing at loopback? The daemon is a local process. */
export function isLoopbackUrl(url: string): boolean {
  const host = splitHostPort(url)?.host;
  if (!host) return false;
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

/**
 * Validate a proposed AMXOS endpoint.
 *
 * The collision check is the point of this function. Pointing the AMXOS
 * connector at Studio's own bridge is not a configuration preference that
 * happens to fail later — it is a misconfiguration that would send render
 * commands, and a daemon credential, to the process holding the user's
 * library. It is refused by name.
 */
export function validateAmxosEndpoint(url: string, token: string): EndpointResult {
  const u = normaliseUrl(url);
  if (!u) return { ok: false, reason: 'AMXOS daemon URL is empty.' };
  if (!isLoopbackUrl(u)) {
    // The daemon renders from local file paths; a remote one could not read
    // them, and sending a local path to a remote host leaks the filesystem.
    return { ok: false, reason: 'The AMXOS daemon must be a local process (127.0.0.1).' };
  }
  if (portOf(u) === STUDIO_BRIDGE_PORT) {
    return {
      ok: false,
      reason: `Port ${STUDIO_BRIDGE_PORT} is Wavi Studio's own bridge, not the AMXOS daemon. `
        + `Run the daemon on ${AMXOS_DEFAULT_PORT} and set AMXOS_DAEMON_URL accordingly.`,
    };
  }
  if (!token || token.trim().length < 24) {
    return { ok: false, reason: 'AMXOS daemon token is missing or too short.' };
  }
  return { ok: true, url: u, token: token.trim(), source: 'env' };
}

/**
 * Is a token file path one the AMXOS connector may write?
 *
 * Studio's bridge token is off-limits. The connector previously provisioned it
 * — meaning a render daemon minted the credential that unlocks the user's
 * whole project library, in a format Studio then rejected and overwrote.
 */
export function mayWriteTokenFile(relativePath: string): boolean {
  const p = relativePath.replace(/^\/+/, '');
  return p !== STUDIO_TOKEN_FILE;
}

/**
 * Resolve the daemon endpoint from the environment.
 *
 * Returns a REASON when unavailable rather than null: "AMXOS is not
 * configured" and "AMXOS is pointed at the wrong port" need different
 * responses from the operator, and a silent null taught nobody anything.
 */
export function resolveAmxosEndpoint(env: Record<string, string | undefined>): EndpointResult {
  const token = (env.AMXOS_DAEMON_TOKEN ?? '').trim();
  const url = (env.AMXOS_DAEMON_URL ?? `http://127.0.0.1:${AMXOS_DEFAULT_PORT}`).trim();
  if (!token) {
    return { ok: false, reason: 'AMXOS daemon is not configured (AMXOS_DAEMON_TOKEN unset).' };
  }
  return validateAmxosEndpoint(url, token);
}
