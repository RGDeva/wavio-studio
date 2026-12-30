import { checkoutPins, safeCheckoutFile } from './checkoutEdits';
import { assertExportComplete } from './exportIntegrity';
import { resumeAudio } from './resumeAudio';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import {
  getPendingSyncItems,
  updateSyncItem,
  updateProjectSyncStatus,
  updateFileSyncStatus,
  logActivity,
  getSyncQueue,
  getProjectById,
  getRestoredProjectByLocalPath,
  getFilesByProject,
  getFileById,
  repairStalledQueue,
  updateProjectAsset,
  bumpProjectPriority,
  requeueFailedForProject,
  recordSyncedBounce,
} from './db';
import { checkpointPath, latestCheckpoint } from './checkpoints';
import { fileChecksum } from './watcher';
import crypto from 'crypto';
import { API_BASE } from './config';
import { MIX_EXPORT_RE, PREVIEW_FILENAME_RE } from './adapters/common';
import { needsAudioMetadata, pendingImportedAudio, readAudioMetadata } from './audioMetadata';

// A checkout is pinned to someone else's published revision. Sync its bytes
// privately; only the explicit contribution action may associate the edit.
function isCheckout(project: { file_path?: string; cloud_id?: string; cloud_version_id?: string }) {
  const checkout = project.file_path && getRestoredProjectByLocalPath(project.file_path);
  if (!checkout) return false;
  if (checkout.source_project_id !== project.cloud_id || checkout.source_version_id !== project.cloud_version_id) {
    throw new Error('Checkout no longer matches its original version');
  }
  return true;
}

function formatSyncError(err: any): string {
  const msg: string = err?.message ?? 'Unknown error';
  // Node native fetch AbortError: cause is DOMException with name 'AbortError'
  if (msg === 'fetch failed' && err?.cause) {
    const cause = err.cause;
    const causeCode = cause?.code ?? cause?.name ?? '';
    const causeMsg = cause?.message ?? '';
    return `fetch failed [${causeCode || causeMsg || 'no cause'}]`;
  }
  return msg;
}

const POLL_INTERVAL_MS = 5000; // periodic safety-net only — primary refill is immediate-on-completion, see _tick()
const DEFAULT_MAX_CONCURRENT = 2;
const MIN_CONCURRENT = 1;
const MAX_ALLOWED_CONCURRENT = 8; // hard ceiling so a bad Settings value can't spawn unbounded work
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 300_000]; // 5s, 30s, 2m, 5m
const FETCH_TIMEOUT_MS = 60000; // 60s for Vercel Hobby cold-starts
const UPLOAD_TIMEOUT_MS = 300000; // 5 minute timeout for file uploads
const HIGH_PRIORITY = 10; // used by prioritizeProject() to jump the queue ahead of default priority 5/3

