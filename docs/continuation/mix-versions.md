# Mix Version Compare: continuation report

Branch `feature/mix-versions`, based on `feature/tracking-integration`. Changes are uncommitted for the lead engineer to review.

## What shipped

A read-only agent tool, `compare_mix_versions {projectId, from?, to?}`, that answers "what changed between bounces" from measurements. It never says which version is better; every receipt ends with "These are measurements; Wavi does not judge which version sounds better."

- `electron/mixCheck/mixVersions.ts` (new, pure apart from calling the analyser)
  - Candidates: this project's indexed renders as Mix Check finds them (`renderReason`: name says mix, master, bounce, final and so on, Studio role mix or master, or a Bounces style folder). Stems, references and missing files are left out.
  - `normalizeMixTitle`: strips version markers (`v3`, `v03`, `v2.1`, `version 3`, `rev 3`, `Mix 3`, `Master_03`, a trailing `_03` or a zero-padded lone number), dates (`2026-12-20`, `20261220`, `12.20.26`, `Dec 20`, `20 Dec 2026`), Ableton bracketed timestamps, copy suffixes (`(2)`, `copy 2`) and render words (`final`, `final final`, `master`, `mix`, `bounce`, `rough`, `wip`, ...). Words such as `instrumental`, `radio edit` or `clean` are kept: those are different renders, not later versions. A name that is only markers (`Mix v3.wav`) groups under the project name.
  - `groupMixVersions`: groups by that key. A group is ordered by version number when every file in it has one (ties by modified time), otherwise by modified time. The receipt says which basis it used.
  - `pickVersionPair`: default is the group holding the newest WAV or AIFF render, newest against the measurable version just before it; when the project has more than one group the receipt says "Picked “X” because it has the newest render (...)". Newer non-WAV renders are skipped and named.
  - `from` (older) and `to` (newer) resolve only among indexed renders: id, indexed path, file name, name without extension, a version (`v2`, `Mix v3`, `version 2`, `Night Drive v2`), `latest`, `previous`, `first`, or words of a file name. An unqualified `v2` is looked for in the song the other side names, else the newest render's song, else everywhere. `to` alone compares it with the version before it; `from` alone compares it with the newest.
  - Measures `to`, then `from`, with two sequential awaits through `measureRow` (the off-thread pool by default, injectable for tests).
  - Deltas (newer minus older), each with a named threshold below which it reads "about the same": integrated loudness (`LOUDNESS_SAME_LU` 0.5), true peak (`TRUE_PEAK_SAME_DB` 0.5), loudness range (`LRA_SAME_LU` 1), peak-to-loudness ratio, true peak minus integrated (`PLR_SAME_DB` 1; "a lower ratio measures more compression or limiting"), clip runs (any change), the five band shares with loudness matched (`BAND_DELTA_DB` 1, same wording as `compare_mix_to_reference`), duration (`DURATION_SAME_SECONDS` 1: "v3 is 4.2 s longer: an edit or a longer tail."), stereo correlation (`CORRELATION_SAME` 0.1, lower reads "wider image"), and any sample rate, bit depth or channel change.
  - Summary order: headline ("v3 is 1.8 LU louder than v2 with 1.5 dB less peak-to-loudness ratio, so it measures as more compressed or limited. Low end is up 2.4 dB."), why these two files, one sentence per measurement, the honesty line.
  - Evidence: picked line, the group's versions in order with markers, modified times and render reasons, one delta line per measurement with both values and the threshold, then the full Mix Check evidence for both files prefixed `to` and `from`.
