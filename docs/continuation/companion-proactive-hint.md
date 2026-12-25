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
- Desktop dismissals do not carry over to the companion, and the reverse; both are local choices.
- The hint expires after 10 minutes like the composer's; the companion may show it up to a minute late.
- The Swift UI (chip, toggle, poll task) is not compiled here (no Xcode); its logic is in the tested schedule type.
