import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { SyncAgent } from './syncAgent';
import * as db from './db';
import { pendingImportedAudio, readAudioMetadata } from './audioMetadata';

vi.mock('./config', () => ({ API_BASE: 'https://api.test/api' }));
vi.mock('./audioMetadata', async (importOriginal) => ({
  ...await importOriginal<typeof import('./audioMetadata')>(),
  pendingImportedAudio: vi.fn(),
  readAudioMetadata: vi.fn(async () => ({ bpm: 120, key_note: 'C', duration: 30 })),
}));
vi.mock('./db', () => ({
  getFileById: vi.fn(), getFilesByProject: vi.fn(() => []), getProjectById: vi.fn(),
  updateProjectSyncStatus: vi.fn(), updateFileSyncStatus: vi.fn(), updateSyncItem: vi.fn(), logActivity: vi.fn(),
  recordSyncedBounce: vi.fn(),
}));
vi.mock('./watcher', () => ({
  fileChecksum: async (file: string) => {
    const { readFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  },
}));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('waits for the matching import analysis before registering a standalone asset', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-sync-metadata-'));
  const filePath = join(root, 'take.wav');
  const contents = 'fresh import';
  const checksum = createHash('sha256').update(contents).digest('hex');
  let entered!: () => void;
  let finish!: (metadata: Awaited<ReturnType<typeof readAudioMetadata>>) => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const metadata = new Promise<Awaited<ReturnType<typeof readAudioMetadata>>>(resolve => { finish = resolve; });
  const register = vi.fn();
  const fetchStub = vi.fn(async (url: string, opts: RequestInit) => {
    if (url.endsWith('/storage/presign')) return Response.json({ storageKey: 'owner/take', deduplicated: true });
    register(JSON.parse(opts.body as string));
    return Response.json({ assetId: 'asset' });
  });
  vi.stubGlobal('fetch', fetchStub);
  vi.mocked(pendingImportedAudio).mockImplementationOnce(() => { entered(); return metadata; });
  try {
    writeFileSync(filePath, contents);
    vi.mocked(db.getFileById).mockReturnValue({ id: 'take', file_path: filePath, file_name: 'take.wav', checksum });
    const agent = new SyncAgent({} as never, () => {});
    agent.setAuthToken('test-token');
    const syncing = agent['syncFile']({ id: 'queue', file_id: 'take', project_id: '__standalone__' }, new AbortController().signal);
    await waiting;
    expect(pendingImportedAudio).toHaveBeenCalledWith(filePath, checksum);
    expect(fetchStub).not.toHaveBeenCalled();
    finish({ bpm: 123, key_note: 'A minor', duration: 28 });
    await syncing;
    expect(readAudioMetadata).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ bpm: 123, keyNote: 'A minor', duration: 28 }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not move the publish parent back when the older bounce registers last', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-bounce-order-'));
  let started!: () => void;
  const olderRegistering = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const finishOlder = new Promise<void>(resolve => { finish = resolve; });
  let version = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit) => {
    const body = JSON.parse(opts.body as string);
    if (url.endsWith('/storage/presign')) return Response.json({ storageKey: 'owner/' + body.sha256, deduplicated: true });
    if (url.endsWith('/storage/confirm')) return Response.json({ ...body, confirmed: true });
    if ((opts.headers as Record<string, string>)['X-Desktop-Action'] === 'daw-sync') {
      return Response.json({ projectId: 'cloud', projectVersionId: 'revision-' + ++version });
    }
    if (body.projectVersionId === 'revision-1') {
      started();
      await finishOlder;
    }
    return Response.json({ assetId: body.projectVersionId });
  }));
  vi.mocked(db.getProjectById).mockReturnValue({ cloud_id: 'cloud' });
  const agent = new SyncAgent({} as never, () => {});
  agent.setAuthToken('test-token');
  const sync = (name: string) => {
    const filePath = join(root, name);
    writeFileSync(filePath, name);
    vi.mocked(db.getFileById).mockReturnValue({ id: name, file_path: filePath, file_name: name, project_id: 'song' });
    return agent['syncFile']({ id: name, file_id: name, project_id: 'song' }, new AbortController().signal);
  };
  try {
    const older = sync('Mix.wav');
    await Promise.race([olderRegistering, older]);
    try {
      await sync('Mix v2.wav');
    } finally {
      finish();
      await older;
    }
    expect(db.updateProjectSyncStatus).toHaveBeenLastCalledWith('song', 'synced', 'cloud', 'revision-2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('aborts and returns active work to the original profile queue at logout', async () => {
  const agent = new SyncAgent({} as never, () => {});
  agent.setAuthToken('old-token');
  const controller = new AbortController();
  agent['activeControllers'].set('queued', controller);
  const waitForAbort = vi.spyOn(agent as any, 'syncFile').mockImplementation(async () => {
    await new Promise<void>((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason)));
  });
  const work = agent['processItem']({ id: 'queued', type: 'dependency_upload', project_id: 'project' }, controller.signal);
  agent.setAuthToken(null);
  await work;
  expect(waitForAbort).toHaveBeenCalledOnce();
  expect(db.updateSyncItem).toHaveBeenLastCalledWith('queued', { status: 'pending', started_at: null, error_message: null });
});

