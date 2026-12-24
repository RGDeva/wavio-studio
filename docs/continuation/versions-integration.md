# Versions integration: Mix Version Compare and Bounce Insight

Branch `feature/versions-integration`, stacked on `feature/tracking-integration` (Studio #43). It merges:
- `feature/mix-versions` (report: `docs/continuation/mix-versions.md`)
- `feature/bounce-insight` (report: `docs/continuation/bounce-insight.md`)

## End to end, real app
The e2e drops two bounces while Studio is open: `Glass Harbor Mix v2.wav`, sane, then `Glass Harbor Mix v3.wav`, hot and clipping, 3 s later. It ran 20 commands: 17 verified, 2 needing detail, and 1 awaiting approval, which was then approved.

- **Proactive hint, before anything was asked:**
  > New bounce in Glass Harbor: Glass Harbor Mix v3.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP), 8800 clipped runs. Details?
  - The hint first shows v2's numbers and switches to v3 once v3 has settled and been measured. Screenshot: `docs/screenshots/e2e-bounce-insight.png`.
- **"Did the new bounce get louder?" and "Compare this mix to the last version":**
  > v3 is 11.2 LU louder than v2, with about the same peak-to-loudness ratio. Highs are up 34.5 dB. ... Clip runs went from 0 to 8800 ... These are measurements; Wavi does not judge which version sounds better.
  - Screenshot: `docs/screenshots/e2e-mix-versions.png`.

## Test harness pitfall seen during this run
The Vite dev server must run from the same worktree as the Electron build. A stale Vite started in another worktree served an older renderer, and two commands then looked unrouted. Nothing in Studio was wrong.

## Tests
- Full suite: 119 files, 2351 tests, all pass.
- Both `tsc` configs are clean.
- Companion (Swift 6.0.3 on Linux):
  - 9 routing tests pass.
  - `intent-corpus.json`: 87 rows, 0 mismatches between Studio and the compiled Swift router.
  - phase5: 29 of 29 still pass.

## Contract changes
- New tool `compare_mix_versions {projectId, from?, to?}`.
  - Read-only, with permission `read_indexed_audio`.
  - Allowed from a paired phone.
- New watcher event `bounce_insight` on the existing `watcher:event` channel. There is no new IPC channel.
- `version_created` events now carry a real `versionId` wherever one is in scope.

## Routing rule
Versions only when the target is one of:
- a version marker ("v2", "Mix v2")
- an earlier version ("the last version")
- the new bounce

Any other name is a reference. A bare "What changed since v2?" keeps its existing `diff_versions` route; mix versions need a render word.

## Native acceptance (Mac)
1. Bounce v2 and then v3 of a song from a DAW into the export folder.
   - The hint should show v3's loudness, true peak and clipping within a few seconds of the render finishing.
2. Ask "Did the new bounce get louder?". The receipt should name both files and the ordering basis.
3. Ask the companion "Compare this mix to the last version" and expect the same receipt.
4. In a packaged app, confirm the analysis worker starts (see `analysis-worker.md`).
