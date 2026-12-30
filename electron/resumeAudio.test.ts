// @vitest-environment node
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { resumeAudio } from './resumeAudio';

it('resumes a later retry only after checking the stored session length and offset', async () => {
  const url = 'http://127.0.0.1/storage/v1/object/upload/sign/audio-files/retry.wav';
  const size = 6 * 1024 * 1024 + 33;
  const read = vi.fn(async () => new Uint8Array(1));
  const source = { size, read, identity: 'same-file' };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 201, headers: { Location: '/storage/v1/upload/resumable/sign/1' } }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response(null, { headers: { 'Upload-Length': String(size), 'Upload-Offset': String(size - 33) } }))
    .mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'Upload-Offset': String(size) } }));
  vi.stubGlobal('fetch', fetcher);
  try {
    await expect(resumeAudio(url, 'retry.wav', 'local', source)).rejects.toThrow('offline');
    await expect(resumeAudio(url, 'retry.wav', 'local', source)).resolves.toBe(true);
    expect(read.mock.calls).toEqual([[0, size - 33], [size - 33, size]]);
    expect(fetcher.mock.calls.map(([, options]) => options.method)).toEqual(['POST', 'PATCH', 'HEAD', 'HEAD', 'PATCH']);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('restores a WAV byte-for-byte after a dropped PATCH response without replaying its prefix', async () => {
  const chunk = 6 * 1024 * 1024;
  const wav = Buffer.alloc(chunk + 128, 42);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44100, 24);
  wav.writeUInt32LE(88200, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  wav.fill(17, chunk);
  const offsets: number[] = [];
  let stored = Buffer.alloc(0);
  const server = createServer(async (req, res) => {
    if (req.method === 'POST') {
      res.writeHead(201, { location: '/storage/v1/upload/resumable/sign/local' }).end();
    } else if (req.method === 'HEAD') {
      res.writeHead(200, { 'Upload-Offset': stored.length, 'Upload-Length': wav.length }).end();
    } else if (req.method === 'PATCH') {
      offsets.push(Number(req.headers['upload-offset']));
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      stored = Buffer.concat([stored, ...parts]);
      if (offsets.length === 1) return res.destroy();
      res.writeHead(204, { 'Upload-Offset': stored.length }).end();
    } else res.end(stored);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No listener');
    const origin = 'http://127.0.0.1:' + address.port;
    expect(await resumeAudio(origin + '/storage/v1/object/upload/sign/audio-files/test.wav', 'test.wav', 'local', {
      size: wav.length, read: async (a, b) => new Uint8Array(wav.subarray(a, b)),
    })).toBe(true);
    expect(offsets).toEqual([0, chunk]);
    const restored = await (await fetch(origin)).arrayBuffer();
    expect(wav.equals(new Uint8Array(restored))).toBe(true);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
