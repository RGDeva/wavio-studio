# Assistant integration: phone access, Sample Scout, plugin recipes, composer polish

Branch `feature/assistant-integration`. It merges four branches, each stacked on `feature/intent-corpus` (Studio #31):
- `feature/assistant-polish`: honest composer labels, readable receipts, and the real-app e2e harness (`e2e/`).
- `feature/remote-agent`: a paired phone asks read-only assistant questions (`docs/REMOTE_AGENT_CONTRACT.md`).
- `feature/sample-scout`: `find_samples` from the producer's own library (`docs/continuation/sample-scout.md`).
- `feature/plugin-recipes`: cross-DAW plugin chain recipes (`docs/PLUGIN_RECIPES.md`).

The integration commits add:
- `find_samples` and `check_plugin_recipe` on the phone's read-only list; `export_plugin_recipe` refused on the phone as desktop-only.
- The sample hint follows the project the composer will actually use.
- Wording fixes found in the real app: singular and plural counts, nested brackets, articles.

## End to end, real app

`e2e/assistant.e2e.cjs` launched the built Electron window under Xvfb, signed in against the loopback `e2e/mock-api.cjs`, and watched a fixture Ableton project and a separate sample library from a temporary HOME. It then typed 13 commands into the composer. Full output: `docs/continuation/e2e-transcript.txt`. Screenshots: `docs/screenshots/e2e-*.png`.

Observed in that run:
- The summary, missing files, FL Studio blockers and a 3-step read-only workflow all came back verified.
- Two clarifications were shown as "Needs detail" and nothing ran.
- Sample suggestions from the library at 92 BPM. The 140 BPM loop was correctly held back, and the summary says the key is unavailable.
- "Can I rebuild the vocal chain in FL Studio?" returned a slot-by-slot result with stock substitutes labelled "not identical".
- "Share the vocal chain" showed a preview. Approve wrote `Lead Vox.wavi-recipe.json`; Studio read it back and the hash matched. The file was confirmed on disk afterwards.
- A recipe check for REAPER resolved from the written file.

## Tests

- Full suite: 111 files, 2110 tests, all pass. The native SQLite fixture was installed with `npm run test:setup-native` and the Electron binary with `node node_modules/electron/install.js`. That makes this the first run in this container where the database and Electron tests ran instead of failing to load.
- Both `tsc` configs are clean.

## Contract changes

- New agent tools:
  - `find_samples` (read-only)
  - `check_plugin_recipe` (read-only)
  - `export_plugin_recipe` (preview, approval, then a verified write)
- New permissions: `read_sample_library`, `read_recipe_file`, `write_project_folder`.
- The snapshot in `docs/ACTIONS_CONTRACT.md` is updated; `bridgeSecurity.test.ts` passes.
- Remote: actions `agent_command` and `workflow_proposal`, plus scope `assistant:read`. The backend must add these; see `docs/REMOTE_AGENT_CONTRACT.md`. The `find_latest_mix` and `prepare_share_link` receipt shapes changed to stop claiming results that did not happen.

## Not built, and why

- Zero-latency voice chat and multiplayer DAW sessions: network latency cannot be zero. Real-time co-editing of proprietary DAW sessions also needs each DAW's cooperation. Not attempted.
- Per-user cloud VMs running a DAW: this needs paid infrastructure and DAW licensing per seat, and the brief rules out new paid infrastructure.
- Sharing plugin binaries: licensing forbids it. Recipes share the chain, not the plugin.
- Computer use driving the DAW: belongs to the Mac companion, with Devin's native validation.

## Native acceptance (Mac)

1. Build Studio from `feature/assistant-integration` and sign in.
2. In the composer, run:
   - "Which plugins am I missing?" Expect real plug-in folder results instead of "not scanned".
   - "Find me a kick that fits" in a set that stores a key. Expect key reasons.
   - "Share the vocal chain", then Approve. Expect the recipe in the project folder and Reveal to open Finder.
3. Copy the recipe to `~/Music/Wavi/Inbox` on a second Mac. Run "Check inbox/Lead Vox.wavi-recipe.json for FL Studio".
4. Pair a phone once the backend adds `assistant:read`. Ask for a project summary: expect the same receipt as on the desktop. Ask for a private link: expect "requires desktop".
