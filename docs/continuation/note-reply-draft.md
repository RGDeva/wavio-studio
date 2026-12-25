# Slice 18: draft a reply to a collaborator's note (`draft_note_reply`)

Branch `feature/note-reply-draft`, from slice 17 head `a4e7542`. Uncommitted, for review.

## What shipped

A read-only agent tool that words a short reply to a collaborator's newest open note, in the producer's
voice, from measured facts only. It writes nothing and sends nothing.

- "Draft a reply to Maya's note", "Write back to Maya", "Help me reply to Maya on Glass Harbor",
  "Draft a reply to her note" (a pronoun is the last collaborator Studio verified, as for note_followup).
- `electron/insights/noteReplyDraft.ts` runs `note_followup` (`electron/insights/noteFollowup.ts`) and
  words its facts. `noteFollowup` now also returns `facts` (author, version, note time and text, stretch,
  both render names, signed loudness and true peak differences, its caveat sentences) and takes an
  `onSelected` callback so a caller still knows the note when the comparison is refused. Its own receipt
  is unchanged.
- Measured draft, for example:
  "Hey Maya, thanks for the note at 1:12 on v4. In Glass Harbor Mix v5, that section (1:00 to 1:24)
  measures 8.0 LU quieter than v4. Can you give it a listen when I send it over? Does that fix “vocal too
  loud in the chorus” for you?"
  Loudness first; true peak only when loudness is unavailable; under 0.5 LU or 0.5 dB reads "about as
  loud as" or "about the same". It never says which instrument changed or that the note is fixed. The only
  words about the music that are not measurements are the collaborator's note, quoted, never paraphrased.
- No comparison (no publish record, the published file changed or gone, no newer render, note past the end,
  a measurement failed, or nothing measurable): still `verified`, with an acknowledgement only, "Thanks Maya,
  got your note at 1:12 (“vocal too loud in the chorus”). I haven’t compared a newer render against it yet.",
  and note_followup's reason in the evidence as `no comparison | ...`.
- Refusals before a note is chosen (notes unreadable, no published versions, no open note from that author,
  two matching collaborators) and a changed session come back exactly as note_followup returns them.
- note_followup's caveats (format change, mono and stereo, length, unreadable renders) never go in the draft;
  each is an evidence line `caveat (not in the draft) | ...` and the summary adds "Check the caveats in the
  evidence before you send it; the draft leaves them out."
- Summary ends "Draft only. Wavi didn’t send it." Evidence ends with a `not sent` line.
- Desktop: the receipt carries `draft`; the composer shows a "Copy draft" button (pointer cursor, aria-label
  "Copy draft reply") that writes it with `navigator.clipboard.writeText`, as the share sheet copies links,
  and shows "Copied" or "Couldn’t copy". Phone: no `draft` field and no copy action; the draft is in the
  summary.
