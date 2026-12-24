import { api } from './api';
import { matchAgentIntent } from './agentIntent';

/**
 * Read a phone's typed sentence exactly as the composer reads the same sentence typed in Studio.
 * No pinned Room and no conversation: the phone has neither, so anything that needs them comes
 * back as a question. Main treats this answer as untrusted and re-checks it before running.
 */
export function answerRemoteIntent(text: string, now: Date = new Date()) {
  return matchAgentIntent(text, false, now);
}

/** Registered once at startup so Studio Remote can read typed requests whatever page is open. */
export function listenForRemoteIntent() {
  api.remote.onMatchIntent?.(text => answerRemoteIntent(text));
}
