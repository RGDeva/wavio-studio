import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProjects, logActivity } from './db';
import { REMOTE_READ_ONLY_TOOLS, REMOTE_RUNNABLE_WORKFLOWS, REMOTE_TEXT_EXAMPLES, REMOTE_TOOL_LABELS, StudioRemoteReceiver } from './remoteReceiver';
import { matchAgentIntent } from '../src/lib/agentIntent';
import { createReviewNotesService } from './reviewNotes';
import { createPhoneHandoff } from './phoneHandoff';

vi.mock('./db', () => ({ getProjects: vi.fn(), logActivity: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const projectId = crypto.randomUUID();
const commentId = crypto.randomUUID();
const local = { id: 'local', cloud_id: projectId };

function setup(session = {}, payload: object = { projectId, commentId }, action = 'play_comment') {
  let epoch = 1;
  let device: string;
  const command = { id: 'cmd', session_id: 'pair', status: 'queued', action_type: action, payload };
  const acks: Array<{ status: string; receipt?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'poll-commands') {
      device = body.desktopDeviceId;
      return Response.json({ commands: [command, command] });
    }
    if (body.action === 'list-sessions') return Response.json({ sessions: [{
      id: 'pair', status: 'active', revoked_at: null, desktop_device_id: device,
      expires_at: new Date(Date.now() + 60000).toISOString(),
      scopes: ['comments:navigate', 'transport:control'], ...session,
    }] });
    acks.push(body);
    return Response.json({ command: { ...command, status: body.status } });
  }));
  vi.mocked(getProjects).mockReturnValue([local]);
  const auth = { getToken: () => 'test', generation: () => epoch };
  const seekAbleton = vi.fn().mockResolvedValue({ modifiedAtMs: null });
  const openExternal = vi.fn().mockResolvedValue(undefined);
  const list = vi.fn().mockResolvedValue({ status: 'ok', versions: [{
    versionNumber: 3, versionId: 'v3', playerUrl: 'https://example.org/project-link/abc',
    notes: [{ commentId, timestampSeconds: 14, text: 'private', author: 'Maya' }],
  }] });
  const service = createReviewNotesService({ ...auth, source: { list }, webBase: 'https://example.org',
    getCloudProjectId: id => id === local.id ? projectId : null, seekAbleton, openExternal });
  const receiver = new StudioRemoteReceiver({ ...auth, getServerUrl: () => 'https://example.org', navigate: service.execute });
  return { receiver, acks, seekAbleton, list, openExternal, signOut: () => { epoch++; } };
}

describe('paired Remote command processing', () => {
  it.each(['seek_verified', 'opened_player', 'failed'])('preserves %s across expiry after dispatch', async status => {
    const { receiver, seekAbleton, openExternal, acks } = setup();
    const clock = vi.spyOn(Date, 'now');
    const expire = () => clock.mockReturnValue(Date.now() + 120000);
    try {
      seekAbleton.mockImplementationOnce(async () => {
        if (status !== 'opened_player') expire();
        return status === 'seek_verified' ? { modifiedAtMs: null } : null;
      });
      openExternal.mockImplementationOnce(async () => { expire(); });
      await receiver.pollAndExecute();
      expect(openExternal).toHaveBeenCalledTimes(status === 'opened_player' ? 1 : 0);
      if (status === 'failed') expect(acks[1].status).toBe('failed');
      else expect(acks[1]).toMatchObject({ status: 'completed', receipt: { status } });
    } finally {
      clock.mockRestore();
    }
  });

  it('blocks seek and fallback when pairing expires while loading notes', async () => {
    const { receiver, list, seekAbleton, openExternal, acks } = setup();
    const clock = vi.spyOn(Date, 'now');
    try {
      list.mockImplementationOnce(async () => {
        clock.mockReturnValue(Date.now() + 120000);
        return list();
      });
      await receiver.pollAndExecute();
      expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
      expect(seekAbleton).not.toHaveBeenCalled();
      expect(openExternal).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('executes one verified seek through the authorized local-to-cloud review service', async () => {
    const { receiver, list, seekAbleton, acks } = setup();
    await Promise.all([receiver.pollAndExecute(), receiver.pollAndExecute()]);
    expect(list).toHaveBeenCalledWith(projectId, 'test');
    expect(seekAbleton).toHaveBeenCalledTimes(1);
    expect(seekAbleton).toHaveBeenCalledWith('local', 14, expect.any(Function));
    expect(acks.map(a => a.status)).toEqual(['running', 'completed']);
    expect(acks[1].receipt).toEqual({ status: 'seek_verified', playbackVerified: true });
  });

  it('reports opening a player separately from verified playback', async () => {
    const { receiver, seekAbleton, openExternal, acks } = setup();
    seekAbleton.mockResolvedValue(null);
    await receiver.pollAndExecute();
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(acks[1].receipt).toEqual({ status: 'opened_player', playbackVerified: false });
  });

  it.each([{ status: 'revoked' }, { revoked_at: 'now' }, { expires_at: 'invalid' },
    { desktop_device_id: 'other' }, { scopes: ['comments:navigate'] }, { scopes: ['transport:control'] }])
  ('rejects unauthorized pairing %j', async override => {
    const { receiver, list, acks } = setup(override);
    await receiver.pollAndExecute();
    expect(list).not.toHaveBeenCalled();
    expect(acks[1].status).toBe('failed');
  });

  it.each([{ authorName: 'Maya', query: "Play Maya's note" }, { projectId: 'local', commentId },
    { projectId: crypto.randomUUID(), commentId }, { projectId, commentId: crypto.randomUUID() }])
  ('does not guess a project or comment for %j', async payload => {
    const { receiver, seekAbleton, acks } = setup({}, payload);
    await receiver.pollAndExecute();
    expect(seekAbleton).not.toHaveBeenCalled();
    expect(acks[1].status).toBe('failed');
  });

  it('does not choose between duplicate local copies', async () => {
    const { receiver, list, acks } = setup();
    vi.mocked(getProjects).mockReturnValue([local, { ...local, id: 'other' }]);
    await receiver.pollAndExecute();
    expect(list).not.toHaveBeenCalled();
    expect(acks[1].status).toBe('failed');
  });

  it('does not execute a command after an account switch', async () => {
    const { receiver, signOut, list, acks } = setup();
    const pending = receiver.pollAndExecute();
    signOut();
    await pending;
    expect(list).not.toHaveBeenCalled();
    expect(acks).toEqual([]);
  });

  it.each(['stop_playback', 'unknown'])('returns unsupported without a success log for %s', async action => {
    const { receiver, acks } = setup({}, {}, action);
    await receiver.pollAndExecute();
    expect(acks.map(a => a.status)).toEqual(['unsupported']);
    expect(logActivity).not.toHaveBeenCalled();
  });
});

type Ack = { status: string; receipt?: any; errorMessage?: string };

function remote(options: {
  action: string;
  payload?: unknown;
  session?: object;
  projects?: object[];
  agentCommand?: ReturnType<typeof vi.fn>;
  runWorkflow?: ReturnType<typeof vi.fn>;
  matchIntent?: (text: string, knownProjects?: readonly string[]) => Promise<unknown>;
  onListSessions?: () => object | void;
  handoff?: { add: (request: any) => any };
}) {
  let epoch = 1;
  let device: string;
  const command = { id: 'cmd', session_id: 'pair', status: 'queued', action_type: options.action, payload: options.payload ?? {} };
  const acks: Ack[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'poll-commands') {
      device = body.desktopDeviceId;
      return Response.json({ commands: [command] });
    }
    if (body.action === 'list-sessions') return Response.json({ sessions: [{
      id: 'pair', status: 'active', revoked_at: null, desktop_device_id: device,
      expires_at: new Date(Date.now() + 60000).toISOString(), scopes: ['assistant:read'], ...options.session,
      ...options.onListSessions?.(),
    }] });
    acks.push(body);
    return Response.json({ command: { ...command, status: body.status } });
  }));
  vi.mocked(getProjects).mockReturnValue((options.projects ?? [local]) as any);
  const receiver = new StudioRemoteReceiver({
    getToken: () => 'test', generation: () => epoch, getServerUrl: () => 'https://example.org',
    navigate: vi.fn(), agentCommand: options.agentCommand as any, runWorkflow: options.runWorkflow as any,
    matchIntent: options.matchIntent, handoff: options.handoff,
  });
  return { receiver, acks, signOut: () => { epoch++; } };
}

