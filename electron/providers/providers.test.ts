/**
 * The local provider layer.
 *
 * What matters here is containment, not capability: a provider may only be
 * reached through a closed verb vocabulary, an absent backend must say so
 * rather than fail late, and the AMXOS stand-in must be impossible to mistake
 * for the real renderer.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  GATEWAY_VERBS, isGatewayVerb, MUTATING_VERBS, ProviderRegistry,
  type LocalProvider, type GatewayVerb,
} from './types';
import { AbletonProvider, type AbletonTransport } from './abletonProvider';
import { AmxosTestProvider, type TestProviderFs } from './amxosTestProvider';

const stub = (over: Partial<LocalProvider> & { id: string; verbs: GatewayVerb[]; available?: boolean }): LocalProvider => ({
  id: over.id,
  describe: async () => ({
    id: over.id, displayName: over.id, verbs: over.verbs,
    available: over.available ?? true,
    ...(over.available === false ? { unavailableReason: `${over.id} is not running` } : {}),
  }),
  execute: over.execute ?? (async () => ({ ok: true, data: null })),
});

describe('the verb vocabulary is closed', () => {
  it('accepts only known verbs', () => {
    expect(isGatewayVerb('transport.play')).toBe(true);
    for (const bad of ['shell', 'run_command', 'exec', '', null, 42, 'transport.play; rm -rf /']) {
      expect(isGatewayVerb(bad), String(bad)).toBe(false);
    }
  });

  it('has no verb that takes a command string or a path to execute', () => {
    // The whole point: there is no successor to /run-command.
    for (const v of GATEWAY_VERBS) {
      expect(v).not.toMatch(/command|shell|exec|run|script/);
    }
  });

  it('marks every state-changing verb as mutating', () => {
    expect(MUTATING_VERBS.has('session.read')).toBe(false);
    for (const v of ['transport.play', 'transport.stop', 'transport.loop.set', 'track.volume.set', 'render.revision'] as GatewayVerb[]) {
      expect(MUTATING_VERBS.has(v), v).toBe(true);
    }
  });
});

describe('providers are independently replaceable', () => {
  it('routes a verb to the single provider that claims it', async () => {
    const r = new ProviderRegistry();
    r.register(stub({ id: 'ableton', verbs: ['transport.play'] }));
    r.register(stub({ id: 'amxos', verbs: ['render.revision'] }));
    const got = await r.resolve('render.revision');
    expect(got.ok && got.provider.id).toBe('amxos');
  });

  it('reports an absent backend by its reason, not as "no provider"', async () => {
    // "Ableton is not running" and "nothing implements this" need different
    // responses from whoever is reading.
    const r = new ProviderRegistry();
    r.register(stub({ id: 'ableton', verbs: ['transport.play'], available: false }));
    const got = await r.resolve('transport.play');
    expect(got.ok).toBe(false);
    expect(!got.ok && got.error).toMatch(/ableton is not running/i);
  });

  it('refuses to guess when two providers claim the same verb', async () => {
    // Otherwise which DAW responds depends on registration order.
    const r = new ProviderRegistry();
    r.register(stub({ id: 'ableton', verbs: ['transport.play'] }));
    r.register(stub({ id: 'other-daw', verbs: ['transport.play'] }));
    const got = await r.resolve('transport.play');
    expect(got.ok).toBe(false);
    expect(!got.ok && got.error).toMatch(/More than one provider/);
  });

  it('one broken provider does not stop the others being described', async () => {
    const r = new ProviderRegistry();
    r.register({ id: 'wedged', describe: async () => { throw new Error('backend hung'); }, execute: async () => ({ ok: true, data: null }) });
    r.register(stub({ id: 'ableton', verbs: ['transport.play'] }));
    const all = await r.describeAll();
    expect(all).toHaveLength(2);
    expect(all.find((d) => d.id === 'wedged')?.available).toBe(false);
    expect(all.find((d) => d.id === 'ableton')?.available).toBe(true);
  });

  it('refuses a duplicate registration rather than shadowing', () => {
    const r = new ProviderRegistry();
    r.register(stub({ id: 'ableton', verbs: ['transport.play'] }));
    expect(() => r.register(stub({ id: 'ableton', verbs: ['transport.stop'] }))).toThrow(/already registered/);
  });
});

describe('Ableton provider speaks the remote-script protocol', () => {
  /** A fake Live: records what was sent, replies as the script does. */
  const fakeLive = (reply: any = { status: 'success', result: { ok: 1 } }) => {
    const sent: any[] = [];
    const transport: AbletonTransport = {
      probe: async () => true,
      send: async (cmd) => { sent.push(cmd); return reply; },
    };
    return { transport, sent };
  };

  it('reads session state', async () => {
    const { transport, sent } = fakeLive({ status: 'success', result: { tempo: 128, is_playing: false, loop: false } });
    const r = await new AbletonProvider(transport).execute('session.read', {});
    expect(sent[0]).toEqual({ type: 'get_session_info' });
    expect(r.ok && (r.data as any).tempo).toBe(128);
  });

  it('starts and stops transport', async () => {
    const { transport, sent } = fakeLive();
    const p = new AbletonProvider(transport);
    await p.execute('transport.play', {});
    await p.execute('transport.stop', {});
    expect(sent.map((c) => c.type)).toEqual(['start_playback', 'stop_playback']);
  });

  it('sets loop only with an explicit boolean', async () => {
    const { transport, sent } = fakeLive();
    const p = new AbletonProvider(transport);
    expect((await p.execute('transport.loop.set', {})).ok).toBe(false);
    expect((await p.execute('transport.loop.set', { enabled: 'yes' })).ok).toBe(false);
    await p.execute('transport.loop.set', { enabled: true });
    expect(sent[0]).toEqual({ type: 'set_song_settings', params: { loop: true } });
  });

  it('names the track explicitly — never "the selected one"', async () => {
    // A remote instruction must not depend on where the user's mouse is.
    const { transport, sent } = fakeLive();
    const p = new AbletonProvider(transport);
    await p.execute('track.volume.set', { trackIndex: 2, volume: 0.6 });
    expect(sent[0]).toEqual({ type: 'set_track_mixer', params: { track_index: 2, volume: 0.6 } });
  });

  it('passes the expected track name through as a guard when given', async () => {
    const { transport, sent } = fakeLive();
    await new AbletonProvider(transport).execute('track.volume.set', { trackIndex: 1, volume: 0.5, expectedTrackName: 'Drums' });
    expect(sent[0].params.expected_track_name).toBe('Drums');
  });

  it('validates volume and index before touching Live', async () => {
    const { transport, sent } = fakeLive();
    const p = new AbletonProvider(transport);
    for (const bad of [{ trackIndex: -1, volume: 0.5 }, { trackIndex: 1.5, volume: 0.5 },
                       { trackIndex: 0, volume: 1.5 }, { trackIndex: 0, volume: -0.1 },
                       { trackIndex: '0', volume: 0.5 }, { volume: 0.5 }]) {
      expect((await p.execute('track.volume.set', bad as any)).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(sent).toHaveLength(0);   // nothing reached Live
  });

  it('reports Live unreachable with an actionable reason', async () => {
    const t: AbletonTransport = { probe: async () => false, send: async () => ({}) };
    const d = await new AbletonProvider(t).describe();
    expect(d.available).toBe(false);
    expect(d.unavailableReason).toMatch(/Control Surface: AbletonMCP/);
  });

  it('surfaces an error reply as a failure, not a success', async () => {
    const { transport } = fakeLive({ status: 'error', message: 'No track at index 9' });
    const r = await new AbletonProvider(transport).execute('track.volume.set', { trackIndex: 9, volume: 0.5 });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/No track at index 9/);
  });
});

