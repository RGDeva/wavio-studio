/**
 * Bounded multi-step workflows over the typed agent commands.
 *
 * A workflow is a fixed, short list of typed commands. It never builds a
 * command from free text and never approves anything itself: steps that
 * write locally or are visible to other people go through the executor's own
 * preview, and continue only when the client echoes that preview's approval
 * token, exactly as a single command would.
 *
 * Every step is classed as read-only, local mutation or externally visible.
 * A workflow made only of read-only steps runs at once; any other workflow is
 * first returned as a proposal and runs only after an explicit start.
 */
import type { AgentCommand, AgentCommandResult } from '../agentCommands';
import { DAW_CAPABILITIES, isKnownDaw } from '../projectManifest/capabilities';

export type WorkflowId = 'session_preparation' | 'review_note_resolution' | 'collaborator_handoff'
  | 'release_preparation' | 'missing_dependency_inspection';
export type StepEffect = 'read_only' | 'local_mutation' | 'externally_visible';
export type StepStatus = 'pending' | 'running' | 'verified' | 'awaiting_approval' | 'failed' | 'unavailable' | 'skipped' | 'cancelled';
export type RunStatus = 'proposed' | 'running' | 'awaiting_approval' | 'failed' | 'completed' | 'cancelled';
export type Decision = 'start' | 'approve' | 'skip' | 'retry' | 'cancel';

export interface WorkflowOptions { targetDaw?: string; author?: string }

interface StepDefinition {
  id: string;
  title: (options: WorkflowOptions) => string;
  tool: AgentCommand;
  effect: StepEffect;
  /** A failed required step stops the workflow; a failed optional step is recorded and the workflow continues. */
  required: boolean;
  /** Extra typed arguments, or null to leave the step out for these options. */
  args?: (options: WorkflowOptions) => Record<string, string> | null;
}

export interface WorkflowDefinition {
  title: string;
  /** Stated on every run so a client cannot present the workflow as more than it is. */
  note?: string;
  needs?: Array<keyof WorkflowOptions>;
  steps: StepDefinition[];
}

const withAuthor = (options: WorkflowOptions) => options.author ? { author: options.author } : null;
const withTargetDaw = (options: WorkflowOptions): Record<string, string> => options.targetDaw ? { targetDaw: options.targetDaw } : {};

export const WORKFLOWS: Readonly<Record<WorkflowId, WorkflowDefinition>> = {
  session_preparation: {
    title: 'Prepare this session',
    steps: [
      { id: 'latest', title: () => 'Find the latest confirmed version', tool: 'find_latest_version', effect: 'read_only', required: true },
      { id: 'summary', title: () => 'Summarize the project', tool: 'project_summary', effect: 'read_only', required: false },
      { id: 'missing', title: () => 'Check missing plugins and files', tool: 'missing_dependencies', effect: 'read_only', required: false },
      { id: 'notes', title: (options) => `Read ${options.author}’s review notes`, tool: 'collaborator_activity', effect: 'read_only', required: false, args: withAuthor },
    ],
  },
  review_note_resolution: {
    title: 'Work through review notes',
    note: 'Studio cannot mark a note resolved: the review-note contract has no resolution field.',
    needs: ['author'],
    steps: [
      { id: 'notes', title: (options) => `Read ${options.author}’s review notes`, tool: 'collaborator_activity', effect: 'read_only', required: true, args: withAuthor },
      { id: 'open', title: (options) => `Open ${options.author}’s note in the player`, tool: 'play_section', effect: 'read_only', required: false, args: withAuthor },
      { id: 'resolve', title: () => 'Mark notes resolved', tool: 'list_unresolved_comments', effect: 'read_only', required: false },
    ],
  },
  collaborator_handoff: {
    title: 'Prepare a collaborator handoff',
    note: 'Wavi hands off stems and a private review link. It does not convert the project to another DAW.',
    steps: [
      { id: 'missing', title: () => 'Check missing plugins and files', tool: 'missing_dependencies', effect: 'read_only', required: true },
      { id: 'blockers', title: (options) => options.targetDaw && isKnownDaw(options.targetDaw) ? `Check what ${DAW_CAPABILITIES[options.targetDaw].displayName} can open` : 'Check what other DAWs can open', tool: 'cross_daw_blockers', effect: 'read_only', required: false, args: withTargetDaw },
      { id: 'package', title: () => 'Build the local FL Studio package', tool: 'prepare_fl_studio_package', effect: 'local_mutation', required: false,
        args: (options) => options.targetDaw === 'fl-studio' ? {} : null },
      { id: 'link', title: () => 'Create a private review link', tool: 'create_private_link', effect: 'externally_visible', required: false },
    ],
  },
  release_preparation: {
    title: 'Check release readiness',
    note: 'Read-only readiness checks. Release composition and publishing happen separately; this workflow publishes nothing.',
    steps: [
      { id: 'latest', title: () => 'Find the latest confirmed version', tool: 'find_latest_version', effect: 'read_only', required: true },
      { id: 'diff', title: () => 'Compare it with the previous version', tool: 'diff_versions', effect: 'read_only', required: false },
      { id: 'missing', title: () => 'Check missing plugins and files', tool: 'missing_dependencies', effect: 'read_only', required: false },
      { id: 'summary', title: () => 'Summarize the project', tool: 'project_summary', effect: 'read_only', required: false },
    ],
  },
  missing_dependency_inspection: {
    title: 'Inspect missing dependencies',
    steps: [
      { id: 'missing', title: () => 'Check missing plugins and files', tool: 'missing_dependencies', effect: 'read_only', required: true },
      { id: 'blockers', title: () => 'Check what other DAWs can open', tool: 'cross_daw_blockers', effect: 'read_only', required: false, args: withTargetDaw },
    ],
  },
};