const verified = { status: 'verified', receipt: { tool: 'project_summary', projectId: 'local', summary: 'Two tracks.', evidence: ['e1'] } };

describe('honest project selection for legacy remote actions', () => {
  const projects = [
    { id: 'a', project_name: 'Night Drive', daw_type: 'ableton' },
    { id: 'b', project_name: 'Night Drive v2', daw_type: 'ableton' },
    { id: 'c', project_name: 'Sunrise', daw_type: 'fl-studio' },
  ];

  it.each([
    ['', 'ambiguous'], [undefined, 'ambiguous'], ['nothing like it', 'not_found'], ['night', 'ambiguous'], [42, 'ambiguous'],
  ])('find_latest_mix does not fall back to another project for query %j', async (projectQuery, status) => {
    const { receiver, acks } = remote({ action: 'find_latest_mix', payload: { projectQuery }, projects });
    await receiver.pollAndExecute();
    expect(acks[0]).toMatchObject({ status: 'completed', receipt: { status, found: false, project: null } });
  });

  it('find_latest_mix prefers one exact name over partial matches', async () => {
    const { receiver, acks } = remote({ action: 'find_latest_mix', payload: { projectQuery: 'night drive' }, projects });
    await receiver.pollAndExecute();
    expect(acks[0].receipt).toEqual({ status: 'found', found: true, project: { id: 'a', name: 'Night Drive', daw: 'ableton' } });
  });

  it('find_latest_mix reports not_found with an empty library', async () => {
    const { receiver, acks } = remote({ action: 'find_latest_mix', payload: { projectQuery: '' }, projects: [] });
    await receiver.pollAndExecute();
    expect(acks[0].receipt).toMatchObject({ status: 'not_found', found: false });
  });

  it('prepare_share_link only selects a project and never claims a link exists', async () => {
    const { receiver, acks } = remote({ action: 'prepare_share_link', payload: { projectQuery: 'sun', includeStems: true }, projects });
    await receiver.pollAndExecute();
    expect(acks[0].receipt).toMatchObject({ status: 'selected_for_share', linkCreated: false, projectId: 'c', includeStems: true });
    expect(acks[0].receipt).not.toHaveProperty('prepared');
  });

  it.each([['', 'ambiguous'], ['zzz', 'not_found'], ['night', 'ambiguous']])
  ('prepare_share_link returns %j as %s without selecting anything', async (projectQuery, status) => {
    const { receiver, acks } = remote({ action: 'prepare_share_link', payload: { projectQuery, includeStems: 'yes' }, projects });
    await receiver.pollAndExecute();
    expect(acks[0].receipt).toMatchObject({ status, linkCreated: false, projectId: null, includeStems: false });
  });

  it('clamps list_recent_projects to a sane limit', async () => {
    const { receiver, acks } = remote({ action: 'list_recent_projects', payload: { limit: -3 }, projects });
    await receiver.pollAndExecute();
    expect(acks[0].receipt.projects).toHaveLength(1);
  });
});

