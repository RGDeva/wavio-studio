/**
 * wavi.plugin-recipe/1: a portable description of one track's plugin chain.
 *
 * Plugin binaries are licensed per user and their saved state is a proprietary
 * blob, so neither can be shared. What can be shared honestly is the recipe:
 * which plugins, in which order, from which vendor and format, whether each
 * slot was on, and the parameter values the project file actually exposes.
 * A collaborator in another DAW uses it to rebuild the chain by hand, see what
 * they already own and get clearly labeled stock substitutes for the rest.
 *
 * Every field carries how Wavi knows it (observed or unavailable with a
 * reason). Nothing is guessed, and a recipe never contains binary state,
 * license data or file paths.
 *
 * Pure: no I/O. The disk side lives in recipeService.ts.
 */
import { createHash } from 'node:crypto';
import { DAW_CAPABILITIES, isKnownDaw, type DawId } from '../projectManifest/capabilities';
import type { InspectedDevice, InspectedTrack, ProjectInspection, TrackKind } from '../projectManifest/inspection';
import { pluginInstallation, type InstalledPluginFormat, type InstalledPluginInventory } from '../projectManifest/pluginInventory';

export const PLUGIN_RECIPE_SCHEMA = 'wavi.plugin-recipe/1';
export const RECIPE_FILE_SUFFIX = '.wavi-recipe.json';
/** Recipes are small text files; anything larger is not one of ours. */
export const MAX_RECIPE_BYTES = 256 * 1024;
const MAX_SLOTS = 64;
const MAX_PARAMETERS = 128;
const MAX_TEXT = 200;

export type RecipeCategory = 'eq' | 'compressor' | 'limiter' | 'reverb' | 'delay' | 'saturation' | 'de-esser';
export type RecipeSlotFormat = InspectedDevice['format'];
export type RecipeField<T> = { status: 'observed'; value: T } | { status: 'unavailable'; reason: string };

export interface RecipeSlot {
  /** 1-based position in the chain, in signal order. */
  position: number;
  name: string;
  vendor: RecipeField<string>;
  format: RecipeSlotFormat;
  /** Built into the source DAW, so it cannot be installed anywhere else. */
  dawNative: boolean;
  /** The source DAW's identifier for a built-in device, when stored. */
  nativeId?: string;
  insideRack: boolean;
  enabled: RecipeField<boolean>;
  category: { status: 'inferred'; value: RecipeCategory; rule: string } | { status: 'unavailable'; reason: string };
  parameters:
    | { status: 'observed'; unit: 'host-normalized'; values: Array<{ name: string; value: number }> }
    | { status: 'unavailable'; reason: string };
}

export interface PluginRecipe {
  schema: typeof PLUGIN_RECIPE_SCHEMA;
  createdAt: string;
  source: { dawId: DawId; dawDisplayName: string; projectFormat: ProjectInspection['format'] };
  track: { name: string; kind: TrackKind };
  slots: RecipeSlot[];
  /** Fixed statement of what a recipe never carries, so a reader of the file knows too. */
  neverIncluded: string[];
  limitations: string[];
}

export const NEVER_INCLUDED = [
  'Plugin binaries or installers',
  'Saved plugin state, presets or binary chunks',
  'License keys, serials or account data',
  'File paths or audio',
];

const TRACK_KINDS: readonly TrackKind[] = ['audio', 'midi', 'return', 'group', 'master', 'unknown'];
const SLOT_FORMATS: readonly RecipeSlotFormat[] = ['vst2', 'vst3', 'au', 'clap', 'js', 'native', 'unknown'];
const CATEGORIES: readonly RecipeCategory[] = ['eq', 'compressor', 'limiter', 'reverb', 'delay', 'saturation', 'de-esser'];
const PROJECT_FORMATS: readonly ProjectInspection['format'][] = ['ableton-als', 'reaper-rpp'];

// ── Categories: a small curated map, never a guess from vague words ─────────

