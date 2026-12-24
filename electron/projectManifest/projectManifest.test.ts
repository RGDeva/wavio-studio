import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  DAW_CAPABILITIES, buildManifestFromDisk, buildProjectManifest, capability, inspectAbletonXml,
  inspectReaperText, pluginInstallation, readProjectInspection, scanInstalledPlugins,
} from './index';

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const NOW = '2026-12-17T12:00:00.000Z';

describe('Ableton Live Set inspection', () => {
  const inspection = inspectAbletonXml(fixture('glass-harbor-mini.als.xml'));

  it('reads tempo, tracks, third-party plugins, audio references and MIDI clips', () => {
    expect(inspection.tempoBpm).toBe(92);
    expect(inspection.key).toBeUndefined();
    expect(inspection.tracks.map((track) => [track.name, track.kind])).toEqual([
      ['Lead Vox', 'audio'], ['Harmony (Maya)', 'audio'], ['Drums', 'midi'], ['A-Reverb', 'return'],
    ]);
    expect(inspection.tracks[0].plugins).toEqual([{ name: 'Pro-Q 3', vendor: 'FabFilter', format: 'vst3' }]);
    expect(inspection.tracks[1].plugins).toEqual([{ name: 'Soothe2', vendor: 'oeksound', format: 'au' }]);
    expect(inspection.tracks[2].plugins).toEqual([{ name: 'Battery 4', format: 'vst2' }]);
    // Live's own Reverb and Eq8 are not third-party plugins.
    expect(inspection.tracks[3].plugins).toEqual([]);
    expect(inspection.tracks[0].audioReferences).toEqual([{ storedPath: 'Samples/Recorded/Lead Vox 0001.wav', relative: true }]);
    expect(inspection.tracks[2].midiClipCount).toBe(2);
  });

  it('never reads a device preset tonic as the project key', () => {
    const withPresetTonic = inspectAbletonXml('<Tracks /><Scale><Tonic Value="4" /></Scale>');
    expect(withPresetTonic.key).toBeUndefined();
    const withKey = inspectAbletonXml('<KeySignature><Tonic Value="9" /></KeySignature>');
    expect(withKey.key).toBe('A');
  });
});

describe('REAPER project inspection', () => {
  const inspection = inspectReaperText(fixture('glass-harbor-mini.rpp'));

  it('reads tempo, time signature, tracks, FX and sources by containing track', () => {
    expect(inspection.tempoBpm).toBe(92);
    expect(inspection.timeSignature).toBe('4/4');
    expect(inspection.tracks.map((track) => [track.name, track.kind])).toEqual([['Lead Vox', 'audio'], ['Keys', 'midi']]);
    expect(inspection.tracks[0].plugins).toEqual([
      { name: 'Pro-Q 3', vendor: 'FabFilter', format: 'vst3' },
      { name: 'utility/volume', format: 'native' },
    ]);
    expect(inspection.tracks[1].plugins).toEqual([
      { name: 'Keyscape', vendor: 'Spectrasonics', format: 'vst2' },
      { name: 'ReaEQ', vendor: 'Cockos', format: 'native' },
    ]);
    expect(inspection.tracks[0].audioReferences).toEqual([{ storedPath: 'Media/Lead Vox-001.wav', relative: true }]);
    expect(inspection.tracks[1].midiClipCount).toBe(1);
  });
});

