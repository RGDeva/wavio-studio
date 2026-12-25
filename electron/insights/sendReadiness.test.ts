import { describe, expect, it, vi } from 'vitest';
import { createInsightLog } from './insightLog';
import { closeCollaborator, formatItem, levelsItem, matchCollaborator, noteAuthors, openNotesOnLatest, pickSendRender, sendReadiness, NOT_CLAIMED, NOT_SENT, type SendReadinessDeps } from './sendReadiness';
import { publishedAsForAccount } from './publishRecord';
import { createAgentCommandExecutor } from '../agentCommands';
import type { MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import type { ReviewVersion } from '../reviewNotes';
import type { PublishedRender } from './noteFollowup';
import { matchAgentIntent } from '../../src/lib/agentIntent';

// Local times, so the expected clock text does not depend on the machine's time zone.
const at = (hour: number, minute: number, day = 24) => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = new Date(2026, 11, 24, 15, 0).getTime();
const HOME = '/Users/sam/Music/Glass Harbor';
const OLD_SUM = 'a'.repeat(64), NEW_SUM = 'b'.repeat(64);
const LEAKS = /\/Users\/|[A-Z]:\\|sha256|[a-f0-9]{12}/;

const note = (commentId: string, author: string, timestampSeconds: number, createdAt: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ commentId, author, text, timestampSeconds, createdAt, resolved: false, ...extra });
const versions = (list: Array<[number, ReturnType<typeof note>[]]>): ReviewVersion[] =>
  list.map(([versionNumber, notes]) => ({ versionId: `pv-${versionNumber}`, versionNumber, notes }));
