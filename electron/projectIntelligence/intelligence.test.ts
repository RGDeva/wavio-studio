import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProjectManifest, inspectAbletonXml } from '../projectManifest';
import type { ReviewVersion } from '../reviewNotes';
import {
  baselineBefore, collaboratorActivity, collaboratorsFromNotes, crossDawBlockers, missingDependencies, projectSummary,
} from './intelligence';

const NOW = '2026-12-17T12:00:00.000Z';
const alsXml = fs.readFileSync(path.join(__dirname, '../projectManifest/fixtures/glass-harbor-mini.als.xml'), 'utf8');

const glassHarbor = buildProjectManifest({
  dawId: 'ableton', projectName: 'Glass Harbor', inspection: inspectAbletonXml(alsXml),
  indexedFiles: [
    { fileName: 'Harmony_Maya_v2.wav', relativePath: 'Stems/Harmony_Maya_v2.wav', role: 'stem', status: 'synced' },
    { fileName: 'Old Vox Comp.wav', role: 'stem', status: 'missing' },
  ],
  installedPlugins: { bundleNames: ['FabFilter Pro-Q 3', 'Battery 4'], unreadableFolders: [] },
  generatedAt: NOW,
  audioReferenceExists: (storedPath) => !storedPath.includes('Lead Vox'),
});

const notes = (author: string, commentId: string, text: string, timestampSeconds: number, createdAt: string) =>
  ({ commentId, author, text, timestampSeconds, createdAt });
const reviewVersions: ReviewVersion[] = [
  { versionId: 'v3', versionNumber: 3, notes: [
    notes('Maya Chen', 'c3', 'Harmony returned, louder in the bridge', 95, '2026-12-16T18:00:00Z'),
    notes('Jordan', 'c4', 'Kick is masking the bass', 12, '2026-12-16T19:00:00Z'),
  ] },
  { versionId: 'v2', versionNumber: 2, notes: [notes('Maya Chen', 'c1', 'Vocal too dry at the chorus', 61, '2026-12-10T10:00:00Z')] },
];

describe('collaborators', () => {
  it('names collaborators only from published review notes', () => {
    expect(collaboratorsFromNotes(reviewVersions)).toEqual([
      { name: 'Maya Chen', noteCount: 2, versionNumbers: [2, 3] },
      { name: 'Jordan', noteCount: 1, versionNumbers: [3] },
    ]);
  });

  it('answers “What did Maya change?” with her notes, newest first, and says what Wavi cannot see', () => {
    const result = collaboratorActivity('Maya', reviewVersions);
    expect(result).toMatchObject({ status: 'verified', collaborator: 'Maya Chen', evidence: ['c3', 'c1'] });
    if (result.status !== 'verified') return;
    expect(result.summary).toContain('v3 at 1:35: “Harmony returned, louder in the bridge”');
    expect(result.summary).toContain('not edits made inside the session');
  });

  it('refuses to guess between collaborators or invent one', () => {
    const twoMayas: ReviewVersion[] = [{ versionId: 'v1', versionNumber: 1, notes: [
      notes('Maya Chen', 'a', 'x', 1, '2026-12-01T00:00:00Z'), notes('Maya Patel', 'b', 'y', 2, '2026-12-01T00:00:00Z'),
    ] }];
    expect(collaboratorActivity('Maya', twoMayas)).toMatchObject({ status: 'ambiguous' });
    expect(collaboratorActivity('Priya', reviewVersions)).toMatchObject({ status: 'not_found' });
    expect(collaboratorActivity('May', reviewVersions)).toMatchObject({ status: 'not_found' });
    expect(collaboratorActivity('  ', reviewVersions)).toMatchObject({ status: 'not_found' });
  });
});

describe('missing dependencies', () => {
  it('separates inferred missing plugins from observed missing files', () => {
    const result = missingDependencies(glassHarbor);
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(result.summary).toContain('Likely missing plugins: Soothe2 (oeksound). No installed plug-in bundle matches their names.');
    expect(result.summary).toContain('Missing files: Lead Vox 0001.wav and Old Vox Comp.wav.');
    expect(result.evidence).toContain('plugin:Soothe2 (oeksound)');
  });

  it('says plugins could not be checked rather than calling them missing when no inventory was read', () => {
    const noInventory = buildProjectManifest({
      dawId: 'ableton', projectName: 'Glass Harbor', inspection: inspectAbletonXml(alsXml),
      indexedFiles: [], installedPlugins: null, generatedAt: NOW, audioReferenceExists: () => true,
    });
    const result = missingDependencies(noInventory);
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(result.summary).not.toContain('Likely missing plugins');
    expect(result.summary).toContain('Couldn’t check');
  });

  it('is unavailable for a format Wavi cannot read', () => {
    const fl = buildProjectManifest({ dawId: 'fl-studio', projectName: 'Beat', inspection: null, indexedFiles: [], installedPlugins: null, generatedAt: NOW });
    expect(missingDependencies(fl)).toMatchObject({ status: 'unavailable' });
  });
});

