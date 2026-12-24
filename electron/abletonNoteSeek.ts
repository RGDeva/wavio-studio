import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PROTOCOL = 'wavi-ableton-note-seek/1';
const HOST = '127.0.0.1';
const PORT = 47822;
const TOKEN_PATH = join(homedir(), '.wavi', 'ableton-token');
const HEX_32 = /^[a-f0-9]{64}$/;
const PLAYBACK_POLL_MS = 50;
const PLAYBACK_VERIFY_MS = 1_500;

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

export function createDawRequest(port: number, tokenPath: string, protocol: string, timeoutMs = 1_200) {
  async function request(
    command: Record<string, unknown>, current = () => true, maxWaitMs = timeoutMs,
  ): Promise<Record<string, unknown> | null> {
    const token = readOrCreateToken(tokenPath);
    if (!token) return null;
    const nonce = command.command === 'control' ? randomBytes(16).toString('hex') : undefined;
    return new Promise(resolve => {
      const socket = createConnection({ host: HOST, port });
      const timer = setTimeout(() => finish(null), maxWaitMs);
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
        if (Buffer.byteLength(response) > (command.command === 'control' ? 16384 : 4096)) return finish(null);
        const newline = response.indexOf('\n');
        if (newline === -1) return;
        try {
          const frame = JSON.parse(response.slice(0, newline));
          if (response.length !== newline + 1) return finish(null);
          response = '';
          if (challenge === undefined) {
            if (typeof frame?.challenge !== 'string' || !HEX_32.test(frame.challenge) || !current()) return finish(null);
            challenge = frame.challenge;
            const payload = JSON.stringify({ protocol, ...command, nonce });
            socket.write(JSON.stringify({ payload, mac: sign('request', payload).toString('hex') }) + '\n');
            return;
          }
          if (typeof frame?.payload !== 'string' || typeof frame.mac !== 'string' || !HEX_32.test(frame.mac) ||
              !timingSafeEqual(sign('response', frame.payload), Buffer.from(frame.mac, 'hex'))) return finish(null);
          const parsed = JSON.parse(frame.payload);
          finish(parsed?.protocol === protocol && parsed.ok === true && (!nonce || parsed.nonce === nonce) ? parsed : null);
        } catch {
          finish(null);
        }
      });
    });
  }

  return request;
}

export function createAbletonNoteSeek(port = PORT, timeoutMs = 1_200, tokenPath = TOKEN_PATH) {
  const request = createDawRequest(port, tokenPath, PROTOCOL, timeoutMs);
  return {
    async isConnected() {
      return (await request({ command: 'ping' })) !== null;
    },
    async matchesSet(setPath: string, current: () => boolean) {
      if (!current() || !isAbsolute(setPath) || extname(setPath).toLowerCase() !== '.als') return false;
      const state = await request({ command: 'matches_set', set_path: setPath }, current);
      return current() && state?.matches === true;
    },
    async seekAndPlay(setPath: string, seconds: number, current: () => boolean) {
      if (!isAbsolute(setPath) || extname(setPath).toLowerCase() !== '.als' ||
          !finite(seconds) || seconds < 0 || !current()) return false;
      const state = await request({ command: 'get_state' }, current);
      if (!state || !positive(state.tempo) || !current()) return false;
      const beats = seconds * state.tempo / 60;
      if (!finite(beats)) return false;
      const seekStarted = performance.now();
      if (!await request({ command: 'seek_play', set_path: setPath, tempo: state.tempo, beats }, current)) return false;

      const deadline = performance.now() + PLAYBACK_VERIFY_MS;
      while (current() && performance.now() < deadline) {
        await delay(Math.min(PLAYBACK_POLL_MS, deadline - performance.now()));
        const remaining = deadline - performance.now();
        if (remaining <= 0 || !current()) break;
        const playback = await request({ command: 'get_state' }, current, Math.min(timeoutMs, remaining));
        const now = performance.now();
        const advanced = (now - seekStarted) * state.tempo / 60_000;
        if (now <= deadline && current() && playback?.is_playing === true && finite(playback.current_song_time) &&
            playback.current_song_time >= beats - 0.01 && playback.current_song_time <= beats + advanced + 0.5) {
          return true;
        }
      }
      return false;
    },
  };
}
