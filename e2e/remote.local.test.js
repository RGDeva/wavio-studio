import { networkInterfaces } from 'node:os';
import { expect, it, vi } from 'vitest';
import { initDatabaseForTesting, upsertProject } from '../electron/db';
import { StudioRemoteReceiver } from '../electron/remoteReceiver';

vi.mock('electron', () => ({ app: {} }));
vi.mock('better-sqlite3', async () => {
  const { NATIVE_SQLITE_PATH } = await import('../electron/test-helpers/native-sqlite');
  return { default: require(NATIVE_SQLITE_PATH) };
});

const web = 'http://127.0.0.1:5080';
const gateway = 'http://127.0.0.1:55400';

async function post(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${body.action ?? url}: HTTP ${response.status}`);
  return response.json();
}

it('pairs Studio, returns honest project and share receipts to Web, then disconnects', async ({ onTestFinished }) => {
  if (Object.values(networkInterfaces()).flat().some(address => !address.internal)) {
    throw new Error('Run Web and this suite together in a loopback-only network namespace');
  }
  const password = process.env.WAVI_RISHI_PASSWORD;
  if (!/^[a-f0-9]{36}$/.test(password ?? '')) throw new Error('Load the local Yamaha owner password');
  const send = globalThis.fetch;
  vi.stubGlobal('fetch', (url, options) => {
    if (![web, gateway].includes(new URL(url).origin)) throw new Error('Expected local Yamaha URL');
    return send(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) });
  });
  onTestFinished(() => vi.unstubAllGlobals());

  const db = initDatabaseForTesting(':memory:');
  onTestFinished(() => db.close());
  for (const [id, name] of [['original', 'Glass Harbor'], ['demo', 'Glass Harbor Demo']]) {
    upsertProject({
      id, project_name: name, daw_type: 'ableton', file_path: `/fixtures/${name}.als`,
      file_size: 100, created_at: '2026-01-01', modified_at: '2026-01-01',
    });
  }

  const owner = await post(gateway + '/auth/v1/token?grant_type=password', {
    email: 'rishi@wavi.test', password,
  });
  const auth = { Authorization: 'Bearer ' + owner.access_token };
  const phone = (action, body) => post(web + '/api/remote', { action, ...body }, auth);
  const desktop = await post(web + '/api/desktop', { deviceLabel: 'Local Remote QA' },
    { ...auth, 'X-Desktop-Action': 'create-desktop-token' });
  const receiver = new StudioRemoteReceiver({
    getToken: () => desktop.token, getServerUrl: () => web, generation: () => 1,
    navigate: async () => { throw new Error('No DAW in this fixture'); },
  });
  const { session, pairingCode } = await receiver.createPairing();
  const sessionId = session.id;
  try {
    expect(session.status).toBe('pending_pair');
    const paired = await phone('claim-pairing', { pairingCode, mobileDeviceName: 'QA phone' });
    expect(paired.session).toMatchObject({ id: sessionId, status: 'active' });

    async function receipt(actionType, payload) {
      const { command } = await phone('dispatch-command', { sessionId, actionType, payload });
      expect(command.status).toBe('queued');
      expect(await receiver.pollAndExecute()).toEqual({ processed: 1 });
      const { commands } = await phone('list-commands', { sessionId });
      const result = commands.find(row => row.id === command.id);
      expect(result).toMatchObject({ session_id: sessionId, status: 'completed' });
      return result.receipt;
    }

    expect(await receipt('find_latest_mix', { projectQuery: 'Glass Harbor' })).toMatchObject({
      status: 'found', found: true, project: { id: 'original', name: 'Glass Harbor', daw: 'ableton' },
    });
    expect(await receipt('find_latest_mix', { projectQuery: 'Sunset' })).toMatchObject({
      status: 'not_found', found: false, project: null,
    });
    expect(await receipt('prepare_share_link', { projectQuery: 'Glass' })).toMatchObject({
      status: 'ambiguous', linkCreated: false, projectId: null,
    });
    expect(await receipt('prepare_share_link', { projectQuery: 'Glass Harbor', includeStems: true }))
      .toMatchObject({
        status: 'selected_for_share', linkCreated: false, projectId: 'original',
        projectName: 'Glass Harbor', includeStems: true,
      });
    expect(await receiver.pollAndExecute()).toEqual({ processed: 0 });
  } finally {
    const revoked = await receiver.revokeSession(sessionId);
    expect(revoked.status).toBe('revoked');
  }
});
