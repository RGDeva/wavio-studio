import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectManifest } from './projectManifest/manifest';
import type { RecipeService } from './pluginRecipes/recipeService';
import type { ReviewVersion } from './reviewNotes';
import {
  baselineBefore, collaboratorActivity, crossDawBlockers, missingDependencies, projectSummary, type RecentAction,
} from './projectIntelligence/intelligence';
import { DEFAULT_SAMPLE_LIMIT, isLibrarySample, parseSampleRole, type LibraryFile } from './sampleScout/sampleScout';
import { findSamplesInLibrary, type FindSamplesRequest } from './sampleScout/findSamplesRanking';
import type { FindOutcome } from './sampleScout/sampleRankProtocol';
import { checkMix, compareMixToReference, type MixCheckDeps } from './mixCheck/mixCheck';
import { compareMixVersions, type MixVersionsDeps } from './mixCheck/mixVersions';
import { checkDelivery } from './mixCheck/delivery';
import { checkStems } from './mixCheck/stemPack';
import { reviewTakes, type TakeReviewDeps } from './takeReview/takeReview';
import { buildSessionReport } from './sessionReport/sessionReport';
import { planReportTarget, sha256, writeReportFile, NOTES_FOLDER } from './sessionReport/reportFile';
import { MAX_PER_PROJECT, recentInsightsReceipt, type InsightSnapshot } from './insights/insightLog';
import { MAX_FIXES, collectFixes, nextFixesReceipt, offerNextCommands, readNotes } from './insights/nextFixes';
import { noteFollowup, type NoteFollowupDeps } from './insights/noteFollowup';
import { draftNoteReply } from './insights/noteReplyDraft';
import { sendReadiness, type PublishedAs, type SendReadinessDeps } from './insights/sendReadiness';
import { planSendPackage, sendPackageReceipt, writeSendPackage, type ApprovedPackage, type PackageDisk } from './insights/sendPackage';
import { projectChanges } from './insights/projectChanges';
import { currentHint, parseDismissed } from './insights/currentHint';
import { createDismissalLimit, createIssuedHints, dismissStudioHint, type DismissalCapStore, type DismissOutcome } from './insights/dismissHint';

/** Receipts are read by people: "Dec 24, 2026, 6:08 AM" rather than an ISO string. Unparseable input is shown as-is. */
export function readableTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value
    : parsed.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function readableSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'size unknown';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let size = bytes / 1024, unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

export type AgentCommand = 'find_latest_version' | 'find_stem' | 'create_private_link'
  | 'play_section' | 'diff_versions' | 'prepare_fl_studio_package' | 'link_listener_analytics'
  | 'list_stems' | 'open_in_ableton' | 'list_unresolved_comments' | 'list_recent_projects' | 'download_activity'
  | 'find_room_contribution'
  | 'project_summary' | 'missing_dependencies' | 'cross_daw_blockers' | 'collaborator_activity'
  | 'find_samples'
  | 'export_plugin_recipe' | 'check_plugin_recipe'
  | 'check_mix' | 'compare_mix_to_reference'
  | 'review_takes'
  | 'compare_mix_versions'
  | 'check_delivery'
  | 'check_stems'
  | 'preview_session_report' | 'write_session_report'
  | 'recent_insights'
  | 'next_fixes'
  | 'note_followup'
  | 'draft_note_reply'
  | 'send_readiness'
  | 'prepare_send_package'
  | 'project_changes'
  | 'current_hint'
  | 'dismiss_hint';

export type AgentCommandResult =
  | { status: 'verified'; receipt: { tool: AgentCommand; projectId: string; summary: string; evidence: string[]; filePath?: string;
    /** Collaborator the receipt verified, so a follow-up “she” resolves to a real author. */
    collaborator?: string;
    /** draft_note_reply on the desktop: the reply text the composer's Copy action copies. Never sent anywhere. */
    draft?: string;
    /**
     * The next commands Studio offers, in order, each confirmed to route exactly by the composer's matcher
     * (next_fixes, note_followup, send_readiness, project_changes). The companion reads its Next row from this
     * field only, never from summary or evidence text, which can quote a collaborator's note verbatim.
     */
    nextCommands?: string[];
    /**
     * current_hint only, when Studio has a hint: an opaque id that stays the same while the hint does (the companion's
     * dismissals key on it), the event the hint came from, and when the composer stops offering it (ISO 8601). Never a
     * path or a checksum (insights/currentHint.ts).
     */
    hint?: { id: string; event: string; expiresAt: string };
    /**
     * dismiss_hint only: which hint and what Studio did. `dismissed` when the desktop composer stops showing it now,
     * `already_dismissed` and `nothing_to_dismiss` when nothing changed (insights/dismissHint.ts).
     */
    dismissal?: { id: string; outcome: DismissOutcome } } }
  | { status: 'preview'; approval: { token: string; summary: string;
    /** The tool the token confirms, when it is not the previewing tool itself (preview_session_report -> write_session_report). */
    confirmTool?: AgentCommand;
    /** Where the approved write would land, and the exact text it would write. */
    filePath?: string; document?: string } }
  | { status: 'denied' | 'unavailable' | 'not_found' | 'ambiguous' | 'expired' | 'failed' | 'unsupported'; reason: string; evidence?: string[] };

export type LinkOptions = { allowDownload: boolean; expiresAt: string | null };
/** The receipt's structured next commands, present only when Studio offers some. */
const nextCommands = (next: string[]) => (next.length ? { nextCommands: [...next] } : {});
type Failure = Extract<AgentCommandResult, { reason: string }>;
type LinkPlan = { fingerprint: string; summary: string };
type Observed = { summary: string; evidence: string[]; downloads?: number; linkCount?: number; filePath?: string; collaborator?: string };
type LinkCommands = {
  preview: (id: string) => Promise<LinkPlan | Failure>;
  create: (id: string, options: LinkOptions, fingerprint: string) => Promise<Observed | Failure>;
  analytics: (id: string, linkId?: string, projectDownloads?: boolean) => Promise<Observed | Failure>;
};

