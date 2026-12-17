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

export interface InspectedTrack {
  name: string;
  kind: TrackKind;
  plugins: InspectedPlugin[];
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

function alsPlugins(trackXml: string): InspectedPlugin[] {
  const plugins: InspectedPlugin[] = [];
  for (const match of trackXml.matchAll(/<PluginDevice\b[\s\S]*?<\/PluginDevice>/g)) {
    const device = match[0];
    const vst3 = /<Vst3PluginInfo\b[\s\S]*?<\/Vst3PluginInfo>/.exec(device)?.[0];
    const vst2 = /<VstPluginInfo\b[\s\S]*?<\/VstPluginInfo>/.exec(device)?.[0];
    const au = /<AuPluginInfo\b[\s\S]*?<\/AuPluginInfo>/.exec(device)?.[0];
    if (vst3) {
      const name = xmlValue(vst3, 'Name');
      if (name) plugins.push({ name, format: 'vst3', ...(xmlValue(vst3, 'DeviceCreator') ? { vendor: xmlValue(vst3, 'DeviceCreator') } : {}) });
    } else if (vst2) {
      const name = xmlValue(vst2, 'PlugName');
      if (name) plugins.push({ name, format: 'vst2' });
    } else if (au) {
      const name = xmlValue(au, 'Name');
      const vendor = xmlValue(au, 'Manufacturer');
      if (name) plugins.push({ name, format: 'au', ...(vendor ? { vendor } : {}) });
    }
  }
  return plugins;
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
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('<')) {
      const [tag] = line.slice(1).split(/\s+/);
      stack.push(tag);
      if (tag === 'TRACK') {
        currentTrack = { name: 'Track (unnamed)', kind: 'audio', plugins: [], audioReferences: [], midiClipCount: 0 };
        inspection.tracks.push(currentTrack);
      } else if (currentTrack && ['VST', 'AU', 'CLAP', 'JS', 'DX'].includes(tag)) {
        currentTrack.plugins.push(reaperPlugin(tag, firstArgument(line, '<' + tag)));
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
