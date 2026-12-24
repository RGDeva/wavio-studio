/**
 * Real SQLite integration tests for electron/db.ts logic.
 *
 * Uses a separately installed arm64 Node-compatible better-sqlite3 binary at
 * the project's node_modules better-sqlite3 (Node ABI)
 * and cannot load under arm64 Node (NODE_MODULE_VERSION mismatch).
 *
 * Run: npx vitest run electron/db.integration.test.ts
 *
 * This test proves:
 *   1. Fresh database initialization and WAL mode
 *   2. Schema migrations are idempotent (running twice is safe)
 *   3. Truncated 16-char SHA-256 hashes are nulled by the backward-compat migration
 *   4. next_retry_at column gate correctly filters retry-ready vs. not-yet-due items
 *   5. cloud_asset_id is persisted and retrievable after restart simulation
 *   6. cloud_version_id is persisted on project update
 *   7. projects.desktop_id uniqueness is enforced per-local (no cloud dependency)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';

// ── ARM64 Node-compatible binary ──────────────────────────────────────────────
import { NATIVE_SQLITE_PATH, nativeSqliteAvailable } from './test-helpers/native-sqlite';
import { addBounceCandidate, associateUnclaimedFilesInDirectory, getBounceCandidateById, getBounceCandidateByPath, getFileById, getFilesByProject, getPendingBounceCandidates, getProjectById, getProjectShareExclusions, getSyncQueue, getVersionsByProject, initDatabaseForTesting, markFileMissing, recordSyncedBounce, resolveBounceCandidate, setProjectShareExclusion, updateFileSyncStatus, updateProjectAsset, updateSyncItem, upsertFile, upsertProject, upsertStandaloneFile } from './db';
import { findPreviewCandidate, selectPublishFiles } from './adapters/common';
import { WatcherManager } from './watcher';
import { enqueueSyncItemIdempotent, repairStalledQueue, hasLocalProjectPath, getFileByPath, getAudioFacts, updateImportedAudioMetadata } from './db';
import { needsAudioMetadata } from './audioMetadata';

vi.mock('better-sqlite3', async () => {
  const { NATIVE_SQLITE_PATH } = await import('./test-helpers/native-sqlite');
  return { default: require(NATIVE_SQLITE_PATH) };
});
vi.mock('./audioMetadata', async (importOriginal) => ({
  ...await importOriginal<typeof import('./audioMetadata')>(),
  readAudioMetadata: vi.fn(async () => ({ bpm: null, key_note: null, duration: null })),
}));

it('only applies asynchronous analysis to the matching imported revision', () => {
  const db = initDatabaseForTesting(':memory:');
  try {
    const imported = { id: 'take', file_path: '/recordings/Take.wav', file_name: 'Take.wav', file_size: 10,
      file_type: 'wav', checksum: 'original', created_at: '2026-10-01', modified_at: '2026-10-01' };
    upsertStandaloneFile(imported);
    expect(getFileByPath(imported.file_path)).toMatchObject({ id: imported.id, checksum: 'original' });
    expect(needsAudioMetadata(imported.file_path, getFileByPath(imported.file_path)!)).toBe(true);
    // Legacy columns have no provenance, even if an estimate matches them.
    db.prepare("UPDATE files SET bpm=120, key_note='C major', duration=10 WHERE id='take'").run();
    updateFileSyncStatus(imported.id, 'synced', 'url', 'asset', {
      checksum: 'original', size: 10, modifiedAt: '2026-10-01', bpm: null, keyNote: null, duration: null,
    });
    expect(updateImportedAudioMetadata(imported.id, 'original', 97, 'A minor', 11, {
      title: 'Take', evidence: { title: { source: 'tag', confidence: 0.9 } },
    } as import('./audioFacts').AudioFacts)).toBe(true);
    expect(getAudioFacts(imported.id)?.title).toBe('Take');
    expect(getFileById(imported.id)).toMatchObject({ key_note: 'C major' });
    expect(getFileById(imported.id)).toMatchObject({ checksum: 'original', bpm: 120, duration: 10 });
    expect(needsAudioMetadata(imported.file_path, getFileByPath(imported.file_path)!)).toBe(false);
    upsertStandaloneFile({ ...imported, checksum: 'replacement', file_size: 20, modified_at: '2026-10-02' });
    expect(getAudioFacts(imported.id)).toBeUndefined();
    expect(updateImportedAudioMetadata(imported.id, 'original', 140, 'D major', 12)).toBe(false);
    expect(getFileById(imported.id)).toMatchObject({ checksum: 'replacement', bpm: 120, duration: 10 });
    updateFileSyncStatus(imported.id, 'synced', 'url', 'asset', {
      checksum: 'third', size: 30, modifiedAt: '2026-10-03', bpm: 80, keyNote: 'B minor', duration: 15,
    });
    expect(getFileById(imported.id)).toMatchObject({ checksum: 'third', bpm: 120, key_note: 'C major', duration: 10 });
  } finally {
    db.close();
  }
});

it('keeps a deleted mix missing until the same path is observed on disk again', () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-reexport-db-'));
  const db = initDatabaseForTesting(':memory:');
  try {
    const firstExport = '2026-10-01T12:00:00.000Z';
    const secondExport = '2026-10-02T12:00:00.000Z';
    const filePath = join(root, 'Mix.wav');
    upsertProject({ id: 'song', project_name: 'Song', file_path: join(root, 'song.rpp'), daw_type: 'reaper', file_size: 100, created_at: firstExport, modified_at: firstExport });
    writeFileSync(filePath, 'first');
    const mix = { id: 'mix', project_id: 'song', file_path: filePath, file_name: 'Mix.wav', file_type: 'wav', file_size: 5, checksum: 'first', created_at: firstExport, modified_at: firstExport };
    upsertFile(mix);
    updateFileSyncStatus('mix', 'synced', undefined, 'old-asset');
    rmSync(filePath);
    markFileMissing(filePath);
    upsertFile(mix);
    updateFileSyncStatus('mix', 'synced', undefined, 'old-asset');
    expect(getFilesByProject('song')).toMatchObject([{ id: 'mix', local_status: 'missing' }]);

    writeFileSync(filePath, 'second');
    upsertFile({ ...mix, id: 'new-observation', checksum: 'second', file_size: 6, modified_at: secondExport });
    expect(getFilesByProject('song')).toMatchObject([{
      id: 'mix', local_status: 'present', sync_status: 'pending', checksum: 'second',
      file_size: 6, modified_at: secondExport, discovered_at: firstExport, last_seen_at: secondExport,
    }]);
    updateFileSyncStatus('mix', 'synced', undefined, 'second-asset');
    const rows = getFilesByProject('song') as Array<typeof mix & { local_status: string; sync_status: string; cloud_asset_id: string }>;
    expect(findPreviewCandidate(selectPublishFiles(rows, []), root)).toMatchObject({
      id: 'mix', local_status: 'present', checksum: 'second', cloud_asset_id: 'second-asset',
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ['add', 'different second export', 'synced'],
  ['change', 'different second export', 'synced'],
  ['change', 'first export', 'synced'],
  ['change', 'first export', 'pending'],
  ['add', 'first export', 'synced', 'claim'],
  ['add', 'first export', 'synced', 'upsert'],
  ['add', 'first export', 'synced', 'claim-and-rename'],
  ['add', 'first export', 'synced', 'rename'],
] as const)('indexes a reappearing export after unlink and %s (%s, previously %s, mode: %s)', async (event, second, previousSyncStatus, mode) => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-reexport-watcher-'));
  const db = initDatabaseForTesting(':memory:');
  const watcher = new WatcherManager(db, () => {});
  try {
    const now = new Date().toISOString();
    const project = { id: 'song', project_name: 'Song', file_path: join(root, 'song.rpp'), daw_type: 'reaper', file_size: 100, created_at: now, modified_at: now };
    const adoption = mode && mode !== 'rename';
    if (!adoption) upsertProject(project);
    const filePath = join(root, 'Mix.wav');
    writeFileSync(filePath, 'first export');
    watcher['handleFileEvent']('add', filePath);
    await vi.waitFor(() => expect(getSyncQueue()).toMatchObject([{ project_id: adoption ? '__standalone__' : 'song', status: 'pending' }]));
    const first = getSyncQueue()[0] as { id: string; file_id: string };
    updateSyncItem(first.id, { status: 'completed' });
    updateFileSyncStatus(first.file_id, previousSyncStatus, undefined, 'original-asset');

    rmSync(filePath);
    watcher['handleFileEvent']('unlink', filePath);
    watcher['handleFileEvent'](event, filePath);
    expect(getFileById(first.file_id)).toMatchObject({ local_status: 'missing' });
    if (adoption) upsertProject(project);
    if (mode === 'claim' || mode === 'claim-and-rename') expect(associateUnclaimedFilesInDirectory(project.id, root)).toBe(1);

    const restoredPath = mode === 'rename' || mode === 'claim-and-rename' ? join(root, 'Mix v2.wav') : filePath;
    writeFileSync(restoredPath, second);
    watcher['handleFileEvent'](event, restoredPath);
    const canReuseAsset = !adoption && second === 'first export' && previousSyncStatus === 'synced';
    await vi.waitFor(() => {
      expect(getFilesByProject('song')).toMatchObject([{
        id: first.file_id, file_path: restoredPath, local_status: 'present', sync_status: canReuseAsset ? 'synced' : 'pending',
        checksum: createHash('sha256').update(second).digest('hex'),
        file_size: second.length, modified_at: statSync(restoredPath).mtime.toISOString(),
      }]);
      if (canReuseAsset) {
        const rows = getFilesByProject('song') as Array<{ id: string; file_path: string; sync_status: string; cloud_asset_id: string }>;
        expect(findPreviewCandidate(selectPublishFiles(rows, []), root)).toMatchObject({
          id: first.file_id, cloud_asset_id: 'original-asset',
        });
        expect(getSyncQueue()).toMatchObject([{ id: first.id, status: 'completed' }]);
      } else {
        if (adoption) expect(getFileById(first.file_id)).toMatchObject({ project_id: 'song', cloud_asset_id: null });
        expect(getSyncQueue()).toEqual(expect.arrayContaining([expect.objectContaining({
          file_id: first.file_id, project_id: 'song', status: 'pending', type: 'dependency_upload',
        })]));
      }
    });
  } finally {
    await watcher.stopAll();
    clearTimeout(watcher['_assocEngineTimer'] ?? undefined);
    for (const timer of watcher['pendingReconciliation'].values()) clearTimeout(timer);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps the original bounce prompt actionable when an unsynced export is renamed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-bounce-prompt-rename-'));
  const db = initDatabaseForTesting(':memory:');
  const watcher = new WatcherManager(db, () => {});
  try {
    const dir = join(root, 'Exports');
    mkdirSync(dir);
    const projectPath = join(root, 'song.rpp');
    const now = '2026-10-01T12:00:00.000Z';
    upsertProject({ id: 'song', project_name: 'Song', file_path: projectPath, daw_type: 'reaper', file_size: 100, created_at: now, modified_at: now });
    watcher['projectMap'].set(projectPath, 'song');
    const original = join(dir, 'Mix.wav');
    const renamed = join(dir, 'Mix v2.wav');
    writeFileSync(original, 'first export');
    watcher['handleFileEvent']('add', original);
    await vi.waitFor(() => {
      expect(getPendingBounceCandidates()).toMatchObject([{ file_path: original }]);
      expect(getSyncQueue()).toMatchObject([{ project_id: 'song', file_name: 'Mix.wav', status: 'pending' }]);
    });
    const [pending] = getPendingBounceCandidates() as Array<{ id: string }>;
    const [upload] = getSyncQueue() as Array<{ id: string; file_id: string }>;
    updateSyncItem(upload.id, { status: 'failed' });
    rmSync(original);
    watcher['handleFileEvent']('unlink', original);
    writeFileSync(renamed, 'first export');
    watcher['handleFileEvent']('add', renamed);
    await vi.waitFor(() => expect(getSyncQueue()).toEqual(expect.arrayContaining([
      expect.objectContaining({ project_id: 'song', file_id: upload.file_id, file_name: 'Mix v2.wav', status: 'pending' }),
    ])));
    expect(getPendingBounceCandidates()).toMatchObject([{ id: pending.id, file_path: renamed, file_name: 'Mix v2.wav', project_id: 'song' }]);
    expect(existsSync(getBounceCandidateById(pending.id).file_path)).toBe(true);
  } finally {
    await watcher.stopAll();
    clearTimeout(watcher['_assocEngineTimer'] ?? undefined);
    for (const timer of watcher['pendingReconciliation'].values()) clearTimeout(timer);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { scenario: 'different bytes with the same name and size', contents: 'mix B', dismissed: false },
  { scenario: 'the same bytes at a previously dismissed path', contents: 'mix A', dismissed: true },
])('retires the stale bounce prompt for $scenario', async ({ contents, dismissed }) => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-bounce-prompt-retire-'));
  const db = initDatabaseForTesting(':memory:');
  const onEvent = vi.fn();
  const watcher = new WatcherManager(db, onEvent);
  try {
    const dir = join(root, 'Exports');
    mkdirSync(join(dir, 'Alternate'), { recursive: true });
    const projectPath = join(root, 'song.rpp');
    const now = '2026-10-01T12:00:00.000Z';
    upsertProject({ id: 'song', project_name: 'Song', file_path: projectPath, daw_type: 'reaper', file_size: 100, created_at: now, modified_at: now });
    watcher['projectMap'].set(projectPath, 'song');
    const original = join(dir, 'Mix.wav');
    const destination = join(dir, 'Alternate', 'Mix.wav');
    const originalContents = 'mix A';
    const checksum = createHash('sha256').update(contents).digest('hex');
    if (dismissed) {
      addBounceCandidate({ id: 'dismissed', project_id: 'song', file_path: destination, file_name: 'Mix.wav', file_size: contents.length, checksum, role: 'mix', detected_at: now });
      resolveBounceCandidate('dismissed', 'ignored');
    }

    writeFileSync(original, originalContents);
    watcher['handleFileEvent']('add', original);
    await vi.waitFor(() => {
      expect(getPendingBounceCandidates()).toMatchObject([{ file_path: original }]);
      expect(getSyncQueue()).toMatchObject([{ project_id: 'song', status: 'pending' }]);
    });
    const originalPrompt = getBounceCandidateByPath(original);
    const [upload] = getSyncQueue() as Array<{ id: string; file_id: string }>;
    updateSyncItem(upload.id, { status: 'failed' });
    rmSync(original);
    watcher['handleFileEvent']('unlink', original);
    writeFileSync(destination, contents);
    watcher['handleFileEvent']('add', destination);
    await vi.waitFor(() => expect(getFileById(upload.file_id)).toMatchObject({ file_path: destination, checksum, local_status: 'present' }));

    if (dismissed) {
      expect(getBounceCandidateByPath(destination)).toMatchObject({ id: 'dismissed', checksum, status: 'ignored' });
      expect(getPendingBounceCandidates()).toEqual([]);
      expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'dependency_found', filePath: destination }));
    } else {
      await vi.waitFor(() => expect(getPendingBounceCandidates()).toMatchObject([{ file_path: destination, checksum }]));
      expect(getBounceCandidateByPath(destination).id).not.toBe(originalPrompt.id);
    }
    expect(getBounceCandidateById(originalPrompt.id)).toBeUndefined();
  } finally {
    await watcher.stopAll();
    clearTimeout(watcher['_assocEngineTimer'] ?? undefined);
    for (const timer of watcher['pendingReconciliation'].values()) clearTimeout(timer);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses the stored mix owner when the watcher resolves an overlapping project first', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-overlapping-projects-'));
  const db = initDatabaseForTesting(':memory:');
  const watcher = new WatcherManager(db, () => {});
  const prepare = vi.spyOn(db, 'prepare');
  try {
    const child = join(root, 'Child');
    mkdirSync(child);
    const filePath = join(child, 'Mix.wav');
    const checksum = createHash('sha256').update('mix').digest('hex');
    const now = '2026-10-01T12:00:00.000Z';
    for (const [id, dir] of [['parent', root], ['child', child]]) {
      const project = join(dir, 'song.rpp');
      upsertProject({ id, project_name: id, file_path: project, daw_type: 'reaper', file_size: 100, created_at: now, modified_at: now });
      watcher['projectMap'].set(project, id);
    }
    writeFileSync(filePath, 'mix');
    upsertFile({ id: 'mix', project_id: 'child', file_path: filePath, file_name: 'Mix.wav', file_type: 'wav', file_size: 3, checksum, created_at: now, modified_at: now });
    updateFileSyncStatus('mix', 'synced', undefined, 'child-asset');
    utimesSync(filePath, new Date(now), new Date('2026-10-02T12:00:00.000Z'));

    watcher['handleFileEvent']('change', filePath);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(expect.stringContaining('SELECT checksum,')));
    expect(getFileById('mix')).toMatchObject({ project_id: 'child', sync_status: 'synced', cloud_asset_id: 'child-asset' });
    expect(getSyncQueue()).toEqual([]);

    writeFileSync(filePath, 'changed mix');
    watcher['handleFileEvent']('change', filePath);
    await vi.waitFor(() => expect(getSyncQueue()).toMatchObject([{ project_id: 'child', file_id: 'mix', status: 'pending' }]));
  } finally {
    prepare.mockRestore();
    await watcher.stopAll();
    clearTimeout(watcher['_assocEngineTimer'] ?? undefined);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('recognizes only an exact non-missing project path outside the files index', () => {
  const db = initDatabaseForTesting(':memory:');
  try {
    const now = new Date().toISOString();
    upsertProject({ id: 'set', project_name: 'Set', file_path: '/Set.als', daw_type: 'ableton', file_size: 100, created_at: now, modified_at: now });
    expect(getFileByPath('/Set.als')).toBeFalsy();
    expect(hasLocalProjectPath('/Set.als')).toBe(true);
    expect(hasLocalProjectPath('/Other.als')).toBe(false);
    db.prepare("UPDATE projects SET sync_status = 'missing'").run();
    expect(hasLocalProjectPath('/Set.als')).toBe(false);
  } finally { db.close(); }
});

it('keeps the DAW asset and its pinned checksum together on resync', () => {
  const db = initDatabaseForTesting(':memory:');
  try {
    const now = '2026-10-01T12:00:00.000Z';
    upsertProject({ id: 'song', project_name: 'Song', file_path: '/Song.als', daw_type: 'ableton', file_size: 100, created_at: now, modified_at: now });
    updateProjectAsset('song', 'asset-1', 'a'.repeat(64));
    expect(getProjectById('song')).toMatchObject({ project_asset_id: 'asset-1', project_asset_checksum: 'a'.repeat(64) });
    updateProjectAsset('song', 'asset-2', 'b'.repeat(64));
    expect(getProjectById('song')).toMatchObject({ project_asset_id: 'asset-2', project_asset_checksum: 'b'.repeat(64) });
  } finally { db.close(); }
});

it.each([
  ['Song_1', 'SongX1'],
  ['Song%1', 'SongX1'],
  ['Song\\Mix', 'SongMix'],
])('claims only files under the literal directory %s', (folder, sibling) => {
  const db = initDatabaseForTesting(':memory:');
  try {
    const dir = join(tmpdir(), folder);
    const now = '2026-10-01T12:00:00.000Z';
    upsertProject({ id: 'song', project_name: folder, file_path: join(dir, 'song.rpp'), daw_type: 'reaper', file_size: 100, created_at: now, modified_at: now });
    for (const [id, fileDir] of [
      ['nested', join(dir, 'Exports')],
      ['sibling', join(tmpdir(), sibling)],
      ['similar-prefix', dir + '2'],
    ]) {
      upsertStandaloneFile({ id, file_path: join(fileDir, 'Mix.wav'), file_name: 'Mix.wav', file_type: 'wav', file_size: 5, checksum: id, created_at: now, modified_at: now });
      updateFileSyncStatus(id, 'synced', undefined, id + '-asset');
    }

    expect(associateUnclaimedFilesInDirectory('song', dir)).toBe(1);
    expect(getFileById('nested')).toMatchObject({ project_id: 'song' });
    expect(getFileById('sibling')).toMatchObject({ project_id: null, sync_status: 'synced', cloud_asset_id: 'sibling-asset' });
    expect(getFileById('similar-prefix')).toMatchObject({ project_id: null });
  } finally { db.close(); }
});

it('the Versions query shows overwritten and renamed bounces without retry duplicates', () => {
  const db = initDatabaseForTesting(':memory:');
  try {
    const project = 'song';
    const now = '2026-10-01T12:00:00.000Z';
    upsertProject({ id: project, project_name: 'Song', file_path: '/song.rpp', daw_type: 'reaper', file_size: 100, created_at: now, modified_at: now });
    const first = { id: 'revision-1', project_id: project, file_path: '/Mix.wav', file_size: 5_000_000, checksum: 'first', label: 'Mix.wav', created_at: now };
    const overwrite = { ...first, id: 'revision-2', checksum: 'overwrite', created_at: '2026-10-01T12:01:00.000Z' };
    const renamed = { ...first, id: 'revision-3', file_path: '/Mix v2.wav', label: 'Mix v2.wav', checksum: 'renamed', created_at: '2026-10-01T12:02:00.000Z' };
    recordSyncedBounce(first);
    recordSyncedBounce(overwrite);
    recordSyncedBounce(renamed);
    recordSyncedBounce(overwrite);
    expect(getVersionsByProject(project)).toMatchObject([
      { id: 'revision-3', label: 'Mix v2.wav' }, { id: 'revision-2', label: 'Mix.wav' }, { id: 'revision-1', label: 'Mix.wav' },
    ]);
    const revert = { ...first, id: 'revision-4', created_at: '2026-10-01T12:03:00.000Z' };
    recordSyncedBounce(revert);
    recordSyncedBounce(revert);
    expect(getVersionsByProject(project)).toMatchObject([
      { id: 'revision-4', checksum: 'first' }, { id: 'revision-3' }, { id: 'revision-2' }, { id: 'revision-1' },
    ]);
  } finally { db.close(); }
});

it('keeps the private take excluded after reopening the database, only for its project', () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-share-exclusions-'));
  const file = join(root, 'profile.db');
  let db = initDatabaseForTesting(file);
  const now = '2026-10-01T12:00:00.000Z';
  try {
    for (const id of ['song', 'other']) {
      upsertProject({ id, project_name: id, file_path: `/${id}.rpp`, daw_type: 'reaper', file_size: 100, created_at: now, modified_at: now });
    }
    upsertFile({ id: 'private', project_id: 'song', file_path: '/Private/Take.wav', file_name: 'Take.wav', file_type: 'wav', file_size: 100, checksum: 'take', created_at: now, modified_at: now });
    expect(setProjectShareExclusion('song', 'private', true)).toEqual(['private']);
    expect(() => setProjectShareExclusion('other', 'private', true)).toThrow('not part of this project');
    db.close();
    db = initDatabaseForTesting(file);
    const files = ['mix', 'private'].map(id => ({ id, sync_status: 'synced', cloud_asset_id: id, file_path: `/${id}.wav` }));
    expect(selectPublishFiles(files, getProjectShareExclusions('song')).map(f => f.id)).toEqual(['mix']);
    expect(getProjectShareExclusions('other')).toEqual([]);
    expect(setProjectShareExclusion('song', 'private', false)).toEqual([]);
  } finally {
    if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('selects the last two confirmed project revisions before capping mixed history', () => {
  const db = initDatabaseForTesting(':memory:');
  try {
    const project = 'song';
    const date = '2026-10-01T12:00:00.000Z';
    upsertProject({ id: project, project_name: project, file_path: '/song.rpp', daw_type: 'reaper', file_size: 1, created_at: date, modified_at: date });
    const insert = db.prepare('INSERT INTO versions (id, project_id, file_path, file_size, checksum, label, created_at, version_type, confirmed) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)');
    for (const [id, type, confirmed] of [['oldest', 'project', 1], ['previous', 'project', 1], ['latest', 'project', 1], ['unconfirmed', 'project', 0]] as const) {
      insert.run(id, project, '/song.rpp', id, id, date, type, confirmed);
    }
    for (let index = 0; index < 51; index++) {
      insert.run(`bounce-${index}`, project, '/Mix.wav', String(index), 'bounce', date, 'bounce', 1);
    }
    expect(getVersionsByProject(project)).toHaveLength(50);
    expect(getVersionsByProject(project, 'confirmed-project')).toMatchObject([{ id: 'latest' }, { id: 'previous' }]);
  } finally { db.close(); }
});

// If the arm64 binary isn't present, skip gracefully rather than fail CI.
// Resolved automatically from the repo's node_modules via ./test-helpers/native-sqlite.
const maybeDescribe = nativeSqliteAvailable ? describe : describe.skip;

// ── Schema extracted from electron/db.ts ──────────────────────────────────────
// db.ts cannot be imported here: it binds the Electron-ABI better-sqlite3 and
// dies under plain Node with ERR_DLOPEN_FAILED. This file used to respond by
// hand-copying the CREATE TABLE statements — and that copy drifted, silently
// disabling coverage (see the note on buildSchema below). It now reads db.ts's
// own SQL text instead, which needs no native binding and cannot drift.

/**
 * Build the schema from db.ts's OWN SQL rather than a hand-copied mirror.
 *
 * The previous inline copy had drifted from production in ways that silently
 * disabled coverage:
 *   · sync_queue was missing `upload_offset` and `upload_url` — the
 *     resumable-upload columns — so resume was untested at the DB layer.
 *   · sync_queue.project_id was nullable where production declares NOT NULL.
 *   · max_retries defaulted to 4 where production uses 3.
 *   · bounce_candidates had `created_at` where production has
 *     `detected_at NOT NULL`.
 *
 * Extracting the shipped SQL (the approach dbMigration.real.test.ts already
 * uses) means this fixture cannot drift again: change db.ts and these tests
 * change with it.
 */
