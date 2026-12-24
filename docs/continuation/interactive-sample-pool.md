# Continuation: interactive find_samples on the sample rank worker

Branch `feature/interactive-sample-pool`, based on `40ce9e8`. Uncommitted, for review. Follows `sample-ranking-off-main.md`.

## Why

The previous slice moved the background Sample Insight ranking to a worker. The interactive `find_samples` tool still read up to 20,000 library rows and ranked them on the Electron main process, about 100 ms of stall per call (measured below). Every IPC message and window event waited behind it, including the composer the producer had just typed into.

## Measured numbers

Benchmark: `bench-find/bench-find.ts` in the session scratchpad (outside the repo). A 20,000-row library built by Studio's `initDatabaseForTesting` with the realistic fixture from the previous slice, project with tempo 140 and key Am. It runs the real `createAgentCommandExecutor` `find_samples` and measures the longest gap between 1 ms ticks while the call is in flight (the worst main-thread stall), 30 runs after warm-up. Electron 31.7.7 as Node (`ELECTRON_RUN_AS_NODE=1`), Linux container, 4 cores. Two runs after the change; the table shows the first, the second agrees within noise.

| What, 20,000 rows | Before (main thread) | After (worker) |
| --- | --- | --- |
| Stall, no role | median 111 ms, p95 126 ms | median 2.1 ms, p95 4.3 ms |
| Stall, role "kick" | median 76 ms, p95 88 ms | median 4.4 ms, p95 7.8 ms (2nd run 3.2 / 8.0) |
| Stall, first call after launch | 160 ms (no role) | 3.4 ms (worker start included) |
| Wall time to receipt, no role | median 156 to 178 ms | median 155 ms (warm), 309 ms (cold worker) |
| Idle ticker baseline | median 1.9 ms, p95 3.7 ms | same machine, 1.5 to 2.0 ms median |
| Receipt identical to inline | | yes, both cases (`JSON.stringify` equal) |

The before row is the unmodified `40ce9e8` code. The after inline runs of the same script (now the fallback path) measured 98 to 101 ms median, the same as before. Wall time is unchanged; the producer still waits about 150 ms for the answer, but Studio keeps answering while they do. The role "kick" stall is a little above idle because the manifest object and the evidence lines are structured-cloned; still well under one 16 ms frame.

## What shipped

- `electron/sampleScout/findSamplesRanking.ts` (new): `findSamplesInLibrary(request, library)`. The find_samples body that was inline in `agentCommands.ts`, moved verbatim: library check, `sessionContextFromManifest`, `scoutSamples`, `scoutSummary`, `candidateEvidence`. Returns `no_library` or `scouted` with the exact summary and evidence strings. No I/O.
- `sampleRankProtocol.ts`: `FindRequest`, `FindOutcome`, `isFindOutcome` (parent checks the reply), `isFindSamplesRequest` (worker checks the request).
- `sampleRankWorker.ts`: handles `find` messages alongside `rank`, reading the library on its own read-only connection as before.
- `sampleRankPool.ts`: new `find(request)`.
  - Priority: a find job goes ahead of every queued background job, behind earlier find jobs. A background job already running is left to finish (about 150 ms): cancelling it would terminate the worker, and a fresh worker costs about 300 ms to start.
  - Timeout: `interactiveTimeoutMs`, default 5 s, counted from the request (queue time included), so a wedged background job cannot hold the producer for its 30 s timeout.
  - Fallback: on that timeout, a crash, a malformed reply, or a worker reply of `unavailable` (its read failed), the request runs on the main thread with `inlineFind` and the pool logs once (`[sample-scout] find_samples ran on the main thread because ...`). Later requests still try the worker first. When the worker cannot start at all, the existing inline mode covers find too.
  - Background jobs are unchanged: timeout, crash or malformed still resolve `unavailable` and Sample Insight sends nothing.
  - `close()` settles a pending find as `unavailable` ("Studio is shutting down.").
