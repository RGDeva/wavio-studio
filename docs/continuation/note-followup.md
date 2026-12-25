# Slice 17: note follow-up (`note_followup`)

"Did I address Maya's note?", "Did I fix Maya's note on Glass Harbor?", "What changed since Maya's note?"

## What shipped

- **Publish records** (`electron/db.ts` table `publish_records`, builder `electron/insights/publishRecord.ts`).
  After the server confirms a publish (`doPublishVersion`, and `createLocalProjectLink` when it publishes), main
  stores: account id, version id, local project id, version number (when the server returns one), the preview
  file's name, project-relative path and file id, the sha256 the publish manifest sent for the preview, and the
  time. Recorded only with a signed-in account, a confirmed version id, a preview the manifest named, a real
  sha256 and a relative path that stays inside the project folder. `INSERT OR IGNORE`: a repeat confirmation of
  the same version keeps the first record. Read only for the signed-in account (`getPublishRecord(account,
  project, version)`), so another account on the same machine never sees it. Never sent to the renderer or the
  phone except as the file name in a receipt.
  Why: the review-notes endpoint carries no audio identity for a published version, so this record is the only
  honest link from "published v4" to a local file.
- **Section measurement** (`electron/mixCheck/analysis.ts`). `startSeconds`/`endSeconds` analyser options run the
  same BS.1770 loudness, true peak and short-term code over one stretch, clamped to the file; the result carries
  `window`. `sanitizeAnalysisOptions` passes the two to the worker (zero start allowed). `probeMixFile` reads only
  the header for the length.
- **`note_followup`** (`electron/insights/noteFollowup.ts`, wired in `electron/agentCommands.ts` and `main.ts`).
  1. The newest open note from the author, using the review-notes read `next_fixes` uses and its rules.
  2. The publish record for that note's version. If there is none: refused ("v4 wasn't published from this Studio
     on this account ... publish the next version from Studio"). The recorded file is re-hashed. If the hash
     differs: refused ("has changed since it was published ... bounce new mixes to a new file name").
  3. The newer render: Bounce Insight entries measured after the publish (mapped by file name to exactly one
     indexed file) and indexed renders modified after it. Same kind as the published file (mix or master), never
     the published file. Each is hashed, and one byte-identical to the published audio is skipped and named.
  4. The stretch: note time plus or minus 12 s, clamped to both files (header lengths). Refused if the note is at
     or past the end of either file, or the stretch is under 1 s.
  5. Both files are measured one after the other on the analysis worker, then re-hashed. A file that changed
     meanwhile is refused.
  6. Receipt: measured facts only, with the 0.5 LU / 0.5 dB "about the same" thresholds from Mix Version
     Compare. It always says "Wavi can't hear individual instruments; listen to confirm." It never says the note
     is resolved. Next command: "Play from m:ss in <project>", only on desktop and only when the window's matcher
     routes it exactly to `play_section`.
- **Matcher** `matchNoteFollowupIntent` in `src/lib/agentIntent.ts`, placed before the fix list.
- **Contracts and allowlists:** ACTIONS_CONTRACT row plus capability snapshot, REMOTE_AGENT_CONTRACT,
  `REMOTE_READ_ONLY_TOOLS` and the label "Note Follow-up", the `studioActions` schema `{projectId, author?}` with
  permissions `read_project, read_review_notes, read_studio_insights, read_indexed_audio`, and the bridgeSecurity
  agentCommand count 57 to 58.
- **e2e:** a final step publishes Glass Harbor through `project:publishVersion` against the mock, which now
  implements presign, PUT, confirm, register-asset and publish-project-version behind a harness switch. Maya's
  note goes on the returned versionId, a quieter v5 is bounced, and the run prints `FOLLOWUP`.

## Swift corpus rows (companion WaviAgentCommand.swift)

| Phrase | Tool | Fields |
| --- | --- | --- |
| Did I address Maya's note? | note_followup | author: Maya |
| Did I address Maya’s note? | note_followup | author: Maya |
| Did I fix Maya's note? | note_followup | author: Maya |
| Did I fix Maya's note on Glass Harbor? | note_followup | author: Maya, project: Glass Harbor |
| What changed since Maya's note? | note_followup | author: Maya |
| What changed since Maya's note in Glass Harbor? | note_followup | author: Maya, project: Glass Harbor |
| What's changed since Maya's last note? | note_followup | author: Maya |
| Have I addressed Maya's comment? | note_followup | author: Maya |
| Did we handle Jordan's feedback? | note_followup | author: Jordan |
| Did I fix Maya Chen's note? | note_followup | author: Maya Chen |
| Did I address her note? | note_followup | context: collaborator |
| What changed since their note? | note_followup | context: collaborator |
| Did I fix Maya's note on this song? | note_followup | author: Maya (no project) |

These must stay as they are: "What did Maya say?" and "What did Maya change?" go to collaborator_activity.
"Show the open notes" goes to list_unresolved_comments. "What should I fix next?" goes to next_fixes. "What
should I do with Maya's note?" stays a clarify. "Address Maya's notes" stays the review_note_resolution workflow.
"What changed since v3?" stays diff_versions. "Did I address the note?" and "Did I address my note?" do not match.

## Limitations

- Only versions published from this Studio, on this account, since this build can be compared. Older versions,
  versions published from the web or another computer, and contribution publishes have no record, and the
  answer says so.
- The published file must be unchanged. Re-bouncing over `bounce.wav` after publishing makes the comparison
  impossible, by design.
