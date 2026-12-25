# Studio Remote: assistant contract (desktop side)

This is what Wavi Studio (desktop) now expects from the web backend at `POST /api/remote`
so a paired phone can use the assistant while the producer is away from the computer.
The desktop change is in `electron/remoteReceiver.ts`. No backend was modified; the web
repo must add the items below before the phone can send these commands.

Transport is unchanged: the desktop polls `poll-commands` over authenticated HTTPS and
acks with `ack-command`. No local port is opened. Every new action is claimed first with
a `running` ack, exactly like `play_comment`, so two desktops or two polls cannot run it twice.

## Background pickup (when the desktop polls)

The desktop now polls on its own while paired (`electron/remotePoller.ts`); the manual
"Check pending commands" button stays. It uses only calls that already exist: `list-sessions`
to decide whether to poll, then `poll-commands` and `ack-command` through the same
`pollAndExecute` path, so per-command pairing re-validation, the read-only allowlist and the
token and generation checks are unchanged.

- Polls only while signed in and while `list-sessions` returns a pairing for this desktop
  that is `active`, unrevoked, unexpired and holds `assistant:read`. A `pending` pairing this
  desktop created in the last 10 minutes is watched (`list-sessions` only) until the phone claims it.
- About every 5 s while the pairing was active in the last 3 minutes (`last_seen_at`, a command
  run, or a start, wake or manual check), otherwise every 30 s. Plus or minus 20 percent jitter.
- Network errors, 5xx and other failures back off exponentially from 10 s, capped at 2 minutes.
  A 401 from any call stops the poll until the next sign-in or manual check.
- Never overlaps itself or the manual button. Stops on sign-out or token change (generation
  bump), when the last assistant pairing is revoked or expires, and on quit. Pauses on system
  suspend and checks once on resume.

Load on the backend, per paired desktop: at most 2 requests per 5 s while active
(`list-sessions` plus `poll-commands`), 2 per 30 s when idle, none while paused.
Backend asks: keep `last_seen_at` current when the phone queues a command, so the desktop
uses the fast interval while someone is using the phone; answer 401 (not 403) for an invalid
or expired token, because the desktop treats 401 as "sign in again".

## New session scope

| Scope | Grants |
|---|---|
| `assistant:read` | `agent_command` (read-only tools only), `workflow_proposal` and `agent_text` |

The desktop re-reads the session (`list-sessions`) before every assistant command and
refuses unless all of these hold: same `desktop_device_id`, `status = 'active'`,
`revoked_at = null`, `expires_at` in the future, and `scopes` includes `assistant:read`.
It stops without acking a receipt if the signed-in account or token generation changes
while the command runs, and acks `failed` if the pairing expires mid-command.

