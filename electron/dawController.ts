import { homedir } from 'node:os';
import { extname, isAbsolute, join } from 'node:path';
import { createDawRequest } from './abletonNoteSeek';
import { inspectFl } from './flRoomSeek';

type Host = 'ableton' | 'reaper' | 'fl-studio' | 'logic' | 'pro-tools';
type Field = 'volume' | 'pan' | 'mute' | 'solo' | 'arm';
type Value = number | boolean;
type Read = { op: 'state' } | { op: 'listTracks'; offset?: number } |
  { op: 'get'; track: number; field: Field };
type Write = { op: 'play' | 'stop' | 'addMarker' } |
  { op: 'adjustVolumeDb'; trackName: string; deltaDb: -1 } |
  { op: 'undo'; editId: string } |
  { op: 'seek'; position: number } |
  { op: 'set'; track: number } & (
    { field: 'volume' | 'pan'; value: number } |
    { field: 'mute' | 'solo' | 'arm'; value: boolean }
  );
export type DawCommand = Read | Write;

interface Change {
  unit?: 'dB';
  field: Field | 'play' | 'stop' | 'seek' | 'marker';
  track: number;
  name: string;
  position: number;
  before: Value;
  after: Value;
  undo: boolean;
}

export type DawReceipt =
  | { status: 'failed'; reason: string }
  | { status: 'read'; value: unknown }
  | ({ status: 'confirmed'; change: Change; actual: Value } &
     ({ canUndo: true; editId: string } | { canUndo: false }))
  | { status: 'unconfirmed'; reason: 'Sent, not confirmed'; change: Change; actual?: Value };

export interface DawController {
  readonly capabilities: readonly DawCommand['op'][];
  run(command: DawCommand): Promise<DawReceipt>;
}

interface Context {
  host: Host;
  filePath: string;
  // Main-process callbacks only. Check both project selection and permission on each send.
  allowed: (access: 'read' | 'write') => boolean;
  approve: (change: Readonly<Change>) => Promise<boolean>;
}

const operations: readonly DawCommand['op'][] = Object.freeze([
  'state', 'listTracks', 'get', 'set', 'play', 'stop', 'seek', 'addMarker', 'undo',
] as const);
const supported: Record<Host, readonly DawCommand['op'][]> = {
  ableton: operations, reaper: [...operations, 'adjustVolumeDb'], 'fl-studio': ['state'], logic: [], 'pro-tools': [],
};
const extensions = { ableton: '.als', reaper: '.rpp', 'fl-studio': '.flp', logic: '.logicx', 'pro-tools': '.ptx' };
const index = (v: number) => Number.isSafeInteger(v) && v >= 0;
const value = (v: unknown): v is Value => typeof v === 'boolean' || Number.isFinite(v);
const fields = ['volume', 'pan', 'mute', 'solo', 'arm'];

function valid(cmd: DawCommand) {
  switch (cmd.op) {
    case 'adjustVolumeDb':
      return cmd.deltaDb === -1 && typeof cmd.trackName === 'string' && cmd.trackName.length <= 128 &&
        !!cmd.trackName.trim() && !/[\x00-\x1f\x7f]/.test(cmd.trackName);
    case 'listTracks': return cmd.offset === undefined || index(cmd.offset);
    case 'get': return index(cmd.track) && fields.includes(cmd.field);
    case 'set':
      if (!index(cmd.track) || !fields.includes(cmd.field)) return false;
      return cmd.field === 'volume' || cmd.field === 'pan'
        ? Number.isFinite(cmd.value) && cmd.value >= (cmd.field === 'volume' ? 0 : -1) && cmd.value <= 1
        : typeof cmd.value === 'boolean';
    case 'seek': return Number.isFinite(cmd.position) && cmd.position >= 0;
    case 'undo': return typeof cmd.editId === 'string' && /^[a-f0-9]{48}$/.test(cmd.editId);
    default: return true;
  }
}

