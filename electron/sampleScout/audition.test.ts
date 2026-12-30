import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { readAuthorizedMediaBuffer } from '../mediaProtocol';
import { auditionResults } from './audition';
import { scoutSamples, sessionContextFromManifest, type LibraryFile } from './sampleScout';
import { registerAudition } from './registerAudition';
import { previewWave } from '../../src/lib/samplePreview';

const mocks = vi.hoisted(() => ({
  handle: vi.fn(), openExternal: vi.fn(), getFileById: vi.fn(), getSampleLibraryFiles: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle }, shell: { openExternal: mocks.openExternal } }));
vi.mock('../db', () => ({ ...mocks, getProjectById: () => ({}) }));

const query = { projectId: 'song' };
const context = sessionContextFromManifest({ reason: 'No manifest' }, 'song', []);
const row = (id: string, name: string): LibraryFile => ({
  id, file_path: '/Splice/Samples/' + name, file_name: name, checksum: id, project_id: null,
  role: 'sample', bpm: null, key_note: null, duration: 4, local_status: 'present',
});
const kick = row('one', 'Kick_Loop_Am_120bpm.wav');
const second = { ...row('two', 'kick.wav'), file_path: 'D:\\NotSplice\\kick.wav' };
const library = [kick, second, row('three', 'hat.wav'), { ...kick, id: 'copy' }];

describe('local Scout adapter', () => {
  it('preserves ranking and deduplication, labels folder evidence, never exposes paths', () => {
    const result = auditionResults(context, library, query)!;
    expect(result.items.map(item => item.id)).toEqual(scoutSamples(context, library).candidates.map(item => item.id));
    expect(result.tempo).toBeNull();
    expect(JSON.stringify(result)).not.toContain('/Samples/');
    expect(result.items.find(item => item.name === kick.file_name)).toMatchObject({
      key: 'A minor', bpm: 120, namedTempo: true, namedKey: true, source: 'Local Splice folder',
      licence: expect.stringContaining('Not verified'),
    });
    expect(result.items.find(item => item.id === 'two')?.source).toBe('Local library');
  });

  it('finds only related local hits without returning the seed, copies or stale ids', () => {
    const related = { ...query, similarId: 'one', role: 'kick' };
    expect(auditionResults(context, library, related)?.items.map(item => item.id)).toEqual(['two']);
    expect(auditionResults(context, [], related)).toBeNull();
  });
});

const pcm = new Float32Array([0, 0.5, -0.5, 1]);
const buffer = { sampleRate: 48000, numberOfChannels: 1, length: 4, duration: 4 / 48000, getChannelData: () => pcm } as AudioBuffer;

it('compensates pitch independently from tempo and fails closed outside transport limits', () => {
  const { bytes, rate } = previewWave(buffer, 1.5, 12);
  expect(new DataView(bytes).getUint32(24, true)).toBe(96000);
  expect(rate).toBe(0.75);
  expect([...pcm]).toEqual([0, 0.5, -0.5, 1]);
  for (const ratio of [0, -1, NaN, Infinity, 5]) expect(() => previewWave(buffer, ratio, 0)).toThrow();
  expect(() => previewWave(buffer, 1, 13)).toThrow();
});

it('checks frame, session, role and watched root; passes only the authorized original to drag', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-'));
  try {
    const file = { ...kick, file_path: path.join(root, kick.file_name) };
    fs.writeFileSync(file.file_path, new Uint8Array(previewWave(buffer, 1, 0).bytes));
    const hash = () => createHash('sha256').update(fs.readFileSync(file.file_path)).digest('hex');
    const original = hash();
    mocks.getFileById.mockReturnValue(file);
    mocks.getSampleLibraryFiles.mockReturnValue([file]);
    const sender = { mainFrame: {}, startDrag: vi.fn() };
    const event = { sender, senderFrame: sender.mainFrame };
    let session: string | null = 'local';
    const roots: string[] = [];
    registerAudition({
      contents: () => sender as unknown as Electron.WebContents, roots: () => roots,
      session: () => session, manifest: async () => ({ reason: 'No manifest' }),
    });
    const handlers = Object.fromEntries(mocks.handle.mock.calls);
    const drag = handlers['scout:drag'];
    expect(drag(event, file.id)).toBe(false);
    roots.push(root);
    expect(drag({ ...event, senderFrame: {} }, file.id)).toBe(false);
    expect(drag(event, '../escape')).toBe(false);
    expect(sender.startDrag).not.toHaveBeenCalled();
    const results = await handlers['scout:list'](event, query);
    expect(await readAuthorizedMediaBuffer(results.items[0].media, () => file, roots, fs)).toHaveProperty('byteLength', 52);
    expect(drag(event, file.id)).toBe(true);
    expect(sender.startDrag).toHaveBeenCalledWith(expect.objectContaining({ file: fs.realpathSync(file.file_path) }));
    expect(hash()).toEqual(original);
    expect(await handlers['scout:splice'](event, 'file:///private')).toBe(false);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(await handlers['scout:splice'](event, 'kick')).toBe(true);
    expect(mocks.openExternal).toHaveBeenCalledWith('https://splice.com/sounds/search?q=kick');
    const pending = handlers['scout:list'](event, query);
    session = null;
    expect(await pending).toBeNull();
    expect(drag(event, file.id)).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