describe('AMXOS test provider cannot be mistaken for the real renderer', () => {
  const makeFs = (files: Record<string, Buffer>) => {
    const written: Record<string, Buffer> = {};
    const fs: TestProviderFs = {
      existsSync: (p) => p in files,
      readFileSync: (p) => files[p],
      writeFileSync: (p, d) => { written[p] = d; },
      mkdirSync: () => {},
    };
    return { fs, written };
  };
  const SRC = '/music/Song/master.wav';
  const bytes = Buffer.from('audio-bytes');

  it('announces itself as a test provider everywhere it is named', async () => {
    const { fs } = makeFs({ [SRC]: bytes });
    const d = await new AmxosTestProvider({ outputRoot: '/out', fs }).describe();
    expect(d.isTestProvider).toBe(true);
    expect(d.displayName).toMatch(/TEST PROVIDER/);
  });

  it('says in the RESULT that no processing happened', async () => {
    const { fs } = makeFs({ [SRC]: bytes });
    const r = await new AmxosTestProvider({ outputRoot: '/out', fs })
      .execute('render.revision', { sourcePath: SRC, outputName: 'rev1.wav', commandText: 'more low end' });
    expect(r.ok).toBe(true);
    expect((r as any).data.testProvider).toBe(true);
    expect((r as any).data.note).toMatch(/No AMXOS processing was performed/);
  });

  it('verifies the source checksum before rendering', async () => {
    // The cloud job names the audio it means; rendering a different file is
    // worse than rendering nothing.
    const { fs } = makeFs({ [SRC]: bytes });
    const r = await new AmxosTestProvider({ outputRoot: '/out', fs })
      .execute('render.revision', { sourcePath: SRC, outputName: 'r.wav', expectedSha256: 'f'.repeat(64) });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/does not match the checksum/);
  });

  it('refuses an outputName that is a path', async () => {
    const { fs, written } = makeFs({ [SRC]: bytes });
    for (const name of ['../escape.wav', '/etc/evil.wav', 'sub/dir.wav', 'nul\u0000.wav']) {
      const r = await new AmxosTestProvider({ outputRoot: '/out', fs })
        .execute('render.revision', { sourcePath: SRC, outputName: name });
      expect(r.ok, name).toBe(false);
    }
    expect(Object.keys(written)).toHaveLength(0);
  });

  it('refuses to overwrite the source — that is the user’s music', async () => {
    const { fs, written } = makeFs({ [SRC]: bytes });
    const r = await new AmxosTestProvider({ outputRoot: '/music/Song', fs })
      .execute('render.revision', { sourcePath: SRC, outputName: 'master.wav' });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/overwrite the source/);
    expect(Object.keys(written)).toHaveLength(0);
  });

  it('writes inside the output root and reports both hashes', async () => {
    const { fs, written } = makeFs({ [SRC]: bytes });
    const r = await new AmxosTestProvider({ outputRoot: '/out', fs })
      .execute('render.revision', { sourcePath: SRC, outputName: 'rev1.wav' });
    expect(r.ok).toBe(true);
    expect(Object.keys(written)).toEqual(['/out/rev1.wav']);
    expect((r as any).data.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails cleanly when the source is missing', async () => {
    const { fs } = makeFs({});
    const r = await new AmxosTestProvider({ outputRoot: '/out', fs })
      .execute('render.revision', { sourcePath: SRC, outputName: 'r.wav' });
    expect(r.ok).toBe(false);
  });

  it('implements only render.revision', async () => {
    const { fs } = makeFs({ [SRC]: bytes });
    const p = new AmxosTestProvider({ outputRoot: '/out', fs });
    expect((await p.execute('transport.play', {})).ok).toBe(false);
  });
});
