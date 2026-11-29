/**
 * Why sign-in failed, named rather than guessed.
 *
 * This exists because of a real failure that cost an evening. The staging
 * deployment was served from one origin while its Privy app allowed a
 * different one, so Privy refused the origin and the Google button simply did
 * nothing. Nothing in the desktop log, nothing in the token exchange, no
 * callback — because the browser never got far enough to produce one. Every
 * layer looked healthy and the only symptom was a button that did not work.
 *
 * Privy publishes each app's allowed domains unauthenticated, so this
 * mismatch is checkable before a user ever clicks sign in. That turns an
 * invisible configuration error into a sentence naming the origin to add.
 *
 * Deliberately pure: the fetching is separate, so the comparison rules are
 * testable without a network.
 *
 * It only ever *reports*. It cannot and must not relax an origin check,
 * substitute an app id, or route authentication anywhere other than where it
 * is configured — the allow-list is a security control, and a diagnostic that
 * worked around it would be removing the protection it exists to explain.
 */

export type AuthFinding = {
  ok: boolean;
  /** Stable machine-readable code so the UI can branch without parsing prose. */
  code:
    | 'origin-allowed'
    | 'origin-not-allowed'
    | 'no-privy-app'
    | 'privy-unreachable'
    | 'no-web-origin'
    | 'allow-list-empty';
  message: string;
  /** The exact change required, when there is one. */
  remediation?: string;
};

/** Compare scheme+host+port only; Privy's allow-list is origin-scoped. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return false;
  }
}

export interface PrivyAppConfig {
  id?: string;
  name?: string;
  allowed_domains?: string[];
}

/**
 * Does the Privy app this build uses permit the origin this build opens?
 *
 * The question is narrow on purpose. A mismatch here is the difference between
 * "authentication is broken" and "this origin is not on the list", and only the
 * second one tells somebody what to change.
 */
export function diagnoseSignInOrigin(input: {
  webOrigin: string | null | undefined;
  privyAppId: string | null | undefined;
  privyApp: PrivyAppConfig | null;
}): AuthFinding {
  if (!input.webOrigin) {
    return {
      ok: false,
      code: 'no-web-origin',
      message: 'No web origin is configured, so sign-in has nowhere to go.',
      remediation: 'Set the public URL for this build.',
    };
  }
  if (!input.privyAppId) {
    return {
      ok: false,
      code: 'no-privy-app',
      message: 'No Privy app id is configured for this build.',
      remediation: 'Set the Privy app id for this environment.',
    };
  }
  if (!input.privyApp) {
    // Unreachable is not the same as misconfigured, and conflating them sends
    // someone to edit a correct allow-list.
    return {
      ok: false,
      code: 'privy-unreachable',
      message: `Could not read the Privy app configuration for ${input.privyAppId}.`,
      remediation: 'Check network access to auth.privy.io; this is not evidence of a bad configuration.',
    };
  }

  const allowed = input.privyApp.allowed_domains ?? [];
  if (!allowed.length) {
    return {
      ok: false,
      code: 'allow-list-empty',
      message: `Privy app "${input.privyApp.name ?? input.privyAppId}" has no allowed domains, so every origin is refused.`,
      remediation: `Add ${new URL(input.webOrigin).origin} to that app's allowed domains.`,
    };
  }

  if (allowed.some((d) => sameOrigin(d, input.webOrigin!))) {
    return {
      ok: true,
      code: 'origin-allowed',
      message: `Privy app "${input.privyApp.name ?? input.privyAppId}" permits ${new URL(input.webOrigin).origin}.`,
    };
  }

  return {
    ok: false,
    code: 'origin-not-allowed',
    message: `Privy app "${input.privyApp.name ?? input.privyAppId}" does not permit ${new URL(input.webOrigin).origin}. `
      + `It allows: ${allowed.join(', ')}. Privy refuses the origin before any login method runs, `
      + 'so the sign-in button appears to do nothing and no callback is ever produced.',
    remediation: `Add ${new URL(input.webOrigin).origin} to the allowed domains of Privy app ${input.privyAppId}, `
      + 'or serve this build from an origin already on that list.',
  };
}

/** Privy's unauthenticated app-config endpoint. */
export function privyAppConfigUrl(appId: string): string {
  return `https://auth.privy.io/api/v1/apps/${encodeURIComponent(appId)}`;
}

/**
 * Fetch the public Privy app config.
 *
 * Returns null rather than throwing, so an offline machine reports
 * "unreachable" instead of looking like a configuration fault.
 */
export async function fetchPrivyApp(
  appId: string,
  fetchImpl: (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number; json(): Promise<unknown> }>,
): Promise<PrivyAppConfig | null> {
  try {
    const res = await fetchImpl(privyAppConfigUrl(appId), { headers: { 'privy-app-id': appId } });
    if (res.status < 200 || res.status >= 300) return null;
    const body = await res.json();
    return body && typeof body === 'object' ? (body as PrivyAppConfig) : null;
  } catch {
    return null;
  }
}
