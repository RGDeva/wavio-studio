# Take Review: continuation report

Branch `feature/take-review`, based on `feature/mix-integration`. Changes are uncommitted for the lead engineer to review.

## What shipped

A read-only agent tool, `review_takes {projectId, source?, since?}`, that measures the raw takes of a recording session and flags the ones worth a second look. It reports measurements and flags only. It never calls a take the best and never judges a performance; every receipt ends with "Wavi measures level, clipping and noise, not performance."

- `electron/takeReview/takeReview.ts` (new, pure apart from calling the analyser)
  - Take detection: only this project's indexed audio rows (a row whose `project_id` names another project is ignored). Names recognised: `take N`, `tk N`, `pass N`, `comp` (with or without a number, `Vox_comp_03`), `vN`, `DI` (kept in the stem, so `Gtr DI 2` groups as `Gtr DI`), Pro Tools `_01-02`, plain trailing numbers, and Ableton's bracketed timestamp is dropped. Excluded: anything `renderReason` (Mix Check) calls a render, names with mix, master, bounce, reference or stem, a `Stems` folder, roles such as reference, stem, sample, and numbered samples (`Kick 01.wav`).
  - Grouping by source stem: from the file name (inferred), else the role column (`vocal_take`, observed), else the parent folder (inferred). The evidence line says which.
  - Filters: `source` as a family (`vocal` covers Vox, Adlibs, BGV and the `vocal_take` role; also guitar, bass, keys, drums) or a source name (`Lead Vox`); qualifiers must appear in the name, so `lead vocal` is Lead Vox, not Vox. `since` as a past ISO timestamp, or `last session`: from the newest take back while each gap is 2 hours or less (`SESSION_GAP_MS`). Takes with no modified time are left out of a window and the summary says how many.
  - Measures up to 40 takes per request (`MAX_TAKES_PER_REQUEST`), newest first, one file at a time with a `setImmediate` yield between files. Skipped takes are named in the summary and evidence.
  - Flags, each a named constant: clipped (`CLIP_RUN_SAMPLES` 3 or more full-scale samples in a run, or true peak above `CLIP_TRUE_PEAK_DBTP` 0 dBTP); too quiet (sample peak below `TOO_QUIET_PEAK_DBFS` -18 dBFS, or digital silence); noisy (noise floor above `NOISY_FLOOR_DBFS` -50 dBFS with at least `MIN_ACTIVE_FRACTION` 10% active); very short (under `VERY_SHORT_SECONDS` 2 s); inconsistent level (more than `INCONSISTENT_LU` 6 LU from the group median, only in groups with `MIN_TAKES_FOR_CONSISTENCY` 3 or more takes that have a loudness value).
  - Summary: counts per flag with the take names, then "Clean by these measurements: ..." ordered by name (numeric aware), unmeasured files, skipped files.
  - Evidence: a counts line, a thresholds line, one line per source group (median loudness), one line per take with peak, true peak, runs of 3+ and longest run, integrated LUFS, RMS, noise floor, active %, duration and flags, plus one line per unmeasured take.
- `electron/mixCheck/analysis.ts` (additive): `MixAnalysis.levels?: LevelStats` with `rmsDbfs`, `noiseFloorDbfs` (mean power of the quietest 10% of 50 ms blocks), `activeFraction` (blocks more than 12 dB above that floor, never counting blocks under -90 dBFS as active), `longestClipRun`, `clipRunsOf3`. Exported `levelStats()` and the constants `LEVEL_BLOCK_SECONDS`, `NOISE_FLOOR_FRACTION`, `ACTIVITY_MARGIN_DB`, `ACTIVITY_ABSOLUTE_FLOOR_DBFS`. No existing field changed; the field is optional only so hand-built fakes still type-check. It is plain JSON, so it survives a move of the analyser into a worker.
- `electron/agentCommands.ts`: `review_takes` in `AgentCommand`, `takeReview?: TakeReviewDeps` dependency, dispatch with the same session-changed check as Mix Check. Calls `analyzeMixFile` through its export (or the injected `analyze`).
- `electron/studioActions.ts`: schema `{projectId, source: text(80), since: text(40)}`, permission `read_indexed_audio`, statuses add `unsupported`.
- `electron/main.ts`: `takeReview: { projectFiles: id => getFilesByProject(id) }`, two lines next to Mix Check.
- `src/lib/agentIntent.ts`: `matchTakeReviewIntent`, tried right before Mix Check. Covers "Which (vocal) takes clipped?", "Which takes are too quiet?", "Review the vocal takes", "Check the takes from today", "Any takes with a noise problem?", "Did any takes clip?", "Any noisy takes?", "Check today's takes", "Which takes from yesterday clipped?", "Check the guitar takes since yesterday", "Review the takes from last session", "Check the last session's vocal takes", "Take review". Time windows reuse `sinceCutoff` (today, this morning, yesterday, last week; tonight and last night map onto today and yesterday); "last/this/latest session" becomes `since: "last session"`.
- `docs/ACTIONS_CONTRACT.md`: capability snapshot entry and a table row.