describe('remote agent_command', () => {
  it('runs a read-only tool on the unique local copy and passes the verified receipt through unchanged', async () => {
    const agentCommand = vi.fn().mockResolvedValue(verified);
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('project_summary', { projectId: 'local' }, { remote: true });
    expect(acks.map(a => a.status)).toEqual(['running', 'completed']);
    expect(acks[1].receipt).toEqual(verified);
    expect(logActivity).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 'not_found', reason: 'Project not found in this Studio library.' },
    { status: 'unavailable', reason: 'Project inspection is unavailable.' },
  ])('passes executor $status through unchanged', async result => {
    const agentCommand = vi.fn().mockResolvedValue(result);
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'missing_dependencies', projectId }, agentCommand });
    await receiver.pollAndExecute();
    expect(acks[1]).toMatchObject({ status: 'completed', receipt: result });
  });

  it('runs check_delivery from the phone with a preset, and refuses unknown fields', async () => {
    const agentCommand = vi.fn().mockResolvedValue(verified);
    const ok = remote({ action: 'agent_command', payload: { tool: 'check_delivery', projectId, fields: { preset: 'mastering_handoff' } }, agentCommand });
    await ok.receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('check_delivery', { projectId: 'local', preset: 'mastering_handoff' }, { remote: true });
    expect(ok.acks[1]).toMatchObject({ status: 'completed', receipt: verified });
    agentCommand.mockClear();
    const bad = remote({ action: 'agent_command', payload: { tool: 'check_delivery', projectId, fields: { path: '/tmp/x.wav' } }, agentCommand });
    await bad.receiver.pollAndExecute();
    expect(bad.acks[1].receipt.status).toBe('denied');
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('runs compare_mix_versions from the phone with from and to fields, and refuses unknown fields', async () => {
    const agentCommand = vi.fn().mockResolvedValue(verified);
    const ok = remote({ action: 'agent_command', payload: { tool: 'compare_mix_versions', projectId, fields: { from: 'v2', to: 'v3' } }, agentCommand });
    await ok.receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('compare_mix_versions', { projectId: 'local', from: 'v2', to: 'v3' }, { remote: true });
    expect(ok.acks[1]).toMatchObject({ status: 'completed', receipt: verified });
    agentCommand.mockClear();
    const bad = remote({ action: 'agent_command', payload: { tool: 'compare_mix_versions', projectId, fields: { path: '/tmp/x.wav' } }, agentCommand });
    await bad.receiver.pollAndExecute();
    expect(bad.acks[1].receipt.status).toBe('denied');
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('validates fields against the desktop schema', async () => {
    const agentCommand = vi.fn().mockResolvedValue(verified);
    const ok = remote({ action: 'agent_command', payload: { tool: 'cross_daw_blockers', projectId, fields: { targetDaw: 'reaper' } }, agentCommand });
    await ok.receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('cross_daw_blockers', { projectId: 'local', targetDaw: 'reaper' }, { remote: true });
    agentCommand.mockClear();
    for (const fields of [{ unknown: 'x' }, { targetDaw: 7 }, { projectId: 'other' }, ['x']]) {
      const bad = remote({ action: 'agent_command', payload: { tool: 'cross_daw_blockers', projectId, fields }, agentCommand });
      await bad.receiver.pollAndExecute();
      expect(bad.acks[1].receipt.status).toBe('denied');
    }
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('runs list_recent_projects without a project', async () => {
    const agentCommand = vi.fn().mockResolvedValue({ status: 'verified', receipt: { tool: 'list_recent_projects', projectId: '', summary: 'x', evidence: [] } });
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'list_recent_projects' }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('list_recent_projects', {}, { remote: true });
    expect(acks[1].receipt.status).toBe('verified');
  });

  it.each(['create_private_link', 'prepare_fl_studio_package', 'open_in_ableton', 'find_room_contribution', 'play_section', 'run_workflow'])
  ('refuses %s with requires_desktop and never calls the executor', async tool => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool, projectId }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1]).toMatchObject({ status: 'completed', receipt: { status: 'requires_desktop', tool } });
    expect(typeof acks[1].receipt.reason).toBe('string');
  });

  it('never forwards an approval token from the phone', async () => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId, fields: { approvalToken: 't' } }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('requires_desktop');
  });

  it('withholds a preview token if a read-only tool ever previews', async () => {
    const agentCommand = vi.fn().mockResolvedValue({ status: 'preview', approval: { token: 'secret', summary: 's' } });
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId }, agentCommand });
    await receiver.pollAndExecute();
    expect(acks[1].receipt.status).toBe('requires_desktop');
    expect(JSON.stringify(acks[1])).not.toContain('secret');
  });

  it.each(['delete_everything', '', 7])('denies unknown tool %j', async tool => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool, projectId }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('denied');
  });

  it.each([
    [{ scopes: ['comments:navigate', 'transport:control'] }, 'missing scope'],
    [{ expires_at: new Date(Date.now() - 1000).toISOString() }, 'expired'],
    [{ desktop_device_id: 'other' }, 'wrong device'],
    [{ status: 'revoked' }, 'inactive'],
    [{ revoked_at: 'now' }, 'revoked'],
  ])('fails closed for %j (%s)', async session => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId }, session, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
    expect(acks[1].errorMessage).toMatch(/assistant access/);
    expect(logActivity).not.toHaveBeenCalled();
  });

  it('does not ack a receipt when the account changes mid-command', async () => {
    let signOut = () => {};
    const agentCommand = vi.fn(async () => { signOut(); return verified; });
    const setup = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId }, agentCommand });
    signOut = setup.signOut;
    await setup.receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledTimes(1);
    expect(setup.acks.map(a => a.status)).toEqual(['running']);
    expect(logActivity).not.toHaveBeenCalled();
  });

  it('fails when the pairing expires while the tool runs', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      const agentCommand = vi.fn(async () => { clock.mockReturnValue(Date.now() + 120000); return verified; });
      const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId }, agentCommand });
      await receiver.pollAndExecute();
      expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
      expect(JSON.stringify(acks)).not.toContain('Two tracks');
    } finally {
      clock.mockRestore();
    }
  });

  it.each([[[], 'not_found'], [[local, { ...local, id: 'copy' }], 'ambiguous']])
  ('does not guess a local copy (%#)', async (projects, status) => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId }, projects, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe(status);
  });

  it('rejects a local id where a cloud project id is required', async () => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId: 'local' }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('denied');
  });

  it('reports unavailable when no executor is wired', async () => {
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'project_summary', projectId } });
    await receiver.pollAndExecute();
    expect(acks[1].receipt.status).toBe('unavailable');
  });
});

describe('remote workflow_proposal', () => {
  const run = (workflow: string) => ({ status: 'workflow', run: { runId: 'r', workflow, title: 't', projectId: 'local', status: 'completed',
    steps: [{ id: 'missing', title: 'm', tool: 'missing_dependencies', effect: 'read_only', approval: 'none', required: true, status: 'verified' }], recovery: [] } });

  it.each(['session_preparation', 'missing_dependency_inspection', 'release_preparation'])
  ('runs read-only workflow %s and passes the run through', async workflow => {
    const runWorkflow = vi.fn().mockResolvedValue(run(workflow));
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow, projectId }, runWorkflow });
    await receiver.pollAndExecute();
    expect(runWorkflow).toHaveBeenCalledWith({ projectId: 'local', workflow }, { remote: true });
    expect(acks[1]).toMatchObject({ status: 'completed', receipt: run(workflow) });
  });

  it('forwards typed options for a runnable workflow', async () => {
    const runWorkflow = vi.fn().mockResolvedValue(run('session_preparation'));
    const { receiver } = remote({ action: 'workflow_proposal', payload: { workflow: 'session_preparation', projectId, author: 'Maya' }, runWorkflow });
    await receiver.pollAndExecute();
    expect(runWorkflow).toHaveBeenCalledWith({ projectId: 'local', workflow: 'session_preparation', author: 'Maya' }, { remote: true });
  });

  it('runs the mix hand-off from a phone in its remote form: receipts and note text, no token, the write stays on the computer', async () => {
    const noteRun = { status: 'workflow', run: { runId: 'r', workflow: 'mix_handoff', title: 'Prepare the mix hand-off', projectId: 'local', status: 'completed', recovery: [],
      steps: [{ id: 'note', title: 'Preview the session note (save it from your computer)', tool: 'preview_session_report', effect: 'read_only', approval: 'none', required: false,
        status: 'verified', summary: 'Session report. Nothing was written.', evidence: ['# Session notes: Glass Harbor'] }] } };
    const runWorkflow = vi.fn().mockResolvedValue(noteRun);
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow: 'mix_handoff', projectId, reader: 'mix engineer' }, runWorkflow });
    await receiver.pollAndExecute();
    expect(runWorkflow).toHaveBeenCalledWith({ projectId: 'local', workflow: 'mix_handoff', reader: 'mix engineer' }, { remote: true });
    expect(acks[1]).toMatchObject({ status: 'completed', receipt: noteRun });
  });

  it('never passes a workflow approval token to the phone', async () => {
    const leaked = { status: 'workflow', run: { runId: 'r', workflow: 'mix_handoff', title: 't', projectId: 'local', status: 'awaiting_approval', recovery: ['approve'],
      steps: [{ id: 'note', title: 'n', tool: 'preview_session_report', effect: 'local_mutation', approval: 'required', required: false, status: 'awaiting_approval', approvalToken: 'secret' }] } };
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow: 'mix_handoff', projectId }, runWorkflow: vi.fn().mockResolvedValue(leaked) });
    await receiver.pollAndExecute();
    expect(acks[1].receipt).toMatchObject({ status: 'requires_desktop' });
    expect(JSON.stringify(acks[1])).not.toContain('secret');
  });

  it('returns a mutating workflow as a proposal and never starts it', async () => {
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow: 'collaborator_handoff', projectId, targetDaw: 'fl-studio' }, runWorkflow });
    await receiver.pollAndExecute();
    expect(runWorkflow).not.toHaveBeenCalled();
    const receipt = acks[1].receipt;
    expect(receipt.status).toBe('proposed_needs_desktop_approval');
    expect(receipt.approvalsNeeded.map((s: { id: string }) => s.id)).toEqual(['package', 'link']);
    expect(receipt.steps.every((s: object) => !('status' in s) && !('approvalToken' in s))).toBe(true);
  });

  it('keeps a workflow with a desktop-only step on the desktop even when every step is read-only', async () => {
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow: 'review_note_resolution', projectId, author: 'Maya' }, runWorkflow });
    await receiver.pollAndExecute();
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(acks[1].receipt).toMatchObject({ status: 'proposed_needs_desktop_approval', approvalsNeeded: [] });
    expect(acks[1].receipt.desktopOnlySteps.map((s: { id: string }) => s.id)).toEqual(['open']);
  });

  it.each([
    [{ workflow: 'nope', projectId }, 'not_found'],
    [{ workflow: 'missing_dependency_inspection', projectId, targetDaw: 'garageband' }, 'not_found'],
    [{ workflow: 'missing_dependency_inspection', projectId, runId: 'r', decision: 'approve' }, 'denied'],
    [{ workflow: 'missing_dependency_inspection', projectId: 'local' }, 'denied'],
  ])('refuses %j as %s', async (payload, status) => {
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload, runWorkflow });
    await receiver.pollAndExecute();
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe(status);
  });

  it('requires the assistant scope', async () => {
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow: 'release_preparation', projectId },
      session: { scopes: [] }, runWorkflow });
    await receiver.pollAndExecute();
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
  });

  it('does not ack when the account changes while the workflow runs', async () => {
    let signOut = () => {};
    const runWorkflow = vi.fn(async () => { signOut(); return run('release_preparation'); });
    const setup = remote({ action: 'workflow_proposal', payload: { workflow: 'release_preparation', projectId }, runWorkflow });
    signOut = setup.signOut;
    await setup.receiver.pollAndExecute();
    expect(setup.acks.map(a => a.status)).toEqual(['running']);
  });
});

