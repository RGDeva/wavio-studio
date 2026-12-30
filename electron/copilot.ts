import { BrowserWindow, globalShortcut, ipcMain, screen, app, shell } from 'electron';
import { lstat } from 'node:fs/promises';
import path from 'path';
import crypto from 'crypto';
import { getProjects, getFilesByProject, logActivity } from './db';
import { getToolByName, runAgentChat } from './agentLoop';
import { sanitizeToolResult, sanitizeArgs } from './copilotTools/envelope';
import type { overlayDaw } from './overlayDaw';
import type { ProjectContext } from './copilotTypes';
import { formatNavigateToComment, formatPlayLatestMix, type NavigateToCommentResult, type PlayLatestMixResult } from './reviewNotes';
import { formatSavedSkill, type SavedSkillResult } from './savedSkills';
import { executeTypedStudioAction, type ExecuteStudioAction } from './studioActions';

let overlayWindow: BrowserWindow | null = null;
let _store: any = null;
let _ipcRegistered = false;

const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;

// ── Window management ─────────────────────────────────────────────────────────

export function notifyOverlaySelection() {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.webContents.send('context:updated');
}

export function initCopilot(store: any, answerMixQuestion: (question: string, projectId: string | null) => Promise<string | null>, executeStudioAction: ExecuteStudioAction, focusAgent: () => void, selectedProject: () => string | null = () => null, daw?: ReturnType<typeof overlayDaw>) {
  _store = store;
  registerHotkey(focusAgent);
  registerIpcHandlers(answerMixQuestion, executeStudioAction, selectedProject, daw);
}

