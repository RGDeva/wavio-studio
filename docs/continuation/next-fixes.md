# Fix list: "What should I fix next?"

Branch `feature/next-fixes`, base `9951203`. Slice 15.

## What shipped

- New read-only agent tool `next_fixes { projectId }`. It answers "What should I fix next?" and "What's left on
  this song?" with a short ranked to-do list built only from facts Studio already has. It measures nothing, reads no
  audio, does not re-read the project file and never invents a problem.
- `electron/insights/nextFixes.ts` (pure apart from the injected matcher):
  - Sources: the in-memory insight log (`insightLog.ts`) and the published review notes through the same
    `deps.reviewVersions` read `collaborator_activity` and `project_summary` use (no new request type).
    `list_unresolved_comments` itself still answers `unsupported` (the desktop contract has no resolved flag for it);
    the read it would need is the review notes read, whose optional `resolved` and `authorIsViewer` fields are used.
  - Missing plugins and files come from Missing on save's log entries, not a fresh `missing_dependencies` pass:
    that pass parses the project file and scans plugin folders again, which is new measuring. The receipt says
    "the project was not re-read for missing plugins or files" when no such entry exists.
  - Rank: 1) `check_delivery` failures on the newest master; 2) notes not marked resolved, grouped per author and
    published version, oldest first; 3) missing items on the last save, newest save per project file; 4) failing
    checks on the newest stem export; 5) flagged takes; 6) clipping or a true peak over -1 dBTP on the newest mix.
  - Supersede rules (in code comments on `collectFixes`): only the newest master, newest mix and newest stem export
    count; a mix measured before the newest master is dropped; a take named again is listed once from the newer
    entry; a successful notes read replaces Note Insight's entries. A master is decided the way Bounce Insight does:
    `classifyFile` says master and `isPremasterName` says not a premaster.
  - At most 7 items, then "And N more."
  - Next commands: `Check “<file>” for <preset>`, `Play from m:ss in <project>` (only for a note on the newest
    published version, since play_section with a position opens that one), `What did <author> say?` otherwise,
    `Which plugins am I missing?`, `Check the stems in “<folder>”`, `Review the <source> takes` then `Review the
    takes`, and `Check the latest mix` (only when that mix is the newest measured bounce). Each is offered only when
    the composer's matcher routes it to exactly the intended tool, fields and project.
- `electron/agentRoute.ts`: `intentRoutesExactly(answer, route)`, dependency free. `src/lib/proactiveHints.ts`
  `routesExactly` now calls it, so the hints and next_fixes share one check. The main process cannot import
  `matchAgentIntent`, so it asks the window through the existing `remoteIntentBridge.ts` (`main.ts` now creates one
  `rendererIntentMatcher` and passes it to both the executor and Studio Remote). Without a window, no command is
  offered and the evidence says so.
- `electron/agentCommands.ts`: the `next_fixes` branch (session checked after every await), `matchIntent` dependency,
  and `next_fixes` in `NOT_ACTIONS` so a summary never lists it as the last thing done.
- `electron/insights/insightLog.ts`: `deliveryText`, `stemCounts` and `clock` exported for reuse. No behaviour change.
- `electron/studioActions.ts`: schema `{ projectId }`, permissions `read_studio_insights`, `read_review_notes`.
- `electron/remoteReceiver.ts`: in `REMOTE_READ_ONLY_TOOLS`, label "Fix List", and "What should I fix next?" in
  `REMOTE_TEXT_EXAMPLES`. Receipts still pass `redactHomePaths`; the receipt holds names only anyway.
- `src/lib/agentIntent.ts`: `matchNextFixesIntent`, checked just before recent insights. Phrases: "What should I
  fix (next)?", "What should we work on next?", "What's left (to do) on this song/track/mix/project?", "What's
  left?", "What do I (still) need to fix?", "What still needs fixing?", "What's left to do in <project>?", "Give me
  / Show me my fix list (for <project>)", "fix list". "the master bus" and other "the ..." targets fall through.

Example receipt (from `electron/insights/nextFixes.test.ts`, the e2e state):

> 3 things to fix in Glass Harbor, from what Wavi measured this session, most urgent first: 1. Glass Harbor
> Master.wav, delivery (distribution): 3 of 9 checks fail: channels (mono, stereo expected), clipping (8800 runs)
> and 1 more. Next: Check “Glass Harbor Master.wav” for distribution. 2. Maya's note on published v3 (1:12 “vocal
> too loud in the chorus”). Next: Play from 1:12 in Glass Harbor. 3. Lead Vox take (Clipped: Lead Vox take 5).
> Next: Review the lead vox takes. Not checked: the project was not re-read for missing plugins or files. The log
> covers only this run of Studio.

Empty: "Nothing open in Glass Harbor that Wavi has measured this session. Not checked: the project was not re-read
for missing plugins or files; no stem export checked yet; no bounce measured yet. The log covers only this run of
Studio."

## Contract changes

- `docs/ACTIONS_CONTRACT.md`: capability snapshot entry and table row (read-only, no permission change).
- `docs/REMOTE_AGENT_CONTRACT.md`: allowed list and a short description.
- `electron/bridgeSecurity.test.ts`: one variant, agentCommand count 56 to 57.

## Companion corpus rows (wavi-agent, not edited here)

`wavi-agent/eval/intent-corpus.json` needs these rows so the companion routes the same way:

