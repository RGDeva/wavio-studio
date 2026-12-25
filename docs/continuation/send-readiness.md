# Slice 20: send readiness (`send_readiness`)

## What shipped

A read-only agent tool behind "Is v5 ready to send?", "Can I send this mix to Maya?", "Ready to send Glass
Harbor?", "What's left before I send this?" and "Is it ready to send to her?". It sends and publishes nothing.

- `electron/insights/sendReadiness.ts`: picks the newest full mix or master of the project (`isFullRender`
  from `noteFollowup.ts`, a render by `renderReason`, not missing, newest by the file's own modified time,
  WAV or AIFF; a newer non-WAV render is named as skipped). `version` keeps renders whose name carries that
  version (`normalizeMixTitle`). Then four items, each `clean`, `to check` or `not checked` with the reason:
  1. Levels. A master: Delivery Check's distribution checks (`runDeliveryChecks`, `deliveryHeadline`); a fail
     is to check, an unknown check makes the item not checked. A mix: clipped runs and a true peak over
     -1 dBTP (the Bounce Insight / `next_fixes` rule), loudness beside the Spotify -14 LUFS reference (never a
     problem). The analysis is Bounce Insight's own when it measured exactly these bytes this run (new
     `bounceInsight.cached(path, sha256)`), otherwise one Mix Check analysis at background priority, re-hashed
     afterwards.
  2. Open notes on the newest published version (the `next_fixes` read and rules), grouped per author; a named
     collaborator keeps only their notes with `note_followup`'s exact-name rule (L3), two prefix-only matches
     are `ambiguous`. `note_followup` runs for the newest open note at background priority; its number is shown
     only when it compared exactly this render. Any open note is "to check"; nothing ever says a note is fixed.
  3. Missing plugins or files from the last save Missing on save read this run (`latestSaves`, now shared with
     `next_fixes`). None read: not checked.
  4. Published: a publish record (signed-in account) whose checksum is this file's (new
     `getPublishRecordsByChecksum` in `db.ts`). Information only.
- Summary: "Glass Harbor Mix v5.wav: 2 things to check before you send it to Maya." / "...: nothing to check in
  what Wavi could check, but Wavi couldn't check X, so it can't say it's ready to send." / only when all four
  are checked and clean: "... looks ready to send to Maya: every check Wavi ran came back clean." Then one line
  per item, "Wavi can't hear individual instruments and never says a note is fixed. Wavi didn't send or publish
  anything." and up to three next commands that pass `intentRoutesExactly` (Draft a reply to Maya's note, Play
  from 1:12 in Glass Harbor (desktop only), Check “X.wav” for distribution, Check the latest mix, Which plugins
  am I missing?, What should I fix next?).
- Wiring: `agentCommands.ts` (`send_readiness`, new `sendReadiness` dependency), `main.ts` (background analyser,
  Bounce Insight cache, publish records), `studioActions.ts` schema (`author`, `version` `^[0-9]{1,3}$`) and
  permissions, `remoteReceiver.ts` allowlist and label "Send Check", `bridgeSecurity.test.ts` count 59 to 60,
  `docs/ACTIONS_CONTRACT.md` (table row and capability snapshot), `docs/REMOTE_AGENT_CONTRACT.md`.
- Matcher `matchSendReadinessIntent` in `src/lib/agentIntent.ts`, after Delivery Check, Stem Check and Mix
  Check. "Send v5 to Maya" (an action) answers `{ clarify: "Wavi can’t send mixes yet. Ask “Is v5 ready to send
  to Maya?”" }`; it never routes to a tool. A platform ("to Spotify") or delivery word ("to the label",
  "to mastering") as recipient is left to existing behavior.
- Swift mirror: `case sendReadiness = "send_readiness"` and `sendReadinessRoute` in `WaviAgentCommand.swift`,
  `SendReadinessRoutingTests`, 12 corpus rows.

## Matcher diff

Full `matchAgentIntent` over 1180 phrases (every sentence-like string in `src/lib/*.test.ts`, the e2e commands,
`remoteReceiver.ts`, the intent corpus and 50 send phrases) on 6ee3a51 and this tree: 32 changed, every one from
`null` or the generic clarify ("Is version 5 ready to send?") to `send_readiness`, or from `null` to the
"can't send" clarify (Send v5 / this mix / it to Maya). No existing route changed.

## Verified here (Linux container)

- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- `npx vitest run`: 155 files, 3053 tests passed (23 + 23 new).
- `assistant.e2e.cjs`: exit 0, counts 23 verified / 2 need detail / 3 approvals; SEND-CHECK printed
  "Glass Harbor Mix v5.wav: 2 things to check before you send it to Maya." (levels clean, Maya's note to check
  with 8.0 LU quieter around 1:12, two missing items, not published). `remote.e2e.cjs`: ALL PASSED.
- Swift: `swiftc` route build, corpus check 149 rows 0 mismatches, `swift test` 65 tests passed.

## Limitations

- Levels for a mix use the newest-render rule only; a render bounced while Bounce Insight is still measuring
  is measured again in the background (it waits behind any user check).
- Missing items come only from saves Studio read this run; the project file is not parsed again, so a fresh
  session reports "not checked" until the project is saved.
- "Already published" is per account and per this Studio's records; a publish from another computer shows as
  "not published from this Studio yet".
- `note_followup` is asked about the newest open note only; other open notes are listed, not measured.
- "v5" means a render whose file name carries v5, not published version 5.
- The 28 transcript commands are unchanged, so the desktop counts stay 23 verified, 2 need detail, 3 approvals.

## Mac acceptance steps

1. Open a project with a published version (published from Studio), a collaborator note on it and a newer
   bounce "Song Mix v5.wav" in Bounces. Wait for the bounce hint.
2. Ask "Is v5 ready to send to Maya?". Expect the head line naming `Song Mix v5.wav`, four item lines, Maya's
   note "to check" with "this render measures N.N LU quieter/louder than vN", and Next commands. Click nothing:
   confirm nothing was sent or published (no new version, no link).
3. Save the Live set, ask again: "Missing plugins or files" is now checked.
4. Ask "Send v5 to Maya": the composer asks "Is v5 ready to send to Maya?" instead.
5. From the phone (Studio Remote), ask "Is this ready to send?": the receipt is labelled Send Check, names only,
   no path, checksum or play command.
6. In the companion, say "Is it ready to send to her?" after a receipt that verified Maya: routes to
   send_readiness with Maya.

## Audit follow-ups (slice 21 audit)

- A typed name that matches nobody with notes is never "ready to send to <name>" (did-you-mean, others' open
  notes as something to check, or "not checked"); other collaborators' open notes are always named.
- A mix gets a Format line (mono, under 44.1 kHz or under 16-bit is to check); a Delivery Check warning is to check.
- Publish records are "not checked" when the account id is not known yet.
- "Ready to send to Maya" routes with author Maya; "Ready to send to the label" is unmatched again.
- Details in `docs/continuation/send-package.md` (Audit follow-ups).
