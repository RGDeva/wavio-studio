// Drives the real Wavi Studio window signed in against e2e/mock-api.cjs: indexes a fixture
// Ableton project from a disposable HOME, then types each command into the Agent composer and
// saves the composer text and a screenshot per command. See e2e/README.md.
const { _electron } = require('playwright');
const path = require('path'), fs = require('fs'), zlib = require('zlib');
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
const DEFAULT_COMMANDS = ['Summarize this session.', 'Which plugins am I missing?', 'What\'s stopping this from opening in FL Studio?',
  'Prepare this session.', 'What did Maya and Jordan change?', 'Create a private link, actually never mind.', 'Find the latest version.',
  'What samples would work here?', 'Find me a kick that fits.', 'Can I rebuild the vocal chain in FL Studio?', 'Share the vocal chain.', 'approve:',
  'Check Lead Vox.wavi-recipe.json for REAPER', 'Check the latest mix', 'Is this mix ready for Spotify?', 'Compare my mix to Pad Warm Loop 140', 'Which vocal takes clipped?', 'Review the vocal takes', 'Compare this mix to the last version', 'Did the new bounce get louder?', 'Make a session report', 'approve:', 'Is this master ready to deliver?', 'Is the bounce ready to send to mastering?'];
(async () => {
  const appDir = process.argv[2], out = process.argv[3];
  const home = path.join(out, 'home');
  // A producer's project folder: an Ableton set from the repo fixture plus a few samples.
  const project = path.join(home, 'Music', 'Glass Harbor Project');
  fs.mkdirSync(path.join(project, 'Samples'), { recursive: true });
  fs.writeFileSync(path.join(project, 'Glass Harbor.als'),
    zlib.gzipSync(fs.readFileSync(path.join(appDir, 'electron/projectManifest/fixtures/glass-harbor-mini.als.xml'))));
  for (const name of ['Kick 128 Am.wav', 'Vocal Chop C maj 120.wav', 'Pad A minor.wav']) fs.writeFileSync(path.join(project, 'Samples', name), sineWav(220));
  // A tracking session: four vocal takes with problems Take Review should flag.
  fs.mkdirSync(path.join(project, 'Recordings'), { recursive: true });
  for (const [name, seconds, drive] of [['Lead Vox take 1.wav', 4, 0.4], ['Lead Vox take 2.wav', 4, 1.2], ['Lead Vox take 3.wav', 4, 0.05], ['Lead Vox take 4.wav', 1, 0.4]]) {
    fs.writeFileSync(path.join(project, 'Recordings', name), sineWav(330, seconds, drive));
  }
  // A separate sample library outside the project, which Sample Scout searches.
  const library = path.join(home, 'Music', 'Sample Library');
  fs.mkdirSync(library, { recursive: true });
  for (const [name, hz] of [['Kick Punchy 92 BPM.wav', 60], ['808 Sub F minor.wav', 44], ['Vocal Chop Airy 92.wav', 440], ['Snare Crack.wav', 200], ['Pad Warm Loop 140.wav', 330]]) {
    fs.writeFileSync(path.join(library, name), sineWav(hz));
  }
  const app = await _electron.launch({
    executablePath: path.join(appDir, 'node_modules/electron/dist/electron'),
    args: [appDir, '--no-sandbox', 'wavi-dev://auth/callback?token=wv_e2e_local_only'],
    // Isolated profile and a loopback API: no real account, folder or server is touched.
    env: { ...process.env, HOME: home, WAVI_USER_DATA_DIR: path.join(out, 'userdata'),
      WAVI_API_BASE_URL: `http://127.0.0.1:${process.env.MOCK_API_PORT || 18080}`, WAVI_PUBLIC_URL: `http://127.0.0.1:${process.env.MOCK_API_PORT || 18080}` },
    timeout: 60000,
  });
  const logs = [];
  app.process().stdout.on('data', d => logs.push(String(d)));
  app.process().stderr.on('data', d => logs.push(String(d)));
  const win = await app.firstWindow();
  win.on('console', m => logs.push('[console] ' + m.text() + '\n'));
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(8000);
  await win.screenshot({ path: path.join(out, '01-signed-in.png') });
  for (const folder of [project, library]) {
    const added = await win.evaluate(p => window.waviAPI.folders.addPath(p, { force: true }), folder).catch(e => 'ERR ' + e.message);
    console.log('ADD', JSON.stringify(added).slice(0, 300));
  }
  await win.waitForTimeout(8000);
  await win.screenshot({ path: path.join(out, '02-project.png') });
  // A bounce lands while Studio is open, as it would when the producer renders from the DAW.
  // Hot enough to clip so Mix Check has something real to report.
  if (!process.env.E2E_SKIP_BOUNCE) {
    fs.mkdirSync(path.join(project, 'Bounces'), { recursive: true });
    // v2 was bounced earlier at a sane level; v3 is the hot one that just landed.
    fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v2.wav'), sineWav(440, 10, 0.3));
    await win.waitForTimeout(3000);
    fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v3.wav'), sineWav(440, 10, 1.15));
    // The bounce has to settle (two equal sizes 1.5 s apart) and then be measured in the worker.
    await win.waitForFunction(() => /Mix v3\.wav, .*LUFS/.test(document.querySelector('section[aria-label="Wavi Agent"]')?.textContent ?? ''), null, { timeout: 25000 }).catch(() => undefined);
    const hint = await win.locator('section[aria-label="Wavi Agent"]').innerText().catch(() => '');
    console.log('HINT', hint.replace(/\s+/g, ' ').slice(0, 300));
    await win.locator('section[aria-label="Wavi Agent"]').screenshot({ path: path.join(out, '03-bounce-hint.png') });
  }
  const commands = (process.env.E2E_COMMANDS || DEFAULT_COMMANDS.join('||')).split('||').filter(Boolean);
  const transcript = [];
  for (const [index, command] of commands.entries()) {
    // "approve:" clicks Approve on the pending preview, exactly as a producer would.
    if (command === 'approve:') {
      await win.getByRole('button', { name: 'Approve', exact: true }).click();
    } else {
      await win.fill('#wavi-agent-input', command);
      await win.click('button[aria-label="Run command"]');
    }
    await win.waitForTimeout(3500);
    const composer = (await win.locator('section[aria-label="Wavi Agent"]').innerText()).replace(/\n+/g, ' | ');
    transcript.push(`> ${command}\n${composer}\n`);
    await win.locator('section[aria-label="Wavi Agent"]').screenshot({ path: path.join(out, `cmd-${String(index + 1).padStart(2, '0')}.png`) });
  }
  // The producer saves the Live Set again; the set references audio that is not on disk.
  if (!process.env.E2E_SKIP_SAVE) {
    fs.writeFileSync(path.join(project, 'Glass Harbor.als'),
      zlib.gzipSync(fs.readFileSync(path.join(appDir, 'electron/projectManifest/fixtures/glass-harbor-mini.als.xml'))));
    await win.waitForFunction(() => /missing item/.test(document.querySelector('section[aria-label="Wavi Agent"]')?.textContent ?? ''), null, { timeout: 25000 }).catch(() => undefined);
    const saved = await win.locator('section[aria-label="Wavi Agent"]').innerText().catch(() => '');
    console.log('SAVE-HINT', saved.replace(/\s+/g, ' ').slice(0, 300));
    await win.locator('section[aria-label="Wavi Agent"]').screenshot({ path: path.join(out, '04-missing-hint.png') });
  }
  fs.writeFileSync(path.join(out, 'transcript.txt'), transcript.join('\n'));
  fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
  if (process.argv[4] !== 'keep') await app.close();
})().catch(e => { console.error('E2E-FAIL', e.message); process.exit(1); });
