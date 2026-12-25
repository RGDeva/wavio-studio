# Slice 25: project-scoped measuring commands and companion Cancel

Closes gaps the slice 22 to 24 audits left open. Studio: `feature/project-scoped-mix-check`. Companion (wavi-agent):
`feature/companion-cancel-and-scoped-check`.

## What shipped

### 1. Measuring a named project

"Check my mix in Glass Harbor", "Check the mix for Glass Harbor", "Check delivery for Glass Harbor", "Compare the last
two mixes in Glass Harbor" used to route nowhere, or ran on the selected project. Now:

- `src/lib/agentIntent.ts`: `matchScopedMeasuringIntent` takes a Mix Check, Delivery Check or Mix Version Compare
  phrase followed by `in`, `for` or `on` and a name. It tries the split points from the last one back, and the first
  split that leaves a phrase those matchers route wins, so "Check my mix in Lost in Tokyo" keeps "Lost in Tokyo".
  `scopedMeasuringTarget` rejects anything those tools already read as a target: platforms ("for Spotify"), delivery
  words ("for mastering", "for the label"), problems ("for clipping"), pronouns, determiners ("in the chorus"), DAWs,
  audio file names and render or version words (changesTarget's rule). "In this project" means the selected project.
  It runs before the unscoped matchers, so "Check the master for distribution in Glass Harbor" keeps the project
  instead of reading it as part of the preset phrase, and "Compare my mix to the last version in Glass Harbor" is a
  version compare, not a reference named "the last version in Glass Harbor".
- New base phrase: "Compare the last two mixes" (also masters, bounces, renders, mixdowns, mix versions) is Mix
  Version Compare. "Compare the last two versions" has no render word and keeps `diff_versions`.
- The companion's `WaviAgentCommand.route` mirrors it (`scopedMeasuringCommand`, `scopedMeasuringTarget`, and Mix
  Check moved into `mixCheckRoute` so the scoped matcher can reuse it). The companion also lacked Studio's
  "Check the mix for Spotify" form; added, since a scoped "...for Spotify in Glass Harbor" depends on it.
- No contract change. The project is resolved to `projectId` the way every tool's project is (composer:
  `resolveAgentProjectId`; companion: `WaviStudioCapabilities.commandProjectId`). An unknown name is "That project
  name did not match a unique indexed project" in the composer and `not_found` "No accessible Studio project named
  ..." in the companion, with nothing posted; two projects with the name ask which one. Studio Remote refuses a name
  other than the phone's selected project as before. Schemas, permissions, `bridgeSecurity` counts and the
  capability snapshot are unchanged.
- Next commands carry the project:
  - Studio's `send_readiness` offers "Draft a reply to Maya's note on Glass Harbor" (was "Draft a reply to Maya's
    note", which drafted for whichever project was selected). The route check requires the project to round-trip; a
    name the matcher would not keep (for example "My Song") drops the command rather than losing the project.
  - The companion's "Check my mix" after the fix list is "Check my mix in Glass Harbor" when that routes with the
    project, else the plain phrase.

### 2. Companion Cancel (audit F8)

- `WaviAgent/WaviStudioRequestCancellation.swift` (AppKit-free, unit tested): `WaviStudioRequestTracker` is a
  task-local the bridge marks right before any request that is not a GET; `WaviStudioPendingRequest` tracks the one
  pending request (begin, finish, cancel).
- `WaviStudioBridge.request` marks the tracker, and maps `URLError.cancelled` to `CancellationError` (it read as
  "Studio offline" before, which would have said "Nothing was sent").
- `CompanionManager.cancelPendingStudioRequest` cancels the task (which cancels its URLSession task), clears the busy
  state at once and shows "Stopped waiting. Studio may still finish it." once a command went out, or "Cancelled.
  Nothing was sent to Studio." only when the companion was still reading capabilities. Nothing is retried or
  re-staged. A cancelled request's late finish never clears a newer request's busy state.
- Panel: a **Cancel** button under the command field while a request is pending (`CompanionPanelView`).
- Voice: push-to-talk now listens while a request is pending, and only "stop waiting", "stop", "cancel" (whole
  phrases, `WaviAgentCommand.isStopWaitingPhrase`) does anything; any other phrase gets "Still waiting for Wavi
  Studio. Say “stop waiting” or click Cancel to stop waiting." and is not queued. Typed or spoken "stop waiting" with
  nothing pending: "Nothing is waiting on Wavi Studio." Never sent to Studio.
- Harness: `--cancel-after-ms N` before a phrase presses Cancel N ms into its request (see the harness README).

### 3. Studio after a cancelled request

Checked, no Studio code change needed:

- Studio's action handler is not stopped by a closed connection; it finishes and writes its answer into the closed
  socket without an error, and the bridge answers the next request (`electron/bridgeTimeout.test.ts`).
- A cancelled send package preview reserves a token nobody receives. It is single use, bound to session and project,
  and expires on the usual two-minute clock; the next preview gets its own token and its approval writes normally
  (`electron/insights/sendPackage.test.ts`). Expired tokens are dropped before a new one is reserved.
