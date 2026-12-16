# Yamaha demo fixture: Glass Harbor

All media is generated from oscillators and a short original note pattern, with no recordings, samples, plugins, third-party source files or external services. Keep generated media out of Git.

```sh
node scripts/generate-yamaha-fixture.mjs ~/wavi-yamaha-overwrite
node scripts/generate-yamaha-fixture.mjs ~/wavi-yamaha-new-file
```

1. Import one generated **Glass Harbor** folder through Studio. It contains a minimal REAPER project, 120 BPM in 4/4, an original tempo-tagged MIDI lead, three 28-second stereo PCM stems aligned from 0:00, and a dry-lead **Exports/Mix.wav** (5,376,044 bytes). Allow sync to finish before publishing.
2. In **Project Link files**, uncheck **Unreleased Alternate Take.wav** before pressing **Share Project**. The alternate is not referenced by the native project. Verify playback and authorized downloads in a signed-out browser; keep the first version link to check it remains dry.
3. Run `node scripts/generate-yamaha-fixture.mjs ~/wavi-yamaha-overwrite overwrite` to overwrite **Mix.wav** in place, or run `node scripts/generate-yamaha-fixture.mjs ~/wavi-yamaha-new-file rename` for the separate new-file rehearsal. The harmony first enters at 0:01 in both revision variants. Import/rehearse the cases in separate isolated profiles or one at a time; cloned project folders intentionally share the same title and filenames.
4. Once sync finishes, publish/share the revised version with the private file still unchecked. Check the prior link and new link separately. On a separate machine/profile, choose **Open in Wavi Studio → Prepare Portable Handoff**. Import the stems from 0:00 and set the project to 120 BPM if the target DAW doesn't read the MIDI tempo. Compare the local output with `wavi/fidelity.json`, and confirm the private alternate is absent. Edit an output file and repeat the handoff into the same parent; the edited first copy should remain untouched.

The minimal native fixture describes an arrangement in REAPER, not Ableton or Cubase. Its native opening and full packaged rehearsal must still be checked on a real DAW installation before making an on-stage claim.

Use a fresh isolated Studio profile per sender account. A profile bound to an account rejects a different account rather than sending the first account's local queue under the new login. For QA launches use a separate absolute `WAVI_USER_DATA_DIR` with `WAVI_QA_OVERRIDE=1`.