function createOverlayWindow() {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const { bounds } = display;

  const W = 400;
  const H = 680;

  // Position near cursor, clamped to display
  let x = Math.round(cursor.x + 20);
  let y = Math.round(cursor.y - H / 2);
  x = Math.max(bounds.x + 8, Math.min(x, bounds.x + bounds.width - W - 8));
  y = Math.max(bounds.y + 8, Math.min(y, bounds.y + bounds.height - H - 8));

  overlayWindow = new BrowserWindow({
    x,
    y,
    width: W,
    height: H,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: true,
    vibrancy: undefined,
    visualEffectState: 'active',
    webPreferences: {
      preload: path.join(__dirname, 'copilot-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (isDev) {
    overlayWindow.loadURL('http://localhost:5173/overlay.html');
  } else {
    overlayWindow.loadFile(path.join(__dirname, '../dist/overlay.html'));
  }

  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  overlayWindow.on('blur', () => {
    // Hide on blur unless dev tools open
    if (!isDev) {
      overlayWindow?.hide();
    }
  });

  overlayWindow.on('closed', () => {
    overlayWindow = null;
  });
}

export function toggleOverlay() {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    createOverlayWindow();
    return;
  }
  if (overlayWindow.isVisible()) {
    overlayWindow.hide();
  } else {
    // Reposition near current cursor
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const { bounds } = display;
    const [W, H] = [400, 680];
    let x = Math.round(cursor.x + 20);
    let y = Math.round(cursor.y - H / 2);
    x = Math.max(bounds.x + 8, Math.min(x, bounds.x + bounds.width - W - 8));
    y = Math.max(bounds.y + 8, Math.min(y, bounds.y + bounds.height - H - 8));
    overlayWindow.setPosition(x, y);
    overlayWindow.show();
    overlayWindow.focus();
  }
}

function registerHotkey(focusAgent: () => void) {
  const shortcut = process.platform === 'darwin' ? 'Command+Shift+W' : 'Control+Shift+W';
  const ok = globalShortcut.register(shortcut, focusAgent);
  if (!ok) {
    console.warn('[copilot] Failed to register global shortcut:', shortcut);
  }
}

export function unregisterCopilot() {
  globalShortcut.unregisterAll();
  overlayWindow?.destroy();
  overlayWindow = null;
}

// ── Context builder ───────────────────────────────────────────────────────────

function getAuthToken(): string | null {
  if (!_store) return null;
  const raw = _store.get('authToken', null) as string | null;
  if (!raw) return null;
  try {
    const { safeStorage } = require('electron');
    return safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(raw, 'base64'))
      : raw;
  } catch { return null; }
}

/**
 * The canonical project context the copilot tools expect.
 *
 * Exported so the agent path uses this one rather than assembling its own: a
 * second context builder would drift from this, and the tools' behaviour
 * depends on the difference.
 */
export async function buildProjectContext(requestedProjectId?: string | null, localOnly = false): Promise<ProjectContext> {
  const projects = getProjects() as any[];
  // Explicit project context (P3-3 hardening): resolve ONLY the project the
  // caller explicitly named. There is NO implicit "most-recently-modified"
  // (projects[0]) fallback — if no id is supplied, the context is project-less
  // and project-sensitive tools fail closed. The active project is chosen
  // visibly in the renderer and threaded here as `requestedProjectId`.
  const activeProject = (requestedProjectId
    ? projects.find((p) => p.id === requestedProjectId)
    : null) ?? null;

  const baseCtx: ProjectContext = {
    projectId: activeProject?.id ?? null,
    projectName: activeProject?.project_name ?? null,
    dawType: activeProject?.daw_type ?? null,
    filePath: activeProject?.file_path ?? null,
    versionCount: activeProject?.version_count ?? 0,
    lastSyncedAt: activeProject?.last_synced_at ?? null,
    files: [],
    cloudProject: null,
  };

  if (localOnly) return { ...baseCtx, filePath: null };
  if (activeProject) {
    const rawFiles = getFilesByProject(activeProject.id) as any[];
    baseCtx.files = rawFiles.map((f) => ({
      id: f.id,
      fileName: f.file_name,
      fileType: f.file_type,
      fileSize: f.file_size,
      role: f.role ?? 'unknown',
      bpm: f.bpm ?? null,
      keyNote: f.key_note ?? null,
      syncStatus: f.sync_status,
      cloudUrl: f.cloud_url ?? null,
    }));
  }

  // Try to fetch cloud context if authenticated and cloud_id exists
  const token = getAuthToken();
  if (token && activeProject?.cloud_id) {
    try {
      const res = await fetch(`https://wavi.stream/api/assistant/context?projectId=${activeProject.cloud_id}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json() as any;
        baseCtx.cloudProject = {
          projectId: data.project?.id ?? activeProject.cloud_id,
          name: data.project?.name ?? activeProject.project_name,
          daw: data.project?.daw_source ?? activeProject.daw_type,
          versions: (data.versions ?? []).map((v: any) => ({
            id: v.id,
            versionNumber: v.version_number,
            syncedAt: v.synced_at ?? v.created_at,
            fileSize: v.file_size ?? 0,
          })),
          assets: (data.assets ?? []).map((a: any) => ({
            id: a.id,
            name: a.name,
            fileUrl: a.file_url,
            format: a.format ?? '',
            createdAt: a.created_at,
            role: a.role ?? null,
          })),
          collaborators: data.collaborators ?? [],
          latestExport: data.latestExport ? {
            id: data.latestExport.id,
            name: data.latestExport.name,
            fileUrl: data.latestExport.file_url,
            format: data.latestExport.format ?? '',
            createdAt: data.latestExport.created_at,
            role: data.latestExport.role ?? null,
          } : null,
        };
      }
    } catch {
      // Cloud unavailable — local context only
    }
  }

  return baseCtx;
}

// ── IPC Handlers ──────────────────────────────────────────────────────────────

function registerIpcHandlers(
  answerMixQuestion: (question: string, projectId: string | null) => Promise<string | null>,
  executeStudioAction: ExecuteStudioAction,
  selectedProject: () => string | null,
  daw?: ReturnType<typeof overlayDaw>,
) {
  if (_ipcRegistered) return;
  _ipcRegistered = true;
  let displayed: ProjectContext | undefined;
  const wavReceipts = new Map<string, string>();
  ipcMain.handle('copilot:close', () => {
    overlayWindow?.hide();
  });

  ipcMain.handle('copilot:getContext', async (_e, requestedProjectId?: string | null) => {
    if (daw && overlayWindow && _e.sender === overlayWindow.webContents && _e.senderFrame === _e.sender.mainFrame) {
      const selectionRevision = daw.capture();
      const context = await buildProjectContext(getAuthToken() ? selectedProject() : null, true);
      displayed = { ...context, selectionRevision };
      return displayed;
    }
    return buildProjectContext(requestedProjectId ?? null);
  });

  ipcMain.handle('copilot:runTool', async (_e, toolName: string, params: Record<string, unknown>, requestedProjectId?: string | null) => {
    const tool = getToolByName(toolName);
    if (!tool) {
      return { status: 'error', error: `Unknown tool: ${toolName}` };
    }

    // Resolve context for the explicitly requested project when provided; the
    // tool's own resolver then discards the result if the active project no
    // longer matches what the model targeted (stale-switch guard).
    const ctx = await buildProjectContext(requestedProjectId ?? (params.projectId as string | undefined) ?? null);
    // Sanitize the result at the IPC boundary — no absolute path may reach the
    // renderer, the audit log, or a downstream window (defense-in-depth; the
    // envelope also sanitizes at source).
    const result = sanitizeToolResult(await tool.handler(params, ctx));

    // Log to activity (result already path-free).
    logActivity({
      id: crypto.randomUUID(),
      type: 'copilot_tool',
      message: `Copilot: ${toolName} → ${result.status === 'done' ? 'done' : result.error}`,
      project_id: ctx.projectId ?? undefined,
      metadata: { toolName, params: sanitizeArgs(params), outcome: result.status },
    });

    // Notify main window
    const { BrowserWindow: BW } = require('electron');
    const mainWin = BW.getAllWindows().find((w: BrowserWindow) => w !== overlayWindow);
    mainWin?.webContents.send('watcher:event', { type: 'copilot_tool', toolName, result });

    return result;
  });

  ipcMain.handle('copilot:chat', async (_e, messages: Array<{ role: string; content: string }>, context: ProjectContext | null) => {
    const token = getAuthToken();
    const latest = messages.at(-1);
    if (latest?.role === 'user' && typeof latest.content === 'string') {
      const overlay = overlayWindow && _e?.sender === overlayWindow.webContents && _e.senderFrame === _e.sender.mainFrame;
      const local = (content: string) => ({ localOnly: true, content });
      const id = context?.projectId;
      const revision = context?.selectionRevision;
      if (overlay && daw && (!token || !daw.matches(id, revision) || !displayed ||
          displayed.selectionRevision !== revision || displayed.projectId !== id ||
          displayed.projectName !== context?.projectName || displayed.dawType !== context?.dawType)) {
        return local('Select a project in Studio and refresh the overlay.');
      }
      if (/^(?:daw\b|lower )/i.test(latest.content.trim())) {
        if (!overlay || !token || !daw) return local('DAW control unavailable.');
        return local(await daw.run(latest.content, id, revision));
      }
      const action = await executeTypedStudioAction(latest.content, overlay && daw ? id! : selectedProject() ?? id ?? null, {
        projects: () => token ? (getProjects() as Array<{ id: string; project_name: string }>)
          .map(project => ({ id: project.id, name: project.project_name })) : [],
        execute: executeStudioAction,
      });
      if (action) {
        if (action.tool === 'find_room_contribution') {
          if (action.result.status === 'verified' && action.result.receipt.filePath &&
              token && getAuthToken() === token) {
            if (wavReceipts.size >= 16) {
              const first = wavReceipts.keys().next().value;
              if (first) wavReceipts.delete(first);
            }
            wavReceipts.set(action.result.receipt.filePath, token);
          }
          return action.result.status === 'verified' ? {
            localOnly: true, content: action.result.receipt.summary, filePath: action.result.receipt.filePath,
          } : {
            localOnly: true, content: 'reason' in action.result ? action.result.reason : 'WAV verification unavailable.',
          };
        }
        return {
          localOnly: true,
          content: action.tool === 'run_saved_skill' || action.tool === 'show_export_checklist'
            ? formatSavedSkill(action.result as SavedSkillResult)
            : action.tool === 'play_latest_mix'
            ? formatPlayLatestMix(action.result as PlayLatestMixResult)
            : formatNavigateToComment(action.result as NavigateToCommentResult),
        };
      }
      const answer = await answerMixQuestion(latest.content, context?.projectId ?? null);
      if (answer !== null) return answer;
    }
    if (getAuthToken() !== token) return 'The Studio session changed.';
    return runAgentChat(messages, context, token);
  });

  ipcMain.handle('copilot:revealRoomWav', async (event, filePath: unknown) => {
    const contents = overlayWindow?.webContents;
    const token = getAuthToken();
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
        typeof filePath !== 'string' || !token || wavReceipts.get(filePath) !== token) return false;
    const info = await lstat(filePath).catch(() => null);
    if (!info?.isFile() || getAuthToken() !== token || wavReceipts.get(filePath) !== token) return false;
    shell.showItemInFolder(filePath);
    return true;
  });

  // Confirmation card path (Phase H). This is the ONLY caller that passes
  // confirmedOutOfBand — it runs in response to a real click on the native
  // confirmation card, never from model output.
  ipcMain.handle('copilot:confirmTool', async (_e, toolName: string, params: Record<string, unknown>, context: ProjectContext | null) => {
    const tool = getToolByName(toolName);
    if (!tool) return { status: 'error', error: `Unknown tool: ${toolName}` };
    return sanitizeToolResult(await tool.handler(params ?? {}, context ?? null, { confirmedOutOfBand: true }));
  });

  ipcMain.handle('copilot:toggle', () => {
    toggleOverlay();
  });
}
