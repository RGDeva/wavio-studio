import { describe, expect, it } from 'vitest';
import { createInsightLog, insightFromEvent, recentInsightsReceipt, LOG_SCOPE } from './insightLog';
import { createAgentCommandExecutor } from '../agentCommands';

// Local times, so the expected clock text does not depend on the machine's time zone.
const at = (hour: number, minute: number, day = 24) => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = new Date(2026, 11, 24, 15, 0).getTime();

const bounce = (projectId: string, fileName: string, measuredAt = at(11, 42)) => ({
  type: 'bounce_insight', projectId, versionId: 'v3', filePath: `/Users/sam/Music/Glass Harbor/Bounces/${fileName}`, fileName,
  integratedLufs: -2.94, truePeakDbtp: 0.02, clipRuns: 8800, measuredAt,
});
const stems = (projectId: string, measuredAt = at(12, 5)) => ({
  type: 'stem_insight', projectId, folder: 'Stems 2', folderPath: '/Users/sam/Music/Glass Harbor/Stems 2', key: 'abc123',
  headline: 'None of the 8 checks fail. 1 warning: start (all stems start late).', files: 8, checks: 8,
  fails: [], warnings: ['start (all stems start late)'], unknown: 0, measuredAt,
});
const missing = (projectId: string, timestamp = at(12, 30)) => ({
  type: 'project_changed', projectId, filePath: '/Users/sam/Music/Glass Harbor/Glass Harbor.als',
  missingDependencies: ['Serum', 'Vox Chop.wav'], timestamp,
});

const samples = (projectId: string, measuredAt = at(13, 15)) => ({
  type: 'sample_insight', projectId, trigger: 'bounce', considered: 5, measuredAt,
  tempo: { bpm: 92, provenance: 'observed' }, key: null,
  samples: [
    { fileName: 'Kick Punchy 92 BPM.wav', role: 'kick', matches: [{ text: 'tempo 92 matches', provenance: 'inferred', source: 'file name' }] },
    { fileName: 'Shaker Loop 92 BPM.wav', role: 'perc loop', matches: [{ text: 'tempo 92 matches', provenance: 'inferred', source: 'file name' }] },
  ],
});

/** What electron/takeReview/takeInsight.ts sends for new takes Take Review would flag. */
const takes = (projectId: string, measuredAt = at(14, 20)) => ({
  type: 'take_insight', projectId, source: 'Lead Vox', key: 'def456', measuredAt,
  takes: [{ name: 'Lead Vox take 5', problems: ['Clipped'] }, { name: 'Lead Vox take 6', problems: ['Too quiet', 'Inconsistent level'] }],
});

/** What electron/collabNotes/noteInsight.ts sends for new notes from one collaborator. */
const notes = (projectId: string, measuredAt = at(14, 40)) => ({
  type: 'note_insight', projectId, key: 'n1', author: 'Maya', versionId: 'pv-3', versionNumber: 3, count: 3, measuredAt,
  notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }, { seconds: 160, text: 'kick masks the bass' }],
});