/** Tools whose executor answers with a preview that needs an approval token. Only these may be non-read-only steps. */
export const APPROVAL_TOOLS: ReadonlySet<AgentCommand> = new Set(['prepare_fl_studio_package', 'create_private_link']);
export const WORKFLOW_TOOLS: ReadonlySet<AgentCommand> = new Set(
  Object.values(WORKFLOWS).flatMap((workflow) => workflow.steps.map((step) => step.tool)));

export interface WorkflowStep {
  id: string;
  title: string;
  tool: AgentCommand;
  effect: StepEffect;
  approval: 'none' | 'required';
  required: boolean;
  status: StepStatus;
  summary?: string;
  evidence?: string[];
  reason?: string;
  approvalSummary?: string;
  approvalToken?: string;
  /** False when the contract can never satisfy the step (an `unsupported` answer), so retrying is pointless. */
  retryable?: boolean;
}

export interface WorkflowRun {
  runId: string;
  workflow: WorkflowId;
  title: string;
  projectId: string;
  status: RunStatus;
  note?: string;
  steps: WorkflowStep[];
  /** Decisions the client may send next. Anything else is denied. */
  recovery: Decision[];
}

export type WorkflowResult =
  | { status: 'workflow'; run: WorkflowRun }
  | { status: 'denied' | 'not_found' | 'expired' | 'unavailable'; reason: string };

type Execute = (tool: AgentCommand, args: Record<string, unknown>) => Promise<AgentCommandResult>;

interface StoredRun {
  run: WorkflowRun;
  session: string;
  args: Map<string, Record<string, string>>;
  busy: boolean;
  touched: number;
}

const RUN_IDLE_LIMIT_MS = 15 * 60_000;
const MAX_RUNS = 8;
const isWorkflow = (value: unknown): value is WorkflowId => typeof value === 'string' && Object.prototype.hasOwnProperty.call(WORKFLOWS, value);
const DECISIONS: readonly Decision[] = ['start', 'approve', 'skip', 'retry', 'cancel'];

/**
 * Resolve a workflow request into its concrete steps without running or storing anything.
 * The runner starts from this, and a remote client can show it as a proposal that only the
 * desktop may start or approve.
 */
