# Remote mix integration: stem pack check and phone commands without a click

Branch `feature/remote-mix-integration`, stacked on `feature/delivery-integration` (Studio #68). It merges:
- `feature/stem-check` (report: `docs/continuation/stem-check.md`)
- `feature/remote-poll` (report: `docs/continuation/remote-poll.md`)

## End to end, real app
**Desktop run:** 25 commands. 21 verified, 2 approvals made, 2 needing detail.
- "Are my stems ready to send?" returned: "Checked 4 stems in “Stems” ... 1 of 8 checks fails: clipping (Drums.wav, 110 runs). All 4 measured stems are mono."
- Take review still counts the same 4 takes, so the new Stems folder does not leak into it.
- Screenshot: `e2e-stem-check.png`.

**Phone run:** all checks pass.
- Phone commands queued with no click ran through the background poll in about 4 to 6 s.
- Settings > Remote shows "Listening for phone commands (checked N s ago)". Revoking the last assistant pairing shows "Paused: no active pairing".
- `check_stems` and `check_delivery` both run from the phone.
- 0 of 19 receipts sent to the backend contain the home folder path.
- Screenshot: `e2e-remote-listening.png`.

## Tests
- Full suite: 124 files, 2511 tests, all pass.
- Both `tsc` configs are clean.
- Companion (`feature/companion-stem-check`): 15 Swift tests pass, and `intent-corpus.json` has 100 rows with 0 mismatches.

## Contract changes
- New read-only tool `check_stems {projectId, folder?}`. It is on the phone allowlist.
- New IPC `remote:pollStatus`. It reads in-memory status only.
- The background poll uses only the existing `list-sessions`, `poll-commands` and `ack-command` calls.
- Backend ask, recorded in `REMOTE_AGENT_CONTRACT.md`: update `last_seen_at` when the phone queues a command or opens `/remote`, so an idle poll speeds up.

## Limits
- After 3 quiet minutes, the phone's first command can take up to 30 s.
- After a 401, the poll waits for a sign-in.
- Stem folders can be chosen only through the typed `folder` argument, not by voice.
- A stem that opens with quiet noise above -60 dBFS counts as starting on time.

## Native acceptance (Mac plus phone)
1. Pair a real phone, lock the Mac's screen without sleeping it, and queue "Check the stems" from the phone. It should run within about 30 s without touching the Mac.
2. Put the Mac to sleep and wake it. Settings > Remote should resume listening and run anything queued.
3. Export stems from Ableton and from Logic into a `Stems` folder, and ask "Are my stems ready to send?". Compare the lengths it reports with the DAW.
