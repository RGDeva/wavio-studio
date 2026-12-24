import { describe, expect, it, vi } from 'vitest';
import { createInsightLog, LOG_SCOPE } from './insightLog';
import { collectFixes, MAX_FIXES, nextFixesReceipt, offerNextCommands } from './nextFixes';
import { createAgentCommandExecutor } from '../agentCommands';
import type { ReviewVersion } from '../reviewNotes';
import { matchAgentIntent } from '../../src/lib/agentIntent';
import { routesExactly } from '../../src/lib/proactiveHints';

// Local times, so the expected clock text does not depend on the machine's time zone.
const at = (hour: number, minute: number, day = 24) => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = new Date(2026, 11, 24, 15, 0).getTime();
const HOME = '/Users/sam/Music/Glass Harbor';

const bounce = (fileName: string, measuredAt: string, extra: Record<string, unknown> = {}) => ({
  type: 'bounce_insight', projectId: 'p1', filePath: `${HOME}/Bounces/${fileName}`, fileName,
  integratedLufs: -2.94, truePeakDbtp: 0.02, clipRuns: 8800, measuredAt, ...extra,
});
const DELIVERY = { preset: 'distribution', checks: 9, fails: ['channels (mono, stereo expected)', 'clipping (8800 runs)', 'true peak (+0.0 dBTP, limit -1.0)'] };
const master = (measuredAt = at(12, 20), extra: Record<string, unknown> = { delivery: DELIVERY }) => bounce('Glass Harbor Master.wav', measuredAt, extra);
const stems = (measuredAt: string, fails: string[] = [], folder = 'Stems 2') => ({
  type: 'stem_insight', projectId: 'p1', folder, folderPath: `${HOME}/${folder}`, key: 'k', files: 3, checks: 8,
  fails, warnings: ['silence (Pad.wav is silent)'], unknown: 0, measuredAt,
});
const takes = (measuredAt: string, list = [{ name: 'Lead Vox take 5', problems: ['Clipped'] }], source = 'Lead Vox') => ({
  type: 'take_insight', projectId: 'p1', source, key: measuredAt, measuredAt, takes: list,
});
const missing = (timestamp: string, list = ['Serum', 'Vox Chop.wav']) => ({
  type: 'project_changed', projectId: 'p1', filePath: `${HOME}/Glass Harbor.als`, missingDependencies: list, timestamp,
});
const noteHint = (measuredAt = at(14, 40)) => ({
  type: 'note_insight', projectId: 'p1', key: 'n1', author: 'Maya', versionId: 'pv-3', versionNumber: 3, count: 1, measuredAt,
  notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }],
});
const note = (commentId: string, author: string, timestampSeconds: number, createdAt: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ commentId, author, text, timestampSeconds, createdAt, resolved: false, ...extra });
const published = (versions: Array<[number, ReturnType<typeof note>[]]>): ReviewVersion[] =>
  versions.map(([versionNumber, notes]) => ({ versionId: `pv-${versionNumber}`, versionNumber, notes }));

/** The e2e run's state after the note: two mixes, stems with a warning only, a failing master, take 5 and Maya's note. */
function e2eLog() {
  const log = createInsightLog({ now: () => NOW });
  for (const event of [bounce('Glass Harbor Mix v2.wav', at(11, 30), { clipRuns: 120 }), bounce('Glass Harbor Mix v3.wav', at(11, 42)),
    stems(at(12, 5)), master(), takes(at(14, 20)), noteHint()]) expect(log.record(event)).toBe(true);
  return log;
}
const MAYA = published([[2, []], [3, [
  note('c1', 'Maya', 72, at(14, 39), 'vocal too loud in the chorus'),
  note('c2', 'Jordan', 30, at(10, 0), 'love the intro', { resolved: true }),
  note('c3', 'Sam', 15, at(10, 5), 'my own reminder', { authorIsViewer: true }),
]]]);