export function planWorkflow(args: Record<string, unknown>):
  | { status: 'planned'; workflow: WorkflowId; definition: WorkflowDefinition; steps: WorkflowStep[]; stepArgs: Map<string, Record<string, string>> }
  | { status: 'denied' | 'not_found'; reason: string } {
  if (!isWorkflow(args.workflow)) return { status: 'not_found', reason: `Unknown workflow. Available: ${Object.keys(WORKFLOWS).join(', ')}.` };
  const definition = WORKFLOWS[args.workflow];
  const options: WorkflowOptions = {
    ...(typeof args.targetDaw === 'string' ? { targetDaw: args.targetDaw } : {}),
    ...(typeof args.author === 'string' ? { author: args.author.trim() } : {}),
  };
  if (options.targetDaw !== undefined && !isKnownDaw(options.targetDaw)) {
    return { status: 'not_found', reason: `Unknown DAW “${options.targetDaw}”. Use ableton, fl-studio, reaper, logic or pro-tools.` };
  }
  const missing = (definition.needs ?? []).filter((name) => !options[name]);
  if (missing.length) return { status: 'denied', reason: `${definition.title} needs ${missing.includes('author') ? 'a collaborator’s name' : 'a target DAW'}.` };
  const stepArgs = new Map<string, Record<string, string>>();
  const steps: WorkflowStep[] = [];
  for (const step of definition.steps) {
    const extra = step.args ? step.args(options) : {};
    if (extra === null) continue;
    stepArgs.set(step.id, extra);
    steps.push({ id: step.id, title: step.title(options), tool: step.tool, effect: step.effect,
      approval: step.effect === 'read_only' ? 'none' : 'required', required: step.required, status: 'pending' });
  }
  return { status: 'planned', workflow: args.workflow, definition, steps, stepArgs };
}

