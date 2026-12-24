# Continuation: remote-agent slice

## What shipped

- `electron/remoteReceiver.ts`
  - Honesty fixes: `find_latest_mix` and `prepare_share_link` no longer fall back to the first
    project. Empty query is `ambiguous` (or `not_found` with an empty library), a miss is
    `not_found`, several partial matches are `ambiguous` with candidates, one exact name wins.
    `prepare_share_link` now returns `status: 'selected_for_share', linkCreated: false` and no
    `prepared` field. `list_recent_projects` limit clamped to 1..50.
  - New `agent_command`: read-only typed tools through the injected executor, scope `assistant:read`,
    explicit allowlist (`REMOTE_READ_ONLY_TOOLS`), fields checked with the desktop schema, cloud
    project id mapped to exactly one local copy, results passed through unchanged. Mutating or
    device-driving tools return `requires_desktop`. Approval tokens are never accepted from or sent to the phone.
  - New `workflow_proposal`: runs only `session_preparation`, `missing_dependency_inspection`,
    `release_preparation` (and only if every step is a remote read-only tool); others return
    `proposed_needs_desktop_approval` with steps and approvals and are never started.
  - Session verification extracted into `authorizedSession()` and used by `play_comment` and both
    new actions before every command; `running` claim ack for all three; no receipt is acked if
    the account/generation changes mid-command; expiry mid-command acks `failed`.
- `electron/studioActions.ts`: exports `validAgentCommandArguments`, `validWorkflowArguments`.
- `electron/workflows/workflows.ts`: `planWorkflow()` extracted (pure, no state); runner uses it.
- `electron/main.ts`: passes `agentCommand` and `runWorkflow` into `StudioRemoteReceiver`.
- `docs/REMOTE_AGENT_CONTRACT.md`: backend contract for the web repo.

## Tests

- `npx vitest run electron/remoteReceiver.test.ts electron/workflows/workflows.test.ts electron/agentCommands.test.ts electron/bridgeSecurity.test.ts`: 4 files, 152 tests passed (remoteReceiver 71).
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.

## Contract changes

See `docs/REMOTE_AGENT_CONTRACT.md`. Breaking for the web UI: `find_latest_mix` and
`prepare_share_link` receipt shapes. No agent tool was added, so `ACTIONS_CONTRACT.md` is unchanged.

## Limitations

- The backend does not yet accept `agent_command`, `workflow_proposal` or `assistant:read`; until it does
  the phone cannot send them. Nothing was changed server-side.
- `find_latest_mix` is still a project-by-name lookup; the name overstates it. Renaming needs a backend change.
- Verified receipts carry local project ids and evidence (file ids, names) to the owner's backend record.
- Remote runs of read-only workflows leave a completed run in the desktop runner until idle eviction.

## Native acceptance (Mac tester, after the backend ships)

1. Sign in to Studio, pair a phone with `assistant:read` only.
2. From the phone, send `agent_command` `project_summary` for a synced project. Expect a `verified`
   receipt matching what the desktop Agent shows for the same project.
3. Send `create_private_link`: expect `requires_desktop`, and no new link in Project Links.
4. Send `workflow_proposal` `collaborator_handoff`: expect `proposed_needs_desktop_approval`, no package folder written.
5. Send `workflow_proposal` `release_preparation`: expect a `workflow` receipt with read-only steps.
6. Revoke the pairing in Studio, resend: expect ack `failed`, nothing runs.
7. Sign out mid-poll (long `project_summary` on a large set): expect no completed receipt.
8. `find_latest_mix` with an empty and a non-matching query: expect `ambiguous` / `not_found`, never another project.
