# Phone to desktop hand-off ("Waiting on your computer")

## What shipped

Before this slice, a paired phone that asked for something that writes or shares got
`requires_desktop` and the request was gone. Now Studio keeps it in memory and offers it in the
desktop composer under "From your phone". Approval is unchanged: choosing an item only opens the
usual desktop preview, and the write still needs the usual single-use approval token.

- `electron/phoneHandoff.ts` (new): the in-memory store. `add` (receiver only), `list`, `take`,
  `dismiss`, `reset`. At most 10 items, newest first, 24 hours each, deduped by tool or workflow,
  arguments and project (the same ask again moves to the top with the newer time). Never written to
  disk. Each item keeps the tool or workflow, the validated arguments in their desktop preview form,
  the local project, the phone's device name from the pairing record and the time.
  `previewActionFor` is the single check used on add and again on take: the tool must be in
  `HANDOFF_PREVIEW_TOOLS`, fields must be plain strings with no `approvalToken` or `projectId`, and
  the arguments must pass `validAgentCommandArguments` for the preview tool, or
  `validWorkflowArguments` plus `planWorkflow` for a workflow. On take the project must still be
  indexed; a failing item is dropped and nothing is prepared.
- What can wait, and its desktop preview: `create_private_link` (itself without a token),
  `prepare_fl_studio_package` (same), `export_plugin_recipe` (same, needs `track`),
  `write_session_report` (opens `preview_session_report`), and a workflow whose desktop plan has a
  step that needs approval (today `collaborator_handoff`), which opens as a fresh proposal with no
  `runId`, `decision` or token.
- `electron/remoteReceiver.ts`: new optional `handoff: Pick<PhoneHandoff, 'add'>`.
  `authorizedSession` now also returns the pairing's `mobile_device_name`. `waitOnDesktop` adds the
  item after the usual pairing check and only when the cloud project has exactly one local copy.
  It then returns the same refusal plus `waiting_on_desktop: true` and `waiting_message`. Wired into
  `agent_command` (requires_desktop tools, clean payload only), `agent_text` (requires_desktop
  tools, no context, project matches the selection) and the `proposed_needs_desktop_approval` branch
  shared by `workflow_proposal` and `agent_text`. The project-name check in `agent_text` moved into
  `namesSelectedProject` so both paths use it.
- `electron/main.ts`: creates the store, resets it in `clearDesktopSession` and on account switch
  in `captureAccountId` (next to `insightLog.reset()`), passes `add` to the receiver, sends a
  data-free `handoff:changed` to the window, and adds `handoff:list`, `handoff:take`,
  `handoff:dismiss` (main window, main frame and signed in only). There is no add over IPC.
- `electron/preload.ts`, `src/lib/api.ts`: `api.handoff.{list,take,dismiss}` and the
  `handoff:changed` channel. Browser stub returns an empty list.
- `src/components/AgentComposer.tsx`: a small "From your phone" group under the input, up to 3
  rows using the existing `AgentSuggestionLine` (label, project, phone name; tooltip with the time).
  Clicking takes the item, points the project picker at its project and runs the returned action
  through the normal `execute` path, so a write stops at "Awaiting approval" with the usual
  Approve and Cancel, and a workflow shows its proposal with Start. The renderer also refuses an
  action that carries `approvalToken`, `decision` or `runId`. Dismiss removes the item. The list
  is cleared with the rest of the composer on sign out or account switch.
- Docs: `docs/REMOTE_AGENT_CONTRACT.md` has a "Waiting on your computer" section, the two new
  optional receipt fields and a backend checklist line.

## Security choices

- The phone can only cause an add. The receiver holds `add` alone (a test wraps the store in a
  Proxy and checks `add` is the only property touched). The phone never sees the item id, the list,
  a preview or a token.
- A request with `approvalToken` anywhere, extra payload keys, a non-plain `fields`, no unique local
  copy, or fields the preview schema refuses is answered with the plain refusal and is not kept.
- `open_in_ableton`, `play_section`, `find_room_contribution` and `run_workflow` as a tool are not
  kept: on the desktop they act at once without a preview, so choosing one would act by itself.
- An `agent_text` sentence that needed conversation context or named another project is not kept,
  so the desktop never guesses.
- A pairing revoked after the item was kept does not matter: the item can only open a preview, and
  the executor's own approval checks (single-use token, session, project, source) still apply.
- Status strings do not change: `requires_desktop` stays `requires_desktop` and a workflow stays
  `proposed_needs_desktop_approval`, so an older phone build still reads them correctly.

## Tests and results

- `npx vitest run electron/phoneHandoff.test.ts`: 26 passed (cap, expiry, dedupe, reset, dismiss,
  take re-validation after the project is removed, 16 refusal cases, workflow as a fresh proposal,
  unsafe device names).
- `npx vitest run electron/remoteReceiver.test.ts`: 147 passed, 16 of them new (receipt fields,
  nothing executed, no token in any ack, which tools wait and which do not, token or extra keys
  never kept, unknown or duplicate local copy, shared workflow kept and not started, read-only
  workflow not kept, agent_text share kept, other project not kept, refused pairing keeps nothing,
  revoked pairing still only opens a preview, receiver only touches `add`).
- `npx vitest run electron/bridgeSecurity.test.ts`: 40 passed (no agent tool was added).
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 129 files, 2664 tests, all passed.
- `e2e/remote.e2e.cjs`: extended after the write_session_report attempt to check
  `waiting_on_desktop`, the waiting message, no approval or preview in the raw record, no file in
  `Wavi Notes`, and the "From your phone" group in the composer. Not run here.

## Limitations

- In memory only, so a Studio restart forgets waiting items. That is deliberate (nothing on disk).
- The phone receipt says the item was saved, but the phone is not told later whether it was
  approved, dismissed or expired.
- Only the first 3 items show in the composer, plus a "N more waiting" line.
- The item keeps the arguments as they were when the phone asked. A private link's `expiresAt` that
  has passed by the time the producer chooses it is refused by the existing preview check.

## Native acceptance steps (Mac tester)

1. Sign in to Wavi Studio, pair a phone from Settings, Remote with assistant access.
2. From the phone, ask Studio to save session notes for a synced project (or run the e2e's
   `write_session_report` command). The phone shows the refusal plus "Saved for your computer:
   open Wavi Studio to review and approve." Confirm no `Wavi Notes` folder appeared.
3. In Studio, the composer shows "From your phone" with "Save a session note · <project> · <phone>".
4. Click it. The receipt goes to "Awaiting approval" with the note text as evidence. Nothing is
   written yet. Click Approve: the note is written and verified. Repeat and click Cancel: nothing is
   written.
5. From the phone ask for a private link twice. Only one item appears (dedupe). Dismiss it with the
   X: it disappears and nothing was created.
6. Ask for the collaborator hand-off workflow for FL Studio from the phone. Choosing it in Studio
   shows the proposal with Start; nothing runs until Start, and each write still asks for approval.
7. Queue an item, revoke the phone's pairing in Settings, Remote, then choose the item: it still
   only opens a preview that needs your approval.
8. Queue an item, sign out and back in (or switch account): the list is empty.
9. Ask from the phone to open the project in Ableton: the phone gets the plain refusal with no
   waiting line, and nothing appears in the list.
