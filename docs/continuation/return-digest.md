# Return digest: "Back on Glass Harbor"

Branch `feature/project-return-digest`, base `e9f90b3`. Slice 16.

## What shipped

- When the producer comes back to a project in Studio that still has open items on its fix list, the Agent composer
  shows one quiet hint, for example:
  "Back on Glass Harbor: 3 things open, most urgent: Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks
  fail: mono (stereo expected), clipping (10460 runs) and 1 more. Fix list?"
  Clicking it fills "What should I fix next?" and points the project picker at that project. Nothing runs until the
  producer sends it.
- `electron/insights/returnDigest.ts` (new): the gate and the facts.
  - `createReturnDigest({ now, session, collect, send, log })` with `shown(projectId | null)`, `noteEvent(event)` and
    `reset()`.
  - `digestFromFixes(collected)`: the count of every open item and the first item's `headline`, unchanged.
  - `hintProject(event)`: which watcher events count as a proactive hint for the 60 s quiet window.
- `electron/insights/nextFixes.ts`: `readNotes()` (new) turns the review notes read into `NotesRead`. Both
  `next_fixes` (`agentCommands.ts`) and the digest now use it, so both read the notes the same way and rank with the
  same `collectFixes`. No behaviour change for `next_fixes`.
- `electron/main.ts`:
  - `publishedReviewVersions` is the one notes read (through Note Insight) shared by the executor and the digest.
  - `returnDigest` collects exactly as `next_fixes` does (insight log snapshot, then the notes read, then
    `collectFixes`) and sends `return_digest` on `watcher:event`. It is not written to the insight log.
  - `returnDigest.noteEvent(event)` runs in each insight sender (bounce, stem, take, missing on save, sample, note),
    in the watcher forwarder, and in the new `sendVersionCreated` helper that the four `version_created` sends now use.
  - `agent:selectProject` takes an optional second argument, the project the composer shows. Same channel, same
    sender and sign-in checks; an unknown id is ignored.
  - `returnDigest.reset()` in `clearDesktopSession` and on account switch, next to the other passes. Closing the
    window clears the shown project.
- `electron/preload.ts`, `src/lib/api.ts`: `selectProject(projectId, shownProjectId?)`.
- `src/components/AgentComposer.tsx`: sends `shownProject` (the picked project, or the only one) with the existing
  call; a `return_digest` event does not refresh the project list.
- `src/lib/proactiveHints.ts`: `RETURN_DIGEST_TYPE`, `FIX_LIST_COMMAND`, `ReturnDigest`, `formatReturnDigest`, parsing
  (count is a positive integer, headline at most 400 characters, anything that starts like a full path is dropped),
  and the candidate. Priority 4.8: above an older note hint, below a clipped take. Offered on its own (no burst wait),
  expires after 10 minutes like the others, dismissable, and only for a project the composer knows. Fix list is
  offered only when "What should I fix next?" routes exactly to `next_fixes` with no project named.

## Gating

In order: signed in; the shown project changed to this one (the first project shown at launch counts); no digest
for this project yet this run; no other proactive hint sent by main for this project in the last 60 s; the fix list
is not empty. Rechecked after the fix list read: still signed in with the same session, still the shown project, no
hint landed meanwhile, no reset. A digest held back by any of these is not spent, so the next return can show it.

## Contract changes

- `docs/ACTIONS_CONTRACT.md`, Studio Agent composer: the `return_digest` paragraph.
- No new agent tool, endpoint, timer or IPC channel. `agent:selectProject` gained an optional argument.
- Not sent to the phone: there is no hint mirroring, and the digest is not in the insight log, so `recent_insights`
  never lists it.

## Tests

