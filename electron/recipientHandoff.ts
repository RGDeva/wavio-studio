import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { isSafeRestorePath } from './restoreArchive';
import { planPortableHandoff, type HandoffInput } from './portablePackage';
import { materializeHandoff } from './portableMaterialize';

const FL_STEM_REQUIRED = 'Preparing for FL Studio requires at least one importable WAV stem. A mixdown or project file alone is not enough.';

export interface RecipientFile {
  file_name: string;
  relative_path?: string;
  sha256?: string;
  file_size?: number;
  role?: string;
}

export function recipientPath(file: RecipientFile): string {
  return (file.relative_path ?? file.file_name).replace(/\/$/, '');
}

export function checkRecipientArchive(files: RecipientFile[], entries: string[]): void {
  const allowed = new Set<string>();
  const parents = new Set<string>();
  for (const file of files) {
    const relative = recipientPath(file);
    if (!relative || relative === '.' || relative.includes('\\') || !isSafeRestorePath(relative) ||
        path.posix.normalize(relative) !== relative || allowed.has(relative)) {
      throw new Error('The authorized manifest contains an invalid or duplicate path.');
    }
    allowed.add(relative);
    for (let dir = path.posix.dirname(relative); dir !== '.'; dir = path.posix.dirname(dir)) parents.add(dir);
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    const relative = entry.replace(/\/$/, '');
    if (seen.has(relative) || !(allowed.has(relative) || (entry.endsWith('/') && parents.has(relative)))) {
      throw new Error('The archive contains entries outside the authorized manifest or duplicate entries.');
    }
    seen.add(relative);
  }
}

export function resolveRecipientFile(root: string, relative: string): string {
  let resolved = root;
  for (const part of relative.split('/')) {
    resolved = path.join(resolved, part);
    if (fs.lstatSync(resolved).isSymbolicLink()) throw new Error('Symbolic links are not allowed in restored projects.');
  }
  return resolved;
}

export function reserveRestoreDirectory(parent: string, name: string): string {
  const root = path.join(parent, name);
  try {
    fs.mkdirSync(root, { mode: 0o700 });
    return root;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return fs.mkdtempSync(`${root}-`);
  }
}

export function buildRecipientHandoff(
  input: Omit<HandoffInput, 'assets' | 'targetDawId'> & { targetDawId?: 'fl-studio' | 'reaper' },
  files: RecipientFile[],
) {
  const plan = planPortableHandoff({
    ...input,
    targetDawId: input.targetDawId ?? null,
    assets: files.filter(file => file.role !== 'directory').map(file => {
      const relativePath = recipientPath(file);
      return {
        absolutePath: resolveRecipientFile(input.sourceProjectDir, relativePath),
        relativePath,
        role: file.role ?? 'unknown',
        fileSize: file.file_size ?? undefined,
        sha256: file.sha256 || null,
      };
    }),
  });
  const isFlHandoff = input.targetDawId === 'fl-studio';
  const isWavStem = (copy: { bucket: string; to: string }) => copy.bucket === 'stems' && path.extname(copy.to).toLowerCase() === '.wav';
  if (!plan.refusal) {
    if (isFlHandoff && !plan.copies.some(isWavStem)) throw new Error(FL_STEM_REQUIRED);
    if (!plan.copies.length) throw new Error('This link has no files usable in a portable handoff.');
  }
  const result = materializeHandoff(plan, {
    mkdirSync: fs.mkdirSync,
    readFileSync: fs.readFileSync,
    writeFileSync: (p, data, encoding) => fs.writeFileSync(p, data, { encoding, flag: 'wx' }),
    statSync: fs.statSync,
    sha256: data => createHash('sha256').update(data).digest('hex'),
  });
  if (isFlHandoff && result.ok && !result.verified.some(file => isWavStem(file) && file.sampleRate)) {
    return { ...result, ok: false, error: FL_STEM_REQUIRED };
  }
  return result;
}
