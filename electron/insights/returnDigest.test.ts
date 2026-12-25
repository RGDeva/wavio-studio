import { describe, expect, it, vi } from 'vitest';
import { createInsightLog } from './insightLog';
import { collectFixes, nextFixesReceipt, offerNextCommands, readNotes, type CollectedFixes, type NotesAnswer } from './nextFixes';
import { createReturnDigest, digestFromFixes, hintProject, DIGEST_QUIET_MS, DIGEST_READ_FLOOR_MS, RETURN_DIGEST_TYPE, type ReturnDigestEvent } from './returnDigest';
import { REVIEW_POLL_BASE_MS } from '../../src/lib/reviewNotePollSchedule';
import { FIX_LIST_COMMAND, formatReturnDigest, routesExactly } from '../../src/lib/proactiveHints';
import { matchAgentIntent } from '../../src/lib/agentIntent';

const HOME = '/Users/sam/Music/Glass Harbor';
const NOW = new Date(2026, 11, 24, 15, 0).getTime();
const at = (hour: number, minute: number) => new Date(2026, 11, 24, hour, minute).toISOString();
const DELIVERY = { preset: 'distribution', checks: 9, fails: ['channels (mono, stereo expected)', 'clipping (8800 runs)', 'true peak (+0.0 dBTP, limit -1.0)'] };
const masterEvent = {
  type: 'bounce_insight', projectId: 'p1', filePath: `${HOME}/Bounces/Glass Harbor Master.wav`, fileName: 'Glass Harbor Master.wav',
  integratedLufs: -2.94, truePeakDbtp: 0.02, clipRuns: 8800, measuredAt: at(12, 20), delivery: DELIVERY,
};
const takeEvent = { type: 'take_insight', projectId: 'p1', source: 'Lead Vox', key: 'k', measuredAt: at(14, 20), takes: [{ name: 'Lead Vox take 5', problems: ['Clipped'] }] };
const NOTES: NotesAnswer = [{ versionId: 'pv-3', versionNumber: 3, notes: [
  { commentId: 'c1', author: 'Maya', text: 'vocal too loud in the chorus', timestampSeconds: 72, createdAt: at(14, 39), resolved: false },
] }];

/** The fix list for the e2e state, collected the way main does for both next_fixes and the digest. */
async function glassHarbor(): Promise<CollectedFixes> {
  const log = createInsightLog({ now: () => NOW });
  log.record(masterEvent);
  log.record(takeEvent);
  return collectFixes({ projectName: 'Glass Harbor', snapshot: log.snapshot('p1'), notes: await readNotes(async () => NOTES) });
}
const EMPTY: CollectedFixes = { items: [], notChecked: ['no bounce measured yet'] };

function gate(options: { collect?: (projectId: string) => Promise<CollectedFixes | null>; session?: () => string | null } = {}) {
  let clock = NOW;
  const sent: ReturnDigestEvent[] = [];
  const collect = vi.fn(options.collect ?? (async (projectId: string) => (projectId === 'p1' ? glassHarbor() : EMPTY)));
  const digest = createReturnDigest({ now: () => clock, session: options.session ?? (() => 'session'), collect, send: event => sent.push(event) });
  return { digest, sent, collect, advance: (ms: number) => { clock += ms; } };
}

