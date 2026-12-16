import { basename } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor, type AgentCommand } from './agentCommands';
import { studioCapabilities } from './studioActions';

const projectId = 'afterglow';
const old = { id: 'old', label: 'Version 1', created_at: '2026-12-01', file_size: 10,
  checksum: 'old-checksum', version_type: 'project', confirmed: 1 };
const latest = { ...old, id: 'latest', label: 'Version 2', file_size: 12, checksum: 'latest-checksum' };
const indexedFile = (id: string, file_path: string) => ({ id, file_path, file_name: basename(file_path) });

function setup(links?: Parameters<typeof createAgentCommandExecutor>[0]['links']) {
  const session = vi.fn(() => 'session' as string | null);
  const now = vi.fn(() => 0);
  const files = vi.fn(() => [indexedFile('bass', '/Project/Stems/Bass_DI.wav')]);
  const versions = vi.fn(() => [{ ...latest, id: 'bounce', version_type: 'bounce' }, latest, old]);
  const build = vi.fn(async () => ({ root: '/handoff', assets: 2 }) as { root: string; assets: number } | null);
  const execute = createAgentCommandExecutor({ session, now, versions, files, package: build, links,
    project: id => id === projectId || id === 'other' ? { name: id, source: id } : null });
  return { session, now, files, versions, build, execute: (tool: AgentCommand, args = {}) => execute(tool, { projectId, ...args }) };
}

describe('Studio agent commands', () => {
  it('returns observed lists and a selected version pair, but does not invent resolution or identities', async () => {
    const execute = createAgentCommandExecutor({
      session: () => 'session', project: () => ({ name: 'Glass Harbor', source: 'Glass Harbor.als' }),
      versions: () => [latest, old], versionPair: (_id, first, second) => first === latest.id && second === 'another' ? [latest, { ...old, id: second }] : [],
      files: () => [indexedFile('lead', '/P/Stems/Vocal Lead.wav'), indexedFile('double', '/P/Stems/Vocals Double.wav')],
      recentProjects: () => [{ id: projectId, project_name: 'Glass Harbor' }], package: async () => null,
      links: { preview: async () => ({ status: 'unavailable', reason: 'Not connected' }), create: async () => ({ status: 'unavailable', reason: 'Not connected' }),
        analytics: async () => ({ summary: '3 downloads', evidence: ['link'], downloads: 3 }) },
    });
    expect(await execute('list_stems', { projectId, role: 'vocal' })).toMatchObject({ status: 'verified', receipt: { evidence: ['lead', 'double'] } });
    expect(await execute('diff_versions', { projectId, firstVersionId: latest.id, secondVersionId: 'another' })).toMatchObject({ status: 'verified', receipt: { evidence: ['another', latest.id] } });
    expect(await execute('diff_versions', { projectId, firstVersionId: latest.id, secondVersionId: 'foreign' })).toMatchObject({ status: 'not_found' });
    expect(await execute('list_recent_projects', {})).toMatchObject({ status: 'verified', receipt: { evidence: [projectId] } });
    expect(await execute('list_unresolved_comments', { projectId })).toMatchObject({ status: 'unsupported' });
    expect(await execute('download_activity', { projectId })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('3 recorded downloads'), evidence: ['link'] });
    expect(await execute('open_in_ableton', { projectId })).toMatchObject({ status: 'unsupported' });
  });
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
    files.mockReturnValue([indexedFile('1', '/Project/Stems/Bass A.wav'), indexedFile('2', '/Project/Stems/Bass B.wav')]);
    expect(await execute('find_stem', { role: 'Bass' })).toMatchObject({ status: 'ambiguous' });
  });
  it('finds audio stems by folder and basename without mistaking a MIDI file for audio', async () => {
    const { execute, files } = setup();
    const indexed = [
      indexedFile('indexed', '/Project/Stems/Bass_DI.wav'),
      indexedFile('midi', '/Project/Stems/Bass.mid'),
    ];
    files.mockReturnValue(indexed);
    expect(await execute('find_stem', { role: 'Bass' })).toMatchObject({ status: 'verified', receipt: { evidence: ['indexed'] } });
  });
  it.each([
    ['/Project/Stems/Vocal Stem.wav', 'Vocal', true],
    ['/Project/Stems/vocal.wav', 'Vocal', true],
    ['/Project/Exports/Bass Stem Render.wav', 'Bass', true],
    ['/Project/Vocals/Vocal Take.wav', 'Vocal', false],
    ['/Project/Vocals/Vocal Stem Take.wav', 'Vocal', false],
    ['/Project/References/Bass Stem Reference.wav', 'Bass', false],
    ['/Project/References/Bass Stem Ref.wav', 'Bass', false],
    ['/Project/Stems/Bass Stem Reference.wav', 'Bass', true],
    ['/Project/Stems/Vocal Take.wav', 'Vocal', true],
  ] as const)('applies the shared stem rule to %s', async (filePath, role, isStem) => {
    const { execute, files } = setup();
    files.mockReturnValue([indexedFile('candidate', filePath)]);
    expect(await execute('find_stem', { role })).toMatchObject(isStem
      ? { status: 'verified', receipt: { evidence: ['candidate'] } }
      : { status: 'not_found' });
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
    'reports %s as unavailable without a connected dependency', async tool => {
      const { execute } = setup();
      expect(studioCapabilities([]).tools.find(entry => entry.tool === tool)).toMatchObject({ available: true });
      expect(await execute(tool)).toMatchObject({ status: 'unavailable' });
    },
  );

  it('binds private link options and scope to a single-use approval, without accepting package tokens', async () => {
    const create = vi.fn(async () => ({ summary: 'Verified private link', evidence: ['link'] }));
    const { execute } = setup({
      create, preview: async () => ({ fingerprint: 'mix+stems', summary: 'Mix and bass' }),
      analytics: async () => ({ summary: '3 plays; identities unavailable', evidence: ['link'] }),
    });
    expect(await execute('create_private_link', { allowComment: 'false' })).toMatchObject({ status: 'denied', reason: expect.stringContaining('comment mode') });
    const preview = await execute('create_private_link', { allowDownload: 'true', expiresAt: '2030-01-01T00:00:00Z' });
    if (preview.status !== 'preview') throw new Error('Expected preview');
    const approvalToken = preview.approval.token;
    expect(await execute('prepare_fl_studio_package', { approvalToken })).toMatchObject({ status: 'denied' });
    expect(create).not.toHaveBeenCalled();
    expect(await execute('create_private_link', { approvalToken })).toMatchObject({ status: 'verified' });
    expect(create).toHaveBeenCalledWith(projectId, { allowDownload: true, expiresAt: '2030-01-01T00:00:00.000Z' }, 'mix+stems');
    expect(await execute('create_private_link', { approvalToken })).toMatchObject({ status: 'expired' });
    expect(await execute('link_listener_analytics')).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('identities unavailable') } });
  });
});
