// Shared setup for the real-app e2e runs: the fixture producer HOME and the signed-in launch
// against e2e/mock-api.cjs. See e2e/README.md.
const { _electron } = require('playwright');
const path = require('path'), fs = require('fs'), zlib = require('zlib');

const MOCK_PORT = Number(process.env.MOCK_API_PORT || 18080);
const AGENT = 'section[aria-label="Wavi Agent"]';

// One second of a 16-bit mono sine so Studio's audio analysis has real samples to read.
function sineWav(hz, seconds = 1, drive = 0.37) {
  const rate = 44100, frames = rate * seconds, data = Buffer.alloc(frames * 2);
  // drive above 1 clips at full scale, like an overdriven master.
  for (let i = 0; i < frames; i++) data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(Math.sin(2 * Math.PI * hz * i / rate) * 32767 * drive))), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8); header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const writeLiveSet = (appDir, project) => fs.writeFileSync(path.join(project, 'Glass Harbor.als'),
  zlib.gzipSync(fs.readFileSync(path.join(appDir, 'electron/projectManifest/fixtures/glass-harbor-mini.als.xml'))));

/** A producer's disposable HOME: the Glass Harbor Ableton set, samples, vocal takes and a separate library. */
function buildFixture(appDir, out) {
  const home = path.join(out, 'home');
  const project = path.join(home, 'Music', 'Glass Harbor Project');
  fs.mkdirSync(path.join(project, 'Samples'), { recursive: true });
  writeLiveSet(appDir, project);
  for (const name of ['Kick 128 Am.wav', 'Vocal Chop C maj 120.wav', 'Pad A minor.wav']) fs.writeFileSync(path.join(project, 'Samples', name), sineWav(220));
  // A tracking session: four vocal takes with problems Take Review should flag.
  fs.mkdirSync(path.join(project, 'Recordings'), { recursive: true });
  for (const [name, seconds, drive] of [['Lead Vox take 1.wav', 4, 0.4], ['Lead Vox take 2.wav', 4, 1.2], ['Lead Vox take 3.wav', 4, 0.05], ['Lead Vox take 4.wav', 1, 0.4]]) {
    fs.writeFileSync(path.join(project, 'Recordings', name), sineWav(330, seconds, drive));
  }
  // A stem export for the mix engineer: four half-second stems of the same length, Drums driven into clipping,
  // so Stem Check has one real problem to report. Kept tiny (about 44 KB each).
  fs.mkdirSync(path.join(project, 'Stems'), { recursive: true });
  for (const [name, hz, drive] of [['Drums.wav', 110, 1.2], ['Bass.wav', 55, 0.4], ['Keys.wav', 262, 0.3], ['Vox.wav', 330, 0.3]]) {
    fs.writeFileSync(path.join(project, 'Stems', name), sineWav(hz, 0.5, drive));
  }
  // A separate sample library outside the project, which Sample Scout searches.
  const library = path.join(home, 'Music', 'Sample Library');
  fs.mkdirSync(library, { recursive: true });
  for (const [name, hz] of [['Kick Punchy 92 BPM.wav', 60], ['808 Sub F minor.wav', 44], ['Vocal Chop Airy 92.wav', 440], ['Snare Crack.wav', 200], ['Pad Warm Loop 140.wav', 330], ['Shaker Loop 92 BPM.wav', 880]]) {
    fs.writeFileSync(path.join(library, name), sineWav(hz));
  }
  return { home, project, library };
}

/** Launch the real app signed in with the mock deep-link token, an isolated profile and a loopback API. */
async function launchApp(appDir, out, home) {
  const app = await _electron.launch({
    executablePath: path.join(appDir, 'node_modules/electron/dist/electron'),
    args: [appDir, '--no-sandbox', 'wavi-dev://auth/callback?token=wv_e2e_local_only'],
    // Isolated profile and a loopback API: no real account, folder or server is touched.
    env: { ...process.env, HOME: home, WAVI_USER_DATA_DIR: path.join(out, 'userdata'),
      WAVI_API_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`, WAVI_PUBLIC_URL: `http://127.0.0.1:${MOCK_PORT}` },
    timeout: 60000,
  });
  const logs = [];
  app.process().stdout.on('data', d => logs.push(String(d)));
  app.process().stderr.on('data', d => logs.push(String(d)));
  const win = await app.firstWindow();
  win.on('console', m => logs.push('[console] ' + m.text() + '\n'));
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(8000);
  return { app, win, logs };
}

async function addFolders(win, folders) {
  for (const folder of folders) {
    const added = await win.evaluate(p => window.waviAPI.folders.addPath(p, { force: true }), folder).catch(e => 'ERR ' + e.message);
    console.log('ADD', JSON.stringify(added).slice(0, 300));
  }
}

/** v2 was bounced earlier at a sane level; v3 is the hot one that lands while Studio is open. */
async function dropBounces(win, project) {
  fs.mkdirSync(path.join(project, 'Bounces'), { recursive: true });
  fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v2.wav'), sineWav(440, 10, 0.3));
  await win.waitForTimeout(3000);
  fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v3.wav'), sineWav(440, 10, 1.15));
  // The bounce has to settle (two equal sizes 1.5 s apart) and then be measured in the worker.
  await win.waitForFunction(sel => /Mix v3\.wav, .*LUFS/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 25000 }).catch(() => undefined);
}

module.exports = { MOCK_PORT, AGENT, sineWav, writeLiveSet, buildFixture, launchApp, addFolders, dropBounces };
