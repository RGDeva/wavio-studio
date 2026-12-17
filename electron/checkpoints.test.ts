import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getPendingSyncItems, getProjectById, getSyncQueue, initDatabaseForTesting, repairStalledQueue, updateSyncItem, upsertFile, upsertProject } from './db';
import { checkpointPath, checkpointStatus, inviteDraft, latestCheckpoint, saveCheckpoint } from './checkpoints';
import { SyncAgent } from './syncAgent';

vi.mock('./config', () => ({ API_BASE: 'https://api.test/api' }));
vi.mock('better-sqlite3', async () => {
  const { NATIVE_SQLITE_PATH } = await import('./test-helpers/native-sqlite');
  return { default: require(NATIVE_SQLITE_PATH) };
});

let root: string, source: string, db: ReturnType<typeof initDatabaseForTesting>;
const save = () => saveCheckpoint(db, 'song', () => true, true);
function restart() {
  db.close();
  db = initDatabaseForTesting(join(root, 'studio.db'));
  repairStalledQueue();
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'studio-checkpoint-'));
  source = join(root, 'Song.als');
  writeFileSync(source, 'first');
  db = initDatabaseForTesting(join(root, 'studio.db'));
  const now = new Date().toISOString();
  upsertProject({id:'song', project_name:'Song', daw_type:'ableton', file_size:5, file_path:source, created_at:now, modified_at:now});
});
afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
  rmSync(root, {recursive:true, force:true});
});

it('queues stable private bytes in order, deduplicates and restores after an offline restart', async () => {
  const first = await save();
  expect(first).toMatchObject({state:'queued',render:'missing'});
  const original = latestCheckpoint(db, 'song')!;
  await save();
  expect(getSyncQueue()).toHaveLength(1);
  updateSyncItem(original.id, {status:'uploading'});
  expect(checkpointStatus(db, 'song').state).toBe('syncing');
  writeFileSync(source, 'second');
  await save();
  expect(getPendingSyncItems()).toHaveLength(0);
  restart();
  expect(getSyncQueue()).toHaveLength(2);
  expect(getPendingSyncItems()).toMatchObject([{id:original.id}]);
  expect(readFileSync(checkpointPath(db, original.checksum),'utf8')).toBe('first');
  updateSyncItem(original.id, {status:'completed'});
  expect(getPendingSyncItems()).toMatchObject([{id:latestCheckpoint(db,'song')!.id}]);
});

it('rejects a session change and a replaced Set during capture', async () => {
  await expect(saveCheckpoint(db,'song',() => false)).rejects.toThrow('session ended');
  await expect(saveCheckpoint(db,'song',() => { writeFileSync(source,'changed'); return true; })).rejects.toThrow('changed');
  expect(getSyncQueue()).toHaveLength(0);
});

it('does not equate a DAW save with a fresh render', async () => {
  const old = '2020-01-01T00:00:00Z';
  const mix = {checksum:'audio',id:'mix', project_id:'song', file_path:join(root,'Mix.wav'), file_name:'Mix.wav', file_type:'wav', file_size:10, created_at:old, modified_at:old};
  writeFileSync(mix.file_path,'audio');
  upsertFile(mix);
  expect((await save()).render).toBe('stale');
  upsertFile({...mix,modified_at:'2099-01-01T00:00:00Z'});
  expect(checkpointStatus(db,'song').render).toBe('current');
  rmSync(mix.file_path);
  restart();
  expect(checkpointStatus(db,'song').render).toBe('missing');
});

it.each(['release','room','review'] as const)('keeps %s drafts scoped without scheduling a publication', async scope => {
  const draft = {scope,identifier:'Song',role:'comment' as const,canContribute:scope === 'room',versionId:'v1',allowDownload:false};
  inviteDraft(db,'owner','song',draft);
  await save();
  restart();
  expect(inviteDraft(db,'owner','song')).toEqual(draft);
  expect(inviteDraft(db,'other','song')).toBeNull();
  expect(() => inviteDraft(db,null,'song')).toThrow();
  expect(getSyncQueue()).toMatchObject([{type:'checkpoint'}]);
  inviteDraft(db,'owner','song',null);
  expect(inviteDraft(db,'owner','song')).toBeNull();
});