const LIVE_DEVICE_CATEGORIES: Readonly<Record<string, RecipeCategory>> = {
  Eq8: 'eq', FilterEQ3: 'eq', ChannelEq: 'eq',
  Compressor2: 'compressor', GlueCompressor: 'compressor', MultibandDynamics: 'compressor',
  Limiter: 'limiter',
  Reverb: 'reverb', HybridReverb: 'reverb',
  Delay: 'delay', Echo: 'delay', PingPongDelay: 'delay', FilterDelay: 'delay',
  Saturator: 'saturation', Overdrive: 'saturation', Pedal: 'saturation', Roar: 'saturation', Vinyl: 'saturation',
};

/** Checked in order: de-essers and limiters before compressors, since their names overlap. */
const NAME_CATEGORIES: ReadonlyArray<[RecipeCategory, RegExp]> = [
  ['de-esser', /de-?ess|\bpro-?ds\b|sibilan/i],
  ['limiter', /\bpro-?l\b|limit|maximi[sz]er|\bmaxim\b/i],
  ['compressor', /\bpro-?c\b|compress|reacomp|reaxcomp|\bcomp\b|1176|\bla-?2a\b|\bcla-?(?:76|2a)\b/i],
  ['eq', /\bpro-?q\b|\beq\b|reaeq|equali[sz]|pultec/i],
  ['reverb', /\bpro-?r\b|verb|\bplate\b/i],
  ['delay', /delay|echo|timeless/i],
  ['saturation', /saturat|\bsaturn\b|decapitator|overdrive|distort|soft ?clip/i],
];

export function slotCategory(slot: { name: string; nativeId?: string; dawNative: boolean }, sourceDaw: DawId): RecipeSlot['category'] {
  if (slot.dawNative && sourceDaw === 'ableton' && slot.nativeId) {
    const category = LIVE_DEVICE_CATEGORIES[slot.nativeId];
    return category
      ? { status: 'inferred', value: category, rule: `Live device ${slot.nativeId} is ${/^[aeiou]/i.test(category) ? 'an' : 'a'} ${category}.` }
      : { status: 'unavailable', reason: `Wavi's curated category map has no entry for Live's ${slot.name}.` };
  }
  for (const [category, pattern] of NAME_CATEGORIES) {
    if (pattern.test(slot.name)) return { status: 'inferred', value: category, rule: `The name matches Wavi's curated ${category} list.` };
  }
  return { status: 'unavailable', reason: `Wavi's curated category map has no entry for ${slot.name}.` };
}

// ── Building a recipe from an inspected track ───────────────────────────────

function parameterReason(device: InspectedDevice, sourceDaw: DawId): string {
  if (sourceDaw === 'reaper') {
    return device.dawNative && device.format === 'native' && !device.vendor
      ? 'REAPER stores JSFX slider values without names; Wavi does not copy them.'
      : 'REAPER stores this plugin’s settings as an opaque binary chunk; Wavi does not decode or copy it.';
  }
  return device.dawNative
    ? 'Wavi does not read Live device parameters yet.'
    : 'Live stored no configured parameters for this plugin. Its full state is a proprietary binary chunk that Wavi does not copy.';
}

function slotFromDevice(device: InspectedDevice, position: number, sourceDaw: DawId): RecipeSlot {
  const dawName = DAW_CAPABILITIES[sourceDaw].displayName;
  return {
    position,
    name: device.name,
    vendor: device.vendor ? { status: 'observed', value: device.vendor }
      : { status: 'unavailable', reason: device.dawNative ? `Built into ${dawName}; the project stores no vendor.` : 'The project does not store a vendor for this plugin.' },
    format: device.format,
    dawNative: device.dawNative,
    ...(device.nativeId ? { nativeId: device.nativeId } : {}),
    insideRack: device.insideRack === true,
    enabled: device.enabled === undefined
      ? { status: 'unavailable', reason: 'The project does not record whether this slot is on.' }
      : { status: 'observed', value: device.enabled },
    category: slotCategory(device, sourceDaw),
    parameters: device.parameters?.length
      ? { status: 'observed', unit: 'host-normalized', values: device.parameters.slice(0, MAX_PARAMETERS).map(({ name, value }) => ({ name, value })) }
      : { status: 'unavailable', reason: parameterReason(device, sourceDaw) },
  };
}

