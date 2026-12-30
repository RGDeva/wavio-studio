import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const studio = process.cwd();
const directory = '/fixture';
const projectId = 'cloud-id';
const ownerToken = 'fixture';
  const studioRequire = createRequire(join(studio, 'dist-electron', 'main.js'));
  const NodeModule = studioRequire('node:module');
  const handlers = new Map();
  const sender = { mainFrame: {} };
  const revealed = [];
  const electron = {
    app: { isPackaged: false },
    globalShortcut: { register: () => true },
    ipcMain: { handle: (key, handler) => handlers.set(key, handler) },
    safeStorage: { isEncryptionAvailable: () => false },
    shell: { showItemInFolder: file => revealed.push(file) },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1000, height: 800 } }) },
    BrowserWindow: class {
      webContents = sender;
      loadURL() {}
      on() {}
      setVisibleOnAllWorkspaces() {}
    },
  };
  const project = { daw_type: 'Ableton Live', id: 'glass-local', cloud_id: projectId, project_name: 'Glass Harbor', file_path: join(directory, 'Glass Harbor.als') };
  const mock = (name, exports) => { studioRequire.cache[studioRequire.resolve(name)] = { exports, loaded: true }; };
  mock('./db', { getProjects: () => [project], getFilesByProject: () => [], logActivity: () => {} });
  mock('./agentLoop', { runAgentChat: () => { throw new Error('Typed overlay command fell through to model'); } });
const load = NodeModule._load;
try {
  NodeModule._load = function(name, ...args) {
    return name === 'electron' ? electron : load.call(this, name, ...args);
  };
  const copilot = studioRequire('./copilot');
  const { overlayDaw } = studioRequire('./overlayDaw');
  const { createDawController } = studioRequire('./dawController');
  let selected = project;
  let allow = true;
  let approvals = 0;
  let writes = 0;
  let previews = 0;
  let switchAway = false;
  let confirm = true;
  const editId = 'e'.repeat(48);
  const daw = overlayDaw({
    project: () => selected, session: () => ownerToken, permitted: () => allow,
    approve: async (target, change) => {
      assert.equal(target.id, project.id);
      approvals++;
      if (switchAway) {
        selected = undefined;
        daw.invalidate();
        selected = project;
        daw.invalidate();
      }
      return true;
    },
  }, options => createDawController(options, async input => {
    assert.equal(input.set_path, project.file_path);
    if (input.phase === 'preview') {
      previews++;
      const undo = input.action.op === 'undo';
      if (undo) assert.equal(input.action.editId, editId);
      if (project.daw_type === 'Reaper') {
        if (!undo) assert.deepEqual(input.action, { op: 'adjustVolumeDb', trackName: 'Lead Vocal', deltaDb: -1 });
        return { status: 'preview', id: undo ? 'f'.repeat(48) : editId, undoOf: undo ? editId : undefined,
          change: { field: 'volume', unit: 'dB', track: 1, name: 'Lead Vocal', position: 0,
            before: undo ? -3.499 : -2.499, after: undo ? -2.499 : -3.499, undo } };
      }
      return { status: 'preview', id: undo ? 'f'.repeat(48) : editId, undoOf: undo ? editId : undefined,
        change: { field: 'mute', track: 0, name: 'Lead', position: 0, before: undo, after: !undo, undo } };
    }
    assert.equal(input.phase, 'execute');
    writes++;
    if (project.daw_type === 'Reaper') return { status: 'confirmed', actual: input.id === editId ? -3.499 : -2.499, canUndo: true, editId: input.id };
    return confirm ? { status: 'confirmed', actual: input.id === editId, canUndo: true, editId: input.id } : null;
  }));
  let chatTarget;
  copilot.initCopilot({ get: () => ownerToken }, async () => null, async action => {
    chatTarget = action.arguments.projectId;
    return { status: 'failed', reason: 'fixture' };
  }, () => {}, () => selected?.id ?? null, daw);
  copilot.toggleOverlay();
  const event = { sender, senderFrame: sender.mainFrame };
  const context = () => handlers.get('copilot:getContext')(event, null);
  let shown = await context();
  assert.equal(shown.projectName, 'Glass Harbor');
  const chat = async (content, ctx = shown, source = event) =>
    (await handlers.get('copilot:chat')(source, [{ role: 'user', content }], ctx)).content;
  await chat('Take me to Maya’s note');
  assert.equal(chatTarget, shown.projectId);
  const mute = 'DAW mute track 1';
  project.project_name = 'Changed';
  await chat(mute);
  project.project_name = 'Glass Harbor';
  await chat(mute, null);
  await chat(mute, { ...shown, projectId: 'other' });
  await chat(mute, shown, { sender, senderFrame: {} });
  await chat('DAW undo');
  allow = false;
  await chat(mute);
  assert.equal(previews, 0);
  allow = true;
  switchAway = true;
  await chat(mute);
  assert.equal(approvals, 1);
  assert.equal(writes, 0);
  await chat(mute);
  assert.equal(previews, 1);
  switchAway = false;
  shown = await context();
  const confirmation = await chat(mute);
  assert.match(confirmation, /confirmed: true/);
  assert.doesNotMatch(confirmation, /undo available/i);
  assert.match(await chat('DAW undo'), /confirmed: false/);
  await chat('DAW undo');
  assert.equal(writes, 2);
  assert.equal(approvals, 3);
  confirm = false;
  assert.match(await chat(mute), /not confirmed/);
  await chat('DAW undo');
  assert.equal(writes, 3);
  project.daw_type = 'FL Studio';
  project.file_path = '/fixture/Glass Harbor.flp';
  daw.invalidate();
  shown = await context();
  await chat(mute);
  assert.equal(previews, 4);
  const lower = 'Lower Lead Vocal by one decibel.';
  await chat(lower);
  assert.equal(previews, 4);
  project.daw_type = 'Reaper';
  project.file_path = '/fixture/Glass Harbor.rpp';
  daw.invalidate();
  shown = await context();
  await chat('DAW lower Lead Vocal by 2 dB');
  assert.equal(previews, 4);
  assert.match(await chat(lower), /confirmed: -3.499 dB/);
  assert.match(await daw.run('DAW undo', shown.projectId, shown.selectionRevision), /confirmed: -2.499 dB/);
  assert.equal(approvals, 6);
  assert.equal(writes, 5);
  console.log('Overlay IPC fixture passed: displayed selection, chat, permissions, switch-away, fresh Undo, uncertain readback, FL refusal.');
} finally {
  NodeModule._load = load;
}
