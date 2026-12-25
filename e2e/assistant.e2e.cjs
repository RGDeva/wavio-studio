// Drives the real Wavi Studio window signed in against e2e/mock-api.cjs: indexes a fixture
// Ableton project from a disposable HOME, then types each command into the Agent composer and
// saves the composer text and a screenshot per command. See e2e/README.md.
const path = require('path'), fs = require('fs');
const { MOCK_PORT, AGENT, sineWav, buildFixture, launchApp, addFolders, dropBounces, writeLiveSet } = require('./lib.cjs');
const DEFAULT_COMMANDS = ['Summarize this session.', 'Which plugins am I missing?', 'What\'s stopping this from opening in FL Studio?',
  'Prepare this session.', 'What did Maya and Jordan change?', 'Create a private link, actually never mind.', 'Find the latest version.',
  'What samples would work here?', 'Find me a kick that fits.', 'Can I rebuild the vocal chain in FL Studio?', 'Share the vocal chain.', 'approve:',
  'Check Lead Vox.wavi-recipe.json for REAPER', 'Check the latest mix', 'Is this mix ready for Spotify?', 'Compare my mix to Pad Warm Loop 140', 'Which vocal takes clipped?', 'Review the vocal takes', 'Compare this mix to the last version', 'Did the new bounce get louder?', 'Make a session report', 'approve:', 'Get this ready for my mix engineer', 'approve:', 'Is this master ready to deliver?', 'Is the bounce ready to send to mastering?', 'Are my stems ready to send?', 'What did Wavi notice?'];
