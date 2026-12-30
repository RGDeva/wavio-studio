import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RestoreDestinations, RestoreStage, isSafeRestorePath } from './restoreArchive';
import { reserveRestoreDirectory } from './recipientHandoff';

type Pin = { choice: string; relativePath: string; role: string; fileSize: number; sha256: string };
type Manifest = { versionId: string; files: Pin[] };
export type Checkout = Manifest & { directory: string; project: Pin; daw: string; name: string };
type Deps = {
  temp: string; apiBase: string; active: () => boolean;
  request: (choice?: string) => Promise<Record<string, unknown>>;
  pick: () => Promise<string | undefined>;
  allowed: (folder: string) => boolean;
  adopt: (checkout: Checkout) => void;
};

const digest = /^[a-f0-9]{64}$/;
const daws: Record<string, string> = { '.als': 'ableton', '.flp': 'fl-studio', '.rpp': 'reaper' };
export function validPin(pin: Pin) {
  if (!pin || !Number.isSafeInteger(pin.fileSize) || pin.fileSize < 1 || pin.fileSize > 200_000_000 ||
      !digest.test(pin.choice) || !digest.test(pin.sha256) || typeof pin.relativePath !== 'string' ||
      !isSafeRestorePath(pin.relativePath) || pin.relativePath.length > 512) return false;
  const parts = pin.relativePath.split('/');
  if (!parts.every(part => /^[\p{L}\p{N}_() -][\p{L}\p{N}_(). -]*$/u.test(part) &&
      !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) return false;
  if (pin.role === 'project') return parts.length === 1 && !!daws[path.extname(pin.relativePath).toLowerCase()];
  if (pin.role === 'midi') return /\.midi?$/i.test(pin.relativePath);
  return ['audio','stem','sample'].includes(pin.role) && /\.(wav|aiff?|flac|mp3|m4a|ogg)$/i.test(pin.relativePath);
}

async function receive(deps: Deps, pin: Pin, root: string) {
  const item = await deps.request(pin.choice);
  if (!deps.active() || typeof item.signedUrl !== 'string' || item.choice !== pin.choice ||
      item.relativePath !== pin.relativePath || item.sha256 !== pin.sha256 ||
      item.fileSize !== pin.fileSize || item.role !== pin.role) throw new Error();
  const url = new URL(item.signedUrl);
  const local = ['localhost','127.0.0.1'];
  if (url.username || url.password || !(url.protocol === 'http:' && local.includes(url.hostname) &&
      local.includes(new URL(deps.apiBase).hostname) || url.protocol === 'https:' &&
      url.hostname.endsWith('.supabase.co') && url.pathname.startsWith('/storage/v1/object/sign/audio-files/'))) throw new Error();
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (response.status !== 200 || !response.body || !deps.active()) throw new Error();
  const destination = path.join(root, pin.relativePath);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const handle = await fs.promises.open(destination, 'wx', 0o600);
  const reader = response.body.getReader();
  try {
    const hash = crypto.createHash('sha256');
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > pin.fileSize || !deps.active()) throw new Error();
      hash.update(value);
      await handle.writeFile(value);
    }
    if (size !== pin.fileSize || hash.digest('hex') !== pin.sha256 || (await handle.stat()).size !== size) throw new Error();
  } finally {
    await reader.cancel().catch(() => {});
    await handle.close();
  }
}

export async function restoreShared(deps: Deps) {
  const first = await deps.request();
  if (!deps.active() || typeof first.versionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(first.versionId) ||
      !Array.isArray(first.files) || first.files.length > 100 || !first.files.every(validPin)) throw new Error();
  const { versionId, files } = first as Manifest;
  const projects = files.filter(p => p.role === 'project');
  if (projects.length !== 1 || files.reduce((sum, p) => sum + p.fileSize, 0) > 500_000_000 ||
      new Set(files.map(p => p.relativePath.toLowerCase())).size !== files.length) throw new Error();
  const project = projects[0];
  const selected = await deps.pick();
  if (!selected) return { cancelled: true };
  const picks = new RestoreDestinations();
  const folder = picks.select(deps, selected);
  const same = folder && picks.consume(deps, folder);
  if (!folder || !same || !deps.active() || !deps.allowed(folder)) throw new Error();
  const stage = new RestoreStage(deps.temp);
  try {
    for (const pin of files) await receive(deps, pin, stage.source);
    const last = await deps.request();
    if (!deps.active() || last.versionId !== versionId || JSON.stringify(last.files) !== JSON.stringify(files) ||
        !same() || !deps.allowed(folder)) throw new Error();
    const name = path.parse(project.relativePath).name + ' - V1';
    const directory = stage.publish(stage.source, () => reserveRestoreDirectory(folder, name));
    deps.adopt({ directory, versionId, files, project, name, daw: daws[path.extname(project.relativePath).toLowerCase()] });
    return { restored: true };
  } finally { stage.dispose(); }
}
