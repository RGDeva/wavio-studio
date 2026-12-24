// Master delivery hint: a new master that fails check_delivery's default preset says so in its bounce
// hint, in check_delivery's own words, from the measurement Bounce Insight already made. These tests
// pin the wording end to end (main event, renderer hint, "Details?" routing, insight log) and prove
// check_delivery's own receipt did not change.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Wraps the real deliveryFailures so the tests can see whether Bounce Insight ran it, without changing it.
const spy = vi.hoisted(() => ({ calls: 0 }));
vi.mock('./delivery', async importOriginal => {
  const actual = await importOriginal<typeof import('./delivery')>();
  return { ...actual, deliveryFailures: (...args: Parameters<typeof actual.deliveryFailures>) => { spy.calls++; return actual.deliveryFailures(...args); } };
});

import { matchAgentIntent } from '../../src/lib/agentIntent';
import { CHECK_MIX_COMMAND, SETTLE_MS, compareBouncesCommand, deliveryCommand, deriveHint, recordEvent, type HintEvent } from '../../src/lib/proactiveHints';
import { createAgentCommandExecutor } from '../agentCommands';
import { createInsightLog, recentInsightsReceipt } from '../insights/insightLog';
import type { MixAnalysis } from './analysis';
import type { AnalysisResult } from './analysisProtocol';
import { createBounceInsight, isPremasterName, type BounceInsightDeps, type BounceInsightEvent } from './bounceInsight';
import { deliveryFailures } from './delivery';
import {
  CLEAN_MASTER, HOT_MASTER, LOW_RATE_MASTER, RECORDED_CALLS, masterPath, masterRows, measureMasters,
} from './__tests__/deliveryMasters';

let analyses: Record<string, MixAnalysis> = {};
beforeAll(async () => { analyses = await measureMasters(); });
beforeEach(() => { spy.calls = 0; });

const HOT_FAILS = ['mono (stereo expected)', 'clipping (2640 runs)', 'true peak (+0.0 dBTP, limit -1.0)'];
const bounce = (name: string, role: string) => ({ type: 'bounce_detected', filePath: masterPath(name), projectId: 'gh', role, timestamp: 'x' });

function harness(options: { analyze?: BounceInsightDeps['analyze'] } = {}) {
  const sent: BounceInsightEvent[] = [];
  let hashes = 0;
  const analyze = vi.fn(options.analyze ?? (async (filePath: string): Promise<AnalysisResult> => analyses[filePath] ?? { status: 'unavailable', reason: 'missing' }));
  const insight = createBounceInsight({
    now: () => Date.parse('2026-12-24T10:00:00Z'),
    sleep: async () => undefined,
    size: async () => 1000,
    checksum: async filePath => `sha-${filePath}-${hashes++}`,
    analyze,
    send: event => { sent.push(event); },
  });
  return { sent, analyze, insight };
}
const calls = (analyze: ReturnType<typeof vi.fn>, filePath: string) => analyze.mock.calls.filter(call => call[0] === filePath).length;

describe('deliveryFailures', () => {
  it('runs the checks check_delivery runs by default and keeps only the failures, in its wording', () => {
    expect(deliveryFailures(analyses[masterPath(HOT_MASTER)])).toEqual({ preset: 'distribution', checks: 9, fails: HOT_FAILS });
    expect(deliveryFailures(analyses[masterPath(LOW_RATE_MASTER)])).toEqual({ preset: 'distribution', checks: 9, fails: ['22.1 kHz (needs 44.1 kHz or higher)'] });
    // 16-bit is a warning for distribution, not a failure, and warnings add nothing.
    expect(deliveryFailures(analyses[masterPath(CLEAN_MASTER)])).toBeNull();
  });
});