it.each(['presign','put','confirm','checksum','key','register','asset','dedup','none'])('requires storage and registration receipts (failure: %s)', async failure => {
  await save();
  writeFileSync(source, 'unobserved edit');
  const agent = new SyncAgent(db, () => {});
  agent.setAuthToken('test');
  const uploaded: Buffer[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url:string, opts: RequestInit) => {
    const error = () => new Response(null, {status:503});
    if (opts.method === 'PUT') {
      for await (const chunk of opts.body as any) uploaded.push(chunk);
      return failure === 'put' ? error() : new Response(null);
    }
    const body = JSON.parse(opts.body as string);
    if (url.endsWith('/storage/presign')) return failure === 'presign' ? error() : Response.json({deduplicated:failure === 'dedup',storageKey:'bytes',uploadUrl:'https://upload.test'});
    if (url.endsWith('/storage/confirm')) return Response.json({...body,sha256:failure === 'checksum' ? 'wrong' : body.sha256, storageKey:failure === 'key' ? 'wrong' : body.storageKey,confirmed:failure !== 'confirm'});
    if ((opts.headers as Record<string,string>)['X-Desktop-Action'] === 'daw-sync') return Response.json({projectId:'cloud',projectVersionId:'v1'});
    return failure === 'register' ? error() : Response.json({assetId:failure === 'asset' ? null : 'asset'});
  }));
  await agent['processItem'](getPendingSyncItems()[0], new AbortController().signal);
  if (failure === 'dedup') expect(uploaded).toHaveLength(0);
  else if (failure !== 'presign') expect(Buffer.concat(uploaded).toString()).toBe('first');
  if (failure !== 'none' && failure !== 'dedup') {
    expect(checkpointStatus(db,'song').state).toBe('retry');
    expect(getProjectById('song')).toMatchObject({sync_status:'pending',project_asset_id:null});
    await saveCheckpoint(db,'song',() => true,true);
    expect(checkpointStatus(db,'song').state).toBe('queued');
  } else {
    expect(checkpointStatus(db,'song').state).toBe('synced');
    expect(getProjectById('song')).toMatchObject({project_asset_id:'asset'});
  }
});

it('reconnects after an offline restart without publishing the release draft', async () => {
  const draft = {scope:'release', identifier:'Song', role:'view', canContribute:false} as const;
  inviteDraft(db, 'owner', 'song', draft);
  await save();
  restart();
  let online = false;
  const actions: string[] = [];
  const request = vi.fn(async (url:string, opts:RequestInit) => {
    const action = (opts.headers as Record<string,string>)['X-Desktop-Action'];
    if (action) actions.push(action);
    if (action === 'daw-sync') return Response.json({projectId:'cloud',projectVersionId:'v1'});
    if (action === 'register-asset') return Response.json({assetId:'file'});
    if (url.endsWith('/storage/presign')) return Response.json({deduplicated:true,storageKey:'bytes'});
    if (url.endsWith('/storage/confirm')) return Response.json({...JSON.parse(opts.body as string),confirmed:true});
    throw new Error('Unexpected request');
  });
  vi.stubGlobal('fetch', request);
  const agent = new SyncAgent(db, () => {}, () => online);
  agent.setAuthToken('test');
  agent.start();
  try {
    await agent.tick();
    expect(request).not.toHaveBeenCalled();
    online = true;
    await agent.tick();
    await vi.waitFor(() => expect(checkpointStatus(db,'song').state).toBe('synced'));
    expect(actions).toEqual(['daw-sync','register-asset']);
    expect(inviteDraft(db,'owner','song')).toEqual(draft);
  } finally {
    agent.stop();
  }
});

it('cannot retry an older failed save after the newer receipt is pruned', async () => {
  await save();
  const older = latestCheckpoint(db, 'song')!;
  updateSyncItem(older.id, {status:'failed'});
  writeFileSync(source, 'second');
  await save();
  const newer = latestCheckpoint(db, 'song')!;
  updateSyncItem(newer.id, {status:'completed'});
  db.prepare('DELETE FROM sync_queue WHERE id=?').run(newer.id);
  updateSyncItem(older.id, {status:'pending'});
  const agent = new SyncAgent(db, () => {});
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  await agent['processItem'](getPendingSyncItems()[0], new AbortController().signal);
  expect(request).not.toHaveBeenCalled();
  expect(getSyncQueue()).toMatchObject([{id:older.id, status:'cancelled'}]);
});
