/**
 * Constructs the gateway from the app's own singletons and exposes it over IPC.
 *
 * Kept apart from `main.ts` so the wiring is one call there rather than a
 * hundred lines in an already long startup sequence, and so the pieces that
 * need judgement — which projects to advertise, how approval is asked — are
 * somewhere they can be read on their own.
 *
 * Two decisions worth stating:
 *
 * **Approval is a native dialog, not renderer UI.** The prompt authorises
 * touching the user's DAW on an instruction that arrived from the network. A
 * window the renderer draws could be covered, restyled or raced by page
 * content; `dialog.showMessageBox` cannot. The cost is that it is plain, which
 * for this one prompt is the right trade.
 *
 * **Only synced projects are advertised.** A session is addressable from the
 * cloud by its cloud project id, so a project that has never synced has
 * nothing the cloud could name. Advertising it with a local id would publish a
 * session that no `discover` call can resolve and no command can target.
 */
import { BrowserWindow, dialog, ipcMain, safeStorage } from 'electron';
import { GatewayRuntime, secretStore, type RuntimeStatus } from './runtime';
import type { ApprovalRequest } from './orchestrator';
import { requiresLocalApproval } from './contract';
import type { JournalDb } from './journal';
import type { WorkstationStatus, Verb } from './protocolTypes';
import { ProviderRegistry, type GatewayVerb } from '../providers/types';
import { AbletonProvider, SocketTransport } from '../providers/abletonProvider';
import type { HttpFetch } from './workstationClient';
import {
  cloudOriginFromApiBase, sameCloudOrigin, providerForDaw, sessionNameMatches,
} from '../cloudProvenance';
import { WORKSTATION_ORIGIN_DEFAULT, WORKSTATION_ENABLED_DEFAULT } from '../config';

export interface InstallOptions {
  db: JournalDb & { prepare(sql: string): any };
  store: { get(key: string, def?: unknown): unknown; set(key: string, value: unknown): void; delete(key: string): void };
  getAuthToken: () => string | null;
  getWindow: () => BrowserWindow | null;
  log: (event: string, detail?: Record<string, unknown>) => void;
  label: string;
  env?: Record<string, string | undefined>;
}

/** Plain-language summaries, so a prompt says what will happen to what. */
function describeOperation(req: ApprovalRequest): string {
  const a = req.arguments as Record<string, unknown>;
  switch (req.verb) {
    case 'transport.play': return 'start playback';
    case 'transport.stop': return 'stop playback';
    case 'transport.loop': return `turn loop ${a.enabled ? 'on' : 'off'}`;
    case 'track.volume.set':
      return `set ${String(a.trackId ?? 'a track')} to ${String(a.gainDb ?? '?')} dB`;
    case 'audio.revision.render': return 'render a new audio revision';
    case 'session.read':
    case 'session.state.read': return 'read the current session state';
    default: return `perform ${req.verb}`;
  }
}

