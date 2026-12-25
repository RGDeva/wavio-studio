import { checkpointStatus, inviteDraft, saveCheckpoint, type InviteDraft } from './checkpoints';
import { getDb } from './db';
import { net, app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Tray, Menu, nativeImage, powerMonitor } from 'electron';
import path from 'path';
import fs from 'fs';
import { execFile } from 'child_process';
import os from 'os';
import { initDatabase, getProjects, getProjectById, getFilesByProject, getAllFiles, searchFiles, getFileStats, getActivityLog, upsertStandaloneFile, upsertFile, logActivity, enqueueSyncItem, getPendingBounceCandidates, resolveBounceCandidate, getBounceCandidateById, createVersion, getVersionsByProject, getBounceRevisionId, getPendingAssociations, resolveAssociationQueue, confirmAssociation, undoAssociation, updateFileClassificationByPath, getFileByPath, insertRestoredProject, getRestoredProjectByLocalPath, getBrainRecordRows, getProjectFactRows, getBelievedFactRow, insertProjectFact, supersedeProjectFact, getActivityInRange, getRecentProjects as getRecentProjectRowsDb, getRecentFiles, getFilesChangedSinceVersion, getActivityForProject, listMemory, getBelievedMemoryRow, insertMemoryFact, supersedeMemoryFact, listMemoryRowsForMigration, listMemoryWithProvenance, getRestoredProjectByShare, touchRestoredProject, classifyFailedRowsForProject, upsertProject, updateProjectSyncStatus } from './db';
import { classifyFile as classifyFileV1 } from './projectAssociation/fileClassifier';
import { confirmQueueItem } from './projectAssociation/projectAssociationEngine';
import { analyzeImportedAudio, needsAudioMetadata } from './audioMetadata';
import { updateImportedAudioMetadata, getSampleLibraryFiles } from './db';
import { classifyFile } from './classifier';
import crypto from 'crypto';
import { roomRequest } from './roomRequest';
import { WatcherManager, fileChecksum } from './watcher';
import { SyncAgent } from './syncAgent';
import { initCopilot, unregisterCopilot, toggleOverlay } from './copilot';
import { registerAbletonHandlers } from './ableton';
import { createAbletonNoteSeek } from './abletonNoteSeek';
import { createFlRoomSeek } from './flRoomSeek';
import { findRoomContribution, type BoundRoom } from './roomContributionLookup';
import { buildManifestFromDisk, scanMacPluginFolders } from './projectManifest/readProject';
import { createRecipeService } from './pluginRecipes/recipeService';
import type { MixFileRow } from './mixCheck/mixCheck';
import { createBounceInsight } from './mixCheck/bounceInsight';
import { createStemInsight } from './mixCheck/stemInsight';
import { createTakeInsight } from './takeReview/takeInsight';
import { MAX_PROJECT_BYTES as MISSING_ON_SAVE_MAX_BYTES, createMissingOnSave } from './projectIntelligence/missingOnSave';
import { createInsightLog } from './insights/insightLog';
import { collectFixes, readNotes } from './insights/nextFixes';
import { createReturnDigest } from './insights/returnDigest';
import { createHintDismissalFile, type HintDismissalFile } from './insights/hintDismissalFile';
import { createNoteInsight } from './collabNotes/noteInsight';
import { createFollowupHint } from './insights/followupHint';
import { createSampleInsight } from './sampleScout/sampleInsight';
import { createSampleRankPool, studioWorkerData } from './sampleScout/sampleRankPool';
import { rankInsightSamples } from './sampleScout/insightRanking';
import { findSamplesInLibrary } from './sampleScout/findSamplesRanking';
import { SAMPLE_LIBRARY_LIMIT } from './sampleScout/libraryQuery';
import { createPhoneHandoff } from './phoneHandoff';
import { analyzeMixFileOffThread } from './mixCheck/analysisPool';
import { probeMixFile } from './mixCheck/analysis';
import { createWorkflowRunner } from './workflows/workflows';
import { startBridgeServer, stopBridgeServer } from './bridgeServer';
import { initMuseSdk, finalizeMuseSdk, startMuseHubSession, checkAndIncrementUsage, getCachedEntitlement, isMuseHubSession, getMuseHubUserInfo } from './musehub';
import { REMOTE_READ_ONLY_TOOLS, StudioRemoteReceiver } from './remoteReceiver';
import { createRendererHintDismisser, createRendererHintReader, createRendererIntentMatcher } from './remoteIntentBridge';
import { RemotePoller } from './remotePoller';
import Store from 'electron-store';
import { API_BASE, WEB_BASE, IS_DEV_API, logApiEnvironment, CHANNEL, PROTOCOL_SCHEME, BUNDLE_ID } from './config';
import { validateDeepLink, checkAndRecordReplay, isQaBuildFromPackageJson, APP_NAMES, assertNotProductionUserDataDir } from './deepLinkValidator';
import { boundProfileOwner, rememberVerifiedProfileOwner, resolveProfileOwner, signOutProfile } from './profileLogout';
import { archiveRequestedProfile, requestProfileArchive, shouldSkipAutoDiscovery } from './profileArchive';
import { createDesktopReviewNotesSource, createReviewNotesService, type ReviewVersion } from './reviewNotes';
import { createSavedSkillsService, savedSkillsAccount, type SavedSkill } from './savedSkills';
import { createStudioActionExecutor } from './studioActions';
import { createAgentCommandExecutor, isIndexedAudioStem, type AgentCommandResult, type LinkOptions } from './agentCommands';
import { transcribeAgentVoice } from './agentLocalVoice';
import { proactiveSampleSuggestion, sessionContextFromManifest } from './sampleScout/sampleScout';
import { readDawSessionMetadata, resolvePublishTempo } from './publishTempo';
import { recordedSharePreview } from './brain/shareHistory';
import { getConfirmedProjectVersionPair, getProjectShareExclusions, setProjectShareExclusion, recordPublish, getPublishRecord, getPublishRecordsByChecksum } from './db';
import { confirmedPublishRecord, publishedAsForAccount, type PublishedPreview } from './insights/publishRecord';
import { getAdapterForProject } from './adapters';
import { safeRelativePath, classifyFileRole, findPreviewCandidate, selectPublishFiles, ManifestEntry } from './adapters/common';
import { discoverAudioFiles, importDiscoveredFiles, defaultDiscoveryRoots, AUDIO_EXTS as DISCOVERY_AUDIO_EXTS, classifyFolderForImport, describeWatchedFolders, FolderClassification } from './discovery';
import { registerWaviMediaPrivileges, registerWaviMediaProtocol } from './mediaProtocolRegister';
import { AssistantLinkRefRegistry, toAssistantSafeLink } from './assistantLinkRefs';
import {
  listProjectLinksAll, createProjectLinkFlow, revokeProjectLinkFlow, planReconciliation,
  buildDesktopEndpoint, toRendererAccountHandle, createLinkOpsCoordinator, normalizeCreateKey,
  type DesktopResponse, type ProjectLinkServiceDeps,
} from './projectLinkService';
import {
  listCollaboratorsAll, listActivityAll, inviteCollaboratorFlow, respondInviteFlow,
  revokeCollaboratorFlow, publishContributionFlow, respondContributionFlow,
  withdrawContributionFlow, ContributionOperationLedger, resolveInviteTargetFlow,
  listContributionsAll, isContributionStateFilter,
  type MultiplayerServiceDeps,
} from './multiplayerService';
import {
  MultiplayerRefRegistry, toSafeMembership, toSafeActivity, toSafeContribution,
  toSafeInviteTarget, MULTIPLAYER_FAILURE_MESSAGE, INVITE_TARGET_UNRESOLVED_MESSAGE,
} from './multiplayerRefs';
import type { AssistantLinkFailure } from './copilotTools/localTools';
import { isSafeRestorePath, validateArchiveEntries } from './restoreArchive';
import { buildRecipientHandoff, checkRecipientArchive, recipientPath, reserveRestoreDirectory, resolveRecipientFile, type RecipientFile } from './recipientHandoff';
import { planRestoreAdoption } from './restoreAdoption';
import { resolveApplication } from './adapters/index';
import { planCrossDawHandoff, buildFidelityReport } from './crossDaw';
import {
  planPortableHandoff, PACKAGE_DIR, SESSION_FILE, FIDELITY_FILE, README_FILE,
  type HandoffInput, type HandoffSourceMetadata, type VerifiedCopy,
} from './portablePackage';
import { materializeHandoff } from './portableMaterialize';
import { validateLaunchApplication } from './appLaunchGuard';
import { ALL_DAW_ADAPTERS } from './adapters';
import { isExecutableExtension } from './bridgeGuard';
import { createBrainService } from './brain/service';
import { createBrainRefresher } from './brain/liveRefresh';
import { isLatestBounceQuestion, isSharedMixQuestion } from './brain/assistantContext';
import { createLocalProvider } from './brain/localProvider';
import { setLlmProvider, getLlmProvider } from './brain/llmProvider';
import { resolveModelState } from './brain/modelLifecycle';
import { describeOutcome, type ActionOutcomeRecord } from './brain/agentActions';
import { planAgentAction, inferProposalFromRequest } from './brain/actionPlanner';
import { createProposalStore } from './brain/proposalStore';
import { executeConfirmedProposal } from './brain/actionExecution';
import { OWNER_AUTHORIZATION, type ProjectAuthorization } from './brain/actionAuthorization';
import { adoptionAllowsContribution } from './restoreAdoption';
import { buildProjectContext } from './copilot';
import { planLegacyMemoryMigration } from './brain/legacyMemoryMigration';

// Server-authoritative account DID (Privy) for the active session; scopes the
// Project Link cache. Set on any authenticated PL response, cleared on logout.
let currentAccountId: string | null = null;
let agentSelectedProjectId: string | null = null;

// P3-3b: session-scoped assistant link references. The model receives `plink_…`
// handles instead of canonical trackingIds/DIDs; cleared on logout/switch.
const assistantLinkRefs = new AssistantLinkRefRegistry();

// Multiplayer v1 (P3-4): session-scoped opaque membership/contribution refs and
// the retained-operation-key ledger for interrupted contribution publishes.
// Both die on logout / account switch — a key must never cross accounts.
const multiplayerRefs = new MultiplayerRefRegistry();
const contributionOps = new ContributionOperationLedger();

/** Normalize a service failure reason into the assistant-safe vocabulary. */
function mapLinkFailure(reason: string):
  'authentication_required' | 'account_unverified' | 'offline' | 'not_owned' | 'rejected'
  | 'not_found' | 'conflict' | 'retryable' | 'malformed_response' | 'stale_session' | 'create_outcome_unknown' {
  switch (reason) {
    case 'unauthorized': return 'authentication_required';
    case 'offline': return 'offline';
    case 'not-found': return 'not_found';
    case 'conflict': return 'conflict';
    case 'rejected': return 'rejected';
    case 'retryable': return 'retryable';
    case 'stale-session': return 'stale_session';
    case 'create-outcome-unknown': return 'create_outcome_unknown';
    default: return 'malformed_response';
  }
}

/**
 * Normalize a MULTIPLAYER failure into the assistant-safe vocabulary.
 *
 * Kept separate from mapLinkFailure because multiplayer has reasons Project
 * Links does not: `forbidden` (permission, not sign-in), `rate-limited`,
 * `invite-expired` / `invite-target-expired`, and the contribution-specific
 * ambiguity. Collapsing them would let the assistant say the wrong thing —
 * e.g. telling a non-owner to sign in again.
 */
function mapMpFailure(reason: string): AssistantLinkFailure {
  switch (reason) {
    case 'unauthorized': return 'authentication_required';
    case 'forbidden': return 'not_owned';
    case 'offline': return 'offline';
    case 'not-found': return 'not_found';
    case 'conflict': return 'conflict';
    case 'rejected': return 'rejected';
    case 'retryable': return 'retryable';
    case 'rate-limited': return 'rate_limited';
    case 'invite-expired':
    case 'invite-target-expired': return 'invite_target_expired';
    case 'contribution-outcome-unknown': return 'contribution_outcome_unknown';
    case 'stale-session': return 'stale_session';
    default: return 'malformed_response';
  }
}
// Sentry is loaded dynamically to avoid crash during module import
// (Sentry's normalize.js calls electron.app.getAppPath() on module load)
let SentryInstance: typeof import('@sentry/electron/main') | null = null;

async function initSentry() {
  try {
    if (process.env.SENTRY_DSN) {
      SentryInstance = await import('@sentry/electron/main');
      SentryInstance.init({ dsn: process.env.SENTRY_DSN });
    }
  } catch {
    // Sentry init failed - continue without error tracking
    SentryInstance = null;
  }
}

// Safe error capture helper
function captureException(err: any) {
  try {
    if (SentryInstance) {
      SentryInstance.captureException(err);
    }
  } catch {
    // Ignore Sentry errors
  }
}

// Main-process diagnostic log file - lazily initialized to avoid calling app.getPath()
// at module load time (app may not be ready yet during certain launch contexts)
let MAIN_LOG: string | null = null;
function getMainLogPath(): string {
  if (!MAIN_LOG) {
    MAIN_LOG = path.join(app.getPath('home'), '.wavi', 'main.log');
  }
  return MAIN_LOG;
}
// Log rotation: max 5MB per file, keep 1 backup
const MAX_LOG_SIZE = 5 * 1024 * 1024; // 5MB
function mainLog(msg: string) {
  try {
    const logPath = getMainLogPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });

    // Check log size and rotate if needed
    try {
      const stats = fs.statSync(logPath);
      if (stats.size > MAX_LOG_SIZE) {
        // Rotate: move current to backup, start fresh
        const backupPath = logPath + '.old';
        try { fs.renameSync(logPath, backupPath); } catch { /* ignore */ }
      }
    } catch { /* file doesn't exist yet */ }

    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

// Prevent any unhandled rejection or exception from crashing the main process
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err?.message ?? err);
  mainLog(`uncaughtException: ${err?.stack ?? err?.message ?? err}`);
  captureException(err);
});
process.on('unhandledRejection', (reason: any) => {
  console.error('[main] unhandledRejection:', reason);
  mainLog(`unhandledRejection: ${reason?.stack ?? reason?.message ?? reason}`);
  captureException(reason);
});

// These will be initialized inside app.whenReady()
let store: Store;
let mainWindow: BrowserWindow | null = null;
let watcherManager: WatcherManager | null = null;

// What the background passes below sent this run, so "What did Wavi notice?" can answer
// from the phone after the composer hint has faded. In memory only; cleared with their reset().
const insightLog = createInsightLog();
// Phone requests that need this computer, kept in memory for the composer to preview. Only the
// remote receiver adds; the window can list, take (which returns a preview action) and dismiss.
const phoneHandoff = createPhoneHandoff({
  project: id => {
    const row = getProjectById(id) as { project_name?: string } | undefined;
    return row ? { name: row.project_name ?? null } : null;
  },
  onChange: () => { try { mainWindow?.webContents.send('handoff:changed'); } catch { /* window closing */ } },
});
// Bounce Insight: after a new render settles, measure it in the background and
// send its headline numbers on the existing watcher channel. Nothing is sent when
// the file cannot be measured; the composer then keeps its plain "New bounce" hint.
// It shares the Mix Check worker pool as a background job: a producer's own check
// goes ahead of it in the queue, and it runs one file at a time so a check never
// waits behind more than the one measurement already running.
const bounceInsight = createBounceInsight({
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  size: async filePath => {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? stat.size : null;
    } catch { return null; }
  },
  // fileChecksum answers a random UUID on a read error, so an unreadable file never dedupes as another.
  checksum: filePath => fileChecksum(filePath).catch(() => null),
  versionIdFor: (projectId, filePath, checksum) => getBounceRevisionId(projectId, filePath, checksum),
  analyze: (filePath, options) => analyzeMixFileOffThread(filePath, options),
  // Lets the hint say how the bounce measures against the version compare_mix_versions would pick before it.
  projectFiles: projectId => getFilesByProject(projectId) as MixFileRow[],
  send: event => {
    // Logged even with the window closed: Studio measured it either way.
    insightLog.record(event);
    // A hint is on its way for this project, so the return digest holds off (returnDigest.ts).
    returnDigest.noteEvent(event);
    // A measured bounce is a moment to check the library against the project, in the background.
    sampleInsight.handle(event);
    // …and, when a collaborator's note is open on a version Studio published, to measure the note's stretch.
    void followupHint.bounceMeasured(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
// Stem Insight: once a stem export folder has been quiet for a few seconds, run Stem Check
// on it in the background and send the counts on the watcher channel. Same pool and same
// background priority as Bounce Insight, one folder at a time, so a producer's own check
// never waits behind more than the one measurement already running.
const stemInsight = createStemInsight({
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  project: projectId => {
    const row = getProjectById(projectId) as { project_name?: string; file_path?: string } | undefined;
    return row?.project_name ? { name: row.project_name, root: row.file_path ? path.dirname(row.file_path) : undefined } : null;
  },
  projectFiles: projectId => getFilesByProject(projectId) as MixFileRow[],
  analyze: (filePath, options) => analyzeMixFileOffThread(filePath, options),
  send: event => {
    // Logged even with the window closed: Studio measured it either way.
    insightLog.record(event);
    // A hint is on its way for this project, so the return digest holds off (returnDigest.ts).
    returnDigest.noteEvent(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
// Take Insight: while tracking, once a new take has stopped growing, measure it the way Take
// Review does and send a hint only when Take Review would flag it. Same pool, background
// priority and one-folder-at-a-time rule as Stem Insight; clean takes send nothing, and a
// source gets at most one hint a minute.
const takeInsight = createTakeInsight({
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  projectFiles: projectId => getFilesByProject(projectId) as MixFileRow[],
  analyze: (filePath, options) => analyzeMixFileOffThread(filePath, options),
  send: event => {
    // Logged even with the window closed: Studio measured it either way.
    insightLog.record(event);
    // A hint is on its way for this project, so the return digest holds off (returnDigest.ts).
    returnDigest.noteEvent(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
// Missing on save: once a saved project file settles, read it the way "Which plugins
// am I missing?" does and send the list on the watcher channel, only when the read
// shows evidence and the list changed since that file's last save. Inline on the main
// process: a typical Live Set parses in about 30 ms (see missingOnSave.ts).
const missingOnSave = createMissingOnSave({
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  size: async filePath => {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? stat.size : null;
    } catch { return null; }
  },
  manifest: async (projectId, filePath) => {
    // The watcher names the file; only read it if the index still has it as this project's file.
    const row = getProjectById(projectId) as { file_path?: string } | undefined;
    if (row?.file_path !== filePath) return { status: 'not_found', reason: 'The project moved or left the library.' };
    return agentManifest(projectId);
  },
  // The settled read already parsed the tempo and key; Sample Insight learns them from it.
  observe: (projectId, manifest) => sampleInsight.manifestRead(projectId, manifest),
  send: event => {
    // Logged even with the window closed: Studio measured it either way.
    insightLog.record(event);
    // A hint is on its way for this project, so the return digest holds off (returnDigest.ts).
    returnDigest.noteEvent(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
// Sample Insight: when a settled save shows a tempo or key Studio had not run for, or a new
// bounce was measured, rank the producer's own indexed library the way find_samples does and
// send a hint only when at least two samples fit. Read-only: nothing is downloaded, generated or
// moved. One run at a time, after a settle wait, at most once per project per ten minutes.
// The library read and ranking (about 115 ms at 20,000 rows) run on a worker thread with its own
// read-only connection; if that worker cannot start, the same ranking runs here as before.
// Interactive find_samples uses the same worker, ahead of any queued background ranking, and
// runs here instead when the worker cannot start or does not answer in time.
const sampleRankPool = createSampleRankPool({
  workerData: () => studioWorkerData(getDb()?.name, SAMPLE_LIBRARY_LIMIT),
  inline: (projectId, manifest) => ({ status: 'ranked', ...rankInsightSamples(manifest, projectId, getSampleLibraryFiles()) }),
  inlineFind: request => findSamplesInLibrary(request, getSampleLibraryFiles()),
  log: message => mainLog(message),
});
const sampleInsight = createSampleInsight({
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  manifest: async projectId => {
    // Same cap as Missing on save: a background read never parses a huge project on the main process.
    const row = getProjectById(projectId) as { file_path?: string } | undefined;
    if (!row?.file_path) return { status: 'not_found', reason: 'Project not found in this Studio library.' };
    try {
      const stat = await fs.promises.stat(row.file_path);
      if (!stat.isFile() || stat.size > MISSING_ON_SAVE_MAX_BYTES) return { status: 'unavailable', reason: 'The project file is too large to read in the background.' };
    } catch { return { status: 'not_found', reason: 'The project file is not on disk.' }; }
    return agentManifest(projectId);
  },
  library: () => getSampleLibraryFiles(),
  rank: (projectId, manifest, signal) => sampleRankPool.rank(projectId, manifest, { signal }),
  send: event => {
    // Logged even with the window closed: Studio ranked the library either way.
    insightLog.record(event);
    // A hint is on its way for this project, so the return digest holds off (returnDigest.ts).
    returnDigest.noteEvent(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
let syncAgent: SyncAgent | null = null;
// Background pickup of phone commands. Assigned at module scope below, next to the receiver.
let remotePoller: RemotePoller | null = null;
let tray: Tray | null = null;
let _trayRebuildTimer: ReturnType<typeof setTimeout> | null = null;

const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;

// Is this a QA-channel build? Determined from the package.json baked into
// THIS build (electron-builder.qa.json's extraMetadata.waviQaDefaults) —
// available synchronously, independent of any env var or app.whenReady()
// timing. This must NOT depend on WAVI_USER_DATA_DIR/WAVI_QA_OVERRIDE env
// vars: a real macOS-routed cold launch (double-click, or routing a
// wavi-qa:// callback to a non-running app) does not inherit terminal env
// vars, so relying on them here previously caused a QA build to silently
// fall through to the PRODUCTION userData directory and overwrite the real
// app's stored auth token. See incident note in deepLinkValidator.ts.
const isQaBuild = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return isQaBuildFromPackageJson(require('../package.json'));
  } catch {
    return false;
  }
})();

// ── Dev / QA / prod data isolation ───────────────────────────────────────────
// MUST happen before app.whenReady() — Electron resolves userData from appName
// at first access. Changing the name here routes each build to its own
// directory:
//   production: ~/Library/Application Support/wavio-studio
//   QA:         ~/Library/Application Support/wavio-studio-qa
//   dev:        ~/Library/Application Support/wavio-studio-dev
//
// This prevents QA/dev builds from ever writing into the production DB,
// watched folders, or auth token — and prevents prod from seeing test data —
// regardless of how the process was launched (terminal with env vars, or a
// real OS-routed cold launch with none).
if (isDev) {
  // app.name must be set before any call to app.getPath('userData').
  // electron-store reads userData during construction, so this runs first.
  app.setName(APP_NAMES.development);
} else if (isQaBuild) {
  app.setName(APP_NAMES.qa);
}

// ── QA user-data override ────────────────────────────────────────────────────
// Lets a packaged build run against a disposable userData directory for E2E
// testing without touching a real install's projects/auth/settings.
// Gated on BOTH env vars so a normal double-click launch (no inherited shell
// env) can never trigger this — it only fires when explicitly launched from a
// terminal with both vars set, e.g.:
//   WAVI_USER_DATA_DIR=/tmp/wavi-studio-beta-e2e WAVI_QA_OVERRIDE=1 \
//     "/path/to/Wavi Studio.app/Contents/MacOS/Wavi Studio"
if (process.env.WAVI_USER_DATA_DIR && (isDev || process.env.WAVI_QA_OVERRIDE === '1')) {
  app.setPath('userData', process.env.WAVI_USER_DATA_DIR);
}

// ── Last-resort production-data-isolation safety net ────────────────────────
// app.setName() above should already guarantee a non-production build never
// resolves to the production userData directory — but after the incident
// where that protection was missing for QA builds, this is a hard, fatal
// assertion as defense in depth: if a non-production build's resolved
// userData directory EVER equals the production directory, refuse to start
// rather than risk reading or writing real user data.
{
  const resolvedChannel: 'production' | 'qa' | 'development' = isDev ? 'development' : isQaBuild ? 'qa' : 'production';
  const productionUserDataDir = path.join(app.getPath('appData'), APP_NAMES.production);
  const isolationError = assertNotProductionUserDataDir({
    channel: resolvedChannel,
    resolvedUserDataDir: app.getPath('userData'),
    productionUserDataDir,
  });
  if (isolationError) {
    mainLog(isolationError);
    console.error(isolationError);
    dialog.showErrorBox('Wavi Studio — startup aborted', isolationError);
    app.quit();
    process.exit(1);
  }
}

// Rotate before Electron takes the profile lock or any service opens its data.
let archivedLegacyProfile = false;
let restartingForProfileArchive = false;
try {
  const archive = archiveRequestedProfile(app.getPath('userData'));
  if (archive === 'busy') process.exit(0);
  archivedLegacyProfile = archive === 'archived';
} catch {
  dialog.showErrorBox('Wavi Studio — startup aborted', 'The old Studio profile could not be archived. Studio did not open it. Check the profile folder permissions and try again.');
  process.exit(1);
}

// ── Single-instance lock ─────────────────────────────────────────────────────
// Without this, every launch (including the OS routing a wavi:// callback)
// can spawn a brand-new process instead of focusing the already-running one.
// That was a root cause of deep links silently going nowhere: macOS would
// hand the callback to a fresh, windowless instance whose 'open-url' handler
// fired before mainWindow existed, then that instance exited.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  // app.quit() schedules an async quit — it does NOT halt synchronous
  // execution. Without exiting immediately, this losing process's module
  // continues running: app.whenReady().then(...) below still gets
  // registered, and 'ready' can fire before quit() actually terminates the
  // process. That raced a second _initDatabaseAtPath() open against the
  // SAME db file as the real (lock-holding) instance, intermittently
  // causing pending migrations to silently lose to SQLITE_BUSY (swallowed
  // by the try/catch as "already exists") — observed as a recurring
  // "no such column: local_status" error. Exit synchronously, before any
  // further module code (including the whenReady registration) can run.
  app.quit();
  process.exit(0);
}

// ── Sanitized auth logging ───────────────────────────────────────────────────
// Never log ANY characters from a token/JWT/cookie/auth header — not even a
// short prefix. Only event names, the resolved channel, token type/length,
// and other non-reversible metadata may be logged.
function describeToken(token: string | null | undefined): { tokenType: string; tokenLength: number } | { tokenType: 'none' } {
  if (!token) return { tokenType: 'none' };
  return { tokenType: token.startsWith('wv_') ? 'desktop' : 'privy-jwt', tokenLength: token.length };
}
function authLog(event: string, fields: Record<string, unknown> = {}) {
  mainLog(`[auth] ${event} ${JSON.stringify({ channel: CHANNEL, ...fields })}`);
}

// ── Cold-launch deep link queuing ────────────────────────────────────────────
// On macOS, 'open-url' can fire before app.whenReady() resolves and before
// mainWindow exists (cold launch via custom protocol). Previously the handler
// just did `mainWindow?.webContents.send(...)`, which silently no-ops with no
// window — the callback was dropped. Now we queue it and drain exactly once
// after DB + window + IPC are all ready.
let pendingDeepLinkUrl: string | null = null;
let appFullyReady = false;
const processedDeepLinkUrls = new Set<string>(); // replay guard

function queueOrHandleDeepLink(url: string) {
  // Route project deep links directly — they don't need the auth queue.
  // Supports both wavi://open-project/:token and wavi://open-project?share=:token
  if (url.includes('://open-project')) {
    queueOrHandleOpenProject(url);
    return;
  }
  authLog('deep-link-received', { appFullyReady });
  if (!appFullyReady) {
    pendingDeepLinkUrl = url;
    return;
  }
  void handleDeepLink(url);
}

// Cold launch on macOS via custom protocol.
app.on('open-url', (event, url) => {
  event.preventDefault();
  queueOrHandleDeepLink(url);
});

// Windows/Linux cold launch passes the URL as an argv entry.
const argvOpenProject = process.argv.find(arg => arg.startsWith(`${PROTOCOL_SCHEME}://open-project`));
const argvDeepLink = process.argv.find((arg) => arg.includes('://auth/callback') || arg.includes('://auth?'));
if (argvDeepLink) {
  pendingDeepLinkUrl = argvDeepLink;
}

function createWindow() {
  studioBounds = null;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#000000',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Preload runs in a restricted sandbox where require('../package.json')
      // does not reliably resolve the same way it does in the main process
      // (this previously caused preload to silently compute channel=
      // "production" even when main correctly resolved "qa" — see git
      // history). Pass main's already-correct values explicitly instead of
      // having preload re-derive them independently.
      additionalArguments: [`--wavi-channel=${CHANNEL}`, `--wavi-api-base=${API_BASE}`],
    },
    icon: path.join(__dirname, '../public/icon.png'),
  });

  // Content Security Policy for security — production only.
  // In dev, Vite needs ws:// for HMR and 'unsafe-eval' for module loading, so we skip CSP.
  if (!isDev) {
    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          // http://127.0.0.1:47821 = local bridge server (health checks from renderer)
          'Content-Security-Policy': ["default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://wavi.stream https://*.supabase.co wss://*.supabase.co http://127.0.0.1:47821; img-src 'self' data: https:; media-src 'self' https: blob: wavi-media:; font-src 'self' data:;"]
        }
      });
    });
  }

  // Debug: write renderer logs to file for diagnostics
  const logFile = path.join(app.getPath('userData'), 'renderer.log');
  try { fs.writeFileSync(logFile, `--- Wavi Studio launched ${new Date().toISOString()} ---\n`); } catch {}
  const appendLog = (msg: string) => { try { fs.appendFileSync(logFile, msg + '\n'); } catch {} };
  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const tag = ['LOG', 'WARN', 'ERR'][level] ?? 'LOG';
    appendLog(`[renderer:${tag}] ${message} (${sourceId}:${line})`);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    appendLog(`[renderer] CRASHED: ${details.reason} code=${details.exitCode}`);
    mainLog(`render-process-gone: ${details.reason} code=${details.exitCode}`);
  });
  mainWindow.webContents.on('unresponsive', () => {
    appendLog('[renderer] UNRESPONSIVE');
    mainLog('renderer unresponsive');
  });
  mainWindow.webContents.on('did-start-loading', () => appendLog('[renderer] did-start-loading'));
  mainWindow.webContents.on('did-finish-load', () => appendLog('[renderer] did-finish-load'));
  mainWindow.webContents.on('dom-ready', () => appendLog('[renderer] dom-ready'));

  const loadRenderer = (attempt = 0) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (isDev) {
      mainWindow.loadURL('http://localhost:5173').catch((e) => {
        appendLog(`[renderer] loadURL error: ${e?.message ?? e}`);
      });
    } else {
      mainWindow.loadFile(path.join(__dirname, '../dist/index.html')).catch((e) => {
        appendLog(`[renderer] loadFile error: ${e?.message ?? e}`);
      });
    }
  };

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    appendLog(`[renderer] FAIL LOAD: ${code} ${desc} url=${url} mainFrame=${isMainFrame}`);
    // -3 = ABORTED (benign, navigation superseded). Retry real failures on the main frame.
    if (isMainFrame && code !== -3) {
      setTimeout(() => loadRenderer(), 1000);
    }
  });

  // Show the window explicitly once content is ready (defensive against blank windows)
  mainWindow.once('ready-to-show', () => {
    appendLog('[renderer] ready-to-show');
    mainWindow?.show();
  });

  loadRenderer();
  if (isDev && process.env.WAVI_DEVTOOLS === '1') {
    setTimeout(() => { try { mainWindow?.webContents.openDevTools(); } catch {} }, 1500);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    agentSelectedProjectId = null;
    // A new window shows its project afresh; that counts as a return only if no digest was shown yet.
    void returnDigest.shown(null);
  });
}