describe('installed plugin inventory', () => {
  it('lists bundle names, ignores non-bundles and reports unreadable folders', async () => {
    const inventory = await scanInstalledPlugins(['/a', '/b', '/missing'], async (folder) => {
      if (folder === '/missing') throw new Error('ENOENT');
      return folder === '/a' ? ['FabFilter Pro-Q 3.vst3', 'readme.txt'] : ['Battery 4.component'];
    });
    expect(inventory).toEqual({ bundleNames: ['Battery 4', 'FabFilter Pro-Q 3'], unreadableFolders: ['/missing'],
      bundleFormats: { 'Battery 4': ['au'], 'FabFilter Pro-Q 3': ['vst3'] } });
  });

  it('matches by name or vendor+name, and is honest when it cannot tell', () => {
    const inventory = { bundleNames: ['FabFilter Pro-Q 3', 'Battery 4'], unreadableFolders: [] };
    expect(pluginInstallation({ name: 'Pro-Q 3', vendor: 'FabFilter', format: 'vst3' }, inventory))
      .toEqual({ state: 'found', matchedBundle: 'FabFilter Pro-Q 3' });
    expect(pluginInstallation({ name: 'Soothe2', format: 'au' }, inventory)).toEqual({ state: 'not-found' });
    expect(pluginInstallation({ name: 'EQ', format: 'vst3' }, { bundleNames: ['Some EQ Suite'], unreadableFolders: [] }))
      .toEqual({ state: 'not-found' });
    expect(pluginInstallation({ name: 'ReaEQ', format: 'native' }, null)).toEqual({ state: 'ships-with-daw' });
    expect(pluginInstallation({ name: 'Soothe2', format: 'au' }, null).state).toBe('unknown');
    expect(pluginInstallation({ name: 'Soothe2', format: 'au' }, { bundleNames: [], unreadableFolders: ['~/Library/Audio/Plug-Ins/VST3'] }).state)
      .toBe('unknown');
  });
});

describe('project manifest', () => {
  const inventory = { bundleNames: ['FabFilter Pro-Q 3', 'Battery 4'], unreadableFolders: [] };
  const indexedFiles = [
    { fileName: 'Harmony_Maya_v2.wav', relativePath: 'Stems/Harmony_Maya_v2.wav', role: 'stem', status: 'synced' },
    { fileName: 'Glass Harbor Mix v3.wav', role: 'mix', status: 'synced' },
    { fileName: 'Old Vox Comp.wav', role: 'stem', status: 'missing' },
  ];
  const manifest = buildProjectManifest({
    dawId: 'ableton', projectName: 'Glass Harbor',
    inspection: inspectAbletonXml(fixture('glass-harbor-mini.als.xml')),
    indexedFiles, installedPlugins: inventory, generatedAt: NOW,
    audioReferenceExists: (storedPath) => !storedPath.includes('Lead Vox'),
  });

  it('labels every field observed, inferred or unavailable', () => {
    expect(manifest.schema).toBe('wavi.project-manifest/1');
    expect(manifest.daw).toEqual({ status: 'observed', value: { id: 'ableton', displayName: 'Ableton Live' }, source: 'Studio index' });
    expect(manifest.tempoBpm).toEqual({ status: 'observed', value: 92, source: 'Live Set' });
    expect(manifest.key.status).toBe('unavailable');
    expect(manifest.tracks.status).toBe('observed');
    if (manifest.tracks.status !== 'observed') return;
    expect(manifest.tracks.value.map((track) => [track.name, track.role.status === 'inferred' ? track.role.value : null])).toEqual([
      ['Lead Vox', 'vocals'], ['Harmony (Maya)', 'harmony'], ['Drums', 'drums'], ['A-Reverb', null],
    ]);
  });

  it('never attributes a track to a collaborator from its name', () => {
    expect(JSON.stringify(manifest)).not.toMatch(/"(author|collaborator|sender)"/);
  });

  it('reports missing plugins as inferred and missing audio as observed', () => {
    expect(manifest.missingResources).toEqual([
      { kind: 'audio-reference', name: 'Lead Vox 0001.wav', detail: 'Used on “Lead Vox”, not found on disk.', certainty: 'observed' },
      { kind: 'plugin', name: 'Soothe2 (oeksound)', detail: 'Used on “Harmony (Maya)”. No installed plug-in bundle matches its name.', certainty: 'inferred' },
      { kind: 'indexed-file', name: 'Old Vox Comp.wav', detail: 'Studio indexed this file, and it is no longer on disk.', certainty: 'observed' },
    ]);
  });

  it('exposes no absolute paths', () => {
    expect(JSON.stringify(manifest)).not.toContain('/Users/');
  });

  it('plans other DAWs as stem handoffs with stated losses, never reconstruction', () => {
    const ableton = manifest.compatibility.find((entry) => entry.targetDawId === 'ableton');
    const fl = manifest.compatibility.find((entry) => entry.targetDawId === 'fl-studio');
    expect(ableton?.tier).toBe('native');
    expect(fl?.tier).toBe('stems');
    expect(fl?.losses).toContain('Plugin instances and their settings');
    expect(manifest.reconstructionLimitations[0]).toMatch(/never rebuilds a session/);
  });

  it('marks proprietary formats unavailable with the reason instead of guessing', () => {
    const flManifest = buildProjectManifest({
      dawId: 'fl-studio', projectName: 'Beat', inspection: null, indexedFiles: [], installedPlugins: null, generatedAt: NOW,
    });
    expect(flManifest.tempoBpm).toEqual({ status: 'unavailable', reason: capability('fl-studio', 'readTempo').limitation });
    expect(flManifest.plugins.status).toBe('unavailable');
    expect(flManifest.missingResources).toEqual([]);
  });
});

