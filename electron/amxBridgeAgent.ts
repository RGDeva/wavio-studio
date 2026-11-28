import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getAllFiles, logActivity } from './db';

const API_BASE = process.env.WAVI_API_BASE || 'https://wavi.stream/api';
const AMX_POLL_INTERVAL_MS = 6000;

interface DaemonEndpointInfo {
  url: string;
  token: string;
}

/**
 * Coordinates Wavi Studio with the local AMXOS daemon (127.0.0.1:47821):
 *  1. Provisions ~/.wavi/bridge-token (chmod 600) so WaviAgent can talk to :47821.
 *  2. Polls /api/amx?action=claim-next-job for remote verbal processing commands
 *     submitted from Wavi mobile/web, dispatches them to /amx/v1/verbal-revision,
 *     uploads the finished WAV back to Wavi Cloud, and attaches the 164-metric receipt.
 */
export class AmxBridgeAgent {
  private authToken: string | null = null;
  private running = false;
  private busy = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  provisionBridgeTokenFile(): string {
    const waviDir = path.join(os.homedir(), '.wavi');
    const tokenPath = path.join(waviDir, 'bridge-token');
    fs.mkdirSync(waviDir, { recursive: true });
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, 'utf-8').trim();
      if (existing.length >= 24) return existing;
    }
    const fresh = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenPath, `${fresh}\n`, { encoding: 'utf-8', mode: 0o600 });
    return fresh;
  }

  setAuthToken(token: string | null) {
    this.authToken = token;
  }

  start() {
    if (this.running) return;
    this.provisionBridgeTokenFile();
    this.running = true;
    this.pollTimer = setInterval(() => {
      void this.tick();
    }, AMX_POLL_INTERVAL_MS);
    void this.tick();
  }

  stop() {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private resolveDaemonEndpoint(): DaemonEndpointInfo | null {
    const envTok = (process.env.AMXOS_DAEMON_TOKEN || '').trim();
    const envUrl = (process.env.AMXOS_DAEMON_URL || 'http://127.0.0.1:47821').trim();
    if (envTok.length >= 24) {
      return { url: envUrl.replace(/\/+$/, ''), token: envTok };
    }
    const wsRoot = process.env.AMX_WORKSPACE_ROOT || 'C:\\AMX-Workspace';
    const epPath =
      process.env.AMXOS_DAEMON_ENDPOINT_FILE ||
      path.join(wsRoot, 'artifacts', 'amxos-daemon', 'daemon_endpoint.json');
    try {
      if (!fs.existsSync(epPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(epPath, 'utf-8'));
      if (typeof parsed?.token === 'string' && parsed.token.length >= 24) {
        const url = typeof parsed?.url === 'string' ? parsed.url : 'http://127.0.0.1:47821';
        return { url: url.replace(/\/+$/, ''), token: parsed.token };
      }
    } catch {
      return null;
    }
    return null;
  }

  private findLocalSourceWav(sourceSha256: string | null, assetName: string | null): string | null {
    const rows = getAllFiles(1000, 0) as Array<{
      file_path: string;
      file_name: string;
      checksum?: string | null;
    }>;
    if (sourceSha256) {
      const norm = sourceSha256.replace(/^sha256:/i, '').toLowerCase();
      const byHash = rows.find(
        (r) =>
          typeof r.checksum === 'string' &&
          r.checksum.toLowerCase() === norm &&
          r.file_path.toLowerCase().endsWith('.wav') &&
          fs.existsSync(r.file_path)
      );
      if (byHash) return byHash.file_path;
    }
    if (assetName) {
      const targetLower = assetName.toLowerCase();
      const byName = rows.find(
        (r) =>
          (r.file_name.toLowerCase() === targetLower ||
            path.parse(r.file_name).name.toLowerCase() === path.parse(targetLower).name) &&
          r.file_path.toLowerCase().endsWith('.wav') &&
          fs.existsSync(r.file_path)
      );
      if (byName) return byName.file_path;
    }
    return null;
  }

  private async uploadRenderedRevision(
    outputWavPath: string,
    projectId: string | null
  ): Promise<{ fileUrl: string | null }> {
    if (!this.authToken || !projectId || !fs.existsSync(outputWavPath)) {
      return { fileUrl: null };
    }
    const stats = fs.statSync(outputWavPath);
    const fileBuf = fs.readFileSync(outputWavPath);
    const sha256 = crypto.createHash('sha256').update(fileBuf).digest('hex');
    const fileName = path.basename(outputWavPath);

    const presignRes = await fetch(`${API_BASE}/files/presign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authToken}`,
      },
      body: JSON.stringify({ fileName, fileSize: stats.size, sha256, projectId }),
    });
    if (!presignRes.ok) return { fileUrl: null };
    const presignData = (await presignRes.json()) as any;
    if (presignData.deduplicated && presignData.fileUrl) {
      return { fileUrl: presignData.fileUrl };
    }

    const putRes = await fetch(presignData.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: fileBuf,
    });
    if (!putRes.ok) return { fileUrl: null };

    const regRes = await fetch(`${API_BASE}/desktop/index`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authToken}`,
        'X-Desktop-Action': 'register-asset',
      },
      body: JSON.stringify({
        fileName,
        storageKey: presignData.storageKey,
        fileSize: stats.size,
        sha256,
        projectId,
        role: 'master',
      }),
    });
    const regData = (await regRes.json().catch(() => ({}))) as any;
    return { fileUrl: regData.fileUrl ?? null };
  }

  private async tick() {
    if (!this.running || this.busy || !this.authToken) return;
    const daemon = this.resolveDaemonEndpoint();
    if (!daemon) return;

    this.busy = true;
    try {
      const claimRes = await fetch(`${API_BASE}/amx?action=claim-next-job`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.authToken}`,
          'X-Amx-Action': 'claim-next-job',
        },
        body: JSON.stringify({}),
      });
      if (!claimRes.ok) return;
      const claimed = (await claimRes.json()) as any;
      const job = claimed?.job;
      if (!job?.id) return;

      const localWav = this.findLocalSourceWav(job.source_sha256 ?? null, claimed?.asset?.name ?? null);
      if (!localWav) {
        await this.reportJobCompletion(job.id, {
          status: 'failed',
          errorMessage: 'Source WAV not found in watched local Wavi Studio folders',
        });
        return;
      }

      const startRes = await fetch(`${daemon.url}/amx/v1/verbal-revision`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({
          source_wav_path: localWav,
          expected_source_sha256: job.source_sha256 ?? undefined,
          command_text: job.command_text,
          author_id: 'wavi-mobile-voice',
          auto_load_reference: true,
          insert_daw_take: true,
        }),
      });
      const startData = (await startRes.json().catch(() => ({}))) as any;
      if (!startRes.ok || !startData.job_id) {
        await this.reportJobCompletion(job.id, {
          status: 'failed',
          errorMessage: startData.reason || startData.error || `Daemon HTTP ${startRes.status}`,
        });
        return;
      }

      const amxJobId = String(startData.job_id);
      const deadline = Date.now() + 15 * 60 * 1000;
      while (this.running && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2500));
        const pollRes = await fetch(`${daemon.url}/amx/v1/verbal-revision/${encodeURIComponent(amxJobId)}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${daemon.token}` },
        });
        if (!pollRes.ok) continue;
        const pollData = (await pollRes.json()) as any;
        const st = String(pollData.status || '');
        if (st === 'queued' || st === 'running') continue;

        if ((st === 'succeeded' || st === 'review_required') && pollData.output_wav_path) {
          const uploaded = await this.uploadRenderedRevision(
            String(pollData.output_wav_path),
            job.project_id ?? null
          );
          await this.reportJobCompletion(job.id, {
            status: st === 'review_required' ? 'review_required' : 'succeeded',
            amxJobId,
            sectionLabel: startData.section_label ?? null,
            parsedAxes: startData.active_axes ?? {},
            resultFileUrl: uploaded.fileUrl,
            comparisonReceipt: pollData.version_comparison ?? null,
          });
          logActivity({
            id: crypto.randomUUID(),
            type: 'amx_verbal_revision',
            message: `Completed remote verbal revision: "${job.command_text}"`,
            project_id: job.project_id ?? undefined,
            metadata: { amxJobId, status: st },
          });
        } else {
          await this.reportJobCompletion(job.id, {
            status: 'failed',
            amxJobId,
            errorMessage: pollData?.job?.error || `AMXOS job ended with status ${st}`,
          });
        }
        return;
      }
    } catch {
      // Non-fatal background poll error
    } finally {
      this.busy = false;
    }
  }

  private async reportJobCompletion(jobId: string, payload: Record<string, unknown>) {
    if (!this.authToken) return;
    await fetch(`${API_BASE}/amx?action=complete-job`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authToken}`,
        'X-Amx-Action': 'complete-job',
      },
      body: JSON.stringify({ jobId, ...payload }),
    }).catch(() => {});
  }
}
