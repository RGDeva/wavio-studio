/**
 * Ableton Live, driven through the AbletonMCP remote script.
 *
 * Why this route: Live has no documented out-of-process control API. The only
 * supported surfaces are the Live Object Model reached from a MIDI Remote
 * Script or a Max for Live device. `ahujasid/ableton-mcp` (MIT) ships a remote
 * script that exposes the LOM over a newline-delimited JSON socket, and it
 * covers precisely the actions needed: session state, transport, track volume.
 *
 * Only the REMOTE SCRIPT is used. Its Python MCP server is not needed — Wavi
 * speaks the socket protocol directly — which keeps the dependency to one file
 * the user installs into Live, and leaves Wavi's own gateway as the only thing
 * deciding what may run.
 *
 * A security note that shapes the design: the remote script's socket is
 * **unauthenticated** — its own source says so — so any local process can
 * drive Live once Live is running it. Wavi therefore treats it as an
 * *actuator*, never as a trust boundary. Approval happens in the gateway,
 * before anything reaches this file. Connecting to it grants Wavi no authority
 * it did not already have, and Wavi must not widen that surface by proxying
 * arbitrary commands into it.
 */
import * as net from 'net';
import type { LocalProvider, ProviderDescription, ProviderResult, GatewayVerb } from './types';

/** The port AbletonMCP's remote script listens on. */
export const ABLETON_REMOTE_PORT = 9877;
const CONNECT_TIMEOUT_MS = 1500;
const COMMAND_TIMEOUT_MS = 10_000;
/** Runs on every heartbeat, so it must not be able to hold one up. */
const SESSION_PROBE_TIMEOUT_MS = 2_000;

export interface AbletonTransport {
  /** Send one command and read one JSON reply. */
  send(command: Record<string, unknown>, timeoutMs: number): Promise<any>;
  /** Is Live reachable with the script loaded? */
  probe(): Promise<boolean>;
}

/** Real socket transport. Injected so the provider is testable without Live. */
export class SocketTransport implements AbletonTransport {
  constructor(private readonly port = ABLETON_REMOTE_PORT, private readonly host = '127.0.0.1') {}

  probe(): Promise<boolean> {
    return new Promise((resolve) => {
      const s = new net.Socket();
      const done = (v: boolean) => { try { s.destroy(); } catch { /* ignore */ } resolve(v); };
      s.setTimeout(CONNECT_TIMEOUT_MS);
      s.once('connect', () => done(true));
      s.once('timeout', () => done(false));
      s.once('error', () => done(false));
      s.connect(this.port, this.host);
    });
  }

  send(command: Record<string, unknown>, timeoutMs = COMMAND_TIMEOUT_MS): Promise<any> {
    return new Promise((resolve, reject) => {
      const s = new net.Socket();
      let buf = '';
      let settled = false;
      const finish = (fn: () => void) => { if (settled) return; settled = true; try { s.destroy(); } catch { /* ignore */ } fn(); };

      s.setTimeout(timeoutMs);
      s.once('timeout', () => finish(() => reject(new Error('Ableton did not respond in time.'))));
      s.once('error', (e) => finish(() => reject(e)));
      s.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        // The script answers with one JSON object. Parse as soon as it is
        // complete rather than waiting for close, which it may not do.
        try {
          const parsed = JSON.parse(buf);
          finish(() => resolve(parsed));
        } catch { /* keep reading */ }
      });
      s.once('close', () => {
        if (settled) return;
        try { finish(() => resolve(JSON.parse(buf))); }
        catch { finish(() => reject(new Error('Ableton sent an incomplete reply.'))); }
      });
      s.connect(this.port, '127.0.0.1', () => s.write(JSON.stringify(command)));
    });
  }
}

/** Verbs this provider implements — the closed set, nothing more. */
const VERBS: readonly GatewayVerb[] = [
  'session.read', 'session.state.read', 'transport.play', 'transport.stop',
  'transport.loop', 'track.volume.set',
];

/**
 * Track identity, as the contract requires.
 *
 * "Session state and track IDs come from that adapter." The cloud treats a
 * trackId as opaque, so the adapter mints one it can resolve later. Ableton
 * addresses tracks positionally, so the id carries the index — but it is
 * parsed back through this function rather than `Number(trackId)` anywhere,
 * so a cloud that echoes a malformed id cannot be turned into an index by
 * accident.
 */
export function abletonTrackId(index: number): string {
  return `ableton:track:${index}`;
}

