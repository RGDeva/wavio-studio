# Slice 32: more than one project in the real-app e2e

Studio: `feature/multi-project-e2e` from `feature/known-names-all-routes` (`fcc35ab`). Companion (wavi-agent):
`feature/multi-project-e2e` from `feature/known-names-all-routes` (`0a7a469`). Nothing committed or pushed.

## Why

Slices 30 and 31 made every project name reachable and read quoted and listed names on every scoped route, proven in
unit tests, the shared corpus and a generated parity probe. The real-app runs still indexed one project (plus Quiet
Room and Night Drive, which no phrase named), so nothing showed that the composer, Studio Remote and the companion
harness route a phrase to the project it names when several are indexed.

## What the runs cover now

Every new project is a real folder added through the app's own `addFolders` (`window.waviAPI.folders.addPath`), a copy
of the Glass Harbor set under a new name, exactly like the existing Quiet Room step. The mock gained no fixture data
and no endpoint; the new projects get cloud ids through the `daw-sync` link the mock already models.

Names: "The Wall" (led by "the"), "Master Plan" (holds "master", a measuring word), "The V5" (reads like a version),
"Café" and "Cafe" (two names the matcher keeps apart), and a duplicate: a fourth folder whose set is "the wall". The
app permits two folders with fold-equal names (one `projects` row per folder; `file_path` is the only unique key), so
the duplicate case is exercised, not just documented.

### Desktop composer (`e2e/assistant.e2e.cjs`, last step, `E2E_SKIP_MULTI_PROJECT=1` to skip)

