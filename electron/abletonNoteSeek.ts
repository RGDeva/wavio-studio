import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join } from 'node:path';

const PROTOCOL = 'wavi-ableton-note-seek/1';
const HOST = '127.0.0.1';
const PORT = 47822;
const TOKEN_PATH = join(homedir(), '.wavi', 'ableton-token');
const HEX_32 = /^[a-f0-9]{64}$/;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const positive = (value: unknown): value is number => finite(value) && value > 0;

function readOrCreateToken(path: string): string | null {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size !== 64 || (info.mode & 0o777) !== 0o600 ||
          info.uid !== process.getuid?.()) return null;
      const buffer = Buffer.alloc(64);
      if (readSync(fd, buffer, 0, buffer.length, 0) !== buffer.length) return null;
      const token = buffer.toString('utf8');
      return HEX_32.test(token) ? token : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function createAbletonNoteSeek(port = PORT, timeoutMs = 1_200, tokenPath = TOKEN_PATH) {
  async function request(command: Record<string, unknown>, current = () => true): Promise<Record<string, unknown> | null> {
    const token = readOrCreateToken(tokenPath);
    if (!token) return null;
    return new Promise(resolve => {
      const socket = createConnection({ host: HOST, port });
      const timer = setTimeout(() => finish(null), timeoutMs);
      let response = '';
      let challenge: string | undefined;
      const sign = (direction: string, payload: string) =>
        createHmac('sha256', token).update(direction).update(challenge!).update(payload).digest();
      function finish(value: Record<string, unknown> | null) {
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      }
      socket.setEncoding('utf8');
      socket.on('error', () => finish(null));
      socket.on('close', () => finish(null));
      socket.on('data', chunk => {
        response += chunk;
        if (Buffer.byteLength(response) > 4096) return finish(null);
        const newline = response.indexOf('\n');
        if (newline === -1) return;
        try {
          const frame = JSON.parse(response.slice(0, newline));
          if (response.length !== newline + 1) return finish(null);
          response = '';
          if (challenge === undefined) {
            if (typeof frame?.challenge !== 'string' || !HEX_32.test(frame.challenge) || !current()) return finish(null);
            challenge = frame.challenge;
            const payload = JSON.stringify({ protocol: PROTOCOL, ...command });
            socket.write(JSON.stringify({ payload, mac: sign('request', payload).toString('hex') }) + '\n');
            return;
          }
          if (typeof frame?.payload !== 'string' || typeof frame.mac !== 'string' || !HEX_32.test(frame.mac) ||
              !timingSafeEqual(sign('response', frame.payload), Buffer.from(frame.mac, 'hex'))) return finish(null);
          const parsed = JSON.parse(frame.payload);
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
