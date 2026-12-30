import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { restoreShared, validPin } from './sharedCheckout';

const bytes = Buffer.from('synthetic project');
const project = { relativePath: 'Song.als', role: 'project', choice: 'a'.repeat(64),
  sha256: crypto.createHash('sha256').update(bytes).digest('hex'), fileSize: bytes.length };
const audio = { ...project, role: 'audio', relativePath: 'stems/Test.wav', choice: 'b'.repeat(64) };
const manifest = { versionId: crypto.randomUUID(), files: [project, audio] };
let root: string;
const fetchMock = vi.fn();
const adopt = vi.fn();
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-test-'));
  fetchMock.mockReset().mockImplementation(() => new Response(bytes));
  vi.stubGlobal('fetch', fetchMock);
  adopt.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});
const request = async (choice?: string) => choice
  ? { ...manifest.files.find(f => f.choice === choice), signedUrl: 'http://127.0.0.1/signed' } : manifest;
const deps = () => ({ temp: root, apiBase: 'http://127.0.0.1', active: () => true,
  request, allowed: () => true, pick: async () => root, adopt });

it('adopts pinned bytes in a new directory without merging or replacing a collision', async () => {
  const existing = path.join(root, 'Song - V1');
  fs.mkdirSync(existing);
  fs.writeFileSync(path.join(existing, 'Song.als'), 'original');
  expect(await restoreShared(deps())).toEqual({ restored: true });
  expect(fs.readFileSync(path.join(existing, 'Song.als'), 'utf8')).toBe('original');
  const checkout = adopt.mock.calls[0][0];
  expect(checkout.versionId).toBe(manifest.versionId);
  for (const file of manifest.files) expect(fs.readFileSync(path.join(checkout.directory, file.relativePath))).toEqual(bytes);
  expect(fs.readdirSync(root)).toHaveLength(2);
});

it.each(['../x.als','/x.als','dir\\x.als','x.als:stream','nul.als','x.exe','x.als.','x.vst3','dir/x.als'])(
  'refuses unsafe project path %s', relativePath => expect(validPin({ ...project, relativePath })).toBe(false));

it('does not download on cancellation or in-project selection', async () => {
  expect(await restoreShared({ ...deps(), pick: async () => undefined })).toEqual({ cancelled: true });
  await expect(restoreShared({ ...deps(), allowed: () => false })).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each(['revoked','session','changed','corrupt','short','external'])('never publishes on %s', async failure => {
  let count = 0;
  if (failure === 'corrupt') fetchMock.mockImplementation(() => new Response('z'.repeat(bytes.length)));
  if (failure === 'short') fetchMock.mockImplementation(() => new Response('z'));
  await expect(restoreShared({ ...deps(), active: () => failure !== 'session' || count < 4,
    request: async choice => {
      count++;
      if (count === 4 && failure === 'revoked') throw new Error();
      if (count === 4 && failure === 'changed') return { ...manifest, files: [project] };
      if (choice && failure === 'external') return { ...project, signedUrl: 'https://example.test/file' };
      return request(choice);
    },
  })).rejects.toThrow();
  expect(adopt).not.toHaveBeenCalled();
  expect(fs.readdirSync(root)).toEqual([]);
});
