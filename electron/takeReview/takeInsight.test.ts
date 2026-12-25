import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeMixFile } from '../mixCheck/analysis';
import type { AnalysisResult } from '../mixCheck/analysisProtocol';
import type { MixFileRow } from '../mixCheck/mixCheck';
import { wav } from '../mixCheck/__tests__/wavFixture';
import { takeFlags } from './takeReview';
import { TAKE_RATE_MS, TAKE_SETTLE_MS, createTakeInsight, takeCandidate, type TakeInsightEvent } from './takeInsight';

const root = mkdtempSync(join(tmpdir(), 'wavi-take-insight-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A mono sine take; amplitude above 1 clamps at full scale and clips. */
const take = (amplitude: number, seconds = 2.5) => wav({ bits: 16, channels: 1, seconds, sampleRate: 44_100, signal: (_channel, frame) => amplitude * Math.sin(2 * Math.PI * 330 * frame / 44_100) });

const writeTemp = (name: string, audio: Buffer) => { const filePath = join(root, name); writeFileSync(filePath, audio); return filePath; };

let projectCount = 0;
/** A fresh indexed project folder per test, so dedupe state and file rows never leak between tests. */
function harness(options: { analyze?: (filePath: string) => Promise<AnalysisResult> } = {}) {
  const project = join(root, `Glass Harbor ${++projectCount}`);
  mkdirSync(join(project, 'Recordings'), { recursive: true });
  const rows: MixFileRow[] = [];
  const sent: TakeInsightEvent[] = [];
  const analyze = vi.fn(async (filePath: string, _options: { priority: 'background' }) => (options.analyze ?? analyzeMixFile)(filePath));
  const insight = createTakeInsight({
    now: () => Date.now(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    projectFiles: () => rows,
    analyze,
    send: event => { sent.push(event); },
  });
  const pathOf = (relative: string) => join(project, ...relative.split('/'));
  const index = (relative: string) => {
    const filePath = pathOf(relative);
    if (!rows.some(row => row.file_path === filePath)) {
      rows.push({ id: relative, file_path: filePath, file_name: relative.split('/').pop()!, role: 'stem', local_status: 'present', modified_at: new Date().toISOString(), project_id: 'p1' });
    }
  };
  /** Writes a take the way the watcher reports it: indexed (unless told otherwise), then the event. */
  const land = (relative: string, audio: Buffer, { indexed = true } = {}) => {
    const filePath = pathOf(relative);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, audio);
    // The clock is faked, so stamp the file with it, as a real write stamps it with the real clock.
    utimesSync(filePath, Date.now() / 1000, Date.now() / 1000);
    if (indexed) index(relative);
    insight.handle({ type: 'dependency_found', filePath, projectId: 'p1', timestamp: 'x' });
  };
  /** One look: lets the timer fire and waits for the background work it started. */
  const look = async () => { await vi.advanceTimersByTimeAsync(TAKE_SETTLE_MS); await insight.idle(); };
  /** A take is measured on the second look, once its size held across one settle window. */
  const settle = async () => { await look(); await look(); };
  return { project, rows, sent, analyze, insight, pathOf, index, land, look, settle };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('take insight', () => {
  it('sends nothing while a take is still growing, and measures it once its size holds', async () => {
    const h = harness();
    const full = take(1.2, 3);
    // The DAW has written the header and the first part of the take.
    h.land('Recordings/Lead Vox take 1.wav', full.subarray(0, 40_000));
    await h.look();
    appendFileSync(h.pathOf('Recordings/Lead Vox take 1.wav'), full.subarray(40_000, 120_000));
    await h.look();
    appendFileSync(h.pathOf('Recordings/Lead Vox take 1.wav'), full.subarray(120_000));
    await h.look();
    // Every look so far saw a different size, so nothing was measured.
    expect(h.analyze).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    // The recording stopped: same size at the next look.
    await h.look();
    expect(h.analyze).toHaveBeenCalledTimes(1);
    expect(h.analyze.mock.calls[0][1]).toEqual({ priority: 'background' });
    expect(h.sent).toHaveLength(1);
  });

  it('sends nothing for clean takes', async () => {
    const h = harness();
    h.land('Recordings/Lead Vox take 1.wav', take(0.3));
    h.land('Recordings/Lead Vox take 2.wav', take(0.4));
    await h.settle();
    expect(h.analyze).toHaveBeenCalledTimes(2);
    expect(h.sent).toEqual([]);
  });

  it('names a clipped take with Take Review wording, once', async () => {
    const h = harness();
    h.land('Recordings/Lead Vox take 1.wav', take(0.3));
    h.land('Recordings/Lead Vox take 2.wav', take(1.2));
    await h.settle();
    expect(h.sent).toEqual([{
      type: 'take_insight', projectId: 'p1', source: 'Lead Vox', key: expect.stringMatching(/^[0-9a-f]{12}$/),
      takes: [{ name: 'Lead Vox take 2', problems: ['Clipped'] }], measuredAt: new Date(Date.now()).toISOString(),
    }]);
    // No path anywhere in the event.
    expect(JSON.stringify(h.sent)).not.toContain(h.project);
    await h.settle();
    expect(h.sent).toHaveLength(1);
  });

  it('reports too quiet, very short and inconsistent level, never noisy', async () => {
    const h = harness();
    h.land('Recordings/Gtr DI 1.wav', take(0.05));
    h.land('Recordings/Gtr DI 2.wav', take(0.4, 1));
    await h.settle();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].source).toBe('Gtr DI');
    expect(h.sent[0].takes).toEqual([{ name: 'Gtr DI 1', problems: ['Too quiet'] }, { name: 'Gtr DI 2', problems: ['Very short'] }]);

    // Inconsistent level needs three takes of the source measured this run, as Take Review needs three.
    const level = harness();
    level.land('Recordings/Lead Vox take 1.wav', take(0.9));
    level.land('Recordings/Lead Vox take 2.wav', take(0.9));
    await level.settle();
    expect(level.sent).toEqual([]);
    level.land('Recordings/Lead Vox take 3.wav', take(0.15));
    await level.settle();
    expect(level.sent.map(event => event.takes)).toEqual([[{ name: 'Lead Vox take 3', problems: ['Inconsistent level'] }]]);
    // Only the new take was measured on the second pass.
    expect(level.analyze).toHaveBeenCalledTimes(3);

    // A loud noise floor with real activity is noisy in Take Review, and no reason to interrupt a take.
    // Half hiss, half hiss under a tone: a noise floor well above -50 dBFS with real activity.
    const hiss = wav({ bits: 16, channels: 1, seconds: 3, sampleRate: 44_100,
      signal: (_channel, frame) => 0.03 * (Math.random() * 2 - 1) + (frame > 66_150 ? 0.5 * Math.sin(2 * Math.PI * 330 * frame / 44_100) : 0) });
    const measured = await analyzeMixFile(writeTemp('hiss.wav', hiss));
    expect(measured.status === 'verified' && takeFlags(measured)).toEqual(['noisy']);
    const noisy = harness();
    noisy.land('Recordings/Vox take 1.wav', hiss);
    await noisy.settle();
    expect(noisy.analyze).toHaveBeenCalledTimes(1);
    expect(noisy.sent).toEqual([]);
  });

  it('never measures or reports the same take twice, and treats an overwritten take as new', async () => {
    const h = harness();
    h.land('Recordings/Lead Vox take 1.wav', take(1.2));
    await h.settle();
    // A rescan or a touch-free change event reports the same file again.
    h.insight.handle({ type: 'dependency_found', filePath: h.pathOf('Recordings/Lead Vox take 1.wav'), projectId: 'p1' });
    await h.settle();
    expect(h.analyze).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(1);
    // Recorded again over the same name, past the rate window: different content, new hint.
    await vi.advanceTimersByTimeAsync(TAKE_RATE_MS);
    h.land('Recordings/Lead Vox take 1.wav', take(1.3, 3));
    await h.settle();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].key).not.toBe(h.sent[0].key);
  });

  it('sends at most one hint per source a minute and holds later problems for one combined hint', async () => {
    const h = harness();
    h.land('Recordings/Lead Vox take 1.wav', take(1.2));
    await h.settle();
    expect(h.sent).toHaveLength(1);
    h.land('Recordings/Lead Vox take 2.wav', take(1.2));
    await h.settle();
    h.land('Recordings/Lead Vox take 3.wav', take(0.05));
    // Another source is not held back by Lead Vox.
    h.land('Recordings/Gtr DI 1.wav', take(1.2));
    await h.settle();
    expect(h.sent.map(event => event.source)).toEqual(['Lead Vox', 'Gtr DI']);
    // The minute since the first Lead Vox hint runs out: takes 2 and 3 arrive together.
    await vi.advanceTimersByTimeAsync(TAKE_RATE_MS);
    expect(h.sent).toHaveLength(3);
    expect(h.sent[2]).toMatchObject({ source: 'Lead Vox', takes: [{ name: 'Lead Vox take 2', problems: ['Clipped'] }, { name: 'Lead Vox take 3', problems: ['Too quiet', 'Inconsistent level'] }] });
    await vi.advanceTimersByTimeAsync(TAKE_RATE_MS);
    expect(h.sent).toHaveLength(3);
  });

  it('a reset or account switch mid-run sends nothing, held hints included', async () => {
    // Measurement in flight when the account switches.
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const measuring = new Promise<void>(resolve => { started = resolve; });
    const h = harness({ analyze: async filePath => { started(); await gate; return analyzeMixFile(filePath); } });
    h.land('Recordings/Lead Vox take 1.wav', take(1.2));
    await h.look();
    await vi.advanceTimersByTimeAsync(TAKE_SETTLE_MS);
    await measuring;
    expect(h.analyze).toHaveBeenCalledTimes(1);
    h.insight.reset();
    release();
    await h.insight.idle();
    await h.settle();
    expect(h.sent).toEqual([]);

    // A settle wait pending at the reset never fires.
    const waiting = harness();
    waiting.land('Recordings/Lead Vox take 1.wav', take(1.2));
    await waiting.look();
    waiting.insight.reset();
    await waiting.settle();
    expect(waiting.analyze).not.toHaveBeenCalled();

    // A hint held for the rate limit is dropped.
    const held = harness();
    held.land('Recordings/Lead Vox take 1.wav', take(1.2));
    await held.settle();
    held.land('Recordings/Lead Vox take 2.wav', take(1.2));
    await held.settle();
    expect(held.sent).toHaveLength(1);
    held.insight.reset();
    await vi.advanceTimersByTimeAsync(TAKE_RATE_MS * 2);
    expect(held.sent).toHaveLength(1);
  });

  it('looks again when the watcher reported a take before its index row landed', async () => {
    const h = harness();
    h.land('Recordings/Lead Vox take 1.wav', take(1.2), { indexed: false });
    await h.settle();
    expect(h.sent).toEqual([]);
    // The watcher's row lands; the next look (no new file event) measures it.
    h.index('Recordings/Lead Vox take 1.wav');
    await h.look();
    expect(h.sent).toHaveLength(1);
  });

  it('leaves takes recorded before it started to review_takes, and files Take Review does not call takes', async () => {
    const h = harness();
    h.land('Recordings/Lead Vox take 1.wav', take(1.2));
    const old = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(h.pathOf('Recordings/Lead Vox take 1.wav'), old, old);
    // A bounce, a stem and a sample are not takes, by Take Review's own rules.
    h.land('Bounces/Glass Harbor Mix v3.wav', take(1.2));
    h.land('Stems/Drums.wav', take(1.2));
    h.land('Samples/Kick 01.wav', take(1.2));
    await h.settle();
    expect(h.analyze).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });

  it('leaves takes the watcher found by scanning an added folder to review_takes, and flags takes recorded into it after', async () => {
    const h = harness();
    // Recorded after Studio started but before the folder was added: the watcher reports it from
    // its one-time scan of the folder's existing files.
    const takePath = h.pathOf('Recordings/Lead Vox take 1.wav');
    writeFileSync(takePath, take(1.2));
    utimesSync(takePath, Date.now() / 1000, Date.now() / 1000);
    h.index('Recordings/Lead Vox take 1.wav');
    await vi.advanceTimersByTimeAsync(5000);
    h.insight.handle({ type: 'dependency_found', filePath: takePath, projectId: 'p1', timestamp: 'x', fromScan: true });
    await h.settle();
    expect(h.analyze).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    // A take recorded into that folder afterwards is new, and take 1 stays out of its hint.
    h.land('Recordings/Lead Vox take 2.wav', take(1.2));
    await h.settle();
    expect(h.sent).toHaveLength(1);
    expect(JSON.stringify(h.sent[0])).toContain('Lead Vox take 2');
    expect(JSON.stringify(h.sent[0])).not.toContain('Lead Vox take 1');
  });

  it('flags the first take in a folder the DAW creates mid-session, though the watcher reports it seconds after the write', async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(30_000);
    // Ableton creates Samples/Recorded on the first record. The watcher waits for the write to
    // finish (about 3 s) and its own stability check (1.5 s), so the event comes about 5 s after
    // the file's last modification.
    const takePath = h.pathOf('Samples/Recorded/Lead Vox take 1.wav');
    mkdirSync(join(takePath, '..'), { recursive: true });
    writeFileSync(takePath, take(1.2));
    utimesSync(takePath, Date.now() / 1000, Date.now() / 1000);
    h.index('Samples/Recorded/Lead Vox take 1.wav');
    await vi.advanceTimersByTimeAsync(5000);
    h.insight.handle({ type: 'dependency_found', filePath: takePath, projectId: 'p1', timestamp: 'x' });
    await h.settle();
    expect(h.sent).toHaveLength(1);
    expect(JSON.stringify(h.sent[0])).toContain('Lead Vox take 1');
  });

  it('keeps a live take when a project save rescans its folder right after', async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(30_000);
    h.land('Recordings/Lead Vox take 6.wav', take(1.2));
    // Saving the set rescans the folder; the take is reported again, now as found by a scan.
    h.insight.handle({ type: 'dependency_found', filePath: h.pathOf('Recordings/Lead Vox take 6.wav'), projectId: 'p1', timestamp: 'x', fromScan: true });
    await h.settle();
    expect(h.sent).toHaveLength(1);
    expect(JSON.stringify(h.sent[0])).toContain('Lead Vox take 6');
  });

  it('looks at a take bounced into an export folder even when its only bounce_detected came from a scan', async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(30_000);
    // The watcher sends one bounce_detected per path; a project-save rescan during the live event's
    // stabilization replaces it with a fromScan one, and no live event follows.
    const takePath = h.pathOf('Bounces/Lead Vox take 7.wav');
    mkdirSync(join(takePath, '..'), { recursive: true });
    writeFileSync(takePath, take(1.2));
    utimesSync(takePath, Date.now() / 1000, Date.now() / 1000);
    h.index('Bounces/Lead Vox take 7.wav');
    h.insight.handle({ type: 'bounce_detected', filePath: takePath, projectId: 'p1', timestamp: 'x', fromScan: true });
    await h.settle();
    expect(h.sent).toHaveLength(1);
    expect(JSON.stringify(h.sent[0])).toContain('Lead Vox take 7');
  });

  it('treats a take recorded over a scanned file as new', async () => {
    const h = harness();
    const takePath = h.pathOf('Recordings/Lead Vox take 1.wav');
    writeFileSync(takePath, take(0.4));
    h.index('Recordings/Lead Vox take 1.wav');
    h.insight.handle({ type: 'dependency_found', filePath: takePath, projectId: 'p1', timestamp: 'x', fromScan: true });
    await h.settle();
    expect(h.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    h.land('Recordings/Lead Vox take 1.wav', take(1.2));
    await h.settle();
    expect(h.sent).toHaveLength(1);
  });

  it('only looks at audio inside a known project', () => {
    expect(takeCandidate({ type: 'dependency_found', filePath: '/a/Recordings/Vox take 1.wav', projectId: 'p1' })).toEqual({ projectId: 'p1', dir: '/a/Recordings' });
    expect(takeCandidate({ type: 'bounce_detected', filePath: '/a/Bounces/Vox take 1.aif', projectId: 'p1' })).not.toBeNull();
    expect(takeCandidate({ type: 'dependency_found', filePath: '/a/Recordings/notes.txt', projectId: 'p1' })).toBeNull();
    expect(takeCandidate({ type: 'dependency_found', filePath: '/a/Recordings/Vox take 1.wav' })).toBeNull();
    expect(takeCandidate({ type: 'project_changed', filePath: '/a/Recordings/Vox take 1.wav', projectId: 'p1' })).toBeNull();
    expect(takeCandidate(null)).toBeNull();
  });
});
