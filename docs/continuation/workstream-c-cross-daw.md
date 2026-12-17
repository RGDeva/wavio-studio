# Continuation: Workstream C, cross-DAW intelligence

Branch `feature/project-manifest`, based on Studio #26 (`f721f356`). Read-only. No DAW is launched, written to or converted.

## What is real today (per DAW)

Source of truth: `electron/projectManifest/capabilities.ts`. "Fixture-tested" means unit tests in this repo, not a native run.

| Capability | Ableton | FL Studio | REAPER | Logic | Pro Tools |
|---|---|---|---|---|---|
| Detect / restore / open in same DAW | fixture-tested | fixture-tested | fixture-tested | fixture-tested | fixture-tested |
| Package natively | fixture-tested | fixture-tested | fixture-tested | unavailable (.logicx is a package dir) | fixture-tested |
| Tempo | fixture-tested | unavailable (binary) | fixture-tested | unavailable | unavailable |
| Key | fixture-tested, usually absent in Live 12 | unavailable | unavailable (not stored) | unavailable | unavailable |
| Tracks, plugins, audio refs, MIDI clips, missing resources | fixture-tested | unavailable | fixture-tested | unavailable | unavailable |
| Transport play/stop | unavailable | fixture-tested (IAC MIDI; delivery is not execution) | unavailable | unavailable | unavailable |
| Verified note seek | fixture-tested (Remote Script readback) | fixture-tested (pinned Room only) | unavailable | unavailable | unavailable |
| Cross-DAW reconstruction | never | never | never | never | never |

## Shipped in this branch
- `wavi.project-manifest/1` (`manifest.ts`): DAW, tempo, key, time signature, tracks with inferred roles, plugin inventory with installation state, audio references with existence, MIDI clip count, indexed stems/mixes, missing resources, per-DAW compatibility (from `crossDaw.ts`) and reconstruction limitations. Every field is `observed`, `inferred` (with the rule) or `unavailable` (with the reason).
- Inspectors: Ableton `.als` (gunzipped XML) and REAPER `.rpp` (text). FL, Logic and Pro Tools return the capability's reason.
- Plugin inventory: bundle names from the eight standard macOS plug-in folders. Matches and misses are `inferred`; an unreadable folder makes a miss `unknown`.
- Privacy: absolute paths in a project are reduced to file names; unreadable plug-in folders are reported in `~` form.

## Tests
- `electron/projectManifest/projectManifest.test.ts`: 15 pass.
- Full suite on this branch: 1587 pass, 6 fail, 20 files fail to load. All failures need the native `better-sqlite3` build (skipped by `npm ci --ignore-scripts` in this Linux workspace) or production config env vars. None import the new module.
- `tsc -p tsconfig.electron.json` and `tsc -p tsconfig.json`: clean.

## Native acceptance (Devin)
1. On the Mac, call `buildManifestFromDisk` for Glass Harbor's `.als` with `scanMacPluginFolders()` (exposed through the A-branch tool `inspect_project`). Compare tracks, third-party plugins and tempo with Live's arrangement.
2. Rename one sample in `Samples/`; it must appear under `missingResources` as `observed`.
3. Temporarily move one installed plug-in bundle out of `/Library/Audio/Plug-Ins/VST3`; it must appear as an `inferred` missing plugin.

## Limitations
- Regex parsing of Live XML: automation, clip timing, device parameters and rack structure are not read.
- Plugin presence is inferred from bundle names; AU components with renamed bundles can read as `not-found`.
- No FL, Logic or Pro Tools parsing. Their native formats are proprietary.

## Next
Workstream A wires the manifest into an `inspect_project` read-only agent command and the assistant context.
