# Continuation: Mix Check

Branch `feature/mix-check` (based on `feature/assistant-integration`). Read-only: Mix Check measures the producer's own rendered audio that Studio has already indexed. It never generates, alters or writes audio, never reads a path a caller typed, makes no network calls and has no native dependencies. Receipts report measurements and what a platform's published loudness normalisation will do with them. They never say a mix sounds good or that a reference is better.

## What shipped

- `electron/mixCheck/analysis.ts` (pure TypeScript, `node:fs` only)
  - Containers: RIFF WAV (PCM 8/16/24/32-bit int, 32/64-bit float, `WAVE_FORMAT_EXTENSIBLE`, LIST and other chunks skipped, odd-size padding honoured, a data size larger than the file is clamped with a note), AIFF (8/16/24/32-bit) and AIFC with `NONE`, `sowt` (little-endian) or `fl32`.
  - Refusals with a reason (`unsupported`): MP3, AAC/M4A, FLAC, Ogg and RF64 are named from their magic bytes; unknown content says it could not be identified; compressed AIFC, non-PCM WAV codes (ADPCM etc.), more than 2 channels, sample rates outside 8 to 384 kHz, files over 1 GB (`maxBytes`) and audio over 30 minutes (`maxDurationSeconds`). Missing or unreadable files are `unavailable`.
  - Streaming: the data chunk is decoded 65,536 frames at a time; only 100 ms loudness sums (one number per 100 ms) and filter state are kept. A 10 minute 48 kHz 24-bit stereo noise file measured in about 5.3 s in this container with no measurable heap growth.
  - Loudness, ITU-R BS.1770-4: K-weighting derived per sample rate (the libebur128 formulation), 400 ms blocks with 75% overlap, absolute gate -70 LUFS, relative gate -10 LU. Momentary max (400 ms), short-term max (3 s, 100 ms hop) and loudness range per EBU Tech 3342 (short-term values, -70 absolute and -20 LU relative gates, 95th minus 10th percentile). Silence or audio shorter than one block returns `integratedLufs: null` with `unavailableReason`.
  - Peaks: sample peak dBFS; true peak dBTP with a 4x polyphase interpolator (48 taps, 12 per phase as in BS.1770-4 Annex 2, Kaiser-windowed sinc, each phase normalised to unity DC gain). Blocks that cannot exceed the current peak are skipped exactly, which keeps music fast. State carries across chunks; results are identical for any chunk size (tested).
  - Clipping: runs of 2 or more consecutive samples on the same full-scale rail (int: the top or bottom code; float: |x| >= 1.0). A single full-scale sample is not counted.
  - DC offset per channel (mean). Stereo: correlation `sum(LR)/sqrt(sum(L^2) sum(R^2))`, side-to-mid energy, effectively mono when side is 40 dB or more below mid.
  - Band balance on the mid signal with fourth-order Butterworth filters: low end (<120 Hz), low-mids (120 to 500), mids (500 Hz to 2 kHz), upper mids (2 to 6 kHz), highs (>6 kHz), each as dB of share of total band energy. Shares are level independent, so two files' bands are already loudness matched.
  - Exports: `analyzeMixFile(filePath, options?)`, `analyzeMixBuffer(buffer, options?)`, `kWeightingFilters(sampleRate)`, types `MixAnalysis`, `MixAnalysisFailure`, `BandEnergy`.
- `electron/mixCheck/targets.ts`: Spotify (-14 LUFS, -1 dBTP, quieter tracks turned up only within peak headroom), Apple Music (-16, -1), YouTube (-14, -1, never turned up), Tidal (-14, -1, never turned up), Amazon Music (-14, -2, never turned up), EBU R128 (-23, -1) and a "loud master (club or CD)" note (no standard; -9 to -6 LUFS is common practice). Every entry carries a `source` sentence and is labelled a normalisation reference, not a rule. `targetOutcome()` writes the playback sentence ("Spotify will turn this down about 5.8 dB (-8.2 LUFS measured, -14.0 LUFS reference).", "Spotify will turn this up only if loudness normalisation allows: the peaks leave room for about 3.0 of the 6.0 dB...", "YouTube does not turn quieter tracks up, so...") and the peak sentence against the platform's recommendation.
- `electron/mixCheck/mixCheck.ts`: the two tools.
  - Render picking (`pickLatestRender`, `renderReason`): indexed audio not marked missing whose name has mix, mixdown, master, mastered, bounce, bounced, premaster, render, rendered or final; or whose `role` column is `mix`/`master` (from `classifier.ts`); or that sits in a Bounces, Renders, Mixdowns, Masters, Exports or Mixes folder. Names with reference, ref, stem or stems, `role` reference/stem, and anything under a Stems folder are excluded. Newest by indexed `modified_at`. If newer renders are MP3/M4A/FLAC the newest WAV/AIFF is checked and the summary names what was skipped; if only compressed renders exist the answer is `unsupported`.
  - Path rule: `file` and `reference` only select among indexed rows (id, exact normalised indexed path, file name, name without extension; references also match the leading or whole words of a name). The row's own `file_path` is what gets opened. An unmatched string, a path outside the project, `../` tricks or a library file passed as the project `file` is `not_found` and nothing is read (tested with a spy on the analyser).
