# Yamaha RC Mac environment

## Inventory: Mac VM, 2026-12-15

| Item | Observation |
| --- | --- |
| Host | macOS 26.6.2 (25G83), arm64; `kern.hv_support=0` |
| Ableton | `/Applications/Ableton Live 12 Trial.app`, Live 12.4.17 (2026-11-19_19ef3b958b). The existing trial Set and transport rehearsal are preserved; entitlement and expiration were not rechecked. |
| FL Studio | No installed app found in the standard Applications directories on this VM. Prior FL results do not establish availability here. |
| Audio | BlackHole 2ch is the default input, output and system output at 44.1 kHz. The HAL also contains ParrotAudioPlugin. Keep the current routing intact. |
| Permissions | Read-only TCC inventory shows the Devin remote agent allowed Accessibility, Microphone and Screen Capture; Ableton's microphone permission is denied. Output transport, meters and captured audio are separate checks. |
| Repositories | `~/repos/{wavio,wavio-studio,wavi-agent,wavi-worker}` |
| Set and script | `~/wavi-ableton-rehearsal/Glass Harbor Project/Glass Harbor.als`; `~/Music/Ableton/User Library/Remote Scripts/WaviNoteSeek` |
| Previous evidence | `~/screencasts/rec-a5968e9d-155e-48f5-b7be-07ec2c13f864` and `~/screenshots/glass-harbor-seek-frame.png`; baseline only, not RC acceptance. |
| Local backend | No PostgreSQL/Supabase process or listener, CLI, or standard Homebrew data directory found. Docker cannot run here with no hypervisor. A native backend on this VM or an authorized, isolated development instance is still needed. No production services were contacted. |
| Toolchain | Xcode 27 RC; system Node 24.21.0, use Node 22 for Studio; Homebrew simdjson 4.6.11 pinned to preserve the current dependency ABI. |

## Preserve and restore without overwriting the live demo

Run from the Studio repository:

```sh
bash scripts/mac-rc/environment.sh verify
bash scripts/mac-rc/environment.sh snapshot "$HOME/wavi-mac-preserve"
bash scripts/mac-rc/environment.sh restore "$HOME/wavi-mac-preserve" "$HOME/wavi-mac-recovered"
```

Copy the private snapshot to persistent authorized storage before recycling
the VM. It contains the Set, referenced audio, installed script and previous
evidence, not login or trial license files, Studio tokens, or TCC databases.
It does not copy a live PostgreSQL data directory; if a native backend is
later discovered, preserve its documented config and an isolated database
export separately, outside Git.

On a recycled Mac:

1. Install the vendor's Live trial normally and authorize it with an eligible
   account; do not copy licensing files or bypass save/export restrictions.
2. Install BlackHole 2ch from its supported distribution, choose it in Audio
   MIDI Setup and in Live, and grant only the application permissions needed
   in System Settings. Pin the compatible simdjson if using Homebrew:
   `brew pin simdjson`; do not run a blanket upgrade against the working VM.
3. Recreate the repos from the commits in the release manifest. Restore the
   snapshot into a fresh directory, move the recovered Glass Harbor directory
   to your test location, and follow [Ableton note seek setup](../../docs/ABLETON_NOTE_SEEK.md)
   to install the Remote Script from the matching checkout. Do not overwrite
   a working script or Set in place without first preserving it.
4. Run `environment.sh verify` (set `ABLETON_APP`,
   `ABLETON_USER_LIBRARY`, and `WAVI_GLASS_HARBOR_ROOT` for relocated files).
   Separately verify the Live channels and master meters during playback and
   monitor a local BlackHole recording. Proof of non-silent captured music
   must come from inspecting and listening to that capture, not merely from
   the playhead moving.
