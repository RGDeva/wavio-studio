import { createConnection } from 'node:net';
import { extname, isAbsolute } from 'node:path';

const PROTOCOL = 'wavi-ableton-note-seek/1';
const HOST = '127.0.0.1';
const PORT = 47822;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const positive = (value: unknown): value is number => finite(value) && value > 0;

export function createAbletonNoteSeek(port = PORT, timeoutMs = 1_200) {
  function request(command: Record<string, unknown>, current = () => true): Promise<Record<string, unknown> | null> {
    return new Promise(resolve => {
      const socket = createConnection({ host: HOST, port });
      const timer = setTimeout(() => finish(null), timeoutMs);
      let response = '';
      function finish(value: Record<string, unknown> | null) {
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      }
      socket.setEncoding('utf8');
      socket.once('connect', () => {
        if (current()) socket.write(JSON.stringify({ protocol: PROTOCOL, ...command }) + '\n');
        else finish(null);
      });
      socket.on('error', () => finish(null));
      socket.on('close', () => finish(null));
      socket.on('data', chunk => {
        response += chunk;
        if (Buffer.byteLength(response) > 4096) return finish(null);
        const newline = response.indexOf('\n');
        if (newline === -1) return;
        try {
          const parsed = JSON.parse(response.slice(0, newline));
          finish(parsed?.protocol === PROTOCOL && parsed.ok === true ? parsed : null);
        } catch {
          finish(null);
        }
      });
    });
  }

  return {
    async isConnected() {
      return (await request({ command: 'ping' })) !== null;
    },
    async seekAndPlay(setPath: string, seconds: number, current: () => boolean) {
      if (!isAbsolute(setPath) || extname(setPath).toLowerCase() !== '.als' ||
          !finite(seconds) || seconds < 0 || !current()) return false;
      const state = await request({ command: 'get_state' });
      if (!state || !positive(state.tempo) || !current()) return false;
      const beats = seconds * state.tempo / 60;
      if (!finite(beats)) return false;
      const result = await request({ command: 'seek_play', set_path: setPath, tempo: state.tempo, beats }, current);
      return result?.is_playing === true && finite(result.current_song_time) &&
        Math.abs(result.current_song_time - beats) <= 0.5;
    },
  };
}
