# Stem Watch: continuation report

Branch `feature/stem-watch`, based on `feature/remote-mix-integration`. Uncommitted, for review.

## What shipped

When a producer exports stems into an indexed project, Wavi runs Stem Check on that folder in the background and offers the result in the composer's hint line, the way Bounce Insight does for new bounces.

- Fail: `New stems in Glass Harbor: 4 files in Stems, 1 of 8 checks fails: clipping (Drums.wav, 3 runs). Details?`
- Warning only: `New stems in Glass Harbor: 3 files in Stems 2, none of the 8 checks fail, 1 warning: silent stem (Pad.wav, digital silence). Details?`
- Clean: `New stems in Glass Harbor: 3 files in Stems 2, all 8 checks pass. Details?`

Clicking fills `Check the stems in “Stems 2”`, which runs `check_stems` with `folder: "Stems 2"` and returns the full receipt.

### Main process

- `electron/mixCheck/stemInsight.ts` (new).
  - Candidates: `bounce_detected` (Stems, Exports, Bounces) or `dependency_found` (any other stem-named folder, e.g. `Stems 2`) with a projectId, an audio extension, and a parent folder that passes Stem Check's own `isStemFolderName`.
  - Settle: per folder, 4 s after the last event; each new event for that folder restarts the wait.
  - Then lists the folder on disk. Files Stem Check would rule out by name (mix, master, take) are dropped. Fewer than 2 left: nothing runs.
  - Dedupe: sorted names, sizes and mtimes per project and folder; the same contents are never checked twice. A re-export gets a new `key`, so its hint is not covered by an earlier dismissal.
  - Runs `checkStems` with the folder named relative to the project root, and an analyser that always passes `priority: 'background'`. Folders are checked one at a time, so a producer's own check waits at most for one stem measurement.
  - Sends `{ type: 'stem_insight', projectId, folder, folderPath, key, headline, files, checks, fails[], warnings[], unknown, measuredAt }` on `watcher:event`. Not found, ambiguous or fewer than 2 checked stems: nothing is sent.
  - `reset()` on logout and account switch cancels pending waits and drops a check that is already running.
- `electron/main.ts`: creates the insight with real timers, `getProjectById`, `getFilesByProject` and `analyzeMixFileOffThread`, and feeds it from the WatcherManager callback.

### Renderer

- `src/lib/proactiveHints.ts`: new `stem_insight` kind with priority 4 (the reason is in a comment). The stem hint only exists once a check has finished, and a stem export is the hand-off step that usually follows the final bounce. So it ranks above bounce 3, version 2 and missing 1, and the bounce hint returns once the stem hint is dismissed or answered. Unlike `bounce_insight` it is news in its own right: it takes part in bursts, settle (2.5 s) and expiry (10 min) like any other event. Malformed payloads are dropped. Hint id: `stems:<projectId>:<folder>:<key>`.
- `src/lib/agentIntent.ts`: `matchStemCheckIntent` now accepts a quoted folder, `Check the stems in “X”` (straight or curly quotes), and returns `fields.folder`. The quotes keep folder names apart from project names. Existing phrases are unchanged.
- `src/components/AgentComposer.tsx`: `stem_insight` does not trigger a project list refresh. `settleAnsweredHint` needed no change: typing any `check_stems` phrase also settles the stem hint.

## Tests

- `electron/mixCheck/stemInsight.test.ts` (7 tests). Uses fake timers and real fixture WAVs measured by the real analyser. Covers debounce while files arrive, background priority on every stem, the event for failing and clean sets, dedupe and re-export, fewer than 2 stems (mixes counted out), candidate rules, and reset.
- `src/lib/proactiveStemHint.test.ts` (6 tests). Covers wording for fail, warning, unknown and pass; an unknown project; that Details runs `check_stems` with the folder; priority against bounce, version and missing; settle, expiry, quiet and dismissal; and malformed payloads.
- Both registered in `vitest.config.ts`.
- `npx tsc --noEmit -p tsconfig.json`: exit 0. `npx tsc --noEmit -p tsconfig.electron.json`: exit 0.
- `timeout 1300 npx vitest run`: 126 files, 2524 tests passed, exit 0.

## E2E

`e2e/assistant.e2e.cjs`: after the bounce steps it writes `Stems 2/` with Bass, Drums and Pad (Pad is silent). Each is a quarter-second 16-bit mono WAV, about 22 KB, written 300 ms apart. It then waits up to 30 s for `New stems` in the agent section, saves `05-stem-hint.png` and prints `STEM-HINT <text>`. Skip it with `E2E_SKIP_STEMS=1`. Not run here.

Note: the later `Are my stems ready to send?` command now picks `Stems 2` as the newest stem set, so its transcript line will differ from earlier runs.

## Limitations

- Swift (`WaviAgentCommand.swift`) does not mirror the quoted-folder phrase. That was out of scope.
- A folder at the project root that has the same name as a nested folder (`Stems 2` and `Old/Stems 2`) makes Stem Check answer "ambiguous". The insight then says nothing.
- Settling is decided from watcher events only. A DAW that pauses longer than 4 s between stems gets one check per pause. Each partial set is deduped by content, so the final set is still checked.
- Folders outside an indexed project never get a hint, because the watcher sends no projectId for them.

## Native acceptance (Mac)

1. Open Studio with an indexed project (for example Glass Harbor).
2. In the DAW, export 3 or more stems into a new `Stems 2` folder inside the project folder, with one stem clipping.
3. Within about 10 s of the last file, the hint line shows `New stems in <project>: N files in Stems 2, 1 of M checks fails: clipping (...). Details?`
4. Click the hint and submit. The receipt is Stem Check for `Stems 2` only.
5. Restart Studio or re-add the folder so the watcher reports the same files again. No second hint appears. Export again (new mtimes) and a new hint appears.
6. While a stem export is being checked, run `Check the latest mix`. It should not be noticeably delayed.

## Review follow-up

- A folder is remembered as checked only after a hint is sent. Before, it was remembered as soon as it settled, so a folder whose files the watcher had not indexed yet stayed silent for the rest of the session. Covered by "tries a folder again on its next file event when it was not indexed yet", which fails on the old order.
