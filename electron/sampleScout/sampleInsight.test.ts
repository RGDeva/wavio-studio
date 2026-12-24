import { describe, expect, it, vi } from 'vitest';
import { buildProjectManifest } from '../projectManifest';
import type { InspectedTrack, ProjectInspection } from '../projectManifest/inspection';
import type { LibraryFile } from './sampleScout';
import {
  MIN_INTERVAL_MS, SAMPLE_INSIGHT_TYPE, SETTLE_MS, createSampleInsight, sessionFacts,
  type ManifestOrFailure, type SampleInsightEvent,
} from './sampleInsight';

const track = (name: string): InspectedTrack => ({ name, kind: 'audio', plugins: [], audioReferences: [], midiClipCount: 0 });

function manifestFor(fields: Partial<ProjectInspection>) {
  return buildProjectManifest({
    dawId: 'ableton', projectName: 'Glass Harbor',
    inspection: { format: 'ableton-als', tracks: [track('Lead Vox'), track('Drums')], limitations: [], ...fields },
    indexedFiles: [], installedPlugins: { bundleNames: [], unreadableFolders: [] }, generatedAt: '2026-12-24T12:00:00.000Z',
  });
}

let nextId = 0;
const file = (file_name: string, extra: Partial<LibraryFile> = {}): LibraryFile => ({
  id: `f${++nextId}`, file_path: `/Users/sam/Music/Sample Library/${file_name}`, file_name, file_type: 'audio', bpm: null, key_note: null,
  duration: null, role: 'sample', project_id: null, checksum: `sum-${file_name}`, local_status: 'present', ...extra,
});

// Two tempo-tagged loops fit a 92 BPM session; the snare is a role name only, the pad clashes.
const LIBRARY = [
  file('Kick Punchy 92 BPM.wav'), file('Shaker Loop 92 BPM.wav'), file('Snare Crack.wav'), file('Pad Warm Loop 140.wav'),
  file('Lead Vox 92 BPM.wav', { project_id: 'p1' }),
];

const bounceInsight = (projectId = 'p1') => ({ type: 'bounce_insight', projectId, fileName: 'Mix v3.wav', integratedLufs: -9, truePeakDbtp: -1, clipRuns: 0 });

/** Fake clock and timers. advance() fires due timers in time order and lets queued runs finish. */
function harness(options: { manifests?: ManifestOrFailure[]; library?: LibraryFile[] } = {}) {
  let clock = 0;
  let reads = 0;
  let nextTimer = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const sent: SampleInsightEvent[] = [];
  const manifests = options.manifests ?? [manifestFor({ tempoBpm: 92 })];
  const manifest = vi.fn(async () => manifests[Math.min(reads++, manifests.length - 1)]);
  const library = vi.fn(() => options.library ?? LIBRARY);
  const insight = createSampleInsight({
    now: () => clock,
    setTimer: (run, ms) => { const id = ++nextTimer; timers.set(id, { at: clock + ms, run }); return id; },
    clearTimer: id => { timers.delete(id as number); },
    manifest, library, send: event => sent.push(event),
  });
  async function advance(ms: number) {
    const end = clock + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock = Math.max(clock, due[1].at);
      due[1].run();
      await insight.idle();
    }
    clock = end;
    await insight.idle();
  }
  return { insight, sent, manifest, library, advance, pending: () => timers.size };
}

describe('session facts', () => {
  it('signs a project by tempo and comparable key, and has no signature without either', () => {
    expect(sessionFacts('p1', manifestFor({ tempoBpm: 92 }))).toEqual({
      tempo: { bpm: 92, provenance: 'observed' }, key: null, signature: 'p1|92|-' });
    expect(sessionFacts('p1', manifestFor({ tempoBpm: 92, key: 'Am' })).signature).toBe('p1|92|A minor');
    expect(sessionFacts('p1', manifestFor({ tempoBpm: 92, key: 'A min' })).signature).toBe('p1|92|A minor');
    expect(sessionFacts('p1', manifestFor({})).signature).toBeNull();
    // A key Wavi cannot compare is no more use than no key.
    expect(sessionFacts('p1', manifestFor({ key: 'Dorian-ish' })).signature).toBeNull();
    expect(sessionFacts('p1', { status: 'not_found', reason: 'gone' }).signature).toBeNull();
  });
});

