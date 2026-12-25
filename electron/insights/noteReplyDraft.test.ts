import { describe, expect, it } from 'vitest';
import { createInsightLog } from './insightLog';
import { acknowledgementDraft, draftNoteReply, measuredClause, measuredDraft, newerRenderDraft, NOT_SENT, unreliableCaveats } from './noteReplyDraft';
import type { FollowupFacts, NoteFollowupDeps, PublishedRender } from './noteFollowup';
import { createAgentCommandExecutor } from '../agentCommands';
import type { MixAnalysis } from '../mixCheck/analysis';
import type { MixFileRow } from '../mixCheck/mixCheck';
import type { ReviewVersion } from '../reviewNotes';
import { matchAgentIntent } from '../../src/lib/agentIntent';

const at = (hour: number, minute: number) => new Date(2026, 11, 24, hour, minute).toISOString();
const NOW = new Date(2026, 11, 24, 15, 0).getTime();
const HOME = '/Users/sam/Music/Glass Harbor';
const OLD_SUM = 'a'.repeat(64), NEW_SUM = 'b'.repeat(64);
const NOTE_TEXT = 'vocal too loud in the chorus';

const note = (commentId: string, author: string, timestampSeconds: number, text: string) =>
  ({ commentId, author, text, timestampSeconds, createdAt: at(13, 30), resolved: false });
const NOTES: ReviewVersion[] = [{ versionId: 'pv-3', versionNumber: 3, notes: [] }, { versionId: 'pv-4', versionNumber: 4, notes: [note('c1', 'Maya', 72, NOTE_TEXT)] }];
const PUBLISHED: PublishedRender = { versionNumber: 4, fileName: 'bounce.wav', checksum: OLD_SUM, publishedAt: at(13, 0), filePath: `${HOME}/bounce.wav` };
const FILES: MixFileRow[] = [
  { id: 'bounce', file_name: 'bounce.wav', file_path: `${HOME}/bounce.wav`, modified_at: at(12, 50), project_id: 'p1' },
  { id: 'v5', file_name: 'Glass Harbor Mix v5.wav', file_path: `${HOME}/Bounces/Glass Harbor Mix v5.wav`, modified_at: at(14, 10), project_id: 'p1' },
];
const analysis = (integratedLufs: number | null, truePeakDbtp: number | null, channels = 1): MixAnalysis => ({
  status: 'verified',
  format: { container: 'wav', encoding: 'pcm_int', bitDepth: 16, sampleRate: 44100, channels, frames: 44100 * 90, durationSeconds: 90 },
  loudness: { integratedLufs, momentaryMaxLufs: integratedLufs, shortTermMaxLufs: integratedLufs, loudnessRangeLu: 0 },
  peaks: { samplePeakDbfs: truePeakDbtp, truePeakDbtp, oversampling: 4 },
  clipping: { clippedSamples: 0, clipRuns: 0 }, dcOffset: [0], stereo: null, bands: null, window: { startSeconds: 60, endSeconds: 84 }, notes: [],
});

function deps(overrides: Partial<NoteFollowupDeps> = {}, notes = NOTES): NoteFollowupDeps {
  const log = createInsightLog({ now: () => NOW });
  return {
    notes: async () => ({ status: 'read', versions: notes }),
    published: versionId => (versionId === 'pv-4' ? PUBLISHED : null),
    insights: () => log.snapshot('p1'),
    projectFiles: () => FILES,
    hash: async filePath => (filePath.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM),
    probe: async () => ({ durationSeconds: 90 }),
    measure: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-14.2, -1.1) : analysis(-22.2, -3.2)),
    current: () => true,
    now: () => NOW,
    ...overrides,
  };
}

const FACTS: FollowupFacts = {
  author: 'Maya', versionNumber: 4, noteSeconds: 72, noteText: NOTE_TEXT, window: { startSeconds: 60, endSeconds: 84 },
  publishedFileName: 'bounce.wav', newerFileName: 'Glass Harbor Mix v5.wav', newerFilePath: `${HOME}/Bounces/Glass Harbor Mix v5.wav`, loudnessDeltaLu: -8, truePeakDeltaDb: -2.1, caveats: [],
};

