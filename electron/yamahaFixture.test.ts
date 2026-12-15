import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('generates aligned original audio and two distinct mix revisions', () => {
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
