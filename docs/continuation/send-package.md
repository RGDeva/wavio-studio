# Send package (slice 21): `prepare_send_package`

"Prepare v5 for Maya", "Get Glass Harbor ready to send to Maya", "Package the mix for Maya", "Put together a
send for Maya". The local half of sending: Wavi has no send endpoint, so after the producer approves the
preview Studio puts everything needed to send the mix in one folder inside the project folder, and sends nothing.

```
<project folder>/Wavi Outbox/<YYYY-MM-DD> <Author or "Send">/
  Glass Harbor Mix v5.wav   byte copy of the newest full render, sha256 checked against the source
  Reply draft.txt           draft_note_reply's text (only when a collaborator was named and has a note)
  Send checklist.txt        send_readiness's lines as the summary words them, "not checked" lines included
```

## What shipped

- `electron/insights/sendPackage.ts` (new, Electron-free): `planSendPackage` (read-only: runs send_readiness and,
  for a named collaborator, draft_note_reply; checks the disk; builds the preview summary and document),
  `writeSendPackage` (runs only after the approval token is consumed), `sendPackageReceipt`, `isInOutbox`, and
  the injectable `PackageDisk` (realpath, writable, free bytes).
- `electron/agentCommands.ts`: `prepare_send_package` without a token returns `preview` through the existing
  `reserveApproval` (single use, session and project bound, two minutes), with `document` listing the folder,
  the render's size and sha256 prefix and the exact text of both files. With the token it consumes the
  approval and writes exactly the previewed bytes. `context.remote` is refused outright. `send_readiness` and
  the package share one `runSendReadiness` helper so the checklist in the folder is the same answer.
