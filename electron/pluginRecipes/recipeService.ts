/**
 * Disk side of plugin chain recipes, Electron-free so tests run it against
 * temporary folders.
 *
 * - plan: reads the project file (never writes) and builds the recipe in memory.
 * - write: runs only after the caller consumed an approval token. Rebuilds the
 *   recipe, refuses if it changed since the preview, writes without
 *   overwriting, then reads the file back and compares hashes before anything
 *   is reported.
 * - check: reads a recipe from inside an indexed project folder or the Studio
 *   inbox (or builds one from a track in memory) and resolves it against the
 *   plug-ins installed on this computer. Read-only.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { capability, isKnownDaw, type DawId } from '../projectManifest/capabilities';
import type { InspectedTrack } from '../projectManifest/inspection';
import type { InstalledPluginInventory } from '../projectManifest/pluginInventory';
import { readProjectInspection } from '../projectManifest/readProject';
import {
  MAX_RECIPE_BYTES, RECIPE_FILE_SUFFIX, buildPluginRecipe, describeResolution, recipeFileName, recipeFingerprint,
  resolvePluginRecipe, serializeRecipe, validatePluginRecipe, type PluginRecipe, type RecipeResolution,
} from './recipe';

export type RecipeFailure = { status: 'denied' | 'not_found' | 'unavailable' | 'ambiguous' | 'failed' | 'unsupported'; reason: string };

export interface RecipeProject {
  name: string;
  projectFilePath: string;
  dawId: string | null;
}

export interface RecipePlan {
  recipe: PluginRecipe;
  fileName: string;
  fingerprint: string;
  summary: string;
}

export interface RecipeServiceDeps {
  project: (projectId: string) => RecipeProject | null;
  /** Folder where received recipes are dropped. Null when Studio has none. */
  inboxFolder: string | null;
  installedPlugins: () => Promise<InstalledPluginInventory | null>;
  now?: () => Date;
}

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const RECIPE_DAWS = new Set<DawId>(['ableton', 'reaper']);
const FILLER = new Set(['the', 'my', 'a', 'this', 'track', 'chain', 'plugin', 'plugins', 'fx', 'on', 'channel']);
const SYNONYMS: Record<string, string[]> = {
  vocal: ['vocal', 'vocals', 'vox', 'voc', 'vx', 'voice'],
  drum: ['drum', 'drums', 'kit'],
  bass: ['bass', 'sub', '808'],
  keys: ['keys', 'key', 'piano', 'keyboard'],
  guitar: ['guitar', 'guitars', 'gtr'],
};
const words = (value: string): string[] => value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function synonymsFor(word: string): string[] {
  for (const group of Object.values(SYNONYMS)) if (group.includes(word)) return group;
  return [word];
}

/** Exact name first, then "#3" for a position, then every spoken word matching a word of the track name. */
export function findTrack(tracks: InspectedTrack[], query: string): { track: InspectedTrack } | RecipeFailure {
  const wanted = query.normalize('NFKC').trim().toLowerCase();
  const exact = tracks.filter((track) => track.name.normalize('NFKC').trim().toLowerCase() === wanted);
  if (exact.length === 1) return { track: exact[0] };
  const listed = tracks.map((track) => track.name).join(', ') || 'none';
  if (exact.length > 1) return { status: 'ambiguous', reason: `More than one track is named ${query}. Rename one, or say its position, like “#2”.` };
  const position = /^#(\d{1,3})$/.exec(wanted);
  if (position) {
    const track = tracks[Number(position[1]) - 1];
    return track ? { track } : { status: 'not_found', reason: `There is no track #${position[1]}. Tracks: ${listed}.` };
  }
  const spoken = words(wanted).filter((word) => !FILLER.has(word));
  const matches = spoken.length ? tracks.filter((track) => {
    const name = words(track.name);
    return spoken.every((word) => synonymsFor(word).some((synonym) => name.includes(synonym)));
  }) : [];
  if (matches.length === 1) return { track: matches[0] };
  if (matches.length > 1) return { status: 'ambiguous', reason: `Which track? ${matches.map((track) => track.name).join(', ')}.` };
  return { status: 'not_found', reason: `No track matches “${query}”. Tracks: ${listed}.` };
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' ? false : !relative.startsWith('..') && !path.isAbsolute(relative);
}

function realpathOrNull(target: string): string | null {
  try { return fs.realpathSync(target); } catch { return null; }
}

/**
 * Validates a requested recipe path. Accepts a project-relative path, "inbox/<name>",
 * or an absolute path; whichever form, the real path must sit inside the project
 * folder or the inbox, and symlinks cannot escape either.
 */
