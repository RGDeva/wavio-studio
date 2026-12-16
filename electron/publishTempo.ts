import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Midi } from '@tonejs/midi';
import { getAdapterForProject } from './adapters';

function validTempo(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

export async function readDawSessionMetadata(projectPath: string, daw: string | null) {
  try {
    if (path.extname(projectPath).toLowerCase() === '.rpp') {
      const fd = await open(projectPath, 'r');
      try {
        const header = Buffer.alloc(64 * 1024);
        const { bytesRead } = await fd.read(header);
        const tempo = header.toString('utf8', 0, bytesRead).match(/^ {2}TEMPO[ \t]+(\d+(?:\.\d+)?)[ \t]+\d+[ \t]+\d+/m);
        return { bpm: validTempo(Number(tempo?.[1])), key: null };
      } finally {
        await fd.close();
      }
    }
    const { bpm, key } = await getAdapterForProject(daw, projectPath).extractMetadata(projectPath);
    return { bpm: validTempo(bpm), key: key || null };
  } catch {
    return { bpm: null, key: null };
  }
}

export async function resolvePublishTempo(
  projectPath: string, daw: string | null, includedPaths: readonly string[], detectedBpm?: number | null,
): Promise<number | null> {
  const { bpm } = await readDawSessionMetadata(projectPath, daw);
  if (bpm) return bpm;

  const midiTempos = new Set<number>();
  for (const file of includedPaths) {
    if (!/\.midi?$/i.test(file)) continue;
    try {
      const beatZero = new Midi(await readFile(file)).header.tempos.filter(tempo => tempo.ticks === 0);
      for (const tempo of beatZero) {
        const bpm = validTempo(tempo.bpm);
        if (bpm) midiTempos.add(bpm);
      }
    } catch { /* Ignore invalid MIDI files. */ }
  }
  return midiTempos.size === 1 ? [...midiTempos][0] : validTempo(detectedBpm);
}
