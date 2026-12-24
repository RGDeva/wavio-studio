# Continuation: hand-off and stem hint integration (slice 7)

Branch `feature/handoff-hints-integration`, from `feature/remote-mix-integration` (a963320), merging:

- `feature/stem-watch`: background Stem Check on a new stem export, offered as a hint.
- `feature/handoff-workflow`: "Get this ready for my mix engineer" runs the three checks and stops at one approval for the session note.

## Verified here

- tsc clean on `tsconfig.json` and `tsconfig.electron.json`.
- Full suite: 126 files, 2549 tests pass.
- Desktop e2e in the real app (`e2e/assistant.e2e.cjs`, mock API, isolated HOME): 27 commands, 22 verified, 2 need detail, 3 approvals.
  - Stem hint after writing `Stems 2/` one file at a time: `New stems in Glass Harbor: 3 files in Stems 2, none of the 8 checks fail, 1 warning: silent stem (Pad.wav, digital silence). Details?`
  - `Get this ready for my mix engineer`: Stem Check, Mix Check and the version comparison each verified, then one approval. Approve wrote `Wavi Notes/Session <date> <time> (2).md` with `- For: mix engineer`. The note written a minute earlier by `Make a session report` is still on disk, unchanged.
  - The missing-items hint still appears after the re-save.
- Phone e2e (`e2e/remote.e2e.cjs`): ALL PASSED. New: a phone `workflow_proposal` for `mix_handoff` runs 4 read-only steps, returns the note text, carries no approval token and writes nothing. 0 of 20 receipts sent to the backend contain the home path.

## Review fix

- Stem Insight remembered a folder before Stem Check ran, so a folder whose files were not indexed yet would never be tried again. It now remembers only after a hint is sent. Regression test fails on the old order.

## Native acceptance (Mac, for Devin)

1. Export stems from Live into a new `Stems 2` folder of an indexed project. Within about 10 s the stem hint appears with Stem Check's counts. Click it: the receipt is for `Stems 2` only.
2. Type `Get this ready for my mix engineer`. Three read-only results appear, then one Approve. Approve and open `Wavi Notes`: a new note with `- For: mix engineer`; any earlier note from the same minute is kept.
3. From the paired phone, run the same workflow: it shows the results and the note text, and nothing is written on the Mac.

## Limitations

- Swift companion routes the hand-off phrases to a clarify that points to Studio's composer, because the save needs an approval on the computer (wavi-agent PR for this slice).
- `Are my stems ready to send?` now picks `Stems 2` in the e2e because it is the newest set; that is intended.
- A retry after a failed check re-runs only the failed steps, not the note.
