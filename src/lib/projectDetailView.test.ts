/** Project Detail presentation logic (Phase D). */
import { describe, it, expect } from 'vitest';
import { watchPublishedHistory, mergeVersionHistory, versionParentLabel, versionReturnAccess, rosterProjectId, deriveRole, groupFilesByRole, pickLatestBounce, expiryToIso, pickShareAsset, buildBounceMediaUrl, playOverviewAudio, listComparisonBounces, deriveProjectSummary, formatFileSize, deriveNextAction, projectStudioFacts, DetailFile } from './projectDetailView';

describe('rosterProjectId', () => {
  const project = { id: crypto.randomUUID(), cloud_id: crypto.randomUUID(), sync_status: 'synced' as const };
  it('uses the synced cloud UUID even when the local key is also a UUID', () => {
    expect(rosterProjectId(project)).toBe(project.cloud_id);
    expect(rosterProjectId(project)).not.toBe(project.id);
  });
  it('never substitutes a local key for a missing or unsynced cloud project', () => {
    expect(rosterProjectId({ ...project, cloud_id: null })).toBeNull();
    expect(rosterProjectId({ ...project, cloud_id: 'unknown' })).toBeNull();
    expect(rosterProjectId({ ...project, sync_status: 'pending' })).toBeNull();
  });
});

function f(overrides: Partial<DetailFile> = {}): DetailFile {
  return {
    id: crypto.randomUUID(), file_name: 'a.wav', file_path: '/p/a.wav',
    file_type: 'wav', file_size: 100, sync_status: 'pending',
    modified_at: '2026-07-01T00:00:00Z', local_status: 'present',
    ...overrides,
  };
}

describe('projectStudioFacts', () => {
  it('takes metadata from present files and reports only synchronized project versions', () => {
    const artwork = f({ file_name: 'cover.png' });
    expect(projectStudioFacts([
      f({ bpm: 90, key_note: 'A minor', local_status: 'missing' }),
      f({ bpm: 124, key_note: 'E minor', role: 'mix' }),
      artwork,
    ], [
      { version_type: 'bounce', confirmed: 1, label: 'Mix 3' },
      { version_type: 'project', confirmed: 0, version_number: 2 },
      { version_type: 'project', confirmed: 1, version_number: 1 },
    ])).toEqual({ bpm: 124, key: 'E minor', bpmEstimated: true, keyEstimated: true, syncedVersion: 'v1', artwork });
    expect(projectStudioFacts([], [])).toEqual({ bpm: null, key: null, bpmEstimated: false, keyEstimated: false, syncedVersion: null, artwork: null });
  });

  it('prefers known session metadata and falls back per field to labeled estimates', () => {
    const files = [f({ bpm: 174, key_note: 'E minor', role: 'mix' })];
    expect(projectStudioFacts(files, [], { bpm: 120, key: 'C' }))
      .toMatchObject({ bpm: 120, key: 'C', bpmEstimated: false, keyEstimated: false });
    expect(projectStudioFacts(files, [], { bpm: 120, key: null }))
      .toMatchObject({ bpm: 120, key: 'E minor', bpmEstimated: false, keyEstimated: true });
  });
});

describe('deriveNextAction (honest next step, precedence)', () => {
  it('missing files take precedence (warn)', () => {
    expect(deriveNextAction({ missingCount: 2, cloudReady: true, versionCount: 3, activeLinkCount: 1 }))
      .toEqual({ text: expect.stringContaining('2 files missing'), tone: 'warn' });
  });
  it('not synced → sync (info)', () => {
    expect(deriveNextAction({ missingCount: 0, cloudReady: false, versionCount: 0, activeLinkCount: 0 }).tone).toBe('info');
  });
  it('synced but no versions → publish (info)', () => {
    expect(deriveNextAction({ missingCount: 0, cloudReady: true, versionCount: 0, activeLinkCount: 0 }))
      .toMatchObject({ tone: 'info' });
  });
  it('versions but no active links → share (ok)', () => {
    expect(deriveNextAction({ missingCount: 0, cloudReady: true, versionCount: 2, activeLinkCount: 0 }))
      .toEqual({ text: expect.stringContaining('Ready to share'), tone: 'ok' });
  });
  it('fully shared → done (ok)', () => {
    expect(deriveNextAction({ missingCount: 0, cloudReady: true, versionCount: 2, activeLinkCount: 1 }).tone).toBe('ok');
  });
});

