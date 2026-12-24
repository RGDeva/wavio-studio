# Plugin chain recipes (`wavi.plugin-recipe/1`)

Producers cannot send each other plugins. A plugin is licensed to the person who
bought it, and its saved settings are a proprietary binary blob that only that
plugin (often only that version, in that format) can read. So Wavi does not try.

What Wavi shares instead is a recipe: a small JSON file that describes one
track's chain well enough for a collaborator in any DAW to rebuild it by hand,
see which plugins they already own, and get clearly labeled stock substitutes
for the rest.

Code: `electron/pluginRecipes/recipe.ts` (schema, validation, resolution),
`electron/pluginRecipes/recipeService.ts` (disk), tests in
`electron/pluginRecipes/recipe.test.ts`.

## What transfers

| Field | Where it comes from | Notes |
| --- | --- | --- |
| Slot order | The project file | Signal order as the DAW stores it. Devices inside Live racks are listed in order and flagged `insideRack`. |
| Plugin name | The project file | As the project stores it, for example `Pro-Q 3`. |
| Vendor | The project file, when stored | Live stores it for VST3 and AU, REAPER in the FX label. Otherwise `unavailable` with the reason. |
| Format | The project file | `vst2`, `vst3`, `au`, `clap`, `js` or `native`. |
| Built into the DAW | The project file | Live devices (EQ Eight, Compressor, ...), REAPER JSFX and Cockos plugins. These cannot exist in another DAW. |
| On or bypassed | The project file, when stored | Live's `On` value, REAPER's `BYPASS` line. Otherwise `unavailable`. |
| Category | Wavi's curated map | `eq`, `compressor`, `limiter`, `reverb`, `delay`, `saturation`, `de-esser`. Labeled `inferred` with the rule. Anything not in the map is `unavailable`; Wavi does not guess. |
| Parameter values | The project file, only where readable | Live stores the parameters a user configured on a plugin as host-normalized 0 to 1 values. Those are included and labeled `host-normalized`, for reference. Everything else is `unavailable` with the reason. |

Every field says how Wavi knows it: `observed`, `inferred` (with the rule) or
`unavailable` (with the reason). A missing value is never filled with a default.

Only Ableton Live (`.als`) and REAPER (`.rpp`) project files are read. FL
Studio, Logic Pro and Pro Tools store projects in formats Wavi does not parse,
so a recipe cannot be exported from them. A recipe can be checked for any of
the five DAWs.

## What never transfers, and why

| Never included | Why |
| --- | --- |
| Plugin binaries or installers | Licensed per user. Sharing them is piracy. |
| Saved plugin state, presets, binary chunks | Proprietary and opaque. REAPER and Live store it as encoded blobs that only the plugin can read. Copying them would also leak whatever the plugin keeps in its state. |
| License keys, serials, account data | Not Wavi's to move, ever. |
| File paths and audio | A recipe is about the chain, not the session. Paths would leak the sender's folder layout. The validator rejects path-like text. |
| Live device parameters, JSFX slider values | Not read yet (Live) or stored without names (JSFX). Marked `unavailable`, never approximated. |
| Automation, sidechain routing, rack macros | Not read. Listed in the recipe's `limitations`. |

## Checking a recipe on the recipient's computer

`check_plugin_recipe` resolves each slot against the plug-in bundles installed
on that computer (the macOS plug-in folders; Wavi lists names, it never loads
or scans a plugin) and the target DAW:

| Status | Meaning |
| --- | --- |
| `installed` | A bundle matching the name is installed in the recipe's format, and the target DAW loads that format. For a built-in device, the target DAW is the source DAW. |
| `installed_other_format` | Installed, but in a different format (VST3 instead of AU), or only in a format the target DAW cannot load (AU in FL Studio, anything in Pro Tools, which loads AAX only and whose folders Wavi does not scan). |
| `missing` | No installed bundle matches the name. |
| `daw_native_not_portable` | Built into the source DAW; it does not exist in the target DAW. |
| `unknown` | Plug-ins were not scanned (not macOS), or a plug-in folder could not be read. Wavi does not call it missing. |

Name matching is an inference and every result says so.

For `missing`, `daw_native_not_portable`, and installs in a format the target
DAW cannot load, Wavi suggests stock plugins of the same category in the target
DAW (Ableton Live, FL Studio, REAPER, Logic Pro, Pro Tools), each labeled
**"Substitute, not identical; settings will not transfer."** A plugin with no
curated category gets no substitute and the result says so. Stock names are as
Wavi knows them for current DAW versions; an edition or version can differ.

## Files and safety

- Export writes `<track name>.wavi-recipe.json` into the project folder, and only
  after an explicit approval of a preview (single-use, session- and
  project-bound, two-minute token). It never overwrites: if the file appears
  between preview and approval, nothing is written. If the chain changed since
  the preview, nothing is written. After writing, Studio reads the file back,
  compares SHA-256 and re-validates it before returning a receipt with the path.
- Check reads only from the project folder or the Studio inbox
  (`~/Music/Wavi/Inbox`, addressed as `inbox/<name>`). `..` is refused, symlinks
  cannot escape either folder, the name must end in `.wavi-recipe.json`, files
  over 256 KiB are refused, and the JSON is validated strictly: unknown fields,
  wrong types, path-like text, out-of-range parameter values or out-of-order
  slots are rejected. A newer `wavi.plugin-recipe/N` returns `unsupported`
  instead of a best guess.
- Neither tool sends anything anywhere. Sharing the file is the producer's choice
  (a Project Link, a message, a drive).

## Agent phrases

- "Share the vocal chain" / "Export the plugin chain on the vocal track" -> export preview.
- "Can I rebuild this chain in FL Studio?" / "Check this recipe for REAPER" -> check the recipe the last export wrote.
- "Can I rebuild the vocal chain in Logic?" -> check the track's chain directly, without writing a file.
- "Check Lead Vox.wavi-recipe.json for Pro Tools" -> check a named recipe file.
