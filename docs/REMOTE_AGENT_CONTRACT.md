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
| `assistant:read` | `agent_command` (read-only tools only) and `workflow_proposal` |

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
  `compare_mix_versions`, `check_delivery`, `check_stems`, `preview_session_report`, `recent_insights` (the list is `REMOTE_READ_ONLY_TOOLS` in
  `electron/remoteReceiver.ts`). `preview_session_report` answers the phone with a `verified`
  receipt whose evidence is the report's lines; no approval token is made for a phone.
  `recent_insights` ("What did Wavi notice?") answers from Studio's in-memory log of the bounce,
  stem and missing-on-save findings it already sent this run (file names, counts, measured numbers,
  times); it measures nothing, the log is cleared on sign out or account switch, and the receipt says
  the log covers only this run of Studio.
- Refused with `requires_desktop` (never executed): `create_private_link`,
  `prepare_fl_studio_package`, `open_in_ableton`, `find_room_contribution`, `play_section`, `run_workflow`,
  `export_plugin_recipe`, `write_session_report`.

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
| `requires_desktop` | `{ status, tool?, reason }` | The tool or step writes, shares or drives the DAW. Nothing ran. |
| `workflow` | `{ status, run: WorkflowRun }` | A read-only workflow ran. Shape from `electron/workflows/workflows.ts`. No step carries an approval token. |
| `proposed_needs_desktop_approval` | `{ status, workflow, title, note?, steps[], approvalsNeeded[{id,title}], desktopOnlySteps[{id,title}], reason }` | Nothing ran. `steps` omit `status` because no run exists. |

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

1. Accept `agent_command` and `workflow_proposal` in the action_type check and queue endpoint.
2. Add `assistant:read` to allowed pairing scopes and to the pairing consent UI.
3. Enforce scope server-side too before queueing (defense in depth; the desktop also checks).
4. Render `receipt.status` values above; show `requires_desktop` and
   `proposed_needs_desktop_approval` as "Open Wavi Studio on your computer to continue".
5. Update `find_latest_mix` and `prepare_share_link` rendering to the new shapes.
6. Keep `last_seen_at` current on queue and return 401 for a bad token (see Background pickup).