// Fix recurring "Network service crashed, restarting service" on macOS.
// Must be called before app.whenReady() but after Electron has initialized internals.
// We wrap in a try-catch in case app is not ready yet.
try {
  app.commandLine.appendSwitch('disable-features', 'NetworkServiceSandbox');
  if (process.env.WAVI_NO_SANDBOX === '1') {
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  }
  if (process.env.WAVI_DEBUG_PORT) {
    app.commandLine.appendSwitch('remote-debugging-port', process.env.WAVI_DEBUG_PORT);
  }
} catch {
  // commandLine may not be available in all contexts - continue without
}

// wavi-media:// must be declared privileged before the app becomes ready.
// (Module scope executes before app.whenReady() resolves.) The request handler
// itself is installed after the DB is initialized, inside whenReady below.
registerWaviMediaPrivileges();

app.whenReady().then(async () => {
  mainLog('--- main process started ---');
  logApiEnvironment();

  // Initialize store now that app is ready
  store = new Store();

  // Register this build's channel-specific deep-link protocol scheme.
  // production -> wavi://, qa -> wavi-qa://, development -> wavi-dev://.
  // Each channel is a distinct macOS bundle id (see config.ts BUNDLE_ID), so
  // registering only PROTOCOL_SCHEME here means a QA build never claims the
  // production wavi:// scheme and vice versa.
  if (!app.isDefaultProtocolClient(PROTOCOL_SCHEME)) {
    app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
  }
  authLog('protocol-registered', { scheme: PROTOCOL_SCHEME, bundleId: BUNDLE_ID });

  // Initialize Sentry error tracking (async to avoid blocking)
  initSentry().catch(() => {});

  // E2E isolation mode
  if (process.env.WAVI_E2E === '1') {
    console.warn('[E2E] Isolated test mode: DB=wavio-studio-e2e.db, watching only E2E folder');
  }

  // Authenticated staging smoke (dev-only). Requires BOTH the explicit opt-in
  // AND a non-production API base, so it can never touch production. Waits for
  // the operator's Privy sign-in, then exercises the REAL adapter flows with
  // the REAL token and writes a redacted evidence file.
  if (process.env.WAVI_SMOKE === '1') {
    if (!IS_DEV_API) {
      console.error('[smoke] REFUSING to run: API base is production. Set WAVI_API_BASE_URL to staging.');
    } else {
      void startStagingSmoke();
    }
  }

  // Step 1-3: Initialize DB + run all schema migrations synchronously.
  // better-sqlite3 is fast (<100ms on existing DBs) so we do this before showing
  // the window — that way any IPC calls the renderer fires at mount time are safe.
  mainLog('Initializing database...');
  const t0 = Date.now();
  const db = initDatabase({ dbName: process.env.WAVI_E2E === '1' ? 'wavio-studio-e2e.db' : 'wavio-studio.db' });
  mainLog(`Database initialized in ${Date.now() - t0}ms`);

  // Fold the legacy electron-store memory blob into project_facts, so there is
  // exactly one persistent memory from here on. Idempotent and non-fatal: the
  // original blob is left untouched as a rollback path.
  migrateLegacyMemoryOnce();

  // Install the optional local model if one is configured. NullProvider stays
  // in place otherwise — Wavi answers from Project Brain either way.
  try {
    const st = refreshLocalProvider();
    if (st.enabled) mainLog(`[brain] local model configured: ${st.displayName}`);
  } catch (e: any) {
    mainLog(`[brain] local model not installed: ${e?.message}`);
  }

  // Secure local bounce playback (wavi-media://asset/{projectId}/{assetId}).
  // Authorization source is the local files table; approved roots are the
  // user's watched folders. Works in dev and packaged builds.
  const readMediaBuffer = registerWaviMediaProtocol({
    db,
    getApprovedRoots: () => (store.get('watchedFolders', []) as string[]),
    log: (event, data) => authLog(event, data),
  });
  ipcMain.handle('media:readBuffer', (event, mediaUrl: unknown) => {
    const contents = mainWindow?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) return null;
    return readMediaBuffer(mediaUrl);
  });

  // Step 4: Initialize watcher manager with safe IPC sender
  watcherManager = new WatcherManager(db, (event) => {
    // Keep Project Brain current. Marking is cheap and coalesced, so it is
    // safe on every event; the recompute happens once per debounce window.
    // Wrapped because memory refresh is strictly secondary to indexing and
    // must never break the watcher's own notification path.
    try { brainRefresher.markDirty((event as any)?.projectId ?? null); } catch { /* non-fatal */ }
    // Background measurement of a new render; never blocks or breaks the notification below.
    void bounceInsight.handle(event);
    // Tells a bounce written now from one a folder scan found, for the follow-up hint.
    followupHint.watcherEvent(event);
    // Stem exports settle as a folder, then get one background Stem Check; same rule.
    stemInsight.handle(event);
    // New takes settle (stop growing), then get one background measurement; same rule.
    takeInsight.handle(event);
    // Background read of a saved project for missing plugins and files; same rule.
    void missingOnSave.handle(event);
    // A bounce or a save with missing items raises a composer hint; the return digest holds off after one.
    returnDigest.noteEvent(event);

    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send('watcher:event', event);
      } catch (e) {
        // Window may be closing, ignore
      }
    }
  });

  // Init sync agent with safe IPC sender
  syncAgent = new SyncAgent(db, (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send('sync:progress', progress);
      } catch (e) {
        // Window may be closing, ignore
      }
    }
    // Throttle tray rebuilds — at most once per 3s to avoid SIGABRT from rapid native menu recreation
    if (!_trayRebuildTimer) {
      _trayRebuildTimer = setTimeout(() => {
        _trayRebuildTimer = null;
        rebuildTrayMenu();
      }, 3000);
    }
  }, () => net.isOnline());

  // Sync autoStart store value with actual macOS login item state
  const loginSettings = app.getLoginItemSettings();
  store.set('autoStart', loginSettings.openAtLogin);

  // Restore auth token from encrypted store so sync agent can operate immediately
  const storedToken = store.get('authToken', null) as string | null;
  if (storedToken) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        const token = safeStorage.decryptString(Buffer.from(storedToken, 'base64'));
        syncAgent.setAuthToken(token);
      } else {
        // In dev without encryption, still allow token
        syncAgent.setAuthToken(storedToken);
      }
    } catch (e) {
      console.error('[main] Token restore failed:', e);
      // Token corrupt — user will re-auth
    }
  }
  // Pick up phone commands while paired. Asleep, the network is gone, so pause and check once on wake.
  remotePoller?.refresh();
  powerMonitor.on('suspend', () => remotePoller?.suspend());
  powerMonitor.on('resume', () => remotePoller?.resume());

  // Step 4 (cont): Start services — all folder scanning deferred below
  const storedMaxConcurrent = store.get('maxConcurrent', 2) as number;
  syncAgent.setMaxConcurrent(storedMaxConcurrent);
  // D2: restore a persisted user pause BEFORE start() so no upload slips
  // through between startup and the pause taking effect. Applies only the
  // user pause — auth/limit pauses are re-derived from live state.
  if (store.get('syncPausedByUser', false)) {
    syncAgent.pauseUser();
    mainLog('[sync] restored user pause from settings');
  }
  syncAgent.start();
  // Phase H: Copilot project tools — deps injected here to avoid circular
  // imports; every invocation is audit-logged to activity_log.
  {
    const { buildProjectTools } = require('./copilotTools');
    const { registerProjectTools } = require('./agentLoop');
    const dbMod = require('./db');
    registerProjectTools(buildProjectTools({
      // Project Brain read surface. Safe to reference here: this block runs
      // inside app.whenReady(), after module evaluation, so the module-level
      // `brain` const is already initialised (no temporal dead zone).
      brain: {
        search: (q: string, limit?: number) => brain.search(q, limit) as any,
        findFiles: (q: string, limit?: number) => brain.findFiles(q, limit) as any,
        recentActivity: (range: string, limit?: number) => brain.recentActivity(range, limit) as any,
        recentProjects: (range: string, limit?: number) => brain.recentProjects(range, limit) as any,
        projectMemory: (projectId: string) => brain.projectMemory(projectId) as any,
        changedSince: (projectId: string, versionId: string) => brain.changedSince(projectId, versionId) as any,
        recallMemory: (opts: { projectId?: string | null; scope?: 'global' | 'project' | 'both' }) => brain.recallMemory(opts) as any,
      },
      isAuthenticated: () => !!getDecryptedToken(),
      logAudit: (entry: { tool: string; params: Record<string, unknown>; outcome: string }) => {
        try {
          logActivity({
            id: crypto.randomUUID(), type: 'copilot_tool',
            message: `Copilot tool ${entry.tool}: ${entry.outcome}`,
            metadata: { tool: entry.tool, params: entry.params, outcome: entry.outcome },
          });
        } catch { /* audit must never break the tool */ }
      },
      searchFiles: (q: string, limit: number) => dbMod.searchFiles(q, limit) as any[],
      // Routed through the same guard as the IPC: this dependency is reachable
      // from an assistant tool, so an unvalidated openPath here would be a
      // model-authored launch.
      openPath: (p: string) => {
        const v = validateSafePath(p, { requireFile: true, requireIndexed: true });
        if (!v.ok || !isOpenableByType(v.resolved)) {
          console.warn('[copilot openPath] refused:', v.ok ? 'executable file type' : v.error);
          return;
        }
        void shell.openPath(v.resolved);
      },
      fileExists: (p: string) => fs.existsSync(p),
      getSyncStatus: () => syncAgent?.getStatus() ?? 'idle',
      getQueueCounts: () => dbMod.getSyncQueueCounts(),
      prioritizeProject: (projectId: string, force?: boolean) => {
        // Same contract as the sync:prioritizeProject IPC handler: large
        // failed-retry batches need explicit confirmation before running.
        if (!syncAgent) return { needsConfirmation: false as const, bumped: 0, requeued: 0, blockedPermanent: 0, skippedMissing: 0 };
        if (!force) {
          const { retryable } = classifyFailedRowsForProject(projectId);
          if (retryable.length > RETRY_CONFIRM_THRESHOLD) return { needsConfirmation: true as const, retryCount: retryable.length };
        }
        return { needsConfirmation: false as const, ...syncAgent.prioritizeProject(projectId) };
      },
      publishVersion: async (localProjectId: string) => (await doPublishVersion({ localProjectId })) as any,
      // P3-3 deterministic inspection deps. All read-only or main-process-resolved;
      // reveal is confirmation-gated in the envelope. The full filesystem path is
      // resolved and used ONLY here — never returned to the tool or the model.
      revealFileById: (projectId: string, fileId: string) => {
        try {
          const rows = getFilesByProject(projectId) as any[];
          const row = rows.find((f) => f.id === fileId);
          if (!row?.file_path) return { revealed: false, notFound: true };
          if (!fs.existsSync(row.file_path)) return { revealed: false, missingOnDisk: true };
          shell.showItemInFolder(row.file_path);
          return { revealed: true };
        } catch { return { revealed: false }; }
      },
      openFileById: (projectId: string, fileId: string) => {
        try {
          const rows = getFilesByProject(projectId) as any[];
          const row = rows.find((f) => f.id === fileId);
          if (!row?.file_path) return { opened: false, notFound: true };
          if (!fs.existsSync(row.file_path)) return { opened: false, missingOnDisk: true };
          void shell.openPath(row.file_path);
          return { opened: true };
        } catch { return { opened: false }; }
      },
      getVersions: (projectId: string) => dbMod.getVersionsByProject(projectId) as any[],
      getCapabilities: (dawType: string | null, filePath: string | null) => {
        try {
          const adapter = getAdapterForProject(dawType, filePath);
          const caps = adapter.capabilities();
          const notes: string[] = [];
          if (caps.crossDawReconstruct === false) notes.push('Cross-DAW reconstruction is not supported.');
          if (caps.scanPlugins === false) notes.push('Plugin scanning is not available.');
          return {
            dawType: adapter.displayName ?? dawType ?? 'unknown',
            canRestore: !!caps.restore,
            canOpen: !!caps.sameDawOpen,
            notes,
          };
        } catch { return null; }
      },
      classifyErrors: (projectId: string) => classifyFailedRowsForProject(projectId),
      // P3-3b: assistant Project Link surface. Calls the SAME authoritative
      // functions the IPC handlers use (one execution path); projects results
      // into assistant-safe shapes (no DID, no token, no URL, no paths) and
      // mints session-scoped refs so the model never handles canonical ids.
      projectLinks: {
        listProjectLinksSafe: async (o: { projectId: string; versionId?: string }) => {
          const token = getDecryptedToken();
          if (!token) return { kind: 'failure' as const, reason: 'authentication_required' as const };
          const filter = { projectId: o.projectId, ...(o.versionId ? { versionId: o.versionId } : {}) };
          const { stale, value: res } = await plCoordinator.runReconcile(
            JSON.stringify({ p: filter.projectId, v: o.versionId ?? null }),
            () => listProjectLinksAll(plServiceDeps(token), filter),
          );
          if (stale) return { kind: 'failure' as const, reason: 'stale_session' as const };
          if (res.kind === 'failure') return { kind: 'failure' as const, reason: mapLinkFailure(res.reason) };
          captureAccountId(res.accountId, token);
          const dbm = require('./db');
          // Persist authoritative truth exactly as the IPC path does.
          const cachedAll = (dbm.getLinks() as any[]).map((r) => ({
            tracking_id: r.tracking_id, account_id: r.account_id ?? null, revoked_at: r.revoked_at ?? null,
            project_id: r.project_id ?? null, version_id: r.version_id ?? null,
          }));
          const ops = planReconciliation(res.accountId, res.records, cachedAll, res.pageComplete, filter);
          let flagged = 0;
          const needsRecon = new Set<string>();
          for (const op of ops) {
            if (op.op === 'apply') {
              dbm.applyAuthoritativeLink({
                tracking_id: op.item.trackingId, account_id: op.item.ownerAccountId,
                project_version_id: op.item.projectVersionId, revoked: op.item.status === 'revoked',
                expires_at: op.item.expiresAt,
              });
            } else { flagged++; needsRecon.add(op.tracking_id); }
          }
          const confirmed = new Set(res.records.map((x) => x.trackingId));
          const rows = (dbm.getLinksForAccount(res.accountId) as any[])
            .filter((row) => row.project_id === o.projectId && (!o.versionId || row.version_id === o.versionId));
          const links = rows.map((row) => {
            const ref = assistantLinkRefs.mint({
              trackingId: row.tracking_id, accountId: res.accountId,
              projectId: row.project_id ?? null, epoch: plCoordinator.generation(),
            });
            const recon = needsRecon.has(row.tracking_id) ? 'reconciliation-needed'
              : confirmed.has(row.tracking_id) ? 'server-confirmed' : 'cached';
            return toAssistantSafeLink(ref, row, recon as any);
          });
          return { kind: 'ok' as const, links, pageComplete: res.pageComplete, reconciliationNeeded: flagged };
        },

        createProjectLinkSafe: async (o: { projectId: string; collaboratorMode: 'view' | 'comment'; allowDownload: boolean; expiresAt: string | null }) => {
          const project = getProjectById(o.projectId) as any;
          const cloudProjectId = project?.cloud_id ?? o.projectId;
          const r = await projectLinksCreateAuthoritative({
            projectId: cloudProjectId, allowDownload: o.allowDownload,
            expiresAt: o.expiresAt, collaboratorMode: o.collaboratorMode,
          });
          if (!r.ok) return { kind: 'failure' as const, reason: mapLinkFailure(r.reason) };
          const row = require('./db').getLinkByTrackingId(r.trackingId) ?? {
            project_id: o.projectId, version_id: null,
            allow_download: o.allowDownload ? 1 : 0, collaborator_mode: o.collaboratorMode,
            created_at: new Date().toISOString(), expires_at: o.expiresAt, revoked_at: null,
          };
          const ref = assistantLinkRefs.mint({
            trackingId: r.trackingId, accountId: r.accountId,
            projectId: row.project_id ?? o.projectId, epoch: plCoordinator.generation(),
          });
          return { kind: 'created' as const, link: toAssistantSafeLink(ref, row, 'server-confirmed') };
        },

        revokeProjectLinkSafe: async (o: { ref: string; projectId: string }) => {
          // Resolve the assistant ref under the CURRENT account/epoch, pinned to
          // the active project. Any mismatch fails closed with NO server call.
          const resolved = assistantLinkRefs.resolve(o.ref, {
            accountId: currentAccountId, epoch: plCoordinator.generation(), projectId: o.projectId,
          });
          if (!resolved.ok) {
            return {
              kind: 'failure' as const,
              reason: resolved.reason === 'stale-session' ? ('stale_session' as const)
                : resolved.reason === 'account-mismatch' ? ('not_owned' as const)
                : resolved.reason === 'project-mismatch' ? ('stale_project' as const)
                : ('malformed_reference' as const),
            };
          }
          // Local account-scoped ownership check before any mutation.
          const row = require('./db').getLinkByTrackingId(resolved.binding.trackingId);
          if (!row || row.account_id !== currentAccountId) return { kind: 'failure' as const, reason: 'not_owned' as const };
          const r = await projectLinksRevokeAuthoritative(resolved.binding.trackingId);
          if (!r.ok) return { kind: 'failure' as const, reason: mapLinkFailure(r.reason) };
          return { kind: 'revoked' as const, ref: o.ref, alreadyRevoked: r.alreadyRevoked };
        },
      },

      // ── Multiplayer v1 assistant surface (P3-4) ─────────────────────────
      // Shares the SAME authoritative flows as the IPC handlers. Every value
      // the model can see is projected here; DIDs, `invt_…` capabilities and
      // canonical server ids never cross this boundary.
      multiplayer: {
        resolveInviteTargetSafe: async (o: { projectId: string; identifier: string }) => {
          const token = getDecryptedToken();
          if (!token) return { kind: 'failure' as const, reason: 'authentication_required' as const };
          const epochAtStart = plCoordinator.generation();
          const res = await resolveInviteTargetFlow(mpDeps(token), o);
          if (res.kind === 'failure') return { kind: 'failure' as const, reason: mapMpFailure(res.reason) };
          if (plCoordinator.generation() !== epochAtStart) return { kind: 'failure' as const, reason: 'stale_session' as const };
          captureAccountId(res.accountId, token);
          if (res.kind === 'unresolved') return { kind: 'unresolved' as const };
          const ref = multiplayerRefs.mint({
            kind: 'invite', serverId: res.inviteTarget, accountId: res.accountId,
            projectId: o.projectId, epoch: plCoordinator.generation(), expiresAtMs: res.expiresAtMs,
          });
          // Only the opaque ref + a display name. No handle, email, or DID.
          return { kind: 'resolved' as const, target: { ref, displayName: res.display.displayName } };
        },

        inviteCollaboratorSafe: async (o: {
          projectId: string; targetRef: string; role: 'view' | 'comment'; canContribute: boolean;
        }) => {
          const token = getDecryptedToken();
          if (!token) return { kind: 'failure' as const, reason: 'authentication_required' as const };
          const resolved = multiplayerRefs.resolve(o.targetRef, {
            kind: 'invite', accountId: currentAccountId, epoch: plCoordinator.generation(), projectId: o.projectId,
          });
          if (!resolved.ok) {
            return {
              kind: 'failure' as const,
              reason: resolved.reason === 'stale-session' ? ('stale_session' as const)
                : resolved.reason === 'account-mismatch' ? ('not_owned' as const)
                : resolved.reason === 'project-mismatch' ? ('stale_project' as const)
                : ('malformed_reference' as const),
            };
          }
          const res = await inviteCollaboratorFlow(mpDeps(token), {
            projectId: o.projectId, inviteTarget: resolved.binding.serverId,
            role: o.role, canContribute: o.canContribute,
          });
          if (res.kind === 'failure') return { kind: 'failure' as const, reason: mapMpFailure(res.reason) };
          multiplayerRefs.forget(o.targetRef);
          captureAccountId(res.accountId, token);
          return {
            kind: 'ok' as const,
            displayName: res.membership.actor.displayName,
            role: res.membership.role === 'owner' ? ('view' as const) : res.membership.role,
            canContribute: res.membership.canContribute,
            alreadyInvited: res.alreadyInvited,
          };
        },

        listActivitySafe: async (o: { projectId: string; limit?: number }) => {
          const token = getDecryptedToken();
          if (!token) return { kind: 'failure' as const, reason: 'authentication_required' as const };
          const epochAtStart = plCoordinator.generation();
          const res = await listActivityAll(mpDeps(token), o);
          if (res.kind === 'failure') return { kind: 'failure' as const, reason: mapMpFailure(res.reason) };
          if (plCoordinator.generation() !== epochAtStart) return { kind: 'failure' as const, reason: 'stale_session' as const };
          captureAccountId(res.accountId, token);
          return {
            kind: 'ok' as const,
            // Closed enum + display-only actor; subject ids are dropped entirely.
            events: res.records.map((e) => ({
              type: e.type, displayName: e.actor.displayName, occurredAt: e.occurredAt,
            })),
            pageComplete: res.pageComplete,
            skippedUnknownEvents: res.droppedUnknown,
          };
        },

        publishChildVersionSafe: async (o: { projectId: string; contributorNote: string | null }) => {
          const r = await publishContributionAuthoritative({
            localProjectId: o.projectId, contributorNote: o.contributorNote,
          });
          if (!r.ok) return { kind: 'failure' as const, reason: mapMpFailure(r.reason) };
          return {
            kind: 'ok' as const,
            state: r.state,
            alreadySubmitted: r.alreadySubmitted,
          };
        },
      },
    }));
  }
  initCopilot(store, async (question, projectId) => {
    if (!isSharedMixQuestion(question) && !isLatestBounceQuestion(question)) return null;
    return (await answerBrainQuestion({ question, projectId })).text;
  }, executeStudioAction, () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('agent:focus');
  }, () => agentSelectedProjectId);
  registerAbletonHandlers();
  startBridgeServer(executeStudioAction, () => getDecryptedToken()
    ? (getProjects() as Array<{ id: string; project_name: string }>)
      .map(project => ({ id: project.id, name: project.project_name }))
    : [], abletonNoteSeek.isConnected, () => agentSelectedProjectId);

  // Steps 6-7: Create window after DB + services are ready — eliminates IPC race
  // where renderer fires projects:getAll before initDatabase() completed.
  createTray();
  createWindow();
  if (archivedLegacyProfile && mainWindow) {
    void dialog.showMessageBox(mainWindow, {
      type: 'info',
      message: 'Your old Studio profile was archived.',
      detail: 'Your previous Studio data was kept in a timestamped archive. Sign in to continue with a clean profile.',
    });
  }
  // Notify renderer once the page finishes loading (DB is already initialized above)
  mainWindow?.webContents.once('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('main:ready');
    }
    // DB, secure storage, IPC handlers, and the window all exist now — safe to
    // drain any deep link captured during cold launch, exactly once.
    appFullyReady = true;
    if (argvOpenProject) queueOrHandleOpenProject(argvOpenProject);
    if (pendingDeepLinkUrl) {
      const url = pendingDeepLinkUrl;
      pendingDeepLinkUrl = null;
      authLog('deep-link-drained-from-queue');
      void handleDeepLink(url);
    }
  });

  // MuseHub SDK — initialize if launched from MuseHub
  if (initMuseSdk()) {
    startMuseHubSession(store).then((result) => {
      if (result) {
        mainWindow?.webContents.send('musehub:session', result);
      } else {
        mainWindow?.webContents.send('musehub:error', 'Failed to start MuseHub session. Please log in to MuseHub, then reopen Wavi.');
      }
    }).catch((err) => {
      console.error('[main] MuseHub session error:', err);
    });
  }

  // Defer folder watching + scanning so the window opens without blocking on APFS disk I/O
  setTimeout(() => {
    if (!watcherManager || restartingForProfileArchive) return;
    // E2E isolation: override watched folders so tests don't touch the user's real library
    if (process.env.WAVI_E2E === '1') {
      const e2eFolder = process.env.WAVI_E2E_FOLDER ?? '/tmp/wavi-e2e';
      watcherManager!.addFolder(e2eFolder);
      return;
    }

    // Restore watched folders from store
    const folders = store.get('watchedFolders', []) as string[];
    for (const folder of folders) {
      watcherManager!.addFolder(folder);
    }

    // Auto-discover specific DAW project subfolders on first launch.
    // NOTE: ~/Music, ~/Desktop, ~/Downloads are NOT added as root watch paths —
    // scanning those entire trees on machines with large libraries causes OOM → SIGKILL.
    if (!shouldSkipAutoDiscovery(app.getPath('userData')) && !store.get('didAutoDiscover', false)) {
      store.set('didAutoDiscover', true);
      const discovered = discoverDawFolders();
      for (const folder of discovered) {
        const current = store.get('watchedFolders', []) as string[];
        if (!current.includes(folder)) {
          current.push(folder);
          store.set('watchedFolders', current);
          watcherManager!.addFolder(folder);
        }
      }
    }
  }, 3000); // 3 s delay — window is fully rendered before any disk scanning begins

  // Auto-updater disabled until latest-mac.yml is published in GitHub Releases
  // (enabling it without the yml causes an unhandled rejection that crashes the app)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Gracefully close watchers BEFORE Node/Electron tears down — prevents
// fsevents native module SIGABRT on mutex cleanup race.
app.on('before-quit', async (e) => {
  remotePoller?.quit();
  void sampleRankPool.close();
  if (watcherManager) {
    e.preventDefault();
    unregisterCopilot();
    finalizeMuseSdk();
    stopBridgeServer();
    syncAgent?.stop();
    await watcherManager.stopAll();
    watcherManager = null as any;
    app.quit();          // re-enter quit now that watchers are closed
  }
});

app.on('window-all-closed', async () => {
  if (process.platform !== 'darwin') {
    try {
      syncAgent?.stop();
      await watcherManager?.stopAll();
    } catch (e) {
      console.error('[main] Error during shutdown:', e);
    }
    app.quit();
  }
});

function createTray() {
  const iconPath = path.join(__dirname, '../public/icon.png');
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Wavi Studio');
  rebuildTrayMenu();
  tray.on('double-click', () => {
    if (!mainWindow) createWindow();
    else { mainWindow.show(); mainWindow.focus(); }
  });
}