- `electron/mixCheck/mixCheck.ts` (small refactor, no wording change): exported `formatEvidence`, `measureRow` (now takes only `analyze`), `bandDelta`; the band sentence and band evidence moved into exported `bandSentence`, `bandEvidence`, `notableBands`, `BAND_DELTA_DB`, which `compare_mix_to_reference` now calls. Its existing tests pass unchanged.
- `electron/agentCommands.ts`: `compare_mix_versions` in `AgentCommand`, `mixVersions?: MixVersionsDeps`, dispatch with the session-changed check.
- `electron/studioActions.ts`: schema `{projectId, from: text(200), to: text(200)}`, permission `read_indexed_audio`, statuses add `unsupported`.
- `electron/main.ts`: `mixVersions: { projectFiles: id => getFilesByProject(id) }`, next to Take Review.
- `electron/remoteReceiver.ts`: added to `REMOTE_READ_ONLY_TOOLS`. `docs/REMOTE_AGENT_CONTRACT.md` allowed list brought up to date with the set (it was missing the Mix Check, Sample Scout, recipe check and Take Review tools too).
- `src/lib/agentIntent.ts`: `matchMixVersionsIntent`, tried after Take Review and before Mix Check.
- `docs/ACTIONS_CONTRACT.md`: capability snapshot entry and table row.

### The routing rule (versions vs references vs project diffs)

- A comparison is between versions of the same mix when its target is a version marker (`v2`, `Mix v2`, `version 2`), an earlier one (`the last version`, `the previous bounce`, `the old one`, `the first mix`) or the new bounce itself. Any other name stays `compare_mix_to_reference` ("Compare my mix to Midnight City", "Compare my mix to the reference" still asks which).
- Bare version names without a render word keep their existing routes: "What changed since v2?" and "What changed since V1?" stay `diff_versions` (the existing test says "Named versions keep the existing route"), as do "Compare this version with the previous one" and "Compare the latest two versions". Mix versions need a render word: "What changed in the mix since v2?", "What changed since mix v2?", "What changed since the last bounce?", "Compare Mix v3 to Mix v2". "Compare v3 to v2" with no render word is left unrouted.
- Loudness or compression questions between versions are always mix versions, because project files have neither: "Is v3 more compressed than v2?", "Is v3 louder?", "Did the new bounce get louder?".
- For "and", "vs" and "between" pairs the lower version number is `from`.
- A named version may carry up to three title words ("Compare Night Drive Mix v3 to Night Drive Mix v2", "Is Night Drive v3 louder than v2?"); the tool resolves the title among indexed renders.

**Decision for the lead:** the brief lists "What changed since v2?" as a Mix Version Compare phrase, but the brief also says existing diff routes must hold, and the existing test pins that exact phrase to `diff_versions`. I kept the existing route. If you want the bare phrase to mean mix versions, it is a two-line change in `agentIntent.ts` (the `changed since (?:the )?(?:v ?\d+|...)` route) plus updating three existing assertions, and the Swift companion should follow the same choice.

## Tests and results

- `npx vitest run electron/mixCheck/mixVersions.test.ts electron/mixCheck/mixCheck.test.ts electron/mixCheck/analysis.test.ts electron/mixCheck/analysisPool.test.ts electron/takeReview/takeReview.test.ts electron/bridgeSecurity.test.ts electron/remoteReceiver.test.ts src/lib/agentIntent.test.ts`: 8 files, 398 tests passed.
  - `electron/mixCheck/mixVersions.test.ts` (new, 49 tests, in the vitest include list): 18 normalization cases; grouping, stems left out, v10 after v9 by number, time fallback with the basis stated, missing and newer non-WAV files; default pair and the group-pick sentence; 9 `from`/`to` resolutions (version, `Mix v1`, file name, `version 1`, `first`, `previous`, another song, an indexed path); preference for the newest song, ambiguity with candidates listed (a mix and a master both v2, and two other songs sharing v5), an exact title winning over a containing one; single version, no renders, unknown name, nothing newer, nothing older; a typed non-indexed path `denied` and same render on both sides; one-WAV group `unsupported`; every threshold just below its limit reads "about the same"; the headline, PLR wording both directions, plural band grammar, clip runs, correlation; duration longer and shorter; format change; no gated audio. On fixture WAVs through the real analyser: the tool receipt, two sequential analyses (never two in flight), headline and evidence, no verdict words outside the disclaimer; analyser never called for a typed path; analyser failure passed through; unavailable without deps; action executor schema checks; capabilities and the remote allowlist.
  - `src/lib/agentIntent.test.ts`: the whole file, 157 tests, including 37 version phrases and guards: "Check the latest mix", "Is my mix too loud?", "Is this mix ready for Spotify?" stay `check_mix`; "Compare my mix to Midnight City" and "How does my mix compare to Blinding Lights?" stay `compare_mix_to_reference`; "What changed since v2?", "What changed since V1?", "what's changed since version 2", "Compare this version with the previous one", "Compare the latest two versions", "What changed between these two versions?", "What changed since yesterday?" stay `diff_versions`; "What changed in this project?" is not routed here; collaborator and take routes hold.
  - `electron/remoteReceiver.test.ts`: allowlist membership, and a phone `agent_command` for `compare_mix_versions` with `from`/`to` fields reaching the executor while an unknown `path` field is denied.
  - `electron/bridgeSecurity.test.ts`: four argument variants; agent command dispatch count 40 to 44; capability snapshot matches the doc.
