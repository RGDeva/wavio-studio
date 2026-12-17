/**
 * wavi.project-manifest/1: one structured record of a project that the
 * assistant, the workflow planner and the companion read instead of guessing.
 *
 * Every field says how Wavi knows it:
 *   observed    read from the project file or Studio's index
 *   inferred    derived by a stated rule (a track named "Vox" is probably vocals)
 *   unavailable Wavi cannot know it, with the reason
 * Nothing is filled with a plausible default.
 *
 * Privacy: file names and project-relative paths only. An absolute path stored
 * in the project is reduced to its file name.
 */
import path from 'node:path';
import { planCrossDawHandoff, type PortableAsset, type FidelityTier } from '../crossDaw';
import { DAW_CAPABILITIES, capability, isKnownDaw, type DawId } from './capabilities';
import type { InspectedPlugin, ProjectInspection, TrackKind } from './inspection';
import { pluginInstallation, type InstalledPluginInventory, type PluginInstallation } from './pluginInventory';

export type ManifestField<T> =
  | { status: 'observed'; value: T; source: string }
  | { status: 'inferred'; value: T; source: string; rule: string }
  | { status: 'unavailable'; reason: string };

export interface IndexedProjectFile {
  fileName: string;
  /** Project-relative, when Studio knows it. */
  relativePath?: string;
  role: string | null;
  /** Studio sync status: synced | pending | missing. */
  status: string | null;
}

export interface ManifestInput {
  dawId: string | null;
  projectName: string;
  /** Null when the format can't be read; `inspectionUnavailableReason` says why. */
  inspection: ProjectInspection | null;
  inspectionUnavailableReason?: string;
  indexedFiles: IndexedProjectFile[];
  /** Whether a stored audio reference exists on disk. Null when it could not be checked. */
  audioReferenceExists?: (storedPath: string, relative: boolean) => boolean | null;
  installedPlugins: InstalledPluginInventory | null;
  generatedAt: string;
}

export interface ManifestTrack {
  name: string;
  kind: TrackKind;
  role: ManifestField<string>;
  pluginNames: string[];
  audioReferenceCount: number;
  midiClipCount: number;
}

export interface ManifestPlugin {
  name: string;
  vendor?: string;
  format: InspectedPlugin['format'];
  tracks: string[];
  installation: PluginInstallation;
}

export interface MissingResource {
  kind: 'audio-reference' | 'plugin' | 'indexed-file';
  name: string;
  detail: string;
  certainty: 'observed' | 'inferred';
}

export interface DawCompatibility {
  targetDawId: DawId;
  targetDisplayName: string;
  tier: FidelityTier;
  summary: string;
  losses: string[];
}

export interface ProjectManifest {
  schema: 'wavi.project-manifest/1';
  generatedAt: string;
  projectName: string;
  daw: ManifestField<{ id: DawId; displayName: string }>;
  tempoBpm: ManifestField<number>;
  key: ManifestField<string>;
  timeSignature: ManifestField<string>;
  tracks: ManifestField<ManifestTrack[]>;
  plugins: ManifestField<ManifestPlugin[]>;
  audioReferences: ManifestField<Array<{ name: string; relativePath?: string; exists: boolean | null; track: string }>>;
  midiClipCount: ManifestField<number>;
  indexedAssets: { stems: string[]; mixes: string[]; midi: string[]; other: string[] };
  missingResources: MissingResource[];
  compatibility: DawCompatibility[];
  reconstructionLimitations: string[];
}

/** Track-name keywords. A name is evidence, not proof, so roles are always "inferred". */
const TRACK_ROLE_RULES: Array<[string, RegExp]> = [
  ['harmony', /\b(harmony|harmonies|bgv|backing ?vox|backing ?vocals?)\b/i],
  ['vocals', /\b(vox|vocals?|lead ?vox|adlibs?|ad-libs?)\b/i],
  ['drums', /\b(drums?|kick|snare|hats?|hi-?hats?|perc(ussion)?|clap|808s?)\b/i],
  ['bass', /\b(bass|sub)\b/i],
  ['keys', /\b(keys|piano|rhodes|organ|epiano)\b/i],
  ['guitar', /\b(gtr|guitars?)\b/i],
  ['synth', /\b(synths?|lead|pad|arp|pluck)\b/i],
  ['fx', /\b(fx|sfx|riser|impact|sweep)\b/i],
];

