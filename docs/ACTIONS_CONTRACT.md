# Studio review note action v1

Agent sends `POST http://127.0.0.1:47821/v1/actions` with
`Content-Type: application/json` and `X-Wavi-Token` from the local
`~/.wavi/bridge-token` file. The bridge binds to IPv4 loopback only, rejects
non-local Host headers and requests with a browser Origin, and is not a phone
or browser API. Studio typed chat creates the same action and invokes the same
validator and executor in-process.
If the overlay has no project selected, Studio only fills in the project when
the local library has exactly one; otherwise it asks the user to choose rather
than guessing from recency. Agent still sends an explicit project ID.

```json
{
  "version": 1,
  "tool": "navigate_to_comment",
  "arguments": {
    "projectId": "local-studio-project-id",
    "query": "Take me to Maya's vocal note"
  }
}
```

Pass exactly one of `query` (a note navigation utterance) or `commentId`
alongside the explicit local Studio `projectId`. Do not send a version, offset
or URL: Studio resolves those against the authenticated notes. Ambiguous
matches do not execute. Valid JSON action requests get HTTP 200 and a result:

```json
{
  "status": "opened_player",
  "target": "player",
  "note": {
    "projectId": "local-studio-project-id",
    "versionId": "published-v1-id",
    "commentId": "comment-id",
    "timestampSeconds": 12,
    "author": "Maya",
    "text": "Bring the vocal up at 0:12"
  }
}
```

Statuses: `opened_player`, `seek_verified`, `ambiguous`, `not_found`,
`denied`, `unavailable`. `target`, `note`, and human-readable `reason` are
optional. The bridge may return HTTP 400 for invalid bodies or 401/403 for
failed bridge auth. Studio opens only a Project Link on its configured
`WEB_BASE`, adding `?t=<timestampSeconds>`. `opened_player` means the OS
accepted the open request, not that browser playback or seeking was verified.
FL seek is not implemented; `seek_verified` is reserved and never emitted.

## Assumed web endpoint

`GET /api/desktop/projects/:cloudProjectId/review-notes` with the desktop
session as `Authorization: Bearer <desktop-token>`. The web endpoint must
authorize the account and return only accessible notes for this project,
bound to immutable published version IDs and their preview assets. Proposed
HTTP 200 response:

```json
{
  "versions": [
    {
      "versionId": "published-v1-id",
      "versionNumber": 1,
      "playerUrl": "/project-link/authorized-v1-token",
      "notes": [
        { "commentId": "comment-id", "author": "Maya", "text": "Bring the vocal up at 0:12", "timestampSeconds": 12 }
      ]
    },
    { "versionId": "published-v2-id", "versionNumber": 2, "playerUrl": null, "notes": [] }
  ]
}
```

`playerUrl` is the authorized pinned Project Link (same-origin absolute URL,
root-relative path, or `null` if none). An empty `versions` array is valid.
401/403 become `denied`; 404, other failures and malformed responses become
`unavailable`. Studio does not read `asset_comments` directly. The web
endpoint and player support for `?t=` are separate integration work.

## Local saved workflow skills

Project Detail → Versions → Saved skills can save a review checklist, export
preset instructions, or feedback labels. Skills are scoped to the signed-in
account within this Studio profile. They are not synced to web. Each declares
one required string input (`projectId`, a local Studio project ID), the
`read_project` permission, and a fixed action: `show_checklist`,
`show_export_preset`, or `show_feedback_labels`. Running shows the saved
items for that project. It does not start an export, change comments, write
project files, execute commands, or control a DAW.

Use the same `/v1/actions` endpoint and ActionProposalV1 envelope to preview:

```json
{
  "version": 1,
  "tool": "run_saved_skill",
  "arguments": { "skillName": "Bounce review", "inputs": { "projectId": "local-studio-project-id" } }
}
```

Use either `skillName` or `skillId`. Studio responds with
`{ "status": "preview", "previewId": "...", "preview": { ... } }`, including
the project, saved items, input schema, permissions, and action. Show this
before running. After user confirmation, invoke the same tool with
`arguments: { previewId, inputs: { projectId } }`. A preview is single-use
and expires after two minutes; it is bound to the account, session, and
project. Success returns `{ "status": "executed", "output": { ... } }`.
Failures report `denied`, `not_found`, `unavailable`, or `expired`.
Typed chat supports `Preview skill Bounce review` and then
`Run skill <previewId>`. No phone or remote execution transport is exposed.