function rebuildTrayMenu() {
  if (!tray) return;
  const status = syncAgent?.getStatus() ?? 'idle';
  const statusLabel = status === 'idle' ? 'Idle'
    : status === 'paused:auth' ? 'Paused (sign in required)'
    : status === 'paused:limit' ? 'Paused (plan limit)'
    : status.startsWith('uploading') ? `Syncing…`
    : status;

  const menu = Menu.buildFromTemplate([
    { label: 'Wavi Studio', enabled: false },
    { type: 'separator' },
    { label: `Sync: ${statusLabel}`, enabled: false },
    {
      label: 'Sync now',
      click: () => { syncAgent?.retryFailed(); mainWindow?.webContents.send('tray:sync-now'); },
    },
    { type: 'separator' },
    {
      label: 'Wavi Copilot  ⌘⇧W',
      click: () => toggleOverlay(),
    },
    { type: 'separator' },
    {
      label: 'Open Wavi Studio',
      click: () => {
        if (!mainWindow) createWindow();
        else { mainWindow.show(); mainWindow.focus(); }
      },
    },
    {
      label: 'Open Vault',
      click: () => shell.openExternal('https://wavi.stream/vault'),
    },
    {
      label: 'Upgrade Plan',
      click: () => shell.openExternal('https://wavi.stream/pricing'),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: async () => {
        syncAgent?.stop();
        await watcherManager?.stopAll();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

// Windows/Linux: second-instance fires with argv containing the URL. This also
// fires on macOS/Windows/Linux when a second launch attempt is blocked by the
// single-instance lock (e.g. the OS spawning a new process to deliver a
// wavi:// callback) — argv from that blocked second launch arrives here, and
// we route it into the one real running instance instead of losing it.
//
// Bug fixed: this previously only matched auth-callback URLs, so an
// open-project (wavi://open-project?share=...) link arriving via a blocked
// second launch was silently dropped — the token was in argv but never
// looked at. Now matches any wavi:// URL and lets queueOrHandleDeepLink's
// own routing (open-project vs auth) decide what to do with it.
app.on('second-instance', (_event, argv) => {
  const url = argv.find((arg) => arg.includes('://auth/callback') || arg.includes('://auth?') || arg.includes('://open-project'));
  if (url) queueOrHandleDeepLink(url);
  // Restore/focus the existing window so the user sees auth/restore progress.
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }
});

// Exchange a short-lived Privy JWT for a persistent wv_ desktop token.
// Returns the wv_ token on success, null on failure.
async function exchangePrivyJwt(privyJwt: string): Promise<string | null> {
  authLog('token-exchange-start');
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/desktop/index`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${privyJwt}`,
          'X-Desktop-Action': 'create-desktop-token',
        },
        body: JSON.stringify({ deviceLabel: `Wavi Studio — ${require('os').hostname()}` }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      authLog('token-exchange-failed', { httpStatus: res.status });
      return null;
    }
    const data: { token?: string; expiresAt?: string } = await res.json();
    if (!data?.token?.startsWith('wv_')) {
      authLog('token-exchange-failed', { reason: 'unexpected-response-shape' });
      return null;
    }
    authLog('token-exchange-success', describeToken(data.token));
    return data.token;
  } catch (e: any) {
    authLog('token-exchange-error', { message: e?.message ?? String(e) });
    captureException(e);
    return null;
  }
}

async function handleDeepLink(url: string) {
  if (restartingForProfileArchive) return;
  try {
    // Explicit allowlist + path/credential validation, shared with unit tests
    // (see electron/deepLinkValidator.ts). This build only ever accepts its
    // own channel's scheme — a QA build receiving a production wavi://
    // callback (or vice versa) is rejected outright.
    const validation = validateDeepLink(url, PROTOCOL_SCHEME);
    if (!validation.ok) {
      authLog('deep-link-rejected', { reason: validation.reason, expected: `${PROTOCOL_SCHEME}:` });
      return;
    }
    const rawToken = validation.token;

    // Replay guard — a token value should only ever be processed once. We key
    // on a short hash, never the raw token, and cap the set so it can't grow
    // unbounded across a long-running session.
    const isReplay = checkAndRecordReplay(
      rawToken,
      processedDeepLinkUrls,
      (s) => crypto.createHash('sha256').update(s).digest('hex'),
    );
    if (isReplay) {
      authLog('deep-link-rejected', { reason: 'replay' });
      return;
    }

    authLog('deep-link-accepted', describeToken(rawToken));

    // Bring the window forward so the user sees auth progress immediately.
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }

    let finalToken: string;

    if (rawToken.startsWith('wv_')) {
      // Already a desktop token (future-proof for direct wv_ deep links)
      finalToken = rawToken;
    } else {
      // Privy JWT — exchange for a persistent 30-day desktop token.
      // The raw JWT is never stored; if exchange fails we do not fall back.
      mainWindow?.webContents.send('auth:exchanging');
      const exchanged = await exchangePrivyJwt(rawToken);
      if (!exchanged) {
        mainWindow?.webContents.send('auth:error', 'exchange-failed');
        return;
      }
      finalToken = exchanged;
    }

    const accountId = await verifyDesktopAccount(finalToken);
    if (!accountId) {
      mainWindow?.webContents.send('auth:error', 'account-unverified');
      return;
    }
    const owner = toRendererAccountHandle(accountId);
    const profile = await resolveProfileOwner(profileSession, { token: finalToken, owner });
    if (restartingForProfileArchive) return;
    if (profile.kind === 'archive') {
      try { restartWithCleanProfile(); }
      catch { mainWindow?.webContents.send('auth:error', 'profile-archive-failed'); }
      return;
    }
    if (profile.kind === 'stale' || (profile.owner && profile.owner !== owner)) {
      mainWindow?.webContents.send('auth:error', 'different-profile-account');
      return;
    }
    store.set('profileAccount', owner);

    // Store encrypted — never log the token value
    const toStore = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(finalToken).toString('base64')
      : finalToken;
    store.set('authToken', toStore);
    captureAccountId(accountId, finalToken);
    syncAgent?.setAuthToken(finalToken);
    remotePoller?.refresh();
    authLog('token-stored', { ...describeToken(finalToken), encrypted: safeStorage.isEncryptionAvailable() });
    // Signal renderer that auth succeeded; send token so renderer can set authed=true.
    // The renderer does NOT store the token on disk — that is main process responsibility.
    mainWindow?.webContents.send('auth:token-received', finalToken);
    authLog('renderer-notified');
    rebuildTrayMenu();
  } catch (e) {
    captureException(e);
    authLog('handle-deep-link-error', { message: (e as any)?.message ?? String(e) });
  }
}

const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.aiff', '.aif', '.flac', '.m4a', '.ogg', '.aac']);
const pendingImportedAnalysis = new Map<string, string>();

/** Returns the DB id if this file_path already exists in the library, else null. */
function checkFileExists(filePath: string): string | null {
  const file = getFileByPath(filePath);
  if (file?.checksum && needsAudioMetadata(filePath, file)) {
    queueImportedAnalysis(filePath, file.id, file.checksum, file.role ?? 'unknown');
  }
  return file?.id ?? null;
}

function queueImportedAnalysis(filePath: string, id: string, checksum: string, role: string) {
  if (pendingImportedAnalysis.get(id) === checksum) return;
  pendingImportedAnalysis.set(id, checksum);
  const fileName = path.basename(filePath);
  void analyzeImportedAudio(filePath, checksum).then(({ bpm, key_note: key, duration }) => {
    if ((bpm || key || duration) && updateImportedAudioMetadata(id, checksum, bpm, key, duration)) {
      const parts: string[] = [];
      if (bpm) parts.push(`${bpm} BPM`);
      if (key) parts.push(key);
      if (role !== 'unknown') parts.push(role);
      logActivity({
        id: crypto.randomUUID(),
        type: 'file_analyzed',
        message: `${fileName}: ${parts.join(' · ')}`,
        metadata: { filePath, bpm, key, duration, role },
      });
    }
  }).catch(() => {}).finally(() => {
    if (pendingImportedAnalysis.get(id) === checksum) pendingImportedAnalysis.delete(id);
  });
}

/** Import a single audio file into the library (for drag-drop / manual add). */
async function importAudioFile(filePath: string): Promise<string | null> {
  const ext = path.extname(filePath).toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext)) return null;

  let stats: fs.Stats;
  try { stats = await fs.promises.stat(filePath); } catch { return null; }

  const now = new Date().toISOString();
  const fileId = crypto.randomUUID();
  const fileName = path.basename(filePath);
  const role = classifyFile(fileName);
  
  // Calculate SHA-256 checksum
  const checksum = await fileChecksum(filePath);

  // Insert immediately so it shows in Library
  const id = upsertStandaloneFile({
    id: fileId,
    file_path: filePath,
    file_name: fileName,
    file_type: ext.slice(1),
    file_size: stats.size,
    checksum,
    role,
    created_at: now,
    modified_at: stats.mtime.toISOString(),
  });

  // Enqueue for sync
  enqueueSyncItem({
    id: crypto.randomUUID(),
    project_id: '__standalone__',
    file_id: id,
    file_name: fileName,
    type: 'dependency_upload',
    priority: 3,
    created_at: now,
  });

  queueImportedAnalysis(filePath, id, checksum, role);

  logActivity({
    id: crypto.randomUUID(),
    type: 'file_imported',
    message: `Imported: ${fileName}`,
    metadata: { filePath, fileSize: stats.size },
  });

  return id;
}

/** Scan a directory for audio files (non-recursive, fast). */
function scanDirForAudioFiles(dirPath: string, maxFiles = 200): string[] {
  const results: string[] = [];
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (AUDIO_EXTENSIONS.has(ext)) {
        results.push(path.join(dirPath, entry.name));
      }
    }
  } catch { /* unreadable dir */ }
  return results;
}

/** Scan well-known DAW default save locations and return those that exist. */
function discoverDawFolders(): string[] {
  const home = app.getPath('home');
  const music = app.getPath('music');
  const docs = app.getPath('documents');
  const desktop = app.getPath('desktop');
  const candidates = [
    // FL Studio — multiple known paths
    path.join(docs, 'Image-Line', 'FL Studio', 'Projects'),
    path.join(docs, 'Image-Line', 'FL Studio'),
    path.join(docs, 'Image-Line', 'FL Studio', 'Backup'),
    path.join(home, 'Image-Line', 'FL Studio', 'Projects'),
    // Pro Tools — session folders
    path.join(docs, 'Pro Tools'),
    path.join(home, 'Documents', 'Pro Tools'),
    path.join(music, 'Pro Tools'),
    path.join(desktop, 'Pro Tools'),
    // Ableton Live
    path.join(music, 'Ableton'),
    path.join(docs, 'Ableton'),
    path.join(music, 'Ableton', 'User Library'),
    // Logic Pro
    path.join(music, 'Logic'),
    path.join(docs, 'Logic'),
    path.join(music, 'Music', 'Logic'),
    // Reaper
    path.join(docs, 'REAPER Media'),
    path.join(docs, 'Reaper Projects'),
    // GarageBand
    path.join(music, 'GarageBand'),
    // Cubase / Nuendo
    path.join(docs, 'Cubase Projects'),
    path.join(docs, 'Nuendo Projects'),
    // Studio One
    path.join(docs, 'Studio One'),
    path.join(docs, 'PreSonus', 'Studio One'),
    // Adobe Audition
    path.join(docs, 'Adobe', 'Audition'),
    // Bitwig Studio
    path.join(docs, 'Bitwig Studio'),
    path.join(music, 'Bitwig Studio'),
    // Reason
    path.join(docs, 'Reason'),
    path.join(music, 'Reason'),
    // NOTE: `music` (~/Music root) is intentionally excluded — adding the entire
    // ~/Music tree as a watch path OOM-kills the process on large libraries.
    // Users can add specific folders via the folder picker in Settings.
  ];

  const found = candidates.filter(p => {
    try { return require('fs').statSync(p).isDirectory(); } catch { return false; }
  });

  // Also scan top-level Desktop and Music for folders containing .ptx/.ptf/.flp files
  // (many producers save sessions directly on desktop or in ~/Music)
  for (const scanDir of [desktop, music]) {
    try {
      const entries = require('fs').readdirSync(scanDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const fullPath = path.join(scanDir, entry.name);
        if (found.includes(fullPath)) continue;
        // Check if folder contains any DAW project files at depth 1
        try {
          const subEntries = require('fs').readdirSync(fullPath);
          const hasDawFile = subEntries.some((f: string) => {
            const ext = path.extname(f).toLowerCase();
            return ['.ptx', '.ptf', '.flp', '.als', '.logicx', '.rpp', '.cpr', '.band', '.sesx', '.song', '.reason', '.bwproject', '.npr'].includes(ext);
          });
          if (hasDawFile) found.push(fullPath);
        } catch { /* skip unreadable dirs */ }
      }
    } catch { /* skip */ }
  }

  return found;
}

// ── IPC Handlers ──────────────────────────────────────────────────────────────

// Auth — token encrypted at rest via safeStorage
ipcMain.handle('auth:getToken', () => {
  const raw = store.get('authToken', null) as string | null;
  if (!raw) return null;
  try {
    return safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(raw, 'base64'))
      : raw;
  } catch { return null; }
});
ipcMain.handle('auth:setToken', (_e, token: string) => {
  if (!token || token !== getDecryptedToken()) throw new Error('Unverified sign-in');
});
const profileSession = {
  getToken: getDecryptedToken,
  getOwner: () => store.get('profileAccount', null) as string | null,
  bindOwner: (owner: string) => store.set('profileAccount', owner),
  hasSavedSession: () => store.has('authToken'),
  verifyOwner: async (token: string) => {
    const account = await verifyDesktopAccount(token);
    return account ? toRendererAccountHandle(account) : null;
  },
};

ipcMain.handle('auth:clearToken', () => signOutProfile({
  ...profileSession,
  clearSession: clearDesktopSession,
  archiveProfile: restartWithCleanProfile,
}));

function restartWithCleanProfile() {
  if (restartingForProfileArchive) return;
  requestProfileArchive(app.getPath('userData'));
  restartingForProfileArchive = true;
  clearDesktopSession();
  syncAgent?.stop();
  app.relaunch({ args: process.argv.slice(1).filter(arg => !arg.includes('://')) });
  app.quit();
}

/** version_created raises a composer hint, so the return digest hears of it like the other hints. */
function sendVersionCreated(projectId: string | null | undefined, versionId: string | undefined) {
  const event = { type: 'version_created', projectId, versionId };
  returnDigest.noteEvent(event);
  mainWindow?.webContents.send('watcher:event', event);
}

function clearDesktopSession() {
  store.delete('authToken');
  syncAgent?.setAuthToken(null);
  // Logout: drop the active account DID so no account-scoped cache is served,
  // invalidate every in-flight Project Link request (its response becomes stale
  // and is discarded, never persisted), and tell the renderer to reset its
  // account-context resolver + epoch. Only the null handle crosses the IPC.
  currentAccountId = null;
  agentSelectedProjectId = null;
  plCoordinator.bumpGeneration();
  remotePoller?.stop('signed_out'); // the generation bump already voids any check in flight
  savedSkills.invalidate();
  assistantLinkRefs.clear(); // every assistant link ref dies with the session
  multiplayerRefs.clear();   // …as does every pmember_/pcontrib_ handle
  contributionOps.clear();   // …and every retained contribution operation key
  bounceInsight.reset();     // a measurement started for the old session is not sent
  stemInsight.reset();      // …nor a stem check
  takeInsight.reset();       // …nor a take measurement or a take hint held for its rate limit
  missingOnSave.reset();     // …nor a missing-items list read for it
  sampleInsight.reset();     // …nor a library ranking queued for it
  noteInsight.reset();       // …nor a review-note answer, and the next sign-in starts from a fresh baseline
  followupHint.reset();      // …nor a note follow-up hint measured for it
  insightLog.reset();        // …and what they found stays with the old session
  returnDigest.reset();      // …and the next sign-in gets its own welcome-back digests
  phoneHandoff.reset();      // …as does anything a phone asked this computer to do
  hintDismissalFile().clear(); // …and the hints it dismissed, so the next account starts with none
  mainWindow?.webContents.send('auth:account', { accountId: null });
}

// Share links — create or retrieve a share link for a synced asset
ipcMain.handle('share:createLink', async (_e, opts: {
  assetId: string;
  projectId?: string;
  allowDownload?: boolean;
  password?: string;
  expiresAt?: string;
}) => {
  // Read the decrypted token from the secure store (same as startup restoration)
  const storedRaw = store.get('authToken', null) as string | null;
  if (!storedRaw) return { error: 'Not authenticated' };
  let token: string;
  try {
    token = safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(storedRaw, 'base64'))
      : storedRaw;
  } catch { return { error: 'Token decrypt failed' }; }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/desktop/index`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Desktop-Action': 'create-share-link',
        },
        body: JSON.stringify({
          assetId: opts.assetId,
          allowDownload: opts.allowDownload ?? true,
          password: opts.password ?? null,
          expiresAt: opts.expiresAt ?? null,
          // Reuse is only honored server-side when the existing active link's
          // allowDownload + expiresAt match exactly (immutable-link model).
          reuseExisting: true,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as any;
      return { error: body?.error ?? `HTTP ${res.status}` };
    }
    const data = await res.json() as { shareUrl: string; trackingId: string; reused: boolean };
    logActivity({ id: crypto.randomUUID(), type: 'share_link_created', message: `Share link: ${data.shareUrl}` });
    if (opts.projectId) {
      const { updateProjectShareInfo } = require('./db');
      updateProjectShareInfo(opts.projectId, data.shareUrl, data.trackingId);
    }
    // Links registry (Links page): remember what we created so the creator
    // can label/duplicate/revoke it later without a server list endpoint.
    try {
      const { recordLink } = require('./db');
      recordLink({
        tracking_id: data.trackingId, kind: 'listen',
        project_id: opts.projectId ?? null, asset_id: opts.assetId,
        url: data.shareUrl, allow_download: opts.allowDownload ?? true,
        expires_at: opts.expiresAt ?? null,
      });
    } catch (e) { mainLog(`[links] record listen link failed: ${(e as any)?.message}`); }
    return { shareUrl: data.shareUrl, trackingId: data.trackingId, reused: data.reused };
  } catch (e: any) {
    captureException(e);
    return { error: e?.message ?? 'Unknown error' };
  }
});

ipcMain.handle('share:revokeLink', async (_e, opts: { trackingId: string; projectId?: string }) => {
  const storedRaw = store.get('authToken', null) as string | null;
  if (!storedRaw) return { error: 'Not authenticated' };
  let token: string;
  try {
    token = safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(storedRaw, 'base64'))
      : storedRaw;
  } catch { return { error: 'Token decrypt failed' }; }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/desktop/index`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Desktop-Action': 'revoke-share-link',
        },
        body: JSON.stringify({ trackingId: opts.trackingId }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as any;
      return { error: body?.error ?? `HTTP ${res.status}` };
    }
    logActivity({ id: crypto.randomUUID(), type: 'share_link_revoked', message: `Revoked link: ${opts.trackingId}` });
    if (opts.projectId) {
      const { updateProjectShareInfo } = require('./db');
      updateProjectShareInfo(opts.projectId, null, null);
    }
    try { require('./db').markLinkRevoked(opts.trackingId); } catch { /* registry best-effort */ }
    return { success: true };
  } catch (e: any) {
    captureException(e);
    return { error: e?.message ?? 'Unknown error' };
  }
});

// ── Project Links ─────────────────────────────────────────────────────────────

/**
 * LEGACY production endpoint helper (`/desktop/index`) — used ONLY for actions
 * OUTSIDE the locked Project Link contract (publish-project-version,
 * get-project-files, revoke-share-link, …) which are still served by the
 * deployed production router. The three Project Link actions must never go
 * through here — they use postDesktopAction → buildDesktopEndpoint(API_BASE)
 * (`/api/desktop`, the locked contract). Guarded by projectLinkEndpoints.test.
 */
async function desktopApiPost(token: string, action: string, body: Record<string, unknown>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(`${API_BASE}/desktop/index`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Desktop-Action': action,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) return { error: data?.error ?? `HTTP ${res.status}` };
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function getDecryptedToken(): string | null {
  const stored = store.get('authToken', null) as string | null;
  if (!stored) return null;
  try {
    return safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(stored, 'base64'))
      : stored;
  } catch { return null; }
}

// ── project:publishVersion ────────────────────────────────────────────────────
// Collects all local files associated with a project, computes safe project-
// relative paths (never exposing absolute filesystem paths to the cloud),
// and submits a complete transactional snapshot to publish-project-version.

// Manifest helpers moved to the DAW adapter layer (Phase F):
// electron/adapters/common.ts (shared) + electron/adapters/ableton.ts.
// getAdapterForProject() resolves the right adapter; the generic adapter
// reproduces the exact pre-extraction behavior for non-Ableton projects.


/**
 * THE publish manifest builder. Every publish path — plain version publish,
 * publish-on-create-link, and a Multiplayer v1 contribution — goes through this
 * one function. There is deliberately no second manifest builder: a contribution
 * is the SAME snapshot with contribution fields added on top (see
 * buildContributionBody in multiplayerService.ts).
 */
async function buildPublishManifestBody(localProjectId: string, excludedFileIds: readonly string[] = [], audioOnly = false):
  Promise<{ error: string }
  | { body: Record<string, unknown>; project: any; previewAutoSelected: boolean; previewName: string | null; preview: PublishedPreview | null }> {
  const project = getProjectById(localProjectId) as any;
  if (!project) return { error: 'Project not found locally' };
  if (!project.cloud_id) return { error: 'Project not yet synced to cloud' };

  const projectFilePath = project.file_path as string;
  const projectRoot = path.dirname(projectFilePath);

  // Collect all files associated with this project
  const localFiles = getFilesByProject(localProjectId) as any[];
  const synced = selectPublishFiles(localFiles, excludedFileIds);
  const intendedFiles = audioOnly ? localFiles.filter(f => !excludedFileIds.includes(f.id)) : synced;
  const previewCandidate = findPreviewCandidate(intendedFiles, projectRoot, audioOnly ? 'latest-mix' : 'preview');
  let syncedFiles = synced;
  if (audioOnly) {
    if (!previewCandidate) return { error: 'No dedicated mix export was found.' };
    const requested = intendedFiles.filter(f => f.id === previewCandidate.id || isIndexedAudioStem(f));
    if (!requested.some(f => f.id !== previewCandidate.id)) return { error: 'No stems were found for this mix.' };
    const syncedIds = new Set(synced.map(f => f.id));
    if (requested.some(f => !syncedIds.has(f.id) || !safeRelativePath(f.file_path, projectRoot + path.sep))) {
      return { error: 'The selected mix and stems must all be synced and inside the project folder.' };
    }
    syncedFiles = requested;
  }

  if (!syncedFiles.length) return { error: 'No synced files found for this project' };

  // Build manifest — safe relative paths, no absolute paths
  const fileManifest: ManifestEntry[] = [];
  const includedPaths: string[] = [];

  // Include the primary project file itself (the .als/.ptx/etc.)
  if (!audioOnly && fs.existsSync(projectFilePath)) {
    if (!project.project_asset_id || !project.project_asset_checksum) {
      return { error: 'Sync the DAW project file before publishing.' };
    }
    if (await fileChecksum(projectFilePath) !== project.project_asset_checksum) {
      return { error: 'The DAW file changed. Sync changes before publishing.' };
    }
    const stat = fs.statSync(projectFilePath);
    fileManifest.push({
      relativePath: path.basename(projectFilePath),
      fileName: path.basename(projectFilePath),
      fileSize: stat.size,
      sha256: project.project_asset_checksum,
      role: 'project',
      mimeType: null,
      assetId: project.project_asset_id,
    });
  }

  // Add all synced associated files
  for (const f of syncedFiles) {
    const rel = safeRelativePath(f.file_path, projectRoot + path.sep);
    if (!rel) continue;
    includedPaths.push(f.file_path);
    fileManifest.push({
      relativePath: rel,
      fileName: f.file_name,
      fileSize: f.file_size ?? 0,
      sha256: f.checksum ?? null,
      role: classifyFileRole(f.file_name, audioOnly && f.id !== previewCandidate?.id ? 'stem' : f.classifier_role ?? 'misc'),
      mimeType: null,
      assetId: f.cloud_asset_id,
    });
  }

  // Ableton: always include the (possibly empty) "Ableton Project Info" directory
  // marker so restored packs are recognized as a real Project, not a Temp Project.
  if (!audioOnly) fileManifest.push(...getAdapterForProject(project.daw_type, projectFilePath).manifestExtras(projectFilePath, projectRoot));

  if (!fileManifest.length) return { error: 'No eligible files to publish in this project version' };

  // Preview bounce: prefer an explicit preview.wav/bounce.wav at the project root
  // over auto-selecting an arbitrary stem. If none exists, fall back to the
  // server's auto-selection but flag it so a stem is never silently treated as
  // the canonical preview.
  const bpm = await resolvePublishTempo(projectFilePath, project.daw_type, includedPaths, previewCandidate?.bpm);

  return {
    project,
    previewAutoSelected: !previewCandidate,
    previewName: previewCandidate?.file_name ?? null,
    // The same preview, file and sha256 the body below sends, kept main-side for the publish record.
    preview: previewCandidate ? {
      fileId: previewCandidate.id ?? null, fileName: previewCandidate.file_name,
      relativePath: safeRelativePath(previewCandidate.file_path, projectRoot + path.sep), checksum: previewCandidate.checksum ?? null,
      filePath: previewCandidate.file_path,
    } : null,
    body: {
      projectId: project.cloud_id,
      parentVersionId: project.cloud_version_id ?? null,
      daw: project.daw_type ?? null,
      bpm,
      sha256: project.project_asset_checksum ?? null,
      fileSize: project.file_size ?? null,
      deviceLabel: `Wavi Studio — ${require('os').hostname()}`,
      files: fileManifest,
      versionNotes: null,
      previewAssetId: previewCandidate?.cloud_asset_id ?? null,
      previewRelativePath: previewCandidate ? safeRelativePath(previewCandidate.file_path, projectRoot + path.sep) : null,
      previewDuration: previewCandidate?.duration ?? null,
      previewFormat: previewCandidate ? path.extname(previewCandidate.file_name).replace(/^\./, '') : null,
      previewKey: previewCandidate?.key_note ?? null,
      previewAutoSelected: !previewCandidate,
    },
  };
}

async function doPublishVersion(opts: { localProjectId: string }) {
  if (!net.isOnline()) return { error: 'Reconnect and confirm publication.' };
  const token = getDecryptedToken();
  if (!token) return { error: 'Not authenticated' };

  const built = await buildPublishManifestBody(opts.localProjectId, getProjectShareExclusions(opts.localProjectId));
  if ('error' in built) return { error: built.error };
  if (getDecryptedToken() !== token) return { error: 'Session changed while preparing the manifest.' };

  if (built.previewAutoSelected) {
    logActivity({
      id: crypto.randomUUID(),
      type: 'preview_auto_selected',
      message: `No preview.wav/bounce.wav found at project root for "${built.project.project_name}" — falling back to auto-selected stem as preview`,
      project_id: opts.localProjectId,
    });
  }

  const result = await desktopApiPost(token, 'publish-project-version', built.body);
  if (getDecryptedToken() === token && result.versionId && !result.error) {
    await rememberPublish(opts.localProjectId, built.preview, result, token);
    sendVersionCreated(opts.localProjectId, typeof result.versionId === 'string' ? result.versionId : undefined);
  }
  return result;
}

/**
 * The publish record for a version as note_followup reads it: names, the sha256 Studio published and
 * the file's path inside this project's folder. Null without a signed-in account or a record, and the
 * path is null when the recorded relative path no longer resolves inside the project folder.
 */
function publishedRenderFor(projectId: string, versionId: string) {
  if (!currentAccountId) return null;
  const record = getPublishRecord(currentAccountId, projectId, versionId);
  const project = getProjectById(projectId) as { file_path?: string } | undefined;
  if (!record || !project?.file_path) return null;
  const root = path.resolve(path.dirname(project.file_path));
  const resolved = path.resolve(root, record.preview_relative_path);
  const inside = resolved.startsWith(root + path.sep);
  return { versionNumber: record.version_number, fileName: record.preview_file_name, checksum: record.preview_checksum,
    publishedAt: record.published_at, filePath: inside ? resolved : null };
}

/**
 * Records which local file a confirmed publish was made from (insights/publishRecord.ts), for the
 * signed-in account only, and only while the preview still hashes to the sha256 the manifest sent.
 * Best effort: a failed write costs note_followup its comparison, never the publish.
 */
async function rememberPublish(localProjectId: string, preview: PublishedPreview | null, result: unknown, token: string) {
  const accountId = currentAccountId;
  let record: Awaited<ReturnType<typeof confirmedPublishRecord>> = null;
  try {
    record = await confirmedPublishRecord({ accountId, projectId: localProjectId, preview, result, now: Date.now(),
      hash: filePath => fileChecksum(filePath).catch(() => null) });
  } catch (e) { mainLog(`[publish] record check failed: ${(e as Error)?.message}`); }
  // The hash took time: the account must still be the one that published.
  if (!record || getDecryptedToken() !== token || currentAccountId !== accountId) return;
  try { recordPublish(record); } catch (e) { mainLog(`[publish] record failed: ${(e as Error)?.message}`); }
}

ipcMain.handle('project:publishVersion', (_e, opts: { localProjectId: string }) => doPublishVersion(opts));
ipcMain.handle('project:getCheckpoint', (_e, id: string) => checkpointStatus(getDb(), id));
ipcMain.handle('project:saveCheckpoint', (_e, id: string) => {
  const epoch = plCoordinator.generation();
  return saveCheckpoint(getDb(), id, () => epoch === plCoordinator.generation(), true);
});
const draftOwner = () => profileSession.hasSavedSession() ? boundProfileOwner(profileSession.getOwner()) : null;
ipcMain.handle('project:getInviteDraft', (_e, id: string) => inviteDraft(getDb(), draftOwner(), id));
ipcMain.handle('project:saveInviteDraft', (_e, id: string, draft: InviteDraft | null) => {
  inviteDraft(getDb(), draftOwner(), id, draft);
});
ipcMain.handle('project:getShareExclusions', (_e, projectId: string) => getProjectShareExclusions(projectId));
ipcMain.handle('project:setShareExclusion', (_e, projectId: string, fileId: string, excluded: boolean) =>
  setProjectShareExclusion(projectId, fileId, excluded));

ipcMain.handle('project:createLink', (_e, opts: Parameters<typeof createLocalProjectLink>[0]) => createLocalProjectLink(opts));

async function createLocalProjectLink(opts: {
  projectId: string;           // local SQLite project id
  cloudProjectId?: string;     // cloud project UUID (if already known)
  projectVersionId?: string;   // if explicit version to link — skips publish step
  excludedFileIds?: string[];
  allowDownload?: boolean;
  expiresAt?: string | null;
  collaboratorMode?: 'view' | 'comment' | 'edit';
}, privatePlan?: ScopedLinkPlan) {
  const token = getDecryptedToken();
  if (!token) return { error: 'Not authenticated', reason: 'unauthorized' };
  if (opts.excludedFileIds && (!Array.isArray(opts.excludedFileIds) || opts.excludedFileIds.some(id => typeof id !== 'string'))) {
    return { error: 'Invalid file selection' };
  }
  if (opts.projectVersionId && opts.excludedFileIds?.length) {
    return { error: 'Publish a new version to change which files are shared' };
  }

  let versionId = opts.projectVersionId ?? null;
  let previewName: string | null = null;

  // Step 1: ensure a complete immutable version exists with all files populated.
  // If the caller didn't pass an explicit version, publish one now.
  if (!versionId) {
    // Same single manifest builder as project:publishVersion — one snapshot
    // definition for every publish path in the app.
    const excluded = [...getProjectShareExclusions(opts.projectId), ...(opts.excludedFileIds ?? [])];
    const built = privatePlan ?? await buildPublishManifestBody(opts.projectId, excluded);
    if ('error' in built) return { error: built.error, reason: 'rejected' };
    if (getDecryptedToken() !== token) return { error: 'Session changed while preparing the manifest.', reason: 'stale-session' };
    const published = await desktopApiPost(token, 'publish-project-version', built.body);

    if (!published || (published as any).error) return { error: (published as any)?.error ?? 'Failed to publish project version' };
    versionId = (published as any).versionId;
    if (!versionId) return { error: 'Published version was not confirmed' };
    previewName = built.previewName;
    if (getDecryptedToken() === token) await rememberPublish(opts.projectId, built.preview, published, token);
  }
  if (getDecryptedToken() !== token) return { error: 'Session changed while publishing.', reason: 'stale-session' };
  if (!opts.projectVersionId) sendVersionCreated(opts.projectId, versionId);

  // Step 2: create the Project Link referencing this exact immutable version.
  // ROUTED through the authoritative service (locked /api/desktop contract,
  // in-flight dedup, no retry, outcome-unknown on ambiguity) — the obsolete
  // legacy-endpoint create path is gone. Response keeps the legacy
  // { trackingId, linkUrl } shape for existing callers.
  const cloudProjectId = opts.cloudProjectId ?? (getProjectById(opts.projectId) as any)?.cloud_id ?? (opts.projectVersionId ? opts.projectId : null);
  const createOpts = {
    projectId: cloudProjectId, projectVersionId: versionId ?? undefined, allowDownload: opts.allowDownload,
    expiresAt: opts.expiresAt ?? null, collaboratorMode: opts.collaboratorMode === 'comment' ? 'comment' as const : 'view' as const,
    ...(privatePlan ? { reviewPrivate: true as const } : {}),
  };
  const { stale, value: created } = await plCoordinator.runCreate(
    normalizeCreateKey(createOpts),
    () => createProjectLinkFlow(plServiceDeps(token), createOpts),
  );
  if (stale) return { error: 'Session changed while creating — refresh Links to check the result.', reason: 'stale-session' };
  if (created.kind === 'failure') return { error: created.message ?? created.reason, reason: created.reason };
  if (privatePlan && created.item.permissions.reviewPrivate !== true) {
    const revoked = await revokeProjectLinkFlow(plServiceDeps(token), created.item.trackingId);
    return { error: revoked.kind === 'confirmed' && revoked.item.status === 'revoked'
      ? 'The server did not honor private access. Studio revoked the link.'
      : 'The server did not honor private access and revocation could not be verified. Check Links immediately.',
    reason: 'private-access-unverified' };
  }
  captureAccountId(created.accountId, token);
  const account = toRendererAccountHandle(created.accountId);
  if (opts.projectVersionId) {
    previewName = recordedSharePreview(getActivityForProject(opts.projectId) as Parameters<typeof recordedSharePreview>[0], account, opts.projectVersionId);
  }
  // Desktop-owned recipient URL (always points at this app's deployment).
  const linkUrl = `${WEB_BASE}/project-link/${created.item.trackingId}`;
  try {
    const { recordLink } = require('./db');
    recordLink({
      tracking_id: created.item.trackingId, kind: 'project',
      project_id: opts.projectId, version_id: created.item.projectVersionId,
      url: linkUrl,
      allow_download: created.item.permissions.allowDownload !== false,
      collaborator_mode: (created.item.permissions.collaboratorMode as string) ?? 'view',
      expires_at: created.item.expiresAt,
      account_id: created.accountId,
    });
  } catch (e) { mainLog(`[links] record project link failed: ${(e as any)?.message}`); }
  if (!privatePlan) logActivity({
    id: crypto.randomUUID(), type: 'project_link_shared', project_id: opts.projectId,
    message: 'Shared a Project Link.',
    metadata: { previewName, account, versionId: created.item.projectVersionId },
  });
  return { trackingId: created.item.trackingId, linkUrl, versionId: created.item.projectVersionId };
}

type ScopedLinkPlan = { body: Record<string, unknown>; previewName: string | null; preview: PublishedPreview | null; fingerprint: string; files: ManifestEntry[] };

async function planPrivateLink(projectId: string): Promise<(ScopedLinkPlan & { summary: string }) | { status: 'unavailable'; reason: string }> {
  const excluded = getProjectShareExclusions(projectId);
  const built = await buildPublishManifestBody(projectId, excluded, true);
  if ('error' in built) return { status: 'unavailable' as const, reason: built.error };
  const files = built.body.files as ManifestEntry[];
  const fingerprint = JSON.stringify([built.body.projectId, built.body.parentVersionId, built.body.previewAssetId,
    files.map(file => JSON.stringify(file)).sort()]);
  return { body: built.body, files, fingerprint, previewName: built.previewName, preview: built.preview,
    summary: `Files: ${files.map(file => file.fileName).join(', ')}.` };
}

async function getProjectLinkJson(token: string, url: string) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

async function executePrivateLink(projectId: string, options: LinkOptions, fingerprint: string) {
  const token = getDecryptedToken();
  const generation = plCoordinator.generation();
  const current = () => token === getDecryptedToken() && plCoordinator.generation() === generation;
  if (!token) return { status: 'denied' as const, reason: 'Sign in first.' };
  const plan = await planPrivateLink(projectId);
  if ('status' in plan) return plan;
  if (!current() || plan.fingerprint !== fingerprint) {
    return { status: 'denied' as const, reason: 'The selected mix or stems changed. Request a new preview.' };
  }
  const privacyCheck = await postDesktopAction(token, 'create-project-link', {
    projectId: 'invalid-project-id', reviewPrivate: true, collaboratorMode: 'view',
  });
  if (!current() || privacyCheck.status !== 400 ||
      (privacyCheck.json as { error?: unknown } | null)?.error !== 'A private review requires comment mode and an explicit versionId') {
    return { status: 'unavailable' as const, reason: 'This server did not confirm support for invite-only Project Links. Nothing was published or shared.' };
  }
  const cloudId = plan.body.projectId as string;
  let created: Awaited<ReturnType<typeof createLocalProjectLink>>;
  try {
    created = await createLocalProjectLink({ projectId, cloudProjectId: cloudId, ...options, collaboratorMode: 'comment' }, plan);
  } catch {
    return { status: 'unavailable' as const, reason: 'The publish or link outcome could not be verified. Check Links before retrying.' };
  }
  if ('error' in created || !created.trackingId || !created.versionId) {
    return { status: 'unavailable' as const, reason: created.error ?? 'Link creation could not be verified.' };
  }
  const { trackingId, versionId, linkUrl } = created;
  try {
    const listing = await listProjectLinksAll(plServiceDeps(token), { projectId: cloudId, versionId });
    const item = listing.kind === 'ok' && listing.pageComplete ? listing.records.find(link => link.trackingId === trackingId &&
      link.ownerAccountId === listing.accountId && link.projectId === cloudId && link.projectVersionId === versionId) : null;
    if (current() && item?.status === 'active' && item.permissions.reviewPrivate === true &&
        item.permissions.previewEnabled === true && item.permissions.collaboratorMode === 'comment' &&
        item.permissions.allowDownload === options.allowDownload &&
        (options.expiresAt === null ? item.expiresAt === null : Date.parse(item.expiresAt ?? '') === Date.parse(options.expiresAt))) {
      const data = await getProjectLinkJson(token, `${API_BASE}/project-link/${encodeURIComponent(trackingId)}`);
      const fileKey = (values: unknown[]) => JSON.stringify(values);
      if (current() && data.project?.id === cloudId && data.version?.id === versionId && data.link?.token === trackingId &&
          data.link.reviewPrivate === true && data.previewMeta?.relativePath === plan.body.previewRelativePath &&
          Array.isArray(data.files) && data.files.map((file: Record<string, unknown>) => fileKey([
            file.relative_path, file.asset_id, file.sha256,
          ])).sort().join('\n') === plan.files.map(file => fileKey([file.relativePath, file.assetId, file.sha256])).sort().join('\n')) {
        logActivity({ id: crypto.randomUUID(), type: 'project_link_shared', project_id: projectId,
          message: 'Shared a verified private Project Link.',
          metadata: { previewName: plan.previewName, account: toRendererAccountHandle(item.ownerAccountId), versionId } });
        return { summary: `Verified invite-only Project Link: ${linkUrl} — ${plan.files.length} mix/stem files, streaming and comments enabled, downloads ${options.allowDownload ? 'allowed' : 'disabled'}, ${options.expiresAt ? `expires ${options.expiresAt}` : 'no expiry'}. No invitations were sent.`,
          evidence: [trackingId, versionId, linkUrl] };
      }
    }
  } catch { /* No receipt without authoritative read-back. */ }
  if (current()) {
    const revoked = await revokeProjectLinkFlow(plServiceDeps(token), trackingId);
    if (revoked.kind === 'confirmed' && revoked.item.status === 'revoked') {
      try { require('./db').markLinkRevokedForAccount(trackingId, revoked.accountId); } catch { /* registry best-effort */ }
      return { status: 'unavailable' as const, reason: 'Studio could not verify the new link’s scope or permissions and revoked it.' };
    }
  }
  return { status: 'unavailable' as const, reason: 'Studio could not verify the new link’s scope, permissions, or revocation. Check Links before retrying.' };
}

async function readLinkAnalytics(projectId: string, trackingId?: string, projectDownloads = false) {
  const token = getDecryptedToken();
  if (!token) return { status: 'denied' as const, reason: 'Sign in first.' };
  const cloudId = (getProjectById(projectId) as { cloud_id?: string } | undefined)?.cloud_id;
  if (!cloudId) return { status: 'not_found' as const, reason: 'This project has not been synced.' };
  const listing = await listProjectLinksAll(plServiceDeps(token), { projectId: cloudId });
  if (listing.kind === 'failure') return { status: 'unavailable' as const, reason: listing.message ?? listing.reason };
  if (!listing.pageComplete) return { status: 'unavailable' as const, reason: 'Studio could not finish listing Project Links.' };
  const links = listing.records.filter(link => link.ownerAccountId === listing.accountId && link.projectId === cloudId &&
    (trackingId ? link.trackingId === trackingId : link.status === 'active'));
  if (!projectDownloads && links.length > 1) return { status: 'ambiguous' as const, reason: 'More than one active Project Link exists. Specify the link tracking ID.' };
  if (!links.length) return { status: 'not_found' as const, reason: 'No matching Project Link was found.' };
  const [link] = links;
  try {
    const data = await getProjectLinkJson(token, `${API_BASE}/vault?action=link_insights`);
    const stats: unknown[] | undefined = Array.isArray(data.links) ? data.links : undefined;
    const rowsFor = (trackingId: string) => stats?.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' &&
      (row as Record<string, unknown>).key === `project-link:${trackingId}` &&
      (row as Record<string, unknown>).projectId === cloudId && (row as Record<string, unknown>).linkType === 'project' &&
      (row as Record<string, unknown>).projectLinkTrackingId === trackingId);
    if (projectDownloads && data.partial === false) {
      const ids = [...new Set(links.map(row => row.trackingId))];
      let downloads = 0;
      for (const id of ids) {
        const rows = rowsFor(id);
        const count = rows?.length === 1 ? rows[0].downloads : undefined;
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
          return { status: 'unavailable' as const, reason: 'Studio could not verify download counts for every matching Project Link. Check Link Insights.' };
        }
        downloads += count;
      }
      if (!Number.isSafeInteger(downloads)) return { status: 'unavailable' as const, reason: 'The combined download count could not be verified. Check Link Insights.' };
      return { summary: 'Verified Project Link download counts.', downloads, linkCount: ids.length, evidence: ids };
    }
    const rows = rowsFor(link.trackingId);
    const counts = rows?.length === 1 ? rows[0] : null;
    if (data.partial === false && counts && [counts.views, counts.plays, counts.downloads].every(
        count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)) {
      return { summary: `Link Insights reports ${counts.views} recorded views, ${counts.plays} play starts, and ${counts.downloads} downloads for this link. Listener identities are unavailable.`,
        evidence: [link.trackingId, link.projectVersionId], downloads: counts.downloads as number };
    }
  } catch { /* Do not infer zero events when Insights is unreachable. */ }
  return { status: 'unavailable' as const, reason: 'Link Insights did not return complete verified counts for this Project Link.' };
}

