import { describe, expect, it, vi } from 'vitest';
import type { MixAnalysis } from './analysis';
import type { AnalysisResult } from './analysisProtocol';
import {
  MAX_INSIGHT_SECONDS, SETTLE_MAX_MS, SETTLE_POLL_MS, createBounceInsight, insightCandidate, waitForStableSize,
  type BounceInsightDeps, type BounceInsightEvent,
} from './bounceInsight';

const FILE = '/Music/Glass Harbor/Bounces/Mix v3.wav';
const bounce = (filePath = FILE, overrides: Record<string, unknown> = {}) =>
  ({ type: 'bounce_detected', filePath, projectId: 'p1', role: 'mix', timestamp: 'x', ...overrides });

function analysis(overrides: { lufs?: number | null; peak?: number | null; runs?: number } = {}): MixAnalysis {
  return {
    status: 'verified',
    format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate: 48000, channels: 2, frames: 48000 * 180, durationSeconds: 180 },
    loudness: { integratedLufs: overrides.lufs === undefined ? -9.8 : overrides.lufs, momentaryMaxLufs: -7, shortTermMaxLufs: -8, loudnessRangeLu: 5 },
    peaks: { samplePeakDbfs: 0, truePeakDbtp: overrides.peak === undefined ? 0.4 : overrides.peak, oversampling: 4 },
    clipping: { clippedSamples: 900, clipRuns: overrides.runs ?? 312 },
    dcOffset: [0, 0], stereo: null, bands: null, notes: [],
  };
}

/** A fake clock and disk: `sizes` is the sequence of sizes each read returns, the last one repeating. */
function harness(options: { sizes?: Record<string, (number | null)[]>; checksum?: string | null; versionId?: string | null; result?: AnalysisResult } = {}) {
  let clock = 0;
  const reads = new Map<string, number>();
  const sent: BounceInsightEvent[] = [];
  const analyze = vi.fn(async () => options.result ?? analysis());
  const deps: BounceInsightDeps = {
    now: () => clock,
    sleep: async ms => { clock += ms; },
    size: async filePath => {
      const sequence = options.sizes?.[filePath] ?? [1000];
      const n = reads.get(filePath) ?? 0;
      reads.set(filePath, n + 1);
      return sequence[Math.min(n, sequence.length - 1)];
    },
    checksum: async filePath => (options.checksum === undefined ? `sha-${filePath}` : options.checksum),
    versionIdFor: () => options.versionId ?? null,
    analyze,
    send: event => { sent.push(event); },
  };
  return { deps, sent, analyze, time: () => clock, insight: createBounceInsight(deps) };
}