// Words about the music Wavi cannot stand behind. The collaborator's own quoted words are removed first.
const CLAIMS = /\b(?:vocals?|vox|kick|snare|bass|drums?|synths?|guitar|piano|pads?|chorus|verse|fixed|resolved|sits?|better|worse|cleaner|balanced)\b/i;
const unquoted = (text: string) => text.replace(/\u201c[^\u201d]*\u201d/g, '');
const LEAKS = /\/Users\/|[\\/]home[\\/]|[a-f0-9]{12}|sha256/i;

describe('measuredDraft', () => {
  it('states the measured difference by render name and asks in the collaborator\u2019s own words', () => {
    expect(measuredDraft(FACTS)).toBe('Hey Maya, thanks for the note at 1:12 on v4. In Glass Harbor Mix v5, that section (1:00 to 1:24) measures 8.0 LU quieter than v4. '
      + 'Can you give it a listen when I send it over? What do you think about \u201cvocal too loud in the chorus\u201d now?');
  });

  it('greets by first name and falls back to true peak, then to nothing measurable', () => {
    expect(measuredDraft({ ...FACTS, author: 'Maya Chen' })).toMatch(/^Hey Maya, /);
    expect(measuredClause({ ...FACTS, loudnessDeltaLu: 0.2 })).toBe('measures about as loud as v4 (within 0.5 LU)');
    expect(measuredClause({ ...FACTS, loudnessDeltaLu: 1.26 })).toBe('measures 1.3 LU louder than v4');
    expect(measuredClause({ ...FACTS, loudnessDeltaLu: null })).toBe('peaks 2.1 dB lower than v4');
    expect(measuredClause({ ...FACTS, loudnessDeltaLu: null, truePeakDeltaDb: 0.1 })).toBe('peaks about the same as v4 (within 0.5 dB)');
    expect(measuredDraft({ ...FACTS, loudnessDeltaLu: null, truePeakDeltaDb: null })).toBeNull();
  });

  it('never claims an instrument changed or the note is fixed outside the quoted note', () => {
    for (const text of ['kick masks the bass in the verse', 'snare is resolved? vocal sits better', NOTE_TEXT]) {
      for (const delta of [-8, 0.1, 3]) {
        const draft = measuredDraft({ ...FACTS, noteText: text, loudnessDeltaLu: delta })!;
        expect(draft).toContain(`\u201c${text}\u201d`);
        expect(unquoted(draft), draft).not.toMatch(CLAIMS);
      }
      expect(unquoted(acknowledgementDraft({ author: 'Maya', noteSeconds: 72, noteText: text }))).not.toMatch(CLAIMS);
    }
  });

  it('asks a neutral question whatever was measured, never whether it fixed the note', () => {
    // Louder (the wrong way for "too loud"), about the same, quieter, and true peak only.
    const cases: Partial<FollowupFacts>[] = [{ loudnessDeltaLu: 2.3 }, { loudnessDeltaLu: 0.1 }, { loudnessDeltaLu: -1.9 },
      { loudnessDeltaLu: null, truePeakDeltaDb: 1.4 }, { loudnessDeltaLu: null, truePeakDeltaDb: 0.2 }];
    for (const facts of cases) {
      const draft = measuredDraft({ ...FACTS, ...facts })!;
      expect(draft, draft).not.toMatch(/\bfix(?:ed|es)?\b/i);
      expect(draft).toMatch(/ What do you think about \u201cvocal too loud in the chorus\u201d now\?$/);
    }
  });

  it('acknowledges plainly when nothing was compared', () => {
    expect(acknowledgementDraft({ author: 'Maya', noteSeconds: 72, noteText: NOTE_TEXT }))
      .toBe('Thanks Maya, got your note at 1:12 (\u201cvocal too loud in the chorus\u201d). I haven\u2019t compared a newer render against it yet.');
  });
});

