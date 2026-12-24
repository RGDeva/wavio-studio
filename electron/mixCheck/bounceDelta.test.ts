// Bounce delta: the proactive bounce hint says how a new bounce measures against the earlier one,
// worded by Mix Version Compare. These tests pin the wording end to end (main event, renderer hint,
// "Details?" routing) and prove compare_mix_versions' own receipt did not change.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { matchAgentIntent } from '../../src/lib/agentIntent';
import { CHECK_MIX_COMMAND, SETTLE_MS, compareBouncesCommand, deriveHint, recordEvent, type HintEvent } from '../../src/lib/proactiveHints';
import { createAgentCommandExecutor } from '../agentCommands';
import type { MixAnalysis } from './analysis';
import type { AnalysisResult } from './analysisProtocol';
import { createBounceInsight, type BounceInsightDeps, type BounceInsightEvent } from './bounceInsight';
import type { MixFileRow } from './mixCheck';
import { versionLabels, versusSummary } from './mixVersions';

const BANDS = [['low', 'low end (below 120 Hz)', 0, 120], ['low_mid', 'low-mids (120 to 500 Hz)', 120, 500], ['mid', 'mids (500 Hz to 2 kHz)', 500, 2000],
  ['high_mid', 'upper mids (2 to 6 kHz)', 2000, 6000], ['high', 'highs (above 6 kHz)', 6000, null]] as const;
function fake(lufs: number | null, tp: number | null, clipRuns: number, bands: number[] = [-6, -8, -7, -10, -14]): MixAnalysis {
  return {
    status: 'verified',
    format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate: 48000, channels: 2, frames: 48000 * 200, durationSeconds: 200 },
    loudness: { integratedLufs: lufs, momentaryMaxLufs: -6, shortTermMaxLufs: -8, loudnessRangeLu: 6 },
    peaks: { samplePeakDbfs: -1, truePeakDbtp: tp, oversampling: 4 },
    clipping: { clippedSamples: clipRuns * 2, clipRuns },
    dcOffset: [0, 0],
    stereo: { correlation: 0.8, sideToMidDb: -12, effectivelyMono: false },
    bands: BANDS.map(([id, label, lowHz, highHz], n) => ({ id, label, lowHz, highHz, relativeDb: bands[n] })),
    notes: [],
  };
}

const DIR = '/Music/Glass Harbor/Bounces';
const at = (name: string) => `${DIR}/${name}`;
const row = (name: string, modified: string): MixFileRow => ({ id: `id-${name}`, file_path: at(name), file_name: name, role: null, local_status: 'present', modified_at: modified, project_id: 'gh' });
const V2 = 'Glass Harbor Mix v2.wav', V3 = 'Glass Harbor Mix v3.wav';
const rows = [row(V2, '2026-12-20T10:00:00Z'), row(V3, '2026-12-22T10:00:00Z')];
// The same two analyses compare_mix_versions measured when the frozen receipt was recorded.
const analyses: Record<string, MixAnalysis> = {
  [at(V2)]: fake(-4.74, -0.62, 1200),
  [at(V3)]: fake(-2.94, 0.02, 8800, [-4, -8, -7, -10, -15]),
};
const bounce = (name: string, projectId = 'gh') => ({ type: 'bounce_detected', filePath: at(name), projectId, role: 'mix', timestamp: 'x' });

/**
 * Bounce Insight on a fake disk: every file settles at once and its hash follows its content. Each
 * bounce event through `handle` writes new content first, so a re-bounce counts as new content;
 * `rewrite` overwrites a file in place with no event, the way the watcher reports a tracked path.
 */
function harness(options: { files?: MixFileRow[]; results?: Record<string, AnalysisResult>; analyze?: BounceInsightDeps['analyze'] } = {}) {
  const sent: BounceInsightEvent[] = [];
  const writes: Record<string, number> = {};
  const rewrite = (filePath: string) => { writes[filePath] = (writes[filePath] ?? 0) + 1; };
  const results = options.results ?? analyses;
  const analyze = vi.fn(options.analyze ?? (async (filePath: string) => results[filePath] ?? { status: 'unavailable' as const, reason: 'missing' }));
  const deps: BounceInsightDeps = {
    now: () => Date.parse('2026-12-24T10:00:00Z'),
    sleep: async () => undefined,
    size: async () => 1000,
    checksum: async filePath => `sha-${filePath}-${writes[filePath] ?? 0}`,
    analyze,
    send: event => { sent.push(event); },
    ...(options.files ? { projectFiles: () => options.files! } : {}),
  };
  const insight = createBounceInsight(deps);
  const handle = (event: ReturnType<typeof bounce>) => { rewrite(event.filePath); return insight.handle(event); };
  return { sent, analyze, insight, handle, rewrite };
}
const calls = (analyze: ReturnType<typeof vi.fn>, filePath: string) => analyze.mock.calls.filter(call => call[0] === filePath).length;