export function buildPluginRecipe(options: {
  dawId: DawId;
  projectFormat: ProjectInspection['format'];
  track: InspectedTrack;
  createdAt: string;
}): PluginRecipe {
  const { dawId, track } = options;
  // Older inspections only list third-party plugins; that is still an honest, shorter chain.
  const devices: InspectedDevice[] = track.devices
    ?? track.plugins.map((plugin) => ({ ...plugin, dawNative: plugin.format === 'native' }));
  const limitations: string[] = [];
  if (!track.devices) limitations.push('Only third-party plugins were read for this track; built-in devices and their order may be missing.');
  if (devices.length > MAX_SLOTS) limitations.push(`The chain has ${devices.length} slots; only the first ${MAX_SLOTS} are included.`);
  if (devices.some((device) => device.insideRack)) limitations.push('Devices inside racks are listed in order, but rack routing and macros are not.');
  limitations.push('Automation, sidechain routing and plugin presets are not included.');
  return {
    schema: PLUGIN_RECIPE_SCHEMA,
    createdAt: options.createdAt,
    source: { dawId, dawDisplayName: DAW_CAPABILITIES[dawId].displayName, projectFormat: options.projectFormat },
    track: { name: track.name, kind: track.kind },
    slots: devices.slice(0, MAX_SLOTS).map((device, index) => slotFromDevice(device, index + 1, dawId)),
    neverIncluded: [...NEVER_INCLUDED],
    limitations,
  };
}

export function serializeRecipe(recipe: PluginRecipe): string {
  return JSON.stringify(recipe, null, 2) + '\n';
}

/** Identity of a recipe's content, ignoring when it was made, so a preview can be checked against the write. */
export function recipeFingerprint(recipe: PluginRecipe): string {
  return createHash('sha256').update(JSON.stringify({ ...recipe, createdAt: '' })).digest('hex');
}

export function recipeFileName(trackName: string, attempt = 1): string {
  const base = trackName.normalize('NFKC').replace(/[^\p{L}\p{N} _()-]+/gu, '-').replace(/\s+/g, ' ')
    .replace(/^[\s.-]+|[\s.-]+$/g, '').slice(0, 80) || 'Track';
  return `${base}${attempt > 1 ? ` ${attempt}` : ''}${RECIPE_FILE_SUFFIX}`;
}

// ── Strict validation of a received recipe ──────────────────────────────────

export type RecipeValidation =
  | { ok: true; recipe: PluginRecipe }
  | { ok: false; unsupportedVersion: boolean; reason: string };

type Check = (value: unknown, where: string) => string | null;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const PATH_LIKE = /^(?:\/|~[/\\]|[A-Za-z]:[\\/]|\\\\)/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const text = (max = MAX_TEXT): Check => (value, where) =>
  typeof value !== 'string' || value.length === 0 || value.length > max ? `${where} must be text of 1 to ${max} characters.`
    : CONTROL.test(value) ? `${where} contains control characters.`
      : PATH_LIKE.test(value) ? `${where} looks like a file path; recipes never contain paths.` : null;

const oneOf = <T>(options: readonly T[]): Check => (value, where) =>
  options.includes(value as T) ? null : `${where} has an unknown value.`;

const bool: Check = (value, where) => (typeof value === 'boolean' ? null : `${where} must be true or false.`);