describe('remote allowlist covers the newer read-only tools', () => {
  it('lets the phone find samples and check recipes, but never export one', async () => {
    const { REMOTE_READ_ONLY_TOOLS } = await import('./remoteReceiver');
    expect(REMOTE_READ_ONLY_TOOLS.has('find_samples')).toBe(true);
    expect(REMOTE_READ_ONLY_TOOLS.has('check_plugin_recipe')).toBe(true);
    expect(REMOTE_READ_ONLY_TOOLS.has('export_plugin_recipe')).toBe(false);
    // Mix Check only measures indexed audio, so a phone may ask whether the mix is ready.
    expect(REMOTE_READ_ONLY_TOOLS.has('check_mix')).toBe(true);
    expect(REMOTE_READ_ONLY_TOOLS.has('compare_mix_to_reference')).toBe(true);
    expect(REMOTE_READ_ONLY_TOOLS.has('review_takes')).toBe(true);
  });

  it('lets the phone ask what changed between mix versions, which only measures indexed renders', async () => {
    const { REMOTE_READ_ONLY_TOOLS } = await import('./remoteReceiver');
    expect(REMOTE_READ_ONLY_TOOLS.has('compare_mix_versions')).toBe(true);
  });

  it('lets the phone run a delivery check, which only measures indexed renders', async () => {
    const { REMOTE_READ_ONLY_TOOLS } = await import('./remoteReceiver');
    expect(REMOTE_READ_ONLY_TOOLS.has('check_delivery')).toBe(true);
  });

  it('lets the phone read a session report but never write one', async () => {
    const { REMOTE_READ_ONLY_TOOLS } = await import('./remoteReceiver');
    expect(REMOTE_READ_ONLY_TOOLS.has('preview_session_report')).toBe(true);
    expect(REMOTE_READ_ONLY_TOOLS.has('write_session_report')).toBe(false);
  });

  it('runs preview_session_report as a remote read, and refuses the write as desktop-only', async () => {
    const report = { status: 'verified', receipt: { tool: 'preview_session_report', projectId: 'local', summary: 'Session report for Glass Harbor. Nothing was written.', evidence: ['# Session notes: Glass Harbor'] } };
    const agentCommand = vi.fn().mockResolvedValue(report);
    const read = remote({ action: 'agent_command', payload: { tool: 'preview_session_report', projectId, fields: { since: 'last session' } }, agentCommand });
    await read.receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('preview_session_report', { projectId: 'local', since: 'last session' }, { remote: true });
    expect(read.acks[1]).toMatchObject({ status: 'completed', receipt: report });
    agentCommand.mockClear();
    const write = remote({ action: 'agent_command', payload: { tool: 'write_session_report', projectId, fields: { approvalToken: 'token' } }, agentCommand });
    await write.receiver.pollAndExecute();
    expect(write.acks[1].receipt).toMatchObject({ status: 'requires_desktop', tool: 'write_session_report' });
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('lets the phone ask what Wavi noticed, a read of Studio\'s own in-memory log', async () => {
    const { REMOTE_READ_ONLY_TOOLS } = await import('./remoteReceiver');
    expect(REMOTE_READ_ONLY_TOOLS.has('recent_insights')).toBe(true);
    const os = await import('os');
    const home = os.homedir();
    const result = { status: 'verified', receipt: { tool: 'recent_insights', projectId: 'local',
      summary: 'Since 11:42 AM Wavi noticed 1 thing in Glass Harbor: new bounce Mix v3.wav (-9.8 LUFS, true peak -1.2 dBTP, no clipping).',
      evidence: [`11:42 AM | new bounce | ${home}/Music/Mix v3.wav | -9.8 LUFS`] } };
    const agentCommand = vi.fn().mockResolvedValue(result);
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'recent_insights', projectId, fields: { limit: '5' } }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('recent_insights', { projectId: 'local', limit: '5' }, { remote: true });
    expect(acks[1]).toMatchObject({ status: 'completed', receipt: { status: 'verified', receipt: { tool: 'recent_insights' } } });
    expect(JSON.stringify(acks[1])).not.toContain(home);
  });

  it('does not offer the desktop composer hint to the phone, and never parks it for the computer', async () => {
    const { REMOTE_READ_ONLY_TOOLS } = await import('./remoteReceiver');
    expect(REMOTE_READ_ONLY_TOOLS.has('current_hint')).toBe(false);
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'current_hint', projectId }, agentCommand });
    await receiver.pollAndExecute();
    expect(acks[acks.length - 1].receipt).toMatchObject({ status: 'denied', reason: 'Studio Remote does not offer this assistant tool.' });
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('does not let the phone dismiss a desktop hint, and never parks it for the computer', async () => {
    const { REMOTE_READ_ONLY_TOOLS } = await import('./remoteReceiver');
    expect(REMOTE_READ_ONLY_TOOLS.has('dismiss_hint')).toBe(false);
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'dismiss_hint', projectId, fields: { hintId: 'hint_0123456789abcdef' } }, agentCommand });
    await receiver.pollAndExecute();
    expect(acks[acks.length - 1].receipt).toMatchObject({ status: 'denied', reason: 'Studio Remote does not offer this assistant tool.' });
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('never forwards an approval token to or from the phone, even if a report preview carried one', async () => {
    const agentCommand = vi.fn().mockResolvedValue({ status: 'preview', approval: { token: 'secret-token', summary: 'Write session notes?' } });
    const leaked = remote({ action: 'agent_command', payload: { tool: 'preview_session_report', projectId }, agentCommand });
    await leaked.receiver.pollAndExecute();
    expect(leaked.acks[1].receipt).toMatchObject({ status: 'requires_desktop' });
    expect(JSON.stringify(leaked.acks)).not.toContain('secret-token');
    agentCommand.mockClear();
    const sent = remote({ action: 'agent_command', payload: { tool: 'preview_session_report', projectId, fields: { approvalToken: 'x' } }, agentCommand });
    await sent.receiver.pollAndExecute();
    expect(sent.acks[1].receipt).toMatchObject({ status: 'requires_desktop' });
    expect(agentCommand).not.toHaveBeenCalled();
  });
});

