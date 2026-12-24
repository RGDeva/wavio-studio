import { describe, expect, it } from 'vitest';
import { buildProjectManifest } from '../projectManifest';
import type { InspectedTrack, ProjectInspection } from '../projectManifest/inspection';
import { createAgentCommandExecutor } from '../agentCommands';
import { createStudioActionExecutor } from '../studioActions';
import {
  bpmFromFileName, candidateEvidence, keyFromFileName, keyName, keyRelation, normalizeKey, parseSampleRole,
  proactiveSampleSuggestion, scoutSamples, sessionContextFromManifest, sessionGaps, tempoRelation,
  type LibraryFile, type SessionContext,
} from './sampleScout';

const NOW = '2026-12-24T12:00:00.000Z';
const track = (name: string, kind: InspectedTrack['kind'] = 'audio'): InspectedTrack => ({ name, kind, plugins: [], audioReferences: [], midiClipCount: 0 });

function manifestFor(tracks: InspectedTrack[], fields: Partial<ProjectInspection> = { tempoBpm: 140, key: 'A minor' }) {
  return buildProjectManifest({
    dawId: 'ableton', projectName: 'Night Drive',
    inspection: { format: 'ableton-als', tracks, limitations: [], ...fields },
    indexedFiles: [], installedPlugins: { bundleNames: [], unreadableFolders: [] }, generatedAt: NOW,
  });
}

let nextId = 0;
const file = (file_name: string, extra: Partial<LibraryFile> = {}): LibraryFile => ({
  id: `f${++nextId}`, file_path: `/Samples/${file_name}`, file_name, file_type: 'audio', bpm: null, key_note: null,
  duration: null, role: 'sample', project_id: null, checksum: `sum-${file_name}`, local_status: 'present', ...extra,
});

const observed = <T,>(value: T) => ({ status: 'observed' as const, value, source: 'Live Set' });
const unavailable = { status: 'unavailable' as const, reason: 'The project file could not be read.' };

function context(overrides: Partial<SessionContext> = {}): SessionContext {
  return {
    projectId: 'night-drive', tempoBpm: observed(140), key: observed('A minor'),
    trackRoles: observed({ roles: ['vocals', 'bass', 'synth'], unrecognizedTracks: 0 }),
    inProject: { checksums: [], fileNames: [] }, ...overrides,
  };
}

describe('key normalization', () => {
  it('reads every common spelling of a key', () => {
    for (const spelling of ['A min', 'Am', 'A minor', 'a minor', 'A-', 'amin', '8A']) {
      expect(normalizeKey(spelling), spelling).toEqual({ pitchClass: 9, mode: 'minor' });
    }
    expect(normalizeKey('F#m')).toEqual({ pitchClass: 6, mode: 'minor' });
    expect(normalizeKey('Gb maj')).toEqual({ pitchClass: 6, mode: 'major' });
    expect(normalizeKey('A♭ minor')).toEqual({ pitchClass: 8, mode: 'minor' });
    expect(normalizeKey('Bbmin')).toEqual({ pitchClass: 10, mode: 'minor' });
    expect(normalizeKey('C')).toEqual({ pitchClass: 0, mode: 'major' });
    expect(normalizeKey('CM')).toEqual({ pitchClass: 0, mode: 'major' });
    expect(normalizeKey('8B')).toEqual({ pitchClass: 0, mode: 'major' });
    expect(normalizeKey('H minor')).toBeNull();
    expect(normalizeKey('')).toBeNull();
    expect(keyName({ pitchClass: 1, mode: 'minor' })).toBe('C# minor');
    expect(keyName({ pitchClass: 1, mode: 'major' })).toBe('Db major');
  });

  it('reads a key from a file name only when it carries a mode', () => {
    expect(keyFromFileName('Vox_Chop_Am_140.wav')).toEqual({ pitchClass: 9, mode: 'minor' });
    expect(keyFromFileName('pad c#min 90bpm.wav')).toEqual({ pitchClass: 1, mode: 'minor' });
    expect(keyFromFileName('Keys-Eb_major.aif')).toEqual({ pitchClass: 3, mode: 'major' });
    expect(keyFromFileName('Kick_B.wav')).toBeNull();
    expect(keyFromFileName('ambient_drum_loop.wav')).toBeNull();
    expect(keyFromFileName('Am_to_Cmaj_transition.wav')).toBeNull();
  });

  it('accepts same, relative and neighbouring keys on the circle of fifths', () => {
    const am = normalizeKey('Am')!;
    expect(keyRelation(am, normalizeKey('A minor')!)).toBe('same');
    expect(keyRelation(am, normalizeKey('C major')!)).toBe('relative');
    expect(keyRelation(am, normalizeKey('E minor')!)).toBe('adjacent');
    expect(keyRelation(am, normalizeKey('D minor')!)).toBe('adjacent');
    expect(keyRelation(am, normalizeKey('Bb minor')!)).toBe('clash');
    expect(keyRelation(am, normalizeKey('A major')!)).toBe('clash');
    // Enharmonic spellings are the same key.
    expect(keyRelation(normalizeKey('F#m')!, normalizeKey('Gb minor')!)).toBe('same');
    // Across the B/C wrap of the wheel.
    expect(keyRelation(normalizeKey('F major')!, normalizeKey('C major')!)).toBe('adjacent');
  });
});