const matcher = async (text: string) => matchAgentIntent(text);
function executor(options: { log?: ReturnType<typeof createInsightLog>; notes?: () => Promise<ReviewVersion[] | { status: 'denied' | 'unavailable' | 'not_found'; reason: string }>;
  matchIntent?: (text: string) => Promise<unknown>; session?: () => string | null } = {}) {
  const log = options.log ?? e2eLog();
  return createAgentCommandExecutor({
    session: options.session ?? (() => 'session'), now: () => NOW,
    project: id => (id === 'p1' ? { name: 'Glass Harbor', source: `${HOME}/Glass Harbor.als` } : null),
    versions: () => [], files: () => [], package: async () => null,
    insights: projectId => log.snapshot(projectId),
    reviewVersions: options.notes ?? (async () => MAYA),
    matchIntent: 'matchIntent' in options ? options.matchIntent : matcher,
  });
}
type Verified = { status: 'verified'; receipt: { tool: string; summary: string; evidence: string[] } };

describe('next_fixes', () => {
  it('lists the master, Maya’s open note and take 5 with commands that route exactly, as in the e2e run', async () => {
    const result = await executor()('next_fixes', { projectId: 'p1' }) as Verified;
    expect(result.status).toBe('verified');
    expect(result.receipt.tool).toBe('next_fixes');
    expect(result.receipt.summary).toBe('3 things to fix in Glass Harbor, from what Wavi measured and the notes it read this session, most urgent first: '
      + '1. Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks fail: channels (mono, stereo expected), clipping (8800 runs) and 1 more. Next: Check \u201cGlass Harbor Master.wav\u201d for distribution. '
      + '2. Maya\'s note on published v3 (1:12 \u201cvocal too loud in the chorus\u201d). Next: Play from 1:12 in Glass Harbor. '
      + '3. Lead Vox take (Clipped: Lead Vox take 5). Next: Review the lead vox takes. '
      + 'Not checked: the project was not re-read for missing plugins or files. ' + LOG_SCOPE);
    expect(result.receipt.evidence).toEqual([
      '1 | delivery | Glass Harbor Master.wav | delivery (distribution): 3 of 9 checks fail: channels (mono, stereo expected); clipping (8800 runs); true peak (+0.0 dBTP, limit -1.0) | checked the way Delivery Check does; common delivery guidance, not a specific distributor\'s contract | 12:20 PM | next: Check \u201cGlass Harbor Master.wav\u201d for distribution',
      '2 | notes | Maya | published v3 | 1:12 \u201cvocal too loud in the chorus\u201d | not marked resolved in the published review notes | 2:39 PM | next: Play from 1:12 in Glass Harbor',
      '3 | takes | Lead Vox | Clipped: Lead Vox take 5 | measured as Take Review measures; Wavi measures level, clipping and noise, not performance | 2:20 PM | next: Review the lead vox takes',
    ]);
    // Every offered command routes exactly in the composer, checked with the composer's own helper too.
    expect(routesExactly('Check \u201cGlass Harbor Master.wav\u201d for distribution', 'check_delivery', { file: 'Glass Harbor Master.wav', preset: 'distribution' })).toBe(true);
    expect(routesExactly('Play from 1:12 in Glass Harbor', 'play_section', { position: '1:12' })).toBe(true);
    expect(routesExactly('Review the lead vox takes', 'review_takes', { source: 'lead vox' })).toBe(true);
  });

  it('ranks delivery, notes oldest first, missing items, stems, takes, then the newest mix’s clipping', () => {
    const log = createInsightLog({ now: () => NOW, maxPerProject: 20 });
    for (const event of [master(at(10, 0)), missing(at(10, 30)), stems(at(11, 0), ['length (Bass.wav is 0.2 s shorter)']),
      takes(at(11, 30)), bounce('Glass Harbor Mix v4.wav', at(12, 0), { clipRuns: 0, truePeakDbtp: -0.4 })]) log.record(event);
    const notes = published([[3, [note('a', 'Jordan', 40, at(9, 0), 'kick too boomy'), note('b', 'Maya', 72, at(8, 0), 'vocal too loud'),
      note('c', 'Maya', 160, at(9, 30), 'bass masks the kick')]]]);
    const { items, notChecked } = collectFixes({ projectName: 'Glass Harbor', snapshot: log.snapshot('p1'), notes: { status: 'read', versions: notes } });
    expect(items.map(item => [item.kind, item.subject])).toEqual([
      ['delivery', 'Glass Harbor Master.wav'], ['notes', 'Maya'], ['notes', 'Jordan'], ['missing', 'Glass Harbor.als'],
      ['stems', 'Stems 2'], ['takes', 'Lead Vox'], ['clipping', 'Glass Harbor Mix v4.wav'],
    ]);
    // A true peak over the ceiling counts even with no clipped runs, in the composer hint's wording.
    expect(items[6].headline).toBe('Glass Harbor Mix v4.wav: -2.9 LUFS, true peak -0.4 dBTP (over -1 dBTP), no clipping');
    expect(items[1].headline).toBe('Maya\'s 2 notes on published v3 (1:12 \u201cvocal too loud\u201d, 2:40 \u201cbass masks the kick\u201d)');
    expect(items[3].headline).toBe('Glass Harbor.als saved with 2 missing items: Serum, Vox Chop.wav');
    expect(notChecked).toEqual([]);
  });

  it('drops what a newer measurement of a newer file superseded', () => {
    const log = createInsightLog({ now: () => NOW, maxPerProject: 20 });
    for (const event of [
      // Clipping on Mix v2, then v3 measured later and clean: v2 is history.
      bounce('Glass Harbor Mix v2.wav', at(9, 0)), bounce('Glass Harbor Mix v3.wav', at(9, 30), { clipRuns: 0, truePeakDbtp: -1.2 }),
      // A failing master, then a newer master that passes: nothing to deliver-fix.
      master(at(10, 0)), bounce('Glass Harbor Final Master.wav', at(10, 30), { clipRuns: 0, truePeakDbtp: -1.1 }),
      // Failing stems re-exported clean.
      stems(at(11, 0), ['length (Bass.wav is short)'], 'Stems'), stems(at(11, 30), [], 'Stems 2'),
      // Take 5 flagged twice: listed once, from the newer entry.
      takes(at(12, 0), [{ name: 'Lead Vox take 5', problems: ['Too quiet'] }]), takes(at(12, 30), [{ name: 'Lead Vox take 5', problems: ['Clipped'] }]),
      // Two saves of the same file: only the newer list.
      missing(at(13, 0), ['Serum']), missing(at(13, 30), ['Vox Chop.wav']),
      // Note Insight's entry is replaced by the read of the review notes, which says it was resolved since.
      noteHint(),
    ]) log.record(event);
    const resolved = published([[3, [note('c1', 'Maya', 72, at(14, 39), 'vocal too loud in the chorus', { resolved: true })]]]);
    const { items } = collectFixes({ projectName: 'Glass Harbor', snapshot: log.snapshot('p1'), notes: { status: 'read', versions: resolved } });
    expect(items.map(item => [item.kind, item.subject, item.fact.split(' | ')[1]])).toEqual([
      ['missing', 'Glass Harbor.als', 'Vox Chop.wav'],
      ['takes', 'Lead Vox', 'Clipped: Lead Vox take 5'],
    ]);
    // A mix measured before the newest master is dropped: the master was rendered after it.
    const later = createInsightLog({ now: () => NOW });
    later.record(bounce('Glass Harbor Mix v3.wav', at(9, 0)));
    later.record(master(at(10, 0), {}));
    expect(collectFixes({ projectName: 'Glass Harbor', snapshot: later.snapshot('p1'), notes: { status: 'none' } }).items).toEqual([]);
  });

  it('shows at most seven, then says how many more', async () => {
    const log = createInsightLog({ now: () => NOW, maxPerProject: 20 });
    for (const event of [master(at(9, 0)), missing(at(9, 10)), stems(at(9, 20), ['phase (Bass.wav)']),
      takes(at(9, 30)), takes(at(9, 40), [{ name: 'BV take 2', problems: ['Very short'] }], 'BV'),
      bounce('Glass Harbor Mix v5.wav', at(9, 50))]) log.record(event);
    const notes = published([[3, ['Maya', 'Jordan', 'Ari', 'Lee'].map((author, index) => note(author, author, 10 * index, at(8, index), 'too dark'))]]);
    const result = await executor({ log, notes: async () => notes })('next_fixes', { projectId: 'p1' }) as Verified;
    expect(result.receipt.summary).toMatch(/^10 things to fix in Glass Harbor/);
    expect(result.receipt.summary).toContain(' 6. Glass Harbor.als saved with 2 missing items: Serum, Vox Chop.wav. Next: Which plugins am I missing? '
      + '7. stems in Stems 2: 1 of 8 checks fails, 1 warning. Next: Check the stems in \u201cStems 2\u201d. And 3 more. ');
    expect(result.receipt.summary).not.toContain(' 8. ');
    expect(result.receipt.evidence).toHaveLength(MAX_FIXES);
  });

  it('says plainly when nothing is open, and what it did not check', async () => {
    const empty = createInsightLog({ now: () => NOW });
    const result = await executor({ log: empty, notes: async () => published([[1, []]]) })('next_fixes', { projectId: 'p1' }) as Verified;
    expect(result).toEqual({ status: 'verified', receipt: { tool: 'next_fixes', projectId: 'p1', evidence: [],
      summary: 'Nothing open in Glass Harbor that Wavi has measured this session. Not checked: the project was not re-read for missing plugins or files; '
        + 'no stem export checked yet; no bounce measured yet. ' + LOG_SCOPE } });
    // Bounces but no master: says no master was measured yet.
    const mixOnly = createInsightLog({ now: () => NOW });
    mixOnly.record(stems(at(9, 0)));
    mixOnly.record(bounce('Glass Harbor Mix v3.wav', at(9, 30), { clipRuns: 0, truePeakDbtp: -1.5 }));
    const quiet = await executor({ log: mixOnly, notes: async () => ({ status: 'not_found', reason: 'This project has no published versions.' }) })('next_fixes', { projectId: 'p1' }) as Verified;
    expect(quiet.receipt.summary).toBe('Nothing open in Glass Harbor that Wavi has measured this session. Not checked: the project was not re-read for missing plugins or files; no master measured yet. ' + LOG_SCOPE);
  });

  it('lists the rest and says the notes could not be read when the read fails', async () => {
    const failed = await executor({ notes: async () => ({ status: 'unavailable', reason: 'Published review notes are unavailable right now.' }) })('next_fixes', { projectId: 'p1' }) as Verified;
    expect(failed.status).toBe('verified');
    expect(failed.receipt.summary).toContain('1. Glass Harbor Master.wav');
    // Note Insight's note is still listed, with what Studio can and cannot say about it now.
    expect(failed.receipt.summary).toContain('2. Maya\'s note on published v3 (1:12 \u201cvocal too loud in the chorus\u201d). Next: What did Maya say?');
    expect(failed.receipt.evidence[1]).toContain('Studio could not read the review notes now (Published review notes are unavailable right now), so it cannot say whether it was resolved since');
    expect(failed.receipt.summary).toContain('Not checked: review notes could not be read (Published review notes are unavailable right now);');
    const thrown = await executor({ notes: async () => { throw new Error('offline'); } })('next_fixes', { projectId: 'p1' }) as Verified;
    expect(thrown.status).toBe('verified');
    expect(thrown.receipt.summary).toContain('review notes could not be read (Published review notes are unavailable right now)');
  });

  it('never puts a path in the receipt', async () => {
    const log = createInsightLog({ now: () => NOW, maxPerProject: 20 });
    for (const event of [master(), missing(at(12, 30)), stems(at(12, 40), ['length (Bass.wav)']), takes(at(12, 50)),
      bounce('Glass Harbor Mix v9.wav', at(13, 0))]) log.record(event);
    const result = await executor({ log, notes: async () => ({ status: 'denied', reason: 'Sign in to read published review notes.' }) })('next_fixes', { projectId: 'p1' });
    const text = JSON.stringify(result);
    expect(result.status).toBe('verified');
    expect(text).not.toContain('/Users');
    expect(text).not.toContain(HOME);
    expect(text).not.toMatch(/[A-Z]:\\\\/);
  });

  it('offers a next command only when the composer routes it exactly', async () => {
    const log = e2eLog();
    const snapshot = log.snapshot('p1');
    const { items } = collectFixes({ projectName: 'Glass Harbor', snapshot, notes: { status: 'read', versions: MAYA } });
    // No window to ask: nothing is offered, and the evidence says why.
    const none = await offerNextCommands(items);
    expect(none.items.map(item => item.next)).toEqual([undefined, undefined, undefined]);
    expect(nextFixesReceipt('Glass Harbor', { shown: none.items, total: 3, notChecked: [], unchecked: none.unchecked }, NOW).evidence.at(-1))
      .toBe('Some next commands were left out: the Studio window could not confirm they route exactly.');
    // A matcher that routes somewhere else, or with other fields, offers nothing; one that fails offers nothing.
    const elsewhere = await offerNextCommands(items, async () => ({ tool: 'check_mix' }));
    expect(elsewhere.items.map(item => item.next)).toEqual([undefined, undefined, undefined]);
    expect(elsewhere.unchecked).toBe(false);
    const otherFile = await offerNextCommands(items, async text => ({ ...(matchAgentIntent(text) as object), fields: { file: 'Other.wav', preset: 'distribution' } }));
    expect(otherFile.items[0].next).toBeUndefined();
    const broken = await offerNextCommands(items, async () => { throw new Error('no window'); });
    expect(broken.items.map(item => item.next)).toEqual([undefined, undefined, undefined]);
    expect(broken.unchecked).toBe(true);
    // A take source the take phrase cannot carry falls back to the plain phrase; a quoted name gets none.
    const odd = createInsightLog({ now: () => NOW });
    odd.record(takes(at(9, 0), [{ name: 'Take 1', problems: ['Clipped'] }], 'Lead Vox Double Harmony Stack'));
    odd.record(bounce('My \u201cbest\u201d Master.wav', at(9, 30), { delivery: DELIVERY }));
    const oddItems = collectFixes({ projectName: 'Glass Harbor', snapshot: odd.snapshot('p1'), notes: { status: 'none' } }).items;
    const offered = await offerNextCommands(oddItems, matcher);
    expect(offered.items.map(item => [item.kind, item.next])).toEqual([['delivery', undefined], ['takes', 'Review the takes']]);
    expect(routesExactly('Review the takes', 'review_takes', {})).toBe(true);
    // A note on an older published version: play_section would open the newest one, so the collaborator's notes instead.
    const older = published([[2, [note('c1', 'Maya', 72, at(9, 0), 'kick too loud')]], [3, []]]);
    const olderItems = collectFixes({ projectName: 'Glass Harbor', snapshot: createInsightLog().snapshot('p1'), notes: { status: 'read', versions: older } }).items;
    expect((await offerNextCommands(olderItems, matcher)).items[0].next).toBe('What did Maya say?');
    // A project name the play phrase cannot carry exactly falls back the same way.
    const named = collectFixes({ projectName: 'Harbor \u201cDemo\u201d', snapshot: createInsightLog().snapshot('p1'), notes: { status: 'read', versions: MAYA } }).items;
    expect((await offerNextCommands(named, matcher)).items[0].next).toBe('What did Maya say?');
    // The bounce-clipping phrase is offered only when that mix is the newest measured bounce.
    const mix = createInsightLog({ now: () => NOW });
    mix.record(bounce('Glass Harbor Mix v3.wav', at(9, 0)));
    const mixItems = collectFixes({ projectName: 'Glass Harbor', snapshot: mix.snapshot('p1'), notes: { status: 'none' } }).items;
    expect((await offerNextCommands(mixItems, matcher)).items[0].next).toBe('Check the latest mix');
  });

  it('counts unknown-resolution notes only on the newest published version, honors the fields when present, and never calls notes measured', async () => {
    const unknown = (commentId: string, author: string, seconds: number, createdAt: string, text: string, extra: Record<string, unknown> = {}) =>
      ({ commentId, author, text, timestampSeconds: seconds, createdAt, ...extra });
    const versions: ReviewVersion[] = [
      { versionId: 'pv-1', versionNumber: 1, notes: [unknown('a', 'Maya', 10, at(8, 0), 'too dark'), unknown('b', 'Jordan', 5, at(8, 5), 'love it'),
        unknown('c', 'Rishi', 30, at(8, 10), 'fixed in v2, thanks')] },
      { versionId: 'pv-2', versionNumber: 2, notes: [unknown('d', 'Maya', 40, at(9, 0), 'kick too loud'),
        // The server says this older note is still open: it stays.
        unknown('e', 'Ari', 50, at(9, 5), 'bridge drags', { resolved: false })] },
      { versionId: 'pv-3', versionNumber: 3, notes: [unknown('f', 'Lee', 72, at(10, 0), 'vocal too loud'),
        unknown('g', 'Sam', 80, at(10, 5), 'my own reminder', { authorIsViewer: true }), unknown('h', 'Jo', 90, at(10, 6), 'done', { resolved: true })] },
    ];
    const log = createInsightLog({ now: () => NOW });
    log.record(missing(at(11, 0), ['Serum']));
    const { items } = collectFixes({ projectName: 'Glass Harbor', snapshot: log.snapshot('p1'), notes: { status: 'read', versions } });
    expect(items.map(item => [item.kind, item.subject])).toEqual([['notes', 'Ari'], ['notes', 'Lee'], ['missing', 'Glass Harbor.als']]);
    expect(items[1].fact).toContain('the published review notes do not say whether it is resolved');
    const result = await executor({ log, notes: async () => versions })('next_fixes', { projectId: 'p1' }) as Verified;
    expect(result.receipt.summary).toMatch(/^3 things to fix in Glass Harbor, from what Wavi measured and the notes it read this session, most urgent first: /);
    expect(result.receipt.summary).not.toContain('measured this session');
    // Without notes the summary still says what it is from.
    const plain = await executor({ log, notes: async () => published([[1, []]]) })('next_fixes', { projectId: 'p1' }) as Verified;
    expect(plain.receipt.summary).toMatch(/^1 thing to fix in Glass Harbor, from what Wavi measured this session, most urgent first: /);
  });

  it('drops a file whose newest save Studio read had nothing missing', () => {
    const log = createInsightLog({ now: () => NOW, maxPerProject: 20 });
    log.record(missing(at(10, 0), ['Serum']));
    log.record(missing(at(10, 30), []));
    const { items, notChecked } = collectFixes({ projectName: 'Glass Harbor', snapshot: log.snapshot('p1'), notes: { status: 'none' } });
    expect(items).toEqual([]);
    // The save was read, so the receipt does not claim the project was never read for missing items.
    expect(notChecked).not.toContain('the project was not re-read for missing plugins or files');
    // A later save with something missing again is listed.
    log.record(missing(at(11, 0), ['Vox Chop.wav']));
    expect(collectFixes({ projectName: 'Glass Harbor', snapshot: log.snapshot('p1'), notes: { status: 'none' } }).items.map(item => item.headline))
      .toEqual(['Glass Harbor.als saved with 1 missing item: Vox Chop.wav']);
  });

  it('never offers a play command to the phone, which cannot play', async () => {
    const result = await executor()('next_fixes', { projectId: 'p1' }, { remote: true }) as Verified;
    expect(result.receipt.summary).toContain('2. Maya\'s note on published v3 (1:12 \u201cvocal too loud in the chorus\u201d). Next: What did Maya say?');
    expect(JSON.stringify(result)).not.toContain('Play from');
    expect(routesExactly('What did Maya say?', 'collaborator_activity', { author: 'Maya' })).toBe(true);
    // The desktop still gets the play command.
    const desktop = await executor()('next_fixes', { projectId: 'p1' }) as Verified;
    expect(desktop.receipt.summary).toContain('Next: Play from 1:12 in Glass Harbor.');
  });

  it('refuses honestly without a project, a log or a session', async () => {
    expect(await executor()('next_fixes', { projectId: 'nope' })).toMatchObject({ status: 'not_found' });
    expect(await executor({ session: () => null })('next_fixes', { projectId: 'p1' })).toMatchObject({ status: 'denied' });
    const noLog = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'G', source: '/g.als' }),
      versions: () => [], files: () => [], package: async () => null });
    expect(await noLog('next_fixes', { projectId: 'p1' })).toMatchObject({ status: 'unavailable' });
    // A session that changes during the notes read gets no receipt.
    let session = 'a';
    const changing = executor({ session: () => session, notes: async () => { session = 'b'; return MAYA; } });
    expect(await changing('next_fixes', { projectId: 'p1' })).toMatchObject({ status: 'denied' });
    const matchIntent = vi.fn(matcher);
    await executor({ matchIntent })('next_fixes', { projectId: 'p1' });
    // Only the phrases of shown items are checked, and nothing else is sent to the window.
    expect(matchIntent.mock.calls.map(([text]) => text)).toEqual(['Check \u201cGlass Harbor Master.wav\u201d for distribution', 'Play from 1:12 in Glass Harbor', 'Review the lead vox takes']);
  });
});
