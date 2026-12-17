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
    vi.stubEnv('WAVI_FL_MIDI_REPLY_SOURCE', 'IAC Driver Wavi Replies');
    vi.mocked(execFile).mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.mocked(accessSync).mockReset();
  });

  it.each([['play', '2'], ['stop', '3']] as const)('sends %s over IAC', async (command, code) => {
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: object, callback: (error: null) => void) => {
      callback(null);
    }) as typeof execFile);
    expect(fl.capabilities().midiTransport).toEqual({ play: true, stop: true, seekTo96Ticks: true });
    await fl.sendMidiTransport!(command);
    expect(execFile).toHaveBeenCalledWith('/wavi/iat', ['IAC Driver Wavi Requests', code], { timeout: 4000 }, expect.any(Function));
  });

  it.each(['', '0:95', '1:96', '0:96\n0:96'])('rejects unverified seek output %j', async stdout => {
    mockSeekReply(null, stdout);
    await expect(fl.sendMidiTransport!('seek-to-96-ticks')).rejects.toThrow('did not confirm');
  });

  it('waits for the seek reply on the separate IAC source', async () => {
    mockSeekReply(null, '0:96\n');
    await expect(fl.sendMidiTransport!('seek-to-96-ticks')).resolves.toBeUndefined();
    expect(execFile).toHaveBeenCalledWith('/wavi/iat', ['IAC Driver Wavi Requests', '4', 'IAC Driver Wavi Replies'], { timeout: 4000 }, expect.any(Function));
  });

  it('surfaces a missing FL reply and allows a later attempt to reconnect', async () => {
    mockSeekReply(new Error('No SysEx reply from FL Studio'), '');
    await expect(fl.sendMidiTransport!('seek-to-96-ticks')).rejects.toThrow('No SysEx reply');
    mockSeekReply(null, '0:96\n');
    await expect(fl.sendMidiTransport!('seek-to-96-ticks')).resolves.toBeUndefined();
  });

  it('rejects seeking with overlapping request and reply buses before sending', async () => {
    vi.stubEnv('WAVI_FL_MIDI_REPLY_SOURCE', 'IAC Driver Wavi Requests');
    expect(fl.capabilities().midiTransport).toEqual({ play: true, stop: true });
    await expect(fl.sendMidiTransport!('seek-to-96-ticks')).rejects.toThrow('separate IAC reply');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('does not advertise or dispatch transport without an executable helper', async () => {
    vi.mocked(accessSync).mockImplementation(() => { throw new Error('not executable'); });
    expect(fl.capabilities()).not.toHaveProperty('midiTransport');
    await expect(fl.sendMidiTransport!('play')).rejects.toThrow('not configured');
    expect(execFile).not.toHaveBeenCalled();
  });
});

function mockSeekReply(error: Error | null, stdout: string) {
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: object,
    callback: (error: Error | null, stdout: string) => void) => {
    callback(error, stdout);
  }) as typeof execFile);
}
