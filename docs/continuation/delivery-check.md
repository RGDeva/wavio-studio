# Delivery Check

Branch `feature/delivery-check` (based on `feature/handoff-integration`). Uncommitted; for review.

## What shipped

- `check_delivery {projectId, file?, preset?}`: a read-only agent tool. It checks one indexed
  render against a delivery preset and says exactly which checks fail, from the file header and
  local measurements only. Permission `read_indexed_audio`. It picks the render the way
  `check_mix` does (newest WAV or AIFF render, newer non-WAV renders named as skipped) and the
  receipt says which file and why. It analyses on the worker pool with priority `user`.
- Presets in `electron/mixCheck/delivery.ts`, each a named constant with its thresholds:
  - `distribution` (common distributor guidance, 9 checks): WAV or AIFF; 44.1 kHz or higher;
    16-bit or more (16-bit and 32-bit float warn, 24-bit preferred); stereo; no clipping (runs of
    3 or more full-scale samples); true peak at or below -1.0 dBTP; leading silence 2 s or less
    (below -60 dBFS); no truncated tail (last 50 ms peaking above -20 dBFS warns, since a hard stop looks the same); DC offset
    (warn at 0.001, fail at 0.01).
  - `mastering_handoff` (9 checks): WAV or AIFF; 44.1 kHz or higher; 24-bit or 32-bit float
    preferred; sample peak ideally -3 to -6 dBFS, warn above -1 dBFS; limiting signs as a
    measurement (warn when PLR is below 8 dB and integrated is above -11 LUFS); no clipping;
    leading silence (warn over 2 s); possibly truncated tail (warn) or trailing silence over 10 s (warn);
    dither always `unknown`.
  - `label`: alias for distribution. The receipt says so.
- Each check is pass, warn, fail or unknown with the measured value and threshold. Anything not
  measured is `unknown`, never `pass`.
- Headline: "2 of 9 checks fail: clipping (8800 runs) and true peak (+0.0 dBTP, limit -1.0). 1
  warning: 16-bit (24-bit preferred)." Unknown checks are listed too. The summary ends with
  "Checked against common delivery guidance, not a specific distributor's contract."
- `analysis.ts`: an additive `edges` field (leading and trailing silence, peak and RMS of the last
  50 ms) plus `edgeStats`, `SILENCE_THRESHOLD_DBFS`, `TAIL_WINDOW_SECONDS`. Existing outputs do not change.
  `mixCheck.ts` now exports `chooseMix` and `Picked`. Nothing else in it changed.
- Intents (`src/lib/agentIntent.ts`, `matchDeliveryIntent`, run before Mix Version Compare and
  Mix Check): deliver, delivery, distribution, distributor, label, mastering, "send to mastering"
  route to `check_delivery` with a preset. Platform names ("Is this mix ready for Spotify?") stay
  `check_mix`. "Ready for release" stays the release workflow.

## Contract changes

- `docs/ACTIONS_CONTRACT.md`: new table row and capability snapshot entry (after `compare_mix_versions`).
- `electron/studioActions.ts`: schema (`file` up to 1024 chars, `preset` up to 40), permission, `unsupported` status.
- `electron/remoteReceiver.ts`: added to `REMOTE_READ_ONLY_TOOLS`. `docs/REMOTE_AGENT_CONTRACT.md` list updated.
- `electron/bridgeSecurity.test.ts`: 3 dispatch variants, so the agentCommand count goes from 48 to 51.
- `main.ts` is unchanged: the tool reuses the `mixCheck` dependency (indexed project files).

## Tests and results

- `npx tsc --noEmit -p tsconfig.json`: clean. `npx tsc --noEmit -p tsconfig.electron.json`: clean.
- `npx vitest run electron/mixCheck src/lib/agentIntent.test.ts electron/bridgeSecurity.test.ts electron/remoteReceiver.test.ts`:
  9 files, 450 tests passed. `delivery.test.ts` has 22 tests: fixture WAVs for bit depth, sample
  rate, mono, AIFF, leading silence, a cut-off tail, clipping, true peak, DC offset, each preset,
  unknown checks, the exact headline, render selection, refusal of non-indexed files, the action
  executor schema, the capability entry and the remote allowlist.

## Limitations

- Thresholds are conservative common norms, not any distributor's spec. A specific distributor or label may differ.
- Dither cannot be detected reliably, so it is always unknown.
- Only WAV and AIFF are measured. An MP3 or FLAC returns `unsupported` and asks for a WAV or AIFF bounce.
- Mono fails for distribution. Some distributors accept mono, so the receipt reports what was measured and the preset rule.
- The tail check uses peak level only. A deliberate hard stop at a high level reads as truncated.
- No metadata (ISRC, tags) is read or written.

## Native acceptance (Mac tester)

1. Index a project with a `Bounces/<Song> Master.wav` (24-bit, 44.1 kHz, true peak around -1.5 dBTP, faded ending).
2. Ask "Is this master ready to deliver?". Expect the receipt to name the file and why it was picked,
   "All 9 checks pass." (or listed warnings), and the closing disclaimer.
3. Bounce a 16-bit version with a limiter ceiling at 0 dBFS and the tail cut mid-note. Ask "Check the master
   for distribution". Expect true peak and tail failures and a 16-bit warning, with measured values.
4. Ask "Is the bounce ready to send to mastering?". Expect the mastering handoff checks, headroom as a
   sample peak, and dither listed as unknown.
5. Ask "Is this ready for the label?". Expect the distribution checks with "(label uses the distribution checks)".
6. Ask "Is this mix ready for Spotify?". Expect the existing check_mix receipt, not Delivery Check.
7. From Studio Remote, run the same question. Expect the same read-only receipt and no approval step.
