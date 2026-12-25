import { api } from './api';
import { matchAgentIntent } from './agentIntent';
import { answerCompanionHint } from './companionHint';
import { recordEvent, type HintEvent } from './proactiveHints';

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

/**
 * Registered once at startup too: keeps the watcher events the composer reads, whatever page is open, and answers
 * main's current_hint request with the composer's hint for one project (companionHint.ts).
 */
export function listenForCompanionHint() {
  let events: HintEvent[] = [];
  api.on('watcher:event', (payload: unknown) => { events = recordEvent(events, payload, Date.now()); });
  // A new account starts with no hints, as the composer's clear() does; the account event at startup is not a switch.
  api.on('auth:account', (event: unknown) => { if (!(event as { initial?: boolean } | undefined)?.initial) events = []; });
  api.remote.onCurrentHint?.(request => answerCompanionHint(events, request, Date.now()));
}
