# Continuation: Sample Scout

Branch `feature/sample-scout`. Read-only: Sample Scout ranks audio that is already in Studio's own index. It never downloads, generates or searches the internet, and it writes nothing.

## What shipped

- `electron/sampleScout/sampleScout.ts` (pure, no I/O)
  - Key normalization: "A min", "Am", "A minor", "a-", "F#m", "Gb maj", "A♭ minor", "CM", Camelot "8A". File-name keys only with an explicit mode ("Kick_B" is not read as B major); two different keys in one name count as none.
  - Key fit: same key, relative major/minor, neighbouring key (same mode, one step on the circle of fifths). Parallel and other keys clash.
  - Tempo fit: within 3% (at least 1 BPM) straight, half time (140 loop in a 70 session) or double time. Only loops are tempo-matched (loop or bpm in the name, or at least 4 s long); a short hit's analysed BPM is ignored.
  - Roles from the `role` column (observed) or file-name tokens (inferred): kick, snare, clap, hat, perc, 808, bass, vocal, chop, pad, fx, loop, one-shot, plus "drum"/"breaks". Families on request: drums, bass, vocals, melodic.
  - Each reason carries provenance and source (`Studio audio analysis`, `file name`, `role column`). File-name facts score 5 points less. A session fact that is itself inferred makes the match inferred.
  - Excludes files indexed in the project, matching a project checksum, or named by the project's audio references; renders (mix, master, bounce, preview, reference); missing files; non-audio. Duplicate copies fold by checksum. Tonal samples in a clashing key and loops at a clashing tempo are counted (`clashing`) and named in the summary, never suggested as a fit.
  - Unavailable tempo or key: the summary says so with the manifest's reason and ranks by role only.
  - Gaps (drums, bass, vocals, melodic) only from an observed track list. "Certain" only when every audio/MIDI track's name gave a role; otherwise the gap is stated with the count of unreadable track names.
  - Stable ranking (score, then name, path, id). Default 8, cap 20.
  - `proactiveSampleSuggestion(context, library)`: at most one `{ text, command }`, only for a certain gap with a strong match (role plus a key or tempo fit, score >= 45).
- `find_samples` agent tool (`electron/agentCommands.ts`): `{projectId, role?, limit?}`. Verified receipt; evidence is one line per candidate: `path | score N | reason (observed|inferred: source); ...`. `unavailable` when nothing outside the project is indexed, `not_found` when nothing fits or the role is unknown. When the project file cannot be read it still runs, by role only, and says so.
- `electron/db.ts` `getSampleLibraryFiles(limit = 20000)`: read-only select of the needed columns, missing files excluded.
- `electron/main.ts`: `sampleLibrary` dependency; the inline manifest builder became `agentManifest` so the suggestion IPC reuses it; new `agent:sampleSuggestion` handler (main window, signed in, existing project, returns null on any failure).
- Renderer: `matchSampleIntent` in `src/lib/agentIntent.ts` (called from `matchAgentIntent`): "find samples that fit this session", "find me a kick that fits", "any vocal chops in key?", "what samples would work here", "do I have any 808s in key", "what loops would work here", "suggest some hi hats that fit", "find samples for this session", "sample suggestions". Unknown role words ("a plugin that fits") do not match.
- `src/components/AgentComposer.tsx`: one quiet line under the input when a suggestion exists for the selected project, the input is empty and nothing awaits approval or a choice. Click fills the input (never runs). A dismiss button hides it for that project and command until sign-out. `cursor-pointer` on both buttons.

## Contract changes (additive)

- `find_samples` in `agentCommandSchemas` and `/v1/capabilities`; permissions `read_project`, `read_project_file`, `read_sample_library`; statuses `denied`, `not_found`, `unavailable`, `ambiguous`, `verified`. `limit` pattern `^[1-9][0-9]?$`.
- `docs/ACTIONS_CONTRACT.md`: snapshot entry, tool-table row, composer paragraph about the suggestion line.
- `electron/bridgeSecurity.test.ts`: added `find_samples` cases (3 variants), agent dispatch count 24 -> 27.
- Not added to any workflow (`WORKFLOW_TOOLS` unchanged), so `run_workflow` permissions are unchanged.

## Tests

- `npx vitest run electron/sampleScout/sampleScout.test.ts` 19 passed (added to `vitest.config.ts`).
- `npx vitest run src/lib/agentIntent.test.ts electron/bridgeSecurity.test.ts electron/agentCommands.test.ts electron/sampleScout/sampleScout.test.ts electron/workflows/workflows.test.ts electron/projectIntelligence/intelligence.test.ts electron/projectManifest/projectManifest.test.ts`: 7 files, 203 passed.
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.
- Full `npx vitest run`: 1744 passed, 1 failed (native-sqlite guard), 16 files fail to load (better-sqlite3 in this container); all known and unrelated.

## Limitations

- Studio's `bpm`/`key_note` come from its own analyser; they are labelled observed but are estimates (the analyser can report half or double tempo, which half/double matching absorbs).
- In-project exclusion by referenced file name is case-insensitive and conservative: a different library file with the same name as a project reference is also left out.
- The suggestion IPC builds the manifest, which reads the project file and lists macOS plug-in folders, once per project selection.
- Tokens such as "sub", "hit", "break" are heuristics and are always labelled inferred from the file name.
- No audition, drag-to-DAW, or import: suggestions are paths. A future step could reveal in Finder (existing `shell.revealInFinder`) per candidate.

## Native acceptance (Mac)

1. Add a sample folder to watched folders; wait for analysis (files get BPM/key).
2. Open an Ableton project with tempo and key set and tracks named e.g. "Lead Vox", "Sub Bass", "Pad" (no drums).
3. Select it in the Agent composer. Expect one grey line like "No drums yet. X.wav in your library fits: same key (A minor), tempo 140 matches." Click it: input fills with "Find drums that fit", nothing runs. Click the x: it disappears for that project.
4. Type "find me a kick that fits": Verified receipt lists up to 8 kicks; open Execution receipts and check each evidence line shows path, score, reasons with observed/inferred.
5. Type "any vocal chops in key?", "what samples would work here": receipts name session gaps when no role is given.
6. Add an unnamed "Audio 5" track and reselect: the suggestion line no longer appears (gap not certain).
7. Select an FL Studio project: `find_samples` still answers, and says tempo and key are unavailable and it ranked by role only.
8. Confirm samples inside the project folder never appear, and turning off Wi-Fi changes nothing.
