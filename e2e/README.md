# Real-app assistant end-to-end run

Launches the actual Electron window (not a component harness), signs in against a loopback
stand-in for the Wavi API, indexes a fixture Ableton project from a disposable HOME, types
commands into the Agent composer, and saves what the composer showed.

Nothing real is touched: the profile is `WAVI_USER_DATA_DIR` under the output folder, HOME is
a temp folder, and every API call goes to `127.0.0.1`.

```sh
npm run build:electron
npx vite --port 5173 --strictPort &          # the unpackaged app loads the renderer from here
node e2e/mock-api.cjs &                       # loopback API on 18080 (MOCK_API_PORT to change)
mkdir -p /tmp/wavi-e2e/home
xvfb-run -a node e2e/assistant.e2e.cjs "$PWD" /tmp/wavi-e2e   # drop xvfb-run on a Mac
```

Output in the folder you pass: `transcript.txt` (command and composer text), `cmd-NN.png` per
command, `01-signed-in.png`, `02-project.png`, `07-master-hint.png` (a failing master's delivery
hint, also printed as `MASTER-HINT`; the run fails with `MASTER-HINT-MISSING` when it does not
appear; skip with `E2E_SKIP_MASTER=1`), `08-note-hint.png` (a collaborator note added through the
mock's harness-only `POST /__e2e/notes` after Studio's first review-note read, also printed as
`NOTE-HINT`; the run fails with `NOTE-HINT-MISSING` when it does not appear; skip with
`E2E_SKIP_NOTES=1`), `09-note-details.png` (the note hint pressed and its filled “Play from 1:12 in
Glass Harbor” sent, printed as `NOTE-DETAILS`; the run fails with `NOTE-DETAILS-WRONG` unless the
receipt is play_section's browser handoff “Sent to browser · Wavi requested mix v3 at 1:12. Press Play
in the player. Playback isn’t verified.” with evidence `pv-e2e-3` and exactly one player URL ending
`/project-link/e2e-v3?t=72`; for that one step the harness records the URL in place of
`shell.openExternal`, so no browser opens, and puts it back before the commands), `10-fix-list.png`
(“What should I fix next?” sent once after that step, printed as `FIX-LIST` with the receipt summary; it
should rank the master's delivery failures, Maya's open note and Lead Vox take 5, and prints
`FIX-LIST-INCOMPLETE` naming any that are absent without failing the run; skip with `E2E_SKIP_FIX_LIST=1`;
it is not one of the 28 transcript commands, so their counts do not change), `11-return-digest.png` (a
second, empty project “Night Drive” is indexed, then the run picks it in the composer's project picker and picks
Glass Harbor again; Studio offers one return digest built from the same fix list, printed as `DIGEST-HINT` with the
line, for example “Back on Glass Harbor: 3 things open, most urgent: Glass Harbor Master.wav, delivery
(distribution): 3 of 9 checks fail: ... Fix list?”; the digest holds off for a minute after another Glass Harbor
hint, so the switch is retried for up to about two minutes; the run fails with `DIGEST-HINT-MISSING` when none
appears; pressing it prints `DIGEST-DETAILS-FILL` with the filled “What should I fix next?”, then the input is
cleared and the digest dismissed without running anything; skip with `E2E_SKIP_DIGEST=1`; not one of the 28
transcript commands, which then run with Glass Harbor picked and give the same counts), `12-note-followup.png`
(last, after the commands and the save: the run turns the mock's uploads and publishing on through the harness-only
`POST /__e2e/sync`, writes a 90 s `bounce.wav` preview at the project root, saves a checkpoint and asks Sync This
Project through the same IPC the buttons use until the Live Set and `bounce.wav` are synced, then calls Publish
Version (`project:publishVersion`, the real publish path; printed as `PUBLISHED vN M files`). Maya's note at 1:12 is
added to that published version by the `versionId` the publish answered, a quieter 90 s `Glass Harbor Mix v5.wav`
is bounced into Bounces, the run waits until Studio has indexed it (printed as `FOLLOWUP-BOUNCE`, with whether its bounce hint showed, which is not required), then waits up to two minutes for the follow-up hint that replaces the plain bounce hint (Mix v5 measures clean, so it is replaced) once Studio has run note_followup's comparison in the background (`11b-followup-hint.png`; printed as `FOLLOWUP-HINT <text>`; the run fails with `FOLLOWUP-HINT-MISSING` unless it reads “Glass Harbor Mix v5.wav after Maya's note at 1:12: that section is N.N LU quieter than vN. Draft a reply?”, optionally with caveat tags in brackets, and has no path or resolved claim), clicks it and prints `FOLLOWUP-HINT-DETAILS-FILL "<filled text>"`, failing with `FOLLOWUP-HINT-MISSING` unless Details filled exactly “Draft a reply to Maya's note” (nothing runs; the run clears the input; skip with `E2E_SKIP_FOLLOWUP_HINT=1`; not one of the 28 transcript commands), and “Did I address Maya's note?” is sent; the receipt is printed as `FOLLOWUP`, and the
run fails with `FOLLOWUP-MISSING` unless it is a verified, measured comparison around 1:12 (1:00 to 1:24) of the
new mix against `bounce.wav` with the “listen to confirm” line, and no path or resolved claim; skip with
`E2E_SKIP_FOLLOWUP=1`; not one of the 28 transcript commands), `13-reply-draft.png` (right after that, “Draft a
reply to Maya's note” is sent and the draft is printed as `REPLY-DRAFT`; the run fails with `REPLY-DRAFT-MISSING`
unless the receipt is verified, the draft carries the LU figure `FOLLOWUP` measured (“... measures N.N LU quieter
than vN”), says “Draft only. Wavi didn't send it.”, ends with the neutral question “What do you think about “vocal too loud in the chorus” now?”, never says “fix”, and has no path or checksum; nothing is sent. The run then clicks
Copy draft and reads Electron's clipboard in the main process: `REPLY-COPIED` when it holds exactly the draft,
otherwise `REPLY-COPY-UNVERIFIED` with the reason, which does not fail the run (the clipboard may not be readable
under xvfb); skip with `E2E_SKIP_REPLY_DRAFT=1`; not one of the 28 transcript commands), `14-send-check.png` (right after that, “Is Glass Harbor ready to send to Maya?” is sent; the run prints `SEND-CHECK <summary line>`, one `SEND-CHECK-LINE` per checklist item (levels, Maya's notes, missing plugins or files, published) and `SEND-CHECK-NEXT` with the offered commands, and fails with `SEND-CHECK-MISSING` unless the receipt is verified, is about `Glass Harbor Mix v5.wav`, has a head line that either counts the things to check before sending it to Maya, says what Wavi couldn't check, or (only when every item is clean) says it looks ready, has exactly four item lines with “Maya's notes: to check” naming her open note at 1:12, never says ready next to an item that is to check or not checked, and has no path, checksum or “fixed”/“resolved” claim; nothing is sent or published; skip with `E2E_SKIP_SEND_CHECK=1`; not one of the 28 transcript commands), `15-send-package-preview.png` and `16-send-package.png` (right after that, “Prepare Glass Harbor for Maya” is sent; the run prints `SEND-PACKAGE-PREVIEW <text>` and fails with `SEND-PACKAGE-MISSING` unless it is Awaiting approval with the preview naming `Wavi Outbox/<date> Maya/`, the three files (`Glass Harbor Mix v5.wav` with its size, `Reply draft.txt`, `Send checklist.txt`) and “Nothing is sent or uploaded.”, with no path, and unless `Wavi Outbox` does not exist yet. It then clicks Approve as a producer would, prints `SEND-PACKAGE <summary>`, one `SEND-PACKAGE-FILE <folder>/<name> <bytes>` per file actually on disk and `SEND-PACKAGE-SHA256 match <prefix>` when the copy's sha256 equals the source's, and fails unless the receipt reads “Prepared Glass Harbor Mix v5.wav for Maya in Wavi Outbox. Nothing was sent.”, exactly those three files exist, the copy matches, the reply starts “Hey Maya,” without “fix” or “resolved”, and the checklist carries “Maya's notes: to check.”. After 15 s for the watcher to settle it prints `SEND-PACKAGE-NO-HINT` only when Studio indexed nothing under `Wavi Outbox`, raised no new bounce, follow-up, stem or take hint and logged nothing about the folder; otherwise `SEND-PACKAGE-MISSING`. Nothing is sent; skip with `E2E_SKIP_SEND_PACKAGE=1`; not one of the 28 transcript commands, so their counts stay 23 verified, 2 need detail, 3 approvals, and this step adds one approval and one verified receipt after them), `app.log`. The added note is real data for the later commands too, so
“What did Maya and Jordan change?” and “Summarize this session.” now mention Maya's note on v3. Set `E2E_COMMANDS` to commands
separated by `||` to run others.

More than one project (slice 32, last, skip with `E2E_SKIP_MULTI_PROJECT=1`): three more folders go in through
`addFolders`, copies of the Glass Harbor set named “The Wall”, “Master Plan” and “The V5”, and with Glass Harbor
picked the composer must answer “What changed in Master Plan?” (not found: Master Plan has no published version),
`Is "The Wall" ready to send?` (not found: no full mix of The Wall), “What should I fix next in the wall?” (verified,
nothing open in The Wall), `What changed in “Máster Plan”?` (Master Plan through the accent-free fallback: not found,
no published version), “Prepare the wall for Maya” (needs detail: put the name in quotes; no Approve, no Wavi
Outbox anywhere) and “Is the v5 ready to send?” (Glass Harbor's v5, never The V5). Then a folder whose set is “the
wall” (the app keeps both rows) and “What changed in the wall?” and “Prepare the wall for Maya” must ask which (more
than one project is named) and the quoted `Is "The Wall" ready to send?` must say the name matched no unique project;
nothing is written. Each sentence must get a new receipt of its own within 90 s (receipts already shown are marked
first, so a repeated sentence cannot pass on the previous one). Each line prints `MULTI-PROJECT <command> => <receipt>`; any miss fails with
`MULTI-PROJECT-WRONG`, else `MULTI-PROJECT-PASSED`. Screenshots `17-multi-project.png`, `18-multi-project-duplicate.png`.

Requirements: Playwright (`require('playwright')`), the Electron binary
(`node node_modules/electron/install.js` if dependencies were installed with scripts off), and
better-sqlite3 rebuilt for Electron (`npx electron-rebuild -f -w better-sqlite3`).

Limits: no plugin scan on Linux, so plugin checks report "not scanned"; the fixture WAVs are
placeholders without audio metadata, so they are not counted as indexed stems; no DAW runs, so
Live seek and FL Studio actions report their honest unavailable states.

## Studio Remote run

`e2e/remote.e2e.cjs` uses the same fixture and launch (`e2e/lib.cjs`), pairs from Settings,
Remote, then acts as the phone against the mock. Studio picks each command up through its
background poll (one case still clicks "Check pending commands") and runs it through its own
receiver and executor. Restart `mock-api.cjs` before each
run: it keeps pairings and cloud links in memory.

```sh
xvfb-run -a node e2e/remote.e2e.cjs "$PWD" /tmp/wavi-remote-e2e
```

Output: `remote-transcript.txt` (PASS/FAIL per assertion and the raw command JSON the phone
read back), `remote-NN-*.png`, `app.log`. Exits 1 on any failed assertion. After “What did Wavi notice?”, the phone queues `send_readiness`; the run requires a verified checklist for the newest Glass Harbor mix (levels, published, “Wavi didn't send or publish anything.”) and checks that the receipt carries names only: no home folder path, no checksum and no play command. Earlier, after the typed share request, the phone types “Prepare the mix for Maya”: the run requires `requires_desktop` for `prepare_send_package` with `waiting_on_desktop`, no token and no path in the receipt, and no `Wavi Outbox` on disk; then it chooses the request under From your phone in the composer, requires the package preview (Awaiting approval) with still nothing on disk, clicks Approve and requires the verified “Prepared ... for Maya in Wavi Outbox. Nothing was sent.” with one package folder. The phone side is
served on `POST /__e2e/phone`, a test-only path: the real phone endpoints live in the web repo.

Slice 32, before the last revoke: “The Wall” and “Master Plan” folders are added and linked through `daw-sync`. With
Glass Harbor selected on the phone, `What changed in "The Wall"?` must be asked about (“names a project other than
the one selected”) exactly like a quoted name no project has, and “What should I fix next in the wall?”, “What changed
in Master Plan?” and “Prepare the wall for Maya” must be `not_understood`: the phone's sentences are read with the
selected project's name only. With The Wall selected, “What should I fix next in the wall?” runs the fix list for The
Wall, “What changed in The Wall?” asks project_changes about it, “What changed in Glass Harbor?” is asked about, and
“Prepare the wall for Maya” asks for quotes. Nothing runs on the clarify answers, no Wavi Outbox is written and nothing
is added under From your phone.

## Companion run

`e2e/companion.e2e.cjs` runs the Mac companion's Studio path against this real Studio window. It uses
the same fixture and launch (`e2e/lib.cjs`), indexes Glass Harbor, drops the v2 and v3 bounces, adds
Maya's note on v3, publishes through Studio's own IPC (v4, as in the assistant run), adds Maya's note
at 1:12 on that version and bounces `Glass Harbor Mix v5.wav`. Then it starts the companion harness
(wavi-agent `Tools/StudioLiveHarness`, the app's own `WaviAgentCommand.route`, `WaviStudioBridge` and
`WaviStudioResultPresentation` compiled for Linux) and speaks to it one phrase at a time.

Pairing is what the product does: Studio writes a random token to `~/.wavi/bridge-token` (mode 600)
at startup and the companion reads it; there is no approval to click. The run starts the harness with
this run's `HOME` and, because Foundation on Linux ignores `HOME`, passes the same file through the
harness's test-only `WAVI_BRIDGE_TOKEN_PATH`. The local action server is the real one on
`127.0.0.1:47821`, so nothing else may hold that port during the run: the run checks first and stops with
`COMPANION-FAILED port 47821 in use (...)` before launching anything (for example when a real Wavi Studio is
open). It deletes `<out>/home/.wavi/bridge-token` when it finishes.

```sh
# in wavi-agent: cd Tools/StudioLiveHarness && swift build --product StudioLiveHarness
WAVI_COMPANION_HARNESS=/path/to/wavi-agent/Tools/StudioLiveHarness/.build/debug/StudioLiveHarness \
  xvfb-run -a node e2e/companion.e2e.cjs "$PWD" /tmp/wavi-companion-e2e
```

Without `WAVI_COMPANION_HARNESS` the run prints `COMPANION-SKIPPED ...` and exits 0 before launching
anything, so CI without Swift stays green. Restart `mock-api.cjs` before each run.

Phrases, in one companion session: “What changed in Glass Harbor?” (no Studio route on either side, so
the companion would ask the assistant and sends Studio nothing), “Check my mix”, “What should I fix
next?”, “Did I address Maya's note?”, “Draft a reply to Maya's note”, “Is Glass Harbor ready to send to
Maya?”, “Prepare Glass Harbor for Maya” (the approval notice, nothing on disk yet, and the harness's
`approvalDocument`, what the panel's “Show what Studio would write” holds, must carry the folder, Reply draft.txt
starting “Hey Maya,” and Send checklist.txt), then “Confirm send
package” (the companion's confirmation is the approval: Studio shows no Approve of its own for a bridge
request, printed as `COMPANION-DESKTOP-APPROVAL`; the run then requires the three files in
`Wavi Outbox/<date> Maya/` and a copy whose sha256 matches), “Draft a reply to her note” (“her” must bind
to the Maya Studio verified), “Send v5 to Maya” (clarify, nothing sent), “Is Moonlight Parade ready to send
to Maya?” (not found before any action is posted) and a second “Confirm send package” (nothing pending,
no second folder). The hint chip: `--hint` must equal the desktop composer's follow-up line, `--dismiss-hint` then
`--hint` must send that id as `dismissed` and never show it again; `--dismiss-hint` must also post `dismiss_hint` with only
the project and that id, Studio must answer `dismissed`, and the desktop composer must stop showing the line within 5 s
(printed as `DESKTOP-HINT-AFTER-COMPANION-DISMISS`). Near the end (after the long render below), a clipping `Glass Harbor Mix
v7.wav` is bounced; hints that outrank its bounce hint are dismissed one by one (each next `--hint` a different hint),
then the v7 bounce hint is dismissed with the desktop composer's own Dismiss hint button (`DESKTOP-DISMISS v7 bounce
hint`) and the v7 follow-up with "Draft a reply to Maya's note on Glass Harbor" must come up in the companion although
the companion never sent the bounce hint's id (printed as `COMPANION --dismiss-hint (clipping v7) then --hint`). That
follow-up is then dismissed on the desktop too, and the next `--hint` must show another hint or none with "No hint for
Glass Harbor right now ..." (`DESKTOP-DISMISS v7 follow-up then COMPANION --hint`). Last, a 12-minute 24-bit stereo `Glass Harbor Mix v6.wav` (about 190 MB;
`E2E_LONG_RENDER_SECONDS` to change, `E2E_SKIP_LONG_RENDER=1` to skip) and “Check my mix” again: it must
come back verified, not as a timeout.

More than one project (slice 32, after the Quiet Room steps): folders for “The Wall”, “Master Plan”, “The V5”,
“Café” and “Cafe” are added through `addFolders`, and `--hint Master Plan` makes the harness read the new names. For
each routed phrase the run checks the route's tool and project and that the one action posted carries that project's
id: “What changed in Master Plan?”, `Is "The Wall" ready to send?`, “What should I fix next in the wall?”, “What
changed in Café?” (Café), “What changed in “Cafe”?” (Cafe) and `What changed in “Máster Plan”?` (Master Plan, through
the accent-free fallback); `What changed in “Cafè”?` loosely equals both Café and Cafe, so it must be
`error:ambiguous_project` with no action posted. “Prepare the wall for Maya” must ask for quotes, send
Studio nothing and leave every Wavi Outbox as it was (a following “Confirm send package” finds nothing pending). “Is
the v5 ready to send?” keeps version 5 and no project: with nothing selected in Studio it asks which project and posts
nothing; with Glass Harbor picked in the composer (the run waits until Studio's capabilities report it selected) it
runs there. Then a folder whose set is “the wall”: the unquoted
phrases naming it ask which (more than one project is named) and send nothing, and the quoted one is
`error:ambiguous_project` with no action posted; no Wavi Outbox is written in Glass Harbor or any of the new folders.
Misses print `COMPANION-WRONG multiple projects`.

Each phrase prints `COMPANION <phrase> => <status> | <first line the panel shows>` and, when it reached
Studio, `COMPANION-TIMING <phrase> <ms>`. A phrase fails when its status, panel text, tool, verified
collaborator or pronoun binding differs from what is expected, when the companion's own `isValid` rejects
Studio's raw receipt, when a path or the bridge token shows up, or when an approval token is not masked;
the run then ends with `COMPANION-FAILED <phrases>` and exits 1, else `COMPANION-PASSED`. Output:
`companion-transcript.txt`, `companion.jsonl` (every harness report), `companion-0N-*.png`,
`companion-harness-stderr.txt`, `app.log`.
