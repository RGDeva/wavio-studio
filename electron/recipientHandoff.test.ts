import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRecipientHandoff, checkRecipientArchive, reserveRestoreDirectory } from './recipientHandoff';

let testDir: string;
beforeEach(() => { testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipient-handoff-')); });
afterEach(() => { fs.rmSync(testDir, { recursive: true, force: true }); });

describe('recipient handoff', () => {
  const files = [{ relative_path: 'Exports/Mix.wav', file_name: 'Mix.wav', role: 'audio' }];

  it('rejects ZIP entries that are not in the authorized manifest', () => {
    expect(() => checkRecipientArchive(files, ['Exports/', 'Exports/Mix.wav'])).not.toThrow();
    expect(() => checkRecipientArchive(files, ['Exports/Mix.wav', 'Exports/Private.wav'])).toThrow('outside the authorized manifest');
    expect(() => checkRecipientArchive(files, ['Exports/Mix.wav', 'Exports/Mix.wav'])).toThrow('duplicate');
  });

  it('materializes only authorized files and preserves an edited prior checkout', () => {
    const sourceProjectDir = reserveRestoreDirectory(testDir, 'source');
    fs.mkdirSync(path.join(sourceProjectDir, 'Exports'));
    fs.writeFileSync(path.join(sourceProjectDir, 'Exports/Mix.wav'), 'approved audio');
    fs.writeFileSync(path.join(sourceProjectDir, 'Exports/Private.wav'), 'not authorized');

    const build = () => buildRecipientHandoff({
      sourceProjectDir,
      handoffRoot: reserveRestoreDirectory(testDir, 'Portable'),
      projectName: 'Project',
      sourceDawId: 'ableton',
      generatedAt: '2026-12-17T00:00:00Z',
      lineage: { sourceProjectRef: 'project', sourceVersionRef: 'version-2' },
    }, files);

    const first = build();
    expect(first.ok).toBe(true);
    expect(first.verified.map(file => file.to)).toEqual(['renders/Mix.wav']);
    const firstMix = path.join(first.root, 'renders/Mix.wav');
    fs.writeFileSync(firstMix, 'recipient edit');
    const second = build();
    expect(second.ok).toBe(true);
    expect(second.root).not.toBe(first.root);
    expect(fs.readFileSync(firstMix, 'utf8')).toBe('recipient edit');
    expect(fs.readFileSync(path.join(second.root, 'renders/Mix.wav'), 'utf8')).toBe('approved audio');
    expect(fs.readdirSync(path.join(second.root, 'renders'))).toEqual(['Mix.wav']);
  });
});