describe('deriveProjectSummary (§6.2 at-a-glance facts)', () => {
  it('counts roles, completeness, size from a mixed project', () => {
    const files = [
      f({ file_name: 'Song.als', sync_status: 'synced' }),                          // project, synced
      f({ file_name: 'master.wav', classifier_role: 'master', sync_status: 'synced', file_size: 1000 }), // bounce, synced
      f({ file_name: 'kick.wav', classifier_role: 'stem', sync_status: 'synced' }), // stem, synced
      f({ file_name: 'snare.wav', classifier_role: 'stem', sync_status: 'pending' }), // stem, not synced
      f({ file_name: 'melody.mid', sync_status: 'pending' }),                        // midi
      f({ file_name: 'cover.png', sync_status: 'synced' }),                          // artwork, synced
      f({ file_name: 'gone.wav', classifier_role: 'stem', local_status: 'missing' }), // missing stem
    ];
    const s = deriveProjectSummary(files);
    expect(s.hasNativeProject).toBe(true);
    expect(s.hasBounce).toBe(true);
    expect(s.stemCount).toBe(2);   // present stems by role (missing → 'missing' role)
    expect(s.midiCount).toBe(1);
    expect(s.artworkCount).toBe(1);
    expect(s.missingCount).toBe(1);
    expect(s.totalFiles).toBe(7);
    // complete = not missing AND synced → Song.als, master, kick, cover = 4/7
    expect(s.packageCompleteness).toBe(Math.round((4 / 7) * 100));
  });

  it('empty project → zeros, 0% completeness, no native/bounce', () => {
    const s = deriveProjectSummary([]);
    expect(s).toMatchObject({ hasNativeProject: false, hasBounce: false, totalFiles: 0, packageCompleteness: 0 });
  });

  it('missing files are excluded from completeness even if marked synced', () => {
    const s = deriveProjectSummary([f({ local_status: 'missing', sync_status: 'synced' })]);
    expect(s.packageCompleteness).toBe(0);
    expect(s.missingCount).toBe(1);
  });
});

describe('formatFileSize', () => {
  it('formats bytes across units', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatFileSize(2 * 1024 * 1024 * 1024)).toBe('2.0 GB');
  });
});

describe('buildBounceMediaUrl (renderer gets an opaque url, never a raw path)', () => {
  it('builds an id-only wavi-media url', () => {
    const url = buildBounceMediaUrl('proj-1', f({ id: 'asset-9', file_path: '/Users/me/Music/x.wav' }));
    expect(url).toBe('wavi-media://asset/proj-1/asset-9');
    expect(url).not.toContain('/Users');
    expect(url).not.toContain('.wav');
  });
  it('returns null for missing bounce, missing-on-disk, or unsafe ids', () => {
    expect(buildBounceMediaUrl('proj-1', null)).toBeNull();
    expect(buildBounceMediaUrl('proj-1', f({ id: 'a', local_status: 'missing' }))).toBeNull();
    expect(buildBounceMediaUrl('proj-1', f({ id: '../etc/passwd' }))).toBeNull();
    expect(buildBounceMediaUrl(undefined, f({ id: 'a' }))).toBeNull();
  });
});

describe('listComparisonBounces', () => {
  it.each(['master', 'mix', 'mixdown', 'bounce', 'premaster'])('keeps an explicit %s in Stems eligible for A/B and the main player', token => {
    const file_name = `Guitar_${token}_Final.wav`;
    const bounce = f({ id: 'render', file_name, file_path: `/p/Stems/${file_name}`, classifier_role: 'stem' });
    const rough = f({ id: 'rough', file_name: 'rough.wav', file_path: '/p/rough.wav', modified_at: '2026-07-02T00:00:00Z' });
    expect(deriveRole(bounce, '/p')).toBe('audio');
    expect(pickLatestBounce([rough, bounce], '/p')).toBe(bounce);
    expect(listComparisonBounces('project', [rough, bounce], [], '/p').map(({ id }) => id)).toEqual(['render', 'rough']);
  });

  it('keeps Song Mastered.wav eligible in Stems', () => {
    const master = f({ id: 'master', file_name: 'Song Mastered.wav', file_path: '/p/Stems/Song Mastered.wav', classifier_role: 'master' });
    expect(deriveRole(master, '/p')).toBe('audio');
    expect(listComparisonBounces('project', [master], [], '/p').map(({ id }) => id)).toEqual(['master']);
  });

  it('uses distinct local file IDs and only labels the revision still on disk', () => {
    const mix = f({ id: 'mix', file_name: 'mix.wav', file_path: '/p/mix.wav', checksum: 'mix-hash' });
    const master = f({ id: 'master', file_name: 'master.wav', file_path: '/p/master.wav', classifier_role: 'master', checksum: 'new' });
    const bounces = listComparisonBounces('project', [mix, master, { ...mix, id: 'duplicate' }], [
      { version_type: 'bounce', file_path: master.file_path, checksum: 'old', label: 'Overwritten' },
      { version_type: 'bounce', file_path: master.file_path, checksum: 'new', label: 'Master v2' },
    ]);
    expect(bounces).toEqual([
      { id: 'master', label: 'master.wav', sublabel: 'Master v2', url: 'wavi-media://asset/project/master' },
      { id: 'mix', label: 'mix.wav', sublabel: undefined, url: 'wavi-media://asset/project/mix' },
    ]);
  });

  it('does not offer missing, stale, unsupported, unsafe, stem, or sample files', () => {
    expect(listComparisonBounces('project', [
      f({ local_status: 'missing' }), f({ local_status: 'stale' }),
      f({ file_name: 'p.als' }), f({ id: '../p' }),
      f({ classifier_role: 'stem' }), f({ role: 'sample' }),
    ], [])).toEqual([]);
    expect(listComparisonBounces('project', [], [])).toEqual([]);
  });
});

