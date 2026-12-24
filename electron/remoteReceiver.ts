import os from 'os';
import type { NavigateToCommentResult } from './reviewNotes';
import { getProjects, logActivity } from './db';
import crypto from 'crypto';
import type { AgentCommand, AgentCommandResult } from './agentCommands';
import { validAgentCommandArguments, validWorkflowArguments } from './studioActions';
import { planWorkflow, type WorkflowContext, type WorkflowId, type WorkflowResult } from './workflows/workflows';

export type RemoteActionType =
  | 'find_latest_mix'
  | 'play_comment'
  | 'list_recent_projects'
  | 'prepare_share_link'
  | 'agent_command'
  | 'workflow_proposal'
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
  'agent_command',
  'workflow_proposal',
]);

/** Actions that first claim the command with a `running` ack, so a second desktop or poll cannot run it twice. */
const CLAIMED_ACTIONS = new Set<string>(['play_comment', 'agent_command', 'workflow_proposal']);

/** Session scope a paired phone needs before Studio runs any assistant tool or workflow for it. */
export const ASSISTANT_READ_SCOPE = 'assistant:read';

/**
 * Typed agent tools a phone may run. Each only reads the local library, project files or
 * published notes and answers with the executor's own receipt; none previews, writes or
 * publishes anything. Kept explicit so a new tool is remote-only after a deliberate review.
 */
export const REMOTE_READ_ONLY_TOOLS: ReadonlySet<AgentCommand> = new Set<AgentCommand>([
  'find_latest_version', 'diff_versions', 'list_stems', 'find_stem', 'list_recent_projects',
  'project_summary', 'missing_dependencies', 'cross_daw_blockers', 'collaborator_activity',
  'list_unresolved_comments', 'link_listener_analytics', 'download_activity',
  'find_samples', 'check_plugin_recipe', 'check_mix', 'compare_mix_to_reference', 'review_takes',
  'compare_mix_versions', 'check_delivery', 'check_stems',
  // Studio's in-memory log of what it measured this run; file names and counts only.
  'recent_insights',
  // The phone reads the report text only: the executor answers a remote preview without an approval token.
  'preview_session_report',
]);

/** Tools that write locally, are visible to others, or drive this computer. The phone is told why instead. */
const REQUIRES_DESKTOP: Readonly<Record<string, string>> = {
  create_private_link: 'A Project Link is visible to other people, so Studio previews it and you approve it on your computer.',
  prepare_fl_studio_package: 'Building a handoff package writes files on your computer, so Studio previews it and you approve it there.',
  open_in_ableton: 'Opening a project drives the DAW on your computer. Open it from Wavi Studio.',
  find_room_contribution: 'Fetching a Room contribution saves audio on your computer. Run it from Wavi Studio.',
  play_section: 'Playback runs on your computer. Use Play comment, which needs transport permission, or Wavi Studio.',
  run_workflow: 'Workflows that write or share need approval on your computer. Ask for a workflow proposal instead.',
  export_plugin_recipe: 'Saving a plugin chain recipe writes a file in your project folder, so Studio previews it and you approve it there.',
  write_session_report: 'Saving session notes writes a file in your project folder, so Studio previews it and you approve it there.',
};

/** Workflows the phone may run outright. Every one of their steps must also be a remote read-only tool. */
export const REMOTE_RUNNABLE_WORKFLOWS: ReadonlySet<WorkflowId> = new Set<WorkflowId>([
  'session_preparation', 'missing_dependency_inspection', 'release_preparation',
  // From a phone its note step is the remote preview: the text with no token. Saving it needs the computer.
  'mix_handoff',
]);

/** A refusal whose message is safe to send back to the phone. */
class RemoteRefusal extends Error {}

/** A non-2xx answer from /api/remote. The background poll reads `status` to tell a 401 from a 5xx. */
export class RemoteApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