describe('insight log', () => {
  it('keeps only well-formed insight events and never a full path', () => {
    expect(insightFromEvent(bounce('p1', 'Mix v3.wav'))).toEqual({ kind: 'bounce', projectId: 'p1', measuredAt: at(11, 42),
      fileName: 'Mix v3.wav', integratedLufs: -2.94, truePeakDbtp: 0.02, clipRuns: 8800 });
    expect(insightFromEvent(missing('p1'))).toEqual({ kind: 'missing_on_save', projectId: 'p1', measuredAt: at(12, 30),
      fileName: 'Glass Harbor.als', missing: ['Serum', 'Vox Chop.wav'] });
    expect(JSON.stringify(insightFromEvent(stems('p1')))).not.toContain('/Users/sam');
    // A plain save, a plain bounce and half-filled insights are not findings.
    expect(insightFromEvent({ type: 'project_changed', projectId: 'p1', filePath: '/x.als' })).toBeNull();
    expect(insightFromEvent({ type: 'bounce_detected', projectId: 'p1', filePath: '/x.wav' })).toBeNull();
    expect(insightFromEvent({ ...bounce('p1', 'a.wav'), integratedLufs: null })).toBeNull();
    expect(insightFromEvent({ ...bounce('p1', 'a.wav'), projectId: '' })).toBeNull();
    expect(insightFromEvent({ ...stems('p1'), fails: ['a'], warnings: ['b'], unknown: 7 })).toBeNull();
    // An empty list is Missing on save saying a later save is clean; kept so the fix list can drop the older list.
    expect(insightFromEvent({ ...missing('p1'), missingDependencies: [] })).toEqual({ kind: 'missing_on_save', projectId: 'p1', measuredAt: at(12, 30),
      fileName: 'Glass Harbor.als', missing: [] });
    expect(insightFromEvent({ ...missing('p1'), missingDependencies: 'Serum' })).toBeNull();
  });

  it('keeps a sample insight as names and matches only, and refuses one without two fits or a tempo or key', () => {
    expect(insightFromEvent(samples('p1'))).toEqual({ kind: 'samples', projectId: 'p1', measuredAt: at(13, 15),
      tempo: { bpm: 92, provenance: 'observed' }, key: null, samples: [
        { fileName: 'Kick Punchy 92 BPM.wav', matches: [{ text: 'tempo 92 matches', provenance: 'inferred', source: 'file name' }] },
        { fileName: 'Shaker Loop 92 BPM.wav', matches: [{ text: 'tempo 92 matches', provenance: 'inferred', source: 'file name' }] },
      ] });
    // A path that slipped into a name is cut to the file name, on either separator.
    const pathy = samples('p1');
    pathy.samples[0].fileName = '/Users/sam/Music/Sample Library/Kick Punchy 92 BPM.wav';
    pathy.samples[1].fileName = 'C:\\Users\\sam\\Shaker Loop 92 BPM.wav';
    expect(JSON.stringify(insightFromEvent(pathy))).not.toMatch(/Users|Sample Library/);
    expect(insightFromEvent(pathy)).toMatchObject({ samples: [{ fileName: 'Kick Punchy 92 BPM.wav' }, { fileName: 'Shaker Loop 92 BPM.wav' }] });
    const base = samples('p1');
    expect(insightFromEvent({ ...base, samples: base.samples.slice(0, 1) })).toBeNull();
    expect(insightFromEvent({ ...base, tempo: null, key: null })).toBeNull();
    expect(insightFromEvent({ ...base, tempo: { bpm: 92, provenance: 'guessed' } })).toBeNull();
    expect(insightFromEvent({ ...base, samples: [base.samples[0], { ...base.samples[1], matches: [] }] })).toBeNull();
    expect(insightFromEvent({ ...base, measuredAt: 'soon' })).toBeNull();
  });

  it('keeps a take insight as take names and Take Review labels only', () => {
    expect(insightFromEvent(takes('p1'))).toEqual({ kind: 'takes', projectId: 'p1', measuredAt: at(14, 20), source: 'Lead Vox',
      takes: [{ name: 'Lead Vox take 5', problems: ['Clipped'] }, { name: 'Lead Vox take 6', problems: ['Too quiet', 'Inconsistent level'] }] });
    // A path that slipped into a name is cut to the last part.
    const pathy = takes('p1');
    pathy.takes[0].name = '/Users/sam/Music/Glass Harbor/Recordings/Lead Vox take 5';
    expect(JSON.stringify(insightFromEvent(pathy))).not.toMatch(/Users|Recordings/);
    const base = takes('p1');
    expect(insightFromEvent({ ...base, takes: [] })).toBeNull();
    expect(insightFromEvent({ ...base, source: '' })).toBeNull();
    expect(insightFromEvent({ ...base, measuredAt: 'later' })).toBeNull();
    expect(insightFromEvent({ ...base, takes: [{ name: 'Lead Vox take 5', problems: [] }] })).toBeNull();
    // Only Take Review's own labels: no judgement of the performance can be logged.
    expect(insightFromEvent({ ...base, takes: [{ name: 'Lead Vox take 5', problems: ['Pitchy'] }] })).toBeNull();
    expect(insightFromEvent({ ...base, takes: [{ name: 'Lead Vox take 5', problems: ['Noisy'] }] })).toBeNull();
  });

  it('lists a project newest first and filters by project', () => {
    const log = createInsightLog({ now: () => NOW });
    expect(log.record(bounce('p1', 'Mix v2.wav', at(11, 0)))).toBe(true);
    log.record(bounce('p2', 'Other.wav'));
    log.record(stems('p1'));
    expect(log.record({ type: 'version_created', projectId: 'p1' })).toBe(false);
    const { entries } = log.snapshot('p1');
    expect(entries.map(entry => entry.kind)).toEqual(['stems', 'bounce']);
    expect(log.snapshot('p2').entries).toHaveLength(1);
    expect(log.snapshot('p3').entries).toEqual([]);
  });

  it('is bounded per project and in total, dropping the oldest', () => {
    const log = createInsightLog({ now: () => NOW });
    for (let i = 0; i < 12; i++) log.record(bounce('busy', `Mix ${i}.wav`));
    const busy = log.snapshot('busy').entries;
    expect(busy).toHaveLength(10);
    expect(busy[0]).toMatchObject({ fileName: 'Mix 11.wav' });
    expect(busy[9]).toMatchObject({ fileName: 'Mix 2.wav' });
    for (let p = 0; p < 6; p++) for (let i = 0; i < 10; i++) log.record(bounce(`p${p}`, `Mix ${i}.wav`));
    // 60 newer insights: the busy project's are the oldest and fall out first.
    expect(log.snapshot('busy').entries).toEqual([]);
    expect(log.snapshot('p0').entries).toHaveLength(0);
    expect(log.snapshot('p5').entries).toHaveLength(10);
    expect([0, 1, 2, 3, 4, 5].reduce((sum, p) => sum + log.snapshot(`p${p}`).entries.length, 0)).toBe(50);
  });

  it('forgets everything on reset and remembers when', () => {
    let now = NOW;
    const log = createInsightLog({ now: () => now });
    log.record(bounce('p1', 'Mix v3.wav'));
    expect(log.snapshot('p1')).toMatchObject({ cleared: false, since: NOW });
    now = new Date(2026, 11, 24, 16, 5).getTime();
    log.reset();
    expect(log.snapshot('p1')).toEqual({ entries: [], since: now, cleared: true });
  });
});