describe('deriveRole', () => {
  it.each([
    ['Kick Stem Export Final.wav', 'master'],
    ['Kick_Stems_Export_Final.wav', 'master'],
    ['Kick_Export_Final.wav', 'master'],
    ['Kick Stem Bounce.wav', 'bounce'],
  ])('keeps %s under Stems despite a %s classification', (file_name, classifier_role) => {
    const stem = f({ file_name, file_path: `/p/Stems/${file_name}`, classifier_role });
    const mix = f({ id: 'mix', file_name: 'Full Mix.wav', file_path: '/p/Exports/Full Mix.wav', classifier_role: 'mix', modified_at: '2026-05-01T00:00:00Z' });
    expect(groupFilesByRole([stem], '/p')).toEqual([{ role: 'stem', files: [stem] }]);
    expect(pickLatestBounce([stem, mix], '/p')).toBe(mix);
    expect(listComparisonBounces('project', [stem, mix], [], '/p').map(({ id }) => id)).toEqual(['mix']);
    expect(deriveRole({ ...stem, file_path: `/p/Exports/${file_name}` }, '/p')).toBe('audio');
  });

  it('keeps instrument-titled masters and ignores Stems folders outside the project', () => {
    const root = '/archive/Stems/My project';
    const guitarMaster = f({ id: 'master', file_name: 'Guitar Master.wav', file_path: `${root}/Stems/Guitar Master.wav`, classifier_role: 'master' });
    const exportMaster = f({ id: 'export', file_name: 'Guitar Stem Final.wav', file_path: `${root}/Exports/Guitar Stem Final.wav`, classifier_role: 'master' });
    const linkedMaster = f({ id: 'linked', file_name: 'Bass Stem Final.wav', file_path: `${root} backup/Stems/Bass Stem Final.wav`, classifier_role: 'master' });
    expect(listComparisonBounces('project', [guitarMaster, exportMaster, linkedMaster], [], root).map(({ id }) => id))
      .toEqual(['master', 'export', 'linked']);
  });

  it('groups the three Glass Harbor audio stems together without reclassifying the MIDI', () => {
    const lead = f({ file_name: '01 Lead.wav', file_path: '/p/Stems/01 Lead.wav', role: 'stem', classifier_role: 'stem' });
    const harmony = f({ file_name: '02 Harmony.wav', file_path: '/p/Stems/02 Harmony.wav', role: 'stem', classifier_role: 'vocal_take' });
    const pulse = f({ file_name: '03 Pulse.wav', file_path: '/p/Stems/03 Pulse.wav', role: 'unknown', classifier_role: 'stem' });
    const midi = f({ file_name: 'Glass Harbor Lead.mid', file_path: '/p/MIDI/Glass Harbor Lead.mid', role: 'stem', classifier_role: 'midi' });
    expect(groupFilesByRole([lead, harmony, pulse, midi], '/p')).toEqual([
      { role: 'stem', files: [lead, harmony, pulse] },
      { role: 'midi', files: [midi] },
    ]);
    expect(deriveRole({ ...lead, local_status: 'missing' }, '/p')).toBe('missing');
    expect(deriveRole({ ...harmony, file_path: '/p/Takes/02 Harmony.wav' }, '/p')).toBe('audio');
    expect(deriveRole({ ...harmony, file_path: 'C:\\p\\Stems\\02 Harmony.wav' }, 'C:/p/')).toBe('stem');
  });

  it('missing beats everything', () => {
    expect(deriveRole(f({ file_name: 'x.als', local_status: 'missing' }))).toBe('missing');
  });
  it('DAW project files by extension', () => {
    expect(deriveRole(f({ file_name: 'Song.als' }))).toBe('project');
    expect(deriveRole(f({ file_name: 'beat.flp' }))).toBe('project');
  });
  it('classifier stem/sample win over generic audio', () => {
    expect(deriveRole(f({ classifier_role: 'stem' }))).toBe('stem');
    expect(deriveRole(f({ classifier_role: 'sample' }))).toBe('sample');
    expect(deriveRole(f())).toBe('audio');
  });
});

