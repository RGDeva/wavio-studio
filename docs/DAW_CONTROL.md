# DAW control: macOS verification

**Fixture-tested, not host-verified.** This controller is not registered with Studio actions yet.
The reads and writes below are API capabilities, not evidence that an installed host is ready.

| Adapter ID | Reads | Changes (each requires approval) | Units |
|---|---|---|---|
| ableton | state, listTracks, get | play, stop, seek, set, addMarker, undo | Live beats, native fader |
| reaper | state, listTracks, get | play, stop, seek, set, adjustVolumeDb, addMarker, undo | seconds, linear gain or explicit dB |
| fl-studio | mapped state only | none | ticks, BPM |
| logic / pro-tools | none | none | — |

Track indices start at zero. List pages contain up to four tracks; use the returned next offset.
Mixer fields: volume (write 0–1, **not dB**), pan (−1 to 1), mute, solo and arm (booleans).
For REAPER only, `run({op:'adjustVolumeDb', trackName:'Lead Vocal', deltaDb:-1})` lowers
the exact unique named track's trim by 1 dB. Requires positive gain, trim/off automation
and no conflicting global override. The [ReaScript D_VOL API](https://www.reaper.fm/sdk/reascript/reascripthelp.html#GetMediaTrackInfo_Value)
uses linear amplitude: multiply by 10^(-1/20), then read back and compare in dB.
Show `change.unit` ('dB') for before, after and receipt.actual, including Undo. The ordinary
get command still returns linear gain. Do not round before verifying or restoring the original gain.
Don't translate a dB instruction to a Live fader delta. Disabled/automated Live parameters,
non-armable tracks and non-binary REAPER solo/arm modes may reject. Seek and marker require
stopped transport. Markers use the current cursor, not a requested timestamp.
Undo is one guarded compensating edit for the last confirmed mixer change or marker;
it never invokes the global undo stack. Only offer it when the confirmed receipt has
`canUndo: true`; issue `{op: "undo", editId: receipt.editId}` with fresh approval.
Old or missing IDs never fall back to the latest change. Leave the cursor on the marker. A subsequent write,
host restart or manual change can invalidate undo. Do not automatically retry an uncertain result.

## Disposable rehearsal

1. Use a separate macOS test account, no synced roots or production credentials, with existing
   licensed installations. Build Studio with Node 22 and `npm run build:electron`.
2. Live: follow [Remote Script setup](ABLETON_NOTE_SEEK.md), copying the **whole** WaviNoteSeek
   directory including bridge, control and live modules. Use an empty control surface slot.
3. REAPER: enable Python 3.9+ in Preferences → Plug-ins → ReaScript, then Actions → Show
   action list → New action → Load ReaScript. Select `native/reaper/WaviControl.py` from
   the checkout (keep sibling directories together). Run once; terminate via Actions when done.
   This uses the [Python ReaScript API](https://www.reaper.fm/sdk/reascript/reascripthelp.html),
   not an open OSC endpoint. Both bridges require a private per-user 0600 token created by Studio
   on first use, a fresh signed challenge and a matching saved path. REAPER uses
   `~/.wavi/reaper-token` on loopback port 47823, separate from Live on 47822.
4. In each host save a new disposable project with an unmuted first audio track at a volume other
   than 0.5, automation off, stopped at an empty marker position. No recording. Run
   `node scripts/check-daw-control.mjs "/absolute/path/to/disposable.als"` (repeat for .rpp).
   Inspect every preview; type APPLY separately for volume, undo, mute, undo, marker and undo.
   Capture the native mixer/marker and receipt together; actual must match the host after each
   change. Keep local paths and tokens out of shared evidence. Discard the test session afterwards.
5. Negative checks: open a different project before approval, decline a preview or wait 30 seconds.
   Verify no edit. In a fresh run move the fader manually while Undo awaits approval; approving
   must fail and preserve that manual value. A manual change to a different field must survive
   successful Undo. If readback is missing, inspect manually before continuing.
6. FL: rebuild [the dedicated IAC helper](../native/fl-studio/README.md) and replace the device
   script. With the pinned title/hash/tempo/PPQ mapping, inspect reads actual ticks, play state and
   tempo only when saved, in Song mode and not recording. This MIDI reply is correlated by nonce,
   **not authenticated proof**; no FL writes are exposed here.

## Offline tests

Run the three files directly with Python 3.11+:
`native/ableton/test_note_seek.py`, `native/ableton/test_controls.py`,
`native/fl-studio/test_room_seek.py`. After building Electron run
`python3 native/ableton/control_loopback.py` for signed TCP requests against **fixture hosts**.
The two fixture projects exist in memory; no real DAW is launched.

## Extensions SDK spike

Keep the Remote Script. Evaluate Extensions **beside** it only after licence review and proof of
authenticated local transport, selected-set identity and readback. Ableton's
[SDK page](https://ableton.github.io/extensions-sdk/) and
[FAQ](https://help.ableton.com/hc/en-us/articles/27303428331420-Ableton-Extensions-FAQ)
describe a JavaScript/TypeScript public beta for Suite 12.4.5 beta and later betas, excluding
Standard, Intro and Lite. The official SDK/documentation download is via Centercode; the current
licence text could not be verified from the public pages. No signup, SDK download, bundling or
redistribution. Do not infer redistribution rights from “open toolkit”.