export function resolveRecipePath(requested: string, projectFolder: string, inboxFolder: string | null):
  { path: string } | RecipeFailure {
  if (requested.length > 1024 || requested.includes('\0')) return { status: 'denied', reason: 'That recipe path is not allowed.' };
  if (!requested.endsWith(RECIPE_FILE_SUFFIX)) return { status: 'denied', reason: `A recipe file name ends in ${RECIPE_FILE_SUFFIX}.` };
  if (requested.split(/[/\\]/).some((segment) => segment === '..')) return { status: 'denied', reason: 'Recipe paths cannot leave the project folder or the inbox.' };
  const inboxRelative = /^inbox[/:\\]/i.exec(requested);
  if (inboxRelative && !inboxFolder) return { status: 'unavailable', reason: 'Studio has no recipe inbox on this computer.' };
  const candidate = inboxRelative ? path.join(inboxFolder!, requested.slice(inboxRelative[0].length))
    : path.isAbsolute(requested) ? requested : path.join(projectFolder, requested);
  const real = realpathOrNull(candidate);
  if (!real) return { status: 'not_found', reason: `No recipe named ${path.basename(requested)} was found.` };
  const roots = [realpathOrNull(projectFolder), inboxFolder ? realpathOrNull(inboxFolder) : null].filter((root): root is string => !!root);
  if (!roots.some((root) => within(root, real))) return { status: 'denied', reason: 'Recipes are read only from the project folder or the Studio inbox.' };
  return { path: real };
}

export function readRecipeFile(filePath: string): { recipe: PluginRecipe } | RecipeFailure {
  let bytes: Buffer;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { status: 'denied', reason: 'The recipe is not a regular file.' };
    if (stat.size > MAX_RECIPE_BYTES) return { status: 'denied', reason: 'The recipe file is too large to be a Wavi recipe.' };
    bytes = fs.readFileSync(filePath);
    if (bytes.length > MAX_RECIPE_BYTES) return { status: 'denied', reason: 'The recipe file is too large to be a Wavi recipe.' };
  } catch {
    return { status: 'not_found', reason: 'The recipe file could not be read.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { status: 'denied', reason: 'The recipe is not valid JSON.' };
  }
  const validation = validatePluginRecipe(parsed);
  if (!validation.ok) return { status: validation.unsupportedVersion ? 'unsupported' : 'denied', reason: validation.reason };
  return { recipe: validation.recipe };
}

function describePlan(recipe: PluginRecipe, projectName: string, fileName: string): string {
  const slots = recipe.slots.map((slot) => {
    const kind = slot.dawNative ? `${recipe.source.dawDisplayName} built-in, not portable`
      : [slot.vendor.status === 'observed' ? slot.vendor.value : null, slot.format.toUpperCase()].filter(Boolean).join(', ');
    const state = slot.enabled.status === 'observed' && !slot.enabled.value ? ', bypassed' : '';
    return `${slot.position}. ${slot.name} (${kind}${state})`;
  });
  const withParameters = recipe.slots.filter((slot) => slot.parameters.status === 'observed').length;
  return `Write the plugin chain recipe for “${recipe.track.name}” to ${fileName} in ${projectName}’s project folder? `
    + `${recipe.slots.length} slot${recipe.slots.length === 1 ? '' : 's'}: ${slots.join('; ')}. `
    + `Parameter values readable for ${withParameters} of ${recipe.slots.length}. `
    + 'No plugin binaries, presets, license data or file paths are included. Nothing is shared.';
}

