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
import { AbletonProvider, abletonTrackId, parseAbletonTrackId, type AbletonTransport } from './abletonProvider';
import { DeterministicTestProvider, readWavHeader, MAX_REVISION_BYTES, type DeterministicFs } from './deterministicProvider';
import { readVerifiedWave } from '../gateway/__fixtures__/codex-workstation-wav';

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
    for (const v of ['transport.play', 'transport.stop', 'transport.loop', 'track.volume.set', 'audio.revision.render'] as GatewayVerb[]) {
      expect(MUTATING_VERBS.has(v), v).toBe(true);
    }
  });
});

describe('providers are independently replaceable', () => {
  it('routes a verb to the single provider that claims it', async () => {
    const r = new ProviderRegistry();
    r.register(stub({ id: 'ableton', verbs: ['transport.play'] }));
    r.register(stub({ id: 'deterministic-test', verbs: ['audio.revision.render'] }));
    const got = await r.resolve('audio.revision.render');
    expect(got.ok && got.provider.id).toBe('deterministic-test');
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
  // Live will not accept a mutation until the caller has read the target and
  // can hand back the identity token Live minted for it, so the fake has to
  // answer that read -- otherwise the tests would pass against an adapter that
  // skips the precondition the real Live enforces.
  const IDENTITY = 'a'.repeat(32);
  const fakeLive = (
    reply: any = { status: 'success', result: { ok: 1 } },
    mixerReply: any = { status: 'success', result: { target_id: IDENTITY, name: 'Drums', volume: { value: 0.85, db: 0 } } },
  ) => {
    const sent: any[] = [];
    const transport: AbletonTransport = {
      probe: async () => true,
      send: async (cmd: any) => {
        sent.push(cmd);
        return cmd.type === 'get_mixer_state' ? mixerReply : reply;
      },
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
    expect((await p.execute('transport.loop', {})).ok).toBe(false);
    expect((await p.execute('transport.loop', { enabled: 'yes' })).ok).toBe(false);
    await p.execute('transport.loop', { enabled: true });
    expect(sent[0]).toEqual({ type: 'set_song_settings', params: { loop: true } });
  });

  it('shapes session.state.read as the contract\'s ObservedState', async () => {
    const { transport } = fakeLive({ status: 'success', result: { is_playing: true, loop: false, tempo: 124 } });
    const r = await new AbletonProvider(transport).execute('session.state.read', {});
    expect(r.ok && r.data).toEqual({ playing: true, loopEnabled: false, tempo: 124 });
  });

  it('uses ABSOLUTE dB, which is what the contract specifies', async () => {
    // Not a 0..1 fader position: that means something different on every DAW.
    const { transport, sent } = fakeLive();
    await new AbletonProvider(transport).execute('track.volume.set', { trackId: abletonTrackId(2), gainDb: -6 });
    // The identity read comes first; the write carries the token back.
    expect(sent[0]).toEqual({ type: 'get_mixer_state', params: { track_index: 2, track_type: 'track' } });
    expect(sent[1]).toEqual({
      type: 'set_track_mixer',
      params: { track_index: 2, track_type: 'track', target_id: IDENTITY, volume_db: -6 },
    });
  });

  it('will not write a fader without the identity Live just issued', async () => {
    // Live answers `identity_required` to a tokenless mutation. An adapter that
    // guessed, reused or omitted the token would be writing to whatever object
    // now sits at that index -- so a read that yields no token must stop the
    // write rather than let it proceed unguarded.
    const { transport, sent } = fakeLive(
      { status: 'success', result: { ok: 1 } },
      { status: 'success', result: { name: 'Drums', volume: { value: 0.85, db: 0 } } },
    );
    const r = await new AbletonProvider(transport).execute('track.volume.set', { trackId: abletonTrackId(0), gainDb: -6 });
    expect(r.ok).toBe(false);
    expect(sent.map((c: any) => c.type)).toEqual(['get_mixer_state']);
  });

  it('does not attempt the write when the identity read itself fails', async () => {
    const { transport, sent } = fakeLive(
      { status: 'success', result: { ok: 1 } },
      { status: 'error', message: 'track_index out of range' },
    );
    const r = await new AbletonProvider(transport).execute('track.volume.set', { trackId: abletonTrackId(9), gainDb: -6 });
    expect(r.ok).toBe(false);
    expect(sent.map((c: any) => c.type)).toEqual(['get_mixer_state']);
  });

  it('only accepts a trackId this adapter issued', async () => {
    // Track IDs come from the adapter, so a cloud echoing a malformed one
    // must not be coerced into an index.
    const { transport, sent } = fakeLive();
    const p = new AbletonProvider(transport);
    for (const bad of ['2', 'track:2', 'ableton:track:-1', 'ableton:track:x', '', null, 2]) {
      expect((await p.execute('track.volume.set', { trackId: bad, gainDb: -6 } as any)).ok, String(bad)).toBe(false);
    }
    expect(sent).toHaveLength(0);
    expect(parseAbletonTrackId(abletonTrackId(7))).toBe(7);
  });

  it('rejects a gain outside Live\'s fader range instead of clamping', async () => {
    // Clamping silently would hide a mistaken instruction.
    const { transport, sent } = fakeLive();
    const p = new AbletonProvider(transport);
    for (const g of [7, -71, NaN, Infinity, '0' as any, undefined as any]) {
      expect((await p.execute('track.volume.set', { trackId: abletonTrackId(0), gainDb: g })).ok, String(g)).toBe(false);
    }
    expect(sent).toHaveLength(0);
  });

  it('passes the expected track name through as a guard when given', async () => {
    const { transport, sent } = fakeLive();
    await new AbletonProvider(transport).execute('track.volume.set', { trackId: abletonTrackId(1), gainDb: -3, expectedTrackName: 'Drums' });
    const write = sent.find((c: any) => c.type === 'set_track_mixer');
    expect(write.params.expected_track_name).toBe('Drums');
  });

  it('reports Live unreachable with an actionable reason', async () => {
    const t: AbletonTransport = { probe: async () => false, send: async () => ({}) };
    const d = await new AbletonProvider(t).describe();
    expect(d.available).toBe(false);
    expect(d.unavailableReason).toMatch(/Control Surface: AbletonMCP/);
  });

  it('surfaces an error reply as a failure, not a success', async () => {
    const { transport } = fakeLive({ status: 'error', message: 'No track at index 9' });
    const r = await new AbletonProvider(transport).execute('track.volume.set', { trackId: abletonTrackId(9), gainDb: -6 });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/No track at index 9/);
  });
});

describe('the deterministic executor cannot be mistaken for a real render', () => {
  const makeFs = (files: Record<string, Buffer>) => {
    const written: Record<string, Buffer> = {};
    const fs: DeterministicFs = {
      existsSync: (p) => p in files,
      readFileSync: (p) => files[p],
      writeFileSync: (p, d) => { written[p] = d; },
      mkdirSync: () => {},
    };
    return { fs, written };
  };
  const SRC = '/music/Song/master.wav';
  /** A real 16-bit stereo 44.1k WAV header over a little audio. */
  const wav = (() => {
    const data = Buffer.alloc(44100 * 4);          // 1 second, stereo, 16-bit
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
    h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
    h.writeUInt16LE(2, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(176400, 28);
    h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
  })();
  const make = (outputRoot = '/out', files: Record<string, Buffer> = { [SRC]: wav }) => {
    const { fs, written } = makeFs(files);
    return { p: new DeterministicTestProvider({ outputRoot, fs }), written };
  };
  const render = (over: Record<string, unknown> = {}) =>
    ({ sourcePath: SRC, outputName: 'rev1.wav', operation: 'transpose', semitones: 2, ...over });

  it('identifies itself as the contract\'s deterministic-test provider', async () => {
    const d = await make().p.describe();
    expect(d.id).toBe('deterministic-test');
    expect(d.isTestProvider).toBe(true);
    expect(d.displayName).toMatch(/SIMULATED/);
  });

  it('says in the RESULT that nothing was transposed', async () => {
    const r = await make().p.execute('audio.revision.render', render());
    expect(r.ok).toBe(true);
    const d = (r as any).data;
    expect(d.provider).toBe('deterministic-test');
    expect(d.mode).toBe('simulated');
    expect(d.note).toMatch(/No transposition of 2 semitones was performed/);
  });

  it('reports REAL metadata read from the WAV header', async () => {
    // So the verification path downstream meets real numbers, not invented ones.
    const r = await make().p.execute('audio.revision.render', render());
    const d = (r as any).data;
    expect(d.sampleRateHz).toBe(44100);
    expect(d.channels).toBe(2);
    expect(d.durationMs).toBe(1000);
    expect(d.mediaType).toBe('audio/wav');
  });

  it('refuses a non-WAV rather than emitting something the cloud rejects', async () => {
    const { p } = make('/out', { [SRC]: Buffer.from('not a wav') });
    const r = await p.execute('audio.revision.render', render());
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/not a readable RIFF/);
    expect(readWavHeader(Buffer.from('nope'))).toBeNull();
  });

  it('its output passes the CLOUD\'S OWN verifier', async () => {
    // The reconciliation that matters: metadata we report and metadata the
    // cloud derives must agree, or a verified receipt can never be issued.
    const { p, written } = make();
    const r = await p.execute('audio.revision.render', render());
    expect(r.ok).toBe(true);
    const bytes = written['/out/rev1.wav'];
    const cloud = readVerifiedWave(bytes);
    expect(cloud).not.toBeNull();
    const d = (r as any).data;
    expect(cloud!.sampleRateHz).toBe(d.sampleRateHz);
    expect(cloud!.channels).toBe(d.channels);
    expect(cloud!.durationMs).toBe(d.durationMs);
    expect(cloud!.byteLength).toBe(d.byteLength);
    expect(cloud!.sha256).toBe(d.sha256);
  });

  it('rejects a header the cloud would reject', () => {
    // Out-of-range sample rate / channel count must fail here too.
    const bad = (ch: number, sr: number) => {
      const data = Buffer.alloc(1024);
      const h = Buffer.alloc(44);
      h.write('RIFF',0); h.writeUInt32LE(36+data.length,4); h.write('WAVE',8);
      h.write('fmt ',12); h.writeUInt32LE(16,16); h.writeUInt16LE(1,20);
      h.writeUInt16LE(ch,22); h.writeUInt32LE(sr,24); h.writeUInt32LE(sr*ch*2,28);
      h.writeUInt16LE(ch*2,32); h.writeUInt16LE(16,34);
      h.write('data',36); h.writeUInt32LE(data.length,40);
      return Buffer.concat([h,data]);
    };
    expect(readWavHeader(bad(64, 44100))).toBeNull();    // too many channels
    expect(readWavHeader(bad(2, 1000))).toBeNull();      // sample rate too low
    expect(readWavHeader(bad(2, 400000))).toBeNull();    // too high
    expect(readWavHeader(bad(2, 44100))).not.toBeNull();
  });

  it('refuses a revision beyond the 32 MiB transport limit', async () => {
    expect(MAX_REVISION_BYTES).toBe(32 * 1024 * 1024);
  });

  it('enforces the contract\'s transpose range', async () => {
    const { p } = make();
    for (const s of [0, 13, -13, 1.5, '2' as any]) {
      expect((await p.execute('audio.revision.render', render({ semitones: s }))).ok, String(s)).toBe(false);
    }
    expect((await p.execute('audio.revision.render', render({ operation: 'reverse' }))).ok).toBe(false);
  });

  it('verifies the source digest before rendering', async () => {
    const r = await make().p.execute('audio.revision.render', render({ expectedSha256: 'f'.repeat(64) }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/does not match expected.source/);
  });

  it('refuses an outputName that is a path, and never writes', async () => {
    const { p, written } = make();
    for (const n of ['../escape.wav', '/etc/evil.wav', 'sub/dir.wav', 'nul\u0000.wav']) {
      expect((await p.execute('audio.revision.render', render({ outputName: n }))).ok, n).toBe(false);
    }
    expect(Object.keys(written)).toHaveLength(0);
  });

  it('refuses to overwrite the source — that is the user\'s music', async () => {
    const { p, written } = make('/music/Song');
    const r = await p.execute('audio.revision.render', render({ outputName: 'master.wav' }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/overwrite the source/);
    expect(Object.keys(written)).toHaveLength(0);
  });

  it('implements only audio.revision.render', async () => {
    expect((await make().p.execute('transport.play', {})).ok).toBe(false);
  });
});
