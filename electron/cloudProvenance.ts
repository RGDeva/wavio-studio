/**
 * Which cloud minted a `cloud_id`.
 *
 * A project row's `cloud_id` is only meaningful to the deployment that issued
 * it. Nothing recorded that, and the consequence showed up in staging: this
 * install had been pointed at production, synced, then re-pointed at staging,
 * so the workstation advertised 30 sessions of which 9 carried production
 * project ids. The cloud answered `project-not-found`, which is the right
 * answer to the wrong question -- the ids should never have been offered.
 *
 * Provenance is the host, not the full base URL. `…/api` and `…/api/v2` on one
 * deployment are the same cloud and share a project namespace; two hosts never
 * do. Comparing hosts also survives a path or scheme change that is not a
 * change of cloud.
 */

/** The cloud identity of an API base, or null when it is not a usable URL. */
export function cloudOriginFromApiBase(apiBase: string | null | undefined): string | null {
  if (!apiBase || typeof apiBase !== 'string') return null;
  try {
    const host = new URL(apiBase).host.trim().toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

/**
 * Do these two refer to the same cloud?
 *
 * An unknown provenance (null) is NOT a match. Rows written before provenance
 * was recorded could have come from either deployment, and treating "unknown"
 * as "mine" is exactly the assumption that put production ids in a staging
 * heartbeat. They stay out until a sync stamps them.
 */
export function sameCloudOrigin(
  recorded: string | null | undefined,
  current: string | null | undefined,
): boolean {
  const a = cloudOriginFromApiBase(recorded) ?? normalizeHost(recorded);
  const b = cloudOriginFromApiBase(current) ?? normalizeHost(current);
  if (!a || !b) return false;
  return a === b;
}

/** A bare host that was stored without a scheme. */
function normalizeHost(value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase().replace(/\/+$/, '');
  if (!trimmed || trimmed.includes('/') || trimmed.includes(' ')) return null;
  return trimmed;
}

/**
 * The provider that can actually drive a project, from the DAW the project was
 * written in.
 *
 * Unknown returns null, and a project with no provider is not controllable
 * from here. That is the point: a Live that is running says nothing about an
 * FL Studio project, and advertising `transport.play` for one invited the
 * cloud to send a command that could only ever fail -- or, worse, land on
 * whatever Set Live happened to have open.
 */
export function providerForDaw(dawType: string | null | undefined): string | null {
  if (!dawType || typeof dawType !== 'string') return null;
  const d = dawType.trim().toLowerCase();
  if (!d) return null;
  if (d.includes('ableton') || d === 'live') return 'ableton';
  if (d.includes('fl studio') || d === 'flstudio' || d === 'fl') return 'fl-studio';
  if (d.includes('amxos')) return 'amxos';
  // Pro Tools, Logic, Cubase, Reaper, Studio One and everything else: there is
  // no provider, so there is nothing to offer.
  return null;
}

/**
 * Could this DAW session be the one the provider has open?
 *
 * Providers that can name their open session (a saved Live Set, an FL project)
 * let the advertisement narrow to one project. An unsaved Set has no name, and
 * then this cannot distinguish between the DAW's projects -- so it says yes to
 * all of them rather than guessing one, and the cloud's own
 * `session-state-mismatch` check remains the backstop.
 */
export function sessionNameMatches(
  openSessionName: string | null | undefined,
  projectName: string | null | undefined,
): boolean {
  const open = stem(openSessionName);
  if (!open) return true; // nothing claimed; do not pretend to know
  const project = stem(projectName);
  if (!project) return false;
  return open === project;
}

/** A filename reduced to what a human would call the project. */
function stem(value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string') return null;
  const base = value.trim().split(/[/\\]/).pop() ?? '';
  const noExt = base.replace(/\.(als|flp|ptx|logicx|cpr|rpp|song|amxos)$/i, '');
  const normalized = noExt.replace(/\s+/g, ' ').trim().toLowerCase();
  return normalized || null;
}
