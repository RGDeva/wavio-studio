# Continuation: Studio proactive layer (missing on save, analysis priority)

Branch `feature/studio-proactive`, based on `feature/versions-integration`. Uncommitted, for review.

## What shipped

### A. Missing-plugins hint, made real

The composer already offered "<project> was saved with N missing items. See which?" for a `project_changed` event that carries `missingDependencies`, but nothing sent that field. Now main does, only from evidence.

- `electron/projectIntelligence/missingOnSave.ts` (new):
  - `saveCandidate(event)`: only `project_changed` with a `filePath` and a `projectId` (a project file Studio indexed). Ignores its own follow-up event (one that already carries `missingDependencies`).
  - `missingFromManifest(manifest)`: gated by `missingDependencies(manifest)` from `intelligence.ts`, so it never disagrees with the `missing_dependencies` answer. Returns null (send nothing) when the project was not read: `plugins` or `audioReferences` not `observed`. Otherwise returns the sorted, de-duplicated names of `missingResources` of kind `plugin` (no installed bundle matches; an inference, same rule as the agent command) and `audio-reference` (referenced by the saved project, not on disk). Indexed files that went missing are left out: they are not news about this save.
  - `createMissingOnSave(deps)`: per file, waits until no watcher event arrived for `QUIET_MS` (1.5 s), then until two size reads agree (`waitForStableSize`, reused from `mixCheck/bounceInsight.ts`). If a write lands while settling or reading, it settles and reads again. Files above `MAX_PROJECT_BYTES` (8 MB compressed) are skipped. Gives up after `MAX_WAIT_MS` (60 s) of continuous writes. Sends `{ type: 'project_changed', filePath, projectId, missingDependencies, timestamp }` only when the list is non-empty and differs from that file's last list. Unreadable reads and failures leave the last list alone. `reset()` forgets everything.
- `electron/main.ts`: `missingOnSave` is built next to `bounceInsight`. Its manifest dep checks that the index still has this `filePath` as the project's file, then calls the same `agentManifest` the `missing_dependencies` command uses (`buildManifestFromDisk` + `scanMacPluginFolders`). No new parser. Fed from the watcher callback beside `bounceInsight.handle`, sent on the existing `watcher:event` channel, reset with `bounceInsight` on sign-out and account switch.
- `src/lib/proactiveHints.ts`: comment only (the field is now sent). Hint logic unchanged.

Formats: only Ableton `.als` and REAPER `.rpp` are parsed (`readProjectInspection`). Logic, FL Studio, Pro Tools and the rest yield an unreadable manifest, so no hint is sent for them. Plugins are only judged off macOS-scanned bundle folders; with no inventory (Linux, Windows) or an unreadable plug-in folder, plugins are `unknown` and only missing audio references can appear.

### Parse time (measured, decides inline vs worker)

`buildManifestFromDisk` + `missingDependencies` on synthetic gzipped Live Sets built from the `glass-harbor-mini` fixture with automation padding, Node 22 in this Linux container, 7 runs each:

| Set | XML | .als (gz) | median | max |
|---|---|---|---|---|
| 16 tracks | 0.1 MB | 5 KB | 2.7 ms | 7.3 ms |
| 64 tracks (typical) | 4.9 MB | 695 KB | 29.6 ms | 40.3 ms |
| 160 tracks (large) | 36.9 MB | 5.1 MB | 210 ms | 223 ms |

A typical set is under 50 ms, once per settled save, so it runs inline on the main process. The 8 MB compressed cap keeps the worst case to roughly 350 ms; larger sets are skipped in the background (the agent command still reads them on request). Synthetic XML is more uniform than a real set; re-measure on a real large project on the Mac (step 6 below). The bench script was a throwaway in the session scratchpad and is not committed.

### B. Priority in the analysis pool

- `electron/mixCheck/analysisPool.ts`: `OffThreadAnalysisOptions.priority?: 'user' | 'background'` (default `'user'`; anything but `'background'` is user). A user job is inserted ahead of the first queued background job and behind other user jobs; background jobs stay FIFO behind. A running job is never pre-empted. `stats()` adds `queuedBackground`. `analyzeMixFileOffThread` signature unchanged. `priority` never reaches the worker: `sanitizeAnalysisOptions` copies only the numeric options (now tested with priority present, and end to end via an echo worker).
- `electron/mixCheck/bounceInsight.ts`: passes `priority: 'background'`; comment updated. `electron/main.ts` comment updated.
- No aging: a background job waits while user jobs keep arriving, and runs as soon as none is queued. With one worker and producer-initiated checks only, that cannot starve in practice.