With Glass Harbor picked, each sentence waits for its own receipt (the newest receipt's text is the sentence sent):

| Sentence | Receipt required |
| --- | --- |
| What changed in Master Plan? | `Not found · Master Plan has no published version, ...` |
| Is "The Wall" ready to send? | `Not found · No full mix or master of The Wall is indexed. ...` |
| What should I fix next in the wall? | `Verified · Nothing open in The Wall ...` (exact-listed the/my rule) |
| Prepare the wall for Maya | `Needs detail ·` quote question; no Approve button, no Wavi Outbox in any project |
| Is the v5 ready to send? | Glass Harbor's Mix v5 checklist; never The V5 (audit M1) |
| (after "the wall" is added) What changed in the wall? | `Needs detail · More than one project is named “the wall”. ...`, nothing written |
| Prepare the wall for Maya | the same duplicate question, nothing written |
| Is "The Wall" ready to send? (quoted) | `Needs detail · That project name did not match a unique indexed project. ...`, nothing written |

### Studio Remote (`e2e/remote.e2e.cjs`, before the last revoke)

"The Wall" and "Master Plan" are added and linked. With Glass Harbor selected on the phone: `What changed in "The
Wall"?` is asked about ("names a project other than the one selected on your phone") exactly like a quoted name no
project has (`"Moonlight Parade"`), and "What should I fix next in the wall?", "What changed in Master Plan?" and
"Prepare the wall for Maya" are `not_understood`. With The Wall selected: the fix list runs for The Wall (`next_fixes`,
"Nothing open in The Wall"), "What changed in The Wall?" asks project_changes about The Wall, "What changed in Glass
Harbor?" is asked about, and "Prepare the wall for Maya" asks for quotes. No clarify answer carries a receipt, run or
`understood`, nothing is saved under From your phone, and no Wavi Outbox is written. 12 new assertions.

### Companion harness (`e2e/companion.e2e.cjs`, after the Quiet Room steps)

`--hint Master Plan` makes the harness read the new names from Studio's capabilities (it reads them after each phrase).
Each routed phrase must have the route's tool and project, exactly one `POST /v1/actions` with that tool, and that
action's `projectId` must be the named project's id:

- "What changed in Master Plan?" (project_changes, Master Plan), `Is "The Wall" ready to send?` (send_readiness, The
  Wall), "What should I fix next in the wall?" (next_fixes, The Wall), "What changed in Café?" (Café), "What changed
  in “Cafe”?" (Cafe).
- "Prepare the wall for Maya": clarify with the quote question, no request to Studio, no approval pending, every Wavi
  Outbox unchanged; a following "Confirm send package" is `no_pending_approval` and writes nothing.
- "Is the v5 ready to send?" keeps version 5 and no project. With nothing selected in Studio (seven projects) it is
  `error:ambiguous_project` with no action posted; with Glass Harbor picked in the composer (Studio's selected project
  for the companion too) it runs there.
- After "the wall" is added: "What changed in the wall?", "What should I fix next in The Wall?" and "Prepare the wall
  for Maya" ask the duplicate question and send Studio nothing; the quoted `Is "The Wall" ready to send?` keeps the
  quoted name and posts no action (`error:ambiguous_project`).

## Bug found and fixed: the project a name runs on used a different fold in each app

The matcher (both apps) compares names with the shared fold: NFKC, lowercase, final sigma, edge spaces
(`foldProjectName` / `canonicalProjectName`). The resolvers that then find the project to run on did not:

- Companion `WaviStudioCapabilities.commandProjectId(named:)` compared case- and diacritic-insensitively. With projects
  "Café" and "Cafe" every phrase naming either was `ambiguous_project` (the real-app run reproduced it with the
  harness built before the fix: both Café phrases failed with "Which project? Include its full name ..."), and a quoted
  "Cafe" or "Strasse" ran on "Café" or "Straße", which Studio's composer does not find.
- Studio `resolveAgentProject` (and `sendPackageProject`) used NFKC + lowercase only, so a quoted `“χαοσ”` the matcher
  treats as fold-equal to a listed "ΧΑΟΣ" (it would ask about a duplicate) matched no project.
- Studio Remote's `namesSelectedProject` had the same gap: the selected project ΧΑΟΣ typed as quoted `“χαοσ”` was
  "a project other than the one selected".

All three now use the matcher's fold (Remote inline, because `electron/` does not import `src/lib`). The Swift comment
on `canonicalProjectName` already said it mirrors `resolveAgentProject`; now it does. Fold-equal duplicates still
never pick one. (The audit then added an accent-free fallback when the fold finds nothing; see Audit fixes below.)

Regression tests: Studio `src/lib/knownNamesAllRoutes.test.ts` "the project a name runs on" (2 tests),
`electron/remoteReceiver.test.ts` "reads the selected project quoted with a final sigma as that project"; companion
`KnownNamesAllRoutesTests.theProjectRunIsFoundWithTheMatchersFold`. Checked against the base files: "is found with the
matcher fold, the same rule as the companion" and the Remote final-sigma test fail there; "never picks one of two
fold-equal projects" passes on the base too (a guard, not a regression test). The Swift test failed with `ambiguous`
before the change.

## Results

- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 169 files, 3,416 tests, all pass (3,413 before; 3 new).
- Companion `swift test` (Linux scratch package): 193 tests pass (192 before; 1 new).
- Corpus (280 rows) with the rebuilt route binary: 0 mismatches. No routing changed, so no rows added.
- Receipts unchanged: `npx tsx scripts/agent-receipts.mts` wrote the same 106 receipts (no diff), and
  `node eval/check-receipt-contract.mjs` matches (106 receipts).
- Real-app e2e, fresh mock per run, `npm run build:electron`, StudioLiveHarness rebuilt with the fix: remote `ALL
  PASSED` (66 PASS, 0 FAIL; 54 before), assistant `MULTI-PROJECT-PASSED` and exit 0, companion `COMPANION-PASSED 63
  phrases` (49 before); all exit 0.

## Limitations

- New projects are copies of the Glass Harbor set with no bounces, so the routed receipts for them are honest
  not-found or nothing-open answers. They prove the tool and the project (the action's `projectId`, the project named
  in the receipt), not measurement on a second project.
- The duplicate step adds a fourth project after the others; the quoted duplicate answers differ in wording between the
  composer ("did not match a unique indexed project") and the companion ("Which project? Include its full name ..."),
  both without running anything. The companion's wording is pre-existing and arguably misleading for a duplicate
  (the full name was given); left as is.
- Studio Remote's own `matchProjectByName` (the older name lookup on the remote protocol) still compares lowercase
  only; it is not on the phone's typed-sentence path and is unchanged.
- Remote reads sentences with the selected project's name only, so "What should I fix next in the wall?" with another
  project selected is `not_understood` rather than a question naming The Wall. That is the slice 30 privacy design
  (a hidden name answers like a missing one), now proven in the real app.

## Native acceptance (Mac)

In the companion with projects "Café" and "Cafe" in Studio: "What changed in Café?" must answer for Café and "What
changed in “Cafe”?" for Cafe (before: "Which project?" for both). With only "Café" (no "Cafe"): "What changed in
cafe?", typed and spoken, must answer for Café, in the companion and in Studio's composer. `What changed in “Cafè”?`
with both Café and Cafe must ask which project. The rest is as in slice 31's acceptance step, now
also covered by the real-app runs above.

## Audit fixes

Studio and companion: uncommitted on `feature/multi-project-e2e` (Studio `7cc9ee8`, companion `d112da6`).

### M1: accent-free fallback when the fold finds no project (both apps)

Slice 32 made the companion resolver fold-only, so with a single project "Café" a typed or spoken "What changed in
cafe?" (and send readiness, the fix list, the send package, check mix) became not found, and "strasse" no longer found
"Straße". Studio's composer never found these. Both resolvers now work in the same order, and the first step that finds
any project decides:

1. the matcher's fold (`foldProjectName` / `canonicalProjectName`);
2. the same without one trailing dot;
3. only when the fold finds no project at all: `looseProjectName` (the fold, then NFD with the combining diacritical
   mark blocks removed, U+0300-036F, 1AB0-1AFF, 1DC0-1DFF, 20D0-20FF, FE20-FE2F, then ß as ss, then NFC);
4. the same without one trailing dot.

Exactly one project at the deciding step runs; two or more ask, never pick. So an exact name always wins ("Cafe" with
Café and Cafe listed is Cafe, "Café" is Café), and "cafe" with Café and Cafè listed asks. Only the diacritic blocks
are stripped, not every combining mark, so Devanagari or other vowel signs never merge two words.

- Studio: `looseProjectName`, `resolveAgentProject` and `sendPackageProject` in `src/lib/agentIntent.ts`.
- Companion: `WaviAgentCommand.looseProjectName` and `WaviStudioCapabilities.commandProjectId(named:)`, which
  `WaviStudioBridge.commandProjectId(for:in:)` and `targetProjectId(for:)` share.
- Send package order: the name as said (exact, then loose), and only when that finds no project at all, the name
  without one trailing "mix", "song", "track" or "session" (exact, then loose). Two matches for the name as said stop
  there (Studio asks which project, the companion reports ambiguous). Two at the suffix step are a refusal in both
  apps (Studio asks which project; the companion keeps the said name's not found, as it did before for two exact
  matches). Nothing runs either way.
- Studio Remote `namesSelectedProject` compares the selected project's name with the same loose rule (inline). It only
  checks equality with the one selected project, so the exactly-one condition always holds; fold-equal names are
  loose-equal too.
- The route is unchanged: the matcher still keeps Café and Cafe apart. Only the step that finds the project to run on
  changed.

Behaviour change: a name that differs from exactly one project only in accents (or ss for ß) and from none exactly
now runs on that project in the composer, the companion and on the phone (selected project only). Before slice 32
the companion did this with case- and diacritic-insensitive compare that also merged Café and Cafe; now an exact match
wins and two loose matches ask.

Tests: Studio `src/lib/knownNamesAllRoutes.test.ts` "a name said without its accents" (5 tests; each route is also
checked to carry a project, and a second project is listed, so the one-project fallback cannot pass them by accident)
and the "Strasse" line of "is found with the matcher fold" (now Straße); `electron/remoteReceiver.test.ts` "reads the
selected project said without its accents as that project". Companion
`KnownNamesAllRoutesTests.aNameWithoutItsAccentsFindsTheOneProject` (the same cases, the same `looseProjectName`
strings) and the "Strasse" line of `theProjectRunIsFoundWithTheMatchersFold`. Against the slice 32 head files, 4 of the
new Studio tests fail (the exact-wins and two-loose tests pass there, as exact-only resolution already did that) and
the Remote test fails.

### L5: the companion's follow-up lookup resolves like the command

`WaviStudioBridge.targetProjectId(for:)` (used by `CompanionManager` for "her" and "since V1", and by the harness)
called `commandProjectId(named:)` directly, without the send package suffix fallback that `executeAgentCommand` uses,
so "Prepare Glass Harbor mix for her" was not found there but ran in Studio. It now calls
`WaviStudioBridge.commandProjectId(for:in:)`, the function `executeAgentCommand` uses. Test
`BridgeNamedCommandTests.theFollowUpLookupResolvesASendPackageLikeTheCommand` (fails on the head bridge with not found
"Glass Harbor mix"). `CompanionManager.swift` itself is not compiled on Linux (AppKit); its call is unchanged and now
gets the shared resolution.

### e2e

- L1 `e2e/assistant.e2e.cjs`: `send()` marks every receipt already shown before sending, waits for a new unmarked
  newest receipt whose text is the sentence, and fails the run (`MULTI-PROJECT-WRONG ... no new receipt`) when none
  arrives within 90 s. The second "Prepare the wall for Maya" can no longer pass on the first one's receipt.
- L2: the composer duplicate step's outbox check includes the "Wall Demos Project" folder (the companion's too). The
  companion's quoted duplicate must be exactly `error:ambiguous_project` with zero `/v1/actions`. The fixed 1.5 s wait
  after picking Glass Harbor is replaced by polling Studio's `/v1/capabilities` (the run's bridge token in
  `X-Wavi-Token`) until `host.selectedProjectId` is Glass Harbor, failing after 15 s. The comment now says seven
  projects are indexed.
