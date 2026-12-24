# Bounce watch: proactive "what just happened" hints

Branch `feature/bounce-watch`, based on `feature/assistant-integration`. Uncommitted, for lead review.

## What shipped

The Wavi Agent composer now notices work as it lands and offers one quiet suggestion under the input. It suggests only. Clicking fills the input and focuses it; nothing runs until the producer submits.

- `src/lib/proactiveHints.ts` (new, pure). Turns recent `watcher:event` payloads into at most one hint `{ id, projectId, text, command, reason }`.
  - `bounce_detected` with role `mix`, `master` or `bounce`: "New bounce in <Project>: <file>. Check it?", command exactly `Check the latest mix`. Stems, references and samples get no hint.
  - `version_created` for a known project: "New version of <Project> saved. Compare it with the previous one?", command `Compare this version with the previous one`, offered only if `matchAgentIntent` routes it (it does today, to `diff_versions`).
  - `project_changed` with a non-empty string array `missingDependencies`: offers `Which plugins am I missing?` (routes to `missing_dependencies`). Without that evidence, no hint.
  - Burst handling: events less than 4 s apart form one burst; nothing is shown until the burst has been quiet for 2.5 s; then the highest-priority candidate wins (bounce > version > missing). Only the newest burst speaks.
  - Dismissal memory per session, keyed by file path (bounce), project + versionId (version), or file + missing list (missing). If the top candidate in a burst was dismissed, the next one shows.
  - Quiet: no hint while a command runs, an approval or a meaning choice is pending, or the input has text. Hints expire 10 minutes after their event; history is pruned past that and capped at 50 events.
  - Unknown project (not in the composer's loaded projects): bounce and missing hints name the file only, `projectId: null`; version hints are not offered at all.
- `src/components/AgentSuggestionLine.tsx` (new). The existing Sample Scout line extracted unchanged in look, shared by both hint kinds.
- `src/components/AgentComposer.tsx`. Records watcher events in state, derives the hint on render, re-checks on a timer from `nextReviewAt` (settle end or expiry). `pickSuggestion` shows the proactive hint or the Sample Scout hint, never both; a fresh event hint wins. Clicking a proactive hint for a known project also points the project picker at it, so the filled command targets the project the file belongs to. An unknown project leaves the picker alone. Account switch clears events and dismissals.

Why renderer-only: the hint depends on composer state the main process never sees (input text, pending approval, running command) and on the project names the composer already loaded. No new IPC, no preload change: `watcher:event` was already in the preload allowlist and the composer already listened to it. The existing listener now does both jobs (refresh projects and record the event).

## Tests

- `npx vitest run src/lib/proactiveHints.test.ts src/components/AgentSuggestionLine.test.tsx src/lib/agentIntent.test.ts`: 3 files, 91 tests passed (13 hint tests, 1 render test, 77 existing intent tests).
- `npx tsc --noEmit -p tsconfig.json`: clean. `npx tsc --noEmit -p tsconfig.electron.json`: clean.
- Both new test files added to `vitest.config.ts`.
- The composer's priority logic is tested through the pure `pickSuggestion`; a full composer render test was not practical because its state comes from effects that static rendering does not run.

## Contract changes

None. No agent tools, no IPC, no `studioActions.ts` or `ACTIONS_CONTRACT.md` change.

## Limitations and open risks

- `Check the latest mix` is routed by another slice's `check_mix` work. Until that merges, submitting the filled command returns "Unsupported". The bounce hint is deliberately not gated on the route so it lights up on merge.
- The watcher does not attach `missingDependencies` to `project_changed`, so the missing-plugins hint never fires yet. Wiring it needs real evidence from a parse after save, not a guess.
- `version_created` events carry no `versionId`. Dismissing a version hint therefore silences unidentified version hints for that project for the session. Errs toward quiet. Adding `versionId` to those sends in `electron/main.ts` would make it per version.
- Pre-existing: preload `off()` removes the raw listener, not the wrapper it registered, so `api.off` is a no-op. That is why no second `watcher:event` listener was added. Worth a separate fix.
- Dismissals live in memory and reset on app restart or account switch.

## Native acceptance (Mac)

1. Open Studio with a watched folder containing an indexed project, e.g. `Night Drive.als`.
2. In Ableton, export a mix to `<project>/Bounces/Night Drive mix.wav`. Within a few seconds of the export finishing, one line appears under the agent input: "New bounce in Night Drive: Night Drive mix.wav. Check it?". Stem exports alone produce no line.
3. Hover: tooltip states what Studio saw. Click: input reads "Check the latest mix", focused, picker on Night Drive, nothing ran (no new receipt).
4. Dismiss with the x. Re-export the same file: no line. Export `Night Drive mix v2.wav`: a new line.
5. Type in the input, or start a command, then export again: no line until the input is empty and the command finished.
6. With a Sample Scout hint showing, export a mix: the bounce hint replaces it; dismiss the bounce hint and the sample hint returns.
7. Confirm a bounce as a version: "New version of Night Drive saved. Compare it with the previous one?".
8. Leave a hint for 10 minutes: it disappears.

## Lead engineer follow-ups (in this branch)
- `electron/preload.ts`: `off()` now removes the wrapper that `on()` registered, so remounts stop leaking listeners. `restore.offProgress` had the same bug and is fixed the same way.
- `electron/main.ts`: the indexed-bounce `version_created` event now carries `versionId`, so dismissing one version hint no longer hides later ones for that project. The other `version_created` sends still carry no id.
