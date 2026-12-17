import { describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor, type AgentCommand, type AgentCommandResult } from '../agentCommands';
import { createStudioActionExecutor, studioCapabilities } from '../studioActions';
import { buildProjectManifest, inspectReaperText } from '../projectManifest';
import { APPROVAL_TOOLS, WORKFLOWS, createWorkflowRunner, type WorkflowResult, type WorkflowRun } from './workflows';

const projectId = 'glass-harbor';
const verified = (tool: AgentCommand, summary = `${tool} ok`): AgentCommandResult =>
  ({ status: 'verified', receipt: { tool, projectId, summary, evidence: [tool] } });

function runner(script: Partial<Record<AgentCommand, AgentCommandResult | (() => AgentCommandResult)>> = {}) {
  const session = vi.fn(() => 'session' as string | null);
  let clock = 0;
  const calls: Array<[AgentCommand, Record<string, unknown>]> = [];
  const execute = vi.fn(async (tool: AgentCommand, args: Record<string, unknown>) => {
    calls.push([tool, args]);
    const entry = script[tool];
    return typeof entry === 'function' ? entry() : entry ?? verified(tool);
  });
  let id = 0;
  const run = createWorkflowRunner({ execute, session, now: () => clock, newId: () => `run-${++id}` });
  return { run: (args: Record<string, unknown>) => run({ projectId, ...args }), session, calls, execute, advance: (ms: number) => { clock += ms; } };
}

const asRun = (result: WorkflowResult): WorkflowRun => {
  if (result.status !== 'workflow') throw new Error(`Expected workflow, got ${result.status}: ${'reason' in result ? result.reason : ''}`);
  return result.run;
};
const statuses = (run: WorkflowRun) => run.steps.map(step => [step.id, step.status]);

describe('workflow definitions', () => {
  it('keeps every workflow bounded and lets only approval-bound tools write or publish', () => {
    for (const [id, workflow] of Object.entries(WORKFLOWS)) {
      expect(workflow.steps.length, id).toBeLessThanOrEqual(6);
      for (const step of workflow.steps) {
        if (step.effect !== 'read_only') {
          expect(APPROVAL_TOOLS.has(step.tool), `${id}.${step.id}`).toBe(true);
          expect(step.required, `${id}.${step.id}`).toBe(false);
        } else {
          expect(APPROVAL_TOOLS.has(step.tool), `${id}.${step.id}`).toBe(false);
        }
      }
    }
  });

  it('advertises run_workflow with exactly the union of its steps’ permissions', () => {
    const entry = studioCapabilities([]).tools.find(tool => tool.tool === 'run_workflow');
    expect(entry?.permissions).toEqual(expect.arrayContaining(['read_project', 'read_review_notes', 'write_package', 'create_project_link']));
    expect(entry?.permissions).not.toContain('open_daw');
    expect(entry?.permissions).not.toContain('read_link_analytics');
  });
});