describe('return digest wording', () => {
  it('uses next_fixes’ own top headline, word for word, and the full count', async () => {
    const collected = await glassHarbor();
    const facts = digestFromFixes(collected)!;
    expect(facts).toEqual({ total: 3, headline: collected.items[0].headline });
    expect(facts.headline).toBe('Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks fail: channels (mono, stereo expected), clipping (8800 runs) and 1 more');
    // The same words open the fix list receipt the Details command brings up.
    const offered = await offerNextCommands(collected.items, async text => matchAgentIntent(text));
    const receipt = nextFixesReceipt('Glass Harbor', { shown: offered.items, total: collected.items.length, notChecked: collected.notChecked, unchecked: false }, NOW);
    expect(receipt.summary).toContain(`1. ${facts.headline}.`);
    expect(formatReturnDigest('Glass Harbor', facts)).toBe('Back on Glass Harbor: 3 things open, most urgent: Glass Harbor Master.wav, delivery (distribution): '
      + '3 of 9 checks fail: channels (mono, stereo expected), clipping (8800 runs) and 1 more. Fix list?');
  });

  it('says one thing, and never adds a second stop', () => {
    expect(formatReturnDigest('Glass Harbor', { total: 1, headline: 'Lead Vox take (Clipped: Lead Vox take 5)' }))
      .toBe('Back on Glass Harbor: 1 thing open, most urgent: Lead Vox take (Clipped: Lead Vox take 5). Fix list?');
    expect(formatReturnDigest('Glass Harbor', { total: 2, headline: 'Done?' })).toBe('Back on Glass Harbor: 2 things open, most urgent: Done? Fix list?');
  });

  it('carries no path: the event holds names only', async () => {
    const g = gate();
    await g.digest.shown('p1');
    expect(g.sent).toHaveLength(1);
    expect(JSON.stringify(g.sent[0])).not.toContain('/Users/');
    expect(Object.keys(g.sent[0]).sort()).toEqual(['headline', 'projectId', 'total', 'type']);
  });

  it('Details is the fix list question, routed to next_fixes exactly and naming no project', () => {
    expect(FIX_LIST_COMMAND).toBe('What should I fix next?');
    expect(routesExactly(FIX_LIST_COMMAND, 'next_fixes', {})).toBe(true);
    expect(matchAgentIntent(FIX_LIST_COMMAND)).toEqual({ tool: 'next_fixes' });
  });
});