- `electron/insights/returnDigest.test.ts` (new, 16 tests): wording equals `next_fixes`' top headline and appears in
  its receipt; one and many; names only; Details routes exactly; once per project per run; same project again is not a
  return; a return counts when the first selection had nothing open; empty list and a project that is gone; 60 s
  quiet window, per project, only for hint-bearing events, not spent; a hint during the read; a switch away during
  the read; signed out and a session change; reset (sign out, account switch) and a reset during the read; a failed
  read.
- `src/lib/proactiveReturnDigest.test.ts` (new, 7 tests): the hint, routing, no settle wait and expiry, priority,
  dismissal and quiet states, unknown project and unroutable command, malformed and path-like payloads.
- Both added to `vitest.config.ts`.
- `npx tsc -p tsconfig.json --noEmit`: pass. `npx tsc -p tsconfig.electron.json --noEmit`: pass.
- `npx vitest run`: 2549 passed, 1 failed, 65 skipped; 18 files failed. The failures are the known native ones in this
  Linux container (17 files that cannot load better-sqlite3 and the native-sqlite guard).
- Desktop e2e (`e2e/assistant.e2e.cjs`): exit 0. MASTER-HINT, NOTE-HINT, NOTE-DETAILS and FIX-LIST as before, then
  `DIGEST-HINT Back on Glass Harbor: 3 things open, most urgent: Glass Harbor Master.wav, delivery (distribution): 3
  of 9 checks fail: mono (stereo expected), clipping (10460 runs) and 1 more. Fix list?` and
  `DIGEST-DETAILS-FILL "What should I fix next?"`. Transcript: 23 Verified, 2 Needs detail, 3 Awaiting approval.

## Limitations

- "Shown" means the project the composer's picker shows (the picked project, the open project detail, or the only
  project). Opening a project somewhere the composer does not reflect does not count.
- The quiet window measures when main sent a hint-bearing event, not when the renderer drew it. A hint the producer
  already dismissed still holds the digest off for its minute.
- `bounce_detected` counts for any role, though the composer only shows mix, master and bounce files, so a stem
  render can hold the digest off for a minute.
- Each return reads the published review notes once (the read `next_fixes` makes). That read also feeds Note Insight,
  so a return can surface a new note hint, as asking `next_fixes` would.
- A headline over 400 characters is dropped by the renderer, so that project gets no digest that time.
- "Once per project per run" is per account: sign out or an account switch starts over.

## Mac acceptance

1. Sign in, add a project folder (Glass Harbor) and a second project folder.
2. Pick Glass Harbor in the composer. With nothing measured yet, no "Back on" line appears.
3. Drop a clipping master (`Glass Harbor Master.wav`) into its Bounces folder and wait for the master hint.
4. Within a minute, pick the other project and Glass Harbor again: no "Back on" line (quiet window).
5. After a minute, pick the other project and Glass Harbor again: one "Back on Glass Harbor: N things open, most
   urgent: ... Fix list?" line. Its top item reads exactly like item 1 of "What should I fix next?".
6. Click it: the input holds "What should I fix next?" and the picker shows Glass Harbor. Send it and compare.
7. Switch away and back again: no second digest.
8. Pick the other project (nothing open): no digest.
9. Sign out and back in (or switch account), measure something again, switch away and back: a digest can appear.
10. On the phone, "What did Wavi notice?" does not list the digest.
11. Check no line in the composer or `app.log` shows a full path.

## Real-app checks (45622ab)
- Phone e2e: ALL PASSED, with 0 of 26 receipts leaking a path.
- Desktop e2e: 28 commands (23 verified, 2 need detail, 3 approvals), plus FIX-LIST and:
  `DIGEST-HINT Back on Glass Harbor: 3 things open, most urgent: Glass Harbor Master.wav, delivery (distribution): 3 of 9 checks fail: mono (stereo expected), clipping (10460 runs) and 1 more. Fix list?`
  `DIGEST-DETAILS-FILL "What should I fix next?"`
- Full suite: 145 files, 2864 tests pass. This needs `electron/test-native/node_modules` in the worktree, which is git-ignored and copied from another checkout.
