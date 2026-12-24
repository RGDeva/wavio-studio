# Bounce delta hint: continuation report

Branch `feature/bounce-delta-hint`, from `295fdae`. Uncommitted, for review.

## What shipped

When a new bounce lands, the proactive bounce hint now also says how it measures against the earlier bounce of the same mix, so a producer iterating on a mix sees the change at once. Facts only, never "better" or "worse".

- First bounce of a mix (unchanged): `New bounce in Glass Harbor: Glass Harbor Mix v2.wav, -4.7 LUFS, true peak -0.6 dBTP (over -1 dBTP), 1200 clipped runs. Details?`
- Next bounce (new, exact text from `electron/mixCheck/bounceDelta.test.ts`): `New bounce in Glass Harbor: Glass Harbor Mix v3.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP), 8800 clipped runs. Versus v2: +1.8 LU louder, true peak +0.6 dB. Details?`
- Below Mix Version Compare's thresholds (0.5 LU, 0.5 dB) the parts read `about the same loudness` and `true peak about the same`.
- With a comparison, "Details?" fills `Compare “Glass Harbor Mix v3.wav” with “Glass Harbor Mix v2.wav”`, which runs `compare_mix_versions` with `to` and `from` set to those two renders. Without one it still fills `Check the latest mix`.

### One comparison, not two

The wording comes from `electron/mixCheck/mixVersions.ts`, the module behind `compare_mix_versions`:

- `versionDeltas` (already pure and exported) computes newer minus older.
- New `versusSummary(d)` turns its loudness and true peak deltas into the short form, with the receipt's own `LOUDNESS_SAME_LU`, `TRUE_PEAK_SAME_DB`, rounding (`signed`) and unit names. It returns null when either delta is unavailable.
- New `versionLabels(toFileName, fromFileName)` gives the labels the receipt prints ("v3", "v2", or both file names when those would read the same). `compareMixVersions` now calls the same private `pairLabels` it is built on; the logic is unchanged.
- `compare_mix_versions`' receipt is byte-identical: `bounceDelta.test.ts` compares the tool's full output (picked pair and named pair) against `electron/mixCheck/__tests__/compareMixVersionsReceipt.json`, recorded from `295fdae` before any edit.

### Which earlier bounce

In `electron/mixCheck/bounceInsight.ts`, after a bounce is measured:

1. The most recent bounce of the same project and the same normalized title (`normalizeMixTitle`, the grouping `compare_mix_versions` uses) that Bounce Insight measured this run, other than this file's own path.
2. Else, with the new optional `projectFiles` dep, the render `pickVersionPair(files, '', { to: thisFile })` returns as `from`: exactly the version `compare_mix_versions` would pick before this one. A bounce the indexer has not stored yet is added to the list for the pick, with its watcher role and the current time.
3. Else nothing: the event and the hint are exactly as before.

Measurements are kept by path for the run, each with the checksum of the content it came from (verified result, or null when it could not be measured). Before an earlier bounce's measurement is reused, `deps.checksum` is read again: the watcher sends no event when a tracked bounce is overwritten in place, so a changed checksum means it is measured again. A file measured for the comparison goes through `deps.analyze` with `priority: 'background'` and `maxDurationSeconds: 1800` (the shared pool, one job at a time on the existing chain). A failure is retried when the content changes or after the next bounce event for that path; an unchanged file that failed is not retried in between. An earlier file that cannot be hashed now gives no comparison. A comparison that fails or throws never costs the bounce its own numbers. `reset()` clears both maps; a reset during either measurement sends nothing.

Same title, not only same project: a project with two songs would otherwise compare one song with the other, and `compare_mix_versions` would then say the two are not versions of the same title.

### Event and renderer

- `bounce_insight` gains optional `versus: { fileName, label, summary }`. File names only; the earlier file's path is never sent.
- `src/lib/proactiveHints.ts`: `parseVersus` keeps it only when all three are non-empty strings and cuts the file name to its last part. The hint adds `Versus <label>: <summary>.` before `Details?`. The hint id is unchanged, so one dismissal still covers the plain, measured and compared wording. The command is `compareBouncesCommand(newer, older)` only when it routes to exactly compare_mix_versions with those same two names (`routesExactly`) and neither name holds a quote character; otherwise `Check the latest mix`. The reason adds `Compared this bounce against <file>, the way Mix Version Compare reports it.` (the earlier pick can carry a higher version number, so it does not say newer against older).
- `electron/main.ts`: passes `projectFiles: getFilesByProject`, the same source as `compare_mix_versions`.

### Intent matcher