- `What should I fix next?` → `next_fixes`, `{}`
- `What's left on this song?` → `next_fixes`, `{}`
- `What do I still need to fix?` → `next_fixes`, `{}`
- `Give me my fix list` → `next_fixes`, `{}`
- `What's left to do in Glass Harbor?` → `next_fixes`, `{}`, project `Glass Harbor`
- Neighbours that must not move: `What did Wavi notice?` → `recent_insights`; `Anything new in this project?` →
  `recent_insights`; `Summarize this project` → `project_summary`.

## Tests

- New `electron/insights/nextFixes.test.ts` (9 tests): the e2e-state receipt word for word with every next command
  checked by `routesExactly`, ranking across all six kinds, supersede rules, the cap, empty states, notes read
  failure (refused and thrown), no paths in the receipt, the route gate (no window, wrong tool, wrong fields,
  matcher error, quoted names, older version note, clipping phrase), refusals and a session change.
- New `src/lib/nextFixesIntent.test.ts` (17 tests): the phrases, a named project, and the neighbours that keep their
  routes (recent insights, project summary, missing dependencies, collaborator activity, version compare, Mix Check).
- Both added to `vitest.config.ts`.

## e2e

`e2e/assistant.e2e.cjs` sends "What should I fix next?" once after NOTE-DETAILS, prints `FIX-LIST` with the receipt
and saves `10-fix-list.png`. It prints `FIX-LIST-INCOMPLETE` (not fatal) when the master, Maya's note or take 5 is
absent. Not one of the 28 transcript commands, so the counts are unchanged. Not run in this slice.

## Limitations

- Missing on save logs only a save that left something missing; a later save that fixed it sends nothing, so the
  item can outlive the fix. The fact says it is from the last save Studio read and not re-read now.
- A note's resolved state is only as good as the server's optional `resolved` field; without it the receipt says it
  cannot tell.
- Next commands need the window to answer the matcher (3 s per phrase, checked in parallel). From the phone with the
  window closed, the list comes without commands.
- `play_section` is desktop-only, so a phone sees `Play from ...` as a suggestion it cannot run there.

## Native acceptance (Mac)

1. Open Glass Harbor, render a clipping mix, then a mono master named "... Master.wav", record a hot take, and have a
   collaborator leave a note on the newest published version.
2. Ask "What should I fix next?": the master's delivery failures come first, then the note, then the take, each with
   a Next command. Click nothing; type each Next command and confirm it runs the named check or plays the note's moment.
3. Mark the note resolved on the web and ask again: the note is gone.
4. Ask from the paired phone: the same list, with no paths.
5. Sign out and in, ask again: "Nothing open in Glass Harbor that Wavi has measured this session." with what was not checked.

## Real-app checks (d47ac77)
- Phone e2e: ALL PASSED. 0 of 26 receipts leak a path.
- Desktop e2e: 28 commands (23 verified, 2 need detail, 3 approvals), plus the NOTE-DETAILS and FIX-LIST steps.
- FIX-LIST: "Verified · 3 things to fix in Glass Harbor, from what Wavi measured this session, most urgent first: 1. Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (10460 runs) and 1 more. Next: Check “Glass Harbor Master.wav” for distribution. 2. Maya's note on published v3 (1:12 “vocal too loud in the chorus”). Next: Play from 1:12 in Glass Harbor. 3. Lead Vox take (Clipped: Lead Vox take 5). Next: Review the lead vox takes. Not checked: the project was not re-read for missing plugins or files. The log covers only this run of Studio."
- Each item uses the same wording as the hint it came from in the same run (MASTER-HINT, NOTE-HINT, TAKE-HINT).
- Mix v3's clipping is not listed because the newer master superseded it.
- The companion side is wavi-agent #25.

## Audit fixes (slices 14 and 15)

- M1: when the published review notes do not say whether a note is resolved, next_fixes counts only notes on the newest published version; notes on older versions are dropped as superseded. `resolved: true` and `authorIsViewer: true` are still skipped, and `resolved: false` on an older version still counts. The summary now reads "N things to fix in X, from what Wavi measured and the notes it read this session, most urgent first: ..." whenever a note is listed, and "from what Wavi measured this session" otherwise. The e2e run quoted above (Maya's note on v3, the newest) lists the same three items; only that summary phrase changes. The e2e expectations match on item text only, so they still hold.
- M2: Missing on save sends `project_changed` with `missingDependencies: []` once when a file that had missing items is saved clean. The insight log keeps it, recent_insights reads "saved X with nothing missing", next_fixes drops the file, and the composer offers no hint for it.
- L1: the note hint's version pin is used for one send only and is dropped when the input is edited away from the phrase (src/lib/noteHintPin.ts).
- L2: Note Insight keeps a per-project floor of the newest creation time it forgot for room, so a note forgotten past 5000 is never reported again; a note created after it still is.
- L3: the review-note poll never reads a project twice within 20 s, focus included. A timer pass that reaches a project up to 5 s early waits instead of skipping a tick.
- L4: "What should I do with Maya's note?", DAW names, streaming platforms and audio file names are no longer taken as a fix-list project; they fall through to their earlier answers. Mirrored in the companion (WaviAgentCommand.swift), with three corpus rows.
- L5: a Studio Remote request never gets "Play from ..." as a next command; the note item offers "What did Maya say?" when that routes exactly.

Native check for a Mac tester: save a Live Set with a missing plugin, install or re-enable it, save again, then ask "What should I fix next?": the missing-items line is gone and recent_insights says "saved X with nothing missing". From the phone, ask the same: no "Play from" next command.
