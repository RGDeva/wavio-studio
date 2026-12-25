# Studio actions v1

Agent sends `POST http://127.0.0.1:47821/v1/actions` with
`Content-Type: application/json` and `X-Wavi-Token` from the local
`~/.wavi/bridge-token` file. The bridge binds to IPv4 loopback only, rejects
non-local Host headers and requests with a browser Origin, and is not a phone
or browser API. Studio typed chat creates the same action and invokes the same
validator and executor in-process.
If the overlay has no project selected, Studio only fills in the project when
the local library has exactly one; otherwise it asks the user to choose rather
than guessing from recency. Agent still sends an explicit project ID.

## Discover action capabilities

`GET http://127.0.0.1:47821/v1/capabilities` uses the same `X-Wavi-Token`,
Host, and Origin checks as `POST /v1/actions`. Success is HTTP 200 with the
JSON below. `argumentSchema` describes only the action's `arguments` object.
`permissions` describes what the tool needs; it is not a grant. Studio still
checks the signed-in account, explicit project, and any required version
link or preview at execution time. `resultStatuses` lists statuses from a
valid tool call, not HTTP errors or future reserved statuses.

The bridge has no explicit project selection, so `selectedProjectId` is
`null`. Pick a project explicitly from `projects` (local IDs and names only).
The array is empty when signed out or when no projects are indexed. This
metadata does not authorize projects or indicate that an individual
version's player link exists. When the Ableton Remote Script answers a live
probe, `host.dawSeek` is `{"available":true,"target":"ableton"}` and
`navigate_to_comment` advertises the additional `seek_daw` permission and
`seek_verified` result. This is a host capability, not confirmation that the
requested project is open. With Live disconnected, the response is:

```json
{
  "version": 1,
  "tools": [
    {
      "tool": "navigate_to_comment",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"query":{"type":"string","maxLength":500,"pattern":"\\S"}},"required":["projectId","query"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"commentId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","commentId"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","author"],"additionalProperties":false}]},
      "permissions": ["read_project","read_review_notes","open_player"],
      "resultStatuses": ["opened_player","ambiguous","not_found","denied","unavailable"]
    },
    {
      "tool": "play_latest_mix",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "permissions": ["read_project","open_player"],
      "resultStatuses": ["opened_player","ambiguous","not_found","denied","unavailable"]
    },
    {
      "tool": "run_saved_skill",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"inputs":{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},"skillId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["inputs","skillId"],"additionalProperties":false},{"type":"object","properties":{"inputs":{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},"skillName":{"type":"string","maxLength":80,"pattern":"\\S"}},"required":["inputs","skillName"],"additionalProperties":false},{"type":"object","properties":{"inputs":{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},"previewId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["inputs","previewId"],"additionalProperties":false}]},
      "permissions": ["read_project"],
      "resultStatuses": ["preview","executed","not_found","denied","expired"]
    },
    {
      "tool": "show_export_checklist",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"previewId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "permissions": ["read_project"],
      "resultStatuses": ["preview","executed","not_found","denied","expired","ambiguous"]
    },
    {
      "tool": "find_latest_version",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "find_stem",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"role":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","role"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "find_room_contribution",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"},"track":{"type":"string","maxLength":120,"pattern":"\\S"}},"required":["projectId","author","track"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_room_contribution","cache_verified_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "project_summary",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_project_file","read_installed_plugin_names","read_review_notes"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "missing_dependencies",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_project_file","read_installed_plugin_names"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "cross_daw_blockers",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"targetDaw":{"type":"string","maxLength":32,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_project_file"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "collaborator_activity",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","author"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_review_notes"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "create_private_link",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"allowDownload":{"type":"string","maxLength":5,"pattern":"\\S"},"allowStream":{"type":"string","maxLength":5,"pattern":"\\S"},"allowComment":{"type":"string","maxLength":5,"pattern":"\\S"},"expiresAt":{"type":"string","maxLength":40,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"approvalToken":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","approvalToken"],"additionalProperties":false}]},
      "available": true,
      "permissions": ["read_project","publish_scoped_version","create_project_link"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","preview","expired"]
    },
    {
      "tool": "play_section",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"commentId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","commentId"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"},"commentId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","author"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"position":{"type":"string","maxLength":32,"pattern":"\\S"},"versionId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","position"],"additionalProperties":false}]},
      "available": true,
      "permissions": ["read_project","open_player"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","opened_player"]
    },
    {
      "tool": "diff_versions",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"firstVersionId":{"type":"string","maxLength":128,"pattern":"\\S"},"secondVersionId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","firstVersionId","secondVersionId"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"since":{"type":"string","maxLength":40,"pattern":"\\S"}},"required":["projectId","since"],"additionalProperties":false}]},
      "available": true,
      "permissions": ["read_project"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "prepare_fl_studio_package",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"approvalToken":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","write_package"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","preview","expired"]
    },
    {
      "tool": "link_listener_analytics",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"linkId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_link_analytics"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "list_stems",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"role":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","role"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "open_in_ableton",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","open_daw"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","failed","unsupported"]
    },
    {
      "tool": "list_unresolved_comments",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","unsupported"]
    },
    {
      "tool": "list_recent_projects",
      "argumentSchema": {"type":"object","properties":{},"required":[],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "download_activity",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"linkId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_link_analytics"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","unsupported"]
    },
    {
      "tool": "find_samples",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"role":{"type":"string","maxLength":40,"pattern":"\\S"},"limit":{"type":"string","maxLength":2,"pattern":"^[1-9][0-9]?$"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_project_file","read_sample_library"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "export_plugin_recipe",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"track":{"type":"string","maxLength":120,"pattern":"\\S"}},"required":["projectId","track"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"approvalToken":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","approvalToken"],"additionalProperties":false}]},
      "available": true,
      "permissions": ["read_project","read_project_file","write_project_folder"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","failed","unsupported","preview","expired"]
    },
    {
      "tool": "check_plugin_recipe",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"path":{"type":"string","maxLength":1024,"pattern":"\\S"},"targetDaw":{"type":"string","maxLength":32,"pattern":"\\S"}},"required":["projectId","path","targetDaw"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"track":{"type":"string","maxLength":120,"pattern":"\\S"},"targetDaw":{"type":"string","maxLength":32,"pattern":"\\S"}},"required":["projectId","track","targetDaw"],"additionalProperties":false}]},
      "available": true,
      "permissions": ["read_project","read_project_file","read_recipe_file","read_installed_plugin_names"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","unsupported"]
    },
    {
      "tool": "check_mix",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"file":{"type":"string","maxLength":1024,"pattern":"\\S"},"target":{"type":"string","maxLength":40,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","unsupported"]
    },
    {
      "tool": "compare_mix_to_reference",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"reference":{"type":"string","maxLength":1024,"pattern":"\\S"},"file":{"type":"string","maxLength":1024,"pattern":"\\S"}},"required":["projectId","reference"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_indexed_audio","read_sample_library"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","unsupported"]
    },
    {
      "tool": "review_takes",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"source":{"type":"string","maxLength":80,"pattern":"\\S"},"since":{"type":"string","maxLength":40,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","unsupported"]
    },
    {
      "tool": "compare_mix_versions",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"from":{"type":"string","maxLength":200,"pattern":"\\S"},"to":{"type":"string","maxLength":200,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","unsupported"]
    },
    {
      "tool": "check_delivery",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"file":{"type":"string","maxLength":1024,"pattern":"\\S"},"preset":{"type":"string","maxLength":40,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","unsupported"]
    },
    {
      "tool": "check_stems",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"folder":{"type":"string","maxLength":1024,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","unsupported"]
    },
    {
      "tool": "preview_session_report",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"since":{"type":"string","maxLength":40,"pattern":"\\S"},"reader":{"type":"string","maxLength":40,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_project_file","read_installed_plugin_names","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","preview"]
    },
    {
      "tool": "write_session_report",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"approvalToken":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","approvalToken"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","write_project_folder"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","failed","expired"]
    },
    {
      "tool": "recent_insights",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"limit":{"type":"string","maxLength":2,"pattern":"^[1-9][0-9]?$"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_studio_insights"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "next_fixes",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_studio_insights","read_review_notes"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "note_followup",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_review_notes","read_studio_insights","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "draft_note_reply",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_review_notes","read_studio_insights","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "send_readiness",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"},"version":{"type":"string","maxLength":3,"pattern":"^[0-9]{1,3}$"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_review_notes","read_studio_insights","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "prepare_send_package",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"},"version":{"type":"string","maxLength":3,"pattern":"^[0-9]{1,3}$"}},"required":["projectId"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"approvalToken":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","approvalToken"],"additionalProperties":false}]},
      "available": true,
      "permissions": ["read_project","read_review_notes","read_studio_insights","read_indexed_audio","write_project_folder"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified","failed","preview","expired"]
    },
    {
      "tool": "project_changes",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"version":{"type":"string","maxLength":3,"pattern":"^[0-9]{1,3}$"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_review_notes","read_studio_insights","read_indexed_audio"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "current_hint",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"dismissed":{"type":"string","maxLength":439,"pattern":"^hint_[0-9a-f]{16}(?:,hint_[0-9a-f]{16}){0,19}$"}},"required":["projectId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","read_studio_insights"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "dismiss_hint",
      "argumentSchema": {"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"hintId":{"type":"string","maxLength":21,"pattern":"^hint_[0-9a-f]{16}$"}},"required":["projectId","hintId"],"additionalProperties":false},
      "available": true,
      "permissions": ["read_project","dismiss_studio_hint"],
      "resultStatuses": ["denied","not_found","unavailable","ambiguous","verified"]
    },
    {
      "tool": "run_workflow",
      "argumentSchema": {"oneOf":[{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"workflow":{"type":"string","maxLength":40,"pattern":"\\S"},"targetDaw":{"type":"string","maxLength":32,"pattern":"\\S"},"author":{"type":"string","maxLength":128,"pattern":"\\S"},"reader":{"type":"string","maxLength":40,"pattern":"\\S"}},"required":["projectId","workflow"],"additionalProperties":false},{"type":"object","properties":{"projectId":{"type":"string","maxLength":128,"pattern":"\\S"},"runId":{"type":"string","maxLength":64,"pattern":"\\S"},"decision":{"type":"string","maxLength":10,"pattern":"\\S"},"approvalToken":{"type":"string","maxLength":128,"pattern":"\\S"}},"required":["projectId","runId","decision"],"additionalProperties":false}]},
      "available": true,
      "permissions": ["read_project","read_project_file","read_installed_plugin_names","read_review_notes","open_player","write_package","publish_scoped_version","create_project_link","read_indexed_audio","write_project_folder"],
      "resultStatuses": ["workflow","denied","not_found","expired","unavailable"]
    }
  ],
  "host": {
    "dawSeek": {"available":false,"reason":"The Ableton Live Remote Script is not connected."},
    "player": "wavi_project_link",
    "selectedProjectId": null,
    "projects": [{"id":"glass-harbor","name":"Glass Harbor"}]
  }
}
```

