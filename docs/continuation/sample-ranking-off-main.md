# Continuation: Sample Insight ranking off the main thread

Branch `feature/sample-ranking-off-main`, based on `f92cdfd`. Uncommitted, for review.

## Why

Sample Insight (`electron/sampleScout/sampleInsight.ts`) read up to 20,000 library rows and ran the Sample Scout ranking synchronously on the Electron main process. Nobody had measured it. It was far over a frame.

## Measured numbers

Benchmark scripts live outside the repo (session scratchpad, `bench/`). They build deterministic 20,000 and 50,000 row libraries with realistic names (pack and folder paths, BPM tags in three styles, keys in several spellings, one-shots, loops, renders, project files, duplicate checksums, missing files). They time the exact code `sampleInsight` and `find_samples` run. The DB numbers use Studio's own `initDatabaseForTesting` schema and `getSampleLibraryFiles`. Runtime: Electron 31.7.7 run as Node (`ELECTRON_RUN_AS_NODE=1`), Linux container, 4 cores. A Mac will be faster in absolute terms, but the ratios should hold.

### Before (main process)

| What | 20,000 rows | 50,000 rows |
| --- | --- | --- |
| Ranking, Sample Insight path | median 77 ms, p95 116 ms | median 230 ms, p95 294 ms (1) |
| Ranking, `find_samples` no role | median 88 ms, p95 108 ms | median 237 ms, p95 303 ms (1) |
| Ranking, `find_samples` role "kick" | median 59 ms, p95 72 ms | median 157 ms, p95 189 ms (1) |
| Ranking, first call after launch (cold JIT) | 153 ms | 268 ms |
| `getSampleLibraryFiles()` DB read | median 38 ms, p95 62 ms | median 63 ms, p95 65 ms |
| Whole background run (read + rank), main thread stall | median 136 ms, p95 191 ms | median 159 ms, p95 188 ms |

(1) The fixture passed straight to the ranking. In the app the read is capped at 20,000 rows, so a 50,000-row library ranks 20,000 rows; only the DB read grows (63 ms).

The 16 ms budget was exceeded about 8x, so this change moves the work off the main thread.

### DB read (task item 3)

`EXPLAIN QUERY PLAN` shows `SCAN files USING INDEX idx_files_modified`. The query was already indexed and capped (`LIMIT 20000`). The 38 ms is mostly building 20,000 JS row objects, not the scan. A new index or a lower cap would not remove it. A lower cap would also change which rows `find_samples` sees. So there is no schema change and no migration. The read now runs inside the worker on its own read-only connection. Copying the rows to a worker would have cost another 11 ms (20k) to 20 ms (50k) of structured clone on the main thread, so the worker reads them itself.

### After (worker thread)

| What | 20,000 rows | 50,000 rows |
| --- | --- | --- |
| Main thread stall during a background run (1 ms ticker) | median 2.2 ms, p95 3.4 ms | median 2.6 ms, p95 4.7 ms |
| Idle baseline for the same ticker | median 1.4 ms, p95 2.0 ms | same |
| `pool.rank()` synchronous cost (posting the request) | median 0.21 ms | median 0.17 ms |
| Wall time to result, warm worker | median 155 ms, p95 188 ms | median 167 ms, p95 206 ms |
| First job (worker start + DB open + JIT) | 288 ms wall, 3.2 ms stall | 261 ms wall, 2.5 ms stall |
| Worker result identical to inline | yes | yes |

The main thread now does about 1 ms more than idle per run, well under the 8 ms slice target. The wall time is about the same as before, but nobody waits on it.

## What shipped

- `electron/sampleScout/libraryQuery.ts` (new): the one library query (`SAMPLE_LIBRARY_SQL`, `SAMPLE_LIBRARY_LIMIT = 20_000`, `readSampleLibrary(db)`). `db.ts` `getSampleLibraryFiles` now calls it, with the same SQL text, limit and row type. The worker uses it too, so both read the same rows.
- `electron/sampleScout/insightRanking.ts` (new): `rankInsightSamples(manifest, projectId, library)`. These are the lines that were inline in `sampleInsight.run`, moved verbatim: the same `sessionContextFromManifest`, `scoutSamples(..., DEFAULT_SAMPLE_LIMIT)` and key/tempo match filter.
- `electron/sampleScout/sampleRankProtocol.ts` (new): message types, `isRankOutcome` (the parent checks the reply shape) and `isManifest`.
- `electron/sampleScout/sampleRankWorker.ts` (new): the worker. It opens the DB with `readonly: true`, `fileMustExist: true` and `query_only = ON`, and loads better-sqlite3 from the path in `workerData` with an explicit `nativeBinding`, so it never resolves `bindings` inside app.asar. It reports `ready` only after the DB opens, then for each request reads the library, ranks it and posts back the short list. No Electron APIs, no network, no writes.
- `electron/sampleScout/sampleRankPool.ts` (new): follows the shape of `mixCheck/analysisPool.ts`, but with one worker, a FIFO queue and one job at a time.
  - Abort while running terminates the worker. Abort while queued drops the job. An already-aborted signal never queues.
  - A 30 s timeout, a crash or a malformed reply each resolve to `{ status: 'unavailable', reason }`. The pool never throws.
  - If the worker cannot start (addon will not load in a worker, missing file, DB will not open), the pool logs once and stays inline: the same ranking on the main thread, which is the old behaviour.
  - No database path yet: that one job runs inline and the next tries the worker again.
  - An idle worker is stopped after 30 s, so nothing stays resident between runs that are 10 minutes apart.
  - `studioWorkerData(dbPath, limit)` returns null for a missing or non-absolute path (`:memory:`). It maps better-sqlite3 to `app.asar.unpacked`.