describe('tempo', () => {
  it('matches straight, half and double time within a small tolerance', () => {
    expect(tempoRelation(140, 140)).toEqual({ kind: 'match', sampleBpm: 140 });
    expect(tempoRelation(140, 142)).toEqual({ kind: 'match', sampleBpm: 142 });
    expect(tempoRelation(70, 140)).toEqual({ kind: 'half', sampleBpm: 140 });
    expect(tempoRelation(140, 70)).toEqual({ kind: 'double', sampleBpm: 70 });
    expect(tempoRelation(140, 120)).toEqual({ kind: 'clash', sampleBpm: 120 });
  });

  it('reads a tempo from a file name, bare numbers only on loops', () => {
    expect(bpmFromFileName('drums_140bpm.wav', false)).toBe(140);
    expect(bpmFromFileName('drums BPM 92.wav', false)).toBe(92);
    expect(bpmFromFileName('Kick_100.wav', false)).toBeNull();
    expect(bpmFromFileName('perc_loop_128.wav', true)).toBe(128);
    expect(bpmFromFileName('808_loop_01.wav', true)).toBeNull();
  });
});

describe('roles', () => {
  it('parses requested roles and refuses words that are not sample roles', () => {
    expect(parseSampleRole('kick')).toBe('kick');
    expect(parseSampleRole('kicks')).toBe('kick');
    expect(parseSampleRole('vocal chops')).toBe('vocal chop');
    expect(parseSampleRole('hi hats')).toBe('hat');
    expect(parseSampleRole('a one shot')).toBe('one-shot');
    expect(parseSampleRole('808s')).toBe('808');
    expect(parseSampleRole('drum samples')).toBe('drums');
    expect(parseSampleRole('samples')).toBeNull();
    expect(parseSampleRole('plugin')).toBeNull();
    expect(parseSampleRole('kick plugin')).toBeNull();
  });

  it('matches roles from file name tokens and from the role column', () => {
    const library = [
      file('BD_Punchy_01.wav'), file('Snare Tight.wav'), file('hi hat closed.wav'), file('Thing.wav', { role: 'kick' }),
      file('Kickstarter_Theme.wav'),
    ];
    const kicks = scoutSamples(context({ requestedRole: 'kick' }), library);
    expect(kicks.candidates.map(candidate => candidate.fileName)).toEqual(['Thing.wav', 'BD_Punchy_01.wav']);
    expect(kicks.candidates[0].reasons[0]).toMatchObject({ text: 'tagged kick in Studio', provenance: 'observed', source: 'role column' });
    expect(kicks.candidates[1].reasons[0]).toMatchObject({ text: 'named kick', provenance: 'inferred', source: 'file name' });
    expect(scoutSamples(context({ requestedRole: 'hat' }), library).candidates.map(candidate => candidate.fileName)).toEqual(['hi hat closed.wav']);
  });
});

