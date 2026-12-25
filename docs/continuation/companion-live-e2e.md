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

## Native acceptance on a Mac

Run wavi-agent `docs/glass-harbor-acceptance.md`, "Slices 15 to 21", with this Studio build. In addition:
render a long mix (10 minutes or more, 24-bit stereo) into Bounces, wait for Studio to index it, then say
"Check my mix": the panel must show Studio's verified Mix Check, never "start Wavi Studio".
