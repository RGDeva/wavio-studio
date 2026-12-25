// Loopback stand-in for the Wavi web API so the real app can be driven signed in
// without any account or network. Unknown actions answer with an empty, well-formed body.
//
// Two flows are modelled on the calls Studio really makes, and kept in memory only:
// - `daw-sync` on /desktop/index links a local project to a cloud project id, the way
//   electron/syncAgent.ts syncCloudVersion reads it. Later upload steps keep the empty answer,
//   so the sync item retries; the cloud link it needs for Studio Remote is already stored.
// - Studio Remote on /api/remote (docs/REMOTE_AGENT_CONTRACT.md, electron/remoteReceiver.ts):
//   create-pairing, list-sessions, revoke-session, list-reference-takes, poll-commands and
//   ack-command, with the bodies electron/remoteReceiver.ts sends.
// - Published review notes on GET /desktop/projects/:cloudProjectId/review-notes, the read
//   electron/reviewNotes.ts makes (docs/ACTIONS_CONTRACT.md "Assumed web endpoint"). Empty until a
//   test adds a note through `POST /__e2e/notes`, a harness-only path no Studio code calls.
// - Uploads and publishing, off until a test turns them on through `POST /__e2e/sync` (a harness-only
//   path no Studio code calls), so every earlier step sees the same empty answers as before. Then the
//   calls Studio makes are answered with the fields it reads: `POST /storage/presign` (storageKey,
//   uploadUrl, deduplicated), the PUT to that uploadUrl, `POST /storage/confirm` (confirmed, sha256,
//   storageKey; electron/syncAgent.ts), `register-asset` on /desktop/index (assetId, fileUrl), and
//   `publish-project-version` on /desktop/index (versionId, versionNumber, fileCount, created; read by
//   doPublishVersion in electron/main.ts and src/components/ProjectDetail.tsx). A publish adds that
//   version to the project's published review notes, as the web app lists published versions there.
// The phone side lives in the web repo and its endpoints are not in this repo, so it is served
// on a separate `POST /__e2e/phone` path (claim-pairing, list-projects, queue-command,
// get-command, release-command) that no Studio code calls. It never pretends to be the real web API, and it does
// not enforce scopes before queueing, so the desktop's own checks are what the run proves.
const http = require('http');
const crypto = require('crypto');

const seen = [];
// Bearer token to account. The desktop signs in with the deep-link token; the phone is the same
// owner signed in on the web; `phone_e2e_other` is someone else's account.
const ACCOUNTS = { wv_e2e_local_only: 'acct-e2e', phone_e2e_owner: 'acct-e2e', phone_e2e_other: 'acct-other' };
const sessions = new Map(); // id -> session row plus account and pairing code
const commands = new Map(); // id -> command row plus account
const cloudProjects = new Map(); // `${account}:${localProjectId}` -> { id, name, account }
const reviewNotes = new Map(); // cloudProjectId -> { versions, reads }
let uploadsEnabled = false; // see `POST /__e2e/sync`
const PORT = Number(process.env.MOCK_API_PORT || 18080);
const PAIRING_TTL_MS = 5 * 60 * 1000;

