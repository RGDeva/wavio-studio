import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProjects, logActivity } from './db';
import { StudioRemoteReceiver } from './remoteReceiver';
import { createReviewNotesService } from './reviewNotes';

vi.mock('./db', () => ({ getProjects: vi.fn(), logActivity: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const projectId = crypto.randomUUID();
const versionId = crypto.randomUUID();
const commentId = crypto.randomUUID();
const local = { id: 'local', cloud_id: projectId };

function setup(session = {}, payload: object = { projectId, commentId }, action = 'play_comment', ageMs = 0) {
  let epoch = 1;
  let device: string;
  const command = { id: 'cmd', session_id: 'pair', status: 'queued', action_type: action, payload,
    created_at: new Date(Date.now() - ageMs).toISOString() };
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
    versionNumber: 3, versionId, playerUrl: 'https://example.org/project-link/abc',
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

  it('uses the authoritative timestamp from the requested pinned version', async () => {
    const { receiver, seekAbleton, acks } = setup({}, { projectId, versionId, commentId, timestampSeconds: 100 });
    await receiver.pollAndExecute();
    expect(seekAbleton).toHaveBeenCalledTimes(1);
    expect(seekAbleton).toHaveBeenCalledWith('local', 14, expect.any(Function));
    expect(acks[1].receipt).toEqual({ status: 'seek_verified', playbackVerified: true });
  });

  it('fails a valid comment ID paired with the wrong pinned version', async () => {
    const { receiver, seekAbleton, openExternal, acks } = setup({}, { projectId, versionId: crypto.randomUUID(), commentId });
    await receiver.pollAndExecute();
    expect(seekAbleton).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
  });

  it('does not start playback for an old unclaimed command', async () => {
    const { receiver, seekAbleton, list, acks } = setup({}, { projectId, versionId, commentId }, 'play_comment', 121000);
    await receiver.pollAndExecute();
    expect(list).not.toHaveBeenCalled();
    expect(seekAbleton).not.toHaveBeenCalled();
    expect(acks.map(a => a.status)).toEqual(['running', 'failed']);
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