export function installWorkstationGateway(opts: InstallOptions): GatewayRuntime {
  const providers = new ProviderRegistry();
  providers.register(new AbletonProvider(new SocketTransport()));

  const store = secretStore({
    get: (key) => {
      const v = opts.store.get(key, null);
      return typeof v === 'string' ? v : null;
    },
    set: (key, value) => opts.store.set(key, value),
    protect: (plaintext) => {
      try {
        if (!safeStorage.isEncryptionAvailable()) return null;
        return safeStorage.encryptString(plaintext).toString('base64');
      } catch { return null; }
    },
    unprotect: (ciphertext) => {
      try {
        if (!safeStorage.isEncryptionAvailable()) return null;
        return safeStorage.decryptString(Buffer.from(ciphertext, 'base64'));
      } catch { return null; }
    },
  });

  const askApproval = async (req: ApprovalRequest): Promise<boolean> => {
    const win = opts.getWindow();
    if (!win || win.isDestroyed()) {
      // No window means nobody can be asked, and nobody asked means no
      // consent. Silence must not execute.
      opts.log('gateway-approval-no-window', { verb: req.verb });
      return false;
    }
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Allow', 'Deny'],
      defaultId: 1,
      cancelId: 1,
      title: 'Wavi workstation request',
      message: `Allow Wavi to ${describeOperation(req)}?`,
      detail: `This was requested from your Wavi account and will run in ${req.provider}.`
        + `\n\nIt expires at ${req.expiresAt}.`,
      noLink: true,
    });
    return response === 0;
  };

  /**
   * The sessions this workstation offers.
   *
   * An advertisement is a promise that a command sent for it can actually run
   * here, and the previous version made three promises it could not keep. It
   * offered every synced project to whatever cloud happened to be configured,
   * including ids minted by a different deployment; it attached the union of
   * every available provider's verbs to every project; and it took a provider
   * at its word that a TCP connect meant the DAW was there. In one staging
   * heartbeat that was 30 sessions, 9 with production project ids, all 30
   * offering Ableton's transport to FL Studio and Pro Tools projects.
   *
   * Four things are now required of every session advertised:
   *
   *   1. Its `cloud_id` was minted by the cloud this gateway talks to.
   *   2. Its DAW maps to a provider -- not just any provider.
   *   3. That provider answers a round trip right now.
   *   4. If the provider can name its open session, this project is it.
   *
   * Capabilities come from that one provider, never the union.
   */
  const sessions = async (): Promise<WorkstationStatus['sessions']> => {
    const described = await providers.describeAll();
    const availableById = new Map(described.filter((d) => d.available).map((d) => [d.id, d]));
    if (!availableById.size) return [];

    const currentCloud = cloudOriginFromApiBase(env.WAVI_WORKSTATION_ORIGIN);
    if (!currentCloud) {
      opts.log('gateway-sessions-skipped', { reason: 'no-cloud-origin' });
      return [];
    }

    let rows: Array<{
      id: string; project_name: string | null; daw_type: string | null;
      cloud_id: string | null; cloud_version_id: string | null; cloud_origin: string | null;
    }> = [];
    try {
      rows = opts.db.prepare(
        `SELECT id, project_name, daw_type, cloud_id, cloud_version_id, cloud_origin FROM projects
          WHERE cloud_id IS NOT NULL AND cloud_version_id IS NOT NULL
          ORDER BY modified_at DESC LIMIT 200`,
      ).all() as any[];
    } catch (e: any) {
      opts.log('gateway-sessions-query-failed', { message: e?.message ?? 'unknown' });
      return [];
    }

    // One round trip per provider, not per project.
    const openByProvider = new Map<string, { name: string | null } | null>();
    const openSessionOf = async (providerId: string) => {
      if (!openByProvider.has(providerId)) {
        const p = providers.get(providerId);
        openByProvider.set(
          providerId,
          p?.currentSession ? await p.currentSession().catch(() => null) : { name: null },
        );
      }
      return openByProvider.get(providerId)!;
    };

    const out: WorkstationStatus['sessions'] = [];
    const skipped = { foreignCloud: 0, noProvider: 0, providerDown: 0, otherSession: 0 };

    for (const r of rows) {
      if (out.length >= 32) break;
      if (!sameCloudOrigin(r.cloud_origin, currentCloud)) { skipped.foreignCloud++; continue; }

      const providerId = providerForDaw(r.daw_type);
      if (!providerId || !availableById.has(providerId)) { skipped.noProvider++; continue; }

      const open = await openSessionOf(providerId);
      if (!open) { skipped.providerDown++; continue; }
      if (!sessionNameMatches(open.name, r.project_name)) { skipped.otherSession++; continue; }

      const description = availableById.get(providerId)!;
      out.push({
        sessionId: r.id,
        projectId: r.cloud_id!,
        projectStateRevision: r.cloud_version_id!,
        capabilities: description.verbs.slice(0, 32).map((verb) => ({
          verb: verb as Verb,
          provider: providerId as WorkstationStatus['sessions'][number]['capabilities'][number]['provider'],
          requiresLocalApproval: requiresLocalApproval(verb as GatewayVerb),
        })),
      });
    }

    // Worth a line: "nothing is advertised" is the single most confusing state
    // this gateway can be in, and the reason is never visible from the cloud.
    if (!out.length || skipped.foreignCloud || skipped.providerDown) {
      opts.log('gateway-sessions', { advertised: out.length, considered: rows.length, ...skipped });
    }
    return out;
  };

  const fetchImpl: HttpFetch = async (url, init) => {
    const res = await fetch(url, { method: init.method, headers: init.headers, body: init.body });
    return { status: res.status, json: () => res.json() };
  };

  /*
   * An explicit environment variable wins; the baked staging default is the
   * fallback. A cold launch by Launch Services inherits no terminal
   * environment, so without the fallback a packaged staging build would report
   * the gateway "not configured" and look broken rather than unconfigured.
   */
  const baseEnv = opts.env ?? (process.env as Record<string, string | undefined>);
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    WAVI_WORKSTATION_ORIGIN: baseEnv.WAVI_WORKSTATION_ORIGIN
      ?? baseEnv.WAVI_WORKSTATION_API_ORIGIN ?? WORKSTATION_ORIGIN_DEFAULT,
    WAVI_WORKSTATION_ENABLED: baseEnv.WAVI_WORKSTATION_ENABLED ?? WORKSTATION_ENABLED_DEFAULT,
  };

  const runtime = new GatewayRuntime({
    env,
    store,
    db: opts.db,
    providers,
    getAuthToken: opts.getAuthToken,
    askApproval,
    sessions,
    log: opts.log,
    fetchImpl,
    label: opts.label,
  });

  ipcMain.handle('workstation:status', (): RuntimeStatus => runtime.status());
  ipcMain.handle('workstation:pair', () => runtime.pair());
  ipcMain.handle('workstation:start', () => { runtime.start(); return runtime.status(); });
  ipcMain.handle('workstation:stop', () => { runtime.stop(); return runtime.status(); });
  ipcMain.handle('workstation:providers', () => providers.describeAll());

  return runtime;
}
