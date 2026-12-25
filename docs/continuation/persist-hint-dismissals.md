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
  - Desktop (x or answered): within a run, the composer's rule, by id, any event. Saved for `DESKTOP_KEEP_MS` (24
    hours) across restarts, but after a restart it covers only the event it dismissed arriving again with the same
    content (see "Audit fixes", M1).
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
  a restart it is a new bounce (a dismissal of a bounce hint from either surface therefore does not hide the next plain
  bounce notice over that file after a restart). Main's issued ids (`IssuedHints`, keyed by the sign-in generation) stay memory only: an id issued
  before a restart still answers `nothing_to_dismiss`, as before, and the companion does not need it because Studio
  already skips the dismissed hint.
- **Account scope.** Main deletes the file on sign-out (`clearDesktopSession`) and on account switch (`captureAccountId`),
  next to the other account-scoped resets, and never reads a file whose `account` is not the current handle. A save is
  refused unless the account the window loaded for is the current one (a save racing a switch writes nothing). The
  window clears its saved set with its memory set on every `auth:account` switch or sign-out (the knownProjectNames
  pattern from slice 30: `listenForCompanionHint` and the composer's `clear()`), then loads the new account's, which is
  empty. Signed out, nothing is loaded or saved; a dismissal made while a signed-in account's load was in progress is
  saved once it finishes, and one made while signed out is never saved (Audit fixes, L5).
- **Receipt.** `dismiss_hint.dismissed`'s evidence said "No file was written and nothing was sent.", which is no longer
  true. Now: "Changed only which hints Studio shows, kept on this computer until this hint would have expired. Nothing
  was sent." (reworded in the audit fixes, L4). No other receipt, tool argument, schema or permission changed. Regenerated with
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

## Audit fixes

- **M1, a saved desktop dismissal hid new content for a day.** A saved desktop row matched by the hashed id alone, so
  after a restart a new return digest (new content) or a re-render over the same bounce file that now clips stayed
  hidden on the desktop. Now a saved desktop row is read per event, like a companion row: it covers an event at or
  before its `at`. After a restart only an event whose content hash matches a saved one gets a time that old back
  (`hintEventTime.ts restoreEventTimes`); anything else is stamped fresh, after every saved `at`. That restored time is
  the link between the row and its event's content. So the same digest content stays hidden, a digest with new content
  shows, a clipping re-render shows, and a plain `bounce_detected` over the same file shows (never matched by content:
  the safe side). Within one run nothing changed: this run's desktop dismissals still hide that id for any event
  (`dismissedHintIds` now holds this run's ids only; `companionHintDismissals`, the composer's per-event map, now also
  holds the saved desktop rows; `desktopHides` says desktop for this run's id or a saved row covering that event).
- **L1, implausible times.** Main drops any hint or event row whose `at` is after its own `exp` or more than
  `AT_SKEW_MS` (60 s) ahead of the clock, on save and on load (a file holding such rows is rewritten without them); the
  window's load applies the same bound.
- **L2, leftover temp files.** `hint-dismissals.json.*.tmp` files are removed on the first read of a run and on
  `clear()` (sign-out, account switch).
- **L3, size cap.** The file is `stat`ed first; one over `HINT_FILE_MAX_BYTES` (256 KB, a real one is well under
  100 KB) is not read, the log says so without content, and it is replaced on the next write.
- **L4, receipt.** The evidence no longer claims the dismissal holds after a restart (a companion dismissal lapses with
  its hint after 10 minutes, and a plain bounce notice is never matched after a restart): "Changed only which hints
  Studio shows, kept on this computer until this hint would have expired. Nothing was sent." Receipts regenerated (106)
  and the fixture copied byte for byte to wa-bounce-compare.
- **L5, signed-out dismissals.** In practice a signed-out dismissal is not reachable (the composer is not mounted while
  signed out, and main relays no `dismiss_hint` without an account), but the store no longer relies on that: each load
  starts with no pending entries, only dismissals made while a load is in progress are kept for it, and a load that
  finds no account drops them. So nothing dismissed while signed out is saved under the next account.
- **Empty first load writes nothing.** With no file and nothing saved, a load keeps the new salt in memory and writes
  nothing; the first real save writes the file with that salt.
- **Not fixed (documented): an old desktop dismissal reads as "no hint" in the companion.** A desktop dismissal more
  than 10 minutes old gives its event's old receipt time back after a restart, so the event is already past
  `EXPIRE_MS` and the window drops it. The composer hides it (right), but `current_hint` says "No hint for <project>
  right now" instead of "dismissed or answered in Wavi Studio". Fixing it needs a stored link from each event row to
  its hint row (a file format change), so it is left for now; the companion's wording is not false, only less specific.
- Tests: `hintDismissalPersist.test.ts` (new content after a restart shows, same content stays hidden, a clipping
  re-render shows, a plain bounce shows, the by-id rule within a run unchanged, nothing dismissed signed out is saved
  under the next account); `hintDismissalFile.test.ts` (implausible `at` dropped on save and load, temp files swept,
  oversized file ignored, empty first load writes nothing). e2e: the companion restart block now adds a note from another
  collaborator (Leo, so the fix list gains a group and the digest's content changes; a second note from Maya on the
  same version joins her group and leaves the digest as it was, which the first try showed by staying hidden),
  relaunches a third time, and checks the digest with new content shows on the desktop (`RESTART-3`).

## Results

After the audit fixes:
- `npx tsc --noEmit -p tsconfig.json && npx tsc --noEmit -p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 171 files, 3447 tests passed.
- `npx tsx scripts/agent-receipts.mts`: 106 receipts, `--check` current; `node
  /home/user/wa-bounce-compare/eval/check-receipt-contract.mjs /home/user/ws-persist`: "Receipt contract matches Studio
  (106 receipts)." Companion Swift tests with the new fixture: 195 passed.
- e2e (vite, `npm run build:electron`, fresh mock per run): remote 0 (`ALL PASSED`), assistant 0 (`MULTI-PROJECT-PASSED`),
  companion 0 (`COMPANION-PASSED 67 phrases`). Companion restart lines: `RESTART-1 digest Back on Glass Harbor: 2 things
  open, ...`, `RESTART-1 desktop Dismiss hint pressed; the digest is gone`, `RESTART-2 digest stays dismissed on the
  desktop`, `RESTART-2 COMPANION --hint Glass Harbor => verified | No hint for Glass Harbor right now: the ones Studio
  has were dismissed or answered in Wavi Studio.`, `RESTART-2 new bounce Mix v8 hint shows on the desktop`, `RESTART-3
  digest shows: "Back on Glass Harbor: 3 things open, ..."`, `RESTART-PASSED`.

## Limitations

- Matching after a restart is by event content. An event re-sent with any field changed is a new event (shown again,
  the safe side). Two different events stamped in the same millisecond as the dismissed one would both be saved as
  covered; harmless in practice (the second listener already shares times within a second for identical content only).
- A dismissal of a bounce hint, from either surface, does not hide the next plain bounce notice over that file after a
  restart (a plain bounce notice cannot tell one bounce from the next), so it shows again: the safe side.
- After a restart a desktop dismissal covers only its event arriving again with the same content, and only the first
  time it arrives in that run (each saved time is given back once). Within a run it still hides that id for any event.
- A desktop dismissal more than 10 minutes old reads as "no hint" rather than "dismissed in Wavi Studio" in the
  companion after a restart (see Audit fixes).
- Events that reach the window before its saved dismissals are loaded (in the first moment after launch) are stamped
  fresh; the digest arrives later (when a project is shown), so the e2e case is not affected.
- The 64-bit hash is not a secrecy boundary: it keeps paths and text out of the file. Someone with access to the user
  data folder can already read Studio's index, which holds the paths.
- A desktop dismissal is kept for a day across restarts for its own event's content (`DESKTOP_KEEP_MS` in
  `hintDismissalStore.ts`).
- `dismiss_hint` with an id issued before the restart still answers `nothing_to_dismiss` (issued ids stay memory only).

## Native acceptance (Mac, Devin)

1. Open Glass Harbor with an open collaborator note so the composer shows "Back on Glass Harbor: ... Fix list?".
   Press the line's x (Dismiss hint).
2. Quit Wavi Studio (Cmd-Q), relaunch it, select Glass Harbor: the digest does not come back. In the Wavi Agent
   companion the chip is empty and asking for a hint says "the ones Studio has were dismissed or answered in Wavi Studio".
3. Bounce a new mix of Glass Harbor: its hint shows in the composer and in the companion.
4. Add a new review note to Glass Harbor (so its fix list changes), quit and relaunch Studio, select Glass Harbor: the
   digest with the new content shows, although the earlier digest was dismissed.
5. In the companion, dismiss a hint (x on the chip) and quit and relaunch Studio within 10 minutes: if the same event
   arrives again it stays dismissed on both; after 10 minutes it is new.
6. Sign out and sign in (or switch account): `~/Library/Application Support/<Studio>/hint-dismissals.json` is gone and
   no earlier dismissal applies. Open the file at any point: only hex hashes, `desktop`/`companion`, numbers and
   project ids.
