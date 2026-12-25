# Companion against a live Studio (slice 23): `e2e/companion.e2e.cjs`

For many slices the companion could not read Studio's capabilities and nobody noticed, because the companion
was never run against a running Studio: both sides were tested against fixtures of each other. This slice runs
the companion's own Studio code against the real built Studio on Linux, end to end.

## What shipped

- wavi-agent `Tools/StudioLiveHarness/` (new SwiftPM package, not in `WaviAgent.xcodeproj`): a command-line
  executable that compiles the app's own files through symlinks to `WaviAgent/` (`WaviAgentCommand`,
  `WaviStudioBridge`, `WaviStudioCapabilities`, `WaviStudioResultPresentation`, `WaviCommandHistory` and the
  files they need) plus a Linux-only `Combine` stand-in. Each phrase goes through the real
  `WaviAgentCommand.route` and `confirmationTool`, the real bridge (capabilities fetch, argument schema,
  `isValid`, per-tool timeouts, preview then confirm) and the real presentation. The steps `CompanionManager`
  takes between those calls (binding "her" to the collaborator Studio verified, the approval notice "... Click or
  say ‘Confirm send package’.", the notices for bridge errors) are mirrored in `main.swift`, since
  `CompanionManager` needs AppKit. One JSON line per phrase: route, requests (tokens masked, HTTP status, elapsed
  ms), receipt status, `isValid` on Studio's raw answer, verified collaborator and the panel text.
- Discovery is the companion's: `127.0.0.1:47821` and the token Studio writes to `~/.wavi/bridge-token`. Pairing
  needs no approval in the product, so there is nothing to drive in the UI. `WAVI_BRIDGE_TOKEN_PATH` overrides the
  token path for tests only (Foundation on Linux ignores `HOME`); the app has no such override.
- The harness observes requests through a forwarding `URLProtocol` and enforces each request's timeout the way
  macOS does for Studio's bridge (it answers in one piece, so idle time is the whole wait).
  swift-corelibs-foundation does not, and without it the bug below passed on Linux.
- Studio `e2e/companion.e2e.cjs` (new): the assistant run's setup (Glass Harbor, v2 and v3 bounces, Maya's v3
  note, publish through Studio's IPC as v4, Maya's note at 1:12 on v4, `Glass Harbor Mix v5.wav`), then the
  phrases below through the harness in one session, each printed as `COMPANION <phrase> => <status> | <first
  panel line>`. Skips with `COMPANION-SKIPPED` when `WAVI_COMPANION_HARNESS` is unset. `e2e/README.md` has the
  details and every assertion.

## Bug found and fixed

**A running Studio was reported as not running.** `WaviStudioBridge.commandTimeout` gave 120 s only to the send
check, the send package and the network or DAW tools; every other tool waited 8 s. check_mix, note_followup,
draft_note_reply, check_delivery, the compares, review_takes and check_stems all read whole renders, takes or
stems. Against the live Studio, "Check my mix" on a 12-minute 24-bit stereo render took about 15 s, and the
companion showed "Unavailable: start Wavi Studio. Nothing was sent." while Studio was measuring. Fixed in
wavi-agent `WaviStudioBridge.swift`: those tools wait 120 s like the send check (lookups keep 8 s). Tests in
`WaviAgentTests/SendPackageBridgeTests.swift`: `everyToolThatMeasuresAudioWaitsLongerThanEightSeconds` and
`aMixCheckIsPostedWithTheLongTimeout` (the stub Studio sees 120 s on the check_mix post, 8 s on next_fixes). The
e2e's long-render step fails without the fix (`error:studio_offline`, 8000 ms) and passes with it (about 12 s).

Also corrected: wavi-agent `docs/glass-harbor-acceptance.md` said a second **Confirm send package** reads
**Expired**. The companion forgets the preview once confirmed, so it reads "No Studio command is awaiting approval.
Request a preview first." and sends nothing; Studio's own refusal of a reused token stays as documented.

No receipt shape changed, so `docs/contracts/agent-receipts.json` was not regenerated; wavi-agent's
`node eval/check-receipt-contract.mjs` reports it matches (91 receipts).

## What the run covers