const now = () => new Date().toISOString();
const accountOf = req => ACCOUNTS[String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')] || null;
const publicSession = ({ account: _a, pairingCode: _c, pairingExpiresAt: _e, ...row }) => row;
const publicCommand = ({ account: _a, held: _h, ...row }) => row;

function remote(action, body, account) {
  if (!account) return [401, { error: 'INVALID_TOKEN' }];
  switch (action) {
    // ── desktop ──
    case 'create-pairing': {
      const ttlHours = Math.min(Math.max(Number(body.ttlHours) || 8, 1), 24);
      const pairingCode = crypto.randomBytes(3).toString('hex').toUpperCase();
      const pairingExpiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
      const session = {
        id: crypto.randomUUID(), desktop_device_id: String(body.desktopDeviceId || ''),
        desktop_device_name: String(body.desktopDeviceName || ''), mobile_device_name: null, scopes: [],
        status: 'pending', expires_at: new Date(Date.now() + ttlHours * 3600 * 1000).toISOString(),
        revoked_at: null, last_seen_at: null, created_at: now(), account, pairingCode, pairingExpiresAt,
      };
      sessions.set(session.id, session);
      return [200, { session: publicSession(session), pairingCode, pairingExpiresAt }];
    }
    case 'list-sessions':
      return [200, { sessions: [...sessions.values()].filter(s => s.account === account).map(publicSession) }];
    case 'revoke-session': {
      const session = sessions.get(body.sessionId);
      if (!session || session.account !== account) return [404, { error: 'Session not found' }];
      Object.assign(session, { status: 'revoked', revoked_at: now() });
      return [200, { session: publicSession(session) }];
    }
    case 'poll-commands': {
      // Deliberately does not filter by session state: the desktop must re-check the pairing
      // itself, which is what this harness is proving.
      const device = String(body.desktopDeviceId || '');
      const list = [...commands.values()].filter(c => c.account === account && c.status === 'queued' && !c.held &&
        sessions.get(c.session_id)?.desktop_device_id === device);
      return [200, { commands: list.map(publicCommand) }];
    }
    case 'ack-command': {
      const command = commands.get(body.commandId);
      if (!command || command.account !== account) return [404, { error: 'Command not found' }];
      // `running` is a claim: only a queued command can be claimed, so a second poll loses.
      if (body.status === 'running' && command.status !== 'queued') return [200, { command: publicCommand(command) }];
      Object.assign(command, { status: String(body.status), receipt: body.receipt ?? null,
        error_message: body.errorMessage ?? null, updated_at: now() });
      return [200, { command: publicCommand(command) }];
    }
    case 'list-reference-takes':
      return [200, { takes: [] }];
    default:
      return null;
  }
}

function phone(action, body, account) {
  if (!account) return [401, { error: 'INVALID_TOKEN' }];
  switch (action) {
    case 'claim-pairing': {
      const session = [...sessions.values()].find(s => s.pairingCode && s.pairingCode === body.pairingCode);
      if (!session || session.status !== 'pending' || Date.parse(session.pairingExpiresAt) < Date.now()) {
        return [404, { error: 'Pairing code not found or expired' }];
      }
      if (session.account !== account) return [403, { error: 'Sign in as the owner of this Wavi Studio' }];
      const scopes = Array.isArray(body.scopes) ? body.scopes.filter(s => typeof s === 'string') : [];
      Object.assign(session, { status: 'active', scopes, mobile_device_name: String(body.mobileDeviceName || 'Phone'),
        pairingCode: null, last_seen_at: now() });
      return [200, { session: publicSession(session) }];
    }
    case 'list-projects':
      return [200, { projects: [...cloudProjects.values()].filter(p => p.account === account).map(({ id, name }) => ({ id, name })) }];
    case 'queue-command': {
      const session = sessions.get(body.sessionId);
      if (!session || session.account !== account) return [404, { error: 'Session not found' }];
      if (session.status !== 'active' || session.revoked_at || Date.parse(session.expires_at) < Date.now()) {
        return [403, { error: 'Session is not active' }];
      }
      const command = { id: crypto.randomUUID(), session_id: session.id, action_type: String(body.actionType || ''),
        payload: body.payload ?? {}, natural_language_input: body.naturalLanguageInput ?? null, status: 'queued',
        created_at: now(), receipt: null, error_message: null, account,
        // Harness only: a held command is not handed to the desktop until `release-command`, so a
        // test can revoke a pairing between queueing and pickup while Studio polls on its own.
        held: body.hold === true };
      commands.set(command.id, command);
      session.last_seen_at = now();
      return [200, { command: publicCommand(command) }];
    }
    case 'release-command': {
      const command = commands.get(body.commandId);
      if (!command || command.account !== account) return [404, { error: 'Command not found' }];
      command.held = false;
      return [200, { command: publicCommand(command) }];
    }
    case 'get-command': {
      const command = commands.get(body.commandId);
      if (!command || command.account !== account) return [404, { error: 'Command not found' }];
      return [200, { command: publicCommand(command) }];
    }
    default:
      return [404, { error: 'Unknown e2e phone action' }];
  }
}

const cloudProjectOf = (account, id) => [...cloudProjects.values()].find(p => p.account === account && p.id === id) || null;

/** GET /desktop/projects/:id/review-notes: only the owner's own cloud projects, counted so a test can wait for a read. */
function reviewNotesRead(url, account) {
  const match = /^\/desktop\/projects\/([^/]+)\/review-notes$/.exec(url);
  if (!match) return null;
  if (!account) return [401, { error: 'INVALID_TOKEN' }];
  const project = cloudProjectOf(account, decodeURIComponent(match[1]));
  if (!project) return [404, { error: 'Project not found' }];
  const entry = reviewNotes.get(project.id) || { versions: [], reads: 0 };
  entry.reads++;
  reviewNotes.set(project.id, entry);
  return [200, { versions: entry.versions }];
}

// Harness only: `status` says whether Studio has read a project's notes yet (so a note added next is
// news, not baseline); `add` appends a collaborator's note to a published version, creating it if needed.
function notesHarness(action, body, account) {
  if (!account) return [401, { error: 'INVALID_TOKEN' }];
  const owned = [...cloudProjects.values()].filter(p => p.account === account);
  const project = owned.find(p => p.name.toLowerCase().includes(String(body.projectName || '').toLowerCase())) || null;
  if (!project) return [404, { error: 'No cloud project linked yet' }];
  const entry = reviewNotes.get(project.id) || { versions: [], reads: 0 };
  reviewNotes.set(project.id, entry);
  if (action === 'status') return [200, { cloudProjectId: project.id, reads: entry.reads }];
  if (action !== 'add') return [404, { error: 'Unknown e2e notes action' }];
  // A note on a version Studio published names it by the versionId the publish answered.
  if (body.versionId !== undefined) {
    const published = entry.versions.find(v => v.versionId === body.versionId);
    if (!published) return [404, { error: 'No published version with that id' }];
    body.versionNumber = published.versionNumber;
  }
  const versionNumber = Number(body.versionNumber) || 1;
  let version = entry.versions.find(v => v.versionNumber === versionNumber);
  if (!version) {
    version = { versionId: `pv-e2e-${versionNumber}`, versionNumber, publishedAt: now(), playerUrl: `/project-link/e2e-v${versionNumber}`, notes: [] };
    entry.versions.push(version);
  }
  const note = { commentId: crypto.randomUUID(), author: String(body.author || 'Maya'), text: String(body.text || ''),
    timestampSeconds: Number(body.timestampSeconds) || 0, createdAt: now(), resolved: false, authorIsViewer: body.authorIsViewer === true };
  version.notes.push(note);
  return [200, { note }];
}

/** The storage steps of an upload, only once a test turned uploads on. Answers carry what syncAgent.ts reads. */
function storage(url, body, account) {
  if (!uploadsEnabled) return null;
  if (!account) return [401, { error: 'INVALID_TOKEN' }];
  if (url === '/storage/presign') {
    if (typeof body.sha256 !== 'string' || !body.sha256) return [400, { error: 'sha256 required' }];
    const storageKey = `e2e/${account}/${body.sha256}`;
    return [200, { storageKey, uploadUrl: `http://127.0.0.1:${PORT}/__e2e/upload/${encodeURIComponent(storageKey)}`, deduplicated: false }];
  }
  if (url === '/storage/confirm') return [200, { confirmed: true, sha256: body.sha256, storageKey: body.storageKey }];
  return null;
}

/** publish-project-version: a new immutable version of an owned cloud project, listed with the published review notes. */
function publishVersion(body, account) {
  const project = cloudProjectOf(account, String(body.projectId || ''));
  if (!project) return [404, { error: 'Project not found' }];
  if (!Array.isArray(body.files) || !body.files.length) return [400, { error: 'No files in this version' }];
  const entry = reviewNotes.get(project.id) || { versions: [], reads: 0 };
  reviewNotes.set(project.id, entry);
  const versionNumber = Math.max(0, ...entry.versions.map(v => v.versionNumber)) + 1;
  const version = { versionId: crypto.randomUUID(), versionNumber, publishedAt: now(), playerUrl: `/project-link/e2e-v${versionNumber}`, notes: [] };
  entry.versions.push(version);
  return [200, { versionId: version.versionId, versionNumber, fileCount: body.files.length, created: true }];
}

function desktopIndex(action, body, account) {
  if (uploadsEnabled && account && action === 'register-asset') {
    return [200, { assetId: crypto.randomUUID(), fileUrl: `e2e://${String(body.storageKey || '')}` }];
  }
  if (uploadsEnabled && account && action === 'publish-project-version') return publishVersion(body, account);
  if (action !== 'daw-sync' || !account || typeof body.localProjectId !== 'string') return null;
  const key = `${account}:${body.localProjectId}`;
  if (!cloudProjects.has(key)) cloudProjects.set(key, { id: crypto.randomUUID(), name: String(body.projectName || ''), account });
  return [200, { projectId: cloudProjects.get(key).id, projectVersionId: crypto.randomUUID() }];
}

http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', () => {
    const action = req.headers['x-desktop-action'] || req.headers['x-remote-action'] || '';
    seen.push(`${req.method} ${req.url} ${action}`);
    if (process.env.MOCK_API_LOG) require('fs').writeFileSync(process.env.MOCK_API_LOG, seen.join('\n'));
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* not JSON */ }
    const account = accountOf(req);
    const answer = req.method === 'POST' && req.url === '/api/remote' ? remote(String(body.action || action), body, account)
      : req.method === 'POST' && req.url === '/__e2e/phone' ? phone(String(body.action || ''), body, account)
      : req.method === 'POST' && req.url === '/desktop/index' ? desktopIndex(action, body, account)
      : req.method === 'GET' && req.url.startsWith('/desktop/projects/') ? reviewNotesRead(req.url, account)
      : req.method === 'POST' && req.url === '/__e2e/notes' ? notesHarness(String(body.action || ''), body, account)
      : req.method === 'POST' && req.url.startsWith('/storage/') ? storage(req.url, body, account)
      : req.method === 'PUT' && req.url.startsWith('/__e2e/upload/') && uploadsEnabled ? [200, {}]
      // Harness only: turns the upload and publish answers above on for the rest of the run.
      : req.method === 'POST' && req.url === '/__e2e/sync' ? (account ? (uploadsEnabled = body.action === 'enable', [200, { uploadsEnabled }]) : [401, { error: 'INVALID_TOKEN' }])
      : null;
    res.setHeader('Content-Type', 'application/json');
    if (answer) {
      res.statusCode = answer[0];
      res.end(JSON.stringify(answer[1]));
      return;
    }
    res.end(JSON.stringify({ accountId: 'acct-e2e', links: [], projects: [], versions: [], commands: [], sessions: [], takes: [], items: [] }));
  });
}).listen(PORT, '127.0.0.1');
