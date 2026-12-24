# Proactive Samples: continuation report

Branch `feature/proactive-samples`, based on `5b4109f`. Uncommitted, for review.

## What shipped

Sample Scout used to run in two cases only: when the producer asked (`find_samples`), or as a fixed one-line suggestion fetched when the composer's project changed (`agent:sampleSuggestion`, which only speaks when the track names clearly show a missing part). Now Studio also runs the same ranking in the background when it learns something about the project, and offers the result in the composer's hint line:

`2 samples in your library fit Glass Harbor (tempo 92 BPM, observed): Kick Punchy 92 BPM.wav, Shaker Loop 92 BPM.wav. Details?`

Clicking fills `Find samples that fit`, which runs `find_samples` on that project and returns the full receipt with paths and reasons. Nothing is downloaded, generated, moved or written.

### Triggers (real sources only)

Project tempo and key exist in one place: the project manifest (`buildManifestFromDisk`), the same read `find_samples` uses. Indexing stores per-file `bpm` and `key_note`, but not a project tempo or key, and Bounce Insight measures loudness, not tempo. So there are two triggers:

1. **A settled save.** Missing on save already reads the manifest once per settled save. It now has an optional `observe(projectId, manifest)` hook, called after the read settled and was not torn, whatever it found missing. Sample Insight starts a run only when that tempo or key differs from the signature it last sent a hint for. No second parse.
2. **A measured bounce.** Every `bounce_insight` Bounce Insight sends starts a run. The bounce carries no tempo or key, so the manifest is read at run time, with the same 8 MB background cap as Missing on save.

The initial scan does not emit `project_changed` (chokidar `ignoreInitial`), so opening Studio does not start runs on its own.

### Main process

- `electron/sampleScout/sampleInsight.ts` (new).
  - Settle: 3 s per project after the last trigger; a new trigger restarts the wait.
  - One run at a time across projects (a promise queue).
  - Rate limit: at most one run per project per 10 minutes. A trigger inside the window is deferred to its end, not dropped. The deferred run reads the project as it is then.
  - Dedupe: signature `projectId|tempo|normalized key`. A signature that already produced a hint is never sent again this session. A run that found too few fits does not burn the signature, because the sample folder may still be indexing. A later trigger looks again, still rate limited.
  - No tempo and no comparable key: no signature, no run, nothing sent.
  - A fit counts only when a candidate matched the session key or tempo. A role name alone does not count. The match text, provenance and source are copied from `scoutSamples` unchanged. Fewer than 2 fits: nothing is sent.
  - Sends `{ type: 'sample_insight', projectId, trigger: 'tempo_key' | 'bounce', tempo: { bpm, provenance } | null, key: { name, provenance } | null, samples: [{ fileName, role, matches: [{ text, provenance, source }] }], considered, measuredAt }`. File names only, no paths.
  - `reset()` clears timers, signatures and rate limits, and voids a run that is already reading.
- `electron/sampleScout/sampleScout.ts`: `SampleReason` gets an optional `fact: 'key' | 'tempo'` on key and tempo matches. Additive; receipts and existing tests are unchanged.
- `electron/projectIntelligence/missingOnSave.ts`: the optional `observe` hook. An observer that throws never stops the missing-items hint.
- `electron/main.ts`: creates the insight (real timers, `getSampleLibraryFiles`, `agentManifest` behind a size check). Fed by Bounce Insight's `send` and by Missing on save's `observe`. Sends go to `insightLog.record` and `watcher:event`, the same way as the other insights. `sampleInsight.reset()` was added to `clearDesktopSession` and to the account switch in `captureAccountId`.
- `electron/insights/insightLog.ts`: new kind `samples` (session facts, then per sample the file name and its matches). `baseName` cuts anything path-like down to the file name on either separator. Summary headline: `2 samples from your library fit (tempo 92 BPM, observed): Kick Punchy 92 BPM.wav, Shaker Loop 92 BPM.wav`. Evidence: `1:15 PM | samples that fit | tempo 92 BPM, observed | Kick Punchy 92 BPM.wav: tempo 92 matches (inferred: file name); ... | ranked from your indexed library, nothing downloaded, generated or moved`.

### Renderer

