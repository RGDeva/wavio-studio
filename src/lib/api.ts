import type { CheckpointStatus, InviteDraft } from '../../electron/checkpoints';
import type { ReviewNotesResult } from '../../electron/reviewNotes';
import type { SavedSkill } from '../../electron/savedSkills';
import type { ActionProposalV1 } from '../../electron/brain/actionSchema';
import type { StudioActionResult } from '../../electron/studioActions';

declare global {
  interface Window {
    waviAPI: WaviAPI;
  }
}

export interface WatchedFolder {
  path: string;
  available: boolean;
}

export interface FolderClassification {
  path: string;
  audioFileCount: number;
  projectFileCount: number;
  likelySampleLibrary: boolean;
  reason: 'name_match' | 'high_audio_ratio' | 'none';
}

/** A locally-known link from the desktop links registry (Links page). */
export interface LinkListItem {
  tracking_id: string;
  kind: 'listen' | 'project';
  project_id: string | null;
  project_name: string | null;
  asset_id: string | null;
  version_id: string | null;
  url: string;
  label: string | null;
  allow_download: number;
  collaborator_mode: string | null;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  /** Owning account as an OPAQUE handle (`acct_…`); null = legacy/ownership-unknown. */
  account_id?: string | null;
}

// ── Multiplayer v1 renderer-safe shapes ──────────────────────────────────────
// These mirror what the main process projects out. They deliberately contain no
// canonical membership/contribution id, no account DID, and no raw server text.

/** Collaborator state, derived from the contract's booleans (also carried). */
export type CollaboratorState = 'active' | 'pending' | 'declined' | 'revoked' | 'expired' | 'unknown';

export interface SafeCollaborator {
  /** Opaque session ref (`pmember_…`) — the only way to address this member. */
  ref: string;
  projectId: string;
  role: 'owner' | 'view' | 'comment';
  /** Separate from `role`; never inferred from `comment`. */
  canContribute: boolean;
  state: CollaboratorState;
  stateFlags: { active: boolean; pending: boolean; declined: boolean; revoked: boolean; expired: boolean };
  displayName: string | null;
  avatarUrl: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  acceptedAt: string | null;
  expiresAt: string | null;
  revision: string | null;
}

/** Closed event vocabulary — an unknown server type is dropped, never shown raw. */
export type ActivityKind =
  | 'collaborator_invited' | 'collaborator_joined' | 'collaborator_removed'
  | 'version_published' | 'contribution_submitted' | 'contribution_accepted'
  | 'contribution_rejected' | 'contribution_withdrawn';

export interface SafeActivity {
  projectId: string;
  type: ActivityKind;
  displayName: string | null;
  avatarUrl: string | null;
  subjectKind: 'version' | 'contribution' | 'membership' | 'link' | 'comment' | 'none';
  occurredAt: string | null;
  revision: string | null;
}

/**
 * A resolved invite target. The `invt_…` server capability, the target's DID,
 * and the identifier that was searched for are all absent by construction.
 */
export interface SafeInviteTarget {
  /** Opaque, project- and session-scoped (`pinvite_…`). */
  ref: string;
  projectId: string;
  displayName: string | null;
  avatarUrl: string | null;
  /** Local expiry from the server's 10-minute TTL. */
  expiresAtMs: number;
}

export type ContributionState = 'submitted' | 'accepted' | 'rejected' | 'withdrawn' | 'unknown';

export interface SafeContribution {
  /** Opaque session ref (`pcontrib_…`). */
  ref: string;
  projectId: string;
  state: ContributionState;
  stateFlags: { submitted: boolean; accepted: boolean; rejected: boolean; withdrawn: boolean };
  contributorNote: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  reviewedAt: string | null;
  withdrawnAt: string | null;
  revision: string | null;
}

/** Local-only replies render in chat but must not become assistant context. */
export type CopilotChatReply = string | {
  content: string;
  localOnly: true;
  filePath?: string;
} | {
  content: string;
  pendingConfirmation: { tool: string; params: Record<string, unknown>; summary: string };
};

