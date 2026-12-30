import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDb, getFileById, getSyncQueue, initDatabaseForTesting, upsertFile, upsertProject } from './db';
import { checkoutMediaPaths, checkoutPins, eligibleEdits, pinCheckout, stopCheckoutEdits, watchCheckoutEdits } from './checkoutEdits';

vi.mock('electron', () => ({ app: {} }));
vi.mock('better-sqlite3', async () => {
  const { NATIVE_SQLITE_PATH } = await import('./test-helpers/native-sqlite');
  return { default: require(NATIVE_SQLITE_PATH) };
});

const hash = (data: string) => crypto.createHash('sha256').update(data).digest('hex');
let root: string;
let file: string;
const notify = vi.fn();
beforeEach(() => {
  initDatabaseForTesting(':memory:');
  notify.mockReset();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-edits-')));
  file = path.join(root, 'voice.wav');
  fs.writeFileSync(file, 'owner');
  const dates = { created_at: '2026-01-01', modified_at: '2026-01-01' };
  upsertProject({ id: 'project', project_name: 'V1', file_path: path.join(root, 'Song.als'), daw_type: 'ableton', file_size: 910, ...dates });
  upsertFile({ id: 'voice', project_id: 'project', file_name: 'voice.wav', file_type: 'wav', file_path: file,
    checksum: hash('owner'), file_size: 5, ...dates });
  pinCheckout('project', 'maya');
});
afterEach(() => {
  stopCheckoutEdits();
  getDb().close();
  fs.rmSync(root, { recursive: true, force: true });
});

it('detects an atomic save without scanning unrelated files, and queues only changed pins', async () => {
  watchCheckoutEdits('maya', notify);
  fs.writeFileSync(path.join(root, 'private.wav'), 'private');
  await new Promise(resolve => setTimeout(resolve, 1050));
  expect(getSyncQueue()).toHaveLength(0);
  fs.writeFileSync(file + '.part', 'edited!');
  fs.renameSync(file + '.part', file);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('project'), { timeout: 5000 });
  expect(getFileById('voice')).toMatchObject({ checksum: hash('edited!'), file_size: 7, sync_status: 'pending' });
  expect(getSyncQueue()).toMatchObject([{ project_id: 'project', file_id: 'voice', type: 'dependency_upload' }]);
  expect(checkoutMediaPaths('maya')).toEqual([file]);
  expect(checkoutMediaPaths('other')).toEqual([]);
  const pin = { id: 'voice', file_path: file, checksum: hash('edited!') };
  expect(eligibleEdits([pin, { ...pin, id: 'another' }, { ...pin, checksum: hash('owner') },
    { ...pin, file_path: file + '.other' }], checkoutPins('project'))).toEqual([pin]);
});
it.each(['symlink','hardlink','logout','other'])('does not queue %s', async mode => {
  watchCheckoutEdits(mode === 'other' ? 'other' : 'maya', notify);
  if (mode === 'logout') stopCheckoutEdits();
  const target = path.join(root, 'private.wav');
  fs.writeFileSync(target, 'private');
  fs.unlinkSync(file);
  if (mode === 'symlink') fs.symlinkSync(target, file);
  else if (mode === 'hardlink') fs.linkSync(target, file);
  else fs.writeFileSync(file, 'edited');
  await new Promise(resolve => setTimeout(resolve, 1700));
  expect(getSyncQueue()).toHaveLength(0);
  expect(notify).not.toHaveBeenCalled();
  expect(getFileById('voice')).toMatchObject({ checksum: hash('owner') });
});
