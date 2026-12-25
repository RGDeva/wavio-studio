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
  `dismissedInStudio: true` (since the audit fixes: `dismissedBy`, see below) and `current_hint` says "No hint for <project> right now: the ones Studio has were dismissed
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
- **Approval: none, on purpose.** It changes only the composer's in-memory set, the same kind of state its x button
  changes with one click: no file, no network, nothing anyone else sees, gone after a restart or an account switch. A
  companion dismissal holds only for the event it covered and lapses when that hint expires (10 minutes after its
  event); a desktop dismissal keeps the composer's rule (that id stays quiet until restart or account switch). The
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

- Rules after a dismissal differ by where it was made: the composer never repeats an id it dismissed itself this
  session, while a companion dismissal holds for its event on both surfaces (audit fix M1 below). So after a desktop
  dismissal, a later return digest can show in the companion while the desktop stays quiet; after a companion
  dismissal, both show the later digest.
- Dismissals are window memory: restart or account switch forgets them; an issued id from before a restart answers
  "nothing to dismiss".
- `dismiss_hint` works only for ids this Studio session issued through `current_hint` within the hint's 10 minutes.
- The window decides whether the hint is live (same trust model as `current_hint` and `onMatchIntent`); a script in the
  window could already change the composer's state directly.

## Audit fixes (slice 29 audit)

- **M1, companion dismissals are per event on the desktop too.** `hintDismissalStore.ts` keeps desktop and companion
  dismissals apart. The composer passes its own as `dismissed` (id only, unchanged) and the companion's as `dismissedAt`
  (per event), so a companion dismissal of a clean v5 bounce no longer hides a clipping re-bounce of v5 (or lets the
  reply nudge jump ahead of it), and a companion-dismissed digest no longer silences the next digest. Companion entries
  are dropped once their event's hint has expired (10 minutes). Per-event matching needs both window listeners (the
  composer and `listenForCompanionHint`) to give an event the same receipt time; each gets its own copy across the
  context bridge and stamped it with its own `Date.now()`, so a millisecond apart a companion dismissal missed the
  composer's copy (seen in the first e2e run). `src/lib/hintEventTime.ts` (new) hands the second listener the first
  one's time for the same event, matched by content within a second. The "reversible ... 10-minute expiry" wording is
  corrected here, in `dismissHint.ts` and in `docs/ACTIONS_CONTRACT.md`.
- **L1, cap and desktop note.** `dismissHint.ts` `createDismissalLimit`: at most 6 companion dismissals per project in a
  rolling 10 minutes (per Studio session) reach the desktop; the 7th is `denied` with a reason that says the hint still
  shows in Wavi Studio and nothing changed. Only dismissals that changed something count. The composer shows one muted
  line, "A hint for <project> was dismissed in the Wavi Agent companion." (hint text in the tooltip, an x with a
  pointer cursor), for a minute.
- **L2, honest no-hint text.** The window answers `dismissedBy: 'desktop' | 'companion' | 'both'`; `current_hint` says
  "dismissed or answered in Wavi Studio", "dismissed in the Wavi Agent companion" or "dismissed, in Wavi Studio or the
  Wavi Agent companion".
- **I1.** `answerDismissHint` answers `already` (with `by`) when the composer already hides that id, including a later
  event whose id the desktop dismissed earlier; nothing is recorded. The receipt names the surface.
- **I2.** Issued hints and the cap are keyed by the sign-in generation (new executor dep `hintSession`, main passes
  `plCoordinator.generation()` while signed in), so an access-token refresh no longer makes `dismiss_hint` answer
  "nothing to dismiss"; sign-out and account switches still forget them. The reason now also says "or switched accounts".
- **I3.** An id that fails the pattern is `denied` ("That is not a hint id Studio gave out.") and never echoed.
- **I4** is in wavi-agent (an expired chip is cleared locally, Studio not asked).
- Receipts: 106 (added `current_hint.dismissed_in_companion`; `current_hint.dismissed_in_studio` now comes from a real
  desktop dismissal; `dismiss_hint` summaries updated). Copied byte for byte to wavi-agent; contract check passes.
- Tests: `hintDismissalSync.test.ts` 9 to 19 (M1 re-bounce and digest, composer rule kept, expiry, origins, I1, L2,
  the note, one receipt time for both listeners), `dismissHint.test.ts` 10 to 15 (I3, I1/L2 wording, L1 cap unit and executor loop, I2 token refresh),
  `currentHint.test.ts` (L2 sentences). `e2e/companion.e2e.cjs`: a clean Quiet Room Mix v1.wav dismissed in the
  companion (Studio `dismissed`, desktop note shown), then, after Ignore in the bounce inbox (the watcher stays quiet for
  a path with a pending or resolved candidate, so an overwrite alone raises no new event), re-bounced clipping over the
  same name: the desktop shows the clipping bounce hint and the companion gets it as a new hint.
- Results: both tsc clean; full vitest 167 files, 3302 tests passed (was 3287); e2e companion (44 phrases), remote
  and assistant pass; wavi-agent SwiftPM mirror 168 tests pass; intent corpus 204 rows, 0 mismatches; receipt
  contract check matches (106).
- Found while testing: in the real app a re-bounce over the same path raises no new `bounce_detected` while the first
  candidate is pending or resolved (`watcher.ts`), and the return digest shows at most once per project per run. The
  bounce case of M1 is reachable after Ignore; the digest case is not reachable in one run today. Both are covered by
  unit tests.

## Native acceptance (Mac)

Audit fixes: in the companion, dismiss a clean bounce hint; the composer shows "A hint for <project> was dismissed in
the Wavi Agent companion." for about a minute. Re-bounce the same file name with clipping: the composer shows the new
bounce hint with the clipped runs, not the reply nudge. Dismiss seven hints of one project from the companion within
10 minutes: the seventh still shows on the desktop.



wavi-agent `docs/glass-harbor-acceptance.md` step 17: companion x clears the desktop line within a second, with one
`dismiss_hint` request in Studio's log; desktop Dismiss hint on the v7 bounce brings the v7 follow-up to the chip;
dismissing that too leaves no chip and the "dismissed or answered in Wavi Studio" receipt; Studio quit or older: the chip
stays gone, no error; restart forgets desktop dismissals.