ipcMain.handle('project:revokeLink', async (_e, opts: { trackingId: string }) => {
  const token = getDecryptedToken();
  if (!token) return { error: 'Not authenticated' };
  // ROUTED through the authoritative service (single mutation path).
  const r = await revokeProjectLinkFlow(plServiceDeps(token), opts.trackingId);
  if (r.kind === 'failure') return { error: r.message ?? r.reason };
  captureAccountId(r.accountId, token);
  try { require('./db').markLinkRevokedForAccount(opts.trackingId, r.accountId); } catch { /* registry best-effort */ }
  return { success: true };
});

// ── Links registry (Links page, Phase C) ─────────────────────────────────────
// Reads/labels come from the local registry; revocation dispatches to the
// existing server actions by kind — the server stays authoritative.
ipcMain.handle('links:getAll', () => {
  try { return require('./db').getLinks(); } catch { return []; }
});

ipcMain.handle('links:rename', (_e, opts: { trackingId: string; label: string | null }) => {
  try { return { success: require('./db').renameLink(opts.trackingId, opts.label) }; }
  catch (e: any) { return { error: e?.message ?? 'Rename failed' }; }
});

ipcMain.handle('links:revoke', async (_e, opts: { trackingId: string }) => {
  const { getLinkByTrackingId, markLinkRevoked: markRevoked } = require('./db');
  const link = getLinkByTrackingId(opts.trackingId);
  if (!link) return { error: 'Link not found' };
  const token = getDecryptedToken();
  if (!token) return { error: 'Not authenticated' };

  if (link.kind === 'project') {
    // Project Links: ROUTED through the authoritative service — single
    // mutation path against the locked /api/desktop contract.
    const r = await revokeProjectLinkFlow(plServiceDeps(token), opts.trackingId);
    if (r.kind === 'failure') return { error: r.message ?? r.reason };
    captureAccountId(r.accountId, token);
    try { require('./db').markLinkRevokedForAccount(opts.trackingId, r.accountId); } catch { /* best effort */ }
    logActivity({ id: crypto.randomUUID(), type: 'share_link_revoked', message: `Revoked link: ${opts.trackingId}` });
    return { success: true };
  }

  // Listen links: UNRELATED to the Project Link contract — still served by the
  // legacy production share-link action (documented legacy path).
  const result = await desktopApiPost(token, 'revoke-share-link', { trackingId: opts.trackingId });
  if (result && !(result as any).error) {
    markRevoked(opts.trackingId);
    if (link.project_id) {
      const { updateProjectShareInfo } = require('./db');
      updateProjectShareInfo(link.project_id, null, null);
    }
    logActivity({ id: crypto.randomUUID(), type: 'share_link_revoked', message: `Revoked link: ${opts.trackingId}` });
  }
  return result;
});

// ── Authoritative Project Link networking (P3-2c, locked Codex contract) ─────
// POST /api/desktop (via buildDesktopEndpoint — the ONE endpoint builder) with
// X-Desktop-Action; identity is the server Privy DID in `accountId`. The token
// AND the DID stay in the main process: the renderer receives only an opaque,
// non-reversible account handle (toRendererAccountHandle) for scoping/epoch.
const DESKTOP_ENDPOINT = buildDesktopEndpoint(API_BASE);
const plCoordinator = createLinkOpsCoordinator();
let agentRoom: (BoundRoom & { projectId: string; generation: number }) | undefined;
const selectedAgentRoom = (projectId: string) => agentRoom?.projectId === projectId &&
  agentRoom.generation === plCoordinator.generation() ? agentRoom : undefined;
const abletonNoteSeek = createAbletonNoteSeek();
const flRoomSeek = createFlRoomSeek();
const reviewNotes = createReviewNotesService({
  source: createDesktopReviewNotesSource(API_BASE),
  webBase: WEB_BASE,
  getCloudProjectId: id => (getProjectById(id) as { cloud_id?: string } | undefined)?.cloud_id ?? null,
  getToken: getDecryptedToken,
  generation: plCoordinator.generation,
  openExternal: url => shell.openExternal(url),
  seekFl: async ({ projectId, versionId, seconds }, current) => {
    const project = getProjectById(projectId) as { file_path: string; cloud_id?: string } | undefined;
    if (!project?.cloud_id) return false;
    return flRoomSeek({ cloudProjectId: project.cloud_id, versionId, seconds, filePath: project.file_path }, current);
  },
  seekAbleton: async (projectId, seconds, current) => {
    const project = getProjectById(projectId) as { file_path: string } | undefined;
    if (!project || !await abletonNoteSeek.seekAndPlay(project.file_path, seconds, current)) return null;
    const modifiedAtMs = await fs.promises.stat(project.file_path).then(stat => stat.mtimeMs, () => null);
    return { modifiedAtMs };
  },
});
// Note Insight: watches the published review-note reads Studio already makes (the window's 20 s
// review-note check calls review:listNotes; collaborator_activity and project_summary read the same
// notes) and says when a collaborator left new notes. It makes no request of its own. The first
// answer per project is a baseline.
const noteInsight = createNoteInsight({
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  send: event => {
    // Logged even with the window closed: Studio read the notes either way.
    insightLog.record(event);
    // A hint is on its way for this project, so the return digest holds off (returnDigest.ts).
    returnDigest.noteEvent(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
// Every published review-notes read Studio makes (the window's 20 s check and the shared read below) is
// told to the follow-up hint, so a bounce right after one reuses it instead of reading again.
function notesSeen<T>(projectId: string, read: Promise<T>): Promise<T> {
  // Taken when the read starts: an answer that lands after an account switch or sign out is dropped.
  const observed = followupHint.notesObserved(projectId);
  void read.then(answer => {
    const raw = answer as unknown as { status?: string; versions?: unknown } | ReviewVersion[];
    const versions = Array.isArray(raw) ? raw : raw?.status === 'ok' && Array.isArray(raw.versions) ? raw.versions as ReviewVersion[] : null;
    observed(versions ? { status: 'read', versions }
      : !Array.isArray(raw) && raw?.status === 'not_found' ? { status: 'none' } : { status: 'failed', reason: 'Published review notes are unavailable right now' });
  }, () => undefined);
  return read;
}
// Follow-up hint: after Bounce Insight measures a new full mix or master, and a collaborator's note is open
// on a version Studio published, run note_followup's comparison for it in the background and offer one
// quiet "Draft a reply?" hint when it measured. Desktop composer only, not logged (insights/followupHint.ts).
const followupHint = createFollowupHint({
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  session: () => agentSession(),
  runStartedAt: Date.now(),
  projectName: id => (getProjectById(id) as { project_name?: string } | undefined)?.project_name ?? null,
  projectFiles: id => getFilesByProject(id) as MixFileRow[],
  modifiedAt: filePath => fs.promises.stat(filePath).then(stat => stat.mtimeMs, () => null),
  readNotes: projectId => readNotes(() => publishedReviewVersions(projectId)),
  published: (projectId, versionId) => publishedRenderFor(projectId, versionId),
  insights: projectId => insightLog.snapshot(projectId),
  hash: async filePath => fileChecksum(filePath).catch(() => null),
  probe: filePath => probeMixFile(filePath),
  // Background, like Bounce Insight: a producer's own check goes first in the shared pool.
  measure: (filePath, window) => analyzeMixFileOffThread(filePath, { ...window, priority: 'background' }),
  send: event => {
    // Not logged: recent_insights, next_fixes and the phone never read it. A hint for this project is
    // on its way, so the return digest holds off, and a newer hint replaces a digest in the composer.
    returnDigest.noteEvent(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
ipcMain.handle('review:listNotes', (_e, projectId: unknown) => {
  const read = reviewNotes.listNotes(projectId);
  return typeof projectId === 'string' ? notesSeen(projectId, noteInsight.observe(projectId, read, answer => answer.status === 'ok' ? answer.versions : null)) : read;
});

let studioBounds: { bounds: Electron.Rectangle; maximized: boolean } | null = null;
ipcMain.handle('room:size', (event, mode) => {
  const win = mainWindow;
  if (!win || event.sender !== win.webContents || !['compact', 'expanded', 'studio'].includes(mode)) return;
  if (mode === 'studio') {
    if (!studioBounds) return;
    win.setAlwaysOnTop(false);
    win.setResizable(true);
    win.setMinimumSize(900, 600);
    win.setBounds(studioBounds.bounds);
    if (studioBounds.maximized) win.maximize();
    studioBounds = null;
    return;
  }
  if (win.isFullScreen()) throw new Error('Leave full screen first.');
  studioBounds ??= { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
  if (win.isMaximized()) win.unmaximize();
  const { screen } = require('electron') as typeof import('electron');
  const area = screen.getDisplayMatching(win.getBounds()).workArea;
  const width = 380;
  const height = mode === 'compact' ? 84 : Math.min(604, area.height);
  const [x,y] = win.getPosition();
  win.setResizable(true);
  win.setMinimumSize(width, 64);
  win.setBounds({ width, height, x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)) });
  win.setResizable(false);
  win.setAlwaysOnTop(true, 'floating');
});

ipcMain.handle('room:request', async (event, body) => {
  const token = getDecryptedToken();
  if (!token || event.sender !== mainWindow?.webContents) return { status: 403 };
  const epoch = plCoordinator.generation();
  const result = await roomRequest(API_BASE, token, body);
  if (epoch !== plCoordinator.generation() || token !== getDecryptedToken()) return { status: 403 };
  return result;
});

ipcMain.handle('room:agentContext', (event, input: unknown) => {
  const contents = mainWindow?.webContents;
  if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame || !getDecryptedToken()) return;
  if (input === null) { agentRoom = undefined; return; }
  if (!input || typeof input !== 'object') return;
  const { projectId, roomId, versionId } = input as Record<string, unknown>;
  const isId = (value: unknown): value is string => typeof value === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
  if (typeof projectId !== 'string' || projectId.length > 128 || !isId(roomId) || !isId(versionId)) return;
  const project = getProjectById(projectId) as { cloud_id?: string } | undefined;
  if (!isId(project?.cloud_id)) return;
  agentRoom = { projectId, roomId, versionId, cloudProjectId: project.cloud_id, generation: plCoordinator.generation() };
});

ipcMain.handle('room:seek', async (event, projectId, versionId, commentId, confirmed) => {
  if (event.sender !== mainWindow?.webContents || ![projectId,versionId,commentId].every(v => typeof v === 'string' && v)) return { status: 'denied' };
  const epoch = plCoordinator.generation();
  const project = getProjectById(projectId) as { file_path: string; cloud_id?: string } | undefined;
  const token = getDecryptedToken();
  if (!project?.cloud_id || !token || !/\.(als|flp)$/i.test(project.file_path)) return { status: 'unavailable' };
  const current = () => epoch === plCoordinator.generation() && getDecryptedToken() === token;
  const proposal = { version: 1, tool: 'navigate_to_comment', arguments: { projectId, versionId, commentId } };
  if (/\.flp$/i.test(project.file_path)) return reviewNotes.execute(proposal, false, current);
  const result = await createDesktopReviewNotesSource(API_BASE).list(project.cloud_id, token);
  if (result.status !== 'ok' || !current()) return { status: result.status === 'ok' ? 'denied' : result.status };
  const version = result.versions.find(v => v.versionId === versionId);
  if (!version?.notes.some(n => n.commentId === commentId)) return { status: 'not_found' };
  const modified = await fs.promises.stat(project.file_path).then(s => s.mtimeMs, () => null);
  if (modified === null || !current()) return { status: 'unavailable' };
  const published = Date.parse(version.publishedAt ?? '');
  if ((!Number.isFinite(published) || modified > published) && confirmed !== modified) return { status: 'changed', changed: modified };
  return reviewNotes.execute(proposal, false, current);
});

let skillsStore: Store<Record<string, SavedSkill[]>> | undefined;
const getSkillsStore = () => skillsStore ??= new Store<Record<string, SavedSkill[]>>({ name: 'saved-skills' });
const savedSkills = createSavedSkillsService({
  account: () => savedSkillsAccount(profileSession),
  generation: plCoordinator.generation,
  load: account => getSkillsStore().get(account, []),
  save: (account, skills) => getSkillsStore().set(account, skills),
  projectName: id => (getProjectById(id) as { project_name?: string } | undefined)?.project_name ?? null,
  uuid: crypto.randomUUID,
  now: Date.now,
});
const agentSession = () => {
  const token = getDecryptedToken();
  return token ? `${plCoordinator.generation()}:${token}` : null;
};
const agentManifest: NonNullable<Parameters<typeof createAgentCommandExecutor>[0]['manifest']> = async projectId => {
  // Read-only: the project file is parsed, plug-in folder names are listed, nothing is written.
  // Shared by agent commands and the composer's sample suggestion.
  const row = getProjectById(projectId) as { project_name: string; file_path: string; daw_type: string | null } | undefined;
  if (!row) return { status: 'not_found', reason: 'Project not found in this Studio library.' };
  const files = getFilesByProject(projectId) as Array<{ file_name: string; file_path: string; role?: string | null; local_status?: string | null }>;
  const projectFolder = path.dirname(row.file_path);
  return buildManifestFromDisk({
    dawId: getAdapterForProject(row.daw_type, row.file_path).id,
    projectName: row.project_name,
    projectFilePath: row.file_path,
    indexedFiles: files.map(file => {
      const relative = path.relative(projectFolder, file.file_path);
      return {
        fileName: file.file_name,
        ...(relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? { relativePath: relative.split(path.sep).join('/') } : {}),
        role: file.role ?? null,
        status: file.local_status ?? null,
      };
    }),
    installedPlugins: await scanMacPluginFolders(),
  });
};
// The composer's matcher, read through the window (remoteIntentBridge.ts). One listener serves the
// phone's typed sentences and next_fixes, which offers a next command only when it routes exactly.
const rendererIntentMatcher = createRendererIntentMatcher({ getWindow: () => mainWindow, ipcMain });
// The composer's top hint for one project, read through the window the same way, for the companion's current_hint.
const rendererHintReader = createRendererHintReader({ getWindow: () => mainWindow, ipcMain });
// And the companion's dismiss_hint, recorded in the composer's own dismissal set in that window.
const rendererHintDismisser = createRendererHintDismisser({ getWindow: () => mainWindow, ipcMain });
// The published review notes read next_fixes, collaborator_activity and project_summary share. Through
// Note Insight, so a read here is also its chance to notice new notes; no request of its own.
const publishedReviewVersions = (projectId: string) =>
  notesSeen(projectId, noteInsight.observe(projectId, reviewNotes.publishedNotes(projectId), answer => Array.isArray(answer) ? answer : null));
// Return digest: one quiet hint when the producer comes back to a project with open fixes. It reads
// the fix list exactly as next_fixes does (insight log plus the notes read above) and measures nothing.
// That notes read is a real request, so returnDigest.ts keeps the window poll's 20 s per-project floor.
const returnDigest = createReturnDigest({
  now: () => Date.now(),
  session: agentSession,
  collect: async projectId => {
    const row = getProjectById(projectId) as { project_name?: string } | undefined;
    if (!row?.project_name) return null;
    const snapshot = insightLog.snapshot(projectId);
    const notes = await readNotes(() => publishedReviewVersions(projectId));
    return collectFixes({ projectName: row.project_name, snapshot, notes });
  },
  // Desktop composer only: not logged, so neither recent_insights nor the phone ever reads it.
  send: event => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('watcher:event', event); } catch { /* window closing */ }
  },
  log: message => mainLog(message),
});
// Hint dismissals kept across restarts for the signed-in account (insights/hintDismissalFile.ts): salted hashes and
// times only. Created on first use, after the user data folder is final.
let hintFile: HintDismissalFile | null = null;
const hintDismissalFile = () => hintFile ??= createHintDismissalFile({ dir: app.getPath('userData'), log: message => mainLog(message) });
const agentCommand = createAgentCommandExecutor({
    session: agentSession,
    insights: projectId => insightLog.snapshot(projectId),
    matchIntent: rendererIntentMatcher,
    currentHint: rendererHintReader,
    dismissHint: rendererHintDismisser,
    // Sign-out and account switches bump the generation; a routine token refresh does not.
    hintSession: () => (getDecryptedToken() ? String(plCoordinator.generation()) : null),
    // The companion dismissal cap holds across a restart too, for this account only.
    dismissalCaps: {
      load: projectId => hintDismissalFile().capTimes(rendererAccountHandle(), projectId),
      save: (projectId, times) => hintDismissalFile().saveCapTimes(rendererAccountHandle(), projectId, times),
    },
    project: id => {
      const row = getProjectById(id) as { project_name: string; file_path: string } | undefined;
      return row ? { name: row.project_name, source: row.file_path } : null;
    },
    roomContribution: async (projectId, author, track, current) => {
      const room = selectedAgentRoom(projectId);
      const token = getDecryptedToken();
      if (!token || !room) return { status: 'unavailable', reason: 'Open and bind the pinned Room first.' };
      return findRoomContribution(room, author, track, () => current() && selectedAgentRoom(projectId) === room,
        body => roomRequest(API_BASE, token, body), async (name, bytes) => {
          const root = path.join(app.getPath('userData'), 'room-receipts');
          await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
          const folder = await fs.promises.mkdtemp(path.join(root, 'wav-'));
          const filePath = path.join(folder, name);
          await fs.promises.writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
          return filePath;
        });
    },
    versions: id => getVersionsByProject(id, 'confirmed-project') as ReturnType<Parameters<typeof createAgentCommandExecutor>[0]['versions']>,
    versionHistory: id => getVersionsByProject(id, 'history') as ReturnType<Parameters<typeof createAgentCommandExecutor>[0]['versions']>,
    reviewVersions: publishedReviewVersions,
    // Sample Scout reads only Studio's own index: no network, no downloads. The read and ranking
    // run on the sample rank worker (about 110 ms of main-thread stall at 20,000 rows otherwise).
    sampleLibrary: () => getSampleLibraryFiles(),
    findSamples: request => sampleRankPool.find(request),
    // Mix Check measures indexed renders and references only; it never reads a caller-typed path.
    mixCheck: {
      projectFiles: id => getFilesByProject(id) as MixFileRow[],
      libraryFiles: () => getSampleLibraryFiles(),
    },
    // Take Review measures this project's indexed takes only, through the same analyser.
    takeReview: { projectFiles: id => getFilesByProject(id) as MixFileRow[] },
    // Mix Version Compare measures two of this project's indexed renders, one after the other.
    mixVersions: { projectFiles: id => getFilesByProject(id) as MixFileRow[] },
    // Note follow-up: the file Studio published a version from (its own publish record, signed-in
    // account only, resolved inside the project folder) and the same analyser over one stretch.
    noteFollowup: {
      published: (projectId, versionId) => publishedRenderFor(projectId, versionId),
      hash: async filePath => fileChecksum(filePath).catch(() => null),
      probe: filePath => probeMixFile(filePath),
      measure: (filePath, window) => analyzeMixFileOffThread(filePath, { ...window, priority: 'user' }),
    },
    // Send check: Bounce Insight's measurement of the same bytes when it has one, otherwise the analyser
    // at background priority (a whole file and the note's stretch), and this account's publish records.
    sendReadiness: {
      cachedAnalysis: (filePath, checksum) => bounceInsight.cached(filePath, checksum),
      analyze: filePath => analyzeMixFileOffThread(filePath, { priority: 'background' }),
      measure: (filePath, window) => analyzeMixFileOffThread(filePath, { ...window, priority: 'background' }),
      publishedAs: (projectId, checksum) => publishedAsForAccount(currentAccountId, accountId => getPublishRecordsByChecksum(accountId, projectId, checksum))
        ?.map(record => ({ versionNumber: record.version_number, fileName: record.preview_file_name, publishedAt: record.published_at })),
    },
    manifest: agentManifest,
    // Plugin chain recipes: reads the project file; the only write is the approved, verified recipe file.
    recipes: createRecipeService({
      project: projectId => {
        const row = getProjectById(projectId) as { project_name: string; file_path: string; daw_type: string | null } | undefined;
        return row ? { name: row.project_name, projectFilePath: row.file_path, dawId: getAdapterForProject(row.daw_type, row.file_path).id } : null;
      },
      // Received recipes are read from here as well as from project folders. Studio never writes to it.
      inboxFolder: path.join(app.getPath('music'), 'Wavi', 'Inbox'),
      installedPlugins: () => scanMacPluginFolders(),
    }),
    versionPair: (id, first, second) => getConfirmedProjectVersionPair(id, first, second) as ReturnType<Parameters<typeof createAgentCommandExecutor>[0]['versions']>,
    recentProjects: since => getRecentProjectRowsDb(since) as { id: string; project_name: string }[],
    openAbleton: async (source, current) => {
      if (process.platform !== 'darwin') return { status: 'unsupported', reason: 'Studio can verify Ableton sets on macOS only. Open the set manually, or retry on macOS with the Wavi control surface enabled.' };
      const target = validateSafePath(canonicalPathOrNull(source), { requireFile: true });
      if (!target.ok || path.extname(target.resolved).toLowerCase() !== '.als') {
        return { status: 'failed', reason: 'No authorized local Ableton set is available. Restore or index the project’s .als file first.' };
      }
      const observed = () => ({ summary: `Ableton Live confirmed the active set: ${path.basename(target.resolved)}.`, evidence: [path.basename(target.resolved)] });
      if (await abletonNoteSeek.matchesSet(target.resolved, current)) return observed();
      if (!current()) return { status: 'denied', reason: 'The Studio session changed.' };
      if (await shell.openPath(target.resolved)) return { status: 'failed', reason: 'The set could not be opened. Open the .als in Live and enable the Wavi control surface.' };
      const deadline = Date.now() + 8_000;
      while (current() && Date.now() < deadline) {
        if (await abletonNoteSeek.matchesSet(target.resolved, current)) return observed();
        await new Promise(resolve => setTimeout(resolve, 350));
      }
      return { status: 'failed', reason: 'Studio could not verify the active set. Open it in Live, enable the Wavi control surface, and retry.' };
    },
    files: id => getFilesByProject(id) as ReturnType<Parameters<typeof createAgentCommandExecutor>[0]['files']>,
    links: { preview: planPrivateLink, create: executePrivateLink, analytics: readLinkAnalytics },
    package: async id => {
      try {
        const result = await buildPortableHandoff({ projectId: id, targetDawType: 'fl-studio' }, true);
        if (!result.ok || !result.root || !result.assets?.length) return null;
        if (!result.files.every(file => fs.statSync(path.join(result.root, file)).isFile())) return null;
        return { root: result.root, assets: result.assets.length };
      } catch {
        return null;
      }
    },
});
// play_section is dispatched through the action executor (it routes authors to review notes), so the
// workflow runner calls the same entry a single command would.
let executeStudioAction: ReturnType<typeof createStudioActionExecutor>;
const runWorkflow = createWorkflowRunner({
  session: agentSession,
  execute: async (tool, args, context) => {
    // A phone's run calls the executor's remote form directly, as a single remote command would,
    // so a preview step returns its text with no approval token. Only remote read-only tools get here.
    if (context.remote) {
      return REMOTE_READ_ONLY_TOOLS.has(tool) ? agentCommand(tool, args, { remote: true })
        : { status: 'denied', reason: 'Studio Remote does not offer this step.' };
    }
    const result = await executeStudioAction({ version: 1, tool, arguments: args });
    return 'receipt' in result || 'approval' in result || 'reason' in result ? result as AgentCommandResult
      : result.status === 'seek_verified'
        ? { status: 'verified', receipt: { tool, projectId: args.projectId as string, summary: 'The DAW confirmed playback at the note.', evidence: [] } }
      : result.status === 'opened_player'
        ? { status: 'verified', receipt: { tool, projectId: args.projectId as string, summary: 'Sent the note to the browser player. Press Play there; playback isn’t verified.', evidence: [] } }
        : { status: 'failed', reason: 'Studio could not verify this step.' };
  },
});
executeStudioAction = createStudioActionExecutor({
  navigateToComment: reviewNotes.execute,
  pinnedReviewVersion: projectId => selectedAgentRoom(projectId)?.versionId,
  playSection: reviewNotes.playSection,
  playLatestMix: reviewNotes.playLatestMix,
  runSavedSkill: savedSkills.execute,
  agentCommand,
  runWorkflow,
});
ipcMain.handle('skills:list', () => savedSkills.list());
ipcMain.handle('skills:create', (_e, input: unknown) => savedSkills.create(input));
ipcMain.handle('actions:execute', (_e, input: unknown) => executeStudioAction(input));
ipcMain.handle('agent:selectProject', (event, projectId: unknown, shownProjectId?: unknown) => {
  const contents = mainWindow?.webContents;
  if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame || !getDecryptedToken()) return;
  const known = (value: unknown): value is string | null => value === null || (typeof value === 'string' && value.length <= 128 && !!getProjectById(value));
  if (known(projectId)) agentSelectedProjectId = projectId;
  // The project the composer shows, which is also the only one when nothing is picked. A change can
  // bring one return digest; it reads the fix list in the background and never blocks this answer.
  if (shownProjectId !== undefined && known(shownProjectId)) void returnDigest.shown(shownProjectId);
});
// A quiet, one-line sample suggestion for the composer. Read-only: Studio's index and the
// project file only. Returns null rather than guessing; the renderer never runs it on its own.
ipcMain.handle('agent:sampleSuggestion', async (event, projectId: unknown) => {
  const contents = mainWindow?.webContents;
  if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) return null;
  const session = agentSession();
  if (!session || typeof projectId !== 'string' || projectId.length > 128 || !getProjectById(projectId)) return null;
  try {
    const library = getSampleLibraryFiles();
    const manifest = await agentManifest(projectId);
    if (agentSession() !== session || !('schema' in manifest)) return null;
    const context = sessionContextFromManifest(manifest, projectId, library.filter(file => file.project_id === projectId));
    return proactiveSampleSuggestion(context, library);
  } catch {
    return null;
  }
});
// "From your phone": list, take and dismiss only. Take returns the desktop preview action for the
// composer to run through actions:execute like a typed command; it never runs or approves anything.
// There is no add here, so the window cannot put items in the list.
const fromMainWindow = (event: Electron.IpcMainInvokeEvent) => {
  const contents = mainWindow?.webContents;
  return !!contents && event.sender === contents && event.senderFrame === contents.mainFrame && !!getDecryptedToken();
};
ipcMain.handle('handoff:list', event => fromMainWindow(event) ? phoneHandoff.list() : []);
ipcMain.handle('handoff:take', (event, id: unknown) => fromMainWindow(event)
  ? phoneHandoff.take(id) : { status: 'denied', reason: 'Sign in to Wavi Studio first.' });
ipcMain.handle('handoff:dismiss', (event, id: unknown) => fromMainWindow(event) && phoneHandoff.dismiss(id));
// The window's hint dismissals, kept across restarts for the signed-in account (insights/hintDismissalFile.ts). The
// window sends salted hashes and times only; anything else is dropped. A save for another account than the current one
// (one racing an account switch) writes nothing.
ipcMain.handle('hints:loadDismissals', event => fromMainWindow(event) ? hintDismissalFile().load(rendererAccountHandle()) : { account: null });
ipcMain.handle('hints:saveDismissals', (event, account: unknown, payload: unknown) =>
  fromMainWindow(event) && hintDismissalFile().save(rendererAccountHandle(), account, payload));
let voiceInFlight = false;
ipcMain.handle('agent:transcribe', async (event, input: unknown) => {
  const token = getDecryptedToken();
  if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame || !token || voiceInFlight) {
    return { reason: 'Local voice is unavailable. Type your command instead.' };
  }
  const generation = plCoordinator.generation();
  voiceInFlight = true;
  try {
    const result = await transcribeAgentVoice(input);
    return generation === plCoordinator.generation() && token === getDecryptedToken()
      ? result : { reason: 'The Studio session changed.' };
  } finally { voiceInFlight = false; }
});

/** Raw desktop POST returning the full response (status/json/threw) for the service. */
async function postDesktopAction(token: string, action: string, body: Record<string, unknown>): Promise<DesktopResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(DESKTOP_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Desktop-Action': action },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  } catch {
    return { status: 0, json: {}, threw: true };
  } finally {
    clearTimeout(timer);
  }
}

