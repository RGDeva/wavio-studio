# What changed in a project: continuation report

Slice 24. Studio branch `feature/project-changes-route` from `0e3d509`; wavi-agent branch `feature/companion-changes-and-next`
from `0062666`. Uncommitted, for review.

## The gap

Slice 23's live run found that "What changed in Glass Harbor?" reached neither matcher (the companion answered as a
general assistant), and that the companion's "Next:" row was empty after `next_fixes`, `note_followup`,
`draft_note_reply`, `send_readiness` and `prepare_send_package`.

## Design choice

No existing tool answered "what changed since I published". `recent_insights` is this run's log of findings, not a
comparison with a published version; `diff_versions` compares the checksums of the two newest local project versions
and ignores any version number. So there is a new read-only tool, `project_changes`, built from parts Studio already
trusts. "What's new in Glass Harbor?" and "Anything new in Glass Harbor?" are routed to the existing `recent_insights`
for that project, because the codebase already reads "What's new?" as that log.

## What `project_changes` answers

"What changed in Glass Harbor?", "What changed in this project?", "What changed since I published?", "What changed
since I published v4 (of Glass Harbor)?", "What changed since published v4?", "What changed since v4 was published?".
Optional `version` argument (1 to 3 digits).

Sources of truth, all already used by other tools:

- Baseline: the newest published version (or the one asked for) from the published review notes read that `next_fixes`
  uses. Unreadable notes are `unavailable`; nothing published is `not_found`; a version never published is
  `not_found` naming the newest.
- Studio's publish record for that version (signed-in account): the published file name and time. Without it, renders
  and files since are reported as `not checked`, never guessed.
- New full mix or master renders of the same kind modified after the publish and after the published file
  (`newerRenders`, as `note_followup`).
- The newest of those measured against the published file over the whole file: Bounce Insight's cached measurement of
  the same bytes, otherwise the analyser at background priority. Both files are hashed before and after; the published
  file must still hash to the recorded sha256, otherwise `not measured` with the reason.
- Open collaborator notes on that version and newer ones (`openNotesSince`, `next_fixes`' rules).
- Other indexed files whose modified time is after the publish (names only, at most 10 in the evidence).
- Next: "Did I address <author>'s note?" only when the composer's matcher routes it exactly to `note_followup`.

## Limits (said in every answer)

"Wavi measures the whole mix, so it can’t say which instrument changed, and it can’t see track or plugin edits inside
the project." It never claims a note is addressed. Names only, no paths; Studio Remote gets no checksum prefixes. It
writes, sends and publishes nothing, and it is allowed from Studio Remote (label "What Changed").

## Routing notes

- A bare "What changed since v4?" stays `diff_versions` (several tests pin it). Saying "published" picks this tool.
- Anything naming a render, version, mix, a DAW, a platform, an audio file, a note, or starting with "the", "my" and
  the like ("What changed in the mix?") keeps its own tool or is not a project. A project whose name starts with a
  determiner or contains such words is not routed by name; "What changed in this project?" still works for it.
- The companion's recent-insights pattern was an ungrouped alternation, so "What's new in Glass Harbor?" matched as a
  prefix and dropped the project name. Fixed and named-project form added, in parity with Studio.

## Companion Next row

`WaviCommandHistory.suggestedNextCommands` takes the project name the connected Studio lists and the verified receipt.
After `note_followup`: "Draft a reply to <verified name>'s note", then Studio's own next command from the summary.
After `draft_note_reply`: "Is <project> ready to send to <verified name>?". After `send_readiness`: Studio's own
`next | ...` commands, or "Prepare <project> for <name>" only when every numbered check is `clean`. After `next_fixes`:
the fix list's `next: ...` commands, then "Check my mix". After `project_changes`: Studio's `next | ...`. After
`prepare_send_package`: nothing (no Outbox reveal command exists). Every suggestion must route through the companion's
matcher to the tool it is offered for, and only the verified collaborator's name is used.

## Files

Studio: `electron/insights/projectChanges.ts` (new) and its test, `electron/agentCommands.ts`,
`electron/studioActions.ts`, `electron/remoteReceiver.ts`, `src/lib/agentIntent.ts`,
`src/lib/projectChangesIntent.test.ts` (new), `electron/bridgeSecurity.test.ts`, `scripts/agent-receipts.mts`,
`docs/contracts/agent-receipts.json` (95 receipts), `docs/ACTIONS_CONTRACT.md`, `docs/REMOTE_AGENT_CONTRACT.md`,
`e2e/companion.e2e.cjs`, `vitest.config.ts`.

wavi-agent: `WaviAgent/WaviAgentCommand.swift`, `WaviAgent/WaviCommandHistory.swift`, `WaviAgent/CompanionManager.swift`,
`WaviAgent/WaviStudioBridge.swift`, `Tools/StudioLiveHarness/Sources/StudioLiveHarness/main.swift`,
`WaviAgentTests/ProjectChangesAndNextTests.swift` (new), `WaviAgentTests/StudioReceiptContractTests.swift`,
`WaviAgentTests/Fixtures/studio-agent-receipts.json`, `eval/intent-corpus.json` (173 rows), `AGENTS.md`,
`docs/glass-harbor-acceptance.md` (step 14).
