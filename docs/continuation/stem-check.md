# Stem Pack Check

Branch `feature/stem-check` (based on `feature/delivery-integration`). Uncommitted; for review.

## What shipped

- `check_stems {projectId, folder?}`: a read-only agent tool, permission `read_indexed_audio`,
  allowed from Studio Remote. Before stems go to a mix engineer in another DAW, it measures the
  project's indexed stems and says what would trip the engineer up, from headers and
  measurements only. Each stem is analysed on the worker pool at priority `user`.
- `electron/mixCheck/stemPack.ts` (pure except for the injected analyser):
  - Stem set: the newest indexed folder named like a stem folder (Stems, Exports, Bounced Files,
    Consolidated, Multitracks, or any name with "stem" in it), else files named
    `<prefix><track>` after the project's tracks (track names come from the read-only manifest
    when `deps.manifest` is available), or the folder the request names (by name or
    project-relative path; same-named folders are `ambiguous`). The receipt says which folder and
    why, and names older sets.
  - Left out (listed as `left out |` evidence): names with mix, mixdown, master, mastered,
    premaster, reference or ref; roles mix, master, reference, take and similar; names with an
    explicit "take N" or "pass N". Studio gives every project audio file the role `stem`, so that
    role is ignored. "Vox 2" and "Lead Vox Comp" stay in: a numbered stem and a comp are normal.
  - Eight checks, each pass, warn, fail or unknown with measured values: sample rate (fail when
    mixed), bit depth (warn when mixed), length within 1 ms (fail, "Bass.wav is 0.2 s shorter"),
    start (warn only when every sounding stem has more than 50 ms of leading silence, "all stems
    start 1.2 s late (fine if intentional)"), clipping per stem (fail, name and run count),
    silent stems (peak below -60 dBFS, warn), duplicate names (case-only collision fails,
    punctuation or copy-marker near-duplicates warn), file names (/ \ : * ? " < > |, control
    characters or a leading dot fail; over 100 characters or a space or dot before the extension
    warn).
  - A check that would pass while any stem went unmeasured (MP3, missing file, over the 64-stem
    limit) is `unknown`. Mono against stereo is a sentence, never a check.
  - Headline reuses `deliveryHeadline` ("1 of 8 checks fails: ..."). Summary ends with
    "Measured from the files; Wavi does not judge the mix."
- Intents (`matchStemCheckIntent` in `src/lib/agentIntent.ts`): "stems" with check, ready, line up
  or send. Runs before Take Review and Delivery. Role phrases (`find_stem`, `list_stems`) and
  "private link with the stems" keep their routes.
- e2e: `'Are my stems ready to send?'` added to DEFAULT_COMMANDS; the fixture project gets
  `Stems/` with four 0.5 s mono 16-bit WAVs (about 44 KB each), Drums driven into clipping.
  Expected answer: 1 of 8 checks fails, clipping on Drums.wav.

## Contract changes

- `docs/ACTIONS_CONTRACT.md`: `check_stems` table row and capability snapshot entry.
- `docs/REMOTE_AGENT_CONTRACT.md`: allowlist line only.
- `electron/remoteReceiver.ts`: only `REMOTE_READ_ONLY_TOOLS` changed (one entry). The remote
  allowlist test lives in `stemPack.test.ts` so `remoteReceiver.test.ts` is untouched.
- `electron/bridgeSecurity.test.ts`: two `check_stems` variants; dispatch count 51 to 53.

## Tests

- `npx vitest run electron/mixCheck/stemPack.test.ts`: 18 passed.
- `npx vitest run src/lib/agentIntent.test.ts`: 202 passed.
- `npx vitest run electron/bridgeSecurity.test.ts`: 40 passed.
- Both `tsc --noEmit` configs: clean.
- Full suite (`timeout 1300 npx vitest run`): 2194 passed, 1 failed, 65 skipped; 16 files
  failed, all known: the native-sqlite guard and 15 files that cannot load better-sqlite3 in
  this Linux container.
- Real-app e2e not run here (dev ports in use by another agent).

## Limitations

- Swift `WaviAgentCommand` has no matching phrase parsing (out of scope).
- Track-name matching needs the manifest's observed tracks (Ableton or REAPER sets); otherwise
  only folder names find stems.
- Stem lengths are compared in seconds, so a 44.1 kHz stem of the same duration passes length
  and fails sample rate, which is the true problem.
- Leading silence uses the analyser's -60 dBFS edge threshold; a stem that opens with quiet noise
  above that counts as starting on time.
- No folder phrase in intents ("check the stems in Exports"); the `folder` argument is for typed
  calls and the phone.

## Native acceptance (Mac)

1. In a Studio project folder, export 4 or more stems into `Stems/` from any DAW (same length).
2. Ask "Are my stems ready to send?". Expect "Checked N stems in "Stems" ..." and "All 8 checks
   pass." ending with "Measured from the files; Wavi does not judge the mix."
3. Re-export one stem 1 s shorter and one at 44.1 kHz; ask "Do the stems line up?". Expect the
   length and sample-rate fails naming those files.
4. Push one stem into clipping and rename one to `Bass:Sub.wav`; ask "Check the stems for the mix
   engineer". Expect clipping and file names to fail with the names.
5. Add `Exports/` with a newer export; confirm it is picked and "Stems" is named as older.
6. From Studio Remote, run `check_stems`; expect a verified receipt with the same summary.