- `electron/agentCommands.ts`: `check_mix` and `compare_mix_to_reference` in `AgentCommand`, `mixCheck?: MixCheckDeps` dependency, session-change check after the await, verified receipts carry `filePath` (the measured mix).
- `electron/main.ts`: `mixCheck` dependency wired to `getFilesByProject` (project files, with `modified_at`) and `getSampleLibraryFiles` (whole library).
- `src/lib/agentIntent.ts`: `matchMixCheckIntent`, called from `matchAgentIntent` after the workflow block and before plugin recipes.
  - `check_mix`: "Check the latest mix" (exact `{ tool: 'check_mix' }`, the composer chip phrase), "Check my master", "Measure the latest bounce", "Is my master too loud?", "How loud is the master?", "What is the loudness of my master?", "Check the mix for clipping", "Is the mix clipping?", "Check for clipping", "Mix check".
  - `check_mix` with `target`: "Is this mix ready for Spotify?" (`spotify`), "Is it ready for Apple Music?", "Is my master loud enough for YouTube?", "Check the master for Tidal", "Is the master ready for club?". An unknown destination asks which platform. "Is this ready for release" still goes to the release workflow.
  - `compare_mix_to_reference`: "Compare my mix to Midnight City", "Compare the master against “Blinding Lights.wav”", "How does my mix compare to X". "Compare the mix with the reference" and "...to the reference track" ask which reference.

## Receipt shape

Summary (short sentences), for example:

> Picked Night Drive Master v3.wav: the newest of 5 indexed renders (name says “master”), modified Dec 23, 2026, 4:12 PM. Skipped newer Night Drive Master v4.mp3: not WAV or AIFF. It measures -1.0 LUFS integrated, true peak -1.0 dBTP, loudness range 0.0 LU. Spotify will turn this down about 13.0 dB (-1.0 LUFS measured, -14.0 LUFS reference). Left and right are effectively identical: this is mono in a stereo file. These are measurements against published references; Wavi does not judge how the mix sounds.

Evidence lines carry the raw numbers: `picked | ...`, `file | path | format`, `integrated | -1.00 LUFS (ITU-R BS.1770-4, gated)`, `short-term max`, `momentary max`, `loudness range`, `sample peak`, `true peak | ... (4x oversampled)`, `clipping`, `dc offset`, `stereo`, `bands`, `note | ...`, `target | Spotify: -14 LUFS, -1 dBTP. Reference, not a rule. Source: ...`, `playback gain | ...`. The comparison adds `reference | path`, `integrated delta`, `true peak delta`, `loudness range`, `band deltas (loudness matched)`, `correlation`, then both files' full evidence prefixed `mix` and `reference`.

Findings phrased as fact plus a suggestion: clipped runs ("if that is not intended, lower the limiter ceiling or master output and re-render"), DC offset of 0.001 or more, negative correlation ("parts of the mix cancel when summed to mono. Check it in mono"), mono in a stereo file. Without a `target`, Spotify is used as the stated reference, and a true peak above -1 dBTP is mentioned.

## Contract changes (additive)

- `agentCommandSchemas`: `check_mix {projectId, file?: text(1024), target?: text(40)}`, `compare_mix_to_reference {projectId, reference: text(1024), file?: text(1024)}`.
- Permissions: `check_mix` `read_project`, `read_indexed_audio` (new name); `compare_mix_to_reference` adds `read_sample_library`. Result statuses for both: `denied`, `not_found`, `unavailable`, `ambiguous`, `verified`, `unsupported`.
- `docs/ACTIONS_CONTRACT.md`: two snapshot entries after `check_plugin_recipe`, two tool-table rows.
- `electron/bridgeSecurity.test.ts`: 5 new argument variants; agent dispatch count 31 -> 36.
- Not added to `WORKFLOW_TOOLS`, so `run_workflow` permissions are unchanged. Not added to the remote receiver's phone allowlist (out of scope).

## Tests

