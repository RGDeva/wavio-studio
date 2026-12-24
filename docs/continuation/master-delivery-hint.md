# Master delivery hint: continuation report

Branch `feature/master-delivery-hint`, from `0d486b8`. Uncommitted, for review.

## What shipped

When a new master lands, Studio runs Delivery Check's own checks on it in the background, against the preset `check_delivery` uses when none is named (distribution). The bounce hint says so only when the master fails a check. A passing master, a mix, a stem or a take adds nothing.

- Failing master (exact text from `electron/mixCheck/masterDelivery.test.ts`, a real mono 16-bit WAV driven into clipping, measured by the real analyser): `New bounce in Glass Harbor: Glass Harbor Master.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP). Delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (2640 runs) and 1 more. Details?`
- One failure: `... Delivery (distribution): 1 of 9 checks fails: 22.1 kHz (needs 44.1 kHz or higher). Details?` (the receipt headline's own grammar).
- With a comparison too: `... Versus Glass Harbor Mix v3.wav: about the same loudness, true peak about the same. Delivery (distribution): 2 of 9 checks fail: mono (stereo expected) and clipping (2640 runs). Details?`
- Details fills `Check “Glass Harbor Master.wav” for distribution`, which runs `check_delivery` with `file` and `preset: distribution`. Its receipt is identical to asking for that file by name.

### Which bounces

Only a `bounce_detected` event whose watcher role is `master` (electron/watcher.ts: the classifier's master words such as master, mastered, final, release, or a Masters folder). Bounce Insight already filters to WAV and AIFF renders of a known project; the delivery step adds `candidate.role === 'master'` on top. A mix or premaster is not meant to meet a delivery spec yet, so a failure there would be noise. The classifier also calls names like `Song Pre-Master.wav` or `Song Mix for mastering.wav` masters, so `isPremasterName` (next to the master check in bounceInsight.ts) excludes names that say premaster, pre-master, pre master, pre_master, unmastered, not mastered, for/to/before (be) mastered or mastering, and mastering mix/version/bounce/copy/file. `Song Master.wav`, `Song Remastered.wav` and `Song Mastered.wav` still get the line.

### One measurement, check_delivery's own logic

- `electron/mixCheck/delivery.ts`: `runDeliveryChecks` and every check were already pure. New `deliveryFailures(analysis, preset = resolvePreset(undefined))` runs them and keeps only `fail` checks as `{ preset: <receipt name>, checks: <count>, fails: <check.short in receipt order> }`, or null. Warnings and unknowns are left out (16-bit is a warning for distribution, so a 16-bit master alone sends nothing).
- `checkDelivery` is untouched. `electron/mixCheck/__tests__/checkDeliveryReceipt.json` was recorded from `0d486b8` (before any edit to `delivery.ts`) for eight calls: default preset, `distribution`, `label`, `mastering_handoff`, a low sample rate, a clean master, an unindexed name and an unknown preset. The test compares the tool's full output byte for byte.
- `electron/mixCheck/bounceInsight.ts`: after the master is measured (the one `deps.analyze` call it already made), `deliveryFailures(result)` runs synchronously before `send`, so no second analysis and no extra await. The `bounce_insight` event gains optional `delivery`. A reset during the measurement sends nothing (the existing generation check), and the test proves the delivery step is not even reached.
- The background analysis differs from `check_delivery`'s only in priority and the 30 minute cap, so the numbers are the same for any master Bounce Insight measures. A silent master (no loudness) still sends nothing, as before.

### Hint length

The hint keeps every part (numbers, comparison, delivery) because each is a separate fact, but the delivery part names at most two failures and counts the rest ("and 1 more"). A distribution master can fail at most 7 of its 9 checks (format and tail never fail) and each fragment is short, so the line stays bounded. The hint's `reason` (its tooltip) lists every failure. The failures shown can overlap the true peak number; that is kept on purpose, since the delivery part states the verdict against a threshold and the numbers do not. The clip count is different: Mix Check counts runs of 2 or more full-scale samples and Delivery Check runs of 3 or more, so with a delivery part the measured clause leaves its clip count out and only Delivery Check's count appears (as `clipping (N runs)` when it fails). A hint without a delivery part keeps `N clipped runs` as before. The true peak still reads `0.0 dBTP` in the numbers and `+0.0 dBTP` in a delivery fragment; each is its own tool's existing format and changing either would also change other hints and the log.

### Which Details

With a delivery failure, Details runs `check_delivery` on that file, even when there is also a comparison. The comparison is already stated in full in the hint while the failures may be cut to two, and a failed delivery requirement is what would get the master sent back. Each phrase is used only when it routes to exactly its tool with exactly the hint's fields (`routesExactly`: check_delivery with the same `file` and `preset`, compare_mix_versions with the same `to` and `from`), and never for a name holding a quote character. A crafted name such as `Master.wav” for mastering “x.wav` would otherwise route to check_delivery on `Master.wav` with mastering handoff. Order: delivery, then the comparison, then `Check the latest mix`. The hint id is unchanged, so one dismissal covers every wording.

### Intent matcher

New rule at the top of `matchDeliveryIntent` (`src/lib/agentIntent.ts`): `Check “<file>.wav|aif|aiff|aifc” for <delivery word>`, straight or curly quotes. The preset goes through the existing `deliveryPreset` (distribution, delivery, label, mastering); anything else (Spotify, clipping) is not this phrase and falls through. An unquoted name or an MP3 never matches. `check_delivery` still only matches the name among indexed files of the project.

The Swift companion's corpus at `wavi-agent/eval/intent-corpus.json` needs a matching row, not added here (other repo): `Check “Glass Harbor Master.wav” for distribution` → `check_delivery`, `{ "file": "Glass Harbor Master.wav", "preset": "distribution" }`.

### Insight log

`electron/insights/insightLog.ts`: a bounce entry keeps `delivery` (preset name, check count, failure fragments; a fragment with a path separator drops the whole part). `recent_insights`:

- Summary: `new bounce Glass Harbor Master.wav (-2.9 LUFS, true peak 0.0 dBTP, 2640 clipped runs; delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (2640 runs) and 1 more)`
- Evidence: `... | delivery (distribution): 3 of 9 checks fail: mono (stereo expected); clipping (2640 runs); true peak (+0.0 dBTP, limit -1.0) (checked the way Delivery Check does; common delivery guidance, not a specific distributor's contract)`

`docs/ACTIONS_CONTRACT.md` `recent_insights` row mentions it. No tool, schema, capability or permission changed.

## Tests

- `electron/mixCheck/masterDelivery.test.ts` (new, in `vitest.config.ts`), 11 tests: `deliveryFailures` on three real masters; failing master sends the exact failures, analysed once; passing master event exactly as before; a mix that would fail never runs the checks, stems and takes never reach a measurement; reset mid-measurement sends nothing; `check_delivery` receipt byte-identical; full chain event to hint text to Details command to the frozen receipt; one-failure grammar; passing hint unchanged; delivery plus comparison and the Details fallbacks; insight log and `recent_insights` text with no paths.
- `src/lib/proactiveHints.test.ts`: +3 (hint and command, one/two/many wording, malformed parts and unroutable names).
- `src/lib/agentIntent.test.ts`: +1 (quoted file rule and its limits).
- `electron/insights/insightLog.test.ts`: +1.
- New test fixture `electron/mixCheck/__tests__/deliveryMasters.ts` and recording `checkDeliveryReceipt.json`.

## e2e (not run here)

`e2e/assistant.e2e.cjs`, after the stems step: waits 5 s (past the hint burst window), then moves `Glass Harbor Master.wav` (mono, 16-bit, driven to clipping, 10 s) into `Bounces`. It is written outside the watched folders and dated a minute before Mix v2, so the later commands still see Mix v3 as the latest render and compare v3 with v2. Expected hint, roughly: `New bounce in Glass Harbor: Glass Harbor Master.wav, ... Versus Glass Harbor Mix v3.wav: ... Delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (N runs) and 1 more. Details?`. Prints `MASTER-HINT` and saves `07-master-hint.png`. A missing delivery part fails the run (writes `app.log`, closes the app, throws `MASTER-HINT-MISSING`, exit 1), unlike the other hints, which only log. `E2E_SKIP_MASTER=1` skips it.

Effects on later steps: the clipped take hint still ranks above it. "What did Wavi notice?" now lists one more bounce; neither e2e script asserts a count (`remote.e2e.cjs` matches `\d+ things?` and does not drop the master). Because the master has no version number, `compare_mix_versions` orders the "Glass Harbor" group by modified time instead of version number, so "Compare this mix to the last version" should still compare v3 with v2 but its receipt says "ordered by modified time". "Is this master ready to deliver?" still checks Mix v3.

## Limitations

- A master the watcher reports before the indexer stores it cannot be found by Details until it is indexed (`check_delivery` answers `not_found`); in practice the index catches up within seconds.
- Two indexed files with the same name in different folders make Details ambiguous; `check_delivery` asks which (no wrong check).
- Only the default preset is checked proactively. A premaster for a mastering engineer gets no delivery line when its name says so (see Which bounces); one named only `Song Final.wav` is still treated as a master by the classifier.
- The insight log summary (`recent_insights`) still lists Mix Check's `N clipped runs` next to the delivery text; only the hint was changed.
- A master longer than 30 minutes or silent gets no insight at all, so no delivery line.

## Native acceptance (Mac)

1. Open a project in Studio. Bounce `<Song> Master.wav` as 24-bit stereo with the limiter at -1 dBTP into Bounces: the hint shows numbers and no "Delivery".
2. Bounce `<Song> Master.wav` again as mono, or with the ceiling at 0 dBTP: the hint ends `Delivery (distribution): N of 9 checks fail: ... Details?`.
3. Click Details: the composer fills `Check “<Song> Master.wav” for distribution` and the receipt is Delivery Check for that file.
4. Bounce `<Song> Mix v4.wav` hot: no "Delivery" (not a master). Bounce `<Song> Pre-Master.wav` hot: no "Delivery" either.
5. Ask "What did Wavi notice?": the master line carries the delivery text, no paths.
6. Sign out while a master is measuring: no hint arrives for it.

## Real-app checks (edee9f3)
- Phone e2e: ALL PASSED. 0 of 26 receipts leak a path.
- Desktop e2e: 28 commands (23 verified, 2 need detail, 3 approvals). The hints in order were bounce (with "Versus v2"), samples, stems, master, then take 5.
- Master hint: "New bounce in Glass Harbor: Glass Harbor Master.wav, -2.7 LUFS, true peak 0.0 dBTP (over -1 dBTP), 10460 clipped runs. Versus v3: about the same loudness, true peak about the same. Delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (10460 runs) and 1 more. Details?"
- In the same run, check_delivery on Mix v3 answered "3 of 9 checks fail: mono (stereo expected), clipping (8800 runs) and true peak (+0.0 dBTP, limit -1.0)". That is the same preset, check count and fragment wording.
- The first run caught a fixture mistake: the staged master was byte-identical to Mix v3, and Bounce Insight correctly skipped content it had already measured. The fixture now uses its own tone.
- The master and the mixes share the title "Glass Harbor", so the master is compared with v3. compare_mix_versions groups them the same way.
- The companion phrase is wavi-agent #24.
