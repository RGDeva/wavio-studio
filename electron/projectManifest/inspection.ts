/**
 * Read-only project inspection: what a DAW project file itself says.
 *
 * Parsers here are pure string functions over the decoded project text, so
 * they are tested with fixtures and never write, launch or modify anything.
 * A field the format does not carry is left out rather than guessed; the
 * manifest builder turns absence into an explicit "unavailable".
 */

export type TrackKind = 'audio' | 'midi' | 'return' | 'group' | 'master' | 'unknown';

export interface InspectedPlugin {
  /** Display name as stored in the project, e.g. "Pro-Q 3". */
  name: string;
  /** e.g. "FabFilter". Absent when the format doesn't store it. */
  vendor?: string;
  format: 'vst2' | 'vst3' | 'au' | 'clap' | 'js' | 'native' | 'unknown';
}

export interface InspectedAudioReference {
  /** Path as written in the project. May be absolute or project-relative. */
  storedPath: string;
  /** True when the project stored it relative to the project folder. */
  relative: boolean;
}

/**
 * One slot of a track's device chain, in signal order, including devices that
 * ship with the DAW. `plugins` above keeps listing third-party plugins only;
 * this is the fuller view a plugin chain recipe needs. Fields the project does
 * not carry stay absent.
 */
export interface InspectedDevice {
  name: string;
  vendor?: string;
  format: InspectedPlugin['format'];
  /** Ships with the DAW (a Live device, a REAPER JSFX or Cockos plugin). */
  dawNative: boolean;
  /** The identifier the DAW stores for a built-in device, e.g. Live's "Eq8". */
  nativeId?: string;
  /** Observed on/bypass state. Absent when the project does not store it. */
  enabled?: boolean;
  /** True for a device nested inside a Live rack. */
  insideRack?: boolean;
  /**
   * Parameter values exactly as the project stores them. Live keeps the
   * parameters a user configured on a plugin as host-normalized 0..1 values;
   * nothing else is read, so absence means "not readable", never "default".
   */
  parameters?: Array<{ name: string; value: number }>;
}

export interface InspectedTrack {
  name: string;
  kind: TrackKind;
  plugins: InspectedPlugin[];
  /** Full ordered device chain, when the parser reads one. */
  devices?: InspectedDevice[];
  audioReferences: InspectedAudioReference[];
  midiClipCount: number;
}

export interface ProjectInspection {
  format: 'ableton-als' | 'reaper-rpp';
  tempoBpm?: number;
  timeSignature?: string;
  key?: string;
  tracks: InspectedTrack[];
  /** Notes about what parsing skipped, shown verbatim as limitations. */
  limitations: string[];
}

// ── Ableton Live (.als, gunzipped XML) ─────────────────────────────────────

const ALS_TRACK = /<(AudioTrack|MidiTrack|ReturnTrack|GroupTrack)\b[^>]*>([\s\S]*?)<\/\1>/g;
const NOTE_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

function xmlValue(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}\\s+Value="([^"]*)"`).exec(block);
  return match ? decodeXml(match[1]) : undefined;
}

