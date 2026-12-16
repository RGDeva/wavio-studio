import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readDawSessionMetadata, resolvePublishTempo } from './publishTempo';
import { detectBpm } from './bpmDetector';
import { scanAbletonFolder } from './adapters/ableton';

it('creates a watched-folder-ready original library with distinct builds and project references', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'wavi-studio-library-'));
  const root = join(parent, 'Demo');
  try {
    execFileSync(process.execPath, [join(__dirname, '../scripts/generate-studio-demo-library.mjs'), root]);
    const read = (...parts: string[]) => readFileSync(join(root, ...parts));
    for (const [title, bpm] of [['Glass Harbor', 120], ['Blue Meridian', 106], ['Night Signal', 137], ['Parallel Shore', 114]] as const) {
      const project = join(root, title);
      expect(readdirSync(project).filter(name => /\.(als|flp|rpp)$/.test(name))).toEqual([`${title}.als`]);
      expect(await scanAbletonFolder(project)).toMatchObject({ source: 'ableton', sessionName: title, bpm });
    }
    for (const title of ['Afterlight', 'Soft Transit']) {
      const project = join(root, title);
      expect(readdirSync(project).filter(name => /\.(als|flp|rpp)$/.test(name))).toEqual([`${title}.flp`]);
      expect(await scanAbletonFolder(project)).toMatchObject({ source: 'fl-studio', sessionName: title });
      const flp = read(title, `${title}.flp`);
      expect(flp.toString('ascii', 0, 4)).toBe('FLhd');
      expect(flp.toString('ascii', 14, 18)).toBe('FLdt');
      expect(flp.readUInt32LE(18)).toBe(flp.length - 22);
    }
    const glassHarbor = join(root, 'Glass Harbor');
    const session = await readDawSessionMetadata(join(glassHarbor, 'Glass Harbor.als'), 'Ableton Live');
    expect(session).toEqual({ bpm: 120, key: null });
    expect(await detectBpm(join(glassHarbor, 'Exports', 'Mix.wav'))).toBe(session.bpm);
    expect(await detectBpm(join(glassHarbor, 'Exports', 'Mix v2.wav'))).toBe(session.bpm);
    const v1 = read('Blue Meridian', 'Exports', 'Blue Meridian Mix v1.wav');
    const v2 = read('Blue Meridian', 'Exports', 'Blue Meridian Mix v2.wav');
    expect(v1.toString('ascii', 0, 4)).toBe('RIFF');
    expect(v1.length).toBe(v2.length);
    expect(v1.equals(v2)).toBe(false);
    expect(read('References', 'Blue Meridian Reference.wav').length).toBe(v2.length);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it('generates aligned 120 BPM audio and prefers its native or MIDI tempo when publishing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wavi-yamaha-fixture-'));
  const run = (mode: string) => execFileSync(process.execPath, [join(__dirname, '../scripts/generate-yamaha-fixture.mjs'), root, mode]);
  const read = (...parts: string[]) => readFileSync(join(root, 'Glass Harbor', ...parts));
  try {
    run('initial');
    const dry = read('Exports', 'Mix.wav');
    expect(dry.length).toBeGreaterThan(4_500_000);
    expect(dry.readUInt32LE(24)).toBe(48_000);
    for (const stem of ['01 Lead.wav', '02 Harmony.wav', '03 Pulse.wav']) {
      expect(read('Stems', stem).subarray(0, 44)).toEqual(dry.subarray(0, 44));
    }
    expect(read('MIDI', 'Glass Harbor Lead.mid').includes(Buffer.from('ff510307a120', 'hex'))).toBe(true);
    expect(read('Glass Harbor.rpp').toString()).toContain('TEMPO 120 4 4');
    const project = join(root, 'Glass Harbor');
    const midi = join(project, 'MIDI', 'Glass Harbor Lead.mid');
    expect(await resolvePublishTempo(join(project, 'Glass Harbor.rpp'), 'reaper', [], 122)).toBe(120);
    expect(await resolvePublishTempo(join(project, 'missing.rpp'), 'reaper', [midi], 122)).toBe(120);
    expect(await resolvePublishTempo(join(project, 'missing.rpp'), 'reaper', [], 122)).toBe(122);
    const pulse = read('Stems', '03 Pulse.wav').subarray(44);
    const beat = 24_000 * 4;
    expect(pulse.subarray(0, beat).some(byte => byte !== 0)).toBe(true);
    for (let offset = beat; offset < pulse.length; offset += beat) {
      expect(pulse.subarray(offset, offset + beat).equals(pulse.subarray(0, beat))).toBe(true);
    }
    expect(read('Private', 'Unreleased Alternate Take.wav').length).toBe(dry.length);
    run('overwrite');
    const wet = read('Exports', 'Mix.wav');
    const firstSecond = 44 + 48_000 * 4;
    expect(wet.subarray(0, firstSecond).equals(dry.subarray(0, firstSecond))).toBe(true);
    expect(wet.subarray(firstSecond, 5 * firstSecond).equals(dry.subarray(firstSecond, 5 * firstSecond))).toBe(false);
    run('rename');
    expect(read('Exports', 'Mix v2.wav').equals(wet)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