type ProjectRow = { id: string; project_name?: string; daw_type?: string; cloud_id?: string; sync_status?: string; modified_at?: string };
type ProjectMatch =
  | { status: 'found'; project: ProjectRow }
  | { status: 'not_found'; reason: string }
  | { status: 'ambiguous'; reason: string; candidates: { id: string; name: string | null }[] };

const candidatesOf = (rows: ProjectRow[]) => rows.slice(0, 5).map((p) => ({ id: p.id, name: p.project_name ?? null }));

/**
 * Pick one local project by name, or say honestly that there is none or more than one.
 * An empty query never matches everything, and a miss never falls back to some other project.
 */
export function matchProjectByName(projects: ProjectRow[], query: unknown): ProjectMatch {
  const q = typeof query === 'string' ? query.trim().toLowerCase().slice(0, 200) : '';
  if (!q) {
    return projects.length
      ? { status: 'ambiguous', reason: 'Name the project you mean.', candidates: candidatesOf(projects) }
      : { status: 'not_found', reason: 'No projects are indexed in Wavi Studio.' };
  }
  const named = (p: ProjectRow) => (p.project_name ?? '').toLowerCase();
  const exact = projects.filter((p) => named(p) === q);
  if (exact.length === 1) return { status: 'found', project: exact[0] };
  const partial = exact.length ? exact : projects.filter((p) => named(p).includes(q));
  if (partial.length === 1) return { status: 'found', project: partial[0] };
  if (!partial.length) return { status: 'not_found', reason: 'No indexed project matches that name.' };
  return { status: 'ambiguous', reason: 'More than one project matches. Name it more precisely.', candidates: candidatesOf(partial) };
}

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * Replace the user's home folder with `~` in every string of a receipt before it leaves this
 * computer. Executor evidence carries absolute paths, which would put the OS account name and
 * folder layout in the cloud record; the phone only needs the path below home. Sync uploads
 * send basenames for the same reason. Only a whole path segment matches, so a home of `sam` never
 * rewrites a sibling folder `samantha`.
 */
export function redactHomePaths<T>(value: T, home: string = os.homedir()): T {
  const root = home.replace(/[\\/]+$/, '');
  if (!root || root.length < 2) return value;
  const pattern = new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[\\\\/]|$)', 'g');
  const walk = (item: unknown): unknown => typeof item === 'string' ? item.replace(pattern, '~')
    : Array.isArray(item) ? item.map(walk)
    : isPlainObject(item) ? Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]))
    : item;
  return walk(value) as T;
}

interface ReceiverOptions {
  getToken: () => string | null;
  getServerUrl: () => string;
  generation: () => number;
  navigate: (input: unknown, requireUniqueAuthor: boolean, authorized: () => boolean) => Promise<NavigateToCommentResult>;
  /** The desktop's typed agent command executor. Only REMOTE_READ_ONLY_TOOLS ever reach it from here. */
  agentCommand?: (tool: AgentCommand, args: Record<string, unknown>, context?: { remote?: boolean }) => Promise<AgentCommandResult>;
  /** The desktop workflow runner. Only REMOTE_RUNNABLE_WORKFLOWS are started from here, never a decision on an existing run. */
  runWorkflow?: (args: Record<string, unknown>, context?: WorkflowContext) => Promise<WorkflowResult>;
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

