import os from 'os';
import type { NavigateToCommentResult } from './reviewNotes';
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
]);

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const PLAY_REQUEST_MAX_AGE_MS = 120_000;

interface ReceiverOptions {
  getToken: () => string | null;
  getServerUrl: () => string;
  generation: () => number;
  navigate: (input: unknown, requireUniqueAuthor: boolean, authorized: () => boolean) => Promise<NavigateToCommentResult>;
}

export class StudioRemoteReceiver {
  private polling = false;
  private deviceId: string;
  private deviceName: string;

  constructor(private readonly opts: ReceiverOptions) {
    this.deviceName = `${os.hostname()} (Wavi Studio)`;
    this.deviceId = crypto
      .createHash('sha256')
      .update(`${os.hostname()}-${os.platform()}-${os.arch()}`)
      .digest('hex')
      .slice(0, 16);
  }

  private async callApi(action: string, body: Record<string, unknown> = {}): Promise<any> {
    const token = this.opts.getToken();
    if (!token) {
      throw new Error('Not signed in to Wavi Studio');
    }
    const base = this.opts.getServerUrl().replace(/\/+$/, '');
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
    if (this.polling) return { processed: 0 };
    this.polling = true;
    try {
      const token = this.opts.getToken();
      const epoch = this.opts.generation();
      const current = () => !!token && token === this.opts.getToken() && epoch === this.opts.generation();
      const data = await this.callApi('poll-commands', { desktopDeviceId: this.deviceId });
      const commands: RemoteCommandRecord[] = data.commands ?? [];
      const processed = new Set<string>();
      for (const cmd of commands) {
        if (!current()) break;
        if (!cmd.id || processed.has(cmd.id) || cmd.status !== 'queued') continue;
        await this.executeCommand(cmd, current);
        processed.add(cmd.id);
      }
      return { processed: processed.size };
    } finally {
      this.polling = false;
    }
  }

  private async playComment(cmd: RemoteCommandRecord, current: () => boolean) {
    const { projectId, versionId, commentId } = cmd.payload ?? {};
    if (typeof projectId !== 'string' || !uuid.test(projectId) ||
        (versionId !== undefined && (typeof versionId !== 'string' || !uuid.test(versionId))) ||
        typeof commentId !== 'string' || !uuid.test(commentId)) {
      throw new Error('Select a cloud project and review comment by ID.');
    }
    const requestTime = Date.parse(cmd.created_at);
    const fresh = () => Number.isFinite(requestTime) && Date.now() - requestTime < PLAY_REQUEST_MAX_AGE_MS;
    if (!fresh()) throw new Error('Remote navigation request expired.');
    const session = (await this.listSessions()).find(s => s.id === cmd.session_id);
    if (!current() || !fresh() || !session || session.desktop_device_id !== this.deviceId ||
        session.status !== 'active' || session.revoked_at !== null ||
        !(Date.parse(session.expires_at) > Date.now()) || !Array.isArray(session.scopes) ||
        !session.scopes.includes('comments:navigate') || !session.scopes.includes('transport:control')) {
      throw new Error('Remote navigation is not authorized.');
    }
    const matches = (getProjects() as { id: string; cloud_id?: string }[])
      .filter(project => project.cloud_id === projectId);
    if (matches.length !== 1) throw new Error('No unique local project for this comment.');
    const expiresAt = Date.parse(session.expires_at);
    const result = await this.opts.navigate({
      version: 1, tool: 'navigate_to_comment', arguments: {
        projectId: matches[0].id, commentId, ...(versionId !== undefined && { versionId }),
      },
    }, false, () => current() && fresh() && Date.now() < expiresAt);
    if (result.status !== 'seek_verified' && result.status !== 'opened_player') {
      throw new Error('Comment navigation was not confirmed.');
    }
    return { status: result.status, playbackVerified: result.status === 'seek_verified',
      ...(result.warning && { warning: result.warning }) };
  }

  private async executeCommand(cmd: RemoteCommandRecord, current: () => boolean): Promise<void> {
    if (!VALID_ACTIONS.has(cmd.action_type)) {
      await this.callApi('ack-command', {
        commandId: cmd.id,
        status: 'unsupported',
        errorMessage: `Unsupported action: ${cmd.action_type}`,
      });
      return;
    }

    if (cmd.action_type === 'play_comment') {
      const { command } = await this.callApi('ack-command', { commandId: cmd.id, status: 'running' });
      if (!current()) return;
      if (command?.id !== cmd.id || command.status !== 'running' || command.session_id !== cmd.session_id) {
        throw new Error('Could not confirm pending command.');
      }
    }
    let receipt: Record<string, unknown>;
    try {
      const projects = cmd.action_type === 'play_comment' ? [] : getProjects() as any[];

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
              ? { id: match.id, name: match.project_name, daw: match.daw_type }
              : null,
          };
          break;
        }
        case 'play_comment':
          receipt = await this.playComment(cmd, current);
          break;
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
        default:
          return;
      }
    } catch {
      if (current()) await this.callApi('ack-command', {
        commandId: cmd.id,
        status: 'failed',
        errorMessage: cmd.action_type === 'play_comment'
          ? 'Navigation not confirmed. Check pairing permissions and select a specific project and comment.'
          : 'Execution failed',
      });
      return;
    }

    if (!current()) return;
    await this.callApi('ack-command', { commandId: cmd.id, status: 'completed', receipt });
    if (!current()) return;
    logActivity({
      id: crypto.randomUUID(),
      type: 'studio_remote_command',
      message: cmd.action_type === 'play_comment'
        ? receipt.playbackVerified ? 'Studio Remote: playback verified' : 'Studio Remote: opened review player'
        : `Studio Remote executed: ${cmd.action_type}`,
      metadata: { commandId: cmd.id, actionType: cmd.action_type, receipt },
    });
  }
}