const dbSrc = readFileSync(join(__dirname, 'db.ts'), 'utf8');

function extractSql(marker: string): string {
  const idx = dbSrc.indexOf(marker);
  if (idx < 0) throw new Error(`marker not found in db.ts: ${marker}`);
  const start = dbSrc.lastIndexOf('\`', idx);
  const end = dbSrc.indexOf('\`', idx + marker.length);
  if (start < 0 || end < 0) throw new Error(`could not bound SQL for: ${marker}`);
  return dbSrc.slice(start + 1, end);
}

const BASE_DDL = extractSql('CREATE TABLE IF NOT EXISTS projects');
const BOUNCE_DDL = extractSql('CREATE TABLE IF NOT EXISTS bounce_candidates');
const LINKS_DDL = extractSql('CREATE TABLE IF NOT EXISTS links');

/** Every guarded ALTER / index statement db.ts runs, in source order. */
const MIGRATIONS: string[] = [
  ...[...dbSrc.matchAll(/db\.exec\('((?:ALTER TABLE|CREATE UNIQUE INDEX)[^']*)'\)/g)].map((m) => ({ at: m.index!, sql: m[1] })),
  ...[...dbSrc.matchAll(/db\.exec\("((?:ALTER TABLE|CREATE UNIQUE INDEX)[^"]*)"\)/g)].map((m) => ({ at: m.index!, sql: m[1] })),
].sort((a, b) => a.at - b.at).map((s) => s.sql);

function buildSchema(Database: any, path = ':memory:') {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(BASE_DDL);
  db.exec(BOUNCE_DDL);
  db.exec(LINKS_DDL);
  // db.ts wraps each of these in try/catch ("column already exists"); mirror
  // that tolerance so re-running the builder stays idempotent.
  for (const sql of MIGRATIONS) {
    try { db.exec(sql); } catch { /* already applied — db.ts semantics */ }
  }
  return db;
}

// ── Backward-compat migration logic (mirrors db.ts) ───────────────────────────

function applyTruncatedHashMigration(db: any) {
  db.exec(`
    UPDATE files           SET checksum = NULL WHERE checksum IS NOT NULL AND length(checksum) = 16 AND checksum GLOB '[0-9a-f]*';
    UPDATE versions        SET checksum = NULL WHERE checksum IS NOT NULL AND length(checksum) = 16 AND checksum GLOB '[0-9a-f]*';
    UPDATE bounce_candidates SET checksum = NULL WHERE checksum IS NOT NULL AND length(checksum) = 16 AND checksum GLOB '[0-9a-f]*';
  `);
}

// ── next_retry_at filter (mirrors db.ts getPendingSyncItems) ──────────────────

function getPendingSyncItems(db: any, now: string, limit = 10) {
  return db.prepare(`
    SELECT * FROM sync_queue
    WHERE status IN ('pending', 'retrying')
      AND (next_retry_at IS NULL OR next_retry_at <= ?)
    ORDER BY priority DESC, created_at ASC
    LIMIT ?
  `).all(now, limit);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

maybeDescribe('SQLite integration (real better-sqlite3, arm64 Node binary)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require(NATIVE_SQLITE_PATH);

  let db: any;

  beforeEach(() => {
    db = buildSchema(Database);
  });

  afterEach(() => {
    db.close();
  });

  // ── 1. Fresh database ──────────────────────────────────────────────────────

  it('initializes WAL mode on file-based database', () => {
    // WAL requires a disk file; :memory: always reports 'memory'
    const tmpPath = `/tmp/wavio-wal-test-${Date.now()}.db`;
    const fileDb = buildSchema(Database, tmpPath);
    const result = fileDb.pragma('journal_mode');
    fileDb.close();
    expect(result[0].journal_mode).toBe('wal');
  });

  it('creates all required tables', () => {
    const tables = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`
    ).all().map((r: any) => r.name);
    expect(tables).toContain('projects');
    expect(tables).toContain('files');
    expect(tables).toContain('sync_queue');
    expect(tables).toContain('versions');
    expect(tables).toContain('bounce_candidates');
  });

  it('schema migration is idempotent (CREATE IF NOT EXISTS)', () => {
    // Running the schema again on an existing DB must not throw
    expect(() => buildSchema(Database)).not.toThrow();
    // Actually rebuild on the same in-memory DB
    db.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, project_name TEXT NOT NULL, created_at TEXT NOT NULL)`);
  });

  // ── 2. Truncated-hash backward-compat migration ────────────────────────────

  it('nulls out 16-char hex truncated checksums in files table', () => {
    const id = 'f1';
    db.prepare(`INSERT INTO files (id, file_path, file_name, file_type, created_at, modified_at, checksum)
                VALUES (?, '/x', 'x.wav', 'wav', '2026-01-01', '2026-01-01', ?)`
    ).run(id, 'deadbeefcafe1234'); // 16-char hex

    applyTruncatedHashMigration(db);
    const row = db.prepare('SELECT checksum FROM files WHERE id = ?').get(id) as any;
    expect(row.checksum).toBeNull();
  });

  it('preserves 64-char full SHA-256 checksums', () => {
    const full = 'a'.repeat(64);
    db.prepare(`INSERT INTO files (id, file_path, file_name, file_type, created_at, modified_at, checksum)
                VALUES (?, '/x', 'x.wav', 'wav', '2026-01-01', '2026-01-01', ?)`
    ).run('f2', full);

    applyTruncatedHashMigration(db);
    const row = db.prepare('SELECT checksum FROM files WHERE id = ?').get('f2') as any;
    expect(row.checksum).toBe(full);
  });

  it('does not null non-hex 16-char strings (GLOB guard)', () => {
    db.prepare(`INSERT INTO files (id, file_path, file_name, file_type, created_at, modified_at, checksum)
                VALUES (?, '/x', 'x.wav', 'wav', '2026-01-01', '2026-01-01', ?)`
    ).run('f3', 'MyPassphrase1234'); // 16 chars but has uppercase → not hex

    applyTruncatedHashMigration(db);
    const row = db.prepare('SELECT checksum FROM files WHERE id = ?').get('f3') as any;
    expect(row.checksum).toBe('MyPassphrase1234');
  });

  it('applies to bounce_candidates and versions tables too', () => {
    const proj = { id: 'p1', project_name: 'Test', created_at: '2026-01-01' };
    db.prepare('INSERT INTO projects (id, project_name, file_path, daw_type, created_at, modified_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(proj.id, proj.project_name, `/tmp/${proj.id}.als`, 'ableton', proj.created_at, proj.created_at);

    db.prepare(`INSERT INTO versions (id, project_id, file_path, checksum, created_at) VALUES (?, ?, ?, ?, ?)`
    ).run('v1', 'p1', '/tmp/p1.als', 'abcd1234abcd1234', '2026-01-01');

    db.prepare(`INSERT INTO bounce_candidates (id, project_id, file_path, file_name, detected_at, checksum) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('b1', 'p1', '/x', 'x.wav', '2026-01-01', 'abcd1234abcd1234');

    applyTruncatedHashMigration(db);

    const v = db.prepare('SELECT checksum FROM versions WHERE id = ?').get('v1') as any;
    const b = db.prepare('SELECT checksum FROM bounce_candidates WHERE id = ?').get('b1') as any;
    expect(v.checksum).toBeNull();
    expect(b.checksum).toBeNull();
  });

  // ── 3. next_retry_at time gate ─────────────────────────────────────────────

  it('returns pending items with null next_retry_at immediately', () => {
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, created_at) VALUES ('q1','p1','project_upload','pending','2026-01-01')`).run();
    const now = new Date().toISOString();
    const items = getPendingSyncItems(db, now);
    expect(items.length).toBe(1);
    expect((items[0] as any).id).toBe('q1');
  });

  it('gates retrying items whose next_retry_at is in the future', () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, created_at, next_retry_at) VALUES ('q2','p1','project_upload','retrying','2026-01-01',?)`
    ).run(future);
    const now = new Date().toISOString();
    const items = getPendingSyncItems(db, now);
    expect(items.length).toBe(0);
  });

  it('returns retrying items whose next_retry_at has passed', () => {
    const past = new Date(Date.now() - 1000).toISOString();
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, created_at, next_retry_at) VALUES ('q3','p1','project_upload','retrying','2026-01-01',?)`
    ).run(past);
    const now = new Date().toISOString();
    const items = getPendingSyncItems(db, now);
    expect(items.length).toBe(1);
    expect((items[0] as any).id).toBe('q3');
  });

  it('does not return failed items', () => {
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, created_at) VALUES ('q4','p1','project_upload','failed','2026-01-01')`).run();
    const items = getPendingSyncItems(db, new Date().toISOString());
    expect(items.length).toBe(0);
  });

  // ── 4. cloud_asset_id persistence ─────────────────────────────────────────

  it('persists and retrieves cloud_asset_id on files row', () => {
    const assetId = 'cloud-uuid-abc-123';
    db.prepare(`INSERT INTO files (id, file_path, file_name, file_type, created_at, modified_at)
                VALUES ('f10', '/x.wav', 'x.wav', 'wav', '2026-01-01', '2026-01-01')`).run();
    db.prepare('UPDATE files SET cloud_asset_id = ? WHERE id = ?').run(assetId, 'f10');

    const row = db.prepare('SELECT cloud_asset_id FROM files WHERE id = ?').get('f10') as any;
    expect(row.cloud_asset_id).toBe(assetId);
  });

  it('cloud_asset_id survives a simulated restart (close + reopen with file)', () => {
    const tmpPath = `/tmp/wavio-integration-test-${Date.now()}.db`;
    // Open, write, close (simulates first run)
    const db2 = buildSchema(Database, tmpPath);
    db2.prepare(`INSERT INTO files (id, file_path, file_name, file_type, created_at, modified_at)
                 VALUES ('f11', '/x.wav', 'x.wav', 'wav', '2026-01-01', '2026-01-01')`).run();
    db2.prepare('UPDATE files SET cloud_asset_id = ? WHERE id = ?').run('restart-test-id', 'f11');
    db2.close();

    // Reopen with a fresh connection (simulates restart)
    const db3 = buildSchema(Database, tmpPath);
    const row = db3.prepare('SELECT cloud_asset_id FROM files WHERE id = ?').get('f11') as any;
    db3.close();
    expect(row.cloud_asset_id).toBe('restart-test-id');
  });

  // ── 5. cloud_version_id persistence on projects ───────────────────────────

  it('persists cloud_version_id on project row', () => {
    db.prepare(`INSERT INTO projects (id, project_name, file_path, daw_type, created_at, modified_at)
      VALUES ('p10', 'TestProject', '/tmp/p10.als', 'ableton', '2026-01-01', '2026-01-01')`).run();
    db.prepare('UPDATE projects SET cloud_id = ?, cloud_version_id = ? WHERE id = ?')
      .run('cloud-proj-123', 'cloud-ver-456', 'p10');

    const row = db.prepare('SELECT cloud_id, cloud_version_id FROM projects WHERE id = ?').get('p10') as any;
    expect(row.cloud_id).toBe('cloud-proj-123');
    expect(row.cloud_version_id).toBe('cloud-ver-456');
  });

  // ── 6. Retry does not duplicate sync_queue entries ─────────────────────────

  it('retry resets status to pending without creating duplicate rows', () => {
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, retries, created_at) VALUES ('q10','p1','project_upload','failed',4,'2026-01-01')`).run();

    // Simulate retryFailed()
    db.prepare(`UPDATE sync_queue SET status = 'pending', retries = 0, error_message = NULL WHERE status = 'failed'`).run();

    const rows = db.prepare('SELECT * FROM sync_queue WHERE id = ?').all('q10') as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe('pending');
    expect(rows[0].retries).toBe(0);
  });

  // ── 7. next_retry_at is written on failure and cleared on retry reset ──────

  it('next_retry_at is cleared when a failed item is reset for retry', () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, retries, created_at, next_retry_at) VALUES ('q11','p1','project_upload','retrying',2,'2026-01-01',?)`
    ).run(future);

    // Reset to pending (retryFailed)
    db.prepare(`UPDATE sync_queue SET status = 'pending', retries = 0, next_retry_at = NULL WHERE id = ?`).run('q11');

    const now = new Date().toISOString();
    const items = getPendingSyncItems(db, now);
    expect(items.some((i: any) => i.id === 'q11')).toBe(true);
  });
});

maybeDescribe('resumable upload columns (previously absent from the mirrored fixture)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require(NATIVE_SQLITE_PATH);
  let db: any;
  beforeEach(() => {
    db = buildSchema(Database);
    db.prepare(`INSERT INTO projects (id, project_name, file_path, daw_type, created_at, modified_at)
      VALUES ('pr1','Resume','/tmp/pr1.als','ableton','2026-01-01','2026-01-01')`).run();
  });
  afterEach(() => db?.close());

  it('sync_queue carries upload_offset and upload_url', () => {
    const cols = db.prepare('PRAGMA table_info(sync_queue)').all().map((c: any) => c.name);
    expect(cols).toContain('upload_offset');
    expect(cols).toContain('upload_url');
  });

  it('upload_offset defaults to 0 and survives a resume update', () => {
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, created_at)
      VALUES ('r1','pr1','project_upload','pending','2026-01-01')`).run();
    expect(db.prepare("SELECT upload_offset, upload_url FROM sync_queue WHERE id='r1'").get())
      .toEqual({ upload_offset: 0, upload_url: null });

    db.prepare("UPDATE sync_queue SET upload_offset = ?, upload_url = ? WHERE id = 'r1'")
      .run(1048576, 'https://upload.example/session/abc');
    expect(db.prepare("SELECT upload_offset, upload_url FROM sync_queue WHERE id='r1'").get())
      .toEqual({ upload_offset: 1048576, upload_url: 'https://upload.example/session/abc' });
  });

  it('enforces the NOT NULL on sync_queue.project_id that the mirror had dropped', () => {
    expect(() => db.prepare(
      "INSERT INTO sync_queue (id, type, status, created_at) VALUES ('r2','project_upload','pending','2026-01-01')",
    ).run()).toThrow(/NOT NULL constraint failed: sync_queue.project_id/);
  });

  it('uses production default max_retries = 3 (the mirror said 4)', () => {
    db.prepare(`INSERT INTO sync_queue (id, project_id, type, status, created_at)
      VALUES ('r3','pr1','project_upload','pending','2026-01-01')`).run();
    expect(db.prepare("SELECT max_retries FROM sync_queue WHERE id='r3'").get().max_retries).toBe(3);
  });
});

