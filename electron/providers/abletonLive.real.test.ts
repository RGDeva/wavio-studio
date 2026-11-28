/**
 * Drives the REAL AbletonProvider against a REAL running Ableton Live.
 *
 * Skipped unless WAVI_LIVE_ABLETON=1, so the normal gate never depends on a
 * DAW being open. The point is that the adapter's own code path -- including
 * the identity read it must perform before a mutation -- is what gets
 * exercised, rather than a hand-written socket sequence that only resembles it.
 */
import { describe, it, expect } from 'vitest';
import { AbletonProvider, SocketTransport, abletonTrackId } from './abletonProvider';

const live = process.env.WAVI_LIVE_ABLETON === '1';

describe.skipIf(!live)('AbletonProvider against a running Live', () => {
  const provider = new AbletonProvider(new SocketTransport());

  it('reads session state, moves a fader in absolute dB, and restores it', async () => {
    const descriptor = await provider.describe();
    expect(descriptor.available).toBe(true);

    const state = await provider.execute('session.state.read', {});
    expect(state.ok).toBe(true);
    expect(typeof (state.data as any).tempo).toBe('number');

    const down = await provider.execute('track.volume.set', { trackId: abletonTrackId(0), gainDb: -9 });
    expect(down.ok).toBe(true);
    expect((down.data as any).volume.db).toBeCloseTo(-9, 1);

    const back = await provider.execute('track.volume.set', { trackId: abletonTrackId(0), gainDb: 0 });
    expect(back.ok).toBe(true);
    expect((back.data as any).volume.db).toBeCloseTo(0, 1);
  }, 30_000);

  it('refuses a trackId it did not issue, without touching Live', async () => {
    const bogus = await provider.execute('track.volume.set', { trackId: 'logic:0', gainDb: -3 });
    expect(bogus.ok).toBe(false);
  });
});
