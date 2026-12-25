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
     **Needs detail**. Nothing runs.
   - A listed name that is itself a target after "for/on", where the same words also route as the target ("Check the
     mix for Spotify" with a project named Spotify, "Check my mix for the label" with a project The Label): a
     `chooseMeaning` with two options, "The project “Spotify”" (`Check the mix for “Spotify”`) and "Spotify in the
     selected project" (`Check the mix for Spotify in this project`). Each option's command routes one way only.
   - A listed target-word name with no other reading is the project ("Check my mix for Radio", "for Now").

Who passes the list:

- `AgentComposer.tsx`: its own `projects` for the typed command, the hint route checks and the answered-hint check.
- `src/lib/knownProjectNames.ts` (new): the composer stores the names whenever it reloads projects (cleared on account
  switch). The window's answers to main read it: `remoteIntent.ts` (Studio Remote's typed requests, and every Next
  command main checks through `remoteIntentBridge.ts`: send_readiness, project_changes, note_followup, next_fixes,
  current_hint), `companionHint.ts` and `proactiveHints.ts`. So a Next command such as "Check the latest mix in Master
  Plan" is now offered instead of dropped.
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
- The choice is offered only for a listed name that is itself a target word after "for/on" where those words also route
  as the target. "Check my mix for now" with a project named Now runs on Now (the time reading routed nowhere before).
- Quotes help only the measuring phrases; the other routes above treat quote characters as before.
- Composer and companion compare names NFKC and case-insensitive. The companion's resolver is also diacritic-insensitive
  (pre-existing), so "Café Noir" and "Cafe Noir" are two names to the matcher but ambiguous to the companion's resolver.

## Native acceptance (Mac)

wavi-agent `docs/glass-harbor-acceptance.md` step 18: a second project named Master Plan, quoted names, a project
renamed Spotify (the two-way choice), duplicate names, and the cold-start fallback. In Studio's composer: with projects
"Glass Harbor" and "Master Plan", type "Check my mix in Master Plan" (runs on Master Plan), `Check the mix in
“Glass Harbor”` (Glass Harbor), and with two projects "Mix Tape" and "MIX TAPE", "Check my mix in Mix Tape" (Needs
detail, nothing runs).