describe('ranking', () => {
  it('ranks by key and tempo fit with transparent reasons and provenance', () => {
    const library = [
      file('Vox Chop Am 140bpm.wav'),
      file('Chop_01.wav', { key_note: 'C major', bpm: 70, duration: 8 }),
      file('Vocal Chop Bbm.wav'),
      file('Vocal_Chop_Em_loop_120.wav'),
      file('Vocal_Chop_Em.wav'),
    ];
    const result = scoutSamples(context({ requestedRole: 'vocal chop' }), library);
    expect(result.candidates.map(candidate => candidate.fileName)).toEqual(['Vox Chop Am 140bpm.wav', 'Chop_01.wav', 'Vocal_Chop_Em.wav']);
    // A clashing key (Bb minor) or tempo (120 against 140) is counted, never suggested as a fit.
    expect(result.clashing).toBe(2);
    // Naming both "vocal" and "chop" outranks a file named only "chop".
    const [named, analysed, neighbour] = result.candidates;
    expect(analysed.reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'relative major (C major)', provenance: 'observed', source: 'Studio audio analysis' }),
      expect.objectContaining({ text: 'tempo 70 matches at double time', provenance: 'observed' }),
    ]));
    expect(named.reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'same key (A minor)', provenance: 'inferred', source: 'file name' }),
      expect.objectContaining({ text: 'tempo 140 matches', provenance: 'inferred', source: 'file name' }),
    ]));
    expect(neighbour.reasons.map(reason => reason.text)).toContain('E minor is a fifth away from A minor');
    expect(candidateEvidence(named)).toBe('/Samples/Vox Chop Am 140bpm.wav | score 80 | named vocal (inferred: file name); named chop (inferred: file name); same key (A minor) (inferred: file name); tempo 140 matches (inferred: file name)');
  });

  it('is stable: equal scores order by name, and input order does not matter', () => {
    const library = [file('kick c.wav'), file('kick a.wav'), file('kick b.wav')];
    const forward = scoutSamples(context({ requestedRole: 'kick' }), library).candidates.map(candidate => candidate.fileName);
    const reversed = scoutSamples(context({ requestedRole: 'kick' }), [...library].reverse()).candidates.map(candidate => candidate.fileName);
    expect(forward).toEqual(['kick a.wav', 'kick b.wav', 'kick c.wav']);
    expect(reversed).toEqual(forward);
  });

  it('caps the list and folds duplicate copies of the same sample', () => {
    const library = Array.from({ length: 12 }, (_, index) => file(`kick ${String(index).padStart(2, '0')}.wav`));
    library.push({ ...library[0], id: 'copy', file_path: '/Other/kick 00.wav' });
    expect(scoutSamples(context({ requestedRole: 'kick' }), library).candidates).toHaveLength(8);
    expect(scoutSamples(context({ requestedRole: 'kick' }), library, 3).candidates).toHaveLength(3);
    expect(scoutSamples(context({ requestedRole: 'kick' }), library, 50).candidates).toHaveLength(12);
  });

  it('says when session tempo or key is unavailable and ranks by role only', () => {
    const library = [file('Kick Am 140bpm.wav'), file('Kick Bbm 90bpm.wav')];
    const result = scoutSamples(context({ requestedRole: 'kick', tempoBpm: unavailable, key: unavailable }), library);
    expect(result.notes).toEqual([
      'Session tempo unavailable: The project file could not be read.',
      'Session key unavailable: The project file could not be read.',
      'Ranked by role only.',
    ]);
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates.every(candidate => candidate.reasons.every(reason => !/key|tempo/.test(reason.text)))).toBe(true);
  });

  it('leaves out files already used in this project, renders and missing files', () => {
    const library = [
      file('Kick Used.wav', { project_id: 'night-drive' }),
      file('Kick Copied.wav', { checksum: 'in-project' }),
      file('Kick Referenced.wav'),
      file('Kick Missing.wav', { local_status: 'missing' }),
      file('Kick Mixdown.wav'),
      file('kick.als'),
      file('Kick Fresh.wav'),
    ];
    const result = scoutSamples(context({ requestedRole: 'kick', inProject: { checksums: ['in-project'], fileNames: ['Kick Referenced.wav'] } }), library);
    expect(result.candidates.map(candidate => candidate.fileName)).toEqual(['Kick Fresh.wav']);
  });

  it('does not penalize a drum one-shot for its key, but does a tonal sample', () => {
    const library = [file('Kick Bbm.wav'), file('808 Bbm.wav')];
    const kick = scoutSamples(context({ requestedRole: 'kick' }), library).candidates[0];
    expect(kick.reasons.map(reason => reason.text)).toEqual(['named kick']);
    const bass = scoutSamples(context({ requestedRole: '808' }), library);
    expect(bass.candidates).toEqual([]);
    expect(bass.clashing).toBe(1);
  });
});

