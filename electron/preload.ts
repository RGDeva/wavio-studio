import { contextBridge, ipcRenderer } from 'electron';

// Preload runs in a restricted sandbox where require() of arbitrary app
// files (e.g. '../package.json') does not reliably resolve the same way it
// does in the main process — this previously caused preload to silently
// compute channel="production" even when main correctly resolved "qa" on a
// real cold launch with no env vars (require() in the sandbox returned
// undefined for the package.json read, falling through to the production
// default). Main already computes CHANNEL/API_BASE correctly (it has full
// access to app.isPackaged and the baked package.json) and passes them via
// webPreferences.additionalArguments — read those instead of re-deriving.
function readMainProcessArg(flag: string): string | undefined {
  const arg = process.argv.find((a) => a.startsWith(`--${flag}=`));
  return arg ? arg.slice(flag.length + 3) : undefined;
}

const CHANNEL_PRELOAD = (readMainProcessArg('wavi-channel') as 'production' | 'qa' | 'development' | undefined) ?? 'production';
const API_BASE_PRELOAD = (readMainProcessArg('wavi-api-base') ?? 'https://wavi.stream/api').replace(/\/$/, '');

const rendererListeners = new WeakMap<(...args: unknown[]) => void, Map<string, (event: Electron.IpcRendererEvent, ...args: unknown[]) => void>>();
const restoreProgressListeners = new WeakMap<(data: Record<string, unknown>) => void, (event: Electron.IpcRendererEvent, data: Record<string, unknown>) => void>();
const ALLOWED_CHANNELS = new Set(['watcher:event', 'sync:progress', 'auth:token-received', 'auth:account', 'update:ready', 'tray:sync-now', 'context:updated', 'copilot:tool:done', 'bounce:detected', 'version:created', 'musehub:session', 'musehub:error', 'main:ready', 'discovery:progress', 'project:open-link', 'restore:progress']);
const ALLOWED_SETTINGS_KEYS = new Set(['theme', 'autoSync', 'syncInterval', 'serverUrl', 'autoStart', 'syncOnSave', 'chunkSizeMB', 'maxConcurrent', 'dawPaths', 'folderScanMeta']);
ALLOWED_CHANNELS.add('agent:focus');
// Carries no data: the composer re-reads the phone hand-off list through handoff:list.
ALLOWED_CHANNELS.add('handoff:changed');

