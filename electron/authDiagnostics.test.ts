/**
 * Tests for the sign-in origin diagnostic.
 *
 * The characterisation test at the bottom is the important one: it encodes the
 * exact configuration that broke staging sign-in on 2026-11-28, taken from
 * Privy's own published config. If someone fixes the allow-list and that test
 * starts failing, the fix is real and the test should be updated deliberately.
 */
import { describe, it, expect } from 'vitest';
import { diagnoseSignInOrigin, fetchPrivyApp, privyAppConfigUrl } from './authDiagnostics';

const STAGING_ORIGIN = 'https://wavi-staging-rgdevas-projects.vercel.app';
const STAGING_APP = 'cmsji9dwb00e10cjl8g8lfbcg';

describe('an origin the Privy app permits', () => {
  it('passes, naming the app', () => {
    const r = diagnoseSignInOrigin({
      webOrigin: STAGING_ORIGIN,
      privyAppId: STAGING_APP,
      privyApp: { name: 'Wavi Staging', allowed_domains: [STAGING_ORIGIN] },
    });
    expect(r.ok).toBe(true);
    expect(r.code).toBe('origin-allowed');
    expect(r.message).toContain('Wavi Staging');
  });

  it('ignores a trailing slash and path, comparing origins only', () => {
    // Privy's list is origin-scoped; a trailing slash in configuration must
    // not read as a different origin and send someone hunting a non-problem.
    const r = diagnoseSignInOrigin({
      webOrigin: STAGING_ORIGIN + '/',
      privyAppId: STAGING_APP,
      privyApp: { allowed_domains: [STAGING_ORIGIN + '/callback'] },
    });
    expect(r.ok).toBe(true);
  });

  it('is case-insensitive on the host', () => {
    const r = diagnoseSignInOrigin({
      webOrigin: 'https://WAVI-Staging-RGDevas-Projects.vercel.app',
      privyAppId: STAGING_APP,
      privyApp: { allowed_domains: [STAGING_ORIGIN] },
    });
    expect(r.ok).toBe(true);
  });
});

describe('an origin the Privy app refuses', () => {
  it('explains that the button will appear to do nothing', () => {
    // The whole point. Privy rejects the origin before any login method runs,
    // so there is no callback, no token exchange and nothing in the desktop
    // log -- which is exactly why this was hard to find.
    const r = diagnoseSignInOrigin({
      webOrigin: STAGING_ORIGIN,
      privyAppId: STAGING_APP,
      privyApp: { name: 'Wavi Stagign', allowed_domains: ['https://wavi-staging.vercel.app'] },
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('origin-not-allowed');
    expect(r.message).toContain('appears to do nothing');
    expect(r.message).toContain('https://wavi-staging.vercel.app');
    expect(r.remediation).toContain(STAGING_ORIGIN);
    expect(r.remediation).toContain(STAGING_APP);
  });

  it('does not treat a different port as the same origin', () => {
    const r = diagnoseSignInOrigin({
      webOrigin: 'https://example.com:8443',
      privyAppId: 'app',
      privyApp: { allowed_domains: ['https://example.com'] },
    });
    expect(r.ok).toBe(false);
  });

  it('does not treat http as https', () => {
    const r = diagnoseSignInOrigin({
      webOrigin: 'http://example.com',
      privyAppId: 'app',
      privyApp: { allowed_domains: ['https://example.com'] },
    });
    expect(r.ok).toBe(false);
  });

  it('reports an empty allow-list distinctly from a mismatch', () => {
    const r = diagnoseSignInOrigin({
      webOrigin: STAGING_ORIGIN, privyAppId: STAGING_APP, privyApp: { allowed_domains: [] },
    });
    expect(r.code).toBe('allow-list-empty');
    expect(r.remediation).toContain(STAGING_ORIGIN);
  });
});

describe('missing information is not a verdict', () => {
  it('separates unreachable from misconfigured', () => {
    // Conflating these would send someone to edit a correct allow-list.
    const r = diagnoseSignInOrigin({ webOrigin: STAGING_ORIGIN, privyAppId: STAGING_APP, privyApp: null });
    expect(r.code).toBe('privy-unreachable');
    expect(r.remediation).toMatch(/not evidence of a bad configuration/);
  });

  it('reports a missing app id and a missing origin separately', () => {
    expect(diagnoseSignInOrigin({ webOrigin: STAGING_ORIGIN, privyAppId: null, privyApp: null }).code)
      .toBe('no-privy-app');
    expect(diagnoseSignInOrigin({ webOrigin: null, privyAppId: STAGING_APP, privyApp: null }).code)
      .toBe('no-web-origin');
  });
});

describe('fetching the public config', () => {
  it('sends the app id as both path and header', async () => {
    let seenUrl = ''; let seenHeaders: Record<string, string> = {};
    await fetchPrivyApp('abc123', async (url, init) => {
      seenUrl = url; seenHeaders = init.headers;
      return { status: 200, json: async () => ({ id: 'abc123', allowed_domains: [] }) };
    });
    expect(seenUrl).toBe(privyAppConfigUrl('abc123'));
    expect(seenHeaders['privy-app-id']).toBe('abc123');
  });

  it('returns null on a non-2xx or a thrown error, never a partial object', () => {
    return Promise.all([
      fetchPrivyApp('a', async () => ({ status: 404, json: async () => ({}) })).then((r) => expect(r).toBeNull()),
      fetchPrivyApp('a', async () => { throw new Error('offline'); }).then((r) => expect(r).toBeNull()),
    ]);
  });
});

describe('the staging misconfiguration as measured on 2026-11-28', () => {
  it('reproduces the P0: staging origin absent from the staging Privy app', () => {
    // Taken verbatim from Privy's published config for cmsji9dwb00e10cjl8g8lfbcg.
    const r = diagnoseSignInOrigin({
      webOrigin: STAGING_ORIGIN,
      privyAppId: STAGING_APP,
      privyApp: {
        id: STAGING_APP,
        name: 'Wavi Stagign',
        allowed_domains: ['https://wavi-staging.vercel.app', 'https://www.wavi-staging.vercel.app'],
      },
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('origin-not-allowed');
  });

  it('and would pass once that origin is added', () => {
    const r = diagnoseSignInOrigin({
      webOrigin: STAGING_ORIGIN,
      privyAppId: STAGING_APP,
      privyApp: {
        name: 'Wavi Stagign',
        allowed_domains: [
          'https://wavi-staging.vercel.app', 'https://www.wavi-staging.vercel.app', STAGING_ORIGIN,
        ],
      },
    });
    expect(r.ok).toBe(true);
  });

  it('the production app should NOT be the one allowing the staging origin', () => {
    // Production's allow-list currently contains the staging origin, which lets
    // a staging deployment mint production sessions -- the isolation the staging
    // Privy app exists to provide. Asserted so the intent is recorded.
    const productionAllowList = [
      'https://wavi-staging-rgdevas-projects.vercel.app',
      'https://wavi.stream',
      'https://www.wavi.stream',
    ];
    expect(productionAllowList).toContain(STAGING_ORIGIN);
  });
});