describe('session gaps and proactive suggestion', () => {
  it('reports what the session lacks only from an observed track list', () => {
    const named = sessionContextFromManifest(manifestFor([track('Lead Vox'), track('Sub Bass'), track('Pad', 'midi')]), 'night-drive', []);
    expect(sessionGaps(named)).toEqual([{ family: 'drums', certain: true, text: 'No drum track in the project (judged by track names).' }]);
    const unnamed = sessionContextFromManifest(manifestFor([track('Lead Vox'), track('Audio 3'), track('A-Reverb', 'return')]), 'night-drive', []);
    expect(sessionGaps(unnamed).map(gap => [gap.family, gap.certain])).toEqual([['drums', false], ['bass', false], ['melodic', false]]);
    expect(sessionGaps(unnamed)[0].text).toContain('1 track has a name Wavi can');
    const unreadable = sessionContextFromManifest({ reason: 'FL Studio projects are not read.' }, 'night-drive', []);
    expect(sessionGaps(unreadable)).toEqual([]);
    expect(unreadable.tempoBpm).toEqual({ status: 'unavailable', reason: 'FL Studio projects are not read.' });
  });

  it('suggests at most one thing, only for a clear gap with a strong match', () => {
    const ctx = sessionContextFromManifest(manifestFor([track('Lead Vox'), track('Sub Bass'), track('Pad', 'midi')]), 'night-drive', []);
    const library = [file('Drum Loop Am 140bpm.wav'), file('Kick Plain.wav'), file('Vox Chop Am.wav')];
    expect(proactiveSampleSuggestion(ctx, library)).toEqual({
      text: 'No drums yet. Drum Loop Am 140bpm.wav in your library fits: same key (A minor), tempo 140 matches.',
      command: 'Find drums that fit',
    });
    // A name alone is not a strong match.
    expect(proactiveSampleSuggestion(ctx, [file('Kick Plain.wav')])).toBeNull();
    // No certain gap, no suggestion.
    const full = sessionContextFromManifest(manifestFor([track('Drums'), track('Bass'), track('Vox'), track('Keys')]), 'night-drive', []);
    expect(proactiveSampleSuggestion(full, library)).toBeNull();
    const uncertain = sessionContextFromManifest(manifestFor([track('Lead Vox'), track('Audio 3')]), 'night-drive', []);
    expect(proactiveSampleSuggestion(uncertain, library)).toBeNull();
  });
});

