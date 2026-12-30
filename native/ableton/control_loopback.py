"""Run after npm run build:electron. Real signed loopback, fake host APIs."""
import os
from pathlib import Path
import subprocess
import tempfile
import time

from test_controls import live, reaper, script
from WaviControl import Bridge, Controls


def exercise(name, host, protocol):
    controls = Controls()
    original = host.path

    def dispatch(request):
        # Only the in-memory fixture can simulate manual host activity.
        if request.get("phase") == "fixture":
            event = request["event"]
            if event == "switch":
                host.path = "/other/" + Path(original).name
            elif event == "return":
                host.path = original
            elif event == "manual":
                host.write(0, "volume", .2)
            return {"status": "read"}
        return controls.handle(host, request)

    root = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory() as directory:
        token = os.path.join(directory, "token")
        server = Bridge(0, protocol, token, dispatch)
        port = server._listener.getsockname()[1]
        try:
            process = subprocess.Popen(["node", "-e", """
const assert = require('node:assert/strict');
const { createDawController } = require('./dist-electron/dawController');
const { createDawRequest } = require('./dist-electron/abletonNoteSeek');
const [, host, filePath, port, token, protocol] = process.argv;
const request = createDawRequest(Number(port), token, protocol);
const fixture = event => request({ command: 'control', phase: 'fixture', event });
let approvals = 0;
let duringApproval;
const controller = createDawController({
  host, filePath, allowed: () => true, approve: async () => {
    approvals++;
    if (duringApproval) await fixture(duringApproval);
    return true;
  },
}, request);
const volume = { op: 'set', track: 0, field: 'volume', value: 0.5 };
const get = async field => (await controller.run({ op: 'get', track: 0, field })).value;

(async () => {
  assert.equal((await controller.run({ op: 'state' })).status, 'read');
  const name = host === 'reaper' ? 'Lead Vocal' : 'A';
  assert.equal((await controller.run({ op: 'listTracks' })).value.tracks[0].name, name);
  assert.equal(approvals, 0);
  duringApproval = 'switch';
  assert.equal((await controller.run(volume)).status, 'failed');
  assert.equal((await controller.run(volume)).status, 'failed');
  assert.equal(approvals, 1);
  await fixture('return');
  assert.equal(await get('volume'), .75);
  duringApproval = undefined;
  const db = { op: 'adjustVolumeDb', trackName: 'Lead Vocal', deltaDb: -1 };
  const adjusted = await controller.run(db);
  if (host === 'reaper') {
    assert.equal(adjusted.status, 'confirmed');
    assert.equal(adjusted.change.unit, 'dB');
    assert.equal(adjusted.change.name, db.trackName);
    assert.ok(Math.abs(adjusted.actual - 20 * Math.log10(.75) + 1) < 1e-6);
    assert.ok(Math.abs(await get('volume') - .75 * 10 ** (-1/20)) < 1e-9);
    const restored = await controller.run({ op: 'undo', editId: adjusted.editId });
    assert.equal(restored.status, 'confirmed');
    assert.equal(restored.change.unit, 'dB');
    assert.equal(await get('volume'), .75);
    console.log('fixture', host, db.trackName, adjusted.actual, 'dB undo', restored.actual);
  } else {
    assert.equal(adjusted.status, 'failed');
    assert.equal(approvals, 1);
  }
  for (const action of [
    volume,
    { op: 'set', track: 0, field: 'mute', value: true },
    { op: 'addMarker' },
  ]) {
    const result = await controller.run(action);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.actual, result.change.after);
    const undo = await controller.run({ op: 'undo', editId: result.editId });
    assert.equal(undo.status, 'confirmed');
    assert.equal(undo.actual, result.change.before);
    console.log('fixture', host, result.change.field, result.actual, 'undo', undo.actual);
  }
  const first = await controller.run(volume);
  const second = await controller.run({ op: 'set', track: 0, field: 'mute', value: true });
  const count = approvals;
  assert.equal((await controller.run({ op: 'undo', editId: first.editId })).status, 'failed');
  assert.equal(approvals, count);
  assert.equal(await get('mute'), true);
  duringApproval = 'manual';
  assert.equal((await controller.run({ op: 'undo', editId: second.editId })).status, 'confirmed');
  assert.equal(await get('volume'), .2);
  assert.equal(await get('mute'), false);
  duringApproval = undefined;
  const last = await controller.run(volume);
  duringApproval = 'manual';
  assert.equal((await controller.run({ op: 'undo', editId: last.editId })).status, 'failed');
  assert.equal(await get('volume'), .2);
  console.log('fixture', host, 'project switch, stale receipt and manual edits protected');
})().catch(error => { console.error(error); process.exitCode = 1; });
""", name, host.path, str(port), token, protocol], cwd=root)
            try:
                deadline = time.monotonic() + 15
                while process.poll() is None and time.monotonic() < deadline:
                    server.update_display()
                    time.sleep(.005)
                if process.poll() != 0:
                    raise RuntimeError("Loopback fixture failed")
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        finally:
            server.disconnect()


if __name__ == "__main__":
    exercise("ableton", live(), script.PROTOCOL)
    fixture = reaper()
    fixture.api.RPR_GetTrackName.return_value = (True, "track", "Lead Vocal", 1024)
    exercise("reaper", fixture, "wavi-reaper-control/1")