describe('bounce insight', () => {
  it('measures a settled render off thread and sends only measured numbers', async () => {
    const h = harness({ sizes: { [FILE]: [100, 500, 1000, 1000] }, versionId: 'v7' });
    await h.insight.handle(bounce());
    expect(h.analyze).toHaveBeenCalledTimes(1);
    expect(h.analyze).toHaveBeenCalledWith(FILE, { maxDurationSeconds: MAX_INSIGHT_SECONDS, priority: 'background' });
    // Three polls until two reads agreed.
    expect(h.time()).toBe(3 * SETTLE_POLL_MS);
    expect(h.sent).toEqual([{
      type: 'bounce_insight', projectId: 'p1', versionId: 'v7', filePath: FILE, fileName: 'Mix v3.wav',
      integratedLufs: -9.8, truePeakDbtp: 0.4, clipRuns: 312, measuredAt: new Date(3 * SETTLE_POLL_MS).toISOString(),
    }]);
  });

  it('leaves versionId out when no version exists for that content', async () => {
    const h = harness();
    await h.insight.handle(bounce());
    expect(h.sent[0]).not.toHaveProperty('versionId');
  });

  it('gives up quietly on a render still growing after the maximum wait, or one that vanished', async () => {
    const growing = Array.from({ length: 100 }, (_, n) => (n + 1) * 1000);
    const h = harness({ sizes: { [FILE]: growing } });
    await h.insight.handle(bounce());
    expect(h.analyze).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    expect(h.time()).toBeLessThanOrEqual(SETTLE_MAX_MS + SETTLE_POLL_MS);
    const gone = harness({ sizes: { [FILE]: [1000, null] } });
    await gone.insight.handle(bounce());
    expect(gone.analyze).not.toHaveBeenCalled();
    const empty = harness({ sizes: { [FILE]: [0] } });
    await empty.insight.handle(bounce());
    expect(empty.analyze).not.toHaveBeenCalled();
  });

  it('measures each file content once: duplicate events, the same checksum and the same version are ignored', async () => {
    const h = harness();
    await Promise.all([h.insight.handle(bounce()), h.insight.handle(bounce())]);
    await h.insight.handle(bounce());
    expect(h.analyze).toHaveBeenCalledTimes(1);
    // A copy with identical content under another name is the same render.
    const copy = harness({ checksum: 'same' });
    await copy.insight.handle(bounce('/a/Bounces/One mix.wav'));
    await copy.insight.handle(bounce('/a/Bounces/Two mix.wav'));
    expect(copy.analyze).toHaveBeenCalledTimes(1);
    expect(copy.sent).toHaveLength(1);
    const version = harness({ versionId: 'v1' });
    await version.insight.handle(bounce('/a/Bounces/One mix.wav'));
    await version.insight.handle(bounce('/a/Bounces/Two mix.wav'));
    expect(version.analyze).toHaveBeenCalledTimes(1);
  });

  it('measures again after a reset, and drops a pass that started before it', async () => {
    const h = harness();
    await h.insight.handle(bounce());
    h.insight.reset();
    await h.insight.handle(bounce());
    expect(h.sent).toHaveLength(2);
    const racing = harness();
    const run = racing.insight.handle(bounce());
    racing.insight.reset();
    await run;
    expect(racing.sent).toEqual([]);
  });

  it('sends nothing when analysis fails, is unsupported, or finds silence', async () => {
    for (const result of [
      { status: 'unavailable', reason: 'The file could not be read.' },
      { status: 'unsupported', reason: 'Longer than 30 minutes.' },
      analysis({ lufs: null }),
      analysis({ peak: null }),
    ] as AnalysisResult[]) {
      const h = harness({ result });
      await h.insight.handle(bounce());
      expect(h.sent).toEqual([]);
    }
    const noHash = harness({ checksum: null });
    await noHash.insight.handle(bounce());
    expect(noHash.analyze).not.toHaveBeenCalled();
  });

  it('reports a clean render with zero clip runs as measured', async () => {
    const h = harness({ result: analysis({ lufs: -14.2, peak: -1.1, runs: 0 }) });
    await h.insight.handle(bounce());
    expect(h.sent[0]).toMatchObject({ integratedLufs: -14.2, truePeakDbtp: -1.1, clipRuns: 0 });
  });

  it('only picks own renders in a known project, as WAV or AIFF', () => {
    expect(insightCandidate(bounce())).toEqual({ projectId: 'p1', filePath: FILE, fileName: 'Mix v3.wav', role: 'mix' });
    expect(insightCandidate(bounce('/a/Bounces/Song master.aiff', { role: 'master' }))).not.toBeNull();
    expect(insightCandidate(bounce('/a/Bounces/Song mix.mp3'))).toBeNull();
    expect(insightCandidate(bounce('/a/Bounces/Song mix.flac'))).toBeNull();
    expect(insightCandidate(bounce('/a/Bounces/Kick.wav', { role: 'stem' }))).toBeNull();
    expect(insightCandidate(bounce('/a/Stems/Bass mix.wav'))).toBeNull();
    expect(insightCandidate(bounce('/a/Bounces/Midnight City reference.wav'))).toBeNull();
    expect(insightCandidate(bounce(FILE, { projectId: undefined }))).toBeNull();
    expect(insightCandidate({ type: 'dependency_found', filePath: FILE, projectId: 'p1' })).toBeNull();
    expect(insightCandidate(null)).toBeNull();
  });

  it('settles on two equal reads one poll apart', async () => {
    let clock = 0;
    const sizes = [10, 10];
    const deps = { now: () => clock, sleep: async (ms: number) => { clock += ms; }, size: async () => sizes.shift() ?? 10 };
    expect(await waitForStableSize(FILE, deps)).toBe(10);
    expect(clock).toBe(SETTLE_POLL_MS);
  });
});
