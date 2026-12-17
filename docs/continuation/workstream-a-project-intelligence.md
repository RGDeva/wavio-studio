# Continuation: Workstream A, persistent project intelligence

Branch `feature/project-intelligence`, stacked on `feature/project-manifest` (Workstream C, Studio #28). Read-only: no new tool writes a file, launches a DAW or reaches an external service other than the existing review-notes source.

## Follow-up requests and what answers them

| Request | Route | Source of truth | Certainty |
|---|---|---|---|
| What did Maya change? | `collaborator_activity {author}` | Published review notes (`reviewNotes.publishedNotes`) | Observed notes. Edits inside the DAW are not visible and the receipt says so. |
| What did she change? | same, `context: 'collaborator'` | Last verified collaborator in the same project (note author from a seek/player result, Room sender, or a prior `collaborator_activity` receipt) | Otherwise asks “Who do you mean?”. Never resolved across projects. |
| Play the section she commented on. | existing `play_section`, `context: 'note'` | Last opened note | Unchanged. |
| Find the harmony Maya returned. | existing `find_room_contribution` (now also “returned” / “sent back”) | Checksum-verified Room event | Pinned Room only. Outside it: the existing note-or-stem choice. |
| Find the harmony she returned. | `find_room_contribution`, `context: 'collaborator'` | As above, author from the pronoun | Pinned Room only, else asks whose. |
| Compare this version with the previous one. | existing default `diff_versions` | Two newest confirmed revisions | Recorded size and checksum only. |
| What changed since yesterday / today / last week? | `diff_versions {since}` | Up to 50 confirmed revisions (`versionHistory`) | Newest vs newest before the local start of that day. `not_found` distinguishes “nothing new” from “no older version”. |
| Which plugins am I missing? | `missing_dependencies` | Project manifest | Missing files observed; plugins inferred from bundle names, or reported unchecked. |
| What is preventing this project from opening in another DAW / FL Studio? | `cross_daw_blockers {targetDaw?}` | Manifest compatibility (`planCrossDawHandoff`) | States the native file cannot be opened elsewhere, the handoff tier, losses and missing resources. No conversion claim. |
| Summarize this session. | `project_summary` | Manifest, review-note authors, last verified receipt in this Studio session | Says “weren’t available” instead of zero when a source fails. |

## Contract changes (Studio side; additive)
- Four tools in `agentCommandSchemas` and `/v1/capabilities`: `project_summary`, `missing_dependencies`, `cross_daw_blockers {targetDaw?}`, `collaborator_activity {author}`. Permissions: `read_project_file`, `read_installed_plugin_names`, `read_review_notes` as applicable. Statuses: `verified`, `not_found`, `ambiguous`, `unavailable`, `denied`.
- `diff_versions` gains a third argument variant `{projectId, since}`.
- Verified receipts may carry `collaborator` (string). Only `find_room_contribution` and `collaborator_activity` set it.
- `docs/ACTIONS_CONTRACT.md` capability snapshot and tool table updated; `bridgeSecurity.test.ts` asserts the snapshot equals the live function.

## Files
- `electron/projectIntelligence/intelligence.ts` (pure) and `intelligence.test.ts` (13 tests).
- `electron/agentCommands.ts`: intelligence branch, `since`, receipt history (verified, non-intelligence receipts, 10 per project, session-local in the main process).
- `electron/reviewNotes.ts`: `publishedNotes(projectId)` (no player URLs).
- `electron/main.ts`: wires `versionHistory`, `reviewVersions`, `manifest` (reads the project file and macOS plug-in folders on demand).
- `electron/roomContributionLookup.ts`: receipt carries `collaborator: event.author`.
- `electron/studioActions.ts`: schemas, permissions, “returned” in `typedRoomContribution`.
- `src/lib/agentIntent.ts`: new phrasings, `sinceCutoff`, `dawIdFromName`, `resolveCollaboratorReference`.
- `src/components/AgentComposer.tsx`: `lastCollaborator` ref, cleared with the other session references.

## Tests
- `intelligence.test.ts` 13, `agentCommands.test.ts` 28 (9 new), `agentIntent.test.ts` 46 (17 new), `bridgeSecurity.test.ts` 40.
- Full suite: 1625 pass, 6 fail, 20 files fail to load. Same environmental set as Workstream C (native `better-sqlite3` not built under `npm ci --ignore-scripts`, production config env). None import the changed modules.
- `tsc` both configs clean.

## Limitations
- Collaborator activity covers published notes only. Room contributions are found per track by `find_room_contribution`; there is no “all contributions by X” listing because the Room event feed is only read for the pinned Room.
- Receipt history lives in the Studio main process and resets on restart. It is not the persistent Project Brain store.
- “Since” compares two snapshots; it cannot list individual edits between them.
- No screenshot: no new UI surface. Receipts render in the existing composer rows.

## Native acceptance (Devin, Mac)
1. Open Glass Harbor in Studio, sign in, select the project. In the Agent composer type “Which plugins am I missing?”. Expect a receipt naming any third-party plugin not installed in `/Library/Audio/Plug-Ins` or `~/Library/Audio/Plug-Ins`, and no built-in Live devices.
2. Type “What is preventing this project from opening in FL Studio?”. Expect the stem-handoff explanation and losses. Nothing opens.
3. With Maya’s published note on the latest version, type “What did Maya change?”, then “What did she change?”. Both receipts should list the same notes; the second must not ask who.
4. Sign out and back in, type “What did she change?”. Expect “Who do you mean?”.
5. Type “What changed since yesterday?” after confirming a new version today. Expect a comparison with yesterday’s newest confirmed version, or the “No new confirmed version” message.
