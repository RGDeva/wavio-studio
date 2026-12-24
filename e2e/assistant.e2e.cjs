// Drives the real Wavi Studio window signed in against e2e/mock-api.cjs: indexes a fixture
// Ableton project from a disposable HOME, then types each command into the Agent composer and
// saves the composer text and a screenshot per command. See e2e/README.md.
const { _electron } = require('playwright');
const path = require('path'), fs = require('fs'), zlib = require('zlib');
const DEFAULT_COMMANDS = ['Summarize this session.', 'Which plugins am I missing?', 'What\'s stopping this from opening in FL Studio?',
  'Prepare this session.', 'What did Maya and Jordan change?', 'Create a private link, actually never mind.', 'Find the latest version.'];
(async () => {
  const appDir = process.argv[2], out = process.argv[3];
  const home = path.join(out, 'home');
  // A producer's project folder: an Ableton set from the repo fixture plus a few samples.
  const project = path.join(home, 'Music', 'Glass Harbor Project');
  fs.mkdirSync(path.join(project, 'Samples'), { recursive: true });
  fs.writeFileSync(path.join(project, 'Glass Harbor.als'),
    zlib.gzipSync(fs.readFileSync(path.join(appDir, 'electron/projectManifest/fixtures/glass-harbor-mini.als.xml'))));
  const wav = Buffer.alloc(44 + 8000); wav.write('RIFF', 0); wav.write('WAVEfmt ', 8);
  for (const name of ['Kick 128 Am.wav', 'Vocal Chop C maj 120.wav', 'Pad A minor.wav']) fs.writeFileSync(path.join(project, 'Samples', name), wav);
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
  const added = await win.evaluate(p => window.waviAPI.folders.addPath(p, { force: true }), project).catch(e => 'ERR ' + e.message);
  console.log('ADD', JSON.stringify(added).slice(0, 300));
  await win.waitForTimeout(8000);
  await win.screenshot({ path: path.join(out, '02-project.png') });
  const commands = (process.env.E2E_COMMANDS || DEFAULT_COMMANDS.join('||')).split('||').filter(Boolean);
  const transcript = [];
  for (const [index, command] of commands.entries()) {
    await win.fill('#wavi-agent-input', command);
    await win.click('button[aria-label="Run command"]');
    await win.waitForTimeout(3500);
    const composer = (await win.locator('section[aria-label="Wavi Agent"]').innerText()).replace(/\n+/g, ' | ');
    transcript.push(`> ${command}\n${composer}\n`);
    await win.locator('section[aria-label="Wavi Agent"]').screenshot({ path: path.join(out, `cmd-${String(index + 1).padStart(2, '0')}.png`) });
  }
  fs.writeFileSync(path.join(out, 'transcript.txt'), transcript.join('\n'));
  fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
  if (process.argv[4] !== 'keep') await app.close();
})().catch(e => { console.error('E2E-FAIL', e.message); process.exit(1); });