  /** The id this desktop pairs and polls under, so the background poll only counts its own pairings. */
  get desktopDeviceId(): string {
    return this.deviceId;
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
    let data: any;
    try {
      data = await resp.json();
    } catch (error) {
      // A proxy 502 page is not JSON. Keep its status so the caller can back off instead of crashing.
      if (resp.ok) throw error;
      data = {};
    }
    if (!resp.ok) {
      throw new RemoteApiError(data?.error || `Remote API error (${resp.status})`, resp.status);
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

  /**
   * Re-read the pairing from the backend and confirm it is this desktop's, active, unrevoked,
   * unexpired and holds every scope. Done before each action, never cached across commands.
   */
  private async authorizedSession(cmd: RemoteCommandRecord, current: () => boolean, scopes: string[], refusal: string) {
    const session = (await this.listSessions()).find(s => s.id === cmd.session_id);
    if (!current() || !session || session.desktop_device_id !== this.deviceId ||
        session.status !== 'active' || session.revoked_at !== null ||
        !(Date.parse(session.expires_at) > Date.now()) || !Array.isArray(session.scopes) ||
        !scopes.every(scope => session.scopes.includes(scope))) {
      throw new RemoteRefusal(refusal);
    }
    const expiresAt = Date.parse(session.expires_at);
    return { live: () => current() && Date.now() < expiresAt };
  }

  /** The phone names cloud projects; run only when exactly one local copy is linked to it. */
  private localProjectFor(cloudProjectId: string): ProjectMatch {
    const matches = (getProjects() as ProjectRow[]).filter(project => project.cloud_id === cloudProjectId);
    if (matches.length === 1) return { status: 'found', project: matches[0] };
    return matches.length
      ? { status: 'ambiguous', reason: 'More than one local copy is linked to this cloud project. Choose one in Wavi Studio.', candidates: candidatesOf(matches) }
      : { status: 'not_found', reason: 'This cloud project has no local copy in Wavi Studio on this computer.' };
  }

  private async playComment(cmd: RemoteCommandRecord, current: () => boolean) {
    const { projectId, commentId } = cmd.payload ?? {};
    if (typeof projectId !== 'string' || !uuid.test(projectId) ||
        typeof commentId !== 'string' || !uuid.test(commentId)) {
      throw new Error('Select a cloud project and review comment by ID.');
    }
    const { live } = await this.authorizedSession(cmd, current, ['comments:navigate', 'transport:control'],
      'Remote navigation is not authorized.');
    const local = this.localProjectFor(projectId);
    if (local.status !== 'found') throw new Error('No unique local project for this comment.');
    const result = await this.opts.navigate({
      version: 1, tool: 'navigate_to_comment', arguments: { projectId: local.project.id, commentId },
    }, false, live);
    if (result.status !== 'seek_verified' && result.status !== 'opened_player') {
      throw new Error('Comment navigation was not confirmed.');
    }
    return { status: result.status, playbackVerified: result.status === 'seek_verified',
      ...(result.warning && { warning: result.warning }) };
  }

  /**
   * Run one read-only typed agent tool for a paired phone and hand back the executor's own
   * result. Anything that would preview, write, publish or drive the DAW is refused with
   * `requires_desktop`; approval tokens never travel from the phone.
   */
  private async agentCommand(cmd: RemoteCommandRecord, current: () => boolean): Promise<Record<string, unknown>> {
    const { live } = await this.authorizedSession(cmd, current, [ASSISTANT_READ_SCOPE],
      'Studio Remote is not allowed to use the assistant. Pair again with assistant access.');
    const payload = isPlainObject(cmd.payload) ? cmd.payload : {};
    const { tool, projectId, fields = {} } = payload;
    if (typeof tool !== 'string' || !tool) return { status: 'denied', reason: 'Choose an assistant tool.' };
    if (hasOwn(REQUIRES_DESKTOP, tool)) return { status: 'requires_desktop', tool, reason: REQUIRES_DESKTOP[tool] };
    if (!REMOTE_READ_ONLY_TOOLS.has(tool as AgentCommand)) {
      return { status: 'denied', reason: 'Studio Remote does not offer this assistant tool.' };
    }
    if (Object.keys(payload).some(key => !['tool', 'projectId', 'fields'].includes(key)) || !isPlainObject(fields)) {
      return { status: 'denied', reason: 'Invalid assistant arguments.' };
    }
    if (hasOwn(fields, 'approvalToken')) {
      return { status: 'requires_desktop', tool, reason: 'Approvals happen in Wavi Studio on your computer.' };
    }
    if (hasOwn(fields, 'projectId')) return { status: 'denied', reason: 'Invalid assistant arguments.' };
    const command = tool as AgentCommand;
    let args: Record<string, unknown> = { ...fields };
    if (command !== 'list_recent_projects') {
      if (typeof projectId !== 'string' || !uuid.test(projectId)) return { status: 'denied', reason: 'Select a cloud project by ID.' };
      const local = this.localProjectFor(projectId);
      if (local.status !== 'found') return local;
      args = { projectId: local.project.id, ...fields };
    } else if (projectId !== undefined) {
      return { status: 'denied', reason: 'Invalid assistant arguments.' };
    }
    if (!validAgentCommandArguments(command, args)) return { status: 'denied', reason: 'Invalid assistant arguments.' };
    if (!this.opts.agentCommand) return { status: 'unavailable', reason: 'The Studio assistant is unavailable on this computer.' };
    if (!live()) throw new RemoteRefusal('The pairing ended before the command ran.');
    const result = await this.opts.agentCommand(command, args, { remote: true });
    if (!live()) throw new RemoteRefusal('The pairing ended while the command ran.');
    // Read-only tools never preview. If one ever did, its token must not leave this computer.
    if (result.status === 'preview') return { status: 'requires_desktop', tool, reason: 'This needs approval in Wavi Studio on your computer.' };
    return result;
  }

  /**
   * Run a read-only workflow for a paired phone, or describe any other workflow as a proposal.
   * The phone never starts, approves, skips or retries a run that could write or share.
   */
  private async workflowProposal(cmd: RemoteCommandRecord, current: () => boolean): Promise<Record<string, unknown>> {
    const { live } = await this.authorizedSession(cmd, current, [ASSISTANT_READ_SCOPE],
      'Studio Remote is not allowed to use the assistant. Pair again with assistant access.');
    const payload = isPlainObject(cmd.payload) ? cmd.payload : {};
    const { workflow, projectId, targetDaw, author, reader } = payload;
    if (Object.keys(payload).some(key => !['workflow', 'projectId', 'targetDaw', 'author', 'reader'].includes(key))) {
      return { status: 'denied', reason: 'Invalid workflow arguments.' };
    }
    if (typeof projectId !== 'string' || !uuid.test(projectId)) return { status: 'denied', reason: 'Select a cloud project by ID.' };
    const local = this.localProjectFor(projectId);
    if (local.status !== 'found') return local;
    const args: Record<string, unknown> = { projectId: local.project.id, workflow,
      ...(targetDaw !== undefined ? { targetDaw } : {}), ...(author !== undefined ? { author } : {}), ...(reader !== undefined ? { reader } : {}) };
    if (!validWorkflowArguments(args)) return { status: 'denied', reason: 'Invalid workflow arguments.' };
    // Planned as the phone would run it: a preview step is read-only there because it never gets a token.
    const plan = planWorkflow(args, { remote: true });
    if (plan.status !== 'planned') return plan;
    const desktopOnly = plan.steps.filter(step => step.effect !== 'read_only' || !REMOTE_READ_ONLY_TOOLS.has(step.tool));
    if (!REMOTE_RUNNABLE_WORKFLOWS.has(plan.workflow) || desktopOnly.length) {
      return {
        status: 'proposed_needs_desktop_approval',
        workflow: plan.workflow,
        title: plan.definition.title,
        ...(plan.definition.note ? { note: plan.definition.note } : {}),
        steps: plan.steps.map(({ status: _pending, ...step }) => step),
        approvalsNeeded: plan.steps.filter(step => step.approval === 'required').map(step => ({ id: step.id, title: step.title })),
        desktopOnlySteps: desktopOnly.map(step => ({ id: step.id, title: step.title })),
        reason: 'Start this workflow in Wavi Studio on your computer. Studio Remote never starts or approves it.',
      };
    }
    if (!this.opts.runWorkflow) return { status: 'unavailable', reason: 'Studio workflows are unavailable on this computer.' };
    if (!live()) throw new RemoteRefusal('The pairing ended before the workflow ran.');
    const result = await this.opts.runWorkflow(args, { remote: true });
    if (!live()) throw new RemoteRefusal('The pairing ended while the workflow ran.');
    if (result.status === 'workflow' && result.run.steps.some(step => step.effect !== 'read_only' || step.approvalToken)) {
      return { status: 'requires_desktop', reason: 'This workflow needs approval in Wavi Studio on your computer.' };
    }
    return result;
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

    if (CLAIMED_ACTIONS.has(cmd.action_type)) {
      const { command } = await this.callApi('ack-command', { commandId: cmd.id, status: 'running' });
      if (!current()) return;
      if (command?.id !== cmd.id || command.status !== 'running' || command.session_id !== cmd.session_id) {
        throw new Error('Could not confirm pending command.');
      }
    }
    let receipt: Record<string, unknown>;
    try {
      const projects = CLAIMED_ACTIONS.has(cmd.action_type) ? [] : getProjects() as ProjectRow[];

      switch (cmd.action_type) {
        case 'list_recent_projects': {
          const requested = cmd.payload?.limit;
          const limit = typeof requested === 'number' && Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 50) : 10;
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
          // Selects a project by name only. It does not claim a mix file was found or played.
          const match = matchProjectByName(projects, cmd.payload?.projectQuery);
          receipt = match.status === 'found'
            ? { status: 'found', found: true, project: { id: match.project.id, name: match.project.project_name, daw: match.project.daw_type } }
            : { ...match, found: false, project: null };
          break;
        }
        case 'play_comment':
          receipt = await this.playComment(cmd, current);
          break;
        case 'prepare_share_link': {
          // A selection for the desktop to act on. No link is created from the phone.
          const match = matchProjectByName(projects, cmd.payload?.projectQuery);
          const includeStems = cmd.payload?.includeStems === true;
          receipt = match.status === 'found'
            ? { status: 'selected_for_share', linkCreated: false, projectId: match.project.id,
              projectName: match.project.project_name ?? null, includeStems,
              note: 'Project selected. No link was created. Create the link in Wavi Studio, which previews it for your approval.' }
            : { ...match, linkCreated: false, projectId: null, projectName: null, includeStems };
          break;
        }
        case 'agent_command':
          receipt = await this.agentCommand(cmd, current);
          break;
        case 'workflow_proposal':
          receipt = await this.workflowProposal(cmd, current);
          break;
        default:
          return;
      }
    } catch (error) {
      if (current()) await this.callApi('ack-command', {
        commandId: cmd.id,
        status: 'failed',
        errorMessage: cmd.action_type === 'play_comment'
          ? 'Navigation not confirmed. Check pairing permissions and select a specific project and comment.'
          : error instanceof RemoteRefusal ? redactHomePaths(error.message) : 'Execution failed',
      });
      return;
    }

    if (!current()) return;
    await this.callApi('ack-command', { commandId: cmd.id, status: 'completed', receipt: redactHomePaths(receipt) });
    if (!current()) return;
    logActivity({
      id: crypto.randomUUID(),
      type: 'studio_remote_command',
      message: cmd.action_type === 'play_comment'
        ? receipt.playbackVerified ? 'Studio Remote: playback verified' : 'Studio Remote: opened review player'
        : cmd.action_type === 'agent_command' || cmd.action_type === 'workflow_proposal'
          ? `Studio Remote assistant (${cmd.action_type}): ${String(receipt.status)}`
          : `Studio Remote executed: ${cmd.action_type}`,
      metadata: { commandId: cmd.id, actionType: cmd.action_type, receipt },
    });
  }
}
