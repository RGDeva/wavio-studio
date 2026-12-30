import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { enqueueSyncItemIdempotent, getDb } from './db';

type Pin = { project_id: string; file_id: string; file_path: string; original: string; account: string };

export function checkoutPins(projectId: string): Pin[] {
  return getDb().prepare('SELECT * FROM checkout_pins WHERE project_id=?').all(projectId) as Pin[];
}

export function pinCheckout(projectId: string, account: string) {
  getDb().prepare(`INSERT INTO checkout_pins(project_id,file_id,file_path,original,account)
    SELECT project_id,id,file_path,checksum,? FROM files WHERE project_id=?`).run(account, projectId);
}

export function safeCheckoutFile(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 200_000_000 ||
      fs.realpathSync(file) !== file) throw new Error('Unsafe checkout file');
  return stat;
}

export function eligibleEdits<T extends { id: string; file_path: string; checksum?: string }>(files: T[], pins: Pin[]) {
  return files.filter(file => pins.some(pin => pin.file_id === file.id && pin.file_path === file.file_path &&
    file.checksum && pin.original !== file.checksum));
}

// Never add an invitation checkout to the recursive library scanner.
const subscriptions = new Map<string, () => void>();
export function stopCheckoutEdits() {
  for (const stop of subscriptions.values()) stop();
  subscriptions.clear();
}

export function watchCheckoutEdits(account: string, notify: (projectId: string) => void) {
  const pins = getDb().prepare('SELECT * FROM checkout_pins WHERE account=?').all(account) as Pin[];
  for (const pin of pins) {
    const file = pin.file_path;
    if (subscriptions.has(file)) continue;
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    const schedule = () => {
      const request = ++generation;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const before = safeCheckoutFile(file);
          const hash = crypto.createHash('sha256');
          for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
          const checksum = hash.digest('hex');
          const after = safeCheckoutFile(file);
          if (request !== generation || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) return;
          const db = getDb();
          const changed = db.transaction(() => {
            const now = new Date().toISOString();
            const result = db.prepare(`UPDATE files SET checksum=?, file_size=?, modified_at=?,
              cloud_asset_id=NULL, cloud_url=NULL, sync_status='pending', bpm=NULL, key_note=NULL, duration=NULL
              WHERE id=? AND project_id=? AND file_path=? AND checksum IS NOT ?`)
              .run(checksum, after.size, now, pin.file_id, pin.project_id, file, checksum);
            if (!result.changes) return false;
            if (checksum !== pin.original) enqueueSyncItemIdempotent({
              id: crypto.randomUUID(), project_id: pin.project_id, file_id: pin.file_id,
              file_name: path.basename(file), type: 'dependency_upload', priority: 3, created_at: now,
            });
            return true;
          })();
          if (changed) notify(pin.project_id);
        } catch { /* Missing, replaced or unreadable; wait for the next stable write. */ }
      }, 800);
    };
    fs.watchFile(file, { interval: 500, persistent: false }, schedule);
    subscriptions.set(file, () => {
      generation++;
      clearTimeout(timer);
      fs.unwatchFile(file, schedule);
    });
    schedule();
  }
}

export async function resumeCheckoutAccount(session: {
  owner: () => string | null;
  token: () => string | null;
  epoch: () => number;
  verify: (token: string) => Promise<string | null>;
  handle: (did: string) => string;
  capture: (did: string, token: string) => void;
}) {
  const owner = session.owner();
  if (!owner || !getDb().prepare('SELECT 1 FROM checkout_pins WHERE account=? LIMIT 1').get(owner)) return;
  const token = session.token();
  if (!token) return;
  const epoch = session.epoch();
  const did = await session.verify(token);
  if (did && session.handle(did) === owner && epoch === session.epoch() &&
      token === session.token() && owner === session.owner()) session.capture(did, token);
}

export function checkoutMediaPaths(account: string | null) {
  if (!account) return [];
  const rows = getDb().prepare('SELECT file_path FROM checkout_pins WHERE account=?').all(account) as { file_path: string }[];
  return rows.flatMap(({ file_path }) => {
    try { safeCheckoutFile(file_path); return [file_path]; } catch { return []; }
  });
}