export function inferTrackRole(trackName: string): ManifestField<string> {
  for (const [role, pattern] of TRACK_ROLE_RULES) {
    if (pattern.test(trackName)) return { status: 'inferred', value: role, source: 'track name', rule: `matches ${pattern.source}` };
  }
  return { status: 'unavailable', reason: 'The track name does not suggest a role.' };
}

function fieldFromInspection<T>(value: T | undefined, inspection: ProjectInspection | null, unavailableReason: string, missingReason: string): ManifestField<T> {
  if (!inspection) return { status: 'unavailable', reason: unavailableReason };
  if (value === undefined) return { status: 'unavailable', reason: missingReason };
  return { status: 'observed', value, source: inspection.format === 'ableton-als' ? 'Live Set' : 'REAPER project' };
}

function displayFileName(storedPath: string): string {
  return path.basename(storedPath.replace(/\\/g, '/'));
}

function indexedRoleBucket(file: IndexedProjectFile): 'stems' | 'mixes' | 'midi' | 'other' {
  const role = (file.role ?? '').toLowerCase();
  if (role === 'stem') return 'stems';
  if (['mix', 'master', 'bounce', 'render'].includes(role)) return 'mixes';
  if (role === 'midi' || /\.midi?$/i.test(file.fileName)) return 'midi';
  return 'other';
}

