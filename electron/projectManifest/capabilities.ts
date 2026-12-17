/**
 * Shared cross-DAW capability vocabulary.
 *
 * One table answers "can Wavi do X with DAW Y today?" for the assistant, the
 * workflow planner and the companion. Each entry separates three things that
 * are easy to blur:
 *   - whether code exists (`implemented`)
 *   - how it is verified (`verification`): fixture tests in this repo, or not at all
 *   - what a native run still has to prove (`nativeCheck`)
 *
 * "Fixture-tested" never means "works in the DAW". Native rehearsal is recorded
 * outside this repo, so nothing here claims it.
 *
 * Pure data, no I/O.
 */

export type DawId = 'ableton' | 'fl-studio' | 'reaper' | 'logic' | 'pro-tools';

export type CapabilityName =
  | 'detectProject'
  | 'packageNative'
  | 'restoreAndOpenSameDaw'
  | 'readTempo'
  | 'readKey'
  | 'readTracks'
  | 'readPluginInventory'
  | 'readAudioReferences'
  | 'readMidiClips'
  | 'checkMissingResources'
  | 'transportPlayStop'
  | 'verifiedNoteSeek'
  | 'crossDawReconstruction';

export interface CapabilityEntry {
  implemented: boolean;
  /** How the implementation is checked in this repository. */
  verification: 'fixture-tested' | 'none';
  /** Test files that exercise it, repo-relative. */
  evidence: string[];
  /** Why it is unavailable, or what it does not cover. */
  limitation?: string;
  /** What a native run must show before anyone calls it verified in a DAW. */
  nativeCheck?: string;
}

const unavailable = (limitation: string): CapabilityEntry =>
  ({ implemented: false, verification: 'none', evidence: [], limitation });

const fixtureTested = (evidence: string[], nativeCheck: string, limitation?: string): CapabilityEntry =>
  ({ implemented: true, verification: 'fixture-tested', evidence, nativeCheck, ...(limitation ? { limitation } : {}) });

const PROPRIETARY_BINARY = 'The project file is a proprietary binary or package format Wavi does not parse.';
const NO_RECONSTRUCTION = 'Wavi never rebuilds a session in another DAW. Cross-DAW handoff carries stems, MIDI and tempo with a fidelity report (electron/crossDaw.ts).';

const sharedPackaging = {
  detectProject: fixtureTested(['electron/adapters/daws.test.ts', 'electron/adapters/adapters.test.ts'],
    'Index a real project folder and see the project listed with the right DAW.'),
  restoreAndOpenSameDaw: fixtureTested(['electron/adapters/daws.test.ts'],
    'Restore a received project and confirm the DAW opens it.'),
  crossDawReconstruction: unavailable(NO_RECONSTRUCTION),
};

