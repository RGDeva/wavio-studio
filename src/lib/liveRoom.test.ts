import { expect, it, vi } from 'vitest';
import { constraints, directCall, targetTime, type Snapshot } from './liveRoom';

it('starts muted and releases the mic if membership cannot be refreshed', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  try {
    const track = { enabled: true, stop: vi.fn() };
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
    const media = new EventTarget() as HTMLAudioElement;
    const ended = vi.fn();
    const send = vi.fn(() => new Promise<Snapshot>(() => {}));
    const call = directCall('r', 'v', false, send, stream, media, media, vi.fn(), ended);
    call.mic(true);
    expect(track.enabled).toBe(false);
    await vi.advanceTimersByTimeAsync(7600);
    expect(ended).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    call.close();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ op: { kind: 'leave' } }));
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('leaves music unprocessed and enables speech processing explicitly', () => {
  expect(Object.values(constraints('music'))).toEqual([false, false, false]);
  expect(Object.values(constraints('speech'))).toEqual([true, true, true]);
});

it('advances only a playing pin using server time and estimated return delay', () => {
  const state: Snapshot = {
    host: false,
    paired: true,
    epoch: 'one',
    locked: false,
    muted: false,
    sdp: null,
    serverTime: '2026-12-24T00:00:02Z',
    transport: null,
  };
  expect(targetTime(state, 40, 10)).toBeNull();
  state.transport = { versionId: 'v', seq: 1, playing: true, createdAt: '2026-12-24T00:00:01Z', position: 2 };
  expect(targetTime(state, 40, 10)).toBeCloseTo(3.02);
  expect(targetTime(state, 40, 3)).toBe(3);
  state.transport.playing = false;
  expect(targetTime(state, 40, 10)).toBe(2);
});