describe('sample insight', () => {
  it('settles: a burst of bounces runs once, SETTLE_MS after the last one', async () => {
    const h = harness();
    h.insight.handle(bounceInsight());
    await h.advance(1000);
    h.insight.handle(bounceInsight());
    await h.advance(SETTLE_MS - 1);
    expect(h.manifest).not.toHaveBeenCalled();
    await h.advance(1);
    expect(h.manifest).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(1);
  });

  it('sends names, the tempo it matched and the provenance of each match, and never a path', async () => {
    const h = harness();
    h.insight.handle(bounceInsight());
    await h.advance(SETTLE_MS);
    expect(h.sent).toEqual([{
      type: SAMPLE_INSIGHT_TYPE, projectId: 'p1', trigger: 'bounce', tempo: { bpm: 92, provenance: 'observed' }, key: null,
      samples: [
        { fileName: 'Kick Punchy 92 BPM.wav', role: 'kick', matches: [{ text: 'tempo 92 matches', provenance: 'inferred', source: 'file name' }] },
        { fileName: 'Shaker Loop 92 BPM.wav', role: 'perc', matches: [{ text: 'tempo 92 matches', provenance: 'inferred', source: 'file name' }] },
      ],
      considered: 4, measuredAt: new Date(SETTLE_MS).toISOString(),
    }]);
    expect(JSON.stringify(h.sent)).not.toContain('/Users');
    // A file of this project is never suggested back to it.
    expect(JSON.stringify(h.sent)).not.toContain('Lead Vox');
  });

  it('sends nothing when tempo and key are unknown, and a save without them starts no run', async () => {
    const h = harness({ manifests: [manifestFor({})] });
    h.insight.handle(bounceInsight());
    await h.advance(SETTLE_MS);
    expect(h.manifest).toHaveBeenCalledTimes(1);
    expect(h.library).not.toHaveBeenCalled();
    h.insight.manifestRead('p2', manifestFor({}));
    h.insight.manifestRead('p3', { status: 'unavailable', reason: 'Logic is not read.' });
    expect(h.pending()).toBe(0);
    expect(h.sent).toEqual([]);
  });

  it('sends nothing when fewer than two samples fit, and looks again on a later trigger once the library grew', async () => {
    let library = [file('Kick Punchy 92 BPM.wav'), file('Snare Crack.wav'), file('Pad Warm Loop 140.wav')];
    const h = harness();
    h.library.mockImplementation(() => library);
    h.insight.handle(bounceInsight());
    await h.advance(SETTLE_MS);
    expect(h.library).toHaveBeenCalledTimes(1);
    expect(h.sent).toEqual([]);
    // The sample folder finishes indexing; the same tempo was never answered, so it is not deduped.
    library = LIBRARY;
    h.insight.handle(bounceInsight());
    await h.advance(MIN_INTERVAL_MS);
    expect(h.sent).toHaveLength(1);
  });

  it('runs from a settled save with the manifest it was given, only when tempo or key is new', async () => {
    const h = harness();
    h.insight.manifestRead('p1', manifestFor({ tempoBpm: 92 }));
    await h.advance(SETTLE_MS);
    expect(h.manifest).not.toHaveBeenCalled();
    expect(h.sent.map(event => event.trigger)).toEqual(['tempo_key']);
    // The same tempo again is not news, and schedules nothing.
    h.insight.manifestRead('p1', manifestFor({ tempoBpm: 92 }));
    expect(h.pending()).toBe(0);
  });

  it('dedupes per project, tempo and key: a later bounce with the same signature sends nothing', async () => {
    const h = harness();
    h.insight.handle(bounceInsight());
    await h.advance(SETTLE_MS);
    h.insight.handle(bounceInsight());
    await h.advance(MIN_INTERVAL_MS + SETTLE_MS);
    expect(h.manifest).toHaveBeenCalledTimes(2);
    expect(h.sent).toHaveLength(1);
    // Another project is its own signature.
    h.insight.handle(bounceInsight('p2'));
    await h.advance(SETTLE_MS);
    expect(h.sent.map(event => event.projectId)).toEqual(['p1', 'p2']);
  });

  it('runs at most once per project per ten minutes, deferring a change to the end of the window', async () => {
    // At 46 BPM the 92 BPM loops still fit, at half time.
    const h = harness({ manifests: [manifestFor({ tempoBpm: 92 }), manifestFor({ tempoBpm: 46 })] });
    h.insight.handle(bounceInsight());
    await h.advance(SETTLE_MS);
    expect(h.sent).toHaveLength(1);
    // A minute later the producer saves at a new tempo: news, but inside the window.
    await h.advance(60_000);
    h.insight.manifestRead('p1', manifestFor({ tempoBpm: 140 }));
    await h.advance(SETTLE_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.pending()).toBe(1);
    await h.advance(MIN_INTERVAL_MS - 60_000 - SETTLE_MS - 1);
    expect(h.sent).toHaveLength(1);
    await h.advance(1);
    // The deferred run reads the project as it is now (46 BPM), not the save from minutes ago.
    expect(h.manifest).toHaveBeenCalledTimes(2);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({ tempo: { bpm: 46 }, trigger: 'tempo_key' });
    expect(h.sent[1].samples[0].matches[0].text).toBe('tempo 92 matches at half time');
  });

  it('ignores everything but bounce insights and malformed events', async () => {
    const h = harness();
    for (const event of [null, 'x', { type: 'bounce_detected', projectId: 'p1' }, { type: 'stem_insight', projectId: 'p1' }, { type: 'bounce_insight' }]) {
      h.insight.handle(event);
    }
    await h.advance(SETTLE_MS * 2);
    expect(h.manifest).not.toHaveBeenCalled();
  });

  it('reset drops pending and in-flight runs and forgets signatures', async () => {
    let release: (value: ManifestOrFailure) => void = () => undefined;
    const h = harness();
    h.insight.handle(bounceInsight());
    h.insight.reset();
    await h.advance(SETTLE_MS);
    expect(h.manifest).not.toHaveBeenCalled();
    // A run already reading the project when the account switches sends nothing.
    h.manifest.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    h.insight.handle(bounceInsight());
    const advancing = h.advance(SETTLE_MS);
    await Promise.resolve();
    h.insight.reset();
    release(manifestFor({ tempoBpm: 92 }));
    await advancing;
    expect(h.sent).toEqual([]);
    // Signatures and the rate limit are forgotten too: the same project and tempo send again at once.
    h.insight.handle(bounceInsight());
    await h.advance(SETTLE_MS);
    expect(h.sent).toHaveLength(1);
  });
});