- `agentCommands.ts`: new optional `findSamples` dep. Order on the main thread: role refusal (unchanged text), manifest read, post to the pool, then: `no_library` returns the same unavailable text, a session change returns denied, an empty evidence list returns not_found with the summary, otherwise the same receipt. Without `findSamples`, the old inline order is kept exactly (library read and empty-library refusal before the manifest).
- `main.ts`: `inlineFind` on the pool (`findSamplesInLibrary` on `getSampleLibraryFiles()`), and `findSamples: request => sampleRankPool.find(request)` on the executor. `sampleLibrary` stays wired.
- `package.json` `build.asarUnpack`: adds `dist-electron/sampleScout/findSamplesRanking.js` (the worker requires it).

No contract change: same tool, schema, capabilities and permissions. The phone path (`REMOTE_READ_ONLY_TOOLS` in `remoteReceiver.ts`) calls the same executor and is unchanged.

## Tests

- `electron/sampleScout/findSamplesPool.test.ts` (new, in `vitest.config.ts`), 10 tests. Real worker transpiled to a temp folder, real Studio databases (2,500 rows, and one with nothing outside the project), Node-ABI better-sqlite3.
  - Parity, byte for byte (JSON): a verbatim copy of the pre-change find_samples body (the oracle), today's inline executor, and the executor through the worker, for 13 fixtures: role given, role canonicalised ("Vocal Chops"), role with a limit, role with nothing that fits, no role, unknown role, no tempo and no key, key only, tempo only, project unreadable, no manifest reader, empty library, empty library with a role. The fallback is never called. It also checks the fixtures cover observed and inferred evidence, the refusal text and the empty-library text.
  - Mutation: three perturbed worker builds (reversed evidence, provenance observed to inferred, a trailing space in the summary) each fail the parity suite on the worker side only. Also checked by hand: editing `sampleRankWorker.ts` to flip provenance fails 2 tests (parity and phone); reverted.
  - Worker cannot open the DB: inline, receipts equal the oracle, logged once.
  - Session change while the worker ranks: denied. Empty library under the same race: the empty-library refusal, as before.
  - Phone: a `StudioRemoteReceiver` with the real executor, for role "kick", no role and unknown role. The acks sent to the server are identical through the worker and inline, and the receipt equals the oracle.
  - Pool: find runs ahead of two queued background jobs and behind an earlier find, a running background job finishes first, one worker throughout. Timeout falls back inline, logs once, terminates the worker, and the next request uses a fresh worker. The timeout counts from the request while a background job hangs. Crash, malformed and unavailable replies fall back inline; the same failures on background jobs stay unavailable. Close settles pending finds.
- `sampleRankPool.test.ts`: transpiles `findSamplesRanking` too. The cancel test now warms the worker first; under a loaded parallel run the abort could land during worker startup, when there is nothing to terminate (seen once in this slice, unrelated to the change).

Results: see the reply.

## Limitations and risks

- With the worker, the project manifest is read before the library, so a producer with no indexed samples now waits for the manifest read before getting the same "has not indexed any audio" refusal. Inline keeps the old order.
- A session change while the worker ranks now returns denied; before, ranking was synchronous so that window did not exist.
- A running background job is not pre-empted. Worst case the producer waits for it (about 150 ms at 20,000 rows) plus their own ranking.
- If the worker wedges, the producer waits up to 5 s before the inline answer.
- Native addon in a worker in the packaged Mac app: same caveat as the previous slice. If it does not start, both paths log once and run inline with correct results.

## Native acceptance (Mac tester)

1. Packaged build. Check `Wavi.app/Contents/Resources/app.asar.unpacked/dist-electron/sampleScout/findSamplesRanking.js` exists beside `sampleRankWorker.js`.
2. Library of several thousand samples indexed, an Ableton project with tempo and key open.
3. Ask the assistant "find kicks that fit" and "find samples that fit". Receipts read as before (same files, order, evidence, observed or inferred).
4. While the request runs, drag the window and type in the composer. No hitch.
5. Ask for an unknown role ("find plugins that fit"): the same "Wavi does not know the sample role" refusal.
6. From the paired phone, ask the same sample question. Same answer as on the desktop.
7. In `main.log`: no `the ranking worker could not start` and no `find_samples ran on the main thread` lines.