/** Result of sync:prioritizeProject ("Sync This Project", D3). */
export type PrioritizeResult =
  | { needsConfirmation: true; retryCount: number }
  | { needsConfirmation: false; bumped: number; requeued: number; blockedPermanent: number; skippedMissing: number };

export interface WaviAPI {
  scout?: {
    list(query: import('../../electron/sampleScout/audition').ScoutQuery): Promise<import('../../electron/sampleScout/audition').AuditionResults | null>;
    drag(id: string): Promise<boolean>;
    splice(role: string): Promise<boolean>;
  };
  room?: {
    agentContext?(input: { projectId: string; roomId: string; versionId: string } | null): Promise<void>;
    size(mode: 'studio' | 'compact' | 'expanded'): Promise<void>;
    request(body: Record<string, unknown>): Promise<{ status: number; data?: unknown }>;
    seek(projectId: string, versionId: string, commentId: string, confirmed?: number): Promise<{status: string; changed?: number; target?: string}>;
  };
  readMediaBuffer?: (mediaUrl: string) => Promise<ArrayBuffer | null>;
  auth: {
    getToken: () => Promise<string | null>;
    setToken: (token: string) => Promise<void>;
    clearToken: () => Promise<void>;
  };
  copilot: {
    toggle:     () => Promise<void>;
    getContext: (projectId?: string | null) => Promise<any>;
    runTool:    (toolName: string, params: Record<string, unknown>, projectId?: string | null) =>
      Promise<{ status: string; message?: string; error?: string; projectId?: string; blockedReason?: string; data?: unknown }>;
    chat:       (messages: Array<{role:string;content:string}>, context: any) => Promise<CopilotChatReply>;
    confirmTool: (toolName: string, params: Record<string, unknown>, context: any) =>
      Promise<{ status: string; message?: string; error?: string; projectId?: string; blockedReason?: string; data?: unknown }>;
  };
  folders: {
    getAll: () => Promise<WatchedFolder[]>;
    add: () => Promise<string | null | { needsConfirmation: true; classification: FolderClassification } | { needsConfirmation: false; path: string }>;
    remove: (folderPath: string) => Promise<void>;
    discover: () => Promise<string[]>;
    addPath: (folderPath: string, opts?: { force?: boolean }) => Promise<{ needsConfirmation: true; classification: FolderClassification } | { needsConfirmation: false; path: string }>;
    confirmAmbiguous: (folderPath: string) => Promise<{ needsConfirmation: false; path: string }>;
    rescan: (folderPath: string) => Promise<{ found: number; imported: number; duplicates: number; scanned: number; durationMs: number; cancelled: boolean }>;
    scanMeta: () => Promise<Record<string, { lastScanned: string; fileCount: number }>>;
    fileCounts: () => Promise<Record<string, number>>;
    excludePath: (subPath: string) => Promise<void>;
    getExcluded: () => Promise<string[]>;
    unexcludePath: (subPath: string) => Promise<void>;
  };
  projects: {
    getAll: () => Promise<any[]>;
    getById: (id: string) => Promise<any>;
    getSessionMetadata: (id: string) => Promise<{ bpm: number | null; key: string | null } | null>;
    /** Adoption state for a restored checkout — drives the "publish back" action. */
    getAdoptionInfo: (id: string) => Promise<{
      isAdopted: boolean;
      parentVersionId: string | null;
      collaboratorPermission: string | null;
      projectName?: string | null;
      cloudId?: string | null;
      syncedFileCount?: number;
    }>;
    getDemoStatus: (projectId: string) => Promise<any>;
  };
  daw: {
    /**
     * Build the portable cross-DAW handoff: a derived checkout on disk with
     * stems/, midi/, renders/ and wavi/ metadata. Converts nothing, and
     * `ok: false` means the handoff is incomplete or unreliable — a missing
     * asset or a checksum that disagreed — not merely that a warning exists.
     */
    buildPortableHandoff: (opts: { projectId: string; targetDawType?: string | null; handoffRoot?: string | null }) => Promise<{
      ok: boolean; root?: string; tier?: 'native' | 'structured' | 'stems' | 'render' | 'none';
      summary?: string; losses?: string[]; warnings?: string[];
      counts?: { stems: number; midi: number; renders: number };
      nativeProjectIncluded?: boolean; dawprojectIncluded?: boolean;
      failures?: Array<{ path: string; reason: string }>;
      checksumMismatches?: string[]; error?: string;
    }>;
    getCapabilities: (opts: { dawType?: string | null; filePath?: string | null }) => Promise<{
      id: string;
      displayName: string;
      capabilities: {
        detect: boolean; packageNative: boolean; restore: boolean; sameDawOpen: boolean;
        crossDawReconstruct: boolean; scanPlugins: boolean; fidelityReport: boolean;
      };
    }>;
  };
  files: {
    getByProject: (projectId: string) => Promise<any[]>;
    getAll: (limit?: number, offset?: number) => Promise<any[]>;
    search: (query: string) => Promise<any[]>;
    stats: () => Promise<{ totalFiles: number; totalSize: number; syncedFiles: number; byType: any[]; byRole: any[] }>;
    import: (filePaths: string[]) => Promise<string[]>;
    addViaDialog: () => Promise<string[]>;
    discoverAll: (opts?: { roots?: string[]; extraRoots?: string[]; excludePaths?: string[]; maxFiles?: number; maxDurationMs?: number }) =>
      Promise<{ found: number; imported: number; duplicates: number; scanned: number; permissionErrors: number; durationMs: number; cancelled: boolean; limitReached: boolean }>;
    discoverCancel: () => Promise<void>;
    defaultDiscoveryRoots: () => Promise<string[]>;
  };
  sync: {
    getQueue: () => Promise<any[]>;
    retryAll: () => Promise<void>;
    getStatus: () => Promise<string>;
    now: () => Promise<void>;
    pause: () => Promise<string>;
    resume: () => Promise<string>;
    isPausedByUser: () => Promise<boolean>;
    prioritizeProject: (projectId: string, opts?: { force?: boolean }) => Promise<PrioritizeResult>;
    cancelItem: (itemId: string) => Promise<boolean>;
  };
  activity: {
    getAll: () => Promise<any[]>;
  };
  remote: {
    createPairing: (ttlHours?: number, assistantRead?: boolean) => Promise<{ session: any; pairingCode: string; pairingExpiresAt: string }>;
    listSessions: () => Promise<any[]>;
    revokeSession: (sessionId: string) => Promise<any>;
    automaticDelivery: (enabled?: boolean) => Promise<boolean>;
    pollNow: () => Promise<{ processed: number }>;
    listReferenceTakes: (reviewStatus?: 'pending' | 'approved' | 'rejected') => Promise<any[]>;
    reviewReferenceTake: (takeId: string, decision: 'approved' | 'rejected', notes?: string) => Promise<any>;
  };
  shell: {
    openPath: (p: string) => Promise<void>;
    openExternal: (url: string) => Promise<void>;
    revealInFinder: (p: string) => Promise<void>;
    openWithApp: (filePath: string, appPath: string) => Promise<void>;
    pickApp: () => Promise<string | null>;
  };
  share: {
    createLink: (opts: {
      assetId: string;
      projectId?: string;
      allowDownload?: boolean;
      password?: string;
      expiresAt?: string;
    }) => Promise<{ shareUrl?: string; trackingId?: string; reused?: boolean; error?: string }>;
    revokeLink: (opts: { trackingId: string; projectId?: string }) =>
      Promise<{ success?: boolean; error?: string }>;
  };
  links: {
    getAll: () => Promise<LinkListItem[]>;
    rename: (opts: { trackingId: string; label: string | null }) => Promise<{ success?: boolean; error?: string }>;
    revoke: (opts: { trackingId: string }) => Promise<{ success?: boolean; error?: string }>;
  };
  /** Authoritative Project Links (locked Codex contract). Token/DID stay in main. */
  projectLinks: {
    reconcile: (filter?: { projectId?: string; versionId?: string }) =>
      Promise<{ accountId?: string; applied?: number; reconciliationNeeded?: number; total?: number; pageComplete?: boolean; error?: string; reason?: string }>;
    getScoped: () => Promise<{ accountId: string | null; scoped: LinkListItem[]; legacy: LinkListItem[] }>;
    create: (opts: { projectId: string; projectVersionId?: string; allowDownload?: boolean; expiresAt?: string | null; collaboratorMode?: 'view' | 'comment' }) =>
      Promise<{ ok?: boolean; accountId?: string; trackingId?: string; url?: string; error?: string; reason?: string }>;
    revoke: (opts: { trackingId: string }) =>
      Promise<{ ok?: boolean; accountId?: string; alreadyRevoked?: boolean; error?: string; reason?: string }>;
  };
  /**
   * Multiplayer v1 (locked server contract). Collaborators and contributions
   * are addressed by opaque session refs; canonical ids stay in main.
   */
  multiplayer: {
    listCollaborators: (opts: { projectId: string; limit?: number }) =>
      Promise<{ ok?: boolean; accountId?: string | null; collaborators?: SafeCollaborator[]; pageComplete?: boolean; error?: string; reason?: string }>;
    listActivity: (opts: { projectId: string; limit?: number }) =>
      Promise<{ ok?: boolean; accountId?: string | null; events?: SafeActivity[]; pageComplete?: boolean; skippedUnknownEvents?: number; error?: string; reason?: string }>;
    /**
     * P3-4-CL. The authoritative contribution queue. Visibility is decided
     * server-side (owner sees all; a contributor sees only their own), so the
     * renderer must not re-filter the result.
     */
    listContributions: (opts: { projectId: string; state?: ContributionState | null; limit?: number }) =>
      Promise<{ ok?: boolean; accountId?: string | null; contributions?: SafeContribution[]; pageComplete?: boolean; error?: string; reason?: string }>;
    /**
     * P3-4-ID. Resolves a user-typed email/@handle into an opaque, 10-minute,
     * project-scoped target ref. Rate-limited server-side (10 per 15 min) —
     * call ONLY from an explicit user action, never speculatively.
     * `resolved: false` covers both "no account" and "not discoverable" and
     * must never be presented as two different outcomes.
     */
    resolveInviteTarget: (opts: { projectId: string; identifier: string }) =>
      Promise<{ ok?: boolean; resolved?: boolean; target?: SafeInviteTarget; message?: string; error?: string; reason?: string }>;
    inviteCollaborator: (opts: { projectId: string; targetRef: string; role: 'view' | 'comment'; canContribute?: boolean }) =>
      Promise<{ ok?: boolean; collaborator?: SafeCollaborator; alreadyInvited?: boolean; error?: string; reason?: string }>;
    checkout: (opts: { command: 'list' | 'preview' | 'grant' | 'stop' | 'restore'; ref?: string; choices?: string[] }) =>
      Promise<{ shared?: boolean; stopped?: boolean; restored?: boolean; cancelled?: boolean; error?: string;
        items?: { ref: string; name: string }[];
        files?: { choice: string; relativePath: string; fileSize: number; role: string }[] }>;
    listInvitations: () => Promise<{ items?: { ref: string; name: string; role: 'view' | 'comment'; canContribute: boolean }[]; error?: string }>;
    respondInvite: (opts: { ref: string; accept: boolean }) =>
      Promise<{ ok?: boolean; collaborator?: SafeCollaborator; accepted?: boolean; alreadyResponded?: boolean; error?: string; reason?: string }>;
    revokeCollaborator: (opts: { ref: string }) =>
      Promise<{ ok?: boolean; collaborator?: SafeCollaborator; alreadyRevoked?: boolean; error?: string; reason?: string }>;
    publishContribution: (opts: { localProjectId: string; parentVersionId?: string | null; contributorNote?: string | null }) =>
      Promise<{ ok?: boolean; contribution?: SafeContribution | null; alreadySubmitted?: boolean; error?: string; reason?: string }>;
    pendingWav: (opts: { ref: string; choice?: string }) => Promise<{
      audio?: { fileName: string; fileSize: number; choice: string }[]; wav?: ArrayBuffer; error?: string;
    }>;
    acceptedAudio: (opts: { ref: string; choice?: string }) => Promise<{
      audio?: { fileName: string; fileSize: number; choice: string }[]; saved?: string; cancelled?: boolean; error?: string;
    }>;
    // The locked contract carries no reviewer note, so none is accepted.
    respondContribution: (opts: { ref: string; accept: boolean }) =>
      Promise<{ ok?: boolean; contribution?: SafeContribution; alreadyResolved?: boolean; error?: string; reason?: string }>;
    withdrawContribution: (opts: { ref: string }) =>
      Promise<{ ok?: boolean; contribution?: SafeContribution; alreadyResolved?: boolean; error?: string; reason?: string }>;
  };
  project: {
    getCheckpoint: (id: string) => Promise<CheckpointStatus>;
    saveCheckpoint: (id: string) => Promise<CheckpointStatus>;
    getInviteDraft: (id: string) => Promise<InviteDraft | null>;
    saveInviteDraft: (id: string, draft: InviteDraft | null) => Promise<void>;
    getShareExclusions: (projectId: string) => Promise<string[]>;
    setShareExclusion: (projectId: string, fileId: string, excluded: boolean) => Promise<string[]>;
    publishVersion: (opts: { localProjectId: string }) => Promise<{ versionId?: string; versionNumber?: number; fileCount?: number; created?: boolean; skipped?: boolean; error?: string }>;
    createLink: (opts: {
      projectId: string;
      cloudProjectId?: string;
      projectVersionId?: string;
      excludedFileIds?: string[];
      allowDownload?: boolean;
      expiresAt?: string;
      collaboratorMode?: 'view' | 'comment' | 'edit';
    }) => Promise<{ linkUrl?: string; trackingId?: string; versionId?: string; error?: string }>;
    revokeLink: (opts: { trackingId: string }) => Promise<{ success?: boolean; error?: string }>;
    getCloudFiles: (opts: { cloudProjectId: string; historyOnly?: boolean }) => Promise<{ assets?: unknown[]; versions?: unknown[]; error?: string }>;
    takeOpenLink: () => Promise<string | null>;
    onOpenLink: (cb: (data: { token: string }) => void) => void;
  };
  /** Project Brain — local knowledge, and the local agent above it. */
  brain: {
    modelStatus: () => Promise<{ state: string; label: string; usable: boolean; fallback: string; detail?: string }>;
    /**
     * Ask a question. Always answers: a local model only ever rephrases what
     * the index already knows, and is skipped entirely when unavailable.
     */
    ask: (opts: { question: string; projectId?: string | null }) => Promise<{
      text: string;
      source: 'model' | 'deterministic';
      citedContextIds?: string[];
      /**
       * A suggestion the agent made, already resolved, authorized and BOUND in
       * main. The renderer gets an id and a sentence — never the arguments, so
       * there is nothing here to tamper with before confirming.
       */
      pendingAction?: {
        proposalId: string; tool: string; summary: string;
        requiresConfirmation: boolean; expiresAt?: string;
      };
      rejectedAction?: { tool: string; reason: string };
      /** More than one target matched; safe refs only, never canonical ids. */
      clarify?: { message: string; options: Array<{ ref: string; label: string }> };
      rejectionReason?: string;
    }>;
    /**
     * Plan an action for a request. Nothing runs: a mutation comes back as
     * `needs_confirmation` with an opaque proposal id and a sentence to show.
     * Ambiguity comes back as `clarify` with safe refs, never canonical ids.
     */
    proposeAction: (opts: { question: string; projectId?: string | null; modelProposal?: unknown }) => Promise<
      | { kind: 'none' }
      | { kind: 'refused'; message: string }
      | { kind: 'rejected'; tool: string; reason: string }
      | { kind: 'clarify'; message: string; options: Array<{ ref: string; label: string }> }
      | { kind: 'ready' | 'needs_confirmation'; proposalId: string; summary: string; tool: string; requiresConfirmation: boolean; expiresAt?: string }
    >;
    /**
     * Execute the approved proposal. Takes the id alone, and it is single-use,
     * so a double click cannot run the action twice.
     */
    confirmAction: (opts: { proposalId: string }) => Promise<{ status?: string; message?: string; error?: string; data?: unknown }>;
    /** Decline it. Nothing ran, and nothing records that it did. */
    cancelAction: (opts: { proposalId: string }) => Promise<{ ok: boolean }>;
  };
  app: {
    relaunch: () => Promise<void>;
  };
  bounces: {
    getPending: () => Promise<any[]>;
    resolve: (id: string, action: string) => Promise<void>;
  };
  versions: {
    getByProject: (projectId: string) => Promise<any[]>;
  };
  review: {
    listNotes: (projectId: string) => Promise<ReviewNotesResult>;
  };
  skills: {
    list: () => Promise<SavedSkill[]>;
    create: (input: Omit<SavedSkill, 'id'>) => Promise<{ ok: true; skill: SavedSkill } | { ok: false; reason: string }>;
  };
  actions: {
    execute: (input: ActionProposalV1) => Promise<StudioActionResult>;
  };
  agent: {
    selectProject: (projectId: string | null) => Promise<void>;
    /** At most one quiet sample suggestion for the project, or null. Never runs a command. */
    sampleSuggestion: (projectId: string) => Promise<{ text: string; command: string } | null>;
    transcribe: (pcm: Uint8Array) => Promise<{ transcript: string } | { reason: string }>;
  };
  settings: {
    get: (key: string) => Promise<any>;
    set: (key: string, value: unknown) => Promise<void>;
  };
  bridge: {
    getStatus: () => Promise<{
      port: number;
      host: string;
      tokenExists: boolean;
      tokenPerm: string;
      tokenHint: string;
      online: boolean;
    } | null>;
  };
  association: {
    getPending:   ()                                          => Promise<any[]>;
    confirm:      (queueId: string, name?: string)           => Promise<{ ok: boolean }>;
    reject:       (queueId: string)                          => Promise<{ ok: boolean }>;
    undo:         (associationId: string)                    => Promise<{ ok: boolean }>;
    classifyFile: (filePath: string)                         => Promise<any>;
  };
  memory: {
    list:   ()                                               => Promise<any[]>;
    get:    (key: string)                                    => Promise<string | null>;
    set:    (key: string, value: string, category?: string) => Promise<void>;
    delete: (key: string)                                    => Promise<void>;
  };
  ableton: {
    selectFolder:  ()                                        => Promise<{ canceled: boolean; folderPath?: string; snapshot?: any }>;
    syncToCloud:   (snapshot: any, authToken: string)        => Promise<{ success?: boolean; cloudProjectId?: string; error?: string }>;
  };
  config: {
    apiBase: string;
    channel: 'production' | 'qa' | 'development';
  };
  diagnostics: {
    get: () => Promise<{
      appVersion: string;
      arch: string;
      platform: string;
      environment: 'production' | 'development';
      userDataPath: string;
      fileCount: number;
      projectCount: number;
      dbSizeBytes: number;
      dbSizeMB: string;
      queueCounts: Record<string, number>;
      missingFileCount: number;
      activityLogCount: number;
      indexedRoots: string[];
      sanitizedDawPaths: Record<string, string>;
      lastSync: string | null;
      buildDate: string;
    }>;
  };
  restore: {
    resolve:         (token: string)                     => Promise<Record<string, unknown>>;
    checkExisting:   (shareId: string)                   => Promise<Record<string, unknown> | null>;
    pickDestination: (defaultName: string)               => Promise<string | null>;
    start:           (opts: Record<string, unknown>)     => Promise<Record<string, unknown>>;
    openExisting:    (restoreId: string)                 => Promise<{ ok: boolean }>;
    onProgress:      (cb: (data: Record<string, unknown>) => void) => void;
    offProgress?:    (cb: (data: Record<string, unknown>) => void) => void;
  };
  on: (channel: string, listener: (...args: unknown[]) => void) => void;
  off: (channel: string, listener: (...args: unknown[]) => void) => void;
}

