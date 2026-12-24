# Bounce Insight: continuation report

Branch `feature/bounce-insight`, based on `feature/tracking-integration`. Uncommitted, for review.

## What shipped

The composer's bounce hint now carries the headline measurement before the producer asks:

- Before: `New bounce in Glass Harbor: Mix v3.wav. Check it?`
- After: `New bounce in Glass Harbor: Mix v3.wav, -9.8 LUFS, true peak +0.4 dBTP (over -1 dBTP), 312 clipped runs. Details?`
- Clean render: `New bounce in Glass Harbor: Mix v3.wav, -14.2 LUFS, true peak -1.1 dBTP, no clipping. Details?`

The action is unchanged: clicking fills `Check the latest mix`, which runs the full Mix Check receipt.

### Main process

- `electron/mixCheck/bounceInsight.ts` (new). Takes every watcher event. Only a `bounce_detected` event for a known project, with a WAV or AIFF file that passes Mix Check's own `renderReason` (named mix, master, bounce and so on, or classified mix or master; never stems or references), starts a pass.
  - Settle: size reads 1.5 s apart until two agree (and are non-zero). A file still growing after 30 s, vanished or empty is skipped.
  - Dedupe: one pass per path at a time; after settling, the SHA-256 and any recorded version id for that content are remembered, and a repeat is ignored. No checksum, no pass.
  - Measures with `analyzeMixFileOffThread` and `maxDurationSeconds: 1800`, so over 30 minutes is refused by the analyser from the header. Unsupported, unavailable, or silent (null loudness or true peak) results send nothing.
  - Passes run one at a time. The shared pool is FIFO with one worker, so a background pass can make a producer's own `check_mix` wait for at most one measurement. The pool has no priority lanes; adding one was out of scope.
  - Sends `{ type: 'bounce_insight', projectId, versionId?, filePath, fileName, integratedLufs, truePeakDbtp, clipRuns, measuredAt }` on `watcher:event`. `filePath` is added beyond the brief's shape so the renderer matches the exact file; the renderer already receives this path in `bounce_detected`.
  - `reset()` on logout and account switch: a pass started for the old session never sends.
- `electron/main.ts`: creates the insight with the real clock, `fs.promises.stat`, `fileChecksum`, `getBounceRevisionId` and the off-thread analyser; feeds it from the WatcherManager callback.
- `version_created` sends now carry `versionId` wherever one is in scope:
  - `doPublishVersion`: `result.versionId` (the cloud version id returned by publish; only when it is a string).
  - `createLocalProjectLink`: the `versionId` just published (also a cloud id).
  - `bounces:resolve`, when the revision already exists: the existing row's id via the new `getBounceRevisionId`.
  - `bounces:resolve`, new revision: already sent the local id.
  The renderer uses the id only as a dismissal key, so cloud and local ids never get compared with each other.
- `electron/db.ts`: `getBounceRevisionId(projectId, filePath, checksum)`; `hasBounceRevision` now delegates to it.
- Preload: unchanged. `watcher:event` was already allowed; no new IPC channel.

### Renderer

- `src/lib/proactiveHints.ts`:
  - `recordEvent` parses `bounce_insight`. It drops the event unless it has finite numbers, a clip count of 0 or more, a file name and a project.
  - Insights are left out of burst and settle timing, so an insight 10 s after the bounce neither hides the hint nor restarts the wait.
  - The bounce candidate looks up the newest insight for the same project and the same file path (file name when no path), or the same versionId. The insight must have arrived after the bounce event, so a measurement of an earlier render at the same path never labels a newer one.
  - The hint id is the same with or without the measurement, so an answered or dismissed hint stays silent when a late insight arrives. Expiry and debounce are unchanged.
  - `formatBounceMeasurement` (pure, exported):
    - one decimal everywhere;
    - `+` on a positive true peak;
    - `(over -1 dBTP)` when the shown true peak is above -1 (so -0.96 shows as `-1.0 dBTP` with no note);
    - `no clipping` at 0, `1 clipped run`, `N clipped runs`.