function isChange(input: unknown): input is Change {
  const c = input as Change;
  return !!c && [...fields, 'play', 'stop', 'seek', 'marker'].includes(c.field) &&
    Number.isSafeInteger(c.track) && typeof c.name === 'string' && Number.isFinite(c.position) &&
    value(c.before) && value(c.after) && typeof c.undo === 'boolean';
}

function connection(host: Host) {
  const live = host === 'ableton';
  return createDawRequest(live ? 47822 : 47823,
    join(homedir(), '.wavi', live ? 'ableton-token' : 'reaper-token'),
    live ? 'wavi-ableton-note-seek/1' : 'wavi-reaper-control/1');
}

const failed = (reason: string): DawReceipt => ({ status: 'failed', reason });

export function createDawController(
  { host, filePath, allowed, approve }: Context,
  request = connection(host),
): DawController {
  const capabilities = supported[host] ?? [];
  return {
    capabilities,
    async run(command): Promise<DawReceipt> {
      if (!command || !capabilities.includes(command.op)) return failed('Unsupported DAW command');
      if (!valid(command) || !isAbsolute(filePath) || extname(filePath).toLowerCase() !== extensions[host]) {
        return failed('Invalid command or project');
      }
      const read = ['state', 'listTracks', 'get'].includes(command.op);
      const current = () => allowed(read ? 'read' : 'write') === true;
      const base = { command: 'control', set_path: filePath };
      let sent: Change | undefined;
      try {
        if (!current()) return failed('Permission denied or selection changed');
        if (host === 'fl-studio') {
          const state = await inspectFl(filePath, current);
          return state ? { status: 'read', value: state } : failed('FL mapping or state unavailable');
        }
        const action = { ...command };
        const result = await request({ ...base, phase: read ? 'read' : 'preview', action }, current);
        if (!result || !current()) return failed('DAW unavailable or selection changed');
        if (result.status === 'rejected') return failed('Check active project, recording state and target');
        if (read) return result.status === 'read' && result.value != null
          ? { status: 'read', value: result.value } : failed('Missing readback');
        if (result.status !== 'preview' || typeof result.id !== 'string' || !isChange(result.change)) {
          return failed('Missing preview');
        }
        const change = Object.freeze(result.change);
        if (action.op === 'adjustVolumeDb' && (change.field !== 'volume' || change.unit !== 'dB' ||
            change.name !== action.trackName || !index(change.track) ||
            typeof change.before !== 'number' || typeof change.after !== 'number' ||
            Math.abs(change.after - change.before - action.deltaDb) > 1e-6)) {
          return failed('Volume preview does not match the requested track or dB change');
        }
        if (change.undo !== (action.op === 'undo') || (action.op === 'undo' && result.undoOf !== action.editId)) {
          return failed('Undo does not match this receipt');
        }
        if (await approve(change) !== true || !current()) return failed('Not approved or selection changed');
        sent = change;
        const receipt = await request({ ...base, phase: 'execute', id: result.id }, current);
        if (receipt?.status === 'rejected') return failed('Expired approval or project changed');
        const actual = receipt?.actual;
        if (receipt?.status === 'confirmed' && value(actual) && (actual === change.after ||
            (typeof actual === 'number' && typeof change.after === 'number' && Math.abs(actual - change.after) <= 1e-6))) {
          if (!change.undo && receipt.canUndo === true && receipt.editId === result.id && /^[a-f0-9]{48}$/.test(result.id)) {
            return { status: 'confirmed', change, actual, canUndo: true, editId: result.id };
          }
          return { status: 'confirmed', change, actual, canUndo: false };
        }
        return { status: 'unconfirmed', reason: 'Sent, not confirmed', change, actual: value(actual) ? actual : undefined };
      } catch {
        return sent ? { status: 'unconfirmed', reason: 'Sent, not confirmed', change: sent } : failed('DAW unavailable');
      }
    },
  };
}