function shape(fields: Record<string, Check>, optional: Record<string, Check> = {}): Check {
  return (value, where) => {
    if (!isObject(value)) return `${where} must be an object.`;
    for (const key of Object.keys(value)) {
      if (!Object.prototype.hasOwnProperty.call(fields, key) && !Object.prototype.hasOwnProperty.call(optional, key)) {
        return `${where} has an unexpected field "${key.slice(0, 40)}".`;
      }
    }
    for (const [key, check] of Object.entries(fields)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) return `${where}.${key} is missing.`;
      const problem = check(value[key], `${where}.${key}`);
      if (problem) return problem;
    }
    for (const [key, check] of Object.entries(optional)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const problem = check(value[key], `${where}.${key}`);
      if (problem) return problem;
    }
    return null;
  };
}

/** A tagged union: the `status` field picks which shape must match. */
function tagged(variants: Record<string, Check>): Check {
  return (value, where) => {
    if (!isObject(value) || typeof value.status !== 'string' || !Object.prototype.hasOwnProperty.call(variants, value.status)) {
      return `${where}.status has an unknown value.`;
    }
    return variants[value.status](value, where);
  };
}

const unavailable = shape({ status: oneOf(['unavailable']), reason: text(300) });
const field = (value: Check) => tagged({ observed: shape({ status: oneOf(['observed']), value }), unavailable });

const parameterValue: Check = (value, where) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? null : `${where} must be a host-normalized number from 0 to 1.`;

const list = (item: Check, max: number): Check => (value, where) => {
  if (!Array.isArray(value)) return `${where} must be a list.`;
  if (value.length > max) return `${where} has more than ${max} entries.`;
  for (let index = 0; index < value.length; index++) {
    const problem = item(value[index], `${where}[${index}]`);
    if (problem) return problem;
  }
  return null;
};

const slotCheck = shape({
  position: (value, where) => (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_SLOTS ? null : `${where} must be a slot number.`),
  name: text(),
  vendor: field(text()),
  format: oneOf(SLOT_FORMATS),
  dawNative: bool,
  insideRack: bool,
  enabled: field(bool),
  category: tagged({
    inferred: shape({ status: oneOf(['inferred']), value: oneOf(CATEGORIES), rule: text(300) }),
    unavailable,
  }),
  parameters: tagged({
    observed: shape({ status: oneOf(['observed']), unit: oneOf(['host-normalized']),
      values: list(shape({ name: text(120), value: parameterValue }), MAX_PARAMETERS) }),
    unavailable,
  }),
}, { nativeId: text(64) });

const recipeCheck = shape({
  schema: oneOf([PLUGIN_RECIPE_SCHEMA]),
  createdAt: (value, where) => (typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? null : `${where} must be a timestamp.`),
  source: shape({
    dawId: (value, where) => (isKnownDaw(value as string) ? null : `${where} is not a DAW Wavi knows.`),
    dawDisplayName: text(40),
    projectFormat: oneOf(PROJECT_FORMATS),
  }),
  track: shape({ name: text(), kind: oneOf(TRACK_KINDS) }),
  slots: list(slotCheck, MAX_SLOTS),
  neverIncluded: list(text(), 10),
  limitations: list(text(300), 20),
});

export function validatePluginRecipe(value: unknown): RecipeValidation {
  if (isObject(value) && typeof value.schema === 'string' && value.schema !== PLUGIN_RECIPE_SCHEMA) {
    const newer = /^wavi\.plugin-recipe\/\d{1,4}$/.test(value.schema);
    return { ok: false, unsupportedVersion: newer,
      reason: newer ? `This recipe uses ${value.schema}, which this version of Wavi Studio does not understand. Update Studio, or ask for a ${PLUGIN_RECIPE_SCHEMA} recipe.`
        : 'This file is not a Wavi plugin recipe.' };
  }
  const problem = recipeCheck(value, 'recipe');
  if (problem) return { ok: false, unsupportedVersion: false, reason: `The recipe is not valid: ${problem}` };
  const recipe = value as unknown as PluginRecipe;
  const outOfOrder = recipe.slots.findIndex((slot, index) => slot.position !== index + 1);
  if (outOfOrder >= 0) return { ok: false, unsupportedVersion: false, reason: `The recipe is not valid: slot ${outOfOrder + 1} is out of order.` };
  return { ok: true, recipe };
}

