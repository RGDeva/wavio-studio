# Slice 11 integration: take watch and interactive sample ranking

Branch `feature/takes-pool-integration`, from `feature/sample-ranking-off-main` (Studio #81, 39c0677), with:
- `feature/take-watch` (c69e80d): Take Insight flags clipped, too quiet, very short and inconsistent takes as they land while recording.
- `feature/interactive-sample-pool` (f38f21e): `find_samples` ranks in the sample worker, ahead of queued background jobs.

Both merged without conflicts.

## Checks run on the integration head
- tsc: `tsconfig.json` and `tsconfig.electron.json` are clean.
- Full suite: 135 files, 2725 tests pass.
- Real-app phone e2e (loopback mock, isolated HOME): ALL PASSED. 0 of 26 receipts sent to the backend contain the home folder path.
- Real-app desktop e2e: exit 0, 28 commands (23 verified, 2 need detail, 3 approvals). The hints, in order:
  - "New bounce in Glass Harbor: Glass Harbor Mix v3.wav, -2.9 LUFS, true peak 0.0 dBTP (over -1 dBTP), 8800 clipped runs."
  - "2 samples in your library fit Glass Harbor (tempo 92 BPM, observed): Kick Punchy 92 BPM.wav, Shaker Loop 92 BPM.wav."
  - "New stems in Glass Harbor: 3 files in Stems 2, none of the 8 checks fail, 1 warning: silent stem (Pad.wav, digital silence)."
  - "New Lead Vox take in Glass Harbor: Clipped: Lead Vox take 5." This is the take written while Studio was open, in chunks the way a DAW writes.
  - "What did Wavi notice?" lists 6 things, with the new take first.
- The answers to "What samples would work here?" and "Find me a kick that fits." match the slice 9 run word for word, now served by the worker.
- Neither app log has "ranking worker could not start", so the worker ran and the fallback on the main thread wasn't used.

## Review fixes made during integration
- Take watch: takes already in a folder when Studio first sees it stay quiet. The first real-app run hinted takes 1 to 4, which the fixture wrote just before launch, ahead of the bounce. A regression test fails without the fix.
- Pool cancel test: both branches had fixed the same startup race. The merge keeps the warm-up and waits until the job runs in a ready worker.

## Companion and contract
- No new intent: the take hint's "Details?" fills a Take Review phrase the matcher already routes. There is no Swift change.
- No new tool. `recent_insights` gains the `takes` kind (docs/ACTIONS_CONTRACT.md).

## Native acceptance (Devin, packaged Mac app)
1. Record a take in Logic or Ableton with the input clipping, into a folder Studio already watches. Within about 10 s of stopping, the composer shows "New Lead Vox take ... Clipped: ...". A clean take shows nothing.
2. Add a folder of existing takes. No take hint appears.
3. Ask "Find me a kick that fits" with a 20k-row library. The UI doesn't stall, and the log has no "ranking worker could not start".

## Limitations
- Inconsistent level needs 3 takes of a source measured in this run.
- A stuck worker costs an interactive request up to 5 s before the inline answer.
- Running the native SQLite module in a worker is still unverified in the packaged Mac app.
