# Persist hint dismissals: continuation report (slice 33)

Branch `feature/persist-hint-dismissals` from `feature/multi-project-e2e` (`3279871`), Studio. The companion's only
change is the receipts fixture, on wa-bounce-compare `feature/persist-hint-dismissals` (from `2ed874a`). Uncommitted,
for review.

## What was there

Slices 26 and 29 kept every dismissal (the composer's x, a hint answered in the composer, the companion's
`dismiss_hint`) in the window's memory (`src/lib/hintDismissalStore.ts`). After Studio restarted, the same hint for the
same event came back, and the companion dismissal cap (6 per project in 10 minutes) started from zero.

## What shipped

- **Where it is stored.** One JSON file, `hint-dismissals.json`, in Studio's user data folder (`app.getPath('userData')`,
  so `WAVI_USER_DATA_DIR` in the e2e), written by main only: `electron/insights/hintDismissalFile.ts` (new). This is the
  same place Studio keeps its other local state (`electron-store`'s config, the SQLite index); no dependency was added.
  The window reaches it through two IPC handlers, `hints:loadDismissals` and `hints:saveDismissals` (main window,
  signed in only, like `handoff:*`), and the preload's `api.hints`. No backend endpoint, nothing sent anywhere.
- **Format.**
  ```
  { "v": 1, "account": "acct_<20 hex>", "salt": "<32 hex>",
    "hints":  [{ "k": "<16 hex>", "by": "desktop" | "companion", "at": <event ms>, "exp": <ms> }],
    "events": [{ "f": "<16 hex>", "at": <event ms>, "exp": <ms> }],
    "caps":   [{ "p": "<project id>", "t": [<ms>, ...] }] }
  ```
  `k` is a salted 64-bit hash of the composer's hint id (which can hold a render's path), `f` a salted hash of the
  dismissed event's content, `by` who dismissed it, `at` the event's receipt time, `exp` when it lapses. `caps` is the
  companion dismissal cap per project id. `account` is the window's opaque account handle (never the DID), `salt` is
  random per account and file. Never a path, project or file name, hint text, token or account id; main drops any row
  that is not exactly this shape. The hash is computed in the window with a small sync function (`hash64`), so the
  window still never imports `node:crypto`.
- **Limits.** Expired rows are pruned on load and on every write. At most 500 hints and 500 events (oldest dropped
  first), 200 projects in `caps` with at most 6 times each, nothing kept longer than 7 days whatever the window sends.
  Writes go to a temporary file (`wx`, mode 600) in the same folder, then `rename`, so the file is always whole. A file
  that cannot be read or parsed, has the wrong shape or belongs to another account is ignored (Studio starts with no
  saved dismissals) and replaced on the next write; the log line says so without any content. Nothing in the module
  throws to the caller.
- **Semantics kept.**
  - Desktop (x or answered): the composer's rule, by id, any event. Saved for `DESKTOP_KEEP_MS` (24 hours) across
    restarts, matched by the hashed id, so after a restart that id stays quiet in the composer for the rest of the day.
  - Companion (`dismiss_hint`): only its event and older ones, on both surfaces; saved with `exp` = event time + 10
    minutes, so it lapses exactly when the hint would have.
  - `dismissedBy` desktop, companion or both: both kinds are saved separately and read back separately
    (`hintDismissalOrigins`), so `current_hint`'s "dismissed or answered in Wavi Studio" / "in the Wavi Agent companion"
    / "in Wavi Studio or the Wavi Agent companion" sentences hold after a restart.
  - Cap: `createDismissalLimit` takes an optional store; a new session (a restart starts a new sign-in generation)
    seeds each project's window from the saved times, and each counted dismissal is saved. So 6 companion dismissals
    then a restart still refuses the 7th within the 10 minutes.
- **Same hint after a restart (issued id / hintSession).** The companion's id is `hint_` + sha256(project, composer id,
  event receipt time) (`currentHint.ts companionHintId`). Watcher events vanish with the window, and an event that
  arrives again after a restart is stamped with a new receipt time, so neither the per-event dismissal nor the id would
  match. Fix: when a dismissal is saved, the dismissed event's content (the same JSON key `hintEventTime.ts` already uses
  to match the two listeners' copies) is saved as a salted hash with its receipt time. After the restart, the first
  event with exactly that content gets that time back (`hintEventTime.ts restoreEventTimes`), so the dismissal covers
  it, its companion id is the same as before the restart (unit-tested), and it expires when it did. Each saved time is
  given back once; the same content arriving again later in that run is news again. A plain `bounce_detected` (type,
  project, file, role) is never matched this way: its content is the same for every bounce over that file name, so after
  a restart it is a new bounce (a companion dismissal of a bounce hint therefore does not survive a restart; a desktop
  one does, by id). Main's issued ids (`IssuedHints`, keyed by the sign-in generation) stay memory only: an id issued
  before a restart still answers `nothing_to_dismiss`, as before, and the companion does not need it because Studio
  already skips the dismissed hint.