New phrase in `matchMixVersionsIntent` (`src/lib/agentIntent.ts`): `Compare “<a>” with|to|against “<b>”`, both sides quoted WAV or AIFF file names, routes to `compare_mix_versions` with `to: a, from: b`. Straight or curly quotes. Requiring both quoted render file names keeps it from ever reading a reference ("Compare my mix to “Midnight City”" is unchanged). No existing phrase could carry two arbitrary file names (`NAMED_VERSION` allows three words before a version marker).

The Swift companion's corpus at `wavi-agent/eval/intent-corpus.json` needs a matching row, not added here (other repo): `Compare “Glass Harbor Mix v3.wav” with “Glass Harbor Mix v2.wav”` → `compare_mix_versions`, `{ "to": "Glass Harbor Mix v3.wav", "from": "Glass Harbor Mix v2.wav" }`.

### Insight log

`electron/insights/insightLog.ts`: a bounce entry keeps `versus` (file name and label cut to their last part). `recent_insights` says it in both places:

- Summary: `new bounce Glass Harbor Mix v3.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs; versus v2: +1.8 LU louder, true peak +0.6 dB)`
- Evidence: `11:42 AM | new bounce | Glass Harbor Mix v3.wav | -2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs | versus v2: +1.8 LU louder, true peak +0.6 dB (Glass Harbor Mix v2.wav; measurements, not a judgement)`

`docs/ACTIONS_CONTRACT.md` `recent_insights` row mentions it. No tool, capability or permission changed.

## Tests

- `electron/mixCheck/bounceDelta.test.ts` (new, added to `vitest.config.ts`), 13 tests (10 at first, 3 added after the audit for in-place overwrites and failed-measurement retries): wording and thresholds, labels, first bounce sends no `versus`, second bounce reuses the in-run measurement (each file analysed once), fallback measures the picked previous once at background priority, a failed earlier file is not measured again, other title or silent earlier render gives no comparison, reset mid-measurement sends nothing, `compare_mix_versions` receipt byte-identical, and the full chain: event to hint text to Details command to the same receipt as naming both versions.
- `src/lib/proactiveHints.test.ts`: +2 (hint text and command; fallbacks and malformed `versus`).
- `src/lib/agentIntent.test.ts`: +1 (quoted pair routing and its limits).
- `electron/insights/insightLog.test.ts`: +1, and the executor test now carries a comparison.
- `electron/mixCheck/bounceInsight.test.ts`: `insightCandidate` now also returns the watcher `role`.

## e2e

`e2e/assistant.e2e.cjs` drops `Glass Harbor Mix v2.wav` then `v3` while Studio runs. v2 is measured first, so the v3 hint should read `... Versus v2: ... Details?`. `dropBounces` waits on `/Mix v3\.wav, .*LUFS/`, which still matches, and the sample-hint loop only dismisses hints, so no e2e change was needed. Not run here.

## Limitations

- Two indexed renders with the same file name in different folders make the Details phrase ambiguous; `compare_mix_versions` then asks which one (no wrong comparison).
- The in-run previous is the most recently measured bounce, so re-bouncing v2 after v3 reads "Versus v3"; Details then compares those two as named.
- Reuse costs one checksum read of the earlier file per bounce (a full hash of that file).
- The fallback measurement delays that one hint by one background measurement.

## Native acceptance (Mac)

1. Open a project in Studio. Bounce `<Song> Mix v2.wav` into its Bounces folder: hint shows numbers, no "Versus".
2. Bounce `<Song> Mix v3.wav` louder: hint ends `Versus v2: +x.x LU louder, true peak ±x.x dB. Details?`.
3. Click Details: the receipt is `compare_mix_versions` for v3 against v2, as named.
4. Restart Studio, bounce v4: hint says `Versus v3` (picked from the index, measured once in the background).
5. Ask "What did Wavi notice?": the bounce line carries the `versus` text, no paths.
6. Sign out during a bounce: no hint arrives for it.

## Real-app checks (after merging the slice 11 audit fixes)
- tsc is clean on both configs. Full suite: 136 files, 2744 tests pass.
- Phone e2e: ALL PASSED. 0 of 26 receipts leak a path.
- Desktop e2e: 28 commands (23 verified, 2 need detail, 3 approvals). The bounce hint reads: "New bounce in Glass Harbor: Glass Harbor Mix v3.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP), 8800 clipped runs. Versus v2: +11.2 LU louder, true peak +10.5 dB. Details?"
- In the same run, compare_mix_versions answered "v3 is 11.2 LU louder than v2" (from -14.1 to -2.9 LUFS), which matches the hint.
- The companion routes the Details phrase the same way as Studio (wavi-agent #23).