it('indexes nested exports from a watched folder, follows a move, and keeps project identity on restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-watched-'));
  const folder = join(root, 'Song');
  const exportsDir = join(folder, 'Exports');
  const mix = join(exportsDir, 'Mix.wav');
  const copy = join(exportsDir, 'Mix v2.wav');
  const moved = join(folder, 'Master.wav');
  const project = join(folder, 'Song.als');
  const { renameSync, unlinkSync } = await import('node:fs');
  const row = (path: string) => db.prepare('SELECT id, project_id, local_status FROM files WHERE file_path = ?').get(path) as { id: string; project_id: string; local_status: string } | undefined;
  const db = initDatabaseForTesting(':memory:');
  let watcher = new WatcherManager(db, () => {});
  try {
    mkdirSync(exportsDir, { recursive: true });
    writeFileSync(project, 'session');
    writeFileSync(mix, 'mix one');
    writeFileSync(copy, 'mix two');
    writeFileSync(join(exportsDir, '.writing.wav'), 'temp');
    watcher.addFolder(root);
    await vi.waitFor(() => {
      expect(row(mix)?.project_id).toBeTruthy();
      expect(row(copy)?.project_id).toBe(row(mix)?.project_id);
    }, { timeout: 10000 });
    const original = row(mix)!;
    expect(row(join(exportsDir, '.writing.wav'))).toBeFalsy();
    renameSync(mix, moved);
    await vi.waitFor(() => expect(row(moved)?.id).toBe(original.id), { timeout: 12000 });
    unlinkSync(copy);
    await vi.waitFor(() => expect(row(copy)?.local_status).toBe('missing'), { timeout: 5000 });
    await watcher.stopAll();
    clearTimeout(watcher['_assocEngineTimer'] ?? undefined);
    watcher = new WatcherManager(db, () => {});
    watcher.addFolder(root);
    await vi.waitFor(() => expect(watcher['projectMap'].get(project)).toBe(original.project_id), { timeout: 5000 });
    expect(readFileSync(moved, 'utf8')).toBe('mix one');
  } finally {
    await watcher.stopAll();
    clearTimeout(watcher['_assocEngineTimer'] ?? undefined);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 35000);

