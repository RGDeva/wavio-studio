// Linux: use the Electron prerequisites in e2e/README.md and a disposable
// loopback-only namespace. Start Vite on 5173 after build:electron, then run
// xvfb-run -a node e2e/preferences.e2e.cjs [screenshot-directory].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const sineWav = require('./sineWav.cjs');
const { _electron } = require('playwright');

async function run() {
  assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo'], 'Requires isolated loopback');
  const root = path.resolve(__dirname, '..');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-prefs-'));
  const out = process.argv[2];
  if (out) fs.mkdirSync(out, { recursive: true });
  let online = false;
  let restoreAvailable = false;
  const cloudId = '4dfcbc4e-f19e-4307-b3fb-4c874b4b1300';
  const collaborationRequests = new Map();
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-Desktop-Action, Content-Type');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') return res.end();
    const action = req.headers['x-desktop-action'];
    if (action === 'list-project-activity' || action === 'list-project-contributions') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      return req.on('end', () => {
        const { projectId } = JSON.parse(body);
        collaborationRequests.set(action, projectId);
        if (projectId !== cloudId) return res.writeHead(404).end('{}');
        res.end(JSON.stringify({ accountId: 'acct-local', items: [], pageInfo: { hasMore: false } }));
      });
    }
    if (req.headers['x-desktop-action'] === 'resolve-project-link') {
      if (!restoreAvailable) return res.writeHead(503).end(JSON.stringify({ error: 'Unavailable' }));
      return res.end(JSON.stringify({
        shareId: 'local-share', project: { name: 'Recovered project' }, files: [],
      }));
    }
    if (req.headers['x-desktop-action'] === 'plan') {
      if (!online) return res.writeHead(503).end();
      return res.end(JSON.stringify({
        plan: 'pro', usage: { file_count: 1, total_bytes: 12000 },
        limits: { display_name: 'Local fixture', max_files: 20, max_storage_bytes: 100000 },
      }));
    }
    res.end(JSON.stringify({ accountId: 'acct-local', links: [], versions: [], projects: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  let app;
  try {
    app = await _electron.launch({
      executablePath: path.join(root, 'node_modules/electron/dist/electron'),
      args: [root, '--no-sandbox', 'wavi-dev://auth/callback?token=wv_preferences_fixture'],
      env: { ...process.env, HOME: home, WAVI_USER_DATA_DIR: path.join(home, 'profile'),
        WAVI_API_BASE_URL: base, WAVI_PUBLIC_URL: base },
    });
    const win = await app.firstWindow();
    win.setDefaultTimeout(15000);
    const button = name => win.getByRole('button', { name, exact: true });
    const capture = async name => {
      if (out) await win.screenshot({ path: path.join(out, name + '.png') });
    };
    const checkPausedOffline = async () => {
      await button('Resume Sync').waitFor();
      assert.equal(await win.evaluate(() => navigator.onLine), false);
      assert.equal(await win.evaluate(() => window.waviAPI.sync.isPausedByUser()), true);
      const banner = await win.getByText(/^You are offline/).innerText();
      assert.doesNotMatch(banner, /changes will sync/i);
      assert.match(banner, /resume/i);
    };
    await button('Settings').click();
    await button('Pause Sync').waitFor();
    await capture('preferences');
    assert.equal(await win.getByText(/^(Sync on save|Chunk size|Wavi Studio v1\.0\.0)$/).count(), 0);
    await button('Retry plan').waitFor();
    await capture('offline');
    online = true;
    await button('Retry plan').click();
    await win.getByText('Local fixture').waitFor();
    await win.getByLabel('Max concurrent uploads').selectOption('3');
    await button('Pause Sync').click();
    await checkPausedOffline();
    await win.reload();
    await button('Settings').click();
    await checkPausedOffline();
    await win.locator('select[aria-label="Max concurrent uploads"] option[value="3"]:checked').waitFor({ state: 'attached' });
    await capture('paused');
    await button('Resume Sync').click();
    await button('Pause Sync').waitFor();
    await button('Diagnostics').click();
    await button('Export report').waitFor();
    await capture('diagnostics');
    await button('Library').click();
    const project = path.join(home, 'Music', 'Glass Harbor Project');
    const bounces = path.join(project, 'Bounces');
    fs.mkdirSync(bounces, { recursive: true });
    const fixture = path.join(root, 'electron/projectManifest/fixtures/glass-harbor-mini.als.xml');
    fs.writeFileSync(path.join(project, 'Glass Harbor.als'), gzipSync(fs.readFileSync(fixture)));
    await win.evaluate(folder => window.waviAPI.folders.addPath(folder, { force: true }), project);
    const openProject = () => win.getByRole('button', { name: /^Glass Harbor Ableton/ }).click();
    await openProject();
    await button('Sync changes').click();
    await win.getByText(/^Queued/).first().waitFor();
    await capture('checkpoint');
    await button('Share').click();
    await button('Review').click();
    await button('Save private draft').click();
    await win.getByText(/draft saved/).waitFor();
    await capture('draft');
    await button('Close share sheet').click();

    // Both renders arrive while the project stays open.
    fs.writeFileSync(path.join(bounces, 'Glass Harbor Mix v1.wav'), sineWav(220, 8));
    fs.writeFileSync(path.join(bounces, 'Glass Harbor Mix v2.wav'), sineWav(440, 8, 0.15));
    await button('Compare A/B').click();
    assert.doesNotMatch(await win.locator('body').innerText(), /No render/i);
    await win.getByText('Queued · Local render detected').waitFor();
    await win.getByLabel('Version A/B player').press('b');
    assert.equal(await button('B').getAttribute('aria-pressed'), 'true');
    await button('Play comparison').click();
    await button('Pause comparison').waitFor();
    await win.waitForFunction(() => Number(document.querySelector('[aria-label="Comparison timeline"]').value) > 0.15);
    await button('Pause comparison').click();
    await win.getByRole('switch', { name: 'Loudness Match' }).click();
    await capture('comparison');
    const picks = () => win.getByRole('combobox', { name: /^Version [AB]/ }).evaluateAll(nodes => nodes.map(node => node.value));
    const original = await picks();
    assert.equal(original.length, 2);
    fs.writeFileSync(path.join(bounces, 'Glass Harbor Mix v3.wav'), sineWav(660));
    await win.getByRole('option', { name: 'Glass Harbor Mix v3.wav' }).first().waitFor({ state: 'attached' });
    assert.deepEqual(await picks(), original);
    await win.reload();
    await win.getByLabel('Search library').fill('Mix v2');
    await button('Glass Harbor Mix v2.wav').waitFor();
    assert.equal(await button('Glass Harbor Mix v1.wav').count(), 0);
    await capture('filtered');
    await win.getByLabel('Search library').fill('');
    await button('Advanced search').click();
    const search = win.getByPlaceholder('Search by name, BPM, key, project…');
    await search.fill('Mix v2');
    await button('MP3').click();
    // Wait past the 280ms typing debounce to catch stale unfiltered results.
    await win.waitForTimeout(600);
    await capture('advanced-filter');
    await win.getByText('No results for "Mix v2"').waitFor({ timeout: 2000 });
    await button('WAV').click();
    await win.getByText('Glass Harbor Mix v2.wav', { exact: true }).filter({ visible: true }).first().waitFor();
    await search.fill('Mix');
    await search.locator('..').getByRole('button').click();
    await win.waitForTimeout(600);
    assert.equal(await win.getByTitle('Reveal in Finder').filter({ visible: true }).count(), 0);
    await button('Browse').click();
    await openProject();
    await button('Share').click();
    await win.getByRole('button', { name: 'Review', pressed: true }).waitFor();
    await win.getByText('Queued · Local render detected').waitFor({ state: 'attached' });
    await win.getByText(/Local renders do not update published mixes/).waitFor();
    await capture('share-warning');
    await button('Close share sheet').click();
    const tab = name => win.getByRole('tab', { name, exact: true }).click();
    await tab('Versions');
    await win.getByText('Sync this project to view contributions.').waitFor({ timeout: 2000 });
    await tab('Activity');
    await win.getByText('Sync this project to view collaborator activity.').waitFor();
    await win.getByText('This device', { exact: true }).waitFor();
    assert.equal(collaborationRequests.size, 0);
    await capture('local-activity');

    // Simulate a synced copy without uploading the local project.
    await app.evaluate(({ ipcMain }, cloudId) => {
      const getProjects = ipcMain._invokeHandlers.get('projects:getAll');
      ipcMain._invokeHandlers.set('projects:getAll', async (...args) =>
        (await getProjects(...args)).map(p => ({ ...p, cloud_id: cloudId, sync_status: 'synced' })));
    }, cloudId);
    await win.reload();
    await button('Library').click();
    await openProject();
    await tab('Versions');
    await win.getByText('No contributions', { exact: true }).waitFor();
    await tab('Activity');
    await win.getByText('No collaborator activity yet').waitFor();
    assert.equal(collaborationRequests.get('list-project-contributions'), cloudId);
    assert.equal(collaborationRequests.get('list-project-activity'), cloudId);
    await capture('synced-activity');
    await app.evaluate(({ ipcMain }) => {
      let pending = [{ id: 'suggestion', file_ids: [], relationship: 'same_project', confidence: 0.9, signals: {} }];
      ipcMain._invokeHandlers.set('association:getPending', () => pending);
      ipcMain._invokeHandlers.set('association:reject', (_event, id) => {
        pending = pending.filter(item => item.id !== id);
        return { ok: true };
      });
    });
    const pendingCount = () => win.evaluate(async () => (await window.waviAPI.association.getPending()).length);
    const openReview = async () => {
      await win.getByRole('button', { name: /^Projects/ }).first().click();
      await button('File review').click();
      await button('Defer').waitFor();
    };
    await openReview();
    await button('Defer').click();
    await button('Defer').waitFor({ state: 'hidden' });
    assert.equal(await pendingCount(), 1, 'Defer must not reject the suggestion');
    await capture('deferred');
    await button('Library').click();
    await openReview();
    await button('Reject').click();
    await win.getByText('Group rejected').waitFor();
    assert.equal(await pendingCount(), 0);
    await button('All projects').click();
    const drop = paths => win.getByTitle('Sync now', { exact: true }).evaluate((target, paths) => {
      const dataTransfer = new DataTransfer();
      for (const filePath of paths) {
        const file = new File([], filePath.split('/').pop());
        Object.defineProperty(file, 'path', { value: filePath });
        dataTransfer.items.add(file);
      }
      for (const type of ['dragover', 'drop']) {
        target.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
      }
    }, paths);
    const audio = path.join(home, 'Drop.wav');
    const session = path.join(project, 'Glass Harbor.als');
    await drop([session]);
    await win.getByText(/Imported 0 of 1.*watched folder/).waitFor({ timeout: 2500 });
    await drop([path.join(home, 'missing.wav')]);
    await win.getByText('Imported 0 of 1.', { exact: true }).waitFor();
    fs.writeFileSync(audio, sineWav(310, 1));
    await drop([audio, session]);
    await win.getByText(/Imported 1 of 2.*watched folder/).waitFor();
    await capture('mixed-drop');
    await button('Settings').click();
    await button('Preferences').click();
    await button('Sign out').click();
    await button('Sign in with Wavi').waitFor();
    await win.reload();
    await button('Sign in with Wavi').waitFor();
    await capture('signed-out');
    await app.evaluate(({ app }) => {
      app.emit('second-instance', {}, ['wavi-dev://open-project?share=local-share']);
    });
    await button('Try again').waitFor();
    await capture('restore-outage');
    restoreAvailable = true;
    await button('Try again').click();
    await button('Choose Destination & Restore').waitFor();
    await capture('restore-retry');
    await win.getByRole('heading', { name: 'Recovered project' }).waitFor({ timeout: 2000 });
  } finally {
    if (app) await app.close();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