contextBridge.exposeInMainWorld('waviAPI', {
  room: {
    agentContext: (input: unknown) => ipcRenderer.invoke('room:agentContext', input),
    size: (mode: string) => ipcRenderer.invoke('room:size', mode),
    request: (body: unknown) => ipcRenderer.invoke('room:request', body),
    seek: (projectId: string, versionId: string, commentId: string, confirmed?: number) =>
      ipcRenderer.invoke('room:seek', projectId, versionId, commentId, confirmed),
  },
  readMediaBuffer: (mediaUrl: string) => ipcRenderer.invoke('media:readBuffer', mediaUrl),
  // Auth
  auth: {
    getToken: () => ipcRenderer.invoke('auth:getToken'),
    setToken: (token: string) => ipcRenderer.invoke('auth:setToken', token),
    clearToken: () => ipcRenderer.invoke('auth:clearToken'),
  },

  // Folders
  folders: {
    getAll: () => ipcRenderer.invoke('folders:getAll'),
    add: () => ipcRenderer.invoke('folders:add'),
    remove: (folderPath: string) => ipcRenderer.invoke('folders:remove', folderPath),
    discover: () => ipcRenderer.invoke('folders:discover'),
    addPath: (folderPath: string, opts?: { force?: boolean }) => ipcRenderer.invoke('folders:addPath', folderPath, opts),
    confirmAmbiguous: (folderPath: string) => ipcRenderer.invoke('folders:confirmAmbiguous', folderPath),
    rescan: (folderPath: string) => ipcRenderer.invoke('folders:rescan', folderPath),
    scanMeta: () => ipcRenderer.invoke('folders:scanMeta'),
    fileCounts: () => ipcRenderer.invoke('folders:fileCounts'),
    excludePath: (subPath: string) => ipcRenderer.invoke('folders:excludePath', subPath),
    getExcluded: () => ipcRenderer.invoke('folders:getExcluded'),
    unexcludePath: (subPath: string) => ipcRenderer.invoke('folders:unexcludePath', subPath),
  },

  // Projects
  projects: {
    getAll: () => ipcRenderer.invoke('projects:getAll'),
    getById: (id: string) => ipcRenderer.invoke('projects:getById', id),
    getSessionMetadata: (id: string) => ipcRenderer.invoke('projects:getSessionMetadata', id),
    getAdoptionInfo: (id: string) => ipcRenderer.invoke('projects:getAdoptionInfo', id),
    getDemoStatus: (projectId: string) => ipcRenderer.invoke('projects:getDemoStatus', projectId),
  },

  // DAW capability report (compatibility surface)
  /**
   * Project Brain — deterministic retrieval and attributed memory.
   * Read-mostly; the only write is a STATED fact, and main forces its
   * provenance so a renderer cannot claim the index as its source.
   */
  brain: {
    search: (query: string, limit?: number) => ipcRenderer.invoke('brain:search', query, limit),
    contextPack: (projectId: string) => ipcRenderer.invoke('brain:contextPack', projectId),
    recall: (projectId: string) => ipcRenderer.invoke('brain:recall', projectId),
    remember: (opts: { projectId: string; key: string; value: string }) =>
      ipcRenderer.invoke('brain:remember', opts),
    /** Whether the brain is keeping itself current, and how much is queued. */
    refreshStatus: () => ipcRenderer.invoke('brain:refreshStatus'),
    ask: (opts: { question: string; projectId?: string | null }) => ipcRenderer.invoke('brain:ask', opts),
    /** Run an agent-proposed action. Mutations need confirmed:true from a user gesture. */
    // Agent Actions v1. Confirming carries the proposal ID and nothing else:
    // the arguments never leave the main process, so there is no channel
    // through which an approved proposal could be swapped for another.
    proposeAction: (opts: { question: string; projectId?: string | null; modelProposal?: unknown }) =>
      ipcRenderer.invoke('brain:proposeAction', opts),
    confirmAction: (opts: { proposalId: string }) => ipcRenderer.invoke('brain:confirmAction', opts),
    cancelAction: (opts: { proposalId: string }) => ipcRenderer.invoke('brain:cancelAction', opts),
    modelStatus: () => ipcRenderer.invoke('brain:modelStatus'),
    setLocalModel: (cfg: { enabled?: boolean; endpoint?: string; model?: string }) =>
      ipcRenderer.invoke('brain:setLocalModel', cfg),
    assistantContext: (opts: { query?: string; projectId?: string | null }) =>
      ipcRenderer.invoke('brain:assistantContext', opts ?? {}),
    recallMemory: (opts?: { projectId?: string | null; scope?: 'global' | 'project' | 'both' }) =>
      ipcRenderer.invoke('brain:recallMemory', opts ?? {}),
    recentActivity: (range: string, limit?: number) => ipcRenderer.invoke('brain:recentActivity', range, limit),
    recentProjects: (range: string, limit?: number) => ipcRenderer.invoke('brain:recentProjects', range, limit),
    changedSince: (projectId: string, versionId: string) => ipcRenderer.invoke('brain:changedSince', projectId, versionId),
    findFiles: (query: string, limit?: number) => ipcRenderer.invoke('brain:findFiles', query, limit),
    projectMemory: (projectId: string) => ipcRenderer.invoke('brain:projectMemory', projectId),
  },

  daw: {
    getCapabilities: (opts: { dawType?: string | null; filePath?: string | null }) =>
      ipcRenderer.invoke('daw:getCapabilities', opts),
    /** What the recipient actually gets when opening this in a different DAW. */
    buildPortableHandoff: (opts: { projectId: string; targetDawType?: string | null; handoffRoot?: string | null }) =>
      ipcRenderer.invoke('daw:buildPortableHandoff', opts),
    planHandoff: (opts: {
      sourceDawType?: string | null;
      targetDawType?: string | null;
      assets?: Array<{ relativePath: string; role: string; fileSize?: number }>;
      bpm?: number | null;
    }) => ipcRenderer.invoke('daw:planHandoff', opts),
  },

  // Files
  files: {
    getByProject: (projectId: string) => ipcRenderer.invoke('files:getByProject', projectId),
    getAll: (limit?: number, offset?: number) => ipcRenderer.invoke('files:getAll', limit, offset),
    search: (query: string) => ipcRenderer.invoke('files:search', query),
    stats: () => ipcRenderer.invoke('files:stats'),
    import: (filePaths: string[]) => ipcRenderer.invoke('files:import', filePaths),
    addViaDialog: () => ipcRenderer.invoke('files:addViaDialog'),
    discoverAll: (opts?: { roots?: string[]; extraRoots?: string[]; excludePaths?: string[]; maxFiles?: number; maxDurationMs?: number }) =>
      ipcRenderer.invoke('files:discoverAll', opts),
    discoverCancel: () => ipcRenderer.invoke('files:discoverCancel'),
    defaultDiscoveryRoots: () => ipcRenderer.invoke('files:defaultDiscoveryRoots'),
  },

  // Sync
  sync: {
    getQueue: () => ipcRenderer.invoke('sync:getQueue'),
    retryAll: () => ipcRenderer.invoke('sync:retryAll'),
    getStatus: () => ipcRenderer.invoke('sync:getStatus'),
    now: () => ipcRenderer.invoke('sync:now'),
    pause: () => ipcRenderer.invoke('sync:pause'),
    resume: () => ipcRenderer.invoke('sync:resume'),
    isPausedByUser: () => ipcRenderer.invoke('sync:isPausedByUser'),
    prioritizeProject: (projectId: string, opts?: { force?: boolean }) => ipcRenderer.invoke('sync:prioritizeProject', projectId, opts),
    cancelItem: (itemId: string) => ipcRenderer.invoke('sync:cancelItem', itemId),
  },

  // Activity
  activity: {
    getAll: () => ipcRenderer.invoke('activity:getAll'),
  },

  // Studio Remote & Reference Takes
  remote: {
    createPairing: (ttlHours?: number) => ipcRenderer.invoke('remote:createPairing', ttlHours),
    listSessions: () => ipcRenderer.invoke('remote:listSessions'),
    revokeSession: (sessionId: string) => ipcRenderer.invoke('remote:revokeSession', sessionId),
    pollNow: () => ipcRenderer.invoke('remote:pollNow'),
    pollStatus: () => ipcRenderer.invoke('remote:pollStatus'),
    listReferenceTakes: (reviewStatus?: string) => ipcRenderer.invoke('remote:listReferenceTakes', reviewStatus),
    // Main asks the window to read a phone's sentence with the composer's matcher. The request id
    // stays here, so the page can only answer the request it was given. Registering again replaces the handler.
    // knownProjects, when main sends it, is the only list of project names the page may read the sentence with.
    onMatchIntent: (handler: (text: string, knownProjects?: string[]) => unknown) => {
      ipcRenderer.removeAllListeners('remote:match-intent');
      ipcRenderer.on('remote:match-intent', (_event, message: { requestId?: unknown; text?: unknown; knownProjects?: unknown }) => {
        if (typeof message?.requestId !== 'string' || typeof message.text !== 'string') return;
        const knownProjects = Array.isArray(message.knownProjects)
          ? message.knownProjects.filter((name): name is string => typeof name === 'string').slice(0, 50) : undefined;
        let result: unknown = null;
        try { result = handler(message.text, knownProjects) ?? null; } catch { result = null; }
        ipcRenderer.send('remote:match-intent-result', { requestId: message.requestId, result });
      });
    },
    // Main asks the window for the composer's top hint for one project (current_hint, companionHint.ts). Same
    // request id rule as onMatchIntent: the page answers only the request it was given.
    onCurrentHint: (handler: (request: { projectId?: unknown; projectName?: unknown; depth?: unknown } | null) => unknown) => {
      ipcRenderer.removeAllListeners('remote:current-hint');
      ipcRenderer.on('remote:current-hint', (_event, message: { requestId?: unknown; projectId?: unknown; projectName?: unknown; depth?: unknown }) => {
        if (typeof message?.requestId !== 'string') return;
        let result: unknown = null;
        try { result = handler({ projectId: message.projectId, projectName: message.projectName, depth: message.depth }) ?? null; } catch { result = null; }
        ipcRenderer.send('remote:current-hint-result', { requestId: message.requestId, result });
      });
    },
    // Main asks the window to record the companion's dismissal of a hint it issued (dismiss_hint, companionHint.ts
    // answerDismissHint). Same request id rule: the page answers only the request it was given.
    onDismissHint: (handler: (request: { projectId?: unknown; projectName?: unknown; composerId?: unknown; at?: unknown } | null) => unknown) => {
      ipcRenderer.removeAllListeners('remote:dismiss-hint');
      ipcRenderer.on('remote:dismiss-hint', (_event, message: { requestId?: unknown; projectId?: unknown; projectName?: unknown; composerId?: unknown; at?: unknown }) => {
        if (typeof message?.requestId !== 'string') return;
        let result: unknown = null;
        try {
          result = handler({ projectId: message.projectId, projectName: message.projectName, composerId: message.composerId, at: message.at }) ?? null;
        } catch { result = null; }
        ipcRenderer.send('remote:dismiss-hint-result', { requestId: message.requestId, result });
      });
    },
    reviewReferenceTake: (takeId: string, decision: string, notes?: string) =>
      ipcRenderer.invoke('remote:reviewReferenceTake', takeId, decision, notes),
  },

  // Shell
  shell: {
    openPath: (p: string) => ipcRenderer.invoke('shell:openPath', p),
    openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
    revealInFinder: (p: string) => ipcRenderer.invoke('shell:revealInFinder', p),
    openWithApp: (filePath: string, appPath: string) => ipcRenderer.invoke('shell:openWithApp', filePath, appPath),
    pickApp: () => ipcRenderer.invoke('shell:pickApp'),
  },

  // Share links
  share: {
    createLink: (opts: {
      assetId: string;
      projectId?: string;
      allowDownload?: boolean;
      password?: string;
      expiresAt?: string;
    }) => ipcRenderer.invoke('share:createLink', opts),
    revokeLink: (opts: { trackingId: string; projectId?: string }) =>
      ipcRenderer.invoke('share:revokeLink', opts),
  },

  // Links registry (Links page)
  links: {
    getAll: () => ipcRenderer.invoke('links:getAll'),
    rename: (opts: { trackingId: string; label: string | null }) => ipcRenderer.invoke('links:rename', opts),
    revoke: (opts: { trackingId: string }) => ipcRenderer.invoke('links:revoke', opts),
  },

  // Authoritative Project Links (P3-2c, locked Codex contract). The token + DID
  // stay in main; the renderer gets typed results + account-stamped rows only.
  projectLinks: {
    reconcile: (filter?: { projectId?: string; versionId?: string }) => ipcRenderer.invoke('projectLinks:reconcile', filter),
    getScoped: () => ipcRenderer.invoke('projectLinks:getScoped'),
    create: (opts: { projectId: string; projectVersionId?: string; allowDownload?: boolean; expiresAt?: string | null; collaboratorMode?: 'view' | 'comment' }) => ipcRenderer.invoke('projectLinks:create', opts),
    revoke: (opts: { trackingId: string }) => ipcRenderer.invoke('projectLinks:revoke', opts),
  },

  // Multiplayer v1 (P3-4). Server-authoritative membership / activity /
  // contributions. Collaborators and contributions are addressed by OPAQUE
  // session refs (`pmember_…` / `pcontrib_…`) — canonical membership and
  // contribution ids, like the account DID and the auth token, never leave main.
  multiplayer: {
    listCollaborators: (opts: { projectId: string; limit?: number }) => ipcRenderer.invoke('multiplayer:listCollaborators', opts),
    listActivity: (opts: { projectId: string; limit?: number }) => ipcRenderer.invoke('multiplayer:listActivity', opts),
    listContributions: (opts: { projectId: string; state?: string | null; limit?: number }) => ipcRenderer.invoke('multiplayer:listContributions', opts),
    resolveInviteTarget: (opts: { projectId: string; identifier: string }) => ipcRenderer.invoke('multiplayer:resolveInviteTarget', opts),
    inviteCollaborator: (opts: { projectId: string; targetRef: string; role: 'view' | 'comment'; canContribute?: boolean }) => ipcRenderer.invoke('multiplayer:inviteCollaborator', opts),
    respondInvite: (opts: { ref: string; accept: boolean }) => ipcRenderer.invoke('multiplayer:respondInvite', opts),
    revokeCollaborator: (opts: { ref: string }) => ipcRenderer.invoke('multiplayer:revokeCollaborator', opts),
    publishContribution: (opts: { localProjectId: string; parentVersionId?: string | null; contributorNote?: string | null }) => ipcRenderer.invoke('multiplayer:publishContribution', opts),
    respondContribution: (opts: { ref: string; accept: boolean }) => ipcRenderer.invoke('multiplayer:respondContribution', opts),
    withdrawContribution: (opts: { ref: string }) => ipcRenderer.invoke('multiplayer:withdrawContribution', opts),
  },

  // Project Links
  project: {
    getCheckpoint: (id: string) => ipcRenderer.invoke('project:getCheckpoint', id),
    saveCheckpoint: (id: string) => ipcRenderer.invoke('project:saveCheckpoint', id),
    getInviteDraft: (id: string) => ipcRenderer.invoke('project:getInviteDraft', id),
    saveInviteDraft: (id: string, draft: import('./checkpoints').InviteDraft | null) => ipcRenderer.invoke('project:saveInviteDraft', id, draft),
    getShareExclusions: (projectId: string) => ipcRenderer.invoke('project:getShareExclusions', projectId),
    setShareExclusion: (projectId: string, fileId: string, excluded: boolean) =>
      ipcRenderer.invoke('project:setShareExclusion', projectId, fileId, excluded),
    publishVersion: (opts: { localProjectId: string }) => ipcRenderer.invoke('project:publishVersion', opts),
    createLink: (opts: {
      projectId: string;
      cloudProjectId?: string;
      projectVersionId?: string;
      excludedFileIds?: string[];
      allowDownload?: boolean;
      expiresAt?: string;
      collaboratorMode?: 'view' | 'comment' | 'edit';
    }) => ipcRenderer.invoke('project:createLink', opts),
    revokeLink: (opts: { trackingId: string }) => ipcRenderer.invoke('project:revokeLink', opts),
    getCloudFiles: (opts: { cloudProjectId: string }) => ipcRenderer.invoke('project:getCloudFiles', opts),
    takeOpenLink: () => ipcRenderer.invoke('project:takeOpenLink'),
    onOpenLink: (cb: (data: { token: string }) => void) => {
      ipcRenderer.on('project:open-link', (_e, data) => cb(data));
    },
  },

  // Project Link restore flow
  restore: {
    resolve:          (token: string) => ipcRenderer.invoke('restore:resolve', token),
    checkExisting:    (shareId: string) => ipcRenderer.invoke('restore:checkExisting', shareId),
    pickDestination:  (defaultName: string) => ipcRenderer.invoke('restore:pickDestination', defaultName),
    start:            (opts: Record<string, unknown>) => ipcRenderer.invoke('restore:start', opts),
    openExisting:     (restoreId: string) => ipcRenderer.invoke('restore:openExisting', restoreId),
    onProgress:       (cb: (data: Record<string, unknown>) => void) => {
      const wrapper = (_e: Electron.IpcRendererEvent, data: Record<string, unknown>) => cb(data);
      restoreProgressListeners.set(cb, wrapper);
      ipcRenderer.on('restore:progress', wrapper);
    },
    offProgress:      (cb: (data: Record<string, unknown>) => void) => {
      const wrapper = restoreProgressListeners.get(cb);
      if (wrapper) { ipcRenderer.removeListener('restore:progress', wrapper); restoreProgressListeners.delete(cb); }
    },
  },

  // App
  app: {
    relaunch: () => ipcRenderer.invoke('app:relaunch'),
  },

  // Bounce candidates / version confirmation
  bounces: {
    getPending: () => ipcRenderer.invoke('bounces:getPending'),
    resolve: (id: string, action: string) => ipcRenderer.invoke('bounces:resolve', id, action),
  },

  // Versions
  versions: {
    getByProject: (projectId: string) => ipcRenderer.invoke('versions:getByProject', projectId),
  },
  review: {
    listNotes: (projectId: string) => ipcRenderer.invoke('review:listNotes', projectId),
  },
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    create: (input: unknown) => ipcRenderer.invoke('skills:create', input),
  },
  actions: {
    execute: (input: unknown) => ipcRenderer.invoke('actions:execute', input),
  },
  agent: {
    selectProject: (projectId: string | null, shownProjectId?: string | null) => ipcRenderer.invoke('agent:selectProject', projectId, shownProjectId),
    sampleSuggestion: (projectId: string) => ipcRenderer.invoke('agent:sampleSuggestion', projectId),
    transcribe: (pcm: Uint8Array) => ipcRenderer.invoke('agent:transcribe', pcm),
  },
  // Requests a paired phone left for this computer. No add: only Studio Remote puts items here.
  handoff: {
    list: () => ipcRenderer.invoke('handoff:list'),
    take: (id: string) => ipcRenderer.invoke('handoff:take', id),
    dismiss: (id: string) => ipcRenderer.invoke('handoff:dismiss', id),
  },
  // The composer's hint dismissals, kept across restarts for the signed-in account (src/lib/hintDismissalStore.ts).
  // Salted hashes and times only; main checks the shape and the account.
  hints: {
    loadDismissals: () => ipcRenderer.invoke('hints:loadDismissals'),
    saveDismissals: (account: string, payload: unknown) => ipcRenderer.invoke('hints:saveDismissals', account, payload),
  },

  // Copilot
  copilot: {
    toggle:     () => ipcRenderer.invoke('copilot:toggle'),
    getContext: (projectId?: string | null) => ipcRenderer.invoke('copilot:getContext', projectId ?? null),
    runTool: (toolName: string, params: Record<string, unknown>, projectId?: string | null) => ipcRenderer.invoke('copilot:runTool', toolName, params, projectId ?? null),
    chat:       (messages: unknown[], context: unknown) => ipcRenderer.invoke('copilot:chat', messages, context),
    confirmTool: (toolName: string, params: Record<string, unknown>, context: unknown) => ipcRenderer.invoke('copilot:confirmTool', toolName, params, context),
  },

  // Ableton DAW Companion
  ableton: {
    selectFolder: () => ipcRenderer.invoke('ableton:select-folder'),
    syncToCloud: (snapshot: unknown, authToken: string) => ipcRenderer.invoke('ableton:sync-to-cloud', snapshot, authToken),
  },

  // Memory (Copilot persistent context)
  memory: {
    list:   ()                                              => ipcRenderer.invoke('memory:list'),
    get:    (key: string)                                   => ipcRenderer.invoke('memory:get', key),
    set:    (key: string, value: string, category?: string) => ipcRenderer.invoke('memory:set', key, value, category),
    delete: (key: string)                                   => ipcRenderer.invoke('memory:delete', key),
  },

  // Config exposed to renderer (safe, non-secret values only)
  config: {
    apiBase: API_BASE_PRELOAD,
    channel: CHANNEL_PRELOAD,
  },

  // Bridge status
  bridge: {
    getStatus: () => ipcRenderer.invoke('bridge:getStatus'),
  },

  // MuseHub
  musehub: {
    isSession:      ()  => ipcRenderer.invoke('musehub:isSession'),
    getUserInfo:    ()  => ipcRenderer.invoke('musehub:getUserInfo'),
    getEntitlement: ()  => ipcRenderer.invoke('musehub:getEntitlement'),
    checkUsage:     ()  => ipcRenderer.invoke('musehub:checkUsage'),
    refreshSession: ()  => ipcRenderer.invoke('musehub:refreshSession'),
  },

  // Association Engine (Phase 1)
  association: {
    getPending:   ()                                   => ipcRenderer.invoke('association:getPending'),
    confirm:      (queueId: string, name?: string)     => ipcRenderer.invoke('association:confirm', queueId, name),
    reject:       (queueId: string)                    => ipcRenderer.invoke('association:reject', queueId),
    undo:         (associationId: string)              => ipcRenderer.invoke('association:undo', associationId),
    classifyFile: (filePath: string)                   => ipcRenderer.invoke('association:classifyFile', filePath),
  },

  // Diagnostics
  diagnostics: {
    get: () => ipcRenderer.invoke('diagnostics:get'),
  },

  // Settings (restricted to safe keys)
  settings: {
    get: (key: string) => {
      if (!ALLOWED_SETTINGS_KEYS.has(key)) return Promise.resolve(null);
      return ipcRenderer.invoke('settings:get', key);
    },
    set: (key: string, value: unknown) => {
      if (!ALLOWED_SETTINGS_KEYS.has(key)) return Promise.resolve();
      return ipcRenderer.invoke('settings:set', key, value);
    },
  },

  // Event listeners (restricted to safe channels)
  // The renderer never sees the IPC event object, so each listener is wrapped. off() must
  // remove that same wrapper, or every remount leaves another live listener behind.
  on: (channel: string, listener: (...args: unknown[]) => void) => {
    if (!ALLOWED_CHANNELS.has(channel)) return;
    const wrapper = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => listener(...args);
    let byChannel = rendererListeners.get(listener);
    if (!byChannel) { byChannel = new Map(); rendererListeners.set(listener, byChannel); }
    const previous = byChannel.get(channel);
    if (previous) ipcRenderer.removeListener(channel, previous);
    byChannel.set(channel, wrapper);
    ipcRenderer.on(channel, wrapper);
  },
  off: (channel: string, listener: (...args: unknown[]) => void) => {
    if (!ALLOWED_CHANNELS.has(channel)) return;
    const wrapper = rendererListeners.get(listener)?.get(channel);
    if (!wrapper) return;
    ipcRenderer.removeListener(channel, wrapper);
    rendererListeners.get(listener)!.delete(channel);
  },
});