- `npx vitest run electron/mixCheck/analysis.test.ts electron/mixCheck/mixCheck.test.ts`: 34 passed (both added to `vitest.config.ts`). WAV and AIFF buffers are generated in `electron/mixCheck/__tests__/wavFixture.ts` (test-only; `__tests__` is excluded from packaging).
  - Calibration: 0 dBFS 997 Hz sine in one channel and as a mono file reads -3.01 LUFS (BS.1770-4 calibration point); the same sine in both channels reads 0.0 LUFS (channel energies sum). Level tracking (20 dB down reads 20 LU lower), relative gate, LRA of a 12 LU step (11 to 13), silence gated, chunk-size independence.
  - Inter-sample peak (fs/4 sine at 45 degrees: true peak about 3 dB above sample peak), square wave clip runs and true peak above 0 dBFS, single full-scale sample not counted, true peak across chunk boundaries, correlation -1/+1/~0, DC offset, band placement, 16/24/32-bit int, 32-bit float, extensible int and float, float above full scale, AIFF/AIFC sowt/NONE, MP3/FLAC/M4A/unknown/compressed AIFC/ADPCM refusals, 6 channels, size and duration caps, file on disk read in 1000-frame chunks, missing file and directory.
  - Tools: render reasons, picked-file explanation including the skipped MP3, `not_found` with no render, `unsupported` when only compressed renders, check with Spotify and YouTube targets, path refusal without reading (spy), missing on disk (`local_status` and real ENOENT), unknown target, unknown project, clipping/DC/polarity findings, action boundary validation, comparison wording and evidence, default latest render, unknown, outside-path, ambiguous and self references, target outcome sentences.
- `npx vitest run src/lib/agentIntent.test.ts`: 95 passed (full file, 6 new Mix Check tests).
- `npx vitest run electron/bridgeSecurity.test.ts electron/agentCommands.test.ts electron/sampleScout/sampleScout.test.ts electron/remoteReceiver.test.ts electron/workflows/workflows.test.ts electron/pluginRecipes/recipe.test.ts electron/packagingHygiene.test.ts`: all pass (350 tests together with the files above).
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- Full `npx vitest run`: 1869 passed, 1 failed (native-sqlite guard), 15 files fail to load (better-sqlite3 in this container). Known and unrelated.

## Limitations and open risks

- The brief said a 0 dBFS 997 Hz stereo sine reads about -3.01 LUFS. Per BS.1770-4 that figure is for the tone in ONE channel; in both channels it reads about 0 LUFS because channel energies add. The tests assert the spec.
- Mono files follow BS.1770 literally (one channel, weight 1.0), so they read about 3 dB lower than the same audio as dual-mono stereo. The receipt says so in a note. Platforms may treat mono differently.
- Analysis runs in the Electron main process. It awaits every chunk read, so the UI keeps breathing, but a long dense file is several seconds of CPU there. Moving `analyzeMixFile` into a worker thread is a clean follow-up (it is pure and takes a path).
- True peak uses a windowed-sinc interpolator, not the exact Annex 2 coefficient table; it is within a fraction of a dB in the passband and less accurate very close to Nyquist, as any 48-tap 4x design is. Above 96 kHz 4x is more than BS.1770 requires.
- Platform numbers are as published or widely reported and change over time; every receipt cites its source and calls them references. YouTube, Tidal and Amazon behaviour for quieter tracks is reported, not documented by those platforms in detail.
- Render picking relies on names, the classifier role and folder names. A file named like "Vocal Final.wav" counts as a render; the receipt always says why a file was picked, so a wrong pick is visible.
- `getSampleLibraryFiles` caps at 20,000 rows (newest first), so a very large library can miss an old reference; the answer is then `not_found`, not a wrong file.
- No MP3/AAC/FLAC decoding by design. No remote or phone wiring and no Swift; the lead engineer integrates those.

## Native acceptance (Mac)

1. Index a project whose folder holds a bounce, for example `Song Master v2.wav` (24-bit 48 kHz) and an older `Song Mix v1.wav`, plus a `Stems/` folder.
2. In the Agent composer, select the project and type "Check the latest mix". Expect a Verified receipt that starts "Picked Song Master v2.wav: the newest of 2 indexed renders (name says “master”)" and gives LUFS, true peak, LRA and a Spotify sentence. Open the execution receipt and check the evidence lines.
3. Cross-check the integrated LUFS and true peak against a meter you trust (for example Youlean Loudness Meter or Logic's Loudness Meter) on the same file: expect agreement within about 0.1 LU and 0.2 dB.
4. "Is this mix ready for Spotify?" and "...for Apple Music?": the playback sentence names the platform and the gain; nothing says the mix sounds good.
5. Bounce an MP3 of the same song with a newer time: "Check the latest mix" still checks the WAV and says it skipped the MP3. "Check Song Master v2.mp3" style requests answer `unsupported`.
6. Move the WAV out of the folder (or delete it) and ask again: `unavailable`, with a restore or re-render hint.
7. Add a reference track to a watched sample folder, then "Compare my mix to <its name>": the receipt gives LU and true peak deltas, loudness matched band differences, correlation, and ends "A reference comparison shows differences, not which is better." "Compare the mix with the reference" asks which reference.
8. Type a path outside the library through the bridge (`check_mix` with `file: "/etc/hosts"`): `not_found`, and nothing is read.
9. Turn off Wi-Fi: everything above still works.
