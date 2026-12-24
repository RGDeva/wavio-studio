import { basename } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor, type AgentCommand } from './agentCommands';
import { createStudioActionExecutor, studioCapabilities, typedStudioAction } from './studioActions';
import { buildProjectManifest } from './projectManifest';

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

describe('project intelligence commands', () => {
  const manifest = buildProjectManifest({ dawId: 'fl-studio', projectName: 'Beat', inspection: null,
    indexedFiles: [{ fileName: 'Vox.wav', role: 'stem', status: 'missing' }], installedPlugins: null, generatedAt: '2026-12-17T00:00:00Z' });
  const reviewVersions = [{ versionId: 'v2', versionNumber: 2, notes: [
    { commentId: 'c1', author: 'Maya Chen', text: 'Lift the harmony', timestampSeconds: 30, createdAt: '2026-12-16T10:00:00Z' },
  ] }];
  function intelligence(overrides: Partial<Parameters<typeof createAgentCommandExecutor>[0]> = {}) {
    const session = vi.fn(() => 'session' as string | null);
    const execute = createAgentCommandExecutor({ session, now: () => Date.parse('2026-12-17T12:00:00Z'),
      versions: () => [latest, old], files: () => [indexedFile('bass', '/P/Stems/Bass.wav')], package: async () => null,
      project: id => id === projectId ? { name: 'Beat', source: 'Beat.flp' } : null,
      manifest: async () => manifest, reviewVersions: async () => reviewVersions, ...overrides });
    return { session, execute: (tool: AgentCommand, args = {}) => execute(tool, { projectId, ...args }) };
  }

  it('reports collaborator activity with the verified author for follow-up pronouns', async () => {
    const { execute } = intelligence();
    expect(await execute('collaborator_activity', { author: 'maya' })).toMatchObject({ status: 'verified',
      receipt: { tool: 'collaborator_activity', collaborator: 'Maya Chen', evidence: ['c1'] } });
    expect(await execute('collaborator_activity', { author: 'Priya' })).toMatchObject({ status: 'not_found' });
  });

  it('passes inspection failures through instead of inventing state', async () => {
    const { execute } = intelligence({ manifest: async () => ({ status: 'unavailable', reason: 'Project file not found' }) });
    expect(await execute('missing_dependencies')).toEqual({ status: 'unavailable', reason: 'Project file not found' });
    const without = intelligence({ manifest: undefined, reviewVersions: undefined });
    expect(await without.execute('project_summary')).toMatchObject({ status: 'unavailable' });
    expect(await without.execute('collaborator_activity', { author: 'Maya' })).toMatchObject({ status: 'unavailable' });
  });

  it('reports a missing indexed file as observed and plugin state as unread for FL Studio', async () => {
    const { execute } = intelligence();
    const result = await execute('missing_dependencies');
    expect(result).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('Missing files: Vox.wav.') } });
    expect(result.status === 'verified' && result.receipt.summary).toContain('Plugins weren’t read');
  });

  it('explains why another DAW cannot open the project', async () => {
    const { execute } = intelligence();
    expect(await execute('cross_daw_blockers', { targetDaw: 'reaper' })).toMatchObject({ status: 'verified',
      receipt: { summary: expect.stringContaining('Beat is an FL Studio project. Another DAW can’t open the FL Studio file'), evidence: expect.arrayContaining(['reaper:none']) } });
    // The only indexed stem is missing on disk, so there is nothing to hand off yet.
    expect(await execute('cross_daw_blockers', { targetDaw: 'reaper' })).toMatchObject({ receipt: { summary: expect.stringContaining('REAPER: nothing usable') } });
  });

  it('denies a result when the Studio session changes during inspection', async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { execute, session } = intelligence({ manifest: async () => { await gate; return manifest; } });
    const pending = execute('missing_dependencies');
    session.mockReturnValue('other-session');
    release();
    expect(await pending).toMatchObject({ status: 'denied' });
  });

  it('summarizes the project with the last verified action this Studio session produced', async () => {
    const { execute } = intelligence();
    await execute('find_stem', { role: 'bass' });
    const summary = await execute('project_summary');
    expect(summary).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('Last verified action: Found Bass.wav') } });
    expect(summary.status === 'verified' && summary.receipt.summary).toContain('Review notes from Maya Chen (1).');
    // A summary is not itself an action worth reporting as "last".
    const again = await execute('project_summary');
    expect(again.status === 'verified' && again.receipt.summary).toContain('Last verified action: Found Bass.wav');
  });

  it('compares the newest version with the newest one before a cutoff', async () => {
    const day = (id: string, created_at: string) => ({ ...latest, id, label: id, created_at, checksum: id });
    const history = vi.fn(() => [day('v3', '2026-12-17T09:00:00Z'), day('v2', '2026-12-15T09:00:00Z'), day('v1', '2026-12-01T09:00:00Z')]);
    const { execute } = intelligence({ versionHistory: history });
    expect(await execute('diff_versions', { since: '2026-12-16T00:00:00Z' })).toMatchObject({ status: 'verified', receipt: { evidence: ['v2', 'v3'] } });
    expect(await execute('diff_versions', { since: '2026-12-17T10:00:00Z' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('No new confirmed version') });
    expect(await execute('diff_versions', { since: '2026-11-01T00:00:00Z' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('from before') });
    expect(await execute('diff_versions', { since: '2027-01-01T00:00:00Z' })).toMatchObject({ status: 'denied' });
    expect(await intelligence().execute('diff_versions', { since: '2026-12-16T00:00:00Z' })).toMatchObject({ status: 'unavailable' });
  });

  it('validates the new tool arguments at the action boundary', async () => {
    const agentCommand = vi.fn(async () => ({ status: 'verified' as const, receipt: { tool: 'project_summary' as const, projectId, summary: '', evidence: [] } }));
    const execute = createStudioActionExecutor({ navigateToComment: vi.fn(), playLatestMix: vi.fn(), runSavedSkill: vi.fn(), agentCommand });
    const action = (tool: string, args: Record<string, unknown>) => execute({ version: 1, tool, arguments: { projectId, ...args } });
    await expect(action('cross_daw_blockers', { targetDaw: 'reaper' })).resolves.toMatchObject({ status: 'verified' });
    await expect(action('diff_versions', { since: '2026-12-16T00:00:00Z' })).resolves.toMatchObject({ status: 'verified' });
    await expect(action('collaborator_activity', {})).resolves.toMatchObject({ status: 'denied' });
    await expect(action('missing_dependencies', { path: '/etc/passwd' })).resolves.toMatchObject({ status: 'denied' });
    expect(agentCommand).toHaveBeenCalledTimes(2);
    for (const tool of ['project_summary', 'missing_dependencies', 'cross_daw_blockers', 'collaborator_activity']) {
      const entry = studioCapabilities([]).tools.find(candidate => candidate.tool === tool);
      expect(entry?.permissions.length, tool).toBeGreaterThan(0);
    }
  });

  it('routes “Find the harmony Maya returned” in a pinned Room like “sent”', () => {
    expect(typedStudioAction('Find the harmony Maya returned', 'local')).toMatchObject({ tool: 'find_room_contribution',
      arguments: { projectId: 'local', author: 'Maya', track: 'harmony' } });
  });
});

describe('receipt formatting for people', () => {
  it('shows dates and sizes the way a producer reads them', async () => {
    const { readableTime, readableSize } = await import('./agentCommands');
    expect(readableTime('2026-12-24T18:08:41.282Z')).toMatch(/^Dec 2[45], 2026, \d{1,2}:\d{2} (?:AM|PM)$/);
    expect(readableTime('not a date')).toBe('not a date');
    expect(readableSize(512)).toBe('512 B');
    expect(readableSize(5_400_000)).toBe('5.1 MB');
    expect(readableSize(null)).toBe('size unknown');
  });
});
