import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function requestPath(root: string) {
  return root + '.archive-request';
}

export function requestProfileArchive(root: string, pid = process.pid) {
  const suffix = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();
  const request = requestPath(root);
  const pending = request + '-' + suffix;
  writeFileSync(pending, JSON.stringify({ pid, suffix }), { flag: 'wx', mode: 0o600 });
  renameSync(pending, request);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function cleanProfileFlag(root: string) {
  return path.join(root, '.legacy-profile-archived');
}

export function shouldSkipAutoDiscovery(root: string): boolean {
  return existsSync(cleanProfileFlag(root));
}

export function archiveRequestedProfile(root: string, isAlive = processIsAlive): 'none' | 'busy' | 'archived' {
  const request = requestPath(root);
  let raw: string;
  try {
    raw = readFileSync(request, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw error;
  }
  const { pid, suffix } = JSON.parse(raw);
  if (!Number.isSafeInteger(pid) || pid < 1 || typeof suffix !== 'string' || !/^[\dTZ-]+-[0-9a-f-]{36}$/.test(suffix)) {
    throw new Error('Invalid profile archive request.');
  }
  if (isAlive(pid)) return 'busy';
  const archive = root + '.archive-' + suffix;
  if (!existsSync(archive)) renameSync(root, archive);
  mkdirSync(root, { mode: 0o700, recursive: true });
  writeFileSync(cleanProfileFlag(root), '', { mode: 0o600 });
  try {
    unlinkSync(request);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return 'archived';
}
