# Continuation: samples and phone hand-off integration (slice 9)

Branch `feature/samples-handoff-integration`, from `feature/phone-assistant-integration` (5b4109f), merging:

- `feature/proactive-samples`: Studio ranks the producer's own indexed library against the project's tempo and key, after a settled save or a measured bounce. When at least 2 samples fit, it sends a quiet hint, which ranks below every other hint, and adds a `samples` entry to "What did Wavi notice?". Nothing is downloaded, generated or moved.
- `feature/phone-desktop-handoff`: a phone request that needs the computer (saving a session note, a link, a hand-off workflow with an approval step) is kept in memory as a "From your phone" item. Choosing it opens the normal desktop preview, and nothing writes until the usual approval.

## Integration

The only conflict: both slices add a reset next to `insightLog.reset()` on account switch. Both resets were kept.

## Verified here

- tsc is clean on both configs.
- Full suite: 131 files, 2683 tests pass.
- Phone e2e (real app, loopback mock, isolated HOME): ALL PASSED, 47 checks.
  - `write_session_report` from the phone answers "Saved for your computer: open Wavi Studio to review and approve." with no token or preview.
  - The desktop composer lists it under "From your phone".
  - 0 of 26 receipts leak the home path.
- Desktop e2e: 28 commands, 23 verified, 2 need detail, 3 approvals.
  - The sample hint reads "2 samples in your library fit Glass Harbor (tempo 92 BPM, observed): Kick Punchy 92 BPM.wav, Shaker Loop 92 BPM.wav. Details?".
  - "What did Wavi notice?" lists 5 things, including the samples.
- e2e fix: the sample step dismissed only one bounce hint and failed silently. Two bounces land, so it now dismisses until the sample hint shows, and logs `SAMPLE-HINT-MISSING` if it never does.

## Native acceptance (Mac, for Devin)

1. Set a 92 BPM tempo in a Live set, save it, and have two 92 BPM loops in the library folder. Within a few seconds Studio offers "2 samples in your library fit ...". "Details?" runs Sample Scout.
2. From the phone, ask to save a session note. The phone says it is saved for the computer. On the Mac, the composer shows it under "From your phone". Choosing it shows the note preview, and nothing is written until Approve.
3. Revoke the phone's pairing, then choose a waiting item. It still only opens the preview.

## Limitations

- Sample ranking runs on the main process over up to 20,000 library rows and has not been profiled on a large library.
- Live 12 sets often omit the key, so most Ableton sample hints are tempo-only.
- Waiting phone items are forgotten on restart, sign out and account switch. The phone is not told whether an item was approved, dismissed or expired.
- Opening the DAW, playing a section and other requests that act without a preview are not saved. They stay plain `requires_desktop`.
- The web backend must show `waiting_message` (see docs/REMOTE_AGENT_CONTRACT.md).
