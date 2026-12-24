# Mix integration: Mix Check and new-bounce hints

Branch `feature/mix-integration`, stacked on `feature/assistant-integration` (Studio #36). It merges:
- `feature/mix-check` (report: `docs/continuation/mix-check.md`)
- `feature/bounce-watch` (report: `docs/continuation/bounce-watch.md`)

## Integration changes
- The phone can run `check_mix` and `compare_mix_to_reference` as read-only remote tools.
- A new-bounce hint goes away once its command runs, whether it was typed or clicked. Before this fix, the hint kept asking after the mix had been checked.
- `e2e/assistant.e2e.cjs` now writes a clipped 10 second bounce while Studio is open. It checks that the hint appears, then runs three mix commands.

## End to end, real app
- **Live bounce:** written while Studio was open, it showed the hint "New bounce in Glass Harbor: Glass Harbor Mix v3.wav. Check it?" (`docs/screenshots/e2e-bounce-hint.png`).
- **"Check the latest mix":** picked that file and said why, then reported:
  - -2.9 LUFS and +0.0 dBTP.
  - Spotify will turn it down about 11.1 dB.
  - It found the clipped runs.
- **"Is this mix ready for Spotify?":** gave the same measurements against Spotify's -1 dBTP recommendation.
- **"Compare my mix to Pad Warm Loop 140":** gave loudness-matched differences and said a comparison shows differences, not which is better.
- Transcript: `docs/continuation/e2e-transcript.txt`.

## Tests
- Full suite: 115 files, 2176 tests, all pass.
- Both `tsc` configs are clean.

## Contract changes
- New tools: `check_mix` and `compare_mix_to_reference`, both read-only.
- New permission: `read_indexed_audio`.
- `docs/ACTIONS_CONTRACT.md` is updated.
- Remote: both tools are on the read-only list.

## Limitations
- Analysis runs in the main process: about 5 s for a 10 minute stereo file. A worker is the next step.
- True peak uses a 48-tap windowed sinc, not the exact BS.1770 Annex 2 table.
- Platform figures are references, each with its source.
- MP3, AAC and FLAC are refused rather than guessed.

## Native acceptance (Mac)
1. Render a mix from Ableton or REAPER into the project's Bounces folder while Studio is open. Expect the hint.
2. Click the hint, then run it. Expect the hint to go away.
3. Compare the LUFS and true peak with a meter you trust, such as Youlean or the DAW's own meter. Expect agreement within about 0.5 LU and 0.3 dB.
4. Say "Is this mix ready for Spotify?" to the companion. Expect the same receipt.