export function parseAbletonTrackId(trackId: unknown): number | null {
  if (typeof trackId !== 'string') return null;
  const m = trackId.match(/^ableton:track:(\d+)$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export class AbletonProvider implements LocalProvider {
  readonly id = 'ableton';

  constructor(private readonly transport: AbletonTransport = new SocketTransport()) {}

  async describe(): Promise<ProviderDescription> {
    const reachable = await this.transport.probe().catch(() => false);
    return {
      id: this.id,
      displayName: 'Ableton Live',
      verbs: VERBS,
      available: reachable,
      ...(reachable ? {} : {
        unavailableReason:
          'Ableton Live is not reachable. Start Live with the AbletonMCP control surface enabled '
          + '(Settings → Link/Tempo/MIDI → Control Surface: AbletonMCP).',
      }),
    };
  }

  /**
   * What Live has open, asked with a real round trip.
   *
   * A short timeout on purpose: this runs on every heartbeat, and a Live that
   * is mid-freeze should make the workstation advertise nothing rather than
   * stall the heartbeat behind a ten-second command timeout.
   *
   * An unsaved Set answers `name: ""`. That is reported as `null` -- answering,
   * but unable to identify itself -- and not mistaken for a Set called "".
   */
  async currentSession(): Promise<{ name: string | null } | null> {
    try {
      const raw = this.unwrap(await this.transport.send({ type: 'get_session_info' }, SESSION_PROBE_TIMEOUT_MS));
      if (!raw.ok) return null;
      const name = (raw.data as Record<string, unknown> | undefined)?.name;
      return { name: typeof name === 'string' && name.trim() ? name.trim() : null };
    } catch {
      return null;
    }
  }

  async execute(verb: GatewayVerb, args: Record<string, unknown>): Promise<ProviderResult> {
    try {
      switch (verb) {
        case 'session.read':
          return this.unwrap(await this.transport.send({ type: 'get_session_info' }, COMMAND_TIMEOUT_MS));

        case 'session.state.read': {
          // Shaped as the contract's ObservedState so a receipt can carry it
          // without the gateway reinterpreting a DAW-specific payload.
          const raw = this.unwrap(await this.transport.send({ type: 'get_session_info' }, COMMAND_TIMEOUT_MS));
          if (!raw.ok) return raw;
          const info = (raw.data ?? {}) as Record<string, unknown>;
          return {
            ok: true,
            data: {
              playing: info.is_playing === true,
              loopEnabled: info.loop === true,
              tempo: typeof info.tempo === 'number' ? info.tempo : null,
            },
          };
        }

        case 'transport.play':
          return this.unwrap(await this.transport.send({ type: 'start_playback' }, COMMAND_TIMEOUT_MS));

        case 'transport.stop':
          return this.unwrap(await this.transport.send({ type: 'stop_playback' }, COMMAND_TIMEOUT_MS));

        case 'transport.loop': {
          if (typeof args.enabled !== 'boolean') {
            return { ok: false, error: 'transport.loop needs enabled: boolean.' };
          }
          return this.unwrap(await this.transport.send(
            { type: 'set_song_settings', params: { loop: args.enabled } }, COMMAND_TIMEOUT_MS));
        }

        case 'track.volume.set': {
          // The track is named explicitly, never "the selected track" — a
          // remote instruction must not depend on where the user's mouse is.
          const trackIndex = parseAbletonTrackId(args.trackId);
          if (trackIndex === null) {
            return { ok: false, error: 'track.volume.set needs a trackId this adapter issued.' };
          }
          // ABSOLUTE dB, per the contract. Live's remote script accepts
          // volume_db directly, so there is no normalised-fader conversion to
          // get wrong — and a relative or 0..1 value means something
          // different on every DAW.
          const gainDb = args.gainDb;
          if (typeof gainDb !== 'number' || !Number.isFinite(gainDb)) {
            return { ok: false, error: 'track.volume.set needs a finite gainDb.' };
          }
          if (gainDb > 6 || gainDb < -70) {
            // Live's fader runs to +6 dB; beyond it the request is a mistake
            // rather than an instruction, and clamping silently would hide it.
            return { ok: false, error: 'gainDb must be between -70 and +6.' };
          }
          // Live refuses the mutation outright unless the caller has just read
          // the target and hands back the identity token Live minted for it
          // (`identity_required`, then `stale_target` once it no longer refers
          // to the same object). That is not a quirk to route around: it is the
          // same precondition the contract puts on adapters -- validate the live
          // target before writing to it -- and it closes the window where the
          // user deletes or reorders a track between the read and the write,
          // which would otherwise move a different track's fader.
          const probe = this.unwrap(await this.transport.send(
            { type: 'get_mixer_state', params: { track_index: trackIndex, track_type: 'track' } },
            COMMAND_TIMEOUT_MS,
          ));
          if (!probe.ok) return probe;
          const targetId = (probe.data as Record<string, unknown> | undefined)?.target_id;
          if (typeof targetId !== 'string' || !targetId) {
            return { ok: false, error: 'Ableton returned no target identity for that track; refusing to write blind.' };
          }
          const params: Record<string, unknown> = {
            track_index: trackIndex,
            track_type: 'track',
            target_id: targetId,
            volume_db: gainDb,
          };
          if (typeof args.expectedTrackName === 'string' && args.expectedTrackName) {
            params.expected_track_name = args.expectedTrackName;
          }
          return this.unwrap(await this.transport.send({ type: 'set_track_mixer', params }, COMMAND_TIMEOUT_MS));
        }

        default:
          return { ok: false, error: `Ableton provider does not implement ${verb}.` };
      }
    } catch (e: any) {
      return { ok: false, error: `Ableton command failed: ${e?.message ?? 'unknown error'}` };
    }
  }

  /** The script answers {status: 'success'|'error', result|message}. */
  private unwrap(reply: any): ProviderResult {
    if (!reply || typeof reply !== 'object') return { ok: false, error: 'Ableton sent an unreadable reply.' };
    if (reply.status === 'success') return { ok: true, data: reply.result ?? null };
    return { ok: false, error: String(reply.message ?? reply.error ?? 'Ableton reported an error.') };
  }
}