- `electron/insights/sendReadiness.ts`: an `onRender` callback (like note_followup's `onSelected`) gives the
  package the picked render's path and checksum without putting a path in the answer; the answer gains
  `checklist` (head line, item lines, honesty lines). `noteReplyDraft.ts`: `measuredFileName` on a measured
  draft, so a draft about another render than the packaged one is left out with the reason.
- Composer: no UI change. The existing Awaiting approval / Approve flow shows the summary and the document
  lines; after success the receipt's `filePath` is the copy, so the existing "Reveal WAV" button
  (`shell:revealInFinder` -> `shell.showItemInFolder`) reveals it. No shell command was added.
- Watcher (`electron/watcher.ts`): `isWatcherIgnored` adds the project's `Wavi Outbox` to the chokidar ignore
  rule and both folder scans, and `handleFileEvent` / `onEvent` drop any outbox path, so Bounce Insight, the
  follow-up hint, Stem Insight, Take Insight, missing-on-save and the renderer's bounce hint never see a copy.
  `PUBLISH_EXCLUDE` and the Ableton folder scan skip `Wavi Outbox` too. Discovery and folder rescan
  (`electron/discovery.ts`) did not until the audit follow-up below (F2).
- Allowlists and contracts: `studioActions.ts` schema (`oneOf` preview args or `approvalToken`), permissions
  `read_review_notes, read_studio_insights, read_indexed_audio, write_project_folder`, statuses add `failed,
  preview, expired`. `remoteReceiver.ts` `REQUIRES_DESKTOP` (as export_plugin_recipe and
  write_session_report), `phoneHandoff.ts` `HANDOFF_PREVIEW_TOOLS` and label "Prepare the send package for
  Maya". `docs/ACTIONS_CONTRACT.md` row and capability snapshot, `docs/REMOTE_AGENT_CONTRACT.md`.
- Matcher (`src/lib/agentIntent.ts`): `matchSendPackageIntent`, right after send readiness. "Send v5 to Maya"
  now answers "Wavi can't send mixes yet. Ask "Is v5 ready to send to Maya?", or "Prepare v5 for Maya" to put a
  copy in Wavi Outbox." (mirrored in Swift).
- Companion (`/home/user/wa-bounce-compare`, uncommitted): `case prepareSendPackage = "prepare_send_package"`,
  `sendPackageRoute` mirroring the TS matcher (author, project, version, pronoun), confirmation phrase
  "Confirm send package" like the other write tools, receipt validation accepting the copy's `filePath` and the
  collaborator for this tool only, tests and 9 corpus rows.

## Safety rules (all tested)

- Approval before any write: the preview writes nothing (`Wavi Outbox` does not exist after it); the token is
  single use; a token from another tool or a changed session is refused; a phone never gets a token.
- Copy: `copyFile(COPYFILE_EXCL)`, then the copy is hashed and must equal the sha256 the source had at preview
  time and again just before copying (a render changed since the preview is refused before anything is
  created). A mismatched copy is `failed` and says not to send it.
- Never overwrite, never delete: a taken folder gets " (2)", " (3)" (also when the name is taken between
  preview and approval); files use `wx` / `COPYFILE_EXCL`; a failure part way names what is already there.
- Inside the project folder only: the project folder is resolved with symlinks; `Wavi Outbox` as a link (even
  back inside the project) or a file is refused, at preview and again at write time; the package folder is
  checked after `mkdir`; folder and file names cannot carry separators.
- Refused when the project folder can't be resolved, is read-only, or has less free space than the render plus
  64 MB (or free space can't be read), at preview and again at write.

## Tests and results

- `npx tsc --noEmit -p tsconfig.json`: pass. `npx tsc --noEmit -p tsconfig.electron.json`: pass.
- New: `electron/insights/sendPackage.test.ts` (21), `electron/watcherOutbox.test.ts` (4),
  `src/lib/sendPackageIntent.test.ts` (22); added to `vitest.config.ts`. Updated: `sendReadinessIntent.test.ts`
  (clarify text), `bridgeSecurity.test.ts` (3 argument variants, agentCommand calls 60 -> 63),
  `remoteReceiver.test.ts` (+2: typed request waits on the desktop; a token from the phone never runs), `adapters.test.ts` (publish exclusion golden list gains `^Wavi Outbox$`).
- Full `npx vitest run`: 158 files, 3102 tests pass (after the golden list update; the first run failed only that golden test).
- Matcher diff over 1316 phrases (every quoted sentence in the intent tests, both e2e scripts, the remote
  examples, the companion corpus, the slice 20 list and 66 new package phrases), ba82668 vs this tree: 32
  phrases changed from null to `prepare_send_package`, 4 "Send ... to Maya" clarifies gained the package
  suggestion, 0 phrases taken from another tool.
- Swift: route binary builds; corpus check 158 rows, 0 mismatches; `swift test` 69 tests pass.
- Real-app e2e (fresh mocks): remote exit 0 (54 PASS, 0 FAIL, including the phone's "Prepare the mix for Maya"
  waiting on the desktop, the preview from the From your phone list writing nothing, and the write only after
  Approve). Assistant exit 0: `SEND-PACKAGE-PREVIEW`, `SEND-PACKAGE`, three `SEND-PACKAGE-FILE` lines,
  `SEND-PACKAGE-SHA256 match`, `SEND-PACKAGE-NO-HINT`. Transcript counts unchanged at 23 verified, 2 need
  detail, 3 approvals; the package step adds one approval and one verified receipt (24 / 2 / 4 overall).

## Limitations

- Nothing is sent. The producer sends the folder themselves (mail, Drive, AirDrop); Wavi has no send endpoint.
- The reply draft is included only when a collaborator is named. When draft_note_reply refuses, or measured a
  different render than the one packaged (for example "Prepare v5" while v6 is newer), the draft is left out and
  the preview says why.
- The checklist is a snapshot at preview time; the folder is not updated if things change later.
- Free space uses `fs.statfs` (`bavail * bsize`); on a network volume that reports nothing the package is refused.
- The copy is a plain byte copy; Finder tags, extended attributes and the original's modified time are not kept.
- The matcher can't know project names, so it passes the subject as said; the composer and the companion
  resolve it (exact name, then one trailing mix/song/track/session word removed). "Prepare dinner for Maya"
  routes here and ends as "which project?" with nothing previewed.
- Companion confirm through the bridge was not exercised on a Mac (no xcodebuild here).

## Mac acceptance steps

1. Open Wavi Studio with a project that has a published version, an open note from Maya and a newer bounce
   `Glass Harbor Mix v5.wav` in its folder.
2. Type "Prepare v5 for Maya". Expect Awaiting approval listing `Wavi Outbox/<today> Maya/` with three files and
   the render size; check in Finder that `Wavi Outbox` does not exist yet.
3. Click Approve. Expect "Prepared Glass Harbor Mix v5.wav for Maya in Wavi Outbox. Nothing was sent." and a
   Reveal WAV button that opens Finder on the copy. In Terminal, `shasum -a 256` on the copy and the original
   must match the receipt's prefix. Open `Reply draft.txt` and `Send checklist.txt`.
4. Wait 20 s: no new bounce or follow-up hint appears for the copy, and "What did Wavi notice?" lists no new
   bounce from Wavi Outbox.
5. Ask again: the new folder is `<today> Maya (2)`; the first is untouched.
6. Replace `Wavi Outbox` with a symlink to another folder and ask again: refused, nothing written there.
7. Lock the project folder (Get Info, Locked or read-only permissions) and ask: refused as read-only.
8. From a paired phone, type "Prepare v5 for Maya": the phone says it waits for the computer; Studio lists it
   under From your phone; choosing it shows the same preview; nothing is written until Approve.
9. In the companion, say "Prepare v5 for Maya": it should show Studio's preview and ask for "Confirm send
   package"; after confirming, the receipt should present the Studio summary.

## Audit follow-ups (slices 20 and 21, F1 to F12)

- F1 (companion): commands with an author decode by tool. Only navigate_to_comment and play_section take the
  review-note branch (`WaviStudioBridge.answersWithReviewNote`), so named send_readiness, prepare_send_package
  (including its preview), note_followup and draft_note_reply work again. `isValid` accepts `collaborator` for
  the tools that verify a person (`WaviAgentCommandResult.verifiesCollaborator`); any other tool naming one is
  still rejected, and only send packages carry a path.
- F2: discovery and folder rescan skip the project's Wavi Outbox (`isOutboxFolder` in `shouldSkipDir`), so a
  copy is never imported, queued for upload or analysed.
- F3: a name that matches nobody with notes on a published version is never "ready to send to <name>". The
  notes line says Wavi found no notes from that name, suggests one close name ("did you mean Maya?", with
  "Is this ready to send to Maya?" offered when it routes exactly), and lists who has open notes as something to
  check; with nothing open it is "not checked". A verified collaborator with nothing open can be ready, and
  other collaborators' open notes are still named. The package checklist inherits this.
- F4 (companion): send_readiness and prepare_send_package wait 120 s. A timeout on prepare_send_package says
  Studio may still be preparing and to check Wavi Outbox (after confirming) or that nothing was written
  (preview); it is never "failed" and there is no automatic retry.
- F5: "Ready to send to Maya" is author Maya; "Ready to send to the label/mastering/distribution" is unmatched
  again, as before slice 20. Mirrored in Swift; corpus rows added.
- F6: the receipt's `collaborator` is only a name matched to a note author; a typed name still names the folder
  and the receipt's words ("for Bob") but is never bound to "she". The companion binds only through
  `verifiedCollaborator(for:)`.
- F7: a mix gets a Format line from the measurement (mono, under 44.1 kHz or under 16-bit is to check); a
  Delivery Check warning on a master is to check, never clean.
- F8: publish records read as "not checked" when the account id is not known yet (`publishedAsForAccount`).
- F9: Studio records the identity of Wavi Outbox and of the package folder (opened with O_NOFOLLOW and held
  open), checks both right before each write and each written file right after (plain file, real path inside
  the folder). Node has no openat(), so a swap in the instant between a check and a write is reported, not
  prevented.
- F10: `safeFolderPart` strips control, format, bidi, default-ignorable, private-use and lone-surrogate
  characters and slash look-alikes, counts 64 code points and at most 200 bytes, and suffixes Windows device
  names; the write refuses a folder base the builder would not have made.
- F11: the outbox rule is the folder named Wavi Outbox (any case) directly inside a folder that holds a DAW
  project, at most two levels above the path; a relative path is resolved against the watched folder.
- F12: the matcher still returns a free-form subject verbatim ("Prepare Glass Harbor for Maya" as at
  27d40de). Resolving it (`sendPackageProject` in `src/lib/agentIntent.ts`, used by `resolveAgentProjectId`
  for this tool only) tries the exact name first and, only if no project has that name, the name without one
  trailing mix, song, track or session ("Glass Harbor mix" is Glass Harbor; never "project", so "Song Project"
  stays whole; an exact "Night Mix" wins). Neither matching is not found: nothing is previewed or written
  ("Prepare dinner for Maya"). Mirrored in the companion (`WaviAgentCommand.sendPackageProjectNames`,
  `WaviStudioBridge.commandProjectId(for:in:)`). The matcher diff over 1226 phrases against 27d40de changes
  only the five F5 "Ready to send to ..." phrases.
