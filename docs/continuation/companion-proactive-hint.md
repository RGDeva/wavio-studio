# Companion proactive hint: continuation report

Branch `feature/companion-proactive-hint` from `b33d2e3` (Studio) and from `1c7c351` (wavi-agent). Uncommitted, for review.

## What shipped

The Wavi Agent companion now shows Studio's own top proactive hint, the one the desktop composer shows, as a quiet chip
in its panel. After the v5 bounce in the Glass Harbor run, the chip reads, word for word like the composer:
`Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?`, with the
command `Draft a reply to Maya's note on Glass Harbor` under it. Clicking the command fills the command field. Nothing
is sent, confirmed or spoken by the chip.

### Studio: the `current_hint` agent tool (read-only)

- No new heuristics. The hint is computed by the renderer's existing `deriveHint` (`src/lib/proactiveHints.ts`) over the
  same `watcher:event` stream the composer uses. Main cannot import renderer code, so it asks the window the way Studio
  Remote asks the matcher (`electron/remoteIntentBridge.ts`, now a shared `createRendererRequest` with
  `createRendererIntentMatcher` and the new `createRendererHintReader`).
- `src/lib/companionHint.ts` (new, pure): filters events to the project, runs `deriveHint` with no dismissals and no
  quiet state (the companion keeps its own dismissals; desktop dismissals are not applied), maps the hint id prefix to
  the event it came from, and drops the command of a note hint (its Play needs a version id).
- `src/lib/remoteIntent.ts` `listenForCompanionHint()`: records events with `recordEvent`, clears them on account
  change, answers `remote:current-hint` (`electron/preload.ts` `remote.onCurrentHint`). Started in `src/main.tsx`.
