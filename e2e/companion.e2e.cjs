// The companion against a live Studio: launches the real built Studio signed in against
// e2e/mock-api.cjs with the Glass Harbor fixture, publishes it (v4), adds Maya's note on that
// version and bounces Mix v5, then runs the companion's Linux harness (wavi-agent
// Tools/StudioLiveHarness, path in WAVI_COMPANION_HARNESS) over spoken phrases. The harness uses
// the companion's real routing, bridge and presentation code against Studio's real local action
// server, so a capability, argument or receipt mismatch between the two apps fails here.
// See e2e/README.md and docs/continuation/companion-live-e2e.md.
const path = require('path'), fs = require('fs'), crypto = require('crypto'), net = require('net');
const { spawn } = require('child_process');
const readline = require('readline');
const { MOCK_PORT, AGENT, sineWav, buildFixture, launchApp, addFolders, dropBounces } = require('./lib.cjs');

const NO_PATH = /\/Users\/|[\\/]home[\\/]/;
// Studio's bridge and the companion both use this fixed port (electron/bridgeServer.ts BRIDGE_PORT).
const BRIDGE_PORT = 47821;
// Each phrase with what the companion must show. `status` is the harness's receiptStatus (Studio's
// status as the companion accepted it, or how the companion answered without Studio); `text` matches
// the first line of what the panel shows; `valid` requires the companion's own isValid to accept
// Studio's raw receipt. Phrases run in this order in one companion session, so "her" can bind to
// the Maya that Studio verified earlier.
const PHRASES = [
  // project_changes: what Studio recorded or measured since the published v4 (its publish record names bounce.wav), with
  // Mix v5 measured against it over the whole file and Maya's open note. Studio's own next command is the note follow-up, naming the project.
  { phrase: 'What changed in Glass Harbor?', status: 'verified', tool: 'project_changes', valid: true, notText: /\bresolved\b|\bfixed\b/i,
    text: /^Since you published v4 of Glass Harbor \(bounce\.wav, [^)]+\): 1 new render, Glass Harbor Mix v5\.wav\. Over the whole file it is \d+\.\d LU quieter than bounce\.wav, the file Studio published as v4\b.*open collaborator notes? on v4: Maya at 1:12/,
    next: ["Did I address Maya's note on Glass Harbor?"] },
  { phrase: 'Check my mix', status: 'verified', tool: 'check_mix', valid: true, text: /^Picked Glass Harbor Mix v5\.wav: the newest of \d+ indexed renders\b.*-?\d+\.\d LUFS integrated/ },
  // Slice 25: the measuring tools for a named project. `project` is the name the companion's route kept.
  { phrase: 'Check my mix in Glass Harbor', status: 'verified', tool: 'check_mix', valid: true, project: 'Glass Harbor',
    text: /^Picked Glass Harbor Mix v5\.wav: the newest of \d+ indexed renders\b.*-?\d+\.\d LUFS integrated/ },
  { phrase: 'Check delivery for Glass Harbor', status: 'verified', tool: 'check_delivery', valid: true, project: 'Glass Harbor',
    text: /^Picked Glass Harbor Mix v5\.wav: .*Checked for distribution\./ },
  { phrase: 'Compare the last two mixes in Glass Harbor', status: 'verified', tool: 'compare_mix_versions', valid: true, project: 'Glass Harbor',
    text: /Glass Harbor Mix v5\.wav with Glass Harbor Mix v3\.wav/ },
  { phrase: 'Check my mix in Moonlight Parade', status: 'error:not_found', noAction: true, project: 'Moonlight Parade',
    text: /^Unavailable: No accessible Studio project named “Moonlight Parade”\./ },
  // Slice 30: the companion reads scoped phrases with the names in Studio's capabilities, so the name comes back as Studio
  // lists it (the word rules alone would keep "GLASS HARBOR"), and a quoted name is the project exactly as quoted.
  { phrase: 'Check my mix in GLASS HARBOR', status: 'verified', tool: 'check_mix', valid: true, project: 'Glass Harbor',
    text: /^Picked Glass Harbor Mix v5\.wav: the newest of \d+ indexed renders\b.*-?\d+\.\d LUFS integrated/ },
  { phrase: 'Check delivery for “Glass Harbor”', status: 'verified', tool: 'check_delivery', valid: true, project: 'Glass Harbor',
    text: /^Picked Glass Harbor Mix v5\.wav: .*Checked for distribution\./ },
  // Slice 31: the other scoped routes read quoted and listed names too. A quoted name is the project as quoted (the word
  // rules alone would keep the quote marks in the name).
  { phrase: 'What changed in “Glass Harbor”?', status: 'verified', tool: 'project_changes', valid: true, project: 'Glass Harbor',
    text: /^Since you published v4 of Glass Harbor \(bounce\.wav, [^)]+\): 1 new render, Glass Harbor Mix v5\.wav\./ },
  { phrase: 'What should I fix next?', status: 'verified', tool: 'next_fixes', valid: true, text: /^\d+ things? to fix in Glass Harbor\b.*Maya's note on published v4 \(1:12/,
    // Studio's own next commands from the fix list, in its order (v3's note first, then v4's).
    next: ['What did Maya say?', 'Play from 1:12 in Glass Harbor'] },
  { phrase: "Did I address Maya's note?", status: 'verified', tool: 'note_followup', valid: true, collaborator: 'Maya',
    text: /^Maya's note on published v4 at 1:12: “vocal too loud in the chorus”\. Around 1:12 \(1:00 to 1:24\), Glass Harbor Mix v5\.wav is \d+\.\d LU quieter than bounce\.wav, the file Studio published as v4\b.*Wavi can.t hear individual instruments; listen to confirm\./, notText: /\bresolved\b|\bfixed\b/i,
    nextFirst: "Draft a reply to Maya's note on Glass Harbor" },
  { phrase: "Draft a reply to Maya's note", status: 'verified', tool: 'draft_note_reply', valid: true, collaborator: 'Maya',
    text: /Hey Maya,.*\d+\.\d LU quieter than v4.*Draft only\. Wavi didn.t send it\./, notText: /\bfix(?:ed|es)?\b|resolved/i,
    next: ['Is Glass Harbor ready to send to Maya?'] },
  { phrase: 'Is Glass Harbor ready to send to Maya?', status: 'verified', tool: 'send_readiness', valid: true, collaborator: 'Maya',
    text: /^Glass Harbor Mix v5\.wav(?:: \d+ things? to check before you send it to Maya\.|: nothing to check| looks ready to send to Maya)/,
    nextFirst: /^(?:Draft a reply to Maya's note on Glass Harbor|Prepare Glass Harbor for Maya)$/ },
  // Slice 31: the name comes back as Studio lists it (the word rules alone would keep "GLASS HARBOR").
  { phrase: 'Is GLASS HARBOR ready to send to Maya?', status: 'verified', tool: 'send_readiness', valid: true, collaborator: 'Maya', project: 'Glass Harbor',
    text: /^Glass Harbor Mix v5\.wav(?:: \d+ things? to check before you send it to Maya\.|: nothing to check| looks ready to send to Maya)/ },
  // `document` matches what the panel's "Show what Studio would write" holds before Confirm: the reply draft and checklist.
  { phrase: 'Prepare Glass Harbor for Maya', status: 'preview', tool: 'prepare_send_package', valid: true, awaiting: 'Confirm send package',
    document: /^folder \| Wavi Outbox\/\d{4}-\d{2}-\d{2} Maya\/\n[\s\S]*\nReply draft\.txt \| \d+ bytes:\nHey Maya, [\s\S]*\nSend checklist\.txt \| \d+ bytes:\n/,
    text: /^Prepare Glass Harbor Mix v5\.wav for Maya in Glass Harbor.s project folder\? Studio would create Wavi Outbox\/\d{4}-\d{2}-\d{2} Maya\/ with 3 files: .*Nothing is sent or uploaded\. Click or say ‘Confirm send package’\.$/ },
  { phrase: 'Confirm send package', status: 'verified', tool: 'prepare_send_package', valid: true, collaborator: 'Maya',
    text: /^Prepared Glass Harbor Mix v5\.wav for Maya in Wavi Outbox\. Nothing was sent\./, next: [] },
  { phrase: 'Draft a reply to her note', status: 'verified', tool: 'draft_note_reply', valid: true, collaborator: 'Maya', boundAuthor: 'Maya',
    text: /Hey Maya,.*Draft only\. Wavi didn.t send it\./, next: ['Is Glass Harbor ready to send to Maya?'] },
  { phrase: 'Send v5 to Maya', status: 'clarify', studio: false,
    text: /^Wavi can.t send mixes yet\. Ask “Is v5 ready to send to Maya\?”, or “Prepare v5 for Maya” to put a copy in Wavi Outbox\.$/ },
  { phrase: 'Is Moonlight Parade ready to send to Maya?', status: 'error:not_found', noAction: true,
    text: /^Unavailable: No accessible Studio project named “Moonlight Parade”\. Use the Studio commands field in the Wavi Agent menu\.$/ },
];

/** One companion session: phrases go in on stdin, one JSON report per phrase comes back. */
function startHarness(binary, env) {
  const child = spawn(binary, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = [], queued = [];
  let stderr = '';
  child.stderr.on('data', d => { stderr += String(d); });
  lines.on('line', line => { const next = waiting.shift(); if (next) next(line); else queued.push(line); });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  return {
    ask(phrase, timeoutMs = 240_000) {
      child.stdin.write(phrase + '\n');
      if (queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no harness answer for "${phrase}" in ${timeoutMs / 1000} s`)), timeoutMs);
        waiting.push(line => { clearTimeout(timer); resolve(line); });
        exited.then(code => { clearTimeout(timer); reject(new Error(`harness exited (${code}) before answering "${phrase}": ${stderr.slice(-400)}`)); });
      });
    },
    async close() { child.stdin.end(); await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]); child.kill(); },
    stderr: () => stderr,
  };
}

/** Rejects when something (usually a running Wavi Studio) already listens on the bridge port. */
function bridgePortFree() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', error => reject(error));
    probe.listen(BRIDGE_PORT, '127.0.0.1', () => probe.close(() => resolve()));
  });
}

/** What is wrong with one report against its expectation; empty when it matches. */
function problems(expected, report, bridgeToken) {
  const wrong = [];
  const firstLine = String(report.presentationText || '').split('\n')[0];
  if (report.receiptStatus !== expected.status) wrong.push(`status ${report.receiptStatus}, expected ${expected.status}`);
  if (!expected.text.test(firstLine)) wrong.push(`text "${firstLine.slice(0, 200)}"`);
  if (expected.notText && expected.notText.test(report.presentationText || '')) wrong.push('text makes a claim Wavi must not make');
  if (NO_PATH.test(report.presentationText || '')) wrong.push('text shows a path');
  if (expected.tool && report.receiptTool !== expected.tool) wrong.push(`tool ${report.receiptTool}, expected ${expected.tool}`);
  if (expected.project !== undefined && report.route?.project !== expected.project) wrong.push(`route project ${report.route?.project}, expected ${expected.project}`);
  if (expected.valid && report.valid !== true) wrong.push(`companion isValid ${report.valid}`);
  if (expected.collaborator && report.receiptCollaborator !== expected.collaborator) wrong.push(`collaborator ${report.receiptCollaborator}`);
  if (expected.boundAuthor && report.route?.boundAuthor !== expected.boundAuthor) wrong.push(`"her" bound to ${report.route?.boundAuthor}`);
  if (expected.awaiting && report.awaitingConfirmation !== expected.awaiting) wrong.push(`awaiting ${report.awaitingConfirmation}`);
  if (expected.document && !expected.document.test(report.approvalDocument || '')) wrong.push(`approval document "${String(report.approvalDocument || '').slice(0, 120)}"`);
  if (NO_PATH.test(report.approvalDocument || '')) wrong.push('approval document shows a path');
  // The panel's "Next:" row as the harness reports it (WaviCommandHistory.suggestedNextCommands): exact, or its first entry.
  const next = report.next || [];
  if (expected.next && JSON.stringify(next) !== JSON.stringify(expected.next)) wrong.push(`next ${JSON.stringify(next)}, expected ${JSON.stringify(expected.next)}`);
  if (expected.nextFirst && !(expected.nextFirst instanceof RegExp ? expected.nextFirst.test(next[0] || '') : next[0] === expected.nextFirst)) {
    wrong.push(`next ${JSON.stringify(next)}, expected first ${expected.nextFirst}`);
  }
  if (next.length > 2) wrong.push(`next has ${next.length} entries`);
  const requests = report.requests || [];
  if (expected.studio === false && requests.length) wrong.push(`sent ${requests.length} request(s) to Studio`);
  if (expected.noAction && requests.some(request => request.path === '/v1/actions')) wrong.push('posted an action for a project Studio does not have');
  // Nothing the harness reports may carry the bridge token, and an approval token is masked.
  if (bridgeToken && JSON.stringify(report).includes(bridgeToken)) wrong.push('the bridge token in the report');
  const approvalTokens = requests.map(request => request.body?.arguments?.approvalToken).filter(value => value !== undefined);
  if (approvalTokens.some(value => value !== '<redacted>')) wrong.push('an unmasked approval token in the report');
  return wrong;
}

(async () => {
  const appDir = process.argv[2], out = process.argv[3];
  const binary = process.env.WAVI_COMPANION_HARNESS;
  if (!binary) {
    console.log('COMPANION-SKIPPED WAVI_COMPANION_HARNESS is not set; build wavi-agent Tools/StudioLiveHarness and point it at the binary');
    return;
  }
  if (!fs.existsSync(binary)) throw new Error(`COMPANION-FAILED harness binary not found at ${binary}`);
  // With another Studio on the port, this run's Studio starts without its bridge and the harness would talk to the
  // other one with the wrong token (401, "error:unauthorized"). Say what is wrong before launching anything.
  await bridgePortFree().catch(error => {
    throw new Error(`COMPANION-FAILED port ${BRIDGE_PORT} in use (${error.code || error.message}): quit Wavi Studio, or whatever listens on 127.0.0.1:${BRIDGE_PORT}, and run again`);
  });
  fs.mkdirSync(out, { recursive: true });
  const { home, project, library } = buildFixture(appDir, out);
  // `let`: the slice 33 check at the end quits Studio and relaunches it on the same profile.
  let { app, win, logs } = await launchApp(appDir, out, home);
  const earlierLogs = [];
  const transcript = [], reports = [];
  const tokenPath = path.join(home, '.wavi', 'bridge-token');
  const finish = async () => {
    fs.writeFileSync(path.join(out, 'companion-transcript.txt'), transcript.join('\n') + '\n');
    fs.writeFileSync(path.join(out, 'companion.jsonl'), reports.map(report => JSON.stringify(report)).join('\n') + '\n');
    fs.writeFileSync(path.join(out, 'app.log'), [...earlierLogs, ...logs].join(''));
    await app.close().catch(() => undefined);
    // The token belonged to this run's Studio and is dead once it quits; leave no copy of it in the output dir.
    fs.rmSync(tokenPath, { force: true });
  };
  const fail = async message => { console.log(message.split(':')[0]); await finish(); throw new Error(message); };
  const harness = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${MOCK_PORT}${route}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wv_e2e_local_only' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  await win.screenshot({ path: path.join(out, 'companion-01-signed-in.png') });
  await addFolders(win, [project, library]);
  await win.waitForTimeout(8000);
  await dropBounces(win, project);
  // Maya's earlier note on v3, as in the assistant run, so Studio's publish below becomes v4.
  console.log('NOTE-V3', (await harness('/__e2e/notes', { action: 'add', projectName: 'Glass Harbor', versionNumber: 3, author: 'Maya',
    text: 'vocal too loud in the chorus', timestampSeconds: 72 })).status);

  // Publish through Studio's own IPC exactly as the assistant run does (e2e/assistant.e2e.cjs, note follow-up).
  await harness('/__e2e/sync', { action: 'enable' });
  fs.writeFileSync(path.join(project, 'bounce.wav'), sineWav(440, 90, 0.5));
  const projectId = await win.evaluate(async () => (await window.waviAPI.projects.getAll()).find(p => /Glass Harbor/.test(p.project_name))?.id ?? '');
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
  if (!published) await fail(`COMPANION-FAILED: Glass Harbor could not be published through Studio (${lastError})`);
  console.log('NOTE-PUBLISHED', (await harness('/__e2e/notes', { action: 'add', projectName: 'Glass Harbor', versionId: published.versionId, author: 'Maya',
    text: 'vocal too loud in the chorus', timestampSeconds: 72 })).status);
  fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v5.wav'), sineWav(440, 90, 0.2));
  let indexed = false;
  for (let waited = 0; !indexed && waited < 90_000; waited += 2000) {
    indexed = await win.evaluate(async id => (await window.waviAPI.files.getByProject(id)).some(f => f.file_name === 'Glass Harbor Mix v5.wav'), projectId).catch(() => false);
    if (!indexed) await win.waitForTimeout(2000);
  }
  // Let Bounce Insight measure Mix v5 so the fix list and the follow-up read a settled index.
  const measured = await win.waitForFunction(sel => /Mix v5\.wav, .*LUFS|after Maya's note at/.test(document.querySelector(sel)?.textContent ?? ''), AGENT, { timeout: 60000 })
    .then(() => 'measured', () => 'no hint');
  console.log('BOUNCE-V5', indexed ? 'indexed' : 'not indexed', measured);
  if (!indexed) await fail('COMPANION-FAILED: Studio never indexed Glass Harbor Mix v5.wav');
  await win.screenshot({ path: path.join(out, 'companion-02-ready.png') });

  // Pairing as the product does it: Studio writes a random token to ~/.wavi/bridge-token (chmod 600) when
  // it starts, and the companion reads that file; there is no approval step to drive. The harness runs as
  // the producer's process would, with this run's HOME. Foundation on Linux resolves the home folder from
  // the account database rather than HOME, so the token path is passed with the harness's test-only override.
  if (logs.join('').includes(`Port ${BRIDGE_PORT} in use`)) await fail(`COMPANION-FAILED: port ${BRIDGE_PORT} in use, so this Studio started without its bridge; quit the other Wavi Studio and run again`);
  if (!fs.existsSync(tokenPath)) await fail('COMPANION-FAILED: Studio did not write ~/.wavi/bridge-token');
  const tokenMode = (fs.statSync(tokenPath).mode & 0o777).toString(8);
  console.log('PAIRING', `token file written by Studio, mode ${tokenMode}`);
  const bridgeToken = fs.readFileSync(tokenPath, 'utf8').trim();
  const companion = startHarness(binary, { ...process.env, HOME: home, WAVI_BRIDGE_TOKEN_PATH: tokenPath });

  const outbox = path.join(project, 'Wavi Outbox');
  const failed = [];

  // Slice 26: the companion's hint chip after the v5 bounce. Studio's top hint for Glass Harbor is whatever the desktop
  // composer shows (the follow-up after Maya's note), word for word; its suggested command names the project and routes
  // and verifies; once dismissed, the companion sends its id with the next request and Studio skips it, so the same hint
  // is not shown again (Studio offers the next one, or says it has no other).
  {
    const desktopHint = await win.locator(AGENT).textContent().then(text => (text || '').match(/Glass Harbor Mix v5\.wav after Maya's note at [^?]*\?/)?.[0] ?? null, () => null);
    console.log('DESKTOP-HINT', desktopHint ?? 'none');
    const ask = async line => {
      const report = JSON.parse(await companion.ask(line).catch(error => JSON.stringify({ phrase: line, receiptStatus: 'harness-error', presentationText: error.message })));
      reports.push(report);
      transcript.push(`COMPANION ${line} => ${report.receiptStatus} | ${report.presentationText || report.receiptSummary || ''}`,
        JSON.stringify({ chip: report.chip, studioHint: report.studioHint, studioNextCommands: report.studioNextCommands, hiddenAsDismissed: report.hiddenAsDismissed, requests: report.requests }), '');
      return report;
    };
    const wrongs = [];
    const shown = await ask('--hint');
    console.log(`COMPANION --hint => ${shown.receiptStatus} | ${shown.chip ? `${shown.chip.text} [${shown.chip.event}] -> ${shown.chip.suggestedCommand}` : 'no chip'}`);
    if (shown.receiptStatus !== 'verified' || shown.valid !== true) wrongs.push(`status ${shown.receiptStatus}, valid ${shown.valid}`);
    if (!shown.chip || !/^hint_[0-9a-f]{16}$/.test(shown.chip.id)) wrongs.push('no chip with an opaque id');
    if (shown.chip?.event !== 'followup_insight') wrongs.push(`event ${shown.chip?.event}`);
    if (!/^Glass Harbor Mix v5\.wav after Maya's note at 1:12: that section is \d+\.\d LU quieter than v4\. Draft a reply\?$/.test(shown.chip?.text || '')) wrongs.push(`text "${shown.chip?.text}"`);
    if (!desktopHint || shown.chip?.text !== desktopHint) wrongs.push(`desktop shows "${desktopHint}"`);
    if (shown.chip?.suggestedCommand !== "Draft a reply to Maya's note on Glass Harbor") wrongs.push(`command ${shown.chip?.suggestedCommand}`);
    if (NO_PATH.test(JSON.stringify(shown)) || /[0-9a-f]{12,}/.test(JSON.stringify(shown.studioHint || {}).replace(/hint_[0-9a-f]{16}/, ''))) wrongs.push('a path or checksum in the report');
    if (bridgeToken && JSON.stringify(shown).includes(bridgeToken)) wrongs.push('the bridge token in the report');
    if (wrongs.length) { failed.push('--hint'); console.log('COMPANION-WRONG --hint ::', wrongs.join('; ')); }
    // The chip's command, sent the normal way (the producer clicks, reads it in the field, sends it).
    if (shown.chip?.suggestedCommand) {
      const followed = await ask(shown.chip.suggestedCommand);
      const firstLine = String(followed.presentationText || '').split('\n')[0];
      console.log(`COMPANION ${shown.chip.suggestedCommand} (from the hint) => ${followed.receiptStatus} | ${firstLine}`);
      const wrong = problems({ status: 'verified', tool: 'draft_note_reply', valid: true, collaborator: 'Maya', project: 'Glass Harbor',
        text: /Hey Maya,.*Draft only\. Wavi didn.t send it\./, notText: /\bfix(?:ed|es)?\b|resolved/i }, followed, bridgeToken);
      if (wrong.length) { failed.push('hint command'); console.log('COMPANION-WRONG hint command ::', wrong.join('; ')); }
    }
    const dismissed = await ask('--dismiss-hint');
    const again = await ask('--hint');
    console.log(`COMPANION --dismiss-hint => ${dismissed.receiptStatus} | then --hint => ${again.receiptStatus} | chip ${again.chip ? again.chip.id : 'none'}, hidden as dismissed ${again.hiddenAsDismissed ?? 'none'}`);
    const dismissWrong = [];
    if (dismissed.receiptStatus !== 'dismissed' || dismissed.dismissed !== shown.chip?.id) dismissWrong.push(`dismiss ${dismissed.receiptStatus}`);
    if (again.receiptStatus !== 'verified' || again.valid !== true) dismissWrong.push(`status after dismissal ${again.receiptStatus}, valid ${again.valid}`);
    if (again.chip?.id === shown.chip?.id || again.studioHint?.id === shown.chip?.id) dismissWrong.push('the dismissed hint came back');
    if (again.hiddenAsDismissed) dismissWrong.push('Studio returned the dismissed hint instead of skipping it');
    const sentDismissed = (again.requests || []).find(request => request.path === '/v1/actions')?.body?.arguments?.dismissed;
    if (sentDismissed !== shown.chip?.id) dismissWrong.push(`dismissed sent as ${JSON.stringify(sentDismissed)}`);
    // Slice 29: the companion told Studio too (dismiss_hint, the hint's project and opaque id only), and Studio's desktop
    // composer no longer shows that hint. Read in the renderer, the way a producer would see it.
    const dismissPost = (dismissed.requests || []).find(request => request.path === '/v1/actions' && request.body?.tool === 'dismiss_hint');
    const dismissArgs = dismissPost?.body?.arguments || {};
    if (!dismissPost || dismissArgs.hintId !== shown.chip?.id || Object.keys(dismissArgs).sort().join(',') !== 'hintId,projectId') dismissWrong.push(`dismiss_hint posted ${JSON.stringify(dismissPost?.body ?? null)}`);
    if (dismissed.studioDismissal !== 'dismissed') dismissWrong.push(`Studio's dismissal ${dismissed.studioDismissal} ${dismissed.studioDismissalError ?? ''}`);
    let desktopAfter = '';
    for (let waited = 0; waited <= 5000; waited += 500) {
      desktopAfter = await win.locator(AGENT).textContent().catch(() => '') || '';
      if (!desktopHint || !desktopAfter.includes(desktopHint)) break;
      await win.waitForTimeout(500);
    }
    const desktopStillShows = !!desktopHint && desktopAfter.includes(desktopHint);
    console.log('DESKTOP-HINT-AFTER-COMPANION-DISMISS', desktopStillShows ? `still shows "${desktopHint}"` : 'gone', `| studioDismissal ${dismissed.studioDismissal}`);
    if (desktopStillShows) dismissWrong.push('the desktop composer still shows the hint the companion dismissed');
    if (!/^No (?:other )?hint for Glass Harbor right now/.test(again.receiptSummary || '') && !again.chip) dismissWrong.push(`summary after dismissal "${again.receiptSummary}"`);
    if (dismissWrong.length) { failed.push('--dismiss-hint'); console.log('COMPANION-WRONG --dismiss-hint ::', dismissWrong.join('; ')); }
  }
  for (const expected of PHRASES) {
    if (expected.phrase === 'Confirm send package') {
      // The preview wrote nothing, and the desktop shows no approval of its own for a companion request:
      // the companion's confirmation, carrying Studio's one-time token, is the approval.
      if (fs.existsSync(outbox)) { failed.push('Prepare Glass Harbor for Maya'); console.log('COMPANION-OUTBOX-EARLY Wavi Outbox existed before the companion confirmed'); }
      const desktopApprove = await win.getByRole('button', { name: 'Approve', exact: true }).count().catch(() => 0);
      console.log('COMPANION-DESKTOP-APPROVAL', desktopApprove ? `${desktopApprove} Approve button(s) in Studio` : 'none in Studio; the companion confirms');
      await win.screenshot({ path: path.join(out, 'companion-03-preview-desktop.png') });
    }
    let report;
    try {
      report = JSON.parse(await companion.ask(expected.phrase));
    } catch (error) {
      report = { phrase: expected.phrase, receiptStatus: 'harness-error', presentationText: String(error.message) };
    }
    reports.push(report);
    const firstLine = String(report.presentationText || '').split('\n')[0];
    const line = `COMPANION ${expected.phrase} => ${report.receiptStatus} | ${firstLine}`;
    console.log(line);
    console.log('COMPANION-NEXT', expected.phrase, '=>', JSON.stringify(report.next || []));
    transcript.push(line, JSON.stringify({ route: report.route, requests: report.requests, valid: report.valid, next: report.next }), '');
    const action = (report.requests || []).filter(request => request.path === '/v1/actions').pop();
    if (action) console.log('COMPANION-TIMING', expected.phrase, `${action.elapsedMs} ms`);
    const wrong = problems(expected, report, bridgeToken);
    if (wrong.length) { failed.push(expected.phrase); console.log('COMPANION-WRONG', expected.phrase, '::', wrong.join('; ')); }
    if (expected.phrase === 'Confirm send package') {
      const folders = fs.existsSync(outbox) ? fs.readdirSync(outbox) : [];
      const folder = folders.length === 1 ? path.join(outbox, folders[0]) : null;
      const onDisk = folder ? fs.readdirSync(folder).sort() : [];
      for (const name of onDisk) console.log('COMPANION-FILE', `${folders[0]}/${name}`, fs.statSync(path.join(folder, name)).size);
      const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      const source = path.join(project, 'Bounces', 'Glass Harbor Mix v5.wav');
      const copy = folder ? path.join(folder, 'Glass Harbor Mix v5.wav') : '';
      const same = !!folder && fs.existsSync(copy) && sha(copy) === sha(source);
      console.log('COMPANION-SHA256', same ? `match ${sha(source).slice(0, 12)}` : 'MISMATCH');
      const reply = folder && fs.existsSync(path.join(folder, 'Reply draft.txt')) ? fs.readFileSync(path.join(folder, 'Reply draft.txt'), 'utf8') : '';
      if (!same || JSON.stringify(onDisk) !== JSON.stringify(['Glass Harbor Mix v5.wav', 'Reply draft.txt', 'Send checklist.txt'])
        || !/^Hey Maya, /.test(reply) || /\bfix(?:ed|es)?\b|resolved/i.test(reply)) {
        if (!failed.includes(expected.phrase)) failed.push(expected.phrase);
        console.log('COMPANION-WRONG', expected.phrase, ':: files on disk', JSON.stringify(onDisk));
      }
      await win.screenshot({ path: path.join(out, 'companion-04-after-confirm.png') });
    }
  }
  // A second confirmation must not write a second folder: the token was spent.
  const again = JSON.parse(await companion.ask('Confirm send package').catch(error => JSON.stringify({ receiptStatus: 'harness-error', presentationText: error.message })));
  reports.push(again);
  const againLine = String(again.presentationText || '').split('\n')[0];
  console.log(`COMPANION Confirm send package (again) => ${again.receiptStatus} | ${againLine}`);
  transcript.push(`COMPANION Confirm send package (again) => ${again.receiptStatus} | ${againLine}`);
  const foldersAfter = fs.existsSync(outbox) ? fs.readdirSync(outbox) : [];
  if (again.receiptStatus !== 'no_pending_approval' || foldersAfter.length !== 1 || (again.requests || []).length) {
    failed.push('Confirm send package (again)');
    console.log('COMPANION-WRONG Confirm send package (again) ::', again.receiptStatus, JSON.stringify(foldersAfter));
  }
  // Slice 25 audit F1: "Cancel" turns a pending preview down. The approval is gone, so a later "Confirm send package"
  // finds nothing to confirm, posts no approval token and writes no second outbox folder.
  {
    const outboxBefore = fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0;
    const steps = [
      { phrase: 'Prepare Glass Harbor for Maya', status: 'preview', tool: 'prepare_send_package', valid: true, awaiting: 'Confirm send package',
        text: /^Prepare Glass Harbor Mix v5\.wav for Maya in Glass Harbor.s project folder\?/ },
      { phrase: 'Cancel', status: 'preview_cancelled', studio: false, text: /^Cancelled the preview\. Nothing was written\.$/ },
      { phrase: 'Confirm send package', status: 'no_pending_approval', studio: false, text: /^No Studio command is awaiting approval\. Request a preview first\.$/ },
    ];
    for (const step of steps) {
      const report = JSON.parse(await companion.ask(step.phrase).catch(error => JSON.stringify({ receiptStatus: 'harness-error', presentationText: error.message })));
      reports.push(report);
      const stepLine = String(report.presentationText || '').split('\n')[0];
      const label = step.phrase === 'Prepare Glass Harbor for Maya' ? step.phrase : `${step.phrase} (after a preview)`;
      console.log(`COMPANION ${label} => ${report.receiptStatus} | ${stepLine}`);
      transcript.push(`COMPANION ${label} => ${report.receiptStatus} | ${stepLine}`, JSON.stringify({ route: report.route, requests: report.requests }), '');
      const stepWrong = problems(step, report, bridgeToken);
      if (step.phrase !== 'Prepare Glass Harbor for Maya' && report.awaitingConfirmation) stepWrong.push('an approval is still pending');
      if ((report.requests || []).some(request => request.body?.arguments?.approvalToken !== undefined)) stepWrong.push('posted an approval token');
      if (stepWrong.length) { failed.push(`${label} (cancel preview)`); console.log('COMPANION-WRONG', label, '::', stepWrong.join('; ')); }
    }
    if ((fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0) !== outboxBefore) {
      failed.push('Cancel then Confirm send package');
      console.log('COMPANION-WRONG Cancel then Confirm send package :: Wavi Outbox changed');
    }
  }
  // A long render: twelve minutes (E2E_LONG_RENDER_SECONDS to change) of 24-bit stereo, about 190 MB, the size of an extended mix or a DJ set.
  // Measuring it takes seconds, so this is where a companion timeout shorter than Studio's measuring time
  // would show up as "start Wavi Studio" while Studio is running. Skip with E2E_SKIP_LONG_RENDER=1.
  if (!process.env.E2E_SKIP_LONG_RENDER) {
    const longRender = path.join(project, 'Bounces', 'Glass Harbor Mix v6.wav');
    const rate = 44100, seconds = Number(process.env.E2E_LONG_RENDER_SECONDS) || 720, channels = 2, frames = rate * seconds, data = Buffer.alloc(frames * channels * 3);
    for (let frame = 0; frame < frames; frame++) {
      const sample = Math.round(Math.sin(2 * Math.PI * 440 * frame / rate) * 0.25 * 8388607);
      for (let channel = 0; channel < channels; channel++) data.writeIntLE(sample, (frame * channels + channel) * 3, 3);
    }
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8); header.write('fmt ', 12);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22); header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * channels * 3, 28); header.writeUInt16LE(channels * 3, 32); header.writeUInt16LE(24, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40);
    fs.writeFileSync(longRender, Buffer.concat([header, data]));
    let longIndexed = false;
    for (let waited = 0; !longIndexed && waited < 120_000; waited += 2000) {
      longIndexed = await win.evaluate(async id => (await window.waviAPI.files.getByProject(id)).some(f => f.file_name === 'Glass Harbor Mix v6.wav'), projectId).catch(() => false);
      if (!longIndexed) await win.waitForTimeout(2000);
    }
    console.log('LONG-RENDER', longIndexed ? 'indexed' : 'not indexed', `${(data.length / 1e6).toFixed(0)} MB`);
    const expected = { phrase: 'Check my mix', status: 'verified', tool: 'check_mix', valid: true,
      text: /^Picked Glass Harbor Mix v6\.wav: the newest of \d+ indexed renders\b.*-?\d+\.\d LUFS integrated/ };
    const report = JSON.parse(await companion.ask(expected.phrase).catch(error => JSON.stringify({ receiptStatus: 'harness-error', presentationText: error.message })));
    reports.push(report);
    const firstLine = String(report.presentationText || '').split('\n')[0];
    const line = `COMPANION Check my mix (long render) => ${report.receiptStatus} | ${firstLine}`;
    console.log(line);
    transcript.push(line, JSON.stringify({ route: report.route, requests: report.requests, valid: report.valid }), '');
    const action = (report.requests || []).filter(request => request.path === '/v1/actions').pop();
    if (action) console.log('COMPANION-TIMING', 'Check my mix (long render)', `${action.elapsedMs} ms`);
    const wrong = longIndexed ? problems(expected, report, bridgeToken) : ['Studio never indexed the render'];
    if (wrong.length) { failed.push('Check my mix (long render)'); console.log('COMPANION-WRONG', 'Check my mix (long render)', '::', wrong.join('; ')); }

    // Slice 25: Cancel while Studio measures the long render (the harness's --cancel-after-ms presses the panel's Cancel).
    // The request already reached Studio, so the companion must say it stopped waiting and that Studio may still finish,
    // never "Nothing was sent"; it must not retry; and the next request must run normally. Then the same for a send
    // package preview: Studio reserves a token nobody receives, and a second preview still works.
    const cancelCases = [
      { label: 'Check my mix (cancelled)', line: `--cancel-after-ms ${Number(process.env.E2E_CANCEL_AFTER_MS) || 1500} Check my mix`,
        then: { phrase: 'Check my mix', status: 'verified', tool: 'check_mix', valid: true,
          text: /^Picked Glass Harbor Mix v6\.wav: the newest of \d+ indexed renders\b.*-?\d+\.\d LUFS integrated/ } },
      { label: 'Prepare Glass Harbor for Maya (cancelled)', line: `--cancel-after-ms ${Number(process.env.E2E_CANCEL_AFTER_MS) || 1500} Prepare Glass Harbor for Maya`,
        then: { phrase: 'Prepare Glass Harbor for Maya', status: 'preview', tool: 'prepare_send_package', valid: true, awaiting: 'Confirm send package',
          text: /^Prepare Glass Harbor Mix v6\.wav for Maya in Glass Harbor.s project folder\?/ } },
    ];
    for (const cancelCase of cancelCases) {
      const outboxBefore = fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0;
      const cancelled = JSON.parse(await companion.ask(cancelCase.line).catch(error => JSON.stringify({ receiptStatus: 'harness-error', presentationText: error.message })));
      reports.push(cancelled);
      const cancelledLine = String(cancelled.presentationText || '').split('\n')[0];
      console.log(`COMPANION ${cancelCase.label} => ${cancelled.receiptStatus} | ${cancelledLine}`);
      console.log('COMPANION-CANCEL', cancelCase.label, JSON.stringify(cancelled.cancellation || null));
      transcript.push(`COMPANION ${cancelCase.label} => ${cancelled.receiptStatus} | ${cancelledLine}`, JSON.stringify({ requests: cancelled.requests, cancellation: cancelled.cancellation }), '');
      const actions = (cancelled.requests || []).filter(request => request.path === '/v1/actions');
      const cancelWrong = [];
      if (cancelled.receiptStatus !== 'cancelled') cancelWrong.push(`status ${cancelled.receiptStatus}, expected cancelled`);
      if (cancelledLine !== 'Stopped waiting. Studio may still finish it.') cancelWrong.push(`text "${cancelledLine}"`);
      if (/nothing was sent/i.test(cancelled.presentationText || '')) cancelWrong.push('says nothing was sent after the request reached Studio');
      if (cancelled.cancellation?.commandWasSent !== true || typeof cancelled.cancellation?.pressedAfterMs !== 'number') cancelWrong.push('Cancel was not pressed while the command was out');
      // At most once: one action posted, and it was the one cancelled.
      if (actions.length !== 1 || actions[0].httpStatus !== undefined) cancelWrong.push(`actions ${JSON.stringify(actions.map(a => a.httpStatus ?? a.transportError))}`);
      if (cancelled.awaitingConfirmation) cancelWrong.push('an approval is pending after Cancel');
      const followed = JSON.parse(await companion.ask(cancelCase.then.phrase).catch(error => JSON.stringify({ receiptStatus: 'harness-error', presentationText: error.message })));
      reports.push(followed);
      const followedLine = String(followed.presentationText || '').split('\n')[0];
      console.log(`COMPANION ${cancelCase.then.phrase} (after Cancel) => ${followed.receiptStatus} | ${followedLine}`);
      transcript.push(`COMPANION ${cancelCase.then.phrase} (after Cancel) => ${followed.receiptStatus} | ${followedLine}`, '');
      const followedAction = (followed.requests || []).filter(request => request.path === '/v1/actions').pop();
      if (followedAction) console.log('COMPANION-TIMING', `${cancelCase.then.phrase} (after Cancel)`, `${followedAction.elapsedMs} ms`);
      cancelWrong.push(...problems(cancelCase.then, followed, bridgeToken).map(problem => `after Cancel: ${problem}`));
      // Neither the cancelled preview nor the one after it wrote anything.
      if ((fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0) !== outboxBefore) cancelWrong.push('Wavi Outbox changed without a confirmation');
      if (cancelWrong.length) { failed.push(cancelCase.label); console.log('COMPANION-WRONG', cancelCase.label, '::', cancelWrong.join('; ')); }
    }
  }
  // Slice 26 audit (M2): dismissing the chip's hint brings up the next hint the desktop composer would show, instead of
  // leaving the chip empty until the dismissed hint expires. A clipping Glass Harbor Mix v7.wav is bounced with Maya's note
  // still open. Hints that outrank its bounce hint (a follow-up or a note from earlier in the run, per the composer's
  // priorities) are dismissed one by one, and each time the next --hint must be a different hint. Then the v7 bounce hint
  // is dismissed and the follow-up it held back ("Draft a reply?") must come up.
  {
    fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v7.wav'), sineWav(440, 90, 3));
    let v7Indexed = false;
    for (let waited = 0; !v7Indexed && waited < 90_000; waited += 2000) {
      v7Indexed = await win.evaluate(async id => (await window.waviAPI.files.getByProject(id)).some(f => f.file_name === 'Glass Harbor Mix v7.wav'), projectId).catch(() => false);
      if (!v7Indexed) await win.waitForTimeout(2000);
    }
    console.log('BOUNCE-V7', v7Indexed ? 'indexed' : 'not indexed');
    const askHint = async line => {
      const report = JSON.parse(await companion.ask(line).catch(error => JSON.stringify({ phrase: line, receiptStatus: 'harness-error', presentationText: error.message })));
      reports.push(report);
      transcript.push(`COMPANION ${line} => ${report.receiptStatus} | ${report.presentationText || report.receiptSummary || ''}`,
        JSON.stringify({ chip: report.chip, studioHint: report.studioHint, hiddenAsDismissed: report.hiddenAsDismissed, requests: report.requests }), '');
      return report;
    };
    const describe = report => report.chip ? `${report.chip.text} [${report.chip.event}]${report.chip.suggestedCommand ? ` -> ${report.chip.suggestedCommand}` : ''}` : report.receiptSummary;
    const isV7Bounce = chip => chip?.event === 'bounce_detected' && /^New bounce in Glass Harbor: Glass Harbor Mix v7\.wav[,.]/.test(chip.text);
    const isV7Followup = chip => chip?.event === 'followup_insight' && /^Glass Harbor Mix v7\.wav after Maya's note at 1:12: /.test(chip.text);
    const wrong = [];
    const dismissedIds = [];
    let current = await askHint('--hint');
    for (let step = 0; step < 30 && !isV7Bounce(current.chip); step++) {
      if (current.receiptStatus !== 'verified' || current.valid !== true) { wrong.push(`status ${current.receiptStatus}, valid ${current.valid}`); break; }
      if (current.chip && dismissedIds.includes(current.chip.id)) { wrong.push(`a dismissed hint came back: ${describe(current)}`); break; }
      if (isV7Followup(current.chip)) { wrong.push('the v7 follow-up showed while its clipping bounce hint was not dismissed'); break; }
      if (current.chip) {
        console.log(`COMPANION --hint (before v7) => ${describe(current)}; dismissed`);
        dismissedIds.push(current.chip.id);
        await askHint('--dismiss-hint');
      } else await win.waitForTimeout(3000);
      current = await askHint('--hint');
    }
    console.log(`COMPANION --hint (clipping v7) => ${current.receiptStatus} | ${describe(current)}`);
    if (!isV7Bounce(current.chip)) wrong.push(`the v7 bounce hint never came up: ${describe(current)}`);
    else {
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(current.studioHint?.expiresAt || '')) wrong.push(`expiresAt ${current.studioHint?.expiresAt}`);
      const sentDismissed = (current.requests || []).find(request => request.path === '/v1/actions')?.body?.arguments?.dismissed;
      // Every id dismissed here goes along (with any still active from earlier in the run), newest first.
      const sentIds = String(sentDismissed || '').split(',');
      if (dismissedIds.length && (!dismissedIds.every(id => sentIds.includes(id)) || sentIds[0] !== dismissedIds[dismissedIds.length - 1])) wrong.push(`dismissed sent as ${JSON.stringify(sentDismissed)}`);
      const bounceId = current.chip.id;
      dismissedIds.push(bounceId);
      // Slice 29: this one is dismissed on the desktop, not in the companion. The producer presses the composer's own
      // Dismiss hint on the v7 bounce line; the companion never dismissed it, so only Studio can skip it from now on.
      const desktopV7 = /New bounce in Glass Harbor: Glass Harbor Mix v7\.wav[,.]/;
      const shownOnDesktop = await win.waitForFunction(([sel, source]) => new RegExp(source).test(document.querySelector(sel)?.textContent ?? ''),
        [AGENT, desktopV7.source], { timeout: 20000 }).then(() => true, () => false);
      console.log('DESKTOP-DISMISS v7 bounce hint', shownOnDesktop ? 'shown on the desktop; Dismiss hint pressed'
        : `not shown on the desktop; it shows "${await win.locator(AGENT).textContent().catch(() => '')}"`);
      if (!shownOnDesktop) wrong.push('the desktop composer did not show the v7 bounce hint to dismiss');
      else await win.getByRole('button', { name: 'Dismiss hint', exact: true }).first().click();
      // The follow-up waits for Bounce Insight and one review-notes read (followupHint.ts NOTES_REUSE_MS), so ask a few times.
      let next = await askHint('--hint');
      for (let tries = 0; tries < 15 && !isV7Followup(next.chip) && !(next.chip && dismissedIds.includes(next.chip.id)); tries++) {
        await win.waitForTimeout(4000);
        next = await askHint('--hint');
      }
      console.log(`COMPANION --dismiss-hint (clipping v7) then --hint => ${next.receiptStatus} | ${describe(next)}`);
      if (next.receiptStatus !== 'verified' || next.valid !== true) wrong.push(`status ${next.receiptStatus}, valid ${next.valid}`);
      if (next.chip && dismissedIds.includes(next.chip.id)) wrong.push('a dismissed hint came back');
      if (!isV7Followup(next.chip) || next.chip.suggestedCommand !== "Draft a reply to Maya's note on Glass Harbor") wrong.push(`next hint is not the v7 follow-up: ${describe(next)}`);
      // Studio skipped the bounce hint on its own: the companion's request did not carry it as dismissed.
      const sentAfterDesktop = String((next.requests || []).find(request => request.path === '/v1/actions')?.body?.arguments?.dismissed || '').split(',');
      if (sentAfterDesktop.includes(bounceId)) wrong.push('the companion sent the desktop-dismissed id itself');
      // And the v7 follow-up dismissed on the desktop too: the companion then shows the next hint, or none and says why.
      if (isV7Followup(next.chip)) {
        const followupId = next.chip.id;
        dismissedIds.push(followupId);
        const followupOnDesktop = await win.waitForFunction(sel => /Glass Harbor Mix v7\.wav after Maya's note at 1:12: /.test(document.querySelector(sel)?.textContent ?? ''),
          AGENT, { timeout: 20000 }).then(() => true, () => false);
        if (!followupOnDesktop) wrong.push('the desktop composer did not show the v7 follow-up to dismiss');
        else await win.getByRole('button', { name: 'Dismiss hint', exact: true }).first().click();
        const after = await askHint('--hint');
        console.log(`DESKTOP-DISMISS v7 follow-up then COMPANION --hint => ${after.receiptStatus} | ${describe(after)}`);
        if (after.receiptStatus !== 'verified' || after.valid !== true) wrong.push(`status ${after.receiptStatus}, valid ${after.valid}`);
        if (after.chip && dismissedIds.includes(after.chip.id)) wrong.push(`a dismissed hint came back: ${describe(after)}`);
        if (!after.chip && !/^No (?:other )?hint for Glass Harbor right now/.test(after.receiptSummary || '')) wrong.push(`no chip and summary "${after.receiptSummary}"`);
        const sentAfter = String((after.requests || []).find(request => request.path === '/v1/actions')?.body?.arguments?.dismissed || '').split(',');
        if (sentAfter.includes(followupId)) wrong.push('the companion sent the desktop-dismissed follow-up id itself');
      }
    }
    if (NO_PATH.test(JSON.stringify(reports.slice(-40)))) wrong.push('a path in the report');
    if (wrong.length) { failed.push('--hint after dismissing'); console.log('COMPANION-WRONG --hint after dismissing ::', wrong.join('; ')); }
  }
  // Slice 26: a project Studio has seen nothing worth a hint in (no bounce, save, takes, stems or note since it was
  // added). current_hint says so plainly: verified, no hint id, no command, and the companion shows no chip.
  {
    const quietProject = path.join(home, 'Music', 'Quiet Room Project');
    fs.mkdirSync(quietProject, { recursive: true });
    fs.copyFileSync(path.join(project, 'Glass Harbor.als'), path.join(quietProject, 'Quiet Room.als'));
    await addFolders(win, [quietProject]);
    await win.waitForTimeout(8000);
    const empty = JSON.parse(await companion.ask('--hint Quiet Room').catch(error => JSON.stringify({ receiptStatus: 'harness-error', error: error.message })));
    reports.push(empty);
    console.log(`COMPANION --hint Quiet Room (nothing to say) => ${empty.receiptStatus} | ${empty.receiptSummary ?? empty.error ?? ''}`);
    transcript.push(`COMPANION --hint Quiet Room => ${empty.receiptStatus} | ${empty.receiptSummary ?? empty.error ?? ''}`, JSON.stringify(empty.requests), '');
    const wrong = [];
    if (empty.receiptStatus !== 'verified' || empty.valid !== true) wrong.push(`status ${empty.receiptStatus}, valid ${empty.valid}`);
    if (!/^No hint for Quiet Room right now\. /.test(empty.receiptSummary || '')) wrong.push(`summary "${empty.receiptSummary}"`);
    if (empty.chip !== null || empty.studioHint || empty.studioNextCommands) wrong.push('a hint or command came back');
    if (wrong.length) { failed.push('--hint (nothing to say)'); console.log('COMPANION-WRONG --hint (nothing to say) ::', wrong.join('; ')); }
  }
  // Slice 29 audit M1 and L1: a companion dismissal holds only for the event it covered, on the desktop too. A clean
  // Quiet Room Mix v1.wav is bounced and the companion dismisses its hint (Studio records it, and the composer says
  // quietly that a hint was dismissed in the companion). Then v1 is bounced again over the same file name and now clips:
  // the desktop composer must show that bounce hint (before the fix it stayed hidden for the session) and the companion
  // gets it as a new hint.
  {
    const bounces = path.join(home, 'Music', 'Quiet Room Project', 'Bounces');
    fs.mkdirSync(bounces, { recursive: true });
    const v1 = path.join(bounces, 'Quiet Room Mix v1.wav');
    const askQuiet = async line => {
      const report = JSON.parse(await companion.ask(line).catch(error => JSON.stringify({ phrase: line, receiptStatus: 'harness-error', presentationText: error.message })));
      reports.push(report);
      transcript.push(`COMPANION ${line} => ${report.receiptStatus} | ${report.presentationText || report.receiptSummary || ''}`,
        JSON.stringify({ chip: report.chip, studioHint: report.studioHint, studioDismissal: report.studioDismissal, requests: report.requests }), '');
      return report;
    };
    const isMeasuredV1 = chip => chip?.event === 'bounce_detected' && /^New bounce in Quiet Room: Quiet Room Mix v1\.wav, .* Details\?$/.test(chip.text);
    const wrong = [];
    fs.writeFileSync(v1, sineWav(440, 30, 0.2));
    let clean = await askQuiet('--hint Quiet Room');
    for (let waited = 0; waited < 90_000 && !isMeasuredV1(clean.chip); waited += 3000) {
      await win.waitForTimeout(3000);
      clean = await askQuiet('--hint Quiet Room');
    }
    console.log(`COMPANION --hint Quiet Room (clean v1) => ${clean.receiptStatus} | ${clean.chip ? clean.chip.text : clean.receiptSummary}`);
    if (!isMeasuredV1(clean.chip) || /clipped run/.test(clean.chip.text)) wrong.push(`the clean v1 bounce hint never came up: ${clean.chip?.text ?? clean.receiptSummary}`);
    else {
      const dismissed = await askQuiet('--dismiss-hint');
      console.log(`COMPANION --dismiss-hint (clean v1) => ${dismissed.receiptStatus} | studioDismissal ${dismissed.studioDismissal}`);
      if (dismissed.dismissed !== clean.chip.id || dismissed.studioDismissal !== 'dismissed') wrong.push(`dismiss ${dismissed.receiptStatus}, Studio ${dismissed.studioDismissal} ${dismissed.studioDismissalError ?? ''}`);
      const note = await win.waitForFunction(sel => /A hint for Quiet Room was dismissed in the Wavi Agent companion\./.test(document.querySelector(sel)?.textContent ?? ''),
        AGENT, { timeout: 10000 }).then(() => true, () => false);
      console.log('DESKTOP-COMPANION-NOTE', note ? 'A hint for Quiet Room was dismissed in the Wavi Agent companion.' : 'not shown');
      if (!note) wrong.push('the desktop composer did not say a hint was dismissed in the companion');
      // The re-bounce over the same file name, now clipping. Studio surfaces a path again only once the producer has
      // pressed Ignore on the first one in the bounce inbox (watcher.ts keeps a pending or resolved candidate quiet), so
      // that is done first, through the same call the inbox's Ignore button makes.
      const ignored = await win.evaluate(async name => {
        const pending = await window.waviAPI.bounces.getPending();
        const row = (pending || []).find(candidate => candidate.file_name === name);
        if (!row) return false;
        await window.waviAPI.bounces.resolve(row.id, 'ignored');
        return true;
      }, 'Quiet Room Mix v1.wav').catch(() => false);
      console.log('BOUNCE-INBOX Quiet Room Mix v1.wav', ignored ? 'ignored' : 'not pending');
      if (!ignored) wrong.push('Quiet Room Mix v1.wav was not pending in the bounce inbox');
      await win.waitForTimeout(1500);
      fs.writeFileSync(v1, sineWav(440, 30, 3));
      const clippingOnDesktop = await win.waitForFunction(sel => /New bounce in Quiet Room: Quiet Room Mix v1\.wav, [^?]*clipped run/.test(document.querySelector(sel)?.textContent ?? ''),
        AGENT, { timeout: 90000 }).then(() => true, () => false);
      const desktopText = (await win.locator(AGENT).textContent().catch(() => '') || '').match(/New bounce in Quiet Room: [^?]*\?/)?.[0] ?? 'none';
      console.log('DESKTOP-HINT-AFTER-CLIPPING-REBOUNCE', clippingOnDesktop ? `shows "${desktopText}"` : `hidden (desktop shows ${desktopText})`);
      if (!clippingOnDesktop) wrong.push('the desktop composer hid the clipping re-bounce after a companion dismissal');
      let again = await askQuiet('--hint Quiet Room');
      for (let tries = 0; tries < 10 && !(isMeasuredV1(again.chip) && /clipped run/.test(again.chip.text)); tries++) {
        await win.waitForTimeout(3000);
        again = await askQuiet('--hint Quiet Room');
      }
      console.log(`COMPANION --hint Quiet Room (clipping re-bounce) => ${again.receiptStatus} | ${again.chip ? `${again.chip.text} [${again.chip.id === clean.chip.id ? 'same id' : 'new id'}]` : again.receiptSummary}`);
      if (!isMeasuredV1(again.chip) || !/clipped run/.test(again.chip.text) || again.chip.id === clean.chip.id) wrong.push(`the companion did not get the clipping re-bounce as a new hint: ${again.chip?.text ?? again.receiptSummary}`);
      await win.screenshot({ path: path.join(out, 'companion-05-rebounce-desktop.png') });
    }
    if (NO_PATH.test(JSON.stringify(reports.slice(-30)))) wrong.push('a path in the report');
    if (wrong.length) { failed.push('companion dismissal then clipping re-bounce'); console.log('COMPANION-WRONG companion dismissal then clipping re-bounce ::', wrong.join('; ')); }
  }
  // Slice 32: more than one real project. Three more folders go in through the app's own addFolders, each a copy of the
  // Glass Harbor set under a new name: "The Wall" (led by "the"), "Master Plan" (holds "master", a measuring word) and
  // "The V5" (a name that reads like a version). The companion reads each phrase with the names in Studio's
  // capabilities, so the routed tool and project must be the one named, nothing may run on another project, and the
  // clarify and choice paths write nothing. Then a fourth folder whose set is "the wall": two projects whose names fold
  // equal, which the app allows (one row per folder), and every unquoted phrase naming it must ask, not guess.
  {
    const wrong = [];
    const projectFolder = (name, folder = `${name} Project`) => {
      const dir = path.join(home, 'Music', folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(project, 'Glass Harbor.als'), path.join(dir, `${name}.als`));
      return dir;
    };
    const wall = projectFolder('The Wall'), plan = projectFolder('Master Plan'), v5Project = projectFolder('The V5');
    // And "Café" next to "Cafe": two names the matcher keeps apart, so each must run on its own project (an exact
    // name always wins over the loose, accent-free fallback). Before slice 32 the companion's resolver compared without
    // diacritics only and found both: ambiguous.
    const cafe = projectFolder('Café'), cafePlain = projectFolder('Cafe');
    await addFolders(win, [wall, plan, v5Project, cafe, cafePlain]);
    // Names NFC, so a folder name the file system hands back decomposed (Cafe + U+0301) still reads as Café here.
    const listedNames = async () => win.evaluate(async () => (await window.waviAPI.projects.getAll()).map(p => p.project_name.normalize('NFC'))).catch(() => []);
    let names = [];
    for (let waited = 0; waited < 60_000; waited += 2000) {
      names = await listedNames();
      if (['The Wall', 'Master Plan', 'The V5', 'Café', 'Cafe'].every(name => names.includes(name))) break;
      await win.waitForTimeout(2000);
    }
    console.log('MULTI-PROJECTS', JSON.stringify(names));
    const askMulti = async (line, label = line) => {
      const report = JSON.parse(await companion.ask(line).catch(error => JSON.stringify({ phrase: line, receiptStatus: 'harness-error', presentationText: error.message })));
      reports.push(report);
      const firstLine = String(report.presentationText || report.receiptSummary || '').split('\n')[0];
      console.log(`COMPANION ${label} => ${report.receiptStatus} | ${firstLine}`);
      transcript.push(`COMPANION ${label} => ${report.receiptStatus} | ${firstLine}`, JSON.stringify({ route: report.route, requests: report.requests, valid: report.valid }), '');
      return report;
    };
    // The harness reads Studio's capabilities after each phrase, so one read-only ask first picks up the new names
    // (and proves Studio knows Master Plan by that name).
    const warm = await askMulti('--hint Master Plan');
    if (warm.receiptStatus !== 'verified' || !/^No hint for Master Plan right now\. /.test(warm.receiptSummary || '')) wrong.push(`--hint Master Plan: ${warm.receiptStatus} ${warm.receiptSummary}`);
    const outboxDirs = [project, wall, plan, v5Project, cafe, cafePlain];
    const outboxes = () => outboxDirs.map(dir => fs.existsSync(path.join(dir, 'Wavi Outbox')) ? fs.readdirSync(path.join(dir, 'Wavi Outbox')).length : 0).join(',');
    const actionsOf = report => (report.requests || []).filter(request => request.path === '/v1/actions');
    const projectIdOf = name => win.evaluate(async wanted => (await window.waviAPI.projects.getAll()).find(p => p.project_name.normalize('NFC') === wanted)?.id ?? '', name).catch(() => '');
    const ids = { 'Glass Harbor': projectId, 'The Wall': await projectIdOf('The Wall'), 'Master Plan': await projectIdOf('Master Plan'), 'The V5': await projectIdOf('The V5'),
      'Café': await projectIdOf('Café'), 'Cafe': await projectIdOf('Cafe') };
    const nameOfId = id => Object.entries(ids).find(([, value]) => value && value === id)?.[0];
    // What a routed phrase must show: the route's tool and project, the one action posted, for that project's id.
    const routed = (label, report, { tool, project: routedProject, fields, postedFor, status, text }) => {
      const problemsHere = [];
      if (report.route?.kind !== 'execute' || report.route?.tool !== tool) problemsHere.push(`route ${JSON.stringify(report.route)}`);
      if ((report.route?.project?.normalize('NFC') ?? null) !== routedProject) problemsHere.push(`route project ${report.route?.project}, expected ${routedProject}`);
      for (const [key, value] of Object.entries(fields || {})) if (report.route?.fields?.[key] !== value) problemsHere.push(`route field ${key} ${report.route?.fields?.[key]}`);
      const actions = actionsOf(report);
      if (actions.length !== 1 || actions[0].body?.tool !== tool) problemsHere.push(`actions ${JSON.stringify(actions.map(action => action.body?.tool))}`);
      else if (nameOfId(actions[0].body?.arguments?.projectId) !== postedFor) problemsHere.push(`posted for ${nameOfId(actions[0].body?.arguments?.projectId) ?? actions[0].body?.arguments?.projectId}, expected ${postedFor}`);
      if (status && !status.test(report.receiptStatus)) problemsHere.push(`status ${report.receiptStatus}`);
      // NFC first, so a name Studio or the harness sends decomposed (Cafe + U+0301) still matches the composed regex.
      if (text && !text.test(String(report.presentationText || '').normalize('NFC').split('\n')[0])) problemsHere.push(`text "${String(report.presentationText || '').split('\n')[0].slice(0, 200)}"`);
      if (NO_PATH.test(report.presentationText || '')) problemsHere.push('text shows a path');
      if (problemsHere.length) wrong.push(`${label}: ${problemsHere.join('; ')}`);
    };
    const asked = (label, report, question, before) => {
      const problemsHere = [];
      if (report.receiptStatus !== 'clarify' || report.route?.kind !== 'clarify') problemsHere.push(`status ${report.receiptStatus}, route ${JSON.stringify(report.route)}`);
      if (!question.test(report.route?.question || '')) problemsHere.push(`question "${report.route?.question}"`);
      if ((report.requests || []).length) problemsHere.push(`sent ${report.requests.length} request(s) to Studio`);
      if (report.awaitingConfirmation) problemsHere.push('an approval is pending');
      if (outboxes() !== before) problemsHere.push(`Wavi Outbox changed (${before} to ${outboxes()})`);
      if (problemsHere.length) wrong.push(`${label}: ${problemsHere.join('; ')}`);
    };

    routed('What changed in Master Plan?', await askMulti('What changed in Master Plan?'),
      { tool: 'project_changes', project: 'Master Plan', postedFor: 'Master Plan', text: /Master Plan\b/ });
    routed('Is "The Wall" ready to send?', await askMulti('Is "The Wall" ready to send?'),
      { tool: 'send_readiness', project: 'The Wall', postedFor: 'The Wall', text: /The Wall\b/ });
    routed('What should I fix next in the wall?', await askMulti('What should I fix next in the wall?'),
      { tool: 'next_fixes', project: 'The Wall', postedFor: 'The Wall', text: /The Wall\b/ });
    {
      const before = outboxes();
      asked('Prepare the wall for Maya', await askMulti('Prepare the wall for Maya'), /^“The Wall” is a project name, but those words could mean something else here\. Put the name in quotes to use that project\.$/, before);
      // Nothing is pending, so a confirmation finds nothing to confirm and writes nothing either.
      const confirm = await askMulti('Confirm send package', 'Confirm send package (after the quote question)');
      if (confirm.receiptStatus !== 'no_pending_approval' || (confirm.requests || []).length || outboxes() !== before) wrong.push(`Confirm after the quote question: ${confirm.receiptStatus}, ${outboxes()}`);
    }
    routed('What changed in Café?', await askMulti('What changed in Café?'),
      { tool: 'project_changes', project: 'Café', postedFor: 'Café', text: /^Café has no published version\b/u });
    routed('What changed in “Cafe”?', await askMulti('What changed in “Cafe”?'),
      { tool: 'project_changes', project: 'Cafe', postedFor: 'Cafe', text: /^Cafe has no published version\b/ });
    // Audit fix: a quoted name no project folds to falls back to the accent-free comparison, and runs only when exactly
    // one project matches. “Máster Plan” is Master Plan; “Cafè” loosely equals both Café and Cafe, so it asks and posts
    // nothing.
    routed('What changed in “Máster Plan”?', await askMulti('What changed in “Máster Plan”?'),
      { tool: 'project_changes', project: 'Máster Plan', postedFor: 'Master Plan', text: /^Master Plan has no published version\b/ });
    {
      const before = outboxes();
      const looseTwo = await askMulti('What changed in “Cafè”?');
      // Slice 34: the panel names both projects (in Studio's order, so either) and says how to choose; before, "Which
      // project? Include its full name in the command", though the full name had been given.
      const looseText = String(looseTwo.presentationText || '').normalize('NFC');
      const loose = /^“Cafè” could be “(Café|Cafe)” or “(Café|Cafe)”\. Say the name exactly as it is spelled, or select the project in Wavi Studio and ask without the name\.$/u.exec(looseText);
      if (looseTwo.route?.kind !== 'execute' || looseTwo.route?.project?.normalize('NFC') !== 'Cafè' || looseTwo.receiptStatus !== 'error:ambiguous_project'
        || actionsOf(looseTwo).length || outboxes() !== before || !loose || loose[1] === loose[2]) {
        wrong.push(`What changed in “Cafè”?: ${looseTwo.receiptStatus}, route ${JSON.stringify(looseTwo.route)}, ${actionsOf(looseTwo).length} action(s), text "${looseText.slice(0, 200)}"`);
      }
    }
    // M1: "the v5" stays version 5 of the selected project with a project named "The V5" listed.
    // With no project selected in Studio and seven indexed (Glass Harbor, Quiet Room and the five above), the
    // selected-project reading has nowhere to run: the companion asks which project and posts nothing (it never picks
    // The V5 because the words sound like it).
    {
      const unselected = await askMulti('Is the v5 ready to send?', 'Is the v5 ready to send? (no project selected)');
      if (unselected.route?.kind !== 'execute' || unselected.route?.tool !== 'send_readiness' || unselected.route?.project != null
        || unselected.route?.fields?.version !== '5' || unselected.receiptStatus !== 'error:ambiguous_project' || actionsOf(unselected).length) {
        wrong.push(`Is the v5 ready to send? (no project selected): ${unselected.receiptStatus}, route ${JSON.stringify(unselected.route)}, ${actionsOf(unselected).length} action(s)`);
      }
    }
    // The producer picks Glass Harbor in the composer, which is Studio's selected project for the companion too. Then it
    // runs there as version 5, not on The V5.
    const PICKER = 'select[aria-label="Command project"]';
    const glassOption = await win.evaluate(([sel, id]) => [...(document.querySelector(sel)?.options ?? [])].some(option => option.value === id) ? id : '', [PICKER, projectId]).catch(() => '');
    if (glassOption) await win.selectOption(PICKER, glassOption);
    // Wait until Studio's capabilities (what the harness reads) name Glass Harbor as the selected project, rather than a
    // fixed pause: the picker change reaches main over IPC.
    let selectedSeen = false;
    for (let waited = 0; waited < 15_000 && !selectedSeen; waited += 250) {
      const capabilities = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/v1/capabilities`, { headers: { 'X-Wavi-Token': bridgeToken } })
        .then(res => res.ok ? res.json() : null).catch(() => null);
      selectedSeen = !!glassOption && capabilities?.host?.selectedProjectId === glassOption;
      if (!selectedSeen) await win.waitForTimeout(250);
    }
    if (!selectedSeen) wrong.push('Studio did not report Glass Harbor as its selected project after it was picked in the composer');
    routed('Is the v5 ready to send?', await askMulti('Is the v5 ready to send?', 'Is the v5 ready to send? (Glass Harbor selected)'),
      { tool: 'send_readiness', project: null, fields: { version: '5' }, postedFor: 'Glass Harbor', text: /^(?!.*The V5)/ });

    // The duplicate: a second folder whose set is "the wall".
    const wallTwo = projectFolder('the wall', 'Wall Demos Project');
    outboxDirs.push(wallTwo);
    await addFolders(win, [wallTwo]);
    for (let waited = 0; waited < 60_000; waited += 2000) {
      names = await listedNames();
      if (names.filter(name => name.toLowerCase() === 'the wall').length === 2) break;
      await win.waitForTimeout(2000);
    }
    const duplicates = names.filter(name => name.toLowerCase() === 'the wall').length;
    console.log('MULTI-DUPLICATE', duplicates === 2 ? 'two projects fold to "the wall"' : `only ${duplicates} (the app did not keep both)`, JSON.stringify(names));
    if (duplicates !== 2) wrong.push(`the app kept ${duplicates} projects named the wall`);
    else {
      await askMulti('--hint Master Plan', '--hint Master Plan (reads the names again)');
      const dupBefore = outboxes();
      asked('What changed in the wall? (duplicate)', await askMulti('What changed in the wall?', 'What changed in the wall? (duplicate)'), /^More than one project is named “the wall”\. Select the one you mean in Wavi Studio, then ask without the name\.$/, dupBefore);
      asked('What should I fix next in The Wall? (duplicate)', await askMulti('What should I fix next in The Wall?', 'What should I fix next in The Wall? (duplicate)'), /^More than one project is named “The Wall”\. Select the one you mean in Wavi Studio, then ask without the name\.$/, dupBefore);
      asked('Prepare the wall for Maya (duplicate)', await askMulti('Prepare the wall for Maya', 'Prepare the wall for Maya (duplicate)'), /^More than one project is named “the wall”\./, dupBefore);
      // Quoted, the name is the project as quoted; with two such projects nothing may run on either.
      const quoted = await askMulti('Is "The Wall" ready to send?', 'Is "The Wall" ready to send? (duplicate)');
      const quotedActions = actionsOf(quoted);
      // Slice 34: and the panel says the two share the name, the same sentence as Studio's composer.
      const quotedText = String(quoted.presentationText || '');
      if (quoted.route?.project !== 'The Wall' || quotedActions.length || quoted.receiptStatus !== 'error:ambiguous_project'
        || !/^More than one project is named “The Wall”\. Select the one you mean in Wavi Studio, then ask without the name\.$/.test(quotedText)) {
        wrong.push(`quoted duplicate: ${quoted.receiptStatus}, route ${JSON.stringify(quoted.route)}, actions ${JSON.stringify(quotedActions.map(action => action.body))}, text "${quotedText.slice(0, 200)}"`);
      }
      if (outboxes() !== dupBefore) wrong.push('Wavi Outbox changed on the duplicate questions');
    }
    if (NO_PATH.test(JSON.stringify(reports.slice(-20)))) wrong.push('a path in the report');
    if (wrong.length) { failed.push('multiple projects'); console.log('COMPANION-WRONG multiple projects ::', wrong.join(' || ')); }
  }
  await companion.close();
  fs.writeFileSync(path.join(out, 'companion-harness-stderr.txt'), companion.stderr());

  // Slice 33: hint dismissals survive a restart. Quit Studio and relaunch it on the same profile (same user data folder
  // and HOME, signed in again with the same mock token, so the same account). The return digest for Glass Harbor comes
  // back with the same content after a restart (Maya's notes are still open on the mock), so: relaunch, select Glass
  // Harbor, dismiss the digest on the desktop; quit and relaunch again, select Glass Harbor, and the same digest stays
  // dismissed (the companion's current_hint says it was dismissed in Wavi Studio, which proves Studio had it), while a new
  // bounce's hint still shows on both surfaces. Then a new note from Leo changes the digest's content, and after a third relaunch
  // that digest shows. The saved file holds no path, name or hint text.
  {
    const wrong = [];
    const digestLine = /Back on Glass Harbor: \d+ things? open, most urgent: .*? Fix list\?/;
    const hintsFile = path.join(out, 'userdata', 'hint-dismissals.json');
    const relaunch = async label => {
      await app.close().catch(() => undefined);
      earlierLogs.push(...logs, `\n----- relaunch: ${label} -----\n`);
      ({ app, win, logs } = await launchApp(appDir, out, home));
      await win.waitForSelector(AGENT, { timeout: 30000 }).catch(() => undefined);
    };
    const glassId = projectId;
    // The digest comes when the shown project changes to Glass Harbor and no other hint for it came in the last minute;
    // select another project and back until it shows (or two minutes pass). Returns the line, or null.
    const showGlass = async (want, ms) => {
      const select = win.locator('select[aria-label="Command project"]');
      const other = await win.evaluate(async id => (await window.waviAPI.projects.getAll()).find(p => p.id !== id)?.id ?? '', glassId).catch(() => '');
      const deadline = Date.now() + ms;
      let text = '';
      for (let round = 0; Date.now() < deadline; round++) {
        if (round % 6 === 0) {
          if (other) await select.selectOption(other).catch(() => undefined);
          await win.waitForTimeout(500);
          await select.selectOption(glassId).catch(() => undefined);
        }
        await win.waitForTimeout(4000);
        text = await win.locator(AGENT).textContent().catch(() => '') || '';
        if (want(text)) break;
      }
      return text;
    };
    await relaunch('dismiss the digest');
    const shownText = await showGlass(text => digestLine.test(text), 150_000);
    const digest = shownText.match(digestLine)?.[0] ?? null;
    console.log('RESTART-1 digest', digest ?? `not shown; the composer shows "${shownText.slice(0, 200)}"`);
    if (!digest) wrong.push('no return digest for Glass Harbor after the first relaunch');
    else {
      await win.getByRole('button', { name: 'Dismiss hint', exact: true }).first().click();
      await win.waitForTimeout(1500);
      const after = await win.locator(AGENT).textContent().catch(() => '') || '';
      console.log('RESTART-1 desktop Dismiss hint pressed;', digestLine.test(after) ? 'the digest still shows' : 'the digest is gone');
      if (digestLine.test(after)) wrong.push('the digest still shows after Dismiss hint');
    }
    const saved = fs.existsSync(hintsFile) ? fs.readFileSync(hintsFile, 'utf8') : '';
    let savedRows = null;
    try { savedRows = JSON.parse(saved); } catch { savedRows = null; }
    console.log('RESTART-1 saved file', savedRows ? `${savedRows.hints.length} hint(s), ${savedRows.events.length} event(s), mode ${(fs.statSync(hintsFile).mode & 0o777).toString(8)}` : 'missing or unreadable');
    if (!savedRows || !savedRows.hints.some(row => row.by === 'desktop')) wrong.push('no desktop dismissal in the saved file');
    if (/Glass|Harbor|Maya|Users|home|\.wav|digest|bounce|Back on|wv_e2e/i.test(saved)) wrong.push('the saved file holds a path, name, hint text or token');
    if (saved && Object.keys(savedRows || {}).sort().join() !== 'account,caps,events,hints,salt,v') wrong.push(`saved file keys ${Object.keys(savedRows || {}).join()}`);

    await relaunch('the digest stays dismissed');
    // Long enough for the digest to come again (it came within seconds after the first relaunch); stop if it shows.
    const laterText = await showGlass(text => digestLine.test(text), 45_000);
    const back = digestLine.test(laterText);
    console.log('RESTART-2 digest', back ? `came back: "${laterText.match(digestLine)[0]}"` : 'stays dismissed on the desktop');
    if (back) wrong.push('the dismissed digest came back after the restart');
    const restartToken = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : '';
    const again = startHarness(binary, { ...process.env, HOME: home, WAVI_BRIDGE_TOKEN_PATH: tokenPath });
    const askAgain = async line => {
      const report = JSON.parse(await again.ask(line).catch(error => JSON.stringify({ receiptStatus: 'harness-error', receiptSummary: error.message })));
      reports.push(report);
      transcript.push(`COMPANION (after restart) ${line} => ${report.receiptStatus} | ${report.receiptSummary || ''}`, JSON.stringify({ chip: report.chip, requests: report.requests }), '');
      return report;
    };
    const quiet = await askAgain('--hint Glass Harbor');
    console.log(`RESTART-2 COMPANION --hint Glass Harbor => ${quiet.receiptStatus} | ${quiet.chip ? `${quiet.chip.text} [${quiet.chip.event}]` : quiet.receiptSummary}`);
    if (quiet.chip?.event === 'return_digest') wrong.push('the companion got the dismissed digest after the restart');
    if (!quiet.chip && !/^No hint for Glass Harbor right now: the ones Studio has were dismissed or answered in Wavi Studio\./.test(quiet.receiptSummary || '')) {
      wrong.push(`the companion's summary after the restart "${quiet.receiptSummary}"`);
    }
    // A new event's hint still shows: a hot new bounce of Glass Harbor.
    fs.writeFileSync(path.join(project, 'Bounces', 'Glass Harbor Mix v8.wav'), sineWav(440, 10, 1.15));
    const v8Line = /New bounce in Glass Harbor: Glass Harbor Mix v8\.wav[,.]/;
    const v8 = await win.waitForFunction(([sel, source]) => new RegExp(source).test(document.querySelector(sel)?.textContent ?? ''),
      [AGENT, v8Line.source], { timeout: 60000 }).then(() => true, () => false);
    let v8Hint = await askAgain('--hint Glass Harbor');
    for (let tries = 0; tries < 5 && !/Mix v8\.wav/.test(v8Hint.chip?.text || ''); tries++) { await win.waitForTimeout(3000); v8Hint = await askAgain('--hint Glass Harbor'); }
    console.log('RESTART-2 new bounce', v8 ? 'Mix v8 hint shows on the desktop' : 'no Mix v8 hint on the desktop',
      `| COMPANION --hint Glass Harbor => ${v8Hint.receiptStatus} | ${v8Hint.chip ? `${v8Hint.chip.text} [${v8Hint.chip.event}]` : v8Hint.receiptSummary}`);
    if (!v8) wrong.push('the new bounce raised no hint on the desktop after the restart');
    if (!/Mix v8\.wav/.test(v8Hint.chip?.text || '')) wrong.push('the companion did not get the new bounce hint after the restart');
    await win.screenshot({ path: path.join(out, 'companion-06-after-restart.png') });
    await again.close();
    if (restartToken && JSON.stringify(reports.slice(-8)).includes(restartToken)) wrong.push('the bridge token in the report');
    if (NO_PATH.test(JSON.stringify(reports.slice(-8)))) wrong.push('a path in the report');

    // A saved desktop dismissal covers only the same content after a restart: another collaborator adds a note (a new
    // group on the fix list; another note from Maya on the same version would join her group and leave the digest as it
    // was), so the next digest for Glass Harbor has new content, and after one more relaunch it shows on the desktop
    // although the earlier one was dismissed (before the audit fix the hashed id alone hid it for a day).
    const added = await harness('/__e2e/notes', { action: 'add', projectName: 'Glass Harbor', versionId: published?.versionId, author: 'Leo',
      text: 'kick drum masks the bass in the drop', timestampSeconds: 140 });
    console.log('RESTART-3 note added', added.status);
    await relaunch('a digest with new content shows');
    const newText = await showGlass(text => digestLine.test(text), 150_000);
    const newDigest = newText.match(digestLine)?.[0] ?? null;
    console.log('RESTART-3 digest', newDigest ? `shows: "${newDigest}"` : `not shown; the composer shows "${newText.slice(0, 200)}"`);
    if (!newDigest) wrong.push('a digest with new content did not show on the desktop after the restart');
    else if (newDigest === digest) wrong.push('the digest after the new note has the same content as the dismissed one');
    await win.screenshot({ path: path.join(out, 'companion-07-new-digest-after-restart.png') });
    if (wrong.length) { failed.push('dismissals after a restart'); console.log('COMPANION-WRONG dismissals after a restart ::', wrong.join(' || ')); }
    else console.log('RESTART-PASSED the digest dismissed before the restart stays dismissed; the new bounce and a digest with new content show');
  }
  await finish();
  if (failed.length) throw new Error(`COMPANION-FAILED ${failed.join(' | ')}`);
  console.log('COMPANION-PASSED', `${reports.length} phrases`);
})().catch(e => { console.error('E2E-FAIL', e.message); if (!/^COMPANION-FAILED/.test(e.message)) console.log('COMPANION-FAILED', e.message); process.exit(1); });
