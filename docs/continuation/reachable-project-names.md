# Slice 30: every project name reachable in a measuring phrase

Studio: `feature/reachable-project-names` from `feature/hint-dismissal-sync` (`f7bc983`). Companion (wavi-agent):
`feature/reachable-project-names` from `feature/hint-dismissal-sync` (`d496a68`). Uncommitted, for review.

## The gap

Slice 25's scoped measuring matcher reads the project from the words alone, so it had to refuse any name holding a
measuring, target or delivery word: "Check the mix in Master Plan", "in Mix Tape", "for Night for Day" (target split),
"in Songs for Mastering", "for Radio", "in The Wall" all routed nowhere or to the wrong thing. The composer and the
companion both know the real project names; the matcher did not.

## What shipped

Still deterministic, no model. `src/lib/agentIntent.ts`, mirrored in the companion's `WaviAgentCommand.route`:

1. **Quoted names win.** `Check the mix in "Master Plan"`, curly quotes, or single quotes: the project is exactly the
   quoted text. The closing quote must end the sentence or be followed by a space, so `‘Maya’s Song’` keeps its
   apostrophe. What follows the quote may be nothing, a trailing time word, or "for/on <target>" (`Check my mix in
   “Loud Room” for Spotify` keeps the Spotify reference). The sentence's final punctuation is not added to a quoted
   name. Works with no project list, so it works everywhere the matcher runs.
2. **Names Studio lists.** `matchAgentIntent(raw, pinnedRoom, now, knownProjects = [])` and
   `matchScopedMeasuringIntent(command, knownProjects = [])` take the listed names. For every "in/for/on" in the
   sentence, a listed name that starts right after it (compared NFKC and case-insensitive, word by word, the composer's
   `resolveAgentProject` rule) and leaves a routed measuring phrase is a candidate; the longest wins ("Lost in Tokyo"
   over "Tokyo"). The project is returned as listed ("check my mix in master plan" gives "Master Plan"). Only then do
   slice 25's word rules run, unchanged, so unlisted names behave as before.
3. **Ambiguity stays honest.**
   - Two listed projects that fit equally (same name up to case or NFKC, or a literal duplicate): `{ clarify: "More
     than one project is named “Mix Tape”. Select it in Wavi Studio, then ask without the name." }`, shown under
     **Needs detail**. Nothing runs. Two different names that fit equally ("for YouTube for Spotify" with projects
     YouTube and Spotify) ask "Which project did you mean: “YouTube” or “Spotify”? …" instead (audit L2).
   - A listed name that is itself a target after "for/on", where the same words also route as the target ("Check the
     mix for Spotify" with a project named Spotify, "Check my mix for the label" with a project The Label): a
     `chooseMeaning` with two options, "The project “Spotify”" (`Check the mix for “Spotify”`) and "Spotify in the
     selected project" (`Check the mix for Spotify in this project`). Each option's command routes one way only.
   - A listed target-word name with no other reading ("Check my mix for Radio", "for now", "for true peak") offers the
     project or a plain Mix Check of the selected project; a Delivery Check or compare that would have to drop the
     words asks to quote the name instead (audit L4).

Who passes the list:

- `AgentComposer.tsx`: its own `projects` for the typed command, the hint route checks and the answered-hint check.
- `src/lib/knownProjectNames.ts` (new): the composer stores the names whenever it reloads projects. Cleared on sign-out
  and account switch by the startup listener (`listenForRemoteIntent`) and when the composer unmounts (audit L5). The window's answers to main read it: `remoteIntent.ts` (Studio Remote's typed requests, and every Next
  command main checks through `remoteIntentBridge.ts`: send_readiness, project_changes, note_followup, next_fixes,
  current_hint), `companionHint.ts` and `proactiveHints.ts`. So a Next command such as "Check the latest mix in Master
  Plan" is now offered instead of dropped. Studio Remote's typed request is the exception (audit L6): main sends the
  phone's selected project name only, so the phone never learns whether another project exists.
