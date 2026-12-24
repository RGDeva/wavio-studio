# Continuation: Mix Check analysis worker

Branch `feature/analysis-worker`, based on `feature/mix-integration`. Uncommitted, for review.

## What shipped

Mix Check now measures audio on a worker thread so the main process keeps serving IPC and window events.

- `electron/mixCheck/analysisWorker.ts`: worker entry. Receives `{ id, filePath, options }`, calls the existing `analyzeMixFile` from `analysis.ts` (no DSP copy), posts the result. Posts `{ type: 'ready' }` once its imports have loaded. It checks again that the path is absolute. No Electron APIs, no network, no eval.
- `electron/mixCheck/analysisProtocol.ts`: shared message types, `sanitizeAnalysisOptions` (copies only `maxBytes`, `maxDurationSeconds`, `chunkFrames` as positive finite numbers) and `isAnalysisResult` (checks the reply shape).
- `electron/mixCheck/analysisPool.ts`:
  - `analyzeMixFileOffThread(filePath, options)`: drop-in for `analyzeMixFile`. Same arguments and `Promise<MixAnalysis | MixAnalysisFailure>`. It adds two optional fields, `signal` (AbortSignal) and `timeoutMs`. It never throws.
  - `createAnalysisPool({ concurrency, workerPath, startupTimeoutMs, timeoutFor, log })` for tests and future callers. Concurrency is 1 by default and clamped to 1..2. The queue is FIFO.
  - Timeout per job: 60 s plus 30 s per 100 MB, capped at 15 min (`defaultAnalysisTimeoutMs`). The parent stats the file for the size.
  - A timeout or an abort of a running job terminates that worker; the next job starts a fresh one. An abort of a queued job just drops it. A crash (error or exit) resolves to `{ status: 'unavailable', reason }`, and so does a malformed reply.
  - The parent refuses non-string, relative or NUL-containing paths before any worker starts.
  - Inline fallback: if the worker errors or exits before `ready`, or does not report ready within 10 s, the pool logs once (`console.warn` by default), switches to inline mode for good and runs `analyzeMixFile` on the main thread. You can see this in `pool.stats().mode === 'inline'` and in the injected `log`.
  - `closeDefaultAnalysisPool()` settles pending jobs and stops workers. It is not wired into app quit, because worker threads end with the process anyway.
- `electron/mixCheck/mixCheck.ts`: the default analyser is now `analyzeMixFileOffThread` (the import plus `deps.analyze ?? analyzeMixFileOffThread`). `analysis.ts` is unchanged, so Take Review can keep importing `analyzeMixFile`, or switch with the same one-line change.
- `package.json` `build.asarUnpack`: adds `dist-electron/mixCheck/analysisWorker.js`, `analysisProtocol.js` and `analysis.js`.

## Packaging and why asarUnpack

`tsc -p tsconfig.electron.json` emits `dist-electron/mixCheck/analysisWorker.js` beside the other files (checked with `npm run build:electron`). `files` already includes `dist-electron/**/*`.

The repo already has one worker (`audioMetadata.ts` loads `path.join(__dirname, 'audioMetadataWorker.js')`), and it loads that worker straight from inside `app.asar`. That depends on Electron's asar patching working inside a `worker_threads` thread, which I could not verify from Linux. To avoid that dependency, the three Mix Check worker files are unpacked. `resolveAnalysisWorkerPath()` then swaps `app.asar/` for `app.asar.unpacked/` when the unpacked file exists, so the worker and its `require('./analysis')` load from the real file system. The main process still requires `analysis.js` through asar as normal, because Electron redirects unpacked entries. If unpacking were ever lost, the worker would fail before `ready` and the pool would fall back to inline: slower, but the results are the same. Signing, notarisation and release config are untouched.

## Tests