function decodeXml(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function alsPluginInfo(device: string): InspectedPlugin | null {
  const vst3 = /<Vst3PluginInfo\b[\s\S]*?<\/Vst3PluginInfo>/.exec(device)?.[0];
  const vst2 = /<VstPluginInfo\b[\s\S]*?<\/VstPluginInfo>/.exec(device)?.[0];
  const au = /<AuPluginInfo\b[\s\S]*?<\/AuPluginInfo>/.exec(device)?.[0];
  if (vst3) {
    const name = xmlValue(vst3, 'Name');
    const vendor = xmlValue(vst3, 'DeviceCreator');
    return name ? { name, format: 'vst3', ...(vendor ? { vendor } : {}) } : null;
  }
  if (vst2) {
    const name = xmlValue(vst2, 'PlugName');
    return name ? { name, format: 'vst2' } : null;
  }
  if (au) {
    const name = xmlValue(au, 'Name');
    const vendor = xmlValue(au, 'Manufacturer');
    return name ? { name, format: 'au', ...(vendor ? { vendor } : {}) } : null;
  }
  return null;
}

function alsPlugins(trackXml: string): InspectedPlugin[] {
  const plugins: InspectedPlugin[] = [];
  for (const match of trackXml.matchAll(/<PluginDevice\b[\s\S]*?<\/PluginDevice>/g)) {
    const plugin = alsPluginInfo(match[0]);
    if (plugin) plugins.push(plugin);
  }
  return plugins;
}

/** Live's XML element names for built-in devices, mapped to the names Live shows. */
export const LIVE_DEVICE_NAMES: Readonly<Record<string, string>> = {
  Eq8: 'EQ Eight', FilterEQ3: 'EQ Three', ChannelEq: 'Channel EQ', Compressor2: 'Compressor', GlueCompressor: 'Glue Compressor',
  MultibandDynamics: 'Multiband Dynamics', Limiter: 'Limiter', Gate: 'Gate', Reverb: 'Reverb', HybridReverb: 'Hybrid Reverb',
  Delay: 'Delay', Echo: 'Echo', PingPongDelay: 'Ping Pong Delay', FilterDelay: 'Filter Delay', Saturator: 'Saturator',
  Overdrive: 'Overdrive', Pedal: 'Pedal', DrumBuss: 'Drum Buss', Roar: 'Roar', Redux2: 'Redux', Vinyl: 'Vinyl Distortion',
  AutoFilter: 'Auto Filter', AutoPan: 'Auto Pan', Chorus2: 'Chorus-Ensemble', PhaserNew: 'Phaser-Flanger', StereoGain: 'Utility',
  Tuner: 'Tuner', SpectrumAnalyzer: 'Spectrum', Amp: 'Amp', Cabinet: 'Cabinet', Vocoder: 'Vocoder',
  OriginalSimpler: 'Simpler', MultiSampler: 'Sampler', InstrumentVector: 'Wavetable', Operator: 'Operator', Drift: 'Drift',
  UltraAnalog: 'Analog', AudioEffectGroupDevice: 'Audio Effect Rack', InstrumentGroupDevice: 'Instrument Rack',
  MidiEffectGroupDevice: 'MIDI Effect Rack', DrumGroupDevice: 'Drum Rack',
  MxDeviceAudioEffect: 'Max for Live audio effect', MxDeviceInstrument: 'Max for Live instrument', MxDeviceMidiEffect: 'Max for Live MIDI effect',
};

const MAX_DEVICE_PARAMETERS = 128;

function alsEnabled(device: string): boolean | undefined {
  const on = /<On>([\s\S]*?)<\/On>/.exec(device)?.[1];
  const manual = on ? /<Manual\s+Value="(true|false)"/.exec(on)?.[1] : undefined;
  return manual === undefined ? undefined : manual === 'true';
}

/** Parameters Live stored for a plugin (its configured, automatable set), as host-normalized values. */
function alsPluginParameters(device: string): Array<{ name: string; value: number }> {
  const parameters: Array<{ name: string; value: number }> = [];
  for (const match of device.matchAll(/<PluginFloatParameter\b[\s\S]*?<\/PluginFloatParameter>/g)) {
    if (parameters.length >= MAX_DEVICE_PARAMETERS) break;
    const name = xmlValue(match[0], 'ParameterName');
    const valueBlock = /<ParameterValue>([\s\S]*?)<\/ParameterValue>/.exec(match[0])?.[1];
    const value = valueBlock ? Number(xmlValue(valueBlock, 'Manual')) : NaN;
    if (name && Number.isFinite(value)) parameters.push({ name, value });
  }
  return parameters;
}

/**
 * Walks the element tree of one track and returns every direct child of a
 * <Devices> list in document order (which is Live's signal order). Devices in
 * nested racks are included and flagged, so nothing in the chain is hidden.
 */
function alsDevices(trackXml: string): InspectedDevice[] {
  const devices: InspectedDevice[] = [];
  const stack: Array<{ tag: string; start: number; device?: InspectedDevice }> = [];
  const finish = (device: InspectedDevice, body: string) => {
    if (!device.dawNative) {
      const plugin = alsPluginInfo(body);
      if (plugin) Object.assign(device, plugin);
      const parameters = alsPluginParameters(body);
      if (parameters.length) device.parameters = parameters;
    }
    const enabled = alsEnabled(body);
    if (enabled !== undefined) device.enabled = enabled;
  };
  for (const match of trackXml.matchAll(/<(\/?)([A-Za-z_][\w.-]*)\b[^>]*?(\/?)>/g)) {
    const [whole, closing, tag, selfClosing] = match;
    if (closing) {
      const open = stack.pop();
      if (open?.device) finish(open.device, trackXml.slice(open.start, (match.index ?? 0) + whole.length));
      continue;
    }
    let device: InspectedDevice | undefined;
    if (stack[stack.length - 1]?.tag === 'Devices') {
      const insideRack = stack.some((entry) => entry.device);
      if (tag === 'PluginDevice') {
        device = { name: 'Unnamed plugin', format: 'unknown', dawNative: false };
      } else {
        device = { name: LIVE_DEVICE_NAMES[tag] ?? `Live device (${tag})`, format: 'native', dawNative: true, nativeId: tag };
      }
      if (insideRack) device.insideRack = true;
      devices.push(device);
    }
    if (selfClosing) continue;
    stack.push({ tag, start: match.index ?? 0, ...(device ? { device } : {}) });
  }
  return devices;
}

function alsAudioReferences(trackXml: string): InspectedAudioReference[] {
  const references: InspectedAudioReference[] = [];
  const seen = new Set<string>();
  for (const match of trackXml.matchAll(/<SampleRef>[\s\S]*?<FileRef>([\s\S]*?)<\/FileRef>/g)) {
    const fileRef = match[1];
    const relativePath = xmlValue(fileRef, 'RelativePath');
    const absolutePath = xmlValue(fileRef, 'Path');
    // Live 11+ stores RelativePathType 3 (project-relative) alongside an absolute Path.
    const relativeType = xmlValue(fileRef, 'RelativePathType');
    const reference = relativePath && (relativeType === '3' || !absolutePath)
      ? { storedPath: relativePath, relative: true }
      : absolutePath ? { storedPath: absolutePath, relative: false } : null;
    if (reference && !seen.has(reference.storedPath)) {
      seen.add(reference.storedPath);
      references.push(reference);
    }
  }
  return references;
}

export function inspectAbletonXml(xml: string): ProjectInspection {
  const tracks: InspectedTrack[] = [];
  for (const match of xml.matchAll(ALS_TRACK)) {
    const [, element, body] = match;
    const kind: TrackKind = element === 'AudioTrack' ? 'audio' : element === 'MidiTrack' ? 'midi'
      : element === 'ReturnTrack' ? 'return' : 'group';
    const nameBlock = /<Name>([\s\S]*?)<\/Name>/.exec(body)?.[1] ?? '';
    const name = xmlValue(nameBlock, 'EffectiveName') || xmlValue(nameBlock, 'UserName') || `${element} (unnamed)`;
    tracks.push({
      name, kind,
      plugins: alsPlugins(body),
      devices: alsDevices(body),
      audioReferences: alsAudioReferences(body),
      midiClipCount: (body.match(/<MidiClip\b/g) ?? []).length,
    });
  }
  const inspection: ProjectInspection = { format: 'ableton-als', tracks, limitations: [] };
  const tempoBlock = /<Tempo>([\s\S]*?)<\/Tempo>/.exec(xml)?.[1];
  const tempo = tempoBlock ? Number(xmlValue(tempoBlock, 'Manual')) : NaN;
  if (Number.isFinite(tempo) && tempo > 0) inspection.tempoBpm = Math.round(tempo * 100) / 100;
  const keyBlock = /<KeySignature>([\s\S]*?)<\/KeySignature>/.exec(xml)?.[1];
  const tonic = keyBlock ? Number(xmlValue(keyBlock, 'Tonic')) : NaN;
  if (Number.isInteger(tonic) && NOTE_NAMES[tonic]) inspection.key = NOTE_NAMES[tonic];
  inspection.limitations.push('Automation, clip timing and device parameters are not read.');
  inspection.limitations.push('Live’s built-in devices ship with Live and are not listed; only third-party plugins are.');
  if (/<(?:Instrument|Audio|Midi|Drum)GroupDevice\b/.test(xml)) {
    inspection.limitations.push('Plugins nested inside racks are listed with their track; rack structure is not reported.');
  }
  return inspection;
}

// ── REAPER (.rpp, plain text) ──────────────────────────────────────────────

function unquote(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length >= 2 && /^(["'`]).*\1$/s.test(trimmed)) return trimmed.slice(1, -1);
  return trimmed.split(/\s+/)[0] ?? '';
}

/** First quoted or bare argument after the keyword on an RPP line. */
function firstArgument(line: string, keyword: string): string {
  const rest = line.trim().slice(keyword.length).trim();
  const quoted = /^(["'`])(.*?)\1/.exec(rest);
  return quoted ? quoted[2] : unquote(rest);
}

/** "VST3: Pro-Q 3 (FabFilter)" → name "Pro-Q 3", vendor "FabFilter", format vst3. */
function reaperPlugin(kind: string, label: string): InspectedPlugin {
  const formatByPrefix: Record<string, InspectedPlugin['format']> = { VST3: 'vst3', VST: 'vst2', VSTi: 'vst2', VST3i: 'vst3', AU: 'au', AUi: 'au', CLAP: 'clap', CLAPi: 'clap', JS: 'js' };
  const prefixed = /^(VST3i?|VSTi?|AUi?|CLAPi?|JS):\s*(.*)$/.exec(label);
  const body = prefixed ? prefixed[2] : label;
  const format = prefixed ? formatByPrefix[prefixed[1]] : kind === 'JS' ? 'js' : 'unknown';
  const vendorMatch = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(body);
  // JSFX and Cockos plugins ship with REAPER, so treat them like native devices.
  const shipsWithReaper = format === 'js' || vendorMatch?.[2] === 'Cockos';
  return {
    name: vendorMatch ? vendorMatch[1] : body,
    ...(vendorMatch ? { vendor: vendorMatch[2] } : {}),
    format: shipsWithReaper ? 'native' : format,
  };
}

export function inspectReaperText(text: string): ProjectInspection {
  const inspection: ProjectInspection = { format: 'reaper-rpp', tracks: [], limitations: ['Envelopes, routing and item positions are not read.'] };
  const tempoLine = /^\s*TEMPO\s+([\d.]+)\s+(\d+)\s+(\d+)/m.exec(text);
  if (tempoLine) {
    inspection.tempoBpm = Number(tempoLine[1]);
    inspection.timeSignature = `${tempoLine[2]}/${tempoLine[3]}`;
  }
  // RPP is a tree of "<TAG ... >" blocks. Track the open-block stack so FX and sources
  // are attributed to the track that contains them.
  const stack: string[] = [];
  let currentTrack: InspectedTrack | null = null;
  let pendingSourceKind: string | null = null;
  // REAPER writes "BYPASS <bypassed> <offline> ..." on the line before each FX in a chain.
  let pendingBypass: boolean | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('<')) {
      const [tag] = line.slice(1).split(/\s+/);
      const parent = stack[stack.length - 1];
      stack.push(tag);
      if (tag === 'TRACK') {
        currentTrack = { name: 'Track (unnamed)', kind: 'audio', plugins: [], devices: [], audioReferences: [], midiClipCount: 0 };
        inspection.tracks.push(currentTrack);
      } else if (currentTrack && ['VST', 'AU', 'CLAP', 'JS', 'DX'].includes(tag)) {
        const plugin = reaperPlugin(tag, firstArgument(line, '<' + tag));
        currentTrack.plugins.push(plugin);
        // Only the track's own FX chain is its insert chain; take FX and input FX are not.
        if (parent === 'FXCHAIN') {
          currentTrack.devices?.push({ ...plugin, dawNative: plugin.format === 'native',
            ...(pendingBypass === undefined ? {} : { enabled: !pendingBypass }) });
        }
        pendingBypass = undefined;
      } else if (currentTrack && tag === 'SOURCE') {
        pendingSourceKind = line.split(/\s+/)[1] ?? '';
        if (pendingSourceKind === 'MIDI') {
          currentTrack.midiClipCount += 1;
          currentTrack.kind = 'midi';
        }
      }
      continue;
    }
    if (line === '>') {
      const closed = stack.pop();
      if (closed === 'TRACK') currentTrack = null;
      if (closed === 'SOURCE') pendingSourceKind = null;
      continue;
    }
    if (currentTrack && stack[stack.length - 1] === 'FXCHAIN' && line.startsWith('BYPASS ')) {
      pendingBypass = line.split(/\s+/)[1] === '1';
      continue;
    }
    if (currentTrack && stack[stack.length - 1] === 'TRACK' && line.startsWith('NAME ')) {
      const name = firstArgument(line, 'NAME');
      if (name) currentTrack.name = name;
    }
    if (currentTrack && pendingSourceKind && pendingSourceKind !== 'MIDI' && line.startsWith('FILE ')) {
      const storedPath = firstArgument(line, 'FILE');
      if (storedPath && !currentTrack.audioReferences.some((reference) => reference.storedPath === storedPath)) {
        currentTrack.audioReferences.push({ storedPath, relative: !/^(\/|[A-Za-z]:\\)/.test(storedPath) });
      }
    }
  }
  return inspection;
}
