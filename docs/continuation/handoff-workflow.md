# Mix hand-off workflow (feature/handoff-workflow)

One ask, one approval. "Get this ready for my mix engineer", "Prep the mix hand-off" or "Get the stems ready to send" runs a bounded `mix_handoff` workflow and stops at a single approval to save a session note. Nothing else is written, uploaded or shared.

## What shipped

- `electron/workflows/workflows.ts`: new `mix_handoff` workflow (4 steps, under the 6-step limit):
  1. `check_stems` (read-only, optional)
  2. `check_mix` (read-only, optional)
  3. `compare_mix_versions` (read-only, optional; a `not_found` answer, such as a single version, is `skipped` with the tool's reason)
  4. `preview_session_report` (local mutation) with `confirmTool: 'write_session_report'`, passing `reader` when named
- Runner changes, general but only used by `mix_handoff` today:
  - `confirmTool` on a step: Approve runs that tool with the token. The preview's own `approval.confirmTool` must match, or the step fails and no token is shown.
  - `approvalDocument` and `approvalFilePath` sit on the awaiting step (removed once it is approved, skipped or cancelled). The executor's approval still holds the exact Markdown and its SHA-256; the write puts those bytes on disk.
  - `startsAtOnce` on a definition: runs without a `proposed` stage, because the preview writes nothing.
  - A step whose executor throws becomes `failed` ("Studio could not finish this step."), so the steps after it still run.
  - `WORKFLOW_TOOLS` now includes confirm tools, so `run_workflow` lists `write_project_folder` (and `read_indexed_audio`).
  - Runs take a context: `{ remote: true }` plans the note step as a read-only preview and calls the executor's remote form.
- Session report reader: `preview_session_report` takes an optional `reader` (text(40)). It is written as a plain `- For: <reader>` line in the Project section, with any leading my/our/the removed. The workflow only accepts letters, spaces, apostrophes and hyphens.
- `src/lib/agentIntent.ts`: `matchMixHandoffIntent`, checked before the other workflows so "prep the handoff for the mixer" is not the DAW handoff. Questions ("Are my stems ready to send?") stay `check_stems`. `presentWorkflow` now returns `lines` (one line per step, then the approval) and `approvalDocument`. The composer shows these as the receipt's evidence.
- Phone: workflows were already allowed for read-only runs. `mix_handoff` is added to `REMOTE_RUNNABLE_WORKFLOWS`; every step is already a remote read-only tool, so the phone can do nothing it could not already do with single commands. It gets the step receipts and the note text with no token, the same as a remote `preview_session_report`. A remote run never takes a later decision. In `main.ts` a remote run calls `agentCommand(tool, args, { remote: true })` directly, and only for `REMOTE_READ_ONLY_TOOLS`. The receiver's guard that turns a run carrying a token into `requires_desktop` is unchanged.
- `e2e/assistant.e2e.cjs`: `'Get this ready for my mix engineer', 'approve:'` added after the session report pair. The second note in the same minute gets ` (2).md` (planReportTarget plus the `wx` write with nextName). This is covered by a unit test but has not been run in the real app.

## Contract changes

- `preview_session_report` schema: `reader` added. `run_workflow` start schema: `reader` added. `run_workflow` permissions: `read_indexed_audio` and `write_project_folder` added. The snapshot in `docs/ACTIONS_CONTRACT.md` is updated, along with the workflow table and the step fields.
- `docs/REMOTE_AGENT_CONTRACT.md`: `reader` key, and how `mix_handoff` runs remotely.
- `bridgeSecurity.test.ts`: two new variants. agentCommand count 53 -> 54, runWorkflow count 4 -> 5.

## Tests

- New: `workflows.test.ts` (plan and order, confirm-tool approval used once, a throwing or failing check continues, a single version is skipped, a mismatched preview fails, the remote plan, reader validation); `sessionReport.test.ts` (real executor end to end: one approval holding the exact note; the write is byte-identical with the hash in its evidence; reuse refused; another run's token refused; a second hand-off writes `(2)` and keeps the first file; the phone gets the note text with no token and nothing is written); `remoteReceiver.test.ts` (runs with `{ remote: true }` and never passes a token on); `agentIntent.test.ts` (routes, questions kept on check_stems, other routes kept, the one-line presentation).
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- `timeout 1300 npx vitest run`: 124 files, 2535 tests, all passed.

## Limitations

- The note step's `effect` is `local_mutation` on the desktop and `read_only` from the phone; the phone version's title says to save it from the computer.
- If a check fails, the completed run offers `retry` for it. The note is not rebuilt unless that step itself is retried.
- The session report intent ("Summarize today's session for my mix engineer") still does not pass `reader`. Only the workflow does.

## Mac acceptance

1. Open a project that has a Bounces render and, ideally, a Stems folder. In the composer type "Get this ready for my mix engineer".
2. Expect four step rows with receipts, with no Start prompt. A missing stem folder or a single version shows as Failed or Skipped, and the later steps still run. The headline asks to approve "Save a session note for your mix engineer". The receipt evidence shows the note, including `- For: mix engineer`.
3. Before you approve, confirm that `Wavi Notes/` has no new file. Click Approve. Expect a verified receipt with the sha256 and "Nothing was uploaded or shared", and a file whose contents match the preview.
4. Repeat within the same minute. Expect `Session <date> (2).md`, with the first file unchanged.
5. From a paired phone, send `workflow_proposal` `{workflow: 'mix_handoff', projectId}`. Expect the receipts and the note lines, no token, and no file.
6. Run the real-app e2e (`e2e/assistant.e2e.cjs`) and check that the transcript after the new pair shows two notes.
