# Tracking integration: Take Review and off-thread analysis

Branch `feature/tracking-integration`, stacked on `feature/mix-integration` (Studio #39). It merges:
- `feature/take-review` (report: `docs/continuation/take-review.md`)
- `feature/analysis-worker` (report: `docs/continuation/analysis-worker.md`)

## Integration changes
- Take Review measures through the off-thread pool, so reviewing many takes does not stall Studio.
- A paired phone may run `review_takes`, which is read-only.
- **Bug found only in the real app:** Studio's indexer gives every audio file in a project folder the role `stem`, so Take Review found no takes at all. That role no longer rules a file out. A stem is still recognised by its name or a Stems folder. A regression test covers this, and the fix is also on `feature/take-review`.

## End to end, real app
`e2e/assistant.e2e.cjs` now also records four vocal takes with planted problems. It ran 18 commands: 15 verified, 2 needing detail, and 1 awaiting approval, which was then approved.

"Which vocal takes clipped?" returned:

> Measured 4 vocal takes in Glass Harbor, grouped by source: Lead Vox 4. Clipped: 1 (Lead Vox take 2). Too quiet: 1 (Lead Vox take 3). Very short: 1 (Lead Vox take 4). Inconsistent level: 2 (Lead Vox take 2, Lead Vox take 3). Clean by these measurements: Lead Vox take 1. Wavi measures level, clipping and noise, not performance.

Every planted problem was caught, and the clean take was the one left unflagged. The app logged no inline fallback, so the analysis ran in the worker. Screenshot: `docs/screenshots/e2e-take-review.png`.

## Tests
- Full suite: 117 files, 2243 tests, all pass.
- Both `tsc` configs are clean.

## Contract changes
- New tool `review_takes`, read-only, with permission `read_indexed_audio`.
- `package.json` `asarUnpack` adds the three Mix Check analysis files, so the worker loads from disk in a packaged app.

## Native acceptance (Mac)
1. Build a packaged app.
   - Run a mix check on a 10 minute file. The window should stay responsive.
   - The log should not say the worker could not start.
2. Record three or four takes in a DAW into the project folder, one clipped and one very quiet. Ask "Which takes clipped?" and expect the flags to match.
3. Ask the companion "Review the vocal takes" and expect the same receipt.
4. Check separately: the existing `audioMetadataWorker` (BPM and key) loads from inside asar and may not start in a packaged app. That needs checking on a Mac.
