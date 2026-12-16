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
   ```

   Start Studio with these variables. Its FL adapter dispatches `play`, `stop` and `seek-to-96-ticks` when configured. Command completion confirms submission to CoreMIDI, not a reply from FL. Keep other software off the dedicated buses, and use a disposable project for tests.

To check FL's transport state separately, run:

```sh
"$WAVI_FL_MIDI_HELPER" "$WAVI_FL_MIDI_DESTINATION" 1 'IAC Driver Wavi Replies'
```

This sends a CC query and waits for a SysEx reply carrying `playing:ticks`. FL queues CC inside `OnMidiIn`; `OnIdle` performs transport calls and sends the reply on the assigned output. There is no tempo or channel/track-name control.