describe('find_samples agent tool', () => {
  const library = [
    file('Kick Am 140bpm.wav'),
    file('Kick Used.wav', { project_id: 'night-drive' }),
    file('Kick Room.wav', { key_note: 'A minor', bpm: 140, duration: 0.6, role: 'sample' }),
  ];
  const setup = (rows: LibraryFile[] = library, manifestOk = true) => createAgentCommandExecutor({
    session: () => 'session', project: id => id === 'night-drive' ? { name: 'Night Drive', source: '/P/Night Drive.als' } : null,
    versions: () => [], files: () => [], package: async () => null,
    manifest: async () => manifestOk ? manifestFor([track('Lead Vox'), track('Sub Bass')]) : { status: 'unavailable', reason: 'FL Studio projects are not read.' },
    sampleLibrary: () => rows,
  });

  it('returns a verified receipt whose evidence lists each candidate with reasons and provenance', async () => {
    const result = await setup()('find_samples', { projectId: 'night-drive', role: 'kick' });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(result.receipt.tool).toBe('find_samples');
    expect(result.receipt.summary).toContain('2 kick samples from your library fit Night Drive (tempo 140 BPM, observed; key A minor, observed)');
    expect(result.receipt.summary).toContain('Nothing was downloaded or generated.');
    expect(result.receipt.evidence).toEqual([
      '/Samples/Kick Am 140bpm.wav | score 80 | named kick (inferred: file name); same key (A minor) (inferred: file name); tempo 140 matches (inferred: file name)',
      // Analysis read the key; a 0.6 second hit is not tempo-matched.
      '/Samples/Kick Room.wav | score 65 | named kick (inferred: file name); same key (A minor) (observed: Studio audio analysis)',
    ]);
  });

  it('names session gaps when no role is asked for, and still runs when the project is unreadable', async () => {
    const open = await setup()('find_samples', { projectId: 'night-drive' });
    expect(open).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('No drum track in the project') } });
    const unreadable = await setup(library, false)('find_samples', { projectId: 'night-drive', role: 'kick', limit: '1' });
    expect(unreadable).toMatchObject({ status: 'verified', receipt: { summary: expect.stringContaining('Ranked by role only.') } });
    if (unreadable.status === 'verified') expect(unreadable.receipt.evidence).toHaveLength(1);
  });

  it('is unavailable with an empty library, not_found with no fit, and refuses unknown roles', async () => {
    expect(await setup([])('find_samples', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable' });
    expect(await setup([library[1]])('find_samples', { projectId: 'night-drive' })).toMatchObject({ status: 'unavailable' });
    expect(await setup()('find_samples', { projectId: 'night-drive', role: 'pad' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('No pad samples') });
    expect(await setup()('find_samples', { projectId: 'night-drive', role: 'plugin' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('does not know the sample role') });
  });

  it('validates arguments at the action boundary', async () => {
    const agentCommand = setup();
    const execute = createStudioActionExecutor({
      navigateToComment: async () => ({ status: 'not_found' }), playLatestMix: async () => ({ status: 'not_found' }),
      runSavedSkill: () => ({ status: 'not_found', reason: 'x' }), agentCommand,
    });
    expect(await execute({ version: 1, tool: 'find_samples', arguments: { projectId: 'night-drive', limit: '0' } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'find_samples', arguments: { projectId: 'night-drive', limit: '100' } })).toMatchObject({ status: 'denied' });
    expect(await execute({ version: 1, tool: 'find_samples', arguments: { projectId: 'night-drive', limit: '3' } })).toMatchObject({ status: 'verified' });
  });
});

describe('summary wording', () => {
  it('uses the singular for one fit and one clash', async () => {
    const { scoutSummary } = await import('./sampleScout');
    const context = { tempoBpm: { status: 'observed', value: 92 }, key: { status: 'unavailable', reason: 'not stored' }, requestedRole: 'kick' } as never;
    const one = { id: '1', filePath: '/l/Kick.wav', fileName: 'Kick.wav', score: 60, role: 'kick', reasons: [] };
    const summary = scoutSummary('Glass Harbor', context, { candidates: [one], clashing: 1, notes: [], gaps: [] } as never);
    expect(summary).toContain('1 kick sample from your library fits Glass Harbor (tempo 92 BPM, observed): Kick.wav.');
    expect(summary).toContain('1 more matches the role but clashes with the session key or tempo.');
  });
});