describe('versus wording', () => {
  it('uses Mix Version Compare thresholds, rounding and field names, facts only', () => {
    expect(versusSummary({ integratedLu: 1.8, truePeakDb: 0.64 })).toBe('+1.8 LU louder, true peak +0.6 dB');
    expect(versusSummary({ integratedLu: -2.26, truePeakDb: -1.04 })).toBe('-2.3 LU quieter, true peak -1.0 dB');
    expect(versusSummary({ integratedLu: 0.49, truePeakDb: -0.49 })).toBe('about the same loudness, true peak about the same');
    expect(versusSummary({ integratedLu: 0.5, truePeakDb: 0.5 })).toBe('+0.5 LU louder, true peak +0.5 dB');
    expect(versusSummary({ integratedLu: null, truePeakDb: 1 })).toBeNull();
    expect(versusSummary({ integratedLu: 1, truePeakDb: null })).toBeNull();
    for (const text of [versusSummary({ integratedLu: 3, truePeakDb: 2 }), versusSummary({ integratedLu: -3, truePeakDb: -2 })]) {
      expect(text).not.toMatch(/better|worse|improv/i);
    }
  });

  it('labels renders the way the receipt does', () => {
    expect(versionLabels(V3, V2)).toEqual(['v3', 'v2']);
    expect(versionLabels('Glass Harbor Master.wav', 'Glass Harbor Mix.wav')).toEqual(['Glass Harbor Master.wav', 'Glass Harbor Mix.wav']);
    expect(versionLabels('Glass Harbor v3.wav', 'Glass Harbor Final v3.wav')).toEqual(['Glass Harbor v3.wav', 'Glass Harbor Final v3.wav']);
  });
});