it('does not attach a standalone upload receipt after the file joins a project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-bounce-claim-'));
  const filePath = join(root, 'Mix.wav');
  try {
    writeFileSync(filePath, 'mix');
    const file = { id: 'mix', file_path: filePath, file_name: 'Mix.wav', project_id: null };
    vi.mocked(db.getFileById).mockReturnValue(file);
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit) => {
      const body = JSON.parse(opts.body as string);
      if (url.endsWith('/storage/presign')) return Response.json({ storageKey: 'owner/mix', deduplicated: true });
      if (url.endsWith('/storage/confirm')) return Response.json({ ...body, confirmed: true });
      expect(body.projectId).toBeNull();
      vi.mocked(db.getFileById).mockReturnValue({ ...file, project_id: 'song' });
      return Response.json({ assetId: 'standalone-asset' });
    }));
    const agent = new SyncAgent({} as never, () => {});
    agent.setAuthToken('test-token');
    await agent['syncFile']({ id: 'queue', file_id: 'mix', project_id: '__standalone__' }, new AbortController().signal);
    expect(db.updateFileSyncStatus).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('restarts a large interrupted bounce, recovers a lost confirmation, and scopes export revisions to the project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-yamaha-sync-'));
  const original = join(root, 'Mix.wav');
  const renamed = join(root, 'Mix v2.wav');
  const versions: Array<{ localProjectId: string; sha256: string }> = [];
  let reservation: { sha256: string; storageKey: string } | undefined;
  let objectExists = false;
  let interruptions = 1;
  let lostConfirmations = 1;
  let puts = 0;
  const json = (data: unknown) => Response.json(data);
  const fetchStub = vi.fn(async (url: string, opts: RequestInit) => {
    if (opts.method === 'PUT') {
      puts++;
      let bytes = 0;
      for await (const chunk of opts.body as unknown as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (interruptions > 0) {
          interruptions--;
          throw new Error('Interrupted');
        }
      }
      expect(bytes).toBe(5_000_000);
      objectExists = true;
      return new Response(null, { status: 200 });
    }
    const body = JSON.parse(opts.body as string);
    if (url.endsWith('/storage/presign')) {
      if (reservation?.sha256 !== body.sha256) {
        reservation = { sha256: body.sha256, storageKey: `owner/${body.sha256}` };
        objectExists = false;
      }
      return json({ ...reservation, deduplicated: objectExists, uploadUrl: 'https://storage.test/put' });
    }
    if (url.endsWith('/storage/confirm')) {
      expect(objectExists).toBe(true);
      expect(body).toEqual(reservation);
      if (lostConfirmations > 0) {
        lostConfirmations--;
        throw new Error('Confirmation response lost');
      }
      return json({ ...body, confirmed: true });
    }
    if ((opts.headers as Record<string, string>)['X-Desktop-Action'] === 'daw-sync') {
      versions.push(body);
      return json({ projectId: `cloud-${body.localProjectId}`, projectVersionId: `revision-${versions.length}` });
    }
    return json({ assetId: 'asset', fileUrl: 'https://storage.test/read' });
  });
  vi.stubGlobal('fetch', fetchStub);
  vi.mocked(db.getProjectById).mockImplementation(id => ({ cloud_id: `cloud-${id}` }));
  const attempt = (file: string, id: string, project: string, queueProject = project) => {
    vi.mocked(db.getFileById).mockReturnValue({ id, file_path: file, file_name: file.split('/').pop(), project_id: project, checksum: createHash('sha256').update(Buffer.alloc(5_000_000, 1)).digest('hex'), file_size: 4, duration: 1, bpm: 90 });
    const agent = new SyncAgent({} as never, () => {});
    agent.setAuthToken('test-token');
    return agent['syncFile']({ id: 'queue', file_id: id, project_id: queueProject }, new AbortController().signal);
  };
  try {
    writeFileSync(original, Buffer.alloc(5_000_000, 1));
    await expect(attempt(original, 'mix', 'song-a')).rejects.toThrow('Interrupted');
    await expect(attempt(original, 'mix', 'song-a')).rejects.toThrow('Confirmation response lost');
    expect(versions).toHaveLength(0);
    expect(db.updateFileSyncStatus).not.toHaveBeenCalled();
    await attempt(original, 'mix', 'song-a');
    expect(puts).toBe(2);
    writeFileSync(original, Buffer.alloc(5_000_000, 2));
    await attempt(original, 'mix', 'song-a');
    const uploadedHash = createHash('sha256').update(Buffer.alloc(5_000_000, 2)).digest('hex');
    expect(db.updateFileSyncStatus).toHaveBeenLastCalledWith('mix', 'synced', 'https://storage.test/read', 'asset', expect.objectContaining({
      checksum: uploadedHash, size: 5_000_000, bpm: 120, keyNote: 'C', duration: 30,
    }));
    const registration = fetchStub.mock.calls.at(-1)?.[1];
    expect(JSON.parse(registration?.body as string)).toMatchObject({ sha256: uploadedHash, fileSize: 5_000_000, bpm: 120, keyNote: 'C', duration: 30 });
    writeFileSync(renamed, Buffer.alloc(5_000_000, 2));
    await attempt(renamed, 'mix-v2', 'song-a');
    await attempt(renamed, 'mix-v2', 'song-a');
    const before = fetchStub.mock.calls.length;
    await attempt(original, 'other-mix', 'song-b', 'song-a');
    expect(fetchStub).toHaveBeenCalledTimes(before);
    await attempt(original, 'other-mix', 'song-b');
    expect(versions.map(v => v.localProjectId)).toEqual(['song-a', 'song-a', 'song-a', 'song-a', 'song-b']);
    expect(versions[0].sha256).not.toBe(versions[1].sha256);
    expect(versions[1].sha256).not.toBe(versions[2].sha256);
    expect(versions[2].sha256).toBe(versions[3].sha256);
    expect(db.recordSyncedBounce).toHaveBeenNthCalledWith(2, expect.objectContaining({
      id: 'revision-2', project_id: 'song-a', label: 'Mix.wav', checksum: uploadedHash,
    }));
    expect(db.recordSyncedBounce).toHaveBeenNthCalledWith(3, expect.objectContaining({
      id: 'revision-3', project_id: 'song-a', label: 'Mix v2.wav',
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