function linkOptions(args: Record<string, unknown>, now: number): LinkOptions | Failure {
  if (args.allowDownload !== undefined && args.allowDownload !== 'true' && args.allowDownload !== 'false') {
    return { status: 'denied', reason: 'Download permission must be true or false.' };
  }
  if (args.allowStream !== undefined && args.allowStream !== 'true') {
    return { status: 'denied', reason: 'Private review links require an enabled streaming preview.' };
  }
  if (args.allowComment !== undefined && args.allowComment !== 'true') {
    return { status: 'denied', reason: 'The private Project Link contract requires comment mode.' };
  }
  const expires = args.expiresAt === undefined ? null : Date.parse(args.expiresAt as string);
  if (expires !== null && (!Number.isFinite(expires) || expires <= now)) {
    return { status: 'denied', reason: 'Provide a future expiry timestamp.' };
  }
  return { allowDownload: args.allowDownload === 'true', expiresAt: expires === null ? null : new Date(expires).toISOString() };
}

interface Version {
  id: string;
  label: string;
  created_at: string;
  file_size: number;
  checksum: string | null;
  version_type: string;
  confirmed: number;
}

type IndexedFile = { id: string; file_name: string; file_path: string; local_status?: string };

const words = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const basenameWords = (fileName: string) => words(fileName.replace(/\.[^.]+$/, ''));

export function isIndexedAudioStem(file: IndexedFile): boolean {
  if (!/\.(wav|aiff?|flac|mp3|m4a|aac|ogg|opus)$/i.test(file.file_name)) return false;
  const underStemsFolder = file.file_path.toLowerCase().split(/[/\\]/).slice(0, -1).includes('stems');
  const name = basenameWords(file.file_name);
  return underStemsFolder || (name.includes('stem') && !name.some(word => ['take', 'reference', 'ref'].includes(word)));
}

interface CommandDependencies {
  session: () => string | null;
  project: (id: string) => { name: string; source: string } | null;
  versions: (id: string) => Version[];
  versionPair?: (projectId: string, first: string, second: string) => Version[];
  /** Up to 50 recent versions, newest first, for "since yesterday" baselines. */
  versionHistory?: (projectId: string) => Version[];
  recentProjects?: (since: string) => { id: string; project_name: string }[];
  openAbleton?: (source: string, current: () => boolean) => Promise<Observed | Failure>;
  files: (id: string) => IndexedFile[];
  package: (id: string) => Promise<{ root: string; assets: number } | null>;
  links?: LinkCommands;
  roomContribution?: (projectId: string, author: string, track: string, current: () => boolean) => Promise<Observed | Failure>;
  /** Read-only project manifest (projectManifest/). Never writes the project. */
  manifest?: (projectId: string) => Promise<ProjectManifest | Failure>;
  /** Published review notes for the project, from the authenticated notes source. */
  reviewVersions?: (projectId: string) => Promise<ReviewVersion[] | Failure>;
  /** Studio's indexed audio files across the whole library (read-only; never fetched from anywhere). */
  sampleLibrary?: () => LibraryFile[];
  /**
   * The same find_samples ranking off the main thread (sampleScout/sampleRankPool): the worker
   * reads the library itself and returns the summary and evidence lines. When set, it is used
   * instead of reading sampleLibrary here. It falls back inline on its own; it resolves
   * unavailable only when Studio is shutting down.
   */
  findSamples?: (request: FindSamplesRequest) => Promise<FindOutcome>;
  /** Plugin chain recipes (pluginRecipes/). Export writes only through an approval token. */
  recipes?: Pick<RecipeService, 'plan' | 'write' | 'check'>;
  /** Mix Check (mixCheck/): measures indexed renders only. Read-only. */
  mixCheck?: MixCheckDeps;
  /** Take Review (takeReview/): measures indexed takes of one project. Read-only. */
  takeReview?: TakeReviewDeps;
  /** Mix Version Compare (mixCheck/mixVersions): measures two indexed renders of one mix. Read-only. */
  mixVersions?: MixVersionsDeps;
  /** What Bounce Insight, Stem Insight and Missing on save sent this run (insights/insightLog). Read-only, in memory. */
  insights?: (projectId: string) => InsightSnapshot;
  /**
   * The composer's own matcher, asked through the window (remoteIntentBridge.ts). next_fixes offers a
   * next command only when this routes it exactly. Untrusted: its answer is compared, never run.
   */
  matchIntent?: (text: string) => Promise<unknown>;
  /**
   * note_followup (insights/noteFollowup.ts): the publish record of a published version (main-side,
   * signed-in account only), a sha256 of a file, and Mix Check's analyser over one stretch. Read-only.
   */
  noteFollowup?: {
    published: (projectId: string, versionId: string) => ReturnType<NoteFollowupDeps['published']>;
    hash: NoteFollowupDeps['hash'];
    probe: NoteFollowupDeps['probe'];
    measure: NoteFollowupDeps['measure'];
  };
  /**
   * send_readiness (insights/sendReadiness.ts), next to noteFollowup's reads: Bounce Insight's measurement
   * of exact bytes, Mix Check's analyser over a whole file and over one stretch at background priority, and
   * the signed-in account's publish records by checksum. Read-only.
   */
  sendReadiness?: {
    cachedAnalysis?: SendReadinessDeps['cachedAnalysis'];
    analyze: SendReadinessDeps['analyze'];
    measure: NoteFollowupDeps['measure'];
    /** Undefined when the records cannot be read (no known account): reported as not checked. */
    publishedAs: (projectId: string, checksum: string) => PublishedAs[] | undefined;
  };
  /**
   * prepare_send_package (insights/sendPackage.ts): the disk checks and the render's size. Tests inject a
   * read-only folder or a full disk; Studio uses the real file system.
   */
  sendPackage?: { disk?: PackageDisk; size?: (filePath: string) => Promise<number | null> };
  /**
   * current_hint (insights/currentHint.ts): the desktop composer's top hint for one project, asked of the window
   * (remoteIntentBridge createRendererHintReader). Untrusted; checked before anything is returned. Read-only.
   */
  currentHint?: (projectId: string, projectName: string, depth: number) => Promise<unknown>;
  /**
   * dismiss_hint (insights/dismissHint.ts): asks the window to record a hint current_hint issued in the composer's
   * dismissal set (remoteIntentBridge createRendererHintDismisser). Kept on this computer only (the window saves its
   * dismissals through insights/hintDismissalFile.ts); nothing is sent.
   */
  dismissHint?: (request: { projectId: string; projectName: string; composerId: string; at: number }) => Promise<unknown>;
  /**
   * The sign-in generation, without the access token that `session` includes, or null when signed out. current_hint's
   * ids are kept by it so a token refresh does not forget them; without it they are kept by `session`.
   */
  hintSession?: () => string | null;
  /** Where the companion dismissal cap's times survive a restart (insights/hintDismissalFile.ts). Without it, memory only. */
  dismissalCaps?: DismissalCapStore;
  now?: () => number;
}