describe('receipts leave the computer without the home folder', () => {
  it('replaces the home folder with ~ in every receipt string, on whole path segments only', async () => {
    const { redactHomePaths } = await import('./remoteReceiver');
    const receipt = { status: 'verified', receipt: { summary: 'Picked /Users/sam/Music/Mix v3.wav', filePath: '/Users/sam/Music/Mix v3.wav',
      evidence: ['/Users/sam/Music/Mix v3.wav | WAV', '/Users/samantha/Music/a.wav', '/Users/sam'], count: 2 } };
    expect(redactHomePaths(receipt, '/Users/sam/')).toEqual({ status: 'verified', receipt: { summary: 'Picked ~/Music/Mix v3.wav',
      filePath: '~/Music/Mix v3.wav', evidence: ['~/Music/Mix v3.wav | WAV', '/Users/samantha/Music/a.wav', '~'], count: 2 } });
    expect(redactHomePaths({ p: 'C:\\Users\\sam\\Music\\x.wav' }, 'C:\\Users\\sam')).toEqual({ p: '~\\Music\\x.wav' });
    expect(redactHomePaths({ p: '/a/b' }, '/')).toEqual({ p: '/a/b' });
  });

  it('acks the redacted receipt but keeps the executor result itself untouched', async () => {
    const os = await import('os');
    const home = os.homedir();
    const result = { status: 'verified', receipt: { tool: 'check_mix', projectId: 'local', summary: 'Mix.', evidence: [`${home}/Music/Mix v3.wav`] } };
    const agentCommand = vi.fn().mockResolvedValue(result);
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'check_mix', projectId }, agentCommand });
    await receiver.pollAndExecute();
    expect(acks[1].receipt.receipt.evidence).toEqual(['~/Music/Mix v3.wav']);
    expect(JSON.stringify(acks)).not.toContain(home);
    expect(result.receipt.evidence[0]).toBe(`${home}/Music/Mix v3.wav`);
  });
});

