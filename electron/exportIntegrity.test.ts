import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WatcherManager } from './watcher';
import { assertExportComplete } from './exportIntegrity';

const root = mkdtempSync(join(tmpdir(), 'studio-export-'));
const file = join(root, 'Mix.wav');
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

it('waits through long same-size edits and ignores hidden and backup exports on project scans', async () => {
  vi.useFakeTimers();
  const watcher = new WatcherManager({} as never, () => {});
  const observed = vi.spyOn(watcher as any, 'handleFileEvent').mockImplementation(() => {});
  mkdirSync(join(root, 'Backup'), { recursive: true });
  writeFileSync(join(root, 'Backup', 'old.wav'), 'old');
  writeFileSync(join(root, '.partial.wav'), 'temp');
  writeFileSync(join(root, 'empty.wav'), '');
  writeFileSync(file, 'start');
  await watcher['scanDir'](root, 0);
  for (let i = 1; i <= 12; i++) {
    utimesSync(file, i, i);
    vi.advanceTimersByTime(1500);
    expect(observed).not.toHaveBeenCalled();
  }
  vi.advanceTimersByTime(1500);
  // A project scan reports files already on disk, so it marks them as found by a scan.
  expect(observed.mock.calls).toEqual([['add', file, true]]);
  await watcher.stopAll();
});

it('blocks empty and truncated WAV exports and accepts the finished file', async () => {
  mkdirSync(root, { recursive: true });
  await expect(assertExportComplete(file, 0)).rejects.toThrow('Empty');
  const bytes = Buffer.alloc(128);
  bytes.write('RIFF');
  bytes.writeUInt32LE(120, 4);
  bytes.write('WAVE', 8);
  writeFileSync(file, bytes.subarray(0, 64));
  await expect(assertExportComplete(file, 64)).rejects.toThrow('Incomplete');
  writeFileSync(file, bytes);
  await expect(assertExportComplete(file, 128)).resolves.toBeUndefined();
});