- Not passed: `scripts/agent-receipts.mts` (receipts unchanged), and main-process code (it cannot import the matcher).

No contract change: no schema, permission, capability snapshot or receipt changed. Studio Remote still refuses a name
other than the phone's selected project.

## Other scoped routes: names they still cannot reach

Checked with a probe over 17 names in both matchers (Studio without and with the list, Swift with the list; they agree
everywhere). Only the measuring phrases read the list. Quotes are not understood by these routes.

| Route (example) | Names it cannot reach |
|---|---|
| project_changes ("What changed in X?") | any name with mix, master, bounce, render, mixdown, premaster, stem(s), take(s), version(s), since, between, v<N> (Master Plan, Mix Tape, Stems Night, Version Seven, Take Five, Between Us); starting with this/that/the/my/our/your/a/an/it/its/his/her/their (The Wall, My Song); a DAW or platform name (Ableton) |
| recent_insights ("What's new in X?") | same as project_changes (same `changesTarget`) |
| next_fixes ("What should I fix next in X?") | starting with this/that/the/my/our/a/an/it (The Wall); "my song" and the like read as the selected project (My Song); a DAW, platform or audio file name (Ableton) |
| send_readiness ("Is X ready to send to Maya?") | starting with the/my/our/this/that/a/an/these/those/all/every/stems (The Wall, Stems Night); "My Song" reads as the selected project |
| prepare_send_package ("Prepare X for Maya") | as send_readiness, plus any name with notes, reports, session, stems, handoff, links, recipes, chains, samples, plugins, checklists, comments, release (Spotify Session) |
| note_followup, draft_note_reply ("... Maya's note on X") | "My Song", "the track" and the like read as the selected project; every other name tested is kept |
| find_latest_version | every name tested |
| current_hint | no phrase routes to it; its suggested command is re-checked through the matcher, now with the listed names (companion: with the hint's own project) |

Making those reachable is the same move (quotes, then listed names, before each route's word rules); not done here to
keep the slice to the measuring phrases the design named.

## Tests and results

- `src/lib/reachableProjectNames.test.ts` (new, in `vitest.config.ts`): quoted names with and without the list,
  listed names holding measuring, target and scope words, longest wins, fallback for unlisted names, resolution to the
  project id, the target-word choice and both options, duplicates, and the window's store used by `answerRemoteIntent`.
  36 tests pass. `scopedMeasuringIntent.test.ts` and `agentIntent.test.ts` unchanged and passing.
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 168 files, 3338 tests, all pass.
- Receipts: unchanged (106); `node eval/check-receipt-contract.mjs /home/user/ws-names` in wavi-agent: matches.
- Intent corpus (wavi-agent `eval/intent-corpus.json`): 15 new rows, 219 rows, 0 mismatches between Studio and the
  companion, project included where the row names one. New optional row fields `knownProjects` (names given to both
  matchers) and `project` (expected project), read by wavi-agent `eval/run.mjs` and `AgentEval.swift`.
- e2e (`e2e/companion.e2e.cjs`): two phrases added, "Check my mix in GLASS HARBOR" (must come back as "Glass Harbor",
  which only the listed-name path does) and "Check delivery for “Glass Harbor”" (quoted). Adding a second project
  whose name holds a measuring word was not cheap in the fixture (one indexed project drives many other phrases'
  selected-project behaviour), so names like "Master Plan" are covered by unit tests and the corpus only.
  Real-app runs (fresh mock each, harness rebuilt): companion 46 phrases passed, remote 54 checks passed, assistant
  passed (all exit 0).

## Limitations

- The companion knows the names from its latest capabilities read (panel open, and every Studio command). A voice
  command spoken before any read falls back to the word rules once.
- A listed name must be said whole and in order; partial names ("Master" for "Master Plan") are not guessed.
- The choice is offered only for a listed name that is itself a target, platform, time or measurement word after
  "for/on" (notAScopedProject), followed by nothing or one time word.
- Quotes help only the measuring phrases; the other routes above treat quote characters as before.
- Composer and companion compare names NFKC and case-insensitive. The companion's resolver is also diacritic-insensitive
  (pre-existing), so "Café Noir" and "Cafe Noir" are two names to the matcher but ambiguous to the companion's resolver.

## Audit fixes (slice 30 audit, `audit-slice30.md`)

Identical in the companion (`WaviAgentCommand.swift`), same texts, pinned by the same corpus rows.

- **M1** A trailing time word no longer skips the project-or-target choice: "Check the master for distribution tomorrow"
  with a project Distribution, "Check the mix for Spotify now/tonight", "Check my mix for the label now" all ask. Both
  options keep the time word (`Check the master for “Distribution” tomorrow`, `Check the master for distribution in
  this project tomorrow`).
- **M2** A name at the end of the sentence is compared with the sentence's dot first (`matchScopedMeasuringIntent`'s
  new `terminal` argument, the punctuation without ? and !), so with "Help" and "Help." listed, "Check my mix in Help."
  runs on "Help.", the resolver's exact-with-dot rule.
- **L1** `QUOTED_SCOPE` is case-insensitive (`/giu`): `Check the mix In “Master Plan”` routes as in the companion.
- **L2** Different names tying ask `WHICH_PROJECT_QUESTION` naming each; `DUPLICATE_PROJECT_NAME_QUESTION` only when
  the tied names fold to one.
- **L3** Listed names that fold to "this/the/my/current project|session" or "the selected project" are never read from
  the words (quotes still reach them). Before returning a choice the matcher routes both option commands again and
  falls back to `PROJECT_OR_TARGET_QUESTION` if either would not route the way its label says (the old 6/378 failures,
  such as "Check the master for distribution on Distribution", now ask). A unit test runs the audit's p8 loop
  (12 bases x for/on x 29 names x 5 tails) and requires every option A to route to that project and every option B to none.
- **L4** "for true peak" with a project True Peak, "for streaming" with Streaming, "for Radio", "for now": a choice
  between the project and a plain Mix Check of the selected project (`Check my mix in this project`). "Check delivery
  for streaming" with a project Streaming asks to quote the name (`PROJECT_OR_TARGET_QUESTION`), since a Delivery Check
  never drops its target.
- **L5** Studio: the names are cleared on sign-out or account switch (`listenForRemoteIntent`, registered at startup)
  and when the composer unmounts. Companion: `WaviStudioBridge` stamps each capabilities read; a failed read marks the
  names stale; `refreshKnownProjectNamesIfStale()` (30 s, `knownProjectNamesMaxAge`) runs on every push-to-talk press,
  so a rename or account switch is read before the transcript is routed. See the companion's report for what is not
  covered.
- **L6** Studio Remote: `remoteReceiver` passes `matchIntent(sentence, [selected project name])` (or `[]`), through
  `remoteIntentBridge` and preload to `answerRemoteIntent(text, now, knownProjects)`. A hidden project never appears in a
  label, and a hidden duplicate answers exactly as a name that does not exist. next_fixes still reads the composer's
  list (it checks commands Studio built itself, not guesses from a phone).
- **L7** `resolveMeaningAnswer` compares labels and aliases without double quotes (`meaningAnswerText`) and also before
  dropping a leading "the", so the label said back ("The project “Spotify”") picks it; option A also answers to
  "project X" and "X project" ("the project Spotify", "the Spotify project"), option B to "selected". Commands keep
  their quotes (`plainAnswerText`), so typing the original sentence again does not pick option A.
- **L8** Listed names are folded once per list (a `WeakMap` per array; the composer memoises its array) and kept by
  first word, names that fold to the same words sharing one entry (with all their list indexes, so duplicates still
  ask); a call only looks at names whose first word follows a scope word, compares the last word first, and
  memoises the measuring route per (base, rest). The audit's p6 list of 2,000 "in in …" names: 407 ms before, 17 ms
  now (one cold call, fold included). Measured with tsx: 5,000 names, warm 0.3 ms, a fresh list 9 to 12 ms
  (fold included), a 460-character sentence about 1 ms; the audit's adversarial 2,000 "in in …" names with a
  160-word "in" sentence 6.7 ms (5.2 ms of that is the rest of the matcher with no list). Test bound: cold under
  250 ms, warm under 10 ms.
- **Info** `foldProjectName` (NFKC, lowercase, final sigma to σ) on both sides; whitespace is JavaScript's `\s` plus
  U+0085 (= Swift's `isWhitespace` plus U+FEFF) everywhere the matcher collapses or splits; quoted names drop bidi,
  zero-width and control characters (`HIDDEN_IN_NAME`, the remote receiver's set without ZWJ/ZWNJ).

### Audit fixes: tests and results

- `src/lib/reachableProjectNames.test.ts`: 60 tests (was 36; the Radio/Now case is now a choice). New: M1, M2, L1,
  L2, L3 (deixis names and the p8 option loop), L4, L7, L8 (perf guard), the fold and whitespace, hidden characters in
  quotes, Studio Remote's list and the sign-out reset. `electron/remoteReceiver.test.ts`: four L6 tests (the matcher
  gets only the selected project's name; no hidden name in a choice; a hidden duplicate answers exactly as a missing
  name; a listed name with a measuring word still runs when it is the selected project).
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 168 files, 3366 tests, all pass (receipt contract file unchanged; wavi-agent
  `node eval/check-receipt-contract.mjs` matches, 106 receipts).
- Real-app e2e with the final sources (fresh mock each, StudioLiveHarness rebuilt from the companion's sources):
  companion 46 phrases passed, remote 54 checks passed (ALL PASSED), assistant passed; all exit 0. (An earlier run
  printed 40 companion phrases: the count includes however many older hints the loop dismisses before the v7 bounce
  hint, which depends on timing.)
- wavi-agent `swift test` (Linux package): 184 tests pass.
- Corpus (wavi-agent `eval/intent-corpus.json`): 235 rows (16 new, `project` added to the 11 older scoped rows that
  lacked it, "Check my mix for Radio" now `choose_meaning`). Studio vs the rebuilt companion route binary: 0 mismatches,
  project compared. A wider text parity run (3,470 generated phrases, full question, option and clarify texts): 27
  differences, all "X in/for/on This Project for Spotify", where Studio's generic "Give a specific command…" fallback
  for any sentence holding "project" answers and the companion says unknown (pre-existing; nothing runs on either).
- The audit's probes rerun on the fixed matcher (esbuild bundle): p1 "Help." now "Help.", both capitalised quote cases
  route; p4 the time-word, label, clipping and distribution cases ask, the two false "More than one project" become
  "Which project…", "This Project" no longer captures "in this project"; p7 the bidi and NUL quoted names lose the hidden
  character; p8 1,832 choices (was 378, L4 widened it), 0 options routing the wrong way (was 6); the only differences
  from pre-slice routing are 144 "Check my mix for Spotify for X" phrases, where the old reading took "Spotify for X" as a
  project; p9 "the project Spotify", "The project “Spotify”", "the Spotify project" and "selected" now answer;
  p10 0 corpus mismatches; p5 and p11 unchanged (p11's Greek line now matches in the companion too, by the fold);
  p3 (27,324 phrases x 3 lists, vs base): silent new routes 12,681 to 8,688, routes that became a choice 964 to 1,349,
  routes that became a clarify 35 to 133 (mostly "for The Label for the label" and the different-name ties), tool
  changes 455 to 364, project added 3,020 to 1,775.

## Native acceptance (Mac)

wavi-agent `docs/glass-harbor-acceptance.md` step 18: a second project named Master Plan, quoted names, a project
renamed Spotify (the two-way choice), duplicate names, and the cold-start fallback. In Studio's composer: with projects
"Glass Harbor" and "Master Plan", type "Check my mix in Master Plan" (runs on Master Plan), `Check the mix in
“Glass Harbor”` (Glass Harbor), and with two projects "Mix Tape" and "MIX TAPE", "Check my mix in Mix Tape" (Needs
detail, nothing runs).
