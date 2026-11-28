/**
 * The AMXOS daemon does not live on Wavi Studio's bridge port.
 *
 * The connector contributed in wavio-studio#1 assumed 127.0.0.1:47821 was the
 * AMXOS daemon and provisioned ~/.wavi/bridge-token itself. Both halves are
 * collisions with shipping behaviour, and these tests pin the reconciliation
 * so a later merge cannot quietly reintroduce either.
 */
import { describe, it, expect } from 'vitest';
import {
  STUDIO_BRIDGE_PORT, AMXOS_DEFAULT_PORT, STUDIO_TOKEN_FILE, AMXOS_TOKEN_FILE,
  validateAmxosEndpoint, resolveAmxosEndpoint, mayWriteTokenFile, portOf, isLoopbackUrl,
} from './amxosEndpoint';

const TOKEN = 'a'.repeat(48);

describe('the two services are separated', () => {
  it('uses different ports', () => {
    expect(AMXOS_DEFAULT_PORT).not.toBe(STUDIO_BRIDGE_PORT);
  });

  it('uses different token files', () => {
    expect(AMXOS_TOKEN_FILE).not.toBe(STUDIO_TOKEN_FILE);
  });

  it('REFUSES an AMXOS endpoint on Studio’s bridge port, by name', () => {
    // Not a preference that fails later: it would send render commands, and a
    // daemon credential, to the process holding the user's library.
    const r = validateAmxosEndpoint(`http://127.0.0.1:${STUDIO_BRIDGE_PORT}`, TOKEN);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/Wavi Studio's own bridge/);
    expect(!r.ok && r.reason).toMatch(String(AMXOS_DEFAULT_PORT));
  });

  it('accepts the daemon on its own port', () => {
    const r = validateAmxosEndpoint(`http://127.0.0.1:${AMXOS_DEFAULT_PORT}`, TOKEN);
    expect(r.ok).toBe(true);
    expect(r.ok && r.url).toBe(`http://127.0.0.1:${AMXOS_DEFAULT_PORT}`);
  });

  it('the connector may NOT write Studio’s bridge token', () => {
    // It previously did — a render daemon minting the credential that unlocks
    // the user's whole project library, in a format Studio then rejected and
    // overwrote.
    expect(mayWriteTokenFile(STUDIO_TOKEN_FILE)).toBe(false);
    expect(mayWriteTokenFile(AMXOS_TOKEN_FILE)).toBe(true);
  });
});

describe('the daemon must be local', () => {
  it('refuses a remote host', () => {
    // It renders from local file paths; a remote daemon could not read them,
    // and sending those paths off-box leaks the filesystem layout.
    const r = validateAmxosEndpoint('https://amxos.example.com', TOKEN);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/must be a local process/);
  });

  it('accepts the loopback spellings', () => {
    for (const h of ['127.0.0.1', 'localhost', '[::1]']) {
      expect(isLoopbackUrl(`http://${h}:${AMXOS_DEFAULT_PORT}`), h).toBe(true);
    }
    expect(isLoopbackUrl('http://10.0.0.5:47822')).toBe(false);
    expect(isLoopbackUrl('http://127.0.0.1.evil.example:47822')).toBe(false);
  });

  it('reads the port out of a URL', () => {
    expect(portOf('http://127.0.0.1:47822')).toBe(47822);
    expect(portOf('http://127.0.0.1:47822/')).toBe(47822);
    expect(portOf('http://127.0.0.1')).toBeNull();
  });
});

describe('resolution explains itself', () => {
  it('distinguishes "not configured" from "misconfigured"', () => {
    // A silent null taught nobody anything; these need different responses.
    const unset = resolveAmxosEndpoint({});
    expect(unset.ok).toBe(false);
    expect(!unset.ok && unset.reason).toMatch(/not configured/);

    const wrongPort = resolveAmxosEndpoint({
      AMXOS_DAEMON_TOKEN: TOKEN,
      AMXOS_DAEMON_URL: `http://127.0.0.1:${STUDIO_BRIDGE_PORT}`,
    });
    expect(wrongPort.ok).toBe(false);
    expect(!wrongPort.ok && wrongPort.reason).toMatch(/own bridge/);
  });

  it('defaults to the AMXOS port when only a token is given', () => {
    const r = resolveAmxosEndpoint({ AMXOS_DAEMON_TOKEN: TOKEN });
    expect(r.ok).toBe(true);
    expect(r.ok && portOf(r.url)).toBe(AMXOS_DEFAULT_PORT);
  });

  it('rejects a short token', () => {
    expect(resolveAmxosEndpoint({ AMXOS_DAEMON_TOKEN: 'short' }).ok).toBe(false);
  });
});

describe('Studio’s own bridge is unaffected', () => {
  it('still owns 47821, which WaviAgent depends on', () => {
    // The Swift companion hardcodes http://127.0.0.1:47821 and reads
    // ~/.wavi/bridge-token. Moving Studio would break a shipped client.
    expect(STUDIO_BRIDGE_PORT).toBe(47821);
    expect(STUDIO_TOKEN_FILE).toBe('.wavi/bridge-token');
  });
});
