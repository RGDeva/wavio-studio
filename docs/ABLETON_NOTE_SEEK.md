# Ableton Live note seek on macOS

## Install the Remote Script

1. Quit Ableton Live. From the repository root, copy the script into Live's
   User Library (substitute the path from Live's Library settings if relocated):

   ```sh
   scripts="$HOME/Music/Ableton/User Library/Remote Scripts"
   mkdir -p "$scripts"
   cp -R native/ableton/WaviNoteSeek "$scripts/"
   ```

2. Start Live 12 (the trial is sufficient). In **Settings → Link, Tempo & MIDI**,
   choose **WaviNoteSeek** in a free **Control Surface** slot and leave Input
   and Output at **None**. No MIDI device is needed. Select **None** in the
   Control Surface slot to disable the script.
3. Start Wavi Studio under the same macOS user. Studio creates a private
   `~/.wavi/ableton-token` file (mode `0600`) on first use. Studio and Live
   authenticate each request and response with that token without sending it
   over the wire. The Remote Script uses only `127.0.0.1:47822`; do not
   forward the port. It doesn't need a network account or send telemetry.
   After updating Studio, replace the installed Remote Script with the
   version from the same checkout and restart Live.

The minimal Control Surface entry-point pattern is based on
[ahujasid/ableton-mcp](https://github.com/ahujasid/ableton-mcp) (MIT).

## Rehearse Maya's 0:12 note

1. Generate the [Glass Harbor](YAMAHA_DEMO_FIXTURE.md) audio with
   `node scripts/generate-yamaha-fixture.mjs "$HOME/wavi-ableton-source"`.
   In Live, make an Arrangement at **120 BPM, 4/4**. Place the three
   `Glass Harbor/Stems/*.wav` clips from the fixture on separate audio tracks,
   all starting at **1.1.1**. Disable Warp for the stems and turn off the
   Arrangement loop. Save the Set as `Glass Harbor.als` in a separate Ableton
   project, then **Collect All and Save**. Place the fixture's
   `Exports/Mix.wav` in the Ableton project's `Exports` folder for the
   version player.
2. Sign in to Studio, add the new Ableton project folder, and confirm the
   indexed project is the same saved `.als` open in Live. Wait for sync, then
   publish and share the mix with stream/comment permissions. On that
   published version, use the demo reviewer Maya to leave **“Bring the vocal
   up at 0:12”** at **0:12**. Studio reads this from the authenticated review
   notes endpoint; the generated audio does not seed a cloud note.
3. With Live stopped at 1.1.1 in Arrangement View, select the project in
   Studio Copilot and type **“Take me to Maya's vocal note”**. Show Live
   starting playback at **7.1.1** (24 quarter-note beats = 12 seconds at
   120 BPM). Studio should report that playback started in Live.
4. Disable the Control Surface and repeat. Studio should open the version's
   Wavi player with `?t=12` instead. Studio also falls back if a different Set
   is open or Live does not confirm playback.

To verify via the local bridge instead of chat (leave the token off screen):

```sh
bridge=http://127.0.0.1:47821
token="$(<"$HOME/.wavi/bridge-token")"
curl -fsS -H "X-Wavi-Token: $token" "$bridge/v1/capabilities"
curl -fsS -H "X-Wavi-Token: $token" -H 'Content-Type: application/json' \
  --data '{"version":1,"tool":"navigate_to_comment","arguments":{"projectId":"LOCAL_ID","author":"Maya"}}' \
  "$bridge/v1/actions"
unset token
```

Use the selected project's local ID from `host.projects` for `LOCAL_ID`.
Expect `host.dawSeek.available` to become false when the Remote Script is
disabled, and `seek_verified` with `target: "ableton"` on successful Live
playback. Seconds are converted at the current Live tempo; use a
constant-tempo Set aligned with the published mix for accurate timing.