describe('bounce insight with a delta', () => {
  it('sends the first bounce exactly as before, with no comparison', async () => {
    const h = harness();
    await h.handle(bounce(V2));
    expect(h.sent).toEqual([{ type: 'bounce_insight', projectId: 'gh', filePath: at(V2), fileName: V2,
      integratedLufs: -4.74, truePeakDbtp: -0.62, clipRuns: 1200, measuredAt: '2026-12-24T10:00:00.000Z' }]);
    expect(h.sent[0]).not.toHaveProperty('versus');
  });

  it('compares the second bounce with the first measured this run, reusing that measurement', async () => {
    const h = harness();
    await h.handle(bounce(V2));
    await h.handle(bounce(V3));
    expect(h.sent[1]).toMatchObject({ fileName: V3, versus: { fileName: V2, label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' } });
    expect(JSON.stringify(h.sent[1].versus)).not.toContain('/');
    // One measurement per file: v2 was in hand, so nothing was measured again for the delta.
    expect(calls(h.analyze, at(V2))).toBe(1);
    expect(calls(h.analyze, at(V3))).toBe(1);
  });

  it('without a bounce this run, measures the version compare_mix_versions would pick once, in the background', async () => {
    const h = harness({ files: [rows[0]] });
    await h.handle(bounce(V3));
    expect(h.sent[0].versus).toEqual({ fileName: V2, label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' });
    expect(h.analyze).toHaveBeenCalledWith(at(V2), expect.objectContaining({ priority: 'background' }));
    expect(calls(h.analyze, at(V2))).toBe(1);
  });

  it('measures an earlier file at most once, even when it could not be measured', async () => {
    const h = harness({ files: [rows[0]], results: { [at(V2)]: { status: 'unsupported', reason: 'float 64' }, [at(V3)]: analyses[at(V3)] } });
    await h.handle(bounce(V3));
    // A re-bounce of v3 (new content) looks for v2 again and finds the failed attempt in hand.
    await h.handle(bounce(V3));
    expect(h.sent).toHaveLength(2);
    expect(h.sent.every(event => !('versus' in event))).toBe(true);
    expect(calls(h.analyze, at(V2))).toBe(1);
  });

  it('measures an earlier bounce again when it was overwritten in place, so the versus describes the audio on disk', async () => {
    // The producer re-bounces v2 in place to match v3. The watcher sends nothing for a tracked path.
    let v2Writes = 0;
    const h = harness({ analyze: async filePath => (filePath === at(V2) && v2Writes > 0 ? analyses[at(V3)] : analyses[filePath]) });
    await h.handle(bounce(V2));
    h.rewrite(at(V2));
    v2Writes++;
    await h.handle(bounce(V3));
    expect(calls(h.analyze, at(V2))).toBe(2);
    expect(h.sent[1].versus).toEqual({ fileName: V2, label: 'v2', summary: 'about the same loudness, true peak about the same' });
  });

  it('tries a failed earlier measurement again once the file changed', async () => {
    let v2Attempts = 0;
    const h = harness({ files: [rows[0]], analyze: async filePath => {
      if (filePath !== at(V2)) return analyses[filePath];
      return v2Attempts++ === 0 ? { status: 'unavailable', reason: 'pool busy' } : analyses[filePath];
    } });
    await h.handle(bounce(V3));
    expect(h.sent[0]).not.toHaveProperty('versus');
    h.rewrite(at(V2));
    await h.handle(bounce(V3));
    expect(calls(h.analyze, at(V2))).toBe(2);
    expect(h.sent[1].versus).toEqual({ fileName: V2, label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' });
  });

  it('tries a failed earlier measurement again after the next bounce event for that path, even with the same content', async () => {
    let v2Attempts = 0;
    const h = harness({ files: [rows[0]], analyze: async filePath => {
      if (filePath !== at(V2)) return analyses[filePath];
      return v2Attempts++ < 2 ? { status: 'unavailable', reason: 'file locked' } : analyses[filePath];
    } });
    await h.handle(bounce(V2));
    await h.insight.handle(bounce(V3));
    // The same v2 content is reported again: its own insight is not repeated, but the failure is forgotten.
    await h.insight.handle(bounce(V2));
    await h.handle(bounce(V3));
    expect(calls(h.analyze, at(V2))).toBe(3);
    expect(h.sent.map(event => event.fileName)).toEqual([V3, V3]);
    expect(h.sent[1].versus).toEqual({ fileName: V2, label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' });
  });

  it('keeps the plain insight when there is nothing earlier, another title or no gated audio to compare', async () => {
    const lonely = harness({ files: [] });
    await lonely.handle(bounce(V3));
    expect(lonely.sent[0]).not.toHaveProperty('versus');
    // Another song of the same project is not an earlier version of this one.
    const other = harness({ results: { ...analyses, [at('Night Drive Mix v1.wav')]: fake(-8, -1, 0) } });
    await other.handle(bounce('Night Drive Mix v1.wav'));
    await other.handle(bounce(V3));
    expect(other.sent[1]).not.toHaveProperty('versus');
    // An earlier render with no gated loudness gives Mix Version Compare nothing to state.
    const silent = harness({ results: { ...analyses, [at(V2)]: fake(null, null, 0) } });
    await silent.handle(bounce(V2));
    await silent.handle(bounce(V3));
    expect(silent.sent.map(event => 'versus' in event)).toEqual([false]);
  });

  it('sends nothing when reset (sign out or account switch) lands while the earlier file is measured', async () => {
    let release: (value: AnalysisResult) => void = () => undefined;
    let held = false;
    const h = harness({
      files: [rows[0]],
      // Only the first measurement of v2 is held open, so the test can reset in the middle of it.
      analyze: filePath => (filePath === at(V2) && !held ? new Promise(resolve => { held = true; release = resolve; }) : Promise.resolve(analyses[filePath])),
    });
    const run = h.handle(bounce(V3));
    await vi.waitFor(() => expect(calls(h.analyze, at(V2))).toBe(1));
    h.insight.reset();
    release(analyses[at(V2)]);
    await run;
    expect(h.sent).toEqual([]);
    // Nothing measured before the reset is reused after it.
    await h.handle(bounce(V3));
    expect(calls(h.analyze, at(V2))).toBe(2);
    expect(h.sent).toHaveLength(1);
  });
});

describe('hint, Details and receipt', () => {
  const frozen = JSON.parse(readFileSync(join(__dirname, '__tests__', 'compareMixVersionsReceipt.json'), 'utf8')) as unknown[];
  const executor = () => createAgentCommandExecutor({
    session: () => 'session',
    project: id => (id === 'gh' ? { name: 'Glass Harbor', source: '/Music/Glass Harbor/Glass Harbor.als' } : null),
    versions: () => [], files: () => [], package: async () => null,
    mixVersions: { projectFiles: () => rows, analyze: async filePath => analyses[filePath] },
  });

  it('keeps the compare_mix_versions receipt byte-identical', async () => {
    const command = executor();
    const out = [
      await command('compare_mix_versions', { projectId: 'gh' }),
      await command('compare_mix_versions', { projectId: 'gh', from: V2, to: V3 }),
    ];
    expect(JSON.stringify(out, null, 2)).toBe(JSON.stringify(frozen, null, 2));
  });

  it('shows the delta in the hint, and Details runs compare_mix_versions on exactly those two bounces', async () => {
    const h = harness();
    await h.handle(bounce(V2));
    await h.handle(bounce(V3));
    const T = 1_000_000;
    const events = [[bounce(V3), T - 8000], [h.sent[1], T]].reduce<HintEvent[]>((list, [payload, time]) => recordEvent(list, payload, time as number), []);
    const routes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
    const offered = deriveHint(events, { now: T + SETTLE_MS, projects: [{ id: 'gh', project_name: 'Glass Harbor' }], dismissed: new Set(), quiet:
      { busy: false, approvalPending: false, choicePending: false, inputHasText: false }, hasRoute: routes });
    expect(offered?.text).toBe('New bounce in Glass Harbor: Glass Harbor Mix v3.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP), 8800 clipped runs. '
      + 'Versus v2: +1.8 LU louder, true peak +0.6 dB. Details?');
    expect(offered?.command).toBe(compareBouncesCommand(V3, V2));
    expect(offered?.command).not.toBe(CHECK_MIX_COMMAND);
    const intent = matchAgentIntent(offered!.command);
    expect(intent).toEqual({ tool: 'compare_mix_versions', fields: { from: V2, to: V3 } });
    const result = await executor()('compare_mix_versions', { projectId: 'gh', ...(intent as { fields: Record<string, string> }).fields });
    // The same receipt as naming both versions by hand.
    expect(result).toEqual(frozen[1]);
  });
});