describe('remote agent_text: a typed sentence read by the desktop matcher', () => {
  // The real composer matcher, exactly as the window answers it (src/lib/remoteIntent.ts).
  const desktopMatcher = vi.fn(async (text: string) => matchAgentIntent(text, false));
  const text = (sentence: unknown, extra: object = {}) => ({ action: 'agent_text', payload: { projectId, text: sentence, ...extra } });
  const stemReceipt = { status: 'verified', receipt: { tool: 'check_stems', projectId: 'local', summary: '4 stems line up.', evidence: [] } };

  it('runs a matched read-only tool exactly as agent_command would and says what it understood', async () => {
    const agentCommand = vi.fn().mockResolvedValue(stemReceipt);
    const { receiver, acks } = remote({ ...text('  Are my stems ready to send?  '), agentCommand, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    // The selected project has no name here, so the matcher gets no project names at all.
    expect(desktopMatcher).toHaveBeenCalledWith('Are my stems ready to send?', []);
    expect(agentCommand).toHaveBeenCalledWith('check_stems', { projectId: 'local' }, { remote: true });
    expect(acks.map(a => a.status)).toEqual(['running', 'completed']);
    expect(acks[1].receipt).toEqual({ ...stemReceipt, understood: { tool: 'check_stems', label: 'Stem Check', message: 'Understood as: Stem Check' } });
    expect(logActivity).toHaveBeenCalledTimes(1);
  });

  it('passes the matched fields through the desktop schema', async () => {
    const agentCommand = vi.fn().mockResolvedValue(verified);
    const { receiver, acks } = remote({ ...text('Is this master ready to deliver?'), agentCommand, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(agentCommand).toHaveBeenCalledWith('check_delivery', { projectId: 'local', preset: 'distribution' }, { remote: true });
    expect(acks[1].receipt.understood.message).toBe('Understood as: Delivery Check');
  });

  it('runs a matched runnable workflow read-only, with no token, as workflow_proposal would', async () => {
    const run = { status: 'workflow', run: { runId: 'r', workflow: 'mix_handoff', title: 'Prepare the mix hand-off', projectId: 'local', status: 'completed', recovery: [],
      steps: [{ id: 'stems', title: 'Check the stems', tool: 'check_stems', effect: 'read_only', approval: 'none', required: false, status: 'verified' }] } };
    const runWorkflow = vi.fn().mockResolvedValue(run);
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ ...text('Get this ready for my mix engineer'), runWorkflow, agentCommand, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(runWorkflow).toHaveBeenCalledWith({ projectId: 'local', workflow: 'mix_handoff', reader: 'mix engineer' }, { remote: true });
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt).toMatchObject({ status: 'workflow', understood: { tool: 'mix_handoff', message: 'Understood as: Prepare the mix hand-off' } });
    expect(JSON.stringify(acks[1])).not.toMatch(/approvalToken/);
  });

  it('proposes a workflow that writes or shares instead of starting it', async () => {
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ ...text('Prepare a handoff for FL Studio'), runWorkflow, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('proposed_needs_desktop_approval');
  });

  it.each([
    ['Create a private link with stems', 'create_private_link'],
    ['Share the vocal chain', 'export_plugin_recipe'],
    ['Open this project in Ableton', 'open_in_ableton'],
  ])('answers a write or share intent %j with requires_desktop and the same wording as agent_command', async (sentence, tool) => {
    const agentCommand = vi.fn();
    const viaText = remote({ ...text(sentence), agentCommand, matchIntent: desktopMatcher });
    await viaText.receiver.pollAndExecute();
    const typed = remote({ action: 'agent_command', payload: { tool, projectId }, agentCommand });
    await typed.receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(viaText.acks[1].receipt).toEqual({ status: 'requires_desktop', tool, reason: typed.acks[1].receipt.reason });
  });

  it('passes a clarifying question through and runs nothing', async () => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ ...text('Is this mix ready for the moon?'), agentCommand, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt).toEqual({ status: 'clarify', options: [], question: expect.stringContaining('Which one?') });
  });

  it('passes a choose-meaning question through with the sentence the phone sends to pick each option', async () => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ ...text('Find the harmony Maya sent'), agentCommand, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    const receipt = acks[1].receipt;
    expect(receipt.status).toBe('clarify');
    expect(receipt.question).toMatch(/Maya/);
    expect(receipt.options.map((o: { say: string }) => o.say)).toEqual(['Take me to Maya’s note about the harmony', 'Find the harmony stem']);
    expect(receipt.options[1].caveat).toMatch(/doesn’t record who sent/);
  });

  it('asks rather than guessing when the sentence leans on conversation the phone does not have', async () => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ ...text('What did she change?'), agentCommand, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt).toMatchObject({ status: 'clarify', question: expect.stringMatching(/Name the collaborator/) });
  });

  it('asks rather than switching when the sentence names a different project', async () => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ ...text('Find the latest version of Other Song'), agentCommand, matchIntent: desktopMatcher,
      projects: [{ ...local, project_name: 'Glass Harbor' }] });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('clarify');
    const same = remote({ ...text('Find the latest version of glass harbor'), agentCommand: vi.fn().mockResolvedValue(verified), matchIntent: desktopMatcher,
      projects: [{ ...local, project_name: 'Glass Harbor' }] });
    await same.receiver.pollAndExecute();
    expect(same.acks[1].receipt.status).toBe('verified');
  });

  // Slice 30 audit L6: the desktop library's names must not turn the phone's sentence into an existence oracle.
  describe('project names the phone cannot see', () => {
    const library = ['Glass Harbor', 'Spotify', 'Night Drive', 'Night Drive'];
    // The window's answerRemoteIntent: the list main sends, or the whole library when main sends none.
    const windowMatcher = vi.fn(async (sentence: string, known?: readonly string[]) => matchAgentIntent(sentence, false, new Date(), known ?? library));
    const selected = [{ ...local, project_name: 'Glass Harbor' }];
    const ask = async (sentence: string, agentCommand = vi.fn().mockResolvedValue(verified)) => {
      const { receiver, acks } = remote({ ...text(sentence), agentCommand, matchIntent: windowMatcher, projects: selected });
      await receiver.pollAndExecute();
      return { receipt: acks[acks.length - 1].receipt, agentCommand };
    };

    it('reads the sentence with the selected project name only', async () => {
      windowMatcher.mockClear();
      await ask('Check my mix in Glass Harbor');
      expect(windowMatcher).toHaveBeenCalledWith('Check my mix in Glass Harbor', ['Glass Harbor']);
    });

    it('never names a hidden project in a choice', async () => {
      const { receipt, agentCommand } = await ask('Check the mix for Spotify');
      expect(JSON.stringify(receipt)).not.toMatch(/project “Spotify”/);
      // Read as the target on the selected project, exactly as if no project were named Spotify.
      expect(agentCommand).toHaveBeenCalledWith('check_mix', { projectId: 'local', target: 'spotify' }, { remote: true });
    });

    it('answers a hidden duplicate exactly as a name that does not exist', async () => {
      const hidden = await ask('Check my mix in Night Drive');
      const missing = await ask('Check my mix in Nowhere Song');
      expect(JSON.stringify(hidden.receipt)).not.toMatch(/More than one project/);
      expect(hidden.receipt).toEqual(missing.receipt);
      expect(hidden.agentCommand).not.toHaveBeenCalled();
    });

    it('still reads a listed name that holds a measuring word when it is the selected project', async () => {
      const { receiver, acks } = remote({ ...text('Check the mix in Master Plan'), agentCommand: vi.fn().mockResolvedValue(verified),
        matchIntent: windowMatcher, projects: [{ ...local, project_name: 'Master Plan' }] });
      await receiver.pollAndExecute();
      expect(acks[1].receipt.status).toBe('verified');
    });

    // Slice 31: the other scoped routes read listed names too, through the same single selected name.
    it('answers a hidden duplicate in the other scoped routes exactly as a name that does not exist', async () => {
      for (const [hiddenSentence, missingSentence] of [['What changed in Night Drive?', 'What changed in Nowhere Song?'],
        ['Is Night Drive ready to send to Maya?', 'Is Nowhere Song ready to send to Maya?']]) {
        const hidden = await ask(hiddenSentence);
        const missing = await ask(missingSentence);
        expect(JSON.stringify(hidden.receipt)).not.toMatch(/More than one project|Night Drive/);
        expect(JSON.stringify(hidden.receipt).replace(/Night Drive/g, 'X')).toBe(JSON.stringify(missing.receipt).replace(/Nowhere Song/g, 'X'));
        expect(hidden.agentCommand).not.toHaveBeenCalled();
      }
    });

    it('reads a listed name the other routes refused before when it is the selected project', async () => {
      const agentCommand = vi.fn().mockResolvedValue(verified);
      const { receiver, acks } = remote({ ...text('What changed in Master Plan?'), agentCommand, matchIntent: windowMatcher,
        projects: [{ ...local, project_name: 'Master Plan' }] });
      await receiver.pollAndExecute();
      expect(acks[1].receipt.status).toBe('verified');
      expect(agentCommand).toHaveBeenCalledWith('project_changes', expect.objectContaining({ projectId: 'local' }), { remote: true });
    });

    // Slice 32: the selected project's own name, quoted as typed, folds like the matcher's names (final sigma included),
    // so it is that project and not "a project other than the one selected".
    it('reads the selected project quoted with a final sigma as that project', async () => {
      const agentCommand = vi.fn().mockResolvedValue(verified);
      const { receiver, acks } = remote({ ...text('What changed in “χαοσ”?'), agentCommand, matchIntent: windowMatcher,
        projects: [{ ...local, project_name: 'ΧΑΟΣ' }] });
      await receiver.pollAndExecute();
      expect(acks[1].receipt.status).toBe('verified');
      expect(agentCommand).toHaveBeenCalledWith('project_changes', expect.objectContaining({ projectId: 'local' }), { remote: true });
    });

    // Audit fix: the selected project said without its accents ("cafe" for Café, "strasse" for Straße) is still that
    // project, as the composer's loose fallback reads it; another project's name is still refused.
    it('reads the selected project said without its accents as that project', async () => {
      for (const [sentence, name] of [['What changed in cafe?', 'Café'], ['What changed in “strasse”?', 'Straße']]) {
        const agentCommand = vi.fn().mockResolvedValue(verified);
        const { receiver, acks } = remote({ ...text(sentence), agentCommand, matchIntent: windowMatcher,
          projects: [{ ...local, project_name: name }] });
        await receiver.pollAndExecute();
        expect(acks[1].receipt.status, sentence).toBe('verified');
        expect(agentCommand).toHaveBeenCalledWith('project_changes', expect.objectContaining({ projectId: 'local' }), { remote: true });
      }
    });
  });

  it('answers not_understood with example sentences and never guesses', async () => {
    const agentCommand = vi.fn();
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ ...text('make it slap harder'), agentCommand, runWorkflow, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(acks[1].receipt).toEqual({ status: 'not_understood', reason: expect.any(String), examples: [...REMOTE_TEXT_EXAMPLES] });
  });

  it('only offers examples the phone can actually run', () => {
    for (const example of REMOTE_TEXT_EXAMPLES) {
      const match = matchAgentIntent(example, false) as { tool?: string; fields?: Record<string, string>; context?: string };
      expect(match?.context, example).toBeUndefined();
      if (match?.tool === 'run_workflow') expect(REMOTE_RUNNABLE_WORKFLOWS.has(match.fields!.workflow as never), example).toBe(true);
      else expect(REMOTE_READ_ONLY_TOOLS.has(match?.tool as never), example).toBe(true);
    }
  });

  it('names every remote read-only tool in receipts', () => {
    for (const tool of REMOTE_READ_ONLY_TOOLS) expect(REMOTE_TOOL_LABELS[tool], tool).toBeTruthy();
  });

  it.each([
    ['empty', '   '],
    ['not a string', 42],
    ['oversize', 'check the latest mix '.repeat(30)],
    ['newline', 'Check the latest mix\nand delete it'],
    ['NUL', 'Check the latest mix\u0000'],
    ['bidi override', 'Check the \u202elatest mix'],
    ['zero width', 'Check\u200b the latest mix'],
  ])('refuses %s text before asking the matcher', async (_label, sentence) => {
    const matchIntent = vi.fn();
    const { receiver, acks } = remote({ ...text(sentence), matchIntent });
    await receiver.pollAndExecute();
    expect(matchIntent).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('denied');
  });

  it.each([{ tool: 'check_mix' }, { fields: {} }, { approvalToken: 't' }, { command: 'rm -rf' }])
  ('refuses an extra payload key %j', async extra => {
    const matchIntent = vi.fn();
    const { receiver, acks } = remote({ ...text('Check the latest mix', extra), matchIntent });
    await receiver.pollAndExecute();
    expect(matchIntent).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('denied');
  });

  it('refuses a malformed project id', async () => {
    const matchIntent = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_text', payload: { projectId: 'local', text: 'Check the latest mix' }, matchIntent });
    await receiver.pollAndExecute();
    expect(matchIntent).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe('denied');
  });

  it.each([{ revoked_at: 'now' }, { status: 'revoked' }, { scopes: ['comments:navigate'] }])
  ('refuses a pairing that is not live (%j) without reading the text', async session => {
    const matchIntent = vi.fn();
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ ...text('Check the latest mix'), session, matchIntent, agentCommand });
    await receiver.pollAndExecute();
    expect(matchIntent).not.toHaveBeenCalled();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
  });

  it('re-reads the pairing after matching and refuses one revoked meanwhile', async () => {
    let revoked = false;
    const agentCommand = vi.fn();
    const matchIntent = vi.fn(async (sentence: string) => { revoked = true; return matchAgentIntent(sentence, false); });
    const { receiver, acks } = remote({ ...text('Check the latest mix'), matchIntent, agentCommand,
      onListSessions: () => (revoked ? { revoked_at: new Date().toISOString() } : {}) });
    await receiver.pollAndExecute();
    expect(matchIntent).toHaveBeenCalledTimes(1);
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
  });

  it.each([
    [{ tool: 'navigate_to_comment', fields: { author: 'Maya' } }, 'denied'],
    [{ tool: 'delete_everything' }, 'denied'],
    [{ tool: 'toString' }, 'denied'],
    [{ tool: 'check_mix', fields: { approvalToken: 'secret' } }, 'requires_desktop'],
    [{ tool: 'check_mix', fields: { projectId: 'someone-else' } }, 'denied'],
    [{ tool: 'check_mix', fields: { path: '/etc/passwd' } }, 'denied'],
    [{ tool: 'check_mix', fields: { target: 7 } }, 'denied'],
    [{ tool: 'check_mix', shell: 'rm -rf ~' }, 'denied'],
    [{ tool: 'run_workflow', fields: { workflow: 'mix_handoff', runId: 'r', decision: 'approve' } }, 'denied'],
    [{ tool: 'run_workflow', fields: { workflow: 'collaborator_handoff' } }, 'proposed_needs_desktop_approval'],
    [{ clarify: 'x', tool: 'check_mix' }, 'denied'],
    [{ chooseMeaning: { question: 'q', options: [{ label: 'a', detail: 'd', command: 'c' }] } }, 'denied'],
    [{ clarify: 'hidden\u202e text' }, 'denied'],
    ['check_mix', 'denied'],
    [['check_mix'], 'denied'],
  ])('refuses a forged matcher answer %j', async (forged, status) => {
    const agentCommand = vi.fn();
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ ...text('Check the latest mix'), agentCommand, runWorkflow, matchIntent: async () => forged });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(acks[1].receipt.status).toBe(status);
    expect(JSON.stringify(acks[1])).not.toContain('secret');
  });

  it('answers unavailable when no window can read the text', async () => {
    const agentCommand = vi.fn();
    const failing = remote({ ...text('Check the latest mix'), agentCommand, matchIntent: async () => { throw new Error('no window'); } });
    await failing.receiver.pollAndExecute();
    expect(failing.acks[1].receipt.status).toBe('unavailable');
    const unwired = remote({ ...text('Check the latest mix'), agentCommand });
    await unwired.receiver.pollAndExecute();
    expect(unwired.acks[1].receipt.status).toBe('unavailable');
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('redacts the home folder in an agent_text receipt', async () => {
    const home = (await import('os')).homedir();
    const agentCommand = vi.fn().mockResolvedValue({ status: 'verified', receipt: { tool: 'check_mix', projectId: 'local', summary: `Measured ${home}/Music/Mix v3.wav`, evidence: [] } });
    const { receiver, acks } = remote({ ...text('Check the latest mix'), agentCommand, matchIntent: desktopMatcher });
    await receiver.pollAndExecute();
    expect(acks[1].receipt.receipt.summary).toBe('Measured ~/Music/Mix v3.wav');
  });
});

