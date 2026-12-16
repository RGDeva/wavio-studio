import { accessSync, constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { DawAdapter } from './types';

const commands = { play: '2', stop: '3', 'seek-to-96-ticks': '4' } as const;

function configuration() {
  const helper = process.env.WAVI_FL_MIDI_HELPER;
  const destination = process.env.WAVI_FL_MIDI_DESTINATION;
  if (process.platform !== 'darwin' || !helper || !isAbsolute(helper) || !destination?.startsWith('IAC Driver ')) return null;
  try {
    accessSync(helper, constants.X_OK);
    return { helper, destination };
  } catch {
    return null;
  }
}

export function isFlMidiConfigured(): boolean {
  return configuration() !== null;
}

export const sendFlMidiTransport: NonNullable<DawAdapter['sendMidiTransport']> = async (command) => {
  const config = configuration();
  if (!config) throw new Error('FL Studio IAC transport is not configured');
  if (!Object.prototype.hasOwnProperty.call(commands, command)) throw new Error('Unsupported FL Studio IAC command');
  await new Promise<void>((resolve, reject) => {
    execFile(config.helper, [config.destination, commands[command]], { timeout: 4000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
};