- L4: `E2E_SKIP_MULTI_PROJECT` skips only when it is `1`.
- I5: the companion's Café checks normalize to NFC before matching (receipt text, route project, listed names).
- New phrases: composer `What changed in “Máster Plan”?` (Master Plan through the fallback: not found, no published
  version); companion the same (posted for Master Plan) and `What changed in “Cafè”?` (loosely both Café and Cafe:
  `error:ambiguous_project`, no action, no outbox change).

### Results (audit fixes)

- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 169 files, 3,422 tests, all pass (3,416 before; 6 new).
- Companion `swift test` (Linux scratch package): 195 tests pass (193 before; 2 new). `aLongListStaysFast` passed in
  the full run.
- Corpus (280 rows) with the route binary rebuilt from these files: 0 mismatches. Parity probe (35,448 phrases): 0
  mismatches after the documented normalizations (837 designed differences pinned by the corpus, 78 pre-existing
  unlisted trailing dot, 36 pre-existing generic fallback vs unknown), as before. The route did not change.
- Receipts unchanged: `npx tsx scripts/agent-receipts.mts` wrote the same 106 receipts (no diff), and
  `node eval/check-receipt-contract.mjs` matches (106 receipts).
- Real-app e2e, fresh mock per run, `npm run build:electron`, StudioLiveHarness rebuilt with the fixes: remote `ALL
  PASSED` (66 PASS, 0 FAIL), assistant `MULTI-PROJECT-PASSED` and exit 0, companion `COMPANION-PASSED 65 phrases` (63
  before); all exit 0. The first companion run failed only on the new selected-project poll (it sent the token as
  `Authorization: Bearer`, which the bridge answers 401); with `X-Wavi-Token` it passed.

Left as is: the companion's wording for a quoted duplicate or two loose matches ("Which project? Include its full
name ...") is the pre-existing ambiguous-project notice; nothing runs.

