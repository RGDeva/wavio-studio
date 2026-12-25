import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The watcher's database and side passes are not under test here (and the native SQLite build does not
// load in every test environment); only which paths reach them is.
vi.mock('./db', () => Object.fromEntries(['upsertProject', 'upsertFile', 'upsertStandaloneFile', 'enqueueSyncItem', 'enqueueSyncItemIdempotent',
  'logActivity', 'addBounceCandidate', 'getBounceCandidateByPath', 'updateFileClassificationByPath', 'markFileMissing', 'getMissingFiles',
  'reconcileMovedFile', 'findProjectForDirectory', 'associateUnclaimedFilesInDirectory', 'getFileByPath'].map(name => [name, vi.fn()])));
vi.mock('./checkpoints', () => ({ saveCheckpoint: vi.fn() }));
vi.mock('./audioMetadata', () => ({ BPM_EXTENSIONS: new Set<string>(), readAudioMetadata: vi.fn() }));
vi.mock('./projectAssociation/projectAssociationEngine', () => ({ runAssociationEngine: vi.fn() }));
const watchCalls: Array<{ options: { ignored: (candidate: string) => boolean } }> = [];
vi.mock('chokidar', () => {
  const watcher = { on: () => watcher, close: async () => {} };
  const watch = (_glob: string, options: { ignored: (candidate: string) => boolean }) => { watchCalls.push({ options }); return watcher; };
  return { default: { watch }, watch };
});

const { WatcherManager, isWatcherIgnored } = await import('./watcher');

const OUTBOX_COPY = 'Wavi Outbox/2026-12-25 Maya/Glass Harbor Mix v5.wav';
let root = '';
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = ''; });

/** A project folder on disk: the outbox rule needs the project file beside Wavi Outbox. */
function projectFolder(withProjectFile = true) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-outbox-watch-')));
  fs.mkdirSync(path.join(root, 'Bounces'));
  fs.mkdirSync(path.join(root, 'Wavi Outbox', '2026-12-25 Maya'), { recursive: true });
  if (withProjectFile) fs.writeFileSync(path.join(root, 'Glass Harbor.als'), 'project');
  fs.writeFileSync(path.join(root, 'Bounces', 'Glass Harbor Mix v6.wav'), 'mix');
  fs.writeFileSync(path.join(root, OUTBOX_COPY), 'copy');
  return root;
}

function manager() {
  const events: unknown[] = [];
  const db = { prepare: vi.fn(() => ({ get: () => undefined, all: () => [], run: () => ({}) })) };
  const watcher = new WatcherManager(db as never, event => events.push(event));
  return { watcher, events, db };
}

describe('the watcher ignores Wavi Outbox', () => {
  it('treats a send package copy as ignored, and a real bounce as not', () => {
    const home = projectFolder();
    expect(isWatcherIgnored(OUTBOX_COPY, home)).toBe(true);
    expect(isWatcherIgnored(path.join(home, OUTBOX_COPY))).toBe(true);
    expect(isWatcherIgnored('Wavi Outbox', home)).toBe(true);
    expect(isWatcherIgnored('Bounces/Glass Harbor Mix v6.wav', home)).toBe(false);
    // The existing rules still hold.
    expect(isWatcherIgnored('Backup/Glass Harbor [2026-12-24].als')).toBe(true);
    expect(isWatcherIgnored('.hidden/x.wav')).toBe(true);
  });

  it('leaves a folder called Wavi Outbox alone when it is not directly inside a project folder', () => {
    const plain = projectFolder(false);
    expect(isWatcherIgnored(OUTBOX_COPY, plain)).toBe(false);
    expect(isWatcherIgnored(path.join(plain, OUTBOX_COPY))).toBe(false);
    // A relative path without its watched folder names no project.
    expect(isWatcherIgnored(OUTBOX_COPY)).toBe(false);
  });

  it('passes the rule to the file system watcher, so live writes into the outbox raise nothing', () => {
    const home = projectFolder();
    const { watcher } = manager();
    watcher.addFolder(home);
    const { ignored } = watchCalls.at(-1)!.options;
    expect(ignored(OUTBOX_COPY)).toBe(true);
    expect(ignored(path.join(home, OUTBOX_COPY))).toBe(true);
    expect(ignored('Bounces/Glass Harbor Mix v6.wav')).toBe(false);
  });

  it('never indexes or reports a file inside the outbox, so no bounce, follow-up, stem or take insight sees it', () => {
    const home = projectFolder();
    const { watcher, events, db } = manager();
    (watcher as unknown as { handleFileEvent: (event: string, filePath: string) => void }).handleFileEvent('add', path.join(home, OUTBOX_COPY));
    (watcher as unknown as { handleFileEvent: (event: string, filePath: string) => void }).handleFileEvent('change', path.join(home, OUTBOX_COPY));
    expect(events).toEqual([]);
    expect(db.prepare).not.toHaveBeenCalled();
    // Even an event built elsewhere for an outbox path is dropped before the insight passes.
    const emit = (watcher as unknown as { onEvent: (event: unknown) => void }).onEvent.bind(watcher);
    emit({ type: 'bounce_detected', filePath: path.join(home, OUTBOX_COPY), timestamp: new Date().toISOString() });
    expect(events).toEqual([]);
    emit({ type: 'bounce_detected', filePath: path.join(home, 'Bounces', 'Glass Harbor Mix v6.wav'), timestamp: new Date().toISOString() });
    expect(events).toHaveLength(1);
  });

  it('skips the outbox when it scans a folder that is already on disk', async () => {
    const home = projectFolder();
    const { watcher } = manager();
    const seen: string[] = [];
    const internals = watcher as unknown as { stableFile: (filePath: string) => void; scanExisting: (folder: string) => Promise<void>; scanDir: (folder: string, depth: number) => Promise<void> };
    internals.stableFile = filePath => { seen.push(path.relative(home, filePath)); };
    await internals.scanExisting(home);
    await internals.scanDir(home, 0);
    expect(seen.filter(entry => entry.endsWith('.wav'))).toEqual([path.join('Bounces', 'Glass Harbor Mix v6.wav'), path.join('Bounces', 'Glass Harbor Mix v6.wav')]);
  });
});