/** The renderer-visible form of the active account: opaque handle, never the DID. */
function rendererAccountHandle(): string | null {
  return currentAccountId ? toRendererAccountHandle(currentAccountId) : null;
}

/** Record the server-authoritative account DID (main-only). A DID change is an
 *  account switch: invalidate in-flight work and tell the renderer via the
 *  OPAQUE handle only — the DID itself never crosses the IPC boundary. */
function captureAccountId(did: string, token: string) {
  if (did && did !== currentAccountId) {
    const account = toRendererAccountHandle(did);
    if (!rememberVerifiedProfileOwner(profileSession, { token, owner: account })) return;
    const initial = currentAccountId === null;
    if (!initial) agentSelectedProjectId = null;
    if (currentAccountId) { plCoordinator.bumpGeneration(); savedSkills.invalidate(); } // account switch mid-session
    if (currentAccountId) assistantLinkRefs.clear();
    if (currentAccountId) { multiplayerRefs.clear(); contributionOps.clear(); bounceInsight.reset(); stemInsight.reset(); takeInsight.reset(); missingOnSave.reset(); sampleInsight.reset(); noteInsight.reset(); followupHint.reset(); insightLog.reset(); returnDigest.reset(); phoneHandoff.reset(); hintDismissalFile().clear(); }
    currentAccountId = did;
    mainWindow?.webContents.send('auth:account', { accountId: toRendererAccountHandle(did), initial });
  }
}

/** Strip the DID from rows before they cross to the renderer (opaque handle instead). */
function toRendererRows(rows: any[]): any[] {
  return rows.map((r) => ({ ...r, account_id: r.account_id ? toRendererAccountHandle(r.account_id) : null }));
}

function plServiceDeps(token: string): ProjectLinkServiceDeps {
  return { postDesktop: (action, body) => postDesktopAction(token, action, body), isOnline: () => net.isOnline() };
}

async function verifyDesktopAccount(token: string): Promise<string | null> {
  const identity = await postDesktopAction(token, 'list-project-links', { limit: 1 });
  const accountId = (identity.json as { accountId?: unknown } | undefined)?.accountId;
  return identity.status === 200 && typeof accountId === 'string' && accountId ? accountId : null;
}

// List + reconcile the local cache against server truth for the active account.
// No token → no network request at all. In-flight dedup per filter; a logout /
// account switch mid-flight marks the result stale → nothing is persisted.
ipcMain.handle('projectLinks:reconcile', async (_e, filter?: { projectId?: string; versionId?: string }) => {
  const token = getDecryptedToken();
  if (!token) return { error: 'Not authenticated', reason: 'unauthorized' };
  const f = filter ?? {};
  const { stale, value: res } = await plCoordinator.runReconcile(
    JSON.stringify({ p: f.projectId ?? null, v: f.versionId ?? null }),
    () => listProjectLinksAll(plServiceDeps(token), f),
  );
  if (stale) return { error: 'Session changed — result discarded.', reason: 'stale-session' };
  if (res.kind === 'failure') return { error: res.message ?? res.reason, reason: res.reason };
  captureAccountId(res.accountId, token);
  const db = require('./db');
  const cached = (db.getLinks() as any[]).map((r) => ({
    tracking_id: r.tracking_id, account_id: r.account_id ?? null, revoked_at: r.revoked_at ?? null,
    project_id: r.project_id ?? null, version_id: r.version_id ?? null,
  }));
  // Filter-scoped: a filtered listing can never flag another project's rows.
  const ops = planReconciliation(res.accountId, res.records, cached, res.pageComplete, f);
  let applied = 0, flagged = 0;
  for (const op of ops) {
    if (op.op === 'apply') {
      db.applyAuthoritativeLink({
        tracking_id: op.item.trackingId, account_id: op.item.ownerAccountId,
        project_version_id: op.item.projectVersionId, revoked: op.item.status === 'revoked',
        expires_at: op.item.expiresAt,
      });
      applied++;
    } else { flagged++; }
  }
  return { accountId: rendererAccountHandle(), applied, reconciliationNeeded: flagged, total: res.records.length, pageComplete: res.pageComplete };
});

// Account-scoped rows for the renderer (active account only; legacy separated).
// Rows are DID-stripped: account_id is replaced with the opaque handle.
ipcMain.handle('projectLinks:getScoped', () => {
  try {
    const db = require('./db');
    const owner = draftOwner();
    const scoped = currentAccountId ? toRendererRows(db.getLinksForAccount(currentAccountId)) : owner
      ? toRendererRows(db.getLinks()).filter(row => row.account_id === owner && row.version_id && row.kind === 'project') : [];
    return {
      accountId: rendererAccountHandle(),
      scoped,
      legacy: toRendererRows(db.getLegacyUnscopedLinks()),
    };
  } catch { return { accountId: rendererAccountHandle(), scoped: [], legacy: [] }; }
});

// Authoritative create — persists account_id ONLY after server confirmation.
// Create is NOT idempotent: one in-flight request per normalized configuration
// (double-click shares the promise); no automatic retry; a thrown/aborted fetch
// is `create-outcome-unknown` (recovery = reconcile); a session change
// mid-flight discards the response without persisting.
// THE authoritative create. Both the IPC handler and the assistant tool call
// this one function — a single execution path per capability.
async function projectLinksCreateAuthoritative(opts: {
  projectId: string; projectVersionId?: string; allowDownload?: boolean; expiresAt?: string | null; collaboratorMode?: 'view' | 'comment';
}): Promise<{ ok: true; trackingId: string; url: string; accountId: string } | { ok: false; reason: string; message?: string }> {
  const token = getDecryptedToken();
  if (!token) return { ok: false, reason: 'unauthorized', message: 'Not authenticated' };
  if (!opts.projectVersionId) {
    const local = (getProjects() as Array<{ id: string; cloud_id?: string }>).find(p => p.cloud_id === opts.projectId || p.id === opts.projectId);
    if (local && getProjectShareExclusions(local.id).length) {
      const created = await createLocalProjectLink({ ...opts, projectId: local.id });
      if (!created.trackingId || !created.linkUrl || !currentAccountId) {
        return { ok: false, reason: created.reason ?? 'rejected', message: created.error };
      }
      return { ok: true, trackingId: created.trackingId, url: created.linkUrl, accountId: currentAccountId };
    }
  }
  const { stale, value: r } = await plCoordinator.runCreate(
    normalizeCreateKey(opts),
    () => createProjectLinkFlow(plServiceDeps(token), opts),
  );
  if (stale) {
    // The link may exist server-side under the previous session — never persist
    // under the new one; recovery is the authoritative listing.
    return { ok: false, reason: 'stale-session', message: 'Session changed while creating — refresh Links to check the result.' };
  }
  if (r.kind === 'failure') return { ok: false, reason: r.reason, message: r.message };
  captureAccountId(r.accountId, token);
  const url = `${WEB_BASE}/project-link/${r.item.trackingId}`;
  try {
    require('./db').recordLink({
      tracking_id: r.item.trackingId, kind: 'project', project_id: opts.projectId,
      version_id: r.item.projectVersionId, url,
      allow_download: r.item.permissions.allowDownload !== false,
      collaborator_mode: (r.item.permissions.collaboratorMode as string) ?? 'view',
      expires_at: r.item.expiresAt, account_id: r.accountId,
    });
  } catch (e) { mainLog(`[projectLinks] record create failed: ${(e as any)?.message}`); }
  return { ok: true, trackingId: r.item.trackingId, url, accountId: r.accountId };
}

/** THE authoritative revoke (by canonical trackingId). Shared by IPC + assistant. */
async function projectLinksRevokeAuthoritative(trackingId: string):
  Promise<{ ok: true; alreadyRevoked: boolean; accountId: string } | { ok: false; reason: string; message?: string }> {
  const token = getDecryptedToken();
  if (!token) return { ok: false, reason: 'unauthorized', message: 'Not authenticated' };
  const r = await revokeProjectLinkFlow(plServiceDeps(token), trackingId);
  if (r.kind === 'failure') return { ok: false, reason: r.reason, message: r.message };
  captureAccountId(r.accountId, token);
  try { require('./db').markLinkRevokedForAccount(trackingId, r.accountId); } catch { /* best effort */ }
  return { ok: true, alreadyRevoked: r.alreadyRevoked, accountId: r.accountId };
}

ipcMain.handle('projectLinks:create', async (_e, opts: {
  projectId: string; projectVersionId?: string; allowDownload?: boolean; expiresAt?: string | null; collaboratorMode?: 'view' | 'comment';
}) => {
  const r = await projectLinksCreateAuthoritative(opts);
  if (!r.ok) return { error: r.message ?? r.reason, reason: r.reason };
  return { ok: true, accountId: rendererAccountHandle(), trackingId: r.trackingId, url: r.url };
});

// Authoritative revoke — verifies ownership server-side; marks local on confirm.
// (Revoke IS idempotent server-side — alreadyRevoked — so no outcome-unknown.)
ipcMain.handle('projectLinks:revoke', async (_e, opts: { trackingId: string }) => {
  const r = await projectLinksRevokeAuthoritative(opts.trackingId);
  if (!r.ok) return { error: r.message ?? r.reason, reason: r.reason };
  return { ok: true, accountId: rendererAccountHandle(), alreadyRevoked: r.alreadyRevoked };
});

// ── Multiplayer v1 (P3-4 desktop foundation) ─────────────────────────────────
// Same locked transport as Project Links (postDesktopAction → /api/desktop).
// Renderer-facing rules, enforced here rather than in the UI:
//   · no canonical DID, token, membership/contribution id or server error text
//     crosses the boundary — only opaque refs + a typed reason + safe copy;
//   · every mutation resolves its target from an opaque ref bound to the ACTIVE
//     account + session epoch, so a stale or cross-account ref cannot act;
//   · nothing is fabricated: a failure is a typed failure, never a fake success.
// The three multiplayer ASSISTANT tools stay blocked in this task — none of the
// handlers below is exposed to the model.

function mpDeps(token: string): MultiplayerServiceDeps {
  return { postDesktop: (action, body) => postDesktopAction(token, action, body), isOnline: () => net.isOnline() };
}

/** Uniform renderer-safe failure: typed reason + safe copy, never server text. */
function mpFailure(reason: string) {
  return { error: MULTIPLAYER_FAILURE_MESSAGE[reason] ?? 'That action could not be completed.', reason };
}

function mpAuth(): { token: string } | { error: ReturnType<typeof mpFailure> } {
  const token = getDecryptedToken();
  if (!token) return { error: mpFailure('unauthorized') };
  return { token };
}

ipcMain.handle('multiplayer:listCollaborators', async (_e, opts: { projectId: string; limit?: number }) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const epochAtStart = plCoordinator.generation();
  const res = await listCollaboratorsAll(mpDeps(a.token), { projectId: opts.projectId, limit: opts.limit });
  if (res.kind === 'failure') return mpFailure(res.reason);
  if (plCoordinator.generation() !== epochAtStart) return mpFailure('stale-session');
  captureAccountId(res.accountId, a.token);
  const collaborators = res.records.map((m) =>
    toSafeMembership(
      multiplayerRefs.mint({
        kind: 'member', serverId: m.membershipId, accountId: res.accountId,
        projectId: m.projectId, epoch: plCoordinator.generation(),
      }),
      m,
    ),
  );
  return { ok: true, accountId: rendererAccountHandle(), collaborators, pageComplete: res.pageComplete };
});

ipcMain.handle('multiplayer:listActivity', async (_e, opts: { projectId: string; limit?: number }) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const epochAtStart = plCoordinator.generation();
  const res = await listActivityAll(mpDeps(a.token), { projectId: opts.projectId, limit: opts.limit });
  if (res.kind === 'failure') return mpFailure(res.reason);
  if (plCoordinator.generation() !== epochAtStart) return mpFailure('stale-session');
  captureAccountId(res.accountId, a.token);
  return {
    ok: true,
    accountId: rendererAccountHandle(),
    events: res.records.map(toSafeActivity),
    pageComplete: res.pageComplete,
    // Honest: a newer server event type we cannot describe was skipped, not shown raw.
    skippedUnknownEvents: res.droppedUnknown,
  };
});

/**
 * P3-4-CL · The authoritative contribution queue for a project.
 *
 * Replaces the session-only view: the server decides visibility (owner sees all,
 * a contributor sees only their own), so the desktop never re-filters. Each row
 * gets a `pcontrib_…` ref bound to the active account/project/epoch, which is
 * the only handle the renderer and the review controls ever use.
 *
 * NOTE: `mapContribution` carries no contributor identity, so a row cannot say
 * WHO submitted it — recorded as a follow-up gap rather than guessed at.
 */
ipcMain.handle('multiplayer:listContributions', async (_e, opts: {
  projectId: string; state?: string | null; limit?: number;
}) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  if (opts?.state != null && !isContributionStateFilter(opts.state)) {
    // The server 400s on an unknown state; fail locally instead of spending a request.
    return { error: 'That contribution filter is not supported.', reason: 'rejected' };
  }
  const epochAtStart = plCoordinator.generation();
  const res = await listContributionsAll(mpDeps(a.token), {
    projectId: opts.projectId,
    state: opts?.state != null && isContributionStateFilter(opts.state) ? opts.state : null,
    limit: opts?.limit,
  });
  if (res.kind === 'failure') return mpFailure(res.reason);
  if (plCoordinator.generation() !== epochAtStart) return mpFailure('stale-session');
  captureAccountId(res.accountId, a.token);
  const contributions = res.records.map((c) =>
    toSafeContribution(
      multiplayerRefs.mint({
        kind: 'contrib', serverId: c.contributionId, accountId: res.accountId,
        projectId: c.projectId, epoch: plCoordinator.generation(),
      }),
      c,
    ),
  );
  return {
    ok: true, accountId: rendererAccountHandle(), contributions, pageComplete: res.pageComplete,
  };
});

/**
 * P3-4-ID · Resolve a human-entered identifier into an inviteable target.
 *
 * The user types an email or @handle. The server answers with an OPAQUE,
 * project-scoped, 10-minute capability plus display-only fields. The target's
 * DID, email and handle never come back, and the `invt_…` capability itself
 * never crosses to the renderer — it is held here behind a `pinvite_…` ref.
 *
 * `resolved: false` is a single, deliberately uninformative state: the server
 * makes "no such account" and "not discoverable" indistinguishable, and this
 * handler must not add any signal that would separate them.
 *
 * Rate-limited server-side (10 per 15 min per owner+project), so this must only
 * ever run from an explicit user action — never a background or automatic search.
 */
ipcMain.handle('multiplayer:resolveInviteTarget', async (_e, opts: { projectId: string; identifier: string }) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const epochAtStart = plCoordinator.generation();
  const res = await resolveInviteTargetFlow(mpDeps(a.token), {
    projectId: opts?.projectId ?? '', identifier: opts?.identifier ?? '',
  });
  if (res.kind === 'failure') {
    return res.reason === 'rejected' && res.message
      ? { error: res.message, reason: 'rejected' }
      : mpFailure(res.reason);
  }
  if (plCoordinator.generation() !== epochAtStart) return mpFailure('stale-session');
  captureAccountId(res.accountId, a.token);
  if (res.kind === 'unresolved') {
    return { ok: true, resolved: false, message: INVITE_TARGET_UNRESOLVED_MESSAGE };
  }
  const ref = multiplayerRefs.mint({
    kind: 'invite',
    serverId: res.inviteTarget,          // opaque capability, main-process only
    accountId: res.accountId,
    projectId: opts.projectId,
    epoch: plCoordinator.generation(),
    expiresAtMs: res.expiresAtMs,
  });
  return {
    ok: true,
    resolved: true,
    target: toSafeInviteTarget(ref, opts.projectId, res.display, res.expiresAtMs),
  };
});

/**
 * Invite a collaborator using a resolved target ref.
 *
 * The renderer and the model only ever pass `pinvite_…`; the canonical DID is
 * never handled by the invite UX. The ref is spent on success so the same
 * lookup cannot be silently reused after the server capability is consumed.
 */
ipcMain.handle('multiplayer:inviteCollaborator', async (_e, opts: {
  projectId: string; targetRef: string; role: 'view' | 'comment'; canContribute?: boolean;
}) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const r = multiplayerRefs.resolve(opts?.targetRef, {
    kind: 'invite', accountId: currentAccountId, epoch: plCoordinator.generation(), projectId: opts?.projectId,
  });
  if (!r.ok) {
    return {
      error: MULTIPLAYER_FAILURE_MESSAGE[r.reason] ?? 'That collaborator lookup is no longer valid.',
      reason: r.reason,
    };
  }
  const res = await inviteCollaboratorFlow(mpDeps(a.token), {
    projectId: opts.projectId,
    inviteTarget: r.binding.serverId,
    role: opts.role,
    canContribute: opts.canContribute === true,
  });
  if (res.kind === 'failure') {
    // A locally-rejected role/target carries its own precise explanation.
    return res.reason === 'rejected' && res.message ? { error: res.message, reason: 'rejected' } : mpFailure(res.reason);
  }
  // The server capability is single-use in effect; drop our handle to it.
  multiplayerRefs.forget(opts.targetRef);
  captureAccountId(res.accountId, a.token);
  const ref = multiplayerRefs.mint({
    kind: 'member', serverId: res.membership.membershipId, accountId: res.accountId,
    projectId: res.membership.projectId, epoch: plCoordinator.generation(),
  });
  return {
    ok: true, accountId: rendererAccountHandle(),
    collaborator: toSafeMembership(ref, res.membership), alreadyInvited: res.alreadyInvited,
  };
});

/** Resolve an opaque member ref to its server id under the active session. */
function resolveMemberRef(ref: unknown, projectId?: string | null) {
  return multiplayerRefs.resolve(ref, {
    kind: 'member', accountId: currentAccountId, epoch: plCoordinator.generation(), projectId,
  });
}
function resolveContribRef(ref: unknown, projectId?: string | null) {
  return multiplayerRefs.resolve(ref, {
    kind: 'contrib', accountId: currentAccountId, epoch: plCoordinator.generation(), projectId,
  });
}

ipcMain.handle('multiplayer:respondInvite', async (_e, opts: { ref: string; accept: boolean }) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const r = resolveMemberRef(opts.ref);
  if (!r.ok) return { error: 'That invitation is no longer available.', reason: r.reason };
  const res = await respondInviteFlow(mpDeps(a.token), { membershipId: r.binding.serverId, accept: opts.accept });
  if (res.kind === 'failure') return mpFailure(res.reason);
  captureAccountId(res.accountId, a.token);
  return {
    ok: true, accountId: rendererAccountHandle(),
    collaborator: toSafeMembership(opts.ref, res.membership),
    accepted: res.accepted, alreadyResponded: res.alreadyResponded,
  };
});

/** Remove a collaborator — or leave the project yourself; the server decides. */
ipcMain.handle('multiplayer:revokeCollaborator', async (_e, opts: { ref: string }) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const r = resolveMemberRef(opts.ref);
  if (!r.ok) return { error: 'That collaborator is no longer available.', reason: r.reason };
  // The locked handler needs BOTH ids; projectId comes from the ref's own
  // binding, so a caller can never revoke across projects.
  const res = await revokeCollaboratorFlow(mpDeps(a.token), {
    projectId: r.binding.projectId, membershipId: r.binding.serverId,
  });
  if (res.kind === 'failure') return mpFailure(res.reason);
  captureAccountId(res.accountId, a.token);
  return {
    ok: true, accountId: rendererAccountHandle(),
    collaborator: toSafeMembership(opts.ref, res.membership), alreadyRevoked: res.alreadyRevoked,
  };
});

/**
 * Submit a child version as a CONTRIBUTION.
 *
 * Uses the single publish manifest builder, then adds only the contribution
 * fields. The operation key is acquired from the ledger BEFORE the request and
 * kept until the outcome is known, so an interrupted submit is retried with the
 * SAME key — the server replays it (`alreadySubmitted`) instead of creating a
 * second contribution. `sourceRestoreId` is never sent (it is a local row id).
 */
// THE authoritative contribution publish. Both the IPC handler and the
// assistant tool call this one function — a single execution path.
async function publishContributionAuthoritative(opts: {
  localProjectId: string; parentVersionId?: string | null; contributorNote?: string | null;
}): Promise<
  | { ok: true; contribution: ReturnType<typeof toSafeContribution> | null; alreadySubmitted: boolean; state: string }
  | { ok: false; reason: string; message?: string }
> {
  const token = getDecryptedToken();
  if (!token) return { ok: false, reason: 'unauthorized' };
  const built = await buildPublishManifestBody(opts.localProjectId, getProjectShareExclusions(opts.localProjectId));
  if ('error' in built) return { ok: false, reason: 'rejected', message: built.error };
  if (getDecryptedToken() !== token) return { ok: false, reason: 'stale-session' };

  const cloudProjectId = String(built.body.projectId ?? '');
  const parentVersionId = opts.parentVersionId ?? (built.body.parentVersionId as string | null);
  if (!parentVersionId) {
    return { ok: false, reason: 'rejected', message: 'This project has no parent version to contribute to.' };
  }

  const seed = { projectId: cloudProjectId, parentVersionId, localProjectId: opts.localProjectId };
  const op = contributionOps.acquire(seed);
  const epochAtStart = plCoordinator.generation();

  const res = await publishContributionFlow(mpDeps(token), {
    projectId: cloudProjectId,
    parentVersionId,
    operationKey: op.operationKey,
    clientCorrelationId: op.operationKey,
    contributorNote: opts.contributorNote ?? null,
    manifest: built.body,
  });

  if (res.kind === 'failure') {
    // Keep the key ONLY while the outcome is genuinely unknown; a terminal
    // rejection releases it so a corrected submit is a fresh operation.
    if (res.reason !== 'contribution-outcome-unknown') contributionOps.release(seed);
    return { ok: false, reason: res.reason, message: res.message };
  }
  contributionOps.release(seed);
  if (plCoordinator.generation() !== epochAtStart) return { ok: false, reason: 'stale-session' };
  captureAccountId(res.accountId, token);

  const contribution = res.contribution
    ? toSafeContribution(
        multiplayerRefs.mint({
          kind: 'contrib', serverId: res.contribution.contributionId, accountId: res.accountId,
          projectId: res.contribution.projectId, epoch: plCoordinator.generation(),
        }),
        res.contribution,
      )
    : null;

  return {
    ok: true,
    contribution,
    alreadySubmitted: res.alreadySubmitted,
    state: contribution?.state ?? 'submitted',
  };
}

/**
 * Submit a child version as a CONTRIBUTION.
 *
 * Uses the single publish manifest builder, then adds only the contribution
 * fields. The operation key is acquired from the ledger BEFORE the request and
 * kept until the outcome is known, so an interrupted submit is retried with the
 * SAME key — the server replays it (`alreadySubmitted`) instead of creating a
 * second contribution. `sourceRestoreId` is never sent (it is a local row id).
 */
