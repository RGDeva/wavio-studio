import { createServer, type Socket } from 'node:net';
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

async function fakeLive(reply: (request: Record<string, unknown>) => Record<string, unknown> | undefined) {
  const commands: unknown[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let line = '';
    socket.setEncoding('utf8');
    socket.on('data', data => {
      line += data;
      if (!line.endsWith('\n')) return;
      const body = JSON.parse(line);
      commands.push(body);
      const response = reply(body);
      if (response) socket.end(JSON.stringify({ protocol, ok: true, ...response }) + '\n');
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
  return { adapter: createAbletonNoteSeek(address.port, 200), commands, close };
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
    seekAbleton: (_projectId, seconds, current) => adapter.seekAndPlay(setPath, seconds, current),
  });
  return { service, openExternal, changeSession: () => generation++ };
}

describe('Ableton note seek', () => {
  it('converts the resolved note to Live beats and verifies playback instead of opening Wavi', async () => {
    const { adapter, commands } = await fakeLive(({ command }) => command === 'get_state'
      ? { tempo: 120 } : { current_song_time: 24.1, is_playing: true });
    const { service, openExternal } = reviewNotes(adapter);
    expect(await service.execute(request)).toMatchObject({
      status: 'seek_verified', target: 'ableton', note: { ...note, versionId: 'published-v1' },
    });
    expect(commands).toEqual([
      { protocol, command: 'get_state' },
      { protocol, command: 'seek_play', set_path: setPath, tempo: 120, beats: 24 },
    ]);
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
