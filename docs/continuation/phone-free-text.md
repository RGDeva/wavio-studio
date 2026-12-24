# Phone free text (`agent_text`)

## What shipped

A paired phone can send a plain sentence ("Are my stems ready to send?", "Get this ready for my
mix engineer", "Check the latest mix") as the new remote action `agent_text`
(`{ projectId?, text }`). Studio reads it with the desktop composer's own matcher
(`matchAgentIntent`) and runs the result under the phone's existing rules.

- `electron/remoteReceiver.ts`: `agent_text` action (claimed with a `running` ack like the other
  assistant actions). Text is trimmed, at most 500 characters, and refused if it holds control
  characters, line breaks, zero-width marks or bidi overrides. Extra payload keys are refused.
  The pairing is checked before matching and read again after matching. The matcher answer is
  parsed as untrusted (`interpretMatch`): anything outside the shapes matchAgentIntent returns is
  `denied`. A tool must be in `REMOTE_READ_ONLY_TOOLS`, a workflow goes through the same
  `REMOTE_RUNNABLE_WORKFLOWS` and proposal path, and both go through `validAgentCommandArguments`
  / `validWorkflowArguments`. The agent_command and workflow_proposal tails were extracted into
  `runRemoteTool` and `runRemoteWorkflow` so free text runs the identical code. Outcomes:
  matched result plus `understood: { tool, label, message: "Understood as: Stem Check" }`,
  `requires_desktop` (same wording as agent_command), `clarify` (question plus options whose
  `say` text the phone sends back), `not_understood` (with `REMOTE_TEXT_EXAMPLES`), `unavailable`.
  A sentence naming a different project, or leaning on conversation context ("What did she
  change?"), is answered with `clarify`, never guessed.
- `electron/remoteIntentBridge.ts`: main asks the window to match over `remote:match-intent` /
  `remote:match-intent-result`, 3 s timeout, only the asked window may answer, once. No window,
  a loading window or no answer means `unavailable`.
- Why option (b), IPC to the renderer, and not a shared module: the matcher is about 700 lines in
  `src/lib/agentIntent.ts`, which nearly every assistant slice edits. Moving it under `electron/`
  would conflict with every parallel branch, and a copy would drift. The comment at the top of
  `remoteIntentBridge.ts` records this.
- `electron/preload.ts` (`remote.onMatchIntent`), `src/lib/api.ts` (type), `src/lib/remoteIntent.ts`
  and `src/main.tsx` (registers the listener at startup, `pinnedRoom = false`).
- `electron/main.ts`: wires `matchIntent` into the receiver.
- `docs/REMOTE_AGENT_CONTRACT.md`: new action, payload, statuses, examples, backend checklist.

## Tests

- `electron/remoteReceiver.test.ts`: 47 new agent_text cases, counting table rows (real matcher for the matched
  paths, forged matcher answers for the refusals). Every `REMOTE_TEXT_EXAMPLES` sentence is run
  through the real matcher and must land on a remote read-only tool or runnable workflow.
- `electron/remoteIntentBridge.test.ts` (new, registered in vitest.config.ts): sender check,
  forged request id, timeout, no or loading window, missing answer.
- `e2e/remote.e2e.cjs`: five `agent_text` commands (stems, hand-off, share, not understood,
  hidden control character). Not run here.

## Limitations

- Matching needs the Studio window. If the window is closed (macOS keeps the app running), the
  phone gets `unavailable` until it is reopened.
- The backend (web repo) must accept `agent_text` and render the new statuses; see the checklist.
- The receipt names the tool or workflow, not every field the matcher filled (for example the
  delivery preset); the executor's own receipt carries those.

## Native acceptance (Mac tester)

1. Build and launch Studio, sign in, open a project that has a Stems folder and bounces.
2. Pair a phone with assistant access (Settings, Remote).
3. From the phone send "Are my stems ready to send?": expect a Stem Check result and
   "Understood as: Stem Check".
4. Send "Get this ready for my mix engineer": expect four read-only steps and the note text, and
   no `Wavi Notes` folder created in the project.
5. Send "Create a private link with stems": expect "open Wavi Studio on your computer".
6. Send "make it slap harder": expect "not understood" with example sentences.
7. Close the Studio window (keep the app running) and send "Check the latest mix": expect
   unavailable. Reopen the window and send it again: expect a Mix Check result.
8. Revoke the pairing from Studio, then send any sentence: expect it to fail.
