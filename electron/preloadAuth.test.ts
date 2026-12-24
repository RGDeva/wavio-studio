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
  vi.stubGlobal('window', {});
  const { rendererApi } = await import('../src/lib/api');
  vi.unstubAllGlobals();
  const bridge = expose.mock.calls[0][1];
  const api = rendererApi({
    ...bridge,
    on: (channel: string, cb: (...args: unknown[]) => void) =>
      bridge.on(channel, (...args: unknown[]) => cb(...args)),
  });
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

it('removes discovery cancellation without touching a second subscriber', async () => {
  const { ipcRenderer } = await import('electron');
  await import('./preload');
  vi.stubGlobal('window', {});
  const { rendererApi } = await import('../src/lib/api');
  vi.unstubAllGlobals();
  const api = rendererApi(expose.mock.calls[0][1]);
  const cancel = vi.fn();
  const active = vi.fn();
  const channel = 'discovery:progress';
  api.on(channel, cancel);
  api.on(channel, active);
  api.off(channel, cancel);
  api.off(channel, cancel);
  ipcRenderer.emit(channel, {}, { phase: 'done' });
  expect(cancel).not.toHaveBeenCalled();
  expect(active).toHaveBeenCalledWith({ phase: 'done' });
  api.off(channel, active);
  expect(ipcRenderer.listenerCount(channel)).toBe(0);
});