- The comparison measures the whole mix over 24 s: integrated (gated) loudness, short-term maximum and true
  peak. It cannot hear a vocal, bass or any instrument. The K-weighting filter starts cold at the start of the
  stretch, which makes a negligible difference over 24 s.
- The Play next command opens the newest published version's player, not the local bounce. It is a way to
  re-listen to the moment, not to the new mix.
- The newer render must be a different full mix or master of the same kind whose own modified time is after the
  publish time (and after the published file's modified time) on this computer's clock.

## Tests

- `electron/insights/noteFollowup.test.ts`: note selection, newer-render selection, window clamping, wording,
  no-record and changed-file refusals, phone vs desktop next command, executor path, and `publishRecordFor`.
- `electron/mixCheck/sectionAnalysis.test.ts`: stretch measurement, clamping, the header probe and option
  sanitizing.
- `electron/publishRecords.test.ts`: the real db.ts SQL on real SQLite, covering create, idempotent re-run,
  account and project scoping, and first record kept.
- `src/lib/noteFollowupIntent.test.ts`: phrases and unchanged neighbours.

## Mac acceptance steps

1. Sign in, open a synced project, and put a dedicated `bounce.wav` (or `preview.wav`) at the project root. Make
   it longer than the note time you will use. Sync, then press Publish Version. The status shows "Published vN".
2. On the web, as a collaborator, leave a note on vN at, say, 1:12.
3. Bounce a changed mix to a new file (for example `Bounces/Song Mix v5.wav`). Wait for the bounce hint.
4. In the Agent composer, ask "Did I address Maya's note?". Expect: Verified, "Around 1:12 (1:00 to 1:24), Song Mix
   v5.wav is X LU quieter/louder than bounce.wav, the file Studio published as vN, and its true peak is ...", the
   "listen to confirm" line, and "Next: Play from 1:12 in <project>". No path anywhere.
5. Overwrite `bounce.wav` and ask again. Expect "has changed since it was published".
6. Ask about a note on a version published from the web. Expect "wasn't published from this Studio on this
   account".
7. From the phone (Studio Remote), send the same sentence. Expect the same measured answer with no Play command.
8. Sign out and sign in as another account, then ask again. Expect the no-record refusal.

## Audit fixes (slices 16 and 17)

What the audit of the return digest and note_followup found, fixed with a regression test each (every new
test failed on the previous code and passes now):

- M1: "Play from m:ss" is offered only for a note on the newest published version (play_section plays that
  one, the nextFixes.ts rule). A note on an older version gets "What did <author> say?" when it routes
  exactly to collaborator_activity, otherwise no next command.
- M2: a return digest no longer outranks a hint that arrived after it. Any newer hint (any kind, any
  project) replaces it in deriveHint (src/lib/proactiveHints.ts); dismissing that hint brings the digest
  back while it has not expired. The priority comment now says this instead of "never hides a fresh one".
- M3: no publish record for a publish answer with `skipped: true` or `created: false`.
- M4: when sample rate, bit depth or channels differ, the summary and evidence carry Mix Version Compare's
  "Format changed from ... to ..." (formatLabel is now exported from mixVersions.ts and shared), and for
  mono against stereo: "<mono> is mono and <stereo> is stereo, so the loudness difference may be from the
  channel change: the same audio measures about 3 LU quieter as mono than as stereo."
- M5: a candidate needs its indexed modified time after the publish and after the published file's own
  modified time. A Bounce Insight measurement after the publish only annotates a file that already passes.
- L1: candidates must be full mixes or masters by the indexed classifier role (classifier.ts, falling back to
  the name, and accepting role-less names with bounce/render/mixdown/premaster). Kick.wav, Lead Vox.wav and
  takes are left out wherever they were exported.
- L2: renders that differ in length by more than 1 s add "The renders differ in length by N s (m:ss and
  m:ss), so the section around the note may not line up."
- L3: newer renders that can't be read or hashed are named: "Glass Harbor Mix v6.wav couldn't be read, so
  Wavi compared Glass Harbor Mix v5.wav." plus a `skipped | ... | couldn't be read` evidence line, and in the
  not_found reason when none could be read.
- L4: rememberPublish (main.ts) now goes through confirmedPublishRecord, which re-hashes the preview file
  and records only when it equals the manifest checksum (and the account is unchanged after the hash).
- L5: the return digest reads a project's fix list (and so the review notes) at most once per
  DIGEST_READ_FLOOR_MS (20 s, equal to REVIEW_POLL_BASE_MS, asserted in the test). Comments and the contract
  no longer say it makes no request of its own.
- L6: Studio Remote receipts carry no sha256 prefixes; the desktop keeps them.
- L7: matchNoteFollowupIntent rejects pronouns, time words (yesterday, today, tonight, last week, this
  morning ...), "the X" forms and song or mix parts (kick, snare, bass, vocal(s), drum(s), synth, pad, lead,
  hat(s), mix, song, track, master), and accepts apostrophes inside a name ("Maya O'Brien's note"). Mirrored
  in the companion's WaviAgentCommand.swift with Swift tests and four corpus rows.

Limitations kept: the role check depends on the classifier's name patterns, so a full mix named only after
an instrument ("Bass Heavy Mix" is still a mix; "Bassline.wav" is not) follows the classifier. The digest's
20 s floor is its own; the window poll keeps its separate schedule, so one digest read can still land right
after a poll read.