export function createRecipeService(deps: RecipeServiceDeps) {
  const now = deps.now ?? (() => new Date());

  function recipeForTrack(projectId: string, trackQuery: string):
    { recipe: PluginRecipe; project: RecipeProject; folder: string } | RecipeFailure {
    const project = deps.project(projectId);
    if (!project) return { status: 'not_found', reason: 'Project not found in this Studio library.' };
    if (!isKnownDaw(project.dawId) || !RECIPE_DAWS.has(project.dawId)) {
      return { status: 'unsupported', reason: `Wavi can read plugin chains only from Ableton Live and REAPER projects. ${capability(project.dawId, 'readPluginInventory').limitation ?? ''}`.trim() };
    }
    const read = readProjectInspection(project.projectFilePath, project.dawId);
    if (!read.inspection) return { status: 'unavailable', reason: read.reason };
    const found = findTrack(read.inspection.tracks, trackQuery);
    if ('status' in found) return found;
    const recipe = buildPluginRecipe({ dawId: project.dawId, projectFormat: read.inspection.format, track: found.track, createdAt: now().toISOString() });
    if (!recipe.slots.length) return { status: 'not_found', reason: `“${found.track.name}” has no plugins or devices in its chain, so there is nothing to export.` };
    return { recipe, project, folder: path.dirname(project.projectFilePath) };
  }

  /** Read-only. Picks a file name that does not exist yet; the write still refuses to overwrite. */
  async function plan(projectId: string, trackQuery: string): Promise<RecipePlan | RecipeFailure> {
    const built = recipeForTrack(projectId, trackQuery);
    if ('status' in built) return built;
    let fileName = '';
    for (let attempt = 1; attempt <= 99; attempt++) {
      const name = recipeFileName(built.recipe.track.name, attempt);
      if (!fs.existsSync(path.join(built.folder, name))) { fileName = name; break; }
    }
    if (!fileName) return { status: 'failed', reason: 'Too many recipes for this track already exist in the project folder.' };
    return { recipe: built.recipe, fileName, fingerprint: recipeFingerprint(built.recipe), summary: describePlan(built.recipe, built.project.name, fileName) };
  }

  async function write(projectId: string, trackQuery: string, expected: { fingerprint: string; fileName: string }):
    Promise<{ filePath: string; sha256: string; summary: string; evidence: string[] } | RecipeFailure> {
    if (path.basename(expected.fileName) !== expected.fileName || !expected.fileName.endsWith(RECIPE_FILE_SUFFIX)) {
      return { status: 'denied', reason: 'The approved file name is not allowed.' };
    }
    const built = recipeForTrack(projectId, trackQuery);
    if ('status' in built) return built;
    if (recipeFingerprint(built.recipe) !== expected.fingerprint) {
      return { status: 'denied', reason: 'The chain changed since the preview. Nothing was written. Request a new preview.' };
    }
    const folder = realpathOrNull(built.folder);
    if (!folder) return { status: 'unavailable', reason: 'The project folder is not on disk.' };
    const filePath = path.join(folder, expected.fileName);
    const bytes = serializeRecipe(built.recipe);
    try {
      await fs.promises.writeFile(filePath, bytes, { flag: 'wx', mode: 0o644 });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? { status: 'failed', reason: `${expected.fileName} appeared since the preview. Nothing was overwritten. Request a new preview.` }
        : { status: 'failed', reason: 'Studio could not write the recipe into the project folder.' };
    }
    // Verify what is on disk, not what we meant to write.
    let readBack: Buffer;
    try {
      readBack = await fs.promises.readFile(filePath);
    } catch {
      return { status: 'failed', reason: `Studio wrote ${expected.fileName} but could not read it back. Check the project folder.` };
    }
    const written = sha256(bytes);
    const onDisk = sha256(readBack);
    const reparsed = readRecipeFile(filePath);
    if (onDisk !== written || 'status' in reparsed) {
      return { status: 'failed', reason: `${expected.fileName} did not verify after writing. It may be incomplete; delete it and try again.` };
    }
    const count = built.recipe.slots.length;
    return {
      filePath, sha256: onDisk,
      summary: `Wrote and verified ${expected.fileName} in ${built.project.name}’s project folder: ${count} slot${count === 1 ? '' : 's'} from “${built.recipe.track.name}” (sha256 ${onDisk.slice(0, 12)}). `
        + 'No plugin binaries, presets or license data are in it. Nothing was shared.',
      evidence: [expected.fileName, `sha256:${onDisk}`],
    };
  }

  async function check(projectId: string, source: { path: string } | { track: string }, targetDaw: string):
    Promise<{ summary: string; evidence: string[]; resolution: RecipeResolution } | RecipeFailure> {
    if (!isKnownDaw(targetDaw)) return { status: 'not_found', reason: 'Unknown DAW. Use ableton, fl-studio, reaper, logic or pro-tools.' };
    let recipe: PluginRecipe;
    let label: string;
    if ('path' in source) {
      const project = deps.project(projectId);
      if (!project) return { status: 'not_found', reason: 'Project not found in this Studio library.' };
      const resolved = resolveRecipePath(source.path, path.dirname(project.projectFilePath), deps.inboxFolder);
      if ('status' in resolved) return resolved;
      const read = readRecipeFile(resolved.path);
      if ('status' in read) return read;
      recipe = read.recipe;
      label = path.basename(resolved.path);
    } else {
      const built = recipeForTrack(projectId, source.track);
      if ('status' in built) return built;
      recipe = built.recipe;
      label = `track:${built.recipe.track.name}`;
    }
    const resolution = resolvePluginRecipe(recipe, await deps.installedPlugins(), targetDaw);
    return {
      summary: `${describeResolution(resolution)} ${resolution.caveats.join(' ')}`,
      evidence: [label, `target:${targetDaw}`, ...resolution.slots.map((slot) => `${slot.position}:${slot.status}`)],
      resolution,
    };
  }

  return { plan, write, check };
}

export type RecipeService = ReturnType<typeof createRecipeService>;
