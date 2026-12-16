"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.StudioRemoteReceiver = void 0;
const os_1 = __importDefault(require("os"));
const db_1 = require("./db");
const crypto_1 = __importDefault(require("crypto"));
const VALID_ACTIONS = new Set([
    'find_latest_mix',
    'play_comment',
    'list_recent_projects',
    'prepare_share_link',
    'stop_playback',
]);
class StudioRemoteReceiver {
    constructor(opts) {
        this.getToken = opts.getToken;
        this.getServerUrl = opts.getServerUrl;
        this.deviceName = `${os_1.default.hostname()} (Wavi Studio)`;
        this.deviceId = crypto_1.default
            .createHash('sha256')
            .update(`${os_1.default.hostname()}-${os_1.default.platform()}-${os_1.default.arch()}`)
            .digest('hex')
            .slice(0, 16);
    }
    async callApi(action, body = {}) {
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
    async createPairing(ttlHours = 8) {
        return this.callApi('create-pairing', {
            desktopDeviceId: this.deviceId,
            desktopDeviceName: this.deviceName,
            ttlHours,
        });
    }
    async listSessions() {
        const data = await this.callApi('list-sessions');
        return data.sessions ?? [];
    }
    async revokeSession(sessionId) {
        const data = await this.callApi('revoke-session', { sessionId });
        return data.session;
    }
    async listReferenceTakes(reviewStatus) {
        const data = await this.callApi('list-reference-takes', reviewStatus ? { reviewStatus } : {});
        return data.takes ?? [];
    }
    async reviewReferenceTake(takeId, decision, notes) {
        const data = await this.callApi('review-reference-take', { takeId, decision, notes });
        (0, db_1.logActivity)({
            id: crypto_1.default.randomUUID(),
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
    async pollAndExecute() {
        const data = await this.callApi('poll-commands', { desktopDeviceId: this.deviceId });
        const commands = data.commands ?? [];
        for (const cmd of commands) {
            await this.executeCommand(cmd);
        }
        return { processed: commands.length };
    }
    async executeCommand(cmd) {
        if (!VALID_ACTIONS.has(cmd.action_type)) {
            await this.callApi('ack-command', {
                commandId: cmd.id,
                status: 'unsupported',
                errorMessage: `Unsupported action: ${cmd.action_type}`,
            });
            return;
        }
        try {
            const projects = (0, db_1.getProjects)();
            let receipt = {};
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
            (0, db_1.logActivity)({
                id: crypto_1.default.randomUUID(),
                type: 'studio_remote_command',
                message: `Studio Remote executed: ${cmd.action_type}`,
                metadata: { commandId: cmd.id, actionType: cmd.action_type, receipt },
            });
            await this.callApi('ack-command', {
                commandId: cmd.id,
                status: 'completed',
                receipt,
            });
        }
        catch (err) {
            await this.callApi('ack-command', {
                commandId: cmd.id,
                status: 'failed',
                errorMessage: err?.message || 'Execution failed',
            });
        }
    }
}
exports.StudioRemoteReceiver = StudioRemoteReceiver;
