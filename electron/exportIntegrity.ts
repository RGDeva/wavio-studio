import fs from 'node:fs';
import path from 'node:path';

export async function assertExportComplete(file: string, size: number) {
  if (!size) throw new Error('Empty export; waiting for audio');
  if (path.extname(file).toLowerCase() !== '.wav') return;
  const handle = await fs.promises.open(file, 'r');
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (header.toString('ascii', 0, 4) !== 'RIFF') return;
    const declared = header.readUInt32LE(4);
    if (bytesRead < 12 || declared <= 4 || declared + 8 > size) {
      throw new Error('Incomplete WAV export; waiting for the writer to finish');
    }
  } finally {
    await handle.close();
  }
}