describe('bounce insight for a master', () => {
  it('sends the failing checks with the master, measured once', async () => {
    const h = harness();
    await h.insight.handle(bounce(HOT_MASTER, 'master'));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].delivery).toEqual({ preset: 'distribution', checks: 9, fails: HOT_FAILS });
    expect(JSON.stringify(h.sent[0].delivery)).not.toMatch(/[\\/]/);
    // No second analysis: the delivery checks read the measurement the bounce pass already made.
    expect(calls(h.analyze, masterPath(HOT_MASTER))).toBe(1);
    expect(h.analyze).toHaveBeenCalledTimes(1);
  });

  it('sends a passing master exactly as before', async () => {
    const h = harness();
    await h.insight.handle(bounce(CLEAN_MASTER, 'master'));
    const a = analyses[masterPath(CLEAN_MASTER)];
    expect(h.sent).toEqual([{ type: 'bounce_insight', projectId: 'gh', filePath: masterPath(CLEAN_MASTER), fileName: CLEAN_MASTER,
      integratedLufs: a.loudness.integratedLufs, truePeakDbtp: a.peaks.truePeakDbtp, clipRuns: a.clipping.clipRuns, measuredAt: '2026-12-24T10:00:00.000Z' }]);
    expect(spy.calls).toBe(1);
  });

  it('never runs the delivery checks on a mix, even one that would fail them', async () => {
    const h = harness();
    await h.insight.handle(bounce(HOT_MASTER, 'mix'));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).not.toHaveProperty('delivery');
    expect(spy.calls).toBe(0);
    // Stems and takes never reach a measurement at all.
    await h.insight.handle({ ...bounce('Drums.wav', 'stem'), filePath: '/Music/Glass Harbor/Stems/Drums.wav' });
    await h.insight.handle({ ...bounce('Lead Vox take 5.wav', 'unknown'), filePath: '/Music/Glass Harbor/Recordings/Lead Vox take 5.wav' });
    expect(h.sent).toHaveLength(1);
    expect(spy.calls).toBe(0);
  });

  // The classifier calls all of these masters; each would fail distribution with the hot master's audio.
  const PREMASTERS = ['Song Pre-Master.wav', 'Song pre master.wav', 'Song_premaster.wav', 'Song PreMaster v2.wav', 'Song pre_mastered.aif',
    'Song Mix for mastering.wav', 'Song (for mastering).wav', 'Song Mastering Mix.wav', 'Song mix to master.wav', 'Song to be mastered.wav',
    'Song ready for mastering.wav', 'Song unmastered.wav', 'Song not mastered.wav', 'Song before mastering.wav', 'Song-mastering-version.wav'];

  it('never flags a premaster or a mix for mastering, even with the master role and failing audio', async () => {
    const hot = async (): Promise<AnalysisResult> => analyses[masterPath(HOT_MASTER)];
    for (const name of PREMASTERS) {
      expect(isPremasterName(name)).toBe(true);
      const h = harness({ analyze: hot });
      await h.insight.handle(bounce(name, 'master'));
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0], name).not.toHaveProperty('delivery');
    }
    expect(spy.calls).toBe(0);
  });

  it('still flags a real master by name, including ones that only look close to the premaster words', async () => {
    const hot = async (): Promise<AnalysisResult> => analyses[masterPath(HOT_MASTER)];
    for (const name of ['Song Master.wav', 'Song Final Master v3.wav', 'Song_MASTER_24bit.wav', 'Song Remastered.wav', 'Toast Master.wav', 'Song Mastered.wav']) {
      expect(isPremasterName(name), name).toBe(false);
      const h = harness({ analyze: hot });
      await h.insight.handle(bounce(name, 'master'));
      expect(h.sent[0].delivery, name).toEqual({ preset: 'distribution', checks: 9, fails: HOT_FAILS });
    }
  });

  it('sends nothing when reset (sign out or account switch) lands while the master is measured', async () => {
    let release: (value: AnalysisResult) => void = () => undefined;
    const h = harness({ analyze: () => new Promise(resolve => { release = resolve; }) });
    const run = h.insight.handle(bounce(HOT_MASTER, 'master'));
    await vi.waitFor(() => expect(h.analyze).toHaveBeenCalledTimes(1));
    h.insight.reset();
    release(analyses[masterPath(HOT_MASTER)]);
    await run;
    expect(h.sent).toEqual([]);
    expect(spy.calls).toBe(0);
  });
});

