// Same Linux loopback-only setup as preferences.e2e.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { _electron } = require('playwright');
const sineWav = require('./sineWav.cjs');

async function run() {
  assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
  const root = path.resolve(__dirname, '..');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-scan-'));
  const out = process.argv[2];
  if (out) fs.mkdirSync(out, { recursive: true });
  const server = http.createServer((req, res) => {
    const accountId = req.headers.authorization === 'Bearer wv_local_scan_fixture_b' ? 'account-b' : 'account-a';
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ accountId, links: [], projects: [], versions: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  let app, win;
  const button = name => win.getByRole('button', { name, exact: true });
  const capture = async name => {
    if (out) await win.screenshot({ path: path.join(out, name + '.png') });
  };
  async function launch(profile) {
    app = await _electron.launch({
      executablePath: path.join(root, 'node_modules/electron/dist/electron'),
      args: [root, '--no-sandbox', 'wavi-dev://auth/callback?token=wv_local_scan_fixture_' + profile],
      env: { ...process.env, HOME: home, WAVI_USER_DATA_DIR: path.join(home, profile),
        WAVI_API_BASE_URL: base, WAVI_PUBLIC_URL: base },
    });
    win = await app.firstWindow();
    win.setDefaultTimeout(15000);
    await button('Library').click();
    await button('Refresh library').waitFor();
  }
  const snapshot = () => win.evaluate(async () => {
    const { files, sync, projects } = window.waviAPI;
    const rows = await files.getAll();
    const jobs = (await sync.getQueue()).filter(q => q.type === 'dependency_upload');
    const [project] = await projects.getAll();
    return { files: rows.length, assigned: rows.filter(f => f.project_id === project?.id).length,
      jobs: jobs.length, matched: rows.filter(f => jobs.some(q => q.file_id === f.id && q.project_id === project?.id)).length };
  });
  try {
    const folder = path.join(home, 'Music', 'Glass Harbor Project');
    fs.mkdirSync(path.join(folder, 'Bounces'), { recursive: true });
    fs.mkdirSync(path.join(folder, 'Samples'));
    fs.writeFileSync(path.join(folder, 'Glass Harbor.als'), gzipSync(fs.readFileSync(
      path.join(root, 'electron/projectManifest/fixtures/glass-harbor-mini.als.xml'))));
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(folder, i <= 2 ? 'Bounces' : 'Samples', 'Mix v' + i + '.wav'), sineWav(i * 110));
    }
    await launch('a');
    await app.evaluate(({ ipcMain }) => {
      global.refreshCounts = {};
      for (const channel of ['bounces:getPending', 'activity:getAll']) {
        const read = ipcMain._invokeHandlers.get(channel);
        ipcMain._invokeHandlers.set(channel, (...args) => {
          global.refreshCounts[channel] = (global.refreshCounts[channel] ?? 0) + 1;
          return read(...args);
        });
      }
    });
    const start = Date.now();
    await win.evaluate(p => window.waviAPI.folders.addPath(p, { force: true }), folder);
    await win.getByRole('button', { name: /^Glass Harbor Ableton/ }).waitFor();
    const scan = () => win.evaluate(p => window.waviAPI.folders.rescan(p), folder);
    console.log('initial', await scan(), await snapshot());
    await win.getByRole('button', { name: /^Glass Harbor Ableton/ }).click();
    await button('Compare A/B').waitFor();
    await capture('project');
    console.log('watcher settled ms', Date.now() - start);
    console.log('repeat', await scan());
    // Hidden Activity and File Review should not refetch per watcher event.
    const reads = await app.evaluate(() => global.refreshCounts);
    console.log('background reads', reads);
    assert.ok((reads['bounces:getPending'] ?? 0) <= 2);
    assert.ok((reads['activity:getAll'] ?? 0) <= 4);
    await win.reload();
    await button('Projects').click();
    await button('Sync queue').click();
    await win.getByRole('heading', { name: /^Queue \(/ }).waitFor();
    const settled = await snapshot();
    console.log('after reload', settled);
    await capture('queue');
    assert.equal(await win.evaluate(() => navigator.onLine), false);
    assert.doesNotMatch(await win.locator('body').innerText(), /Up to date/i);
    await win.getByText('Offline — queued', { exact: true }).filter({ visible: true }).waitFor();
    await button('Settings').click();
    await button('Sign out').click();
    await button('Sign in with Wavi').waitFor();
    // Observe the main-process verdict even if the login screen isn't awaiting a callback.
    const verdict = await app.evaluate(async ({ app, BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows().find(w => w.isVisible()).webContents;
      const send = contents.send;
      try {
        return await new Promise(resolve => {
          const timeout = setTimeout(() => resolve('timeout'), 8000);
          contents.send = function (channel, ...args) {
            if (channel === 'auth:error' || channel === 'auth:token-received') {
              clearTimeout(timeout);
              resolve(channel === 'auth:error' ? args[0] : 'unexpected login');
            }
            return send.call(this, channel, ...args);
          };
          app.emit('second-instance', {}, ['wavi-dev://auth/callback?token=wv_local_scan_fixture_b']);
        });
      } finally { contents.send = send; }
    });
    assert.equal(verdict, 'different-profile-account');
    assert.equal(await win.evaluate(async () => Boolean(await window.waviAPI.auth.getToken())), false);
    await capture('bound-profile');
    await app.close();
    await launch('b');
    assert.deepEqual(await snapshot(), { files: 0, assigned: 0, jobs: 0, matched: 0 });
    await capture('separate-profile');
    console.log('B rejected on A, clean separate B profile');
    assert.deepEqual(settled, { files: 5, assigned: 5, jobs: 5, matched: 5 });
  } finally {
    if (app) await app.close();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