describe('cross-DAW blockers', () => {
  it('explains a stem handoff, its losses and what to fix first, without promising conversion', () => {
    const result = crossDawBlockers(glassHarbor, 'fl-studio');
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(result.summary).toContain('Glass Harbor is an Ableton Live project.');
    expect(result.summary).toContain('Another DAW can’t open the Ableton Live file');
    expect(result.summary).toContain('FL Studio: stems, MIDI and tempo only');
    expect(result.summary).toContain('plugin instances and their settings');
    expect(result.summary).toContain('Fix first:');
    expect(result.summary).not.toMatch(/convert(ed|s)? (it|the project) (to|into)/i);
  });

  it('covers every other DAW when none is named, and reports the native case', () => {
    const all = crossDawBlockers(glassHarbor);
    expect(all.status === 'verified' && all.evidence.filter((entry) => entry.endsWith(':stems')).length).toBe(4);
    expect(crossDawBlockers(glassHarbor, 'ableton')).toMatchObject({ status: 'verified', summary: expect.stringContaining('opens natively') });
    expect(crossDawBlockers(glassHarbor, 'cubase')).toMatchObject({ status: 'not_found' });
  });
});

describe('project summary', () => {
  it('summarizes observed facts, collaborators and the last verified action', () => {
    const result = projectSummary({ projectName: 'Glass Harbor', manifest: glassHarbor, reviewVersions,
      recentActions: [{ tool: 'find_stem', summary: 'Found Harmony_Maya_v2.wav in Glass Harbor (indexed stem).', at: NOW }] });
    expect(result.status).toBe('verified');
    if (result.status !== 'verified') return;
    expect(result.summary).toMatch(/^Glass Harbor: Ableton Live, 92 BPM, 4 tracks, 3 third-party plugins, 1 indexed stem\. 3 things missing: Lead Vox 0001\.wav, Soothe2 \(oeksound\) and Old Vox Comp\.wav\./);
    expect(result.summary).toContain('Latest published version: v3.');
    expect(result.summary).toContain('Review notes from Maya Chen (2) and Jordan (1).');
    expect(result.summary).toContain('Last verified action: Found Harmony_Maya_v2.wav');
  });

  it('caps the missing list with a count instead of a dangling ellipsis', () => {
    const crowded = { ...glassHarbor, missingResources: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ kind: 'indexed-file' as const, name, detail: '', certainty: 'observed' as const })) };
    const result = projectSummary({ projectName: 'Glass Harbor', manifest: crowded, reviewVersions: [], recentActions: [] });
    expect(result.status === 'verified' && result.summary).toContain('5 things missing: a, b, c and 2 more.');
  });

  it('says review notes were unavailable instead of claiming there are none', () => {
    const result = projectSummary({ projectName: 'Glass Harbor', manifest: glassHarbor, reviewVersions: null, recentActions: [] });
    expect(result.status === 'verified' && result.summary).toContain('Published review notes weren’t available.');
  });
});

describe('baseline before a cutoff', () => {
  const versions = [
    { id: 'v3', created_at: '2026-12-17T09:00:00Z' },
    { id: 'v2', created_at: '2026-12-15T09:00:00Z' },
    { id: 'v1', created_at: '2026-12-01T09:00:00Z' },
  ];
  it('compares the newest version with the newest one made before the cutoff', () => {
    expect(baselineBefore(versions, new Date('2026-12-16T00:00:00Z'))).toEqual({ baseline: versions[1], latest: versions[0] });
  });
  it('returns nothing when no version predates the cutoff or nothing changed since', () => {
    expect(baselineBefore(versions, new Date('2026-11-01T00:00:00Z'))).toBeNull();
    expect(baselineBefore(versions, new Date('2026-12-18T00:00:00Z'))).toBeNull();
  });
});
