# FL Studio IAC transport (macOS)

This is an opt-in Studio main-process adapter; it does not add renderer controls, and the helper is not bundled.

1. In Audio MIDI Setup → MIDI Studio → IAC Driver, bring the device online and configure two dedicated buses (for example, `Wavi Requests` and `Wavi Replies`).
2. Put `device_WaviPhase7.py` in `~/Documents/Image-Line/FL Studio/Settings/Hardware/Wavi Phase 7/`.
3. In FL Studio → Options → MIDI settings, enable the request bus input, select controller type **Wavi Phase 7**, and set an unused port number. Set the reply bus **output** to that same number; leave its input disabled to avoid feedback. Leave the request bus output unassigned. In **View → Script output**, select the request bus.
4. From the repo root, with Xcode or its command-line tools installed, build the helper:

   ```sh
   mkdir -p "$HOME/.local/bin"
   swiftc -swift-version 5 native/fl-studio/WaviIAC.swift -o "$HOME/.local/bin/wavi-iac"
   export WAVI_FL_MIDI_HELPER="$HOME/.local/bin/wavi-iac"
   export WAVI_FL_MIDI_DESTINATION='IAC Driver Wavi Requests'
   export WAVI_FL_MIDI_REPLY_SOURCE='IAC Driver Wavi Replies'
   ```

   Start Studio with these variables. Its FL adapter dispatches `play` and `stop` once the request bus is configured. With a separate reply bus, `seek-to-96-ticks` requires FL to report a stopped playhead at tick 96. Keep other software off the dedicated buses, and use a disposable project for tests.

To check FL's transport state separately, run:

```sh
"$WAVI_FL_MIDI_HELPER" "$WAVI_FL_MIDI_DESTINATION" 1 "$WAVI_FL_MIDI_REPLY_SOURCE"
```

CC 1 queries transport state. CC 4 seeks while stopped and reports the resulting state. FL queues the CC in `OnMidiIn` and reads back `playing:ticks` in `OnIdle`. The helper waits up to two seconds for the matching SysEx reply. There is no tempo or channel/track-name control.

## Pinned Room playback

The optional `WAVI_FL_ROOM_MAPPING` environment variable points to an absolute JSON file controlled by the Mac operator. Create one mapping for the pinned published mix and matching saved FL arrangement. Use this only after checking the arrangement origin and constant tempo across the pinned mix. Use a unique Project Info title for the saved FLP, matching the form below, so the controller can identify the active arrangement. Set the title before hashing the file with `shasum -a 256`. The title identifies the arrangement on the dedicated buses and is not a file path or a credential.

```json
{
  "cloudProjectId": "<Room projectId>",
  "versionId": "<Room versionId>",
  "flpSha256": "<64 lowercase hex characters from shasum>",
  "projectTitle": "WAVI-0123456789abcdef01234567",
  "mixStartSeconds": 0.25,
  "constantBpm": 120,
  "ppq": 96
}
```

Leave FL in Song mode, stopped, with the saved arrangement open. Studio checks the FLP bytes and obtains note timing from its authenticated, version-pinned review response. FL checks the active title, clean state, tempo, PPQ, transport mode and target range. A short-lived preflight must succeed before the seek. A separate reply must then show advancing playback for Studio to report verification. Unknown mapping, a mismatched project or an unconfirmed move uses the authorized pinned review player when available. The Room also keeps **Play here** for the pinned mix.
