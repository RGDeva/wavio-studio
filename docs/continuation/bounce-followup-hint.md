# Slice 19: bounce follow-up hint

A proactive composer line that links a new mix bounce to a collaborator's open note:

> Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?

Details fills "Draft a reply to Maya's note". Nothing runs or is sent until the producer sends it.

## What shipped

- `electron/insights/followupHint.ts` (new). After Bounce Insight sends a measurement, it:
  1. waits up to 30 s for the indexed row and requires a full mix or master (`isFullRender` from
     `noteFollowup.ts`, on the indexed role);
  2. requires the render to be written during this run: a live `bounce_detected`, or a modified time after
     Studio started (a folder scan of an older file is skipped);
  3. hashes the render; one attempt per (project, checksum);
  4. gets the published review notes: a read Studio made in the last 20 s is reused when it has an open note
     on a version with a publish record; otherwise it waits until that read is 20 s old (reusing any read
     that lands meanwhile) and reads once through the shared read (`publishedReviewVersions`, through Note
     Insight);
  5. runs `noteFollowup()` itself (no new measuring code; measure is Mix Check's analyser at background
     priority) and sends `followup_insight` only when it returned measured facts for exactly this file name,
     with loudness or true peak available. One per (project, note commentId, checksum).
- `electron/main.ts`: creates the pass, feeds it watcher events and Bounce Insight measurements, records
  every published notes read (window `review:listNotes` and the shared read) through `notesSeen`, resets
  it in `clearDesktopSession` and on account switch. The event goes to the window only; it is not logged.
- `electron/watcher.ts`: `bounce_detected` from a folder scan now carries `fromScan: true` (live events
  unchanged), like `dependency_found` already did.
- `electron/insights/returnDigest.ts`: `followup_insight` counts as a proactive hint for the digest's quiet window.
- `src/lib/proactiveHints.ts`: parses `followup_insight` (strict: known caveat tags only, no paths in the
  author, at least one delta), words it (`formatFollowupHint`), offers it only when `replyCommand(author)`
  routes exactly to `draft_note_reply` with that author and no project.
- `src/components/AgentComposer.tsx`: the event does not trigger a project refresh.

## Choices

- Bounce hint interplay: the follow-up replaces the plain bounce hint for the same render. The bounce hint
  shows first (Bounce Insight is faster), then the follow-up takes its place when it lands. Dismissing the
  follow-up does not bring the bounce hint back; the bounce numbers stay in the insight log. Priority 4.6:
  above the note hint (same note, no measurement) and the bounce hint, below a clipped take. Any hint
  newer than a digest replaces it (slice 16/17 M2 rule), and this one also holds off a new digest in main.
- Not logged: no new insight log kind, so `recent_insights`, `next_fixes` and the phone are unchanged.
  `note_followup` reproduces the same numbers on request.
- Bounce Insight's whole-file measurement is not reused: `note_followup` measures the note's stretch.
- Caveats: short tags in brackets ("format changed", "mono and stereo", "lengths differ"); the unreadable
  other-render caveat is left to Details.

## Tests

- `electron/insights/followupHint.test.ts` (23): trigger for full renders after the publish, masters,
  stems skipped, render before the publish, preexisting scan skipped, live wins over scan, dedupe across
  rescans with one read, silence for no record / changed file / no open note / failed read / no versions /
  identical bytes / nothing measured / a newer render, index wait, 20 s reuse, floor wait then one read,
  read landing during the wait, reset and sign out, digest hold-off, caveat tags, example wording and
  `routesExactly` on Details.
- `src/lib/proactiveFollowupHint.test.ts` (13): wording, routes, malformed events, unknown project,
  bounce hint replaced, priority against note and digest, expiry, quiet.
- e2e: `FOLLOWUP-HINT <text>` and `FOLLOWUP-HINT-DETAILS-FILL "<filled>"` in the assistant run, failing with
  `FOLLOWUP-HINT-MISSING`. See e2e/README.md.

Results (Linux container): both tsc runs clean; `npx vitest run` 153 files, 2988 tests passed; real-app
e2e remote ALL PASSED, assistant exit 0 with transcript counts unchanged (23 Verified, 2 Needs detail,
3 Awaiting approval) and:
`FOLLOWUP-HINT Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is 8.0 LU quieter than v4. Draft a reply?`
`FOLLOWUP-HINT-DETAILS-FILL "Draft a reply to Maya's note"`. FOLLOWUP, REPLY-DRAFT (REPLY-COPIED),
DIGEST-HINT, FIX-LIST, NOTE-HINT and MASTER-HINT unchanged. `FOLLOWUP-BOUNCE ... no hint` as in slice 18.

## Limitations

- When note_followup picks a newer render than the bounce just measured (two bounces close together),
  there is no hint for the older one; the newer one gets its own when its measurement lands.
- A render seen only by a rescan, with a modified time preserved from before Studio started (a copy that
  kept its date), is treated as preexisting and gets no hint.
- If the notes read is older than 20 s and had no usable note, the hint can arrive up to about 20 s after
  the bounce hint, plus two stretch measurements.
- The note is the newest open note of any collaborator, as `note_followup` picks it without an author.
- Not on the phone, by design.

## Mac acceptance steps

1. Sign in, add a project folder, publish a version from Studio (Publish Version) so a publish record exists.
2. In the web review, leave a timestamped note on that version as another account (e.g. at 1:12).
3. Bounce a new, quieter full mix into the project's Bounces folder under a new name (WAV or AIFF).
4. Expect the "New bounce" hint first, then within about half a minute the line
   "<file> after <name>'s note at 1:12: that section is N.N LU quieter than vN. Draft a reply?"
   in place of it. Click it: the input reads "Draft a reply to <name>'s note" and the picker points at the project.
5. Send it and check the draft carries the same LU figure. Ask "Did I address <name>'s note?" for the same numbers.
6. Save the DAW project (rescan) and re-export the same bytes: no second line. Quit and relaunch: no line for
   the existing render. Export a stem: no line. Bounce a mono version of a stereo publish: the line carries
   "(format changed, mono and stereo)".
7. Sign out and back in: nothing from the old session reappears.