- `src/lib/proactiveHints.ts`: new `sample_insight` kind, `FIND_SAMPLES_COMMAND`, `formatSampleFacts`. I used the proactive hint surface, not the old static sample surface: that one is per selected project and is fetched once, so it cannot receive events. Priority 0, below stems 4, bounce 3, version 2 and missing 1. Like `bounce_insight`, it stays out of bursts. It follows a save or a bounce, so it must not hide the bounce hint or restart the settle wait. While fresh (10 min) it is offered on its own, and never while another burst is still settling. It needs a project the composer knows, because `find_samples` needs one. It shows at most 3 names, then "and N more". The tooltip lists every match with its provenance. Id: `samples:<projectId>:<bpm>:<key>`.
- `src/components/AgentComposer.tsx`: `sample_insight` does not refresh the project list. `settleAnsweredHint` needed no change: any `find_samples` phrase settles the hint.

### Contract

No new tool or capability. `docs/ACTIONS_CONTRACT.md`: the `recent_insights` row now lists `sample_insight`. `bridgeSecurity.test.ts` passes.

## Tests

- `electron/sampleScout/sampleInsight.test.ts` (10). Covers: signatures; settle; the event and that it carries no paths and no files of the project itself; unknown tempo and key sends nothing, and a save without them schedules nothing; fewer than 2 fits sends nothing, then sends after the library grows; a save trigger uses the given manifest and dedupes; dedupe across bounces, and per project; the 10-minute limit defers a change and rereads at the end; events that should be ignored; reset of pending and in-flight runs, and forgotten signatures.
- `src/lib/proactiveSampleHint.test.ts` (6). Covers: wording and truncation; Details routes to `find_samples`; malformed, single-fit, factless and unknown-project payloads; priority below bounce and stems, and the hint coming back after a dismissal; no burst, no settle restart, waiting while a burst settles; quiet, expiry and `nextReviewAt`.
- `electron/insights/insightLog.test.ts` (+2): parsing, path stripping, rejects, and the receipt wording.
- `electron/projectIntelligence/missingOnSave.test.ts` (+1): the observer.
- All registered in `vitest.config.ts`.
- `npx tsc --noEmit -p tsconfig.json`: exit 0. `npx tsc --noEmit -p tsconfig.electron.json`: exit 0.
- `timeout 1300 npx vitest run`: 130 files, 2641 tests passed, exit 0.

### Desktop e2e (written, not run here)

- `e2e/lib.cjs`: the fixture library gains `Shaker Loop 92 BPM.wav`, so two library loops are tagged at the fixture set's 92 BPM. Before this, only one was, and the insight would correctly send nothing. With this, `find_samples` in the transcripts lists one more sample. The remote e2e check (which looks for the kick) is unaffected.
- `e2e/assistant.e2e.cjs`: after the bounce hint, it dismisses that hint, waits up to 20 s for `samples in your library fit`, then logs `SAMPLE-HINT` and saves `03b-sample-hint.png`. Skip with `E2E_SKIP_SAMPLES=1`. The final `What did Wavi notice?` should now include the samples line.

## Limitations and risks

- The ranking (`scoutSamples` over up to 20,000 rows) runs synchronously on the main process, at most once per project per 10 minutes. It has not been measured on a large library. If it shows up in profiles, move it to a worker.
- A bounce trigger after a hint was sent still costs one manifest read per 10 minutes before the dedupe answers. That read is the same parse `find_samples` does, capped at 8 MB.
- Dedupe is by tempo and key only. A library that later grows a much better match for an answered signature stays quiet until the tempo or key changes, or until sign out.
- Live 12 Sets usually omit the key, so most Ableton hints will be tempo-only. Formats Wavi cannot read (Logic, FL Studio, Pro Tools) never trigger.
- `proactiveSampleSuggestion` (the old static hint) still finds key matches with a text regex that misses "a fifth away" matches. It could use the new `fact` field instead. Left out of scope.

## Native acceptance (Mac tester)

1. Index an Ableton project whose tempo you know, for example 92 BPM, plus a sample folder outside it with at least two loops named with that tempo, for example `Kick Loop 92 BPM.wav` and `Shaker Loop 92 BPM.wav`.
2. Render a mix into the project's Bounces folder. The bounce hint appears. Dismiss it. Within a few seconds the composer should show `2 samples in your library fit <Project> (tempo 92 BPM, observed): ...`. Hover it: every match shows its provenance.
3. Click it, then run. `find_samples` lists the same samples with full evidence.
4. Render again within 10 minutes. No new sample hint.
5. Change the set's tempo to 140 and save. If the library has two 140 or 70 BPM loops, a new sample hint appears, at most 10 minutes after the previous run.
6. From the phone, ask "What did Wavi notice?". The samples line lists names only, no paths.
7. Sign out and back in. The log is empty, and the same tempo can produce a hint again.
8. With a set that has no readable tempo or key, nothing appears.