export function buildProjectManifest(input: ManifestInput): ProjectManifest {
  const { inspection } = input;
  const dawKnown = isKnownDaw(input.dawId);
  const readable = inspection !== null;
  const unreadableReason = input.inspectionUnavailableReason
    ?? capability(input.dawId, 'readTracks').limitation
    ?? 'The project file was not read.';

  const pluginsByKey = new Map<string, ManifestPlugin>();
  const audioReferences: Array<{ name: string; relativePath?: string; exists: boolean | null; track: string }> = [];
  const tracks: ManifestTrack[] = (inspection?.tracks ?? []).map((track) => {
    for (const plugin of track.plugins) {
      const key = `${plugin.format}|${(plugin.vendor ?? '').toLowerCase()}|${plugin.name.toLowerCase()}`;
      const existing = pluginsByKey.get(key);
      if (existing) {
        if (!existing.tracks.includes(track.name)) existing.tracks.push(track.name);
      } else {
        pluginsByKey.set(key, {
          name: plugin.name, ...(plugin.vendor ? { vendor: plugin.vendor } : {}), format: plugin.format,
          tracks: [track.name], installation: pluginInstallation(plugin, input.installedPlugins),
        });
      }
    }
    for (const reference of track.audioReferences) {
      audioReferences.push({
        name: displayFileName(reference.storedPath),
        ...(reference.relative ? { relativePath: reference.storedPath.replace(/\\/g, '/') } : {}),
        exists: input.audioReferenceExists ? input.audioReferenceExists(reference.storedPath, reference.relative) : null,
        track: track.name,
      });
    }
    return {
      name: track.name, kind: track.kind, role: inferTrackRole(track.name),
      pluginNames: track.plugins.map((plugin) => plugin.name),
      audioReferenceCount: track.audioReferences.length, midiClipCount: track.midiClipCount,
    };
  });
  const plugins = [...pluginsByKey.values()];

  const missingResources: MissingResource[] = [];
  for (const reference of audioReferences) {
    if (reference.exists === false) {
      missingResources.push({ kind: 'audio-reference', name: reference.name, detail: `Used on “${reference.track}”, not found on disk.`, certainty: 'observed' });
    }
  }
  for (const plugin of plugins) {
    if (plugin.installation.state === 'not-found') {
      missingResources.push({
        kind: 'plugin', name: plugin.vendor ? `${plugin.name} (${plugin.vendor})` : plugin.name,
        detail: `Used on ${plugin.tracks.map((track) => `“${track}”`).join(', ')}. No installed plug-in bundle matches its name.`,
        certainty: 'inferred',
      });
    }
  }
  for (const file of input.indexedFiles) {
    if (file.status === 'missing') {
      missingResources.push({ kind: 'indexed-file', name: file.fileName, detail: 'Studio indexed this file, and it is no longer on disk.', certainty: 'observed' });
    }
  }

  const indexedAssets = { stems: [] as string[], mixes: [] as string[], midi: [] as string[], other: [] as string[] };
  const portableAssets: PortableAsset[] = [];
  for (const file of input.indexedFiles) {
    if (file.status === 'missing') continue;
    indexedAssets[indexedRoleBucket(file)].push(file.fileName);
    const relativePath = file.relativePath ?? file.fileName;
    const role = (file.role ?? '').toLowerCase();
    portableAssets.push({ relativePath, role: role === 'stem' ? 'stem' : role === 'midi' ? 'midi' : /\.(wav|aiff?|flac|mp3)$/i.test(file.fileName) ? 'audio' : role || 'other' });
  }
  if (dawKnown) portableAssets.push({ relativePath: `${input.projectName} (project file)`, role: 'project' });

  const tempo = inspection?.tempoBpm;
  const compatibility: DawCompatibility[] = (Object.keys(DAW_CAPABILITIES) as DawId[]).map((targetDawId) => {
    const plan = planCrossDawHandoff({ sourceDawId: dawKnown ? input.dawId : null, targetDawId, assets: portableAssets, bpm: tempo ?? null });
    return { targetDawId, targetDisplayName: DAW_CAPABILITIES[targetDawId].displayName, tier: plan.tier, summary: plan.summary, losses: plan.losses };
  });

  const reconstructionLimitations = [
    capability(input.dawId, 'crossDawReconstruction').limitation ?? '',
    ...(inspection?.limitations ?? []),
    ...(readable ? [] : [unreadableReason]),
  ].filter(Boolean);

  return {
    schema: 'wavi.project-manifest/1',
    generatedAt: input.generatedAt,
    projectName: input.projectName,
    daw: dawKnown
      ? { status: 'observed', value: { id: input.dawId as DawId, displayName: DAW_CAPABILITIES[input.dawId as DawId].displayName }, source: 'Studio index' }
      : { status: 'unavailable', reason: 'Studio did not identify this project’s DAW.' },
    tempoBpm: fieldFromInspection(tempo, inspection, unreadableReason, 'The project file stores no tempo Wavi can read.'),
    key: fieldFromInspection(inspection?.key, inspection, unreadableReason,
      capability(input.dawId, 'readKey').limitation ?? 'The project file stores no key.'),
    timeSignature: fieldFromInspection(inspection?.timeSignature, inspection, unreadableReason, 'Time signature is not read for this format.'),
    tracks: readable ? { status: 'observed', value: tracks, source: inspection.format === 'ableton-als' ? 'Live Set' : 'REAPER project' }
      : { status: 'unavailable', reason: unreadableReason },
    plugins: readable ? { status: 'observed', value: plugins, source: inspection.format === 'ableton-als' ? 'Live Set' : 'REAPER project' }
      : { status: 'unavailable', reason: unreadableReason },
    audioReferences: readable ? { status: 'observed', value: audioReferences, source: inspection.format === 'ableton-als' ? 'Live Set' : 'REAPER project' }
      : { status: 'unavailable', reason: unreadableReason },
    midiClipCount: readable ? { status: 'observed', value: tracks.reduce((sum, track) => sum + track.midiClipCount, 0), source: inspection.format === 'ableton-als' ? 'Live Set' : 'REAPER project' }
      : { status: 'unavailable', reason: unreadableReason },
    indexedAssets,
    missingResources,
    compatibility,
    reconstructionLimitations,
  };
}
