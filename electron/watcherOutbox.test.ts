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

function manager() {
  const events: unknown[] = [];
  const db = { prepare: vi.fn(() => ({ get: () => undefined, all: () => [], run: () => ({}) })) };
  const watcher = new WatcherManager(db as never, event => events.push(event));
  return { watcher, events, db };
}

describe('the watcher ignores Wavi Outbox', () => {
  it('treats a send package copy as ignored, and a real bounce as not', () => {
    expect(isWatcherIgnored(OUTBOX_COPY)).toBe(true);
    expect(isWatcherIgnored(`/Users/sam/Glass Harbor/${OUTBOX_COPY}`)).toBe(true);
    expect(isWatcherIgnored('Wavi Outbox')).toBe(true);
    expect(isWatcherIgnored('Bounces/Glass Harbor Mix v6.wav')).toBe(false);
    // The existing rules still hold.
    expect(isWatcherIgnored('Backup/Glass Harbor [2026-12-24].als')).toBe(true);
    expect(isWatcherIgnored('.hidden/x.wav')).toBe(true);
  });

  it('passes the rule to the file system watcher, so live writes into the outbox raise nothing', () => {
    const { watcher } = manager();
    watcher.addFolder('/Users/sam/Glass Harbor');
    const { ignored } = watchCalls.at(-1)!.options;
    expect(ignored(OUTBOX_COPY)).toBe(true);
    expect(ignored('Bounces/Glass Harbor Mix v6.wav')).toBe(false);
  });

  it('never indexes or reports a file inside the outbox, so no bounce, follow-up, stem or take insight sees it', () => {
    const { watcher, events, db } = manager();
    (watcher as unknown as { handleFileEvent: (event: string, filePath: string) => void }).handleFileEvent('add', `/Users/sam/Glass Harbor/${OUTBOX_COPY}`);
    (watcher as unknown as { handleFileEvent: (event: string, filePath: string) => void }).handleFileEvent('change', `/Users/sam/Glass Harbor/${OUTBOX_COPY}`);
    expect(events).toEqual([]);
    expect(db.prepare).not.toHaveBeenCalled();
    // Even an event built elsewhere for an outbox path is dropped before the insight passes.
    const emit = (watcher as unknown as { onEvent: (event: unknown) => void }).onEvent.bind(watcher);
    emit({ type: 'bounce_detected', filePath: `/Users/sam/Glass Harbor/${OUTBOX_COPY}`, timestamp: new Date().toISOString() });
    expect(events).toEqual([]);
    emit({ type: 'bounce_detected', filePath: '/Users/sam/Glass Harbor/Bounces/Glass Harbor Mix v6.wav', timestamp: new Date().toISOString() });
    expect(events).toHaveLength(1);
  });

  it('skips the outbox when it scans a folder that is already on disk', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-outbox-watch-'));
    fs.mkdirSync(path.join(root, 'Bounces'));
    fs.mkdirSync(path.join(root, 'Wavi Outbox', '2026-12-25 Maya'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Bounces', 'Glass Harbor Mix v6.wav'), 'mix');
    fs.writeFileSync(path.join(root, OUTBOX_COPY), 'copy');
    const { watcher } = manager();
    const seen: string[] = [];
    const internals = watcher as unknown as { stableFile: (filePath: string) => void; scanExisting: (folder: string) => Promise<void>; scanDir: (folder: string, depth: number) => Promise<void> };
    internals.stableFile = filePath => { seen.push(path.relative(root, filePath)); };
    await internals.scanExisting(root);
    await internals.scanDir(root, 0);
    expect(seen).toEqual([path.join('Bounces', 'Glass Harbor Mix v6.wav'), path.join('Bounces', 'Glass Harbor Mix v6.wav')]);
  });
});
