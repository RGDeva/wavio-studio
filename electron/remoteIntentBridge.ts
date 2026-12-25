import crypto from 'crypto';

/**
 * Lets Studio Remote read a phone's sentence with the desktop composer's own matcher.
 *
 * Why the renderer and not a shared module: matchAgentIntent lives in src/lib/agentIntent.ts,
 * which the main build cannot import (tsconfig.electron.json has rootDir electron). Moving the
 * matcher into electron/ would be a 700-line move of the file nearly every assistant feature
 * edits, and a second copy would drift from what the composer does. Asking the window that
 * already runs it keeps one matcher, so a phone sentence and the same sentence typed in Studio
 * are read identically.
 *
 * The cost is that matching needs a window. With none, or no answer in time, the request fails
 * and the receiver answers `unavailable`. The answer is untrusted either way: the receiver
 * re-validates it against the remote allowlists and schemas before anything runs. The text
 * goes to this app's own renderer only, never to a shell or a network service.
 */
export const MATCH_INTENT_REQUEST = 'remote:match-intent';
export const MATCH_INTENT_RESULT = 'remote:match-intent-result';
const DEFAULT_TIMEOUT_MS = 3000;

interface WebContentsLike {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed(): boolean;
  isLoading(): boolean;
}
interface WindowLike { isDestroyed(): boolean; webContents: WebContentsLike }
interface IpcMainLike {
  on(channel: string, listener: (event: { sender: unknown }, ...args: unknown[]) => void): unknown;
}

export function createRendererIntentMatcher(deps: {
  getWindow: () => WindowLike | null;
  ipcMain: IpcMainLike;
  timeoutMs?: number;
}): (text: string, knownProjects?: readonly string[]) => Promise<unknown> {
  const ask = createRendererRequest(deps, MATCH_INTENT_REQUEST, MATCH_INTENT_RESULT);
  // knownProjects: the only project names the matcher may read for this sentence. Studio Remote sends the names the
  // phone can already see, so the answer cannot tell it whether some other project exists. Without it the window
  // reads with the names the composer listed (next_fixes checking a command Studio built itself).
  return (text: string, knownProjects?: readonly string[]) => ask(knownProjects ? { text, knownProjects: [...knownProjects] } : { text });
}

/**
 * The desktop composer's top proactive hint for one project, read through the window for the companion's
 * current_hint (src/lib/companionHint.ts). Same reason as the matcher: the hint code lives in src/lib, which the
 * main build cannot import. The answer is untrusted; insights/currentHint.ts checks it before anything is returned.
 */
export const CURRENT_HINT_REQUEST = 'remote:current-hint';
export const CURRENT_HINT_RESULT = 'remote:current-hint-result';

export function createRendererHintReader(deps: {
  getWindow: () => WindowLike | null;
  ipcMain: IpcMainLike;
  timeoutMs?: number;
}): (projectId: string, projectName: string, depth?: number) => Promise<unknown> {
  const ask = createRendererRequest(deps, CURRENT_HINT_REQUEST, CURRENT_HINT_RESULT);
  // depth: how many of the composer's hints, in order, so main can skip the ones the companion dismissed.
  return (projectId: string, projectName: string, depth = 1) => ask({ projectId, projectName, depth });
}

/**
 * The companion's dismiss_hint: asks the window to record, in the composer's own dismissal set, a hint current_hint
 * issued (src/lib/companionHint.ts answerDismissHint). Main sends the composer id and event time it kept, never text
 * from the companion. The answer is untrusted; insights/dismissHint.ts reads only its outcome word.
 */
export const DISMISS_HINT_REQUEST = 'remote:dismiss-hint';
export const DISMISS_HINT_RESULT = 'remote:dismiss-hint-result';

export function createRendererHintDismisser(deps: {
  getWindow: () => WindowLike | null;
  ipcMain: IpcMainLike;
  timeoutMs?: number;
}): (request: { projectId: string; projectName: string; composerId: string; at: number }) => Promise<unknown> {
  const ask = createRendererRequest(deps, DISMISS_HINT_REQUEST, DISMISS_HINT_RESULT);
  return request => ask({ projectId: request.projectId, projectName: request.projectName, composerId: request.composerId, at: request.at });
}

/** One request to the window on `requestChannel`, answered once, by that window only, on `resultChannel`. */
function createRendererRequest(deps: { getWindow: () => WindowLike | null; ipcMain: IpcMainLike; timeoutMs?: number },
  requestChannel: string, resultChannel: string): (payload: Record<string, unknown>) => Promise<unknown> {
  const pending = new Map<string, { sender: WebContentsLike; resolve: (value: unknown) => void }>();
  deps.ipcMain.on(resultChannel, (event, message) => {
    if (!message || typeof message !== 'object') return;
    const { requestId, result } = message as { requestId?: unknown; result?: unknown };
    if (typeof requestId !== 'string') return;
    const waiting = pending.get(requestId);
    // Only the window that was asked may answer, and only once.
    if (!waiting || event.sender !== waiting.sender) return;
    pending.delete(requestId);
    waiting.resolve(result === undefined ? null : result);
  });

  return (payload: Record<string, unknown>) => new Promise((resolve, reject) => {
    const win = deps.getWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isLoading()) {
      reject(new Error('No Studio window to read the request.'));
      return;
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('The Studio window did not answer in time.'));
    }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    pending.set(requestId, { sender: win.webContents, resolve: value => { clearTimeout(timer); resolve(value); } });
    try {
      win.webContents.send(requestChannel, { ...payload, requestId });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(requestId);
      reject(error);
    }
  });
}
