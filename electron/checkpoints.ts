import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'crypto';
import { createReadStream, createWriteStream, promises as fs, statSync } from 'fs';
import { pipeline } from 'stream/promises';
import path from 'path';
import { findPreviewCandidate } from './adapters/common';

export interface CheckpointStatus {
  state: 'none' | 'saved' | 'queued' | 'syncing' | 'synced' | 'retry';
  modifiedAt: string | null;
  render: 'missing' | 'stale' | 'current';
}
export interface InviteDraft {
  scope: 'room' | 'review' | 'release';
  identifier: string;
  role: 'view' | 'comment';
  canContribute: boolean;
  versionId?: string;
  allowDownload?: boolean;
}

type Db = Database.Database;
interface Project { file_path: string; modified_at: string; project_asset_checksum: string | null; project_asset_id: string | null }
interface Snapshot { id: string; checksum: string; modified_at: string; status: string | null }
function project(db: Db, id: string) {
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(id) as Project | undefined;
  if (!row) throw new Error('Unknown project');
  return row;
}
export function latestCheckpoint(db: Db, id: string) {
  return db.prepare(`SELECT c.*, q.status FROM private_checkpoints c LEFT JOIN sync_queue q ON q.id=c.id
    WHERE c.project_id=? ORDER BY c.rowid DESC LIMIT 1`).get(id) as Snapshot | undefined;
}
export function checkpointPath(db: Db, checksum: string) {
  if (!/^[a-f0-9]{64}$/.test(checksum)) throw new Error('Invalid checkpoint digest');
  return path.join(path.dirname(db.name), '.checkpoints', checksum);
}
export function checkpointStatus(db: Db, id: string): CheckpointStatus {
  const row = project(db, id);
  const snapshot = latestCheckpoint(db, id);
  const files = db.prepare("SELECT file_path, modified_at FROM files WHERE project_id=? AND COALESCE(local_status,'') != 'missing' AND COALESCE(role,'') NOT IN ('stem','sample')").all(id) as {file_path:string; modified_at:string}[];
  const { dir, name } = path.parse(row.file_path);
  const candidate = () => findPreviewCandidate(files, dir, 'latest-mix', name);
  let mix = candidate();
  while (mix) {
    const stats = statSync(mix.file_path, { throwIfNoEntry: false });
    if (stats?.isFile() && stats.size > 0) break;
    files.splice(files.indexOf(mix), 1);
    mix = candidate();
  }
  const modifiedAt = row.modified_at;
  const render = !mix ? 'missing' : Date.parse(mix.modified_at) >= Date.parse(modifiedAt) ? 'current' : 'stale';
  const status = snapshot?.status;
  const state = !snapshot ? 'none' : snapshot.modified_at !== modifiedAt ? 'saved' :
    status === 'uploading' ? 'syncing' : status === 'pending' ? 'queued' :
    status === 'failed' || status === 'retrying' || status === 'cancelled' ? 'retry' :
    row.project_asset_id && row.project_asset_checksum === snapshot.checksum ? 'synced' : 'saved';
  return { state, modifiedAt, render };
}

// Pin bytes outside watched folders before making work visible to the queue.
export async function saveCheckpoint(db: Db, id: string, active: () => boolean, retry = false) {
  const source = project(db, id).file_path;
  const before = await fs.lstat(source);
  if (!before.isFile() || !before.size) throw new Error('Save a DAW file first');
  const job = randomUUID();
  const dir = path.join(path.dirname(db.name), '.checkpoints');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, job);
  try {
    const hash = createHash('sha256');
    const input = createReadStream(source);
    input.on('data', chunk => hash.update(chunk));
    await pipeline(input, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    const checksum = hash.digest('hex');
    const destination = checkpointPath(db, checksum);
    const assertStable = () => {
      if (!active() || !db.open) throw new Error('Checkpoint session ended');
      const after = statSync(source);
      if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
        throw new Error('Project changed during save. Try again.');
    };
    assertStable();
    await fs.rename(temp, destination);
    assertStable();
    const modified = before.mtime.toISOString();
    const now = new Date().toISOString();
    db.transaction(() => {
      const row = project(db, id);
      if (row.file_path !== source) throw new Error('Project moved');
      const previous = latestCheckpoint(db, id);
      const synced = !!row.project_asset_id && row.project_asset_checksum === checksum;
      db.prepare('UPDATE projects SET file_size=?, modified_at=?, sync_status=? WHERE id=?').run(before.size, modified, synced ? 'synced' : 'pending', id);
      if (previous?.checksum === checksum) {
        db.prepare('UPDATE private_checkpoints SET modified_at=? WHERE id=?').run(modified, previous.id);
        if (retry && ['failed','cancelled','retrying'].includes(previous.status ?? '')) {
          db.prepare("UPDATE sync_queue SET status='pending', retries=0, next_retry_at=NULL, error_message=NULL WHERE id=?").run(previous.id);
        }
        if (previous.status || synced) return;
      }
      const inserted = db.prepare(`INSERT OR IGNORE INTO versions (id,project_id,file_path,file_size,checksum,label,created_at)
        VALUES (?,?,?,?,?,'Private checkpoint',?)`).run(job, id, destination, before.size, checksum, now);
      if (inserted.changes) db.prepare('UPDATE projects SET version_count=version_count+1 WHERE id=?').run(id);
      db.prepare('INSERT INTO private_checkpoints(id,project_id,checksum,modified_at) VALUES (?,?,?,?)').run(job,id,checksum,modified);
      if (!previous && synced) return;
      db.prepare(`INSERT INTO sync_queue(id,project_id,file_id,file_name,type,priority,created_at)
        VALUES (?,?,?,?,'checkpoint',8,?)`).run(job,id,job,path.basename(source),now);
    })();
    return checkpointStatus(db, id);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

export function inviteDraft(db: Db, owner: string | null, id: string, draft?: InviteDraft | null): InviteDraft | null {
  if (!owner) throw new Error('Sign in to manage invite drafts');
  project(db,id);
  if (draft === null) db.prepare('DELETE FROM invite_drafts WHERE owner=? AND project_id=?').run(owner,id);
  else if (draft !== undefined) {
    if (!['room','review','release'].includes(draft.scope) || !['view','comment'].includes(draft.role) ||
      typeof draft.identifier !== 'string' || draft.identifier.length > 320 || typeof draft.canContribute !== 'boolean' ||
      (draft.versionId !== undefined && typeof draft.versionId !== 'string') ||
      (draft.allowDownload !== undefined && typeof draft.allowDownload !== 'boolean')) throw new Error('Invalid invitation scope');
    const {scope,identifier,role,canContribute,versionId,allowDownload} = draft;
    db.prepare('INSERT OR REPLACE INTO invite_drafts(owner,project_id,draft) VALUES (?,?,?)')
      .run(owner,id,JSON.stringify({scope,identifier,role,canContribute,versionId,allowDownload}));
  }
  const row = db.prepare('SELECT draft FROM invite_drafts WHERE owner=? AND project_id=?').get(owner,id) as {draft:string}|undefined;
  return row ? JSON.parse(row.draft) : null;
}
