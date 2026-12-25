# Slice 31: known project names in every scoped route

Studio: `feature/known-names-all-routes` from `feature/reachable-project-names` (`53982c5`). Companion (wavi-agent):
`feature/known-names-all-routes` from `feature/reachable-project-names` (`d5a3f97`). Heads are on the PRs: Studio #102,
wavi-agent #39.

## The gap

Slice 30 made every name reachable in a measuring phrase. The other scoped routes still read the project from the words
alone (see the table in `reachable-project-names.md`, now updated): "What changed in Master Plan?", "Is The Wall ready
to send?", "Prepare Spotify Session for Maya", "What's left on Ableton?" routed nowhere or to the selected project, and
none of them understood quotes.

## What shipped

Still deterministic, no model, no contract change. One helper, `namedProjectRoute` in `src/lib/agentIntent.ts`
(mirrored as `namedProjectRoute(for:...)` in the companion's `WaviAgentCommand.swift`), now wraps project_changes,
recent_insights, next_fixes, send_readiness, prepare_send_package, note_followup and draft_note_reply. It reuses slice
30's pieces: the span loop (`listedNamesAt`, extracted from `knownProjectMatch`), the first-word cache, the shared fold
(`foldProjectName` / `canonicalProjectName`), the duplicate and which-project questions, and the option re-route guard
(`optionRoutesAs`, now shared by both choices).

How a sentence is read:

1. **Slot.** Each quoted name, and each listed name found in the sentence, is replaced by a placeholder word and the
   route's own matcher runs on that sentence. A name counts only if the route then puts the placeholder in its project
   slot, so a listed "Maya" in the recipient slot or a listed name in a version slot never becomes the project.
2. **Quotes win**, with or without the list (`What changed in “Master Plan”?`). Then the **longest** listed name
   ("Lost in Tokyo" over "Tokyo"), returned as listed.
3. **No route moves to another project.** If the old reading named project P, a listed name wins only when its spoken
   words fold equal to P (so the result is P's listed spelling, or the duplicate question). If the old reading had no
   project (the selected one), it changes only for a name led by the/my/our/your/a/an/his/her/their whose exact folded
   name is listed ("my song" with a project My Song). "v5" stays a version; "this song", "it", "everything" and the
   other deictic words never read as a listed name.
4. **Ties ask.** Two listed projects with the same folded name: the duplicate question, nothing runs. (Different names
   cannot tie here: these routes have one project slot.)
5. **The write route asks.** prepare_send_package (preview, then the approval token) never resolves a the/my name on
   its own: "Prepare my song for Maya" with a project My Song offers `Prepare “My Song” for Maya` or `Prepare this
   project for Maya`, each option re-routed before it is offered; if either would route differently, it asks to quote
   the name instead (`PROJECT_OR_SELECTED_QUESTION`). Quoted and capitalised non-determiner names (Spotify Session)
   resolve directly, as the user named them.

Who passes the list: unchanged from slice 30 (composer, `knownProjectNames.ts` for Remote's Next checks, hints). Studio
Remote's typed request still gets only the phone's selected project, so a hidden duplicate answers exactly as a
missing name, and only the selected project's name is reachable.

## Behaviour changes (head vs base, 35,448 generated phrases, 7 routes x 25 name classes x 4 lists)

- No phrase that routed before runs on a different named project. 0 project-to-different-project changes.
- Selected project to listed project: 478, all the/my/our names whose exact name is listed ("What should I fix next in
  my song?" with My Song). This is the documented exception (the old reading was the selected project because the name
  was unreachable).
- Newly reachable (was no route): every route, for listed names with measuring, platform, DAW or session words and for
  quoted names (Master Plan, Mix Tape, Ableton, Spotify Session, The Wall, Version Seven).
- prepare_send_package: 136 phrases that ran on a the/my reading now offer the choice; 81 that routed nowhere offer it.
- Duplicates now ask in every route (was: ran with the spoken spelling).
- Spelling: 12,560 phrases keep their route and project but now return the listed spelling or drop the quotes.
- "What changed in Version Seven?" (listed): the generic "Give a specific command" clarify now routes (84
  project_changes, 42 recent_insights phrases).
- `matchRecentInsightsIntent` (exported) holds the three recent-insight patterns; Swift's "What did Wavi notice in this
  project?" now means the selected project, as in Studio (it named a project "this project" before: a parity bug).

## Tests and results

- `src/lib/knownNamesAllRoutes.test.ts` (new, in `vitest.config.ts`): 41 tests. `electron/remoteReceiver.test.ts`: 2
  new (hidden duplicate, the selected project's name in What changed). Full `timeout 1300 npx vitest run`: 169 files,
  3,409 tests, all pass.
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- Companion `swift test` (Linux package): 189 tests pass (184 before; `KnownNamesAllRoutesTests`, 5 suites of checks).
  The slice 30 perf guard (cold < 5 s) failed once at 6.6 s with every suite in parallel, passed alone (2.2 s) and on
  the rerun; the same calls time the same on base and head binaries (0.45 s and 0.27 s per call), so not a regression.
- Corpus (wavi-agent `eval/intent-corpus.json`): 269 rows (34 new, category `known_names_all_routes`, each route x name
  class, `project` on every row; `"project": null` now means "no project", read by `eval/run.mjs` and the checker).
  Studio vs the rebuilt companion route binary: 0 mismatches, project compared.
- Generated parity probe (both matchers, 35,448 phrases, full question, option and clarify texts): 0 mismatches after
  the documented normalizations: 837 designed differences pinned by the corpus, 78 pre-existing unlisted trailing dots,
  36 pre-existing generic fallbacks vs unknown. The same probe on base: 174 mismatches (Swift's inline routes and
  "this project"), now gone.
- Receipt contract unchanged: `node eval/check-receipt-contract.mjs` matches (106 receipts).
- Real-app e2e: companion, remote and assistant pass (details at the end of this file).

## Limitations

- Unquoted listed names starting with this/that/it/everything stay unreachable by design ("This Song", "It",
  "Everything"); quote them. "V5" as an unquoted name stays a version.
- A the/my name that is not listed exactly ("my song" with only "My Song Remix") keeps the selected project.
- The pre-existing differences remain: Swift adds an unlisted name's trailing dot, Studio's generic "Give a specific
  command" fallback where Swift says unknown. Nothing runs in either.
- find_latest_version is unchanged.
- Perf: the slot pass runs the route matcher once per candidate. Adversarial 2,000 "in in ... x" names with a
  450-character sentence: about 35 ms (base 9 to 20 ms); 5,000 names: 44 ms cold, under 1 ms warm.

## Native acceptance (Mac)

In the composer, with projects "Glass Harbor", "Master Plan", "The Wall" and "My Song": "What changed in Master Plan?"
(Master Plan), `Is “The Wall” ready to send?` (The Wall), "What should I fix next in my song?" (My Song), "Prepare my
song for Maya" (a choice; nothing is written until the preview is confirmed). In the companion the same phrases, plus
"Is GLASS HARBOR ready to send to Maya?" (Glass Harbor).

## Real-app e2e

Fresh mock per run, StudioLiveHarness rebuilt from the companion's slice 31 sources, `npm run build:electron`:
companion 49 phrases passed (adds `What changed in “Glass Harbor”?`, project_changes on Glass Harbor, and "Is GLASS
HARBOR ready to send to Maya?", send_readiness with the listed spelling Glass Harbor), remote ALL PASSED, assistant
passed; all exit 0.

## Audit fixes

The slice 31 audit found two medium and two low issues. All four are fixed the same way in `namedProjectRoute` here and
in the companion's `WaviAgentCommand.swift`.

- **M1, the rest of the reading.** When the route read the selected project, a the/my name replaced it without checking
  what else the route read: "Is the v5 ready to send?" with a listed "The V5" dropped version 5, and "Can I send the mix
  to Maya?" with "The Mix to Maya" dropped the recipient. Now a the/my name is taken only when the name reading's fields
  and context (version, author or recipient, collaborator) equal the old reading's; otherwise the old reading stands.
  "Is the mix ready to send to Maya?" with "The Mix" still reads The Mix with Maya.
- **M2, overlapping lists.** Every listed span was slotted through every route, so names "x", "x x", ... said as one long
  run slowed the companion to 6.5 s at n=40 and 28.8 s at n=80 (debug build). Spans are now tried longest first: the
  spans of one length are slotted together and the first length where any slots is the best, in the sentence's order,
  so ties and fold-equal duplicates still ask exactly as before. And a sentence holding more than 64 listed spans
  (`MAX_LISTED_SPANS` / `maxListedSpans`) keeps the routes' own readings, as without the list; a quoted name still works.
  Companion route binary (debug) after: n=40 about 40 ms, n=80 50 to 75 ms, n=240 about 150 ms (before: n=80 about
  21 s on this machine, n=240 over 100 s). Studio was already fast and stays at 2 to 8 ms at n=235.
- **L1, no reading the words did not have.** The send package offered "Prepare this project for Maya" for words the
  route refused as a subject ("Prepare the label for Maya" with "The Label", "Prepare the stems for Maya"). The selected
  project is now offered only when the route itself read it ("Prepare my song for Maya" keeps the choice); otherwise
  the name asks to be quoted (`QUOTE_PROJECT_NAME_QUESTION` / `quoteProjectNameQuestion`). "Prepare The Wall for Maya"
  with "The Wall" now asks that too (it offered the choice before).
- **L2, all and every.** "Prepare every mix for Maya" with "Every Mix" and "Prepare all mixes for Maya" with "All
  Mixes" ran silently. all/every now lead a name the way the/my do (`DETERMINER_LED` / `isDeterminerLed`): asked on the
  send package, the exact-listed rule on the read routes ("What changed in All Mixes?" still reads All Mixes). "all of
  it" joined the deictic words ("it all", "everything"), so "Is all of it ready to send?" never reads a listed "All Of
  It"; quote it.
- **Info, quoted duplicates.** A quoted name with two fold-equal listed projects still runs with the quoted spelling,
  as slice 30's quoted measuring phrases do; Studio's resolver then finds two projects and does not guess. Left as is.

Behaviour change against the slice 31 head on the 35,448 generated phrases: 81, all "Prepare The Wall / the wall for
Maya" moving from the choice to the quote question (L1). The M1, L2 and M2 cases are not in that set; they are in the new
tests and corpus rows.

Results after the fixes:

- `src/lib/knownNamesAllRoutes.test.ts`: 45 tests (4 new in "audit fixes", one changed for L1). Full `timeout 1300 npx
  vitest run`: 169 files, 3,413 tests, all pass. Both `tsc --noEmit` configs clean.
- Companion `swift test` (Linux package): 192 tests pass (3 new: `aTheOrMyNameKeepsTheRestOfTheReading`,
  `theSendPackageNeverOffersAReadingTheWordsDidNotHave`, `anOverlappingListStaysFast`, the n=240 guard: 0.22 s alone,
  under 1 s with every suite in parallel, bound 5 s). One of five full runs failed slice 30's warm guard
  (`aLongListStaysFast`, 0.40 s against 250 ms with every suite in parallel); it passed alone and in the other four runs.
- Corpus: 280 rows (11 new `known_names_all_routes` rows for M1, L1 and L2; "Prepare The Wall for Maya" now expects
  clarify). Studio vs the rebuilt route binary: 0 mismatches.
- Parity probe, 35,448 phrases: 0 mismatches after the same normalizations (837, 78, 36). Audit fuzz (102,805 cases):
  0 changes from one named project to another after quote and dot normalization; the 18 field changes it found are gone.
- Receipts unchanged (106); `check-receipt-contract.mjs` matches.
- Real-app e2e (fresh mock per run, StudioLiveHarness rebuilt from the fixed companion sources, `npm run
  build:electron`): remote ALL PASSED, assistant passed, companion passed (48 reports; every phrase line matches the
  slice 31 run, which counted 49 reports); all exit 0.