- A cancelled confirm may still write the folder (the companion's wording says Studio may still finish it).

## Tests

- Studio: `src/lib/scopedMeasuringIntent.test.ts` (new, in vitest.config.ts), `electron/insights/sendReadiness.test.ts`
  (reply command names the project, dropped when the name does not round-trip), `electron/insights/sendPackage.test.ts`
  (abandoned preview token), `electron/bridgeTimeout.test.ts` (caller that stops waiting). Receipts regenerated
  (`npx tsx scripts/agent-receipts.mts`, 95 receipts; only the send_readiness reply command changed) and copied to
  wavi-agent's fixture; `node eval/check-receipt-contract.mjs` matches.
- Companion: `WaviAgentTests/ScopedChecksAndCancelTests.swift` (routing parity table, unknown and ambiguous names,
  fix list Next, stop phrases, pending-request state, Cancel through the bridge against a stub Studio that holds the
  request), `ProjectChangesAndNextTests.swift` updated.
- `e2e/companion.e2e.cjs`: the four scoped phrases (plus an unknown project), and after the long render, a cancelled
  "Check my mix" and a cancelled "Prepare Glass Harbor for Maya", each followed by the same request, which must work.
- Intent corpus: new rows in wavi-agent `eval/intent-corpus.json`; both matchers agree on every row.

Results are in the slice report.

## Limitations

- Cancel cannot stop Studio: a cancelled measurement keeps using CPU until it finishes, and a cancelled confirm may
  still write. Studio has no cancel signal from the bridge yet.
- 32 cancelled previews inside two minutes would hit the pending-approval cap ("Too many pending approvals") until
  they expire.
- "Check my mix for Maya" reads Maya as a project name and answers that no project is named Maya. Safe (nothing
  runs), but it is not a send check. A trailing time word is not part of the name ("for Maya tomorrow" is Maya).
- After the slice 25 audit (F2), measurement, platform, listening, pronoun and time words after "for" or "on" are never a
  project: "Check my mix for true peak", "for headroom", "for streaming", "for radio", "for TikTok", "on headphones",
  "for you", "for now" fall back as before scoped checks. "Check my mix in Glass Harbor for Spotify" keeps both the
  project and the target; a Mix Check whose words after "for" carry no target it reads ("for true peak", "for TikTok")
  keeps the project and leaves the words out. A Delivery Check never drops its spec to keep a project ("Check delivery
  in Glass Harbor for the label" falls back). "Check my mix for Maya on Glass Harbor" still reads "Maya on Glass
  Harbor" as the name (not found, nothing runs). A project actually named after one of those words (Radio, Now) is not
  reachable by name in these phrases.
- A name starting with The, My and the like, or containing Mix, Master, Stems, Takes or Versions, is not routable by
  name, as for the other named tools.
  Slice 30 (`docs/continuation/reachable-project-names.md`) lifts this and the Radio/Now limit above for these
  measuring phrases: a quoted name, or a name Studio lists, is reachable whatever words it holds. The other named tools
  are unchanged; that report lists the names they still cannot reach.
- send_readiness Next commands (audit F5): every one now names the project just checked, offered only when it routes
  back to that project through the matcher: "Draft a reply to Maya's note on Glass Harbor", "Play from 1:12 in Glass
  Harbor", "Check the latest mix in Glass Harbor", "Check “Glass Harbor Master.wav” for distribution in Glass Harbor",
  "Is Glass Harbor ready to send to Maya?" (the did-you-mean question) and "What should I fix next in Glass Harbor?".
  Dropped, because no phrase carries a project for them: "Which plugins am I missing?" (missing_dependencies has no
  scoped form), and the did-you-mean question when a version was said ("Is v5 ready to send to Maya?" cannot also name
  the project). A project name the matcher would not keep ("My Song" reads as the selected project) drops them all.

## Native acceptance (Mac)

wavi-agent `docs/glass-harbor-acceptance.md` step 15: named-project checks with another project selected, the
unknown name, the reply Next command, and Cancel during a long "Check my mix", during "Prepare Glass Harbor for Maya"
and after **Confirm send package**, by button and by "stop waiting".

## Slice 25 audit fixes

- F1: "Cancel" or "Stop" with no request in flight turns down a pending preview or meaning choice: the approval and the
  choice are cleared and the panel says "Cancelled the preview. Nothing was written." (or "Cancelled the choice. Nothing
  was sent to Studio."); a later "Confirm send package" answers "No Studio command is awaiting approval". With nothing
  waiting at all it only says "Nothing is waiting on Wavi Studio." and leaves any receipt on screen. The decision is
  wavi-agent `WaviStudioSpokenRequestOutcome` (AppKit-free, unit tested), used by CompanionManager and the live harness
  (receiptStatus `preview_cancelled`, `choice_cancelled`). e2e: preview, "Cancel", confirm gives `no_pending_approval`,
  no approval token posted, no outbox change.
- F3: Cancel clears the Next row in the app, as the harness already did.
- F4: push-to-talk speech that started while a request was pending never clears an answer that arrived meanwhile: "stop
  waiting" then does nothing, other speech is dropped with "Wavi Studio answered while you were speaking. Say it again
  to send it." only when the notice line is empty.
- Bridge hardening: `request()` checks for cancellation before any request goes out, so every caller (review notes,
  play_section, saved skill, latest mix) stops after a Cancel during its capabilities read, not only agent commands.
- F2 and F5: see Limitations above.
