import { describe, expect, it, vi, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import archiver from 'archiver';
import { restoreReaper, withLocalRecipe } from './linkHandoff';
import { buildPluginRecipe } from './pluginRecipes/recipe';
import { initDatabaseForTesting } from './db';

vi.mock('electron', () => ({ app: {} }));
vi.mock('./config', () => ({ API_BASE: 'https://fixture.invalid/api' }));
vi.mock('better-sqlite3', async () => {
  const { NATIVE_SQLITE_PATH } = await import('./test-helpers/native-sqlite');
  return { default: require(NATIVE_SQLITE_PATH) };
});
const wav = Buffer.from('524946462600000057415645666d7420100000000100010080bb0000007701000200100064617461020000000000', 'hex');
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const files = ['Bass.wav', 'Lead.wav'].map(file_name => ({ file_name, role: 'stem', sha256: sha(wav), file_size: wav.length }));
const recipe = buildPluginRecipe({ dawId: 'ableton', projectFormat: 'ableton-als', createdAt: new Date().toISOString(),
  track: { name: 'Bass', kind: 'audio', plugins: [{ name: 'Compressor X', format: 'vst3' }] } });
const link = { files, shareId: 'share', projectId: 'song', versionId: 'v8', version: { bpm: 128, daw: 'ableton' },
  collaboratorMode: 'comment', handoff: { aligned: true, markers: [{ name: 'Hook', seconds: 12 }], recipe } };

async function pack(extra?: string) {
  const archive = archiver('zip');
  const parts: Buffer[] = [];
  archive.on('data', data => parts.push(data));
  for (const file of files) archive.append(wav, { name: file.file_name });
  if (extra) archive.append(wav, { name: extra });
  await archive.finalize();
  return Buffer.concat(parts);
}

describe('versioned link', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('checks locally without leaking inventory or scanning rejected inputs', async () => {
    const scan = vi.fn(async () => ({ bundleNames: ['Private'], unreadableFolders: [] }));
    expect(await withLocalRecipe({ ...link, error: 'expired' }, scan)).toMatchObject({ error: 'expired' });
    for (const bad of [{ ...recipe, extra: 1 }, { ...recipe, track: { name: 'x/file', kind: 'audio' } }]) {
      expect(await withLocalRecipe({ ...link, handoff: { ...link.handoff, recipe: bad } }, scan)).toHaveProperty('error');
    }
    expect(scan).not.toHaveBeenCalled();
    const result = await withLocalRecipe(link, scan);
    expect(result).toMatchObject({ reports: { reaper: expect.stringContaining('1 missing') } });
    expect(JSON.stringify(result)).not.toContain('Private');
  });
  it('verifies the ZIP, writes zero-aligned tracks and adopts against the exact parent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-'));
    const db = initDatabaseForTesting(':memory:');
    try {
      vi.stubGlobal('fetch', async () => new Response(await pack()));
      const restored = await restoreReaper(link, dir, 'https://fixture.invalid/api', 'token');
      expect(restored).toMatchObject({ ok: true, canPublishChildVersion: true });
      const rpp = fs.readFileSync(path.join(restored.projectDir!, 'Handoff.rpp'), 'utf8');
      expect(rpp.match(/POSITION 0/g)).toHaveLength(2);
      expect(rpp).toContain('NAME "Bass"');
      expect(rpp).toContain('NAME "Lead"');
      expect(rpp).toContain('TEMPO 128');
      expect(rpp).toContain('MARKER 1 12 "Hook"');
      expect(db.prepare('SELECT cloud_id, cloud_version_id FROM projects').get()).toEqual({ cloud_id: 'song', cloud_version_id: 'v8' });
      expect(db.prepare('SELECT source_version_id FROM restored_projects').get()).toEqual({ source_version_id: 'v8' });
    } finally { db.close(); fs.rmSync(dir, { recursive: true }); }
  });
  it('rejects paths, wrong hashes, injected markers and unlisted entries without committing files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reject-'));
    try {
      for (const bad of [{files: [{...files[0], relative_path: '../a.wav'}]}, {files: [{...files[0], sha256: '0'.repeat(64)}, files[1]]},
        {handoff: { aligned: true, markers: [{ name: 'x"\n>', seconds: 0 }] }}, {}]) {
        vi.stubGlobal('fetch', async () => new Response(await pack(Object.keys(bad).length ? undefined : 'evil.dll')));
        expect(await restoreReaper({ ...link, ...bad }, dir, 'https://fixture.invalid/api', 'token')).toHaveProperty('error');
        expect(fs.readdirSync(dir)).toEqual([]);
      }
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
});

it('syncs an adopted edit and bounce privately without moving the checkout parent', async () => {
  const { SyncAgent } = await import('./syncAgent');
  const { getFilesByProject, getProjectById } = await import('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'return-'));
  const db = initDatabaseForTesting(':memory:');
  try {
    vi.stubGlobal('fetch', async () => new Response(await pack()));
    const restored = await restoreReaper(link, dir, 'https://fixture.invalid/api', 'token');
    const id = restored.adoptedProjectId!;
    const agent = new SyncAgent(db, () => {});
    agent.setAuthToken('fixture');
    const registered: any[] = [];
    vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
      const body = JSON.parse(opts.body as string);
      if (url.endsWith('/storage/presign')) return Response.json({ deduplicated: true, storageKey: 'maya/' + body.sha256 });
      if (url.endsWith('/storage/confirm')) return Response.json({ ...body, confirmed: true });
      if ((opts.headers as Record<string,string>)['X-Desktop-Action'] !== 'register-asset') throw Error('Unexpected cloud write');
      registered.push(body);
      return Response.json({ assetId: 'asset-' + registered.length });
    });
    fs.appendFileSync(path.join(restored.projectDir!, 'Handoff.rpp'), '\n');
    const signal = new AbortController().signal;
    await agent['syncProject']({ project_id: id, type: 'project' }, signal);
    const stem = (getFilesByProject(id) as any[]).find(f => f.file_name.endsWith('.wav'));
    db.prepare("UPDATE files SET role='mix' WHERE id=?").run(stem.id);
    await agent['syncFile']({ project_id: id, file_id: stem.id }, signal);
    expect(registered).toMatchObject([{ projectId: null, projectVersionId: null }, { projectId: null, projectVersionId: null }]);
    expect(getProjectById(id)).toMatchObject({ cloud_id: 'song', cloud_version_id: 'v8', project_asset_id: 'asset-1' });
    db.prepare("UPDATE projects SET cloud_version_id='different'").run();
    await expect(agent['syncProject']({ project_id: id, type: 'project' }, signal)).rejects.toThrow(/checkout/i);
    expect(registered).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
    db.close();
    fs.rmSync(dir, { recursive: true });
  }
});