ipcMain.handle('multiplayer:publishContribution', async (_e, opts: {
  localProjectId: string; parentVersionId?: string | null; contributorNote?: string | null;
}) => {
  const r = await publishContributionAuthoritative(opts);
  if (!r.ok) {
    return r.reason === 'rejected' && r.message ? { error: r.message, reason: 'rejected' } : mpFailure(r.reason);
  }
  return {
    ok: true, accountId: rendererAccountHandle(), contribution: r.contribution,
    // True when the server replayed the operation key — this is the ORIGINAL
    // submission, not a second one. The UI must say "already submitted".
    alreadySubmitted: r.alreadySubmitted,
  };
});

// Accept / reject. The locked contract carries NO reviewer note, so none is
// accepted here — silently dropping something a reviewer typed would be worse
// than not offering the field.
ipcMain.handle('multiplayer:respondContribution', async (_e, opts: { ref: string; accept: boolean }) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const r = resolveContribRef(opts.ref);
  if (!r.ok) return { error: 'That contribution is no longer available.', reason: r.reason };
  const res = await respondContributionFlow(mpDeps(a.token), {
    contributionId: r.binding.serverId, accept: opts.accept,
  });
  if (res.kind === 'failure') return mpFailure(res.reason);
  captureAccountId(res.accountId, a.token);
  return {
    ok: true, accountId: rendererAccountHandle(),
    contribution: toSafeContribution(opts.ref, res.contribution), alreadyResolved: res.alreadyResolved,
  };
});

ipcMain.handle('multiplayer:withdrawContribution', async (_e, opts: { ref: string }) => {
  const a = mpAuth();
  if ('error' in a) return a.error;
  const r = resolveContribRef(opts.ref);
  if (!r.ok) return { error: 'That contribution is no longer available.', reason: r.reason };
  const res = await withdrawContributionFlow(mpDeps(a.token), { contributionId: r.binding.serverId });
  if (res.kind === 'failure') return mpFailure(res.reason);
  captureAccountId(res.accountId, a.token);
  return {
    ok: true, accountId: rendererAccountHandle(),
    contribution: toSafeContribution(opts.ref, res.contribution), alreadyResolved: res.alreadyResolved,
  };
});

ipcMain.handle('project:getCloudFiles', async (_e, opts: { cloudProjectId: string }) => {
  const token = getDecryptedToken();
  if (!token) return { error: 'Not authenticated' };
  return desktopApiPost(token, 'get-project-files', { projectId: opts.cloudProjectId });
});

// Open-project deep link: supports wavi://open-project/:token AND
// wavi://open-project?share=:token (recipient-facing form used by the
// Project Link page's "Open in Wavi Studio" button).
// Queued by the same cold-launch mechanism as the auth callback.
const processedOpenProjectTokens = new Set<string>(); // replay guard, mirrors auth's
let pendingOpenProjectToken: string | null = null;

ipcMain.handle('project:takeOpenLink', () => {
  const token = pendingOpenProjectToken;
  pendingOpenProjectToken = null;
  return token;
});

function queueOrHandleOpenProject(url: string) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${PROTOCOL_SCHEME}:`) return;
    if (parsed.hostname !== 'open-project') return;
    const pathToken = parsed.pathname.replace(/^\//, '').split('/')[0];
    const queryToken = parsed.searchParams.get('share');
    const token = queryToken || pathToken;
    if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) return;

    const replayKey = crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
    // Note: unlike auth tokens, the SAME project-link token is legitimately
    // reused across multiple opens (a recipient may open the same link many
    // times) — we only guard against a rapid duplicate firing (e.g. macOS
    // delivering the same open-url event twice), not repeat legitimate use.
    if (processedOpenProjectTokens.has(replayKey)) {
      authLog('open-project-rapid-duplicate-ignored');
      return;
    }
    processedOpenProjectTokens.add(replayKey);
    setTimeout(() => processedOpenProjectTokens.delete(replayKey), 5000);

    authLog('open-project-deep-link', { token: token.slice(0, 8) + '…' });
    pendingOpenProjectToken = token;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('project:open-link', { token });
    }
  } catch (e) {
    mainLog(`[open-project] parse error: ${(e as any)?.message}`);
  }
}

// ── Project Link Restore ─────────────────────────────────────────────────────

// Resolve a share token → manifest (no auth required).
async function resolveRestoreLink(token: string): Promise<Record<string, unknown>> {
  try {
    const res = await fetch(`${API_BASE}/desktop/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Desktop-Action': 'resolve-project-link' },
      body: JSON.stringify({ token }),
    });
    const data = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) return { error: data?.error ?? `HTTP ${res.status}`, status: res.status };
    return data;
  } catch (e: any) {
    return { error: e?.message ?? 'Network error' };
  }
}
ipcMain.handle('restore:resolve', (_e, token: string) => resolveRestoreLink(token));

// Check if this share token has already been restored locally.
ipcMain.handle('restore:checkExisting', (_e, shareId: string) => {
  return getRestoredProjectByShare(shareId);
});

// Let the user pick a destination folder for the restored project.
ipcMain.handle('restore:pickDestination', async (_e, defaultName: string) => {
  if (!mainWindow) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose restore location',
    message: `Where should "${defaultName}" be saved?`,
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: 'Restore Here',
  });
  if (canceled || !filePaths[0]) return null;
  return filePaths[0];
});

// ── restore:start ────────────────────────────────────────────────────────────
// Downloads the Project Pack ZIP for a share token, extracts it safely (with
// zip-slip protection), verifies every file's SHA-256 hash, persists the
// restore record, then returns the path to the DAW project file.
//
// Progress is sent via 'restore:progress' events on the mainWindow webContents.
// Errors are returned in the resolved value so the UI can classify them.

function sendRestoreProgress(evt: string, payload: Record<string, unknown>) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('restore:progress', { evt, ...payload });
  }
}


ipcMain.handle('restore:start', async (_e, opts: {
  token: string;
  destinationFolder: string;
  portable?: boolean;
  portableTarget?: 'fl-studio';
}) => {
  const { token, destinationFolder, portable, portableTarget } = opts;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return { error: 'permission_denied', detail: 'Invalid Project Link.' };
  }
  const authorized = await resolveRestoreLink(token);
  if (authorized.error) {
    return { error: authorized.status === 403 ? 'permission_denied' : authorized.status === 410 ? 'expired_link' : 'network', detail: authorized.error };
  }
  const manifest = authorized as {
    shareId: string; projectId: string; versionId: string; ownerUserId?: string;
    collaboratorMode?: string; parentVersionId?: string; fileCount: number; totalSize: number;
    project?: { name?: string; bpm?: number };
    version?: { daw?: string; bpm?: number; version_number?: number; synced_at?: string };
    compatibility?: { daw?: string } & HandoffSourceMetadata;
    files: RecipientFile[];
  };
  const { shareId, projectId, versionId, ownerUserId, collaboratorMode,
          parentVersionId, fileCount, totalSize, files } = manifest;
  if (!Array.isArray(files)) return { error: 'extraction_failure', detail: 'The link did not return an authorized manifest.' };
  const projectName = manifest.project?.name ?? 'Wavi Project';
  const dawType = manifest.version?.daw ?? manifest.compatibility?.daw;

  // Sanitize project name for use as directory name
  const safeName = projectName.replace(/[^\w\s\-().]/g, '').trim().replace(/^[.]+$/, '') || 'Restored-Project';
  let finalDir: string;
  try {
    finalDir = portable ? fs.mkdtempSync(path.join(app.getPath('temp'), 'wavi-portable-source-'))
      : reserveRestoreDirectory(destinationFolder, safeName);
  } catch (e: any) {
    return { error: 'extraction_failure', detail: `Could not create project directory: ${e.message}` };
  }

  try {
  sendRestoreProgress('download_start', { totalSize, fileCount });

  // Download the ZIP
  let zipBuffer: Buffer;
  try {
    // API_BASE = https://host/api — strip /api suffix to get the web origin
    const webOrigin = API_BASE.replace(/\/api\/?$/, '');
    const downloadUrl = `${webOrigin}/api/project-link/${token}/download`;
    const resp = await fetch(downloadUrl, { signal: AbortSignal.timeout(300_000) });
    if (!resp.ok) {
      if (resp.status === 403) return { error: 'permission_denied', detail: 'Download not permitted for this link' };
      if (resp.status === 410) return { error: 'expired_link', detail: 'This project link has expired' };
      if (resp.status === 404) return { error: 'missing_asset', detail: 'Project archive not found' };
      return { error: 'network', detail: `HTTP ${resp.status}` };
    }
    const arrayBuf = await resp.arrayBuffer();
    zipBuffer = Buffer.from(arrayBuf);
    sendRestoreProgress('download_complete', { downloadedBytes: zipBuffer.length });
  } catch (e: any) {
    if (e?.name === 'TimeoutError') return { error: 'network', detail: 'Download timed out' };
    return { error: 'network', detail: e?.message ?? 'Download failed' };
  }

  sendRestoreProgress('extract_start', {});

  // Extract ZIP with zip-slip protection (no native unzip — we parse in-process)
  let dawProjectPath: string | null = null;
  const extractedFiles: Array<{ relativePath: string; sha256: string }> = [];

  try {
    // Use the built-in unzipper via dynamic import (avoid adding another dep)
    // We extract using the Node 'zlib' + manual ZIP parsing isn't practical,
    // so we shell out to the macOS `unzip` command with explicit destination.
    // To maintain zip-slip protection we validate every entry name before extraction.

    // First pass: list entries and validate paths using `unzip -l`
    const tmpZipList = path.join(app.getPath('temp'), `wavi-restore-list-${crypto.randomUUID()}.zip`);
    fs.writeFileSync(tmpZipList, zipBuffer);
    const listResult = await new Promise<string>((resolve, reject) => {
      execFile('unzip', ['-l', tmpZipList], { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        try { fs.unlinkSync(tmpZipList); } catch { /* ignore */ }
        if (err && !stdout) { reject(new Error(stderr || err.message)); return; }
        resolve(stdout);
      });
    });

    // Validate every entry name before extracting anything. This used to be
    // parsed inline; it dropped any name containing the substring "files"
    // (intended to skip the "N files" summary row), so a crafted
    // `../../../../ESCAPED-files.txt` was never inspected at all.
    const scan = validateArchiveEntries(listResult);
    if (!scan.ok) {
      return { error: 'extraction_failure', detail: scan.reason };
    }
    checkRecipientArchive(files, scan.entries);

    // Second pass: extract to finalDir
    const tmpZipPath2 = path.join(app.getPath('temp'), `wavi-restore-${crypto.randomUUID()}.zip`);
    fs.writeFileSync(tmpZipPath2, zipBuffer);

    await new Promise<void>((resolve, reject) => {
      execFile('unzip', ['-o', tmpZipPath2, '-d', finalDir], { maxBuffer: 10 * 1024 * 1024 }, (err, _stdout, stderr) => {
        try { fs.unlinkSync(tmpZipPath2); } catch { /* ignore */ }
        if (err) { reject(new Error(stderr || err.message)); return; }
        resolve();
      });
    });

    sendRestoreProgress('extract_complete', { destDir: finalDir });
  } catch (e: any) {
    return { error: 'extraction_failure', detail: e?.message ?? 'Extraction failed' };
  }

  // Hash-verify every file in the manifest
  sendRestoreProgress('verify_start', { fileCount: files.length });
  const mismatches: string[] = [];
  const missing: string[] = [];
  let verifiedCount = 0;

  for (const f of files) {
    if (f.role === 'directory') continue;
    const relPath = recipientPath(f);
    if (!isSafeRestorePath(relPath)) continue; // already caught above, but double-guard
    const localPath = path.join(finalDir, relPath);

    if (!fs.existsSync(localPath)) {
      if (portable || f.role === 'project') {
        missing.push(relPath); // Required DAW project file
      }
      // Missing optional/audio files are warnings, not failures
      continue;
    }
    try {
      if (!fs.statSync(resolveRecipientFile(finalDir, relPath)).isFile()) {
        return { error: 'extraction_failure', detail: 'The archive contains a non-file asset.' };
      }
    } catch (error) {
      return { error: 'extraction_failure', detail: (error as Error).message };
    }

    // Verify SHA-256 if manifest provided one
    if (f.sha256) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(localPath)).digest('hex');
      if (hash !== f.sha256) {
        mismatches.push(relPath);
      } else {
        extractedFiles.push({ relativePath: relPath, sha256: hash });
      }
    } else if (portable && portableTarget === 'fl-studio') {
      mismatches.push(relPath);
    } else {
      extractedFiles.push({ relativePath: relPath, sha256: '' });
    }
    verifiedCount++;
    if (verifiedCount % 5 === 0) {
      sendRestoreProgress('verify_progress', { verified: verifiedCount, total: files.length });
    }

    // Never execute archive contents — enforce via extension allowlist check
    const ext = path.extname(localPath).toLowerCase();
    const NEVER_EXECUTE = ['.sh', '.bash', '.command', '.app', '.exe', '.bat', '.cmd', '.py', '.rb', '.pl'];
    if (NEVER_EXECUTE.includes(ext)) {
      // Don't delete; just ensure we never run it. Log for auditability.
      mainLog(`[restore] Non-audio file in archive (will not execute): ${relPath}`);
    }
  }

  if (missing.length > 0) {
    return { error: 'missing_required_file', detail: `Required project file(s) missing: ${missing.join(', ')}`, partialDir: finalDir };
  }
  if (mismatches.length > 0) {
    return { error: 'hash_mismatch', detail: `Hash mismatch for: ${mismatches.join(', ')}`, partialDir: finalDir };
  }

  sendRestoreProgress('verify_complete', { verified: verifiedCount });

  if (portable) {
    try {
      const isFlHandoff = portableTarget === 'fl-studio';
      const handoffRoot = reserveRestoreDirectory(destinationFolder, `${safeName} — portable${isFlHandoff ? ' for FL Studio' : ''}`);
      const result = buildRecipientHandoff({
        handoffRoot,
        sourceProjectDir: finalDir,
        projectName,
        sourceDawId: dawType ? getAdapterForProject(dawType, null).id : null,
        targetDawId: isFlHandoff ? 'fl-studio' : undefined,
        sourceMetadata: isFlHandoff ? { ...manifest.compatibility, syncedAt: manifest.version?.synced_at } : undefined,
        bpm: manifest.version?.bpm ?? manifest.project?.bpm,
        sourceVersionLabel: manifest.version?.version_number != null ? `v${manifest.version.version_number}` : null,
        lineage: { sourceProjectRef: projectId, sourceVersionRef: versionId },
        generatedAt: new Date().toISOString(),
      }, files);
      if (!result.ok) return { error: 'extraction_failure', detail: result.error ?? 'Could not verify the portable handoff.' };
      return { ok: true, projectDir: handoffRoot, portable: true };
    } catch (error) {
      return { error: 'extraction_failure', detail: (error as Error).message };
    }
  }

  // Find the DAW project file
  for (const f of files) {
    if (f.role === 'project') {
      const relPath = (f.relative_path ?? f.file_name).replace(/^\//, '');
      const candidate = path.join(finalDir, relPath);
      if (fs.existsSync(candidate)) { dawProjectPath = candidate; break; }
    }
  }
  dawProjectPath ??= getAdapterForProject(dawType ?? null, null).locateProjectFile(finalDir);
  if (!dawProjectPath) {
    return { error: 'missing_required_file', detail: 'No DAW project file found in archive', partialDir: finalDir };
  }

  // Persist restore record
  const manifestHash = crypto.createHash('sha256')
    .update(JSON.stringify(files.map(f => ({ p: f.relative_path ?? f.file_name, h: f.sha256 }))))
    .digest('hex');

  const restored = insertRestoredProject({
    source_project_id: projectId,
    source_version_id: versionId,
    share_id: shareId,
    owner_user_id: ownerUserId ?? null,
    local_checkout_id: crypto.randomUUID(),
    collaborator_permission: collaboratorMode ?? 'view',
    parent_version_id: parentVersionId ?? null,
    local_project_path: dawProjectPath,
    project_name: projectName,
    daw_type: dawType ?? null,
    file_count: fileCount,
    total_size: totalSize,
    sha256_manifest: manifestHash,
    restored_at: new Date().toISOString(),
    last_opened_at: null,
  });

  logActivity({ id: crypto.randomUUID(), type: 'restore', message: `Restored project "${projectName}" from Project Link` });

  // ── Adopt the checkout as a real local project ──────────────────────────────
  // Without this the restored folder is only a `restored_projects` row: change
  // detection never sees the collaborator's edits, and publishing a child
  // version is impossible because buildPublishManifestBody needs a `projects`
  // row with cloud_id plus `files` rows. Lineage is carried across so a later
  // publish is a CHILD of the version received, never an overwrite of it.
  let adoptedProjectId: string | null = null;
  let canPublishChildVersion = false;
  try {
    const projectStat = fs.existsSync(dawProjectPath) ? fs.statSync(dawProjectPath) : null;
    const plan = planRestoreAdoption({
      restoreId: restored.id,
      projectName,
      dawProjectPath,
      projectDir: finalDir,
      dawType: dawType ?? null,
      sourceProjectId: projectId,
      sourceVersionId: versionId,
      collaboratorPermission: collaboratorMode ?? 'view',
      projectFileSize: projectStat?.size ?? 0,
      restoredAssets: extractedFiles.map((f) => ({
        absolutePath: path.join(finalDir, f.relativePath),
        fileSize: (() => { try { return fs.statSync(path.join(finalDir, f.relativePath)).size; } catch { return 0; } })(),
        sha256: f.sha256 || null,
        role: files.find((m) => (m.relative_path ?? m.file_name).replace(/^\//, '') === f.relativePath)?.role ?? null,
      })),
      now: new Date().toISOString(),
      newId: () => crypto.randomUUID(),
    });

    if (!plan.ok) {
      // Adoption is additive: a restore that cannot be adopted is still a
      // successful restore, so surface it rather than failing the whole flow.
      mainLog(`[restore] not adopted as a local project: ${plan.reason}`);
    } else {
      upsertProject(plan.project);
      for (const f of plan.files) upsertFile(f);
      // Content matches the server version as of now, but the collaborator's
      // own edits are not uploaded yet — so the project stays 'pending' for the
      // normal sync pipeline while carrying the canonical ids a child publish
      // needs.
      updateProjectSyncStatus(plan.project.id, 'pending', plan.cloud.cloudProjectId, plan.cloud.parentVersionId);

      const watched = store.get('watchedFolders', []) as string[];
      if (!watched.includes(plan.watchFolder)) {
        store.set('watchedFolders', [...watched, plan.watchFolder]);
      }

      adoptedProjectId = plan.project.id;
      canPublishChildVersion = plan.canPublishChildVersion;
      mainLog(`[restore] adopted as local project ${plan.project.id} (${plan.files.length} files, ${plan.skipped.length} skipped, canPublishChildVersion=${plan.canPublishChildVersion})`);
    }
  } catch (e: any) {
    mainLog(`[restore] adoption failed (restore itself succeeded): ${e?.message}`);
  }

  sendRestoreProgress('restore_complete', { dawProjectPath, restoreId: restored.id });

  return {
    ok: true,
    restoreId: restored.id,
    dawProjectPath,
    projectDir: finalDir,
    dawType,
    adoptedProjectId,
    canPublishChildVersion,
  };
  } finally {
    if (portable) fs.rmSync(finalDir, { recursive: true, force: true });
  }
});

// Open an existing restored project (duplicate-restore flow).
ipcMain.handle('restore:openExisting', async (_e, restoreId: string) => {
  touchRestoredProject(restoreId);
  return { ok: true };
});

// Folders
ipcMain.handle('folders:getAll', () => describeWatchedFolders(store.get('watchedFolders', []) as string[]));

ipcMain.handle('folders:discover', () => {
  return new Promise<string[]>((resolve) => {
    setImmediate(() => resolve(discoverDawFolders()));
  });
});

/**
 * Checks whether a folder looks like a purchased/downloaded sample library
 * rather than a user's own project, before it gets added to watchedFolders.
 * Never classifies on file count alone — see classifyFolderForImport's own
 * ratio-based heuristic. Read-only: does not touch the filesystem beyond a
 * single readdirSync of the folder's direct children.
 */
function checkAmbiguousFolder(folderPath: string): FolderClassification | null {
  try {
    const entries = fs.readdirSync(folderPath);
    const classification = classifyFolderForImport(folderPath, entries);
    return classification.likelySampleLibrary ? classification : null;
  } catch {
    return null;
  }
}

function addWatchedFolder(folderPath: string) {
  const folders = store.get('watchedFolders', []) as string[];
  if (!folders.includes(folderPath)) {
    folders.push(folderPath);
    store.set('watchedFolders', folders);
    watcherManager?.addFolder(folderPath);
  }
}

ipcMain.handle('folders:addPath', (_e, folderPath: string, opts?: { force?: boolean }) => {
  if (!opts?.force) {
    const ambiguous = checkAmbiguousFolder(folderPath);
    if (ambiguous) return { needsConfirmation: true, classification: ambiguous };
  }
  addWatchedFolder(folderPath);
  return { needsConfirmation: false, path: folderPath };
});

ipcMain.handle('folders:add', async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openDirectory'],
    title: 'Select DAW Project Folder',
  });
  if (result.canceled || !result.filePaths.length) return null;

  const folderPath = result.filePaths[0];
  const ambiguous = checkAmbiguousFolder(folderPath);
  if (ambiguous) return { needsConfirmation: true, classification: ambiguous };

  addWatchedFolder(folderPath);
  return { needsConfirmation: false, path: folderPath };
});

// Completes an add after the renderer confirmed an ambiguous-folder prompt
// (e.g. "this looks like a sample library — add anyway?"). Skips
// re-classification since the user has already made the call.
ipcMain.handle('folders:confirmAmbiguous', (_e, folderPath: string) => {
  addWatchedFolder(folderPath);
  return { needsConfirmation: false, path: folderPath };
});

ipcMain.handle('folders:remove', (_e, folderPath: string) => {
  const folders = store.get('watchedFolders', []) as string[];
  const updated = folders.filter((f) => f !== folderPath);
  store.set('watchedFolders', updated);
  // Also remove from excluded paths for this folder
  const excluded = store.get('excludedPaths', []) as string[];
  store.set('excludedPaths', excluded.filter((e) => !e.startsWith(folderPath)));
  watcherManager?.removeFolder(folderPath);
});

// Per-folder rescan: run discoverAudioFiles scoped to a single root
ipcMain.handle('folders:rescan', async (_e, folderPath: string) => {
  if (discoveryAbortSignal) discoveryAbortSignal.aborted = true;
  const signal = { aborted: false };
  discoveryAbortSignal = signal;

  const excluded = store.get('excludedPaths', []) as string[];
  const startMs = Date.now();

  const { paths, result } = await discoverAudioFiles(
    { roots: [folderPath], extraRoots: [], excludePaths: excluded, maxFiles: 50_000, maxDurationMs: 120_000, signal },
    (progress) => {
      if (discoveryAbortSignal === signal) mainWindow?.webContents.send('discovery:progress', progress);
    },
  );

  if (discoveryAbortSignal === signal && !signal.aborted) {
    mainWindow?.webContents.send('discovery:progress', { phase: 'importing', found: result.found, imported: 0 });
  }
  const { imported, duplicates } = await importDiscoveredFiles(paths, signal, checkFileExists, importAudioFile);

  const durationMs = Date.now() - startMs;
  if (discoveryAbortSignal === signal) {
    discoveryAbortSignal = null;
    mainWindow?.webContents.send('discovery:progress', { phase: signal.aborted ? 'cancelled' : 'done', found: result.found, imported, duplicates, scanned: result.scanned, permissionErrors: result.permissionErrors });
  }
  if (signal.aborted) return { ...result, imported, duplicates, durationMs, cancelled: true, memoryRefreshed: 0 };

  // Persist last-scanned timestamp and file count for this folder
  const scanMeta = store.get('folderScanMeta', {}) as Record<string, { lastScanned: string; fileCount: number }>;
  scanMeta[folderPath] = { lastScanned: new Date().toISOString(), fileCount: result.found };
  store.set('folderScanMeta', scanMeta);

  // A manual Rescan is the user asking explicitly, so refresh every affected
  // project’s memory now rather than waiting out a debounce they cannot see.
  // forceRefresh deliberately bypasses the per-project interval floor.
  let memoryRefreshed = 0;
  try {
    const flushed = brainRefresher.flushNow();
    memoryRefreshed = flushed.refreshed.length;
    for (const proj of getProjects() as any[]) {
      if (signal.aborted) break;
      if (typeof proj?.file_path === 'string' && proj.file_path.startsWith(folderPath)) {
        brainRefresher.forceRefresh(proj.id);
        memoryRefreshed++;
      }
    }
  } catch (e: any) {
    mainLog(`[brain] rescan refresh failed (scan itself succeeded): ${e?.message}`);
  }

  return { found: result.found, imported, duplicates, scanned: result.scanned, permissionErrors: result.permissionErrors, durationMs, cancelled: signal.aborted, memoryRefreshed };
});

// Folder scan metadata (last scanned, file count)
ipcMain.handle('folders:scanMeta', () => {
  return store.get('folderScanMeta', {});
});

// Exclude a subfolder from future scans
ipcMain.handle('folders:excludePath', (_e, subPath: string) => {
  const excluded = store.get('excludedPaths', []) as string[];
  if (!excluded.includes(subPath)) {
    excluded.push(subPath);
    store.set('excludedPaths', excluded);
  }
});

ipcMain.handle('folders:getExcluded', () => store.get('excludedPaths', []));

ipcMain.handle('folders:unexcludePath', (_e, subPath: string) => {
  const excluded = store.get('excludedPaths', []) as string[];
  store.set('excludedPaths', excluded.filter((e) => e !== subPath));
});

// File count per indexed folder (fast — counts from DB)
ipcMain.handle('folders:fileCounts', () => {
  try {
    const db = require('./db').getDb() as import('better-sqlite3').Database;
    const folders = store.get('watchedFolders', []) as string[];
    const counts: Record<string, number> = {};
    for (const folder of folders) {
      const row = db.prepare("SELECT COUNT(*) as c FROM files WHERE file_path LIKE ?").get(folder + '%') as any;
      counts[folder] = row?.c ?? 0;
    }
    return counts;
  } catch { return {}; }
});

// Projects
ipcMain.handle('projects:getAll', () => getProjects());
/**
 * Is this local project an adopted checkout, and may its owner publish back?
 *
 * The renderer needs this to decide whether to offer the return action. It is
 * derived, not stored on the project: adoption links the two tables by path.
 */
ipcMain.handle('projects:getAdoptionInfo', (_e, localProjectId: string) => {
  const project = getProjectById(localProjectId) as any;
  if (!project?.file_path) return { isAdopted: false, parentVersionId: null, collaboratorPermission: null };
  const checkout = getRestoredProjectByLocalPath(project.file_path);
  if (!checkout) return { isAdopted: false, parentVersionId: null, collaboratorPermission: null };
  const files = getFilesByProject(localProjectId) as any[];
  return {
    isAdopted: true,
    // The version received is the parent of anything published back.
    parentVersionId: checkout.source_version_id ?? null,
    collaboratorPermission: checkout.collaborator_permission ?? null,
    projectName: checkout.project_name ?? null,
    cloudId: project.cloud_id ?? null,
    syncedFileCount: files.filter((f) => f.sync_status === 'synced' && f.cloud_asset_id).length,
  };
});

ipcMain.handle('projects:getById', (_e, id: string) => getProjectById(id));
ipcMain.handle('projects:getSessionMetadata', (_e, id: string) => {
  if (typeof id !== 'string') return null;
  const project = getProjectById(id) as { file_path?: string; daw_type?: string } | undefined;
  return project?.file_path ? readDawSessionMetadata(project.file_path, project.daw_type ?? null) : null;
});
ipcMain.handle('projects:getDemoStatus', (_e, projectId: string) => {
  const db = require('./db').getDb() as import('better-sqlite3').Database;
  const project = getProjectById(projectId) as any;
  if (!project) return null;

  const flpDetected = !!(project.file_path && project.file_path.endsWith('.flp'));

  // Has at least one export-folder audio file associated
  const bounceRow = db.prepare(
    "SELECT * FROM bounce_candidates WHERE project_id = ? ORDER BY detected_at DESC LIMIT 1"
  ).get(projectId) as any;

  // Latest confirmed version
  const latestVersion = db.prepare(
    "SELECT * FROM versions WHERE project_id = ? ORDER BY created_at DESC LIMIT 1"
  ).get(projectId) as any;

  // Latest sync queue item for this project
  const latestSync = db.prepare(
    "SELECT * FROM sync_queue WHERE project_id = ? ORDER BY created_at DESC LIMIT 1"
  ).get(projectId) as any;

  // Export folder path (derive from bounce candidate or scan directory)
  const exportFolderDetected = !!bounceRow;
  const exportFolderPath = bounceRow ? require('path').dirname(bounceRow.file_path) : null;

  // Files in project with their sync status
  const syncedFiles = db.prepare(
    "SELECT COUNT(*) as count FROM files WHERE project_id = ? AND sync_status = 'synced'"
  ).get(projectId) as any;
  const totalFiles = db.prepare(
    "SELECT COUNT(*) as count FROM files WHERE project_id = ?"
  ).get(projectId) as any;

  return {
    project: {
      id: project.id,
      name: project.project_name,
      file_path: project.file_path,
      daw_type: project.daw_type,
      sync_status: project.sync_status,
      cloud_id: project.cloud_id,
      version_count: project.version_count,
    },
    checks: {
      folderLinked: true,
      flpDetected,
      exportFolderDetected,
      exportFolderPath,
      latestBounce: bounceRow ? {
        file_name: bounceRow.file_name,
        role: bounceRow.role,
        status: bounceRow.status,
        detected_at: bounceRow.detected_at,
        file_size: bounceRow.file_size,
      } : null,
      latestVersion: latestVersion ? {
        label: latestVersion.label ?? 'version',
        version_type: latestVersion.version_type,
        created_at: latestVersion.created_at,
        file_path: latestVersion.file_path,
        checksum: latestVersion.checksum,
      } : null,
      uploadStatus: latestSync
        ? latestSync.status
        : (totalFiles?.count > 0 ? 'pending' : 'none'),
      webSynced: project.sync_status === 'synced' && !!project.cloud_id,
      syncedFiles: syncedFiles?.count ?? 0,
      totalFiles: totalFiles?.count ?? 0,
    },
  };
});