- `electron/insights/currentHint.ts` (new): treats the window's answer as untrusted. Validates shape and lengths,
  refuses any path in the text, gives an opaque id `hint_` + 16 hex of sha256(projectId, composer id), and keeps a
  suggested command only when it re-routes through `matchIntent` to the same project; it is rewritten to name the
  project ("Draft a reply to Maya's note on Glass Harbor", "What should I fix next in Glass Harbor?", "Check the latest
  mix in Glass Harbor"), otherwise dropped. No hint: verified receipt "No hint for <project> right now. ..." with no id
  and no command. Window silent or session changed: unavailable.
- `electron/agentCommands.ts`: tool `current_hint`, receipt field `hint: { id, event }`, `nextCommands` (at most one).
  Remote callers are denied in the executor. `electron/studioActions.ts`: schema `{ projectId }`, permission
  `read_studio_insights`. Not in `REMOTE_READ_ONLY_TOOLS` (comment in `electron/remoteReceiver.ts`) and deliberately not
  in `REQUIRES_DESKTOP`, which would park phone requests.
- Contracts: `docs/ACTIONS_CONTRACT.md` row, capability snapshot and nextCommands sentence; `docs/REMOTE_AGENT_CONTRACT.md`
  "not offered" bullet; `docs/contracts/agent-receipts.json` regenerated (98 receipts: `current_hint.followup`,
  `.none`, `.unavailable`), copied byte for byte to wavi-agent.

### Companion (wavi-agent)

- `WaviAgent/WaviStudioHint.swift` (new, AppKit-free): `WaviStudioHintPresentation` (verified, valid, same project, the
  command must route to a tool with this project named, no confirmation) and `WaviStudioHintSchedule` (clock injected):
  about every 60 s and on panel open (at most every 15 s), never while a request, voice turn, transcript review,
  preview or meaning choice is pending, never offline or when off, doubling backoff to 10 min on errors, dismissed ids
  never shown again (bounded at 200).
- `WaviAgentCommand.swift`: `.currentHint`, `Receipt.hint`, `isValid` rules (hint only on `current_hint`, id
  `^hint_[0-9a-f]{16}$`, known event, at most one command, command needs a hint).
- `CompanionManager.swift`: `studioHint`, `isStudioHintDisplayEnabled` (UserDefaults, default on, display only), a
  10 s schedule check task, offline clearing, `dismissStudioHint()`. `MenuBarPanelManager.swift`: asks on panel open.
  `CompanionPanelView.swift`: the chip (text, command fills the field, x dismisses) and a **Show Studio hints** toggle.
- Harness: `--hint [project]` and `--dismiss-hint` (README updated).

## Tests

- Studio: `src/lib/companionHint.test.ts` (7), `electron/insights/currentHint.test.ts` (11), a new denial test in
  `electron/remoteReceiver.test.ts`, `electron/bridgeSecurity.test.ts` count 66. Both added to `vitest.config.ts`.
- wavi-agent: `WaviAgentTests/StudioHintTests.swift` (9); `current_hint` added to the contract test's tool list.
- `e2e/companion.e2e.cjs`: after the v5 bounce, `--hint` equals the desktop composer's line, event
  `followup_insight`, command routes and verifies as `draft_note_reply`; `--dismiss-hint` then `--hint` shows no chip
  although Studio still has the same id; a freshly added "Quiet Room" project gives the honest empty receipt.

## Open risks

- The companion's chip depends on the Studio window being open; with it closed the tool is unavailable (no chip).
- Desktop dismissals do not carry over to the companion, and the reverse; both are local choices. (Resolved in slice 29: `docs/continuation/hint-dismissal-sync.md`.)
- The hint expires after 10 minutes like the composer's; the companion may show it up to a minute late.
- The Swift UI (chip, toggle, poll task) is not compiled here (no Xcode); its logic is in the tested schedule type.

## Audit fixes (slice 26 audit)

- **M1, a dismissal outlived its hint.** The companion id is now sha256(projectId, composer id, time of the event the
  hint came from), so a re-bounce over the same file name or the next return digest is a new id; the plain and the
  measured wording of one bounce keep one id. `src/lib/proactiveHints.ts` `deriveTimedHint` returns the hint with that
  time; `deriveHint` is unchanged for the composer. The receipt adds `hint.expiresAt` (ISO 8601, 10 minutes after the
  event). The companion forgets a dismissal after 15 minutes (`WaviStudioHintSchedule.dismissalLifetime`, clock
  injected), and shows a hint only until `expiresAt` (never more than 10 minutes after it arrived; an older Studio with
  no `expiresAt` gets the 10 minutes).
- **M2, a dismissed top hint masked the next.** `current_hint` takes an optional `dismissed` string: comma separated
  `hint_` ids, at most 20, schema pattern `^hint_[0-9a-f]{16}(?:,hint_[0-9a-f]{16}){0,19}$` (maxLength 439), so it goes
  through the same capabilities and argument-schema checks on both sides. Main asks the window for one more hint than
  it was sent (`depth`); the window (`deriveCompanionHints`) answers the composer's hints in order, each the one
  `deriveHint` gives with the earlier ones dismissed, and main hashes each and returns the first not dismissed. That
  equals `deriveHint` with exactly those dismissals, including the bounce and follow-up rule. Dismissed ids never reach
  the window. All dismissed: verified "No other hint for <project> right now: you dismissed the ones Studio has." The
  companion sends its active dismissals (newest 20); the bridge drops the field for an older Studio whose schema
  refuses it (the companion still hides those ids itself). The schema constants live in
  `electron/insights/hintDismissals.ts`, which imports nothing: the renderer bundles `studioActions.ts`, and importing
  them from `currentHint.ts` pulled `node:crypto` into the window and left it blank (caught by the first e2e run).
- **L1, invisible characters.** Main removes control, format (bidi, zero-width), private-use, unassigned, surrogate and
  default-ignorable characters from the hint text and reason (the set `sendPackage.ts` `safeFolderPart` removes) and
  offers no command with one. Swift: `suggestedCommand` refuses the same set (tab, NUL, ESC, U+202E, U+200B, U+2066
  ...), and the chip text drops them again.
- **L2, the window decides what routes.** Not changed, documented: the window supplies both the hint and the matcher
  answers, the same trust model `onMatchIntent` already has for the phone's sentences. A script running in the window
  could show any text that passes main's checks, with a command that same window says routes. The impact stays small:
  the companion re-routes the command through its own Swift matcher (same project, no confirmation tool) and a click
  only fills its field. `docs/ACTIONS_CONTRACT.md` and the `currentHint.ts` header say so. An allowlist of command
  templates in main would close it; not done.
- **L3, paths.** The path check now refuses any `scheme://`, a bare `file:`, two segments from the root or home
  (`/Users/sam/`, `/Volumes/Drive/`, `/home/sam/`), `~/`, a drive letter (`C:\`, `C:/`) and a network share
  (`\\nas\`), after invisible characters are removed (so `/\u200bUsers/` is caught). A lone slash in a note (" /verse",
  "48k/24bit", "and/or") passes. A refused hint is a verified receipt with no hint ("Studio has a hint for <project>,
  but it names a file by its full path, so it is not shown here."), so the companion treats it as no hint and does not
  back off. Note: a note quoting two segments after a space (" /verse/chorus") is still refused as a path.
- **L4, polling.** The companion asks only while the panel is visible: `studioHintPanelVisibilityChanged` (called from
  `MenuBarPanelManager` show and hide) starts the 10 s check loop on open and cancels it on close; the schedule's
  `shouldRequest` takes `panelVisible`. `stop()` cancels the loop and the request in flight
  (`requestCancelled` frees the schedule without counting a failure).
- **L5, stale chips.** The chip hides at the hint's expiry; the 10 s loop re-evaluates it while the panel is open, also
  while polling is paused for a preview, voice turn or choice, and the panel open re-evaluates it at once. While a chip
  is showing, the loop reads Studio's selected project (one capabilities GET) and clears a chip for another project.
- **Info, timeout.** Studio's whole `current_hint` call is capped at 7 s (`CURRENT_HINT_BUDGET_MS`): the window read
  keeps its 3 s, and the matcher reads race the remaining time; past it the hint goes out with no command. The
  companion's timeout for the tool stays 8 s.

Tests added or changed: `src/lib/companionHint.test.ts` (9: hint order matches the composer's dismissal sequence,
event time and expiry), `electron/insights/currentHint.test.ts` (16: dismissed skipping, depth, re-bounce id, path and
URL refusals and non-refusals, invisible characters, schema pattern, budget), `WaviAgentTests/StudioHintTests.swift`
(18: dismissal expiry, dismissed fields and schema match, panel closed, cancel and stop, expiry while paused,
`expiresAt` cap, project switch, after-dismissal receipt, hidden characters). Receipts regenerated (99:
`current_hint.after_dismissal` added; `current_hint.followup` has a new id and `expiresAt`), copied byte for byte to
wavi-agent. `e2e/companion.e2e.cjs`: after dismissing the follow-up the request carries `dismissed` and the hint does
not come back; a clipping `Glass Harbor Mix v7.wav` shows its bounce hint first, and dismissing it brings up the v7
follow-up with "Draft a reply to Maya's note on Glass Harbor".

Native acceptance: wavi-agent `docs/glass-harbor-acceptance.md` step 16 (updated: dismissal then the next hint, expiry
while a preview waits, project switch, no requests with the panel closed, a slash in a note).
