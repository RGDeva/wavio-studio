import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRendererIntentMatcher, MATCH_INTENT_REQUEST, MATCH_INTENT_RESULT } from './remoteIntentBridge';

afterEach(() => { vi.useRealTimers(); });

function harness(options: { loading?: boolean; destroyed?: boolean; noWindow?: boolean } = {}) {
  let listener: ((event: { sender: unknown }, ...args: unknown[]) => void) | undefined;
  const sent: Array<{ channel: string; message: { requestId: string; text: string } }> = [];
  const webContents = {
    send: vi.fn((channel: string, message: { requestId: string; text: string }) => { sent.push({ channel, message }); }),
    isDestroyed: () => false, isLoading: () => !!options.loading,
  };
  const win = { isDestroyed: () => !!options.destroyed, webContents };
  const ipcMain = { on: vi.fn((channel: string, fn: typeof listener) => { expect(channel).toBe(MATCH_INTENT_RESULT); listener = fn; }) };
  const match = createRendererIntentMatcher({ getWindow: () => (options.noWindow ? null : win), ipcMain, timeoutMs: 1000 });
  const answer = (sender: unknown, message: unknown) => listener!({ sender }, message);
  return { match, sent, webContents, answer };
}

describe('reading a phone sentence through the Studio window', () => {
  it('sends the text to the window and resolves with its answer', async () => {
    const { match, sent, webContents, answer } = harness();
    const pending = match('Check the latest mix');
    expect(sent[0].channel).toBe(MATCH_INTENT_REQUEST);
    expect(sent[0].message.text).toBe('Check the latest mix');
    answer(webContents, { requestId: sent[0].message.requestId, result: { tool: 'check_mix' } });
    await expect(pending).resolves.toEqual({ tool: 'check_mix' });
  });

  it('ignores an answer from another sender or for an unknown request', async () => {
    vi.useFakeTimers();
    const { match, sent, webContents, answer } = harness();
    const pending = match('Check the latest mix');
    answer({ other: true }, { requestId: sent[0].message.requestId, result: { tool: 'check_mix' } });
    answer(webContents, { requestId: 'forged', result: { tool: 'check_mix' } });
    answer(webContents, 'nonsense');
    const settled = expect(pending).rejects.toThrow(/did not answer/);
    vi.advanceTimersByTime(1001);
    await settled;
  });

  it('times out instead of waiting forever', async () => {
    vi.useFakeTimers();
    const { match, sent, webContents, answer } = harness();
    const pending = match('Check the latest mix');
    const settled = expect(pending).rejects.toThrow(/did not answer/);
    vi.advanceTimersByTime(1001);
    await settled;
    // A late answer is dropped, not delivered to a later request.
    answer(webContents, { requestId: sent[0].message.requestId, result: { tool: 'check_mix' } });
  });

  it.each([{ noWindow: true }, { destroyed: true }, { loading: true }])('fails at once with no ready window (%j)', async options => {
    const { match, webContents } = harness(options);
    await expect(match('Check the latest mix')).rejects.toThrow(/No Studio window/);
    expect(webContents.send).not.toHaveBeenCalled();
  });

  it('treats a missing answer as no match', async () => {
    const { match, sent, webContents, answer } = harness();
    const pending = match('hello');
    answer(webContents, { requestId: sent[0].message.requestId });
    await expect(pending).resolves.toBeNull();
  });
});