const _noop = () => Promise.resolve(null as any);
const remoteUnavailable = async (): Promise<never> => { throw new Error('Remote requires Wavi Studio.'); };
const _stub: WaviAPI = {
  remote: {
    createPairing: remoteUnavailable, listSessions: remoteUnavailable, revokeSession: remoteUnavailable,
    automaticDelivery: remoteUnavailable, pollNow: remoteUnavailable, listReferenceTakes: remoteUnavailable, reviewReferenceTake: remoteUnavailable,
  },
  auth: { getToken: _noop, setToken: _noop, clearToken: _noop },
  copilot: { toggle: _noop, getContext: _noop, runTool: _noop, chat: _noop, confirmTool: _noop },
  folders: { getAll: () => Promise.resolve([]), add: _noop, remove: _noop, discover: () => Promise.resolve([]), addPath: _noop, confirmAmbiguous: _noop, rescan: _noop, scanMeta: () => Promise.resolve({}), fileCounts: () => Promise.resolve({}), excludePath: _noop, getExcluded: () => Promise.resolve([]), unexcludePath: _noop },
  projects: { getAll: () => Promise.resolve([]), getById: _noop, getSessionMetadata: () => Promise.resolve(null), getAdoptionInfo: _noop, getDemoStatus: _noop },
  daw: {
    // No Electron: the handoff cannot be built from a browser, and saying so
    // is better than a silent empty result.
    buildPortableHandoff: () => Promise.resolve({ ok: false, error: 'Portable handoffs need the Wavi desktop app.' }),
    getCapabilities: () => Promise.resolve({ id: 'generic', displayName: 'DAW project', capabilities: { detect: false, packageNative: false, restore: true, sameDawOpen: false, crossDawReconstruct: false, scanPlugins: false, fidelityReport: false } }) },
  files: { getByProject: () => Promise.resolve([]), getAll: () => Promise.resolve([]), search: () => Promise.resolve([]), stats: () => Promise.resolve({ totalFiles: 0, totalSize: 0, syncedFiles: 0, byType: [], byRole: [] }), import: () => Promise.resolve([]), addViaDialog: () => Promise.resolve([]), discoverAll: () => Promise.resolve({ found: 0, imported: 0, duplicates: 0, scanned: 0, permissionErrors: 0, durationMs: 0, cancelled: false, limitReached: false }), discoverCancel: _noop, defaultDiscoveryRoots: () => Promise.resolve([]) },
  sync: { getQueue: () => Promise.resolve([]), retryAll: _noop, getStatus: () => Promise.resolve('idle'), now: _noop, pause: () => Promise.resolve('idle'), resume: () => Promise.resolve('idle'), isPausedByUser: () => Promise.resolve(false), prioritizeProject: () => Promise.resolve({ needsConfirmation: false as const, bumped: 0, requeued: 0, blockedPermanent: 0, skippedMissing: 0 }), cancelItem: () => Promise.resolve(false) },
  activity: { getAll: () => Promise.resolve([]) },
  shell: { openPath: _noop, openExternal: _noop, revealInFinder: _noop, openWithApp: _noop, pickApp: _noop },
  share: { createLink: _noop, revokeLink: _noop },
  links: { getAll: () => Promise.resolve([]), rename: _noop, revoke: _noop },
  projectLinks: { reconcile: () => Promise.resolve({}), getScoped: () => Promise.resolve({ accountId: null, scoped: [], legacy: [] }), create: _noop, revoke: _noop },
  multiplayer: {
    listCollaborators: () => Promise.resolve({ ok: false, collaborators: [] }),
    listActivity: () => Promise.resolve({ ok: false, events: [] }),
    listContributions: () => Promise.resolve({ ok: false, contributions: [] }),
    resolveInviteTarget: () => Promise.resolve({ ok: false, resolved: false }),
    checkout: _noop, listInvitations: _noop, inviteCollaborator: _noop, respondInvite: _noop, revokeCollaborator: _noop,
    pendingWav: _noop,
    acceptedAudio: _noop,
    publishContribution: _noop, respondContribution: _noop, withdrawContribution: _noop,
  },
  project: { getCheckpoint: _noop, saveCheckpoint: _noop, getInviteDraft: async () => null, saveInviteDraft: _noop, getShareExclusions: async () => [], setShareExclusion: async () => [], publishVersion: _noop, createLink: _noop, revokeLink: _noop, getCloudFiles: _noop, takeOpenLink: _noop, onOpenLink: () => {} },
  brain: { modelStatus: _noop, ask: _noop, proposeAction: _noop, confirmAction: _noop, cancelAction: _noop },
  app: { relaunch: _noop },
  bounces: { getPending: () => Promise.resolve([]), resolve: _noop },
  versions: { getByProject: () => Promise.resolve([]) },
  review: { listNotes: () => Promise.resolve({ status: 'unavailable' }) },
  skills: { list: async () => [], create: async () => ({ ok: false, reason: 'Saved skills require Studio.' }) },
  actions: { execute: async () => ({ status: 'unavailable' }) },
  agent: { selectProject: async () => {}, sampleSuggestion: async () => null, transcribe: async () => ({ reason: 'Local voice requires Wavi Studio.' }) },
  settings: { get: _noop, set: _noop },
  bridge: { getStatus: () => Promise.resolve(null) },
  association: {
    getPending:   () => Promise.resolve([]),
    confirm:      _noop,
    reject:       _noop,
    undo:         _noop,
    classifyFile: _noop,
  },
  memory: {
    list:   () => Promise.resolve([]),
    get:    _noop,
    set:    _noop,
    delete: _noop,
  },
  ableton: {
    selectFolder:  () => Promise.resolve({ canceled: true }),
    syncToCloud:   _noop,
  },
  config: { apiBase: 'https://wavi.stream/api', channel: 'production' },
  diagnostics: { get: _noop },
  restore: {
    resolve: _noop,
    checkExisting: () => Promise.resolve(null),
    pickDestination: () => Promise.resolve(null),
    start: _noop,
    openExisting: _noop,
    onProgress: () => {},
  },
  on: () => {},
  off: () => {},
};
type Listener = (...args: unknown[]) => void;
type Bridge = Omit<WaviAPI, 'on' | 'off' | 'restore'> & {
  on: (channel: string, listener: Listener) => (() => void) | undefined;
  restore: Omit<WaviAPI['restore'], 'onProgress' | 'offProgress'>;
};