// ── Resolving a recipe on the recipient's computer ──────────────────────────

export type SlotStatus = 'installed' | 'installed_other_format' | 'missing' | 'daw_native_not_portable' | 'unknown';

export const SUBSTITUTE_LABEL = 'Substitute, not identical; settings will not transfer.';

export type SlotSubstitute =
  | { kind: 'suggested'; category: RecipeCategory; label: typeof SUBSTITUTE_LABEL; options: string[]; note?: string }
  | { kind: 'none'; reason: string };

export interface SlotResolution {
  position: number;
  name: string;
  vendor?: string;
  format: RecipeSlotFormat;
  status: SlotStatus;
  detail: string;
  /** The installed bundle Wavi matched by name. A name match is an inference. */
  match?: { bundle: string; formats: InstalledPluginFormat[]; certainty: 'inferred' };
  substitute: SlotSubstitute | null;
  /** What the recipe says about settings for this slot. */
  settings: string;
}

export interface RecipeResolution {
  targetDawId: DawId;
  targetDisplayName: string;
  sourceDisplayName: string;
  trackName: string;
  slots: SlotResolution[];
  counts: Record<SlotStatus, number>;
  caveats: string[];
}

/** Plugin formats each DAW loads. Pro Tools loads AAX only, which Wavi does not scan. */
export const DAW_PLUGIN_FORMATS: Readonly<Record<DawId, readonly InstalledPluginFormat[]>> = {
  ableton: ['vst2', 'vst3', 'au'],
  'fl-studio': ['vst2', 'vst3', 'clap'],
  reaper: ['vst2', 'vst3', 'au', 'clap'],
  logic: ['au'],
  'pro-tools': [],
};

type StockEntry = { options: string[]; note?: string };

/**
 * Stock plugins that ship with each DAW, per category. Names are as Wavi knows
 * them for current versions; a DAW edition or version may differ.
 */
export const STOCK_SUBSTITUTES: Readonly<Record<DawId, Partial<Record<RecipeCategory, StockEntry>>>> = {
  ableton: {
    eq: { options: ['EQ Eight'] },
    compressor: { options: ['Compressor', 'Glue Compressor'] },
    limiter: { options: ['Limiter'] },
    reverb: { options: ['Reverb'] },
    delay: { options: ['Delay', 'Echo'] },
    saturation: { options: ['Saturator'] },
    'de-esser': { options: ['Multiband Dynamics'], note: 'Live has no dedicated de-esser; set one high band to compress sibilance.' },
  },
  'fl-studio': {
    eq: { options: ['Fruity Parametric EQ 2'] },
    compressor: { options: ['Fruity Limiter (COMP mode)', 'Fruity Compressor'] },
    limiter: { options: ['Fruity Limiter'] },
    reverb: { options: ['Fruity Reeverb 2'] },
    delay: { options: ['Fruity Delay 3'] },
    saturation: { options: ['Fruity Blood Overdrive', 'Fruity Soft Clipper'] },
    'de-esser': { options: ['Maximus'], note: 'FL Studio has no dedicated de-esser; use a high Maximus band.' },
  },
  reaper: {
    eq: { options: ['ReaEQ'] },
    compressor: { options: ['ReaComp'] },
    limiter: { options: ['ReaLimit'] },
    reverb: { options: ['ReaVerbate'] },
    delay: { options: ['ReaDelay'] },
    saturation: { options: ['JS: Saturation'] },
    'de-esser': { options: ['ReaXcomp'], note: 'Use one high band of ReaXcomp as a de-esser.' },
  },
  logic: {
    eq: { options: ['Channel EQ'] },
    compressor: { options: ['Compressor'] },
    limiter: { options: ['Adaptive Limiter', 'Limiter'] },
    reverb: { options: ['ChromaVerb'] },
    delay: { options: ['Stereo Delay'] },
    saturation: { options: ['Overdrive'] },
    'de-esser': { options: ['DeEsser 2'] },
  },
  'pro-tools': {
    eq: { options: ['EQ3 7-Band'] },
    compressor: { options: ['Dyn3 Compressor/Limiter'] },
    limiter: { options: ['Maxim'] },
    reverb: { options: ['D-Verb'] },
    delay: { options: ['Mod Delay III'] },
    saturation: { options: ['Lo-Fi'] },
    'de-esser': { options: ['Dyn3 De-Esser'] },
  },
};

