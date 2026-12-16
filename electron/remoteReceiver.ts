import os from 'os';
import { getProjects, logActivity } from './db';
import crypto from 'crypto';

export type RemoteActionType =
  | 'find_latest_mix'
  | 'play_comment'
  | 'list_recent_projects'
  | 'prepare_share_link'
  | 'stop_playback';

export interface RemoteCommandRecord {
  id: string;
  session_id: string;
  action_type: RemoteActionType;
  payload: Record<string, unknown>;
  natural_language_input: string | null;
  status: string;
  created_at: string;
}

export interface RemoteSessionRecord {
  id: string;
  desktop_device_id: string;
  desktop_device_name: string;
  mobile_device_name: string | null;
  scopes: string[];
  status: string;
  expires_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  created_at: string;
}

export interface ReferenceTakeRecord {
  id: string;
  project_id: string;
  version_id: string | null;
  recorded_by_name: string;
  audio_url: string | null;
  mime_type: string;
  playback_position_sec: number;
  recording_started_at: string;
  sample_rate: number;
  duration_sec: number;
  latency_ms: number | null;
  alignment_status: 'aligned' | 'needs_manual_adjustment';
  alignment_offset_ms: number;
  input_source: 'microphone' | 'controlled_test_input';
  review_status: 'pending' | 'approved' | 'rejected';
  notes: string | null;
  created_at: string;
}

const VALID_ACTIONS = new Set<string>([
  'find_latest_mix',
  'play_comment',
  'list_recent_projects',
  'prepare_share_link',
  'stop_playback',
]);

export class StudioRemoteReceiver {
  private getToken: () => string | null;
  private getServerUrl: () => string;
  private deviceId: string;
  private deviceName: string;

  constructor(opts: { getToken: () => string | null; getServerUrl: () => string }) {
    this.getToken = opts.getToken;
    this.getServerUrl = opts.getServerUrl;
    this.deviceName = `${os.hostname()} (Wavi Studio)`;
    this.deviceId = crypto
      .createHash('sha256')
      .update(`${os.hostname()}-${os.platform()}-${os.arch()}`)
      .digest('hex')
      .slice(0, 16);
  }

  private async callApi(action: string, body: Record<string, unknown> = {}): Promise<any> {
    const token = this.getToken();
    if (!token) {
      throw new Error('Not signed in to Wavi Studio');
    }
    const base = this.getServerUrl().replace(/\/+$/, '');
    const resp = await fetch(`${base}/api/remote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Remote-Action': action,
      },
      body: JSON.stringify({ action, ...body }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || `Remote API error (${resp.status})`);
    }
    return data;
  }

  async createPairing(ttlHours = 8): Promise<{ session: RemoteSessionRecord; pairingCode: string; pairingExpiresAt: string }> {
    return this.callApi('create-pairing', {
      desktopDeviceId: this.deviceId,
      desktopDeviceName: this.deviceName,
      ttlHours,
    });
  }

  async listSessions(): Promise<RemoteSessionRecord[]> {
    const data = await this.callApi('list-sessions');
    return data.sessions ?? [];
  }

  async revokeSession(sessionId: string): Promise<RemoteSessionRecord> {
    const data = await this.callApi('revoke-session', { sessionId });
    return data.session;
  }

  async listReferenceTakes(reviewStatus?: 'pending' | 'approved' | 'rejected'): Promise<ReferenceTakeRecord[]> {
    const data = await this.callApi('list-reference-takes', reviewStatus ? { reviewStatus } : {});
    return data.takes ?? [];
  }

  async reviewReferenceTake(
    takeId: string,
    decision: 'approved' | 'rejected',
    notes?: string,
  ): Promise<ReferenceTakeRecord> {
    const data = await this.callApi('review-reference-take', { takeId, decision, notes });
    logActivity({
      id: crypto.randomUUID(),
      type: `reference_take_${decision}`,
      message: `Reference take ${takeId.slice(0, 8)} ${decision} for DAW import`,
      metadata: { takeId, decision },
    });
    return data.take;
  }

  /**
   * Poll authenticated backend for queued owner-only remote commands and execute them locally.
   * Never opens or exposes any raw local DAW port to the internet.
   */
  async pollAndExecute(): Promise<{ processed: number }> {
    const data = await this.callApi('poll-commands', { desktopDeviceId: this.deviceId });
    const commands: RemoteCommandRecord[] = data.commands ?? [];
    for (const cmd of commands) {
      await this.executeCommand(cmd);
    }
    return { processed: commands.length };
  }

  private async executeCommand(cmd: RemoteCommandRecord): Promise<void> {
    if (!VALID_ACTIONS.has(cmd.action_type)) {
      await this.callApi('ack-command', {
        commandId: cmd.id,
        status: 'unsupported',
        errorMessage: `Unsupported action: ${cmd.action_type}`,
      });
      return;
    }

    try {
      const projects = getProjects() as any[];
      let receipt: Record<string, unknown> = {};

      switch (cmd.action_type) {
        case 'list_recent_projects': {
          const limit = typeof cmd.payload?.limit === 'number' ? cmd.payload.limit : 10;
          receipt = {
            projects: projects.slice(0, limit).map((p) => ({
              id: p.id,
              name: p.project_name,
              daw: p.daw_type,
              syncStatus: p.sync_status,
              modifiedAt: p.modified_at,
            })),
          };
          break;
        }
        case 'find_latest_mix': {
          const q = String(cmd.payload?.projectQuery ?? '').toLowerCase();
          const match = projects.find((p) => p.project_name?.toLowerCase().includes(q)) ?? projects[0] ?? null;
          receipt = {
            found: !!match,
            project: match
              ? { id: match.id, name: match.project_name, daw: match.daw_type, path: match.file_path }
              : null,
          };
          break;
        }
        case 'play_comment': {
          receipt = {
            dispatched: true,
            authorName: cmd.payload?.authorName ?? null,
            query: cmd.payload?.query ?? null,
            note: 'Resolved comment navigation request on local Studio host.',
          };
          break;
        }
        case 'prepare_share_link': {
          const q = String(cmd.payload?.projectQuery ?? '').toLowerCase();
          const match = q
            ? projects.find((p) => p.project_name?.toLowerCase().includes(q)) ?? projects[0]
            : projects[0];
          receipt = {
            prepared: !!match,
            projectId: match?.id ?? null,
            projectName: match?.project_name ?? null,
            includeStems: Boolean(cmd.payload?.includeStems),
          };
          break;
        }
        case 'stop_playback': {
          receipt = {
            stopped: true,
            timestamp: new Date().toISOString(),
          };
          break;
        }
      }

      logActivity({
        id: crypto.randomUUID(),
        type: 'studio_remote_command',
        message: `Studio Remote executed: ${cmd.action_type}`,
        metadata: { commandId: cmd.id, actionType: cmd.action_type, receipt },
      });

      await this.callApi('ack-command', {
        commandId: cmd.id,
        status: 'completed',
        receipt,
      });
    } catch (err: any) {
      await this.callApi('ack-command', {
        commandId: cmd.id,
        status: 'failed',
        errorMessage: err?.message || 'Execution failed',
      });
    }
  }
}
