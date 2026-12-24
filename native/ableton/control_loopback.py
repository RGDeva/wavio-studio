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
    root = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory() as directory:
        token = os.path.join(directory, "token")
        server = Bridge(0, protocol, token, lambda request: controls.handle(host, request))
        port = server._listener.getsockname()[1]
        try:
            process = subprocess.Popen(["node", "-e", """
const assert = require('node:assert/strict');
const { createDawController } = require('./dist-electron/dawController');
const { createDawRequest } = require('./dist-electron/abletonNoteSeek');
const [, host, filePath, port, token, protocol] = process.argv;
const request = createDawRequest(Number(port), token, protocol);
const controller = createDawController({
  host, filePath, allowed: () => true, approve: async () => true,
}, request);

(async () => {
  assert.equal((await controller.run({ op: 'state' })).status, 'read');
  assert.equal((await controller.run({ op: 'listTracks' })).value.tracks[0].name, 'A');
  for (const action of [
    { op: 'set', track: 0, field: 'volume', value: 0.5 },
    { op: 'set', track: 0, field: 'mute', value: true },
    { op: 'addMarker' },
  ]) {
    const result = await controller.run(action);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.actual, result.change.after);
    const undo = await controller.run({ op: 'undo' });
    assert.equal(undo.status, 'confirmed');
    assert.equal(undo.actual, result.change.before);
    console.log('fixture', host, result.change.field, result.actual, 'undo', undo.actual);
  }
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
    exercise("reaper", reaper(), "wavi-reaper-control/1")