| Phrase | Companion shows |
|--------|-----------------|
| What changed in Glass Harbor? | Not a Studio command on either side (Studio's matcher returns null too): the companion would ask the assistant; nothing is sent to Studio |
| Check my mix | verified check_mix for Glass Harbor Mix v5.wav |
| What should I fix next? | verified next_fixes naming Maya's notes on v3 and v4 |
| Did I address Maya's note? | verified note_followup, measured against bounce.wav published as v4; Maya verified |
| Draft a reply to Maya's note | verified draft, "Draft only. Wavi didn’t send it." |
| Is Glass Harbor ready to send to Maya? | verified send_readiness |
| Prepare Glass Harbor for Maya | preview notice ending "Click or say ‘Confirm send package’."; no Wavi Outbox yet |
| Confirm send package | verified "Prepared Glass Harbor Mix v5.wav for Maya in Wavi Outbox. Nothing was sent."; three files on disk, sha256 matches |
| Draft a reply to her note | "her" bound to Maya; verified draft |
| Send v5 to Maya | clarify: "Wavi can’t send mixes yet. ..."; nothing sent |
| Is Moonlight Parade ready to send to Maya? | "Unavailable: No accessible Studio project named “Moonlight Parade”. ..."; no action posted |
| Confirm send package (again) | "No Studio command is awaiting approval. Request a preview first."; no second folder |
| Check my mix (12-minute render) | verified, not a timeout |

Desktop approval: Studio has none for a bridge request. The companion's preview reserves Studio's one-time
approval token and the companion's confirmation spends it; the run records that Studio's window shows no Approve
(`COMPANION-DESKTOP-APPROVAL`). Only Studio Remote (the phone) needs the desktop to approve.

## Results

- Harness: `swift build --product StudioLiveHarness` (Swift 6.0.3, Linux): builds.
- `e2e/companion.e2e.cjs` with the harness: `COMPANION-PASSED 13 phrases`; without the env var:
  `COMPANION-SKIPPED`, exit 0.
- wavi-agent Linux `swift test` (scratch package linking the app's test files): 91 tests pass. Intent corpus
  against Studio's matcher: 163 rows, 0 mismatches.

## Limits and what still needs a Mac

- Speech (push-to-talk, transcription, transcript review), the panel and overlay UI, Reveal in Finder, the
  assistant path and the suggested "Next:" row's look all need the Mac. The harness reports what the panel would
  show; it does not render it.
- The `CompanionManager` steps are mirrored, not shared. If `CompanionManager` changes its notices or pronoun
  binding, update `main.swift` too.
- No Ableton runs here, so DAW seeks are not exercised; the phrases cover the bridge's command, preview and
  confirm paths.
- Gaps seen, not changed: "What changed in Glass Harbor?" has no Studio route on either side, so on a Mac it
  goes to the assistant. The companion's "Next:" row suggests nothing after the fix list, follow-up, draft, send
  check or package (`WaviCommandHistory` has no entries for those tools); Studio's receipts carry their own "Next:".

## Audit follow-up (slices 22 and 23)

Fixed:

- **Studio's 20 s bridge cap cut off slow actions (F1).** Every bridge request had a hard 20 s timer that answered
  `504 {"error":"Bridge handler timed out"}` while the handler kept running, and the companion read that 504 as
  "Studio did not confirm the review action." So a send package confirm that took 20 to 120 s (hash, copy, hash
  again on a long WAV or an external disk) was reported as a failure while Studio went on writing Wavi Outbox, and
  any measurement over 20 s failed the same way. Now `electron/bridgeTimeout.ts` gives `POST /v1/actions` 125 s (a
  hard cap just above the companion's 120 s wait) and keeps 20 s for every other route. Test:
  `electron/bridgeTimeout.test.ts` (real HTTP on an ephemeral port, fake timers: an action that takes 21 s or 100 s
  answers 200, one past 125 s gets 504 and its handler still finishes, `/v1/capabilities` still gets 504 at 20 s).
  Companion side (wavi-agent `WaviStudioBridge.swift`): an HTTP 504 is handled exactly like the companion's own
  timeout. Confirming a send package reads "Studio didn’t answer in time, but it may still be preparing the send
  package. Check Wavi Outbox in the project folder before asking again."; a measuring tool reads "Studio is still
  working on it: measuring a whole render takes a while on a long file or a slow disk, and it didn’t answer in time.
  Ask again in a moment."
- **"Nothing was sent" after a request was sent (F8).** A timeout used to become `studioOffline`, shown as
  "Unavailable: start Wavi Studio. Nothing was sent." The request had reached Studio, so that was false. Now any
  timeout or 504 is "Studio didn’t answer in time; it may still finish. Ask again in a moment." (after a confirm:
  "... Check Studio before asking again."). "Nothing was sent" stays only where the request never left: Studio not
  listening (connection refused), no token, the user cancelling, or a validation refusal before posting. Swift tests
  in `WaviAgentTests/SendPackageBridgeTests.swift`: `aTimeoutOnAnyOtherToolSaysStudioMayStillFinishNeverNothingWasSent`,
  `aStudio504AfterConfirmingIsTreatedLikeATimeout` (exactly one action request), `aStudio504OnAMeasuringToolSaysStudioIsStillWorking`,
  `aRefusedConnectionIsStillOffline`, and the updated `aTimedOutConfirmationSaysCheckWaviOutboxAndDoesNotRetry`.
- **The receipt contract test only passed in UTC (F2).** `poolMatchGlobs` used a relative path, which vitest never
  matches (it matches the absolute path), so the test ran in a worker thread that cannot pin TZ. The glob is now
  `**/electron/agentReceiptsContract.test.ts`. `TZ=Asia/Kolkata npx vitest run electron/agentReceiptsContract.test.ts`:
  4 failed before, 4 passed after.
- **e2e port and token (F7).** `e2e/companion.e2e.cjs` checks that 127.0.0.1:47821 is free before launching and fails
  with "COMPANION-FAILED port 47821 in use (...): quit Wavi Studio, or whatever listens on 127.0.0.1:47821, and run
  again", and again if app.log says the bridge did not start. Before, a running Studio on a dev machine made the
  run fail with `error:unauthorized` and no stated cause. The run deletes `<out>/home/.wavi/bridge-token` when it
  finishes.
- **The companion's approval showed only the summary (F4).** `WaviAgentCommandResult.Approval` now decodes Studio's
  `document`, and the panel shows it collapsed under "Show what Studio would write" before the Confirm button: the
  folder, the render line, and the full Reply draft.txt and Send checklist.txt text, as the desktop preview shows.
  The panel is SwiftUI and does not compile on Linux, so the disclosure itself is unverified here (Mac step in
  wavi-agent `docs/glass-harbor-acceptance.md`, step 12). The harness reports the same text as `approvalDocument`,
  and the e2e asserts it holds the reply draft and checklist. Swift test:
  `StudioReceiptContractTests.aSendPackagePreviewCarriesTheExactFilesTextForThePanel`.

No receipt shape changed: Studio already sent `document`; the companion now reads it. wavi-agent
`node eval/check-receipt-contract.mjs`: matches (91 receipts).

Results after these fixes: both tsc pass; full vitest 160 files, 3132 tests pass; wavi-agent Linux `swift test`
96 tests pass; intent corpus 163 rows, 0 mismatches; real-app e2e with fresh mocks: companion `COMPANION-PASSED 13
phrases` (long render 14 s, token file gone afterwards), remote `ALL PASSED`, assistant exit 0. With a dummy
server on 47821 the companion run stops at once with the port message.

Known limitations, documented and not changed:

- **A Studio-advertised regex runs on the companion's main actor with no time limit (F5).** `WaviStudioCapabilities`
  accepts any pattern `NSRegularExpression` compiles and matches it on the `@MainActor` bridge. A process that is not
  Studio but listens on 127.0.0.1:47821 could advertise a catastrophic pattern (for example `^(a+)+$` with a long
  project id) and freeze the companion's UI. Such a process already gets the bridge token and could fake receipts,
  so the new exposure is a denial of service only. Inferred from ICU's behaviour, not executed. Fix when picked up:
  accept only the pattern shapes Studio ships (`\S`, short anchored digit patterns), or reject nested quantifiers and
  cap `maxLength`.
- **The harness mirrors `CompanionManager` by hand, so the e2e can pass while the app differs (F6).** Known
  divergences: no organize-preview or "open the older one" branches in routing; no fallback from `.unknown` with a
  chosen meaning to `WaviReviewAction.typedRoute`; no transcript-review stage (every phrase, "Confirm send package"
  included, is dispatched as if Send was clicked); `explicitToolRoute` and `tryLocalReviewFallback` are reported, not
  run, and `voiceRoute` always runs as non-local with an assistant configured; `submitStudioReviewRequest` lacks the
  pending guard, cancellation checks, `voiceSessionProblem = .studioDisconnected` and the
  `WaviSavedSkillAction.ValidationError.projectChanged` case; dictation errors never clear `commandApproval`;
  requests go through the harness's forwarding `URLProtocol` (own session, redirect refuser, emulated macOS timeout)
  rather than the bridge's `WaviBridgeRedirectGuard` session; and the app compiles with
  `SWIFT_DEFAULT_ACTOR_ISOLATION = MainActor` while the harness package does not. Fix when picked up: move the steps
  between route and bridge into a shared non-AppKit type both call.
- Still open from the audit: no Cancel control while a Studio request is pending (the companion stays busy until the
  answer or the 120 s timeout), and nothing fails a CI run that skips the companion e2e (`COMPANION-SKIPPED` exits 0;
  no CI job runs the e2e today).

## Native acceptance on a Mac

Run wavi-agent `docs/glass-harbor-acceptance.md`, "Slices 15 to 21", with this Studio build. In addition:
render a long mix (10 minutes or more, 24-bit stereo) into Bounces, wait for Studio to index it, then say
"Check my mix": the panel must show Studio's verified Mix Check, never "start Wavi Studio". Pause Studio in Activity
Monitor during a "Check my mix" for over two minutes: the panel reads "Studio is still working on it: ...", never
"start Wavi Studio" or "Nothing was sent". Before confirming a send package, open "Show what Studio would write" and
check the reply draft and checklist text are there.