describe('return digest gating', () => {
  it('shows once per project per run, on the first selection and never again on a return', async () => {
    const g = gate();
    await g.digest.shown('p1');
    expect(g.sent).toEqual([{ type: RETURN_DIGEST_TYPE, projectId: 'p1', total: 3, headline: expect.stringContaining('Glass Harbor Master.wav') }]);
    await g.digest.shown('p2');
    await g.digest.shown('p1');
    await g.digest.shown(null);
    await g.digest.shown('p1');
    expect(g.sent).toHaveLength(1);
  });

  it('needs a change of project: the same project shown again is not a return', async () => {
    const g = gate({ collect: async () => EMPTY });
    await g.digest.shown('p1');
    await g.digest.shown('p1');
    expect(g.collect).toHaveBeenCalledTimes(1);
  });

  it('counts a switch back when the first selection had nothing open', async () => {
    let items = EMPTY;
    const g = gate({ collect: async projectId => (projectId === 'p1' ? items : EMPTY) });
    await g.digest.shown('p1');
    expect(g.sent).toEqual([]);
    items = await glassHarbor();
    await g.digest.shown('p2');
    g.advance(DIGEST_READ_FLOOR_MS);
    await g.digest.shown('p1');
    expect(g.sent.map(event => event.projectId)).toEqual(['p1']);
  });

  it('sends nothing for an empty fix list or a project that is gone', async () => {
    const g = gate({ collect: async projectId => (projectId === 'gone' ? null : EMPTY) });
    await g.digest.shown('p1');
    await g.digest.shown('gone');
    expect(g.sent).toEqual([]);
  });

  it('holds off for 60 s after another hint for that project, without spending the digest', async () => {
    const g = gate();
    g.digest.noteEvent(masterEvent);
    g.advance(DIGEST_QUIET_MS - 1);
    await g.digest.shown('p1');
    expect(g.sent).toEqual([]);
    expect(g.collect).not.toHaveBeenCalled();
    g.advance(1);
    await g.digest.shown('p2');
    await g.digest.shown('p1');
    expect(g.sent.map(event => event.projectId)).toEqual(['p1']);
  });

  it('only a hint for the same project holds it off, and only events that raise a hint count', async () => {
    const g = gate();
    g.digest.noteEvent({ ...masterEvent, projectId: 'p2' });
    g.digest.noteEvent({ type: 'project_changed', projectId: 'p1', filePath: `${HOME}/Glass Harbor.als` });
    g.digest.noteEvent({ type: 'files_imported', count: 3 });
    await g.digest.shown('p1');
    expect(g.sent).toHaveLength(1);
    expect(hintProject({ type: 'project_changed', projectId: 'p1', missingDependencies: ['Serum'] })).toBe('p1');
    expect(hintProject({ type: 'project_changed', projectId: 'p1', missingDependencies: [] })).toBeNull();
    expect(hintProject({ type: 'version_created', projectId: 'p1' })).toBe('p1');
    expect(hintProject({ type: 'note_insight', projectId: 'p1' })).toBe('p1');
    expect(hintProject({ type: 'bounce_insight' })).toBeNull();
  });

  it('drops a digest when a hint lands while the fix list is read', async () => {
    let release: () => void = () => {};
    const g = gate({ collect: () => new Promise(resolve => { release = () => void glassHarbor().then(resolve); }) });
    const pending = g.digest.shown('p1');
    g.digest.noteEvent(takeEvent);
    release();
    await pending;
    expect(g.sent).toEqual([]);
  });

  it('drops a digest when the producer moved on before the read finished, and can still show it later', async () => {
    let release: () => void = () => {};
    let slow = true;
    const g = gate({ collect: projectId => (slow && projectId === 'p1'
      ? new Promise(resolve => { release = () => void glassHarbor().then(resolve); }) : projectId === 'p1' ? glassHarbor() : Promise.resolve(EMPTY)) });
    const pending = g.digest.shown('p1');
    await g.digest.shown('p2');
    release();
    await pending;
    expect(g.sent).toEqual([]);
    slow = false;
    g.advance(DIGEST_READ_FLOOR_MS);
    await g.digest.shown('p1');
    expect(g.sent.map(event => event.projectId)).toEqual(['p1']);
  });

  it('sends nothing while signed out, or when the session changes during the read', async () => {
    const signedOut = gate({ session: () => null });
    await signedOut.digest.shown('p1');
    expect(signedOut.sent).toEqual([]);
    expect(signedOut.collect).not.toHaveBeenCalled();

    let session: string | null = 'a';
    const switched = gate({ session: () => session, collect: async () => { session = 'b'; return glassHarbor(); } });
    await switched.digest.shown('p1');
    expect(switched.sent).toEqual([]);
  });

  it('reset (sign out, account switch) starts over: a digest can show again and old hints no longer hold it off', async () => {
    const g = gate();
    await g.digest.shown('p1');
    expect(g.sent).toHaveLength(1);
    g.digest.noteEvent(masterEvent);
    g.digest.reset();
    // After a reset nothing is shown, so the same project shown again is a new selection.
    await g.digest.shown('p1');
    expect(g.sent).toHaveLength(2);
  });

  it('a reset during the read voids that read', async () => {
    let release: () => void = () => {};
    const g = gate({ collect: () => new Promise(resolve => { release = () => void glassHarbor().then(resolve); }) });
    const pending = g.digest.shown('p1');
    g.digest.reset();
    release();
    await pending;
    expect(g.sent).toEqual([]);
  });

  it('a failed read sends nothing and does not spend the digest', async () => {
    let fail = true;
    const log = vi.fn();
    const sent: ReturnDigestEvent[] = [];
    let clock = NOW;
    const digest = createReturnDigest({ now: () => clock, session: () => 's', log, send: event => sent.push(event),
      collect: async () => { if (fail) throw new Error('boom'); return glassHarbor(); } });
    await digest.shown('p1');
    expect(sent).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'));
    fail = false;
    await digest.shown(null);
    clock += DIGEST_READ_FLOOR_MS;
    await digest.shown('p1');
    expect(sent).toHaveLength(1);
  });

  it('keeps the window poll\u2019s 20 s floor per project: quick switches back and forth read each project once', async () => {
    expect(DIGEST_READ_FLOOR_MS).toBe(REVIEW_POLL_BASE_MS);
    const g = gate({ collect: async () => EMPTY });
    await g.digest.shown('p1');
    await g.digest.shown('p2');
    g.advance(5_000);
    await g.digest.shown('p1');
    await g.digest.shown('p2');
    g.advance(DIGEST_READ_FLOOR_MS - 5_000 - 1);
    await g.digest.shown('p1');
    expect(g.collect.mock.calls).toEqual([['p1'], ['p2']]);
    g.advance(1);
    await g.digest.shown('p2');
    await g.digest.shown('p1');
    expect(g.collect.mock.calls).toEqual([['p1'], ['p2'], ['p2'], ['p1']]);
  });
});