const INTELLIGENCE_TOOLS = new Set<AgentCommand>(['project_summary', 'missing_dependencies', 'cross_daw_blockers', 'collaborator_activity']);
/** Reads about Studio itself rather than actions on a project, so a summary never lists them as the last thing done. */
const NOT_ACTIONS = new Set<AgentCommand>([...INTELLIGENCE_TOOLS, 'recent_insights', 'next_fixes', 'note_followup', 'draft_note_reply', 'send_readiness', 'project_changes', 'current_hint', 'dismiss_hint']);
/** Verified receipts this Studio session produced, newest first, so a summary can name the last real action. */
const RECENT_ACTION_LIMIT = 10;

export function createAgentCommandExecutor(deps: CommandDependencies) {
  const approvals = new Map<string, { tool: AgentCommand; session: string; projectId: string; source: string; expires: number;
    link?: { fingerprint: string; options: LinkOptions }; recipe?: { track: string; fingerprint: string; fileName: string };
    /** The exact Markdown the producer saw. The write puts these bytes on disk, nothing rebuilt. */
    report?: { fileName: string; content: string; sha256: string };
    /**
     * The exact package the preview listed: the render's checksum and size and each text file's bytes. `recipient`
     * is the name as said, for the receipt's words; `collaborator` only when Studio matched it to a note author.
     */
    sendPackage?: { approved: ApprovedPackage; collaborator?: string; recipient?: string } }>();
  type Approval = typeof approvals extends Map<string, infer A> ? A : never;
  /** Single-use, session- and project-bound, two-minute approval tokens shared by every mutating command. */
  const reserveApproval = (approval: Omit<Approval, 'expires'>): string | null => {
    for (const [token, pending] of approvals) {
      if (pending.expires <= now() || pending.session !== approval.session) approvals.delete(token);
    }
    if (approvals.size >= 32) return null;
    const token = randomUUID();
    approvals.set(token, { ...approval, expires: now() + 120_000 });
    return token;
  };
  const consumeApproval = (token: string, tool: AgentCommand, session: string, projectId: string, source: string): Approval | Failure => {
    const approval = approvals.get(token);
    if (!approval || approval.expires <= now()) return { status: 'expired', reason: 'Approval expired or was already used. Request a new preview.' };
    if (approval.tool !== tool || approval.session !== session || approval.projectId !== projectId || approval.source !== source) {
      return { status: 'denied', reason: 'The approval does not match this session and project.' };
    }
    approvals.delete(token);
    return approval;
  };
  const now = deps.now ?? Date.now;
  /** The hints current_hint gave the companion, so dismiss_hint can find the composer's hint behind an opaque id. */
  const issuedHints = createIssuedHints(now);
  /** How many companion dismissals reached the desktop, per session and project (dismissHint.ts COMPANION_DISMISSALS_MAX). */
  const dismissalLimit = createDismissalLimit(now, deps.dismissalCaps);
  /**
   * The session current_hint's ids belong to: the sign-in generation when main gives it, so a routine access-token
   * refresh (which changes `session`) does not make dismiss_hint forget a hint it just issued. Sign-out and account
   * switches still change it.
   */
  const hintSession = () => deps.hintSession?.() ?? deps.session();
  /** send_readiness as the executor runs it, shared by prepare_send_package so the package's checklist is the same answer. */
  const runSendReadiness = (args: Record<string, unknown>, projectId: string, projectName: string, session: string, remote: boolean,
    onRender?: Parameters<typeof sendReadiness>[1]['onRender']) => {
    const followup = deps.noteFollowup!;
    const readiness = deps.sendReadiness!;
    const insights = deps.insights!;
    const mixCheck = deps.mixCheck!;
    const { reviewVersions } = deps;
    const version = typeof args.version === 'string' && /^[0-9]{1,3}$/.test(args.version) ? Number(args.version) : undefined;
    return sendReadiness({
      projectFiles: () => mixCheck.projectFiles(projectId),
      insights: () => insights(projectId),
      notes: () => readNotes(reviewVersions && (() => reviewVersions(projectId))),
      hash: followup.hash,
      cachedAnalysis: readiness.cachedAnalysis,
      analyze: readiness.analyze,
      publishedAs: checksum => readiness.publishedAs(projectId, checksum),
      followup: { published: versionId => followup.published(projectId, versionId), probe: followup.probe, measure: readiness.measure },
      matchIntent: deps.matchIntent,
      current: () => deps.session() === session,
      now,
    }, { projectName, author: typeof args.author === 'string' ? args.author : undefined, version, remote, onRender });
  };
  const recentActionsByProject = new Map<string, RecentAction[]>();
  const execute = async (tool: AgentCommand, args: Record<string, unknown>, context: { remote?: boolean }): Promise<AgentCommandResult> => {
    const session = deps.session();
    if (!session) return { status: 'denied', reason: 'Sign in to Wavi Studio first.' };
    if (tool === 'list_recent_projects') {
      if (!deps.recentProjects) return { status: 'unsupported', reason: 'The local project index is unavailable.' };
      const since = new Date(now());
      since.setDate(since.getDate() - (since.getDay() + 6) % 7);
      since.setHours(0, 0, 0, 0);
      const rows = deps.recentProjects(since.toISOString());
      return { status: 'verified', receipt: { tool, projectId: '', summary: rows.length
        ? `Indexed projects modified this week: ${rows.map(row => row.project_name).join(', ')}.`
        : 'No indexed projects were modified this week.', evidence: rows.map(row => row.id) } };
    }
    const projectId = args.projectId as string;
    const project = deps.project(projectId);
    if (!project) return { status: 'not_found', reason: 'Project not found in this Studio library.' };
    const receipt = (summary: string, evidence: string[], next: string[] = []): AgentCommandResult =>
      ({ status: 'verified', receipt: { tool, projectId, summary, evidence, ...nextCommands(next) } });
    if (tool === 'recent_insights') {
      if (!deps.insights) return { status: 'unavailable', reason: 'Studio’s insight log is unavailable.' };
      const limit = typeof args.limit === 'string' ? Math.min(Number(args.limit), MAX_PER_PROJECT) : MAX_PER_PROJECT;
      const result = recentInsightsReceipt(project.name, deps.insights(projectId), limit, now());
      return receipt(result.summary, result.evidence);
    }
    if (tool === 'next_fixes') {
      // Read-only: ranks what the insight log already holds and the published review notes say.
      // It measures nothing and re-reads no audio or project file (insights/nextFixes.ts).
      if (!deps.insights) return { status: 'unavailable', reason: 'Studio’s insight log is unavailable.' };
      const snapshot = deps.insights(projectId);
      const { reviewVersions } = deps;
      const notes = await readNotes(reviewVersions && (() => reviewVersions(projectId)));
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      const collected = collectFixes({ projectName: project.name, snapshot, notes, remote: context.remote === true });
      const offered = await offerNextCommands(collected.items.slice(0, MAX_FIXES), deps.matchIntent);
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      const result = nextFixesReceipt(project.name, { shown: offered.items, total: collected.items.length,
        notChecked: collected.notChecked, unchecked: offered.unchecked }, now());
      return receipt(result.summary, result.evidence, result.next);
    }
    if (tool === 'note_followup' || tool === 'draft_note_reply') {
      // Read-only: the collaborator's newest open note, the file Studio published that version from
      // (still hashing the same) and a newer local render, measured over the note's stretch.
      const followup = deps.noteFollowup;
      if (!followup || !deps.insights || !deps.mixCheck) {
        return { status: 'unavailable', reason: tool === 'note_followup' ? 'Note follow-up is unavailable.' : 'Reply drafts are unavailable.' };
      }
      const { reviewVersions, insights, mixCheck } = deps;
      const followupDeps: NoteFollowupDeps = {
        notes: () => readNotes(reviewVersions && (() => reviewVersions(projectId))),
        published: versionId => followup.published(projectId, versionId),
        insights: () => insights(projectId),
        projectFiles: () => mixCheck.projectFiles(projectId),
        hash: followup.hash, probe: followup.probe, measure: followup.measure,
        matchIntent: deps.matchIntent,
        current: () => deps.session() === session,
        now,
      };
      const input = { projectName: project.name, author: typeof args.author === 'string' ? args.author : undefined, remote: context.remote === true };
      if (tool === 'draft_note_reply') {
        // Words a reply from note_followup's facts only and sends nothing. The phone reads the draft in
        // the summary; only the desktop gets the draft field its Copy action copies.
        const drafted = await draftNoteReply(followupDeps, input);
        if ('status' in drafted) return drafted;
        return { status: 'verified', receipt: { tool, projectId, summary: drafted.summary, evidence: drafted.evidence, collaborator: drafted.collaborator,
          ...(input.remote ? {} : { draft: drafted.draft }) } };
      }
      const result = await noteFollowup(followupDeps, input);
      if ('status' in result) return result;
      return { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence, collaborator: result.collaborator,
        ...nextCommands(result.next) } };
    }
    if (tool === 'prepare_send_package') {
      // Writes only after approval, never sends. The phone is refused before it gets here (remoteReceiver
      // REQUIRES_DESKTOP); this guard keeps a remote caller from ever getting a token or a write.
      if (context.remote) return { status: 'denied', reason: 'Preparing a send package writes files on your computer, so Studio previews it and you approve it there.' };
      if (args.approvalToken !== undefined) {
        const approval = consumeApproval(args.approvalToken as string, tool, session, projectId, project.source);
        if ('status' in approval) return approval;
        if (!approval.sendPackage) return { status: 'denied', reason: 'The approval does not match this command.' };
        const { approved, collaborator, recipient } = approval.sendPackage;
        const written = await writeSendPackage(path.dirname(project.source), approved, { disk: deps.sendPackage?.disk });
        if ('status' in written) return written;
        const result = sendPackageReceipt(written, approved, recipient ?? collaborator);
        // The files are on disk by now; a receipt that hid that would be wrong.
        if (deps.session() !== session) return { status: 'denied', reason: `The Studio session changed after Studio prepared the send package. ${result.summary}` };
        return { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence, filePath: written.renderPath,
          ...(collaborator ? { collaborator } : {}) } };
      }
      const followup = deps.noteFollowup;
      const readinessDeps = deps.sendReadiness;
      if (!followup || !readinessDeps || !deps.insights || !deps.mixCheck) return { status: 'unavailable', reason: 'Send packages are unavailable.' };
      const { reviewVersions, insights, mixCheck } = deps;
      const author = typeof args.author === 'string' && args.author.trim() ? args.author : undefined;
      const current = () => deps.session() === session;
      const plan = await planSendPackage({
        readiness: async () => {
          let render: { filePath: string; fileName: string; checksum: string | null } | null = null;
          const result = await runSendReadiness(args, projectId, project.name, session, false, picked => { render = picked; });
          if ('status' in result) return result;
          if (!render) return { status: 'unavailable', reason: 'Send checks did not name a render.' };
          return { checklist: result.checklist, collaborator: result.collaborator, render };
        },
        // The reply draft only for a named collaborator: the package is for that person.
        draft: author ? () => draftNoteReply({
          notes: () => readNotes(reviewVersions && (() => reviewVersions(projectId))),
          published: versionId => followup.published(projectId, versionId),
          insights: () => insights(projectId),
          projectFiles: () => mixCheck.projectFiles(projectId),
          hash: followup.hash, probe: followup.probe, measure: readinessDeps.measure,
          current, now,
        }, { projectName: project.name, author, remote: false }) : undefined,
        size: deps.sendPackage?.size ?? (filePath => fs.promises.stat(filePath).then(stat => (stat.isFile() ? stat.size : null), () => null)),
        disk: deps.sendPackage?.disk,
        current, now,
      }, { projectName: project.name, projectFolder: path.dirname(project.source), author });
      if ('status' in plan) return plan;
      const token = reserveApproval({ tool, session, projectId, source: project.source,
        sendPackage: { approved: plan.approved, ...(plan.collaborator ? { collaborator: plan.collaborator } : {}),
          ...(plan.recipient ? { recipient: plan.recipient } : {}) } });
      if (!token) return { status: 'unavailable', reason: 'Too many pending approvals. Wait for an approval to expire.' };
      return { status: 'preview', approval: { token, summary: plan.summary, document: plan.document } };
    }
    if (tool === 'send_readiness') {
      // Read-only, sends nothing: a checklist for the newest full render from what Studio already has.
      if (!deps.noteFollowup || !deps.sendReadiness || !deps.insights || !deps.mixCheck) return { status: 'unavailable', reason: 'Send checks are unavailable.' };
      const result = await runSendReadiness(args, projectId, project.name, session, context.remote === true);
      if ('status' in result) return result;
      return { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence,
        ...(result.collaborator ? { collaborator: result.collaborator } : {}), ...nextCommands(result.next) } };
    }
    if (tool === 'project_changes') {
      // Read-only: what Studio recorded or measured since a published version (insights/projectChanges.ts),
      // from the reads note_followup and send_readiness already use. No new dependency, nothing written.
      const followup = deps.noteFollowup, readiness = deps.sendReadiness, insights = deps.insights, mixCheck = deps.mixCheck;
      if (!followup || !readiness || !insights || !mixCheck) return { status: 'unavailable', reason: 'What changed is unavailable.' };
      const { reviewVersions } = deps;
      const version = typeof args.version === 'string' && /^[0-9]{1,3}$/.test(args.version) ? Number(args.version) : undefined;
      const result = await projectChanges({
        notes: () => readNotes(reviewVersions && (() => reviewVersions(projectId))),
        published: versionId => followup.published(projectId, versionId),
        insights: () => insights(projectId),
        projectFiles: () => mixCheck.projectFiles(projectId),
        hash: followup.hash,
        cachedAnalysis: readiness.cachedAnalysis,
        analyze: readiness.analyze,
        matchIntent: deps.matchIntent,
        current: () => deps.session() === session,
        now,
      }, { projectName: project.name, version, remote: context.remote === true });
      if ('status' in result) return result;
      return receipt(result.summary, result.evidence, result.next);
    }
    if (tool === 'current_hint') {
      // Read-only: the hint the desktop composer would show for this project, from what Studio's background checks
      // already measured or read. Measures nothing. The follow-up and the return digest are desktop-only, so the phone
      // is refused here as well as in remoteReceiver.
      if (context.remote) return { status: 'denied', reason: 'Studio’s hints are about what it just saw on your computer, so they show in Wavi Studio and the Wavi Agent companion. Ask “What did Wavi notice?” instead.' };
      const read = deps.currentHint;
      if (!read) return { status: 'unavailable', reason: 'Studio’s hints are unavailable.' };
      const result = await currentHint({
        read: depth => read(projectId, project.name, depth),
        matchIntent: deps.matchIntent,
        current: () => deps.session() === session,
        remember: (id, issued) => {
          const issuedIn = hintSession();
          if (issuedIn) issuedHints.remember(id, { session: issuedIn, projectId, projectName: project.name, ...issued });
        },
      }, { projectId, projectName: project.name, dismissed: parseDismissed(args.dismissed) });
      if ('status' in result) return result;
      return { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence,
        ...nextCommands(result.next), ...(result.hint ? { hint: result.hint } : {}) } };
    }
    if (tool === 'dismiss_hint') {
      // Changes only which hints Studio's window shows (the composer's in-memory dismissals), the state its own x
      // button changes: no file, no network, nothing visible to anyone else, so no preview. Desktop and companion only.
      if (context.remote) return { status: 'denied', reason: 'Studio’s hints show in Wavi Studio and the Wavi Agent companion, so they are dismissed there.' };
      const issuedIn = hintSession();
      if (!issuedIn) return { status: 'denied', reason: 'The Studio session changed.' };
      const result = await dismissStudioHint({
        issued: issuedHints, session: issuedIn, limit: dismissalLimit, dismiss: deps.dismissHint, current: () => hintSession() === issuedIn,
      }, { projectId, projectName: project.name, hintId: args.hintId as string });
      if ('status' in result) return result;
      return { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence, dismissal: result.dismissal } };
    }
    if (INTELLIGENCE_TOOLS.has(tool)) {
      const fromIntelligence = (result: ReturnType<typeof missingDependencies>): AgentCommandResult =>
        result.status === 'verified'
          ? { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence,
            ...(result.collaborator ? { collaborator: result.collaborator } : {}) } }
          : result;
      if (tool === 'collaborator_activity') {
        if (!deps.reviewVersions) return { status: 'unavailable', reason: 'Published review notes are unavailable.' };
        const versions = await deps.reviewVersions(projectId);
        if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
        return 'status' in versions ? versions : fromIntelligence(collaboratorActivity(args.author as string, versions));
      }
      if (!deps.manifest) return { status: 'unavailable', reason: 'Project inspection is unavailable.' };
      const manifest = await deps.manifest(projectId);
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      if ('status' in manifest) return manifest;
      if (tool === 'missing_dependencies') return fromIntelligence(missingDependencies(manifest));
      if (tool === 'cross_daw_blockers') return fromIntelligence(crossDawBlockers(manifest, args.targetDaw as string | undefined));
      const reviewVersions = deps.reviewVersions ? await deps.reviewVersions(projectId) : null;
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return fromIntelligence(projectSummary({
        projectName: project.name, manifest,
        reviewVersions: reviewVersions && !('status' in reviewVersions) ? reviewVersions : null,
        recentActions: recentActionsByProject.get(projectId) ?? [],
      }));
    }
    if (tool === 'find_samples') {
      const { findSamples, sampleLibrary } = deps;
      if (!findSamples && !sampleLibrary) return { status: 'unavailable', reason: 'The local sample index is unavailable.' };
      const requested = typeof args.role === 'string' ? parseSampleRole(args.role) : undefined;
      if (requested === null) {
        return { status: 'not_found', reason: `Wavi does not know the sample role “${args.role}”. Try kick, snare, clap, hat, perc, 808, bass, vocal, chop, pad, fx, loop or one-shot.` };
      }
      const noLibrary: AgentCommandResult = { status: 'unavailable', reason: 'Studio has not indexed any audio outside this project yet. Add a sample folder to Studio’s watched folders first.' };
      // Inline: read here and refuse an empty library before parsing the project, as before. Through
      // the worker, the library is read there, so the same refusal comes back after the manifest read.
      const library = findSamples ? null : sampleLibrary!();
      if (library && !library.some(file => file.project_id !== projectId && isLibrarySample(file))) return noLibrary;
      // Without a readable project, tempo and key are unavailable and the ranking says so; it still runs on roles.
      const manifest = deps.manifest ? await deps.manifest(projectId) : { status: 'unavailable' as const, reason: 'Project inspection is unavailable.' };
      if (library && deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      const request: FindSamplesRequest = {
        projectId, projectName: project.name, manifest: 'schema' in manifest ? manifest : { reason: manifest.reason },
        role: requested, limit: typeof args.limit === 'string' ? Number(args.limit) : DEFAULT_SAMPLE_LIMIT,
      };
      const outcome = library ? findSamplesInLibrary(request, library) : await findSamples!(request);
      // Same order of refusals as inline: an empty library is reported before a session change.
      if (outcome.status === 'no_library') return noLibrary;
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      if (outcome.status === 'unavailable') return outcome;
      if (!outcome.evidence.length) return { status: 'not_found', reason: outcome.summary };
      return receipt(outcome.summary, outcome.evidence);
    }
    if (tool === 'find_room_contribution') {
      if (!deps.roomContribution) return { status: 'unsupported', reason: 'Room contributions are unavailable.' };
      const result = await deps.roomContribution(projectId, args.author as string, args.track as string, () => deps.session() === session);
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result : { status: 'verified', receipt: {
        tool, projectId, summary: result.summary, evidence: result.evidence, filePath: result.filePath,
        ...(result.collaborator ? { collaborator: result.collaborator } : {}),
      } };
    }
    if (tool === 'list_unresolved_comments') {
      return { status: 'unsupported', reason: 'The desktop review-note contract does not expose whether comments are resolved. Open the project’s review notes instead.' };
    }
    if (tool === 'open_in_ableton') {
      if (!deps.openAbleton) return { status: 'unsupported', reason: 'Open the indexed .als file in Ableton Live and enable the Wavi control surface.' };
      const result = await deps.openAbleton(project.source, () => deps.session() === session);
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result : receipt(result.summary, result.evidence);
    }
    if (tool === 'link_listener_analytics' || tool === 'download_activity') {
      if (!deps.links) return { status: 'unavailable', reason: 'Link Insights is not connected.' };
      const result = await deps.links.analytics(projectId, args.linkId as string | undefined, tool === 'download_activity');
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      if (tool === 'download_activity') {
        if ('status' in result && result.status === 'denied') return result;
        return { status: 'unsupported',
          reason: 'Downloader identities are not exposed by Link Insights. ' + ('status' in result ? result.reason
            : result.downloads === undefined ? 'No verified download count is available.'
              : `Verified: ${result.downloads} recorded downloads across ${result.linkCount ?? 1} Project Link(s).`),
          evidence: !('status' in result) && result.downloads !== undefined ? result.evidence : undefined };
      }
      return 'status' in result ? result : receipt(result.summary, result.evidence);
    }
    if (tool === 'find_stem' || tool === 'list_stems') {
      const role = words(args.role as string).join(' ');
      const files = role ? deps.files(projectId).filter(file =>
        file.local_status !== 'missing' && isIndexedAudioStem(file) &&
        (role === 'vocal' || role === 'vocals'
          ? basenameWords(file.file_name).some(word => word === 'vocal' || word === 'vocals')
          : ` ${basenameWords(file.file_name).join(' ')} `.includes(` ${role} `))) : [];
      if (!files.length) return { status: 'not_found', reason: 'No indexed stem matches that role.' };
      if (tool === 'list_stems') return receipt(`Indexed ${role} stems in ${project.name}: ${files.map(file => file.file_name).join(', ')}.`, files.map(file => file.id));
      if (files.length > 1) return { status: 'ambiguous', reason: `Which stem? ${files.map(file => file.file_name).join(', ')}.` };
      return receipt(`Found ${files[0].file_name} in ${project.name} (indexed stem).`, [files[0].id]);
    }
    if (tool === 'find_latest_version' || tool === 'diff_versions') {
      const first = args.firstVersionId as string | undefined;
      const second = args.secondVersionId as string | undefined;
      if (first && first === second) return { status: 'denied', reason: 'Choose two different versions.' };
      let versions = (first && second ? deps.versionPair?.(projectId, first, second) ?? [] : deps.versions(projectId))
        .filter(version => version.confirmed && version.version_type === 'project');
      // "What changed since yesterday?": the newest version made before the cutoff is the baseline.
      if (tool === 'diff_versions' && args.since !== undefined) {
        if (!deps.versionHistory) return { status: 'unavailable', reason: 'Version history is unavailable.' };
        versions = deps.versionHistory(projectId).filter(version => version.confirmed && version.version_type === 'project');
        const cutoff = new Date(args.since as string);
        if (!Number.isFinite(cutoff.getTime()) || cutoff.getTime() > now()) return { status: 'denied', reason: 'Provide a past date to compare since.' };
        const pair = baselineBefore(versions, cutoff);
        if (!pair) {
          const day = cutoff.toISOString().slice(0, 10);
          const newest = versions[0];
          return { status: 'not_found', reason: newest && Date.parse(newest.created_at) < cutoff.getTime()
            ? `No new confirmed version of ${project.name} since ${day}. The newest is ${newest.label}.`
            : `No confirmed version of ${project.name} from before ${day} to compare against.` };
        }
        versions = [pair.latest, pair.baseline];
      }
      const [latest, previous] = versions;
      if (!latest || (tool === 'diff_versions' && !previous)) {
        return { status: 'not_found', reason: tool === 'diff_versions' ? 'Two confirmed project versions are required.' : 'No confirmed project version is indexed.' };
      }
      if (tool === 'find_latest_version') {
        return receipt(`Latest indexed version of ${project.name}: ${latest.label}, ${readableTime(latest.created_at)}.`, [latest.id]);
      }
      const content = previous.checksum && latest.checksum
        ? (previous.checksum === latest.checksum ? 'The project-file checksums match.' : 'The project-file checksums differ.')
        : 'One or both checksums are unavailable.';
      return receipt(`Indexed version comparison for ${project.name}: ${previous.label} (${readableTime(previous.created_at)}, ${readableSize(previous.file_size)}) → ${latest.label} (${readableTime(latest.created_at)}, ${readableSize(latest.file_size)}). ${content} Track/plugin edits are not available.`,
        [previous.id, latest.id]);
    }
    if (tool === 'check_plugin_recipe') {
      if (!deps.recipes) return { status: 'unavailable', reason: 'Plugin chain recipes are unavailable.' };
      const source = typeof args.path === 'string' ? { path: args.path } : { track: args.track as string };
      const result = await deps.recipes.check(projectId, source, args.targetDaw as string);
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result : receipt(result.summary, result.evidence);
    }
    if (tool === 'check_mix' || tool === 'compare_mix_to_reference') {
      if (!deps.mixCheck) return { status: 'unavailable', reason: 'Mix Check is unavailable.' };
      const file = typeof args.file === 'string' ? args.file : undefined;
      const result = tool === 'check_mix'
        ? await checkMix(deps.mixCheck, { id: projectId, name: project.name }, { file, target: typeof args.target === 'string' ? args.target : undefined })
        : await compareMixToReference(deps.mixCheck, { id: projectId, name: project.name }, { reference: args.reference as string, file });
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result
        : { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence, filePath: result.filePath } };
    }
    if (tool === 'check_delivery') {
      // Delivery Check reads the same indexed renders as Mix Check, so it shares its dependency.
      if (!deps.mixCheck) return { status: 'unavailable', reason: 'Delivery Check is unavailable.' };
      const result = await checkDelivery(deps.mixCheck, { id: projectId, name: project.name }, {
        file: typeof args.file === 'string' ? args.file : undefined,
        preset: typeof args.preset === 'string' ? args.preset : undefined,
      });
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result
        : { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence, filePath: result.filePath } };
    }
    if (tool === 'check_stems') {
      // Stem Check reads the same index as Mix Check, so it shares its dependency.
      if (!deps.mixCheck) return { status: 'unavailable', reason: 'Stem Check is unavailable.' };
      // Track names only help find stems exported outside a Stems folder; without the manifest the folders still work.
      const manifest = deps.manifest ? await deps.manifest(projectId).catch(() => null) : null;
      const trackNames = manifest && !('status' in manifest) && manifest.tracks.status !== 'unavailable' ? manifest.tracks.value.map(track => track.name) : [];
      const result = await checkStems(deps.mixCheck, { id: projectId, name: project.name, root: project.source ? path.dirname(project.source) : undefined }, {
        folder: typeof args.folder === 'string' ? args.folder : undefined, trackNames,
      });
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result : receipt(result.summary, result.evidence);
    }
    if (tool === 'compare_mix_versions') {
      if (!deps.mixVersions) return { status: 'unavailable', reason: 'Mix Version Compare is unavailable.' };
      const result = await compareMixVersions(deps.mixVersions, { id: projectId, name: project.name }, {
        from: typeof args.from === 'string' ? args.from : undefined,
        to: typeof args.to === 'string' ? args.to : undefined,
      });
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result
        : { status: 'verified', receipt: { tool, projectId, summary: result.summary, evidence: result.evidence, filePath: result.filePath } };
    }
    if (tool === 'review_takes') {
      if (!deps.takeReview) return { status: 'unavailable', reason: 'Take Review is unavailable.' };
      const result = await reviewTakes({ now, ...deps.takeReview }, { id: projectId, name: project.name }, {
        source: typeof args.source === 'string' ? args.source : undefined,
        since: typeof args.since === 'string' ? args.since : undefined,
      });
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result : receipt(result.summary, result.evidence);
    }
    if (tool === 'preview_session_report') {
      if (!deps.mixCheck) return { status: 'unavailable', reason: 'Session reports are unavailable.' };
      // Read-only: gathers the index and measures renders and takes. Nothing is written or uploaded.
      const report = await buildSessionReport({
        projectFiles: deps.mixCheck.projectFiles, analyze: deps.mixCheck.analyze, now,
        versionHistory: deps.versionHistory, manifest: deps.manifest,
      }, { id: projectId, name: project.name }, {
        since: typeof args.since === 'string' ? args.since : undefined,
        reader: typeof args.reader === 'string' ? args.reader : undefined,
      });
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      if ('status' in report) return report;
      const target = planReportTarget(path.dirname(project.source), new Date(now()));
      const where = 'status' in target ? null : `${NOTES_FOLDER}/${target.fileName}`;
      const shape = `${report.lineCount} lines covering ${report.window}: ${report.sections.join(', ')}${report.truncated ? ' (cut at the line limit)' : ''}.`;
      if (context.remote) {
        // A phone may read the report. The write is approved on the computer, so no token is made here.
        return { status: 'verified', receipt: { tool, projectId,
          summary: `Session report for ${project.name}, ${shape} Nothing was written. To save it in the project folder, ask Wavi Studio on your computer.`,
          evidence: report.markdown.split('\n').filter(line => line.trim()) } };
      }
      if ('status' in target) return target;
      const content = report.markdown;
      const token = reserveApproval({ tool: 'write_session_report', session, projectId, source: project.source,
        report: { fileName: target.fileName, content, sha256: sha256(content) } });
      if (!token) return { status: 'unavailable', reason: 'Too many pending approvals. Wait for an approval to expire.' };
      return { status: 'preview', approval: { token, confirmTool: 'write_session_report', filePath: target.filePath, document: content,
        summary: `Write session notes for ${project.name} to ${where} in the project folder? ${shape} Nothing is uploaded or shared.` } };
    }
    if (tool === 'write_session_report') {
      const approval = consumeApproval(args.approvalToken as string, tool, session, projectId, project.source);
      if ('status' in approval) return approval;
      if (!approval.report) return { status: 'denied', reason: 'The approval does not match this command.' };
      const written = await writeReportFile(path.dirname(project.source), approval.report);
      if ('status' in written) return written;
      // The file is on disk by now; a receipt that hid that would be wrong.
      if (deps.session() !== session) return { status: 'denied', reason: `The Studio session changed after Studio wrote ${NOTES_FOLDER}/${written.fileName}.` };
      const renamed = written.fileName !== approval.report.fileName ? ` ${approval.report.fileName} already existed, so Studio used a new name.` : '';
      return { status: 'verified', receipt: { tool, projectId, filePath: written.filePath,
        summary: `Wrote and verified ${NOTES_FOLDER}/${written.fileName} in ${project.name}’s project folder (${written.bytes} bytes, sha256 ${written.sha256.slice(0, 12)}).${renamed} Nothing was uploaded or shared.`,
        evidence: [written.fileName, `sha256:${written.sha256}`] } };
    }
    if (tool === 'export_plugin_recipe') {
      if (!deps.recipes) return { status: 'unavailable', reason: 'Plugin chain recipes are unavailable.' };
      if (args.approvalToken === undefined) {
        // Preview: reads the project and builds the recipe in memory. Nothing is written.
        const plan = await deps.recipes.plan(projectId, args.track as string);
        if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
        if ('status' in plan) return plan;
        const token = reserveApproval({ tool, session, projectId, source: project.source,
          recipe: { track: args.track as string, fingerprint: plan.fingerprint, fileName: plan.fileName } });
        if (!token) return { status: 'unavailable', reason: 'Too many pending approvals. Wait for an approval to expire.' };
        return { status: 'preview', approval: { token, summary: plan.summary } };
      }
      const approval = consumeApproval(args.approvalToken as string, tool, session, projectId, project.source);
      if ('status' in approval) return approval;
      if (!approval.recipe) return { status: 'denied', reason: 'The approval does not match this command.' };
      const written = await deps.recipes.write(projectId, approval.recipe.track, approval.recipe);
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in written ? written
        : { status: 'verified', receipt: { tool, projectId, summary: written.summary, evidence: written.evidence, filePath: written.filePath } };
    }
    if (tool !== 'prepare_fl_studio_package' && tool !== 'create_private_link') {
      return { status: 'unavailable', reason: 'This command requires the versioned Wavi player.' };
    }
    if (args.approvalToken === undefined) {
      let summary = `Prepare a local portable package for ${project.name} for an FL Studio collaborator? Studio writes a separate folder; it does not share files or convert a project to .flp.`;
      let link: { fingerprint: string; options: LinkOptions } | undefined;
      if (tool === 'create_private_link') {
        if (!deps.links) return { status: 'unavailable', reason: 'Private Project Links are not connected.' };
        const options = linkOptions(args, now());
        if ('status' in options) return options;
        const plan = await deps.links.preview(projectId);
        if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
        if ('status' in plan) return plan;
        link = { fingerprint: plan.fingerprint, options };
        summary = `Create an invite-only Project Link for ${project.name}? ${plan.summary} Streaming and comments enabled; downloads ${options.allowDownload ? 'allowed' : 'disabled'}; ${options.expiresAt ? `expires ${options.expiresAt}` : 'no expiry'}. No invitations will be sent.`;
      }
      const token = reserveApproval({ tool, session, projectId, source: project.source, link });
      if (!token) return { status: 'unavailable', reason: 'Too many pending approvals. Wait for an approval to expire.' };
      return { status: 'preview', approval: { token, summary } };
    }
    const approval = consumeApproval(args.approvalToken as string, tool, session, projectId, project.source);
    if ('status' in approval) return approval;
    if (tool === 'create_private_link') {
      if (!deps.links || !approval.link) return { status: 'unavailable', reason: 'Private Project Links are not connected.' };
      if (approval.link.options.expiresAt && Date.parse(approval.link.options.expiresAt) <= now()) {
        return { status: 'expired', reason: 'The requested expiry passed. Request a new preview.' };
      }
      const result = await deps.links.create(projectId, approval.link.options, approval.link.fingerprint);
      if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
      return 'status' in result ? result : receipt(result.summary, result.evidence);
    }
    const result = await deps.package(projectId);
    if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
    return result && result.assets > 0
      ? receipt(`Verified local FL Studio handoff: ${result.assets} assets in ${result.root}. Nothing was shared.`, [result.root])
      : { status: 'unavailable', reason: 'Studio could not verify a handoff with assets. A partial folder may exist.' };
  };
  /** `context.remote`: the request came from a paired phone, which never receives an approval token. */
  return async (tool: AgentCommand, args: Record<string, unknown>, context: { remote?: boolean } = {}): Promise<AgentCommandResult> => {
    const result = await execute(tool, args, context);
    if (result.status === 'verified' && result.receipt.projectId && !NOT_ACTIONS.has(tool)) {
      const actions = recentActionsByProject.get(result.receipt.projectId) ?? [];
      actions.unshift({ tool, summary: result.receipt.summary, at: new Date(now()).toISOString() });
      recentActionsByProject.set(result.receipt.projectId, actions.slice(0, RECENT_ACTION_LIMIT));
    }
    return result;
  };
}
