# Hint dismissal sync: continuation report

Branch `feature/hint-dismissal-sync` from `feature/companion-proactive-hint` (`f07f549`), Studio. The companion's half is
on wavi-agent `feature/hint-dismissal-sync` (from `dae69f0`), its `docs/continuation/hint-dismissal-sync.md`.
Uncommitted, for review.

## What was there

The desktop composer kept its dismissals in `AgentComposer` React state (`dismissedHints`, a set of composer hint ids,
added on the x button and when a hint's command is sent, cleared on account switch). `current_hint` ran `deriveHint` in
the window with an empty dismissed set, so it never honored them, and the companion's dismissals stayed in the
companion (sent back as `current_hint`'s `dismissed`, never reaching the composer).

## What shipped

- **One store.** `src/lib/hintDismissalStore.ts` (new): the composer's dismissed ids, now module state in the window
  shared by the composer (`useSyncExternalStore`) and the companion hint listener. Window memory only; cleared on
  account switch (composer `clear()` and `listenForCompanionHint`) and on restart, as before. Each id keeps the time of
  the newest event it was dismissed for, bounded at 500.
- **Desktop to companion.** `deriveCompanionHints` applies the store as `dismissedAt` (new optional `DeriveOptions` field in
  `proactiveHints.ts`): a candidate is skipped when its id was dismissed for its event or a later one. The bounce and
  follow-up rule reads the same check. The composer's own reading is unchanged (it passes the ids, so it still never
  repeats a dismissed id this session). When the window has hints only the desktop dismissed, it answers
  `dismissedInStudio: true` and `current_hint` says "No hint for <project> right now: the ones Studio has were dismissed
  or answered in Wavi Studio." Answered hints (command sent in the composer) count, as they did for the composer.
- **Companion to desktop: `dismiss_hint`.** Args: `projectId` (every agent command has one) and `hintId` matching
  `^hint_[0-9a-f]{16}$` only (maxLength 21). Main keeps what `current_hint` issued (`insights/dismissHint.ts`
  `createIssuedHints`: id to session, project, composer id, event time, expiry; bounded at 200, pruned at expiry), so the
  composer id (it can hold a path) never leaves Studio and the window gets only that id and time, never client text.
  The window request uses the same pattern as `current_hint` (`remoteIntentBridge` `createRendererHintDismisser`,
  channels `remote:dismiss-hint` / `-result`, random request id, only the asked window answers, 3 s timeout; preload
  `remote.onDismissHint`). `companionHint.ts` `answerDismissHint` records it only if that exact hint (id and event time)
  is still one of the composer's hints for the project; otherwise `gone`.
- **Receipts** (`dismissal: { id, outcome }`): `dismissed` ("Dismissed in Studio too: Wavi Studio won’t show this hint for
  Glass Harbor again." evidence "Changed only which hints Studio’s window shows, in its memory. No file was written and
  nothing was sent."), `already_dismissed` and `nothing_to_dismiss` (unknown, expired, other project or session, no longer
  offered), both with "Nothing changed in Studio." Window silent or unreadable answer: `unavailable`, saying Wavi cannot
  tell whether Studio recorded it.
- **Approval: none, on purpose.** It changes only the composer's in-memory set, the same state its x button changes with
  one click: no file, no network, nothing anyone else sees, reversible (restart, account switch, 10-minute expiry). The
  swarm rule requires a preview for local writes and anything visible to others; this is neither. ACTIONS_CONTRACT
  already runs UI-only actions (`play_section`, `navigate_to_comment` opening the player) without a token. The
  companion's x click is the explicit choice. Documented in the contract row and the `dismissHint.ts` header. Listed in
  `NOT_ACTIONS` so a session summary never names it as the last thing done.
- **Studio Remote.** Not in `REMOTE_READ_ONLY_TOOLS` (comment) and the executor denies a remote call, like `current_hint`.
- Capability: permissions `read_project`, `dismiss_studio_hint`. `bridgeSecurity.test.ts` count 66 to 67.
- Contracts: `docs/ACTIONS_CONTRACT.md` (snapshot entry, table row, `current_hint` row: desktop dismissals and the new
  no-hint sentence), `docs/REMOTE_AGENT_CONTRACT.md` (not offered). Receipts regenerated: 105 (added
  `dismiss_hint.dismissed`, `.already_dismissed`, `.unknown_id`, `.other_project`, `.unavailable`,
  `current_hint.dismissed_in_studio`), copied byte for byte to wavi-agent. Intent corpus unchanged (no phrase added).

## Tests

- `src/lib/hintDismissalSync.test.ts` (new, 9): the store (once per event, listeners, stable snapshot, clear, bound),
  desktop dismissals skipped by the companion in the composer's order, `dismissedInStudio`, per-event reading vs the
  composer's rule, `answerDismissHint` outcomes (live, already, expired, wrong time, wrong project, no events, below the
  top hint, malformed).
- `electron/insights/dismissHint.test.ts` (new, 10): issued hints by session, project and expiry; receipts for each
  outcome; nothing asked of the window for an unknown id; unavailable without a claim; executor end to end after
  `current_hint`, argument refusals, session change, Remote refused.
- `electron/insights/currentHint.test.ts` (+1): remember only the returned hint; the desktop-dismissed sentence.
- `electron/remoteReceiver.test.ts` (+1), `electron/bridgeSecurity.test.ts` (67).
- `e2e/companion.e2e.cjs`: the companion's dismiss posts `dismiss_hint` (project and id only), Studio answers
  `dismissed`, and the desktop composer line is gone; the v7 bounce hint dismissed with the desktop's own button brings
  the v7 follow-up to the companion without the companion sending that id; dismissing that on the desktop leaves the
  companion with another hint or none and the honest sentence.
- Results: see the slice report (both tsc, full vitest, three e2e, swift test, corpus, receipt contract check).

## Limitations

- Rules after a dismissal differ by surface, each keeping its own: the composer never repeats a dismissed id this
  session, the companion treats a later event reusing the id as new (slice 26 M1). So after a desktop dismissal, a later
  return digest can show in the companion while the desktop stays quiet. A companion dismissal is recorded for that
  event; the composer then hides that id for the session, as for its own dismissals.
- Dismissals are window memory: restart or account switch forgets them; an issued id from before a restart answers
  "nothing to dismiss".
- `dismiss_hint` works only for ids this Studio session issued through `current_hint` within the hint's 10 minutes.
- The window decides whether the hint is live (same trust model as `current_hint` and `onMatchIntent`); a script in the
  window could already change the composer's state directly.

## Native acceptance (Mac)

wavi-agent `docs/glass-harbor-acceptance.md` step 17: companion x clears the desktop line within a second, with one
`dismiss_hint` request in Studio's log; desktop Dismiss hint on the v7 bounce brings the v7 follow-up to the chip;
dismissing that too leaves no chip and the "dismissed or answered in Wavi Studio" receipt; Studio quit or older: the chip
stays gone, no error; restart forgets desktop dismissals.
