# Delivery integration: Delivery Check and the phone remote end to end

Branch `feature/delivery-integration`, stacked on `feature/handoff-integration` (Studio #51). It merges:
- `feature/delivery-check` (report: `docs/continuation/delivery-check.md`)
- `feature/remote-e2e` (report: `docs/continuation/remote-e2e.md`)

## End to end, real app
**Desktop run** (`e2e/assistant.e2e.cjs`): 24 commands. 20 verified, 2 approvals made, 2 needing detail.
- "Is this master ready to deliver?" gives "3 of 9 checks fail: mono (stereo expected), clipping (8800 runs) and true peak (+0.0 dBTP, limit -1.0)". It also gives 2 warnings: 16-bit, and a possibly truncated tail.
- "Is the bounce ready to send to mastering?" gives 1 fail (clipping) and 4 warnings: 16-bit, headroom, limiting signs and the tail. Dither is unknown.
- Screenshots: `e2e-delivery-distribution.png` and `e2e-delivery-mastering.png`. The mastering screenshot predates the "1 of 9 checks fails" grammar fix.

**Phone run** (`e2e/remote.e2e.cjs`): all checks pass.
- A mock phone pairs from Settings > Remote, then runs these read-only tools through Studio's executor: check_mix, compare_mix_versions, review_takes, check_delivery, find_samples and preview_session_report.
- No approval token reaches the phone. Writes and smuggled tokens return `requires_desktop`, and no file is written.
- Refused: unknown tools, tools outside the allowlist, bad project ids, extra payload keys, a pairing without the right scope, and a revoked pairing.
- 0 of 17 receipts sent to the backend contain the home folder path.
- Screenshots: `e2e-remote-paired.png` and `e2e-remote-activity.png`. Transcript: `e2e-remote-transcript.txt`.

## Fixes found by the runs
- **Receipts sent absolute local paths to the backend**, which put the OS account name in the cloud record. Receipts and refusal messages now replace the home folder with `~`. The local Activity log keeps full paths.
- **A loud final 50 ms** could be a cut-off render or a deliberate hard stop. It is now a warning that says so, not a fail.
- **Headline grammar:** "1 of 9 checks fails".

## Tests
- Full suite: 122 files, 2458 tests, all pass.
- Both `tsc` configs are clean.
- Companion (`feature/companion-delivery-check`): 13 Swift tests pass, and `intent-corpus.json` has 96 rows with 0 mismatches.

## Contract changes
- New read-only tool `check_delivery {projectId, file?, preset?}`, with presets `distribution`, `label` (an alias) and `mastering_handoff`. It is on the phone allowlist.
- Phone receipts redact the home folder to `~`.

## Limits
- Delivery guidance is a set of common norms, not any distributor's contract.
- Paths outside the home folder, such as external drives, are still sent as they are.
- The web `/remote` page and its real endpoints are not tested here.
- This build has no background poll: a phone command runs when Studio checks for pending commands.

## Native acceptance (Mac plus phone)
1. Render a 24-bit stereo master with -1 dBTP of headroom. Ask "Is this master ready to deliver?" and expect all checks to pass, with dither unknown only on the mastering preset.
2. Pair a real phone from Settings > Remote. From the phone's `/remote` page, ask for a mix check and a delivery check. Confirm the receipts match the desktop and show `~` instead of `/Users/<you>`.
3. From the phone, ask to write session notes. The phone should say it needs the desktop.