describe('groupFilesByRole', () => {
  it('groups in canonical order and skips empty roles', () => {
    const groups = groupFilesByRole([
      f({ file_name: 'kick.wav', classifier_role: 'sample' }),
      f({ file_name: 'Song.als' }),
      f({ file_name: 'mix.wav' }),
    ]);
    expect(groups.map((g) => g.role)).toEqual(['project', 'audio', 'sample']);
  });
});

describe('pickLatestBounce', () => {
  it('prefers master/mix/bounce roles over plain audio and stems', () => {
    const master = f({ file_name: 'final.wav', role: 'master', modified_at: '2026-01-01T00:00:00Z' });
    const newerPlain = f({ file_name: 'idea.wav', modified_at: '2026-06-01T00:00:00Z' });
    const stem = f({ file_name: 'drums.wav', classifier_role: 'stem', modified_at: '2026-06-30T00:00:00Z' });
    expect(pickLatestBounce([newerPlain, stem, master])?.file_name).toBe('final.wav');
  });
  it('falls back to the newest plain audio, never a missing file', () => {
    const gone = f({ file_name: 'gone.wav', local_status: 'missing', modified_at: '2026-06-30T00:00:00Z' });
    const older = f({ file_name: 'older.wav', modified_at: '2026-05-01T00:00:00Z' });
    const newer = f({ file_name: 'newer.wav', modified_at: '2026-06-01T00:00:00Z' });
    expect(pickLatestBounce([gone, older, newer])?.file_name).toBe('newer.wav');
  });
  it('null when no audio present', () => {
    expect(pickLatestBounce([f({ file_name: 'Song.als' })])).toBeNull();
  });
});

describe('expiryToIso', () => {
  const now = new Date('2026-07-02T00:00:00Z');
  it('never → undefined', () => expect(expiryToIso('never', now)).toBeUndefined());
  it('24h → +1 day', () => expect(expiryToIso('24h', now)).toBe('2026-07-03T00:00:00.000Z'));
  it('7d → +7 days', () => expect(expiryToIso('7d', now)).toBe('2026-07-09T00:00:00.000Z'));
});

describe('pickShareAsset', () => {
  it('prefers synced master/mix', () => {
    const files = [
      f({ file_name: 'raw.wav', sync_status: 'synced', cloud_asset_id: 'a1' }),
      f({ file_name: 'mix.wav', sync_status: 'synced', cloud_asset_id: 'a2', role: 'mix' }),
    ];
    expect(pickShareAsset(files)?.file_name).toBe('mix.wav');
  });
  it('requires a synced cloud asset', () => {
    expect(pickShareAsset([f({ sync_status: 'pending' })])).toBeNull();
  });
});

describe('Versions return review', () => {
  const owner = { role: 'owner', projectId: 'a', state: 'active' } as const;
  it('requires a current owner row for the displayed project', () => {
    const roster = { ok: true, collaborators: [owner] };
    expect(versionReturnAccess('a', roster)).toBe('owner');
    expect(versionReturnAccess('b', roster)).toBe('unavailable');
    expect(versionReturnAccess('a', { ok: true, collaborators: [{ ...owner, state: 'revoked' }] })).toBe('unavailable');
    expect(versionReturnAccess('a', null)).toBe('unavailable');
    expect(versionReturnAccess('a', { reason: 'stale-session' })).toBe('unavailable');
  });
  it('allows only the contributor queue after a hidden roster', () => {
    expect(versionReturnAccess('a', { reason: 'not-found' })).toBe('contributor');
  });
});