describe('draftNoteReply', () => {
  it('drafts from the measured comparison and says it sent nothing', async () => {
    const result = await draftNoteReply(deps(), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    expect('draft' in result && result.draft).toBe('Hey Maya, thanks for the note at 1:12 on v4. In Glass Harbor Mix v5, that section (1:00 to 1:24) measures 8.0 LU quieter than v4. '
      + 'Can you give it a listen when I send it over? What do you think about \u201cvocal too loud in the chorus\u201d now?');
    if (!('draft' in result)) throw new Error('no draft');
    expect(result.summary).toContain(NOT_SENT);
    expect(result.summary).toContain(`\u201c${result.draft}\u201d`);
    expect(result.collaborator).toBe('Maya');
    expect(result.evidence).toContain('measured | Glass Harbor Mix v5.wav against bounce.wav, the file Studio published as v4 | 1:00 to 1:24 | loudness -8.0 LU, true peak -2.1 dB');
    expect(result.evidence.at(-1)).toContain(NOT_SENT);
    expect(JSON.stringify(result)).not.toMatch(LEAKS);
  });

  it('states no number when a caveat makes it unreliable, and keeps the number and caveats in the evidence', async () => {
    const stereo = deps({ measure: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-14.2, -1.1, 1) : analysis(-11, -0.5, 2)),
      probe: async filePath => ({ durationSeconds: filePath.endsWith('bounce.wav') ? 90 : 120 }) });
    const result = await draftNoteReply(stereo, { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    if (!('draft' in result)) throw new Error('no draft');
    expect(result.draft).toBe('Thanks Maya, got your note at 1:12 on v4 (\u201cvocal too loud in the chorus\u201d). I have a newer render, Glass Harbor Mix v5, and I\u2019ll send it over.');
    expect(result.draft).not.toMatch(/LU|dB|\d\.\d|mono|stereo|format|length|differ/i);
    expect(result.summary).toContain('but the renders are mono and stereo and differ in length, so the draft leaves the number out');
    expect(result.summary).toContain(NOT_SENT);
    const caveats = result.evidence.filter(line => line.startsWith('caveat (not in the draft) | '));
    expect(caveats.some(line => /mono .* stereo/.test(line))).toBe(true);
    expect(caveats.some(line => /differ in length/.test(line))).toBe(true);
    expect(result.evidence.find(line => line.startsWith('measured | '))).toContain('loudness +3.2 LU');
    expect(result.evidence).toContain('not in the draft | the measured difference (mono and stereo, lengths differ), so it may be the render and not the mix');
  });

  it('each of mono and stereo and a length difference alone holds the number back; a format change alone does not', async () => {
    const mono = await draftNoteReply(deps({ measure: async filePath => (filePath.endsWith('bounce.wav') ? analysis(-14.2, -1.1, 2) : analysis(-17.3, -3, 1)) }),
      { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    if (!('draft' in mono)) throw new Error('no draft');
    expect(mono.draft).not.toMatch(/LU/);
    expect(mono.summary).toContain('the renders are mono and stereo, so');
    const longer = await draftNoteReply(deps({ probe: async filePath => ({ durationSeconds: filePath.endsWith('bounce.wav') ? 90 : 120 }) }),
      { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    if (!('draft' in longer)) throw new Error('no draft');
    expect(longer.draft).not.toMatch(/LU/);
    expect(longer.summary).toContain('the renders differ in length, so');
    expect(unreliableCaveats(['Format changed from 16-bit 44.1 kHz mono to 24-bit 48 kHz mono.'])).toEqual([]);
    expect(newerRenderDraft(FACTS)).not.toMatch(/\bfix/i);
  });

  it('keeps a format change of sample rate alone in the evidence and the number in the draft', async () => {
    const rate = (sampleRate: number, lufs: number): MixAnalysis => { const a = analysis(lufs, -3); return { ...a, format: { ...a.format, sampleRate } }; };
    const result = await draftNoteReply(deps({ measure: async filePath => (filePath.endsWith('bounce.wav') ? rate(44100, -14.2) : rate(48000, -22.2)) }),
      { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    if (!('draft' in result)) throw new Error('no draft');
    expect(result.draft).toContain('measures 8.0 LU quieter than v4');
    expect(result.summary).toContain('Check the caveats in the evidence before you send it; the draft leaves them out.');
    expect(result.evidence.some(line => line.startsWith('caveat (not in the draft) | Format changed'))).toBe(true);
  });

  it('offers an acknowledgement with note_followup\u2019s reason when it cannot compare', async () => {
    const result = await draftNoteReply(deps({ published: () => null }), { projectName: 'Glass Harbor', author: 'Maya', remote: false });
    if (!('draft' in result)) throw new Error('no draft');
    expect(result.draft).toBe('Thanks Maya, got your note at 1:12 (\u201cvocal too loud in the chorus\u201d). I haven\u2019t compared a newer render against it yet.');
    expect(result.summary).toMatch(/^No measured comparison for Maya\u2019s note, so this is an acknowledgement only: /);
    expect(result.summary).toContain(NOT_SENT);
    expect(result.evidence.find(line => line.startsWith('no comparison | '))).toContain('wasn\u2019t published from this Studio');
    expect(result.draft).not.toMatch(/LU|dB/);
  });

  it('acknowledges when there is no newer render', async () => {
    const result = await draftNoteReply(deps({ projectFiles: () => FILES.slice(0, 1) }), { projectName: 'Glass Harbor', author: 'Maya', remote: true });
    expect(result).toMatchObject({ collaborator: 'Maya' });
    expect('evidence' in result && result.evidence?.find(line => line.startsWith('no comparison | '))).toContain('No mix of Glass Harbor newer than published v4');
  });

  it('returns refusals made before a note is chosen as they are', async () => {
    expect(await draftNoteReply(deps(), { projectName: 'Glass Harbor', author: 'Alex', remote: false })).toMatchObject({ status: 'not_found' });
    const two: ReviewVersion[] = [{ versionId: 'pv-4', versionNumber: 4, notes: [note('a', 'Maya Chen', 1, 'x'), note('b', 'Maya Ortiz', 2, 'y')] }];
    expect(await draftNoteReply(deps({}, two), { projectName: 'Glass Harbor', author: 'Maya', remote: false })).toMatchObject({ status: 'ambiguous' });
    expect(await draftNoteReply(deps({ notes: async () => ({ status: 'failed', reason: 'offline' }) }), { projectName: 'Glass Harbor', author: 'Maya', remote: false }))
      .toMatchObject({ status: 'unavailable' });
    let live = true;
    const changed = deps({ hash: async filePath => { live = false; return filePath.endsWith('bounce.wav') ? OLD_SUM : NEW_SUM; }, current: () => live });
    expect(await draftNoteReply(changed, { projectName: 'Glass Harbor', author: 'Maya', remote: false })).toEqual({ status: 'denied', reason: 'The Studio session changed.' });
  });
});

describe('draft_note_reply through the executor', () => {
  function executor(remote = false) {
    const d = deps();
    const exec = createAgentCommandExecutor({
      session: () => 'session', now: () => NOW,
      project: id => (id === 'p1' ? { name: 'Glass Harbor', source: `${HOME}/Glass Harbor.als` } : null),
      versions: () => [], files: () => [], package: async () => null,
      insights: () => d.insights(),
      reviewVersions: async () => NOTES,
      mixCheck: { projectFiles: () => FILES, libraryFiles: () => [] },
      matchIntent: async text => matchAgentIntent(text),
      noteFollowup: { published: (_projectId, versionId) => d.published(versionId), hash: d.hash, probe: d.probe, measure: d.measure },
    });
    return (args: Record<string, unknown>) => exec('draft_note_reply', args, { remote });
  }

  it('gives the desktop the draft to copy and the phone the draft in the summary only', async () => {
    const desktop = await executor()({ projectId: 'p1', author: 'Maya' });
    expect(desktop).toMatchObject({ status: 'verified', receipt: { tool: 'draft_note_reply', collaborator: 'Maya' } });
    if (desktop.status !== 'verified') throw new Error('not verified');
    expect(desktop.receipt.draft).toMatch(/^Hey Maya, thanks for the note at 1:12 on v4\. .* 8\.0 LU quieter than v4\./);
    expect(desktop.receipt.summary).not.toContain('Play from');
    const phone = await executor(true)({ projectId: 'p1', author: 'Maya' });
    if (phone.status !== 'verified') throw new Error('not verified');
    expect(phone.receipt).not.toHaveProperty('draft');
    expect(phone.receipt.summary).toContain(desktop.receipt.draft!);
    expect(phone.receipt.summary).toContain(NOT_SENT);
    expect(JSON.stringify(phone)).not.toMatch(LEAKS);
    expect(JSON.stringify(desktop)).not.toMatch(LEAKS);
  });

  it('is unavailable without the follow-up dependencies', async () => {
    const exec = createAgentCommandExecutor({ session: () => 'session', project: () => ({ name: 'Glass Harbor', source: 'x' }), versions: () => [], files: () => [], package: async () => null });
    expect(await exec('draft_note_reply', { projectId: 'p1' }, {})).toEqual({ status: 'unavailable', reason: 'Reply drafts are unavailable.' });
  });
});