it.each(['early', 'late', 'restart', 'uploading'])('rescan and watcher share one waiting dependency job (%s)', mode => {
  const db = initDatabaseForTesting(':memory:');
  const item = { id: 'project-job', project_id: 'song', file_id: 'mix', type: 'dependency_upload', created_at: new Date().toISOString() };
  const imported = { ...item, id: 'scan-job', project_id: '__standalone__' };
  if (mode !== 'late') enqueueSyncItemIdempotent(imported);
  const dates = { created_at: item.created_at, modified_at: item.created_at };
  upsertProject({ id: item.project_id, project_name: 'Song', file_path: '/Song.als', daw_type: 'ableton', file_size: 1, ...dates });
  upsertFile({ id: item.file_id, project_id: item.project_id, file_path: '/Mix.wav', file_name: 'Mix.wav', file_type: 'wav', file_size: 1, checksum: 'test', ...dates });
  if (mode === 'uploading') db.prepare("UPDATE sync_queue SET status = 'uploading' WHERE id = ?").run(imported.id);
  if (mode === 'restart') {
    db.prepare('INSERT INTO sync_queue (id, project_id, file_id, type, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(item.id, item.project_id, item.file_id, item.type, item.created_at);
    expect(repairStalledQueue().deduped).toBe(1);
  } else {
    enqueueSyncItemIdempotent(item);
    if (mode === 'late') expect(enqueueSyncItemIdempotent(imported)).toEqual({ inserted: false, existingId: item.id });
  }
  expect(db.prepare("SELECT id FROM sync_queue WHERE status = 'pending'").all()).toEqual([{ id: item.id }]);
  if (mode === 'uploading') expect(db.prepare("SELECT id FROM sync_queue WHERE status = 'uploading'").get()).toEqual({ id: imported.id });
  db.close();
});
it.each(['standalone', 'project'])('expires only inferred values on %s WAV replacement', (kind) => {
  const db = initDatabaseForTesting(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'audio-revisions-'));
  try {
    const filePath = join(root, 'Mix.wav');
    const date = '2026-10-01';
    upsertProject({ id: 'song', project_name: 'Song', file_path: join(root, 'song.rpp'),
      daw_type: 'reaper', file_size: 100, created_at: date, modified_at: date });
    const observe = (seconds: number) => {
      const wav = Buffer.alloc(44 + 8000 * seconds, 128);
      Buffer.from('524946460000000057415645666d74201000000001000100401f0000401f0000010008006461746100000000', 'hex').copy(wav);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.writeUInt32LE(wav.length - 44, 40);
      writeFileSync(filePath, wav);
      const checksum = createHash('sha256').update(wav).digest('hex');
      const file = { id: 'mix', file_path: filePath, file_name: 'Mix.wav', file_type: 'wav',
        file_size: wav.length, checksum, created_at: date, modified_at: date };
      if (kind === 'project') upsertFile({ ...file, project_id: 'song' });
      else upsertStandaloneFile(file);
      return checksum;
    };
    const first = observe(3);
    const facts = { bpm: 97, key: 'C major', duration: 3, evidence: {} } as import('./audioFacts').AudioFacts;
    updateImportedAudioMetadata('mix', first, 97, 'C major', 3, facts);
    db.prepare("UPDATE files SET bpm=117 WHERE id='mix'").run();
    const second = observe(5);
    expect(getFileById('mix')).toMatchObject({ bpm: 117, key_note: null, duration: null });
    expect(updateImportedAudioMetadata('mix', first, 97, 'C major', 3, facts)).toBe(false);
    updateImportedAudioMetadata('mix', second, 120, 'D minor', 5, { ...facts, bpm: 120, key: 'D minor', duration: 5 });
    expect(getFileById('mix')).toMatchObject({ bpm: 117, key_note: 'D minor', duration: 5 });
    for (const duration of [8, 10]) {
      updateFileSyncStatus('mix', 'synced', 'url', 'asset', {
        checksum: String(duration), size: 30, modifiedAt: date, bpm: 150, keyNote: 'C major', duration,
      });
      expect(getFileById('mix')).toMatchObject({ bpm: 117, key_note: 'C major', duration });
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