- `src/components/AgentSuggestionLine.tsx`:
  - Added `min-w-0` so the existing `truncate` actually cuts inside the flex row. The longer text cannot wrap or push the dismiss button.
  - On hover or focus, if the text is cut, the title shows the full text above the existing reason.
- `src/components/AgentComposer.tsx`: no longer refreshes the project list for `bounce_insight` events. No other composer logic changed. `settleAnsweredHint` and the quiet rules work as before because the hint id is unchanged.

Note: the brief's first example omits the ceiling note, but its own rule ("above -1 dBTP gets (over -1 dBTP)") applies to +0.4, so the shipped text includes it.

## Tests and results

- `npx vitest run src/lib/proactiveHints.test.ts`: 21 passed. New cases cover:
  - upgrade;
  - late arrival past the burst gap;
  - answered or dismissed, then a late insight;
  - pending, then expiry;
  - mismatch by file, by project and by an earlier render of the same path;
  - malformed insights;
  - unknown project;
  - formatter cases.
- `npx vitest run electron/mixCheck/bounceInsight.test.ts` (new, registered in vitest.config.ts): 9 passed. Covers:
  - settle polling;
  - a render still growing at the cap, vanished or empty;
  - dedupe by path, checksum and versionId;
  - reset races;
  - analysis failure, unsupported, silence, no checksum;
  - candidate rules.
- `npx vitest run src/components/AgentSuggestionLine.test.tsx`: 2 passed.
- Also green: `electron/mixCheck/mixCheck.test.ts`, `electron/mixCheck/analysisPool.test.ts`, `electron/bridgeSecurity.test.ts`, `electron/stagingSmoke.test.ts`, `electron/projectLinkHardening.test.ts`, `electron/launchSecurity.test.ts`.
- `npx tsc --noEmit -p tsconfig.json` and `npx tsc --noEmit -p tsconfig.electron.json`: clean.
- Full `npx vitest run`: 1968 passed, 1 failed (native-sqlite guard), and 15 files fail to load (better-sqlite3 in this Linux container). These are the known unrelated failures.

## Contract changes

- New watcher event type `bounce_insight` on the existing `watcher:event` channel (renderer only, no agent tool).
- `version_created` may now include `versionId`.
- No change to agent tools, `ACTIONS_CONTRACT.md`, the preload or the analysis maths.

## Limitations

- The overflow tooltip is not unit tested (no DOM test environment). Only the SSR markup is covered.
- There is no AgentComposer test file; composer behaviour comes from the pure `proactiveHints` logic, which is tested.
- The insight only follows `bounce_detected` (export folders). A render saved outside an export folder gets no hint today, so no insight either.
- The analyser reads the file once to hash it and once to measure it. That is fine for song-length WAVs.
- The insight is sent even if the window shows a different project. The renderer only uses it if a matching bounce hint is waiting.

## Native acceptance (Mac tester)

1. Open Studio with an indexed project (for example Glass Harbor) with a `Bounces` folder.
2. In the DAW, bounce `Mix v3.wav` (WAV, a few minutes long) into `Bounces`.
3. About 2.5 s after the write ends, the composer should show `New bounce in Glass Harbor: Mix v3.wav. Check it?`.
4. Within a few seconds that line should change in place to the measured wording, with no layout jump.
5. Click it. The input should fill with `Check the latest mix`. Submit, and the receipt's LUFS, true peak and clip runs should match the hint to one decimal.
6. Bounce again with a lower limiter ceiling. The new file's hint should carry new numbers.
7. Re-save the identical file under the same name: no second insight.
8. Dismiss a hint while its file is still rendering: no hint should come back when the measurement lands.
9. Bounce an MP3, or a file over 30 minutes: only the plain hint appears, and nothing changes later.
10. Bounce a stem (`Kick stem.wav`): no hint and no insight.
11. Watch `main.log`: an unmeasurable file logs one `[bounce-insight] not measured:` line, and nothing else is noisy.
