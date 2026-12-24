# Continuation: plugin chain recipes

Branch `feature/plugin-recipes`. Uncommitted. Cross-DAW plugin sharing without sharing plugins: a portable `wavi.plugin-recipe/1` file per track chain, plus a read-only check against the plug-ins installed on the recipient's computer. Design and rules: `docs/PLUGIN_RECIPES.md`.

## Shipped
- `electron/projectManifest/inspection.ts`: new optional `InspectedTrack.devices`, the full ordered chain including built-in devices.
  - Live: every direct child of a `<Devices>` list (racks kept as a slot, nested devices flagged `insideRack`), `On` state, plugin identity, and `PluginFloatParameter` values (host-normalized, exactly as stored). Built-in device element names map to Live's display names (`LIVE_DEVICE_NAMES`).
  - REAPER: the track's `FXCHAIN` only (take FX excluded), `BYPASS` state per FX.
  - `plugins` (third-party only) is unchanged, so the manifest and intelligence output do not change.
- `electron/projectManifest/pluginInventory.ts`: optional `bundleFormats` (from bundle extension) so a match can tell VST3 from AU. Older inventories without it resolve to `unknown`, not to a guess.
- `electron/pluginRecipes/recipe.ts`: schema, builder, strict validator (unknown fields, path-like text, control characters, out-of-range parameters, out-of-order slots rejected; newer versions flagged), curated categories, per-DAW stock substitutes, plugin formats each DAW loads, resolver, receipt text.
- `electron/pluginRecipes/recipeService.ts`: track lookup (exact, `#N`, spoken words with synonyms like vocal/vox), path confinement (project folder or `~/Music/Wavi/Inbox`, realpath containment, 256 KiB cap), approved write with `wx`, read-back SHA-256 and re-validation.
- Agent tools in `electron/agentCommands.ts`, registered in `electron/studioActions.ts`:
  - `export_plugin_recipe` `{projectId, track}` -> preview; `{projectId, approvalToken}` -> write. The approval token logic was factored into `reserveApproval` / `consumeApproval`, shared with the FL package and private link commands (same rules: single use, session and project bound, two minutes, 32 pending max). The write re-reads the project and is refused if the chain fingerprint changed since the preview.
  - `check_plugin_recipe` `{projectId, path | track, targetDaw}`: read-only.
- `electron/main.ts`: wires `createRecipeService` (project row, inbox folder, `scanMacPluginFolders`).
- Renderer: intents in `src/lib/agentIntent.ts` (new `context: 'recipe'`); `AgentComposer.tsx` remembers the last verified export's path for "check this recipe", and the reveal button says "Reveal file" for non-WAV receipts.
- Fixtures: Live Lead Vox chain gains a bypassed Compressor, an `On` state and two stored Pro-Q 3 parameters; REAPER fixture gains `BYPASS` lines.

## Contract changes
- `docs/ACTIONS_CONTRACT.md`: two capability entries (snapshot) and two table rows. New permission names: `write_project_folder`, `read_recipe_file`. `run_workflow` permissions are unchanged (recipes are not workflow steps).
- `electron/bridgeSecurity.test.ts`: argument variants for both tools; dispatch count 24 -> 28.

## Tests (all from this worktree)
- `npx vitest run electron/pluginRecipes/recipe.test.ts`: 17 pass.
- `npx vitest run src/lib/agentIntent.test.ts electron/agentCommands.test.ts electron/workflows/workflows.test.ts electron/bridgeSecurity.test.ts electron/pluginRecipes/recipe.test.ts electron/projectManifest/projectManifest.test.ts electron/projectIntelligence/intelligence.test.ts`: 7 files, 190 pass.
- Full `npx vitest run`: 1731 pass, 1 fail (native-sqlite guard), 15 files fail to load (native `better-sqlite3`). All known and unrelated.
- `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.electron.json`: clean.

## Limitations
- Live built-in device parameters are not read; JSFX slider values are not copied (stored without names). Both are `unavailable` with the reason.
- Plugin presence is inferred from bundle names; renamed bundles can read as missing. AAX (Pro Tools) folders are not scanned.
- Stock substitute names are curated from current DAW versions and may differ by edition. The REAPER saturation entry (`JS: Saturation`) and the FL/Live de-esser notes deserve a native glance.
- No FL Studio, Logic or Pro Tools export (formats not parsed). Checking for those targets works.
- Swift companion (`WaviAgentCommand.swift`) does not have the new phrases yet.
- Studio does not create the inbox folder; a recipient puts received files there (or in the project folder).

## Native acceptance (Mac tester)
1. Index a Live Set with a vocal track holding EQ Eight, a third-party VST3 and a bypassed Compressor. Type "Share the vocal chain". The preview lists the three slots and writes nothing (check Finder).
2. Approve. `Lead Vox.wavi-recipe.json` appears in the project folder; the receipt shows its sha256, and "Reveal file" opens it. Open it in a text editor: no paths, no base64, no serials.
3. Approve the same preview again: `expired`. Ask again: the preview names `Lead Vox 2.wavi-recipe.json`.
4. Type "Can I rebuild this chain in FL Studio?". EQ Eight and Compressor show as not portable with Fruity substitutes and the substitute label; the VST3 shows `installed` if present in `/Library/Audio/Plug-Ins/VST3`.
5. Move the VST3 bundle out of the folder temporarily and repeat: `missing` with a substitute. Put it back.
6. Copy the recipe to `~/Music/Wavi/Inbox/` on a second Mac with REAPER and type "Check inbox/From Maya.wavi-recipe.json for REAPER" (bridge: `check_plugin_recipe` with `path: "inbox/From Maya.wavi-recipe.json"`). Compare statuses with REAPER's FX browser.
7. Edit the recipe's `schema` to `wavi.plugin-recipe/2` and check again: `unsupported`.