describe('hint, Details, insight log and receipt', () => {
  const frozen = JSON.parse(readFileSync(join(__dirname, '__tests__', 'checkDeliveryReceipt.json'), 'utf8')) as unknown[];
  const executor = () => createAgentCommandExecutor({
    session: () => 'session',
    project: id => (id === 'gh' ? { name: 'Glass Harbor', source: '/Music/Glass Harbor/Glass Harbor.als' } : null),
    versions: () => [], files: () => [], package: async () => null,
    mixCheck: { projectFiles: () => masterRows, libraryFiles: () => [], analyze: async filePath => analyses[filePath] },
  });
  const routes = (command: string) => { const intent = matchAgentIntent(command); return !!intent && 'tool' in intent; };
  const T = 1_000_000;
  const offer = (events: Array<[unknown, number]>, hasRoute = routes) => deriveHint(events.reduce<HintEvent[]>((list, [payload, time]) => recordEvent(list, payload, time), []), {
    now: T + SETTLE_MS, projects: [{ id: 'gh', project_name: 'Glass Harbor' }], dismissed: new Set(),
    quiet: { busy: false, approvalPending: false, choicePending: false, inputHasText: false }, hasRoute,
  });

  it('keeps the check_delivery receipt byte-identical', async () => {
    const command = executor();
    const out = [];
    for (const args of RECORDED_CALLS) out.push(await command('check_delivery', args));
    expect(JSON.stringify(out, null, 2) + '\n').toBe(readFileSync(join(__dirname, '__tests__', 'checkDeliveryReceipt.json'), 'utf8'));
  });

  it('names two failures and counts the rest, and Details runs check_delivery on exactly that master', async () => {
    const h = harness();
    await h.insight.handle(bounce(HOT_MASTER, 'master'));
    const offered = offer([[bounce(HOT_MASTER, 'master'), T - 8000], [h.sent[0], T]]);
    expect(offered?.text).toBe('New bounce in Glass Harbor: Glass Harbor Master.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP). '
      + 'Delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (2640 runs) and 1 more. Details?');
    expect(offered?.reason).toContain('Checked for distribution the way Delivery Check does; failing: mono (stereo expected); clipping (2640 runs); true peak (+0.0 dBTP, limit -1.0).');
    expect(offered?.command).toBe('Check \u201cGlass Harbor Master.wav\u201d for distribution');
    const intent = matchAgentIntent(offered!.command);
    expect(intent).toEqual({ tool: 'check_delivery', fields: { file: HOT_MASTER, preset: 'distribution' } });
    const result = await executor()('check_delivery', { projectId: 'gh', ...(intent as { fields: Record<string, string> }).fields });
    // The same receipt as asking for that file by name with the preset named.
    expect(result).toEqual(frozen[1]);
    // And the hint's failures are the receipt's own fragments.
    for (const fail of HOT_FAILS) expect((frozen[1] as { receipt: { summary: string } }).receipt.summary).toContain(fail);
  });

  it('states one failure in the headline grammar of check_delivery', async () => {
    const h = harness();
    await h.insight.handle(bounce(LOW_RATE_MASTER, 'master'));
    const offered = offer([[bounce(LOW_RATE_MASTER, 'master'), T - 8000], [h.sent[0], T]]);
    expect(offered?.text).toMatch(/\. Delivery \(distribution\): 1 of 9 checks fails: 22\.1 kHz \(needs 44\.1 kHz or higher\)\. Details\?$/);
    expect(offered?.command).toBe(deliveryCommand(LOW_RATE_MASTER, 'distribution'));
  });

  it('leaves a passing master hint unchanged, with Mix Check for Details', async () => {
    const h = harness();
    await h.insight.handle(bounce(CLEAN_MASTER, 'master'));
    const offered = offer([[bounce(CLEAN_MASTER, 'master'), T - 8000], [h.sent[0], T]]);
    expect(offered?.text).not.toContain('Delivery');
    expect(offered?.text).toMatch(/^New bounce in Glass Harbor: Glass Harbor Master v2\.wav, .* LUFS, .*\. Details\?$/);
    expect(offered?.command).toBe(CHECK_MIX_COMMAND);
  });

  it('with a comparison too, says both and Details runs the delivery check; the comparison is the fallback', () => {
    const event = { type: 'bounce_insight', projectId: 'gh', filePath: masterPath(HOT_MASTER), fileName: HOT_MASTER, integratedLufs: -2.96, truePeakDbtp: 0.03,
      clipRuns: 2640, measuredAt: '2026-12-24T10:00:00.000Z', versus: { fileName: 'Glass Harbor Mix v3.wav', label: 'Glass Harbor Mix v3.wav', summary: 'about the same loudness, true peak about the same' },
      delivery: { preset: 'distribution', checks: 9, fails: HOT_FAILS.slice(0, 2) } };
    const offered = offer([[bounce(HOT_MASTER, 'master'), T - 8000], [event, T]]);
    expect(offered?.text).toBe('New bounce in Glass Harbor: Glass Harbor Master.wav, -3.0 LUFS, true peak 0.0 dBTP (over -1 dBTP). '
      + 'Versus Glass Harbor Mix v3.wav: about the same loudness, true peak about the same. '
      + 'Delivery (distribution): 2 of 9 checks fail: mono (stereo expected) and clipping (2640 runs). Details?');
    expect(offered?.command).toBe(deliveryCommand(HOT_MASTER, 'distribution'));
    // When the delivery phrase cannot be routed, Details falls back to the comparison, then Mix Check.
    const compare = compareBouncesCommand(HOT_MASTER, 'Glass Harbor Mix v3.wav');
    expect(offer([[bounce(HOT_MASTER, 'master'), T - 8000], [event, T]], command => command === compare)?.command).toBe(compare);
    expect(offer([[bounce(HOT_MASTER, 'master'), T - 8000], [event, T]], () => false)?.command).toBe(CHECK_MIX_COMMAND);
  });

  it('logs the failure summary with the bounce, names only, and recent_insights says it', async () => {
    const h = harness();
    await h.insight.handle(bounce(HOT_MASTER, 'master'));
    const log = createInsightLog({ now: () => Date.parse('2026-12-24T15:00:00Z') });
    expect(log.record(h.sent[0])).toBe(true);
    const snapshot = log.snapshot('gh');
    expect(snapshot.entries[0]).toMatchObject({ kind: 'bounce', fileName: HOT_MASTER, delivery: { preset: 'distribution', checks: 9, fails: HOT_FAILS } });
    const { summary, evidence } = recentInsightsReceipt('Glass Harbor', snapshot, 10, Date.parse('2026-12-24T15:00:00Z'));
    expect(summary).toContain('new bounce Glass Harbor Master.wav (-2.9 LUFS, true peak 0.0 dBTP, 2640 clipped runs; '
      + 'delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (2640 runs) and 1 more)');
    expect(evidence[0]).toContain('| delivery (distribution): 3 of 9 checks fail: mono (stereo expected); clipping (2640 runs); true peak (+0.0 dBTP, limit -1.0) (checked the way Delivery Check does');
    expect(JSON.stringify({ summary, evidence, entry: snapshot.entries[0] })).not.toContain('/Music');
  });
});
