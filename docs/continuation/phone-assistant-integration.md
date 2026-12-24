# Continuation: phone assistant integration (slice 8)

Branch `feature/phone-assistant-integration`, from `feature/handoff-hints-integration` (8c76f97, which carries the poller test clock fix), merging:

- `feature/phone-insights`: in-memory insight log and the read-only `recent_insights` tool ("What did Wavi notice?"), callable from the phone.
- `feature/phone-free-text`: new remote action `agent_text`. A paired phone sends one sentence, Studio reads it with the composer's own matcher, and main re-checks the answer against the phone's allowlist.

## Integration fix

Free text requires a receipt label for every phone tool, and `recent_insights` arrived without one, so "What did Wavi notice?" typed on the phone would have been refused. It now reads "Understood as: Recent Insights", and that sentence is the first example a phone gets when Studio does not recognize a request.

## Verified here

- tsc is clean on both configs.
- Full suite: 128 files, 2622 tests pass.
- Phone e2e (real app, loopback mock API, isolated HOME): ALL PASSED.
  - Typed "Are my stems ready to send?" ran Stem Check and said "Understood as: Stem Check".
  - Typed "Get this ready for my mix engineer" ran the 4 hand-off steps read-only and saved nothing.
  - A typed share request came back requires_desktop.
  - An unrecognized sentence came back not_understood with examples, and nothing ran.
  - Text with a hidden control character was refused.
  - `recent_insights` named the bounce Studio measured in that run, with no home path.
  - 0 of 26 receipts sent to the backend contain the home path.
- Desktop e2e: 28 commands, 23 verified, 2 need detail, 3 approvals. "What did Wavi notice?" reports 4 things measured this run (two stem sets, two bounces) with their numbers, and says the log covers only this run of Studio.

## Native acceptance (Mac, for Devin)

1. Export a bounce and a stem set, then from the paired phone type "What did Wavi notice?". The answer lists both with the same numbers as the desktop hints.
2. From the phone, type "Are my stems ready to send?". The receipt starts with "Understood as: Stem Check".
3. Type "Share the vocal chain" from the phone. It answers that this needs the computer, and nothing is written.
4. Close the Studio window but keep the app running, then type a sentence from the phone. It answers `unavailable` (free text needs the window), and typed tool calls still work.

## Limitations

- Free text needs the Studio window open. With the app running and no window (normal on macOS), the phone gets `unavailable`.
- The insight log covers only the current run of Studio and is cleared on sign out or account switch.
- Times in insight receipts use the computer's time zone.
- The web backend still has to accept `agent_text` and show the `clarify` and `not_understood` statuses (see docs/REMOTE_AGENT_CONTRACT.md).
