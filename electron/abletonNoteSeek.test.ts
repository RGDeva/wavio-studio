import { createHmac } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAbletonNoteSeek } from './abletonNoteSeek';
import { createReviewNotesService } from './reviewNotes';
import { studioCapabilities } from './studioActions';

const protocol = 'wavi-ableton-note-seek/1';
const setPath = '/projects/Glass Harbor/Glass Harbor.als';
const request = { version: 1, tool: 'navigate_to_comment', arguments: { projectId: 'glass-harbor', author: 'Maya' } };
const note = { commentId: 'maya-vocal', author: 'Maya', text: 'Bring the vocal up at 0:12', timestampSeconds: 12 };
const dispose: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of dispose.splice(0)) await close();
});

async function fakeLive(reply: (request: Record<string, unknown>) => Record<string, unknown> | undefined, signResponse = true) {
  const directory = mkdtempSync(join(tmpdir(), 'wavi-ableton-test-'));
  const tokenPath = join(directory, 'ableton-token');
  dispose.push(async () => { rmSync(directory, { recursive: true, force: true }); });
  const challenge = 'a'.repeat(64);
  const sign = (direction: string, payload: string) =>
    createHmac('sha256', readFileSync(tokenPath)).update(direction).update(challenge).update(payload).digest('hex');
  const commands: unknown[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET') throw error;
    });
    let line = '';
    socket.setEncoding('utf8');
    socket.write(JSON.stringify({ challenge }) + '\n');
    socket.on('data', data => {
      line += data;
      if (!line.endsWith('\n')) return;
      const { payload, mac } = JSON.parse(line);
      if (sign('request', payload) !== mac) return socket.end('{"ok":false}\n');
      const body = JSON.parse(payload);
      commands.push(body);
      const response = reply(body);
      if (response) {
        const payload = JSON.stringify({ protocol, ok: true, ...response });
        socket.end(JSON.stringify({ payload, mac: signResponse ? sign('response', payload) : 'b'.repeat(64) }) + '\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP port');
  const close = () => new Promise<void>(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  dispose.push(close);
  return { adapter: createAbletonNoteSeek(address.port, 200, tokenPath), commands, close, tokenPath };
}

function reviewNotes(adapter: ReturnType<typeof createAbletonNoteSeek>) {
  const openExternal = vi.fn(async () => {});
  let generation = 0;
  const service = createReviewNotesService({
    source: { list: async () => ({ status: 'ok', versions: [
      { versionId: 'published-v1', versionNumber: 1, playerUrl: '/project-link/v1-link', notes: [note] },
    ] }) },
    webBase: 'https://review.test',
    getCloudProjectId: () => 'cloud-id',
    getToken: () => 'authenticated',
    generation: () => generation,
    openExternal,
    seekAbleton: async (_projectId, seconds, current) =>
      await adapter.seekAndPlay(setPath, seconds, current) ? { modifiedAtMs: null } : null,
  });
  return { service, openExternal, changeSession: () => generation++ };
}

describe('Ableton note seek', () => {
  it('creates a private per-user token and rejects a token file readable by other users', async () => {
    const { adapter, tokenPath, commands } = await fakeLive(() => ({}));
    expect(await adapter.isConnected()).toBe(true);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    chmodSync(tokenPath, 0o644);
    expect(await adapter.isConnected()).toBe(false);
    expect(commands).toEqual([{ protocol, command: 'ping' }]);
  });

  it('does not trust a listener that cannot authenticate the response', async () => {
    const { adapter, commands } = await fakeLive(() => ({ tempo: 120 }), false);
    expect(await adapter.isConnected()).toBe(false);
    expect(await adapter.seekAndPlay(setPath, 12, () => true)).toBe(false);
    expect(commands).toEqual([{ protocol, command: 'ping' }, { protocol, command: 'get_state' }]);
  });
  it('converts the resolved note to Live beats and verifies playback instead of opening Wavi', async () => {
    const { adapter, commands } = await fakeLive(({ command }) => command === 'get_state'
      ? { tempo: 120, current_song_time: 24.1, is_playing: true } : {});
    const { service, openExternal } = reviewNotes(adapter);
    expect(await service.execute(request)).toMatchObject({
      status: 'seek_verified', target: 'ableton', note: { ...note, versionId: 'published-v1' },
    });
    expect(commands).toEqual([
      { protocol, command: 'get_state' },
      { protocol, command: 'seek_play', set_path: setPath, tempo: 120, beats: 24 },
      { protocol, command: 'get_state' },
    ]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('waits for Live to apply the seek and accepts a playhead that has advanced', async () => {
    let seekAccepted = false;
    let polls = 0;
    const stale = { current_song_time: 0, is_playing: false };
    const { adapter, commands } = await fakeLive(({ command }) => {
      if (command === 'seek_play') {
        seekAccepted = true;
        return stale;
      }
      if (!seekAccepted) return { tempo: 120, ...stale };
      if (++polls < 3) return stale;
      return { is_playing: true, current_song_time: 24.6 };
    });
    const { service, openExternal } = reviewNotes(adapter);
    expect(await service.execute(request)).toMatchObject({ status: 'seek_verified', target: 'ableton' });
    expect(commands).toHaveLength(5);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it.each([
    { ok: false },
    { current_song_time: 0, is_playing: true },
    { current_song_time: 24, is_playing: false },
    undefined,
  ])('opens the versioned Wavi player when Live does not confirm the seek: %j', async response => {
    const { adapter } = await fakeLive(({ command }) => command === 'get_state' ? { tempo: 120 } : response);
    const { service, openExternal } = reviewNotes(adapter);
    expect(await service.execute(request)).toMatchObject({ status: 'opened_player', target: 'player' });
    expect(openExternal).toHaveBeenCalledWith('https://review.test/project-link/v1-link?t=12');
  });

  it('falls back after polling times out even if the seek reply claimed playback', async () => {
    let seekAccepted = false;
    const { adapter, commands } = await fakeLive(({ command }) => {
      if (command === 'seek_play') {
        seekAccepted = true;
        return { current_song_time: 24, is_playing: true };
      }
      return seekAccepted ? { current_song_time: 48, is_playing: true } : { tempo: 120 };
    });
    const { service, openExternal } = reviewNotes(adapter);
    expect(await service.execute(request)).toMatchObject({ status: 'opened_player', target: 'player' });
    expect(commands.length).toBeGreaterThan(3);
    expect(openExternal).toHaveBeenCalledWith('https://review.test/project-link/v1-link?t=12');
  });

  it('does not dispatch seek or fall back when the session changes during the probe', async () => {
    const { adapter, commands } = await fakeLive(() => {
      changeSession();
      return { tempo: 120 };
    });
    const { service, openExternal, changeSession } = reviewNotes(adapter);
    expect(await service.execute(request)).toMatchObject({ status: 'denied' });
    expect(commands).toEqual([{ protocol, command: 'get_state' }]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('only advertises Ableton seek while the Remote Script answers ping', async () => {
    const { adapter, close } = await fakeLive(({ command }) => command === 'ping' ? {} : { ok: false });
    const capabilities = () => adapter.isConnected().then(connected => studioCapabilities([], connected));
    expect(await capabilities()).toMatchObject({
      host: { dawSeek: { available: true, target: 'ableton' } },
      tools: expect.arrayContaining([
        expect.objectContaining({ tool: 'navigate_to_comment', resultStatuses: expect.arrayContaining(['seek_verified']) }),
      ]),
    });
    await close();
    const disconnected = await capabilities();
    expect(disconnected.host.dawSeek).toMatchObject({ available: false });
    expect(disconnected.tools.find(tool => tool.tool === 'navigate_to_comment')?.resultStatuses).not.toContain('seek_verified');
    const { service, openExternal } = reviewNotes(adapter);
    expect(await service.execute(request)).toMatchObject({ status: 'opened_player' });
    expect(openExternal).toHaveBeenCalledWith('https://review.test/project-link/v1-link?t=12');
  });
});