const MAYA = versions([[3, []], [4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus')]]]);
const NO_OPEN = versions([[4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus', { resolved: true })]]]);

const PUBLISHED: PublishedRender = { versionNumber: 4, fileName: 'bounce.wav', checksum: OLD_SUM, publishedAt: at(13, 0), filePath: `${HOME}/bounce.wav` };
const row = (fileName: string, modifiedAt: string, folder = 'Bounces', extra: Partial<MixFileRow> = {}): MixFileRow =>
  ({ id: fileName, file_name: fileName, file_path: `${HOME}/${folder}/${fileName}`, modified_at: modifiedAt, project_id: 'p1', ...extra });
const FILES: MixFileRow[] = [
  { id: 'bounce', file_name: 'bounce.wav', file_path: `${HOME}/bounce.wav`, modified_at: at(12, 50), project_id: 'p1' },
  row('Glass Harbor Mix v3.wav', at(11, 42)),
  row('Glass Harbor Mix v5.wav', at(14, 10)),
  row('Kick.wav', at(14, 40), 'Bounces'),
];
const V5 = `${HOME}/Bounces/Glass Harbor Mix v5.wav`;

const analysis = (integratedLufs: number | null, truePeakDbtp: number | null, extra: Partial<MixAnalysis> = {}): MixAnalysis => ({
  status: 'verified',
  format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate: 44100, channels: 2, frames: 44100 * 90, durationSeconds: 90 },
  loudness: { integratedLufs, momentaryMaxLufs: integratedLufs, shortTermMaxLufs: integratedLufs, loudnessRangeLu: 0 },
  peaks: { samplePeakDbfs: truePeakDbtp, truePeakDbtp, oversampling: 4 },
  clipping: { clippedSamples: 0, clipRuns: 0 }, dcOffset: [0, 0], stereo: null, bands: null, notes: [],
  ...extra,
});

function logWith(events: unknown[]) {
  const log = createInsightLog({ now: () => NOW });
  for (const event of events) log.record(event);
  return log;
}
const CLEAN_SAVE = { type: 'project_changed', projectId: 'p1', filePath: `${HOME}/Glass Harbor.als`, timestamp: at(14, 0), missingDependencies: [] };
const MISSING_SAVE = { type: 'project_changed', projectId: 'p1', filePath: `${HOME}/Glass Harbor.als`, timestamp: at(14, 0), missingDependencies: ['Serum', 'Vocal Take 3.wav'] };

function deps(overrides: Partial<SendReadinessDeps> = {}, notes: ReviewVersion[] = NO_OPEN, events: unknown[] = [CLEAN_SAVE]): SendReadinessDeps {
  const log = logWith(events);
  return {
    projectFiles: () => FILES,
    insights: () => log.snapshot('p1'),
    notes: async () => ({ status: 'read', versions: notes }),
    hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM),
    analyze: async () => analysis(-16, -2),
    publishedAs: () => [],
    followup: {
      published: versionId => (versionId === 'pv-4' ? PUBLISHED : null),
      probe: async () => ({ durationSeconds: 90 }),
      measure: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-14.2, -1.1) : analysis(-16, -2)),
    },
    matchIntent: async text => matchAgentIntent(text),
    current: () => true,
    now: () => NOW,
    ...overrides,
  };
}
const run = (d: SendReadinessDeps, input: Partial<Parameters<typeof sendReadiness>[1]> = {}) =>
  sendReadiness(d, { projectName: 'Glass Harbor', remote: false, ...input });
const ok = async (promise: ReturnType<typeof sendReadiness>) => {
  const result = await promise;
  if ('status' in result) throw new Error(`refused: ${result.reason}`);
  return result;
};
const status = (result: Awaited<ReturnType<typeof ok>>) => Object.fromEntries(result.items.map(item => [item.key, item.status]));

describe('pickSendRender', () => {
  it('takes the newest full mix or master by modified time, never a single track', () => {
    const picked = pickSendRender(FILES, 'Glass Harbor');
    expect('file' in picked && picked.file.file_name).toBe('Glass Harbor Mix v5.wav');
  });

  it('narrows to a version named in the file and refuses one that is not there', () => {
    const picked = pickSendRender(FILES, 'Glass Harbor', 3);
    expect('file' in picked && picked.file.file_name).toBe('Glass Harbor Mix v3.wav');
    expect(pickSendRender(FILES, 'Glass Harbor', 9)).toEqual({ status: 'not_found', reason: 'No full mix or master of Glass Harbor is named v9. The newest is Glass Harbor Mix v5.wav.' });
  });

  it('skips a newer render that is not WAV or AIFF and says so', () => {
    const picked = pickSendRender([...FILES, row('Glass Harbor Mix v6.mp3', at(14, 30))], 'Glass Harbor');
    expect(picked).toMatchObject({ file: { file_name: 'Glass Harbor Mix v5.wav' }, skipped: ['Glass Harbor Mix v6.mp3'] });
    expect(pickSendRender([row('Kick.wav', at(1, 0))], 'Glass Harbor')).toMatchObject({ status: 'not_found' });
  });
});

describe('levelsItem', () => {
  it('flags clipping or a true peak over -1 dBTP on a mix, with loudness beside the Spotify reference', () => {
    expect(levelsItem('Mix.wav', analysis(-16, -2), 'measured')).toMatchObject({ status: 'clean',
      text: 'no clipping, true peak -2.0 dBTP, -16.0 LUFS (Spotify reference -14 LUFS, a reference, not a rule)' });
    const hot = levelsItem('Mix.wav', analysis(-9, 0.3, { clipping: { clippedSamples: 40, clipRuns: 12 } }), 'measured');
    expect(hot).toMatchObject({ status: 'to_check', text: '12 clipped runs and true peak +0.3 dBTP (over -1 dBTP); -9.0 LUFS (Spotify reference -14 LUFS, a reference, not a rule)' });
    // Compared at the printed tenth, as Delivery Check does: -1.04 reads -1.0 and is not over.
    expect(levelsItem('Mix.wav', analysis(-14, -1.04), 'measured').status).toBe('clean');
    expect(levelsItem('Mix.wav', analysis(null, null), 'measured').status).toBe('not_checked');
  });

  it('runs Delivery Check\u2019s distribution checks on a master', () => {
    const mono = analysis(-10, -0.2, { format: { container: 'wav', encoding: 'pcm_int', bitDepth: 24, sampleRate: 44100, channels: 1, frames: 1, durationSeconds: 90 }, dcOffset: [0],
      levels: { clipRunsOf3: 0, longestClipRun: 0 } as never, edges: { leadingSilenceSeconds: 0.1, trailingSilenceSeconds: 1, silenceThresholdDbfs: -60, tailPeakDbfs: -40, tailRmsDbfs: -50, tailWindowSeconds: 0.05 } });
    const item = levelsItem('Glass Harbor Master.wav', mono, 'measured');
    expect(item).toMatchObject({ label: 'Delivery Check (distribution)', status: 'to_check' });
    expect(item.text).toMatch(/^2 of 9 checks fail: mono \(stereo expected\) and true peak/);
    expect(item.candidates.map(candidate => candidate.command)).toEqual(['Check \u201cGlass Harbor Master.wav\u201d for distribution']);
    // Without clip-run or edge measurements some checks are unknown: not checked, never passed.
    expect(levelsItem('Glass Harbor Master.wav', analysis(-10, -1.5), 'measured')).toMatchObject({ status: 'not_checked' });
  });
});

describe('openNotesOnLatest', () => {
  const list = versions([[3, [note('a', 'Jordan', 5, at(9, 0), 'old')]], [4, [
    note('b', 'Maya', 72, at(13, 30), 'vocal too loud'), note('c', 'Jordan', 30, at(13, 40), 'kick masks the bass'),
    note('d', 'Maya', 10, at(13, 50), 'resolved', { resolved: true }), note('e', 'Sam', 15, at(13, 55), 'mine', { authorIsViewer: true }),
  ]]]);

  it('lists open notes on the newest published version only, per author', () => {
    const open = openNotesOnLatest(list);
    expect(open && !('status' in open) && open.groups.map(group => [group.author, group.notes.map(item => item.commentId)])).toEqual([['Maya', ['b']], ['Jordan', ['c']]]);
  });

  it('keeps only the named collaborator, an exact name beating a prefix, and refuses two prefix matches', () => {
    const jordan = openNotesOnLatest(list, 'jordan');
    expect(jordan && !('status' in jordan) && jordan.groups.map(group => group.author)).toEqual(['Jordan']);
    const exact = openNotesOnLatest(versions([[1, [note('a', 'Maya Chen', 1, at(9, 0), 'x'), note('b', 'Maya', 2, at(9, 1), 'y')]]]), 'Maya');
    expect(exact && !('status' in exact) && exact.groups.map(group => group.author)).toEqual(['Maya']);
    expect(openNotesOnLatest(versions([[1, [note('a', 'Maya Chen', 1, at(9, 0), 'x'), note('b', 'Maya Ortiz', 2, at(9, 1), 'y')]]]), 'Maya'))
      .toMatchObject({ status: 'ambiguous', reason: expect.stringContaining('Maya Chen, Maya Ortiz') });
  });
});

describe('sendReadiness', () => {
  it('says ready only when every item was checked and clean', async () => {
    const result = await ok(run(deps()));
    expect(status(result)).toEqual({ levels: 'clean', format: 'clean', notes: 'clean', missing: 'clean', published: 'clean' });
    expect(result.ready).toBe(true);
    expect(result.summary).toBe('Glass Harbor Mix v5.wav looks ready to send: every check Wavi ran came back clean. '
      + 'Levels: clean. No clipping, true peak -2.0 dBTP, -16.0 LUFS (Spotify reference -14 LUFS, a reference, not a rule). '
      + 'Format: clean. 24-bit, 44.1 kHz, stereo. '
      + 'Collaborator notes: clean. No open collaborator notes on published v4. '
      + 'Missing plugins or files: clean. Nothing missing on the last save Studio read (Glass Harbor.als). '
      + `Published: Not published from this Studio yet. ${NOT_CLAIMED} ${NOT_SENT}`);
  });

  it('marks an item not checked with the reason, and then never says ready', async () => {
    const result = await ok(run(deps({}, NO_OPEN, [])));
    expect(status(result).missing).toBe('not_checked');
    expect(result.ready).toBe(false);
    expect(result.summary).toMatch(/^Glass Harbor Mix v5\.wav: nothing to check in what Wavi could check, but Wavi couldn\u2019t check missing plugins or files, so it can\u2019t say it\u2019s ready to send\./);
    expect(result.summary).toContain('Missing plugins or files: not checked. Studio hasn\u2019t read a save of this project this session.');
    expect(result.summary).not.toMatch(/looks ready/);
    // Slice 25 audit F5: every Next names the project. "Which plugins am I missing?" has no phrase that carries one,
    // so it is dropped rather than run on whichever project is selected.
    expect(result.summary).toMatch(/Next: What should I fix next in Glass Harbor\?$/);
    expect(result.summary).not.toContain('Which plugins am I missing?');
  });

  it('marks the notes not checked when the published notes cannot be read', async () => {
    const result = await ok(run(deps({ notes: async () => ({ status: 'failed', reason: 'offline' }) })));
    expect(status(result).notes).toBe('not_checked');
    expect(result.summary).toContain('Collaborator notes: not checked. Wavi couldn\u2019t read the published review notes (offline).');
    expect(result.summary).toContain('couldn\u2019t check the collaborator notes');
  });

  it('marks the levels not checked when the render cannot be read or measured', async () => {
    const unread = await ok(run(deps({ hash: async () => null })));
    expect(status(unread)).toMatchObject({ levels: 'not_checked', published: 'not_checked' });
    const failed = await ok(run(deps({ analyze: async () => ({ status: 'unsupported', reason: 'Unsupported WAV encoding.' }) })));
    expect(failed.summary).toContain('Levels: not checked. Wavi couldn\u2019t measure it (Unsupported WAV encoding).');
    let calls = 0;
    const moved = await ok(run(deps({ hash: async () => (calls++ === 0 ? NEW_SUM : 'c'.repeat(64)) })));
    expect(moved.summary).toContain('changed on disk while Wavi measured it');
  });

  it('counts clipping as something to check and offers check_mix only for the newest render', async () => {
    // Kick.wav sits in Bounces, so check_mix (which goes by render folders too) would pick it: no phrase.
    const hot = { analyze: async () => analysis(-9, 0.3, { clipping: { clippedSamples: 40, clipRuns: 12 } }) };
    const withKick = await ok(run(deps(hot)));
    expect(withKick.summary).toMatch(/^Glass Harbor Mix v5\.wav: 1 thing to check before you send\. Levels: to check\. 12 clipped runs and true peak \+0\.3 dBTP/);
    expect(withKick.summary).toMatch(/Next: What should I fix next in Glass Harbor\?$/);
    const result = await ok(run(deps({ ...hot, projectFiles: () => FILES.filter(file => file.file_name !== 'Kick.wav') })));
    expect(result.summary).toMatch(/Next: Check the latest mix in Glass Harbor\. What should I fix next in Glass Harbor\?$/);
    // v3 is not what check_mix would pick, so its phrase is not offered.
    const v3 = await ok(run(deps({ analyze: async () => analysis(-9, 0.3, { clipping: { clippedSamples: 40, clipRuns: 12 } }) }), { version: 3 }));
    expect(v3.summary).toMatch(/^Glass Harbor Mix v3\.wav: 1 thing/);
    expect(v3.summary).not.toContain('Check the latest mix');
  });

  it('names the project in the reply command, and drops the command when the matcher would not keep that name', async () => {
    // Slice 25: "Draft a reply to Maya's note" ran on the selected project, which may not be the one just checked.
    const named = await ok(run(deps({}, MAYA)));
    expect(named.next[0]).toBe("Draft a reply to Maya's note on Glass Harbor");
    expect(named.evidence).toContain("next | Draft a reply to Maya's note on Glass Harbor");
    // "on My Song" reads as the selected project ("my song"), so the named phrase would lose the project: not offered.
    const unkept = await ok(run(deps({}, MAYA), { projectName: 'My Song' }));
    expect(unkept.next.some(command => command.startsWith('Draft a reply'))).toBe(false);
  });

  it('reuses Bounce Insight\u2019s measurement of the same bytes instead of measuring again', async () => {
    const analyze = vi.fn(async () => analysis(-16, -2));
    const cachedAnalysis = vi.fn((filePath: string, checksum: string) => (filePath === V5 && checksum === NEW_SUM ? analysis(-15, -3) : null));
    const result = await ok(run(deps({ analyze, cachedAnalysis })));
    expect(analyze).not.toHaveBeenCalled();
    expect(result.summary).toContain('true peak -3.0 dBTP, -15.0 LUFS');
    expect(result.evidence.find(line => line.startsWith('1 | levels'))).toContain('measured by Bounce Insight this run (same bytes, checksum match)');
  });

  it('lists an open note as something to check and reports note_followup\u2019s measurement for this render', async () => {
    const result = await ok(run(deps({}, MAYA)));
    expect(status(result).notes).toBe('to_check');
    expect(result.summary).toMatch(/^Glass Harbor Mix v5\.wav: 1 thing to check before you send\./);
    expect(result.summary).toContain('Collaborator notes: to check. Maya: 1 open note on published v4 (1:12 \u201cvocal too loud in the chorus\u201d); around 1:12 (1:00 to 1:24), this render measures 1.8 LU quieter than v4.');
    expect(result.summary).toMatch(/Next: Draft a reply to Maya's note on Glass Harbor\. Play from 1:12 in Glass Harbor\. What should I fix next in Glass Harbor\?$/);
    expect(result.evidence).toContain('3b | notes | to check | note_followup | measured Maya\'s note at 1:12 | Glass Harbor Mix v5.wav against bounce.wav, the file Studio published as v4 | 1:00 to 1:24 | loudness -1.8 LU, true peak -0.9 dB');
    expect(result.summary.replace(NOT_CLAIMED, '')).not.toMatch(/\bfix(?:ed)?\b(?! next)|resolved|addressed|vocal (?:is|was)/i);
  });

  it('says plainly when note_followup could not measure the section for this render', async () => {
    const result = await ok(run(deps({ followup: { ...deps().followup, published: () => null } }, MAYA)));
    expect(result.summary).toContain('Wavi didn\u2019t measure the section around 1:12 for this render.');
    expect(result.evidence.find(line => line.startsWith('3b | notes'))).toContain('wasn\u2019t published from this Studio on this account');
    expect(result.items.find(item => item.key === 'notes')!.status).toBe('to_check');
  });

  it('with a named collaborator keeps only her notes and sends the receipt her name', async () => {
    const two = versions([[4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus'), note('c2', 'Jordan', 30, at(13, 40), 'kick masks the bass')]]]);
    const jordan = await ok(run(deps({}, two), { author: 'Jordan' }));
    expect(jordan.collaborator).toBe('Jordan');
    expect(jordan.summary).toMatch(/^Glass Harbor Mix v5\.wav: 1 thing to check before you send it to Jordan\. .*Jordan's notes: to check\. Jordan: 1 open note on published v4 \(0:30 /);
    expect(jordan.summary).not.toContain('vocal too loud');
    // Alex has no notes at all: never "ready to send to Alex" while Maya's and Jordan's notes are open.
    const alex = await ok(run(deps({}, two), { author: 'Alex' }));
    expect(alex.collaborator).toBeUndefined();
    expect(alex.ready).toBe(false);
    expect(alex.summary).toMatch(/^Glass Harbor Mix v5\.wav: 1 thing to check before you send\. /);
    expect(alex.summary).toContain('Collaborator notes: to check. Wavi found no notes from Alex on Glass Harbor; open notes to check on published v4: Maya and Jordan.');
    expect(alex.summary).not.toMatch(/to Alex|vocal too loud|kick masks/);
    expect(await run(deps({}, versions([[4, [note('a', 'Maya Chen', 1, at(9, 0), 'x'), note('b', 'Maya Ortiz', 2, at(9, 1), 'y')]]])), { author: 'Maya' }))
      .toMatchObject({ status: 'ambiguous' });
  });

  it('says a render is already published when a publish record has its checksum', async () => {
    const publishedAs = vi.fn(() => [{ versionNumber: 3, fileName: 'Glass Harbor Mix v5.wav', publishedAt: at(14, 15) }, { versionNumber: 4, fileName: 'Glass Harbor Mix v5.wav', publishedAt: at(14, 20) }]);
    const result = await ok(run(deps({ publishedAs })));
    expect(publishedAs).toHaveBeenCalledWith(NEW_SUM);
    expect(result.summary).toContain('Published: Already published as v4.');
    expect(result.ready).toBe(true);
    const unknown = await ok(run(deps({ publishedAs: undefined })));
    expect(unknown.summary).toContain('Published: not checked. Studio\u2019s publish records are unavailable.');
  });

  it('lists missing plugins from the last save Studio read', async () => {
    const result = await ok(run(deps({}, NO_OPEN, [MISSING_SAVE])));
    expect(result.summary).toContain('Missing plugins or files: to check. Glass Harbor.als saved with 2 missing items: Serum, Vocal Take 3.wav.');
    expect(result.summary).toMatch(/Next: What should I fix next in Glass Harbor\?$/);
  });

  it('gives the phone names only: no paths, no checksums, no play command', async () => {
    const result = await ok(run(deps({}, MAYA), { remote: true }));
    expect(JSON.stringify(result)).not.toMatch(LEAKS);
    expect(result.summary).not.toContain('Play from');
    expect(result.summary).toContain('Next: Draft a reply to Maya\'s note on Glass Harbor.');
    const desktop = await ok(run(deps({}, MAYA)));
    expect(desktop.evidence[0]).toMatch(/^render \| Glass Harbor Mix v5\.wav \| sha256 bbbbbbbbbbbb \| the newest of 3 full mix or master renders/);
    expect(JSON.stringify(desktop)).not.toMatch(/\/Users\//);
  });

  it('names the project in every Next command, or drops it when the name would not survive the matcher (audit F5)', async () => {
    const hot = { analyze: async () => analysis(-9, 0.3, { clipping: { clippedSamples: 40, clipRuns: 12 } }),
      projectFiles: () => FILES.filter(file => file.file_name !== 'Kick.wav') };
    const named = await ok(run(deps(hot, NO_OPEN, [MISSING_SAVE])));
    expect(named.next).toEqual(['Check the latest mix in Glass Harbor', 'What should I fix next in Glass Harbor?']);
    for (const command of named.next) expect(matchAgentIntent(command)).toMatchObject({ project: 'Glass Harbor' });
    // "in My Song" reads as the selected project, so none of these would run on the project just checked.
    const unkept = await ok(run(deps(hot, NO_OPEN, [MISSING_SAVE]), { projectName: 'My Song' }));
    expect(unkept.next).toEqual([]);
  });

  it('offers nothing a matcher does not route exactly', async () => {
    const result = await ok(run(deps({ matchIntent: async () => ({ tool: 'next_fixes', project: 'Elsewhere' }) }, MAYA)));
    expect(result.summary).not.toContain('Next:');
  });

  it('stops when the Studio session changes', async () => {
    let live = true;
    const changed = deps({ analyze: async () => { live = false; return analysis(-16, -2); }, current: () => live });
    expect(await run(changed)).toEqual({ status: 'denied', reason: 'The Studio session changed.' });
  });
});

describe('a named collaborator Wavi has no notes from', () => {
  it('never says ready to send to a typo while Maya\u2019s note is open, and asks whether Maya was meant', async () => {
    const result = await ok(run(deps({}, MAYA), { author: 'Mya' }));
    expect(result.ready).toBe(false);
    expect(result.collaborator).toBeUndefined();
    expect(status(result).notes).toBe('to_check');
    expect(result.summary).toMatch(/^Glass Harbor Mix v5\.wav: 1 thing to check before you send\. /);
    expect(result.summary).toContain('Collaborator notes: to check. Wavi found no notes from Mya on Glass Harbor (did you mean Maya?); open notes to check on published v4: Maya.');
    expect(result.summary).not.toMatch(/looks ready|to Mya|vocal too loud/);
    expect(result.summary).toMatch(/Next: Is Glass Harbor ready to send to Maya\? What should I fix next in Glass Harbor\?$/);
    expect(result.evidence).toContain('3 | notes | to check | review notes | no notes from Mya on any published version | notes are from Maya | open notes from others on published v4: Maya (1)');
    // A version and a project can't both go in the suggested question, so it is dropped rather than asked about the
    // selected project's v5.
    const v5 = await ok(run(deps({}, MAYA), { author: 'Mya', version: 5 }));
    expect(v5.summary).not.toMatch(/ready to send to Maya\?/);
    expect(v5.summary).toMatch(/Next: What should I fix next in Glass Harbor\?$/);
  });

  it('with nothing open, says the notes could not be checked rather than ready to send to that name', async () => {
    const bob = await ok(run(deps({}, NO_OPEN), { author: 'Bob' }));
    expect(bob.ready).toBe(false);
    expect(status(bob).notes).toBe('not_checked');
    expect(bob.summary).toMatch(/^Glass Harbor Mix v5\.wav: nothing to check in what Wavi could check, but Wavi couldn\u2019t check notes from Bob \(Wavi found none\), so it can\u2019t say it\u2019s ready to send\./);
    expect(bob.summary).toContain('Collaborator notes: not checked. Wavi found no notes from Bob on Glass Harbor, so Wavi can\u2019t check what Bob asked for.');
    // A project never published has no note authors to match either.
    const unpublished = await ok(run(deps({}, []), { author: 'Maya' }));
    expect(unpublished.ready).toBe(false);
    expect(unpublished.summary).not.toMatch(/looks ready/);
  });

  it('can be ready for a verified collaborator with nothing open, and still names who else has open notes', async () => {
    const mixed = versions([[3, [note('a', 'Maya', 10, at(9, 0), 'old', { resolved: true })]], [4, [note('b', 'Jordan', 30, at(13, 40), 'kick masks the bass')]]]);
    const result = await ok(run(deps({}, mixed), { author: 'maya' }));
    expect(result.collaborator).toBe('Maya');
    expect(result.ready).toBe(true);
    expect(result.summary).toMatch(/^Glass Harbor Mix v5\.wav looks ready to send to Maya: every check Wavi ran came back clean\./);
    expect(result.summary).toContain('Maya\'s notes: clean. Maya has no open notes on published v4; still open from others on published v4: Jordan.');
    expect(result.summary).not.toContain('kick masks');
    // Her own open note plus someone else's: hers are listed in full, the other only by name.
    const both = versions([[4, [note('c1', 'Maya', 72, at(13, 30), 'vocal too loud in the chorus'), note('c2', 'Jordan', 30, at(13, 40), 'kick masks the bass')]]]);
    const maya = await ok(run(deps({}, both), { author: 'Maya' }));
    expect(maya.summary).toMatch(/Maya's notes: to check\. Maya: 1 open note on published v4 .*; also open from others on published v4: Jordan\./);
    expect(maya.summary).not.toContain('kick masks');
  });

  it('matches names the way note_followup does and suggests only one close name', () => {
    const list = versions([[3, [note('a', 'Maya Chen', 1, at(9, 0), 'x', { resolved: true }), note('s', 'Sam', 2, at(9, 0), 'mine', { authorIsViewer: true })]], [4, [note('b', 'Jordan', 2, at(9, 1), 'y')]]]);
    expect(noteAuthors(list)).toEqual(['Maya Chen', 'Jordan']);
    expect(matchCollaborator(list, 'maya')).toEqual({ name: 'Maya Chen' });
    expect(matchCollaborator(list, 'Sam')).toBeNull();
    expect(matchCollaborator(list, 'Mya')).toBeNull();
    expect(closeCollaborator(list, 'Mya')).toBe('Maya Chen');
    expect(closeCollaborator(list, 'Jordon')).toBe('Jordan');
    expect(closeCollaborator(list, 'Bob')).toBeNull();
    const twins = versions([[4, [note('a', 'Mia', 1, at(9, 0), 'x'), note('b', 'Maya', 2, at(9, 1), 'y')]]]);
    expect(closeCollaborator(twins, 'Mya')).toBeNull();
  });
});

describe('format and delivery warnings', () => {
  it('flags a mono, 22.05 kHz, 8-bit mix as something to check', async () => {
    const lofi = analysis(-16, -2, { format: { container: 'wav', encoding: 'pcm_int', bitDepth: 8, sampleRate: 22050, channels: 1, frames: 1, durationSeconds: 90 } });
    expect(formatItem('Mix v5.wav', lofi)).toMatchObject({ status: 'to_check', text: 'mono, 22.05 kHz (under 44.1 kHz), 8-bit (under 16-bit)' });
    const result = await ok(run(deps({ analyze: async () => lofi })));
    expect(result.ready).toBe(false);
    expect(result.summary).toContain('Format: to check. Mono, 22.05 kHz (under 44.1 kHz), 8-bit (under 16-bit).');
    expect(formatItem('Mix v5.wav', analysis(-16, -2, { format: { container: 'wav', encoding: 'float', bitDepth: 32, sampleRate: 48000, channels: 2, frames: 1, durationSeconds: 90 } })))
      .toMatchObject({ status: 'clean', text: '32-bit float, 48 kHz, stereo' });
    // Not measured: the format is not checked either, and that is said.
    const unread = await ok(run(deps({ hash: async () => null })));
    expect(unread.summary).toContain('Format: not checked. Wavi didn\u2019t measure the file.');
  });

  it('reports a Delivery Check warning on a master as something to check, never clean', () => {
    const sixteen = analysis(-14, -1.5, { format: { container: 'wav', encoding: 'pcm_int', bitDepth: 16, sampleRate: 44100, channels: 2, frames: 44100 * 90, durationSeconds: 90 } });
    const item = levelsItem('Glass Harbor Master.wav', sixteen, 'measured');
    expect(item.status).toBe('to_check');
    expect(item.text).toMatch(/warning/);
  });
});

describe('publish records without a known account', () => {
  it('is not checked, never "not published"', async () => {
    expect(publishedAsForAccount(null, () => ['x'])).toBeUndefined();
    expect(publishedAsForAccount('acct', id => [id])).toEqual(['acct']);
    const result = await ok(run(deps({ publishedAs: () => publishedAsForAccount(null, () => []) })));
    expect(status(result).published).toBe('not_checked');
    expect(result.summary).toContain('Published: not checked. Studio\u2019s publish records are unavailable.');
    expect(result.summary).not.toContain('Not published from this Studio yet');
    expect(result.ready).toBe(false);
  });
});

describe('send_readiness through the executor', () => {
  function executor(remote = false, overrides: Record<string, unknown> = {}) {
    const d = deps();
    const exec = createAgentCommandExecutor({
      session: () => 'session', now: () => NOW,
      project: id => (id === 'p1' ? { name: 'Glass Harbor', source: `${HOME}/Glass Harbor.als` } : null),
      versions: () => [], files: () => [], package: async () => null,
      insights: () => d.insights(),
      reviewVersions: async () => MAYA,
      mixCheck: { projectFiles: () => FILES, libraryFiles: () => [] },
      matchIntent: async text => matchAgentIntent(text),
      noteFollowup: { published: (_projectId, versionId) => d.followup.published(versionId), hash: d.hash, probe: d.followup.probe, measure: async () => { throw new Error('user priority used'); } },
      sendReadiness: { analyze: d.analyze, measure: d.followup.measure, publishedAs: () => [] },
      ...overrides,
    });
    return (args: Record<string, unknown>) => exec('send_readiness', args, { remote });
  }

  it('answers with the checklist, the version narrowing the render and the named collaborator bound', async () => {
    const result = await executor()({ projectId: 'p1', author: 'Maya', version: '5' });
    expect(result).toMatchObject({ status: 'verified', receipt: { tool: 'send_readiness', collaborator: 'Maya' } });
    if (result.status !== 'verified') throw new Error('not verified');
    expect(result.receipt.summary).toMatch(/^Glass Harbor Mix v5\.wav: 1 thing to check before you send it to Maya\./);
    const phone = await executor(true)({ projectId: 'p1' });
    expect(JSON.stringify(phone)).not.toMatch(LEAKS);
  });

  it('is unavailable without its dependencies', async () => {
    const exec = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Glass Harbor', source: 'x' }), versions: () => [], files: () => [], package: async () => null });
    expect(await exec('send_readiness', { projectId: 'p1' }, {})).toEqual({ status: 'unavailable', reason: 'Send checks are unavailable.' });
  });
});