`electron/mixCheck/analysisPool.test.ts` (added to `vitest.config.ts`). Vitest cannot start a `.ts` worker, so `beforeAll` transpiles the real `analysis.ts`, `analysisProtocol.ts` and `analysisWorker.ts` with the repo's TypeScript (`ts.transpileModule`, CommonJS, ES2020) into a temp folder and points the pool at that `analysisWorker.js`. Crash, hang and bad-start cases use a small plain-JS test worker that delegates normal paths to the compiled `analysis.js`.

What is covered:
- Worker output `toEqual` inline output for 24-bit stereo, 16-bit mono, 32-bit float extensible, AIFF, silence, a file under 400 ms, a non-audio file and a missing file. Options pass through, the AbortSignal is not posted, and invalid paths are refused before a worker starts.
- The queue serialises jobs, in order, on one worker. Concurrency 2 runs two jobs, and 8 is clamped to 2.
- A timeout terminates the worker and the next job gets a fresh one. A crash resolves to unavailable and the worker is replaced. A malformed reply resolves to unavailable.
- Abort works for running, queued and already-aborted jobs. `close` settles pending jobs.
- Inline fallback when the worker file is missing or throws on load (logs once, mode `inline`, same results). The shared drop-in falls back under vitest.
- asar path resolution.
- Responsiveness: a generated 4 minute 16-bit stereo WAV (46 MB) is measured on the worker while a 10 ms `setInterval` runs. Observed: about 2.5 s of analysis, max timer gap about 11 ms, main event-loop utilisation well under 0.3 (the assert is < 200 ms gap and < 0.3 utilisation). For comparison, inline on the same file: max gap about 50 ms but utilisation 0.995. The current code yields between chunks, so timers still fire, but the main thread is saturated for the whole run.

Results:
- `npx vitest run electron/mixCheck/`: 3 files, 50 tests passed (analysisPool 16, about 6 s).
- `npx tsc --noEmit -p tsconfig.json`: clean.
- `npx tsc --noEmit -p tsconfig.electron.json`: clean.
- `npm run build:electron`: the worker JS lands in `dist-electron/mixCheck/`. A plain `node` smoke test of the built pool on its default path gave `mode: 'worker'`, with results identical to inline. I then reverted `dist-electron` (`git checkout dist-electron` plus removing the ignored build output).

## Contract changes

None. There are no new agent tools, capabilities or IPC channels, and the `analyzeMixFile` signature is unchanged.

## Limitations

- If the pool is in inline mode, timeout and abort resolve the promise, but the inline analysis keeps running to completion in the background, because it cannot be interrupted.
- The fallback is sticky for the life of the process. A transient startup failure means inline until restart.
- Each job stats the file once in the parent to size its timeout.
- `audioMetadataWorker.js` still loads from inside asar (not changed, out of scope). If the Mac check below shows that asar loading fails inside workers, that worker is probably failing silently too (it resolves empty metadata). Worth a look.

## Mac acceptance steps (packaged app)

1. `npm run build:mac:qa` (or `npm run build:mac`), then open the built `.app` from `release/`.
2. Check unpacking: `ls "release/mac*/Wavi Studio.app/Contents/Resources/app.asar.unpacked/dist-electron/mixCheck/"` lists `analysis.js`, `analysisProtocol.js` and `analysisWorker.js`.
3. Launch from Terminal so logs show: `"/path/Wavi Studio.app/Contents/MacOS/Wavi Studio"`. Index a project with a 10 minute WAV render and ask the assistant for a Mix Check on it.
4. Expected: no `Mix Check: the analysis worker could not start` line in the terminal. If that line appears, the worker failed and the run was inline. Copy the message in parentheses into the report.
5. While it measures, drag the window, switch tabs and type in the assistant box. The UI should stay smooth with no beachball. Before this change, a 10 minute file froze IPC for about 5 s.
6. The results (LUFS, true peak and the rest) should match a run of the same file on a build from `feature/mix-integration`.
7. Optional: in Activity Monitor, the Wavi Studio main process CPU rises during the measurement but the app stays responsive. A worker shows as extra threads in the same process, not as a new process.