export const DAW_CAPABILITIES: Readonly<Record<DawId, { displayName: string; capabilities: Record<CapabilityName, CapabilityEntry> }>> = {
  ableton: {
    displayName: 'Ableton Live',
    capabilities: {
      ...sharedPackaging,
      packageNative: fixtureTested(['electron/adapters/adapters.test.ts'], 'Publish a Live Set and restore it with samples resolving.'),
      readTempo: fixtureTested(['electron/adapters/adapters.test.ts', 'electron/projectManifest/projectManifest.test.ts'],
        'Compare the reported tempo with Live’s tempo field.'),
      readKey: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare with the Set’s scale setting.',
        'Live 12 Sets often omit KeySignature, so key is usually unavailable.'),
      readTracks: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare track names and types with the Live arrangement.'),
      readPluginInventory: fixtureTested(['electron/projectManifest/projectManifest.test.ts'],
        'Compare listed third-party plugins with each track’s device chain.'),
      readAudioReferences: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare with File > Manage Files.'),
      readMidiClips: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare MIDI clip counts per track.'),
      checkMissingResources: fixtureTested(['electron/projectManifest/projectManifest.test.ts'],
        'Move one sample and confirm it is reported missing, as Live does.'),
      transportPlayStop: unavailable('Ableton transport is driven only through the verified note seek.'),
      verifiedNoteSeek: fixtureTested(['electron/abletonNoteSeek.test.ts'],
        'With the Wavi Remote Script loaded, “Take me to Maya’s note” moves Live’s playhead to 0:12.'),
    },
  },
  'fl-studio': {
    displayName: 'FL Studio',
    capabilities: {
      ...sharedPackaging,
      packageNative: fixtureTested(['electron/adapters/daws.test.ts'], 'Publish an .flp and restore it.'),
      readTempo: unavailable(PROPRIETARY_BINARY),
      readKey: unavailable(PROPRIETARY_BINARY),
      readTracks: unavailable(PROPRIETARY_BINARY),
      readPluginInventory: unavailable(PROPRIETARY_BINARY),
      readAudioReferences: unavailable(PROPRIETARY_BINARY),
      readMidiClips: unavailable(PROPRIETARY_BINARY),
      checkMissingResources: unavailable(PROPRIETARY_BINARY),
      transportPlayStop: fixtureTested(['electron/adapters/flMidi.test.ts'],
        'With the IAC helper installed, play and stop move FL’s transport.',
        'Sending MIDI does not prove FL executed it.'),
      verifiedNoteSeek: fixtureTested(['electron/flRoomSeek.test.ts'],
        'In a host-bound pinned Room, the note seek advances FL’s playhead from the note time.',
        'Pinned Room notes only.'),
    },
  },
  reaper: {
    displayName: 'REAPER',
    capabilities: {
      ...sharedPackaging,
      packageNative: fixtureTested(['electron/adapters/daws.test.ts'], 'Publish an .rpp and restore it.'),
      readTempo: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare with REAPER’s project tempo.'),
      readKey: unavailable('REAPER projects do not store a musical key.'),
      readTracks: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare track names with the REAPER mixer.'),
      readPluginInventory: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare FX chains per track.'),
      readAudioReferences: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare with the Project Media/FX browser.'),
      readMidiClips: fixtureTested(['electron/projectManifest/projectManifest.test.ts'], 'Compare MIDI item counts.'),
      checkMissingResources: fixtureTested(['electron/projectManifest/projectManifest.test.ts'],
        'Move one source file and confirm REAPER reports it offline.'),
      transportPlayStop: unavailable('No REAPER transport adapter exists.'),
      verifiedNoteSeek: unavailable('No REAPER seek adapter exists.'),
    },
  },
  logic: {
    displayName: 'Logic Pro',
    capabilities: {
      ...sharedPackaging,
      packageNative: unavailable('.logicx is a package directory; packing it is unverified.'),
      readTempo: unavailable(PROPRIETARY_BINARY),
      readKey: unavailable(PROPRIETARY_BINARY),
      readTracks: unavailable(PROPRIETARY_BINARY),
      readPluginInventory: unavailable(PROPRIETARY_BINARY),
      readAudioReferences: unavailable(PROPRIETARY_BINARY),
      readMidiClips: unavailable(PROPRIETARY_BINARY),
      checkMissingResources: unavailable(PROPRIETARY_BINARY),
      transportPlayStop: unavailable('No Logic transport adapter exists.'),
      verifiedNoteSeek: unavailable('No Logic seek adapter exists.'),
    },
  },
  'pro-tools': {
    displayName: 'Pro Tools',
    capabilities: {
      ...sharedPackaging,
      packageNative: fixtureTested(['electron/adapters/daws.test.ts'], 'Publish a .ptx with its Audio Files folder and restore it.'),
      readTempo: unavailable(PROPRIETARY_BINARY),
      readKey: unavailable(PROPRIETARY_BINARY),
      readTracks: unavailable(PROPRIETARY_BINARY),
      readPluginInventory: unavailable(PROPRIETARY_BINARY),
      readAudioReferences: unavailable(PROPRIETARY_BINARY),
      readMidiClips: unavailable(PROPRIETARY_BINARY),
      checkMissingResources: unavailable(PROPRIETARY_BINARY),
      transportPlayStop: unavailable('No Pro Tools transport adapter exists.'),
      verifiedNoteSeek: unavailable('No Pro Tools seek adapter exists.'),
    },
  },
};

export function isKnownDaw(dawId: string | null | undefined): dawId is DawId {
  return typeof dawId === 'string' && Object.prototype.hasOwnProperty.call(DAW_CAPABILITIES, dawId);
}

export function capability(dawId: string | null | undefined, name: CapabilityName): CapabilityEntry {
  if (!isKnownDaw(dawId)) return unavailable('Wavi does not recognize this project’s DAW.');
  return DAW_CAPABILITIES[dawId].capabilities[name];
}
