/**
 * Centralized API configuration for Wavi Studio desktop.
 *
 * Production default: https://wavi.stream/api
 * Override via WAVI_API_BASE_URL env var (dev/preview only).
 *
 * Safety guard: WAVI_API_BASE_URL=localhost is blocked in production builds
 * (when NODE_ENV === 'production' and app is packaged).
 */

const PRODUCTION_API = 'https://wavi.stream/api';
const PRODUCTION_WEB = 'https://wavi.stream';

// Baked-in fallback for the QA build only (see electron-builder.qa.json
// extraMetadata.waviQaDefaults). A real macOS Launch-Services cold launch
// (double-click, or routing a wavi-qa:// callback to a non-running app) does
// NOT inherit terminal env vars — without this baked default, a QA build
// cold-launched by the OS would silently fall back to hitting PRODUCTION,
// not the preview deployment it's meant to test against.
function getQaDefaults(): {
  apiBase?: string; publicUrl?: string;
  workstationOrigin?: string; workstationEnabled?: string;
  privyAppId?: string;
} {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../package.json');
    return pkg.waviQaDefaults ?? {};
  } catch {
    return {};
  }
}

function resolveApiBase(): string {
  const override = process.env.WAVI_API_BASE_URL ?? getQaDefaults().apiBase;

  if (!override) return PRODUCTION_API;

  // Block localhost overrides in packaged production builds
  const isPackaged = typeof (process as any).defaultApp === 'undefined'
    && process.env.NODE_ENV === 'production';

  if (isPackaged && (override.includes('localhost') || override.includes('127.0.0.1'))) {
    console.warn('[config] WAVI_API_BASE_URL localhost blocked in packaged build — using production');
    return PRODUCTION_API;
  }

  return override.replace(/\/$/, ''); // strip trailing slash
}

export const API_BASE = resolveApiBase();

/**
 * The workstation gateway's baked staging defaults.
 *
 * Same reason the API base has them: a macOS Launch-Services cold launch --
 * double-clicking the app, or the OS routing a `wavi-qa://` callback to a
 * process it starts itself -- inherits no terminal environment. Without a
 * baked default a packaged staging build would find no origin, report the
 * gateway as "not configured" and look broken rather than unconfigured.
 *
 * An explicit environment variable still wins, so a developer can point a
 * build at a different Preview without rebuilding it.
 */
export const WORKSTATION_ORIGIN_DEFAULT: string | undefined = getQaDefaults().workstationOrigin;
export const WORKSTATION_ENABLED_DEFAULT: string | undefined = getQaDefaults().workstationEnabled;

export const IS_DEV_API = API_BASE !== PRODUCTION_API;

/**
 * The Privy app id this environment's web app uses.
 *
 * Used for DIAGNOSTICS ONLY -- the desktop never authenticates against Privy
 * directly; it opens the web app, which carries its own id. This value exists
 * so the desktop can read Privy's public allowed-domains list and say "this
 * origin is not on the list" instead of leaving a sign-in button that silently
 * does nothing. It is public (it ships in the web bundle) and a wrong value
 * can only produce a less useful diagnostic, never a failed or weakened login.
 */
export const PRIVY_APP_ID: string | undefined =
  process.env.WAVI_PRIVY_APP_ID ?? getQaDefaults().privyAppId
  ?? (IS_DEV_API ? undefined : 'cml11cexa032sl20douzq0ezr');


/**
 * Public web origin for share links and external navigation.
 * Set WAVI_PUBLIC_URL env var in dev/preview to point at the preview domain.
 * Production default: https://wavi.stream
 */
export const WEB_BASE: string = (() => {
  const override = process.env.WAVI_PUBLIC_URL ?? getQaDefaults().publicUrl;
  if (override) return override.replace(/\/$/, '');
  // If API base is overridden to a non-production URL, derive web base from it
  // by stripping the /api suffix (only when the host matches the API host).
  if (IS_DEV_API) {
    const stripped = API_BASE.replace(/\/api$/, '');
    if (stripped !== API_BASE) return stripped;
  }
  return PRODUCTION_WEB;
})();

/** Log the selected API environment once at startup — always in QA/dev, never in production. */
export function logApiEnvironment() {
  if (IS_DEV_API) {
    // Log in all non-production builds so QA never silently hits the wrong backend.
    console.log(`[config] ⚠ NON-PRODUCTION API: ${API_BASE}`);
    console.log(`[config]   WEB_BASE: ${WEB_BASE}`);
    console.log(`[config]   CHANNEL: ${CHANNEL}`);
  } else {
    // Production: single quiet confirmation line only (no full URL logged)
    console.log('[config] API: production (wavi.stream)');
  }
}

// ── Build channel ─────────────────────────────────────────────────────────────
// Determines the deep-link protocol scheme, app bundle identity, and which
// auth `channel=` param is sent to the web Auth page. Derived from already-
// validated signals (packaged state + API override) rather than a free-form
// env var, so it can't be spoofed by setting an arbitrary string.
import { resolveChannel, PROTOCOL_SCHEMES, BUNDLE_IDS, type WaviChannel } from './deepLinkValidator';
export type { WaviChannel };

export const CHANNEL: WaviChannel = (() => {
  // Lazy require to avoid pulling electron into non-main-process contexts.
  const { app } = require('electron');
  const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
  return resolveChannel({ isDev, isDevApi: IS_DEV_API });
})();

export const PROTOCOL_SCHEME = PROTOCOL_SCHEMES[CHANNEL];
export const BUNDLE_ID = BUNDLE_IDS[CHANNEL];

/** Returns the desktop auth URL for this channel, including the channel param the web Auth page uses to pick the correct callback scheme. */
export function getAuthUrl(): string {
  return `${WEB_BASE}/auth?desktop=1&channel=${CHANNEL}`;
}