describe('capability vocabulary', () => {
  it('claims fixture-tested support only with evidence files that exist', () => {
    for (const [dawId, { capabilities }] of Object.entries(DAW_CAPABILITIES)) {
      for (const [name, entry] of Object.entries(capabilities)) {
        if (entry.verification === 'fixture-tested') {
          expect(entry.evidence.length, `${dawId}.${name}`).toBeGreaterThan(0);
          for (const evidence of entry.evidence) expect(fs.existsSync(path.join(__dirname, '../..', evidence)), evidence).toBe(true);
          expect(entry.nativeCheck, `${dawId}.${name}`).toBeTruthy();
        } else {
          expect(entry.implemented).toBe(false);
          expect(entry.limitation, `${dawId}.${name}`).toBeTruthy();
        }
      }
    }
  });

  it('never claims cross-DAW reconstruction', () => {
    for (const { capabilities } of Object.values(DAW_CAPABILITIES)) expect(capabilities.crossDawReconstruction.implemented).toBe(false);
  });
});

describe('reading from disk', () => {
  it('inspects a gzipped Live Set and checks sample references relative to the project folder', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-manifest-'));
    const setPath = path.join(folder, 'Glass Harbor.als');
    fs.writeFileSync(setPath, gzipSync(fixture('glass-harbor-mini.als.xml')));
    fs.mkdirSync(path.join(folder, 'Samples/Imported'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'Samples/Imported/Harmony_Maya_v2.wav'), 'RIFF');
    const before = fs.readFileSync(setPath);
    const manifest = await buildManifestFromDisk({
      dawId: 'ableton', projectName: 'Glass Harbor', projectFilePath: setPath, indexedFiles: [],
      installedPlugins: null, now: () => new Date(NOW),
    });
    expect(manifest.missingResources.map((resource) => resource.name)).toEqual(['Lead Vox 0001.wav']);
    expect(fs.readFileSync(setPath).equals(before)).toBe(true);
    if (manifest.plugins.status === 'observed') {
      expect(manifest.plugins.value.every((plugin) => plugin.installation.state === 'unknown')).toBe(true);
    }
  });

  it('declines formats it cannot read and missing files with a reason', () => {
    expect(readProjectInspection('/nowhere/Beat.flp', 'fl-studio')).toEqual({ inspection: null, reason: capability('fl-studio', 'readTracks').limitation });
    expect(readProjectInspection('/nowhere/Song.rpp', 'reaper')).toEqual({ inspection: null, reason: 'The project file is not on disk.' });
  });
});