The pairing UI should present `assistant:read` as its own opt-in ("Let my phone ask
the assistant about my projects"), separate from `comments:navigate` and `transport:control`.

## New action types (`remote_commands.action_type`)

### `agent_command`

Payload:

```json
{ "tool": "project_summary", "projectId": "<cloud project uuid>", "fields": { } }
```

- `projectId` is the cloud project id. The desktop runs only if exactly one local project is
  linked to it; otherwise the receipt is `not_found` or `ambiguous`. Omit it for `list_recent_projects`.
- `fields` holds the tool's other arguments and is validated against the same schema the
  desktop action executor uses (`electron/studioActions.ts`). `projectId` and `approvalToken`
  are never accepted inside `fields`.
- Allowed tools (read-only): `find_latest_version`, `diff_versions`, `list_stems`, `find_stem`,
  `list_recent_projects`, `project_summary`, `missing_dependencies`, `cross_daw_blockers`,
  `collaborator_activity`, `list_unresolved_comments`, `link_listener_analytics`, `download_activity`,
  `find_samples`, `check_plugin_recipe`, `check_mix`, `compare_mix_to_reference`, `review_takes`,
  `compare_mix_versions`, `check_delivery`, `check_stems`, `preview_session_report`, `recent_insights`, `next_fixes`, `note_followup`, `draft_note_reply`, `send_readiness`, `project_changes` (the list is `REMOTE_READ_ONLY_TOOLS` in
  `electron/remoteReceiver.ts`). `preview_session_report` answers the phone with a `verified`
  receipt whose evidence is the report's lines; no approval token is made for a phone.
  `recent_insights` ("What did Wavi notice?") answers from Studio's in-memory log of the bounce,
  stem and missing-on-save findings it already sent this run (file names, counts, measured numbers,
  times); it measures nothing, the log is cleared on sign out or account switch, and the receipt says
  the log covers only this run of Studio.
  `next_fixes` ("What should I fix next?") ranks that same log and the published review notes into
  at most seven open items by name only; it measures nothing and says when the notes could not be read.
  `note_followup` ("Did I address Maya's note?") measures the file Studio published the noted version
  from against a newer local render around the note's moment and answers with file names and numbers
  only, no paths and no checksum prefixes; the phone never gets a next command (the desktop's
  "Play from m:ss in <project>" plays on the computer).
  `draft_note_reply` ("Draft a reply to Maya's note") words that follow-up as a short reply from measured
  facts only and returns it in the summary, with "Draft only. Wavi didn't send it."; nothing is posted and
  the phone receipt has no `draft` field (the desktop's Copy action is desktop-only). Names only.
  `next_fixes`, `note_followup`, `send_readiness` and `project_changes` receipts may carry `nextCommands` (the next
  commands Studio offers, matcher-confirmed); read suggestions from that field only, never from summary or evidence text.
  `send_readiness` ("Is v5 ready to send to Maya?", label "Send Check") answers with the newest full render's
  checklist (levels, open notes on the newest published version, missing items on the last save Studio read,
  whether that file was published from this Studio), each item checked or "not checked" with the reason. It sends
  and publishes nothing; the phone receipt has file and collaborator names only, no paths, no checksum prefixes
  and no play command.
  `project_changes` ("What changed in Glass Harbor?", "What changed since I published?", label "What Changed")
  answers with what Studio recorded or measured since a published version: new renders (the newest measured
  against the published file over the whole file), open collaborator notes on that version and newer ones, and
  other indexed files modified after the publish. Without Studio's publish record for that version, renders and
  files are "not checked". It writes nothing; the phone receipt has names only, no paths and no checksum prefixes.
- Refused with `requires_desktop` (never executed): `create_private_link`,
  `prepare_fl_studio_package`, `open_in_ableton`, `find_room_contribution`, `play_section`, `run_workflow`,
  `export_plugin_recipe`, `write_session_report`, `prepare_send_package`. The first, second, `export_plugin_recipe`,
  `write_session_report` and `prepare_send_package` may also be saved for the computer (see Waiting on your computer).
  `prepare_send_package` ("Prepare v5 for Maya") copies the newest full render, a reply draft and the send
  checklist into "Wavi Outbox" in the project folder after approval on the computer; it sends nothing. The phone
  receipt is the refusal with names only (the tool and the reason), never a preview, the draft, a path or a token,
  and nothing is written until the producer approves the preview in Studio.
- Not offered at all (`denied`, "Studio Remote does not offer this assistant tool."): `current_hint`, the desktop
  composer's proactive hint for the Wavi Agent companion. It can carry the follow-up after a bounce and the return
  digest, which never reach the phone; the executor also refuses a remote call. "What did Wavi notice?" stays the
  phone's way to read what Studio found.
  `dismiss_hint`, the companion's way to dismiss that hint in Studio too, is not offered either: the phone never
  shows those hints, so it has none to dismiss, and the executor refuses a remote call as well.

### `workflow_proposal`

Payload:

```json
{ "workflow": "release_preparation", "projectId": "<cloud project uuid>", "targetDaw": "reaper", "author": "Maya" }
```

`targetDaw`, `author` and `reader` are optional. Any other key is denied. The phone cannot send
`runId`, `decision` or `approvalToken`: it never starts, approves, skips or retries a run.

- Runs at once (all steps read-only): `session_preparation`, `missing_dependency_inspection`, `release_preparation`.
- `mix_handoff` also runs at once, in its remote form: the stem, mix and version checks, then
  `preview_session_report` exactly as a single remote command answers it (a `verified` receipt with the
  note's lines as evidence, no approval token, nothing written). That step's title says to save the
  note from the computer. Saving it needs the desktop. A remote run takes no later decision.
- Everything else (`collaborator_handoff`, `review_note_resolution`, future workflows) comes
  back as a proposal for the producer to start in Studio.

### `agent_text`

The phone types a plain sentence instead of a typed tool call. Studio reads it with the same
deterministic matcher the desktop composer uses (`matchAgentIntent` in `src/lib/agentIntent.ts`)
and then runs it under exactly the rules above: a read-only tool runs as `agent_command` would,
a runnable workflow runs as `workflow_proposal` would, and anything that writes, shares or needs
approval comes back `requires_desktop` or as a proposal. Studio never guesses.

Payload:

```json
{ "projectId": "<cloud project uuid>", "text": "Are my stems ready to send?" }
```

- `text` is required, trimmed, at most 500 characters, and refused (`denied`) if it holds control
  characters, line breaks, zero-width marks or bidi overrides. `projectId` is optional (a sentence
  such as "Find the projects I worked on this week" needs none) but must be a uuid when sent.
  Any other key is `denied`. `natural_language_input` on the command record is not read; the
  payload is the only input.
- The sentence is only ever matched. It never becomes a command string, never reaches a shell
  and is never sent to any network service: main hands it to the app's own window over a
  dedicated IPC channel (`electron/remoteIntentBridge.ts`) and treats the answer as untrusted,
  re-checking it against `REMOTE_READ_ONLY_TOOLS`, `REMOTE_RUNNABLE_WORKFLOWS` and the desktop
  argument schemas. With no Studio window open, or no answer within 3 s, the receipt is `unavailable`.
- The pairing is checked before matching and read again after matching, before anything runs.
- A sentence that names a project other than the one selected on the phone is answered with
  `clarify`, never switched to. A sentence that leans on an earlier conversation ("What did she
  change?") is answered with `clarify`, since the phone has none.

Extra fields on `agent_text` receipts:

| Status | Shape | Meaning |
|---|---|---|
| any result of a matched tool or workflow | `{ ...result, understood: { tool, label, message } }` | `message` reads "Understood as: Stem Check". `tool` is the tool or workflow id. |
| `clarify` | `{ status, question, options[{ label, detail, say, caveat? }] }` | Nothing ran. To pick an option, the phone sends its `say` text as a new `agent_text`. `options` is empty for a plain question. |
| `not_understood` | `{ status, reason, examples[] }` | Nothing ran. `examples` are sentences the phone can run (`REMOTE_TEXT_EXAMPLES`). |
| `denied` | `{ status, reason }` | Bad payload or text, or a matcher answer outside the allowed shapes. |
| `unavailable` | `{ status, reason }` | No window could read the text. |

Examples:

```json
> { "projectId": "…", "text": "Are my stems ready to send?" }
< { "status": "verified", "receipt": { "tool": "check_stems", … }, "understood": { "tool": "check_stems", "label": "Stem Check", "message": "Understood as: Stem Check" } }

> { "projectId": "…", "text": "Get this ready for my mix engineer" }
< { "status": "workflow", "run": { "workflow": "mix_handoff", "steps": [ … 4 read-only steps … ] }, "understood": { "tool": "mix_handoff", "label": "Prepare the mix hand-off", "message": "Understood as: Prepare the mix hand-off" } }

> { "projectId": "…", "text": "Create a private link with stems" }
< { "status": "requires_desktop", "tool": "create_private_link", "reason": "A Project Link is visible to other people, so Studio previews it and you approve it on your computer." }

> { "projectId": "…", "text": "Is this mix ready for the moon?" }
< { "status": "clarify", "question": "Wavi has loudness references for Spotify, … Which one?", "options": [] }

> { "projectId": "…", "text": "make it slap harder" }
< { "status": "not_understood", "reason": "Studio did not recognize that request, so nothing ran.", "examples": ["Are my stems ready to send?", "Check the latest mix", …] }
```

## Waiting on your computer (phone to desktop hand-off)

A request refused only because it needs the desktop is no longer lost. Studio keeps it in an
in-memory "From your phone" list in the desktop composer (`electron/phoneHandoff.ts`), and the
receipt says so:

```json
{ "status": "requires_desktop", "tool": "write_session_report", "reason": "Saving session notes writes a file …",
  "waiting_on_desktop": true, "waiting_message": "Saved for your computer: open Wavi Studio to review and approve." }
```

- The status does not change: `requires_desktop` stays `requires_desktop`, and a workflow stays
  `proposed_needs_desktop_approval`. The two extra fields are present only when the request was
  actually saved. Without them the request was not saved.
- What can wait: `create_private_link`, `prepare_fl_studio_package`, `export_plugin_recipe`,
  `write_session_report`, `prepare_send_package` (from `agent_command` or `agent_text`), and a workflow proposal whose desktop
  plan has a step that writes or shares (today `collaborator_handoff`). `open_in_ableton`,
  `play_section`, `find_room_contribution` and `run_workflow` as a tool never wait: on the desktop
  they act at once without a preview, so choosing one would act by itself.
- What never waits: a request with `approvalToken` anywhere, extra payload keys, a project with no
  unique local copy, fields the desktop preview schema refuses, an `agent_text` sentence that needed
  conversation context or named a project other than the selected one, and anything from a pairing
  that fails the usual check.
- The phone never gets a preview, an approval token, the item id or the list. It can only cause an
  item to be added. Listing, choosing and dismissing happen in Studio on the computer.
- Choosing an item on the desktop re-validates it and runs the normal desktop preview for that tool
  (`write_session_report` opens `preview_session_report`), or the workflow's proposal. The producer
  approves with the usual single-use approval token. Choosing never writes. A pairing revoked after the
  item was saved does not matter: the item can still only open a preview.
- Kept in memory only, never on disk: at most 10 items, newest first, each for 24 hours, deduped by
  tool or workflow, arguments and project (the same ask again moves to the top). Cleared on sign out
  and account switch.

## Receipts

Acks for the new actions use the existing ack statuses:

- `failed` with `errorMessage` when the pairing is not authorized, expired or changed.
- `completed` with `receipt` for every honest answer, including refusals and misses.
  Read `receipt.status`, never just the ack status.

`receipt.status` values:

| Status | Shape | Meaning |
|---|---|---|
| `verified` | `{ status, receipt: { tool, projectId, summary, evidence[], filePath?, collaborator? } }` | The executor's own verified receipt, unchanged. `projectId` is the local id. |
| `not_found`, `ambiguous`, `unavailable`, `unsupported`, `denied` | `{ status, reason, evidence?, candidates? }` | Passed through from the executor, or produced by the receiver for bad input or no unique local copy. |
| `requires_desktop` | `{ status, tool?, reason, waiting_on_desktop?, waiting_message? }` | The tool or step writes, shares or drives the DAW. Nothing ran. `waiting_on_desktop: true` means Studio saved it for the producer to preview on the computer. |
| `workflow` | `{ status, run: WorkflowRun }` | A read-only workflow ran. Shape from `electron/workflows/workflows.ts`. No step carries an approval token. |
| `proposed_needs_desktop_approval` | `{ status, workflow, title, note?, steps[], approvalsNeeded[{id,title}], desktopOnlySteps[{id,title}], reason, waiting_on_desktop?, waiting_message? }` | Nothing ran. `steps` omit `status` because no run exists. `waiting_on_desktop` as above. |

Receipts may include local file names or ids as evidence. They go only to the signed-in
owner's backend record, the same place existing receipts go. Before acking, the desktop
replaces the user's home folder with `~` in every receipt string (`redactHomePaths`), so a
path reads `~/Music/Glass Harbor Project/Bounces/Mix v3.wav` and never carries the OS
account name. Paths outside the home folder (an external drive) are sent as they are.

## Changed receipts for existing actions

These were dishonest before and now say what actually happened. The web UI must update.

`find_latest_mix` (selects a project by name; it does not find or play a mix file):

```json
{ "status": "found", "found": true, "project": { "id": "...", "name": "...", "daw": "..." } }
{ "status": "not_found" | "ambiguous", "found": false, "project": null, "reason": "...", "candidates": [{ "id", "name" }] }
```

Previously an empty query matched everything and a miss returned the first project with `found: true`.

`prepare_share_link` (a selection only; no link is created from the phone):

```json
{ "status": "selected_for_share", "linkCreated": false, "projectId": "...", "projectName": "...", "includeStems": false, "note": "..." }
{ "status": "not_found" | "ambiguous", "linkCreated": false, "projectId": null, "projectName": null, "includeStems": false, "reason": "...", "candidates": [] }
```

`prepared` is removed. `includeStems` is true only when the payload sends boolean `true`.

`list_recent_projects`: `limit` must be an integer and is clamped to 1..50 (default 10).

## Backend work checklist (web repo)

1. Accept `agent_command`, `workflow_proposal` and `agent_text` in the action_type check and queue endpoint.
   For `agent_text`, cap `text` at 500 characters server-side too.
2. Add `assistant:read` to allowed pairing scopes and to the pairing consent UI.
3. Enforce scope server-side too before queueing (defense in depth; the desktop also checks).
4. Render `receipt.status` values above; show `requires_desktop` and
   `proposed_needs_desktop_approval` as "Open Wavi Studio on your computer to continue".
   When `waiting_on_desktop` is true, show `waiting_message` instead, so the producer knows the
   request is waiting in Studio rather than lost.
   For `agent_text`, show `understood.message`, render `clarify` options as buttons that send
   their `say` text, and show `not_understood` examples as tappable suggestions.
5. Update `find_latest_mix` and `prepare_share_link` rendering to the new shapes.
6. Keep `last_seen_at` current on queue and return 401 for a bad token (see Background pickup).
