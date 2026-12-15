import { describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor, unavailableCommands, type AgentCommand } from './agentCommands';
import { studioCapabilities } from './studioActions';

const projectId = 'afterglow';
const old = { id: 'old', label: 'Version 1', created_at: '2026-12-01', file_size: 10,
  checksum: 'old-checksum', version_type: 'project', confirmed: 1 };
const latest = { ...old, id: 'latest', label: 'Version 2', file_size: 12, checksum: 'latest-checksum' };

function setup() {
  const session = vi.fn(() => 'session' as string | null);
  const now = vi.fn(() => 0);
  const files = vi.fn(() => [{ id: 'bass', file_name: 'Bass_DI.wav', role: 'stem' }]);
  const versions = vi.fn(() => [{ ...latest, id: 'bounce', version_type: 'bounce' }, latest, old]);
  const build = vi.fn(async () => ({ root: '/handoff', assets: 2 }) as { root: string; assets: number } | null);
  const execute = createAgentCommandExecutor({ session, now, versions, files, package: build,
    project: id => id === projectId || id === 'other' ? { name: id, source: id } : null });
  return { session, now, files, versions, build, execute: (tool: AgentCommand, args = {}) => execute(tool, { projectId, ...args }) };
}

describe('Studio agent commands', () => {
  it('finds the latest project version and compares recorded metadata for the last two', async () => {
    const { execute, versions } = setup();
    expect(await execute('find_latest_version')).toMatchObject({ status: 'verified', receipt: { evidence: ['latest'] } });
    expect(await execute('diff_versions')).toMatchObject({ status: 'verified', receipt: {
      evidence: ['old', 'latest'], summary: expect.stringContaining('checksums differ'),
    } });
    versions.mockReturnValue([latest]);
    expect(await execute('diff_versions')).toMatchObject({ status: 'not_found' });
    expect(await execute('find_latest_version', { projectId: 'missing' })).toMatchObject({ status: 'not_found' });
  });

  it('matches a stem role without matching arbitrary file types or substrings', async () => {
    const { execute, files } = setup();
    expect(await execute('find_stem', { role: 'Bass' })).toMatchObject({ status: 'verified', receipt: { evidence: ['bass'] } });
    expect(await execute('find_stem', { role: 'ass' })).toMatchObject({ status: 'not_found' });
    files.mockReturnValue([{ id: '1', file_name: 'Bass A.wav', role: 'stem' }, { id: '2', file_name: 'Bass B.wav', role: 'stem' }]);
    expect(await execute('find_stem', { role: 'Bass' })).toMatchObject({ status: 'ambiguous' });
  });

  it('requires a project-bound, single-use approval and an observed package result', async () => {
    const { execute, build, session } = setup();
    expect(await execute('prepare_fl_studio_package', { approvalToken: 'forged' })).toMatchObject({ status: 'expired' });
    const preview = await execute('prepare_fl_studio_package');
    if (preview.status !== 'preview') throw new Error('Expected preview');
    const approvalToken = preview.approval.token;
    expect(await execute('prepare_fl_studio_package', { approvalToken, projectId: 'other' })).toMatchObject({ status: 'denied' });
    session.mockReturnValueOnce('different account');
    expect(await execute('prepare_fl_studio_package', { approvalToken })).toMatchObject({ status: 'denied' });
    expect(build).not.toHaveBeenCalled();
    expect(await execute('prepare_fl_studio_package', { approvalToken })).toMatchObject({ status: 'verified', receipt: { evidence: ['/handoff'] } });
    expect(await execute('prepare_fl_studio_package', { approvalToken })).toMatchObject({ status: 'expired' });
    expect(build).toHaveBeenCalledOnce();
    build.mockResolvedValue(null);
    const second = await execute('prepare_fl_studio_package');
    if (second.status !== 'preview') throw new Error('Expected preview');
    expect(await execute('prepare_fl_studio_package', { approvalToken: second.approval.token })).toMatchObject({ status: 'unavailable' });
  });

  it('expires pending approvals and denies actions signed out', async () => {
    const { execute, now, build, session } = setup();
    const preview = await execute('prepare_fl_studio_package');
    if (preview.status !== 'preview') throw new Error('Expected preview');
    now.mockReturnValue(120_000);
    expect(await execute('prepare_fl_studio_package', { approvalToken: preview.approval.token })).toMatchObject({ status: 'expired' });
    expect(build).not.toHaveBeenCalled();
    session.mockReturnValue(null);
    expect(await execute('find_latest_version')).toMatchObject({ status: 'denied' });
  });

  it.each(['create_private_link', 'play_section', 'link_listener_analytics'] as const)(
    'reports %s as unavailable without claiming success', async tool => {
      const { execute } = setup();
      const reason = unavailableCommands[tool];
      expect(studioCapabilities([]).tools.find(entry => entry.tool === tool)).toMatchObject({ available: false, unavailableReason: reason });
      expect(await execute(tool)).toEqual({ status: 'unavailable', reason });
    },
  );
});
