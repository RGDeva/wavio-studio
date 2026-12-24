import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeMixFile } from './analysis';
import type { MixFileRow } from './mixCheck';
import { STEM_SETTLE_MS, createStemInsight, folderSignature, stemCandidate, type StemInsightEvent } from './stemInsight';
import { wav } from './__tests__/wavFixture';

const root = mkdtempSync(join(tmpdir(), 'wavi-stem-insight-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A short stereo tone; amplitude above 1 clamps at full scale and clips. */
const tone = (amplitude: number) => wav({ bits: 24, seconds: 0.25, sampleRate: 48_000, signal: (channel, frame) => amplitude * Math.sin(2 * Math.PI * 220 * frame / 48_000 + channel * 0.3) });

let projectCount = 0;
/** A fresh indexed project folder per test, so dedupe state and file rows never leak between tests. */
function harness() {
  const project = join(root, `Glass Harbor ${++projectCount}`);
  mkdirSync(project, { recursive: true });
  const rows: MixFileRow[] = [];
  const sent: StemInsightEvent[] = [];
  const analyze = vi.fn(async (filePath: string, _options: { priority: 'background' }) => analyzeMixFile(filePath));
  const insight = createStemInsight({
    now: () => Date.now(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    project: id => (id === 'p1' ? { name: 'Glass Harbor', root: project } : null),
    projectFiles: () => rows,
    analyze,
    send: event => { sent.push(event); },
  });
  /** Writes a stem the way the watcher reports it: indexed first, then the event. */
  const land = (relative: string, audio: Buffer, type = 'dependency_found') => {
    const filePath = join(project, ...relative.split('/'));
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, audio);
    if (!rows.some(row => row.file_path === filePath)) {
      rows.push({ id: relative, file_path: filePath, file_name: relative.split('/').pop()!, role: 'stem', local_status: 'present', modified_at: new Date().toISOString(), project_id: 'p1' });
    }
    insight.handle({ type, filePath, projectId: 'p1', timestamp: 'x' });
  };
  /** Lets the settle timer fire and waits for the background check it started. */
  const settle = async (ms = STEM_SETTLE_MS) => { await vi.advanceTimersByTimeAsync(ms); await insight.idle(); };
  return { project, rows, sent, analyze, insight, land, settle };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('stem insight', () => {
  it('waits while files are still arriving and checks the folder once it has been quiet', async () => {
    const h = harness();
    h.land('Stems/Bass.wav', tone(0.3));
    await vi.advanceTimersByTimeAsync(STEM_SETTLE_MS - 1000);
    h.land('Stems/Drums.wav', tone(1.2));
    await vi.advanceTimersByTimeAsync(STEM_SETTLE_MS - 1000);
    // Each new file restarts the wait, so nothing has been measured yet.
    h.land('Stems/Keys.wav', tone(0.3));
    await vi.advanceTimersByTimeAsync(STEM_SETTLE_MS - 1);
    await h.insight.idle();
    expect(h.analyze).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    await h.settle(1);
    expect(h.analyze).toHaveBeenCalledTimes(3);
    expect(h.sent).toHaveLength(1);
  });

  it('passes background priority for every stem, so user checks go first', async () => {
    const h = harness();
    h.land('Stems/Bass.wav', tone(0.3));
    h.land('Stems/Drums.wav', tone(0.3));
    await h.settle();
    expect(h.analyze).toHaveBeenCalledTimes(2);
    for (const call of h.analyze.mock.calls) expect(call[1]).toEqual({ priority: 'background' });
  });

  it('sends the folder, the headline and the counts Stem Check measured, failing and clean', async () => {
    const failing = harness();
    failing.land('Stems/Bass.wav', tone(0.3));
    failing.land('Stems/Drums.wav', tone(1.2));
    failing.land('Stems/Keys.wav', tone(0.3));
    failing.land('Stems/Vox.wav', tone(0.3));
    await failing.settle();
    const [event] = failing.sent;
    expect(event).toMatchObject({
      type: 'stem_insight', projectId: 'p1', folder: 'Stems', folderPath: join(failing.project, 'Stems'), files: 4, warnings: [], unknown: 0,
    });
    expect(event.fails).toEqual([expect.stringMatching(/^clipping \(Drums\.wav, \d+ runs?\)$/)]);
    expect(event.headline).toMatch(new RegExp(`^1 of ${event.checks} checks fails: clipping \\(Drums\\.wav`));
    expect(event.key).toMatch(/^[0-9a-f]{12}$/);
    expect(event.measuredAt).toBe(new Date(Date.now()).toISOString());

    const clean = harness();
    clean.land('Stems 2/Bass.wav', tone(0.3));
    clean.land('Stems 2/Pad.wav', tone(0.2));
    await clean.settle();
    expect(clean.sent[0]).toMatchObject({ folder: 'Stems 2', files: 2, fails: [], warnings: [], unknown: 0, headline: `All ${clean.sent[0].checks} checks pass.` });
  });

  it('never checks the same folder contents twice, and checks again when the export changes', async () => {
    const h = harness();
    h.land('Stems/Bass.wav', tone(0.3));
    h.land('Stems/Drums.wav', tone(0.3));
    await h.settle();
    // The watcher reports the same files again (a rescan or a touch-free change event).
    h.insight.handle({ type: 'dependency_found', filePath: join(h.project, 'Stems', 'Bass.wav'), projectId: 'p1' });
    await h.settle();
    expect(h.analyze).toHaveBeenCalledTimes(2);
    expect(h.sent).toHaveLength(1);
    // A re-export with different content is a new set.
    h.land('Stems/Drums.wav', wav({ bits: 24, seconds: 0.5, sampleRate: 48_000, signal: () => 0.1 }));
    await h.settle();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].key).not.toBe(h.sent[0].key);
    expect(folderSignature([{ name: 'b', size: 1, mtimeMs: 2 }, { name: 'a', size: 1, mtimeMs: 2 }]))
      .toBe(folderSignature([{ name: 'a', size: 1, mtimeMs: 2 }, { name: 'b', size: 1, mtimeMs: 2 }]));
  });

  it('tries a folder again on its next file event when it was not indexed yet', async () => {
    const h = harness();
    // Files on disk but not yet indexed: Stem Check cannot see them, so nothing is sent.
    mkdirSync(join(h.project, 'Stems'), { recursive: true });
    writeFileSync(join(h.project, 'Stems', 'Bass.wav'), tone(0.3));
    writeFileSync(join(h.project, 'Stems', 'Drums.wav'), tone(0.3));
    h.insight.handle({ type: 'dependency_found', filePath: join(h.project, 'Stems', 'Bass.wav'), projectId: 'p1', timestamp: 'x' });
    await h.settle();
    expect(h.sent).toEqual([]);
    // Once the watcher indexes them, the same folder contents are checked and reported.
    for (const name of ['Bass.wav', 'Drums.wav']) {
      const filePath = join(h.project, 'Stems', name);
      h.rows.push({ id: name, file_path: filePath, file_name: name, role: 'stem', local_status: 'present', modified_at: new Date().toISOString(), project_id: 'p1' });
    }
    h.insight.handle({ type: 'dependency_found', filePath: join(h.project, 'Stems', 'Drums.wav'), projectId: 'p1', timestamp: 'x' });
    await h.settle();
    expect(h.sent).toHaveLength(1);
  });

  it('skips a folder with fewer than 2 stems, counting mixes and masters out', async () => {
    const h = harness();
    h.land('Stems/Bass.wav', tone(0.3));
    await h.settle();
    h.land('Bounces/Glass Harbor Mix v2.wav', tone(0.3), 'bounce_detected');
    h.land('Bounces/Glass Harbor Mix v3.wav', tone(0.3), 'bounce_detected');
    h.land('Bounces/Bass.wav', tone(0.3), 'bounce_detected');
    await h.settle();
    expect(h.analyze).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });

  it('only waits on audio in a stem-like folder of a known project', () => {
    expect(stemCandidate({ type: 'dependency_found', filePath: '/a/Stems 2/Bass.wav', projectId: 'p1' })).toEqual({ projectId: 'p1', dir: '/a/Stems 2' });
    expect(stemCandidate({ type: 'bounce_detected', filePath: '/a/Exports/Bass.aif', projectId: 'p1', role: 'stem' })).not.toBeNull();
    expect(stemCandidate({ type: 'dependency_found', filePath: '/a/Samples/Bass.wav', projectId: 'p1' })).toBeNull();
    expect(stemCandidate({ type: 'dependency_found', filePath: '/a/Stems/notes.txt', projectId: 'p1' })).toBeNull();
    expect(stemCandidate({ type: 'dependency_found', filePath: '/a/Stems/Bass.wav' })).toBeNull();
    expect(stemCandidate({ type: 'project_changed', filePath: '/a/Stems/Bass.wav', projectId: 'p1' })).toBeNull();
    expect(stemCandidate(null)).toBeNull();
  });

  it('a reset cancels a folder still settling and drops a check that started before it', async () => {
    const h = harness();
    h.land('Stems/Bass.wav', tone(0.3));
    h.land('Stems/Drums.wav', tone(0.3));
    h.insight.reset();
    await h.settle();
    expect(h.analyze).not.toHaveBeenCalled();
    h.land('Stems/Keys.wav', tone(0.3));
    await vi.advanceTimersByTimeAsync(STEM_SETTLE_MS);
    h.insight.reset();
    await h.insight.idle();
    expect(h.sent).toEqual([]);
  });
});