export function createWorkflowRunner(deps: { execute: Execute; session: () => string | null; now?: () => number; newId?: () => string }) {
  const now = deps.now ?? Date.now;
  // Web Crypto, not node:crypto: the renderer bundles this module through studioActions,
  // and Vite cannot provide node:crypto in the browser build.
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());
  const runs = new Map<string, StoredRun>();

  const snapshot = (stored: StoredRun): WorkflowResult => ({ status: 'workflow', run: {
    ...stored.run,
    // Tokens reach the client only while their step awaits approval, as with a single command.
    steps: stored.run.steps.map(({ approvalToken, ...step }) => step.status === 'awaiting_approval' ? { ...step, approvalToken } : step),
    recovery: [...stored.run.recovery],
  } });

  function settle(stored: StoredRun) {
    const { run } = stored;
    const awaiting = run.steps.find((step) => step.status === 'awaiting_approval');
    const blocking = run.steps.find((step) => step.required && (step.status === 'failed' || step.status === 'unavailable'));
    if (awaiting) {
      run.status = 'awaiting_approval';
      run.recovery = ['approve', 'skip', 'cancel'];
    } else if (blocking) {
      run.status = 'failed';
      run.recovery = ['retry', 'cancel'];
    } else if (run.steps.some((step) => step.status === 'pending')) {
      run.status = 'running';
      run.recovery = ['cancel'];
    } else {
      run.status = 'completed';
      const retryable = run.steps.some((step) => (step.status === 'failed' || step.status === 'unavailable') && step.retryable !== false);
      run.recovery = retryable ? ['retry'] : [];
    }
  }

  async function advance(stored: StoredRun, approvalToken?: string): Promise<void> {
    const { run } = stored;
    for (const step of run.steps) {
      if (step.status !== 'pending' && !(approvalToken && step.status === 'awaiting_approval')) continue;
      const token = step.status === 'awaiting_approval' ? approvalToken : undefined;
      step.status = 'running';
      const result = await deps.execute(step.tool, token
        ? { projectId: run.projectId, approvalToken: token }
        : { projectId: run.projectId, ...stored.args.get(step.id) });
      if (deps.session() !== stored.session) {
        step.status = 'failed';
        step.reason = 'The Studio session changed.';
        return;
      }
      delete step.approvalToken;
      delete step.approvalSummary;
      if (result.status === 'verified') {
        step.status = 'verified';
        step.summary = result.receipt.summary;
        step.evidence = result.receipt.evidence;
        delete step.reason;
      } else if (result.status === 'preview') {
        step.status = 'awaiting_approval';
        step.approvalSummary = result.approval.summary;
        step.approvalToken = result.approval.token;
        return;
      } else {
        step.status = result.status === 'unavailable' || result.status === 'unsupported' ? 'unavailable' : 'failed';
        if (result.status === 'unsupported') step.retryable = false;
        step.reason = result.reason;
        if (step.required) return;
      }
      approvalToken = undefined;
    }
  }

  function evictIdle() {
    for (const [runId, stored] of runs) if (now() - stored.touched > RUN_IDLE_LIMIT_MS) runs.delete(runId);
    while (runs.size >= MAX_RUNS) runs.delete(runs.keys().next().value as string);
  }

  async function start(args: Record<string, unknown>, session: string): Promise<WorkflowResult> {
    const plan = planWorkflow(args);
    if (plan.status !== 'planned') return plan;
    const { workflow, definition, steps, stepArgs } = plan;
    evictIdle();
    const stored: StoredRun = { session, args: stepArgs, busy: false, touched: now(), run: {
      runId: newId(), workflow, title: definition.title, projectId: args.projectId as string,
      status: 'proposed', steps, recovery: ['start', 'cancel'], ...(definition.note ? { note: definition.note } : {}),
    } };
    runs.set(stored.run.runId, stored);
    if (steps.some((step) => step.effect !== 'read_only')) return snapshot(stored);
    return decide(stored, 'start');
  }

  async function decide(stored: StoredRun, decision: Decision, approvalToken?: string): Promise<WorkflowResult> {
    const { run } = stored;
    if (stored.busy) return { status: 'denied', reason: 'This workflow is already running a step.' };
    if (!run.recovery.includes(decision)) {
      return { status: 'denied', reason: run.recovery.length
        ? `Can’t ${decision} now. Choose: ${run.recovery.join(', ')}.` : `${run.title} is ${run.status}.` };
    }
    const awaiting = run.steps.find((step) => step.status === 'awaiting_approval');
    if (decision === 'approve' && (!awaiting || !approvalToken || awaiting.approvalToken !== approvalToken)) {
      return { status: 'denied', reason: 'Approve with the token from this step’s preview.' };
    }
    stored.busy = true;
    stored.touched = now();
    try {
      if (decision === 'cancel') {
        for (const step of run.steps) {
          if (step.status === 'pending' || step.status === 'awaiting_approval') {
            step.status = 'cancelled';
            delete step.approvalToken;
            delete step.approvalSummary;
          }
        }
        run.status = 'cancelled';
        run.recovery = [];
        runs.delete(run.runId);
        return snapshot(stored);
      }
      if (decision === 'skip' && awaiting) {
        awaiting.status = 'skipped';
        delete awaiting.approvalToken;
        delete awaiting.approvalSummary;
      }
      if (decision === 'retry') {
        for (const step of run.steps) {
          if ((step.status === 'failed' || step.status === 'unavailable') && step.retryable !== false) { step.status = 'pending'; delete step.reason; }
        }
      }
      run.status = 'running';
      await advance(stored, decision === 'approve' ? approvalToken : undefined);
      if (deps.session() !== stored.session) {
        runs.delete(run.runId);
        return { status: 'denied', reason: 'The Studio session changed.' };
      }
      settle(stored);
      if ((run.status as RunStatus) === 'completed' && !run.recovery.length) runs.delete(run.runId);
      return snapshot(stored);
    } finally {
      stored.busy = false;
    }
  }

  return async function runWorkflow(args: Record<string, unknown>): Promise<WorkflowResult> {
    const session = deps.session();
    if (!session) return { status: 'denied', reason: 'Sign in to Wavi Studio first.' };
    if (typeof args.runId !== 'string') return start(args, session);
    const stored = runs.get(args.runId);
    if (!stored || stored.session !== session || stored.run.projectId !== args.projectId) {
      return { status: 'not_found', reason: 'That workflow is no longer active. Start it again.' };
    }
    if (now() - stored.touched > RUN_IDLE_LIMIT_MS) {
      runs.delete(args.runId);
      return { status: 'expired', reason: 'That workflow expired. Start it again.' };
    }
    if (!DECISIONS.includes(args.decision as Decision)) return { status: 'denied', reason: 'Unknown workflow decision.' };
    return decide(stored, args.decision as Decision, typeof args.approvalToken === 'string' ? args.approvalToken : undefined);
  };
}
