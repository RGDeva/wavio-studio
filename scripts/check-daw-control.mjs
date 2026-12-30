// Manual rehearsal only. Run from a terminal against a saved disposable project.
import { realpathSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createDawController } from '../dist-electron/dawController.js';

if (!process.stdin.isTTY || process.argv.length !== 3) throw new Error('Provide one disposable project path in a terminal');
const filePath = realpathSync(process.argv[2]);
const host = { '.rpp': 'reaper', '.als': 'ableton' }[extname(filePath).toLowerCase()];
if (!host || !statSync(filePath).isFile()) throw new Error('Select a saved .als or .rpp');
const terminal = createInterface({ input: process.stdin, output: process.stdout });
try {
  console.log('Selected disposable project:', JSON.stringify(filePath));
  const controller = createDawController({
    host, filePath,
    allowed: () => true, // Local operator explicitly selected this file; each write still needs approval.
    approve: async change => {
      console.log('Preview:', JSON.stringify(change));
      return await terminal.question('Type APPLY within 30 seconds to approve this change: ') === 'APPLY';
    },
  });
  async function run(command) {
    const receipt = await controller.run(command);
    console.log(JSON.stringify({ command, receipt }));
    if (!['read', 'confirmed'].includes(receipt.status)) throw new Error('Stopped. Check the DAW before continuing.');
    return receipt;
  }
  const { value } = await run({ op: 'state' });
  if (value.playing || value.recording) throw new Error('Use a stopped project');
  await run({ op: 'listTracks' });
  for (const action of [
    { op: 'set', field: 'volume', track: 0, value: .5 },
    { op: 'set', field: 'mute', track: 0, value: true },
    { op: 'addMarker' },
  ]) {
    const receipt = await run(action);
    if (!receipt.canUndo) throw new Error('Check session manually: undo unavailable');
    await run({ op: 'undo', editId: receipt.editId });
  }
} finally {
  terminal.close();
}
