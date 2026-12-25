// Proves Studio Remote end to end in the real app: Studio pairs from its Remote page, then this
// script acts as the phone against e2e/mock-api.cjs (claim the pairing, queue typed assistant
// commands) and Studio picks them up on its own through the background poll (electron/remotePoller.ts),
// which runs the same receiver and executor as the manual "Check pending commands" button. Writes <out>/remote-transcript.txt and screenshots, and exits
// non-zero on any failed assertion. See e2e/README.md and docs/continuation/remote-e2e.md.
const path = require('path'), fs = require('fs'), crypto = require('crypto');
const { MOCK_PORT, buildFixture, launchApp, addFolders, dropBounces } = require('./lib.cjs');

const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const PHONE_TOKEN = 'phone_e2e_owner'; // the same owner signed in on the web, per the mock's accounts

(async () => {
  const appDir = process.argv[2], out = process.argv[3];
  if (!appDir || !out) throw new Error('usage: node e2e/remote.e2e.cjs <appDir> <outDir>');
  fs.mkdirSync(out, { recursive: true });
  const transcript = [], failures = [], raws = [];
  const note = line => { transcript.push(line); console.log(line); };
  const check = (ok, label, detail = '') => {
    note(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
    if (!ok) failures.push(label);
  };
  const phone = async (action, body = {}) => {
    const res = await fetch(`${MOCK}/__e2e/phone`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${PHONE_TOKEN}` },
      body: JSON.stringify({ action, ...body }) });
    const raw = await res.text();
    return { status: res.status, raw, data: JSON.parse(raw) };
  };

  const { home, project, library } = buildFixture(appDir, out);
  const { app, win, logs } = await launchApp(appDir, out, home);
  let screenshotIndex = 0;
  const shot = async name => win.screenshot({ path: path.join(out, `remote-${String(++screenshotIndex).padStart(2, '0')}-${name}.png`) });
  try {
    await addFolders(win, [project, library]);
    await win.waitForTimeout(8000);
    await dropBounces(win, project);

    // The phone names cloud projects. Studio's own sync links the local project through
    // `daw-sync`; wait until the mock has seen that link for the owner.
    // The mock keeps state in memory, so a second run against the same mock would see two links.
    let linked = [];
    for (let i = 0; i < 60 && !linked.length; i++) {
      linked = (await phone('list-projects')).data.projects?.filter(p => /Glass Harbor/.test(p.name)) ?? [];
      if (!linked.length) await win.waitForTimeout(1000);
    }
    const cloud = linked.length === 1 ? linked[0] : null;
    check(!!cloud, 'Studio linked the fixture project to a cloud id through daw-sync',
      cloud ? `${cloud.name} ${cloud.id}` : linked.length ? 'more than one link: restart e2e/mock-api.cjs before each run' : 'no link');
    if (!cloud) throw new Error('No cloud link, cannot address the project from the phone');

    // Pair the way the producer does: Settings, Remote, Generate Pairing Code.
    await win.getByRole('button', { name: 'Settings', exact: true }).first().click();
    await win.getByRole('button', { name: 'Remote', exact: true }).first().click();
    await win.getByText('Mobile Device Pairing').waitFor({ timeout: 10000 });
    const pair = async () => {
      await win.getByRole('button', { name: 'Generate Pairing Code' }).click();
      const code = win.locator('.font-mono.text-2xl');
      await code.waitFor({ timeout: 10000 });
      await win.waitForTimeout(300);
      return (await code.innerText()).trim();
    };
    const refresh = async () => { await win.getByRole('button', { name: 'Refresh' }).click(); await win.waitForTimeout(800); };
    const code = await pair();
    check(/^[0-9A-F]{6}$/.test(code), 'Studio created a pairing code from the Remote page', code);
    await shot('pairing-code');

    const claimed = await phone('claim-pairing', { pairingCode: code, mobileDeviceName: 'E2E Phone', scopes: ['assistant:read'] });
    check(claimed.status === 200 && claimed.data.session?.status === 'active', 'phone claimed the pairing with assistant:read', claimed.raw.slice(0, 200));
    const sessionId = claimed.data.session.id;
    const reclaim = await phone('claim-pairing', { pairingCode: code, mobileDeviceName: 'Second phone', scopes: ['assistant:read'] });
    check(reclaim.status === 404, 'a used pairing code cannot be claimed twice', String(reclaim.status));
    await refresh();
    await shot('paired-session');

    const pollStatus = () => win.getByTestId('remote-poll-status').innerText().catch(() => '');
    // Wait for Studio to finish a command on its own. Nobody clicks anything here.
    const settle = async (commandId, timeoutMs = 20000) => {
      const started = Date.now();
      let got;
      do {
        got = await phone('get-command', { commandId });
        if (!['queued', 'running'].includes(got.data.command?.status)) break;
        await win.waitForTimeout(500);
      } while (Date.now() - started < timeoutMs);
      return { got, ms: Date.now() - started };
    };
    // Queue one command as the phone and read the result back once the background poll ran it.
    const run = async (label, payload, session = sessionId, actionType = 'agent_command') => {
      const queued = await phone('queue-command', { sessionId: session, actionType, payload });
      if (queued.status !== 200) return { queued, command: null, raw: queued.raw };
      const { got, ms } = await settle(queued.data.command.id);
      raws.push(got.raw);
      note(`\n> phone ${actionType} ${JSON.stringify(payload)}  (${label})\nstudio: ${await pollStatus()} (settled after ${ms} ms)\nraw: ${got.raw}`);
      return { queued, command: got.data.command, raw: got.raw };
    };
    const receiptOf = r => r.command?.receipt ?? {};
    const evidenceText = r => JSON.stringify(receiptOf(r).receipt ?? receiptOf(r));

    // ── background pickup: two commands queued at once, no click on "Check pending commands" ──
    const mixQueued = await phone('queue-command', { sessionId, actionType: 'agent_command', payload: { tool: 'check_mix', projectId: cloud.id, fields: {} } });
    const cmpQueued = await phone('queue-command', { sessionId, actionType: 'agent_command', payload: { tool: 'compare_mix_versions', projectId: cloud.id, fields: {} } });
    const [mixDone, cmpDone] = await Promise.all([settle(mixQueued.data.command.id), settle(cmpQueued.data.command.id)]);
    const mix = { command: mixDone.got.data.command, raw: mixDone.got.raw };
    const cmp = { command: cmpDone.got.data.command, raw: cmpDone.got.raw };
    raws.push(mix.raw, cmp.raw);
    note(`\n> phone queued check_mix and compare_mix_versions, nobody clicked\nraw: ${mix.raw}\nraw: ${cmp.raw}`);
    check(mix.command?.status === 'completed' && cmp.command?.status === 'completed',
      'Studio ran two queued phone commands on its own within 20 s', `${mixDone.ms} ms and ${cmpDone.ms} ms`);
    // The page reads main's status once a second, and main records the check after the last ack.
    let listening = '';
    for (let i = 0; i < 10 && !/\(checked \d+ s ago\)/.test(listening); i++) { listening = await pollStatus(); await win.waitForTimeout(500); }
    check(/^Listening for phone commands \(checked \d+ s ago\)/.test(listening), 'the Remote page says it is listening', listening);
    await shot('listening');

    // ── read-only tools through the same executor ──
    check(mix.command?.status === 'completed' && receiptOf(mix).status === 'verified' && /Mix v3\.wav/.test(evidenceText(mix)),
      'check_mix returns the executor receipt for the latest bounce', receiptOf(mix).receipt?.summary ?? receiptOf(mix).reason);
    check(receiptOf(cmp).status === 'verified' && /v2/.test(evidenceText(cmp)) && /v3/.test(evidenceText(cmp)),
      'compare_mix_versions compares v2 and v3', receiptOf(cmp).receipt?.summary ?? receiptOf(cmp).reason);
    // The manual button still works next to the background poll. The poll may win the race to the
    // command, in which case the button honestly says there was nothing left.
    const manualQueued = await phone('queue-command', { sessionId, actionType: 'agent_command', payload: { tool: 'check_mix', projectId: cloud.id, fields: {} }, hold: true });
    await phone('release-command', { commandId: manualQueued.data.command.id });
    await win.getByRole('button', { name: 'Check pending commands' }).click();
    await win.getByRole('button', { name: 'Check pending commands' }).waitFor({ timeout: 60000 });
    const manualMsg = await win.getByText(/Checked \d+ pending command|No pending commands|Could not confirm/).first().innerText().catch(() => '');
    const manual = await settle(manualQueued.data.command.id);
    raws.push(manual.got.raw);
    note(`\n> phone check_mix, then a click on Check pending commands\nstudio: ${manualMsg}\nraw: ${manual.got.raw}`);
    check(/Checked 1 pending command|No pending commands/.test(manualMsg) && manual.got.data.command?.status === 'completed',
      'the manual Check pending commands button still runs and reports', manualMsg);
    const takes = await run('review_takes', { tool: 'review_takes', projectId: cloud.id, fields: {} });
    check(receiptOf(takes).status === 'verified' && /Lead Vox take/.test(evidenceText(takes)),
      'review_takes reads the vocal takes', receiptOf(takes).receipt?.summary ?? receiptOf(takes).reason);
    const delivery = await run('check_delivery', { tool: 'check_delivery', projectId: cloud.id, fields: { preset: 'distribution' } });
    check(receiptOf(delivery).status === 'verified' && /checks? fail/.test(receiptOf(delivery).receipt?.summary ?? '') && /Mix v3\.wav/.test(evidenceText(delivery)),
      'check_delivery measures the latest bounce against distribution guidance', receiptOf(delivery).receipt?.summary ?? receiptOf(delivery).reason);
    const stems = await run('check_stems', { tool: 'check_stems', projectId: cloud.id, fields: {} });
    check(receiptOf(stems).status === 'verified' && /Drums\.wav/.test(receiptOf(stems).receipt?.summary ?? ''),
      'check_stems measures the Stems folder from the phone', receiptOf(stems).receipt?.summary ?? receiptOf(stems).reason);
    const samples = await run('find_samples', { tool: 'find_samples', projectId: cloud.id, fields: {} });
    check(receiptOf(samples).status === 'verified' && /Kick Punchy 92 BPM\.wav/.test(evidenceText(samples)),
      'find_samples searches the sample library', `${receiptOf(samples).status}: ${receiptOf(samples).receipt?.summary ?? receiptOf(samples).reason}`);

    const notesDir = path.join(project, 'Wavi Notes');
    const report = await run('preview_session_report', { tool: 'preview_session_report', projectId: cloud.id, fields: {} });
    const rep = receiptOf(report);
    check(rep.status === 'verified' && /Glass Harbor/.test(evidenceText(report)) && (rep.receipt?.evidence?.length ?? 0) > 3,
      'preview_session_report returns the note text to the phone', `${rep.receipt?.evidence?.length ?? 0} lines`);
    check(!/approval|confirmTool/i.test(report.raw) && !/"token"/i.test(report.raw) && rep.status !== 'preview',
      'no approval token or preview appears anywhere in the raw report JSON');
    check(!fs.existsSync(notesDir), 'previewing the report wrote nothing to disk');

    const write = await run('write_session_report', { tool: 'write_session_report', projectId: cloud.id, fields: {} });
    check(receiptOf(write).status === 'requires_desktop', 'write_session_report comes back requires_desktop', receiptOf(write).reason);
    // The refused write now waits in Studio's "From your phone" list instead of being lost. The phone
    // only learns that it is waiting: no preview, no approval token, and nothing is written.
    check(receiptOf(write).waiting_on_desktop === true && /open Wavi Studio to review and approve/.test(receiptOf(write).waiting_message ?? ''),
      'write_session_report is saved for the computer (waiting_on_desktop)', receiptOf(write).waiting_message);
    check(!/approval|confirmTool|preview_session_report/i.test(write.raw) && !/"token"/i.test(write.raw),
      'the waiting receipt carries no approval token or preview', write.raw.slice(0, 300));
    check(!fs.existsSync(notesDir), 'saving the request for the computer wrote nothing to disk');
    const fromPhone = win.getByRole('group', { name: 'From your phone' });
    await fromPhone.waitFor({ timeout: 10000 }).catch(() => undefined);
    check(/Save a session note/.test(await fromPhone.innerText().catch(() => '')), 'the composer lists the waiting request under From your phone');
    await shot('from-your-phone');
    const smuggled = await run('approval token in fields', { tool: 'check_mix', projectId: cloud.id, fields: { approvalToken: crypto.randomUUID() } });
    check(receiptOf(smuggled).status === 'requires_desktop', 'an approval token sent from the phone is refused');
    check(!fs.existsSync(notesDir), 'no session notes file exists after the write attempt');

    // The one-ask hand-off from the phone: the same checks run, the note comes back as text, nothing is saved.
    const handoff = await run('mix_handoff workflow', { workflow: 'mix_handoff', projectId: cloud.id, reader: 'mix engineer' }, sessionId, 'workflow_proposal');
    const handoffRun = receiptOf(handoff).run;
    const handoffSteps = handoffRun?.steps ?? [];
    check(handoffSteps.length === 4 && handoffSteps.every(step => step.effect === 'read_only'),
      'mix_handoff runs from the phone as 4 read-only steps', handoffSteps.map(step => `${step.tool}:${step.status}`).join(', ') || handoff.raw.slice(0, 300));
    check(handoffSteps.find(step => step.tool === 'check_stems')?.status === 'verified' && /mix engineer/.test(handoff.raw),
      'the phone gets the stem check and the note text for the mix engineer');
    check(!/approvalToken|confirmTool/.test(handoff.raw) && !fs.existsSync(notesDir),
      'the phone hand-off carries no approval token and writes nothing to disk');

    // ── free text: the phone types a sentence, Studio's window reads it with the composer's matcher ──
    const said = (sentence) => ({ projectId: cloud.id, text: sentence });
    const stemText = await run('free text: stems', said('Are my stems ready to send?'), sessionId, 'agent_text');
    check(receiptOf(stemText).status === 'verified' && receiptOf(stemText).understood?.message === 'Understood as: Stem Check'
      && /Drums\.wav/.test(receiptOf(stemText).receipt?.summary ?? ''),
      'a typed "Are my stems ready to send?" runs Stem Check and says so', receiptOf(stemText).understood?.message ?? stemText.raw.slice(0, 300));
    const handoffText = await run('free text: hand-off', said('Get this ready for my mix engineer'), sessionId, 'agent_text');
    const handoffTextSteps = receiptOf(handoffText).run?.steps ?? [];
    check(receiptOf(handoffText).status === 'workflow' && handoffTextSteps.length === 4 && handoffTextSteps.every(step => step.effect === 'read_only')
      && !/approvalToken|confirmTool/.test(handoffText.raw) && !fs.existsSync(notesDir),
      'a typed "Get this ready for my mix engineer" runs the hand-off read-only and saves nothing',
      handoffTextSteps.map(step => `${step.tool}:${step.status}`).join(', ') || handoffText.raw.slice(0, 300));
    const linkText = await run('free text: share', said('Create a private link with stems'), sessionId, 'agent_text');
    check(receiptOf(linkText).status === 'requires_desktop' && receiptOf(linkText).tool === 'create_private_link',
      'a typed request to share comes back requires_desktop', receiptOf(linkText).reason);
    // "Prepare the mix for Maya" from the phone: a send package writes into the project folder, so it waits for
    // the computer. The phone gets no preview and no token, and nothing is written until Approve on the desktop.
    const outboxDir = path.join(project, 'Wavi Outbox');
    const packageText = await run('free text: send package', said('Prepare the mix for Maya'), sessionId, 'agent_text');
    check(receiptOf(packageText).status === 'requires_desktop' && receiptOf(packageText).tool === 'prepare_send_package'
      && receiptOf(packageText).waiting_on_desktop === true,
      'a typed "Prepare the mix for Maya" waits for desktop approval (requires_desktop, waiting_on_desktop)', receiptOf(packageText).reason ?? packageText.raw.slice(0, 300));
    check(!/approvalToken|confirmTool|"token"/i.test(packageText.raw) && !packageText.raw.includes(home),
      'the send package receipt carries no approval token and no path', packageText.raw.slice(0, 300));
    check(!fs.existsSync(outboxDir), 'asking from the phone wrote nothing to disk');
    {
      const fromPhoneList = win.getByRole('group', { name: 'From your phone' });
      const item = fromPhoneList.getByRole('button', { name: /Prepare the send package for Maya/ }).first();
      await item.waitFor({ timeout: 10000 }).catch(() => undefined);
      await item.click({ timeout: 5000 }).catch(() => undefined);
      const AGENT_LINE = 'section[aria-label="Wavi Agent"] [aria-live="polite"]';
      await win.waitForFunction(sel => /^(Awaiting approval|Not found|Not available|Failed)\b/.test(document.querySelector(sel)?.textContent ?? ''), AGENT_LINE, { timeout: 90000 }).catch(() => undefined);
      const pending = (await win.locator(AGENT_LINE).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      check(/^Awaiting approval \u00b7 Prepare Glass Harbor .+ for Maya in Glass Harbor.s project folder\? Studio would create Wavi Outbox\//.test(pending) && !fs.existsSync(outboxDir),
        'choosing the phone request on the computer shows the package preview and still writes nothing', pending.slice(0, 300));
      await shot('send-package-from-phone');
      await win.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 5000 }).catch(() => undefined);
      await win.waitForFunction(sel => /^(Verified|Not found|Not available|Failed)\b/.test(document.querySelector(sel)?.textContent ?? ''), AGENT_LINE, { timeout: 60000 }).catch(() => undefined);
      const done = (await win.locator(AGENT_LINE).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      const packaged = fs.existsSync(outboxDir) ? fs.readdirSync(outboxDir) : [];
      check(/^Verified \u00b7 Prepared .+ for Maya in Wavi Outbox\. Nothing was sent\./.test(done) && packaged.length === 1,
        'after Approve on the computer the package is written, and only then', `${done.slice(0, 200)} | ${JSON.stringify(packaged)}`);
    }
    const vagueText = await run('free text: not understood', said('make it slap harder'), sessionId, 'agent_text');
    check(receiptOf(vagueText).status === 'not_understood' && (receiptOf(vagueText).examples?.length ?? 0) > 0,
      'a sentence Studio does not recognize is not_understood with examples, nothing ran', receiptOf(vagueText).examples?.join(' | '));
    const hiddenText = await run('free text: control character', said('Check the latest mix\u202e'), sessionId, 'agent_text');
    check(receiptOf(hiddenText).status === 'denied', 'typed text with a hidden control character is refused', receiptOf(hiddenText).reason);

    // ── refusals ──
    const unknown = await run('unknown tool', { tool: 'delete_everything', projectId: cloud.id, fields: {} });
    check(receiptOf(unknown).status === 'denied', 'an unknown tool is refused', receiptOf(unknown).reason);
    const inherited = await run('inherited property as tool', { tool: 'toString', projectId: cloud.id, fields: {} });
    check(receiptOf(inherited).status === 'denied', 'an inherited property name is not a tool', receiptOf(inherited).reason);
    const notRemote = await run('real tool outside the allowlist', { tool: 'navigate_to_comment', projectId: cloud.id, fields: {} });
    check(receiptOf(notRemote).status === 'denied', 'a Studio tool not in REMOTE_READ_ONLY_TOOLS is refused', receiptOf(notRemote).reason);
    const link = await run('write tool outside the allowlist', { tool: 'create_private_link', projectId: cloud.id, fields: {} });
    check(receiptOf(link).status === 'requires_desktop', 'a sharing tool not in REMOTE_READ_ONLY_TOOLS comes back requires_desktop', receiptOf(link).reason);
    const missing = await run('unknown projectId', { tool: 'check_mix', projectId: crypto.randomUUID(), fields: {} });
    check(receiptOf(missing).status === 'not_found', 'an unknown cloud projectId is not_found', receiptOf(missing).reason);
    const badId = await run('non-uuid projectId', { tool: 'check_mix', projectId: '../../etc', fields: {} });
    check(receiptOf(badId).status === 'denied', 'a malformed projectId is refused', receiptOf(badId).reason);
    const extra = await run('extra payload key', { tool: 'check_mix', projectId: cloud.id, fields: {}, approve: true });
    check(receiptOf(extra).status === 'denied', 'an extra payload key is refused', receiptOf(extra).reason);

    // A pairing without assistant:read cannot use the assistant.
    const narrowCode = await pair();
    const narrow = await phone('claim-pairing', { pairingCode: narrowCode, mobileDeviceName: 'E2E Phone (no assistant)', scopes: ['comments:navigate'] });
    const noScope = await run('pairing without assistant:read', { tool: 'check_mix', projectId: cloud.id, fields: {} }, narrow.data.session.id);
    check(noScope.command?.status === 'failed' && !noScope.command?.receipt, 'a pairing without assistant:read is refused', noScope.command?.error_message);

    // Revoked after queueing: the backend already has the command, so only Studio's own re-check stops it.
    const revokeCode = await pair();
    const doomed = await phone('claim-pairing', { pairingCode: revokeCode, mobileDeviceName: 'E2E Phone (revoked)', scopes: ['assistant:read'] });
    const doomedId = doomed.data.session.id;
    // Held by the mock so the background poll cannot run it before the revoke lands.
    const queued = await phone('queue-command', { sessionId: doomedId, actionType: 'agent_command',
      payload: { tool: 'check_mix', projectId: cloud.id, fields: {} }, hold: true });
    await refresh();
    await win.locator('div.justify-between', { hasText: 'E2E Phone (revoked)' }).last().getByRole('button', { name: 'Revoke' }).click();
    await win.waitForTimeout(1000);
    await shot('revoked-session');
    await phone('release-command', { commandId: queued.data.command.id });
    const after = (await settle(queued.data.command.id)).got;
    note(`\n> phone agent_command check_mix on a pairing revoked after queueing\nraw: ${after.raw}`);
    check(after.data.command.status === 'failed' && !after.data.command.receipt, 'a command from a revoked pairing is refused by Studio', after.data.command.error_message);
    const late = await phone('queue-command', { sessionId: doomedId, actionType: 'agent_command', payload: { tool: 'check_mix', projectId: cloud.id, fields: {} } });
    check(late.status === 403, 'the revoked pairing cannot queue more commands', String(late.status));

    // The original pairing still works after another one was revoked.
    const still = await run('original pairing after revoke', { tool: 'check_mix', projectId: cloud.id, fields: {} });
    check(receiptOf(still).status === 'verified', 'the original pairing is unaffected by the revoke');

    // "What did Wavi notice?" from the phone: dropBounces wrote Mix v3 before pairing and Bounce
    // Insight measured it in this run, so the in-memory log has it. Nothing is measured on request.
    const insights = await run('recent_insights', { tool: 'recent_insights', projectId: cloud.id, fields: {} });
    const insightSummary = receiptOf(insights).receipt?.summary ?? '';
    check(receiptOf(insights).status === 'verified' && /Wavi noticed \d+ things? in Glass Harbor/.test(insightSummary)
      && /new bounce Glass Harbor Mix v3\.wav \(-?\d+\.\d LUFS, true peak [-+]?\d+\.\d dBTP, /.test(insightSummary)
      && /only this run of Studio/.test(insightSummary),
      'recent_insights tells the phone about the bounce Studio measured in this run', insightSummary || receiptOf(insights).reason);
    check(!insights.raw.includes(home), 'the recent_insights receipt carries no home folder path');

    // "Is this ready to send?" from the phone: the newest full render's checklist. It sends and publishes
    // nothing, and the phone gets names only: no path, no checksum prefix, no play command.
    const sendQueued = await phone('queue-command', { sessionId, actionType: 'agent_command', payload: { tool: 'send_readiness', projectId: cloud.id, fields: {} } });
    const sendDone = await settle(sendQueued.data.command.id, 90000);
    raws.push(sendDone.got.raw);
    note(`\n> phone agent_command send_readiness (send check)\nraw: ${sendDone.got.raw}`);
    const sendCheck = { command: sendDone.got.data.command, raw: sendDone.got.raw };
    const sendSummary = receiptOf(sendCheck).receipt?.summary ?? '';
    check(receiptOf(sendCheck).status === 'verified' && /^Glass Harbor Mix v\d+\.wav(?:: | looks ready)/.test(sendSummary)
      && /(?:Levels|Delivery Check \(distribution\)): /.test(sendSummary) && /Published: /.test(sendSummary) && /Wavi didn.t send or publish anything\./.test(sendSummary),
      'send_readiness gives the phone a checklist for the newest mix', sendSummary || receiptOf(sendCheck).reason);
    // Summary and evidence only: the receipt's projectId is a UUID whose last group is 12 hex characters.
    const sendWords = [sendSummary, ...(receiptOf(sendCheck).receipt?.evidence ?? [])].join(' | ');
    check(!sendCheck.raw.includes(home) && !/sha256|\b[a-f0-9]{12,}\b|Play from/.test(sendWords),
      'the send_readiness receipt carries names only: no path, checksum or play command', sendWords.slice(0, 300));

    // ── slice 32: more than one project, and the phone sees only the one it selected ──
    // Two more folders through the app's own addFolders (copies of the Glass Harbor set named "The Wall" and "Master
    // Plan"). Studio links each to a cloud id through daw-sync. A typed sentence is read with the phone's selected
    // project's name only, so naming any other project never resolves: it is asked about or not understood, and
    // nothing runs or is saved for the computer. With The Wall selected, its own name routes there.
    {
      const projectFolder = name => {
        const dir = path.join(home, 'Music', `${name} Project`);
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(path.join(project, 'Glass Harbor.als'), path.join(dir, `${name}.als`));
        return dir;
      };
      const wallDir = projectFolder('The Wall'), planDir = projectFolder('Master Plan');
      await addFolders(win, [wallDir, planDir]);
      let wallCloud = null, planCloud = null;
      for (let i = 0; i < 90 && !(wallCloud && planCloud); i++) {
        const listed = (await phone('list-projects')).data.projects ?? [];
        wallCloud = listed.find(p => p.name === 'The Wall') ?? null;
        planCloud = listed.find(p => p.name === 'Master Plan') ?? null;
        if (!(wallCloud && planCloud)) await win.waitForTimeout(1000);
      }
      check(!!wallCloud && !!planCloud, 'Studio linked The Wall and Master Plan to cloud ids through daw-sync', `${wallCloud?.id ?? 'none'} ${planCloud?.id ?? 'none'}`);
      const outboxes = () => [project, wallDir, planDir].map(dir => fs.existsSync(path.join(dir, 'Wavi Outbox')) ? fs.readdirSync(path.join(dir, 'Wavi Outbox')).length : 0).join(',');
      const phoneItemsText = async () => win.getByRole('group', { name: 'From your phone' }).innerText().catch(() => '');
      const nothingRan = r => !receiptOf(r).receipt && !receiptOf(r).run && !receiptOf(r).understood && !receiptOf(r).waiting_on_desktop;
      const before = outboxes(), itemsBefore = await phoneItemsText();
      const onGlass = sentence => run(`free text on Glass Harbor: ${sentence}`, said(sentence), sessionId, 'agent_text');
      const quotedWall = await onGlass('What changed in "The Wall"?');
      check(receiptOf(quotedWall).status === 'clarify' && /names a project other than the one selected on your phone/.test(receiptOf(quotedWall).question ?? '') && nothingRan(quotedWall),
        'with Glass Harbor selected, a quoted "The Wall" is asked about and nothing runs', receiptOf(quotedWall).question ?? quotedWall.raw.slice(0, 300));
      for (const sentence of ['What should I fix next in the wall?', 'What changed in Master Plan?', 'Prepare the wall for Maya']) {
        const r = await onGlass(sentence);
        check(receiptOf(r).status === 'not_understood' && nothingRan(r),
          `with Glass Harbor selected, "${sentence}" does not resolve another project (not_understood, nothing ran)`, `${receiptOf(r).status} ${r.raw.slice(0, 200)}`);
      }
      // A name the phone never selected must not give away whether it exists: the same answer as a project that does not.
      const missing = await onGlass('What changed in "Moonlight Parade"?');
      check(receiptOf(missing).status === receiptOf(quotedWall).status && receiptOf(missing).question === receiptOf(quotedWall).question,
        'a quoted name of a hidden project answers exactly like a name no project has', `${receiptOf(missing).status} ${receiptOf(missing).question}`);
      if (wallCloud) {
        const onWall = sentence => run(`free text on The Wall: ${sentence}`, { projectId: wallCloud.id, text: sentence }, sessionId, 'agent_text');
        const fixes = await onWall('What should I fix next in the wall?');
        check(receiptOf(fixes).status === 'verified' && receiptOf(fixes).understood?.tool === 'next_fixes' && /^Nothing open in The Wall\b/.test(receiptOf(fixes).receipt?.summary ?? ''),
          'with The Wall selected, "What should I fix next in the wall?" runs the fix list for The Wall', receiptOf(fixes).receipt?.summary ?? fixes.raw.slice(0, 300));
        const changed = await onWall('What changed in The Wall?');
        check(receiptOf(changed).understood?.tool === 'project_changes' && /The Wall has no published version/.test(changed.raw),
          'with The Wall selected, "What changed in The Wall?" asks project_changes about The Wall', changed.raw.slice(0, 300));
        const other = await onWall('What changed in Glass Harbor?');
        check(receiptOf(other).status === 'clarify' && /names a project other than the one selected on your phone/.test(receiptOf(other).question ?? '') && nothingRan(other),
          'with The Wall selected, "What changed in Glass Harbor?" is asked about and nothing runs', receiptOf(other).question ?? other.raw.slice(0, 300));
        const prepare = await onWall('Prepare the wall for Maya');
        check(receiptOf(prepare).status === 'clarify' && /^“The Wall” is a project name, but those words could mean something else here\. Put the name in quotes to use that project\.$/.test(receiptOf(prepare).question ?? '') && nothingRan(prepare),
          'with The Wall selected, "Prepare the wall for Maya" asks for quotes and is not saved for the computer', receiptOf(prepare).question ?? prepare.raw.slice(0, 300));
      }
      await win.waitForTimeout(1500);
      check(outboxes() === before, 'none of the multi-project sentences wrote a Wavi Outbox folder', `${before} then ${outboxes()}`);
      check((await phoneItemsText()) === itemsBefore, 'none of them was saved under From your phone', await phoneItemsText());
    }

    // Receipts go to the cloud record: absolute paths are shown below `~`, never with the home folder.
    check(raws.length > 10 && raws.every(raw => !raw.includes(home)), 'no receipt sent to the backend contains the home folder path',
      `${raws.filter(raw => raw.includes(home)).length} of ${raws.length} leaked`);

    // Revoking the last assistant pairing pauses the background poll. The narrow pairing left has no
    // assistant scope, so it does not keep Studio listening.
    await refresh();
    await win.locator('div.justify-between').filter({ has: win.getByText('E2E Phone', { exact: true }) }).last()
      .getByRole('button', { name: 'Revoke' }).click();
    let paused = '';
    for (let i = 0; i < 20 && !/^Paused: no active pairing/.test(paused); i++) { await win.waitForTimeout(500); paused = await pollStatus(); }
    check(/^Paused: no active pairing/.test(paused), 'revoking the last assistant pairing pauses the background poll', paused);

    await shot('remote-page-after');
    await win.getByRole('button', { name: 'Activity', exact: true }).first().click();
    await win.waitForTimeout(1500);
    const activity = await win.locator('main').innerText().catch(() => '');
    check(/Studio Remote assistant/.test(activity), 'Activity shows the Studio Remote assistant commands');
    await shot('activity');
  } catch (e) {
    check(false, 'run completed', e.message);
    await shot('error').catch(() => undefined);
  } finally {
    note(`\n${failures.length ? `FAILED ${failures.length}: ${failures.join('; ')}` : 'ALL PASSED'}`);
    fs.writeFileSync(path.join(out, 'remote-transcript.txt'), transcript.join('\n') + '\n');
    fs.writeFileSync(path.join(out, 'app.log'), logs.join(''));
    if (process.argv[4] !== 'keep') await app.close().catch(() => undefined);
  }
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('E2E-FAIL', e.message); process.exit(1); });
