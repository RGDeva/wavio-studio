import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRecipientHandoff, checkRecipientArchive, reserveRestoreDirectory } from './recipientHandoff';
import { sampleRateFromAudioHeader } from './audioAnalyzer';

let testDir: string;
beforeEach(() => { testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipient-handoff-')); });
afterEach(() => { fs.rmSync(testDir, { recursive: true, force: true }); });

describe('recipient handoff', () => {
  const files = [{ relative_path: 'Exports/Mix.wav', file_name: 'Mix.wav', role: 'audio' }];

  it('reads a WAV sample rate after an odd-length RIFF chunk and its pad byte', () => {
    const wav = Buffer.from(
      '524946463000000057415645' +                // RIFF/WAVE
      '4a554e4b010000006100' +                    // JUNK, one byte, then pad
      '666d7420100000000100010080bb00000077010002001000' + // fmt, mono 48 kHz PCM
      '64617461020000000000',                     // data
      'hex',
    );
    expect(sampleRateFromAudioHeader(wav)).toBe(48000);
  });

  it('rejects ZIP entries that are not in the authorized manifest', () => {
    expect(() => checkRecipientArchive(files, ['Exports/', 'Exports/Mix.wav'])).not.toThrow();
    expect(() => checkRecipientArchive(files, ['Exports/Mix.wav', 'Exports/Private.wav'])).toThrow('outside the authorized manifest');
    expect(() => checkRecipientArchive(files, ['Exports/Mix.wav', 'Exports/Mix.wav'])).toThrow('duplicate');
  });

  it.each([
    { file_name: 'Project.als', role: 'project' },
    { file_name: 'Mix.wav', role: 'audio' },
    { file_name: 'Bass.txt', role: 'stem' },
  ])('refuses an FL Studio handoff with only $file_name', (file) => {
    const sourceProjectDir = reserveRestoreDirectory(testDir, 'source');
    fs.writeFileSync(path.join(sourceProjectDir, file.file_name), 'fixture');
    expect(() => buildRecipientHandoff({
      sourceProjectDir, handoffRoot: path.join(testDir, 'handoff'), projectName: 'Project',
      sourceDawId: 'ableton', targetDawId: 'fl-studio', generatedAt: '2026-12-17T00:00:00Z',
    }, [file])).toThrow('at least one importable WAV stem');
  });

  it('does not report a malformed WAV stem as importable', () => {
    const sourceProjectDir = reserveRestoreDirectory(testDir, 'source');
    fs.writeFileSync(path.join(sourceProjectDir, 'Bass.wav'), 'not WAV audio');
    expect(buildRecipientHandoff({
      sourceProjectDir, handoffRoot: path.join(testDir, 'handoff'), projectName: 'Project',
      sourceDawId: 'ableton', targetDawId: 'fl-studio', generatedAt: '2026-12-17T00:00:00Z',
    }, [{ file_name: 'Bass.wav', role: 'stem' }])).toMatchObject({
      ok: false, error: expect.stringContaining('at least one importable WAV stem'),
    });
  });

  it('produces an FL Studio handoff with verified WAV metadata and no invented arrangement', () => {
    const sourceProjectDir = reserveRestoreDirectory(testDir, 'source');
    const handoffRoot = reserveRestoreDirectory(testDir, 'FL Studio');
    const wav = Buffer.alloc(46);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(38, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(48000, 24);
    wav.writeUInt32LE(96000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(2, 40);
    const checksum = createHash('sha256').update(wav).digest('hex');
    fs.writeFileSync(path.join(sourceProjectDir, 'Bass.wav'), wav);

    const input = {
      sourceProjectDir, handoffRoot, projectName: 'Project', sourceDawId: 'ableton', targetDawId: 'fl-studio',
      bpm: 120, sourceVersionLabel: 'v2', generatedAt: '2026-12-17T00:00:00Z',
    } as const;
    const files = [{ file_name: 'Bass.wav', role: 'stem', sha256: checksum }];
    const result = buildRecipientHandoff({ ...input, sourceMetadata: { key: 'C minor', plugins: [{ name: 'Example' }] } }, files);

    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(handoffRoot, 'stems/Bass.wav'))).toEqual(wav);
    expect(JSON.parse(fs.readFileSync(path.join(handoffRoot, 'wavi/session.json'), 'utf8'))).toMatchObject({
      targetDaw: 'fl-studio', key: 'C minor', arrangementStart: null,
      tempo: { bpm: 120 }, lineage: { sourceVersion: 'v2' },
      assets: [{ sha256: checksum, sampleRate: 48000, path: 'stems/Bass.wav' }],
    });
    expect(JSON.parse(fs.readFileSync(path.join(handoffRoot, 'wavi/fidelity.json'), 'utf8')).dependencies.known).toEqual(['Example']);
    expect(fs.readFileSync(path.join(handoffRoot, 'wavi/PORTABLE.md'), 'utf8')).toContain('Import in FL Studio');
    expect(JSON.parse(fs.readFileSync(path.join(handoffRoot, 'wavi/session.json'), 'utf8'))).toMatchObject({
      trackNamesInOrder: null, sourceVersionMetadata: { contributors: null, syncedAt: null },
    });

    const documentedRoot = reserveRestoreDirectory(testDir, 'documented handoff');
    const sourceMetadata = {
      sampleRate: 48000, arrangementStart: { seconds: 0 },
      trackNamesInOrder: ['Bass', 'Drums'], contributors: ['A. Artist'],
      syncedAt: '2026-12-16T00:00:00Z',
      plugins: [{ name: 'Example', vendor: 'Maker', version: '1.0', format: 'VST3' }],
    };
    expect(buildRecipientHandoff({ ...input, handoffRoot: documentedRoot, sourceMetadata }, files).ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(documentedRoot, 'wavi/session.json'), 'utf8'))).toMatchObject({
      projectSampleRate: 48000, arrangementStart: { seconds: 0 }, trackNamesInOrder: ['Bass', 'Drums'],
      sourceVersionMetadata: { contributors: ['A. Artist'], syncedAt: sourceMetadata.syncedAt },
    });
    expect(JSON.parse(fs.readFileSync(path.join(documentedRoot, 'wavi/fidelity.json'), 'utf8')).dependencies.publisherPlugins).toEqual(sourceMetadata.plugins);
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