describe('recent_insights receipt', () => {
  it('names each insight with only what its event carried, one evidence line each with its time', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record(bounce('p1', 'Glass Harbor Mix v3.wav'));
    log.record(stems('p1'));
    log.record(missing('p1'));
    const { summary, evidence } = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(summary).toBe('Since 11:42 AM Wavi noticed 3 things in Glass Harbor: saved Glass Harbor.als with 2 missing items; '
      + 'new stems in Stems 2 (none of 8 checks fail, 1 warning); '
      + 'new bounce Glass Harbor Mix v3.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs). ' + LOG_SCOPE);
    expect(evidence).toEqual([
      '12:30 PM | saved with missing items | Glass Harbor.als | Serum, Vox Chop.wav | a plugin counts as missing when no installed plugin matches its name',
      '12:05 PM | new stems | Stems 2 | 8 files | none of 8 checks fail, 1 warning | warnings: start (all stems start late)',
      '11:42 AM | new bounce | Glass Harbor Mix v3.wav | -2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs',
    ]);
    // Nothing the events did not carry: no version id, no folder path, no headline rewording.
    expect(JSON.stringify({ summary, evidence })).not.toMatch(/\/Users|v3"|abc123/);
  });

  it('says a clean save after one with missing items had nothing missing, without calling it a problem', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record(missing('p1'));
    log.record({ ...missing('p1', at(12, 45)), missingDependencies: [] });
    const { summary, evidence } = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(summary).toBe('Since 12:30 PM Wavi noticed 2 things in Glass Harbor: saved Glass Harbor.als with nothing missing; '
      + 'saved Glass Harbor.als with 2 missing items. ' + LOG_SCOPE);
    expect(evidence[0]).toBe('12:45 PM | saved with nothing missing | Glass Harbor.als | the save Studio read after one with missing items; '
      + 'a plugin counts as missing when no installed plugin matches its name');
  });

  it('names the samples that fit with the session facts and each match with its provenance', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record(bounce('p1', 'Glass Harbor Mix v3.wav'));
    log.record({ ...samples('p1'), key: { name: 'A minor', provenance: 'inferred' } });
    const { summary, evidence } = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(summary).toBe('Since 11:42 AM Wavi noticed 2 things in Glass Harbor: '
      + '2 samples from your library fit (tempo 92 BPM, observed; key A minor, inferred): Kick Punchy 92 BPM.wav, Shaker Loop 92 BPM.wav; '
      + 'new bounce Glass Harbor Mix v3.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs). ' + LOG_SCOPE);
    expect(evidence[0]).toBe('1:15 PM | samples that fit | tempo 92 BPM, observed; key A minor, inferred | '
      + 'Kick Punchy 92 BPM.wav: tempo 92 matches (inferred: file name); Shaker Loop 92 BPM.wav: tempo 92 matches (inferred: file name) | '
      + 'ranked from your indexed library, nothing downloaded, generated or moved');
  });

  it('names new takes and their problems with Take Review wording, and says it never judges performance', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record(stems('p1'));
    log.record(takes('p1'));
    const { summary, evidence } = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(summary).toBe('Since 12:05 PM Wavi noticed 2 things in Glass Harbor: '
      + 'new Lead Vox takes to check (Clipped: Lead Vox take 5; Too quiet: Lead Vox take 6; Inconsistent level: Lead Vox take 6); '
      + 'new stems in Stems 2 (none of 8 checks fail, 1 warning). ' + LOG_SCOPE);
    expect(evidence[0]).toBe('2:20 PM | new takes | Lead Vox | Clipped: Lead Vox take 5; Too quiet: Lead Vox take 6; Inconsistent level: Lead Vox take 6 | '
      + 'measured as Take Review measures; Wavi measures level, clipping and noise, not performance');
    const single = createInsightLog({ now: () => NOW });
    single.record({ ...takes('p1'), takes: [{ name: 'Lead Vox take 5', problems: ['Clipped'] }] });
    expect(recentInsightsReceipt('Glass Harbor', single.snapshot('p1'), 10, NOW).summary).toContain('new Lead Vox take to check (Clipped: Lead Vox take 5)');
  });

  it('says plainly when nothing was noticed, and that the log covers only this run', () => {
    const log = createInsightLog({ now: () => NOW });
    expect(recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW)).toEqual({
      summary: 'Wavi has not noticed anything new in Glass Harbor since Studio started. The log covers only this run of Studio.', evidence: [] });
    log.reset();
    expect(recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW).summary)
      .toBe('Wavi has not noticed anything new in Glass Harbor since the sign out or account switch at 3:00 PM. The log covers only this run of Studio.');
  });

  it('honours the limit, says how many were left out and dates insights from another day', () => {
    const log = createInsightLog({ now: () => NOW });
    log.record({ ...bounce('p1', 'Old.wav', at(23, 10, 23)), clipRuns: 0, truePeakDbtp: -1.04 });
    log.record(bounce('p1', 'New.wav'));
    const one = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 1, NOW);
    expect(one.summary).toBe('Since 11:42 AM Wavi noticed 1 thing in Glass Harbor: new bounce New.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs). '
      + 'Showing the newest 1 of 2. ' + LOG_SCOPE);
    const both = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(both.summary).toMatch(/^Since Dec 23, 2026, 11:10 PM Wavi noticed 2 things/);
    expect(both.evidence[1]).toBe('Dec 23, 2026, 11:10 PM | new bounce | Old.wav | -2.9 LUFS, true peak -1.0 dBTP, no clipping');
  });

  it('keeps how a bounce measured against the earlier one, by name only, and says it in the receipt', () => {
    const versus = { fileName: '/Users/sam/Music/Glass Harbor/Bounces/Glass Harbor Mix v2.wav', label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' };
    expect(insightFromEvent({ ...bounce('p1', 'Glass Harbor Mix v3.wav'), versus })).toEqual({ kind: 'bounce', projectId: 'p1', measuredAt: at(11, 42),
      fileName: 'Glass Harbor Mix v3.wav', integratedLufs: -2.94, truePeakDbtp: 0.02, clipRuns: 8800,
      versus: { fileName: 'Glass Harbor Mix v2.wav', label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' } });
    // A half-filled comparison is dropped; the bounce itself is still a finding.
    expect(insightFromEvent({ ...bounce('p1', 'a.wav'), versus: { fileName: 'b.wav', label: 'v2' } })).not.toHaveProperty('versus');
    expect(insightFromEvent({ ...bounce('p1', 'a.wav'), versus: 'louder' })).not.toHaveProperty('versus');
    const log = createInsightLog({ now: () => NOW });
    log.record(bounce('p1', 'Glass Harbor Mix v2.wav', at(11, 30)));
    log.record({ ...bounce('p1', 'Glass Harbor Mix v3.wav'), versus });
    const { summary, evidence } = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(summary).toBe('Since 11:30 AM Wavi noticed 2 things in Glass Harbor: '
      + 'new bounce Glass Harbor Mix v3.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs; versus v2: +1.8 LU louder, true peak +0.6 dB); '
      + 'new bounce Glass Harbor Mix v2.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs). ' + LOG_SCOPE);
    expect(evidence).toEqual([
      '11:42 AM | new bounce | Glass Harbor Mix v3.wav | -2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs | versus v2: +1.8 LU louder, true peak +0.6 dB (Glass Harbor Mix v2.wav; measurements, not a judgement)',
      '11:30 AM | new bounce | Glass Harbor Mix v2.wav | -2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs',
    ]);
    expect(JSON.stringify({ summary, evidence })).not.toContain('/Users');
  });

  it('keeps a master\u2019s delivery failures by name only, and says them in the receipt', async () => {
    const delivery = { preset: 'distribution', checks: 9, fails: ['mono (stereo expected)', 'clipping (8800 runs)', 'true peak (+0.0 dBTP, limit -1.0)'] };
    expect(insightFromEvent({ ...bounce('p1', 'Glass Harbor Master.wav'), delivery })).toEqual({ kind: 'bounce', projectId: 'p1', measuredAt: at(11, 42),
      fileName: 'Glass Harbor Master.wav', integratedLufs: -2.94, truePeakDbtp: 0.02, clipRuns: 8800, delivery });
    // A malformed or path-carrying failure list is dropped whole; the bounce is still a finding.
    for (const bad of [{ ...delivery, fails: [] }, { ...delivery, checks: 2 }, { ...delivery, fails: ['C:\\Users\\sam\\x.wav'] }, 'fails']) {
      const entry = insightFromEvent({ ...bounce('p1', 'a.wav'), delivery: bad });
      expect(entry).toMatchObject({ kind: 'bounce' });
      expect(entry).not.toHaveProperty('delivery');
    }
    const log = createInsightLog({ now: () => NOW });
    log.record({ ...bounce('p1', 'Glass Harbor Master.wav'), delivery: { ...delivery, fails: delivery.fails.slice(1) } });
    const { summary, evidence } = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(summary).toBe('Since 11:42 AM Wavi noticed 1 thing in Glass Harbor: new bounce Glass Harbor Master.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs; '
      + 'delivery (distribution): 2 of 9 checks fail: clipping (8800 runs) and true peak (+0.0 dBTP, limit -1.0)). ' + LOG_SCOPE);
    expect(evidence).toEqual(['11:42 AM | new bounce | Glass Harbor Master.wav | -2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs | '
      + 'delivery (distribution): 2 of 9 checks fail: clipping (8800 runs); true peak (+0.0 dBTP, limit -1.0) '
      + '(checked the way Delivery Check does; common delivery guidance, not a specific distributor\'s contract)']);
    log.record({ ...bounce('p1', 'Glass Harbor Master v2.wav', at(11, 50)), delivery });
    expect(recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 1, NOW).summary)
      .toContain('delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (8800 runs) and 1 more)');
  });

  it('runs through the agent executor as a read of the log, never as a recorded action', async () => {
    const log = createInsightLog({ now: () => NOW });
    log.record({ ...bounce('p1', 'Glass Harbor Mix v3.wav'), versus: { fileName: 'Glass Harbor Mix v2.wav', label: 'v2', summary: '+1.8 LU louder, true peak +0.6 dB' } });
    const execute = createAgentCommandExecutor({
      session: () => 'session', now: () => NOW,
      project: id => (id === 'p1' ? { name: 'Glass Harbor', source: '/Users/sam/Music/Glass Harbor/Glass Harbor.als' } : null),
      versions: () => [], files: () => [], package: async () => null,
      insights: projectId => log.snapshot(projectId),
    });
    const result = await execute('recent_insights', { projectId: 'p1', limit: '3' });
    expect(result).toMatchObject({ status: 'verified', receipt: { tool: 'recent_insights', projectId: 'p1',
      summary: expect.stringMatching(/^Since 11:42 AM Wavi noticed 1 thing in Glass Harbor: new bounce Glass Harbor Mix v3\.wav/),
      evidence: ['11:42 AM | new bounce | Glass Harbor Mix v3.wav | -2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs | versus v2: +1.8 LU louder, true peak +0.6 dB (Glass Harbor Mix v2.wav; measurements, not a judgement)'] } });
    expect((result as { receipt: { summary: string } }).receipt.summary).toContain('; versus v2: +1.8 LU louder, true peak +0.6 dB)');
    expect(await execute('recent_insights', { projectId: 'nope' })).toMatchObject({ status: 'not_found' });
    const noLog = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'G', source: '/g.als' }),
      versions: () => [], files: () => [], package: async () => null });
    expect(await noLog('recent_insights', { projectId: 'p1' })).toMatchObject({ status: 'unavailable' });
    const signedOut = createAgentCommandExecutor({ session: () => null, project: () => ({ name: 'G', source: '/g.als' }),
      versions: () => [], files: () => [], package: async () => null, insights: projectId => log.snapshot(projectId) });
    expect(await signedOut('recent_insights', { projectId: 'p1' })).toMatchObject({ status: 'denied' });
  });

  it('keeps a collaborator note insight by display name, version number, moments and short text only, and says it in the receipt', () => {
    expect(insightFromEvent(notes('p1'))).toEqual({ kind: 'notes', projectId: 'p1', measuredAt: at(14, 40), author: 'Maya', versionNumber: 3, count: 3,
      notes: [{ seconds: 72, text: 'vocal too loud in the chorus' }, { seconds: 160, text: 'kick masks the bass' }] });
    // No version id, comment id, email or account id is kept.
    expect(JSON.stringify(insightFromEvent(notes('p1')))).not.toContain('pv-3');
    // A long text is cut again here, whatever the sender did.
    const long = insightFromEvent({ ...notes('p1'), notes: [{ seconds: 1, text: 'x'.repeat(200) }] });
    expect(long && long.kind === 'notes' && Array.from(long.notes[0].text)).toHaveLength(60);
    for (const bad of [{ author: '' }, { versionNumber: 0 }, { count: 0 }, { count: 1 }, { notes: [] }, { notes: [{ seconds: -1, text: 'x' }] }, { measuredAt: 'soon' }]) {
      expect(insightFromEvent({ ...notes('p1'), ...bad })).toBeNull();
    }
    const log = createInsightLog({ now: () => NOW });
    log.record(notes('p1'));
    const receipt = recentInsightsReceipt('Glass Harbor', log.snapshot('p1'), 10, NOW);
    expect(receipt.summary).toBe(`Since 2:40 PM Wavi noticed 1 thing in Glass Harbor: Maya left 3 notes on published v3 (1:12 \u201cvocal too loud in the chorus\u201d, 2:40 \u201ckick masks the bass\u201d and 1 more). ${LOG_SCOPE}`);
    expect(receipt.evidence).toEqual([`2:40 PM | review notes | Maya | published v3 | 1:12 \u201cvocal too loud in the chorus\u201d, 2:40 \u201ckick masks the bass\u201d and 1 more | new since Studio's previous read of the published review notes; text cut at 60 characters`]);
  });
});