- Names only: render names and the collaborator's display name. No paths, no checksums anywhere in the
  receipt, desktop or phone (note_followup's sha prefixes are not carried over).

## No reply endpoint

Searched the code and docs for a reply or comment POST. Published review notes are read only
(`electron/reviewNotes.ts`); there is no endpoint to reply to one. The only reply POST is the Room thread's
`reply` action (`electron/roomRequest.ts`, `POST /desktop?_route=room`, used by `src/components/RoomThread.tsx`),
which replies to a Room note event in a pinned Room, a different system from published review notes. It is not
used and nothing is sent.

## Contracts

- `AgentCommand` gains `draft_note_reply`, in `NOT_ACTIONS`; receipt type gains optional `draft`.
- `studioActions`: schema `{projectId, author?}` (author up to 128), permissions `read_project,
  read_review_notes, read_studio_insights, read_indexed_audio`.
- `remoteReceiver`: in `REMOTE_READ_ONLY_TOOLS`, label "Reply Draft".
- `docs/ACTIONS_CONTRACT.md`: capability snapshot entry and table row. `docs/REMOTE_AGENT_CONTRACT.md`:
  allowlist and a paragraph. `electron/bridgeSecurity.test.ts`: agentCommand count 58 to 59.

## Matcher (`src/lib/agentIntent.ts`, `matchReplyDraftIntent`)

Needs a drafting lead (draft, write, compose, prepare, start or make a reply, response or answer to;
write back to; help me reply, respond, write back or answer to). Runs before note_followup. Possessive form
first, so "Maya's note" is never read as a two-word name. "Draft a reply to the note" asks "Whose note?".
Rejects non-people as note_followup does, plus me, myself, everyone, all, and unmatched possessives
("Maya's message").

## Swift corpus rows (companion WaviAgentCommand.swift)

| Phrase | Tool | Fields |
| --- | --- | --- |
| Draft a reply to Maya's note | draft_note_reply | author: Maya |
| Draft a reply to Maya’s note. | draft_note_reply | author: Maya |
| Write back to Maya | draft_note_reply | author: Maya |
| Write a reply to Maya's comment | draft_note_reply | author: Maya |
| Draft a reply to Maya | draft_note_reply | author: Maya |
| Help me reply to Maya's feedback | draft_note_reply | author: Maya |
| Help me respond to Jordan | draft_note_reply | author: Jordan |
| Draft a quick reply to Maya Chen's latest note | draft_note_reply | author: Maya Chen |
| Draft a reply to Maya O'Brien's note | draft_note_reply | author: Maya O'Brien |
| Compose a response to Maya | draft_note_reply | author: Maya |
| Help me reply to Maya on Glass Harbor | draft_note_reply | author: Maya, project: Glass Harbor |
| Draft a reply to Maya's note on Glass Harbor? | draft_note_reply | author: Maya, project: Glass Harbor |
| Write back to Maya Chen in Glass Harbor | draft_note_reply | author: Maya Chen, project: Glass Harbor |
| Draft a reply to Maya's note on this song | draft_note_reply | author: Maya (no project) |
| Draft a reply to her note | draft_note_reply | context: collaborator |
| Write back to her | draft_note_reply | context: collaborator |
| Help me reply to them | draft_note_reply | context: collaborator |
| Draft a reply to his comment | draft_note_reply | context: collaborator |
| Draft a reply to the note | clarify | Whose note? For example “Draft a reply to Maya’s note”. |

No match: "Write back to me", "Draft a reply to yesterday's note", "Draft a reply to the kick's note",
"Draft a reply to the label", "Draft a reply to Maya's message", "Write back to everyone".
Unchanged neighbours: "Did I address Maya's note?" and "What changed since her note?" note_followup;
"What did Maya say?" and "What did Maya change?" collaborator_activity; "Resolve Maya's notes" and "Work
through Maya's notes" the review_note_resolution workflow; "What should I fix next?" next_fixes; "Show the
open notes" not a draft.

## Tests

- `electron/insights/noteReplyDraft.test.ts` (11): measured wording, first-name greeting, true peak fallback,
  about-the-same thresholds, no instrument or fixed claims outside the quoted note, acknowledgement wording,
  caveats only in evidence, refusal to acknowledgement, no newer render, refusals before selection and a
  changed session returned as is, desktop `draft` vs phone summary only, no path or checksum.
- `src/lib/replyDraftIntent.test.ts` (15): phrases, projects, pronouns, clarify, non-people, neighbours.
- Both added to `vitest.config.ts`.

## e2e

`e2e/assistant.e2e.cjs`, right after FOLLOWUP: sends "Draft a reply to Maya's note", prints `REPLY-DRAFT
<draft>`, fails with `REPLY-DRAFT-MISSING` unless verified with FOLLOWUP's LU figure, "Draft only", and no
path or checksum. Clicks Copy draft and reads Electron's clipboard: `REPLY-COPIED` or
`REPLY-COPY-UNVERIFIED (...)` (not a failure). Skip with `E2E_SKIP_REPLY_DRAFT=1`. Transcript counts unchanged.

## Limitations

- The draft refers to the newer render by name ("Glass Harbor Mix v5") though the collaborator has not
  heard it; "when I send it over" leaves sending to the producer. Wavi does not publish or share it.
- Greeting uses the first word of the display name.
- The draft quotes the note cut to 60 characters (shortText), with an ellipsis when longer.
- Inherits every note_followup limit (publish records only from this Studio, same-file hash, whole-mix
  measurement).
- Swift mirror not done here; rows above are for the companion.

## Mac acceptance steps

1. Publish a project from Studio with `bounce.wav` as the preview; have a collaborator leave a note at 1:12.
2. Bounce a quieter mix under a new name into the project folder; wait for its bounce hint.
3. Type "Draft a reply to Maya's note". Expect Verified with the draft quoted, the LU figure matching
   "Did I address Maya's note?", and "Draft only. Wavi didn’t send it.". Open Execution receipts: no paths,
   no sha256.
4. Click Copy draft; paste into Notes: exactly the draft. "Copied" shows next to the button.
5. Ask "What did Maya say?" then "Write back to her": same draft for Maya.
6. Bounce a stereo version against a mono published file: draft has no format words; evidence shows
   `caveat (not in the draft)` lines and the summary asks to check them.
7. Overwrite `bounce.wav` after publishing and ask again: acknowledgement draft, `no comparison` evidence.
8. From the phone (Studio Remote), "Draft a reply to Maya's note": the draft is in the summary, no copy
   action, no paths. Confirm in the web player that no reply was posted.