(async () => {
  const appDir = process.argv[2], out = process.argv[3];
  const { home, project, library } = buildFixture(appDir, out);
  const { app, win, logs } = await launchApp(appDir, out, home);
  await win.screenshot({ path: path.join(out, '01-signed-in.png') });
  await addFolders(win, [project, library]);
  await win.waitForTimeout(8000);
  await win.screenshot({ path: path.join(out, '02-project.png') });
  // A bounce lands while Studio is open, as it would when the producer renders from the DAW.
  // Hot enough to clip so Mix Check has something real to report.
  if (!process.env.E2E_SKIP_BOUNCE) {
    await dropBounces(win, project);
    const hint = await win.locator(AGENT).innerText().catch(() => '');
    console.log('HINT', hint.replace(/\s+/g, ' ').slice(0, 300));
    await win.locator(AGENT).screenshot({ path: path.join(out, '03-bounce-hint.png') });
    // The measured bounce also makes Studio rank the producer's own library against the 92 BPM set in
    // the background. Two library loops are tagged 92 BPM, so a sample hint waits below the bounce hint;
    // dismissing the bounce hint shows it. Nothing is downloaded or moved.
    if (!process.env.E2E_SKIP_SAMPLES) {
      // Each dismissed bounce hint can reveal the next one (v3, then v2), so dismiss until the sample hint shows.
      const SAMPLE_HINT = /samples in your library fit/;
      for (let dismissed = 0; dismissed < 4; dismissed++) {
        const shown = await win.waitForFunction(sel => /samples in your library fit/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 5000 }).then(() => true, () => false);
        if (shown) break;
        await win.locator(`${AGENT} button[aria-label="Dismiss hint"]`).first().click({ timeout: 2000 }).catch(() => undefined);
      }
      const sampleHint = await win.locator(AGENT).innerText().catch(() => '');
      if (!SAMPLE_HINT.test(sampleHint)) console.log('SAMPLE-HINT-MISSING: no sample hint appeared after dismissing the bounce hints');
      console.log('SAMPLE-HINT', sampleHint.replace(/\s+/g, ' ').slice(0, 300));
      await win.locator(AGENT).screenshot({ path: path.join(out, '03b-sample-hint.png') });
    }
  }
  // The producer exports stems into a new folder, one file at a time as a DAW writes them.
  // Studio waits until the folder is quiet, runs Stem Check in the background and offers the result.
  // Quarter-second mono files keep this tiny; Pad is silent so the check has a warning to report.
  if (!process.env.E2E_SKIP_STEMS) {
    const stemsDir = path.join(project, 'Stems 2');
    fs.mkdirSync(stemsDir, { recursive: true });
    for (const [name, audio] of [['Bass.wav', sineWav(110, 0.25)], ['Drums.wav', sineWav(220, 0.25)], ['Pad.wav', sineWav(330, 0.25, 0)]]) {
      fs.writeFileSync(path.join(stemsDir, name), audio);
      await win.waitForTimeout(300);
    }
    await win.waitForFunction(sel => /New stems/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 30000 }).catch(() => undefined);
    const stemHint = await win.locator(AGENT).innerText().catch(() => '');
    console.log('STEM-HINT', stemHint.replace(/\s+/g, ' ').slice(0, 300));
    await win.locator(AGENT).screenshot({ path: path.join(out, '05-stem-hint.png') });
  }
  // A master lands in Bounces. Studio treats it as a master by its name, measures it once like any
  // bounce and runs check_delivery's default checks on that same measurement. It is mono, 16-bit and
  // driven into clipping, so it fails channels, clipping and true peak for distribution (16-bit alone
  // is only a warning), and the hint names two failures and counts the third.
  if (!process.env.E2E_SKIP_MASTER) {
    // A gap longer than the hint burst window, so the master is news of its own and not part of the stem export.
    await win.waitForTimeout(5000);
    // Written outside the watched folders, dated before the v2 mix and then moved in, so the commands
    // below still pick Mix v3 as the latest render and compare v3 with v2, as in earlier recorded runs.
    const staged = path.join(out, 'Glass Harbor Master.wav');
    // Its own audio: a byte-identical copy of Mix v3 is, correctly, the same render already measured.
    fs.writeFileSync(staged, sineWav(523, 10, 1.2));
    fs.mkdirSync(path.join(project, 'Bounces'), { recursive: true });
    const v2 = path.join(project, 'Bounces', 'Glass Harbor Mix v2.wav');
    const earlier = new Date((fs.existsSync(v2) ? fs.statSync(v2).mtimeMs : Date.now()) - 60_000);
    fs.utimesSync(staged, earlier, earlier);
    fs.renameSync(staged, path.join(project, 'Bounces', 'Glass Harbor Master.wav'));
    const MASTER_HINT = /Master\.wav, .*Delivery \(distribution\)/;
    await win.waitForFunction(sel => /Master\.wav, .*Delivery \(distribution\)/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 30000 }).catch(() => undefined);
    const masterHint = await win.locator(AGENT).innerText().catch(() => '');
    console.log('MASTER-HINT', masterHint.replace(/\s+/g, ' ').slice(0, 400));
    await win.locator(AGENT).screenshot({ path: path.join(out, '07-master-hint.png') });
    // Required, unlike the other hints: this step is the only end-to-end proof that a failing master
    // is flagged. Keep the log and screenshot, close the app, and fail the run through the catch below.
    if (!MASTER_HINT.test(masterHint.replace(/\s+/g, ' '))) {
      fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
      await app.close().catch(() => undefined);
      throw new Error('MASTER-HINT-MISSING: no delivery failure appeared in the master hint');
    }
  }
  // The producer records another vocal take while Studio is open, with the gain too hot. The file
  // grows in chunks the way a DAW writes a recording. Studio waits until its size holds, measures it
  // the way Take Review does in the background and offers the problem. A clean take would send nothing.
  // A clipped take ranks above the stem hint, so it shows without dismissing anything.
  if (!process.env.E2E_SKIP_TAKES) {
    const takePath = path.join(project, 'Recordings', 'Lead Vox take 5.wav');
    const recorded = sineWav(330, 4, 1.2);
    const chunk = Math.ceil(recorded.length / 4);
    fs.writeFileSync(takePath, recorded.subarray(0, chunk));
    for (let at = chunk; at < recorded.length; at += chunk) {
      await win.waitForTimeout(1000);
      fs.appendFileSync(takePath, recorded.subarray(at, at + chunk));
    }
    await win.waitForFunction(sel => /Clipped: Lead Vox take 5/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 45000 }).catch(() => undefined);
    const takeHint = await win.locator(AGENT).innerText().catch(() => '');
    if (!/Clipped: Lead Vox take 5/.test(takeHint)) console.log('TAKE-HINT-MISSING: no take hint appeared for the clipped take');
    console.log('TAKE-HINT', takeHint.replace(/\s+/g, ' ').slice(0, 300));
    await win.locator(AGENT).screenshot({ path: path.join(out, '06-take-hint.png') });
  }
  // A collaborator leaves a timestamped note on the published Glass Harbor v3 while Studio is open.
  // Studio already checks published review notes every 20 seconds; its first answer for a project is a
  // baseline, so the run waits for that read before adding the note, then waits for the note hint.
  if (!process.env.E2E_SKIP_NOTES) {
    const notes = async body => {
      const res = await fetch(`http://127.0.0.1:${MOCK_PORT}/__e2e/notes`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wv_e2e_local_only' }, body: JSON.stringify(body) });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    let baseline = false;
    for (let waited = 0; waited < 90_000 && !baseline; waited += 2000) {
      const status = await notes({ action: 'status', projectName: 'Glass Harbor' });
      baseline = status.status === 200 && status.data.reads > 0;
      if (!baseline) await win.waitForTimeout(2000);
    }
    if (!baseline) console.log('NOTE-BASELINE-MISSING: Studio never read the published review notes for Glass Harbor');
    else console.log('NOTE-ADDED', JSON.stringify((await notes({ action: 'add', projectName: 'Glass Harbor', versionNumber: 3, author: 'Maya',
      text: 'vocal too loud in the chorus', timestampSeconds: 72 })).status));
    const NOTE_HINT = /Maya left a note on .*\(published v3\): 1:12 .vocal too loud in the chorus.\. Play 1:12\?/;
    // Earlier hints may still be up (a clipped take ranks above notes), so dismiss until it shows.
    for (let tries = 0; baseline && tries < 8; tries++) {
      const shown = await win.waitForFunction(sel => /Maya left a note on/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 8000 }).then(() => true, () => false);
      if (shown) break;
      await win.locator(`${AGENT} button[aria-label="Dismiss hint"]`).first().click({ timeout: 2000 }).catch(() => undefined);
    }
    const noteHint = (await win.locator(AGENT).innerText().catch(() => '')).replace(/\s+/g, ' ');
    console.log('NOTE-HINT', noteHint.slice(0, 400));
    await win.locator(AGENT).screenshot({ path: path.join(out, '08-note-hint.png') });
    // Required, like the master hint: the only end-to-end proof that a collaborator's note reaches the composer.
    if (!NOTE_HINT.test(noteHint)) {
      fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
      await app.close().catch(() => undefined);
      throw new Error('NOTE-HINT-MISSING: no hint appeared for the collaborator note on Glass Harbor v3');
    }
    // Details: clicking the hint only fills the input; the producer sends it. Studio then runs play_section
    // on the note's published version at the note's moment. No DAW runs here, so the honest outcome is the
    // browser handoff: "Sent to browser · Wavi requested mix v3 at 1:12. Press Play in the player. Playback
    // isn’t verified." (playerHandoffReceipt in src/lib/agentIntent.ts). The harness records the player URL
    // in place of shell.openExternal so no real browser opens, then puts the real one back before the
    // commands below, so their results are as before.
    const stubbed = await app.evaluate(({ shell }) => {
      const g = globalThis;
      if (!g.__waviE2eOpenExternal) {
        g.__waviE2eOpenExternal = shell.openExternal;
        g.__waviE2eOpened = [];
        shell.openExternal = async url => { g.__waviE2eOpened.push(String(url)); };
      }
      return shell.openExternal !== g.__waviE2eOpenExternal;
    }).catch(() => false);
    if (!stubbed) console.log('NOTE-DETAILS-STUB-MISSING: the real shell.openExternal will be used');
    await win.locator(`${AGENT} button`, { hasText: 'Maya left a note on' }).first().click({ timeout: 5000 }).catch(() => undefined);
    const filled = await win.inputValue('#wavi-agent-input').catch(() => '');
    console.log('NOTE-DETAILS-FILL', JSON.stringify(filled));
    if (/^Play from 1:12( in Glass Harbor)?$/.test(filled)) {
      await win.click('button[aria-label="Run command"]');
      await win.waitForFunction(sel => /^(Sent to browser|Verified|Not found|Not available|Failed|Needs detail|Needs choice|Unsupported)\b/
        .test(document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? ''), AGENT, { timeout: 20000 }).catch(() => undefined);
    }
    const receipt = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    // The receipt's evidence (the published version id) sits in the collapsed Execution receipts list.
    const evidence = await win.evaluate(sel => document.querySelector(`${sel} details li`)?.textContent ?? '', AGENT).catch(() => '');
    const opened = await app.evaluate(({ shell }) => {
      const g = globalThis;
      const urls = g.__waviE2eOpened || [];
      if (g.__waviE2eOpenExternal) { shell.openExternal = g.__waviE2eOpenExternal; delete g.__waviE2eOpenExternal; delete g.__waviE2eOpened; }
      return urls;
    }).catch(() => []);
    console.log('NOTE-DETAILS', receipt.slice(0, 300), '| evidence', evidence.replace(/\s+/g, ' ').slice(0, 300), '| opened', JSON.stringify(opened));
    await win.locator(AGENT).screenshot({ path: path.join(out, '09-note-details.png') });
    // Required: the only end-to-end proof that Details plays the note's moment on the note's version.
    // The receipt must be play_section's browser handoff for v3 at 1:12, its evidence the mock's v3 id, and,
    // when the URL was recorded, exactly one player URL for v3 at 72 s.
    const NOTE_DETAILS = /^Sent to browser · Wavi requested mix v3 at 1:12\. Press Play in the player\. Playback isn.t verified\.$/;
    const detailsOk = NOTE_DETAILS.test(receipt) && /Evidence: pv-e2e-3\b/.test(evidence)
      && (!stubbed || (opened.length === 1 && /\/project-link\/e2e-v3\?t=72$/.test(opened[0])));
    if (!detailsOk) {
      fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
      await app.close().catch(() => undefined);
      throw new Error(`NOTE-DETAILS-WRONG: expected play_section's browser handoff for v3 at 1:12, got "${receipt.slice(0, 200)}"`);
    }
    // Sending the filled command settles the note hint. Dismiss it only if it is somehow still up, so it
    // does not outrank the missing-items hint the save step below waits for, and no other hint is dismissed.
    if (/Maya left a note on/.test(await win.locator(AGENT).innerText().catch(() => ''))) {
      await win.locator(`${AGENT} button[aria-label="Dismiss hint"]`).first().click({ timeout: 2000 }).catch(() => undefined);
    }
  }
  // The fix list, asked once everything above has landed: it ranks only what Studio already measured
  // or read (the master's delivery failures, Maya's open note, take 5) and measures nothing new.
  // A separate step, like NOTE-DETAILS, so the 28 transcript commands and their counts stay as they are.
  if (!process.env.E2E_SKIP_FIX_LIST) {
    await win.fill('#wavi-agent-input', 'What should I fix next?');
    await win.click('button[aria-label="Run command"]');
    await win.waitForFunction(sel => /^(Verified|Not found|Not available|Failed|Needs detail|Needs choice|Unsupported)\b/
      .test(document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? ''), AGENT, { timeout: 20000 }).catch(() => undefined);
    const fixList = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    console.log('FIX-LIST', fixList.slice(0, 900));
    await win.locator(AGENT).screenshot({ path: path.join(out, '10-fix-list.png') });
    // Reported, not fatal: the master and take steps can be skipped, and then the list is honestly shorter.
    const expected = [/Glass Harbor Master\.wav, delivery \(distribution\)/, /Maya's note on published v3/, /Lead Vox take 5/];
    const absent = expected.filter(pattern => !pattern.test(fixList)).map(String);
    if (absent.length) console.log('FIX-LIST-INCOMPLETE', absent.join(' '));
  }
  // The return digest: the producer opens another project and comes back to Glass Harbor. Studio offers one
  // quiet hint built from the same fix list as above ("Back on Glass Harbor: N things open, most urgent: ...
  // Fix list?"). It measures nothing. A second, empty project is indexed here so there is somewhere to go;
  // it has nothing open, so it gets no digest. The digest holds off for a minute after another hint for
  // Glass Harbor (the note hint above), so the switch is retried until that window has passed; a held-back
  // digest is not spent. A separate step, so the 28 transcript commands and their counts stay as they are.
  if (!process.env.E2E_SKIP_DIGEST) {
    const other = path.join(home, 'Music', 'Night Drive Project');
    fs.mkdirSync(other, { recursive: true });
    fs.copyFileSync(path.join(project, 'Glass Harbor.als'), path.join(other, 'Night Drive.als'));
    await addFolders(win, [other]);
    const PICKER = 'select[aria-label="Command project"]';
    await win.waitForFunction(sel => [...(document.querySelector(sel)?.options ?? [])].some(option => /Night Drive/.test(option.textContent ?? '')), PICKER, { timeout: 30000 }).catch(() => undefined);
    const optionFor = name => win.evaluate(([sel, wanted]) => [...(document.querySelector(sel)?.options ?? [])].find(option => option.textContent?.includes(wanted))?.value ?? '', [PICKER, name]);
    const glass = await optionFor('Glass Harbor'), night = await optionFor('Night Drive');
    const digestText = () => win.evaluate(sel => [...document.querySelectorAll(`${sel} button`)].map(button => button.textContent ?? '')
      .find(text => /^Back on Glass Harbor: /.test(text)) ?? '', AGENT).catch(() => '');
    let digest = '';
    for (let tries = 0; glass && night && !digest && tries < 12; tries++) {
      await win.selectOption(PICKER, night);
      await win.waitForTimeout(1500);
      await win.selectOption(PICKER, glass);
      digest = await win.waitForFunction(sel => [...document.querySelectorAll(`${sel} button`)].some(button => /^Back on Glass Harbor: /.test(button.textContent ?? '')),
        AGENT, { timeout: 8000 }).then(digestText, () => '');
    }
    await win.locator(AGENT).screenshot({ path: path.join(out, '11-return-digest.png') });
    if (!/^Back on Glass Harbor: \d+ things? open, most urgent: .+ Fix list\?$/.test(digest)) {
      console.log('DIGEST-HINT-MISSING');
      fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
      await app.close().catch(() => undefined);
      throw new Error('DIGEST-HINT-MISSING: no return digest appeared after switching back to Glass Harbor');
    }
    console.log('DIGEST-HINT', digest);
    // Details only fills the fix list question; nothing runs. The input is cleared again so the commands
    // below start from an empty composer, and the digest is dismissed so it does not outrank the save hint.
    await win.locator(`${AGENT} button`, { hasText: 'Back on Glass Harbor' }).first().click({ timeout: 5000 }).catch(() => undefined);
    console.log('DIGEST-DETAILS-FILL', JSON.stringify(await win.inputValue('#wavi-agent-input').catch(() => '')));
    await win.fill('#wavi-agent-input', '');
    await win.locator(`${AGENT} button[aria-label="Dismiss hint"]`).first().click({ timeout: 2000 }).catch(() => undefined);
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
    writeLiveSet(appDir, project);
    await win.waitForFunction(() => /missing item/.test(document.querySelector('section[aria-label="Wavi Agent"]')?.textContent ?? ''), null, { timeout: 25000 }).catch(() => undefined);
    const saved = await win.locator('section[aria-label="Wavi Agent"]').innerText().catch(() => '');
    console.log('SAVE-HINT', saved.replace(/\s+/g, ' ').slice(0, 300));
    await win.locator('section[aria-label="Wavi Agent"]').screenshot({ path: path.join(out, '04-missing-hint.png') });
  }
  // Note follow-up: the producer publishes Glass Harbor from Studio, Maya leaves a note on that published
  // version, the producer bounces a quieter mix and asks "Did I address Maya's note?". Studio compares the
  // file it published with the new bounce around the note's moment and reports measurements only.
  // Last, after the transcript commands and the save, so nothing above changes: uploads and publishing
  // are off in the mock until this step turns them on (POST /__e2e/sync, harness only).
  if (!process.env.E2E_SKIP_FOLLOWUP) {
    const fail = async message => {
      console.log(message.split(':')[0]);
      fs.writeFileSync(path.join(out, 'transcript.txt'), transcript.join('\n'));
      fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
      await app.close().catch(() => undefined);
      throw new Error(message);
    };
    const harness = async (route, body) => {
      const res = await fetch(`http://127.0.0.1:${MOCK_PORT}${route}`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wv_e2e_local_only' }, body: JSON.stringify(body) });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    await harness('/__e2e/sync', { action: 'enable' });
    // A dedicated preview at the project root (preview.wav or bounce.wav is what a publish uses as its
    // preview), 90 s so Maya's note at 1:12 falls inside it.
    fs.writeFileSync(path.join(project, 'bounce.wav'), sineWav(440, 90, 0.5));
    const projectId = await win.evaluate(async () => (await window.waviAPI.projects.getAll()).find(p => /Glass Harbor/.test(p.project_name))?.id ?? '');
    // The producer's own steps, through the same IPC the UI buttons use: save a checkpoint so the Live Set
    // syncs, "Sync This Project", then Publish Version once the set and the preview are synced.
    let published = null, lastError = '';
    for (let waited = 0; projectId && !published && waited < 330_000; waited += 5000) {
      const state = await win.evaluate(async id => {
        await window.waviAPI.project.saveCheckpoint(id).catch(() => undefined);
        await window.waviAPI.sync.prioritizeProject(id, { force: true }).catch(() => undefined);
        const files = await window.waviAPI.files.getByProject(id);
        const preview = files.find(f => f.file_name === 'bounce.wav');
        const row = await window.waviAPI.projects.getById(id);
        return { preview: preview?.sync_status === 'synced' && !!preview.cloud_asset_id, project: !!row?.project_asset_id };
      }, projectId).catch(e => ({ error: e.message }));
      if (state.preview && state.project) {
        const result = await win.evaluate(id => window.waviAPI.project.publishVersion({ localProjectId: id }), projectId).catch(e => ({ error: e.message }));
        if (result?.versionId) published = result;
        else lastError = result?.error ?? 'no version';
      } else lastError = JSON.stringify(state);
      if (!published) await win.waitForTimeout(5000);
    }
    console.log('PUBLISHED', published ? `v${published.versionNumber} ${published.fileCount} files` : `none (${lastError})`);
    if (!published) await fail(`FOLLOWUP-MISSING: Glass Harbor could not be published through Studio (${lastError})`);
    const added = await harness('/__e2e/notes', { action: 'add', projectName: 'Glass Harbor', versionId: published.versionId, author: 'Maya',
      text: 'vocal too loud in the chorus', timestampSeconds: 72 });
    console.log('FOLLOWUP-NOTE', added.status);
    // The producer pulls the vocal down and bounces again under a new name: quieter overall, as measured.
    fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v5.wav'), sineWav(440, 90, 0.2));
    // Studio indexes it once the size has settled and its metadata is read; the follow-up uses that row.
    let indexed = false;
    for (let waited = 0; !indexed && waited < 90_000; waited += 2000) {
      indexed = await win.evaluate(async id => (await window.waviAPI.files.getByProject(id)).some(f => f.file_name === 'Glass Harbor Mix v5.wav'), projectId).catch(() => false);
      if (!indexed) await win.waitForTimeout(2000);
    }
    const hinted = await win.waitForFunction(sel => /Mix v5\.wav, .*LUFS/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 30000 })
      .then(() => 'hint shown', e => `no hint (${String(e.message).split('\n')[0].slice(0, 80)})`);
    console.log('FOLLOWUP-BOUNCE', indexed ? 'indexed' : 'not indexed', hinted);
    // Follow-up hint: once Bounce Insight has measured Mix v5, Studio runs note_followup's comparison for
    // Maya's open note in the background and offers one quiet line that replaces the plain bounce hint.
    // Its notes read reuses one Studio made in the last 20 s or waits for that floor, so allow for it.
    if (!process.env.E2E_SKIP_FOLLOWUP_HINT) {
      const shown = await win.waitForFunction(sel => /after Maya's note at/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 120000 })
        .then(() => true, () => false);
      const line = win.locator(`${AGENT} button`, { hasText: "after Maya's note at" }).first();
      const followupHint = shown ? (await line.innerText().catch(() => '')).replace(/\s+/g, ' ').trim() : '';
      console.log('FOLLOWUP-HINT', followupHint || '(none)');
      await win.locator(AGENT).screenshot({ path: path.join(out, '11b-followup-hint.png') });
      const FOLLOWUP_HINT = /^Glass Harbor Mix v5\.wav after Maya's note at 1:12: that section is \d+\.\d LU quieter than v\d+(?: \([a-z ,]+\))?\. Draft a reply\?$/;
      if (!FOLLOWUP_HINT.test(followupHint) || /resolved|\/Users\/|[\\/]home[\\/]/.test(followupHint)) {
        await fail(`FOLLOWUP-HINT-MISSING: no follow-up hint for Mix v5 and Maya's note, got "${followupHint.slice(0, 300)}"`);
      }
      // Details only fills the composer; nothing runs until the producer sends it.
      await line.click({ timeout: 5000 }).catch(() => undefined);
      const filled = await win.inputValue('#wavi-agent-input').catch(() => '');
      console.log(`FOLLOWUP-HINT-DETAILS-FILL "${filled}"`);
      if (filled !== "Draft a reply to Maya's note") await fail(`FOLLOWUP-HINT-MISSING: Details filled "${filled}"`);
      await win.fill('#wavi-agent-input', '');
    }
    await win.fill('#wavi-agent-input', "Did I address Maya's note?");
    await win.click('button[aria-label="Run command"]');
    await win.waitForFunction(sel => /^(Verified|Not found|Not available|Failed|Needs detail|Needs choice|Unsupported)\b/
      .test(document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? ''), AGENT, { timeout: 60000 }).catch(() => undefined);
    const followup = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    console.log('FOLLOWUP', followup.slice(0, 700));
    await win.locator(AGENT).screenshot({ path: path.join(out, '12-note-followup.png') });
    // Required: a verified receipt with a measured comparison around 1:12, and none of the claims Wavi must not make.
    const FOLLOWUP = /^Verified\b.*Around 1:12 \(1:00 to 1:24\), Glass Harbor Mix v5\.wav is \d+\.\d LU quieter than bounce\.wav, the file Studio published as v\d+, and its true peak is \d+\.\d dB lower\. Wavi can.t hear individual instruments; listen to confirm\./;
    if (!FOLLOWUP.test(followup) || /\bis resolved\b|\/Users\/|[\\/]home[\\/]/.test(followup)) await fail(`FOLLOWUP-MISSING: no verified measured receipt, got "${followup.slice(0, 300)}"`);
    // Reply draft: the same facts worded as a reply the producer sends themselves. Nothing is sent; the
    // draft must carry the LU figure FOLLOWUP measured and no path. Not one of the 28 transcript commands.
    if (!process.env.E2E_SKIP_REPLY_DRAFT) {
      const measuredLu = /is (\d+\.\d) LU quieter than bounce\.wav/.exec(followup)?.[1];
      await win.fill('#wavi-agent-input', "Draft a reply to Maya's note");
      await win.click('button[aria-label="Run command"]');
      // The line still shows FOLLOWUP's Verified receipt until this one lands, so wait for the draft's own words.
      await win.waitForFunction(sel => {
        const line = document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? '';
        return /^Verified\b.*Draft only/.test(line) || /^(Not found|Not available|Failed|Needs detail|Needs choice|Unsupported)\b/.test(line);
      }, AGENT, { timeout: 60000 }).catch(() => undefined);
      const replied = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      const draft = /\u201c(Hey Maya,.*? now\?)\u201d/.exec(replied)?.[1] ?? '';
      console.log('REPLY-DRAFT', draft || replied.slice(0, 400));
      await win.locator(AGENT).screenshot({ path: path.join(out, '13-reply-draft.png') });
      if (!/^Verified\b/.test(replied) || !measuredLu || !draft.includes(`${measuredLu} LU quieter than v`)
        || !/Draft only\. Wavi didn.t send it\./.test(replied) || /\/Users\/|[\\/]home[\\/]|sha256/.test(replied)
        // The closing question is neutral: it quotes Maya's note and never asks whether it is fixed.
        || !/ What do you think about \u201cvocal too loud in the chorus\u201d now\?$/.test(draft) || /\bfix(?:ed|es)?\b/i.test(draft)) {
        await fail(`REPLY-DRAFT-MISSING: no verified draft with ${measuredLu ?? 'the measured'} LU, got "${replied.slice(0, 300)}"`);
      }
      // Copy is local: the draft goes to this computer's clipboard. Under xvfb the clipboard may not be
      // readable, which is reported, not failed.
      const copy = win.locator(`${AGENT} button[aria-label="Copy draft reply"]`);
      if (await copy.count()) {
        await copy.first().click({ timeout: 5000 }).catch(() => undefined);
        await win.waitForTimeout(500);
        const clip = await app.evaluate(({ clipboard }) => clipboard.readText()).catch(() => '');
        console.log(clip === draft ? 'REPLY-COPIED' : `REPLY-COPY-UNVERIFIED (${clip ? 'clipboard differs' : 'clipboard not readable'})`);
      } else console.log('REPLY-COPY-UNVERIFIED (no Copy button)');
    }
    // Send check: the newest full render's checklist before it goes to Maya. Read-only and sends nothing;
    // every line is checked or "not checked" with a reason. Not one of the 28 transcript commands.
    if (!process.env.E2E_SKIP_SEND_CHECK) {
      await win.fill('#wavi-agent-input', 'Is Glass Harbor ready to send to Maya?');
      await win.click('button[aria-label="Run command"]');
      await win.waitForFunction(sel => {
        const line = document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? '';
        return /^Verified\b.*Wavi didn.t send or publish anything/.test(line) || /^(Not found|Not available|Failed|Needs detail|Needs choice|Unsupported)\b/.test(line);
      }, AGENT, { timeout: 120000 }).catch(() => undefined);
      const checked = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      const body = checked.replace(/^Verified \u00b7 /, '');
      const parts = body.split(/ (?=(?:Levels|Delivery Check \(distribution\)|Collaborator notes|Maya's notes|Missing plugins or files|Published): |Wavi can.t hear individual instruments)/);
      const items = parts.slice(1).filter(part => !/^Wavi can.t hear/.test(part));
      console.log('SEND-CHECK', parts[0] || checked.slice(0, 300));
      for (const item of items) console.log('SEND-CHECK-LINE', item);
      const next = /Next: (.*)$/.exec(body)?.[1];
      if (next) console.log('SEND-CHECK-NEXT', next);
      await win.locator(AGENT).screenshot({ path: path.join(out, '14-send-check.png') });
      const head = /^Glass Harbor Mix v5\.wav(?:: \d+ things? to check before you send it to Maya\.|: nothing to check in what Wavi could check, but Wavi couldn.t check .+, so it can.t say it.s ready to send\.| looks ready to send to Maya: every check Wavi ran came back clean\.)$/;
      const unclean = items.some(item => /^[^:]+: (?:to check|not checked)\./.test(item));
      if (!/^Verified\b/.test(checked) || !head.test(parts[0] ?? '') || items.length !== 4
        || !items.some(item => /^Maya's notes: to check\. Maya: \d+ open notes? on published v\d+ \(1:12 /.test(item))
        || (unclean && /looks ready/.test(parts[0] ?? ''))
        || /\/Users\/|[\\/]home[\\/]|sha256/.test(checked) || /\b(?:is|was|are) (?:now )?(?:fixed|resolved)\b/i.test(checked.replace(/Wavi can.t hear individual instruments and never says a note is fixed\./, ''))) {
        await fail(`SEND-CHECK-MISSING: no verified send check for Glass Harbor Mix v5.wav, got "${checked.slice(0, 400)}"`);
      }
    }
    // Send package: "Prepare Glass Harbor for Maya" previews exactly what it would write, nothing is written
    // until the producer clicks Approve, then the copy, the reply draft and the checklist land in Wavi Outbox.
    // Wavi sends nothing. The copy must hash like the original, and Studio must not take it for a new bounce.
    if (!process.env.E2E_SKIP_SEND_PACKAGE) {
      const crypto = require('crypto');
      const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      const outbox = path.join(project, 'Wavi Outbox');
      const hintTexts = async () => (await win.locator(`${AGENT} button`).allInnerTexts().catch(() => [])).map(text => text.replace(/\s+/g, ' ').trim());
      const hintsBefore = new Set(await hintTexts());
      await win.fill('#wavi-agent-input', 'Prepare Glass Harbor for Maya');
      await win.click('button[aria-label="Run command"]');
      await win.waitForFunction(sel => /^(Awaiting approval|Not found|Not available|Failed|Needs detail|Needs choice|Unsupported)\b/
        .test(document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? ''), AGENT, { timeout: 120000 }).catch(() => undefined);
      const previewed = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      console.log('SEND-PACKAGE-PREVIEW', previewed.slice(0, 700));
      await win.locator(AGENT).screenshot({ path: path.join(out, '15-send-package-preview.png') });
      const PREVIEW = /^Awaiting approval \u00b7 Prepare Glass Harbor Mix v5\.wav for Maya in Glass Harbor.s project folder\? Studio would create Wavi Outbox\/\d{4}-\d{2}-\d{2} Maya\/ with 3 files: Glass Harbor Mix v5\.wav \(a copy of the newest full render, [\d.]+ (?:MB|KB); the original is not moved or changed\), Reply draft\.txt, Send checklist\.txt\. .*Nothing is sent or uploaded\.$/;
      if (!PREVIEW.test(previewed) || /\/Users\/|[\\/]home[\\/]/.test(previewed)) await fail(`SEND-PACKAGE-MISSING: no approval preview listing the folder and the 3 files, got "${previewed.slice(0, 400)}"`);
      // Nothing is on disk before Approve.
      if (fs.existsSync(outbox)) await fail('SEND-PACKAGE-MISSING: Wavi Outbox existed before the producer approved');
      await win.getByRole('button', { name: 'Approve', exact: true }).click();
      await win.waitForFunction(sel => /^Verified\b.*Nothing was sent/.test(document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? '')
        || /^(Not found|Not available|Failed|Unsupported)\b/.test(document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? ''), AGENT, { timeout: 60000 }).catch(() => undefined);
      const packaged = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      console.log('SEND-PACKAGE', packaged.slice(0, 700));
      await win.locator(AGENT).screenshot({ path: path.join(out, '16-send-package.png') });
      const folders = fs.existsSync(outbox) ? fs.readdirSync(outbox) : [];
      const folder = folders.length === 1 ? path.join(outbox, folders[0]) : null;
      const onDisk = folder ? fs.readdirSync(folder).sort() : [];
      for (const name of onDisk) console.log('SEND-PACKAGE-FILE', `${folders[0]}/${name}`, fs.statSync(path.join(folder, name)).size);
      const source = path.join(project, 'Bounces', 'Glass Harbor Mix v5.wav');
      const copy = folder ? path.join(folder, 'Glass Harbor Mix v5.wav') : '';
      const same = !!folder && fs.existsSync(copy) && sha(copy) === sha(source);
      console.log('SEND-PACKAGE-SHA256', same ? `match ${sha(source).slice(0, 12)}` : 'MISMATCH');
      const reply = folder && fs.existsSync(path.join(folder, 'Reply draft.txt')) ? fs.readFileSync(path.join(folder, 'Reply draft.txt'), 'utf8') : '';
      const checklist = folder && fs.existsSync(path.join(folder, 'Send checklist.txt')) ? fs.readFileSync(path.join(folder, 'Send checklist.txt'), 'utf8') : '';
      if (!/^Verified \u00b7 Prepared Glass Harbor Mix v5\.wav for Maya in Wavi Outbox\. Nothing was sent\./.test(packaged) || !same
        || JSON.stringify(onDisk) !== JSON.stringify(['Glass Harbor Mix v5.wav', 'Reply draft.txt', 'Send checklist.txt'])
        || !/^Hey Maya, /.test(reply) || /\bfix(?:ed|es)?\b|resolved/i.test(reply)
        || !/Maya's notes: to check\./.test(checklist) || !/Nothing was sent or uploaded\./.test(checklist)
        || /\/Users\/|[\\/]home[\\/]/.test(packaged)) {
        await fail(`SEND-PACKAGE-MISSING: expected a verified package with 3 files and a matching copy, got "${packaged.slice(0, 300)}" files ${JSON.stringify(onDisk)}`);
      }
      // The copy is not a new render: give the watcher time to settle (stabilisation plus awaitWriteFinish),
      // then Studio must not have indexed it or raised a bounce or follow-up hint for it.
      await win.waitForTimeout(15000);
      const indexedCopies = await win.evaluate(async () => {
        const all = await window.waviAPI.projects.getAll();
        const rows = (await Promise.all(all.map(p => window.waviAPI.files.getByProject(p.id)))).flat();
        return rows.filter(row => /Wavi Outbox/.test(row.file_path ?? '')).map(row => row.file_name);
      }).catch(() => ['(could not read the index)']);
      const newHints = (await hintTexts()).filter(text => !hintsBefore.has(text) && /Mix v5|LUFS|bounce|after Maya's note|stems?|takes?/i.test(text));
      const logged = logs.join('').split('\n').filter(line => /Wavi Outbox/.test(line));
      if (indexedCopies.length || newHints.length || logged.length) {
        await fail(`SEND-PACKAGE-MISSING: the outbox copy was treated as a new render (indexed ${JSON.stringify(indexedCopies)}, hints ${JSON.stringify(newHints)}, log ${JSON.stringify(logged.slice(0, 3))})`);
      }
      console.log('SEND-PACKAGE-NO-HINT', 'outbox copy not indexed, no new bounce, follow-up, stem or take hint');
    }
  }
  // Slice 32: the composer with more than one real project. Three more folders go in through the app's own addFolders,
  // copies of the Glass Harbor set named "The Wall", "Master Plan" and "The V5". The composer reads each sentence with
  // the names it lists, so each receipt must be for the project named; the quote question and the duplicate question
  // write nothing. Then a folder whose set is "the wall": two projects whose names fold equal (the app keeps one row
  // per folder), and the composer must ask rather than pick one. Last, so nothing above changes.
  if (process.env.E2E_SKIP_MULTI_PROJECT !== '1') {
    const multiFail = async message => {
      console.log('MULTI-PROJECT-WRONG', message);
      fs.writeFileSync(path.join(out, 'transcript.txt'), transcript.join('\n'));
      fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
      await app.close().catch(() => undefined);
      throw new Error(`MULTI-PROJECT-WRONG: ${message}`);
    };
    const projectFolder = (name, folder = `${name} Project`) => {
      const dir = path.join(home, 'Music', folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(project, 'Glass Harbor.als'), path.join(dir, `${name}.als`));
      return dir;
    };
    const wall = projectFolder('The Wall'), plan = projectFolder('Master Plan'), v5Project = projectFolder('The V5');
    await addFolders(win, [wall, plan, v5Project]);
    const PICKER = 'select[aria-label="Command project"]';
    const pickerNames = () => win.evaluate(sel => [...(document.querySelector(sel)?.options ?? [])].map(option => option.textContent ?? ''), PICKER).catch(() => []);
    await win.waitForFunction(sel => ['The Wall', 'Master Plan', 'The V5'].every(name => [...(document.querySelector(sel)?.options ?? [])].some(option => option.textContent === name)),
      PICKER, { timeout: 60000 }).catch(() => undefined);
    console.log('MULTI-PROJECTS', JSON.stringify(await pickerNames()));
    const glass = await win.evaluate(sel => [...(document.querySelector(sel)?.options ?? [])].find(option => option.textContent === 'Glass Harbor')?.value ?? '', PICKER).catch(() => '');
    if (!glass) await multiFail('Glass Harbor is not in the project picker');
    await win.selectOption(PICKER, glass);
    const outboxDirs = [project, wall, plan, v5Project];
    const outboxes = () => outboxDirs.map(dir => fs.existsSync(path.join(dir, 'Wavi Outbox')) ? fs.readdirSync(path.join(dir, 'Wavi Outbox')).length : 0).join(',');
    // Sends one sentence and waits for its own receipt: every receipt already shown is marked first, so the newest
    // receipt must be a new, unmarked one whose text is the sentence as sent (a repeated sentence cannot pass on the
    // previous identical receipt). A timeout fails the run.
    const send = async command => {
      await win.evaluate(sel => document.querySelectorAll(`${sel} details li`).forEach(li => li.setAttribute('data-e2e-seen', '')), AGENT);
      await win.fill('#wavi-agent-input', command);
      await win.click('button[aria-label="Run command"]');
      const answered = await win.waitForFunction(([sel, sent]) => {
        const newest = document.querySelector(`${sel} details li`);
        return !!newest && !newest.hasAttribute('data-e2e-seen') && newest.querySelector('strong')?.textContent === sent
          && /^(Verified|Not found|Not available|Failed|Needs detail|Needs choice|Unsupported|Awaiting approval)\b/.test(document.querySelector(`${sel} [aria-live="polite"]`)?.textContent ?? '');
      }, [AGENT, command], { timeout: 90000 }).then(() => true, () => false);
      if (!answered) await multiFail(`${command}: no new receipt for this sentence within 90 s`);
      const line = (await win.locator(`${AGENT} [aria-live="polite"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      console.log('MULTI-PROJECT', command, '=>', line.slice(0, 300));
      transcript.push(`> ${command}\n${line}\n`);
      if (/\/Users\/|[\\/]home[\\/]/.test(line)) await multiFail(`${command}: the receipt shows a path`);
      return line;
    };
    const expectLine = async (command, pattern) => {
      const line = await send(command);
      if (!pattern.test(line)) await multiFail(`${command}: got "${line.slice(0, 300)}"`);
    };
    const expectAsked = async (command, pattern) => {
      const before = outboxes();
      await expectLine(command, pattern);
      if (await win.getByRole('button', { name: 'Approve', exact: true }).count()) await multiFail(`${command}: an approval is pending`);
      if (outboxes() !== before) await multiFail(`${command}: Wavi Outbox changed (${before} to ${outboxes()})`);
    };
    await expectLine('What changed in Master Plan?', /^Not found · Master Plan has no published version, so there is nothing to compare against\./);
    await expectLine('Is "The Wall" ready to send?', /^Not found · No full mix or master of The Wall is indexed\./);
    await expectLine('What should I fix next in the wall?', /^Verified · Nothing open in The Wall that Wavi has measured this session\./);
    // Audit fix: a quoted name no project folds to falls back to the accent-free comparison when exactly one matches.
    await expectLine('What changed in “Máster Plan”?', /^Not found · Master Plan has no published version, so there is nothing to compare against\./);
    await expectAsked('Prepare the wall for Maya', /^Needs detail · “The Wall” is a project name, but those words could mean something else here\. Put the name in quotes to use that project\.$/);
    // M1: with "The V5" listed, "the v5" stays version 5 of the selected Glass Harbor.
    const v5Line = await send('Is the v5 ready to send?');
    if (/The V5/.test(v5Line) || !/Glass Harbor/.test(v5Line)) await multiFail(`Is the v5 ready to send?: got "${v5Line.slice(0, 300)}"`);
    await win.locator(AGENT).screenshot({ path: path.join(out, '17-multi-project.png') });

    // Slice 34: with the duplicate, "Café" and "Cafe", so a quoted “Cafè” loosely fits two different names.
    const wallTwo = projectFolder('the wall', 'Wall Demos Project'), cafe = projectFolder('Café'), cafePlain = projectFolder('Cafe');
    outboxDirs.push(wallTwo, cafe, cafePlain);
    await addFolders(win, [wallTwo, cafe, cafePlain]);
    // Names NFC, so a folder name the file system hands back decomposed (Cafe + U+0301) still reads as Café here.
    await win.waitForFunction(sel => {
      const listed = [...(document.querySelector(sel)?.options ?? [])].map(option => (option.textContent ?? '').normalize('NFC'));
      return listed.filter(name => name.toLowerCase() === 'the wall').length === 2 && listed.includes('Café') && listed.includes('Cafe');
    }, PICKER, { timeout: 60000 }).catch(() => undefined);
    const names = await pickerNames();
    const duplicates = names.filter(name => name.toLowerCase() === 'the wall').length;
    console.log('MULTI-DUPLICATE', duplicates === 2 ? 'two projects fold to "the wall"' : `only ${duplicates}`, JSON.stringify(names));
    if (duplicates !== 2) await multiFail(`the app kept ${duplicates} projects named the wall`);
    await expectAsked('What changed in the wall?', /^Needs detail · More than one project is named “the wall”\. Select the one you mean in Wavi Studio, then ask without the name\.$/);
    await expectAsked('Prepare the wall for Maya', /^Needs detail · More than one project is named “the wall”\./);
    // Quoted, the name is the project as quoted; the composer finds two, does not pick one, and says so (slice 34; before,
    // "That project name did not match a unique indexed project", which read as if the name were wrong).
    await expectAsked('Is "The Wall" ready to send?', /^Needs detail · More than one project is named “The Wall”\. Select the one you mean in Wavi Studio, then ask without the name\.$/);
    // Two different names fit “Cafè” once accents are ignored: both are named, in either order, and nothing runs.
    {
      const looseLine = (await send('What changed in “Cafè”?')).normalize('NFC');
      const loose = /^Needs detail · “Cafè” could be “(Café|Cafe)” or “(Café|Cafe)”\. Say the name exactly as it is spelled, or select the project in Wavi Studio and ask without the name\.$/u.exec(looseLine);
      if (!loose || loose[1] === loose[2]) await multiFail(`What changed in “Cafè”?: got "${looseLine.slice(0, 300)}"`);
      if (await win.getByRole('button', { name: 'Approve', exact: true }).count()) await multiFail('What changed in “Cafè”?: an approval is pending');
    }
    // Either name said exactly runs on that project.
    await expectLine('What changed in “Cafe”?', /^Not found · Cafe has no published version, so there is nothing to compare against\./);
    await win.locator(AGENT).screenshot({ path: path.join(out, '18-multi-project-duplicate.png') });
    console.log('MULTI-PROJECT-PASSED');
  }
  fs.writeFileSync(path.join(out, 'transcript.txt'), transcript.join('\n'));
  fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
  if (process.argv[4] !== 'keep') await app.close();
})().catch(e => { console.error('E2E-FAIL', e.message); process.exit(1); });
