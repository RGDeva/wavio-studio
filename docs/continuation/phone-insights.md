# Phone insights: "What did Wavi notice?"

Branch `feature/phone-insights`, base `e5e2e57`.

## What shipped

- `electron/insights/insightLog.ts`: an in-memory log in the main process. `record(event)` keeps a copy of each
  `bounce_insight`, `stem_insight` and Missing on save `project_changed` (with `missingDependencies`) event as it is
  sent. Stored per entry: kind, projectId, measured time, and only what the event carried (bounce file name, LUFS,
  true peak, clip runs; stem folder name, file and check counts, fail and warning fragments, unknown count; project
  file base name and missing names). No full paths, no version ids. Newest first, at most 50 in total and 10 per
  project, oldest dropped. Malformed events are ignored. Nothing is written to disk or sent anywhere.
- `electron/main.ts`: one `insightLog`, recorded in the three existing `send` callbacks (also when the window is
  closed, since Studio measured it either way), reset next to `bounceInsight.reset()` in `clearDesktopSession` and in
  the account switch in `captureAccountId`, and passed to the agent executor as `insights`.
- New read-only agent tool `recent_insights { projectId, limit? }` (`limit` "1" to "99", capped at 10). Receipt:
  "Since 11:42 AM Wavi noticed 3 things in Glass Harbor: saved Glass Harbor.als with 2 missing items; new stems in
  Stems 2 (none of 8 checks fail, 1 warning); new bounce Glass Harbor Mix v3.wav (-2.9 LUFS, true peak 0.0 dBTP,
  8800 clipped runs). The log covers only this run of Studio." One evidence line per insight, starting with its time
  (with the date when not today). Empty: "Wavi has not noticed anything new in Glass Harbor since Studio started."
  (or "since the sign out or account switch at <time>") plus the scope sentence. "Showing the newest N of M" when
  the limit cuts. It is not recorded as a "recent action" for project_summary.
- `studioActions.ts`: schema and permission `read_studio_insights`. `remoteReceiver.ts`: added to
  `REMOTE_READ_ONLY_TOOLS`; receipts still pass through `redactHomePaths`.
- Intents (`src/lib/agentIntent.ts`): "What did Wavi notice (in X)?", "What did you notice?", "What's new (in this
  project)?", "(Is there) anything new (in this project)?", "What happened / did I miss while I was away/out?". No
  composer examples list exists, so none was changed.

## Contract changes

- `docs/ACTIONS_CONTRACT.md`: capability snapshot entry and table row for `recent_insights`.
- `docs/REMOTE_AGENT_CONTRACT.md`: allowed list and a short description.
- `electron/bridgeSecurity.test.ts`: two variants, agentCommand count 54 to 56.

## Tests

- New `electron/insights/insightLog.test.ts` (in `vitest.config.ts`): parsing, ordering, per-project filter, bounds,
  reset, receipt wording (non-empty, empty, after reset, limit, other day, no invented fields), executor path.
- `electron/remoteReceiver.test.ts`: allowlist and home path redaction for `recent_insights`.
- `src/lib/agentIntent.test.ts`: new phrases plus neighbours that must keep their routes; whole file passes.
- Full suite `timeout 1300 npx vitest run`: 2567 passed, 1 failed (`remotePoller.test.ts` "pauses with an expired
  pairing", the known clock time bomb fixed on `feature/handoff-hints-integration`). Both tsc configs clean.
- `e2e/remote.e2e.cjs`: one phone `recent_insights` command after the revoke checks, asserting the summary names
  `Glass Harbor Mix v3.wav` with measured numbers and the scope sentence, and that the raw receipt has no home path.
  Not run here.

## Limitations

- The log lives only for this run of Studio; quitting Studio or signing out empties it, and the receipt says so.
- Missing on save does not say which names are plugins, so the evidence notes how plugin matches are inferred
  instead of labelling each name.
- Times are in the desktop's time zone, not the phone's.

## Native acceptance (Mac)

1. Sign in, open a project, bounce a WAV into its Bounces folder, wait for the composer's measured bounce hint.
2. Export two or more stems into a "Stems" folder; save the Live Set with a plugin that is not installed.
3. From a paired phone ask "What did Wavi notice?": expect one line per finding with times, and no `/Users/<name>`.
4. Sign out and back in, ask again: expect the empty answer naming the sign out time.
