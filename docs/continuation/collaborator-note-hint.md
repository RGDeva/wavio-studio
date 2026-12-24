# Collaborator note hint (slice 14, remote collaboration)

Branch `feature/collaborator-note-hint`, from `5b72562`. Uncommitted for review.

## What shipped

When a collaborator leaves a new timestamped note on one of the producer's published mixes, the
Agent composer says so on its own, in the same quiet suggestion line as the bounce, stem, take and
sample hints:

> Maya left 2 notes on Glass Harbor (published v3): 1:12 “vocal too loud in the chorus”, 2:40 “kick masks the bass”. Play 1:12?

Clicking fills `Play from 1:12 in Glass Harbor`, which routes to `play_section` (existing rule in
`src/lib/agentIntent.ts`, no new rule and no new corpus row). When the producer sends exactly that
text, the composer adds the note's published `versionId` (already allowed by the `play_section`
schema `{ projectId, position, versionId }`), so it opens that published version at that moment,
not only the latest one.

### Where the notes come from

Only the read Studio already makes: `GET /desktop/projects/:cloudProjectId/review-notes`
(`electron/reviewNotes.ts`). The window already asks it for every cloud-linked project every
20 seconds and on focus (`src/App.tsx`, the review-note banner), one project at a time. A second
poller would double that traffic for the same answer, so Note Insight makes **no request of its
own**: main passes each answer of `review:listNotes`, and of the `collaborator_activity` /
`project_summary` reads, through `noteInsight.observe`, which returns the answer unchanged.
No new route, timer, websocket or paid service.

### Rules

- First good answer per project after Studio starts, signs in or switches account: baseline only.
- Later, a note is new when its comment id was not seen before.
- Notes with `resolved: true` or `authorIsViewer: true` are recorded and never reported (see limits).
- A failed read records nothing.
- Grouped per project, published version and author. A group is sent at once, then at most one hint
  per group in 5 minutes; notes found meanwhile are held and sent together.
- Text is cut to 60 characters with an ellipsis (code points, whitespace collapsed); two moments
  are named, the rest counted ("and N more"). Rendered as React text, never HTML.
- Hint priority 4.5: above stems, bounces and other take problems, below a clipped take.
- Details refuses a project name with a quote character, and checks the filled phrase routes to
  `play_section` with exactly `{ position }` and exactly that project (`routesExactly` plus the
  routed project). Otherwise it falls back to the bare `Play from 1:12` (the fill already points
  the picker at the project); if that does not route either, there is no hint.
- Reset with the other passes in `clearDesktopSession` and on account switch (`captureAccountId`);
  an answer in flight at reset is ignored, held groups are dropped.
- Insight log kind `notes` (author display name, version number, times, cut text, count; no ids,
  emails, paths or links). `recent_insights` includes it, same tool, same permissions.

## Files

- `electron/collabNotes/noteInsight.ts` (new), `electron/collabNotes/noteInsight.test.ts` (new)
- `electron/reviewNotes.ts`: optional `resolved` / `authorIsViewer` booleans kept on notes when present
- `electron/insights/insightLog.ts`: `notes` kind, headline and evidence line
- `electron/main.ts`: Note Insight wired to `review:listNotes` and `reviewVersions`; resets
- `src/lib/proactiveHints.ts`: `note_insight` event, hint, `playFromCommand`, `section` on the hint
- `src/components/AgentComposer.tsx`: pins the note's version when the filled command is sent
- `src/lib/proactiveNoteHint.test.ts` (new), tests added in `electron/insights/insightLog.test.ts`
  and `electron/reviewNotes.test.ts`; both new files listed in `vitest.config.ts`
- `e2e/mock-api.cjs`: review-notes read plus harness-only `POST /__e2e/notes` (`status`, `add`)
- `e2e/assistant.e2e.cjs`: note step after the take step, `08-note-hint.png`, `NOTE-HINT`,
  fails with `NOTE-HINT-MISSING`; `E2E_SKIP_NOTES=1` skips it
- `docs/ACTIONS_CONTRACT.md` (recent_insights row, composer section, optional note fields), `e2e/README.md`

## Contract changes

- No new tool, permission or IPC channel. `recent_insights` gains the `notes` line shape.
- Proposed web endpoint: two optional per-note booleans, `resolved` and `authorIsViewer`. The web
  repo has to add them for the own-note and resolved filters to do anything.

## Limits

- **Own notes and resolved notes are not filtered today.** The current endpoint returns neither a
  resolution flag nor the author's account, and Studio has no other source for the producer's
  display name. Until the web endpoint adds `authorIsViewer` and `resolved`, a note the producer
  leaves on their own mix, or a resolved one, can raise a hint (the wording stays factual: it only
  says who left how many notes where).
- The cadence is the existing window poll: every 20 seconds and on focus while signed in and
  online, every cloud-linked project. Since the follow-up below it backs off per project on failure;
  the happy-path interval is still 20 s. Moving it to main with Note Insight as its only reader is
  still open.
- The window's existing banner ("Maya left a review note on Glass Harbor v3.") still shows next to
  the composer hint, so a new note is announced twice. Left as is; decide whether the banner stays.
- The API gives a published version number, not a render file name, so the hint says
  "Glass Harbor (published v3)", not "Glass Harbor Mix v3".
- If the producer edits the filled command, the version pin is dropped and `play_section` opens the
  latest published version as before.

## Tests

- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- Targeted (noteInsight, proactiveNoteHint, insightLog, reviewNotes, the four proactive hint suites,
  agentIntent, agentCommands, bridgeSecurity, AgentSuggestionLine): 12 files, 420 tests passed.
- `timeout 1300 npx vitest run`: 139 files, 2787 tests passed.
- Not run: the e2e (by instruction).

## Native acceptance (Mac)

1. Sign in, open a project that is linked to the web (has a published version).
2. Wait about 20 s (the window's review-note check) so Studio has its baseline.
3. From another account, leave a timestamped note on that version in the web player.
4. Within about 20 s the composer shows "<name> left a note on <project> (published vN): m:ss “…”. Play m:ss?".
5. Click it: the input reads "Play from m:ss in <project>". Send: the Wavi player opens on vN at m:ss.
6. On the phone, "What did Wavi notice?" lists the note line.
7. Sign out and back in: the same note does not hint again (baseline).

## Real-app checks (bae0944)
- Phone e2e: ALL PASSED. 0 of 26 receipts leak a path.
- Desktop e2e: 28 commands (23 verified, 2 need detail, 3 approvals). The hints in order were bounce, samples, stems, master, take 5, then the note. NOTE-HINT reads: "Maya left a note on Glass Harbor (published v3): 1:12 “vocal too loud in the chorus”. Play 1:12?"
- "What did Wavi notice?" lists the note first: "Maya left a note on published v3 (1:12 “vocal too loud in the chorus”)".
- Not verified in the real app: clicking Details. The e2e waits for the hint but does not press Details. The fill and the versionId pass-through are unit-tested.

## Follow-up: poll backoff and the Details e2e step

Uncommitted on the same branch, on top of `0dcc857`.

### Review-note poll backoff (`src/App.tsx`, `src/lib/reviewNotePollSchedule.ts`)

- Scheduling moved out of `App.tsx` into a pure module with injected clock, timer, online and
  signed-in checks. `App.tsx` keeps the banner logic (tracker, notices, account reset) unchanged and
  only supplies `listProjects` (cloud-linked rows, read each pass) and `poll` (one `review:listNotes`).
- Happy path unchanged: first pass at start, then every 20 s, plus a pass on window focus. Projects
  are still read one at a time.
- Per project: a failed read (`unavailable`, `denied`, a throw) doubles the wait, 20, 40, 80, 160 s,
  then 5 min at most; the first good answer goes back to 20 s. `not_found` (nothing published)
  counts as an answer. An answer that arrives after an account switch is ignored, neither resetting
  nor growing the wait.
- Focus refreshes healthy projects at once but does not cut a failing project's wait short.
- Nothing is asked while `navigator.onLine` is false or once the effect is disposed (sign out); a
  pass already underway stops before its next read when either turns false.
- One pass at a time and an in-flight set per project, so focus and the timer never stack requests.
- Account switch resets every project's backoff. Projects that leave the list lose their state.
- Due times allow 5 s of slack so a project read late in one pass stays on the 20 s beat.
- The banner shows the same text as before. Notices are now pushed per project instead of once
  per pass; `appendReviewNotices` sums counts and keeps the first line, so the result is the same.

### e2e: pressing the note hint (`e2e/assistant.e2e.cjs`)

After `NOTE-HINT`, the run clicks the hint (it has no separate Details button; the hint text is the
button and fills the input), checks the fill is `Play from 1:12 in Glass Harbor` (or the bare
`Play from 1:12` fallback), sends it, and waits for a final stage. No DAW runs in the e2e, so
play_section's real outcome is the browser handoff built by `playerHandoffReceipt`:
"Sent to browser · Wavi requested mix v3 at 1:12. Press Play in the player. Playback isn’t verified."
with evidence `pv-e2e-3` (the mock's v3 id, proving the pinned version reached main). For this one
step the harness swaps `shell.openExternal` in main for a recorder (no browser opens on the test
machine) and asserts exactly one URL ending `/project-link/e2e-v3?t=72`; it restores the real one
before the command loop. Prints `NOTE-DETAILS`, saves `09-note-details.png`, fails with
`NOTE-DETAILS-WRONG` otherwise. If the stub cannot be installed it says `NOTE-DETAILS-STUB-MISSING`
and still requires the handoff wording (a machine that cannot open a browser then fails honestly
with "Not available · Could not open the version player.").

Command counts: the extra command runs before the command loop and is not one of the 28 transcript
commands, so "28 commands (23 verified, 2 need detail, 3 approvals)" is unchanged; nothing in the
repo hardcodes those counts. The Execution receipts list holds one more row ("Sent to browser") at
the start of the loop; it keeps 10 rows, so the oldest drops one command earlier. The note hint is
settled by sending its command, so the old unconditional dismiss is now only done if the note hint
is still showing, and no other hint gets dismissed by it.

Not run: the e2e (by instruction). Expect, on the next real run, the NOTE-DETAILS line above.

### Tests

- `src/lib/reviewNotePollSchedule.test.ts` (new, in `vitest.config.ts`): 15 tests with fake timers:
  cadence, backoff growth and cap, throws as failures, reset on success, ignored answers, focus
  (healthy and failing), no stacked requests, offline, signed out, a pass stopped by going offline,
  stop, account reset, pruning. Mutation-checked: removing the in-flight guard or letting focus
  bypass backoff each fails a test.
- `src/lib/proactiveNoteHint.test.ts`: pins the handoff wording the e2e asserts.