describe('read-only workflows', () => {
  it('run immediately and return a receipt per step', async () => {
    const { run, calls } = runner();
    const result = asRun(await run({ workflow: 'release_preparation' }));
    expect(result.status).toBe('completed');
    expect(result.note).toContain('publishes nothing');
    expect(statuses(result)).toEqual([['latest', 'verified'], ['diff', 'verified'], ['missing', 'verified'], ['summary', 'verified']]);
    expect(result.steps.every(step => step.effect === 'read_only' && step.approval === 'none')).toBe(true);
    expect(calls.map(([tool]) => tool)).toEqual(['find_latest_version', 'diff_versions', 'missing_dependencies', 'project_summary']);
    expect(result.recovery).toEqual([]);
  });

  it('records an optional failure and keeps going, with retry offered afterwards', async () => {
    let attempts = 0;
    const { run } = runner({ missing_dependencies: () => ++attempts === 1 ? { status: 'unavailable', reason: 'Project file not found' } : verified('missing_dependencies') });
    const first = asRun(await run({ workflow: 'session_preparation' }));
    expect(first.status).toBe('completed');
    expect(statuses(first)).toEqual([['latest', 'verified'], ['summary', 'verified'], ['missing', 'unavailable']]);
    expect(first.steps[2].reason).toBe('Project file not found');
    expect(first.recovery).toEqual(['retry']);
    const retried = asRun(await run({ runId: first.runId, decision: 'retry' }));
    expect(statuses(retried)).toContainEqual(['missing', 'verified']);
    expect(retried.recovery).toEqual([]);
  });

  it('stops at a failed required step and offers retry or cancel only', async () => {
    const { run, calls } = runner({ find_latest_version: { status: 'not_found', reason: 'No confirmed project version is indexed.' } });
    const result = asRun(await run({ workflow: 'release_preparation' }));
    expect(result.status).toBe('failed');
    expect(statuses(result)).toEqual([['latest', 'failed'], ['diff', 'pending'], ['missing', 'pending'], ['summary', 'pending']]);
    expect(result.recovery).toEqual(['retry', 'cancel']);
    expect(calls).toHaveLength(1);
    expect(await run({ runId: result.runId, decision: 'skip' })).toMatchObject({ status: 'denied' });
    const cancelled = asRun(await run({ runId: result.runId, decision: 'cancel' }));
    expect(cancelled.status).toBe('cancelled');
    expect(statuses(cancelled).slice(1).every(([, status]) => status === 'cancelled')).toBe(true);
    expect(await run({ runId: result.runId, decision: 'retry' })).toMatchObject({ status: 'not_found' });
  });

  it('reports that review notes cannot be marked resolved instead of pretending', async () => {
    const { run, calls } = runner({ list_unresolved_comments: { status: 'unsupported', reason: 'No resolution field.' } });
    expect(await run({ workflow: 'review_note_resolution' })).toMatchObject({ status: 'denied', reason: expect.stringContaining('collaborator') });
    const result = asRun(await run({ workflow: 'review_note_resolution', author: 'Maya' }));
    expect(result.status).toBe('completed');
    expect(statuses(result)).toEqual([['notes', 'verified'], ['open', 'verified'], ['resolve', 'unavailable']]);
    expect(calls[0]).toEqual(['collaborator_activity', { projectId, author: 'Maya' }]);
    expect(result.note).toContain('cannot mark a note resolved');
    expect(result.steps[2]).toMatchObject({ reason: 'No resolution field.', retryable: false });
    expect(result.recovery).toEqual([]);
  });
});

describe('workflows with local or external effects', () => {
  it('are proposed first and run nothing until started', async () => {
    const { run, calls } = runner();
    const proposal = asRun(await run({ workflow: 'collaborator_handoff', targetDaw: 'fl-studio' }));
    expect(proposal.status).toBe('proposed');
    expect(proposal.recovery).toEqual(['start', 'cancel']);
    expect(proposal.steps.map(step => [step.id, step.effect, step.approval])).toEqual([
      ['missing', 'read_only', 'none'], ['blockers', 'read_only', 'none'],
      ['package', 'local_mutation', 'required'], ['link', 'externally_visible', 'required'],
    ]);
    expect(calls).toHaveLength(0);
  });

  it('leaves out the FL package for other targets and rejects unknown DAWs', async () => {
    const { run } = runner();
    expect(asRun(await run({ workflow: 'collaborator_handoff', targetDaw: 'reaper' })).steps.map(step => step.id)).toEqual(['missing', 'blockers', 'link']);
    expect(await run({ workflow: 'collaborator_handoff', targetDaw: 'cubase' })).toMatchObject({ status: 'not_found' });
    expect(await run({ workflow: 'rm -rf' })).toMatchObject({ status: 'not_found' });
  });

  it('pauses at each approval through the real executor, and approves only with that step’s token', async () => {
    const build = vi.fn(async () => ({ root: '/handoff', assets: 2 }));
    const create = vi.fn(async () => ({ summary: 'Verified private link', evidence: ['link'] }));
    const agent = createAgentCommandExecutor({
      session: () => 'session', now: () => 0, versions: () => [], files: () => [],
      project: id => id === projectId ? { name: 'Glass Harbor', source: '/P/Glass Harbor.als' } : null,
      package: build, manifest: async () => buildProjectManifest({ dawId: 'reaper', projectName: 'Glass Harbor', inspection: inspectReaperText('TEMPO 120 4 4\n'),
        indexedFiles: [], installedPlugins: { bundleNames: [], unreadableFolders: [] }, generatedAt: '2026-12-17T00:00:00Z' }),
      links: { preview: async () => ({ fingerprint: 'mix+stems', summary: 'Mix and stems' }), create,
        analytics: async () => ({ status: 'unavailable', reason: 'n/a' }) },
    });
    const run = createWorkflowRunner({ execute: agent, session: () => 'session', now: () => 0, newId: () => 'run-1' });
    const proposal = asRun(await run({ projectId, workflow: 'collaborator_handoff', targetDaw: 'fl-studio' }));
    const paused = asRun(await run({ projectId, runId: proposal.runId, decision: 'start' }));
    expect(paused.status).toBe('awaiting_approval');
    expect(statuses(paused)).toEqual([['missing', 'verified'], ['blockers', 'verified'], ['package', 'awaiting_approval'], ['link', 'pending']]);
    expect(paused.recovery).toEqual(['approve', 'skip', 'cancel']);
    const packageStep = paused.steps[2];
    expect(packageStep.approvalSummary).toBeTruthy();
    expect(build).not.toHaveBeenCalled();

    expect(await run({ projectId, runId: proposal.runId, decision: 'approve', approvalToken: 'forged' })).toMatchObject({ status: 'denied' });
    expect(await run({ projectId, runId: proposal.runId, decision: 'approve' })).toMatchObject({ status: 'denied' });
    expect(build).not.toHaveBeenCalled();

    const afterPackage = asRun(await run({ projectId, runId: proposal.runId, decision: 'approve', approvalToken: packageStep.approvalToken }));
    expect(build).toHaveBeenCalledOnce();
    expect(statuses(afterPackage).slice(2)).toEqual([['package', 'verified'], ['link', 'awaiting_approval']]);
    expect(afterPackage.steps[2].approvalToken).toBeUndefined();
    expect(create).not.toHaveBeenCalled();

    const done = asRun(await run({ projectId, runId: proposal.runId, decision: 'skip' }));
    expect(statuses(done).slice(2)).toEqual([['package', 'verified'], ['link', 'skipped']]);
    expect(create).not.toHaveBeenCalled();
    expect(done.status).toBe('completed');
    expect(done.recovery).toEqual([]);
  });
});

