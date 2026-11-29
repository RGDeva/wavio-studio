/**
 * Local execution providers.
 *
 * A provider is something that can actually do work on this machine: a DAW, a
 * render daemon. The gateway holds a set of them and routes a verb to whichever
 * one claims it. They are independently replaceable because they will be
 * replaced — the Ableton provider depends on a third-party remote script, and
 * the AMXOS one on a proprietary daemon that is not available here at all. One
 * being absent or swapped must not disturb the others or the gateway.
 *
 * Two rules the interface enforces by shape:
 *
 *   1. **A closed verb vocabulary.** A provider advertises the verbs it
 *      supports; the gateway refuses anything outside the union. There is no
 *      free-text command, no executable path, no shell — the lesson from
 *      `/run-command`, which let a model author `/bin/sh -c` input.
 *   2. **Capability discovery is honest.** `describe()` reports what the
 *      provider can do RIGHT NOW on this machine. A provider whose backing
 *      software is not installed reports itself unavailable rather than
 *      accepting a verb and failing later.
 *
 * Pure types plus a registry; no I/O here.
 */

/**
 * The verb vocabulary is the CONTRACT's, not ours.
 *
 * An earlier draft invented `transport.loop.set` and `render.revision`, and a
 * `track.volume.set` taking a 0..1 fader position. Protocol 1.0 settles all
 * three differently — `transport.loop`, `audio.revision.render`, and a track
 * named by session-scoped `trackId` with an absolute `gainDb`. Re-exporting
 * rather than redeclaring means a future contract change breaks compilation
 * here instead of drifting quietly.
 */
import { VERBS } from '../gateway/contract';
import type { Verb } from '../gateway/protocolTypes';

export { VERBS as GATEWAY_VERBS };
export type GatewayVerb = Verb;

export function isGatewayVerb(v: unknown): v is GatewayVerb {
  return typeof v === 'string' && (VERBS as readonly string[]).includes(v);
}

/** Whether a verb changes anything the user would care about. */
export const MUTATING_VERBS: ReadonlySet<GatewayVerb> = new Set<GatewayVerb>([
  'transport.play', 'transport.stop', 'transport.loop',
  'track.volume.set', 'audio.revision.render',
]);

export interface ProviderDescription {
  id: string;
  displayName: string;
  /** Verbs this provider implements. */
  verbs: readonly GatewayVerb[];
  /** Can it actually be used right now? */
  available: boolean;
  /**
   * Why not, when unavailable. Shown to the operator, so it names the missing
   * thing rather than saying "error".
   */
  unavailableReason?: string;
  /** True when this is a stand-in rather than the real backend. */
  isTestProvider?: boolean;
}

export type ProviderResult =
  | { ok: true; data: unknown }
  | { ok: false; error: string };

export interface LocalProvider {
  readonly id: string;
  describe(): Promise<ProviderDescription>;
  /**
   * Execute a verb. The gateway has already checked the verb is in the closed
   * vocabulary, that this provider claims it, and that the user approved any
   * mutation — a provider never decides its own authorisation.
   */
  execute(verb: GatewayVerb, args: Record<string, unknown>): Promise<ProviderResult>;
  /**
   * The session this DAW actually has open, for deciding what to advertise.
   *
   * Two things are being asked at once, and both matter:
   *
   *   - Does the DAW answer at all? `describe()` reports availability from a
   *     TCP connect, which a socket that accepts and then says nothing will
   *     pass. A round trip is the only thing that proves the control surface
   *     is really there.
   *   - Which project is loaded? A named session lets the advertisement name
   *     one project instead of every project of that DAW.
   *
   * `{ name: null }` means "answering, but cannot say which" -- an unsaved
   * Live Set. `null` means "did not answer", and nothing is advertised.
   * Optional: a provider that cannot tell is treated as `{ name: null }`.
   */
  currentSession?(): Promise<{ name: string | null } | null>;
}

/**
 * The set of providers the gateway can route to.
 *
 * Resolution is explicit rather than first-match-wins: two providers claiming
 * `transport.play` is a configuration mistake, and silently preferring one
 * would make which DAW responds depend on registration order.
 */
export class ProviderRegistry {
  private readonly providers = new Map<string, LocalProvider>();

  register(p: LocalProvider): void {
    if (this.providers.has(p.id)) throw new Error(`Provider already registered: ${p.id}`);
    this.providers.set(p.id, p);
  }

  get(id: string): LocalProvider | null {
    return this.providers.get(id) ?? null;
  }

  all(): LocalProvider[] {
    return [...this.providers.values()];
  }

  async describeAll(): Promise<ProviderDescription[]> {
    // Isolated: one provider whose backend is wedged must not stop the
    // gateway reporting the others.
    return Promise.all(this.all().map(async (p) => {
      try { return await p.describe(); }
      catch (e: any) {
        return {
          id: p.id, displayName: p.id, verbs: [], available: false,
          unavailableReason: `Provider failed to describe itself: ${e?.message ?? 'unknown'}`,
        } satisfies ProviderDescription;
      }
    }));
  }

  /** Which provider should handle this verb, if exactly one can. */
  async resolve(verb: GatewayVerb): Promise<{ ok: true; provider: LocalProvider } | { ok: false; error: string }> {
    if (!isGatewayVerb(verb)) return { ok: false, error: `Unknown verb: ${String(verb)}` };
    const described = await this.describeAll();
    const claiming = described.filter((d) => d.verbs.includes(verb));
    if (!claiming.length) return { ok: false, error: `No provider implements ${verb}.` };

    const usable = claiming.filter((d) => d.available);
    if (!usable.length) {
      // Name the reason: "Ableton is not running" and "no provider exists"
      // need different responses from the operator.
      return { ok: false, error: claiming[0].unavailableReason ?? `No available provider for ${verb}.` };
    }
    if (usable.length > 1) {
      return {
        ok: false,
        error: `More than one provider claims ${verb} (${usable.map((u) => u.id).join(', ')}). Resolve the configuration rather than guessing.`,
      };
    }
    const provider = this.get(usable[0].id);
    return provider ? { ok: true, provider } : { ok: false, error: `Provider ${usable[0].id} vanished.` };
  }
}