const FORMAT_LABELS: Record<RecipeSlotFormat, string> = { vst2: 'VST2', vst3: 'VST3', au: 'AU', clap: 'CLAP', js: 'JSFX', native: 'built-in', unknown: 'unknown format' };
const formatList = (formats: readonly InstalledPluginFormat[]) => formats.map((format) => FORMAT_LABELS[format]).join(', ');

function substituteFor(slot: RecipeSlot, sourceDaw: DawId, targetDaw: DawId): SlotSubstitute {
  // Re-derived from the name with this Studio's map rather than trusting the file's label.
  const category = slotCategory(slot, sourceDaw);
  const targetName = DAW_CAPABILITIES[targetDaw].displayName;
  if (category.status !== 'inferred') {
    return { kind: 'none', reason: `No substitute: ${slot.name} is not in Wavi's curated category map, so Wavi will not guess one.` };
  }
  const stock = STOCK_SUBSTITUTES[targetDaw][category.value];
  if (!stock) return { kind: 'none', reason: `Wavi knows no stock ${category.value} in ${targetName}.` };
  return { kind: 'suggested', category: category.value, label: SUBSTITUTE_LABEL, options: [...stock.options], ...(stock.note ? { note: stock.note } : {}) };
}

function settingsNote(slot: RecipeSlot, exact: boolean): string {
  if (slot.parameters.status === 'unavailable') return `Settings unavailable: ${slot.parameters.reason}`;
  const count = slot.parameters.values.length;
  return exact
    ? `${count} parameter value${count === 1 ? '' : 's'} recorded as host-normalized 0 to 1 values, for reference. Set them by hand.`
    : `${count} parameter value${count === 1 ? '' : 's'} recorded for the original plugin only; they do not apply to a substitute.`;
}