- `electron/sampleScout/sampleInsight.ts`: new optional `rank(projectId, manifest, signal)` dep. Without it, it runs the same `rankInsightSamples` inline on `library()`, so the existing tests and callers are unchanged. `reset()` aborts the in-flight ranking through an `AbortController` and replaces it. The existing generation check after the `await` means a ranking that finishes after a reset or account switch sends nothing. An `unavailable` or thrown ranking is logged and sends nothing, and it does not burn the tempo/key signature.
- `electron/main.ts`: creates `sampleRankPool` (worker data from `getDb().name`, inline fallback `getSampleLibraryFiles` + `rankInsightSamples`). It passes `rank` to `createSampleInsight` and closes the pool on `before-quit`.
- `package.json` `build.asarUnpack`: adds `sampleRankWorker.js`, `sampleRankProtocol.js`, `insightRanking.js`, `sampleScout.js` and `libraryQuery.js` under `dist-electron/sampleScout/`. `node_modules/better-sqlite3/**/*` was already unpacked. I checked with `tsc -p tsconfig.electron.json --outDir <tmp>` that the worker's runtime requires are exactly those files plus `node:worker_threads` and the better-sqlite3 path from `workerData`.

Unchanged: interactive `find_samples` in `agentCommands.ts` (same code, same main-thread read, same ordering and evidence text), `sampleScout.ts`, the DB schema, the agent contract and capabilities.

## Tests

- `electron/sampleScout/sampleRankPool.test.ts` (new, added to `vitest.config.ts`), 10 tests. It transpiles the real worker and its modules into a temp folder, as `analysisPool.test.ts` does. The DB is built by Studio's `initDatabaseForTesting` with the Node-ABI better-sqlite3 from `electron/test-native`. 2,500 deterministic rows.
  - Worker result `toEqual` inline `rankInsightSamples(manifest, id, getSampleLibraryFiles())`, and the inline fallback is never called.
  - **Background vs interactive parity**: the real `find_samples` tool (via `createAgentCommandExecutor` with `getSampleLibraryFiles`) against the worker ranking on the same DB. Every background sample appears in the `find_samples` evidence in the same order, carrying the same `text (provenance: source)` strings. The number of `find_samples` lines with a key or tempo match equals the number of background samples. A mutation check (reversing the worker's order) makes this test fail.
  - One worker is reused across jobs and stopped after idle, and the next job restarts it.
  - DB cannot open in the worker: inline fallback, logged once, mode `inline`.
  - Cancel while running (terminates, fresh worker next), cancel while queued, already-aborted signal.
  - Crash, malformed reply and timeout resolve to unavailable.
  - No DB path runs inline without giving up on the worker. An inline error becomes unavailable.
  - `close` settles queued and running jobs. Reply shape checks. asar path mapping.
- `electron/sampleScout/sampleInsight.test.ts`, 3 new tests (13 total):
  - With `rank`: the event is identical to the inline path and `library()` is never read on the main thread.
  - Reset aborts the signal, and a ranking that still resolves after the account switch sends nothing. The new account gets a fresh signal and its hint.
  - `unavailable` and thrown rankings send nothing, and a later trigger looks again.

Results: see the reply. `npx vitest run electron/sampleScout electron/packagingHygiene.test.ts`: 73 passed. Both `tsc --noEmit` projects are clean.

## Limitations and risks

- **Native addon in a worker inside the packaged Mac app has not been verified here.** It works in this container with the Electron 31 binary as Node and the Electron-ABI addon (that is the "after" benchmark). better-sqlite3 11.9.1 is context-aware. If it fails on the Mac, the pool logs `[sample-insight] the ranking worker could not start (...)` once and ranks inline. The results are correct, but you get the old 100+ ms stall.
- `find_samples` still reads and ranks on the main thread (about 38 ms + 60 to 90 ms at 20k rows). The producer is waiting on that one, but it still blocks IPC. A follow-up could route it through the same pool once the worker is proven on the Mac. The ranking would be identical, and the parity test already covers it.
- The worker holds a second, read-only SQLite connection only while it is alive (up to 30 s after a job). In WAL mode it does not block Studio's writes.
- A row written between Studio's last change and the worker's read is seen by whichever read happens later. That is the same as any two reads.

## Native acceptance (Mac tester)

1. `npm run build:electron && npm run dist` (or your usual packaged build). Check that `Wavi.app/Contents/Resources/app.asar.unpacked/dist-electron/sampleScout/sampleRankWorker.js` exists.
2. Launch with a library of several thousand samples indexed. Open an Ableton project with a tempo and key set, save it, and wait about 3 s.
3. In `main.log`, check that there is **no** line `the ranking worker could not start`. If there is one, note the reason in it.
4. When the library fits, a sample hint appears in the composer as before. The hint should be the same as a `find_samples` request for that project with no role.
5. While the hint is computing, drag the window and type in the composer. There should be no hitch.
6. Sign out or switch account within 3 s of saving. No sample hint should appear for the previous account.

## Real-app check (integration)

Desktop e2e on this branch, real Electron app with a loopback mock and isolated HOME: exit 0, 28 commands (23 verified, 2 need detail, 3 approvals).
- The sample hint now comes through the worker and reads the same as before: "2 samples in your library fit Glass Harbor (tempo 92 BPM, observed): Kick Punchy 92 BPM.wav, Shaker Loop 92 BPM.wav. Details?".
- The app log has no "ranking worker could not start" line, so the worker ran and the main-thread fallback was not used.