- **Account scope.** Main deletes the file on sign-out (`clearDesktopSession`) and on account switch (`captureAccountId`),
  next to the other account-scoped resets, and never reads a file whose `account` is not the current handle. A save is
  refused unless the account the window loaded for is the current one (a save racing a switch writes nothing). The
  window clears its saved set with its memory set on every `auth:account` switch or sign-out (the knownProjectNames
  pattern from slice 30: `listenForCompanionHint` and the composer's `clear()`), then loads the new account's, which is
  empty. Signed out, nothing is loaded or saved; a dismissal made before the load finished is saved once it has.
- **Receipt.** `dismiss_hint.dismissed`'s evidence said "No file was written and nothing was sent.", which is no longer
  true. Now: "Changed only which hints Studio shows, kept on this computer so it holds after a restart. Nothing was
  sent." No other receipt, tool argument, schema or permission changed. Regenerated with
  `npx tsx scripts/agent-receipts.mts` (still 106 receipts, one line changed) and copied byte for byte to
  wa-bounce-compare `WaviAgentTests/Fixtures/studio-agent-receipts.json`. `docs/ACTIONS_CONTRACT.md` (the
  `dismiss_hint` and `current_hint` rows) and the `dismissHint.ts`, `studioActions.ts`, `agentCommands.ts` comments say
  where it is kept.

## Tests

- `electron/insights/hintDismissalFile.test.ts` (new, 7): round trip and restart with the same salt, mode 600, no temp
  file left; expiry pruning on load and write; 500 cap with oldest evicted and the 7-day ceiling; only hashes, origins
  and times stored (paths, names, text, unknown fields dropped); corrupt, wrong-shape and unreadable files ignored
  without throwing and logged without content; account isolation, a save for another account refused, clear on
  sign-out; the companion cap kept across a restart per project and account.
- `src/lib/hintDismissalPersist.test.ts` (new, 10): each run is a fresh copy of the window's modules against the real
  file module: desktop dismissal after a restart with the composer's rule and an unchanged companion id; companion
  dismissal for its event only (`already` by companion, the next digest shows on both); a saved time given back once;
  a bounce after a restart is new; a companion dismissal lapsing after 10 minutes; `both` after a restart and the
  desktop one lapsing after a day; no path, name, text or event content in the file or in what the window sends;
  sign-out and account switch clearing, another account's file never applied, nothing saved while signed out; a
  dismissal made before the load; unreadable load answers.
- `electron/insights/dismissHint.test.ts`: receipt evidence updated.
- `e2e/companion.e2e.cjs` (end of the run): quits Studio and relaunches it on the same profile (same user data folder
  and HOME, same mock token and account), selects Glass Harbor, dismisses the return digest with the desktop's Dismiss
  hint, checks the saved file (a desktop row, mode 600, no path, name, hint text or token); quits and relaunches again,
  selects Glass Harbor: the digest does not show on the desktop for 45 s, and the companion's `current_hint` (a new
  harness against the new bridge token) answers "No hint for Glass Harbor right now: the ones Studio has were dismissed
  or answered in Wavi Studio.", which proves Studio received the digest again and hid it; then a new clipping bounce
  (Mix v8) shows on the desktop and reaches the companion.

## Results

- `npx tsc --noEmit -p tsconfig.json && npx tsc --noEmit -p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 171 files, 3439 tests passed.
- `npx tsx scripts/agent-receipts.mts`: 106 receipts, `--check` current; `node
  /home/user/wa-bounce-compare/eval/check-receipt-contract.mjs /home/user/ws-persist`: "Receipt contract matches Studio
  (106 receipts)."
- e2e (vite, `npm run build:electron`, fresh mock per run): remote 0 (`ALL PASSED`), assistant 0 (`MULTI-PROJECT-PASSED`),
  companion 0 (`COMPANION-PASSED 67 phrases`). Companion restart lines: `RESTART-1 digest Back on Glass Harbor: 2 things open, ...`, `RESTART-1 desktop Dismiss hint pressed; the
  digest is gone`, `RESTART-2 digest stays dismissed on the desktop`, `RESTART-2 COMPANION --hint Glass Harbor =>
  verified | No hint for Glass Harbor right now: the ones Studio has were dismissed or answered in Wavi Studio.`,
  `RESTART-2 new bounce Mix v8 hint shows on the desktop`, `RESTART-PASSED`.

## Limitations

- Matching after a restart is by event content. An event re-sent with any field changed is a new event (shown again,
  the safe side). Two different events stamped in the same millisecond as the dismissed one would both be saved as
  covered; harmless in practice (the second listener already shares times within a second for identical content only).
- A companion dismissal of a bounce hint does not survive a restart (a plain bounce notice cannot tell one bounce from
  the next); a desktop one does, by id, for a day.
- Events that reach the window before its saved dismissals are loaded (in the first moment after launch) are stamped
  fresh; the digest arrives later (when a project is shown), so the e2e case is not affected.
- The 64-bit hash is not a secrecy boundary: it keeps paths and text out of the file. Someone with access to the user
  data folder can already read Studio's index, which holds the paths.
- A desktop dismissal now silences that id for a day across restarts (it used to end at quit). Same rule as within a
  run, longer; `DESKTOP_KEEP_MS` in `hintDismissalStore.ts` if that proves too long.
- `dismiss_hint` with an id issued before the restart still answers `nothing_to_dismiss` (issued ids stay memory only).

## Native acceptance (Mac, Devin)

1. Open Glass Harbor with an open collaborator note so the composer shows "Back on Glass Harbor: ... Fix list?".
   Press the line's x (Dismiss hint).
2. Quit Wavi Studio (Cmd-Q), relaunch it, select Glass Harbor: the digest does not come back. In the Wavi Agent
   companion the chip is empty and asking for a hint says "the ones Studio has were dismissed or answered in Wavi Studio".
3. Bounce a new mix of Glass Harbor: its hint shows in the composer and in the companion.
4. In the companion, dismiss a hint (x on the chip) and quit and relaunch Studio within 10 minutes: if the same event
   arrives again it stays dismissed on both; after 10 minutes it is new.
5. Sign out and sign in (or switch account): `~/Library/Application Support/<Studio>/hint-dismissals.json` is gone and
   no earlier dismissal applies. Open the file at any point: only hex hashes, `desktop`/`companion`, numbers and
   project ids.
