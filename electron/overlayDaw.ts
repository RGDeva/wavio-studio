import { createDawController, type DawCommand } from './dawController';

type ControllerOptions = Parameters<typeof createDawController>[0];
export type OverlayProject = { id: string; project_name: string; file_path: string; daw_type: string };

function parse(text: string, editId?: string): DawCommand | null {
  const lower = /^(?:daw )?lower (.+?) by (?:one|1) (?:db|decibel)\.?$/i.exec(text.trim());
  if (lower) return { op: 'adjustVolumeDb', trackName: lower[1], deltaDb: -1 };
  const command = text.trim().toLowerCase().replace(/\s+/g, ' ');
  switch (command) {
    case 'daw state': return { op: 'state' };
    case 'daw tracks': return { op: 'listTracks' };
    case 'daw play': return { op: 'play' };
    case 'daw stop': return { op: 'stop' };
    case 'daw undo': return editId ? { op: 'undo', editId } : null;
  }
  const match = /^daw (mute|unmute|solo|unsolo) track ([1-9]\d*)$/.exec(command);
  return match ? { op: 'set', track: Number(match[2]) - 1,
    field: match[1].endsWith('mute') ? 'mute' : 'solo', value: !match[1].startsWith('un') } : null;
}

export function overlayDaw(deps: {
  project: () => OverlayProject | undefined;
  session: () => string | null;
  permitted: ControllerOptions['allowed'];
  approve: (project: OverlayProject, change: Parameters<ControllerOptions['approve']>[0]) => Promise<boolean>;
}, controller = createDawController) {
  let revision = 0;
  let displayed: { project: OverlayProject; session: string } | undefined;
  function capture() {
    const project = deps.project();
    const session = deps.session();
    displayed = project && session ? { project: { ...project }, session } : undefined;
    return revision;
  }
  let busy = false;
  let undo: { editId: string; current: () => boolean } | undefined;
  function invalidate() {
    displayed = undefined;
    revision++;
    undo = undefined;
  }
  function matches(id: unknown, generation: unknown) {
    const active = deps.project();
    return generation === revision && !!displayed && displayed.session === deps.session() &&
      !!active && active.id === id && active.id === displayed.project.id &&
      active.project_name === displayed.project.project_name && active.file_path === displayed.project.file_path &&
      active.daw_type === displayed.project.daw_type;
  }
  async function run(text: string, id: unknown, generation: unknown) {
    const project = deps.project();
    const session = deps.session();
    if (busy || !project || !matches(id, generation)) return 'Select the project again in Studio.';
    const label = project.daw_type?.trim().toLowerCase();
    const host = label === 'ableton live' ? 'ableton' : label === 'fl studio' ? 'fl-studio' : label;
    if (host !== 'ableton' && host !== 'reaper' && host !== 'fl-studio') return 'Unsupported DAW.';
    const command = parse(text, undo?.current() ? undo.editId : undefined);
    if (!command) return 'Invalid DAW command or no confirmed edit to undo.';
    const current = () => {
      const active = deps.project();
      return matches(id, generation) && deps.session() === session && active?.file_path === project.file_path &&
        active?.daw_type === project.daw_type && active?.project_name === project.project_name;
    };
    const read = command.op === 'state' || command.op === 'listTracks';
    if (!read) undo = undefined;
    busy = true;
    try {
      const receipt = await controller({
        host, filePath: project.file_path,
        allowed: access => current() && deps.permitted(access),
        approve: async change => current() && deps.permitted('write') && await deps.approve(project, change),
      }).run(command);
      if (!current()) return 'Selection changed. Check the DAW before retrying.';
      if (receipt.status === 'failed' || receipt.status === 'unconfirmed') return receipt.reason;
      if (receipt.status === 'read') return JSON.stringify(receipt.value);
      if (receipt.canUndo) undo = { editId: receipt.editId, current };
      return [project.project_name, receipt.change.name, receipt.change.field,
        'confirmed:', String(receipt.actual) + (receipt.change.unit ? ' dB' : ''), receipt.canUndo ? '— Undo supported at confirmation' : ''].join(' ').trim();
    } finally {
      busy = false;
    }
  }
  return { invalidate, matches, run, capture };
}
