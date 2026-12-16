import { accessSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAdapterById } from './index';

vi.mock('node:fs', async (load) => ({ ...await load<typeof import('node:fs')>(), accessSync: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const fl = getAdapterById('fl-studio');

describe('FL Studio IAC transport', () => {
  beforeEach(() => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    vi.stubEnv('WAVI_FL_MIDI_HELPER', '/wavi/iat');
    vi.stubEnv('WAVI_FL_MIDI_DESTINATION', 'IAC Driver Wavi Requests');
    vi.mocked(execFile).mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.mocked(accessSync).mockReset();
  });

  it.each([['play', '2'], ['stop', '3'], ['seek-to-96-ticks', '4']] as const)('sends %s over IAC', async (command, code) => {
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: object, callback: (error: null) => void) => {
      callback(null);
    }) as typeof execFile);
    expect(fl.capabilities().midiTransport).toEqual({ play: true, stop: true, seekTo96Ticks: true });
    await fl.sendMidiTransport!(command);
    expect(execFile).toHaveBeenCalledWith('/wavi/iat', ['IAC Driver Wavi Requests', code], { timeout: 4000 }, expect.any(Function));
  });

  it('does not advertise or dispatch transport without an executable helper', async () => {
    vi.mocked(accessSync).mockImplementation(() => { throw new Error('not executable'); });
    expect(fl.capabilities()).not.toHaveProperty('midiTransport');
    await expect(fl.sendMidiTransport!('play')).rejects.toThrow('not configured');
    expect(execFile).not.toHaveBeenCalled();
  });
});