## Navigate to a review note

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
or `author` alongside the explicit local Studio `projectId`. Studio prefers
an exact author display name and otherwise accepts an unambiguous prefix; for
an author selector or an explicit “Take me to Maya’s latest comment” query,
it orders multiple notes by the source's
`createdAt` timestamp, never by audio offset or version number; missing
chronology or tied latest matches cannot execute. Do not send a version, offset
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
`denied`, `unavailable`. `target`, `note`, `warning`, and human-readable `reason` are
optional. The bridge may return HTTP 400 for invalid bodies or 401/403 for
failed bridge auth. `seek_verified` with `target: "ableton"` means the matching
local Live Set reported playback at the requested position. The note source
currently provides seconds, which Studio converts using Live's current tempo.
If the saved Set's modification time is later than the resolved mix's
`publishedAt`, Studio still seeks and includes
`"warning": "Set changed since this mix"` in the result and Copilot reply.
When the source omits `publishedAt`, a save after the note's `createdAt` also
proves the Set was saved after publication. If neither timestamp is known,
or the file modification time is unavailable, Studio does not infer a
change. Unsaved edits cannot be detected from the file timestamp.
If Live is unavailable, the matching set isn't open, or the seek cannot be
confirmed, Studio opens only the resolved version's Project Link on its
configured `WEB_BASE`, adding `?t=<timestampSeconds>`. `opened_player` means
the OS accepted the open request, not that playback or seeking was verified.
See [Ableton note seek setup](ABLETON_NOTE_SEEK.md). FL seek is not implemented.

## Agent commands

These v1 tools advertise `available` and, when false, `unavailableReason`. Every command
requires an explicit local `projectId`. `verified` responses contain a
`receipt` with `tool`, `projectId`, a user-visible `summary`, and `evidence`
from the observed state. An error or preview is not a receipt.

Every answer a companion can get from these tools, generated by running Studio's real executor against a fixture
project, is in [docs/contracts/agent-receipts.json](contracts/agent-receipts.json). wavi-agent decodes a copy of it
in `StudioReceiptContractTests`. How to regenerate it and what a failure means: [receipt-contract.md](continuation/receipt-contract.md).