## Tests and results

New: `electron/projectIntelligence/missingOnSave.test.ts` (added to `vitest.config.ts`), 16 tests: candidate filter, evidence rules (unreadable Logic manifest, no inventory, unreadable plug-in folder, indexed-missing excluded, empty list), settle (burst of writes reads once; a write during the size poll re-settles; vanished, growing and oversize files send nothing), change detection (repeat quiet, change sends, empty never sent, per file, reset), unreadable and failing reads, and an end to end case that writes the fixture as a real gzipped `.als`, reads it with `buildManifestFromDisk`, passes the sent event through JSON, `recordEvent` and `deriveHint`, and gets the hint text. A `.logicx` on disk sends nothing. Mutation checked: removing change detection or the mid-settle re-read fails tests.

Extended: `src/lib/proactiveHints.test.ts` (follow-up event after the plain save, both as its own burst and inside the same burst), `electron/mixCheck/analysisPool.test.ts` (priority describe: mixed ordering without pre-emption, background still runs, unknown priority is user, sanitized options), `electron/mixCheck/bounceInsight.test.ts` (expects `priority: 'background'`).

```
npx vitest run electron/projectIntelligence/missingOnSave.test.ts src/lib/proactiveHints.test.ts \
  electron/mixCheck/bounceInsight.test.ts electron/mixCheck/analysisPool.test.ts electron/bridgeSecurity.test.ts \
  electron/projectIntelligence/intelligence.test.ts electron/projectManifest/projectManifest.test.ts
  -> 7 files, 135 tests passed
npx vitest run electron/mixCheck/mixCheck.test.ts electron/mixCheck/mixVersions.test.ts electron/agentCommands.test.ts
  -> 3 files, 92 tests passed
npx tsc --noEmit -p tsconfig.json            -> clean
npx tsc --noEmit -p tsconfig.electron.json   -> clean
```

## Contract changes

None to agent tools, `studioActions.ts` or `ACTIONS_CONTRACT.md`. The `watcher:event` channel gains a second `project_changed` per save that changed the missing set, with `missingDependencies: string[]`. Existing renderer listeners treat it as another refresh (BounceReview, FLStudioStatusPanel, ProjectDetail ignore the type or refetch).

## Limitations

- Ableton and REAPER only. Logic (the common Mac case) never shows this hint until a Logic reader exists.
- Plugin "missing" is a name-match inference against macOS bundle folders, as in `missing_dependencies`. The hint copy says "missing items"; the reason line says "reported", which is the existing UI copy.
- Change detection is in memory per Studio run. The first save of a project after launch that has missing items shows the hint once.
- Ableton writes `Backup/` copies, which the watcher ignores; only the main `.als` is read.

## Mac acceptance steps

1. Build and run this branch on a Mac with a watched folder containing an Ableton project Studio has indexed. Sign in and open the Wavi Agent composer.
2. In Ableton, open the set. Add a third-party plugin you can temporarily hide (for example move its `.vst3` or `.component` out of `~/Library/Audio/Plug-Ins/VST3` or `Components`), or rename a sample the set uses in Finder.
3. Save the set (Cmd+S). Within about 5 to 8 seconds the composer suggestion line should read "<project> was saved with N missing items. See which?". Click it: the input fills with "Which plugins am I missing?" and the answer names the same items.
4. Save again without changes: no new hint. Restore the plugin or sample and save: no hint. Remove it again and save: the hint returns.
5. Repeat with a Logic project: save with a plugin removed. Expected: no hint (Logic is not read). This is the honest outcome, not a bug.
6. Optional timing: with a large set (100+ tracks), check `main.log` for no `[missing-on-save]` errors and the window stays responsive on save. If a set's `.als` is over 8 MB, expect the skip line in the log and no hint.
7. Priority: bounce a mix into an export folder (starts a background Bounce Insight), and immediately ask "Check the latest mix" on another project. The user check should start right after any measurement already running, not after queued background ones.
