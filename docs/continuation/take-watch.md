# Take Watch: continuation report

Branch `feature/take-watch`, based on `40ce9e8`. Uncommitted, for review.

## What shipped

While a producer is tracking, Wavi measures each new take in the background once it stops growing. It speaks up in the composer only when Take Review would flag the take. Clean takes send nothing, so a good session stays quiet.

- One take: `New Lead Vox take in Glass Harbor: Clipped: Lead Vox take 5. Details?`
- Several: `2 new Lead Vox takes in Glass Harbor: Clipped: Lead Vox take 5; Too quiet: Lead Vox take 6; Inconsistent level: Lead Vox take 6. Details?`

Clicking fills `Review the lead vox takes from the last session`, which runs `review_takes` with `source: "lead vox"` and `since: "last session"`. If the source name has punctuation or more than three words, the take phrase cannot carry it, so the hint falls back to `Review the takes from the last session`.

### Main process

- `electron/takeReview/takeInsight.ts` (new). It is modelled on Stem Insight.
  - Candidates: a `dependency_found` or `bounce_detected` event for an audio file, with a projectId. Settling is tracked per folder.
  - Settle: the first look comes 4 s after the last event for the folder, and each new event restarts the wait. A file is measured only once its size is the same at two looks 4 s apart. While any new file is still growing, the look repeats every 4 s, for up to about an hour. After that, the next file event starts it again.
  - New means modified since this pass started: Studio start, or the last sign out or account switch, with 1 s of grace for whole-second mtimes. Without this rule, the watcher's start-up scan, which reports every file on disk, would turn old takes into hints.
  - Selection reuses Take Review's own code. Each settled file's indexed row goes through `asTake`, and only WAV or AIFF is measured (Take Review's `MEASURABLE`). If a file has no index row yet, the folder is looked at again, up to 5 times.
  - Measurement uses `analyze(filePath, { priority: 'background' })` on the shared off-thread pool. It runs one folder at a time and one file at a time.
  - Flags come from Take Review's `takeFlags` and `flagInconsistentLevels`. Only Clipped, Too quiet, Very short and Inconsistent level are reported, with Take Review's labels (`FLAG_LABEL`) and its take names (`takeName`). Inconsistent level groups this run's measured takes of the same project and source, last 40, and needs 3 takes, like Take Review.
  - Dedupe: a file is keyed by path, size and mtime. It is never measured twice and never reported twice. A take recorded over the same name gets a new key, so it counts as a new take.
  - Rate: at most one hint per project and source per 60 s. Problems found inside that window are held and sent together as one hint when the window ends.
  - Event: `{ type: 'take_insight', projectId, source, key, takes: [{ name, problems[] }], measuredAt }`. It carries no paths.
  - `reset()` cancels settle waits and held hints, drops a measurement already running, forgets dedupe, history and rate state, and moves the "new" floor to now.
- `electron/takeReview/takeReview.ts`: exports `FLAG_ORDER`, `FLAG_LABEL`, `MEASURABLE` and `takeName`. This is not a behaviour change.
- `electron/mixCheck/stemInsight.ts`: exports `readFolder` for reuse. This is not a behaviour change.
- `electron/main.ts`: creates `takeInsight` with real timers, `getFilesByProject` and `analyzeMixFileOffThread`. It is fed from the WatcherManager callback, records to the insight log and is sent on `watcher:event`. It is reset in `clearDesktopSession` and on account switch, next to the other insights.
- `electron/insights/insightLog.ts`: adds a new `takes` kind holding the source, take names (last path part only) and problem labels. Only the four Take Review labels are accepted. Recent Insights line: `new Lead Vox take to check (Clipped: Lead Vox take 5)`. Evidence line: `new takes | Lead Vox | Clipped: ... | measured as Take Review measures; Wavi measures level, clipping and noise, not performance`.

### Renderer

- `src/lib/proactiveHints.ts`: adds the `take_insight` kind.
  - Priority: a clipped take is 5, the highest. Other take problems are 3.5, between stems (4) and bounce (3). The reason is in a comment: a clip mid-session can still be fixed by punching in with the gain down, and the next takes at the same gain will clip too.
  - Like sample insights, it sits outside bursts. The next take's file events cannot push it out, but it still waits while a burst settles. It expires after 10 min.
  - A project the composer does not know gets no hint, because `review_takes` needs a project.
  - Malformed payloads and unknown labels are dropped.
  - Hint id: `takes:<projectId>:<source>:<key>`.
- `src/components/AgentComposer.tsx`: `take_insight` no longer triggers a refresh of the project list.

### Contract

- `docs/ACTIONS_CONTRACT.md`: the `recent_insights` row now mentions Take Insight. No new agent tool was added.

## Tests

- `electron/takeReview/takeInsight.test.ts`: 10 tests, using fake timers and real WAVs measured by the real analyser. They cover:
  - a growing file sends nothing until its size holds
  - clean takes send nothing
  - a clipped take is sent once, with no path
  - too quiet, very short and inconsistent level are reported, and noisy is not
  - dedupe, plus an overwritten take counting as new
  - the per-source rate limit with a combined held hint
  - reset or account switch mid-measurement, mid-settle and while a hint is held
  - a not-yet-indexed file is retried
  - old takes and non-takes are skipped
  - candidate rules
- `electron/insights/insightLog.test.ts`: 2 new tests (12 total).
- `src/lib/proactiveTakeHint.test.ts`: 6 tests (new). They cover wording, Details routing, priority, burst behaviour, expiry and dismissal, and malformed payloads.
- Both new files are registered in `vitest.config.ts`.
- `npx tsc --noEmit -p tsconfig.json`: exit 0. `npx tsc --noEmit -p tsconfig.electron.json`: exit 0.
- Targeted run, including bridgeSecurity, agentCommands, agentIntent and sessionReport: 12 files, 413 tests passed.
- `timeout 1300 npx vitest run`: 134 files, 2714 tests passed.

## E2E

`e2e/assistant.e2e.cjs`: after the stem step, the script writes `Recordings/Lead Vox take 5.wav` (4 s, drive 1.2) in 4 chunks, 1 s apart. It waits up to 45 s for `Clipped: Lead Vox take 5`, saves `06-take-hint.png` and prints `TAKE-HINT <text>`. If the hint never appears it prints `TAKE-HINT-MISSING`. Set `E2E_SKIP_TAKES=1` to skip the step. It has not been run here.

The fixture takes 1 to 4 are written before launch, so they are older than the floor and raise no hint. Later transcript lines will now include take 5: `Which vocal takes clipped?`, `Review the vocal takes` and `What did Wavi notice?`. The take hint also stays in the hint line for those commands.

## Limitations

- Inconsistent level compares only against takes Take Insight measured this run. Older takes of the source are not measured just to build a group, so early in a session this flag cannot fire yet. `review_takes` still compares across the whole session.
- Each folder settle reads `getFilesByProject` for the project once, like Stem Insight.
- The watcher already holds audio events until writes pause (awaitWriteFinish 3 s plus its own 1.5 s check). The size check here is a second guard. It matters for DAWs that pause writing for longer than that mid-take.
- A take that lands in a folder added after Studio started counts as new if it was modified after the start.
- Swift does not mirror any of this. The Details phrase already routes on the desktop.

## Native acceptance (Mac)

1. Open Studio with an indexed project and a `Recordings` (or `Audio Files`) folder.
2. Record a clean take in the DAW. No hint should appear.
3. Record a take with the input gain so hot that it clips. About 10 s after you stop recording, the hint line should show `New <source> take in <project>: Clipped: <take name>. Details?`. Nothing should appear while the take is still recording.
4. Click the hint and submit. The `review_takes` receipt for that source's last session should list the same take under Clipped.
5. Record two more clipped takes within a minute. You should get one combined hint at the one-minute mark, not two.
6. Sign out or switch account while a take is being measured. No hint should appear for it, and `What did Wavi notice?` should be empty after signing back in.
7. While a take is being measured, run `Check the latest mix`. It should not be noticeably delayed.

## Integration review fix: takes already in an added folder stay quiet

The first real-app run showed takes 1 to 4 as a new-take hint ahead of the bounce hint. The fixture writes those takes just before Studio launches, and the cutoff was only "since Studio started" with a 1 s grace. The same thing would happen to a producer who adds a folder of takes recorded minutes ago. Each take folder now has its own cutoff, the moment Studio first saw it: takes already there when the folder is added go to review_takes, and takes recorded into it afterwards are flagged. A new test fails without the change and passes with it.

Real-app desktop e2e after the fix: exit 0, 28 commands (23 verified, 2 need detail, 3 approvals). The hints read:
- Bounce: "New bounce in Glass Harbor: Glass Harbor Mix v3.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP), 8800 clipped runs."
- Take: "New Lead Vox take in Glass Harbor: Clipped: Lead Vox take 5."
- "What did Wavi notice?" listed 6 things, the new take first.
