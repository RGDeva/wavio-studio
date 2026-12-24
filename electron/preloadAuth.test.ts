import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

const expose = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: new EventEmitter(),
}));

it('delivers only valid login progress and error codes, without IPC details', async () => {
  const { ipcRenderer } = await import('electron');
  await import('./preload');
  const api = expose.mock.calls[0][1];
  const receive = vi.fn();
  for (const channel of ['auth:exchanging', 'auth:error', 'auth:unknown']) {
    api.on(channel, receive);
    api.on(channel, receive);
  }
  const event = {};
  ipcRenderer.emit('auth:unknown', event);
  ipcRenderer.emit('auth:exchanging', event, 'extra');
  for (const args of [[], ['unexpected'], [{}], ['exchange-failed', 'extra']]) {
    ipcRenderer.emit('auth:error', event, ...args);
  }
  expect(receive).not.toHaveBeenCalled();
  ipcRenderer.emit('auth:exchanging', event);
  const reasons = ['exchange-failed', 'account-unverified', 'profile-archive-failed', 'different-profile-account'];
  for (const reason of reasons) ipcRenderer.emit('auth:error', event, reason);
  expect(receive.mock.calls).toEqual([[], ...reasons.map(reason => [reason])]);
  api.off('auth:error', receive);
  api.off('auth:exchanging', receive);
  ipcRenderer.emit('auth:error', event, 'exchange-failed');
  ipcRenderer.emit('auth:exchanging', event);
  expect(receive).toHaveBeenCalledTimes(5);
});