// DAW capability report for the Project Detail compatibility surface. Pure
// adapter lookup — no canonical cloud state. Resolves by stored daw_type, then
// by the project file path.
ipcMain.handle('daw:getCapabilities', (_e, opts: { dawType?: string | null; filePath?: string | null }) => {
  const adapter = getAdapterForProject(opts?.dawType ?? null, opts?.filePath ?? null);
  // Resolve the installed application so the UI can offer a real "Open in
  // <DAW>" instead of only reporting that same-DAW open is possible. Null
  // simply means the DAW is not installed on this machine — a normal state for
  // a recipient, and not an error.
  const application = resolveApplication(adapter.applicationHints, (dir) => fs.readdirSync(dir));
  return { id: adapter.id, displayName: adapter.displayName, capabilities: adapter.capabilities(), application };
});

/**
 * Cross-DAW handoff plan for a restored/received project.
 *
 * Answers "what do I actually get if I open this in a different DAW?" from the
 * assets that travelled with the version. Returns a tier plus an explicit loss
 * list — it never claims a session was converted (DR-015: DAWproject is the
 * structured interchange format; we consume it, we do not replace it).
 */
ipcMain.handle('daw:planHandoff', (_e, opts: {
  sourceDawType?: string | null;
  targetDawType?: string | null;
  assets?: Array<{ relativePath: string; role: string; fileSize?: number }>;
  bpm?: number | null;
}) => {
  const source = getAdapterForProject(opts?.sourceDawType ?? null, null);
  const target = getAdapterForProject(opts?.targetDawType ?? null, null);
  const plan = planCrossDawHandoff({
    sourceDawId: source.id === 'generic' ? (opts?.sourceDawType ?? null) : source.id,
    targetDawId: target.id === 'generic' ? (opts?.targetDawType ?? null) : target.id,
    assets: opts?.assets ?? [],
    bpm: opts?.bpm ?? null,
  });
  return { plan, report: buildFidelityReport(plan, new Date().toISOString()) };
});

/**
 * Build the portable cross-DAW handoff — a derived checkout on disk.
 *
 * This is where the fidelity verdict stops being a transient UI string and
 * becomes a folder a recipient can open in Finder and work from. Nothing is
 * converted: no `.flp` is generated from an `.als`, and no
 * `project.dawproject` is fabricated so the file exists.
 *
 * Three properties the implementation is shaped around:
 *
 *   - The assets come from Wavi's own index, not from the caller, so a
 *     renderer cannot ask for a package describing files it invented.
 *   - It is DERIVED. The planner refuses a root overlapping the source, every
 *     write is containment-checked against the root at the moment of writing,
 *     and no source file is touched.
 *   - Metadata is generated from what was actually written and hashed, never
 *     from the plan. A manifest describing bytes that never landed is the
 *     failure this exists to prevent.
 */
ipcMain.handle('daw:buildPortableHandoff', (_e, opts: Parameters<typeof buildPortableHandoff>[0]) => buildPortableHandoff(opts));

async function buildPortableHandoff(opts: {
  projectId?: string;
  /** DAW the recipient intends to use. Null means "any". */
  targetDawType?: string | null;
  /** Where to build. Defaults to a sibling folder beside the project. */
  handoffRoot?: string | null;
}, freshDestination = false) {
  const projectId = String(opts?.projectId ?? '');
  const project = getProjectById(projectId) as any;
  if (!project) return { ok: false, error: 'That project is not in your library.' };

  const sourceProjectDir = path.dirname(project.file_path);
  const target = getAdapterForProject(opts?.targetDawType ?? null, null);
  const source = getAdapterForProject(project.daw_type ?? null, project.file_path ?? null);
  const sourceDawId = source.id === 'generic' ? (project.daw_type ?? null) : source.id;
  const targetDawId = target.id === 'generic' ? (opts?.targetDawType ?? null) : target.id;

  // A sibling of the project folder by default: outside the source (so the
  // original cannot be overwritten) but somewhere the user will find it.
  const safeName = String(project.project_name ?? 'project').replace(/[^\w.\- ]+/g, '_').trim() || 'project';
  const defaultRoot = path.join(
    path.dirname(sourceProjectDir),
    `${safeName} — portable${targetDawId ? ` for ${targetDawId}` : ''}`,
  );
  let handoffRoot = opts?.handoffRoot ? path.resolve(opts.handoffRoot) : defaultRoot;

  // The destination must be somewhere Wavi may write at all.
  const rootCheck = validateSafePath(path.dirname(handoffRoot));
  if (!rootCheck.ok) return { ok: false, error: 'That handoff folder is outside the folders Wavi can write to.' };
  if (freshDestination) handoffRoot = reserveRestoreDirectory(path.dirname(handoffRoot), path.basename(handoffRoot));

  const rows = getFilesByProject(projectId) as any[];
  const assets = rows
    .map((f) => ({
      absolutePath: f.file_path as string,
      relativePath: path.relative(sourceProjectDir, f.file_path as string),
      role: (f.role ?? 'unknown') as string,
      fileSize: typeof f.file_size === 'number' ? f.file_size : undefined,
      sha256: (f.checksum ?? null) as string | null,
      bpm: typeof f.bpm === 'number' ? f.bpm : null,
    }))
    .filter((a) => a.relativePath && !a.relativePath.startsWith('..') && !path.isAbsolute(a.relativePath));

  // The project file's own tempo is the project's tempo; a stem's BPM is a
  // measurement of that stem and can legitimately disagree. Never inferred
  // from a filename.
  const bpm = assets.find((a) => a.role === 'project')?.bpm ?? null;

  const versions = getVersionsByProject(projectId) as any[];
  const latest = versions.reduce<any>((best, v) =>
    (!best || Number(v.version_number) > Number(best.version_number)) ? v : best, null);
  // Lineage for the return path. A restored checkout knows the canonical
  // parent it must publish a CHILD of; this carries it into the handoff so the
  // existing adoption/publish path still applies.
  const restored = project.file_path ? getRestoredProjectByLocalPath(project.file_path) : null;

  const input: HandoffInput = {
    handoffRoot,
    sourceProjectDir,
    projectName: project.project_name,
    sourceDawId,
    targetDawId,
    assets: assets.map(({ bpm: _b, ...a }) => a),
    bpm,
    sourceVersionLabel: latest?.version_number != null ? `v${latest.version_number}` : null,
    lineage: restored
      ? { sourceProjectRef: restored.source_project_id, sourceVersionRef: restored.source_version_id }
      : null,
    generatedAt: new Date().toISOString(),
  };

  const plan = planPortableHandoff(input);
  if (plan.refusal) return { ok: false, error: plan.refusal };

  // One materializer, shared with the tests that exercise it against a real
  // temporary directory. A second copy here would be the one that drifts.
  const written = materializeHandoff(plan, {
    mkdirSync: (dir, o) => { fs.mkdirSync(dir, o); },
    readFileSync: (f) => fs.readFileSync(f),
    writeFileSync: (f, data, enc) => { fs.writeFileSync(f, data as any, enc as any); },
    statSync: (f) => fs.statSync(f),
    sha256: (data) => crypto.createHash('sha256').update(data).digest('hex'),
  });
  if (written.error) return { ok: false, error: written.error };
  const verified = written.verified;
  const failures = written.failures;

  const mismatches = written.checksumMismatches;
  logActivity({
    id: crypto.randomUUID(), type: 'portable_handoff_built',
    message: `Prepared a ${plan.tier} handoff for "${project.project_name}"${targetDawId ? ` → ${targetDawId}` : ''}`,
    project_id: projectId,
    metadata: {
      tier: plan.tier, sourceDaw: sourceDawId, targetDaw: targetDawId,
      assetCount: verified.length, failures: failures.length, checksumMismatches: mismatches.length,
    },
  });

  return {
    // A handoff with unreadable assets or a bad checksum is NOT a success.
    ok: written.ok,
    root: plan.root,
    tier: plan.tier,
    summary: plan.crossDawPlan.summary,
    losses: plan.crossDawPlan.losses,
    warnings: plan.warnings,
    counts: {
      stems: verified.filter((v) => v.bucket === 'stems').length,
      midi: verified.filter((v) => v.bucket === 'midi').length,
      renders: verified.filter((v) => v.bucket === 'renders').length,
    },
    nativeProjectIncluded: verified.some((v) => v.bucket === 'root' && !v.to.toLowerCase().endsWith('.dawproject')),
    dawprojectIncluded: verified.some((v) => v.to.toLowerCase().endsWith('.dawproject')),
    files: [SESSION_FILE, FIDELITY_FILE, README_FILE],
    packageDirName: PACKAGE_DIR,
    assets: verified.map((v) => ({ path: v.to, bucket: v.bucket, bytes: v.bytes })),
    failures,
    checksumMismatches: mismatches,
    rejected: plan.rejected,
  };
}

// ── Project Brain ────────────────────────────────────────────────────────────
// Deterministic local state is the source of truth. The service composes pure
// modules (query / retrieval / memory / contextPack) over real rows; nothing
// here calls a model, and nothing a model says can become a derived fact.
/**
 * Rows needed to recompute a project's derived memory.
 *
 * Shared by the brain service and the live refresher deliberately: two copies
 * of this would drift, and a refresher deriving from slightly different rows
 * than the reader would produce memory that disagrees with itself.
 */
function buildDeriveInput(projectId: string) {
  const project = getProjectById(projectId) as any;
  if (!project) return null;
  const files = (getFilesByProject(projectId) as any[]).map((f) => ({
    id: f.id, name: f.file_name, role: f.role ?? null, fileType: f.file_type ?? null,
    sizeBytes: f.file_size ?? null, modifiedAt: f.modified_at ?? null,
    localStatus: f.local_status ?? null, syncStatus: f.sync_status ?? null,
    checksum: f.checksum ?? null,
  }));
  const versions = (getVersionsByProject(projectId) as any[]).map((v) => ({
    id: v.id, versionNumber: v.version_number ?? null, createdAt: v.created_at ?? null,
  }));
  const activity = getActivityForProject(projectId, 1) as any[];
  return {
    projectName: project.project_name,
    dawType: project.daw_type ?? null,
    files, versions,
    lastActivityAt: activity[0]?.created_at ?? null,
  };
}

/** Convert a stored fact row into the shape the memory planner expects. */
function factRowToFact(row: any) {
  return {
    id: row.id, projectId: row.project_id, key: row.key, value: row.value,
    kind: row.kind === 'stated' ? 'stated' as const : 'derived' as const,
    source: { origin: row.source_origin, producer: row.source_producer },
    observedAt: row.observed_at, supersededAt: row.superseded_at,
  };
}

/**
 * Keeps derived project memory current from live watcher events, so the
 * assistant never answers from a stale picture and the user never has to
 * press Rescan for ordinary changes.
 *
 * Coalesced: a DAW save touching dozens of files produces one recompute, and
 * a recompute that finds nothing changed writes nothing.
 */
const brainRefresher = createBrainRefresher({
  getDeriveInput: buildDeriveInput,
  getBelievedFact: (projectId, key) => {
    const row = getBelievedFactRow(projectId, key) as any;
    return row ? factRowToFact(row) : null;
  },
  insertFact: (f) => insertProjectFact({
    id: f.id, project_id: f.projectId, key: f.key, value: f.value, kind: f.kind,
    source_origin: f.source.origin, source_producer: f.source.producer,
    observed_at: f.observedAt, superseded_at: null,
  } as any),
  supersedeFact: (id, at) => supersedeProjectFact(id, at),
  newId: () => crypto.randomUUID(),
  now: () => new Date().toISOString(),
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  log: (m) => mainLog(m),
});

const brain = createBrainService({
  getRecords: () => getBrainRecordRows() as any,
  getFactRows: (projectId) => getProjectFactRows(projectId) as any,
  getBelievedFactRow: (projectId, key) => getBelievedFactRow(projectId, key) as any,
  insertFact: (row) => insertProjectFact(row as any),
  supersedeFact: (id, at) => supersedeProjectFact(id, at),
  getProjectPackInput: (projectId) => {
    const project = getProjectById(projectId) as any;
    if (!project) return null;
    const files = (getFilesByProject(projectId) as any[]);
    const versions = (getVersionsByProject(projectId) as any[]);
    const checkout = project.file_path ? getRestoredProjectByLocalPath(project.file_path) : null;

    // Issues the brain can state without guessing.
    const issues: Array<{ kind: 'missing-file' | 'failed-sync' | 'unresolved-association' | 'stale-fact'; detail: string }> = [];
    const missing = files.filter((f) => f.local_status === 'missing');
    if (missing.length) issues.push({ kind: 'missing-file', detail: `${missing.length} file(s) are no longer on disk where Wavi last saw them.` });
    const failed = files.filter((f) => f.sync_status === 'failed');
    if (failed.length) issues.push({ kind: 'failed-sync', detail: `${failed.length} file(s) failed to sync.` });

    return {
      project: {
        id: project.id,
        name: project.project_name,
        dawType: project.daw_type ?? null,
        // Tempo/key are file-level in the index; surface the project file's.
        bpm: files.find((f) => f.role === 'project')?.bpm ?? null,
        keyNote: files.find((f) => f.role === 'project')?.key_note ?? null,
        syncStatus: project.sync_status ?? null,
        isAdopted: !!checkout,
        parentVersionId: checkout?.source_version_id ?? null,
      },
      files: files.map((f) => ({
        id: f.id, name: f.file_name, role: f.role ?? null, fileType: f.file_type ?? null,
        sizeBytes: f.file_size ?? null, status: f.local_status === 'missing' ? 'missing' : (f.sync_status ?? null),
      })),
      versions: versions.map((v) => ({
        versionNumber: v.version_number ?? null, createdAt: v.created_at ?? null, fileCount: v.file_count ?? null,
      })),
      issues,
      // What the index itself asserts, used to overrule stale derived facts.
      indexTruth: {
        daw: project.daw_type ?? null,
        fileCount: String(files.length),
      },
    };
  },
  getActivityInRange: (from, to, limit) => getActivityInRange(from, to, limit) as any,
  getRecentProjectRows: (since, limit) => getRecentProjectRowsDb(since, limit) as any,
  getRecentFileRows: (since, limit) => getRecentFiles(since, limit) as any,
  getFilesChangedSinceVersion: (projectId, versionId) => getFilesChangedSinceVersion(projectId, versionId) as any,
  getDeriveInput: buildDeriveInput,
  listMemoryWithProvenance: (scope) => listMemoryWithProvenance(scope) as any,
  now: () => new Date().toISOString(),
  newId: () => crypto.randomUUID(),
});

/** Is the brain keeping itself current, and how much is queued? */
ipcMain.handle('brain:refreshStatus', () => ({ pending: brainRefresher.pendingCount(), live: true }));

/**
 * THE context boundary for a future local model: one bounded, attributed
 * snapshot assembled from deterministic state. A model consumes this and
 * nothing else — it never queries the database or the filesystem itself.
 */
ipcMain.handle('brain:assistantContext', (_e, opts: { query?: string; projectId?: string | null }) =>
  brain.assistantContext({ query: String(opts?.query ?? ''), projectId: opts?.projectId ?? null }));

/**
 * Install (or clear) the optional local model from settings.
 *
 * Returns null and leaves NullProvider in place unless a loopback endpoint
 * and model are both configured — "no local model" stays the default state,
 * and a remote endpoint is refused outright by createLocalProvider.
 */
function refreshLocalProvider(): { enabled: boolean; displayName: string } {
  const cfg = store.get('localModel', null) as { enabled?: boolean; endpoint?: string; model?: string } | null;
  const provider = createLocalProvider(cfg);
  if (provider) setLlmProvider(provider);
  return { enabled: !!provider, displayName: getLlmProvider().displayName };
}

/**
 * Current local-model status.
 *
 * Probing is a short loopback call and is never awaited during startup — the
 * renderer asks for this when it wants to show the badge, and Project Brain
 * answers regardless of the result.
 */
ipcMain.handle('brain:modelStatus', async () => {
  const cfg = store.get('localModel', null) as { enabled?: boolean; endpoint?: string; model?: string } | null;
  const p = getLlmProvider();
  if (!cfg?.enabled || p.id === 'none') return resolveModelState({ configured: false, reachable: false });

  try {
    const reachable = await p.isAvailable();
    let installedModels: string[] | undefined;
    if (reachable && cfg.endpoint) {
      // Ask the runtime what it actually has, so "model not pulled" can be
      // distinguished from "runtime not running".
      try {
        const res = await fetch(`${new URL(cfg.endpoint).origin}/api/tags`, { signal: AbortSignal.timeout(2_000) });
        const data = await res.json() as { models?: Array<{ name?: string }> };
        installedModels = (data?.models ?? []).map((x) => String(x?.name ?? '')).filter(Boolean);
      } catch { /* leave undefined — reachable is still true */ }
    }
    return resolveModelState({ configured: true, reachable, installedModels, wantedModel: cfg.model ?? null });
  } catch (e: any) {
    return resolveModelState({ configured: true, reachable: false, error: e?.message });
  }
});

/** Configure the optional local model. Loopback endpoints only. */
ipcMain.handle('brain:setLocalModel', (_e, cfg: { enabled?: boolean; endpoint?: string; model?: string }) => {
  store.set('localModel', cfg ?? { enabled: false });
  return refreshLocalProvider();
});

/**
 * Ask Wavi a question about the workspace.
 *
 * The brain builds the answer; a local model, if installed and reachable, only
 * rephrases it, and its output is discarded unless it verifies against the
 * context. Works with no model at all.
 */
ipcMain.handle('brain:ask', (_e, opts: { question?: string; projectId?: string | null }) => answerBrainQuestion(opts));

async function answerBrainQuestion(opts: { question?: string; projectId?: string | null }) {
  const question = String(opts?.question ?? '').trim();
  if (!question) return { text: 'Ask me something about your projects.', source: 'deterministic', provider: 'none' };

  const sharedMix = isSharedMixQuestion(question);
  const token = getDecryptedToken();
  if (sharedMix && opts?.projectId && token) {
    const account = rendererAccountHandle() ?? (store.get('profileAccount', null) as string | null);
    const previewName = account && recordedSharePreview(getActivityForProject(opts.projectId) as Parameters<typeof recordedSharePreview>[0], account);
    if (previewName) {
      return { text: `The latest Project Link you created in Studio used ${previewName} as its preview.`, source: 'deterministic', provider: 'none' };
    }
  }
  const provider = getLlmProvider();
  const result = await brain.ask({
    question: sharedMix ? 'What is the latest local bounce?' : question,
    projectId: opts?.projectId ?? null,
    callModel: sharedMix || isLatestBounceQuestion(question) ? undefined : async (prompt) => {
      if (!(await provider.isAvailable().catch(() => false))) return null;
      const res = await provider.complete({ question, context: prompt });
      return res?.text ? { text: res.text, provider: res.provider } : null;
    },
  });
  if (getDecryptedToken() !== token) return { text: 'The Studio session changed.', source: 'deterministic', provider: 'none' };
  // The full context is intentionally NOT returned to the renderer; the answer
  // and its grounding verdict are what the UI needs.
  const { context: _ctx, proposedAction, ...safe } = result;

  // A suggestion the model made has cleared the schema, allowlist, argument
  // and grounding gates — but not resolution, authorization or binding. Those
  // live in the planner, so it goes through the same path a deterministic
  // request does rather than being surfaced as if it were ready to run. The
  // renderer therefore never receives an unbound action.
  if (!proposedAction) return safe;

  const targetId = opts?.projectId ?? null;
  const plan = planAgentAction({
    question,
    context: brain.assistantContext({ query: question, projectId: targetId }),
    modelProposal: { tool: proposedAction.tool, arguments: proposedAction.params },
    projects: indexedProjectCandidates(),
    versions: targetId ? projectVersionCandidates(targetId) : [],
    authorization: targetId ? resolveProjectAuthorization(targetId) : null,
  });
  if (plan.kind !== 'proposal') {
    if (plan.kind === 'rejected') {
      recordAgentAction({ tool: plan.tool, mutating: false, outcome: 'rejected', detail: plan.reason }, targetId);
      return { ...safe, rejectedAction: { tool: plan.tool, reason: plan.reason } };
    }
    if (plan.kind === 'clarify') return { ...safe, clarify: { message: plan.message, options: plan.options } };
    return safe;
  }
  const bound = agentProposals.mint(plan.action, {
    projectId: plan.projectId, summary: plan.summary, versionId: plan.versionId,
  });
  recordAgentAction({ tool: plan.action.tool, mutating: plan.action.mutating, outcome: 'proposed' }, plan.projectId);
  return {
    ...safe,
    pendingAction: {
      proposalId: bound.id, tool: plan.action.tool, summary: plan.summary,
      requiresConfirmation: plan.requiresConfirmation, expiresAt: bound.expiresAt,
    },
  };
}

/**
 * Agent Actions v1 — propose, confirm, execute.
 *
 * Three handlers, and the shape of them is the safety argument:
 *
 *   brain:proposeAction  plans and, for a mutation, mints a bound proposal.
 *                        Returns an opaque id and a sentence. Nothing runs.
 *   brain:confirmAction   takes an id ALONE. The arguments never left this
 *                        process, so there is no channel through which a
 *                        confirmed proposal could be swapped for another.
 *   brain:cancelAction    discards it.
 *
 * Every canonical identifier in a plan was resolved here, from Wavi's own
 * records. Anything the model offered has already been discarded.
 */

/** Proposals awaiting the user's click. Never serialised to the renderer. */
const agentProposals = createProposalStore({
  now: () => new Date(),
  newId: () => `prop_${crypto.randomUUID()}`,
});

function recordAgentAction(rec: ActionOutcomeRecord, projectId?: string | null): void {
  try {
    const { redactPathsInText } = require('./copilotTools/envelope');
    // A detail can originate in a thrown error, which may carry an absolute
    // path. The activity log is read back into Project Brain context and shown
    // in the UI, so it gets the same redaction every tool result gets.
    const safe: ActionOutcomeRecord = {
      ...rec,
      detail: rec.detail ? String(redactPathsInText(rec.detail)) : undefined,
    };
    logActivity({
      id: crypto.randomUUID(), type: 'agent_action',
      message: redactPathsInText(describeOutcome(safe)),
      project_id: projectId ?? undefined,
      metadata: { tool: safe.tool, mutating: safe.mutating, outcome: safe.outcome, detail: safe.detail },
    });
  } catch { /* recording must never break the action */ }
}

/**
 * This user's recorded access to a project.
 *
 * A project adopted from a restore carries the permission the link granted,
 * and contribution follows the existing comment-only rule rather than a second
 * one invented here. Anything else is a project the user made, which they own.
 */
function resolveProjectAuthorization(projectId: string): ProjectAuthorization | null {
  try {
    const project = getProjectById(projectId) as any;
    if (!project) return null;
    const restored = project.file_path ? getRestoredProjectByLocalPath(project.file_path) : null;
    if (!restored) return OWNER_AUTHORIZATION;
    const permission = restored.collaborator_permission ?? 'view';
    return {
      role: permission === 'comment' ? 'comment' : 'view',
      canPublishChildVersion: adoptionAllowsContribution(permission),
    };
  } catch {
    // Failing to read authorization must not read as permission.
    return null;
  }
}

function indexedProjectCandidates(): Array<{ id: string; name: string; updatedAt?: string | null }> {
  try {
    return (getProjects() as any[]).map((r) => ({
      id: r.id, name: r.project_name, updatedAt: r.modified_at ?? null,
    }));
  } catch { return []; }
}

function projectVersionCandidates(projectId: string): Array<{ id: string; versionNumber: number; publishedAt?: string | null }> {
  try {
    return (getVersionsByProject(projectId) as any[])
      .filter((v) => Number.isFinite(Number(v.version_number)))
      .map((v) => ({ id: v.id, versionNumber: Number(v.version_number), publishedAt: v.created_at ?? null }));
  } catch { return []; }
}

/**
 * Plan an action for a request.
 *
 * The model's proposal is optional: when no local model is configured, a
 * narrow deterministic reading of the request stands in, so the action path is
 * not a privilege of users who installed one. Both go through identical gates.
 */
ipcMain.handle('brain:proposeAction', async (_e, opts: {
  question?: string;
  projectId?: string | null;
  /** The model's raw proposal, when the caller already has one. Untrusted. */
  modelProposal?: unknown;
}) => {
  const question = String(opts?.question ?? '');
  if (!opts?.modelProposal && (isSharedMixQuestion(question) || isLatestBounceQuestion(question))) return { kind: 'none' };
  const context = brain.assistantContext({ query: question, projectId: opts?.projectId ?? null });
  const proposal = opts?.modelProposal ?? inferProposalFromRequest(question);

  const targetId = opts?.projectId ?? context.project?.id ?? null;
  const plan = planAgentAction({
    question,
    context,
    modelProposal: proposal,
    projects: indexedProjectCandidates(),
    versions: targetId ? projectVersionCandidates(targetId) : [],
    authorization: targetId ? resolveProjectAuthorization(targetId) : null,
  });

  if (plan.kind === 'refused') {
    recordAgentAction({ tool: '(refused)', mutating: false, outcome: 'rejected', detail: plan.category }, targetId);
    return { kind: 'refused', message: plan.message };
  }
  if (plan.kind === 'rejected') {
    recordAgentAction({ tool: plan.tool, mutating: false, outcome: 'rejected', detail: plan.reason }, targetId);
    return { kind: 'rejected', tool: plan.tool, reason: plan.reason };
  }
  if (plan.kind === 'clarify') {
    return { kind: 'clarify', message: plan.message, options: plan.options };
  }
  if (plan.kind === 'none') return { kind: 'none' };

  // A read-only action still needs the user to ask for it, but not to approve
  // it: it shows them something they can already see.
  if (!plan.requiresConfirmation) {
    const bound = agentProposals.mint(plan.action, { projectId: plan.projectId, summary: plan.summary, versionId: plan.versionId });
    return { kind: 'ready', proposalId: bound.id, summary: plan.summary, tool: plan.action.tool, requiresConfirmation: false };
  }

  const bound = agentProposals.mint(plan.action, { projectId: plan.projectId, summary: plan.summary, versionId: plan.versionId });
  recordAgentAction({ tool: plan.action.tool, mutating: true, outcome: 'proposed' }, plan.projectId);
  return {
    kind: 'needs_confirmation',
    proposalId: bound.id,
    summary: plan.summary,
    tool: plan.action.tool,
    requiresConfirmation: true,
    expiresAt: bound.expiresAt,
  };
});

/**
 * Execute a proposal the user approved.
 *
 * Takes the id and nothing else. Consumption is single-use, so a double click
 * or a duplicated message finds the proposal already spent — that, rather than
 * a new idempotency key, is what stops a second link being created.
 */
ipcMain.handle('brain:confirmAction', async (_e, opts: { proposalId?: string }) => {
  const consumed = agentProposals.consume(String(opts?.proposalId ?? ''));
  if (!consumed.ok) {
    return {
      status: 'error',
      error: consumed.reason === 'expired'
        ? 'That suggestion has expired. Ask again and Wavi will re-check the project first.'
        : consumed.reason === 'already-used'
          ? 'That action has already run.'
          : 'That suggestion is no longer available.',
    };
  }
  const { proposal } = consumed;
  if (proposal.action.requiresConfirmation) {
    recordAgentAction({ tool: proposal.action.tool, mutating: true, outcome: 'confirmed' }, proposal.projectId);
  }

  const { getToolByName } = require('./agentLoop');
  const { sanitizeToolResult } = require('./copilotTools/envelope');
  const outcome = await executeConfirmedProposal(proposal, {
    getTool: (name: string) => getToolByName(name),
    // The tool receives the project AND the version this plan resolved, so it
    // shares exactly what the user approved rather than re-deriving "latest".
    buildToolContext: async (pr) => {
      if (!pr.projectId) return null;
      const base = await buildProjectContext(pr.projectId);
      // The version the plan resolved, so the tool shares what was approved.
      return pr.versionId ? { ...base, versionId: pr.versionId } : base;
    },
    record: (rec) => recordAgentAction(rec, proposal.projectId),
    sanitize: sanitizeToolResult,
  });

  // The authoritative outcome is the tool's. No prediction is reported.
  return outcome.ok
    ? { status: outcome.status, message: outcome.message, data: outcome.data }
    : { status: 'error', error: outcome.error };
});

/** The user declined. Nothing ran, and nothing claims it did. */
ipcMain.handle('brain:cancelAction', (_e, opts: { proposalId?: string }) => {
  const discarded = agentProposals.discard(String(opts?.proposalId ?? ''));
  return { ok: discarded };
});

/** Explicit user memory across both scopes, each item attributed. */
ipcMain.handle('brain:recallMemory', (_e, opts: { projectId?: string | null; scope?: 'global' | 'project' | 'both' }) =>
  brain.recallMemory(opts ?? {}));

/** Deterministic retrieval across every indexed project. */
ipcMain.handle('brain:search', (_e, query: string, limit?: number) =>
  brain.search(typeof query === 'string' ? query : '', Math.min(Math.max(1, limit ?? 50), 200)));

/** The bounded, attributed snapshot a later local LLM agent consumes. */
ipcMain.handle('brain:contextPack', (_e, projectId: string) => brain.contextPack(projectId));

/** What happened in a window — "what did I work on this week?" */
ipcMain.handle('brain:recentActivity', (_e, range: string, limit?: number) =>
  brain.recentActivity(String(range ?? 'this-week'), Math.min(Math.max(1, limit ?? 200), 1000)));

/** Projects touched in a window. */
ipcMain.handle('brain:recentProjects', (_e, range: string, limit?: number) =>
  brain.recentProjects(String(range ?? 'this-week'), Math.min(Math.max(1, limit ?? 50), 200)));

/** Files changed since a published version. */
ipcMain.handle('brain:changedSince', (_e, projectId: string, versionId: string) =>
  brain.changedSince(String(projectId ?? ''), String(versionId ?? '')));

/** Deterministic file lookup. */
ipcMain.handle('brain:findFiles', (_e, query: string, limit?: number) =>
  brain.findFiles(typeof query === 'string' ? query : '', Math.min(Math.max(1, limit ?? 50), 200)));

/** Recomputed derived memory: facts and inferences kept apart. */
ipcMain.handle('brain:projectMemory', (_e, projectId: string) => brain.projectMemory(String(projectId ?? '')));

/** Everything currently believed about a project, each item attributed. */
ipcMain.handle('brain:recall', (_e, projectId: string) => brain.recall(projectId));

/**
 * Record something about a project.
 *
 * origin is forced to 'user' here: this channel is driven by the UI, and a
 * renderer must not be able to claim 'index' provenance for an assertion.
 */