| Tool | Other arguments | Behavior |
| --- | --- | --- |
| `find_latest_version` | — | Reads the latest confirmed project revision from Studio's local library. |
| `find_stem` | `role` | Matches whole words in indexed stem filenames; multiple matches require clarification. |
| `list_stems` | `role` | Lists matching indexed audio stems by whole words in their filenames. |
| `diff_versions` | optional pair of `firstVersionId` and `secondVersionId`, or `since` (past timestamp) | Compares the two chosen or latest confirmed local revisions' recorded sizes and checksums, not tracks or plugins. Both explicit IDs must belong to the project. With `since`, compares the newest confirmed revision with the newest one created before that time; `not_found` says whether nothing is new or no older revision exists. |
| `prepare_fl_studio_package` | optional `approvalToken` | Previews local package creation without writing. Present the preview to the user; only after explicit approval replay with the token (same project and session, single-use, two-minute expiry). Verifies the derived folder and copied assets; does not create a converted FL Studio project or share files. |
| `create_private_link` | Preview: optional `allowDownload`, `allowStream`, `allowComment` (strings `"true"`/`"false"`), `expiresAt` (future timestamp). Confirm: only `approvalToken`. | Previews a scoped version with the dedicated mix and synced stems, honoring saved share exclusions. Explicit approval binds the files and permissions to the session for two minutes and is single-use. Private review requires streaming and comments; disabling either is explicitly rejected. Downloads default off and there is no default expiry. Studio lists the new link and reads its version files before reporting success. No invitations are sent. |
| `play_section` | `commentId`, `author` with optional `commentId`, or `position` (`minutes:seconds`) with optional `versionId` | An author must resolve unambiguously before Studio can use a preferred note ID; without one, the author must have exactly one matching note. With a timestamp, opens the authorized version player. `opened_player` does not verify playback. Without context, returns `unavailable`. |
| `link_listener_analytics` | optional `linkId` (tracking ID) | Reads recorded views, play starts, and downloads from the owner's Link Insights for one Project Link; multiple active links require clarification if no ID is given. Listener identities are unavailable. Partial or missing data does not produce a receipt. |
| `download_activity` | optional `linkId` (tracking ID) | Reports an authoritative count for that link or across the project's active links when available, but returns `unsupported` for downloader identities. |
| `open_in_ableton` | — | Opens only an authorized indexed `.als` and verifies the active set through the Wavi control surface. |
| `list_unresolved_comments` | — | Returns `unsupported`: the desktop review note response has no authoritative resolution field. |
| `list_recent_projects` | no arguments, including no `projectId` | Lists local projects modified since Monday in the Studio machine's time zone. It does not attribute edits to a particular person. |
| `project_summary` | — | One read-only summary from the project manifest (DAW, tempo, key, tracks, third-party plugins, indexed stems, missing resources), the authors of published review notes, and the last verified receipt this Studio session produced for the project. Says when notes or the project file could not be read instead of reporting zero. |
| `missing_dependencies` | — | Missing audio references and indexed files are observed on disk. Missing plugins are inferred from installed bundle names (macOS plug-in folders); when the folders could not be read the plugins are reported as unchecked, not missing. FL Studio, Logic and Pro Tools project files are not read, so their plugins are `unavailable` with the reason. |
| `cross_daw_blockers` | optional `targetDaw` (`ableton`, `fl-studio`, `reaper`, `logic`, `pro-tools`) | Explains why another DAW cannot open the native file, what a stem handoff keeps and loses, and which missing resources to fix first. Never claims format conversion. An unknown `targetDaw` returns `not_found`. |
| `collaborator_activity` | `author` | Lists that author's published review notes, newest first. Exact or first-name match; more than one matching author returns `ambiguous`. Studio cannot see edits made inside the DAW session and says so. The receipt carries `collaborator` (the verified author) so a client can resolve a follow-up “she” or “they”. |
| `find_samples` | optional `role` (`kick`, `snare`, `clap`, `hat`, `perc`, `808`, `bass`, `vocal`, `chop`, `pad`, `fx`, `loop`, `one-shot`, combinations such as `vocal chop`, or a family: `drums`, `bass`, `vocals`, `melodic`), optional `limit` (`"1"` to `"99"`, capped at 20; default 8) | Read-only Sample Scout. Ranks audio in Studio's own index (never downloads, generates or searches the internet) against the project's tempo and key from the manifest: same, relative or neighbouring key on the circle of fifths, and tempo within 3% straight, half or double time (loops only). Role comes from the file's role column (observed) or its name (inferred). Every evidence line is `path \| score N \| reason (observed or inferred: source); ...`. Files indexed in the project, matching its checksums or referenced by it, renders (mix, master, bounce) and missing files are left out; a tonal sample in a clashing key or a loop at a clashing tempo is counted, not suggested. When the session tempo or key is unavailable the summary says so and ranks by role only. Without `role`, the summary names parts the session lacks, judged only from the observed track list. `unavailable` when nothing outside the project is indexed; `not_found` when nothing fits or the role is unknown. |
| `export_plugin_recipe` | Preview: `track` (track name, a spoken word such as `vocal`, or `#N` for a position). Confirm: only `approvalToken`. | Previews a `wavi.plugin-recipe/1` file for one track's chain (Ableton Live and REAPER projects only) without writing. After explicit approval (same project and session, single-use, two-minute expiry) Studio rebuilds the recipe, refuses with `denied` if the chain changed since the preview, writes `<track>.wavi-recipe.json` into the project folder without overwriting, reads it back and compares SHA-256 before returning a receipt with `filePath`. The file never contains plugin binaries, saved plugin state, license data or file paths. See `docs/PLUGIN_RECIPES.md`. |
| `check_plugin_recipe` | `targetDaw` and either `path` (a `.wavi-recipe.json` inside the project folder, or `inbox/<name>` in the Studio inbox) or `track` | Read-only. Resolves each slot against the plug-in bundles installed on this computer: `installed`, `installed_other_format`, `missing`, `daw_native_not_portable` or `unknown` (not scanned). Missing and built-in slots get stock substitutes for the target DAW from a small curated category map, labeled "Substitute, not identical; settings will not transfer." No category means no substitute. Paths are confined to the project folder or inbox (no `..`, symlinks cannot escape), capped at 256 KiB and strictly schema-validated; a newer recipe version returns `unsupported`. |
| `check_mix` | optional `file` (an indexed file of this project: its id, exact indexed path, file name or name without extension), optional `target` (`spotify`, `apple music`, `youtube`, `tidal`, `amazon music`, `ebu r128`, `club`/`cd`/`loud`) | Read-only Mix Check ("Check my mix", "Check my mix in Glass Harbor": a project named after in, for or on is the `projectId`, resolved as for every tool). Measures the producer's own render: integrated loudness (ITU-R BS.1770-4, gated), short-term and momentary maximum, loudness range (EBU Tech 3342), sample peak, true peak (4x oversampled), clipped runs, DC offset, stereo correlation and effective mono, and a coarse five-band balance. Without `file` it picks the newest indexed render (name says mix, mixdown, master, bounce or final, Studio classified it as mix or master, or it sits in a Bounces/Renders folder; references and stems excluded) and the summary says which file and why. With `target`, the summary says what that platform's loudness normalisation will do (for example "Spotify will turn this down about 4.2 dB"); without one it uses Spotify as the stated reference. Targets are normalisation references, not rules, and each evidence line names its source. Never says a mix sounds good. A `file` that is not an indexed file of the project is `not_found` without touching the disk. `unsupported` for MP3, AAC/M4A, FLAC, Ogg, compressed AIFC, surround, over 1 GB or over 30 minutes; `unavailable` when the indexed file is missing on disk; `not_found` when no render or unknown target. Evidence lines carry the raw numbers. |
| `compare_mix_to_reference` | `reference` (an indexed audio file anywhere in Studio's library, by id, path, file name, name without extension or the leading words of its name), optional `file` (as for `check_mix`) | Read-only. Measures the mix and the reference and reports the integrated loudness and true peak differences, band balance differences with loudness matched (each band is a share of its own file's energy), loudness range and stereo correlation. Says plainly that a comparison shows differences, not which is better. Several matching references return `ambiguous`; none returns `not_found`; the mix itself as reference is `denied`. |
| `review_takes` | optional `source` (a source name or family, for example `vocal`, `guitar`, `Lead Vox`; never a path), optional `since` (an ISO timestamp in the past, or `last session`) | Read-only Take Review. Finds the project's indexed takes by name (`take N`, `tk N`, `pass N`, `comp`, `_03`, `vN`, `DI`, Pro Tools `_01-02`, trailing numbers; mixes, masters, bounces, stems, references and numbered samples such as `Kick 01` are excluded) and groups them by source stem from the file name (inferred) or the role column (observed). `last session` keeps the takes whose modified times chain back from the newest with gaps of 2 hours or less. Measures up to 40 takes per request, newest first, one file at a time, and names any it skipped. Per take: sample peak, true peak, full-scale runs of 3 or more samples, integrated loudness, RMS, noise floor (quietest 10% of 50 ms blocks), active fraction and duration. Flags: clipped (a run of 3+ full-scale samples or true peak above 0 dBTP), too quiet (peak below -18 dBFS), noisy (noise floor above -50 dBFS with at least 10% active), very short (under 2 s), inconsistent level (more than 6 LU from the median of a source group of 3 or more). The summary gives counts per flag and the takes that are clean by these measurements, ordered by name; it never says a take is the best and states that Wavi measures level, clipping and noise, not performance. Evidence is one line per take with its numbers and flags. `not_found` when no takes match; `unsupported` when every candidate is not WAV or AIFF; `unavailable` when none could be read; `denied` for a path as `source` or a future `since`. |
| `compare_mix_versions` | optional `from` (the older version) and `to` (the newer version): `v2`, `Mix v3`, `version 2`, a file name, an indexed path, or `latest`, `previous`, `first`. Both select among this project's indexed renders only | Read-only Mix Version Compare ("Compare the last two mixes", "Compare the last two mixes in Glass Harbor"). Groups the project's indexed renders (as `check_mix` finds them) by a normalized title: version markers (`v3`, `version 3`, `rev 3`, `Mix 3`, a trailing `_03`), dates, copy suffixes such as `(2)`, and render words (`final`, `final final`, `master`, `mix`, `bounce`) are stripped; words such as `instrumental` or `radio edit` are kept, because those are different renders, not later versions. A group is ordered by version number when every file in it has one, otherwise by modified time, and the receipt says which. Default: the newest WAV or AIFF render's group, newest against the one just before it. `to` alone compares it with the version before it; `from` alone compares it with the newest. Measures both, one after the other, and reports newer minus older: integrated loudness (about the same below 0.5 LU), true peak (0.5 dB), loudness range (1 LU), peak-to-loudness ratio (true peak minus integrated; 1 dB; lower measures more compression or limiting), clip runs, the five band shares with loudness matched (1 dB, the `compare_mix_to_reference` wording), duration (flagged above 1 s as an edit or a different tail), stereo correlation (0.1) and any format change. Leads with a headline sentence and ends with "These are measurements; Wavi does not judge which version sounds better." A name that matches several renders returns `ambiguous` with the candidates; a single version returns `not_found`; an unindexed name returns `not_found`; a typed path that is not an indexed render of this project returns `denied`; the same render on both sides is `denied`; a group with only one WAV or AIFF version is `unsupported`. |
| `check_delivery` | optional `file` (an indexed file of this project, as `check_mix` takes it) and `preset`: `distribution` (the default), `label` (an alias for distribution) or `mastering_handoff` (also `mastering`, `premaster`) | Read-only Delivery Check ("Check delivery for Glass Harbor", "Check the master for distribution in Glass Harbor"). Picks the render the way `check_mix` does and says which one and why, measures it on the analysis worker at user priority, and runs the preset's checks from the file header and measurements only. Each check is `pass`, `warn`, `fail` or `unknown` with the measured value and the threshold; nothing unmeasured is passed. `distribution` (common distributor guidance): WAV or AIFF; 44.1 kHz or higher; 16-bit or more (16-bit and 32-bit float warn, 24-bit preferred); stereo; no clipping (runs of 3 or more full-scale samples); true peak at or below -1.0 dBTP; leading silence 2 s or less below -60 dBFS; no truncated tail (last 50 ms peaking above -20 dBFS fails); DC offset under 0.001 (warn) and 0.01 (fail). `mastering_handoff`: WAV or AIFF; 44.1 kHz or higher; 24-bit or 32-bit float preferred (16-bit warns); sample peak ideally -3 to -6 dBFS (warn above -1 dBFS); limiting signs as a measurement (warn when PLR is below 8 dB with integrated above -11 LUFS); no clipping; leading silence 2 s or less (warn); no truncated tail, trailing silence 10 s or less (warn); dither always `unknown`. The summary leads with the pick, then a headline such as "2 of 9 checks fail: clipping (8800 runs) and true peak (+0.0 dBTP, limit -1.0). 1 warning: 16-bit (24-bit preferred).", and ends with "Checked against common delivery guidance, not a specific distributor's contract." Evidence has one `check |` line per check plus the `check_mix` measurement lines and an `edges |` line. An unknown preset or unindexed name is `not_found`; a typed path that is not an indexed file of this project is `denied`; a non-WAV or AIFF file is `unsupported`. |
| `check_stems` | optional `folder` (the name or project-relative path of an indexed folder of this project, such as `Stems` or `Exports/Night Drive Stems`) | Read-only Stem Pack Check for a remote mix hand-off. Picks the stem set and says which folder and why: the newest indexed folder named like a stem folder (Stems, Exports, Bounced Files, Consolidated, Multitracks, or any name with "stem" in it), else files named after the project's tracks (from the read-only manifest, when it is available), or the folder named. Mixes, masters, references and takes (by name or Studio role) are left out and listed in the evidence. Measures each WAV or AIFF stem on the analysis worker at user priority, from the header and measurements only. Eight checks, each `pass`, `warn`, `fail` or `unknown` with the measured values: same sample rate (fail); same bit depth (warn); same length within 1 ms (fail, naming each outlier and how much shorter or longer it is); start (warn only when every sounding stem has more than 50 ms of leading silence below -60 dBFS, "fine if intentional"; differing starts pass); clipping per stem (fail, runs of 3 or more full-scale samples); silent or near-silent stems (sample peak below -60 dBFS, warn); duplicate names (equal ignoring case fails, equal ignoring punctuation, extension and copy markers warns); file names (any of / \\ : * ? " < > |, a control character or a leading dot fails; over 100 characters or a space or dot before the extension warns). A check that would pass while some stem was not measured is `unknown`. Mono against stereo is reported as information only. The summary leads with the pick, then a headline such as "1 of 8 checks fails: clipping (Drums.wav, 3 runs).", and ends with "Measured from the files; Wavi does not judge the mix." Evidence has a `picked |` line, one `check |` line per check, one `stem |` line per measured stem, and `not measured |` and `left out |` lines. No stems found, or a folder that is not an indexed folder of this project, is `not_found` with what Stem Check looks for; two folders with the same name are `ambiguous`. Allowed from Studio Remote. |
| `preview_session_report` | optional `since`: an ISO timestamp in the past, `today`, `yesterday` or `last session` (the default); optional `reader` (up to 40 characters, like `mix engineer`), written as a plain `- For:` line in the Project section | Read-only Session Report: a short Markdown hand-off note for a collaborator who was not there. Gathers only what Studio already has or measures locally: project name and DAW from the manifest (`not detected` otherwise), confirmed versions and indexed renders made in the window, the latest `check_mix` result (left out when the project has no render), a `compare_mix_versions` result against the previous render (two or more renders), a `review_takes` summary for takes modified in the window, and `missing_dependencies` (worded as that tool words it, so inferred plugins stay "Likely missing"). `last session` chains versions, renders and takes back from the newest with gaps of 2 hours or less, as Take Review does. A section with no data is left out or says "None found in this window." Capped at 200 lines, footer included, which reads "Generated by Wavi from Studio's index and local measurements on <date>. Nothing was uploaded." Published review notes are not read. Returns `preview` with `approval.token`, `approval.confirmTool` (`write_session_report`), `approval.filePath` (`<project folder>/Wavi Notes/Session <YYYY-MM-DD HHmm>.md`) and `approval.document` (the exact Markdown). From Studio Remote it returns a `verified` receipt with the report lines as evidence and no token. `denied` for a future or unreadable `since`, or when `Wavi Notes` is a link or a file. |
| `write_session_report` | `approvalToken` from `preview_session_report` | Writes exactly the Markdown that was previewed (the token carries its SHA-256; nothing is rebuilt) after explicit approval (same project and session, single use, two-minute expiry; a token from any other tool is `denied`). Creates `Wavi Notes` inside the project folder when missing, refuses a `Wavi Notes` that is a symlink (even one pointing inside the project) or resolves outside the project folder, never overwrites (a taken name gets ` (2)`, ` (3)`, ...), reads the file back and compares SHA-256 before returning a receipt with `filePath`. Never uploads or shares. Desktop only: Studio Remote gets `requires_desktop`. |
| `recent_insights` | optional `limit` (1 to 99, capped at 10) | Read-only: what Studio's own background passes already found in this project during this run of Studio, newest first. Reads an in-memory log kept in the main process (`electron/insights/insightLog.ts`) of the events Bounce Insight (`bounce_insight`), Stem Insight (`stem_insight`), Take Insight (`take_insight`), Missing on save (`project_changed` with `missingDependencies`; an empty list, sent only when a file that had missing items is saved clean, reads "saved X with nothing missing"), Sample Insight (`sample_insight`) and Note Insight (`note_insight`) sent to the renderer: file or folder name, the measured numbers or counts and the time measured, nothing else (no full paths). A Note Insight line names the collaborator by the display name the published review notes returned, the published version number, the first two note times with their text cut to 60 characters and how many more, for example "Maya left 3 notes on published v3 (1:12 “vocal too loud in the chorus”, 2:40 “kick masks the bass” and 1 more)"; no comment ids, emails, account ids or player links. Notes Studio saw on its first read of a project this session, notes the server marks resolved and the signed-in account's own notes (when the server says so) are never logged. A Sample Insight line names the library samples that fit by file name, the session tempo or key they were ranked against with its provenance, and each key or tempo match with its provenance and source exactly as `find_samples` reports it. A Take Insight line names the source and each new take as `review_takes` names it (file name without extension), with only Take Review's labels (Clipped, Too quiet, Very short, Inconsistent level), for example "new Lead Vox take to check (Clipped: Lead Vox take 5)"; it never judges the performance. A Bounce Insight line also says how that bounce measured against the earlier bounce of the same mix when Studio measured one, in Mix Version Compare's wording and by file name only, for example "new bounce Glass Harbor Mix v3.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs; versus v2: +1.8 LU louder, true peak +0.6 dB)"; it never says which is better. For a bounce Studio classified as a master that fails a check of `check_delivery`'s default preset (distribution), the line adds the failures in `check_delivery`'s own wording, the first two named and the rest counted, for example "delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (2640 runs) and 1 more"; the evidence line lists every failure. A passing master adds nothing. It measures nothing and reads no file, audio or network. The log holds at most 50 insights, 10 per project, is never written to disk, and is cleared on sign out and account switch. Summary such as "Since 11:42 AM Wavi noticed 3 things in Glass Harbor: new bounce Glass Harbor Mix v3.wav (-2.9 LUFS, true peak 0.0 dBTP, 8800 clipped runs); new stems in Stems 2 (none of 8 checks fail, 1 warning); saved Glass Harbor.als with 2 missing items. The log covers only this run of Studio." Evidence has one line per insight starting with its time (the date too when it was not today). A plugin in a missing-items line counts as missing when no installed plugin matches its name, as in `missing_dependencies`. An empty log is still `verified`: "Wavi has not noticed anything new in Glass Harbor since Studio started." (or since the last sign out or account switch). Allowed from Studio Remote. |
| `next_fixes` | none | Read-only, no permission change beyond reading: a short ranked fix list for the project ("What should I fix next?", "What's left on this song?"), built only from facts Studio already has. Sources: the same in-memory insight log as `recent_insights`, and the published review notes through the same read `collaborator_activity` and `project_summary` use (no new request type). It measures nothing, reads no audio and does not re-read the project file. Rank, highest first: 1) `check_delivery` failures on the newest master (a bounce Studio classified as a master); 2) collaborator notes not marked resolved, grouped per author and published version, oldest first (resolved notes and the signed-in account's own notes are left out; when the server does not say whether a note is resolved, only notes on the newest published version count, notes on versions a newer publish replaced are dropped, and the receipt says it cannot tell); 3) missing plugins or files on the last save Missing on save read, newest save per project file (a later clean save of a file that had missing items is logged with an empty list and clears it); 4) failing checks on the newest stem export; 5) takes Take Insight flagged, a take named again listed once from the newer entry; 6) clipping or a true peak over -1 dBTP on the newest mix. Superseded items are dropped: only the newest master, the newest mix and the newest stem export count, and a mix measured before the newest master is dropped. At most 7 items, then "And N more." Each item gives the file, folder or collaborator by name only, the fact in the original check's wording, and, when the composer's own matcher (asked through the window, as for Studio Remote's `agent_text`) routes it to exactly that tool and fields, a next command such as `Check “Glass Harbor Master.wav” for distribution`, `Play from 1:12 in Glass Harbor` (only for a note on the newest published version, and never for a Studio Remote request, where playback is desktop-only: the phone gets `What did Maya say?` when that routes exactly) or `Review the lead vox takes`; otherwise no command is offered. When the notes read fails, the rest is listed, Note Insight's logged notes are listed with a caveat that Studio cannot say whether they were resolved since, and the summary says the notes could not be read. Summary such as "3 things to fix in Glass Harbor, from what Wavi measured and the notes it read this session, most urgent first: 1. Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks fail: ... Next: Check “Glass Harbor Master.wav” for distribution. 2. ... Not checked: the project was not re-read for missing plugins or files. The log covers only this run of Studio." Evidence has one line per shown item: rank, kind, the full fact, the time measured, and the next command if any. Nothing open is still `verified`: "Nothing open in Glass Harbor that Wavi has measured this session. Not checked: no master measured yet. ...". Allowed from Studio Remote. |
| `note_followup` | optional `author` (up to 128) | Read-only: "Did I address Maya's note?", "Did I fix Maya's note on Glass Harbor?", "What changed since Maya's note?". Finds the collaborator's most recent open note on the project from the published review notes read `next_fixes` uses, with its rules (resolved notes and the signed-in account's own notes are left out when the server says so; when it does not say, only notes on the newest published version count); without `author`, any collaborator's newest open note. The older render is the local file Studio recorded when it published that version: after a publish the server confirms (Publish Version, or a Project Link that publishes), Studio stores in its local database (`publish_records`, per signed-in account, main process only) the version id and number, the preview file's name, project-relative path and file id, and the sha256 the publish manifest sent for it. Nothing is recorded when the server answers that the version already existed (`skipped`, or `created: false`), or when the preview file no longer hashes to that sha256 right after the publish. The file is used only while it still hashes to that sha256, re-hashed before and after measuring. The newer render is a full mix or master of the same project (by the classifier role Studio indexed; stems and single tracks such as “Kick.wav” are left out wherever they were exported) whose own modified time is after the publish and after the published file's modified time (Bounce Insight measuring an older file later does not count), of the same kind (mix for a mix, master for a master), hashed, and skipped when byte-identical to the published audio; a newer render that can't be read is named (“Glass Harbor Mix v6.wav couldn’t be read, so Wavi compared Glass Harbor Mix v5.wav.”). Both are measured by Mix Check's analyser over the note's time plus or minus 12 s, clamped to both files (`startSeconds`/`endSeconds` on the analyser): gated loudness over the stretch, short-term maximum and true peak. Summary such as "Maya's note on published v4 at 1:12: “vocal too loud in the chorus”. Around 1:12 (1:00 to 1:24), Glass Harbor Mix v5.wav is 1.8 LU quieter than bounce.wav, the file Studio published as v4, and its true peak is 0.9 dB lower. Wavi can’t hear individual instruments; listen to confirm. Next: Play from 1:12 in Glass Harbor." Differences under 0.5 LU or 0.5 dB read "about the same". When sample rate, bit depth or channels differ, the summary adds Mix Version Compare's “Format changed from 44100 Hz 16-bit mono to 44100 Hz 16-bit stereo.” and, for mono against stereo, that the loudness difference may be from the channel change (the same audio measures about 3 LU quieter as mono); when the lengths differ by more than 1 s it says the section around the note may not line up. It never says the note is resolved and never says a vocal or any instrument changed. The next command `Play from m:ss in <project>` (`play_section` with a position: it opens the newest published version's authorized player at that moment, playback not verified; it does not play the local bounce) is offered only for a note on the newest published version and only when the composer's matcher routes it exactly to `play_section`; a note on an older version gets “What did <author> say?” instead when it routes exactly to `collaborator_activity`, otherwise nothing. Studio Remote gets no next command. Evidence: the note, the published render's name and sha256 prefix, the newer render's name, sha256 prefix and time, skipped renders, format and length caveats, the stretch, both renders' measurements, and the honesty line. Studio Remote gets the same evidence without the sha256 prefixes. Names only, no paths. Refusals say why and what would help: no publish record ("v3 wasn’t published from this Studio on this account"), the published file changed since or is gone, no newer render, the note past the end of a render, the notes unreadable, no open note from that author (`not_found`), or two collaborators matching the name (`ambiguous`). Allowed from Studio Remote. |
| `draft_note_reply` | optional `author` (up to 128) | Read-only, sends nothing: "Draft a reply to Maya's note", "Write back to Maya", "Help me reply to Maya on Glass Harbor", "Draft a reply to her note" (a pronoun is the last collaborator Studio verified). A trailing "today", "tonight", "tomorrow", "later", "now", "this week" or "this weekend" right after the author or the note words is not part of the name ("Write back to Maya tomorrow" is Maya). Runs `note_followup` (same note selection, publish record, renders and measurements, same refusals before a note is chosen) and words a short reply in the producer's voice from its facts only, such as "Hey Maya, thanks for the note at 1:12 on v4. In Glass Harbor Mix v5, that section (1:00 to 1:24) measures 8.0 LU quieter than v4. Can you give it a listen when I send it over? What do you think about “vocal too loud in the chorus” now?". The closing question is neutral whatever was measured: it never asks whether the change fixed the note, because the measurement can go the wrong way or show no change. Loudness first, true peak only when loudness is unavailable; differences under 0.5 LU or 0.5 dB read "about as loud as" or "about the same". The draft never says which instrument changed or that the note is fixed or resolved; the only words about the music that are not measurements are the collaborator's own note, quoted. When a `note_followup` caveat makes the number unreliable as a statement about the mix (one render mono and the other stereo, or renders that differ in length), the draft states no number: "Thanks Maya, got your note at 1:12 on v4 (“vocal too loud in the chorus”). I have a newer render, Glass Harbor Mix v5, and I’ll send it over.", the summary reads "Draft reply to Maya: “...” Draft only. Wavi didn’t send it. Wavi measured Glass Harbor Mix v5 around the note, but the renders are mono and stereo, so the draft leaves the number out; it and the caveats are in the evidence.", and the evidence keeps the measured line, the caveats and a `not in the draft` line. A format change of sample rate or bit depth alone, and a newer render that could not be read, keep the number in the draft. When `note_followup` refuses after choosing a note (no publish record, the published file changed or gone, no newer render, the note past the end, a measurement failed), the receipt is still `verified` with an acknowledgement only, "Thanks Maya, got your note at 1:12 (“vocal too loud in the chorus”). I haven’t compared a newer render against it yet.", and the refusal reason in the evidence. Refusals before a note is chosen (notes unreadable, no published versions, no open note from that author, two collaborators matching; an author named exactly as asked wins over one whose name only starts with it, so "Maya" with open notes from Maya and Maya Chen is Maya) and a changed session are returned as `note_followup` returns them. Summary: "Draft reply to Maya, from what Wavi measured around the note: “...” Draft only. Wavi didn’t send it." plus, when `note_followup` had caveats, "Check the caveats in the evidence before you send it; the draft leaves them out." Evidence: the note, the measured line (both render names, the stretch, the signed loudness and true peak differences), one `caveat (not in the draft)` line per `note_followup` caveat (format, mono and stereo, length, unreadable renders), what is not claimed, and "not sent". No reply endpoint exists for published review notes, so nothing is posted. Names only, no paths and no checksums anywhere in the receipt. The desktop receipt carries `draft`, the reply text, which the composer's Copy button copies to the clipboard (local only); a Studio Remote receipt has no `draft` field and the phone reads the draft in the summary. `collaborator` is the note's author. Allowed from Studio Remote. |
| `send_readiness` | optional `author` (up to 128), optional `version` (1 to 3 digits) | Read-only, sends and publishes nothing: "Is v5 ready to send?", "Can I send this mix to Maya?", "Ready to send Glass Harbor?", "What's left before I send this?", "Is it ready to send to her?" (a pronoun is the last collaborator Studio verified). Picks the newest full mix or master of the project (`isFullRender` in `electron/insights/noteFollowup.ts`, a render by `renderReason`, not missing, newest by the file's own modified time, WAV or AIFF; a newer non-WAV render is named as skipped); `version` keeps only renders whose file name carries that version as Mix Version Compare reads names ("Mix v5", "Master_05"), otherwise `not_found` naming the newest render. Then a checklist built only from facts Studio already has, each item checked or `not checked` with the reason: 1) levels: for a master (`isMasterName`), `check_delivery`'s distribution checks in its own wording (any fail or warning is something to check; an unknown check makes the item not checked); for a mix, clipped runs and a true peak over -1 dBTP as Bounce Insight and `next_fixes` flag them, with the integrated loudness beside Mix Check's default Spotify reference (-14 LUFS, a reference, not a rule, never a problem). The measurement is Bounce Insight's whole-file measurement when it measured exactly these bytes this run (path and sha256 match), otherwise one Mix Check analysis at background priority, re-hashed afterwards; a file that changed meanwhile, could not be read or could not be measured is not checked. 1b) for a mix, a Format line from the same measurement (bit depth, sample rate, channels): mono, under 44.1 kHz or under 16-bit is something to check; not measured is not checked. 2) open collaborator notes on the newest published version from the published review notes read `next_fixes` uses (resolved notes and the signed-in account's own notes are left out when the server says so), grouped per author; with `author`, only that collaborator's notes, by `note_followup`'s name rule (a whole display name or its leading words, an exact name beats a prefix match, two prefix-only authors are `ambiguous`), across every published version. A name that matches nobody with notes is never "ready to send to <name>": the line says Wavi found no notes from that name, suggests one close name ("did you mean Maya?", offering "Is this ready to send to Maya?"), and lists who has open notes (names only) as something to check, or is not checked when nothing is open. With a verified collaborator, other collaborators' open notes are named on the line. `note_followup` is run for the newest open note (same publish record, renders and stretch, background priority); its loudness (or true peak) difference is reported only when it compared exactly this render, otherwise the line says Wavi didn't measure that section for this render and the evidence gives `note_followup`'s reason; with a mono and stereo or a length caveat the number stays in the evidence only. Any open note counts as something to check: the receipt never says a note is fixed. Unreadable notes: not checked. No published versions or no open notes: clean. 3) missing plugins or files on the last save Missing on save read this run (newest save per project file, the `next_fixes` source); none read this run: not checked (the project file is not parsed again). 4) published: a publish record of this project for the signed-in account whose preview sha256 is this file's ("already published as v4") or none ("not published from this Studio yet"; a publish from another computer would not show); not checked when the account id is not known yet; information only. Summary: "Glass Harbor Mix v5.wav: 2 things to check before you send it to Maya.", or when nothing was found but something was not checked "...: nothing to check in what Wavi could check, but Wavi couldn't check missing plugins or files, so it can't say it's ready to send.", and only when every item was checked and clean "Glass Harbor Mix v5.wav looks ready to send to Maya: every check Wavi ran came back clean." Then one line per item ("Levels: clean. ...", "Maya's notes: to check. Maya: 1 open note on published v4 (1:12 “vocal too loud in the chorus”); around 1:12 (1:00 to 1:24), this render measures 8.0 LU quieter than v4.", "Missing plugins or files: not checked. Studio hasn't read a save of this project this session.", "Published: Not published from this Studio yet."), "Wavi can't hear individual instruments and never says a note is fixed. Wavi didn't send or publish anything." and up to three next commands the composer's matcher routes exactly, most urgent first: `Draft a reply to Maya's note on Glass Harbor` (only when `draft_note_reply` would pick that same note; the project is named so the draft is for the project just checked, and the command is dropped when the matcher would not keep that name as the project), `Play from 1:12 in Glass Harbor` (desktop only), `Check “Glass Harbor Master.wav” for distribution`, `Check the latest mix` (only when `check_mix` would pick this render), `Which plugins am I missing?`, `What should I fix next?`. Evidence: the render (name, sha256 prefix on the desktop, why picked, modified time), skipped renders, one line per item with its status and full fact, `note_followup`'s measured or refused line, what is not claimed, "not sent" and the next commands. Names only, no paths; Studio Remote gets no checksum prefixes and no play command. `collaborator` is the named collaborator's display name once it matches a note author on a published version; the headline names the recipient only then. Allowed from Studio Remote (phone label "Send Check"). The action "Send v5 to Maya" is not this tool: the composer answers "Wavi can't send mixes yet. Ask “Is v5 ready to send to Maya?”, or “Prepare v5 for Maya” to put a copy in Wavi Outbox." |
| `prepare_send_package` | Preview: optional `author` (up to 128), optional `version` (1 to 3 digits). Confirm: only `approvalToken`. | Writes locally after approval, sends nothing: "Prepare v5 for Maya", "Get Glass Harbor ready to send to Maya", "Package the mix for Maya", "Put together a send for Maya", "Prepare it for her" (a pronoun is the last collaborator Studio verified). The matcher does not know project names and returns the subject as said; the composer and the companion resolve it by exact name first and, only if no project has that name, without one trailing "mix", "song", "track" or "session" (never "project"). A subject that names no project ("Prepare dinner for Maya") is not found and nothing is previewed or written. The local half of sending: Wavi has no send endpoint. The preview runs `send_readiness` for the same author and version (same render selection, `pickSendRender`) and, only when a collaborator was named, `draft_note_reply` (same note, same honest draft rules; left out with the reason when it refuses, or when the draft measured another render than the one being packaged). It checks the disk before offering anything: the project folder (the `.als`/project file's folder) resolved with symlinks (refused when it can't be resolved), writable (refused when read-only), free space for the render plus 64 MB (refused when less, or when free space can't be read), and `Wavi Outbox` absent or a real folder whose real path is inside the project folder (a link, even one pointing back inside, or a file there is `denied`). It then returns `preview` whose summary lists exactly what would be written: "Prepare Glass Harbor Mix v5.wav for Maya in Glass Harbor’s project folder? Studio would create Wavi Outbox/2026-12-25 Maya/ with 3 files: Glass Harbor Mix v5.wav (a copy of the newest full render, 15.9 MB; the original is not moved or changed), Reply draft.txt, Send checklist.txt. Send check: <send_readiness head line> Nothing is sent or uploaded.", and `document`, one line per folder and file (the render's size in bytes and sha256 prefix) followed by the exact text of each text file. The folder is `<YYYY-MM-DD> <collaborator>` (local date; the name with path separators and look-alikes, control, format, bidi, default-ignorable and lone-surrogate characters removed, at most 64 code points and 200 bytes, a Windows device name suffixed with "_") or `<YYYY-MM-DD> Send` with nobody named; a taken name gets " (2)", " (3)". `Send checklist.txt` is a first line naming the render, project and time, then `send_readiness`'s head line, its item lines as the summary words them ("not checked" lines intact) and its honesty lines, then "Wavi prepared this folder on this computer. Nothing was sent or uploaded." `Reply draft.txt` is the draft text only. Confirm (same project and session, single use, two-minute expiry; a token from any other tool is `denied`): the source render is hashed again and must still match the preview's sha256 (otherwise `denied`, nothing created); the disk checks run again; `Wavi Outbox` and the package folder are created without following links and checked again after `mkdir`; the identity of both is checked again right before each write and each written file right after (a swap to a link is refused or reported); the render is copied with `COPYFILE_EXCL` and the copy hashed and compared with the source (a mismatch is `failed`, telling the producer not to send it); the text files are created exclusively (`wx`) with the previewed bytes and read back. Nothing is overwritten or deleted, ever; a failure part way is `failed` and names what is already in the folder. Receipt: "Prepared Glass Harbor Mix v5.wav for Maya in Wavi Outbox. Nothing was sent. The copy’s sha256 matches the original (<12 hex>). Wavi Outbox/2026-12-25 Maya holds Glass Harbor Mix v5.wav, Reply draft.txt, Send checklist.txt." plus, when the folder name was taken, which name was used; evidence: the folder, one line per file with bytes and full sha256, the copy check and "not sent". `filePath` is the copy, so the composer's existing Reveal WAV action (`shell:revealInFinder`, `shell.showItemInFolder`) shows it; no other action is added. `collaborator` is present only when the checklist or draft matched the name to a note author; a typed name nobody has notes under still names the folder and the receipt's words but is never returned as `collaborator`. Files in the `Wavi Outbox` directly inside a project folder are never indexed or reported by the watcher (`isWatcherIgnored` in `electron/watcher.ts`, and the event guard there) or imported by discovery and folder rescan (`shouldSkipDir` in `electron/discovery.ts`), so Bounce Insight, the follow-up hint, Stem Insight and Take Insight never treat a copy as a new render, and a publish excludes the folder. Not allowed from Studio Remote: `requires_desktop`, saved for the computer (Waiting on your computer); the executor also refuses `context.remote` outright. |
| `project_changes` | optional `version` (1 to 3 digits) | Read-only, sends, publishes and writes nothing: "What changed in Glass Harbor?", "What changed in this project?", "What changed since I published?", "What changed since I published v4?", "What changed since published v4?". The baseline is the newest published version (or `version`) from the published review notes read `next_fixes` uses; a version never published is `not_found` naming the newest, no published version is `not_found`, unreadable notes are `unavailable`. Since then, only what Studio recorded or measured: Studio's publish record for that version (signed-in account; names the file and the time; none means renders and files since are `not checked`, never guessed), the published file itself, hashed on every call when the record names it (a `published file` evidence line: still matching, or "The file Studio published as v4, bounce.wav, changed on disk after the publish (its sha256 no longer matches)" in the summary, never "nothing changed"; unreadable or a path no longer inside the project folder is `not checked`; it is reported there once, never as a render or an other file), new full mix or master renders of the same kind modified after the publish (`newerRenders`, with the publish time as the only cutoff), the newest measured against the published file over the whole file (Bounce Insight's measurement of the same bytes when it has one, otherwise the analyser at background priority; both hashed before and after, the published file must still hash to the recorded sha256, otherwise `not measured` with the reason; mono against stereo or renders that differ in length keep the number out of the summary, as `send_readiness` and `note_followup` do, "but the renders are mono and stereo, so the number is only in the evidence", with `caveat` evidence lines), open collaborator notes on that version and newer ones (`next_fixes`' rules), and other indexed files whose modified time is after the publish (names only, up to 10 in the evidence). Summary such as "Since you published v4 of Glass Harbor (bounce.wav, 1:00 PM): 1 new render, Glass Harbor Mix v5.wav. Over the whole file it is 8.0 LU quieter than bounce.wav, the file Studio published as v4, and its true peak is 8.0 dB lower. 1 open collaborator note on v4: Maya at 1:12 “vocal too loud in the chorus”. No other indexed file changed. Wavi measures the whole mix, so it can’t say which instrument changed, and it can’t see track or plugin edits inside the project. Next: Did I address Maya's note on Glass Harbor?" The next command names the project, so it runs on the project asked about whatever is selected, and is offered only when the composer's matcher routes it exactly to `note_followup` with that project. Evidence: `published`, `published file`, `render`, `measured` or `not measured`, `caveat`, `file`, `note`, `not checked`, `not claimed`, `next` lines. "What changed in Glass Harbor since I published v4?" and "What's new in Glass Harbor since I published?" route here; "What changed with Maya?" is `collaborator_activity` for Maya, never a project. Names only, no paths; Studio Remote gets no checksum prefixes. Allowed from Studio Remote (phone label "What Changed"). "What's new in Glass Harbor?" is `recent_insights` for that project, and a bare "What changed since v4?" stays `diff_versions`. |
| `current_hint` | optional `dismissed`: the client's dismissed hint ids, comma separated, at most 20, each `hint_` and 16 hex digits (pattern `^hint_[0-9a-f]{16}(?:,hint_[0-9a-f]{16}){0,19}$`, up to 439 characters) | Read-only, measures, sends and writes nothing: the hint the desktop composer would show for the project right now, for the Wavi Agent companion's quiet hint chip. Studio's window runs the composer's own hint code (`src/lib/companionHint.ts` over `deriveHint`) on that project's events only, without the composer's quiet state (typing, a pending approval): Bounce Insight, the follow-up after a bounce, Note Insight, the return digest, Stem, Take, Sample and missing-on-save hints, in the composer's priority order and 10 minute window. With `dismissed`, the window answers the composer's hints in order (the top hint, then the one the composer would show with that one dismissed, and so on, one more than the ids sent) and the first whose id is not in `dismissed` is returned, so a dismissed top hint never hides the next one (the follow-up after a bounce hint with problems). Hints dismissed or answered in the desktop composer, or dismissed through `dismiss_hint`, are skipped too (the window's own dismissal set, `src/lib/hintDismissalStore.ts`): each holds for the event it was made for and older ones, so a later event reusing the composer id is offered again here, while the composer itself keeps its rule of not repeating an id it dismissed itself (until sign-out, and across restarts for a day). The receipt's `summary` is the hint text word for word (names only; control, bidi, zero-width and other invisible characters removed), `evidence` holds the hint's reason when it carries no path, and `hint` is `{ "id": "hint_<16 hex>", "event": "followup_insight", "expiresAt": "<ISO 8601>" }`: the id is a hash of the project, the composer's id (which can hold a path or a checksum prefix) and the time of the event the hint came from, stable while the hint is the same, so a client's dismissal holds, and new when a later event reuses the composer id (a re-bounce over the same file name, the next return digest); `expiresAt` is when the composer stops offering it (10 minutes after that event); `event` is one of `bounce_detected`, `stem_insight`, `sample_insight`, `take_insight`, `note_insight`, `return_digest`, `followup_insight`, `version_created`, `project_changed`. `nextCommands` holds at most one command, only when the composer's matcher routes it to the same tool and fields with this project named ("Draft a reply to Maya's note on Glass Harbor", "Check the latest mix in Glass Harbor", "What should I fix next in Glass Harbor?") and it has no control, bidi or zero-width character; otherwise none, and never for a note hint, whose Play needs a version only the composer adds. The whole call answers within 7 s (under the companion's 8 s timeout): when the window's matcher is slow, the hint goes out with no command. With nothing to say: `verified`, `summary` "No hint for <project> right now. ...", no `evidence`, `hint` or `nextCommands`; when every hint Studio has was dismissed, `verified` with "No other hint for <project> right now: you dismissed the ones Studio has."; when the only hints Studio has were dismissed in its window's set, `verified` with a sentence that says where, as the window recorded it: "No hint for <project> right now: the ones Studio has were dismissed or answered in Wavi Studio." (desktop only), "... were dismissed in the Wavi Agent companion." (`dismiss_hint` only) or "... were dismissed, in Wavi Studio or the Wavi Agent companion." (both); when the top hint's text still looks like it carries a real path or a file URL (`file:`, any `scheme://`, two segments from the root or home such as `/Users/sam/` or `~/`, a drive letter, a network share; a note quoting " /verse" is not one), `verified` with "Studio has a hint for <project>, but it names a file by its full path, so it is not shown here." and no `hint`. No window or no answer, or an answer Studio cannot check: `unavailable`. Trust: the window supplies the hint and the matcher answers, as for `onMatchIntent`; a script in the window could show any text that passes these checks, and the companion re-routes the command with its own matcher and only fills its field on a click. Not offered to Studio Remote (the follow-up and the digest are desktop-only); a remote call is `denied`. Permissions: `read_project`, `read_studio_insights`. |
| `dismiss_hint` | `hintId`: one id `current_hint` returned (pattern `^hint_[0-9a-f]{16}$`) | Dismisses that hint in Wavi Studio too, for the Wavi Agent companion's chip x button: the desktop composer stops showing it, and later `current_hint` calls skip it. Changes only the composer's dismissal set in Studio's window, which Studio keeps in one small file on this computer for the signed-in account so it survives a restart (`electron/insights/hintDismissalFile.ts`, `hint-dismissals.json` in Studio's user data folder: salted hashes of the composer id and of the dismissed event's content, which surface dismissed it, the event time and an expiry; never a path, name, hint text or token): nothing is sent, nobody else can see it, and sign-out or an account switch clears it, file included. For that reason it runs without a preview or approval token, like opening the player: the click is the producer's explicit choice and the change is local UI state. The dismissal is recorded as made from the companion and holds for the event that hint came from (and older ones), on the desktop too: a later event that reuses the composer id (a re-bounce over the same file name that now clips, the next return digest) is a new hint and shows on the desktop, so a companion dismissal never hides a problem that arrived after it, and it lapses when that hint expires (10 minutes after its event). The composer's own dismiss button keeps its rule (that id stays quiet in the composer until sign-out or account switch); across a restart it is kept for a day but covers only the event it dismissed arriving again with the same content, so a digest with new content or a re-render that now clips shows again. After a restart the same event arriving again with the same content (the return digest for an unchanged fix list) gets its first receipt time back, so a dismissal still covers it and its `current_hint` id is the one it had before; a plain bounce notice is never matched this way, so a bounce after a restart is a new hint. The composer shows one quiet line, "A hint for <project> was dismissed in the Wavi Agent companion.", for a minute or until hidden. Main remembers, for this Studio session (the sign-in generation, so an access-token refresh keeps them; sign-out and account switches do not) and only while each is offered (10 minutes), which composer hint and event each `current_hint` id stood for; the composer id (which can hold a path) never leaves Studio, and the window receives only that id and time, never text from the client. The window records it only if that exact hint is still one the composer offers for the project. At most 6 companion dismissals per project in a rolling 10 minutes reach the desktop (kept in the same file, so a restart does not reset it); beyond that: `denied`, "Studio already took 6 dismissals for <project> from the companion in the last 10 minutes, so this hint still shows in Wavi Studio. Nothing changed in Studio; ...". Receipts (`verified`, with `dismissal: { "id": "hint_<16 hex>", "outcome": ... }`): `dismissed`, "Dismissed in Studio too: Wavi Studio won’t show this hint for <project> again. A newer bounce of the same file or the next digest still shows there.", evidence "Changed only which hints Studio shows, kept on this computer until this hint would have expired. Nothing was sent."; `already_dismissed` (the composer already hides it: dismissed or answered on the desktop before, including an earlier event with the same composer id in the same Studio run, or dismissed from the companion before; the summary says which) and `nothing_to_dismiss` (an id Studio did not issue, issued for another project or session, expired, or a hint no longer offered), each with evidence "Nothing changed in Studio." An id that does not match the pattern (only reachable without the bridge schema) is `denied` and never echoed. No window, no answer in time or an answer Studio cannot read: `unavailable`, saying Wavi cannot tell whether Studio recorded it (the client keeps its own dismissal either way). Not offered to Studio Remote, which never shows these hints; a remote call is `denied`. Permissions: `read_project`, `dismiss_studio_hint`. |

A `find_room_contribution` or `collaborator_activity` receipt may include `collaborator`, the author Studio verified (a published note author or a checksum-verified Room sender). Clients must only bind pronouns to this value, never to a name parsed from a file or track.

A `next_fixes`, `note_followup`, `send_readiness`, `project_changes` or `current_hint` receipt may include `nextCommands`, the next commands Studio offers in its order, each confirmed by the composer's matcher to route exactly; absent when there are none. Clients must take suggested commands from this field only, never from the summary's "Next:" or `next` evidence lines: those sit next to collaborator note text quoted verbatim, so a note could read like a command.

### Workflows (`run_workflow`)

A workflow is a fixed list of the typed commands above. It accepts no free-text commands and never approves anything itself.

| Workflow | Steps (effect) | Needs |
| --- | --- | --- |
| `session_preparation` | latest version (required), project summary, missing dependencies, a collaborator's notes when `author` is given. All read-only. | — |
| `review_note_resolution` | `collaborator_activity` (required), open that author's note in the player, "mark resolved" (reported `unavailable`: no resolution field). All read-only. | `author` |
| `collaborator_handoff` | missing dependencies (required), cross-DAW blockers, FL Studio package (local mutation, only for `targetDaw: "fl-studio"`), private review link (externally visible). | optional `targetDaw` |
| `release_preparation` | latest version (required), diff, missing dependencies, summary. Read-only; publishes nothing. Release composition is separate. | — |
| `missing_dependency_inspection` | missing dependencies (required), cross-DAW blockers. Read-only. | optional `targetDaw` |
| `mix_handoff` | `check_stems`, `check_mix`, `compare_mix_versions` (`skipped` with the tool's reason when it answers `not_found`, such as a single version), all read-only and optional, then `preview_session_report` (local mutation) whose approval runs `write_session_report`. Runs at once and stops at that one approval; uploads and shares nothing. | optional `reader` (letters, spaces, apostrophes and hyphens, up to 40) |

Start: `{projectId, workflow, targetDaw?, author?, reader?}`. A workflow with only read-only steps runs at once, and so does `mix_handoff`, whose one non-read-only step is a preview that writes nothing until its own token is approved; any other is returned as `proposed` and runs only after `{projectId, runId, decision: "start"}`.

Response `{"status":"workflow","run":{runId, workflow, title, projectId, status, note?, steps[], recovery[]}}`. Run `status` is `proposed`, `running`, `awaiting_approval`, `failed`, `completed` or `cancelled`. Each step has `id`, `title`, `tool`, `effect` (`read_only`, `local_mutation`, `externally_visible`), `approval` (`none`/`required`), `required`, `status` (`pending`, `running`, `verified`, `awaiting_approval`, `failed`, `unavailable`, `skipped`, `cancelled`), and the step's own `summary` and `evidence` (its receipt) or `reason`. `retryable: false` marks an `unsupported` answer. A step whose approval runs another tool carries `confirmTool` (`write_session_report` for the note), and while it awaits approval also `approvalDocument` (the exact text the write puts on disk; the executor's token carries its SHA-256) and `approvalFilePath`. A step that throws is recorded as `failed` and the run continues past it when the step is optional.

`recovery` lists the only decisions accepted next: `start`, `approve`, `skip`, `retry`, `cancel`. A step needing approval carries the executor's own `approvalSummary` and `approvalToken`; `approve` must echo that token, which keeps the two-minute, single-use, session-bound rules of a single command. `skip` applies to the awaiting step. A failed required step stops the run (`retry`, `cancel`); a failed optional step is recorded and the run continues. A second decision while a step runs is `denied`. Runs are bound to the session and project, expire after 15 idle minutes, and are dropped on a session change.

### Studio Agent composer

The authenticated desktop shell has a persistent Agent input. Use **Command+Shift+W** on macOS or **Control+Shift+W** elsewhere to focus it. Select a project or open its detail view for context. For “these two versions,” select both versions and submit again. Recent project, review-note and collaborator references are session-local and are cleared on account changes. “What did she change?” resolves only to the last verified collaborator in the same project; otherwise the composer asks who. Canonical project facts remain in Studio's existing Project Brain store.

The microphone button uses local Whisper only. Configure absolute paths with `WAVI_WHISPER_BINARY` and `WAVI_WHISPER_MODEL`, or use the existing `~/.wavi/whisper.cpp` layout (`build/bin/whisper-cli` and `models/ggml-base.en.bin`). The transcript is editable before sending a typed action. Voice does not fall back to cloud recognition; if the local setup is unavailable, type the command.

When a project is selected the composer may show one quiet Sample Scout line (renderer IPC `agent:sampleSuggestion`, main window only, signed in). It appears only when every track's name shows a missing part (drums, bass, vocals or melodic) and the producer's own library has a sample that fits the session key or tempo. Clicking it fills the input with a `find_samples` request; it never runs on its own, and it can be dismissed for that project.

When a collaborator leaves new notes on a published version, the composer may show one note line (watcher event `note_insight`, from `electron/collabNotes/noteInsight.ts`), for example “Maya left 2 notes on Glass Harbor (published v3): 1:12 “vocal too loud in the chorus”, 2:40 “kick masks the bass”. Play 1:12?”. Studio makes no new request for it: main watches the answers of the review-note read the window already makes every 20 seconds while reads succeed, backing off to at most 5 minutes per project while they fail (`review:listNotes`, `src/lib/reviewNotePollSchedule.ts`) and of `collaborator_activity` and `project_summary`. The first answer per project after sign-in is a baseline. Clicking fills “Play from 1:12 in Glass Harbor”, which routes to `play_section`; sending exactly that text adds the note's published `versionId`, so it opens that version, not only the latest.

When the producer comes back to a project that still has open items on its fix list, the composer may show one return digest line (watcher event `return_digest`, from `electron/insights/returnDigest.ts`), for example “Back on Glass Harbor: 3 things open, most urgent: Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (10460 runs) and 1 more. Fix list?”. It is built from the same answer as `next_fixes`: the insight log and the published review notes read, ranked by `collectFixes`; the count is every open item and the top line is `next_fixes`' first headline word for word. It measures nothing and has no endpoint or timer of its own, but each check does read the published review notes (the same `GET /api/desktop/projects/:cloudProjectId/review-notes` that `next_fixes` makes), so a project is checked at most once every 20 seconds, the window poll's per-project floor, however often the picker switches; the renderer passes the project the composer shows as the optional second argument of `agent:selectProject` (main window only, signed in), and only a change of that project can start one. At most one per project per run of Studio, never while signed out, never for an empty list, and never within 60 seconds of another proactive hint main sent for that project (`bounce_detected`, `bounce_insight`, `stem_insight`, `take_insight`, `sample_insight`, `note_insight`, `followup_insight`, `version_created`, or `project_changed` with missing items); a digest held back by any of these is not spent, so the next return can show it. Any proactive hint that arrives after the digest (any kind, any project) replaces it in the composer, so a new collaborator note is never hidden behind it. Cleared on sign out and account switch. The event carries the project id, the count and the headline (names only, no paths); it is not written to the insight log, so `recent_insights` and Studio Remote never show it. Clicking fills “What should I fix next?” (routes exactly to `next_fixes` with no project named) and points the picker at the digest's project; nothing runs until the producer sends it.

When Bounce Insight finishes measuring a new full mix or master of a project (role mix or master by `isFullRender` in `electron/insights/noteFollowup.ts`) and that project has an open collaborator note (`note_followup`'s note selection) on a version Studio published (a publish record exists), Studio runs `note_followup`'s own comparison for that note in the background (`electron/insights/followupHint.ts`, Mix Check's analyser at background priority over the note's moment plus or minus 12 seconds) and, only when it measured exactly that render, the composer may show one follow-up line (watcher event `followup_insight`), for example “Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?”. Loudness is stated when measured, else true peak; `note_followup`'s format, channel and length caveats are added as short tags in brackets (“format changed”, “mono and stereo”, “lengths differ”); it never says the note is resolved or names an instrument. Anything `note_followup` cannot compare (no publish record, the published file changed or is gone, the render is byte-identical, no stretch, a newer render than this bounce) gives no line at all, not a refusal. Only renders written during this run of Studio count: a render with a live watcher event, or one whose modified time is after Studio started (a folder scan's `bounce_detected` now carries `fromScan: true`, like `dependency_found`). At most one line per project, note and render checksum, and one attempt per project and render checksum, so saves and rescans never repeat it. Its review-notes read is the shared published read (the same `GET` as `next_fixes` and the window's 20 second check, through Note Insight): a read Studio made for the project in the last 20 seconds is reused, otherwise it waits until that read is 20 seconds old and reads once; no poller and at most one read per bounce. It and the plain bounce hint for the same render are never shown together. When Bounce Insight measured that render and found nothing to warn about (no clipped run, true peak at or under -1 dBTP, no Delivery Check failure), it replaces the bounce hint, and dismissing it does not bring the bounce hint back. When the measurement found a problem, or the render was not measured, the bounce hint stays and goes first, and the follow-up is offered only once the bounce hint is dismissed or answered, so a reply nudge never hides a render that would be sent back. It ranks above the note hint (priority 4.6, below a clipped take and an older digest is replaced by it like by any newer hint), and holds off the return digest like any other proactive hint. Desktop composer only: not written to the insight log, so `recent_insights`, `next_fixes` and Studio Remote never show it. Names only, no paths. Cleared on sign out and account switch. Clicking fills “Draft a reply to Maya's note” (offered only when it routes exactly to `draft_note_reply` with that author and no project) and points the picker at the hint's project; nothing runs or is sent until the producer sends it.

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
      "publishedAt": "2026-12-01T15:00:00Z",
      "playerUrl": "/project-link/authorized-v1-token",
      "notes": [
        { "commentId": "comment-id", "author": "Maya", "text": "Bring the vocal up at 0:12", "timestampSeconds": 12, "createdAt": "2026-12-01T16:00:00Z" }
      ]
    },
    { "versionId": "published-v2-id", "versionNumber": 2, "playerUrl": null, "notes": [] }
  ]
}
```

Each note may also carry two optional booleans, read only when they are booleans: `resolved`
(the note was marked resolved) and `authorIsViewer` (the signed-in account wrote it). Note Insight
uses them to stay quiet about resolved notes and the producer's own notes; without them it cannot
tell. They do not change `list_unresolved_comments`, which still answers `unsupported` until the
resolution field is authoritative.

`playerUrl` is the authorized pinned Project Link (same-origin absolute URL,
root-relative path, or `null` if none). `publishedAt` is optional and refers
to when that immutable mix was published, not when its link was created. An
empty `versions` array is valid.
401/403 become `denied`; 404, other failures and malformed responses become
`unavailable`. Studio does not read `asset_comments` directly. The web
endpoint and player support for `?t=` are separate integration work.

## Play the latest published mix

For “Play the latest mix,” send:

```json
{ "version": 1, "tool": "play_latest_mix", "arguments": { "projectId": "local-studio-project-id" } }
```

Studio uses the highest published `versionNumber` from the authenticated
endpoint above. It opens only that version's authorized Project Link on
`WEB_BASE`, with no timestamp. It does not fall back to an older link or local
bounce when the latest version has no authorized player.

```json
{
  "status": "opened_player",
  "target": "player",
  "version": { "projectId": "local-studio-project-id", "versionId": "published-v2-id", "versionNumber": 2 }
}
```

Other statuses: `not_found` (no project or published version), `unavailable`
(no authorized player, unavailable source, or failed open), `denied` (invalid
arguments or session/access denied), or `ambiguous` (tied version numbers).
An optional `reason` explains the outcome. This is not playback verification.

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

### Show my export checklist

This previews the account's sole saved **Export preset** as a checklist of
instructions. It never runs an export. Save a preset in Project Detail →
Versions → Saved skills. If several exist, preview one by name with
`run_saved_skill`.

```json
{ "version": 1, "tool": "show_export_checklist", "arguments": { "projectId": "local-studio-project-id" } }
```

```json
{
  "status": "preview",
  "previewId": "<preview-id>",
  "preview": {
    "projectId": "local-studio-project-id",
    "projectName": "Glass Harbor",
    "skill": { "id": "<skill-id>", "name": "Mix export", "kind": "export_preset", "items": ["Export WAV at 48 kHz"] },
    "inputSchema": { "projectId": { "type": "string", "required": true } },
    "permissions": ["read_project"],
    "action": "show_export_preset"
  }
}
```

After explicit confirmation, send:

```json
{
  "version": 1,
  "tool": "show_export_checklist",
  "arguments": { "projectId": "local-studio-project-id", "previewId": "<preview-id>" }
}
```

Success returns `status: "executed"` and `output` containing the same
object as `preview` above. The existing typed `Run skill <previewId>` also
works. Failures return `not_found`, `ambiguous`, `denied`, or `expired`
with a `reason`.
