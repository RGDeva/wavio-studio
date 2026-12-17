import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { requestFlRoomTransport } from './adapters/flMidi';

interface PinnedNote {
  cloudProjectId: string;
  versionId: string;
  filePath: string;
  seconds: number;
}

interface Mapping {
  cloudProjectId: string;
  versionId: string;
  flpSha256: string;
  projectTitle: string;
  mixStartSeconds: number;
  constantBpm: number;
  ppq: number;
}

function parseMapping(input: unknown): Mapping | null {
  if (!input || typeof input !== 'object') return null;
  const m = input as Mapping;
  return typeof m.cloudProjectId === 'string' && typeof m.versionId === 'string' &&
    typeof m.flpSha256 === 'string' && /^[a-f0-9]{64}$/.test(m.flpSha256) &&
    typeof m.projectTitle === 'string' && /^WAVI-[a-f0-9]{24}$/.test(m.projectTitle) &&
    Number.isFinite(m.mixStartSeconds) && m.mixStartSeconds >= 0 &&
    Number.isFinite(m.constantBpm) && m.constantBpm >= 10 && m.constantBpm <= 999 &&
    Number.isInteger(m.ppq) && m.ppq >= 1 && m.ppq <= 960 ? m : null;
}

export function createFlRoomSeek({
  request = requestFlRoomTransport,
  loadMapping = async () => {
    const path = process.env.WAVI_FL_ROOM_MAPPING;
    return path && isAbsolute(path) ? JSON.parse(await readFile(path, 'utf8')) as unknown : null;
  },
  pause = delay,
  now = () => performance.now(),
} = {}) {
  let busy = false;
  return async (note: PinnedNote, current: () => boolean): Promise<boolean> => {
    if (busy || !current() || !isAbsolute(note.filePath) || extname(note.filePath).toLowerCase() !== '.flp' ||
        !Number.isFinite(note.seconds) || note.seconds < 0) return false;
    busy = true;
    try {
      const mapping = parseMapping(await loadMapping());
      if (!mapping || mapping.cloudProjectId !== note.cloudProjectId || mapping.versionId !== note.versionId) return false;
      const ticksPerSecond = mapping.constantBpm * mapping.ppq / 60;
      const tick = Math.round((mapping.mixStartSeconds + note.seconds) * ticksPerSecond);
      if (!Number.isSafeInteger(tick) || tick > 0xFFFFFF) return false;

      const before = await stat(note.filePath);
      if (!before.isFile()) return false;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(note.filePath)) hash.update(chunk);
      const after = await stat(note.filePath);
      if (hash.digest('hex') !== mapping.flpSha256 ||
          before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || !current()) return false;

      const nonce = randomBytes(8).toString('hex');
      const target = [nonce, mapping.projectTitle, mapping.constantBpm, mapping.ppq, tick].join(':');
      if (await request('arm:' + target) !== 'ready' || !current()) return false;
      const started = now();
      if (await request('go:' + target) !== 'set:' + tick || !current()) return false;
      await pause(100);
      if (!current()) return false;
      const state = await request('state:' + target);
      const elapsed = now() - started;
      const observed = /^1:(\d+)$/.exec(state ?? '');
      if (!observed || elapsed > 2000) return false;
      const position = Number(observed[1]);
      return position > tick && position <= tick + Math.ceil(elapsed * ticksPerSecond / 1000) + 2;
    } catch {
      return false;
    } finally {
      busy = false;
    }
  };
}