- `npx tsc --noEmit -p tsconfig.json`: clean. `npx tsc --noEmit -p tsconfig.electron.json`: clean.
- Full `npx vitest run`: 2038 passed, 1 failed (native-sqlite guard), 15 files fail to load (brain real/integration, db, checkpoints, discovery, security, fs.benchmark, coreWorkflow): the known Linux container failures.

## Contract changes

New tool `compare_mix_versions` (read-only; `read_project`, `read_indexed_audio`; statuses `denied`, `not_found`, `unavailable`, `ambiguous`, `verified`, `unsupported`). Remote: allowed for `assistant:read` phones. No change to any existing tool's arguments or output.

## Limitations

- A render must be recognisable as one (`renderReason`). "Night Drive v3.wav" counts because Studio's classifier gives version-marked names the `mix` role; a file with no render word, no mix or master role and no Bounces folder is not seen.
- Grouping is by name only. Two songs with the same title in one project would share a group; renamed bounces ("Night Drive" then "Night Drive (Dec edit)") would not.
- `instrumental`, `radio edit`, `clean` stay in the title on purpose, so "v3" and "v3 instrumental" are different groups.
- A trailing three-digit number in a title ("Blink 182 Mix.wav") reads as a version.
- Ordering by version number needs every file in the group numbered; one "Final" file switches the whole group to modified time (and the receipt says so).
- Measurements are the Mix Check ones: loudness and bands are coarse. Pure test tones show how literal they are (a louder sine has a higher PLR). PLR is a measurement of peak against loudness, not proof that a compressor was added.

## Native acceptance steps (Mac tester)

1. In a project Studio indexes, export three WAV bounces: `Song Mix v1.wav`, `Song Mix v2.wav`, `Song Mix v3.wav`. Make v3 louder (raise the limiter input 2 dB) and a few seconds longer.
2. In Studio Copilot ask "Compare this mix to the last version". Expect a headline like "v3 is about 2 LU louder than v2 with ... less peak-to-loudness ratio, so it measures as more compressed or limited", "ordered by version number", "v3 is N s longer: an edit or a longer tail", and the closing disclaimer.
3. Ask "What changed in the mix since v1?" (v3 against v1), "Compare Mix v3 to Mix v2", "Is v3 more compressed than v2?", "Did the new bounce get louder?".
4. Ask "What changed since v2?": expect the existing project-version diff, not this tool (see the decision above).
5. Add `Other Song Master v1.wav` and `Other Song Master v2.wav` (export them after the Song bounces), ask "Compare this mix to the last version": expect "Picked “Other Song” because it has the newest render". Ask "Compare Song Mix v3 to Song Mix v2": Song again. Add `Song Master v2.wav`, ask "Is Song v3 louder than v2?": expect a request to say which, listing `Song Mix v2.wav` and `Song Master v2.wav`.
6. Leave only `Song Mix v1.wav`: expect "Only one version of “Song” is indexed".
7. From the paired phone, send the same request; expect the same receipt.