ipcMain.handle('brain:remember', (_e, opts: { projectId: string; key: string; value: string }) =>
  brain.remember({
    projectId: String(opts?.projectId ?? ''),
    key: String(opts?.key ?? ''),
    value: String(opts?.value ?? ''),
    kind: 'stated',
    origin: 'user',
    producer: 'ui',
  }));

// Files
ipcMain.handle('files:getByProject', (_e, projectId: string) => getFilesByProject(projectId));
ipcMain.handle('files:getAll', (_e, limit?: number, offset?: number) => getAllFiles(limit ?? 500, offset ?? 0));
ipcMain.handle('files:search', (_e, query: string) => searchFiles(query));
ipcMain.handle('files:stats', () => getFileStats());

// Files — import (drag-drop, manual add)
ipcMain.handle('files:import', async (_e, filePaths: string[]) => {
  const imported: string[] = [];
  for (const p of filePaths) {
    const id = await importAudioFile(p);
    if (id) imported.push(id);
  }
  mainWindow?.webContents.send('watcher:event', { type: 'files_imported', count: imported.length });
  return imported;
});

ipcMain.handle('files:addViaDialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openFile', 'multiSelections'],
    title: 'Add Audio Files',
    filters: [{ name: 'Audio', extensions: ['wav', 'mp3', 'aiff', 'aif', 'flac', 'm4a', 'ogg', 'aac'] }],
  });
  if (result.canceled || !result.filePaths.length) return [];
  const imported: string[] = [];
  for (const p of result.filePaths) {
    const id = await importAudioFile(p);
    if (id) imported.push(id);
  }
  mainWindow?.webContents.send('watcher:event', { type: 'files_imported', count: imported.length });
  return imported;
});

// Active discovery cancellation signal
let discoveryAbortSignal: { aborted: boolean } | null = null;

ipcMain.handle('files:discoverAll', async (_e, opts?: {
  roots?: string[];
  extraRoots?: string[];
  excludePaths?: string[];
  maxFiles?: number;
  maxDurationMs?: number;
}) => {
  // Cancel any in-progress scan
  if (discoveryAbortSignal) discoveryAbortSignal.aborted = true;
  const signal = { aborted: false };
  discoveryAbortSignal = signal;

  const startMs = Date.now();

  const { paths, result } = await discoverAudioFiles(
    {
      roots: opts?.roots ?? defaultDiscoveryRoots(),
      extraRoots: opts?.extraRoots ?? [],
      excludePaths: opts?.excludePaths ?? [],
      maxFiles: opts?.maxFiles ?? 50_000,
      maxDurationMs: opts?.maxDurationMs ?? 120_000,
      signal,
    },
    (progress) => {
      // Send progress to renderer (non-blocking)
      if (discoveryAbortSignal === signal) mainWindow?.webContents.send('discovery:progress', progress);
    },
  );

  if (discoveryAbortSignal === signal && !signal.aborted) {
    mainWindow?.webContents.send('discovery:progress', { phase: 'importing', found: result.found, imported: 0 });
  }

  // Import phase — idempotent per file_path
  const { imported, duplicates } = await importDiscoveredFiles(paths, signal, checkFileExists, importAudioFile);

  const durationMs = Date.now() - startMs;

  if (discoveryAbortSignal === signal) {
    discoveryAbortSignal = null;
    mainWindow?.webContents.send('discovery:progress', {
      phase: signal.aborted ? 'cancelled' : 'done', found: result.found, imported, duplicates,
      permissionErrors: result.permissionErrors, scanned: result.scanned,
    });
  }
  if (imported || !signal.aborted) mainWindow?.webContents.send('watcher:event', { type: 'files_imported', count: imported });

  return {
    found: result.found,
    imported,
    duplicates,
    scanned: result.scanned,
    permissionErrors: result.permissionErrors,
    durationMs,
    cancelled: signal.aborted,
    limitReached: result.found >= (opts?.maxFiles ?? 50_000),
  };
});

ipcMain.handle('files:discoverCancel', () => {
  if (discoveryAbortSignal) {
    discoveryAbortSignal.aborted = true;
  }
});

ipcMain.handle('files:defaultDiscoveryRoots', () => defaultDiscoveryRoots());

// Sync
ipcMain.handle('sync:getQueue', () => syncAgent?.getQueue() ?? []);
ipcMain.handle('sync:retryAll', () => syncAgent?.retryFailed());
ipcMain.handle('sync:getStatus', () => syncAgent?.getStatus() ?? 'idle');
ipcMain.handle('sync:now', () => { syncAgent?.retryFailed(); syncAgent?.tick?.(); });
// User pause is persisted so it survives app restart (D2). The store lives in
// this instance's userData directory, so the setting is naturally scoped per
// channel/user-data dir (production vs QA vs WAVI_USER_DATA_DIR overrides).
// Only the *user* pause is persisted — auth/limit pauses are derived from
// live server/token state on every launch and must never be persisted.
ipcMain.handle('sync:pause', () => {
  syncAgent?.pauseUser();
  store.set('syncPausedByUser', true);
  return syncAgent?.getStatus() ?? 'idle';
});
ipcMain.handle('sync:resume', () => {
  syncAgent?.resumeUser();
  store.set('syncPausedByUser', false);
  return syncAgent?.getStatus() ?? 'idle';
});
ipcMain.handle('sync:isPausedByUser', () => syncAgent?.isPausedByUser() ?? false);
// "Sync This Project" (D3). Requeues transiently-failed rows + bumps priority.
// If the retry would push a lot of uploads onto the network, require an
// explicit confirmation from the renderer first (force: true on the retry).
const RETRY_CONFIRM_THRESHOLD = 25;
ipcMain.handle('sync:prioritizeProject', (_e, projectId: string, opts?: { force?: boolean }) => {
  if (!syncAgent) {
    return { needsConfirmation: false, bumped: 0, requeued: 0, blockedPermanent: 0, skippedMissing: 0 };
  }
  if (!opts?.force) {
    const { retryable } = classifyFailedRowsForProject(projectId);
    if (retryable.length > RETRY_CONFIRM_THRESHOLD) {
      return { needsConfirmation: true, retryCount: retryable.length };
    }
  }
  const summary = syncAgent.prioritizeProject(projectId);
  return { needsConfirmation: false, ...summary };
});
ipcMain.handle('sync:cancelItem', (_e, itemId: string) => syncAgent?.cancelItem(itemId) ?? false);

// Activity
ipcMain.handle('activity:getAll', () => getActivityLog(100));

// Studio Remote & Mobile Reference Takes (authenticated outbound HTTPS only; no raw DAW ports exposed)
const remoteReceiver = new StudioRemoteReceiver({
  generation: plCoordinator.generation,
  navigate: reviewNotes.execute,
  // The receiver narrows both to read-only tools and workflows and re-checks the pairing scope first.
  agentCommand,
  runWorkflow,
  // A phone's typed sentence is read by the composer's matcher in the window; see remoteIntentBridge.ts.
  matchIntent: rendererIntentMatcher,
  // Add only: a refused write or share waits here for the producer to preview on this computer.
  handoff: { add: request => phoneHandoff.add(request) },
  getToken: getDecryptedToken,
  getServerUrl: () => WEB_BASE,
});

// Uses only the receiver's existing calls (list-sessions, poll-commands, ack-command), never a new endpoint.
const poller = new RemotePoller({ receiver: remoteReceiver, getToken: getDecryptedToken, generation: plCoordinator.generation });
remotePoller = poller;

ipcMain.handle('remote:createPairing', async (_e, ttlHours?: number) => {
  const pairing = await remoteReceiver.createPairing(ttlHours);
  poller.refresh(); // watch for the phone to claim it
  return pairing;
});
ipcMain.handle('remote:listSessions', () => remoteReceiver.listSessions());
ipcMain.handle('remote:revokeSession', async (_e, sessionId: string) => {
  const session = await remoteReceiver.revokeSession(sessionId);
  poller.refresh(); // stops at once if that was the last pairing
  return session;
});
ipcMain.handle('remote:pollNow', () => poller.checkNow());
ipcMain.handle('remote:pollStatus', () => poller.status());
ipcMain.handle('remote:listReferenceTakes', (_e, reviewStatus?: 'pending' | 'approved' | 'rejected') =>
  remoteReceiver.listReferenceTakes(reviewStatus),
);
ipcMain.handle(
  'remote:reviewReferenceTake',
  (_e, takeId: string, decision: 'approved' | 'rejected', notes?: string) =>
    remoteReceiver.reviewReferenceTake(takeId, decision, notes),
);

// Shell — open external URL (restricted to known hosts)
ipcMain.handle('shell:openExternal', (_e, url: string) => {
  try {
    const parsed = new URL(url);
    const webBaseHost = new URL(WEB_BASE).hostname;
    const allowed = ['wavi.stream', 'github.com', 'privy.io', webBaseHost];
    if (parsed.protocol !== 'https:' || !allowed.some(h => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) return;
    shell.openExternal(url);
  } catch { /* invalid URL */ }
});

// ── Shell helpers ─────────────────────────────────────────────────────────────

const USER_SAFE_PREFIXES = () => [
  app.getPath('home'),
  app.getPath('music'),
  app.getPath('documents'),
  app.getPath('desktop'),
];

/**
 * Validate that a path is:
 *  - A string (not a URL or shell command)
 *  - Resolves within user-safe directories
 *  - Actually exists on disk
 *  - Is a file (not a directory) when requireFile=true
 *  - Is indexed in the library when requireIndexed=true
 */
function validateSafePath(
  p: unknown,
  opts: { requireFile?: boolean; requireIndexed?: boolean } = {}
): { ok: true; resolved: string } | { ok: false; error: string } {
  if (typeof p !== 'string' || p.trim() === '') return { ok: false, error: 'Path must be a non-empty string' };
  if (p.startsWith('http://') || p.startsWith('https://') || p.startsWith('file://')) {
    return { ok: false, error: 'URLs are not allowed' };
  }
  if (p.includes(';') || p.includes('&') || p.includes('|') || p.includes('`') || p.includes('$(')) {
    return { ok: false, error: 'Shell metacharacters are not allowed in path' };
  }

  const resolved = path.resolve(p);
  const safe = USER_SAFE_PREFIXES();
  if (!safe.some(prefix => resolved.startsWith(prefix + path.sep) || resolved === prefix)) {
    return { ok: false, error: `Path outside safe roots: ${resolved}` };
  }

  let stat: fs.Stats;
  try { stat = fs.statSync(resolved); } catch {
    return { ok: false, error: `File not found or inaccessible: ${resolved}` };
  }

  if (opts.requireFile && stat.isDirectory()) {
    return { ok: false, error: 'Expected a file, not a directory' };
  }

  if (opts.requireIndexed) {
    const indexed = getFileByPath(resolved);
    if (!indexed) {
      return { ok: false, error: `File is not in the Wavi library. Add it first before opening.` };
    }
  }

  return { ok: true, resolved };
}

/**
 * Canonical path with symlinks resolved, or null when it cannot be resolved.
 *
 * Judging a symlink by its own name would let a link called
 * "Ableton Live 12.app" point anywhere at all.
 */
function canonicalPathOrNull(p: unknown): string | null {
  if (typeof p !== 'string' || !p.trim()) return null;
  try { return fs.realpathSync(p); } catch { return null; }
}

/**
 * The DAW applications actually installed on this machine.
 *
 * Asks the adapters, which is the same resolution that decides whether
 * "Open in <DAW>" is offered at all. Canonicalised so the comparison in the
 * launch guard is symlink-proof on both sides.
 */
function resolvedDawApplications(): string[] {
  const out: string[] = [];
  for (const adapter of ALL_DAW_ADAPTERS) {
    let resolved;
    try { resolved = resolveApplication(adapter.applicationHints, (dir) => fs.readdirSync(dir)); }
    catch { resolved = null; }
    if (!resolved) continue;
    const canonical = canonicalPathOrNull(resolved.path);
    if (canonical) out.push(canonical);
  }
  return out;
}

// Shell — open in default OS handler (requires indexed file)
ipcMain.handle('shell:openPath', (_e, p: string) => {
  // requireIndexed: opening was previously allowed for ANY file under the safe
  // roots, so a script sitting anywhere in the user's home qualified.
  const v = validateSafePath(p, { requireFile: true, requireIndexed: true });
  if (!v.ok) { console.warn('[shell:openPath]', v.error); return; }
  // shell.openPath RUNS a .command, .sh, .scpt or .jar. requireFile blocks an
  // .app (a directory) but not these, so the type check is not redundant.
  if (!isOpenableByType(v.resolved)) {
    console.warn('[shell:openPath] refused executable file type:', path.basename(v.resolved));
    return;
  }
  logActivity({ id: crypto.randomUUID(), type: 'file_opened', message: `Opened: ${path.basename(v.resolved)}`, metadata: { action: 'openPath' } });
  return shell.openPath(v.resolved);
});

/**
 * Is this a file the OS will OPEN rather than RUN?
 *
 * Symlinks are resolved first: a link named `track.wav` pointing at a
 * `.command` would otherwise pass a check on its own extension and execute
 * the target.
 */
function isOpenableByType(filePath: string): boolean {
  const real = canonicalPathOrNull(filePath) ?? filePath;
  const base = path.basename(real);
  const i = base.lastIndexOf('.');
  const ext = i <= 0 ? '' : base.slice(i).toLowerCase();
  // No extension is refused for the same reason the bridge refuses it: an
  // executable bit is not visible from the name, and a dropped binary has none.
  return ext !== '' && !isExecutableExtension(ext);
}

// Reveal in Finder/Explorer (requires path in safe location, file or folder)
ipcMain.handle('shell:revealInFinder', (_e, p: string) => {
  const v = validateSafePath(p);
  if (!v.ok) { console.warn('[shell:revealInFinder]', v.error); return; }
  shell.showItemInFolder(v.resolved);
});

// Open a file with a specific application (DAW).
// appPath must be a .app bundle (macOS) or .exe (Windows).
// filePath must be indexed in the library.
ipcMain.handle('shell:openWithApp', (_e, filePath: string, appPath: string) => {
  const fv = validateSafePath(filePath, { requireFile: true, requireIndexed: true });
  if (!fv.ok) throw new Error(fv.error);

  // Which application runs is decided by IDENTITY, not by the shape of the
  // path the renderer supplied. The allowlist comes from the same adapter
  // resolution that powers "Open in <DAW>", so the two cannot drift — and a
  // bundle merely sitting in /Applications (Terminal, Script Editor,
  // Automator, or anything an attacker dropped there) does not qualify.
  const launch = validateLaunchApplication({
    appPath,
    platform: process.platform,
    canonicalPath: canonicalPathOrNull(appPath),
    allowedApplications: resolvedDawApplications(),
  });
  if (!launch.ok) throw new Error(launch.error);
  const launchPath = launch.appPath;

  logActivity({
    id: crypto.randomUUID(), type: 'file_opened',
    message: `Opened in DAW: ${path.basename(fv.resolved)}`,
    metadata: { action: 'openWithApp', daw: path.basename(appPath) },
  });

  if (process.platform === 'darwin') {
    return new Promise<void>((resolve, reject) => {
      execFile('open', ['-a', launchPath, fv.resolved], (err) => {
        if (err) reject(new Error(`Failed to open in ${path.basename(launchPath)}: ${err.message}`));
        else resolve();
      });
    });
  } else {
    return new Promise<void>((resolve, reject) => {
      execFile(launchPath, [fv.resolved], (err) => {
        if (err) reject(new Error(`Failed to launch ${path.basename(launchPath)}: ${err.message}`));
        else resolve();
      });
    });
  }
});

// Pick a DAW application via native file dialog
ipcMain.handle('shell:pickApp', async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    title: 'Select DAW Application',
    properties: ['openFile'],
    filters: process.platform === 'darwin'
      ? [{ name: 'Applications', extensions: ['app'] }]
      : [{ name: 'Executables', extensions: ['exe'] }],
    defaultPath: process.platform === 'darwin' ? '/Applications' : 'C:\\Program Files',
  });
  return result.canceled ? null : result.filePaths[0];
});

// Diagnostics
ipcMain.handle('diagnostics:get', () => {
  const { getDiagnostics } = require('./db');
  const diag = getDiagnostics();
  const config = store.store; // electron-store's full plain-object copy
  // Sanitize: remove auth tokens, full paths in dawPaths (show basename only)
  const dawPaths = (config.dawPaths as Record<string, string> | undefined) ?? {};
  const sanitizedDawPaths: Record<string, string> = {};
  for (const [k, v] of Object.entries(dawPaths)) {
    sanitizedDawPaths[k] = typeof v === 'string' ? path.basename(v as string) : '';
  }
  return {
    appVersion: app.getVersion(),
    arch: process.arch,
    platform: process.platform,
    environment: isDev ? 'development' : 'production',
    userDataPath: app.getPath('userData').replace(app.getPath('home'), '~'),
    ...diag,
    dbSizeMB: (diag.dbSizeBytes / (1024 * 1024)).toFixed(2),
    indexedRoots: (config.watchedFolders as string[] | undefined ?? []).map((f: string) => f.replace(app.getPath('home'), '~')),
    sanitizedDawPaths,
    lastSync: config.lastSync ?? null,
    buildDate: new Date().toISOString().slice(0, 10),
  };
});

// Settings
ipcMain.handle('settings:get', (_e, key: string) => store.get(key));
ipcMain.handle('settings:set', (_e, key: string, value: unknown) => {
  if (key === 'profileAccount' || key === 'authToken') return;
  store.set(key, value);
  // Wire autoStart to macOS login item
  if (key === 'autoStart') {
    app.setLoginItemSettings({ openAtLogin: !!value, openAsHidden: true });
  }
  // Wire maxConcurrent live — no restart required to take effect
  if (key === 'maxConcurrent') {
    syncAgent?.setMaxConcurrent(value as number);
  }
});

// Bounce candidates — version confirmation flow
ipcMain.handle('bounces:getPending', () => getPendingBounceCandidates());
ipcMain.handle('bounces:resolve', async (_e, id: string, action: string) => {
  // Resolve the candidate status first
  resolveBounceCandidate(id, action as any);

  if (action !== 'confirmed' && action !== 'master' && action !== 'stem') return;

  // Fetch candidate from DB (already resolved above)
  const c = getBounceCandidateById(id);
  if (!c) return;

  const label = action === 'master' ? 'master' : action === 'stem' ? 'stem' : 'bounce';
  const now = new Date().toISOString();

  // Ensure the file exists on disk
  if (!fs.existsSync(c.file_path)) {
    logActivity({ id: crypto.randomUUID(), type: 'sync_error',
      message: `Cannot create version: file not found: ${c.file_name}`,
      project_id: c.project_id ?? undefined });
    return;
  }
  const activeToken = getDecryptedToken();
  const checksum = await fileChecksum(c.file_path).catch(() => null);
  if (!checksum || getDecryptedToken() !== activeToken) return;

  // Ensure we have a files row for this bounce (needed for syncAgent.syncFile)
  const existingFiles = c.project_id ? (getFilesByProject(c.project_id) as any[]) : [];
  let fileRow = existingFiles.find((f: any) => f.file_path === c.file_path);
  if (!fileRow) {
    const fid = crypto.randomUUID();
    const ext = c.file_path.split('.').pop() ?? 'wav';
    upsertFile({
      id: fid,
      project_id: c.project_id ?? '__standalone__',
      file_path: c.file_path,
      file_name: c.file_name,
      file_type: ext,
      file_size: c.file_size ?? 0,
      checksum,
      role: c.role ?? label,
      created_at: now,
      modified_at: now,
    });
    fileRow = { id: fid };
  }

  const projectId = c.project_id as string | null;
  const existingVersionId = projectId ? getBounceRevisionId(projectId, c.file_path, checksum) : null;
  if (projectId && existingVersionId) {
    sendVersionCreated(projectId, existingVersionId);
    return;
  }

  const versionId = crypto.randomUUID();
  if (projectId) {
    createVersion({
      id: versionId,
      project_id: projectId,
      file_path: c.file_path,
      file_size: c.file_size ?? 0,
      checksum,
      label: c.file_name,
      version_type: label,
      confirmed: 1,
      created_at: now,
    });
  }

  enqueueSyncItem({
    id: crypto.randomUUID(),
    project_id: projectId ?? '__standalone__',
    file_id: fileRow.id,
    file_name: c.file_name,
    type: 'dependency_upload',
    priority: 9,
    created_at: now,
  });

  logActivity({
    id: crypto.randomUUID(),
    type: 'version_created',
    message: `New ${label} version: ${c.file_name}`,
    project_id: projectId ?? undefined,
    metadata: { filePath: c.file_path, label, versionId },
  });

  // Kick the sync agent immediately
  syncAgent?.tick();

  sendVersionCreated(projectId, projectId ? versionId : undefined);
});
ipcMain.handle('versions:getByProject', (_e, projectId: string) => getVersionsByProject(projectId));

// Association Engine IPC
ipcMain.handle('association:getPending', () => {
  return getPendingAssociations(50);
});

ipcMain.handle('association:confirm', (_e, queueId: string, projectName?: string) => {
  // Fetch the queue item so we can write asset_associations for every file pair
  const db = require('./db').getDb() as import('better-sqlite3').Database;
  const row = db.prepare('SELECT file_ids, relationship, confidence FROM association_queue WHERE id = ?').get(queueId) as
    { file_ids: string; relationship: string; confidence: number } | undefined;

  resolveAssociationQueue(queueId, 'confirmed');

  if (row) {
    try {
      const fileIds = JSON.parse(row.file_ids) as string[];
      confirmQueueItem(db, queueId, fileIds, row.relationship as any, row.confidence);
    } catch { /* non-fatal — association rows are best-effort */ }
  }

  logActivity({
    id: crypto.randomUUID(),
    type: 'association_confirmed',
    message: `Confirmed association${projectName ? `: ${projectName}` : ''}`,
    metadata: { queueId, projectName },
  });
  return { ok: true };
});

ipcMain.handle('association:reject', (_e, queueId: string) => {
  resolveAssociationQueue(queueId, 'rejected');
  logActivity({
    id: crypto.randomUUID(),
    type: 'association_rejected',
    message: `Rejected association: ${queueId}`,
    metadata: { queueId },
  });
  return { ok: true };
});

ipcMain.handle('association:undo', (_e, associationId: string) => {
  undoAssociation(associationId);
  logActivity({
    id: crypto.randomUUID(),
    type: 'association_undone',
    message: `Undid association: ${associationId}`,
    metadata: { associationId },
  });
  return { ok: true };
});

ipcMain.handle('association:classifyFile', (_e, filePath: string) => {
  try {
    const stat = fs.statSync(filePath);
    const result = classifyFileV1(filePath, stat);
    updateFileClassificationByPath(filePath, {
      classifier_role:       result.role,
      classifier_confidence: result.confidence,
      name_tokens:           JSON.stringify(result.tokens),
    });
    return result;
  } catch (err) {
    return { error: String(err) };
  }
});

// Bridge status
ipcMain.handle('bridge:getStatus', () => {
  const fs = require('fs') as typeof import('fs');
  const os = require('os') as typeof import('os');
  const path = require('path') as typeof import('path');
  const tokenPath = path.join(os.homedir(), '.wavi', 'bridge-token');
  const tokenExists = fs.existsSync(tokenPath);
  let tokenPerm = '';
  try {
    tokenPerm = (fs.statSync(tokenPath).mode & 0o777).toString(8);
  } catch { /* ignore */ }
  const { BRIDGE_PORT, BRIDGE_HOST, getBridgeToken } = require('./bridgeServer') as typeof import('./bridgeServer');
  const token = getBridgeToken();
  return {
    port: BRIDGE_PORT,
    host: BRIDGE_HOST,
    tokenExists,
    tokenPerm,
    tokenHint: token.length > 8 ? token.slice(0, 8) + '…' : '',
    online: token.length > 0,
  };
});

// MuseHub
ipcMain.handle('musehub:isSession', () => isMuseHubSession());
ipcMain.handle('musehub:getUserInfo', () => getMuseHubUserInfo());
ipcMain.handle('musehub:getEntitlement', () => getCachedEntitlement(store));
ipcMain.handle('musehub:checkUsage', async () => {
  return checkAndIncrementUsage(store);
});
ipcMain.handle('musehub:refreshSession', async () => {
  const result = await startMuseHubSession(store);
  return result;
});

// ── Memory — backed by project_facts, not electron-store ─────────────────────
//
// These four channels keep their names and their observable behaviour; only
// the storage changed. Project Brain is now the single persistent memory, so
// there is no second store to drift out of sync.
//
// Scope is GLOBAL (project_id NULL): the legacy store was app-wide, and
// filing those entries under an arbitrary project would misclassify them.
// Everything here is explicit user memory — kind 'stated', origin 'user' —
// never derived, because a person typed it.

/** Runs once; safe to call on every launch. */
function migrateLegacyMemoryOnce(): void {
  try {
    if (store.get('migratedMemoryV1', false) === true) return;
    const legacy = store.get('memory', null) as Record<string, any> | null;
    if (!legacy || typeof legacy !== 'object' || Object.keys(legacy).length === 0) {
      store.set('migratedMemoryV1', true);
      return;
    }

    const existing = new Map<string, { id: string; key: string; kind: 'derived' | 'stated'; value: string; observedAt: string }>();
    for (const r of listMemoryRowsForMigration()) {
      existing.set(r.key, { id: r.id, key: r.key, kind: r.kind === 'derived' ? 'derived' : 'stated', value: r.value, observedAt: r.observed_at });
    }

    const plan = planLegacyMemoryMigration(legacy, existing, new Date().toISOString());
    for (const a of plan.actions) {
      if (a.action === 'skip') continue;
      if (a.action === 'supersede') supersedeMemoryFact(a.supersedeId, new Date().toISOString());
      insertMemoryFact({
        id: crypto.randomUUID(), project_id: null, key: a.fact.key, value: a.fact.value,
        kind: a.fact.kind, source_origin: a.fact.source.origin, source_producer: a.fact.source.producer,
        observed_at: a.fact.observedAt, category: 'note',
      });
    }
    if (plan.willWrite > 0 || plan.skipped.length > 0) {
      mainLog(`[memory] legacy migration: ${plan.willWrite} migrated, ${plan.skipped.length} skipped`);
    }
    // The legacy blob is deliberately NOT deleted. The transfer has succeeded,
    // but leaving the original in place costs nothing and is the only rollback
    // path if something about the migration proves wrong. Nothing reads it
    // again — `migratedMemoryV1` stops this running a second time.
    store.set('migratedMemoryV1', true);
  } catch (e: any) {
    // A failed migration must never stop the app from starting; the next
    // launch retries, and the legacy data is still intact.
    mainLog(`[memory] legacy migration failed (legacy data left untouched): ${e?.message}`);
  }
}

ipcMain.handle('memory:list', () => listMemory(null));

ipcMain.handle('memory:get', (_e, key: string) => {
  const row = getBelievedMemoryRow(null, String(key ?? ''));
  return row ? row.value : null;
});

ipcMain.handle('memory:set', (_e, key: string, value: string, category = 'note') => {
  const k = String(key ?? '').trim();
  if (!k) return;
  const now = new Date().toISOString();
  // Supersede rather than overwrite, so the previous value stays recoverable.
  const prior = getBelievedMemoryRow(null, k);
  if (prior) {
    if (prior.value === String(value) && (prior.category ?? 'note') === category) return; // no-op
    supersedeMemoryFact(prior.id, now);
  }
  insertMemoryFact({
    id: crypto.randomUUID(), project_id: null, key: k, value: String(value ?? ''),
    kind: 'stated', source_origin: 'user', source_producer: 'ui',
    observed_at: now, category: String(category ?? 'note'),
  });
});

ipcMain.handle('memory:delete', (_e, key: string) => {
  // Supersedes exactly the one believed record for this key. It disappears
  // from list()/get() as the user expects, and no unrelated project fact is
  // touched — there is no key- or scope-wide delete anywhere in this path.
  const row = getBelievedMemoryRow(null, String(key ?? ''));
  if (row) supersedeMemoryFact(row.id, new Date().toISOString());
});

// App
ipcMain.handle('app:relaunch', () => {
  app.relaunch();
  app.exit(0);
});

// ── Authenticated staging smoke (dev-only; see electron/stagingSmoke.ts) ─────
// Gated at the call site by WAVI_SMOKE=1 AND IS_DEV_API. Polls for a token so
// the operator has time to complete the single interactive Privy sign-in, then
// runs the read-only sequence through the same flows the IPC handlers use.
async function startStagingSmoke() {
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  const { runStagingSmoke } = require('./stagingSmoke') as typeof import('./stagingSmoke');

  const role = (process.env.WAVI_SMOKE_ROLE ?? 'owner') as 'owner' | 'collaborator' | 'foreign';
  const outPath = process.env.WAVI_SMOKE_OUT ?? pathMod.join(app.getPath('userData'), 'staging-smoke.json');
  const waitMs = Number(process.env.WAVI_SMOKE_WAIT_MS ?? 300_000);

  console.warn(`[smoke] armed · role=${role} · api=${API_BASE}`);
  console.warn('[smoke] waiting for interactive Privy sign-in…');

  const deadline = Date.now() + waitMs;
  let token: string | null = null;
  while (Date.now() < deadline) {
    token = getDecryptedToken();
    if (token) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  if (!token) {
    console.error('[smoke] no token before timeout — sign-in did not complete. Nothing was run.');
    return;
  }
  console.warn('[smoke] token present — running sequence');

  // Resolve the cloud project to exercise: explicit override, else the first
  // local project that has actually been synced to the cloud.
  let projectId = process.env.WAVI_SMOKE_PROJECT_ID ?? '';
  if (!projectId) {
    try {
      const rows = require('./db').getProjects() as any[];
      projectId = rows.find((r) => r.cloud_id)?.cloud_id ?? '';
    } catch { /* reported below */ }
  }
  if (!projectId) {
    console.error('[smoke] no cloud project available. Set WAVI_SMOKE_PROJECT_ID=<cloud project uuid>.');
    return;
  }

  try {
    const report = await runStagingSmoke(
      {
        ...mpDeps(token),
        projectId,
        resolveIdentifier: process.env.WAVI_SMOKE_IDENTIFIER ?? null,
        apiBase: API_BASE,
      },
      role,
    );
    fsMod.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.warn(`[smoke] ${report.pass ? 'PASS' : 'FAIL'} · evidence written to ${outPath}`);
    for (const s of report.steps) console.warn(`[smoke]   ${s.outcome.padEnd(19)} ${s.step}${s.reason ? ` (${s.reason})` : ''}`);
  } catch (e) {
    console.error('[smoke] harness error:', (e as any)?.message ?? String(e));
  }
}