// Fetch with timeout to prevent hanging. Accepts an optional external signal
// (from cancelItem()) that aborts the request independent of the timeout.
async function fetchWithTimeout(
  url: string,
  options: RequestInit & { timeout?: number; externalSignal?: AbortSignal } = {},
): Promise<Response> {
  const { timeout = FETCH_TIMEOUT_MS, externalSignal, ...fetchOptions } = options;
  externalSignal?.throwIfAborted();
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort);

  try {
    const response = await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
    });
    return response;
  } catch (error: any) {
    if (externalSignal?.aborted) {
      throw new Error('Upload cancelled');
    }
    if (error.name === 'AbortError') {
      throw new Error(`Request timeout after ${timeout}ms`);
    }
    throw error;
  } finally {
    clearTimeout(id);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export interface SyncProgress {
  itemId: string;
  projectId: string;
  type: string;
  status: string;
  bytesUploaded?: number;
  bytesTotal?: number;
  percentage?: number;
  error?: string;
}

function generateId(): string {
  return crypto.randomUUID();
}

export class SyncAgent {
  private db: Database.Database;
  private onProgress: (progress: SyncProgress) => void;
  private authToken: string | null = null;
  private running = false;
  // null = not paused. 'user' = explicit Pause Sync button (resumable any time).
  // 'auth'/'limit' = system-triggered pauses that need re-auth/upgrade to clear.
  private pausedReason: 'auth' | 'limit' | 'user' | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activeUploads = new Set<string>();
  private activeControllers = new Map<string, AbortController>();
  private versionWrites = new Map<string, Promise<unknown>>();
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private maxConcurrent = DEFAULT_MAX_CONCURRENT;

  constructor(db: Database.Database, onProgress: (progress: SyncProgress) => void, private online = () => true) {
    this.db = db;
    this.onProgress = onProgress;
  }

  setAuthToken(token: string | null) {
    if (this.authToken !== token) {
      for (const controller of this.activeControllers.values()) controller.abort('session-changed');
    }
    this.authToken = token;
    if (token && this.pausedReason === 'auth') this.pausedReason = null; // resume on new token
  }

  /** Bounded by [MIN_CONCURRENT, MAX_ALLOWED_CONCURRENT] regardless of caller input. */
  setMaxConcurrent(n: number) {
    const floored = Number.isFinite(n) ? Math.floor(n) : DEFAULT_MAX_CONCURRENT;
    this.maxConcurrent = Math.max(MIN_CONCURRENT, Math.min(MAX_ALLOWED_CONCURRENT, floored));
    this._tick(); // new slots may have opened up immediately
  }

  getMaxConcurrent() {
    return this.maxConcurrent;
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Crash recovery: reset zombie 'uploading' rows and collapse duplicates
    const r = repairStalledQueue();
    console.log(`[sync] startup repair: recovered=${r.recovered} deduped=${r.deduped}`);
    // Periodic safety-net tick — catches newly-enqueued items between
    // completion events (e.g. from a file-watcher change) and covers the
    // case where a slot never gets an immediate refill signal.
    this.pollTimer = setInterval(() => this._tick(), POLL_INTERVAL_MS);
    this._tick();
  }

  /** Trigger an immediate sync cycle (called from tray or IPC). */
  tick() {
    return this._tick();
  }

  stop() {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    // Clear scheduled retry timers so a stopped agent can't wake later (and
    // headless harness processes aren't kept alive by dangling timeouts).
    // In-flight uploads are deliberately left to finish; if the process dies
    // first, their 'uploading' rows are recovered by repairStalledQueue().
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
  }

  /** User-initiated pause — distinct from the system 'auth'/'limit' pauses so
   *  resume() doesn't accidentally clear a real auth/plan-limit block. */
  pauseUser() {
    if (this.pausedReason === null) this.pausedReason = 'user';
  }

  /** Resumes only a user-initiated pause. No-op if paused for auth/limit —
   *  those require setAuthToken()/plan upgrade respectively to clear. */
  resumeUser() {
    if (this.pausedReason === 'user') {
      this.pausedReason = null;
      this._tick();
    }
  }

  isPausedByUser(): boolean {
    return this.pausedReason === 'user';
  }

  /** "Sync This Project": bumps the project's pending/retrying rows to
   *  HIGH_PRIORITY AND moves its transiently-failed rows back to pending at
   *  that priority (D3 — previously failed rows were untouched, making the
   *  button a no-op for failed projects). Permanent auth/permission/not-found
   *  failures and missing-file rows stay blocked, reported in the summary so
   *  the UI can say why. Pure UPDATEs — no duplicate rows, no other project
   *  affected, safe to invoke repeatedly. */
  prioritizeProject(projectId: string): {
    bumped: number; requeued: number; blockedPermanent: number; skippedMissing: number;
  } {
    const retry = requeueFailedForProject(projectId, HIGH_PRIORITY);
    const bumped = bumpProjectPriority(projectId, HIGH_PRIORITY);
    this._tick();
    return { bumped, ...retry };
  }

  /** Cancels an in-flight upload (no-op if the item isn't currently active).
   *  The aborted fetch surfaces as a rejected promise which processItem()
   *  turns into an explicit 'cancelled' terminal status — not a retry. */
  cancelItem(itemId: string): boolean {
    const controller = this.activeControllers.get(itemId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  getQueue() {
    return getSyncQueue();
  }

  getStatus(): string {
    if (this.pausedReason === 'auth') return 'paused:auth';
    if (this.pausedReason === 'limit') return 'paused:limit';
    if (this.pausedReason === 'user') return 'paused:user';
    const active = this.activeUploads.size;
    return active > 0 ? `uploading (${active} active)` : 'idle';
  }

  retryFailed() {
    this.db.prepare(`
      UPDATE sync_queue SET status = 'pending', retries = 0, error_message = NULL
      WHERE status = 'failed'
    `).run();
    this._tick();
  }

  private async _tick() {
    // Hardening: tick() is reachable from IPC handlers, retry timers, and
    // completion callbacks — none of which may start work on a stopped agent.
    if (!this.running) return;
    if (!this.authToken || !this.online()) return;
    if (this.pausedReason !== null) return;
    if (this.activeUploads.size >= this.maxConcurrent) return;

    const slots = this.maxConcurrent - this.activeUploads.size;
    const items = getPendingSyncItems(slots);

    for (const item of items as any[]) {
      if (this.activeUploads.has(item.id)) continue;
      this.activeUploads.add(item.id);
      const controller = new AbortController();
      this.activeControllers.set(item.id, controller);
      this.processItem(item, controller.signal).finally(() => {
        this.activeUploads.delete(item.id);
        this.activeControllers.delete(item.id);
        // Immediate refill: don't wait for the next POLL_INTERVAL_MS tick.
        // This is the core throughput fix — previously a freed slot sat idle
        // for up to POLL_INTERVAL_MS, capping max throughput at
        // maxConcurrent / POLL_INTERVAL_MS regardless of real upload speed.
        if (this.running) this._tick();
      });
    }
  }

  private async processItem(item: any, signal: AbortSignal) {
    updateSyncItem(item.id, {
      status: 'uploading',
      started_at: new Date().toISOString(),
    });

    logActivity({
      id: generateId(),
      type: 'upload_started',
      message: `Upload started: ${item.file_name ?? item.type}`,
      project_id: item.project_id !== '__standalone__' ? item.project_id : undefined,
      metadata: { itemId: item.id, type: item.type },
    });

    this.onProgress({
      itemId: item.id, projectId: item.project_id, type: item.type,
      status: 'uploading', percentage: 0,
    });

    try {
      // A manual retry of an older failed snapshot must not rewind the cloud parent.
      if (item.type === 'checkpoint' && this.db.prepare(
        `SELECT 1 FROM private_checkpoints newer
          LEFT JOIN sync_queue q ON q.id = newer.id
          WHERE newer.project_id = ?
            AND newer.rowid > (SELECT rowid FROM private_checkpoints WHERE id = ?)
            AND (q.id IS NULL OR q.status IN ('completed','uploading'))`
      ).get(item.project_id, item.id)) {
        updateSyncItem(item.id, {status:'cancelled', completed_at:new Date().toISOString()});
        return;
      }
      if (item.type === 'checkpoint' || item.type === 'project_upload' || item.type === 'project_update') {
        await this.syncProject(item, signal);
      } else if (item.type === 'dependency_upload') {
        await this.syncFile(item, signal);
      }
      signal.throwIfAborted();

      updateSyncItem(item.id, {
        status: 'completed',
        completed_at: new Date().toISOString(),
      });

      logActivity({
        id: generateId(),
        type: 'upload_complete',
        message: `Upload complete: ${item.file_name ?? item.type}`,
        project_id: item.project_id !== '__standalone__' ? item.project_id : undefined,
        metadata: { itemId: item.id },
      });
    } catch (err: any) {
      if (signal.reason === 'session-changed') {
        updateSyncItem(item.id, { status: 'pending', started_at: null, error_message: null });
        return;
      }
      // Explicit user cancellation — terminal, not a retry/failure.
      if (signal.aborted) {
        updateSyncItem(item.id, {
          status: 'cancelled',
          completed_at: new Date().toISOString(),
          error_message: 'Cancelled by user',
        });
        this.onProgress({ itemId: item.id, projectId: item.project_id, type: item.type, status: 'cancelled' });
        return;
      }

      const retries = (item.retries ?? 0) + 1;
      const maxRetries = item.max_retries ?? RETRY_DELAYS_MS.length;
      const failed = retries >= maxRetries;

      // 401 = token revoked/expired — pause all syncs until re-auth
      if (err?.message?.includes('401') || err?.message?.includes('INVALID_TOKEN')) {
        updateSyncItem(item.id, { status: 'pending', started_at: null });
        this.pausedReason = 'auth';
        this.onProgress({ itemId: item.id, projectId: item.project_id, type: item.type, status: 'paused:auth' });
        return;
      }

      // 402 = plan limit reached — pause and prompt upgrade
      if (err?.message?.includes('402') || err?.message?.includes('PLAN_LIMIT')) {
        updateSyncItem(item.id, { status: 'pending', started_at: null });
        this.pausedReason = 'limit';
        this.onProgress({ itemId: item.id, projectId: item.project_id, type: item.type, status: 'paused:limit' });
        return;
      }

      const delay = failed ? 0 : RETRY_DELAYS_MS[Math.min(retries - 1, RETRY_DELAYS_MS.length - 1)]
        + Math.floor(Math.random() * 1000);
      const nextRetryAt = failed ? null : new Date(Date.now() + delay).toISOString();

      const errMsg = formatSyncError(err);
      updateSyncItem(item.id, {
        status: failed ? 'failed' : 'retrying',
        retries,
        error_message: errMsg,
        next_retry_at: nextRetryAt,
      });

      this.onProgress({
        itemId: item.id,
        projectId: item.project_id,
        type: item.type,
        status: failed ? 'failed' : 'retrying',
        error: errMsg,
      });

      logActivity({
        id: generateId(),
        type: 'sync_error',
        message: `Sync failed: ${errMsg}`,
        project_id: item.project_id,
        metadata: { itemId: item.id, retries },
      });

      // Schedule in-memory retry tick (belt-and-suspenders alongside
      // next_retry_at DB gate). Tracked so stop() can cancel it — _tick()'s
      // running guard is the second layer of the same defense.
      if (!failed) {
        const timer = setTimeout(() => {
          this.retryTimers.delete(timer);
          this.tick();
        }, delay);
        this.retryTimers.add(timer);
      }
    }
  }

  private async syncCloudVersion(localProjectId: string, metadata: Record<string, unknown>, signal: AbortSignal, expectedProjectId?: string, status: 'pending' | 'synced' = 'synced') {
    const previous = this.versionWrites.get(localProjectId);
    const write = (async () => {
      await previous?.catch(() => {});
      const res = await fetchWithTimeout(`${API_BASE}/desktop/index`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.authToken}`,
          'X-Desktop-Action': 'daw-sync',
        },
        body: JSON.stringify({ ...metadata, localProjectId }),
        externalSignal: signal,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      const data = await res.json();
      const cloudProjectId = data.projectId ?? data.id;
      const cloudVersionId = data.projectVersionId ?? null;
      if (!cloudProjectId || !cloudVersionId || (expectedProjectId && cloudProjectId !== expectedProjectId)) {
        throw new Error('Cloud version was not confirmed for this project');
      }
      signal.throwIfAborted();
      updateProjectSyncStatus(localProjectId, status, cloudProjectId, cloudVersionId ?? undefined);
      return { cloudProjectId, cloudVersionId };
    })();
    this.versionWrites.set(localProjectId, write);
    try {
      return await write;
    } finally {
      if (this.versionWrites.get(localProjectId) === write) this.versionWrites.delete(localProjectId);
    }
  }

  private async syncProject(item: any, signal: AbortSignal) {
    const project = getProjectById(item.project_id) as any;
    if (!project) throw new Error('Project not found');

    const snapshot = item.type === 'checkpoint' ? this.db.prepare(
      'SELECT checksum, modified_at FROM private_checkpoints WHERE id=? AND project_id=?'
    ).get(item.id, project.id) as { checksum: string; modified_at: string } | undefined : undefined;
    if (item.type === 'checkpoint' && !snapshot) throw new Error('Missing private checkpoint');
    const source = snapshot ? checkpointPath(this.db, snapshot.checksum) : project.file_path;
    const stats = fs.statSync(source);
    const projectChecksum = await fileChecksum(source);
    if (!/^[a-f0-9]{64}$/.test(projectChecksum) || (snapshot && snapshot.checksum !== projectChecksum)) {
      throw new Error('Project checksum could not be verified');
    }
    signal.throwIfAborted();
    const { cloudProjectId, cloudVersionId } = isCheckout(project)
      ? { cloudProjectId: null, cloudVersionId: null }
      : await this.syncCloudVersion(project.id, {
        projectName: project.project_name,
        fileName: path.basename(project.file_path),   // basename only — no local absolute path
        daw: project.daw_type,
        fileSize: stats.size,
        lastModified: snapshot?.modified_at ?? stats.mtime.toISOString(),
        sha256: projectChecksum,
    }, signal, project.cloud_id ?? undefined, 'pending');

    // Step 2: Upload the actual project file via presign → PUT → register-asset
    const fileName = path.basename(project.file_path);

    // Get pre-signed upload URL
    const presignRes = await fetchWithTimeout(`${API_BASE}/storage/presign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authToken}`,
      },
      body: JSON.stringify({
        fileName,
        fileSize: stats.size,
        sha256: projectChecksum,
        projectId: cloudProjectId,
      }),
      externalSignal: signal,
    });

    if (!presignRes.ok) throw new Error('Project presign failed: HTTP ' + presignRes.status);
    const presignData = await presignRes.json();

    if (!presignData.storageKey) throw new Error('Missing project storage key');
    if (!presignData.deduplicated) {
      // PUT file directly to signed URL
      this.onProgress({
        itemId: item.id, projectId: item.project_id, type: 'project',
        status: 'uploading', bytesUploaded: 0, bytesTotal: stats.size, percentage: 0,
      });

      const fileStream = fs.createReadStream(source);
      const uploadRes = await fetchWithTimeout(presignData.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stats.size) },
        body: fileStream as any,
        timeout: UPLOAD_TIMEOUT_MS,
        externalSignal: signal,
        // @ts-ignore — duplex required in Node 18+
        duplex: 'half',
      });

      if (!uploadRes.ok && uploadRes.status !== 400 && uploadRes.status !== 409) {
        throw new Error('Project upload failed: HTTP ' + uploadRes.status);
      }
    }
    const confirmation = await fetchWithTimeout(`${API_BASE}/storage/confirm`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.authToken}`,
        },
        body: JSON.stringify({
          sha256: projectChecksum,
          storageKey: presignData.storageKey,
        }),
        externalSignal: signal,
    });
    if (!confirmation.ok) throw new Error(`Storage confirmation failed: HTTP ${confirmation.status}`);
    const confirmed = await confirmation.json();
    if (confirmed.confirmed !== true || confirmed.sha256 !== projectChecksum || confirmed.storageKey !== presignData.storageKey) {
      throw new Error('Storage confirmation did not match this upload');
    }

    const registerProjectFileRes = await fetchWithTimeout(`${API_BASE}/desktop/index`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authToken}`,
        'X-Desktop-Action': 'register-asset',
      },
      body: JSON.stringify({
        fileName,
        storageKey: presignData.storageKey ?? presignData.fileUrl,
        fileSize: stats.size,
        sha256: projectChecksum,
        projectId: cloudProjectId,
        projectVersionId: cloudVersionId,
        role: 'project',
        daw: project.daw_type ?? null,
        projectName: project.project_name,
      }),
      externalSignal: signal,
    });
    if (!registerProjectFileRes.ok) throw new Error('Project registration failed: HTTP ' + registerProjectFileRes.status);
    const { assetId } = await registerProjectFileRes.json();
    if (!assetId) throw new Error('Missing project asset acknowledgement');
    signal.throwIfAborted();
    const current = latestCheckpoint(this.db, project.id);
    if (!current || current.id === item.id) {
      updateProjectAsset(project.id, assetId, projectChecksum);
      this.db.prepare("UPDATE projects SET sync_status='synced', last_synced_at=? WHERE id=? AND modified_at=?")
        .run(new Date().toISOString(), project.id, current?.modified_at ?? project.modified_at);
    }

    signal.throwIfAborted();
    this.onProgress({
      itemId: item.id, projectId: item.project_id, type: 'project',
      status: 'completed', percentage: 100,
    });

    logActivity({
      id: generateId(),
      type: 'project_synced',
      message: `Synced project: ${project.project_name}`,
      project_id: project.id,
    });
  }

  private async syncFile(item: any, signal: AbortSignal) {
    let file: any;

    // Try by file_id first (fastest, most reliable)
    if (item.file_id) {
      file = getFileById(item.file_id);
    }
    // Fall back: find by file_name within the project's files
    if (!file && item.project_id && item.project_id !== '__standalone__' && item.file_name) {
      const files = getFilesByProject(item.project_id) as any[];
      file = files.find((f: any) => f.file_name === item.file_name);
    }
    if (file && (file.project_id ?? '__standalone__') !== item.project_id) file = null;
    if (!file) {
      logActivity({
        id: generateId(),
        type: 'sync_error',
        message: `Skipping sync: file row not found for ${item.file_name ?? item.file_id}`,
        project_id: item.project_id !== '__standalone__' ? item.project_id : undefined,
      });
      return;
    }

    if (!fs.existsSync(file.file_path)) {
      updateFileSyncStatus(file.id, 'missing');
      return;
    }

    const project = item.project_id && item.project_id !== '__standalone__'
      ? getProjectById(item.project_id) as any : null;
    const privateCheckout = project && isCheckout(project);
    const pins = privateCheckout ? checkoutPins(project.id) : [];
    const pin = pins.find(p => p.file_id === file.id && p.file_path === file.file_path);
    if (pins.length && !pin) throw new Error('Not a restored file');
    const stats = pin ? safeCheckoutFile(file.file_path) : fs.statSync(file.file_path);
    await assertExportComplete(file.file_path, stats.size);
    const checksum = await fileChecksum(file.file_path);
    if (pin && (checksum !== file.checksum || checksum === pin.original)) return;
    const assertUnchanged = () => {
      const current = pin ? safeCheckoutFile(file.file_path) : fs.statSync(file.file_path);
      if (current.size !== stats.size || current.ctimeMs !== stats.ctimeMs || current.mtimeMs !== stats.mtimeMs || current.ino !== stats.ino) {
        throw new Error('File changed during sync; retrying the latest revision');
      }
    };
    const indexedFile = getFileById(file.id) as typeof file;
    const matchingFile = indexedFile?.checksum === checksum ? indexedFile : null;
    const analysis = pendingImportedAudio(file.file_path, checksum) ??
      (matchingFile && !needsAudioMetadata(file.file_path, matchingFile) ? Promise.resolve(matchingFile) : readAudioMetadata(file.file_path));
    // Reuse results already available, but don't gate storage on a worker queue.
    let metadata = matchingFile ?? { bpm: null, key_note: null, duration: null };
    void analysis.then(result => { metadata = result; }).catch(() => {});
    await new Promise<void>(resolve => setImmediate(resolve));
    assertUnchanged();

    // Step 1: Get pre-signed upload URL (handles dedup check server-side)
    const presignRes = await fetchWithTimeout(`${API_BASE}/storage/presign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authToken}`,
      },
      body: JSON.stringify({
        fileName: file.file_name,
        fileSize: stats.size,
        sha256: checksum,
      }),
      externalSignal: signal,
    });

    if (!presignRes.ok) {
      const err = await presignRes.json().catch(() => ({ error: `HTTP ${presignRes.status}` }));
      throw new Error(err.error ?? `HTTP ${presignRes.status}`);
    }

    const presignData = await presignRes.json();

    // Step 2: Upload file if not deduplicated
    if (!presignData.deduplicated) {
      const fileSize2 = stats.size;
      this.onProgress({
        itemId: item.id, projectId: item.project_id, type: 'file',
        status: 'uploading', bytesUploaded: 0, bytesTotal: fileSize2, percentage: 0,
      });
      const uploaded = await resumeAudio(presignData.uploadUrl, presignData.storageKey, presignData.token, {
        size: fileSize2, signal, identity: checksum,
        read: async (start, end) => {
          assertUnchanged();
          const handle = await fs.promises.open(file.file_path, 'r');
          try {
            const bytes = new Uint8Array(end - start);
            const result = await handle.read(bytes, 0, bytes.length, start);
            if (result.bytesRead !== bytes.length) throw new Error('Incomplete file read');
            return bytes;
          } finally {
            await handle.close();
          }
        },
        progress: sent => this.onProgress({
          itemId: item.id, projectId: item.project_id, type: 'file',
          status: 'uploading', bytesUploaded: sent, bytesTotal: fileSize2,
          percentage: Math.floor(99 * sent / fileSize2),
        }),
      });
      if (!uploaded) {
        assertUnchanged();
        const uploadRes = await fetchWithTimeout(presignData.uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fileSize2) },
          body: fs.createReadStream(file.file_path) as any,
          timeout: UPLOAD_TIMEOUT_MS,
          externalSignal: signal,
          // @ts-ignore — duplex required in Node 18+
          duplex: 'half',
        });
        if (!uploadRes.ok && uploadRes.status !== 400 && uploadRes.status !== 409) {
          throw new Error(`Storage upload failed: HTTP ${uploadRes.status}`);
        }
      }
      this.onProgress({
        itemId: item.id, projectId: item.project_id, type: 'file',
        status: 'uploading', bytesUploaded: fileSize2, bytesTotal: fileSize2, percentage: 99,
      });

      // A previously accepted PUT may be reported as a duplicate. Only an
      // exact server confirmation lets either response proceed to registration.
      assertUnchanged();
      const confirmation = await fetchWithTimeout(`${API_BASE}/storage/confirm`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.authToken}`,
          },
          body: JSON.stringify({
            sha256: checksum,
            storageKey: presignData.storageKey,
          }),
          externalSignal: signal,
      });
      if (!confirmation.ok) throw new Error(`Storage confirmation failed: HTTP ${confirmation.status}`);
      const confirmed = await confirmation.json();
      if (confirmed.confirmed !== true || confirmed.sha256 !== checksum || confirmed.storageKey !== presignData.storageKey) {
        throw new Error('Storage confirmation did not match this upload');
      }
    }

    // Step 3: ALWAYS register asset (even on dedup) so user gets an asset row in Supabase.
    // Resolve cloud project ID — local IDs do not exist in Supabase, use cloud_id.
    const daw = project?.daw_type ?? null;
    const projectName = project?.project_name ?? null;
    const cloudProjectId = privateCheckout ? null : project?.cloud_id ?? null;
    let cloudVersionId = privateCheckout ? null : project?.cloud_version_id ?? null;

    // Both an overwritten bounce and a new export filename carry a content-derived revision.
    if (!privateCheckout && !cloudProjectId && item.project_id !== '__standalone__') throw new Error('Waiting for the project to sync');
    const isBounce = file.role === 'mix' || file.role === 'master' ||
      MIX_EXPORT_RE.test(file.file_name) || PREVIEW_FILENAME_RE.test(file.file_name);
    if (cloudProjectId && isBounce) {
      const version = await this.syncCloudVersion(item.project_id, {
          projectName: projectName ?? path.basename(file.file_path, path.extname(file.file_path)),
          fileName: file.file_name,
          daw: daw ?? null,
          fileSize: stats.size,
          lastModified: stats.mtime.toISOString(),
          sha256: `bounce:${crypto.createHash('sha256').update(JSON.stringify([file.id, checksum])).digest('hex')}`,
      }, signal, cloudProjectId);
      cloudVersionId = version.cloudVersionId;
    }

    assertUnchanged();
    const registerRes = await fetchWithTimeout(`${API_BASE}/desktop/index`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authToken}`,
        'X-Desktop-Action': 'register-asset',
      },
      body: JSON.stringify({
        fileName: file.file_name,
        storageKey: presignData.storageKey ?? presignData.fileUrl,
        fileSize: stats.size,
        sha256: checksum,
        projectId: cloudProjectId,       // cloud UUID or null — not the local ID
        projectVersionId: cloudVersionId, // current project version for history tracking
        bpm: metadata.bpm ?? null,
        keyNote: metadata.key_note ?? null,
        duration: metadata.duration ?? null,
        role: file.role ?? null,
        daw,
        projectName,
      }),
      externalSignal: signal,
    });

    if (!registerRes.ok) {
      const errBody = await registerRes.json().catch(() => ({})) as any;
      throw new Error(`Asset registration failed: HTTP ${registerRes.status} — ${errBody?.error ?? 'unknown'}`);
    }
    const regData = await registerRes.json().catch(() => ({})) as any;
    signal.throwIfAborted();
    assertUnchanged();
    if (!regData.assetId) throw new Error('Asset registration was not confirmed');
    const currentFile = getFileById(file.id) as { project_id: string | null } | undefined;
    if (!currentFile || (currentFile.project_id ?? null) !== (file.project_id ?? null)) return;
    if (isBounce && cloudProjectId && cloudVersionId) {
      recordSyncedBounce({
        id: cloudVersionId,
        project_id: item.project_id,
        file_path: file.file_path,
        file_size: stats.size,
        checksum,
        label: file.file_name,
        created_at: stats.mtime.toISOString(),
      });
    }
    // Store cloud asset ID so share link creation can use it without a round-trip
    updateFileSyncStatus(file.id, 'synced', regData.fileUrl ?? presignData.storageKey, regData.assetId, {
      checksum, size: stats.size, modifiedAt: stats.mtime.toISOString(),
      bpm: metadata.bpm ?? null, keyNote: metadata.key_note ?? null, duration: metadata.duration ?? null,
    });

    this.onProgress({
      itemId: item.id,
      projectId: item.project_id,
      type: 'file',
      status: 'completed',
      bytesUploaded: stats.size,
      bytesTotal: stats.size,
      percentage: 100,
    });

    logActivity({
      id: generateId(),
      type: 'file_synced',
      message: `Synced file: ${file.file_name}`,
      project_id: item.project_id,
      metadata: { fileId: file.id },
    });
  }

}
