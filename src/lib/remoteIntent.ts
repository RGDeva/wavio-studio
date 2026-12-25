import { api } from './api';
import { matchAgentIntent } from './agentIntent';
import { knownProjectNames } from './knownProjectNames';
import { answerCompanionHint, answerDismissHint } from './companionHint';
import { clearHintDismissals } from './hintDismissalStore';
import { hintEventTime } from './hintEventTime';
import { recordEvent, type HintEvent } from './proactiveHints';

/**
 * Read a phone's typed sentence exactly as the composer reads the same sentence typed in Studio.
 * No pinned Room and no conversation: the phone has neither, so anything that needs them comes
 * back as a question. Main treats this answer as untrusted and re-checks it before running. The project names the
 * composer last listed go with it, so a listed name such as "Master Plan" is read as the composer reads it.
 */
export function answerRemoteIntent(text: string, now: Date = new Date()) {
  return matchAgentIntent(text, false, now, knownProjectNames());
}

/** Registered once at startup so Studio Remote can read typed requests whatever page is open. */
export function listenForRemoteIntent() {
  api.remote.onMatchIntent?.(text => answerRemoteIntent(text));
}

/**
 * Registered once at startup too: keeps the watcher events the composer reads, whatever page is open, answers
 * main's current_hint request with the composer's hint for one project (companionHint.ts), and records the
 * companion's dismiss_hint in the composer's own dismissal store (hintDismissalStore.ts).
 */
export function listenForCompanionHint() {
  let events: HintEvent[] = [];
  // The same receipt time the composer gives this event (hintEventTime.ts), so a dismissal held per event covers both copies.
  api.on('watcher:event', (payload: unknown) => { events = recordEvent(events, payload, hintEventTime(payload)); });
  // A new account starts with no hints, as the composer's clear() does; the account event at startup is not a switch.
  api.on('auth:account', (event: unknown) => {
    if ((event as { initial?: boolean } | undefined)?.initial) return;
    events = [];
    clearHintDismissals();
  });
  api.remote.onCurrentHint?.(request => answerCompanionHint(events, request, Date.now()));
  api.remote.onDismissHint?.(request => answerDismissHint(events, request, Date.now()));
}