describe('workflow safety', () => {
  it('rejects a second decision while a step is running', async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { run, execute } = runner();
    execute.mockImplementationOnce(async () => { await gate; return verified('find_latest_version'); });
    const proposal = run({ workflow: 'release_preparation' });
    await Promise.resolve();
    // The run id is deterministic in this harness.
    expect(await run({ runId: 'run-1', decision: 'cancel' })).toMatchObject({ status: 'denied', reason: expect.stringContaining('already running') });
    release();
    expect(asRun(await proposal).status).toBe('completed');
  });

  it('binds a run to its session and project, and expires idle runs', async () => {
    const { run, session, advance } = runner();
    const proposal = asRun(await run({ workflow: 'collaborator_handoff' }));
    expect(await run({ projectId: 'other', runId: proposal.runId, decision: 'start' })).toMatchObject({ status: 'not_found' });
    session.mockReturnValue('someone-else');
    expect(await run({ runId: proposal.runId, decision: 'start' })).toMatchObject({ status: 'not_found' });
    session.mockReturnValue(null);
    expect(await run({ runId: proposal.runId, decision: 'start' })).toMatchObject({ status: 'denied' });
    session.mockReturnValue('session');
    advance(16 * 60_000);
    expect(await run({ runId: proposal.runId, decision: 'start' })).toMatchObject({ status: 'expired' });
  });

  it('abandons the run when the session changes mid-step', async () => {
    const { run, session, execute } = runner();
    execute.mockImplementationOnce(async () => { session.mockReturnValue('other'); return verified('find_latest_version'); });
    expect(await run({ workflow: 'release_preparation' })).toMatchObject({ status: 'denied', reason: 'The Studio session changed.' });
  });

  it('validates workflow arguments at the action boundary', async () => {
    const runWorkflow = vi.fn(async () => ({ status: 'not_found' as const, reason: 'x' }));
    const execute = createStudioActionExecutor({ navigateToComment: vi.fn(), playLatestMix: vi.fn(), runSavedSkill: vi.fn(), runWorkflow });
    const action = (args: Record<string, unknown>) => execute({ version: 1, tool: 'run_workflow', arguments: { projectId, ...args } });
    await expect(action({ workflow: 'session_preparation' })).resolves.toMatchObject({ status: 'not_found' });
    await expect(action({ runId: 'run-1', decision: 'approve', approvalToken: 't' })).resolves.toMatchObject({ status: 'not_found' });
    await expect(action({ workflow: 'session_preparation', command: '/bin/sh -c ls' })).resolves.toMatchObject({ status: 'denied' });
    await expect(action({ runId: 'run-1' })).resolves.toMatchObject({ status: 'denied' });
    await expect(action({ workflow: 'session_preparation', runId: 'run-1', decision: 'start' })).resolves.toMatchObject({ status: 'denied' });
    expect(runWorkflow).toHaveBeenCalledTimes(2);
  });
});
