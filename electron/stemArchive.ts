import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import * as yauzl from 'yauzl';
import { checkRecipientArchive, recipientPath, type RecipientFile } from './recipientHandoff';
import { collectPortableAssets } from './crossDaw';

const MAX = 500_000_000;
const SINGLE = 200_000_000;

export function allowedStems(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 500) throw Error('Invalid package size.');
  const files: RecipientFile[] = value;
  for (const file of files) {
    if (!file || typeof file.file_name !== 'string' || !file.file_name ||
        (file.relative_path != null && typeof file.relative_path !== 'string') ||
        typeof file.role !== 'string' || /[\\:\x00-\x1f]/.test(recipientPath(file)) ||
        recipientPath(file).length > 1024 || recipientPath(file).split('/').length > 64) throw Error('Invalid package entry.');
  }
  checkRecipientArchive(files, []);
  const assets = files.map(f => ({ relativePath: recipientPath(f), role: f.role! }));
  const stems = new Set(collectPortableAssets(assets).stems);
  const result = new Map<string, RecipientFile>();
  for (const f of files) {
    const name = recipientPath(f);
    if (!stems.has(name) || !/\.wav$/i.test(name) ||
        !(f.role === 'stem' || /(^|\/)(stems?|tracks?|multitrack)\//i.test(name))) continue;
    if (typeof f.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(f.sha256) ||
        !Number.isSafeInteger(f.file_size) || f.file_size! < 44 || f.file_size! > SINGLE) {
      throw Error('WAV stems need a pinned size and checksum.');
    }
    result.set(name, f);
  }
  if (!result.size) throw Error('No verified WAV stems available.');
  return result;
}

export async function downloadPack(response: Response, destination: string) {
  if (!response.ok || !response.body) throw Error('Package download denied or unavailable.');
  const reader = response.body.getReader();
  const file = await fs.promises.open(destination, 'wx', 0o600);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > MAX) throw Error('Package exceeds 500 MB.');
      await file.writeFile(value);
    }
  } finally {
    await file.close();
    await reader.cancel().catch(() => {});
  }
}

// Archive names are lookup keys only. Never materialize a project, XML, plugin or nested archive.
export async function extractStems(zipPath: string, root: string, files: RecipientFile[]) {
  const wanted = allowedStems(files);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(zipPath, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
      (err, file) => err ? reject(err) : resolve(file!)));
  const extracted: Array<RecipientFile & { label: string }> = [];
  const entries: string[] = [];
  let total = 0;
  async function read(entry: yauzl.Entry) {
    const name = entry.fileName;
    const kind = (entry.externalFileAttributes >>> 16) & 0xf000;
    if (++count > 10000 || name.length > 1024 || (kind && kind !== (name.endsWith('/') ? 0x4000 : 0x8000)) ||
        entry.isEncrypted() || entry.uncompressedSize > SINGLE ||
        entry.uncompressedSize > 200 * entry.compressedSize || (total += entry.uncompressedSize) > MAX) {
      throw Error('Unsafe or oversized archive entry.');
    }
    entries.push(name);
    const file = wanted.get(name);
    if (!file) return;
    if (entry.uncompressedSize !== file.file_size) throw Error('Stem size mismatch.');
    const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
      zip.openReadStream(entry, (err, s) => err ? reject(err) : resolve(s!)));
    const hash = createHash('sha256');
    const local = 'Stem-' + (extracted.length + 1) + '.wav';
    let bytes = 0;
    await pipeline(stream, new Transform({ transform(chunk, _, cb) {
      if ((bytes += chunk.length) > entry.uncompressedSize) return cb(Error('Oversized WAV.'));
      hash.update(chunk);
      cb(null, chunk);
    } }), fs.createWriteStream(path.join(root, local), { flags: 'wx', mode: 0o600 }));
    if (bytes !== file.file_size || hash.digest('hex') !== file.sha256) throw Error('Stem checksum mismatch.');
    const label = path.posix.basename(name).slice(0, -4).replace(/[^\p{L}\p{N} _().-]/gu, '').slice(0, 80);
    extracted.push({ file_name: local, label, sha256: file.sha256, file_size: bytes, role: 'stem' });
    wanted.delete(name);
  }
  let count = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject);
      zip.on('entry', entry => void read(entry).then(() => zip.readEntry()).catch(reject));
      zip.on('end', resolve);
      zip.readEntry();
    });
    checkRecipientArchive(files, entries);
    if (wanted.size) throw Error('Missing WAV stems.');
    return extracted;
  } finally {
    zip.close();
  }
}