describe('phone to desktop hand-off: a refused write waits on the computer', () => {
  const desktopMatcher = vi.fn(async (text: string) => matchAgentIntent(text, false));
  const named = { ...local, project_name: 'Glass Harbor' };
  const newStore = () => createPhoneHandoff({ project: id => id === 'local' ? { name: 'Glass Harbor' } : null });
  const waiting = { waiting_on_desktop: true, waiting_message: 'Saved for your computer: open Wavi Studio to review and approve.' };

  it('keeps write_session_report for the computer: requires_desktop plus waiting_on_desktop, nothing run, no token', async () => {
    const handoff = newStore();
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'write_session_report', projectId, fields: {} },
      agentCommand, handoff, session: { mobile_device_name: 'Sam’s iPhone' } });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1]).toMatchObject({ status: 'completed', receipt: { status: 'requires_desktop', tool: 'write_session_report', ...waiting } });
    expect(JSON.stringify(acks)).not.toMatch(/approval|token|preview_session_report/i);
    const [item] = handoff.list();
    expect(item).toMatchObject({ name: 'write_session_report', projectId: 'local', projectName: 'Glass Harbor', deviceName: 'Sam’s iPhone' });
  });

  it.each(['create_private_link', 'prepare_fl_studio_package'])('keeps %s as a desktop preview', async tool => {
    const handoff = newStore();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool, projectId }, handoff });
    await receiver.pollAndExecute();
    expect(acks[1].receipt).toMatchObject({ status: 'requires_desktop', tool, ...waiting });
    expect(handoff.take(handoff.list()[0].id)).toMatchObject({ status: 'ready', action: { tool, arguments: { projectId: 'local' } } });
  });

  it.each(['open_in_ableton', 'play_section', 'find_room_contribution', 'run_workflow'])
  ('does not keep %s, which would act at once on the desktop, and the receipt stays the plain refusal', async tool => {
    const handoff = newStore();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool, projectId }, handoff });
    await receiver.pollAndExecute();
    expect(acks[1].receipt).toEqual({ status: 'requires_desktop', tool, reason: expect.any(String) });
    expect(handoff.list()).toEqual([]);
  });

  it('never keeps a request that tries to carry an approval token, or one with extra keys', async () => {
    const handoff = newStore();
    for (const payload of [
      { tool: 'write_session_report', projectId, fields: { approvalToken: 'stolen' } },
      { tool: 'create_private_link', projectId, fields: {}, approve: true },
      { tool: 'create_private_link', projectId, fields: ['x'] },
    ]) {
      const { receiver, acks } = remote({ action: 'agent_command', payload, handoff });
      await receiver.pollAndExecute();
      expect(acks[1].receipt.status).toBe('requires_desktop');
      expect(acks[1].receipt).not.toHaveProperty('waiting_on_desktop');
    }
    expect(handoff.list()).toEqual([]);
  });

  it('does not keep a request for an unknown or duplicated local copy, or with fields the preview schema refuses', async () => {
    const handoff = newStore();
    for (const options of [
      { payload: { tool: 'create_private_link', projectId: crypto.randomUUID() } },
      { payload: { tool: 'create_private_link', projectId }, projects: [local, { id: 'copy', cloud_id: projectId }] },
      { payload: { tool: 'write_session_report', projectId, fields: { path: '/etc/passwd' } } },
    ]) {
      const { receiver, acks } = remote({ action: 'agent_command', handoff, ...options });
      await receiver.pollAndExecute();
      expect(acks[1].receipt).not.toHaveProperty('waiting_on_desktop');
    }
    expect(handoff.list()).toEqual([]);
  });

  it('keeps a workflow whose step shares as a proposal, never starts it, and the phone sees no token', async () => {
    const handoff = newStore();
    const runWorkflow = vi.fn();
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow: 'collaborator_handoff', projectId, targetDaw: 'fl-studio' }, runWorkflow, handoff });
    await receiver.pollAndExecute();
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(acks[1].receipt).toMatchObject({ status: 'proposed_needs_desktop_approval', workflow: 'collaborator_handoff', ...waiting });
    expect(JSON.stringify(acks)).not.toMatch(/approvalToken/);
    expect(handoff.take(handoff.list()[0].id)).toMatchObject({ status: 'ready',
      action: { tool: 'run_workflow', arguments: { projectId: 'local', workflow: 'collaborator_handoff', targetDaw: 'fl-studio' } } });
  });

  it('does not keep a workflow that only needs the desktop to open a player', async () => {
    const handoff = newStore();
    const { receiver, acks } = remote({ action: 'workflow_proposal', payload: { workflow: 'review_note_resolution', projectId, author: 'Maya' }, runWorkflow: vi.fn(), handoff });
    await receiver.pollAndExecute();
    expect(acks[1].receipt.status).toBe('proposed_needs_desktop_approval');
    expect(acks[1].receipt).not.toHaveProperty('waiting_on_desktop');
    expect(handoff.list()).toEqual([]);
  });

  it('keeps a typed share request from agent_text, with the matched fields validated', async () => {
    const handoff = newStore();
    const { receiver, acks } = remote({ action: 'agent_text', payload: { projectId, text: 'Share the vocal chain' },
      matchIntent: desktopMatcher, handoff, projects: [named] });
    await receiver.pollAndExecute();
    expect(acks[1].receipt).toMatchObject({ status: 'requires_desktop', tool: 'export_plugin_recipe', ...waiting });
    expect(handoff.list()[0]).toMatchObject({ name: 'export_plugin_recipe', label: expect.stringContaining('plugin chain recipe') });
  });

  it('keeps "Prepare v5 for Maya" for the computer: requires_desktop, saved, nothing run and no token', async () => {
    const handoff = newStore();
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_text', payload: { projectId, text: 'Prepare v5 for Maya' },
      matchIntent: desktopMatcher, handoff, projects: [named], agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt).toMatchObject({ status: 'requires_desktop', tool: 'prepare_send_package', ...waiting });
    expect(JSON.stringify(acks)).not.toMatch(/approvalToken|token/i);
    expect(handoff.list()[0]).toMatchObject({ name: 'prepare_send_package', label: 'Prepare the send package for Maya' });
    // Choosing it on the computer builds the plain desktop request, whose answer is the preview.
    expect(handoff.take(handoff.list()[0].id)).toMatchObject({ status: 'ready',
      action: { tool: 'prepare_send_package', arguments: { projectId: 'local', author: 'Maya', version: '5' } } });
  });

  it('never runs prepare_send_package for a phone, even with a token', async () => {
    const agentCommand = vi.fn();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'prepare_send_package', projectId, fields: { approvalToken: 'stolen' } }, agentCommand });
    await receiver.pollAndExecute();
    expect(agentCommand).not.toHaveBeenCalled();
    expect(acks[1].receipt).toMatchObject({ status: 'requires_desktop', tool: 'prepare_send_package' });
  });

  it('does not keep a typed request that names a project other than the one the phone selected', async () => {
    const handoff = newStore();
    const { receiver, acks } = remote({ action: 'agent_text', payload: { projectId, text: 'Create a private link for Night Drive' },
      matchIntent: async () => ({ tool: 'create_private_link', project: 'Night Drive', fields: {} }), handoff, projects: [named] });
    await receiver.pollAndExecute();
    expect(acks[1].receipt).toEqual({ status: 'requires_desktop', tool: 'create_private_link', reason: expect.any(String) });
    expect(handoff.list()).toEqual([]);
  });

  it('does not keep anything when the pairing is refused', async () => {
    const handoff = newStore();
    const { receiver, acks } = remote({ action: 'agent_command', payload: { tool: 'write_session_report', projectId, fields: {} },
      handoff, session: { revoked_at: 'now' } });
    await receiver.pollAndExecute();
    expect(acks[1].status).toBe('failed');
    expect(handoff.list()).toEqual([]);
  });

  it('a pairing revoked after the request was kept still only opens a preview, never a token or a write', async () => {
    const handoff = newStore();
    const agentCommand = vi.fn();
    const { receiver } = remote({ action: 'agent_command', payload: { tool: 'write_session_report', projectId, fields: {} }, agentCommand, handoff });
    await receiver.pollAndExecute();
    // The phone's pairing is revoked now. Its later commands are refused by the receiver...
    const revoked = remote({ action: 'agent_command', payload: { tool: 'write_session_report', projectId, fields: {} }, agentCommand, handoff, session: { revoked_at: 'now' } });
    await revoked.receiver.pollAndExecute();
    expect(revoked.acks[1].status).toBe('failed');
    // ...and what it left behind is still only the preview the producer has to approve on this computer.
    const taken = handoff.take(handoff.list()[0].id);
    expect(taken).toMatchObject({ status: 'ready', action: { tool: 'preview_session_report', arguments: { projectId: 'local' } } });
    expect(JSON.stringify(taken)).not.toMatch(/approvalToken|write_session_report"\s*,\s*"arguments/);
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it('the receiver only ever adds: it never lists, takes or dismisses, so nothing flows back to the phone', async () => {
    const real = newStore();
    const touched = new Set<string>();
    const handoff = new Proxy(real, { get: (target, key) => { touched.add(String(key)); return Reflect.get(target, key); } });
    for (const payload of [{ tool: 'write_session_report', projectId, fields: {} }, { tool: 'check_mix', projectId }]) {
      const { receiver } = remote({ action: 'agent_command', payload, handoff, agentCommand: vi.fn().mockResolvedValue(verified) });
      await receiver.pollAndExecute();
    }
    expect([...touched]).toEqual(['add']);
  });
});