export function resolvePluginRecipe(recipe: PluginRecipe, inventory: InstalledPluginInventory | null, targetDaw: DawId): RecipeResolution {
  const sourceDaw = recipe.source.dawId;
  const targetName = DAW_CAPABILITIES[targetDaw].displayName;
  const sourceName = DAW_CAPABILITIES[sourceDaw].displayName;
  const loadable = DAW_PLUGIN_FORMATS[targetDaw];
  const slots = recipe.slots.map((slot): SlotResolution => {
    const base = { position: slot.position, name: slot.name, format: slot.format,
      ...(slot.vendor.status === 'observed' ? { vendor: slot.vendor.value } : {}) };
    if (slot.dawNative || slot.format === 'native' || slot.format === 'js') {
      if (sourceDaw === targetDaw) {
        return { ...base, status: 'installed', detail: `Built into ${targetName}. Your ${targetName} version must include it.`, substitute: null, settings: settingsNote(slot, true) };
      }
      return { ...base, status: 'daw_native_not_portable', detail: `${slot.name} is built into ${sourceName} and does not exist in ${targetName}.`,
        substitute: substituteFor(slot, sourceDaw, targetDaw), settings: settingsNote(slot, false) };
    }
    if (!inventory) {
      return { ...base, status: 'unknown', detail: 'Installed plugins were not scanned on this computer (Wavi lists macOS plug-in folders only).', substitute: null, settings: settingsNote(slot, true) };
    }
    const installation = pluginInstallation({ name: slot.name, format: slot.format, ...(base.vendor ? { vendor: base.vendor } : {}) }, inventory);
    if (installation.state === 'not-found') {
      return { ...base, status: 'missing', detail: `No installed plug-in bundle matches ${slot.name}.`,
        substitute: substituteFor(slot, sourceDaw, targetDaw), settings: settingsNote(slot, false) };
    }
    if (installation.state !== 'found') {
      return { ...base, status: 'unknown', detail: installation.state === 'unknown' ? installation.reason : 'Wavi could not check this plugin.', substitute: null, settings: settingsNote(slot, true) };
    }
    const formats = inventory.bundleFormats?.[installation.matchedBundle];
    if (!formats?.length) {
      return { ...base, status: 'unknown', detail: `Found a bundle named ${installation.matchedBundle}, but its format was not recorded.`, substitute: null, settings: settingsNote(slot, true) };
    }
    const match = { bundle: installation.matchedBundle, formats: [...formats], certainty: 'inferred' as const };
    const usable = formats.filter((format) => loadable.includes(format));
    if (usable.includes(slot.format as InstalledPluginFormat)) {
      return { ...base, status: 'installed', match, detail: `Installed as ${FORMAT_LABELS[slot.format]} (matched ${installation.matchedBundle} by name).`, substitute: null, settings: settingsNote(slot, true) };
    }
    if (usable.length) {
      return { ...base, status: 'installed_other_format', match,
        detail: `Installed as ${formatList(usable)}, the recipe used ${FORMAT_LABELS[slot.format]}. The same plugin in another format usually sounds the same, but saved presets may not carry over.`,
        substitute: null, settings: settingsNote(slot, true) };
    }
    const why = targetDaw === 'pro-tools'
      ? 'Pro Tools loads AAX only, and Wavi does not scan AAX folders; check Pro Tools’ own plug-in list.'
      : `${targetName} cannot load ${formatList(formats)}.`;
    return { ...base, status: 'installed_other_format', match, detail: `Installed as ${formatList(formats)}. ${why}`,
      substitute: substituteFor(slot, sourceDaw, targetDaw), settings: settingsNote(slot, false) };
  });
  const counts: Record<SlotStatus, number> = { installed: 0, installed_other_format: 0, missing: 0, daw_native_not_portable: 0, unknown: 0 };
  for (const slot of slots) counts[slot.status]++;
  const caveats = [
    'Plugin matches are inferred from installed bundle names; Wavi never loads or scans a plugin.',
    'Substitutes are not identical and settings will not transfer.',
  ];
  if (inventory?.unreadableFolders.length) caveats.push(`Some plug-in folders could not be read (${inventory.unreadableFolders.length}).`);
  return { targetDawId: targetDaw, targetDisplayName: targetName, sourceDisplayName: sourceName, trackName: recipe.track.name, slots, counts, caveats };
}

/** One readable paragraph for a receipt. */
export function describeResolution(resolution: RecipeResolution): string {
  const { counts } = resolution;
  const head = `Rebuilding “${resolution.trackName}” (from ${resolution.sourceDisplayName}) in ${resolution.targetDisplayName} on this computer: `
    + `${counts.installed} installed, ${counts.installed_other_format} in another format, ${counts.missing} missing, `
    + `${counts.daw_native_not_portable} built into ${resolution.sourceDisplayName}${counts.unknown ? `, ${counts.unknown} unchecked` : ''}.`;
  const lines = resolution.slots.map((slot) => {
    const label = { installed: 'installed', installed_other_format: 'other format', missing: 'missing', daw_native_not_portable: 'not portable', unknown: 'unchecked' }[slot.status];
    const substitute = !slot.substitute ? ''
      : slot.substitute.kind === 'suggested' ? ` ${slot.substitute.label} Try: ${slot.substitute.options.join(' or ')}.${slot.substitute.note ? ` ${slot.substitute.note}` : ''}`
        : ` ${slot.substitute.reason}`;
    return `${slot.position}. ${slot.name}: ${label}. ${slot.detail}${substitute}`;
  });
  return [head, ...lines].join(' ');
}

export function isRecipeTargetDaw(value: unknown): value is DawId {
  return typeof value === 'string' && isKnownDaw(value);
}
