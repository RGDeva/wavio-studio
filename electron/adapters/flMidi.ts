import { accessSync, constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { DawAdapter, DawCapabilities } from './types';

const commands = { play: '2', stop: '3', 'seek-to-96-ticks': '4' } as const;

function configuration() {
  const helper = process.env.WAVI_FL_MIDI_HELPER;
  const destination = process.env.WAVI_FL_MIDI_DESTINATION;
  const source = process.env.WAVI_FL_MIDI_REPLY_SOURCE;
  if (process.platform !== 'darwin' || !helper || !isAbsolute(helper) || !destination?.startsWith('IAC Driver ')) return null;
  try {
    accessSync(helper, constants.X_OK);
    const replySource = source?.startsWith('IAC Driver ') && source !== destination ? source : null;
    return { helper, destination, replySource };
  } catch {
    return null;
  }
}

export function flMidiCapabilities(): DawCapabilities['midiTransport'] {
  const config = configuration();
  if (!config) return undefined;
  return { play: true, stop: true, ...(config.replySource ? { seekTo96Ticks: true } : {}) };
}

export const sendFlMidiTransport: NonNullable<DawAdapter['sendMidiTransport']> = async (command) => {
  const config = configuration();
  if (!config) throw new Error('FL Studio IAC transport is not configured');
  if (!Object.prototype.hasOwnProperty.call(commands, command)) throw new Error('Unsupported FL Studio IAC command');
  const args = [config.destination, commands[command]];
  const seek = command === 'seek-to-96-ticks';
  if (seek) {
    if (!config.replySource) throw new Error('FL Studio seek requires a separate IAC reply source');
    args.push(config.replySource);
  }
  await new Promise<void>((resolve, reject) => {
    execFile(config.helper, args, { timeout: 4000 }, (error, stdout) => {
      if (error) reject(error);
      else if (seek && stdout.trim() !== '0:96') reject(new Error('FL Studio did not confirm a stopped playhead at tick 96'));
      else resolve();
    });
  });
};

// The helper only emits a reply for the exact protocol operation and nonce.
export async function requestFlRoomTransport(payload: string): Promise<string | null> {
  const config = configuration();
  if (!config?.replySource) return null;
  const { helper, destination, replySource } = config;
  return new Promise(resolve => {
    execFile(helper, [destination, payload, replySource], { timeout: 3000 }, (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
}
