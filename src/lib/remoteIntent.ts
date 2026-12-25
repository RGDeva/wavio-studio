import { api } from './api';
import { matchAgentIntent } from './agentIntent';
import { knownProjectNames, setKnownProjectNames } from './knownProjectNames';
import { answerCompanionHint, answerDismissHint } from './companionHint';
import { clearHintDismissals, loadHintDismissals, setHintDismissalPersistence } from './hintDismissalStore';
import { hintEventTime } from './hintEventTime';
import { recordEvent, type HintEvent } from './proactiveHints';

/**
 * Read a phone's typed sentence exactly as the composer reads the same sentence typed in Studio.
 * No pinned Room and no conversation: the phone has neither, so anything that needs them comes
 * back as a question. Main treats this answer as untrusted and re-checks it before running.
 * `knownProjects` is the list main sent with the sentence: for Studio Remote, only the names the phone can already
 * see (its selected project), so a label or a duplicate question never tells the phone whether another project
 * exists. Without it (next_fixes checking a command Studio built), the names the composer last listed are used.
 */
export function answerRemoteIntent(text: string, now: Date = new Date(), knownProjects?: readonly string[]) {
  return matchAgentIntent(text, false, now, knownProjects ?? knownProjectNames());
}

/**
 * Registered once at startup so Studio Remote can read typed requests whatever page is open. The listed names are
 * dropped on sign-out or an account switch here, whatever page is open, so nothing reads the previous account's
 * project names before the composer lists the new account's.
 */
export function listenForRemoteIntent() {
  api.remote.onMatchIntent?.((text, knownProjects) => answerRemoteIntent(text, new Date(), knownProjects));
  api.on('auth:account', (event: unknown) => {
    if ((event as { initial?: boolean } | undefined)?.initial) return;
    setKnownProjectNames([]);
  });
}

/**
 * Registered once at startup too: keeps the watcher events the composer reads, whatever page is open, answers
 * main's current_hint request with the composer's hint for one project (companionHint.ts), and records the
 * companion's dismiss_hint in the composer's own dismissal store (hintDismissalStore.ts). The store's saved
 * dismissals (kept by main across restarts for the signed-in account) are read here: now, and again whenever an
 * account signs in, since main answers nothing while signed out.
 */
export function listenForCompanionHint() {
  let events: HintEvent[] = [];
  const hints = api.hints;
  if (hints) {
    setHintDismissalPersistence({ load: () => hints.loadDismissals(), save: (account, payload) => hints.saveDismissals(account, payload) });
    void loadHintDismissals();
  }
  // The same receipt time the composer gives this event (hintEventTime.ts), so a dismissal held per event covers both copies.
  api.on('watcher:event', (payload: unknown) => { events = recordEvent(events, payload, hintEventTime(payload)); });
  // A new account starts with no hints, as the composer's clear() does; the account event at startup is not a switch.
  api.on('auth:account', (event: unknown) => {
    const account = event as { initial?: boolean; accountId?: unknown } | undefined;
    if (!account?.initial) {
      events = [];
      clearHintDismissals();
    }
    // The signed-in account's saved dismissals; after a switch, the new account's (main deleted the old ones).
    if (account?.accountId) void loadHintDismissals();
  });
  api.remote.onCurrentHint?.(request => answerCompanionHint(events, request, Date.now()));
  api.remote.onDismissHint?.(request => answerDismissHint(events, request, Date.now()));
}
