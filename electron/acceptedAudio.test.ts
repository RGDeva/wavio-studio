import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acceptedAudio } from './acceptedAudio';

const bytes = Buffer.from('RIFF1234WAVEdata');
const choice = 'a'.repeat(64);
const audio = { fileName: 'Take.wav', fileSize: bytes.length, choice, sha256: createHash('sha256').update(bytes).digest('hex') };
let root: string;
let project: string;
let output: string;
let target: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-return-'));
  project = path.join(root, 'song');
  output = path.join(root, 'downloads');
  target = path.join(output, audio.fileName);
  fs.mkdirSync(project);
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(project, 'Song.als'), 'original');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)));
});

afterEach(() => {
  expect(fs.readdirSync(project)).toEqual(['Song.als']);
  expect(fs.readFileSync(path.join(project, 'Song.als'), 'utf8')).toBe('original');
  fs.rmSync(root, { recursive: true });
  vi.unstubAllGlobals();
});

function deps() {
  return {
    account: 'owner', active: () => true, apiBase: 'https://wavi.stream/api',
    request: vi.fn(async (key?: string) => key
      ? { ...audio, accountId: 'owner', signedUrl: 'https://fixture.supabase.co/storage/v1/object/sign/audio-files/test' }
      : { accountId: 'owner', audio: [audio] }),
    pickFolder: vi.fn(async (): Promise<string | undefined> => output),
    projectFiles: () => [path.join(project, 'Song.als')],
  };
}

describe('owner audio retrieval', () => {
  it('lists without fetching or exposing credentials and saves the exact selection only on approval', async () => {
    const d = deps();
    expect(await acceptedAudio(d)).toEqual({ audio: [{ fileName: 'Take.wav', fileSize: bytes.length, choice }] });
    expect(d.pickFolder).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await acceptedAudio(d, choice)).toEqual({ saved: 'Take.wav' });
    expect(fs.readFileSync(target)).toEqual(bytes);
    expect(fs.readdirSync(output)).toEqual(['Take.wav']);
  });
  it.each(['collision', 'dangling symlink', 'corrupt', 'short', 'oversize', 'project', 'cancel', 'stale', 'wrong identity', 'bad choice', 'traversal', 'changed pin', 'untrusted URL', 'fake WAV'])('refuses %s', async mode => {
    const d = deps();
    if (mode === 'collision') fs.writeFileSync(target, 'existing');
    if (mode === 'dangling symlink') fs.symlinkSync(path.join(project, 'missing'), target);
    if (mode === 'cancel') d.pickFolder.mockResolvedValue(undefined);
    if (mode === 'project') {
      const link = path.join(root, 'alias');
      fs.symlinkSync(project, link);
      d.pickFolder.mockResolvedValue(link);
    }
    if (mode === 'wrong identity') d.account = 'other';
    if (mode === 'traversal') d.request.mockResolvedValue({ accountId: 'owner', audio: [{ ...audio, fileName: '../Take.wav' }] });
    if (mode === 'changed pin' || mode === 'untrusted URL') {
      d.request.mockResolvedValueOnce({ accountId: 'owner', audio: [audio] }).mockResolvedValueOnce({
        ...audio, accountId: 'owner', sha256: mode === 'changed pin' ? 'b'.repeat(64) : audio.sha256,
        signedUrl: mode === 'changed pin' ? 'https://fixture.supabase.co/storage/v1/object/sign/audio-files/test' : 'https://other.invalid',
      });
    }
    if (mode === 'fake WAV') {
      const fake = Buffer.alloc(bytes.length);
      const pin = { ...audio, sha256: createHash('sha256').update(fake).digest('hex') };
      d.request.mockResolvedValueOnce({ accountId: 'owner', audio: [pin] }).mockResolvedValueOnce({
        ...pin, accountId: 'owner', signedUrl: 'https://fixture.supabase.co/storage/v1/object/sign/audio-files/test',
      });
      vi.stubGlobal('fetch', async () => new Response(fake));
    }
    if (mode === 'stale') vi.stubGlobal('fetch', async () => { d.active = () => false; return new Response(bytes); });
    if (mode === 'corrupt') vi.stubGlobal('fetch', async () => new Response(Buffer.alloc(bytes.length)));
    if (mode === 'short') vi.stubGlobal('fetch', async () => new Response(bytes.subarray(1)));
    if (mode === 'oversize') vi.stubGlobal('fetch', async () => new Response(Buffer.alloc(bytes.length + 1)));
    expect(await acceptedAudio(d, mode === 'bad choice' ? 'x' : choice)).not.toHaveProperty('saved');
    if (mode === 'collision') expect(fs.readFileSync(target, 'utf8')).toBe('existing');
    else if (mode === 'dangling symlink') expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    else expect(fs.readdirSync(output)).toEqual([]);
  });
});
