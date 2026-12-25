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
on `canonicalProjectName` already said it mirrors `resolveAgentProject`; now it does. Behaviour change: the companion
no longer finds a project by a name that differs only in accents ("Cafe" for "Café"), matching Studio. Fold-equal
duplicates still never pick one.

Regression tests: Studio `src/lib/knownNamesAllRoutes.test.ts` "the project a name runs on" (2 tests),
`electron/remoteReceiver.test.ts` "reads the selected project quoted with a final sigma as that project"; companion
`KnownNamesAllRoutesTests.theProjectRunIsFoundWithTheMatchersFold`. Each fails without its fix (checked: both Studio
tests fail on the base files; the Swift test failed with `ambiguous` before the change).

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
changed in “Cafe”?" for Cafe (before: "Which project?" for both). The rest is as in slice 31's acceptance step, now
also covered by the real-app runs above.