## Tests and results

- `npx vitest run electron/takeReview electron/mixCheck electron/bridgeSecurity.test.ts src/lib/agentIntent.test.ts src/lib/proactiveHints.test.ts electron/agentCommands.test.ts electron/remoteReceiver.test.ts electron/workflows/workflows.test.ts`: 9 files, 346 tests passed.
  - `electron/takeReview/takeReview.test.ts` (new, 24 tests, in the vitest include list): name parsing (13 cases), take vs render, sample, stem and reference, role and folder sources, source families, last-session clustering (including the exact 2 hour edge), each flag on generated WAV fixtures, clean ordering, source and time filters, not_found and denied cases, all-compressed `unsupported`, a corrupt WAV and a missing file among measured takes, the 40-take cap with newest-first selection and at most one analysis in flight, refusal of a path as `source` and of rows from another project, and action-boundary validation.
  - `electron/mixCheck/analysis.test.ts`: 3 new tests for `levelStats` on exact numbers, noise floor and activity on decoded audio, and runs of 3+ next to the unchanged two-sample count.
  - `src/lib/agentIntent.test.ts`: the whole file, 118 tests, including 22 take phrases and a guard test: "Check the mix for clipping", "Is the mix clipping?" and "Check for clipping" stay `check_mix`, "Show me all the vocal stems" stays `list_stems`, "Take me to Maya's note" stays a note route.
- `npx tsc --noEmit -p tsconfig.json`: clean. `npx tsc --noEmit -p tsconfig.electron.json`: clean.
- Full `npx vitest run`: 1933 passed, 1 failed (native-sqlite guard), 15 files fail to load (brain real/integration, db, checkpoints, discovery, security, fs.benchmark): the known Linux container failures.

## Contract changes

New tool `review_takes` (read-only, `read_project` and `read_indexed_audio`). `bridgeSecurity.test.ts` cases added; agent command dispatch count 36 to 40. Not added to the phone allow list (`REMOTE_READ_ONLY_TOOLS`), which was out of scope; it is a candidate for the next remote slice since it only reads.

## Limitations

- Flags are measurements. A whispered take can be "too quiet" on purpose; a take recorded with a lot of room can read "noisy". The summary says "clean by these measurements", never better.
- The noise floor is the quietest 10% of 50 ms blocks. A take with almost no pauses (a sustained pad DI) has a floor near its own level and low activity, so it will not be flagged noisy even if hissy.
- Inconsistent level needs 3 takes with a loudness value in a group; takes under 0.4 s have none.
- Plain numbered files (`Lead Vox 2.wav`) count as takes unless a sample word or a samples folder says otherwise. `Night Drive 2.wav` would be counted, with its source shown as inferred.
- Only WAV and AIFF are measured; MP3, M4A and FLAC takes are listed as unsupported.
- `since` cutoffs are local calendar days, as for `diff_versions`.
- Groups use the source name as written; `Lead Vox` and `LeadVox` are different groups.

## Native acceptance steps (Mac)

1. In a Logic or Ableton project Studio has indexed, record or copy in takes: `Lead Vox take 1.wav` to `take 5.wav`, one deliberately clipped, one recorded very low, one with a fan or hiss audible, one false start under 2 s, plus `Vox_comp_03.wav` and `Gtr DI 2.wav`. Keep a mix bounce in the same folder.
2. In Studio Copilot ask "Which vocal takes clipped?". Expect a verified receipt naming the clipped take, the counts for the other flags, "Clean by these measurements: ..." and the honesty line. The bounce must not appear.
3. Ask "Which takes are too quiet?", "Any takes with a noise problem?" and check the matching take is named under the right flag and its evidence line shows the peak or noise floor.
4. Ask "Check the takes from today", then "Review the takes from last session" after touching an older take a day earlier: the older one must be left out.
5. Ask "Check the mix for clipping": it must still run Mix Check on the bounce, not Take Review.
6. Put 45 short takes in a folder and ask "Review my takes": the receipt says 5 older takes were skipped, and the app stays responsive while it measures.