describe('versionParentLabel', () => {
  const v1 = { id: 'owner-v1', label: 'v1', version_type: 'project' };
  const v2 = { id: 'owner-v2', label: 'v2', version_type: 'project' };
  const v3 = { id: 'owner-v3', label: 'v3', parent_version_id: v1.id };
  it('never infers a parent from adjacent rows', () => {
    expect(versionParentLabel(v2, [v2, v1])).toBeNull();
    expect(versionParentLabel({ ...v2, parent_version_id: null }, [v2, v1])).toBeNull();
  });
  it('resolves a unique explicit parent even across independent versions', () => {
    expect(versionParentLabel(v3, [v3, v2, v1])).toBe('v1');
    expect(versionParentLabel(v3, [v3, v2])).toBeNull();
    expect(versionParentLabel(v3, [v1, v1])).toBeNull();
    expect(versionParentLabel(v3, [{ ...v1, version_type: 'bounce' }])).toBeNull();
  });
});

describe('owner version history', () => {
  const local = [{ id: 'local2', cloud_version_id: 'two', label: 'v2' }, { id: 'one', label: 'v1' }];
  const earlier = [{ id: 'two', version_number: 2 }, { id: 'one', version_number: 1 }];
  const accepted = { id: 'three', version_number: 3, parent_version_id: 'one' };
  it('reopens an accepted return once without deriving a parent for V2', () => {
    const history = mergeVersionHistory(local, [accepted, ...earlier]);
    expect(history.map(row => row.label)).toEqual(['v3', 'v2', 'v1']);
    expect(versionParentLabel(history[0], history)).toBe('v1');
    expect(versionParentLabel(history[1], history)).toBeNull();
    expect(mergeVersionHistory(history, [accepted, ...earlier])).toEqual(history);
  });
  it('adds nothing on rejection and never stores a cloud row in local history', () => {
    mergeVersionHistory(local, [accepted, ...earlier]);
    expect(mergeVersionHistory(local, earlier).map(row => row.label)).toEqual(['v2', 'v1']);
    expect(mergeVersionHistory(local, [])).toEqual(local);
    expect(local).toHaveLength(2);
  });
  it('does not infer ancestry from a local id, malformed rows, or duplicate parents', () => {
    for (const rows of [[accepted, {}, null], [accepted, ...earlier, earlier[1]]]) {
      const history = mergeVersionHistory(local, rows);
      expect(versionParentLabel(history[0], history)).toBeNull();
    }
  });
});

it('clears published rows on account changes and ignores stale replies after switching or closing', async () => {
  const pending: ((result: { versions: unknown[] }) => void)[] = [];
  let change!: () => Promise<void>;
  const bridge = {
    project: {
      getCloudFiles: (opts: unknown) => {
        expect(opts).toEqual({ cloudProjectId: 'cloud', historyOnly: true });
        return new Promise(resolve => pending.push(resolve));
      },
    },
    on: (event: string, listener: typeof change) => { expect(event).toBe('auth:account'); change = listener; },
    off: () => {},
  } as unknown as import('./api').WaviAPI;
  let visible: unknown;
  const close = watchPublishedHistory('cloud', bridge, value => { visible = value; });
  const owner = change();
  pending[1]({ versions: ['owner'] });
  await owner;
  expect(visible).toEqual({ projectId: 'cloud', rows: ['owner'] });
  const switched = change();
  expect(visible).toBeNull();
  pending[2]({ versions: [] });
  await switched;
  pending[0]({ versions: ['stale'] });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(visible).toEqual({ projectId: 'cloud', rows: [] });
  const closing = change();
  close();
  pending[3]({ versions: ['late'] });
  await closing;
  expect(visible).toBeNull();
});

describe('Overview checkout audition', () => {
  it.each([
    [true, false, 0, ['load', 'play']],
    [true, true, 3, ['load', 'play']],
    [true, false, 1, ['play']],
    [false, false, 0, ['play']],
  ] as const)('adopted %s, ended %s, position %s', async (adopted, ended, currentTime, expected) => {
    const calls: string[] = [];
    await playOverviewAudio({
      ended, currentTime,
      get src() { return 'wavi-media://asset/project/file?audition=previous'; },
      set src(value) {
        expect(value).toMatch(/^wavi-media:\/\/asset\/project\/file\?audition=[a-f0-9-]{36}$/);
        calls.push('load');
      },
      play: async () => { calls.push('play'); },
    }, adopted);
    expect(calls).toEqual(expected);
  });
});