// Electron proxies the same function differently across contextBridge calls.
// Match callbacks in the renderer; the returned disposer owns the IPC wrapper.
export function rendererApi(bridge: Bridge): WaviAPI {
  const listeners = new WeakMap<Listener, Map<string, () => void>>();
  function off(channel: string, listener: Listener) {
    const channels = listeners.get(listener);
    channels?.get(channel)?.();
    channels?.delete(channel);
  }
  function on(channel: string, listener: Listener) {
    off(channel, listener);
    const dispose = bridge.on(channel, listener);
    if (!dispose) return;
    const channels = listeners.get(listener) ?? new Map<string, () => void>();
    channels.set(channel, dispose);
    listeners.set(listener, channels);
  }
  return Object.freeze({
    ...bridge, on, off,
    restore: Object.freeze({
      ...bridge.restore,
      onProgress: (cb: (data: Record<string, unknown>) => void) => on('restore:progress', cb as Listener),
      offProgress: (cb: (data: Record<string, unknown>) => void) => off('restore:progress', cb as Listener),
    }),
  });
}

const bridge = (window as Window & { waviBridge?: Bridge }).waviBridge;
if (bridge && !window.waviAPI) {
  Object.defineProperty(window, 'waviAPI', { value: rendererApi(bridge) });
}
export const api: WaviAPI = window.waviAPI ?? _stub;
