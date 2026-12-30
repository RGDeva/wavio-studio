import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

type Audio = { fileName: string; fileSize: number; sha256: string; choice: string };
type Deps = {
  account: string;
  active: () => boolean;
  request: (choice?: string) => Promise<Record<string, unknown>>;
  pickFolder: (name: string) => Promise<string | undefined>;
  projectFiles: () => string[];
  apiBase: string;
};

function valid(value: unknown): value is Audio {
  const item = value as Audio;
  return !!item && typeof item.fileName === 'string' && item.fileName.length <= 255 &&
    /^[^./\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069][^/\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]*\.(wav|aiff?|flac|mp3|m4a|ogg)$/i.test(item.fileName) &&
    Number.isSafeInteger(item.fileSize) && item.fileSize > 0 && item.fileSize <= 200_000_000 &&
    typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) &&
    typeof item.choice === 'string' && /^[a-f0-9]{64}$/.test(item.choice);
}

function audioHeader(name: string, data: Buffer) {
  const tag = data.toString('latin1', 0, 4);
  switch (path.extname(name).toLowerCase()) {
    case '.wav': return ['RIFF', 'RF64'].includes(tag) && data.toString('latin1', 8, 12) === 'WAVE';
    case '.aif':
    case '.aiff': return tag === 'FORM' && ['AIFF', 'AIFC'].includes(data.toString('latin1', 8, 12));
    case '.flac': return tag === 'fLaC';
    case '.ogg': return tag === 'OggS';
    case '.mp3': return tag.startsWith('ID3') || (data[0] === 255 && (data[1] & 224) === 224);
    case '.m4a': return data.toString('latin1', 4, 8) === 'ftyp';
    default: return false;
  }
}

function insideProject(folder: string, files: string[]) {
  return files.some(file => {
    const root = fs.realpathSync(path.dirname(file));
    const relative = path.relative(root, folder);
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
  });
}

const unavailable = { error: 'Could not verify the accepted audio. Nothing saved.' };

export async function acceptedAudio(deps: Deps, choice?: string) {
  try {
    const list = await deps.request();
    if (!deps.active() || list.accountId !== deps.account || !Array.isArray(list.audio) || !list.audio.every(valid)) return unavailable;
    const audio: Audio[] = list.audio;
    if (choice === undefined) {
      return { audio: audio.map(({ fileName, fileSize, choice }) => ({ fileName, fileSize, choice })) };
    }
    const item = audio.find(row => row.choice === choice);
    if (!item) return unavailable;
    const selected = await deps.pickFolder(item.fileName);
    if (!selected) return { cancelled: true };
    if (!deps.active()) return unavailable;
    const folder = fs.realpathSync(selected);
    const files = deps.projectFiles();
    if (!files.length || insideProject(folder, files)) return { error: 'Choose a folder outside the original project.' };
    const target = path.join(folder, item.fileName);
    const response = await download(deps, item);
    if (!response) return unavailable;
    const temp = path.join(folder, '.wavi-' + randomUUID() + '.part');
    const file = await fs.promises.open(temp, 'wx', 0o600);
    try {
      if (!await verifyStream(deps, item, response, chunk => file.writeFile(chunk))) return unavailable;
      await file.sync();
      const stats = await file.stat();
      const staged = fs.lstatSync(temp);
      if (!deps.active() || stats.size !== item.fileSize || staged.ino !== stats.ino || staged.dev !== stats.dev ||
          fs.realpathSync(folder) !== folder || insideProject(folder, files)) return unavailable;
      // Publish only verified bytes. Unlike rename, link cannot replace even a dangling symlink.
      fs.linkSync(temp, target);
      return { saved: item.fileName };
    } finally {
      await file.close().catch(() => {});
      await fs.promises.unlink(temp).catch(() => {});
    }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EEXIST'
      ? { error: 'A file with that name already exists. Choose another folder.' } : unavailable;
  }
}

type ReaderDeps = Pick<Deps, 'account' | 'active' | 'request' | 'apiBase'>;

async function download(deps: ReaderDeps, item: Audio) {
  const signed = await deps.request(item.choice);
  if (!deps.active() || signed.accountId !== deps.account || typeof signed.signedUrl !== 'string' ||
      signed.choice !== item.choice || signed.sha256 !== item.sha256 || signed.fileSize !== item.fileSize ||
      signed.fileName !== item.fileName) return null;
  const url = new URL(signed.signedUrl);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) && ['localhost', '127.0.0.1'].includes(new URL(deps.apiBase).hostname);
  if (url.username || url.password || !(local && url.protocol === 'http:' ||
      url.protocol === 'https:' && url.hostname.endsWith('.supabase.co') &&
      url.pathname.startsWith('/storage/v1/object/sign/audio-files/'))) return null;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (response.status !== 200 || !response.body || !deps.active()) return null;
  return response.body;
}

async function verifyStream(deps: ReaderDeps, item: Audio, stream: ReadableStream<Uint8Array>,
  write: (chunk: Uint8Array, offset: number) => Promise<void> | void) {
  const hash = createHash('sha256');
  let size = 0;
  const header = Buffer.alloc(12);
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!deps.active() || size + value.length > item.fileSize) return false;
      if (size < header.length) header.set(value.subarray(0, header.length - size), size);
      size += value.length;
      hash.update(value);
      await write(value, size - value.length);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (size !== item.fileSize || hash.digest('hex') !== item.sha256 || !audioHeader(item.fileName, header)) return false;
  return deps.active();
}

export async function pendingWav(deps: ReaderDeps, choice?: string) {
  const failed = { error: 'Could not verify this pending WAV. Reopen Versions to retry.' };
  const list = async () => {
    const result = await deps.request();
    if (!deps.active() || result.accountId !== deps.account || !Array.isArray(result.audio) ||
        !result.audio.every(item => valid(item) && /\.wav$/i.test(item.fileName))) return null;
    return result.audio as Audio[];
  };
  try {
    const audio = await list();
    if (!audio) return failed;
    if (choice === undefined) return { audio: audio.map(({ fileName, fileSize, choice }) => ({ fileName, fileSize, choice })) };
    const item = audio.find(row => row.choice === choice);
    if (!item) return failed;
    const stream = await download(deps, item);
    if (!stream) return failed;
    const bytes = new Uint8Array(item.fileSize);
    if (!await verifyStream(deps, item, stream, (chunk, offset) => bytes.set(chunk, offset))) return failed;
    // A withdrawal or account change during download invalidates the preview.
    const current = await list();
    if (!deps.active() || !current?.some(row => row.choice === choice && row.sha256 === item.sha256 &&
        row.fileName === item.fileName && row.fileSize === item.fileSize)) return failed;
    return { wav: bytes.buffer };
  } catch {
    return failed;
  }
}
